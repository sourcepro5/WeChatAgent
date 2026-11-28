import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {validateValue} from '../extension-runtime/catalog.mjs';

export function pluginPreset(presets,id){
  return presets&&Object.hasOwn(presets,id)?presets[id]:undefined;
}

export function settingDifferences(inherited,overrides){
  return Object.fromEntries(Object.entries(overrides).filter(([key,value])=>
    !Object.hasOwn(inherited,key)||!isDeepStrictEqual(value,inherited[key])));
}

function canonical(value){
  if(Array.isArray(value))return value.map(canonical);
  if(!value||typeof value!=='object')return value;
  return Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key])]));
}

export function resolvePluginSettings(item,saved,preset){
  const defaults=item.settings??{},schema=item.configSchema??{},overrides=saved?.settings??{};
  const inherited={...defaults};
  const sources=Object.fromEntries(Object.keys(defaults).map(key=>[key,'default']));
  const invalidFields=[];
  let unknownFields=0;
  for(const [key,value] of Object.entries(preset??{})){
    if(!Object.hasOwn(schema,key)){unknownFields++;continue;}
    try{
      validateValue(value,schema[key]);
      if(item.schedule?.timeSetting===key&&!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value))throw Error('invalid preset schedule');
    }
    catch{invalidFields.push(key);continue;}
    inherited[key]=value;
    sources[key]='preset';
  }
  const activePreset=Object.fromEntries(Object.keys(sources)
    .filter(key=>sources[key]==='preset'&&!Object.hasOwn(overrides,key)&&!isDeepStrictEqual(defaults[key],inherited[key]))
    .map(key=>[key,inherited[key]]));
  const generation=Object.keys(activePreset).length
    ?createHash('sha256').update(JSON.stringify(['plugin-preset-v1',saved?.generation,canonical(activePreset)])).digest('hex')
    :saved?.generation;
  for(const key of Object.keys(overrides))sources[key]='user';
  return {inherited,values:{...inherited,...overrides},sources,generation,invalidFields,unknownFields};
}

export function effectiveSettingsGeneration(item,saved,preset){
  return preset?resolvePluginSettings(item,saved,preset).generation:saved?.generation;
}
