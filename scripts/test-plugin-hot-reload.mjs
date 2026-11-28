import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {once} from 'node:events';
import {setTimeout as sleep} from 'node:timers/promises';
import {createConsole} from './console-server.mjs';
import {VoiceSend,PLUGIN_RUNTIME_ROUTE} from './voice-send.mjs';
import {atomicJson,configuration,updatePlugin} from '../packages/plugin-api/catalog.mjs';
import {PLUGIN_HOT_RELOAD,hostContract} from '../packages/plugin-api/contract.mjs';
import {PluginRuntime} from '../packages/plugin-api/index.mjs';
import {PluginInstaller} from '../packages/plugin-api/installer.mjs';
import {packZip} from '../packages/plugin-api/zip.mjs';

const rootSource=path.resolve(import.meta.dirname,'..'),chat='wechat:private:123';
const tool="api.registerTool({id:'run',description:'fixture',parameters:{type:'object',properties:{}},execute:()=>({content:'ok'})});";
const synth="api.registerAction({id:'synthesize',description:'fixture',parameters:{type:'object',properties:{}},execute:()=>({ok:true})});";

function fixture(t){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'wca-plugin-hot-reload-'));
  const config=JSON.parse(fs.readFileSync(path.join(rootSource,'config/wechatagent.example.json'),'utf8'));
  config.wechat.whitelist={private:['123'],groups:[]};
  atomicJson(path.join(root,'config/wechatagent.json'),config);
  const installer=new PluginInstaller(root), cleanups=[];
  t.after(async()=>{
    for(const dispose of cleanups.reverse())await dispose();
    installer.dispose();
    fs.rmSync(root,{recursive:true,force:true,maxRetries:10,retryDelay:50});
  });
  function zip(id,{voice=false,version='1.0.0'}={}){
    const manifest={id,name:id,description:'Fixture plugin',version,apiVersion:2,host:'wechatagent',permissions:voice?['audio_synthesize']:[]};
    const source='export function setup(api){'+(voice?synth:tool)+'}';
    return packZip([{name:'plugin.json',data:JSON.stringify(manifest)},{name:'index.mjs',data:source}]).toString('base64');
  }
  function install(id,options){
    const preview=installer.inspect({name:id+'.zip',zip:zip(id,options)});
    return installer.install({...preview,replace:preview.installedVersion!==null});
  }
  function settings(enabled,permissions=[]){return {revision:configuration(root).revision,enabled,permissions,chats:[chat],settings:{}};}
  function save(id,enabled=true,permissions=[]){return updatePlugin(root,id,settings(enabled,permissions));}
  return {root,config,zip,install,save,settings,cleanups};
}

async function until(check){
  const end=Date.now()+5000;
  while(!check()&&Date.now()<end)await sleep(25);
  assert(check(),'Expected hot reload did not finish');
}

test('running host watches changes and only replaces the affected worker between turns',async t=>{
  const f=fixture(t);let busy=false;
  const runtime=new PluginRuntime({root:f.root,accountScope:'fixture',hotReload:true,canReload:()=>!busy});
  f.cleanups.push(()=>runtime.dispose());
  f.install('changed');f.install('independent');
  f.save('independent');
  await runtime.sync();
  const independent=runtime.records.get('independent').process;
  f.save('changed');
  await until(()=>runtime.isActive('changed',chat));
  const previous=runtime.records.get('changed').process;

  busy=true;
  f.install('changed',{version:'1.1.0'});
  const saved=f.save('changed');
  const pending=await runtime.applyChanges();
  assert.equal(pending.busy,true);
  assert.equal(pending.revision,null);
  assert.equal(runtime.isActive('changed',chat),false);
  await until(()=>previous.closed);
  assert.equal(runtime.isActive('changed',chat),false);
  assert.equal(runtime.records.get('independent').process,independent);

  busy=false;
  await until(()=>runtime.reloadStatus().revision===saved.revision&&runtime.isActive('changed',chat));
  assert.equal(runtime.records.get('changed').version,'1.1.0');
  assert.notEqual(runtime.records.get('changed').process,previous);
  const affected=runtime.records.get('changed').process;
  const disabled=f.save('changed',false);
  await until(()=>runtime.reloadStatus().revision===disabled.revision);
  assert.equal(affected.closed,true);
  assert.equal(runtime.records.get('independent').process,independent);
});

test('console distinguishes an applied revision, a busy host, and a legacy host needing restart',async t=>{
  const f=fixture(t);let busy=false, legacy=false, bridgeCalls=0, voicePosts=0;
  const runtime=new PluginRuntime({root:f.root,accountScope:'fixture',hotReload:true,canReload:()=>!busy});
  f.cleanups.push(()=>runtime.dispose());
  const tokenFile=path.join(f.root,'state/social-dsh-token.txt');
  fs.mkdirSync(path.dirname(tokenFile),{recursive:true});
  fs.writeFileSync(tokenFile,'fixture-dsh');
  let voiceReport;
  const app=createConsole({root:f.root,port:0,voiceCapabilities:async()=>({checked:true,decoder:true}),fetchImpl:async (input,options)=>{
    const route=new URL(input).pathname;
    const contract=hostContract();
    if(route==='/health')return Response.json({ok:true,project:'WeChatAgent',projectRoot:f.root,
      pluginRuntime:contract.runtime,pluginApiVersion:contract.apiVersion,pluginHostFeatures:contract.features});
    if(route==='/extensions'){
      bridgeCalls++;
      return Response.json(legacy?{extensions:[],busy:false}:await runtime.applyChanges());
    }
    if(route===PLUGIN_RUNTIME_ROUTE){
      if(options.method==='POST'){
        voicePosts++;
        assert.match(options.headers.Authorization,/^Bearer [a-f0-9]{64}$/);
        voiceReport={hotReload:PLUGIN_HOT_RELOAD,revision:configuration(f.root).revision,extensions:[{id:'speaker',active:true,loaded:true,reason:'已生效'}]};
      }
      return Response.json(voiceReport??{hotReload:PLUGIN_HOT_RELOAD});
    }
    return new Response('{}',{status:404});
  }});
  f.cleanups.push(()=>app.close());
  const address=await app.start(),base='http://127.0.0.1:'+address.port;
  const {token}=await fetch(base+'/api/info').then(response=>response.json());
  async function rpc(route,body){
    const response=await fetch(base+route,{method:body?'POST':'GET',headers:{'X-Console-Token':token,'Content-Type':'application/json'},body:body?JSON.stringify(body):undefined});
    assert.equal(response.status,200);
    return response.json();
  }
  f.install('bridge-tool');
  const first=await rpc('/api/plugins/bridge-tool',f.settings(true));
  assert.equal(first.activation.state,'applied');
  assert.equal(runtime.isActive('bridge-tool',chat),true);
  const oldWorker=runtime.records.get('bridge-tool').process;
  const preview=await rpc('/api/plugins/inspect',{name:'bridge-tool.zip',zip:f.zip('bridge-tool',{version:'1.1.0'})});
  const updated=await rpc('/api/plugins/install',{ticket:preview.ticket,revision:preview.revision,replace:true});
  assert.equal(updated.activation.state,'applied');
  assert.equal(oldWorker.closed,true);
  assert.equal(configuration(f.root).config.plugins['bridge-tool'].enabled,false);
  assert.equal((await rpc('/api/plugins/bridge-tool',f.settings(true))).activation.state,'applied');
  busy=true;
  const queued=await rpc('/api/plugins/bridge-tool',f.settings(false));
  assert.equal(queued.activation.state,'pending');
  assert.match(queued.activation.message,/空闲后生效/);
  assert.equal(runtime.isActive('bridge-tool',chat),false);
  busy=false;
  await until(()=>runtime.reloadStatus().revision===queued.revision);
  legacy=true;
  const old=await rpc('/api/plugins/bridge-tool',f.settings(true));
  assert.equal(old.activation.state,'restart-required');
  assert.equal(configuration(f.root).config.plugins['bridge-tool'].enabled,true);

  f.install('speaker',{voice:true});
  const before=bridgeCalls;
  const voice=await rpc('/api/plugins/speaker',f.settings(true,['audio_synthesize']));
  assert.equal(voice.activation.state,'applied');
  assert.equal(voicePosts,1);
  assert.equal(bridgeCalls,before);
  const catalog=await rpc('/api/plugins');
  assert.equal(catalog.plugins.find(item=>item.id==='speaker').statusLabel,'已开启');
});

test('voice runtime management is authenticated, status stays read-only, and reload starts a cold host',async t=>{
  const f=fixture(t),bearer='c'.repeat(64);
  fs.mkdirSync(path.join(f.root,'state'),{recursive:true});
  fs.writeFileSync(path.join(f.root,'state/voice-send.token'),bearer);
  let checked=0;
  const voice=new VoiceSend({
    directory:f.root,fetch:globalThis.fetch,reload(){},
    async checkNative(){checked++;return {account:'fixture'};},
  });
  f.cleanups.push(()=>voice.close());
  const server=http.createServer((req,res)=>{if(!voice.handle(req,res)){res.writeHead(404);res.end();}});
  server.listen(0,'127.0.0.1');await once(server,'listening');
  f.cleanups.push(()=>new Promise(resolve=>{server.closeAllConnections();server.close(resolve);}));
  const url='http://127.0.0.1:'+server.address().port+PLUGIN_RUNTIME_ROUTE;
  const post=token=>fetch(url,{method:'POST',headers:{Authorization:'Bearer '+token}});
  const get=()=>fetch(url,{headers:{Authorization:'Bearer '+bearer}}).then(response=>response.json());
  f.install('speaker',{voice:true});const saved=f.save('speaker',true,['audio_synthesize']);
  assert.equal((await post('d'.repeat(64))).status,401);
  assert.equal((await get()).revision,null);
  assert.equal(checked,0);
  assert.equal(voice.synthesis.runtime,undefined);
  const result=await post(bearer).then(response=>response.json());
  assert.equal(checked,1);
  assert.equal(result.revision,saved.revision);
  assert.equal(result.extensions.find(item=>item.id==='speaker').active,true);
  assert.equal((await get()).revision,saved.revision);
  assert.equal(checked,1);
  const disabled=f.save('speaker',false,[]);
  const stopped=await post(bearer).then(response=>response.json());
  assert.equal(stopped.revision,disabled.revision);
  assert.equal(stopped.extensions.find(item=>item.id==='speaker').loaded,false);
});
