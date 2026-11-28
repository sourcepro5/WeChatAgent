import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {atomicJson,configuration,featurePlugins,manifest,pluginCatalog,scanPlugins,updatePlugin} from '../packages/plugin-api/catalog.mjs';
import {PluginRuntime} from '../packages/plugin-api/index.mjs';
import {PluginInstaller} from '../packages/plugin-api/installer.mjs';
import {packZip} from '../packages/plugin-api/zip.mjs';
import {hostCompatibility,hostContract} from '../packages/plugin-api/contract.mjs';
import {createSettingsActionRunner} from './plugin-settings-actions.mjs';

const chat='wechat:private:123', other='wechat:private:456';
const basic={id:'fixture',name:'Fixture',description:'Fixture plugin',version:'1.0.0',apiVersion:2,host:'wechatagent'};
const tool = "api.registerTool({id:'run',description:'fixture',parameters:{type:'object',properties:{}},execute:()=>({content:'ok'})});";
const ordinary = 'export function setup(api){'+tool+'}';

function fixture(t){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'wca-plugin-dependencies-'));
  atomicJson(path.join(root,'config/wechatagent.json'),{wechat:{whitelist:{private:['123','456'],groups:[]}}});
  const runtime=new PluginRuntime({root,accountScope:'fixture-account'});
  const installer=new PluginInstaller(root);
  const log=path.join(root,'lifecycle.log');
  t.after(async()=>{
    await runtime.dispose();
    installer.dispose();
    fs.rmSync(root,{recursive:true,force:true,maxRetries:10,retryDelay:50});
  });
  return {root,runtime,installer,log};
}

function install(f,id,description={},code=ordinary){
  const zip=packZip([{name:'plugin.json',data:JSON.stringify({...basic,id,...description})},{name:'index.mjs',data:code}]);
  const ticket=f.installer.inspect({name:id+'.zip',zip:zip.toString('base64')});
  f.installer.install({...ticket,replace:ticket.installedVersion!==null});
}

function enable(f,id,{enabled=true,permissions=[],chats=[chat]}={}){
  updatePlugin(f.root,id,{revision:configuration(f.root).revision,enabled,permissions,chats,settings:{}});
}

function lifecycle(f,id){
  const file=JSON.stringify(f.log);
  return `import fs from 'node:fs';
    export function setup(api){${tool}}
    export function activate(){fs.appendFileSync(${file},${JSON.stringify(id+':start\n')});}
    export function deactivate(){fs.appendFileSync(${file},${JSON.stringify(id+':stop\n')});}
  `;
}

function events(f){
  return fs.existsSync(f.log)?fs.readFileSync(f.log,'utf8').trim().split('\n'):[];
}

test('manifest capability versions are validated while v2 packages keep their original fields',()=>{
  assert.equal(manifest(basic).requires,undefined);
  assert(manifest({...basic,requires:[]}).requiresHostFeatures.includes('plugin-dependencies-v1'));
  const item=manifest({...basic,provides:['demo.format@1','demo.format@2'],requires:['chat.tools@^1','demo.engine@>=1 <3']});
  assert.deepEqual(item.requires,['chat.tools@^1','demo.engine@>=1 <3']);
  assert(item.requiresHostFeatures.includes('plugin-dependencies-v1'));
  assert.equal(hostCompatibility(item,hostContract()).compatible,true);
  const old={...hostContract(),features:hostContract().features.filter(name=>name!=='plugin-dependencies-v1')};
  assert.equal(hostCompatibility(item,old).compatible,false);
  assert.throws(()=>manifest({...basic,provides:['demo.format@^1']}),/无效的版本范围/);
  assert.throws(()=>manifest({...basic,requires:['demo.format@>=3 <2']}),/无效的版本范围/);
  assert.throws(()=>manifest({...basic,requires:['demo.format@1','demo.format@^2']}),/重复/);
  assert.throws(()=>manifest({...basic,provides:['chat.tools@1']}),/宿主已定义/);
  assert.throws(()=>manifest({...basic,provides:['voice.transcribe@1']}),/权限/);
  assert.doesNotThrow(()=>manifest({...basic,provides:['voice.transcribe@1'],permissions:['audio_read']}));
});

test('a dependent waits, starts after its provider, and restarts on version-compatible replacement',async t=>{
  const f=fixture(t),r=f.runtime;
  install(f,'a-client',{requires:['demo.format@>=1 <3','chat.tools@^1']},lifecycle(f,'client'));
  install(f,'independent');
  enable(f,'a-client',{chats:[chat,other]});
  enable(f,'independent');
  await r.sync();
  assert.deepEqual(events(f),[]);
  const status=pluginCatalog(f.root,r.list()).plugins.find(item=>item.id==='a-client');
  assert.equal(status.statusLabel,'等待依赖');
  assert.equal(status.dependency.code,'PLUGIN_DEPENDENCY_MISSING');
  const independent=r.records.get('independent').process;

  install(f,'z-provider',{provides:['demo.format@1']},lifecycle(f,'first'));
  enable(f,'z-provider');
  await r.sync();
  assert.deepEqual(events(f),['first:start','client:start']);
  assert.equal(r.isActive('a-client',chat),true);
  assert.equal(r.isActive('a-client',other),false);
  const previous=r.records.get('a-client'), revision=r.bindingRevision(chat);

  install(f,'z-replacement',{provides:['demo.format@2']},lifecycle(f,'second'));
  enable(f,'z-provider',{enabled:false});
  enable(f,'z-replacement');
  await r.sync();
  assert.deepEqual(events(f),['first:start','client:start','client:stop','first:stop','second:start','client:start']);
  assert.equal(r.records.get('a-client').generation,previous.generation);
  assert.notEqual(r.records.get('a-client').epoch,previous.epoch);
  assert.notEqual(r.bindingRevision(chat),revision);
  assert.equal(r.records.get('independent').process,independent);
});

test('ambiguous providers and cycles wait without mounting dependent code',async t=>{
  const f=fixture(t),r=f.runtime;
  install(f,'first',{provides:['demo.format@1','demo.format@2']});
  install(f,'second',{provides:['demo.format@2']});
  install(f,'conflict',{requires:['demo.format@>=1 <3']},lifecycle(f,'conflict'));
  install(f,'cycle-a',{provides:['demo.alpha@1'],requires:['demo.beta@1']},lifecycle(f,'cycle-a'));
  install(f,'cycle-b',{provides:['demo.beta@1'],requires:['demo.alpha@1']},lifecycle(f,'cycle-b'));
  for(const id of ['first','second','conflict','cycle-a','cycle-b'])enable(f,id);
  await r.sync();
  const states=new Map(r.list().map(item=>[item.id,item]));
  assert.deepEqual(events(f),[]);
  assert.deepEqual(states.get('conflict').dependency,{
    code:'PLUGIN_DEPENDENCY_CONFLICT',capability:'demo.format@>=1 <3',providers:['first','second'],
  });
  for(const id of ['cycle-a','cycle-b'])assert.equal(states.get(id).dependency.code,'PLUGIN_DEPENDENCY_CYCLE');
  enable(f,'second',{enabled:false});
  await r.sync();
  assert.deepEqual(events(f),['conflict:start']);
  assert.equal(r.isActive('conflict',chat),true);
});

test('a provider crash revokes its dependent registrations before the next invocation',async t=>{
  const f=fixture(t),r=f.runtime;
  install(f,'provider',{provides:['demo.format@1']},ordinary.replace("()=>({content:'ok'})",'()=>process.exit(17)'));
  install(f,'client',{requires:['demo.format@1']});
  enable(f,'provider');enable(f,'client');await r.sync();
  const turn={conversationKey:chat,toolCalls:0,replies:[]};
  await assert.rejects(r.execute('provider__run',{},turn),/PLUGIN_PROCESS_EXITED/);
  assert.equal(r.isActive('client',chat),false);
  assert.equal(r.toolDefinitions(chat).length,0);
  await assert.rejects(r.execute('client__run',{},turn),/PLUGIN_TOOL_UNAVAILABLE/);
  await r.sync();
  assert.equal(r.list().find(item=>item.id==='client').dependency.code,'PLUGIN_DEPENDENCY_NOT_RUNNING');
});

test('legacy action features supply dependencies only when the worker actually registers the action',async t=>{
  const f=fixture(t),r=f.runtime;
  install(f,'voice-provider',{permissions:['audio_read']});
  install(f,'client',{requires:['voice.transcribe@1']});
  enable(f,'voice-provider',{permissions:['audio_read']});
  enable(f,'client');
  await r.sync();
  assert.equal(r.list().find(item=>item.id==='client').dependency.code,'PLUGIN_DEPENDENCY_NOT_RUNNING');
  const source="export function setup(api){api.registerAction({id:'transcribe',description:'fixture',parameters:{type:'object',properties:{}},execute:()=>({ok:true,text:'fixture'})});}";
  install(f,'voice-provider',{permissions:['audio_read']},source);
  enable(f,'voice-provider',{permissions:['audio_read']});
  await r.sync();
  assert.equal(r.isActive('client',chat),true);
});

test('configured feature discovery does not widen the dependency chat grants',async t=>{
  const f=fixture(t),r=f.runtime;
  const source="export function setup(api){api.registerAction({id:'transcribe',description:'fixture',parameters:{type:'object',properties:{}},execute:()=>({ok:true,text:'fixture'})});}";
  install(f,'voice-client',{permissions:['audio_read'],requires:['demo.input@1']},source);
  enable(f,'voice-client',{permissions:['audio_read'],chats:[chat,other]});
  assert.deepEqual(featurePlugins(f.root,'voice.transcribe@1',chat),[]);
  install(f,'provider',{provides:['demo.input@1']});
  enable(f,'provider');
  assert.deepEqual(featurePlugins(f.root,'voice.transcribe@1',other),[]);
  assert.deepEqual(featurePlugins(f.root,'voice.transcribe@1',chat).map(item=>item.id),['voice-client']);
  await r.sync();
  assert.deepEqual(await r.invokeFeature('voice.transcribe@1',{},{conversationKey:other}),{handled:false});
  assert.equal((await r.invokeFeature('voice.transcribe@1',{},{conversationKey:chat})).handled,true);
});

test('settings probes can run while runtime activation is still waiting for dependencies',async t=>{
  const f=fixture(t),r=f.runtime;
  const source=`import fs from 'node:fs';
    export function setup(api){api.registerAction({id:'probe',description:'probe',parameters:{type:'object',properties:{}},execute:()=>({ok:true})});}
    export function activate(){fs.writeFileSync(${JSON.stringify(f.log)},'activated');}
  `;
  install(f,'client',{requires:['demo.format@1']},source);
  enable(f,'client');await r.sync();
  const runner=createSettingsActionRunner({root:f.root,describe:()=>({ui:{settings:{actions:['probe']}}})});
  t.after(()=>runner.close());
  const packageRevision=scanPlugins(f.root)[0].revision;
  assert.deepEqual(await runner.run('client','probe',{packageRevision}),{ok:true});
  assert.equal(fs.existsSync(f.log),false);
  assert.equal(r.list().find(item=>item.id==='client').dependency.code,'PLUGIN_DEPENDENCY_MISSING');
});
