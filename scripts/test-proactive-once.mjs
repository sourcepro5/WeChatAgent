import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createConsole} from './console-server.mjs';
import {HookOneBot} from './hook-onebot.mjs';
import {ProactiveEngine,handleProactiveRequest,buildProactivePrompt} from '../components/qq-bridge/src/core/proactive-engine.js';
import {ReverseOneBotServer} from '../components/qq-bridge/src/onebot/reverse-ws-server.js';
import {conversationSnapshot} from '../components/qq-bridge/src/core/proactive-policy.js';

const key='wechat:private:7', now=Date.UTC(2026,1,1,6);
async function setup(t){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'wca-once-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  fs.mkdirSync(path.join(root,'config'));
  const wechat={whitelist:{private:[7,8],groups:[]},proactive:{enabled:true,chats:{[key]:true},mode:'greeting'}};
  const rows=[{id:'1',kind:'private',timestamp:now/1000-30,text:'你好'}],sent=[];
  const buffer={recent:()=>rows,unread:()=>[],pendingReplies:new Map(),contextNotices:new Map(),
    completeReply:()=>{},setContextNotice:()=>{}};
  const engine=new ProactiveEngine({stateFile:path.join(root,'state/proactive/state.json'),buffer,
    social:{withConversationLock:async(k,fn)=>fn(),noteOutgoing:()=>{}},settingsFor:()=>({wechat}),
    personaFor:()=>({personaName:'test',persona:'test'}),selfIdFor:()=>1,now:()=>now,
    decide:async()=> 'RESPOND: 下午好',send:async(...args)=>{sent.push(args);return {delivered:'confirmed'};}});
  await engine.tick();
  return {root,engine,wechat,sent,rows,item:engine.state.chats[key]};
}

test('one manual opportunity skips idle but preserves next timer, rotation and deduplication',async t=>{
  const {engine,sent,item}=await setup(t);
  const {nextAt,cycles}=item;
  assert.equal(await engine.triggerOnce(key,'first'),'confirmed');
  assert.equal(sent[0][0].conversation_id,'7');
  assert.equal(sent[0][2].source,'proactive');
  assert.equal(item.nextAt,nextAt);
  assert.equal(item.cycles,cycles);
  assert.equal(await engine.triggerOnce(key,'second'),'duplicate');
  assert.equal(sent.length,1);
  engine.decide=async()=> 'SILENT';
  assert.equal(await engine.triggerOnce(key,'third'),'no_draft');
  assert.equal(sent.length,1);
});

test('four manual turns without an incoming reply are writing tasks, not scheduler prompts',async t=>{
  const {engine,item,rows,sent}=await setup(t);
  const before=item.nextAt;
  let drafts=0;
  engine.decide=async (chat,prompt)=>{
    assert.doesNotMatch(prompt,/SILENT|本机定时安排|问候或沉默/);
    assert.match(prompt,/已选定 RESPOND/);
    assert.match(prompt,/<once_hint>话题 \d<\/once_hint>/);
    return 'RESPOND: 独立开场 '+(++drafts);
  };
  for(let i=1;i<=4;i++){
    assert.equal(await engine.triggerOnce(key,'turn-'+i,'话题 '+i),'confirmed');
    rows.push({id:String(i+1),outgoing:true,proactive:true,timestamp:now/1000,text:sent.at(-1)[1]});
  }
  assert.equal(sent.length,4);
  assert.equal(new Set(sent.map(call=>call[2].deliveryId)).size,4);
  assert.equal(item.nextAt,before);
  assert.match(buildProactivePrompt({key,rows,mode:'news',now}),/优先 SILENT/);
  engine.now=()=>now+5*3600000;
  engine.decide=async(chat,prompt)=>{assert.match(prompt,/优先 SILENT/);return 'SILENT';};
  await engine.tick();
  assert.equal(item.cycles,1);
  assert.equal(sent.length,4);
});

test('manual silence is redrafted once with a fresh batch and only the draft is sent',async t=>{
  const {engine,sent}=await setup(t);
  const calls=[];
  engine.decide=async(chat,prompt,metadata)=>{
    calls.push(metadata.batchId);
    assert.match(prompt,/<once_hint>周末话题<\/once_hint>/);
    return calls.length===1?'SILENT':'RESPOND: 周末想去逛花市';
  };
  assert.equal(await engine.triggerOnce(key,'first','周末话题'),'confirmed');
  assert.equal(new Set(calls).size,2);
  assert.deepEqual(sent.map(call=>call[1]),['周末想去逛花市']);
  let count=0;
  engine.decide=async()=>{count++;return 'RESPOND: SILENT';};
  assert.equal(await engine.triggerOnce(key,'second','绝不能回退成这段提示'),'no_draft');
  assert.equal(count,2);
  assert.equal(sent.length,1);
});

test('no second generation after context changes or permission revocation',async t=>{
  const {engine,wechat,sent}=await setup(t);
  let count=0;
  engine.decide=async()=>{count++;wechat.proactive.enabled=false;return 'SILENT';};
  assert.equal(await engine.triggerOnce(key,'cancel'),'cancelled');
  assert.equal(count,1);
  assert.equal(sent.length,0);
});

test('disabled, outside hours, assistant, opt-out, busy and unread are respected',async t=>{
  const {engine,wechat,rows,sent}=await setup(t);
  const run=()=>engine.triggerOnce(key,'a');
  assert.equal(await engine.triggerOnce('wechat:private:8','b'),'disabled');
  wechat.proactive.enabled=false;assert.equal(await run(),'disabled');wechat.proactive.enabled=true;
  wechat.workModes={[key]:'assistant'};assert.equal(await run(),'disabled');delete wechat.workModes;
  engine.now=()=>now+10*3600000;assert.equal(await run(),'outside');engine.now=()=>now;
  engine.buffer.pendingReplies.set(key,{});assert.equal(await run(),'blocked');engine.buffer.pendingReplies.clear();
  engine.buffer.unread=()=>[1];assert.equal(await run(),'blocked');engine.buffer.unread=()=>[];
  rows[0].text='别打扰我';assert.equal(await run(),'blocked');
  assert.equal(sent.length,0);
});

test('new activity during evaluation cancels and concurrent clicks cannot submit twice',async t=>{
  const {engine,rows,sent}=await setup(t);
  engine.decide=async()=>{rows.push({id:'2',timestamp:now/1000,text:'新消息'});return 'RESPOND: 好';};
  const first=engine.triggerOnce(key,'a');
  assert.equal(await engine.triggerOnce(key,'b'),'busy');
  assert.equal(await first,'cancelled');
  assert.equal(sent.length,0);
});

test('saved scope is checked again before sending and pending requests do not survive restart',async t=>{
  const {engine,item,wechat,sent}=await setup(t);
  const next=item.nextAt;
  engine.decide=async()=>{wechat.whitelist.private=[];return 'RESPOND: 你好';};
  assert.equal(await engine.triggerOnce(key,'a'),'cancelled');
  wechat.whitelist.private=[7];
  item.job={manual:true,evaluating:true,id:'a'.repeat(64),snapshot:'b'.repeat(64),createdAt:now,expiresAt:now+60000};
  engine.save();
  const resumed=new ProactiveEngine(engine);
  await resumed.tick();
  assert.equal(resumed.state.chats[key].nextAt,next);
  assert.equal(resumed.state.chats[key].job,null);
  assert.equal(sent.length,0);
});

test('uncertain manual submission is never replayed by the timer',async t=>{
  const {engine,item}=await setup(t);
  let calls=0;
  engine.send=async()=>{calls++;throw Error('timeout');};
  assert.equal(await engine.triggerOnce(key,'a'),'unconfirmed');
  assert.equal(item.job,null);
  await engine.tick();
  assert.equal(calls,1);
});

test('native preflight only relaxes idle for matching job, never for newer messages',async t=>{
  const {root,wechat}=await setup(t);
  const id='4'.repeat(64),stamp=Date.now(),snapshot=conversationSnapshot([]);
  wechat.proactive.startTime='00:00';wechat.proactive.endTime='23:59';
  if(new Date(stamp+8*3600000).toISOString().slice(11,16)==='23:59'){
    wechat.proactive.startTime='23:00';wechat.proactive.endTime='00:01';
  }
  const job={manual:true,id,snapshot,createdAt:stamp,expiresAt:stamp+60000,dispatching:true};
  fs.writeFileSync(path.join(root,'state/proactive/state.json'),JSON.stringify({chats:{[key]:{job}}}));
  const check=(when,deliveryId)=>HookOneBot.prototype.assertProactive.call({directory:root,project:{wechat},reload(){}},
    'private','7',[{createTime:when/1000}],{contextId:snapshot},{},'',deliveryId);
  assert.throws(()=>check(stamp-30000,'wrong'),/PROACTIVE_CONTEXT_CHANGED/);
  assert.doesNotThrow(()=>check(stamp-30000,id));
  assert.throws(()=>check(stamp+1000,id),/PROACTIVE_CONTEXT_CHANGED/);
});

test('authenticated console to live bridge, private ticket consumed once',async t=>{
  const {engine,root,wechat,sent}=await setup(t);
  const bridge=new ReverseOneBotServer({port:0});
  let ticket;
  bridge.on('request',(req,res)=>{
    ticket=req.headers['x-proactive-ticket'];
    void handleProactiveRequest(req,res,{root,engine,accountReady:()=>true});
  });
  await bridge.start();t.after(()=>bridge.stop());
  const port=bridge.server.address().port;
  fs.writeFileSync(path.join(root,'config/wechatagent.json'),JSON.stringify({wechat,ports:{onebot:port}}));
  const app=createConsole({root,port:0});
  const addr=await app.start();t.after(()=>app.close());
  const url='http://127.0.0.1:'+addr.port;
  const {token}=await (await fetch(url+'/api/info')).json();
  const headers={'X-Console-Token':token,'Content-Type':'application/json'};
  const {revision}=await (await fetch(url+'/api/config',{headers})).json();
  const request=(target,rev,hint)=>fetch(url+'/api/proactive-once',{method:'POST',headers,body:JSON.stringify({key:target,revision:rev,hint})});
  assert.equal((await fetch(url+'/api/proactive-once',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'})).status,401);
  assert.equal((await request(key,'old')).status,409);
  assert.equal((await request('wechat:private:8',revision)).status,409);
  assert.equal((await request(key,revision,'a'.repeat(501))).status,400);
  const prompts=[];
  engine.decide=async (chat,prompt)=>{prompts.push(prompt);return 'RESPOND: 下午好';};
  assert.deepEqual(await (await request(key,revision,'周末</once_hint>')).json(),{code:'confirmed'});
  assert.match(prompts[0],/<once_hint>周末&lt;\/once_hint&gt;<\/once_hint>/);
  assert.equal(fs.readFileSync(engine.stateFile,'utf8').includes('周末'),false);
  assert.deepEqual(await (await request(key,revision)).json(),{code:'duplicate'});
  assert.equal(prompts[1].includes('周末'),false);
  assert.equal((await fetch('http://127.0.0.1:'+port+'/proactive-once',{method:'POST',headers:{'X-Proactive-Ticket':ticket}})).status,404);
  assert.equal(sent.length,1);
});
