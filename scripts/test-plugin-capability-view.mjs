import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createInterface} from 'node:readline';
import {atomicJson,capabilityCandidates,configuration,featurePlugins,updatePlugin} from '../packages/plugin-api/catalog.mjs';
import {PluginInstaller} from '../packages/plugin-api/installer.mjs';
import {packZip} from '../packages/plugin-api/zip.mjs';

const chat='wechat:private:123', other='wechat:private:456', capability='voice.transcribe@1';
const source = "export function setup(api){api.registerAction({id:'transcribe',description:'fixture',parameters:{type:'object',properties:{}},execute:()=>({ok:true,text:'fixture'})});}";

function fixture(t){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'wca-capability-view-'));
  const installer=new PluginInstaller(root);
  t.after(()=>{
    installer.dispose();
    fs.rmSync(root,{recursive:true,force:true,maxRetries:10,retryDelay:50});
  });
  atomicJson(path.join(root,'config/wechatagent.json'),{wechat:{whitelist:{private:['123','456'],groups:[]}}});
  function install(id,manifest={},code=source){
    const metadata={id,name:id,description:'Fixture plugin',version:'1.0.0',apiVersion:2,host:'wechatagent',permissions:['audio_read'],...manifest};
    const zip=packZip([{name:'plugin.json',data:JSON.stringify(metadata)},{name:'index.mjs',data:code}]);
    const preview=installer.inspect({name:id+'.zip',zip:zip.toString('base64')});
    installer.install({...preview,replace:preview.installedVersion!==null});
  }
  function save(id,{enabled=true,permissions=['audio_read'],chats=[chat]}={}){
    updatePlugin(root,id,{revision:configuration(root).revision,enabled,permissions,chats,settings:{}});
  }
  return {root,install,save};
}

test('warm capability queries reuse manifests while newly saved chat grants and whitelist apply immediately',t=>{
  const f=fixture(t);
  f.install('recognizer');f.save('recognizer');
  const read=fs.readFileSync;
  let manifests=0;
  t.mock.method(fs,'readFileSync',function(file,...args){
    if(typeof file==='string'&&path.basename(file)==='plugin.json')manifests++;
    return read.call(this,file,...args);
  });
  const first=capabilityCandidates(f.root,capability,chat);
  assert.equal(first.length,1);
  first[0].id='tampered';
  const initialReads=manifests;
  assert(initialReads>0);
  assert.deepEqual(featurePlugins(f.root,'voice-input-v1',chat),[
    {id:'recognizer',generation:configuration(f.root).config.plugins.recognizer.generation},
  ]);
  assert.equal(manifests,initialReads);
  f.save('recognizer',{chats:[other]});
  assert.deepEqual(capabilityCandidates(f.root,capability,chat),[]);
  assert.equal(capabilityCandidates(f.root,capability,other).length,1);
  atomicJson(path.join(f.root,'config/wechatagent.json'),{wechat:{whitelist:{private:['123'],groups:[]}}});
  assert.deepEqual(capabilityCandidates(f.root,capability,other),[]);
});

test('an entry edit and a package replacement change the selected capability revision',t=>{
  const f=fixture(t);
  f.install('recognizer');f.save('recognizer');
  const [previous]=capabilityCandidates(f.root,capability,chat);
  fs.appendFileSync(path.join(f.root,'plugins/recognizer/index.mjs'),'\n// updated fixture\n');
  const [edited]=capabilityCandidates(f.root,capability,chat);
  assert.equal(edited.generation,previous.generation);
  assert.notEqual(edited.revision,previous.revision);
  f.install('recognizer',{version:'1.1.0'});
  assert.deepEqual(capabilityCandidates(f.root,capability,chat),[]);
  f.save('recognizer');
  const [replacement]=capabilityCandidates(f.root,capability,chat);
  assert.notEqual(replacement.revision,edited.revision);
  assert.notEqual(replacement.generation,previous.generation);
});

test('a warm dependency plan avoids rescanning source and tracks changes in transitive grants',t=>{
  const f=fixture(t);
  f.install('format',{permissions:[],provides:['demo.format@1']});
  f.install('recognizer',{requires:['demo.format@1']});
  f.save('format',{permissions:[]});f.save('recognizer');
  const read=fs.readFileSync;
  let entryReads=0;
  t.mock.method(fs,'readFileSync',function(file,...args){
    if(typeof file==='string'&&path.basename(file)==='index.mjs')entryReads++;
    return read.call(this,file,...args);
  });
  const [before]=capabilityCandidates(f.root,capability,chat);
  const initial=entryReads;
  assert(initial>0);
  assert.deepEqual(capabilityCandidates(f.root,capability,chat),[before]);
  assert.equal(entryReads,initial);
  f.save('format',{permissions:[],chats:[other]});
  assert.deepEqual(capabilityCandidates(f.root,capability,chat),[]);
  f.save('format',{permissions:[]});
  const [after]=capabilityCandidates(f.root,capability,chat);
  assert.equal(after.generation,before.generation);
  assert.notEqual(after.revision,before.revision);
});

test('two live processes with warm lookups observe the same grant, replacement and unload',async t=>{
  const f=fixture(t);
  f.install('recognizer');f.save('recognizer');
  const marker=path.join(f.root,'worker-started');
  const moduleUrl=new URL('../packages/plugin-api/catalog.mjs',import.meta.url).href;
  const program=`
    import {capabilityCandidates} from ${JSON.stringify(moduleUrl)};
    import {createInterface} from 'node:readline';
    import process from 'node:process';
    for await (const line of createInterface({input:process.stdin,crlfDelay:Infinity})) {
      const {root,name,key}=JSON.parse(line);
      console.log(JSON.stringify(capabilityCandidates(root,name,key)));
    }
  `;
  function start(){
    const child=spawn(process.execPath,['--input-type=module','-e',program],{stdio:['pipe','pipe','ignore'],windowsHide:true});
    const closed=once(child,'exit');closed.catch(()=>{});
    const lines=createInterface({input:child.stdout});
    t.after(async()=>{
      lines.close();
      child.stdin.end();
      try{child.kill();}catch{}
      await closed;
    });
    return {
      pid:child.pid,
      async query(){
        const response=Promise.race([once(lines,'line'),closed.then(()=>{throw Error('Capability reader exited');})]);
        child.stdin.write(JSON.stringify({root:f.root,name:capability,key:chat})+'\n');
        const [line]=await response;
        return JSON.parse(line);
      },
    };
  }
  const readers=[start(),start()];
  assert.notEqual(readers[0].pid,readers[1].pid);
  async function matching(){
    const both=await Promise.all(readers.map(reader=>reader.query()));
    assert.deepEqual(both[0],both[1]);
    return both[0];
  }
  const [before]=await matching();
  assert.equal(before.id,'recognizer');
  f.save('recognizer',{chats:[other]});
  assert.deepEqual(await matching(),[]);
  const newSource=`import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(marker)},'worker'); ${source}`;
  f.install('recognizer',{version:'1.1.0'},newSource);f.save('recognizer');
  const [after]=await matching();
  assert.notEqual(after.revision,before.revision);
  assert.equal(fs.existsSync(marker),false);
  f.save('recognizer',{enabled:false});
  assert.deepEqual(await matching(),[]);
});
