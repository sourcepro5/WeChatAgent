import crypto from 'node:crypto';
import { BaseAdapter } from '../base-adapter.js';
import { ReverseOneBotServer } from '../../onebot/reverse-ws-server.js';
import { normalizeOneBotEvent } from '../../onebot/normalize.js';

export class WechatOneBotAdapter extends BaseAdapter {
  constructor(config = {}, log = () => {}) {
    super('wechat', { mention: true });
    this.log = log;
    this.server = new ReverseOneBotServer(config.server ?? {});
    this.recentOutgoing = new Map();
    this.recentIncoming = new Map();
    this.antiLoopTtlMs = Math.max(1000, Number(config.antiLoopTtlMs) || 60000);
    this.server.on('open', () => { this.stats.connected = true; this.emit('open'); });
    this.server.on('close', () => { this.stats.connected = false; this.emit('close'); });
    this.server.on('error', (error) => { this.stats.errors++; this.emit('error', error); });
    this.server.on('invalid', (kind) => { this.stats.errors++; this.log(`[WeChat] ${kind}`); });
    this.server.on('event', (event) => this.#receive(event));
  }

  #fingerprint(kind, target, content) {
    return crypto.createHash('sha256').update(JSON.stringify([kind, String(target), String(content).trim()])).digest('hex');
  }

  #prune(now) {
    for (const cache of [this.recentOutgoing, this.recentIncoming]) {
      for (const [key, expires] of cache) if (expires <= now) cache.delete(key);
      while (cache.size > 1000) cache.delete(cache.keys().next().value);
    }
  }

  #receive(event) {
    if (event?.post_type === 'meta_event') {if(event.self_id)this.selfId=String(event.self_id);this.emit('meta', event); return; }
    const message = normalizeOneBotEvent('wechat', 'wechat-onebot', event);
    if (!message) return;
    if (!['text','image','file','record'].includes(message.message_type)||message.message_type==='record'&&!message.voice||message.message_type==='file'&&!message.files.length || message.message_type === 'image' && !message.images.length) { this.log(`[WeChat] unsupported_message_type=${message.message_type}`); return; }
    if (!message.text) return;
    const now = Date.now(); this.#prune(now);
    const key = this.#fingerprint(message.kind, message.conversation_id, message.text);
    const selfId = message.self_id;
    if(selfId)this.selfId=selfId;
    if (selfId && (message.sender_id === selfId || String(event.user_id ?? '') === selfId)) return;
    if (this.recentOutgoing.has(key)) return;
    const incomingKey = `${message.message_id}:${key}`;
    if (this.recentIncoming.has(incomingKey)) return;
    this.recentIncoming.set(incomingKey, now + this.antiLoopTtlMs);
    this.stats.messages++; this.emit('message', message);
  }

  async start() { await this.server.start(); }
  async stop() { await this.server.stop(); }
  // batch ({id, more}) marks consecutive text parts of one reply, so a foreground
  // sender can stay in the chat between them. Each part keeps its own delivery ID.
  async sendText({ kind, target, text, deliveryId, source, contextId, precedingDeliveryId, batch }) {
    if (kind !== 'private' && kind !== 'group') throw new TypeError('invalid WeChat kind');
    const content = String(text ?? '').trim();
    if (!content) throw new TypeError('empty WeChat message');
    const id = Number(target);
    // Only synthetic numeric IDs resolved by the WeChat I/O service are accepted.
    if (!Number.isSafeInteger(id) || id <= 0) throw new TypeError('WeChat target must be a synthetic integer ID');
    const action = kind === 'group' ? 'send_group_msg' : 'send_private_msg';
    const params = { [kind === 'group' ? 'group_id' : 'user_id']: id,
      message: [{ type: 'text', data: { text: content } }],...(deliveryId?{wechatagent_delivery_id:deliveryId}:{}),
      ...(source==='proactive'?{wechatagent_source:'proactive',wechatagent_context_id:contextId,
        ...(precedingDeliveryId?{wechatagent_preceding_delivery_id:precedingDeliveryId}:{})}:{}),
      ...(batch&&deliveryId?{wechatagent_batch_id:batch.id,wechatagent_batch_more:batch.more===true}:{}) };
    let result;
    try{result=await this.server.action(action,params);}
    catch(error){
      if(error.code!=='TEXT_DELIVERY_UNCONFIRMED'||error.data?.attempted!==true)throw error;
      this.#prune(Date.now());this.recentOutgoing.set(this.#fingerprint(kind,id,content),Date.now()+this.antiLoopTtlMs);
      this.log(`[WeChat] text_delivery_unconfirmed operation=${String(deliveryId??'').slice(0,12)}`);
      return {accepted:false,attempted:true,confirmed:false,delivered:'unconfirmed',deliveryId};
    }
    // The I/O service acknowledges only after a new matching server receipt.
    if (result.data?.receipt !== 'wechat-server-id') throw new Error('WeChat send response has no verified server receipt');
    this.#prune(Date.now());
    this.recentOutgoing.set(this.#fingerprint(kind, id, content), Date.now() + this.antiLoopTtlMs);
    this.stats.sends++; return { accepted: true, confirmed: true, response: result, delivered: 'database-confirmed' };
  }
  // The reply stopped or must wait before its next part: end the sender's held session.
  async releaseTextBatch({batchId}){
    await this.server.action('release_text_batch',{wechatagent_batch_id:batchId});
  }
  async quoteCapability({kind,target}){
    if(kind!=='group')return {quote:false};
    const result=await this.server.action('get_quote_capability',{kind,target:String(target)});
    return {quote:result.data?.quote===true};
  }
  async sendReply({kind,target,text,replyTo,deliveryId}){
    const content=String(text??'').trim();
    if(kind!=='group'||!/^[1-9]\d*$/.test(String(target))||
      typeof replyTo!=='string'||!/^[a-f0-9]{64}$/.test(replyTo)||
      typeof deliveryId!=='string'||!/^[a-f0-9]{64}$/.test(deliveryId)||
      !content||content.includes('\0')||Buffer.byteLength(content,'utf8')>1023)throw new TypeError('invalid WeChat quote reply');
    let result;
    try{
      result=await this.server.action('send_quote_reply',{kind,target:String(target),text:content,
        reply_to:replyTo,wechatagent_delivery_id:deliveryId});
    }catch(error){
      if(error.code!=='QUOTE_DELIVERY_UNCONFIRMED'||error.data?.attempted!==true)throw error;
      return {accepted:false,attempted:true,confirmed:false,delivered:'unconfirmed',deliveryId};
    }
    if(result.data?.receipt!=='wechat-server-id'||result.data?.media_type!=='wechat-quote')throw new Error('WeChat quote response has no verified server receipt');
    this.#prune(Date.now());
    this.recentOutgoing.set(this.#fingerprint(kind,Number(target),content),Date.now()+this.antiLoopTtlMs);
    this.stats.sends++;
    return {accepted:true,confirmed:true,response:result,delivered:'database-confirmed'};
  }
  // Whether WCA can send a native voice reply to this chat right now.
  async voiceCapability({kind,target}){
    if(!['private','group'].includes(kind))throw new TypeError('invalid WeChat kind');
    const result=await this.server.action('get_voice_capability',{kind,target:String(target)});
    return {voice:result.data?.voice===true};
  }
  // A reply chosen as voice: WCA synthesizes and sends it once per delivery ID;
  // repeating the call only reports that delivery's status.
  async sendVoiceText({kind,target,text,deliveryId}){
    if(!['private','group'].includes(kind)||!/^[a-f0-9]{64}$/.test(deliveryId??''))throw new TypeError('invalid voice reply target');
    const content=String(text??'').trim();
    if(!content)throw new TypeError('empty WeChat voice reply');
    const result=await this.server.action('send_voice_text',{kind,target:String(target),text:content,wechatagent_delivery_id:deliveryId});
    const data=result.data??{};
    if(data.status==='confirmed')this.stats.sends++;
    return {status:data.status,fallback:data.fallback===true,...(typeof data.error==='string'?{error:data.error}:{})};
  }
  async stickerChoices({kind,target,query}){
    const result=await this.server.action('get_sticker_list',{kind,target:String(target),...(typeof query==='string'&&query.trim()?{query:query.slice(0,500)}:{})});
    return result.data?.enabled?(result.data.stickers??[]):[];
  }
  async sendSticker({kind,target,id,deliveryId,receiptOnly=false,deferReceipt=false,deadlineAt,abandon=false}){
    if(!['private','group'].includes(kind)||!/^[a-f0-9]{64}$/.test(id))throw new TypeError('invalid sticker target');
    let result;
    try{result=await this.server.action(kind==='group'?'send_group_msg':'send_private_msg',{
      [kind==='group'?'group_id':'user_id']:Number(target),message:[{type:'wechat_sticker',data:{id}}],...(deliveryId?{wechatagent_delivery_id:deliveryId}:{}),...(receiptOnly?{wechatagent_receipt_only:true}:{}),...(deferReceipt?{wechatagent_defer_receipt:true}:{}),...(abandon?{wechatagent_abandon_delivery:true}:{}),...(deadlineAt!==undefined?{wechatagent_deadline_at:deadlineAt}:{})});}
    catch(error){
      if(error.code!=='STICKER_DELIVERY_UNCONFIRMED'||error.data?.attempted!==true)throw error;
      this.log(`[WeChat] sticker_delivery_unconfirmed operation=${String(deliveryId??'').slice(0,12)}`);
      return {accepted:false,attempted:true,delivered:'unconfirmed',deliveryId};
    }
    if(abandon&&result.data?.released===true)return result.data;
    if(result.data?.receipt!=='wechat-server-id'||result.data?.media_type!=='wechat-sticker')throw new Error('Sticker send has no server receipt');
    this.stats.sends++;return result;
  }
  async stickerLabels({kind,target,ids}){return (await this.server.action('get_sticker_labels',{kind,target:String(target),ids})).data?.labels??[];}
  async saveStickerLabels({kind,target,labels}){return this.server.action('save_sticker_labels',{kind,target:String(target),labels});}
  async sendPrivateMessage(target, text) { return this.sendText({ kind: 'private', target, text }); }
  async sendGroupMessage(target, text) { return this.sendText({ kind: 'group', target, text }); }
  async reply() { throw new Error('unsupported_capability: nativeReply'); }
  getCapabilities() { return this.capabilities; }
}
