import {createHash} from 'node:crypto';
import {CAPABILITIES,CONTRACT_REVISION,capabilityDefinition,featureConfigured,requiredHostFeatures} from './contract.mjs';
import {pluginPreset,resolvePluginSettings} from './settings.mjs';

const references = /^([a-z][\w-]*(?:\.[a-zA-Z][\w-]*)+)@(\^?[1-9]\d{0,5}|>=[1-9]\d{0,5} <[1-9]\d{0,5})$/;
const hostNames = new Set(Object.keys(CAPABILITIES).map(name => name.split('@')[0]));

function parseReference(source) {
  const [, name, range] = references.exec(source);
  if (range.startsWith('>=')) {
    const [min,max] = range.match(/\d+/g).map(Number);
    return {source,name,min,max};
  }
  const min = Number(range.replace(/^\^/, ''));
  return {source,name,min,max:min+1};
}

export function validateCapabilityDeclarations(item) {
  for (const field of ['provides','requires']) {
    if (item[field] === undefined) continue;
    const values = item[field];
    if (!Array.isArray(values) || values.length > 16 ||
      values.some(ref => typeof ref !== 'string' || ref.length > 96 || !references.test(ref))) {
      throw new Error(field + ' 需要使用能力名@主版本，requires 也接受 ^1 或 >=1 <3 形式。');
    }
    const seen = new Set();
    for (const ref of values) {
      const {name,min,max} = parseReference(ref);
      const unique = field === 'provides' ? ref : name;
      if (min >= max || seen.has(unique) || field === 'provides' && ref !== name+'@'+min) {
        throw new Error(field + ' 包含重复能力或无效的版本范围。');
      }
      seen.add(unique);
      if (field === 'provides' && hostNames.has(name)) {
        const definition = capabilityDefinition(ref);
        if (definition?.kind !== 'action' || !requiredHostFeatures(item).includes(definition.feature) ||
          !item.permissions?.includes(definition.permission)) {
          throw new Error('提供宿主已定义的能力需声明对应动作能力和权限。');
        }
      }
    }
  }
}

function dependencyProblem(code, capability, providers) {
  return {code,capability,...(providers ? {providers} : {})};
}

export function waitingForProvider(binding) {
  return dependencyProblem('PLUGIN_DEPENDENCY_NOT_RUNNING',binding.requirement,[binding.providerId]);
}

export function dependencyMessage({code,capability,providers = []}) {
  if (code === 'PLUGIN_DEPENDENCY_CONFLICT') return '能力依赖有多个提供方：'+capability+'（'+providers.join('、')+'）';
  if (code === 'PLUGIN_DEPENDENCY_CYCLE') return '能力依赖链存在循环：'+capability;
  if (code === 'PLUGIN_DEPENDENCY_NOT_RUNNING') return '等待依赖启动：'+capability+'（'+providers.join('、')+'）';
  return '当前宿主缺少依赖：'+capability;
}

export function planDependencies(catalog, settings, {accountBound, toolHost, presets}) {
  const providers = new Map();
  const all = new Map();
  const definitions = Object.values(CAPABILITIES);
  function add(ref, providerId, action) {
    const {name,min:version} = parseReference(ref);
    if (!providers.has(name)) providers.set(name,[]);
    providers.get(name).push({ref,version,providerId,action});
  }
  if (toolHost) for (const definition of definitions) {
    if (definition.kind !== 'action') add(definition.name,null);
  }
  for (const item of catalog) {
    const setting = settings[item.id];
    const layered = resolvePluginSettings(item,setting,pluginPreset(presets,item.id));
    const eligible = !item.invalid && setting?.enabled === true && (!item.requiresAccount || accountBound) &&
      item.permissions.every(permission => setting.permissions?.includes(permission));
    all.set(item.id,{item,setting,eligible,generation:layered.generation,bindings:[],waiting:null,epoch:null});
    if (!eligible) continue;
    for (const ref of item.provides ?? []) {
      if (!hostNames.has(parseReference(ref).name)) add(ref,item.id);
    }
    for (const definition of definitions) {
      if (definition.kind === 'action' && setting.permissions?.includes(definition.permission) &&
        featureConfigured(item,setting,definition.feature,layered.values)) add(definition.name,item.id,definition.action);
    }
  }
  for (const entry of all.values()) {
    if (!entry.eligible) continue;
    for (const ref of entry.item.requires ?? []) {
      const {name,min,max} = parseReference(ref);
      const matches = new Map();
      for (const provider of providers.get(name) ?? []) {
        if (provider.version >= min && provider.version < max &&
          (!matches.has(provider.providerId) || matches.get(provider.providerId).version < provider.version)) {
          matches.set(provider.providerId,provider);
        }
      }
      if (matches.size !== 1) {
        entry.waiting = matches.size
          ? dependencyProblem('PLUGIN_DEPENDENCY_CONFLICT',ref,[...matches.keys()].sort())
          : dependencyProblem('PLUGIN_DEPENDENCY_MISSING',ref);
        break;
      }
      entry.bindings.push({...matches.values().next().value,requirement:ref});
    }
  }
  const order = [], pending = new Map(all);
  while (pending.size) {
    let progressed = false;
    for (const [id,entry] of pending) {
      if (!entry.waiting && entry.bindings.some(binding => pending.has(binding.providerId))) continue;
      const unavailable = entry.bindings.find(binding => binding.providerId && all.get(binding.providerId).waiting);
      if (!entry.waiting && unavailable) entry.waiting = waitingForProvider(unavailable);
      const epochs = entry.bindings.map(binding => [binding.ref,binding.providerId,
        binding.providerId ? all.get(binding.providerId).epoch : CONTRACT_REVISION]);
      entry.epoch = createHash('sha256').update(JSON.stringify([
        entry.item.revision,entry.item.version,entry.generation,epochs,entry.waiting,
      ])).digest('hex');
      order.push(entry);
      pending.delete(id);
      progressed = true;
    }
    if (progressed) continue;
    for (const entry of pending.values()) {
      const binding = entry.bindings.find(item => pending.has(item.providerId));
      entry.waiting = dependencyProblem('PLUGIN_DEPENDENCY_CYCLE',binding.requirement);
      order.push(entry);
    }
    break;
  }
  return {entries:all,order};
}
