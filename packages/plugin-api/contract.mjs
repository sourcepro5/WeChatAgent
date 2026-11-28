// Pure shared data: installer, runtime, worker, DSH health and console UI use it.
export const API_VERSION = 2;
export const HOST_RUNTIME = 'isolated-v2';
export const CONTRACT_REVISION = 'wechatagent-plugin-v2.7';
export const PLUGIN_HOT_RELOAD = 'revision-v2';
const DEPENDENCY_FEATURE = 'plugin-dependencies-v1';
export const PERMISSION_LABELS = Object.freeze({
  storage: '保存插件数据',
  history_read: '读取当前聊天历史',
  web_fetch: '访问公开网页',
  reply: '申请发送当前聊天回复',
  documents: '保存日记等独立文档',
  persona_read: '读取当前聊天人格',
  model_generate: '独立调用当前模型（会产生消耗）',
  schedule: '按设置的每日时间执行',
  audio_read: '读取当前微信语音（语音识别插件会上传至所配置的 API）',
  audio_synthesize: '使用已配置的语音服务生成微信语音',
});
export const PERMISSIONS = Object.freeze(Object.keys(PERMISSION_LABELS));
export const FEATURE_LABELS = Object.freeze({
  'actions-v1': '宿主动作',
  'documents-v1': '独立文档',
  'persona-read-v1': '当前人设读取',
  'model-utility-v1': '独立模型生成',
  'daily-schedule-v1': '每日计划',
  'voice-input-v1': '微信语音输入',
  'voice-output-v1': '微信语音合成',
  'voice-dialogue-v1': '微信语音对话',
  'diary-question-v1': '微信日记询问',
  [DEPENDENCY_FEATURE]: '插件能力依赖',
});
export const HOST_FEATURES = Object.freeze(Object.keys(FEATURE_LABELS));
export const PERMISSION_FEATURES = Object.freeze({
  documents: 'documents-v1', persona_read: 'persona-read-v1',
  model_generate: 'model-utility-v1', schedule: 'daily-schedule-v1', audio_read: 'voice-input-v1',
  audio_synthesize: 'voice-output-v1',
});
// Registration and dispatch metadata for the current host. Legacy manifest
// features and hook names remain aliases for the same versioned capabilities.
const capabilities = [
  {
    name: 'chat.tools@1', kind: 'tool', cardinality: 'many-per-chat',
    conflict: 'reject-duplicate-tool-name', permission: null,
  },
  {
    name: 'chat.hooks.beforeContext@1', kind: 'hook', hook: 'before-context',
    cardinality: 'many-per-chat', conflict: 'registration-order', permission: null,
  },
  {
    name: 'chat.hooks.afterResponse@1', kind: 'hook', hook: 'after-response',
    cardinality: 'many-per-chat', conflict: 'registration-order', permission: null,
    textPermission: 'reply',
  },
  {
    name: 'voice.transcribe@1', kind: 'action', feature: 'voice-input-v1', action: 'transcribe',
    cardinality: 'one-per-chat', conflict: 'reject', permission: 'audio_read',
  },
  {
    name: 'voice.synthesize@1', kind: 'action', feature: 'voice-output-v1', action: 'synthesize',
    cardinality: 'one-per-chat', conflict: 'reject', permission: 'audio_synthesize',
    voiceSinkRequired: true,
  },
  {
    name: 'voice.converse@1', kind: 'action', feature: 'voice-dialogue-v1', action: 'converse',
    cardinality: 'one-per-chat', conflict: 'reject', permission: 'audio_synthesize',
    voiceSinkRequired: true,
  },
  {
    name: 'diary.question@1', kind: 'action', feature: 'diary-question-v1', action: 'ask',
    cardinality: 'one-per-chat', conflict: 'reject', permission: 'reply',
  },
].map(capability => Object.freeze(capability));

export const CAPABILITIES = Object.freeze(Object.fromEntries(capabilities.map(capability => [capability.name, capability])));
export const VOICE_ADAPTER_CAPABILITIES = Object.freeze(capabilities.filter(capability => capability.voiceSinkRequired).map(capability => capability.name));
const aliases = new Map(capabilities.filter(capability => capability.feature || capability.hook)
  .map(capability => [capability.feature ?? capability.hook, capability]));

export function capabilityDefinition(name) {
  if (typeof name !== 'string') return undefined;
  return Object.hasOwn(CAPABILITIES, name) ? CAPABILITIES[name] : aliases.get(name);
}

export const HOOKS = Object.freeze(capabilities.filter(capability => capability.kind === 'hook').map(capability => capability.hook));
export const FEATURE_ENTRIES = Object.freeze(Object.fromEntries(
  capabilities.filter(capability => capability.kind === 'action')
    .map(({feature, action, permission}) => [feature, Object.freeze({action, permission})]),
));

export function requiredHostFeatures(item) {
  return [...new Set([...(item.requiresHostFeatures ?? []), ...(item.permissions ?? []).map(name => PERMISSION_FEATURES[name]).filter(Boolean), ...(item.schedule ? ['daily-schedule-v1'] : []),
    ...(item.provides !== undefined || item.requires !== undefined ? [DEPENDENCY_FEATURE] : [])])];
}

export function adapterOwnsPlugin(item) {
  const required = requiredHostFeatures(item).filter(feature => feature !== DEPENDENCY_FEATURE);
  return required.includes('voice-output-v1') && required.every(feature => ['voice-output-v1', 'actions-v1'].includes(feature)) &&
    item.permissions?.length === 1 && item.permissions[0] === 'audio_synthesize';
}

export function pluginMatchesRuntime(item, requested=[]) {
  if (!requested.length) return !adapterOwnsPlugin(item);
  return requested.some(name => item.requiresHostFeatures?.includes(capabilityDefinition(name)?.feature ?? name));
}

export function featureConfigured(item, saved, feature, effectiveSettings) {
  if (!item.requiresHostFeatures?.includes(feature)) return false;
  if (!item.requiresHostFeatures.includes('voice-dialogue-v1')) return true;
  const settings = effectiveSettings ?? {...item.settings, ...saved?.settings};
  if (feature === 'voice-dialogue-v1') {
    return settings.voiceMode === 'realtime' && item.permissions.includes('audio_read');
  }
  if (feature === 'voice-input-v1') {
    return settings.voiceMode !== 'realtime' && typeof settings.recognitionModel === 'string' && !!settings.recognitionModel.trim();
  }
  return true;
}

export function hostContract() {
  return {
    apiVersion: API_VERSION, runtime: HOST_RUNTIME, revision: CONTRACT_REVISION,
    permissions: [...PERMISSIONS], features: [...HOST_FEATURES], capabilities: CAPABILITIES,
  };
}

export function contractFingerprint(contract = hostContract()) {
  const registered = Object.entries(contract.capabilities ?? {}).sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify([contract.apiVersion, contract.runtime, contract.revision, [...(contract.permissions ?? [])].sort(), [...(contract.features ?? [])].sort(), registered]);
}

export function hostCompatibility(item, live) {
  const required = requiredHostFeatures(item);
  if (adapterOwnsPlugin(item) || required.includes('voice-dialogue-v1') &&
      required.every(feature => ['actions-v1', 'voice-input-v1', 'voice-output-v1', 'voice-dialogue-v1', DEPENDENCY_FEATURE].includes(feature)) &&
      item.permissions?.every(permission => ['audio_read', 'audio_synthesize'].includes(permission))) {
    return {compatible: true, reason: '由微信语音适配器加载。', missingFeatures: [], missingPermissions: []};
  }
  if (!live) return {compatible: false, reason: 'DSH 插件宿主未连接，请连接后再启用。', missingFeatures: required, missingPermissions: []};
  const version = live.apiVersion ?? live.pluginApiVersion ?? live.extensionApiVersion;
  const runtime = live.runtime ?? live.pluginRuntime;
  const rawFeatures = live.features ?? live.pluginHostFeatures;
  const features = Array.isArray(rawFeatures) ? rawFeatures.filter(name=>typeof name==='string') : [];
  const permissions = live.permissions ?? live.pluginPermissions;
  const missingFeatures = required.filter(name => !features.includes(name));
  const missingPermissions = Array.isArray(permissions) ? (item.permissions ?? []).filter(name => !permissions.includes(name)) : [];
  if (version !== API_VERSION || runtime !== HOST_RUNTIME) return {compatible: false, reason: 'DSH 插件宿主版本不兼容，请准备配置并完整重开 DSH。', missingFeatures, missingPermissions};
  const missing = [...missingFeatures.map(name => FEATURE_LABELS[name] ?? name), ...missingPermissions.map(name => PERMISSION_LABELS[name] ?? name)];
  return {compatible: !missing.length, missingFeatures, missingPermissions, reason: missing.length ? '当前 DSH 宿主缺少：'+[...new Set(missing)].join('、')+'。请更新宿主、准备配置并完整重开 DSH。' : ''};
}

// Kept in one place so prepare/build checks cannot omit a new runtime module.
export const PLUGIN_HOST_FILES = Object.freeze([
  'packages/plugin-api/contract.mjs', 'packages/plugin-api/catalog.mjs',
  'packages/plugin-api/index.mjs', 'packages/plugin-api/process.mjs',
  'packages/plugin-api/worker.mjs', 'packages/plugin-api/installer.mjs', 'packages/plugin-api/disposables.mjs',
  'packages/plugin-api/dependencies.mjs',
  'packages/plugin-api/settings.mjs',
  'packages/plugin-api/zip.mjs', 'packages/plugin-api/documents.mjs',
  'packages/plugin-api/model-utility.mjs', 'packages/plugin-api/audio.mjs',
  'packages/plugin-api/voice-status.mjs',
]);
export const VOICE_CODEC_FILES = Object.freeze([
  'scripts/decode-wechat-voice.py', 'scripts/decode-wechat-voice.mjs',
  'packages/voice-codec/silk-wasm/package.json', 'packages/voice-codec/silk-wasm/LICENSE',
  'packages/voice-codec/silk-wasm/PROVENANCE.json', 'packages/voice-codec/silk-wasm/lib/index.mjs', 'packages/voice-codec/silk-wasm/lib/silk.wasm',
]);
export const VOICE_HOST_FILES = Object.freeze([
  ...VOICE_CODEC_FILES, 'scripts/wechat_voice_input.py', 'scripts/voice-requirements.txt',
  'scripts/reader-api.py', 'scripts/hook-onebot.mjs', 'scripts/reader-account-state.mjs',
  'components/qq-bridge/src/core/voice-ingress.js', 'components/qq-bridge/src/onebot/normalize.js',
  'components/qq-bridge/src/adapters/wechat/wechat-onebot-adapter.js',
  'components/qq-bridge/src/social-bridge.js', 'components/qq-bridge/src/dsh/plugin-client.js',
]);
