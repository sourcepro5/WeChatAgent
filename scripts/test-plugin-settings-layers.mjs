import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {atomicJson,capabilityCandidates,configuration,pluginCatalog,pluginSettingsGeneration,scanPlugins,updatePlugin} from '../packages/plugin-api/catalog.mjs';
import {PluginRuntime} from '../packages/plugin-api/index.mjs';
import {PluginInstaller} from '../packages/plugin-api/installer.mjs';
import {packZip} from '../packages/plugin-api/zip.mjs';
import {createSettingsActionRunner} from './plugin-settings-actions.mjs';
import {createVoiceHostStatus} from './voice-host-status.mjs';
import {writeVoiceAttempt} from '../packages/plugin-api/voice-status.mjs';
import {pluginSettingSources} from '../public/console/plugins.js';

const chat='wechat:private:123';
const schema={
  limit:{type:'integer',minimum:1,maximum:20},
  token:{type:'string',secret:true},
  options:{type:'object',properties:{a:{type:'integer'},b:{type:'integer'}}},
};
const defaults={limit:4,token:'',options:{a:1,b:2}};
const source=`export function setup(api) {
  api.registerTool({id:'read',description:'fixture',parameters:{type:'object',properties:{}},execute:ctx=>({content:String(ctx.config().limit)})});
  api.registerAction({id:'probe',description:'fixture',parameters:{type:'object',properties:{}},execute:ctx=>({limit:ctx.config().limit})});
}`;

function fixture(t){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'wca-plugin-settings-layers-'));
  const filename=path.join(root,'config/plugins.json');
  atomicJson(path.join(root,'config/wechatagent.json'),{wechat:{whitelist:{private:['123'],groups:[]}}});
  const installer=new PluginInstaller(root),runtimes=[];
  t.after(async()=>{
    await Promise.all(runtimes.map(runtime=>runtime.dispose()));
    installer.dispose();
    fs.rmSync(root,{recursive:true,force:true,maxRetries:10,retryDelay:50});
  });
  function install(id,manifest={},entry=source){
    const definition={id,name:id,description:'Fixture',version:'1.0.0',apiVersion:2,host:'wechatagent',settings:defaults,configSchema:schema,...manifest};
    const bundle=packZip([{name:'plugin.json',data:JSON.stringify(definition)},{name:'index.mjs',data:entry}]);
    const preview=installer.inspect({name:id+'.zip',zip:bundle.toString('base64')});
    installer.install({...preview,replace:preview.installedVersion!==null});
  }
  function preset(id,settings){
    const {config}=configuration(root);
    config.presets??={};
    config.presets[id]=settings;
    atomicJson(filename,config);
  }
  function save(id,settings,extra={}){
    return updatePlugin(root,id,{revision:configuration(root).revision,enabled:true,permissions:[],chats:[chat],settings,...extra});
  }
  function runtime(){
    const runtime=new PluginRuntime({root,accountScope:'fixture'});
    runtimes.push(runtime);
    return runtime;
  }
  return {root,filename,install,preset,save,runtime};
}

test('legacy config stays unchanged on read and the catalog shows every effective setting source',t=>{
  const f=fixture(t);f.install('fixture');
  const old={version:1,plugins:{fixture:{enabled:true,permissions:[],chats:[chat],settings:{limit:7},generation:'old'}}};
  atomicJson(f.filename,old);
  const raw=fs.readFileSync(f.filename,'utf8');
  const original=pluginCatalog(f.root).plugins[0];
  assert.deepEqual(original.settings,{...defaults,limit:7});
  assert.deepEqual(original.settingSources,{limit:'user',token:'default',options:'default'});
  assert.equal(fs.readFileSync(f.filename,'utf8'),raw);

  f.preset('fixture',{limit:9,token:'private-preset-key',options:{a:1,b:'bad'},'private-unknown-field':'private-preset-key'});
  const layered=pluginCatalog(f.root).plugins[0];
  assert.equal(layered.settings.limit,7);
  assert.equal(layered.settings.token,'');
  assert.deepEqual(layered.settingSources,{limit:'user',token:'preset',options:'default'});
  assert.deepEqual(layered.presetWarnings,{invalidFields:['options'],unknownFields:1});
  assert(!JSON.stringify(layered).includes('private-preset-key'));
  assert(!JSON.stringify(layered).includes('private-unknown-field'));
  assert.equal(configuration(f.root).config.plugins.fixture.generation,'old');
});

test('save stores only differences and explicit resets restore preset or default values',t=>{
  const f=fixture(t);f.install('fixture');
  assert.deepEqual(configuration(f.root).config.plugins.fixture.settings,{});
  f.preset('fixture',{limit:9,token:'private-preset-key'});
  f.save('fixture',{limit:9,token:'private-user-key',options:{b:2,a:1}});
  assert.deepEqual(configuration(f.root).config.plugins.fixture.settings,{token:'private-user-key'});
  f.save('fixture',{limit:10,token:''});
  assert.deepEqual(configuration(f.root).config.plugins.fixture.settings,{limit:10,token:'private-user-key'});
  assert.throws(()=>f.save('fixture',{}, {resetSettings:['unknown']}),/恢复继承/);
  f.save('fixture',{limit:10,token:''},{resetSettings:['limit','token']});
  const stored=configuration(f.root).config;
  assert.deepEqual(stored.plugins.fixture.settings,{});
  assert.deepEqual(stored.plugins.fixture.permissions,[]);
  assert.deepEqual(stored.plugins.fixture.chats,[chat]);
  assert.equal(stored.presets.fixture.limit,9);
  const rendered=pluginCatalog(f.root).plugins[0];
  assert.equal(rendered.settings.limit,9);
  assert.equal(rendered.settings.token,'');
  assert.equal(rendered.settingSources.token,'preset');
});

test('effective preset edits retire only affected runtime workers and settings actions use the same values',async t=>{
  const f=fixture(t);f.install('fixture');f.install('independent');
  f.preset('fixture',{limit:6});
  f.save('fixture',{});f.save('independent',{});
  const runtime=f.runtime();await runtime.sync();
  const independent=runtime.records.get('independent').process,previous=runtime.records.get('fixture');
  const tool=()=>runtime.execute('fixture__read',{},{conversationKey:chat,toolCalls:0,replies:[]});
  assert.equal((await tool()).content,'6');
  f.preset('fixture',{limit:8});
  assert.equal(runtime.isActive('fixture',chat),false);
  await runtime.sync();
  assert.equal(previous.process.closed,true);
  assert.equal(runtime.records.get('independent').process,independent);
  assert.equal((await tool()).content,'8');

  const runner=createSettingsActionRunner({root:f.root,describe:()=>({ui:{settings:{actions:['probe']}}})});
  t.after(()=>runner.close());
  const packageRevision=scanPlugins(f.root).find(item=>item.id==='fixture').revision;
  assert.deepEqual(await runner.run('fixture','probe',{packageRevision}),{limit:8});
  f.save('fixture',{limit:10});
  await runtime.sync();
  const overridden=runtime.records.get('fixture').process;
  f.preset('fixture',{limit:12});
  await runtime.sync();
  assert.equal(runtime.records.get('fixture').process,overridden);
  assert.equal((await tool()).content,'10');
});

test('effective preset settings drive capability discovery and invalidate old speech diagnostics',async t=>{
  const f=fixture(t);
  const entry=`export function setup(api) {
    api.registerAction({id:'transcribe',description:'fixture',parameters:{type:'object',properties:{}},execute:()=>({ok:true,text:'fixture'})});
  }`;
  f.install('recognizer',{
    permissions:['audio_read'],requiresHostFeatures:['voice-dialogue-v1'],
    settings:{voiceMode:'separate',recognitionModel:''},
    configSchema:{voiceMode:{type:'string'},recognitionModel:{type:'string'}},
  },entry);
  f.save('recognizer',{}, {permissions:['audio_read']});
  assert.deepEqual(capabilityCandidates(f.root,'voice.transcribe@1',chat),[]);
  f.preset('recognizer',{recognitionModel:'fixture-model'});
  const [before]=capabilityCandidates(f.root,'voice.transcribe@1',chat);
  assert.equal(before.id,'recognizer');
  assert.equal(pluginSettingsGeneration(f.root,'recognizer'),before.generation);
  const runtime=f.runtime();
  assert.equal((await runtime.invokeFeature('voice.transcribe@1',{},{conversationKey:chat})).generation,before.generation);
  writeVoiceAttempt(f.root,'recognizer',{ok:true,code:'OK',stage:'complete'},before.generation);
  const status=createVoiceHostStatus({root:f.root});
  assert.equal(status.lastAttempt('recognizer').ok,true);
  f.preset('recognizer',{recognitionModel:'next-model'});
  const [after]=capabilityCandidates(f.root,'voice.transcribe@1',chat);
  assert.notEqual(after.generation,before.generation);
  assert.equal(status.lastAttempt('recognizer'),null);
  assert.equal((await runtime.invokeFeature('voice.transcribe@1',{},{conversationKey:chat})).generation,after.generation);
});

test('upgrade keeps compatible overrides and console diagnostics render failure or inheritance without leaking values',t=>{
  const f=fixture(t);f.install('fixture');
  f.preset('fixture',{limit:9});
  f.save('fixture',{limit:10,token:'private-user-key'});
  f.install('fixture',{version:'1.1.0',settings:{...defaults,limit:6}});
  const installed=configuration(f.root).config.plugins.fixture;
  assert.deepEqual(installed.settings,{limit:10,token:'private-user-key'});
  assert.equal(installed.enabled,false);
  assert.deepEqual(installed.permissions,[]);
  f.save('fixture',{});
  const [row]=pluginCatalog(f.root,[{id:'fixture',failure:true,reason:'PLUGIN_LOAD_FAILED'}]).plugins;
  assert.equal(row.statusLabel,'运行失败');
  assert.equal(row.reason,'PLUGIN_LOAD_FAILED');
  const html=pluginSettingSources(row,value=>String(value));
  assert.match(html,/用户覆盖/);
  assert.match(html,/插件默认值/);
  assert.match(html,/保存后恢复继承/);
  assert(!html.includes('private-user-key'));
  f.save('fixture',{}, {resetSettings:['limit']});
  assert.match(pluginSettingSources(pluginCatalog(f.root).plugins[0],value=>String(value)),/WCA 预设/);
});
