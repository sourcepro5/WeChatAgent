import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {HookOneBot,NATIVE_QUOTE_PROTOCOL,conversationId} from './hook-onebot.mjs';
import {WechatOneBotAdapter} from '../components/qq-bridge/src/adapters/wechat/wechat-onebot-adapter.js';
import {normalizeOneBotEvent} from '../components/qq-bridge/src/onebot/normalize.js';

const sourceId='a'.repeat(64),deliveryId='b'.repeat(64),referenceServerId='900000000000000001';
const text='fixture quote reply';

function fixture(t,{supported=true,protocol=NATIVE_QUOTE_PROTOCOL,lost=false,late=false,wrongReference=false,oldMapping=false}={}){
  const parent=fs.realpathSync(os.tmpdir());
  const directory=fs.mkdtempSync(path.join(parent,'wca-hook-quote-'));
  t.after(()=>{
    assert.equal(path.dirname(directory),parent);
    assert(path.basename(directory).startsWith('wca-hook-quote-'));
    fs.rmSync(directory,{recursive:true,force:true});
  });
  const group='fixture@chatroom',other='different@chatroom';
  const target=conversationId(group,'Fixture'),otherTarget=conversationId(other,'Other');
  const account='wxid_fixture_account',token='a'.repeat(64);
  const config={runtime:{sender:'wechat-hook',weflowMode:'nt'},hook:{baseUrl:'http://127.0.0.1:30001',expectedVersion:'4.2.0.12',requestTimeoutMs:5000},
    ports:{adapter:0},account:{nicknames:['Fixture Bot']},wechat:{whitelist:{private:[],groups:[String(target),String(otherTarget)]}}};
  for(const dir of ['config','state/hook'])fs.mkdirSync(path.join(directory,dir),{recursive:true});
  fs.writeFileSync(path.join(directory,'config/wechatagent.json'),JSON.stringify(config));
  fs.writeFileSync(path.join(directory,'state/wechat-io-config.json'),JSON.stringify({reader_token:'fixture-reader',reader_base_url:'http://127.0.0.1:5031',onebot_ws_url:'ws://127.0.0.1:11229/ws'}));
  fs.writeFileSync(path.join(directory,'state/hook/native-token.txt'),token);
  const calls=[], state={deliver:!late,mapping:null};
  const now=()=>Math.floor(Date.now()/1000);
  const fetchImpl=async(input,options={})=>{
    const url=new URL(input),native=url.port==='30001';
    const body=options.body?JSON.parse(options.body):undefined;
    calls.push({path:url.pathname,body});
    assert.equal(options.headers.Authorization,'Bearer '+(native?token:'fixture-reader'));
    let data;
    if(url.pathname==='/api/v1/reader/status')data={backend:'weflow-cli-nt',ownWxid:'wxid_fixture',accountDirectory:account};
    else if(url.pathname==='/WeChatAgent/health')data={backend:'wechat-hook',integration:'WeChatAgent-1',version:'4.2.0.12',
      profile:'4.2.0.12-stickers-v2',nativeTextSend:true,nativeStickerSend:true,databaseAccounts:[account],
      nativeQuoteSend:supported,nativeQuoteProtocol:protocol};
    else if(url.pathname==='/api/v1/sessions')data={sessions:[{username:group,displayName:'Fixture',conversationId:target},{username:other,displayName:'Other',conversationId:otherTarget}]};
    else if(url.pathname==='/api/v1/quote-delivery'){
      const messages=url.searchParams.get('talker')===group?[{localId:1,sourceId,serverId:referenceServerId,createTime:now()-5}]:[];
      if(state.mapping&&state.deliver&&url.searchParams.get('talker')===group)messages.push({
        localId:oldMapping?1:2,serverId:'900000000000000042',createTime:now(),
        quote:{text,referenceServerId:wrongReference?'900000000000000002':referenceServerId},
      });
      data={messages};
    }else if(url.pathname==='/SendQuoteMsg'){
      assert.equal(options.headers['X-WeChatAgent-Account'],account);
      assert.equal(body.wxidorgid,group);
      assert.equal(body.referenceServerId,referenceServerId);
      assert.equal(body.msg,text);
      state.mapping={ret:0,operationId:body.operationId,target:group,referenceServerId,localId:oldMapping?1:2};
      if(lost)throw Error('fixture lost response');
      data=state.mapping;
    }else if(url.pathname.startsWith('/WeChatAgent/quote-deliveries/')){
      assert.equal(options.headers['X-WeChatAgent-Account'],account);
      assert.equal(url.pathname.split('/').at(-1),state.mapping.operationId);
      data=state.mapping;
    }else throw Error('Unexpected fixture route '+url.pathname);
    return Response.json(data);
  };
  const create=()=>new HookOneBot({directory,fetchImpl,receiptTimeoutMs:20,pollMs:5});
  const action=(to=target,reference=sourceId)=>({action:'send_quote_reply',params:{kind:'group',target:String(to),text,reply_to:reference,wechatagent_delivery_id:deliveryId}});
  const submits=()=>calls.filter(call=>call.path==='/SendQuoteMsg').length;
  return {create,action,submits,state,otherTarget,calls};
}

test('only original group text with a reader message ID becomes a quote candidate',async t=>{
  const adapter=fixture(t).create();
  await adapter.checkNative();
  const payload={event:'message.new',sessionId:'fixture@chatroom',groupName:'Fixture',
    talkerId:'wxid_member',type:1,rawid:sourceId,content:'original group text'};
  const incoming=adapter.incoming(payload);
  assert.equal(normalizeOneBotEvent('wechat','onebot',incoming).quoteSource,true);
  assert.equal(normalizeOneBotEvent('qq','onebot',incoming).quoteSource,undefined);
  assert.equal(adapter.incoming({...payload,rawid:'local-event'}).wechatagent.quoteSource,undefined);
  const media=adapter.incoming({...payload,type:3,image:{id:'c'.repeat(64)}});
  assert.equal(media.wechatagent.quoteSource,undefined);
  assert.equal(normalizeOneBotEvent('wechat','onebot',{...media,wechatagent:{quoteSource:true}}).quoteSource,undefined);
});

test('Hook quote requires the advertised protocol and a recent original in the same group',async t=>{
  for(const options of [{supported:false},{protocol:'unknown'},{}]){
    const f=fixture(t,options),adapter=f.create();
    const capability=await adapter.action({action:'get_quote_capability',params:f.action().params});
    const available=options.supported!==false&&options.protocol!=='unknown';
    assert.equal(capability.data.quote,available);
    const result=await adapter.action(f.action(available?f.otherTarget:undefined));
    assert.equal(result.message,available?'QUOTE_SOURCE_UNAVAILABLE':'NATIVE_QUOTE_UNSUPPORTED');
    assert.equal(f.submits(),0);
  }
});

test('Hook quote confirms the exact native operation and original server message only once',async t=>{
  const f=fixture(t),adapter=f.create();
  const confirmed=await adapter.action(f.action());
  assert.equal(confirmed.status,'ok');
  assert.equal(confirmed.data.media_type,'wechat-quote');
  assert.equal(confirmed.data.reference_server_id,referenceServerId);
  assert.equal(confirmed.data.message_id,2);
  assert.equal((await adapter.action(f.action())).data.reused,true);
  assert.equal(f.submits(),1);
});

test('a lost response is reconciled after restart and cannot be resent as text with the same ID',async t=>{
  const f=fixture(t,{lost:true,late:true});
  const first=await f.create().action(f.action());
  assert.equal(first.message,'QUOTE_DELIVERY_UNCONFIRMED');
  assert.equal(first.data.attempted,true);
  const adapter=f.create();
  const textAttempt=await adapter.action({action:'send_group_msg',params:{
    group_id:f.action().params.target,message:[{type:'text',data:{text}}],wechatagent_delivery_id:deliveryId,
  }});
  assert.equal(textAttempt.message,'TEXT_DELIVERY_ID_CONFLICT');
  f.state.deliver=true;
  assert.equal((await adapter.action(f.action())).status,'ok');
  assert.equal(f.submits(),1);
  assert.equal(f.calls.some(call=>call.path==='/SendTextMsg'),false);
});

test('a wrong reference or a pre-existing receipt cannot acknowledge a quote',async t=>{
  for(const options of [{wrongReference:true},{oldMapping:true}]){
    const f=fixture(t,options),adapter=f.create();
    assert.equal((await adapter.action(f.action())).message,'QUOTE_DELIVERY_UNCONFIRMED');
    assert.equal((await adapter.action(f.action())).message,'QUOTE_DELIVERY_UNCONFIRMED');
    assert.equal(f.submits(),1);
  }
});

test('WeChat adapter keeps an uncertain native quote from falling back to a text action',async t=>{
  const f=fixture(t,{late:true}),hook=f.create();
  const adapter=new WechatOneBotAdapter({server:{port:0}});
  adapter.server.action=async (action,params)=>{
    const result=await hook.action({action,params});
    if(result.status==='ok')return result;
    throw Object.assign(new Error(result.message),{code:result.message,data:result.data});
  };
  const target=f.action().params.target;
  assert.deepEqual(await adapter.quoteCapability({kind:'group',target}),{quote:true});
  const result=await adapter.sendReply({kind:'group',target,text,replyTo:sourceId,deliveryId});
  assert.equal(result.attempted,true);
  assert.equal(result.confirmed,false);
  assert.equal(f.submits(),1);
  assert.equal(f.calls.some(call=>call.path==='/SendTextMsg'),false);
});
