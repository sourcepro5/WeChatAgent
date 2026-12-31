import { sessionUsage } from './session-usage.js';
import { consoleRoute, routeKey, SETTINGS_SECTIONS, requiresRestart, withoutLiveSettings } from './layout-model.mjs';
import { createWorkspaceLayout } from './workspace-layout.js';
import { createMemoryUI } from './memory-view.js';
import { createAnnualReportDeck } from './annual-report-view.js';
import { createAssistantFeedbackUI } from './assistant-feedback.js';
('use strict');
import { personaError, decodePersonaFile, MAX_PERSONA_BYTES } from './persona-files.mjs';
import { createPersonaDeletion } from './persona-delete.js';
import { createPersonaCategoryUI } from './persona-categories.js';
import { dshInstallCard } from './dsh-install.mjs';
import { createSessionGroupUI } from './session-groups.js';
import { initAppearance } from './appearance.js';
import { installExternalLinks } from './external-links.js';
import { startUpdateUI } from './updates.js';
import { createExtensionUI } from './extensions.js';
import { createStickerManagerUI } from './sticker-manager.js';
import { mergeConversationSave } from './conversation-settings.mjs';
import { openProcessRecovery, needsWeChatRepair } from './process-recovery.js';
import { createInputVoiceUI } from './input-voice.mjs';
const $ = selector => document.querySelector(selector);
const escapeHtml = value =>
  String(value ?? '').replace(
    /[&<>"']/g,
    c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
const icon = name => `<svg aria-hidden="true"><use href="/icons.svg#${name}"></use></svg>`;
const state = {
  token: '',
  config: null,
  draft: null,
  revision: '',
  page: 'overview',
  settingsOpen: false,
  settingsSection: 'chat',
  backgroundHash: '#overview',
  backgroundRendered: false,
  roles: [],
  roleDrafts: new Map(),
  selectedRole: '',
  chatKind: 'all',
  names: new Map(),
  status: null,
  job: null,
  logs: null,
  loading: false,
  reader: null,
};
const roleSaves = new Map();
const memoryUI = createMemoryUI({
  api,
  state,
  escapeHtml,
  icon,
  renderPage,
  toast,
});
const annualReportDeck = createAnnualReportDeck({
  api,
  state,
  escapeHtml,
  icon,
  toast,
});
const assistantFeedbackUI = createAssistantFeedbackUI({ api, modal, closeModal, escapeHtml, icon, toast });
const personaCategoryUI = createPersonaCategoryUI({ state, api, modal, closeModal, escapeHtml, renderPage, toast });
const sessionGroupUI = createSessionGroupUI({ api, modal, closeModal, escapeHtml, icon, renderPage, toast });
const deletePersona = createPersonaDeletion({
  state,
  roleSaves,
  api,
  modal,
  closeModal,
  escapeHtml,
  renderPage,
  updateDraftUI,
  toast,
});
installExternalLinks({ report: message => toast(message) });
const extensionUI = createExtensionUI({
  api,
  modal,
  closeModal,
  confirmAction,
  escapeHtml,
  icon,
  state,
  renderPage,
  toast,
  onDshSave: (result, key) => {
    state.draft = mergeConversationSave(state.config, state.draft, result.config, key);
    state.config = result.config;
    state.revision = result.revision;
    updateDraftUI();
    refreshStatus();
  },
  onProjectSave: syncExtensionProject,
});
const stickerManagerUI = createStickerManagerUI({ api, modal, closeModal, escapeHtml, icon, state, renderPage, toast });
const inputVoiceUI = createInputVoiceUI({ api, toast, confirmAction, escapeHtml });
const workspaceLayout = createWorkspaceLayout({
  api,
  state,
  escapeHtml,
  icon,
  header,
  field,
  toggle,
  empty,
  sessionGroupUI,
  sessionUsage: typeof sessionUsage === 'function' ? sessionUsage : () => '',
  getCards: settingsCards,
  contextSettingsCard,
  feedbackCard: () => assistantFeedbackUI.card(),
  connectionsPage,
  logsPage,
  toolsPage,
  dshPage: () => extensionUI.dshPage(),
  stickerPage: () => stickerManagerUI.page(),
});
const pageScroll = new Map();
let currentRoute = { page: 'overview' };
function selectRoute(hash) {
  const route = consoleRoute(hash);
  if (route.page === 'settings') {
    state.settingsOpen = true;
    state.settingsSection = route.section;
    if (!state.page || state.page === 'settings') state.page = 'overview';
    return;
  }
  state.settingsOpen = false;
  currentRoute = route;
  state.page = currentRoute.page;
  state.backgroundHash = hash && hash !== '#' && hash !== '#prts' ? hash : '#' + routeKey(currentRoute);
  if (currentRoute.page === 'memory') state.memorySection = currentRoute.section;
  if (currentRoute.page === 'plugin') state.pluginPage = currentRoute.section;
  state.stickerSection = currentRoute.page === 'stickers' ? currentRoute.section : state.stickerSection;
  state.capabilitySection = currentRoute.page === 'extensions' ? currentRoute.section : state.capabilitySection;
  if (currentRoute.detail) state.chatDetailTab = currentRoute.detail;
}
const pages = {
  settings: ['设置', ''],
  setup: ['首次配置', '连接微信与 DSH'],
  overview: ['概览', ''],
  chats: ['聊天', ''],
  roles: ['人格', ''],
  sessions: ['会话', ''],
  behavior: ['回复设置', ''],
  connections: ['连接设置', ''],
  logs: ['运行日志', ''],
  tools: ['工具', ''],
  extensions: ['能力', '内置能力与 DSH 插件'],
  stickers: ['表情包', ''],
  memory: ['记忆', ''],
  plugin: ['插件页面', ''],
};
const actions = {
  start: ['启动服务', '正在检查连接并启动服务…'],
  stop: ['停止服务', '正在停止后台服务…'],
  restart: ['重启并应用', '正在重启服务…'],
  prepare: ['准备配置', '生成连接配置与插件设置。'],
  setup: ['安装依赖', '按锁文件安装依赖（需联网）。'],
  'wechat-open': ['打开匹配微信', '校验组件并启动微信。'],
  'dsh-open': ['打开 DSH', '打开 DSH 模型客户端。'],
  'reader-check': ['检查读取配置', '检查数据库与读取凭据。'],
  'reader-connect': ['连接并验证微信', '获取并验证读取凭据，请确保微信已登录。'],
  'hook-check': ['检查发送连接', '检查发送组件、微信版本和账号。'],
  'input-setup': ['检查模拟输入依赖', '检查模拟输入运行环境。'],
  'hook-build': ['构建发送组件', '编译发送组件（需源码与 C++ 工具）。'],
  'hook-pin': ['开启客户端保护', '备份权限与更新器，保护所选独立微信目录。'],
  'hook-unpin': ['解除客户端保护', '恢复保护前的目录权限与更新器。'],
  'sessions-configure': ['同步会话名称', '按聊天名称与人格更新 DSH 会话名。'],
  'sessions-compact': ['压缩上下文', '在当前会话内生成摘要。'],
};
const searchDefaults = {
  enabled: false,
  cache: true,
  maxResults: 3,
  maxSnippetChars: 1200,
  maxSearchesPerTurn: 1,
  timeoutMs: 20000,
  cacheTtlSeconds: 900,
};
const proactiveDefaults = {
  enabled: false,
  mode: 'mixed',
  intervalMinutes: 240,
  idleMinutes: 120,
  startTime: '09:00',
  endTime: '22:00',
  useSearch: true,
  jitterMinutes: 15,
};
const contextDefaults = { enabled: false, maxTokens: 100000, idleSeconds: 60 };
const getPath = (object, path) => {
  const value = path.split('.').reduce((value, key) => value?.[key], object);
  if (value !== undefined) return value;
  if (path === 'wechat.stickers.collectEnabled') return object.wechat?.stickers?.collectGroups ?? true;
  if (path === 'wechat.stickers.shareEnabled') return object.wechat?.stickers?.shareGroups ?? true;
  if (
    [
      'wechat.stickers.enabled',
      'wechat.stickers.labelCache',
      'wechat.stickers.collectGroups',
      'wechat.stickers.shareGroups',
    ].includes(path)
  )
    return true;
  if (path === 'wechat.replyLayout.maxMessages') return 2;
  if (path === 'wechat.stickers.candidateLimit') return 8;
  if (path === 'input.wechatExecutable') return '';
  if (path === 'input.python') return '';
  if (path === 'input.operationTimeoutMs') return 20000;
  if (path === 'input.idleMs') return 2000;
  if (path === 'input.sendKey') return 'enter';
  if (path === 'input.paused') return false;
  if (path === 'wechat.webReader.enabled') return true;
  if (path.startsWith('wechat.search.')) return searchDefaults[path.split('.').at(-1)];
  if (path.startsWith('wechat.proactive.')) return proactiveDefaults[path.split('.').at(-1)];
  if (path.startsWith('wechat.context.')) return contextDefaults[path.split('.').at(-1)];
  return value;
};
function syncExtensionProject(result, feature) {
  const previous = state.config,
    draft = state.draft;
  state.config = result.config;
  state.revision = result.revision;
  state.draft = structuredClone(result.config);
  // Retain unrelated pending form edits when an extension saves one feature.
  function retain(old, savedDraft, target) {
    for (const key of Object.keys(savedDraft ?? {})) {
      if (key === 'wechat') continue;
      if (JSON.stringify(savedDraft[key]) !== JSON.stringify(old?.[key]))
        target[key] = structuredClone(savedDraft[key]);
    }
  }
  retain(previous, draft, state.draft);
  for (const key of Object.keys(draft?.wechat ?? {}))
    if (key !== feature && JSON.stringify(draft.wechat[key]) !== JSON.stringify(previous?.wechat?.[key]))
      state.draft.wechat[key] = structuredClone(draft.wechat[key]);
}
function setPath(object, path, value) {
  const keys = path.split('.');
  const last = keys.pop();
  let target = object;
  for (const key of keys) target = target[key] ??= {};
  target[last] = value;
}
const configDirty = () => state.config && JSON.stringify(state.config) !== JSON.stringify(state.draft);
const readerDirty = () =>
  !!state.readerDraft &&
  (state.readerDraft.dbPath !== (state.reader?.dbPath ?? '') ||
    state.readerDraft.myWxid !== (state.reader?.myWxid ?? '') ||
    !!state.readerDraft.decryptKey);
const hasDraft = () => configDirty() || state.roleDrafts.size > 0 || readerDirty();
window.desktop?.onQuitCheck?.(() =>
  Boolean(hasDraft() || document.querySelector('#chat-settings-form [type=submit]:not(:disabled)')),
);
window.desktop?.onShutdownState?.(phase => {
  state.shuttingDown = ['checking', 'stopping'].includes(phase);
  document.body.inert = state.shuttingDown;
  if (state.shuttingDown) {
    $('#connection-label').innerHTML = '<i class="dot"></i><span>正在停止后台服务…</span>';
  } else if (['idle', 'failed'].includes(phase)) {
    state.closed = false;
    void refreshStatus();
  }
});
function toast(message) {
  const el = $('#toast');
  el.textContent = message;
  el.hidden = false;
  if (typeof el.showPopover === 'function') {
    try {
      if (el.matches(':popover-open')) el.hidePopover();
      el.showPopover();
    } catch {}
  }
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => {
    if (typeof el.hidePopover === 'function') {
      try {
        if (el.matches(':popover-open')) el.hidePopover();
      } catch {}
    }
    el.hidden = true;
  }, 4200);
}
function showError(message) {
  $('#connection-error').textContent = message;
  $('#connection-error').hidden = false;
}
function updateDraftUI() {
  const dirty = hasDraft();
  if ($('#wechat-client-version'))
    $('#wechat-client-version').value = state.draft?.hook?.expectedVersion ?? state.config?.hook?.expectedVersion ?? '';
  $('#save-bar').hidden = !dirty;
  if ($('#settings-save-bar')) $('#settings-save-bar').hidden = !dirty;
  document.body.classList.toggle('has-draft', dirty);
  // 说明本次改动何时生效：只改了即时生效的配置时，不再笼统提示"其他设置需重启"
  const saveNoteText = dirty
    ? state.roleDrafts.size || readerDirty()
      ? '标有“需重启”的设置需重启服务，其余立即生效。'
      : JSON.stringify(withoutLiveSettings(state.config)) !== JSON.stringify(withoutLiveSettings(state.draft))
        ? '包含“需重启”项，保存后请重启服务。'
        : '保存后立即生效。'
    : '';
  const saveNote = $('#save-bar span');
  if (saveNote && dirty) updateText(saveNote, saveNoteText);
  if ($('#settings-save-note') && dirty) updateText($('#settings-save-note'), saveNoteText);
  updateText($('#nav-chat-count'), state.draft
    ? String(state.draft.wechat.whitelist.private.length + state.draft.wechat.whitelist.groups.length)
    : '—');
  const saveDisabled = state.savingAll || roleSaves.size > 0 || (!!state.job && state.job.state === 'running');
  const discardDisabled = state.savingAll || roleSaves.size > 0;
  $('#save-button').disabled = saveDisabled;
  $('#discard-button').disabled = discardDisabled;
  if ($('#settings-save-button')) $('#settings-save-button').disabled = saveDisabled;
  if ($('#settings-discard-button')) $('#settings-discard-button').disabled = discardDisabled;
  const savingRole = roleSaves.has(state.selectedRole);
  if ($('#save-role')) {
    $('#save-role').disabled =
      state.savingAll || savingRole || !state.roleDrafts.has(state.selectedRole) || state.job?.state === 'running';
    $('#save-role').textContent = savingRole ? '正在保存…' : '保存人格';
    $('#role-edit-status').textContent = savingRole
      ? '正在保存'
      : state.roleDrafts.has(state.selectedRole)
        ? '有未保存的修改'
        : '已保存';
  }
  if ($('#delete-role'))
    $('#delete-role').disabled =
      state.savingAll || roleSaves.size > 0 || !!state.deletingRole || state.job?.state === 'running';
}
async function api(route, body, retry = true, options = {}) {
  const timeout = AbortSignal.timeout(
    route === '/api/browse' || route === '/api/proactive-once'
      ? 180000
      : route === '/api/input-voice/trial' && body !== undefined
        ? 120000
      : /^\/api\/plugins\/[a-z][a-z0-9-]*\/(?:settings-)?actions\//.test(route)
        ? 40000
        : 20000,
  );
  const response = await fetch(route, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'X-Console-Token': state.token, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: options.signal ? AbortSignal.any([timeout, options.signal]) : timeout,
  });
  const result = await response.json();
  if (response.status === 401 && retry) {
    const info = await fetch('/api/info').then(r => r.json());
    if (info.root !== state.root) throw new Error('控制台连接到其他项目，请重新打开当前项目入口。');
    state.token = info.token;
    return api(route, body, false, options);
  }
  if (!response.ok) throw Object.assign(new Error(result.error ?? '操作失败，请重试。'), { status: response.status });
  return result;
}
let modalLifecycle = {};
function modal(title, content, options = {}) {
  modalLifecycle.onClose?.();
  modalLifecycle = options;
  $('#modal').className = options.className ?? '';
  $('#modal-title').textContent = title;
  $('#modal-content').innerHTML = content;
  if (!$('#modal').open) $('#modal').showModal();
}
function closeModal(options = {}) {
  if (options.force !== true && modalLifecycle.beforeClose?.() === false) return;
  const cleanup = modalLifecycle.onClose;
  modalLifecycle = {};
  cleanup?.();
  $('#modal').close();
  $('#modal').className = '';
}
function confirmAction(title, description, label, callback) {
  modal(
    title,
    `<p class="modal-description">${escapeHtml(description)}</p><div class="modal-actions"><button class="button" data-close>取消</button><button class="button primary" id="confirm-action">${escapeHtml(label)}</button></div>`,
  );
  $('#confirm-action').addEventListener(
    'click',
    () => {
      closeModal();
      callback();
    },
    { once: true },
  );
}
// 保存后需要重启服务才生效的设置，在标签旁标注（判断规则与服务器共用 layout-model.mjs）
const restartTag = path =>
  requiresRestart(path) ? '<span class="restart-tag" title="保存后需要重启服务才会生效">需重启</span>' : '';
// 人格列表副标题：显示实际使用情况，而不是每项都相同的说明
const roleUsage = name => {
  const count = Object.values(state.draft.persona.chats ?? {}).filter(value => value === name).length;
  if (state.draft.persona.default === name) return count ? `默认 · ${count} 个聊天指定` : '默认人格';
  return count ? `${count} 个聊天使用` : '未使用';
};
// options：用下拉选项代替需要记住含义的数字（如"0 表示不限制"），配合 transform:'number' 保存为数字
function field(
  label,
  path,
  {
    type = 'text',
    help = '',
    placeholder = '',
    transform = '',
    min,
    max,
    step,
    full = false,
    browse = '',
    required = false,
    options = null,
  } = {},
) {
  let value = getPath(state.draft, path);
  if (transform === 'lines') value = (value ?? []).join('\n');
  if (transform === 'seconds') value /= 1000;
  const id = 'field-' + path.replaceAll('.', '-');
  const attrs = `id="${id}" data-path="${path}" data-transform="${transform}" ${min !== undefined ? `min="${min}"` : ''} ${max !== undefined ? `max="${max}"` : ''} ${step ? `step="${step}"` : ''} ${required ? 'required' : ''}`;
  const choices =
    options &&
    (options.some(([optionValue]) => String(optionValue) === String(value))
      ? options
      : [...options, [value, String(value)]]);
  const input = choices
    ? `<select ${attrs}>${choices.map(([optionValue, text]) => `<option value="${escapeHtml(optionValue)}" ${String(optionValue) === String(value) ? 'selected' : ''}>${escapeHtml(text)}</option>`).join('')}</select>`
    : transform === 'lines'
      ? `<textarea ${attrs} placeholder="${escapeHtml(placeholder)}">${escapeHtml(value)}</textarea>`
      : `<input ${attrs} type="${type}" value="${escapeHtml(value)}" placeholder="${escapeHtml(placeholder)}">`;
  return `<div class="field ${full ? 'full' : ''}"><label for="${id}">${label}${restartTag(path)}</label>${browse ? `<div class="input-with-button">${input}<button class="button" data-browse="${browse}" data-target="${id}">${icon('folder')}选择</button></div>` : input}${help ? `<small>${help}</small>` : ''}</div>`;
}
function toggle(label, path, help) {
  const id = 'switch-' + path.replaceAll('.', '-');
  return `<div class="switch-row"><div><label for="${id}">${label}${restartTag(path)}</label><p>${help}</p></div><label class="switch-control"><input type="checkbox" role="switch" id="${id}" data-path="${path}" ${getPath(state.draft, path) ? 'checked' : ''} aria-label="${label}"><span class="switch-track"></span></label></div>`;
}
function header(title, description = '', right = '', name = '') {
  return `<div class="card-header"><div class="${name ? 'section-label' : ''}">${name ? `<span class="section-icon">${icon(name)}</span>` : ''}<div><h2>${title}</h2>${description ? `<p class="card-description">${description}</p>` : ''}</div></div>${right}</div>`;
}
function empty(title, description, button = '', name = 'chat') {
  return `<div class="empty-state">${icon(name)}<h3>${escapeHtml(title)}</h3><p>${escapeHtml(description)}</p>${button}</div>`;
}
function modeSelector() {
  return `<div class="mode-selector"><button class="mode-option ${state.draft.wechat.wake_mode === 'hybrid' ? 'selected' : ''}" data-mode="hybrid" aria-pressed="${state.draft.wechat.wake_mode === 'hybrid'}"><strong>自然参与</strong><span>普通群消息也可判断回复</span></button><button class="mode-option ${state.draft.wechat.wake_mode === 'mention' ? 'selected' : ''}" data-mode="mention" aria-pressed="${state.draft.wechat.wake_mode === 'mention'}"><strong>唤醒后回复</strong><span>识别昵称提示与唤醒词</span></button></div>`;
}
function overviewPage() {
  const c = state.draft;
  return `<div class="dashboard-grid">
    <section class="card power-card"><div class="power-top"><div class="power-copy"><span class="eyebrow">服务状态</span><h2 id="power-title">正在检查</h2><p id="power-description">等待本机服务响应…</p></div><button class="power-control" id="power-button" data-action="start">${icon('power')}<span id="power-label">启动服务</span></button></div><div class="power-bottom"><span id="power-tag" class="status-tag">检查中</span><div class="button-row"><button class="button small" data-action="stop" id="power-stop" hidden>${icon('power')}停止</button><button class="button small" data-action="wechat-open">${icon('chat')}打开微信</button><button class="button small" data-action="restart">${icon('refresh')}重启</button></div></div></section>
    <section class="card">${header('默认配置', '', '', 'chat')}<p class="card-description">群聊：${c.wechat.wake_mode === 'mention' ? '唤醒后回复' : '自然参与'} · 人格：${escapeHtml(c.persona.default)}</p><div class="button-row space-top"><a class="button" href="#chats">管理聊天</a><a class="button" href="#settings/chat">回复设置</a></div></section>
    <section class="card wide">${header('连接状态', '', '<div class="button-row"><a class="text-link" href="#settings/diagnostics">诊断与日志' + icon('arrow') + '</a><a class="text-link" href="#connections">连接设置' + icon('arrow') + '</a></div>')}<div class="service-track" id="service-track"><div class="loading-state">检查连接中…</div></div></section>
    <div class="metrics wide"><section class="card"><div class="metric-label">${icon('chat')}消息数</div><div class="metric-value" id="metric-messages">—<span>条</span></div><p class="metric-note" id="metric-note"></p></section><section class="card"><div class="metric-label">${icon('person')}好友</div><div class="metric-value">${c.wechat.whitelist.private.length}<span>位</span></div><a class="text-link metric-note" href="#chats">管理聊天 ${icon('arrow')}</a></section><section class="card"><div class="metric-label">${icon('users')}群聊</div><div class="metric-value">${c.wechat.whitelist.groups.length}<span>个</span></div><p class="metric-note">已允许的群聊</p></section></div>
    <section class="card wide">${header('最近消息', '', '<a class="text-link" href="#sessions">查看会话' + icon('arrow') + '</a>')}<div id="recent-list"><div class="loading-state">读取中…</div></div></section>
  </div>`;
}
// Polls should leave live DOM nodes and running counter animations in place.
const paintedMarkup = new WeakMap();
function updateMarkup(element, markup) {
  if (paintedMarkup.get(element) === markup) return;
  element.innerHTML = markup;
  paintedMarkup.set(element, markup);
}
function updateText(element, value) {
  if (element.textContent !== value) element.textContent = value;
}
function paintStatus() {
  if (state.shuttingDown) return;
  const s = state.status;
  if (!s) return;
  const busy = state.job?.state === 'running';
  const statusText = busy ? '正在操作' : s.ready ? '机器人运行中' : s.running ? '连接待完成' : '服务未启动';
  updateMarkup($('#connection-label'),
    '<i class="dot ' + (s.ready && !busy ? 'online' : 'warning') + '"></i><span>' + statusText + '</span>');
  $('#connection-label').title = '控制台已连接。' + statusText + '，点击查看连接详情。';
  $('#connection-label').setAttribute('aria-label', statusText + '，查看连接详情');
  $('#updated-label').textContent = '更新于 ' + new Date(s.updatedAt).toLocaleTimeString('zh-CN', { hour12: false });
  const pendingHidden = !s.pendingApply && !s.dshRestartRequired;
  const pendingText = s.dshRestartRequired
    ? '模型或插件端口有更改：先在诊断页准备配置，从托盘退出并重开 DSH，再重启服务。'
    : '设置已保存，重启服务后生效。';
  $('#pending-banner').hidden = pendingHidden;
  updateText($('#pending-message'), pendingText);
  if ($('#settings-pending-banner')) {
    $('#settings-pending-banner').hidden = pendingHidden;
    updateText($('#settings-pending-message'), pendingText);
  }
  if (state.page !== 'overview') return;
  const runningJob = state.job?.state === 'running';
  // 启动失败但已有部分服务在运行：主操作改为重试，停止放到次要按钮，避免刚失败时主按钮是"停止服务"
  const failedStart =
    !runningJob && state.job?.action === 'start' && state.job?.state === 'failed' && s.running && !s.ready;
  updateText($('#power-title'), runningJob
    ? '正在' + (actions[state.job.action]?.[0] ?? '操作')
    : s.ready
      ? '运行中'
      : s.running
        ? '连接待完成'
        : '服务未启动');
  updateText($('#power-description'), runningJob
    ? '完成后会自动更新状态。'
    : s.ready
      ? '收发正常'
      : failedStart
        ? '启动失败，处理后点“重试启动”。'
        : s.running
          ? '部分连接未就绪，见下方连接状态。'
          : '登录微信后点击启动。');
  const power = $('#power-button');
  power.dataset.action = failedStart || !s.running ? 'start' : 'stop';
  updateText($('#power-label'), runningJob
    ? '处理中…'
    : failedStart
      ? '重试启动'
      : s.running
        ? '停止服务'
        : '启动服务');
  $('#power-stop').hidden = !failedStart;
  power.classList.toggle('active', s.ready);
  power.disabled = runningJob;
  $('#power-tag').className = 'status-tag ' + (s.ready ? 'ok' : s.running ? 'warn' : '');
  const linked = (s.services ?? []).filter(service => service.ready).length,
    links = (s.services ?? []).length;
  updateMarkup($('#power-tag'),
    `<i class="dot ${s.ready ? 'online' : s.running ? 'warning' : ''}"></i>${s.ready ? '全部连接正常' : links ? `${linked}/${links} 连接就绪` : '等待启动'}`);
  updateMarkup($('#service-track'), s.services
    .map(
      service =>
        `<div class="service-node"><div class="service-node-top"><i class="dot ${service.ready ? 'online' : 'warning'}"></i><strong>${escapeHtml(service.label)}</strong><span class="port">:${service.port}</span></div><p>${escapeHtml(service.detail)}</p><span class="status-tag ${service.ready ? 'ok' : 'warn'}">${service.ready ? '已就绪' : '待连接'}</span></div>`,
    )
    .join(''));
  updateMarkup($('#metric-messages'), `${s.stats.received + s.stats.sent}<span>条</span>`);
  updateText($('#metric-note'), `接收 ${s.stats.received} · 发出 ${s.stats.sent} · 待处理 ${s.stats.pending}`);
  updateMarkup($('#recent-list'), s.recent.length
    ? s.recent
        .map(
          row =>
            `<div class="recent-row"><span class="avatar">${escapeHtml((row.name || '聊').slice(0, 1))}</span><div class="recent-copy"><strong>${escapeHtml(row.name || row.key)}</strong><p>${escapeHtml(row.text || '附件消息')}</p></div><div class="recent-meta">${new Date(row.timestamp * 1000).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })}<div class="direction">${row.outgoing ? '发出' : '接收'}</div></div></div>`,
        )
        .join('')
    : empty('暂无消息记录', '启动服务后，允许聊天的消息会显示在这里。', '', 'history'));
}
function roleOptions(value, includeDefault = false) {
  return (
    (includeDefault ? '<option value="">跟随默认人格</option>' : '') +
    state.roles
      .map(
        r =>
          `<option value="${escapeHtml(r.name)}" ${r.name === value ? 'selected' : ''}>${escapeHtml(r.name)}</option>`,
      )
      .join('')
  );
}
function conversationSummary(key) {
  const c = state.draft,
    a = c.wechat.dshAccess?.chats?.[key] ?? {},
    role = c.persona.chats?.[key] ?? c.persona.default;
  const workMode = c.wechat.workModes?.[key] ?? 'social',
    mode = c.wechat.chatModes?.[key] ?? (workMode === 'assistant' ? 'mention' : c.wechat.wake_mode);
  return (
    '<p class="conversation-summary">' +
    (workMode === 'assistant'
      ? '助手模式' + (key.includes(':group:') ? ' · 群友聊天 / 管理员执行' : ' · 仅管理员')
      : '聊天模式') +
    ' · 人格：' +
    escapeHtml(role) +
    (key.includes(':group:') ? ' · ' + (mode === 'mention' ? '唤醒后回复' : '自然参与') : '') +
    '</p><p class="conversation-summary">' +
    (workMode === 'assistant' && a.mode === 'native'
      ? '使用 DSH 可用能力 · ' + escapeHtml(a.preset ?? '微信助手')
      : (a.skills?.length ?? 0) + ' 个技能 · ' + (a.tools?.length ?? 0) + ' 个插件工具') +
    '</p>'
  );
}
function addChats(kind = state.chatKind === 'groups' ? 'groups' : 'private') {
  const picked = new Map();
  modal(
    kind === 'groups' ? '添加群聊' : '添加好友',
    `<form id="contact-search-form" class="contact-search"><input id="contact-keyword" aria-label="聊天名称" placeholder="输入${kind === 'groups' ? '群名' : '昵称或备注'}搜索"><button class="button" type="submit">${icon('search')}搜索</button></form><div class="contact-results" id="contact-results">${empty('输入名称搜索', '需先启动读取服务，或使用下方 ID 添加。', '', 'search')}</div><details class="advanced"><summary>通过数字 ID 添加</summary><div class="field"><label for="manual-ids">聊天 ID</label><textarea id="manual-ids" placeholder="每行一个数字 ID"></textarea><small>填写 OneBot 数字 ID。</small></div></details><div id="contact-error" class="inline-error" role="alert"></div><div class="modal-actions"><button class="button" data-close>取消</button><button class="button primary" id="contact-add">添加</button></div>`,
  );
  $('#contact-search-form').addEventListener('submit', async event => {
    event.preventDefault();
    const button = event.submitter;
    button.disabled = true;
    $('#contact-error').textContent = '';
    try {
      const data = await api(`/api/contacts?kind=${kind}&keyword=${encodeURIComponent($('#contact-keyword').value)}`);
      $('#contact-results').innerHTML = data.contacts.length
        ? data.contacts
            .map(
              c =>
                `<label class="contact-result"><input type="checkbox" value="${escapeHtml(c.id)}" data-name="${escapeHtml(c.name)}" ${c.ambiguous || state.draft.wechat.whitelist[kind].map(String).includes(c.id) ? 'disabled' : ''} ${picked.has(c.id) ? 'checked' : ''}><span><strong>${escapeHtml(c.name)}</strong><small>ID ${escapeHtml(c.id)}${c.ambiguous ? ' · 名称重复，无法唯一识别' : state.draft.wechat.whitelist[kind].map(String).includes(c.id) ? ' · 已添加' : ''}</small></span></label>`,
            )
            .join('')
        : empty('没有找到匹配的聊天', '检查名称或备注，确认电脑微信已同步联系人。', '', 'search');
    } catch (error) {
      $('#contact-results').innerHTML = empty(
        '暂时无法搜索',
        '请先在概览页启动服务，或填写已有数字 ID。',
        '',
        'search',
      );
      $('#contact-error').textContent = error.message;
    } finally {
      button.disabled = false;
    }
  });
  $('#contact-results').addEventListener('change', event => {
    const input = event.target;
    if (input.matches('input[type=checkbox]'))
      input.checked ? picked.set(input.value, input.dataset.name) : picked.delete(input.value);
  });
  $('#contact-add').addEventListener('click', () => {
    const manual = $('#manual-ids')
      .value.trim()
      .split(/[\s,，]+/)
      .filter(Boolean);
    if (manual.some(id => !/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id)))) {
      $('#contact-error').textContent = 'ID 应为正整数，请检查输入。';
      return;
    }
    if (!manual.length && !picked.size) {
      $('#contact-error').textContent = '请勾选聊天或填写数字 ID。';
      return;
    }
    state.draft.wechat.whitelist[kind] = [
      ...new Set([...state.draft.wechat.whitelist[kind].map(String), ...picked.keys(), ...manual]),
    ];
    for (const [id, name] of picked) state.names.set(`wechat:${kind === 'groups' ? 'group' : 'private'}:${id}`, name);
    closeModal();
    renderPage();
    updateDraftUI();
    toast('已加入草稿，保存后重启应用。');
  });
}
function reconnectGroup(id) {
  if (hasDraft()) return toast('请先保存或放弃未保存的设置，再重新关联群聊。');
  modal(
    '重新关联原群聊',
    `<p class="modal-description">选择微信中对应的原群，保留现有设置与会话。</p><form id="group-reconnect-form"><div class="contact-search"><input id="group-reconnect-keyword" aria-label="原群聊名称" placeholder="输入原群名或现群名"><button class="button" type="button" id="group-reconnect-search">搜索</button></div><div id="group-reconnect-results" class="contact-results"></div><div id="group-reconnect-error" class="inline-error" role="alert"></div><div class="modal-actions"><button class="button" type="button" data-close>取消</button><button class="button primary" type="submit">确认关联</button></div></form>`,
  );
  const search = async () => {
    const button = $('#group-reconnect-search');
    button.disabled = true;
    $('#group-reconnect-error').textContent = '';
    try {
      const data = await api(
        '/api/contacts?kind=groups&keyword=' + encodeURIComponent($('#group-reconnect-keyword').value),
      );
      if (!$('#group-reconnect-form')) return;
      if (data.contacts.length && !data.contacts.some(c => c.groupRef))
        throw Error('读取服务尚未加载群关联更新，请重启应用与服务后再试。');
      $('#group-reconnect-results').innerHTML =
        data.contacts
          .filter(c => c.groupRef)
          .map(
            c =>
              `<label class="contact-result"><input type="radio" name="reconnect-group" value="${escapeHtml(c.groupRef)}"><span><strong>${escapeHtml(c.name)}</strong><small>群标识末尾 ${escapeHtml(c.groupRef.replace('@chatroom', '').slice(-6))} · ID ${escapeHtml(c.id)}</small></span></label>`,
          )
          .join('') || empty('没有找到匹配的群聊', '请在匹配微信中打开该群并等待同步，再搜索。', '', 'search');
    } catch (error) {
      if ($('#group-reconnect-error')) $('#group-reconnect-error').textContent = error.message;
    } finally {
      if ($('#group-reconnect-search')) $('#group-reconnect-search').disabled = false;
    }
  };
  $('#group-reconnect-search').addEventListener('click', search);
  $('#group-reconnect-keyword').addEventListener('keydown', event => {
    if (event.key === 'Enter') {
      event.preventDefault();
      search();
    }
  });
  $('#group-reconnect-form').addEventListener('submit', async event => {
    event.preventDefault();
    const selected = $('#group-reconnect-form input[name=reconnect-group]:checked');
    if (!selected) {
      $('#group-reconnect-error').textContent = '请先搜索并选择原来的群聊。';
      return;
    }
    const button = event.submitter;
    button.disabled = true;
    try {
      const result = await api('/api/group-bindings', {
        id: String(id),
        groupRef: selected.value,
        revision: state.revision,
      });
      state.names.set('wechat:group:' + id, result.name);
      closeModal();
      await renderPage();
      await refreshStatus();
      toast('群聊已重新关联，原会话和设置保留。');
    } catch (error) {
      if ($('#group-reconnect-error')) $('#group-reconnect-error').textContent = error.message;
      button.disabled = false;
    }
  });
}
function rolesPage() {
  const visibleRoles = personaCategoryUI.visible();
  const selected = visibleRoles.find(r => r.name === state.selectedRole) ?? visibleRoles[0];
  const toolbar =
    `<div class="page-toolbar"><span class="subtle">共 ${state.roles.length} 个人格</span><div class="button-row"><button class="button" id="import-role">${icon('folder')}导入人格</button><button class="button" id="new-role">${icon('plus')}新建人格</button></div></div>` +
    personaCategoryUI.toolbar();
  if (!selected && state.roles.length)
    return (
      toolbar +
      `<section class="card">${empty('此分类暂无内容', '切换到“全部”后可通过“移动分类”归类。', '', 'folder')}</section>`
    );
  if (!selected)
    return (
      toolbar +
      `<section class="card">${empty('还没有人格', '新建或导入 Markdown 人格文件。', '', 'person')}</section>`
    );
  state.selectedRole = selected.name;
  const content = state.roleDrafts.get(selected.name)?.content ?? selected.content;
  return (
    toolbar +
    `<div class="role-layout"><div class="role-list">${visibleRoles.map(r => `<button class="role-item ${r.name === selected.name ? 'selected' : ''}" data-role="${escapeHtml(r.name)}" aria-pressed="${r.name === selected.name}"><strong>${escapeHtml(r.name)}</strong><small>${roleUsage(r.name)}</small>${state.draft.persona.default === r.name ? '<span class="status-tag ok">默认人格</span>' : ''}</button>`).join('')}</div><section class="card">${header(escapeHtml(selected.name), '')}${personaCategoryUI.control(selected.name)}<p class="persona-usage">用于 ${
      [
        ...state.draft.wechat.whitelist.private.map(id => 'wechat:private:' + id),
        ...state.draft.wechat.whitelist.groups.map(id => 'wechat:group:' + id),
      ]
        .filter(key => (state.draft.persona.chats?.[key] ?? state.draft.persona.default) === selected.name)
        .map(key => escapeHtml(state.names.get(key) ?? key))
        .join('、') || '暂无聊天'
    } · <a href="#chats">管理绑定</a></p><label class="field-label" for="role-content">人格内容</label><nav class="role-outline" id="role-outline" aria-label="人格内容大纲" hidden></nav><textarea class="role-editor" id="role-content" aria-describedby="role-save-help">${escapeHtml(content)}</textarea><div class="role-editor-toolbar"><div class="role-editor-meta"><span class="subtle" id="role-char-count">${content.length} 字</span><span class="subtle" id="role-edit-status" role="status">已保存</span></div><div class="button-row"><button class="button" id="set-default-role" ${state.draft.persona.default === selected.name ? 'disabled' : ''}>${icon('check')}${state.draft.persona.default === selected.name ? '已是默认人格' : '设为默认人格'}</button><button class="button danger" id="delete-role">删除人格</button><button class="button primary" id="save-role" disabled>保存人格</button></div></div><div id="role-save-error" class="inline-error" role="alert"></div><p class="subtle" id="role-save-help">保存后需重启服务生效，修改前自动备份。</p></section></div>`
  );
}
async function persistRole(name) {
  if (roleSaves.has(name)) return roleSaves.get(name);
  const draft = state.roleDrafts.get(name);
  if (!draft) return;
  const error = personaError(name, draft.content);
  if (error) throw new Error(error);
  const save = (async () => {
    const result = await api('/api/roles', draft);
    const role = state.roles.find(r => r.name === name);
    role.content = draft.content;
    role.revision = result.revision;
    // Preserve edits typed while the request was saving, with the new revision.
    const current = state.roleDrafts.get(name);
    if (!current || current.content === draft.content) state.roleDrafts.delete(name);
    else state.roleDrafts.set(name, { ...current, revision: result.revision });
  })();
  roleSaves.set(name, save);
  updateDraftUI();
  try {
    await save;
  } finally {
    roleSaves.delete(name);
    updateDraftUI();
  }
}
async function saveRole() {
  const name = state.selectedRole;
  $('#role-save-error').textContent = '';
  try {
    await persistRole(name);
    await refreshStatus();
    toast('人格已保存，重启服务后应用。');
  } catch (error) {
    if ($('#role-save-error')) $('#role-save-error').textContent = error.message;
    else showError(error.message);
  }
}
function importRole() {
  modal(
    '导入人格',
    `<div class="field"><label for="role-import-file">人格文件</label><input id="role-import-file" type="file" accept=".md,.markdown" aria-describedby="role-import-help"><small id="role-import-help">支持 .md / .markdown，最大 60 KB。</small></div><div class="field space-top"><label for="role-import-name">人格名称</label><input id="role-import-name" maxlength="61" placeholder="选择文件后自动填写"><small>不含扩展名。</small></div><div class="field space-top"><label for="role-import-content">内容预览</label><textarea id="role-import-content" rows="7" placeholder="选择文件后显示内容"></textarea></div><div id="role-import-collision" class="role-import-collision" hidden><p id="role-import-notice"></p><label class="role-import-replace"><input type="checkbox" id="role-import-replace">确认替换同名人格</label></div><div id="role-import-error" class="inline-error" role="alert"></div><div class="modal-actions"><button class="button" data-close>取消</button><button class="button primary" id="role-import-submit" disabled>导入</button></div>`,
  );
  const fileInput = $('#role-import-file'),
    nameInput = $('#role-import-name'),
    contentInput = $('#role-import-content');
  const submit = $('#role-import-submit'),
    errorBox = $('#role-import-error'),
    collision = $('#role-import-collision'),
    replace = $('#role-import-replace'),
    notice = $('#role-import-notice');
  let selectedFile = false,
    reading = false,
    saving = false,
    sequence = 0,
    previousTarget = '';
  const targetRole = () =>
    state.roles.find(r => r.name.toLocaleLowerCase() === nameInput.value.trim().toLocaleLowerCase());
  const update = () => {
    const target = targetRole();
    if (previousTarget !== (target?.name ?? '')) {
      replace.checked = false;
      previousTarget = target?.name ?? '';
    }
    collision.hidden = !target;
    notice.textContent = target
      ? `已存在“${target.name}”，替换前会自动备份原文件。${state.roleDrafts.has(target.name) ? '该人格还有未保存的修改，确认替换也会覆盖这些草稿。' : ''}`
      : '';
    submit.textContent = saving ? '正在导入…' : reading ? '正在读取…' : target ? '替换并导入' : '导入人格';
    submit.disabled =
      saving ||
      reading ||
      !selectedFile ||
      !!personaError(nameInput.value.trim(), contentInput.value) ||
      (!!target && !replace.checked);
  };
  fileInput.addEventListener('change', async () => {
    const version = ++sequence;
    const file = fileInput.files[0];
    selectedFile = false;
    errorBox.textContent = '';
    replace.checked = false;
    nameInput.value = '';
    contentInput.value = '';
    reading = !!file;
    update();
    if (!file) return;
    try {
      if (file.size > MAX_PERSONA_BYTES) throw new Error('人格文件最多 60 KB，请缩短后再导入。');
      const result = decodePersonaFile(file.name, await file.arrayBuffer());
      if (version !== sequence) return;
      nameInput.value = result.name;
      contentInput.value = result.content;
      selectedFile = true;
    } catch (error) {
      if (version === sequence) errorBox.textContent = error.message;
    } finally {
      if (version === sequence) {
        reading = false;
        update();
      }
    }
  });
  for (const input of [nameInput, contentInput, replace])
    input.addEventListener('input', () => {
      errorBox.textContent = '';
      update();
    });
  for (const input of [nameInput, contentInput])
    input.addEventListener('blur', () => {
      if (selectedFile) errorBox.textContent = personaError(nameInput.value.trim(), contentInput.value);
    });
  submit.addEventListener('click', async () => {
    const existing = targetRole(),
      name = existing?.name ?? nameInput.value.trim(),
      content = contentInput.value;
    const error = personaError(name, content);
    if (error || !selectedFile || reading || saving || (existing && !replace.checked)) {
      errorBox.textContent = error || '请先选择文件并确认同名替换。';
      return;
    }
    if (roleSaves.size || state.savingAll) {
      errorBox.textContent = '人格正在保存，请等保存完成后再导入。';
      return;
    }
    saving = true;
    errorBox.textContent = '';
    update();
    for (const input of [fileInput, nameInput, contentInput, replace]) input.disabled = true;
    try {
      const result = await api('/api/roles', { name, content, ...(existing ? { revision: existing.revision } : {}) });
      if (existing) {
        existing.content = content;
        existing.revision = result.revision;
        state.roleDrafts.delete(existing.name);
      } else state.roles.push({ name, content, revision: result.revision });
      state.selectedRole = name;
      personaCategoryUI.setData(result.categories);
      personaCategoryUI.reveal(name);
      closeModal();
      await renderPage();
      await refreshStatus();
      toast('人格已导入，可继续修改或指定给聊天。');
    } catch (error) {
      errorBox.textContent = error.message;
    } finally {
      saving = false;
      for (const input of [fileInput, nameInput, contentInput, replace]) input.disabled = false;
      update();
    }
  });
}
function newRole() {
  modal(
    '新建人格',
    `<div class="field"><label for="new-role-name">人格名称</label><input id="new-role-name" maxlength="61" placeholder="例如：温和助手"><small>不含扩展名。</small></div><div class="field space-top"><label for="new-role-content">性格与语气</label><textarea id="new-role-content" rows="7" placeholder="描述性格、说话风格与边界"></textarea></div><div id="role-create-error" class="inline-error" role="alert"></div><div class="modal-actions"><button class="button" data-close>取消</button><button class="button primary" id="create-role">创建</button></div>`,
  );
  $('#create-role').addEventListener('click', async () => {
    const button = $('#create-role');
    button.disabled = true;
    try {
      const name = $('#new-role-name').value.trim();
      const content = $('#new-role-content').value;
      const result = await api('/api/roles', { name, content });
      state.roles.push({ name, content, revision: result.revision });
      state.selectedRole = name;
      personaCategoryUI.setData(result.categories);
      personaCategoryUI.reveal(name);
      closeModal();
      renderPage();
      await refreshStatus();
      toast('人格已创建，可设为默认或指定给聊天。');
    } catch (error) {
      $('#role-create-error').textContent = error.message;
    } finally {
      button.disabled = false;
    }
  });
}
function contextSettingsCard() {
  return `<section class="card context-settings">${header('上下文自动压缩', '', '', 'history')}${toggle('空闲时自动压缩', 'wechat.context.enabled', '达到阈值且聊天空闲后自动摘要，保留原会话。')}<div class="form-grid space-top">${field('默认压缩阈值 / token', 'wechat.context.maxTokens', { type: 'number', min: 4000, max: 2000000, step: 1, help: '默认 100,000，可在单个聊天中覆盖。' })}${field('空闲等待 / 秒', 'wechat.context.idleSeconds', { type: 'number', min: 15, max: 3600, step: 1, help: '默认 60 秒。' })}</div></section>`;
}
function settingsCards() {
  return {
    participation: `<section class="card">${header('群聊参与', '', '', 'chat')}<div id="behavior-mode">${modeSelector()}</div><div class="form-grid space-top">${field('唤醒词', 'wechat.wake_words', { transform: 'lines', help: '每行一个。', placeholder: '小助手' })}${field('账号昵称提示', 'account.nicknames', { transform: 'lines', help: '每行一个。' })}</div></section>`,
    admins: `<section class="card">${header('助手管理员', '', '', 'person')}${field('管理员微信 ID', 'wechat.assistant.administrators', { transform: 'lines', help: '每行一位（最多 50 位），仅对助手模式生效。', placeholder: 'wxid_xxxxxxxxxxxxxx' })}<div class="button-row"><button class="button" id="choose-assistant-admin">${icon('plus')}从微信好友选择</button></div></section>`,
    rhythm: `<section class="card">${header('回复节奏', '', '', 'sliders')}<div class="form-grid">${field('消息合并等待 / 秒', 'social.batch_ms', { type: 'number', transform: 'seconds', min: 0, max: 60, step: 0.1, help: '合并短时间内的连续消息。' })}${field('私聊最小间隔 / 秒', 'social.private_min_interval_ms', { type: 'number', transform: 'seconds', min: 0, max: 3600, step: 0.1 })}${field('群聊最小间隔 / 秒', 'social.min_interval_ms', { type: 'number', transform: 'seconds', min: 0, max: 3600, step: 1 })}${field('每分钟群回复上限 / 条', 'social.max_per_minute', { type: 'number', min: 1, max: 1000, step: 1 })}${field('每十分钟群回复上限 / 条', 'social.max_per_ten_minutes', { type: 'number', min: 1, max: 10000, step: 1 })}</div></section>`,
    proactive: `<section class="card">${header('主动聊天', '', '', 'chat')}${toggle('启用定时主动聊天', 'wechat.proactive.enabled', '总开关，需在单个聊天中开启。')}${toggle('允许结合热点与新梗', 'wechat.proactive.useSearch', '需对应聊天开启联网搜索。')}<div class="form-grid space-top"><div class="field full"><label for="field-proactive-mode">内容方向</label><select id="field-proactive-mode" data-path="wechat.proactive.mode">${[
      ['mixed', '问候、热点、新梗轮换'],
      ['greeting', '问候与生活关心'],
      ['news', '实时热点'],
      ['meme', '新梗 / meme'],
    ]
      .map(
        ([value, label]) =>
          `<option value="${value}" ${getPath(state.draft, 'wechat.proactive.mode') === value ? 'selected' : ''}>${label}</option>`,
      )
      .join(
        '',
      )}</select></div>${field('触发间隔 / 分钟', 'wechat.proactive.intervalMinutes', { type: 'number', min: 30, max: 1440, step: 1, help: '默认 240 分钟。' })}${field('安静等待 / 分钟', 'wechat.proactive.idleMinutes', { type: 'number', min: 5, max: 1440, step: 1, help: '默认 120 分钟。' })}${field('开始时间（北京时间）', 'wechat.proactive.startTime', { type: 'time' })}${field('结束时间（北京时间）', 'wechat.proactive.endTime', { type: 'time' })}${field('随机延迟上限 / 分钟', 'wechat.proactive.jitterMinutes', { type: 'number', min: 0, max: 60, step: 1 })}</div></section>`,
    reader: `<section class="card">${header('网页阅读', '', '', 'search')}${toggle('启用网页阅读', 'wechat.webReader.enabled', '自动读取公开链接正文，独立于联网搜索。')}<p class="subtle">每轮最多 3 页，需要登录或验证码的页面可能无法读取。</p></section>`,
    search: `<section class="card">${header('联网搜索', '', '', 'search')}${toggle('允许联网搜索', 'wechat.search.enabled', '按需调用 DSH 网页搜索，可在单个聊天中覆盖。')}${toggle('复用短期缓存', 'wechat.search.cache', '相同问题直接复用短期摘要。')}<details class="technical-details"><summary>高级参数</summary><div class="form-grid space-top">${field('每轮最多搜索 / 次', 'wechat.search.maxSearchesPerTurn', { type: 'number', min: 1, max: 3, step: 1, help: '默认 1 次。' })}${field('摘要长度上限 / 字符', 'wechat.search.maxSnippetChars', { type: 'number', min: 256, max: 3000, step: 1 })}${field('结果上限 / 条', 'wechat.search.maxResults', { type: 'number', min: 1, max: 3, step: 1 })}${field('缓存时长 / 秒', 'wechat.search.cacheTtlSeconds', { type: 'number', min: 60, max: 3600, step: 1 })}${field('搜索超时 / 秒', 'wechat.search.timeoutMs', { type: 'number', transform: 'seconds', min: 1, max: 60, step: 1, help: '默认 20 秒。' })}</div></details></section>`,
    media: `<section class="card">${header('图片与表情包', '', '', 'folder')}${toggle('从腾讯下载缺失表情包', 'wechat.media.allowStickerCdn', '本机无缓存时按原消息地址下载并校验。')}${toggle('兼容旧版表情包域名', 'wechat.media.allowStickerCdnAlias', '自动映射旧域名并校验摘要。')}</section>`,
  };
}

async function chooseAssistantAdmin() {
  const picked = new Set(state.draft.wechat.assistant?.administrators ?? []);
  let searchVersion = 0;
  modal(
    '选择助手管理员',
    '<p class="modal-description">按真实微信 ID 识别管理员，修改在保存设置后生效。</p><div class="field"><label for="assistant-admin-keyword">搜索微信好友</label><input id="assistant-admin-keyword" type="search" placeholder="昵称或备注"></div><div class="button-row"><button class="button" id="assistant-admin-search">搜索</button></div><div id="assistant-admin-results" class="space-top" role="status"></div><p id="assistant-admin-count" class="subtle"></p><div class="button-row space-top"><button class="button" data-close>取消</button><button class="button primary" id="assistant-admin-use">使用所选名单</button></div>',
  );
  const count = () => {
    $('#assistant-admin-count').textContent = '已选 ' + picked.size + ' 位（包含未出现在当前搜索结果中的已选管理员）';
  };
  count();
  const search = async () => {
    const version = ++searchVersion,
      results = $('#assistant-admin-results');
    results.textContent = '正在读取微信好友…';
    try {
      const data = await api(
        '/api/contacts?kind=private&includeIdentity=1&keyword=' +
          encodeURIComponent($('#assistant-admin-keyword').value),
      );
      if (version !== searchVersion || !results.isConnected) return;
      results.innerHTML =
        data.contacts
          .filter(c => typeof c.wechatId === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(c.wechatId))
          .map(
            c =>
              '<label class="contact-result"><input type="checkbox" value="' +
              escapeHtml(c.wechatId) +
              '" ' +
              (picked.has(c.wechatId) ? 'checked' : '') +
              '><span><strong>' +
              escapeHtml(c.name) +
              '</strong><small>' +
              escapeHtml(c.wechatId) +
              '</small></span></label>',
          )
          .join('') || '<p class="subtle">没有找到好友。确认读取服务已启动，微信已同步联系人。</p>';
    } catch (error) {
      if (results.isConnected) results.textContent = error.message;
    }
  };
  $('#assistant-admin-search').addEventListener('click', search);
  $('#assistant-admin-keyword').addEventListener('keydown', event => {
    if (event.key === 'Enter') {
      event.preventDefault();
      void search();
    }
  });
  $('#assistant-admin-results').addEventListener('change', event => {
    const input = event.target;
    if (input.type !== 'checkbox') return;
    if (input.checked && picked.size >= 50) {
      input.checked = false;
      toast('最多选择 50 位管理员。');
      return;
    }
    if (input.checked) picked.add(input.value);
    else picked.delete(input.value);
    count();
  });
  $('#assistant-admin-use').addEventListener('click', () => {
    state.draft.wechat.assistant ??= {};
    state.draft.wechat.assistant.administrators = [...picked];
    closeModal();
    renderPage();
    updateDraftUI();
    toast('管理员名单已放入草稿，请保存设置。');
  });
  await search();
}
function readerConfigurationCard() {
  const r = state.reader;
  state.readerDraft ??= { dbPath: r?.dbPath ?? '', myWxid: r?.myWxid ?? '', decryptKey: '' };
  const draft = state.readerDraft;
  const accounts = state.readerAccounts ?? [];
  const verified = r?.verified && !readerDirty();
  return `<section class="card reader-setup">${header('连接微信数据库', '', '<span class="status-tag ' + (verified ? 'ok' : 'warn') + '">' + (verified ? '已验证' : '待连接') + '</span>', 'folder')}
    <div class="reader-steps"><span>1. 打开微信</span><span>2. 查找账号目录</span><span>3. 连接并验证</span></div>
    <div class="form-grid"><div class="field full"><label for="reader-path">微信账号目录</label><div class="input-with-button"><input id="reader-path" data-reader="dbPath" value="${escapeHtml(draft.dbPath)}" placeholder="xwechat_files、账号目录或 db_storage"><button class="button" data-browse="folder" data-target="reader-path">${icon('folder')}选择文件夹</button></div><small>不确定路径可先点“自动查找账号”。</small></div>
    <div class="field full"><label for="reader-account">当前账号</label><select id="reader-account" data-reader="myWxid"><option value="">${accounts.length > 1 ? '请选择当前登录的账号' : '等待识别'}</option>${accounts.length ? accounts.map(a => `<option value="${escapeHtml(a.dbPath)}" ${draft.dbPath === a.dbPath ? 'selected' : ''}>${escapeHtml(a.myWxid)}${a.ready ? '' : '（等待微信同步）'}</option>`).join('') : draft.myWxid ? `<option value="${escapeHtml(draft.myWxid)}" selected>${escapeHtml(draft.myWxid)}</option>` : ''}</select></div></div>
    <div class="button-row space-top"><button class="button" id="detect-reader">${icon('search')}自动查找账号</button><button class="button" id="scan-reader">识别此目录</button><button class="button primary" data-action="reader-connect">${icon('plug')}一键连接并验证</button></div>
    <p class="reader-progress" id="reader-progress" role="status" aria-live="polite"></p><p id="reader-save-error" class="inline-error" role="alert">${escapeHtml(state.readerError)}</p>
    <details class="advanced"><summary>手动填写密钥</summary><div class="form-grid"><div class="field full"><label for="reader-key">数据库密钥</label><input id="reader-key" data-reader="decryptKey" value="${escapeHtml(draft.decryptKey)}" type="password" autocomplete="new-password" placeholder="${r?.hasKey ? '已有凭据，留空沿用' : '通常无需填写'}"><small>仅在本机加密保存。</small></div></div><div class="button-row space-top"><button class="button" id="save-reader">验证并保存</button><button class="button" data-action="reader-check">检查读取设置</button></div></details>
    </section>`;
}
function paintReaderSetup() {
  const running = state.readerConnecting || state.readerScanning || state.job?.state === 'running';
  document.querySelectorAll('.reader-setup input,.reader-setup select,.reader-setup button').forEach(input => {
    input.disabled = !!running;
  });
  if ($('#reader-progress'))
    $('#reader-progress').textContent = state.readerScanning
      ? '正在查找本机微信账号…'
      : state.readerConnecting
        ? state.job?.output?.trim().split('\n').at(-1) || '正在连接微信…'
        : state.reader?.verified && !readerDirty()
          ? '数据库已验证并安全保存，可以继续启动服务。'
          : '';
  if ($('#reader-save-error')) $('#reader-save-error').textContent = state.readerError || '';
}
function pluginPathField() {
  return `<div class="field full space-top"><label for="plugin-path">DSH 插件目录</label><div class="input-with-button"><input id="plugin-path" value="${escapeHtml(state.deployment?.pluginPath ?? '')}" readonly aria-describedby="plugin-path-help" placeholder="刷新后获取"><button class="button" id="copy-plugin-path">复制路径</button></div><small id="plugin-path-help">在 DSH 插件页添加此目录并启用，再从托盘重开 DSH。</small></div>`;
}
async function copyPluginPath(button) {
  button.disabled = true;
  try {
    if (window.desktop?.copyPluginPath) await window.desktop.copyPluginPath();
    else {
      const value = $('#plugin-path')?.value;
      if (!value) throw new Error('插件目录尚未加载');
      await navigator.clipboard.writeText(value);
    }
    toast('插件路径已复制。');
  } catch {
    const input = $('#plugin-path');
    if (input?.value) {
      input.focus();
      input.select();
      toast('自动复制失败，已选中插件路径，请按 Ctrl+C 手动复制。');
    } else toast('插件目录尚未加载，请刷新页面后重试。');
  } finally {
    button.disabled = false;
  }
}
function connectionsPage() {
  const r = state.reader;
  state.readerDraft ??= { dbPath: r?.dbPath ?? '', myWxid: r?.myWxid ?? '', decryptKey: '' };
  return `<div class="section-stack"><section class="card">${header('模型连接', '', '', 'plug')}<div class="form-grid">${field('DSH 程序位置', 'runtime.dshDesktop', { full: true, browse: 'exe', placeholder: 'DeepSeek Harness.exe' })}${field('模型提供方', 'dsh.provider', { help: '与 DSH 中 provider 一致。' })}${field('模型标识', 'dsh.model', { help: '识图需模型支持图片输入。' })}</div>${pluginPathField()}<div class="notice plain">${icon('info')}<span>修改模型后：保存 → 诊断页准备配置 → 托盘重开 DSH → 重启服务。</span></div></section>
    <section class="card">${header('微信与运行环境', '', '', 'chat')}<div class="form-grid">${field('匹配微信程序', 'hook.wechatExecutable', { full: true, browse: 'exe', help: '选择后自动核验版本。' })}<div class="field"><label for="wechat-client-version">匹配微信版本</label><input id="wechat-client-version" value="${escapeHtml(state.draft?.hook?.expectedVersion ?? state.config?.hook?.expectedVersion ?? '')}" readonly></div>${field('Python 程序位置', 'runtime.python', { full: true, browse: 'exe' })}</div></section>
    <section class="card">${header('发送方式', '', '', 'chat')}<div class="form-grid">${field('发送后端', 'runtime.sender', { type: 'select', options: [['wechat-hook', '原生发送（Hook）'], ['wechat-input', '前台模拟输入（实验）']], full: true })}${field('模拟输入微信程序', 'input.wechatExecutable', { full: true, browse: 'exe', help: '留空沿用上方微信（需无 Hook）。' })}${field('模拟输入 Python（可选）', 'input.python', { full: true, browse: 'exe', help: '留空使用内置环境。' })}${field('发送按键', 'input.sendKey', { type: 'select', options: [['enter', 'Enter'], ['ctrl-enter', 'Ctrl+Enter']], help: '需与微信发送快捷键一致。' })}${field('操作超时 / 秒', 'input.operationTimeoutMs', { type: 'number', transform: 'seconds', min: 5, max: 30 })}${field('键鼠空闲等待 / 秒', 'input.idleMs', { type: 'number', transform: 'seconds', min: 0, max: 30, help: '0 表示不等待。' })}${toggle('暂停模拟输入发送', 'input.paused', '保存后暂停桌面模拟发送。')}${toggle('前台录音发语音（实验）', 'input.voiceSend', '需微信 4.2.0.12 与 VB-CABLE。')}</div><p class="subtle">模拟输入会切到前台按键发送（约 1–3 秒），聊天备注需唯一，输入框有草稿时不发送。切换后端后请退出微信并重启服务。</p><div class="button-row"><button class="button" data-action="input-setup">检查模拟输入依赖</button><button class="button" data-action="hook-check">检查发送方式</button></div><h3 class="input-voice-title">前台录音发语音（实验）</h3><p class="subtle">通过 VB-CABLE 播放并按住微信录音键发送语音（需微信 4.2.0.12，支持文件传输助手与已授权私聊）。</p>${inputVoiceUI.card()}</section>
    ${readerConfigurationCard()}
    <section class="card">${header('端口与超时', '', '', 'sliders')}<details><summary>展开高级设置</summary><div class="form-grid">${field('读取服务端口', 'ports.weflow', { type: 'number', min: 1024, max: 65535 })}${field('消息桥接端口', 'ports.onebot', { type: 'number', min: 1024, max: 65535 })}${field('适配器端口', 'ports.adapter', { type: 'number', min: 1024, max: 65535 })}${field('DSH 插件端口', 'ports.dshPlugin', { type: 'number', min: 1024, max: 65535 })}${field('发送后端地址', 'hook.baseUrl', { full: true, help: '本机回环 HTTP 地址。' })}${field('发送超时 / 秒', 'hook.requestTimeoutMs', { type: 'number', transform: 'seconds', min: 1, max: 5, step: 0.1 })}${field('回执超时 / 秒', 'hook.receiptTimeoutMs', { type: 'number', transform: 'seconds', min: 1, max: 18, step: 0.1 })}${field('并发发送上限', 'hook.maxConcurrentSends', { type: 'number', min: 1, max: 4, step: 1 })}</div></details></section></div>`;
}
function toolsPage() {
  const row = (title, help, action, label = '执行') =>
    `<div class="tool-row"><div><h3>${title}</h3><p>${help}</p></div><button class="button" data-action="${action}">${label}</button></div>`;
  return `<div class="tool-grid"><section class="card">${header('发送组件', '', '', 'tool')}${row('构建原生发送组件', '需源码与 C++ 构建工具。', 'hook-build', '构建')}</section><section class="card">${header('客户端维护', '', '', 'shield')}${row('开启目录写保护', '保护独立微信目录并停用更新器。', 'hook-pin', '开启')}${row('解除目录写保护', '恢复原权限与更新器。', 'hook-unpin', '解除')}</section><section class="card">${header('依赖维护', '', '', 'tool')}${row('安装项目依赖', '开发环境使用。', 'setup', '安装')}</section></div>`;
}
function setupPage() {
  return `<div class="section-stack"><div class="notice plain">${icon('shield')}<span>首次使用请依次完成微信登录、DSH 连接与数据库验证。</span></div><p class="subtle"><a class="text-link" href="https://github.com/sourcepro5/WeChatAgent" target="_blank" rel="noopener noreferrer">觉得好用去GitHub上点个star吧 ${icon('arrow')}</a></p><div class="tool-grid setup-grid">
    <section class="card">${header('1. 检查运行环境', '', '', 'check')}<p class="modal-description">运行依赖已内置，可先校验文件完整性。</p><button class="button" data-action="setup">验证内置环境</button></section>
    <section class="card">${header('2. 登录匹配微信', '', '', 'chat')}<p class="modal-description">打开并登录匹配微信（当前版本 ${escapeHtml(state.config?.hook?.expectedVersion ?? '4.1.10.27')}）。</p><button class="button" data-action="wechat-open">打开微信</button> <button class="button" data-repair-wechat>修复微信连接…</button></section>
    ${dshInstallCard({ header, field, pluginPathField })}
    </div>${readerConfigurationCard()}<section class="card">${header('启动服务并添加聊天', '', '', 'power')}<p class="modal-description">验证通过后启动服务，在“聊天”页添加允许回复的好友或群聊。</p><div class="button-row"><button class="button primary" data-action="start">启动服务</button><a class="button" href="#chats">管理聊天</a><a class="button" href="#overview">查看概览</a></div></section></div>`;
}
async function logsPage() {
  state.logs = await api('/api/logs' + (state.logs?.file ? '?file=' + encodeURIComponent(state.logs.file) : ''));
  return `<section class="card">${header('运行日志', '最近 120 KB')}<div class="log-toolbar"><select id="log-file" aria-label="日志文件">${state.logs.files.map(file => `<option ${file === state.logs.file ? 'selected' : ''}>${escapeHtml(file)}</option>`).join('')}</select><input id="log-filter" aria-label="过滤日志" placeholder="筛选关键词"><button class="button" id="export-log">${icon('download')}导出日志</button></div><pre class="log-view" id="log-view" tabindex="0">${escapeHtml(state.logs.content || '暂无日志。')}</pre><div class="log-caption"><span>敏感凭据已隐藏</span><button class="link-button" id="reload-log">刷新</button></div></section>`;
}
let renderSequence = 0;
let settingsRenderSequence = 0;
// Keep the current surface in place for quick reads. Its controls belong to the
// old route, so they must not accept clicks while the replacement is pending.
const loadingTimers = new WeakMap();
function setLoading(container, pending) {
  clearTimeout(loadingTimers.get(container));
  container.inert = pending;
  if (!pending) {
    container.removeAttribute('aria-busy');
    loadingTimers.delete(container);
    return;
  }
  container.setAttribute('aria-busy', 'true');
  loadingTimers.set(container, setTimeout(() => {
    container.innerHTML = '<div class="loading-state" role="status">正在读取…</div>';
  }, 200));
}
function syncJobPanelHost() {
  const panel = $('#job-panel');
  const dialog = $('#settings-dialog');
  if (!panel || !dialog) return;
  const target = dialog.open && !panel.hidden ? dialog : document.body;
  if (panel.parentElement !== target) target.append(panel);
}
function bindLogControls() {
  $('#log-file')?.addEventListener('change', async event => {
    state.logs.file = event.target.value;
    await renderSettingsModal();
  });
  $('#log-filter')?.addEventListener('input', event => {
    const value = event.target.value.toLowerCase();
    $('#log-view').textContent =
      state.logs.content
        .split('\n')
        .filter(line => line.toLowerCase().includes(value))
        .join('\n') || '没有匹配的日志。';
  });
}
async function renderSettingsModal() {
  const dialog = $('#settings-dialog'),
    body = $('#settings-dialog-body');
  if (!dialog || !body || !state.config) return;
  const sequence = ++settingsRenderSequence;
  const section = state.settingsSection ?? 'chat';
  $('#settings-dialog-title').textContent = '设置 · ' + (SETTINGS_SECTIONS[section] ?? '聊天默认值');
  setLoading(body, section === 'logs' || section === 'diagnostics' || (section === 'connections' && !state.reader));
  let markup;
  try {
    if (section === 'connections' && !state.reader) state.reader = await api('/api/reader-config');
    markup = await workspaceLayout.settingsPage();
  } catch (error) {
    markup = `<section class="card">${empty('暂时无法读取', error.message, '<button class="button" id="retry-settings">重试</button>', 'plug')}</section>`;
  }
  if (sequence !== settingsRenderSequence || !state.settingsOpen) return;
  setLoading(body, false);
  body.innerHTML = markup;
  body.scrollTop = 0;
  updateDraftUI();
  paintStatus();
  paintReaderSetup();
  bindLogControls();
}
async function openSettingsModal(section = state.settingsSection ?? 'chat') {
  const dialog = $('#settings-dialog');
  if (!dialog) return;
  state.settingsSection = section;
  state.settingsOpen = true;
  document.body.classList.remove('nav-open');
  paintNavigation();
  if (!dialog.open) dialog.showModal();
  $('#settings-button')?.setAttribute('aria-expanded', 'true');
  syncJobPanelHost();
  await renderSettingsModal();
}
function closeSettingsModal({ restoreHash = true } = {}) {
  const dialog = $('#settings-dialog');
  state.settingsOpen = false;
  setLoading($('#settings-dialog-body'), false);
  $('#settings-button')?.setAttribute('aria-expanded', 'false');
  const panel = $('#job-panel');
  if (panel && panel.parentElement !== document.body) document.body.append(panel);
  if (dialog?.open) dialog.close();
  if (restoreHash && consoleRoute(location.hash).page === 'settings') {
    history.replaceState(null, '', state.backgroundHash || '#overview');
  }
}
async function renderPage({ settingsOnly = false, reuseChats = false } = {}) {
  if (!state.config) return;
  if (settingsOnly) {
    if (state.settingsOpen) await openSettingsModal(state.settingsSection);
    return;
  }
  const sequence = ++renderSequence;
  const page = state.page === 'settings' ? 'overview' : state.page;
  extensionUI.disposePluginPage();
  stickerManagerUI.dispose();
  const title = pages[page][0];
  updateText($('#page-title'), title);
  updateText($('#breadcrumb-page'), title);
  updateText($('#page-description'), pages[page][1]);
  document.title = pages[page][0] + ' · WeChatAgent';
  const activePage = page === 'plugin' ? 'extensions' : page;
  for (const link of document.querySelectorAll('.sidebar nav a[data-page]')) {
    const selected = link.dataset.page === activePage;
    if (selected === (link.getAttribute('aria-current') === 'page')) continue;
    if (selected) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  const body = $('#page-body');
  setLoading(body, ['chats', 'extensions', 'stickers', 'memory', 'plugin'].includes(page));
  let markup;
  try {
    if (page === 'overview') markup = overviewPage();
    if (page === 'chats') markup = await workspaceLayout.chatsPage({ reuseChats });
    if (page === 'roles') markup = rolesPage();
    if (page === 'extensions')
      markup =
        state.capabilitySection === 'catalog' ? await extensionUI.page() : await workspaceLayout.capabilityPage();
    if (page === 'stickers') markup = await workspaceLayout.stickersPage();
    if (page === 'memory') markup = await memoryUI.page();
    if (page === 'plugin') markup = await extensionUI.pluginPage(state.pluginPage);
    if (page === 'setup') {
      if (!state.reader) state.reader = await api('/api/reader-config');
      markup = setupPage();
    }
  } catch (error) {
    markup = `<section class="card">${empty('暂时无法读取', error.message, '<button class="button" id="retry-page">重试</button><a class="button" href="#overview">前往概览</a>', 'plug')}</section>`;
  }
  if (sequence !== renderSequence || state.page !== page) return;
  setLoading(body, false);
  if (markup == null) return;
  if (page === 'setup')
    markup += `<section class="card process-recovery-card">${header('端口与进程排查', '', '', 'tool')}<p class="card-description">遇端口占用或连接异常时可检查相关进程，不会自动停止程序。</p><button class="button" data-process-recovery>${icon('search')}检查端口与进程</button></section>`;
  body.innerHTML = markup;
  state.backgroundRendered = true;
  updateDraftUI();
  paintStatus();
  paintReaderSetup();
  if (page === 'plugin') extensionUI.mountPluginPage();
  if (page === 'memory') memoryUI.mount();
  if (page === 'stickers' && state.stickerSection === 'library') stickerManagerUI.mount();
  if (page === 'stickers' && state.stickerSection === 'collection')
    api('/api/sticker-pool')
      .then(pool => {
        if (sequence !== renderSequence || !$('#sticker-pool-status')) return;
        const labels = { selected: 'DS 已完成评选', waiting_retry: '等待 DS 重试' };
        $('#sticker-pool-status').textContent =
          '已入池 ' +
          pool.count +
          '/50 · 待评选 ' +
          (pool.waiting + pool.legacyWaiting) +
          ' · ' +
          (pool.review === 'reviewing'
            ? 'DS 正在评选'
            : (labels[pool.lastReview?.status] ?? (pool.waiting ? '等待 DS 评选' : '未满池或没有新候选')));
      })
      .catch(() => {});
  paintRoleOutline();
  $('#role-content')?.addEventListener('input', event => {
    const role = state.roles.find(r => r.name === state.selectedRole);
    const content = event.target.value;
    if (content === role.content && !roleSaves.has(role.name)) state.roleDrafts.delete(role.name);
    else state.roleDrafts.set(role.name, { name: role.name, content, revision: role.revision });
    $('#role-char-count').textContent = content.length + ' 字';
    updateDraftUI();
    paintRoleOutline();
  });
  if (state.settingsOpen) await openSettingsModal(state.settingsSection);
  else if ($('#settings-dialog')?.open) closeSettingsModal({ restoreHash: false });
}
async function refreshStatus() {
  if (state.closed || state.shuttingDown) return;
  try {
    state.status = await api('/api/status');
    $('#connection-error').hidden = true;
    paintStatus();
    if (state.status.activeJob) {
      if (!state.job || state.job.id !== state.status.activeJob.id) {
        $('#job-panel').hidden = false;
        syncJobPanelHost();
      }
      state.job = state.status.activeJob;
      paintJob();
      pollJob();
    } else if (state.status.latestJob && (!state.job || state.job.id === state.status.latestJob.id)) {
      state.job = state.status.latestJob;
      paintJob();
    }
  } catch (error) {
    updateMarkup($('#connection-label'), '<i class="dot failed"></i><span>控制台未连接</span>');
    $('#connection-label').title = '无法连接本机控制台，点击查看详情。';
    $('#connection-label').setAttribute('aria-label', '控制台未连接，查看详情');
    showError(error.message + ' 若后台控制台已关闭，请重新双击控制台入口。');
    if (state.page === 'overview' && $('#power-button')) {
      $('#power-title').textContent = '状态暂不可用';
      $('#power-button').disabled = true;
    }
  }
}
async function saveAll() {
  if (state.savingAll || roleSaves.size) return;
  const invalid = [...document.querySelectorAll('[data-path], [data-context-key]')].find(
    input => !input.checkValidity(),
  );
  if (invalid) {
    invalid.reportValidity();
    return;
  }
  state.savingAll = true;
  updateDraftUI();
  try {
    for (const name of [...state.roleDrafts.keys()]) await persistRole(name);
    if (configDirty()) {
      const result = await api('/api/config', { config: state.draft, revision: state.revision });
      state.config = result.config;
      state.draft = structuredClone(result.config);
      state.revision = result.revision;
    }
    if (readerDirty()) await persistReader();
    updateDraftUI();
    await refreshStatus();
    toast(state.status?.pendingApply ? '设置已保存，重启服务后生效。' : '设置已保存并生效。');
  } catch (error) {
    showError(error.message);
  } finally {
    state.savingAll = false;
    updateDraftUI();
  }
}
function paintJob() {
  const job = state.job;
  if (!job) return;
  const name = actions[job.action]?.[0] ?? '操作';
  const running = job.state === 'running';
  $('#job-title').textContent = name + (running ? '中' : job.state === 'succeeded' ? '完成' : '失败');
  $('#job-dot').className = 'dot ' + (running ? 'warning' : job.state === 'succeeded' ? 'online' : 'failed');
  $('#job-description').textContent =
    job.state === 'failed'
      ? job.message || '检查下方详细信息，修正配置或完成准备后重试。'
      : (actions[job.action]?.[1] ?? '');
  const output = $('#job-output');
  const wasAtBottom = output.scrollHeight - output.scrollTop - output.clientHeight < 50;
  output.textContent = job.output || '操作已开始，等待结果…';
  if (wasAtBottom) output.scrollTop = output.scrollHeight;
  $('#job-state').textContent = running
    ? '正在执行 · 可收起此窗口'
    : job.state === 'succeeded'
      ? '操作成功'
      : `操作未完成 · 退出码 ${job.exitCode}`;
  $('#job-retry').hidden = job.state !== 'failed';
  $('#job-recovery').hidden = job.state !== 'failed';
  $('#job-recovery').textContent = needsWeChatRepair(job.output) ? '修复微信连接' : '检查占用进程';
  $('#job-recovery').dataset.hookRepair = String($('#job-recovery').textContent === '修复微信连接');
  $('#activity-button').hidden = false;
  document.querySelectorAll('[data-action]').forEach(button => {
    button.disabled = running;
  });
  updateDraftUI();
  paintStatus();
  paintReaderSetup();
}
// 操作成功后 4 秒自动收起进度面板（鼠标停在面板上或焦点在面板内时顺延）；失败时保持打开以便查看原因，
// 收起后可用顶栏"操作记录"按钮重新打开
let jobAutoHide = 0;
function scheduleJobAutoHide() {
  clearTimeout(jobAutoHide);
  jobAutoHide = setTimeout(() => {
    const panel = $('#job-panel');
    if (state.job?.state !== 'succeeded' || panel.hidden) return;
    if (panel.matches(':hover') || panel.contains(document.activeElement)) return scheduleJobAutoHide();
    panel.hidden = true;
    syncJobPanelHost();
  }, 4000);
}
let jobPolling = false;
async function pollJob() {
  if (jobPolling) return;
  jobPolling = true;
  try {
    while (state.job?.state === 'running') {
      await new Promise(resolve => setTimeout(resolve, 1200));
      state.job = await api('/api/job?id=' + encodeURIComponent(state.job.id));
      paintJob();
    }
    if (['reader-connect', 'reader-check'].includes(state.job?.action)) {
      state.readerConnecting = false;
      if (state.job.readerConfigured) {
        state.reader = await api('/api/reader-config');
        state.readerDraft = { dbPath: state.reader.dbPath, myWxid: state.reader.myWxid, decryptKey: '' };
        state.readerError = '';
        if (state.job.accountSwitched) {
          const updated = await api('/api/config');
          state.config = updated.config;
          state.draft = structuredClone(updated.config);
          state.revision = updated.revision;
          state.names.clear();
          toast('账号已切换。请完整重开 DSH 后启动服务；新账号需要选择自己的允许的聊天。');
        }
        if (state.deployment) {
          state.deployment.configured = state.reader.verified;
          $('#setup-banner').hidden = state.reader.verified;
        }
      } else if (state.job.state === 'failed') state.readerError = state.job.message;
      if (state.page === 'setup') await renderPage();
      else if (state.settingsOpen && state.settingsSection === 'connections') await renderSettingsModal();
    }
    await refreshStatus();
    if (state.job?.state === 'succeeded' && !$('#job-panel').hidden) scheduleJobAutoHide();
    if ($('#job-panel').hidden && state.job && !state.job.accountSwitched)
      toast(
        (actions[state.job.action]?.[0] ?? '操作') +
          (state.job.state === 'succeeded' ? '已完成。' : '未完成，点击右上角操作记录查看原因。'),
      );
    if (state.job?.state === 'succeeded' && state.page === 'chats') await renderPage();
  } catch (error) {
    showError('操作状态暂时无法获取：' + error.message + '。正在通过运行状态重新检查，请勿重复执行。');
  } finally {
    jobPolling = false;
    paintReaderSetup();
  }
}
async function runAction(action, conversationKey) {
  if (action === 'reader-connect') return saveReader(true);
  if (action === 'reader-check' && readerDirty()) return saveReader(false);
  if (hasDraft() && !['reader-check', 'hook-check'].includes(action)) {
    toast('请先保存或放弃草稿，再执行操作。');
    return;
  }
  const run = async () => {
    try {
      const body = { action, ...(conversationKey ? { conversationKey } : {}) };
      state.job = await api('/api/jobs', body);
      state.jobBody = body;
      $('#job-panel').hidden = false;
      syncJobPanelHost();
      paintJob();
      pollJob();
    } catch (error) {
      showError(error.message);
    }
  };
  if (action === 'sessions-compact')
    return confirmAction(
      '压缩这个聊天的上下文',
      '会调用当前模型生成摘要，可能消耗额度；会话仍保留，完成后继续在同一会话中聊天。',
      '开始压缩',
      run,
    );
  if (['setup', 'hook-build', 'hook-pin', 'hook-unpin'].includes(action))
    return confirmAction(actions[action][0], actions[action][1], actions[action][0], run);
  await run();
}
async function browse(button) {
  button.disabled = true;
  try {
    const result = await api('/api/browse', { kind: button.dataset.browse });
    if (result.path) {
      const input = document.getElementById(button.dataset.target);
      if (input.dataset.path === 'hook.wechatExecutable') {
        const selected = await api('/api/wechat-client', { path: result.path });
        setPath(state.draft, 'hook.expectedVersion', selected.version);
      }
      input.value = result.path;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      if (button.dataset.target === 'reader-path') await discoverReader(false);
    }
  } catch (error) {
    toast(error.message);
  } finally {
    button.disabled = false;
  }
}
async function discoverReader(automatic) {
  if (state.readerScanning || state.readerConnecting || state.job?.state === 'running') return;
  state.readerScanning = true;
  state.readerError = '';
  paintReaderSetup();
  try {
    const { accounts } = await api('/api/reader-accounts', { dbPath: automatic ? '' : state.readerDraft.dbPath });
    state.readerAccounts = accounts;
    if (accounts.length === 1)
      Object.assign(state.readerDraft, { dbPath: accounts[0].dbPath, myWxid: accounts[0].myWxid, decryptKey: '' });
    else {
      state.readerDraft.myWxid = '';
      if (accounts.length > 1) state.readerDraft.dbPath = '';
      else
        state.readerError =
          '未找到微信账号目录。请在微信登录并等待同步，再选择文件夹；可在微信“设置 → 存储空间”查看文件保存位置。';
    }
  } catch (error) {
    state.readerError = error.message;
  } finally {
    state.readerScanning = false;
    await renderPage();
    $('#reader-account')?.focus();
  }
}
async function saveReader(autoKey = false) {
  if (configDirty() || state.roleDrafts.size) {
    toast('请先保存其他设置，再连接微信。');
    return;
  }
  try {
    await persistReader(autoKey);
    updateDraftUI();
    toast('正在连接并验证所选账号，请查看操作记录。');
  } catch (error) {
    state.readerError = error.message;
    paintReaderSetup();
  }
}
async function persistReader(autoKey = true) {
  if (!state.reader) throw new Error('读取设置尚未载入，请刷新页面。');
  if (state.readerConnecting || state.job?.state === 'running') throw new Error('请等待当前操作完成。');
  state.readerConnecting = true;
  state.readerError = '';
  paintReaderSetup();
  try {
    state.job = await api('/api/jobs', {
      action: 'reader-connect',
      autoKey,
      revision: state.reader.revision,
      ...state.readerDraft,
    });
    state.jobBody = { action: 'reader-connect', autoKey };
    $('#job-panel').hidden = false;
    syncJobPanelHost();
    paintJob();
    await pollJob();
    if (state.job?.state !== 'succeeded') throw new Error(state.job?.message || '连接尚未完成，请查看操作记录。');
  } finally {
    state.readerConnecting = false;
    paintReaderSetup();
  }
}
async function load() {
  const info = await fetch('/api/info').then(response => response.json());
  state.token = info.token;
  state.root = info.root;
  const [config, roles, chats, deployment] = await Promise.all([
    api('/api/config'),
    api('/api/roles'),
    api('/api/chats'),
    api('/api/deployment').catch(() => ({ installed: false })),
  ]);
  state.deployment = deployment;
  state.config = config.config;
  state.draft = structuredClone(config.config);
  state.revision = config.revision;
  state.roles = roles.roles;
  personaCategoryUI.setData(roles.categories);
  for (const chat of chats.chats) state.names.set(chat.key, chat.name);
  selectRoute(location.hash);
  if (deployment.installed) {
    $('#setup-nav').hidden = deployment.configured;
    $('#setup-banner').hidden = deployment.configured;
    if (!location.hash && !deployment.configured) {
      state.page = 'setup';
      currentRoute = { page: 'setup' };
    }
    actions.setup = ['检查内置依赖', '验证安装包内置的运行环境，无需安装系统 Python。'];
    const versionLabel = String(deployment.version ?? '0.4.0').replace(/^v?/i, 'v');
    $('.version').textContent = versionLabel;
    const updateTrigger = $('#check-updates');
    if (updateTrigger) {
      updateTrigger.title = '关闭窗口收起到托盘 · 点击检查更新';
      updateTrigger.setAttribute('aria-label', `当前版本 ${versionLabel}，点击检查更新`);
    }
  }
  await renderPage();
  await refreshStatus();
  if (!state.updateUIStarted) {
    state.updateUIStarted = true;
    startUpdateUI({ api, toast });
  }
}
// 聊天筛选：输入关键词或切换模式时就地筛选已渲染的列表，不重新请求、不丢失输入焦点
const syncChatFilter = () => {
  state.chatQuery = $('#chat-search-query')?.value ?? '';
  state.chatModeFilter = $('#chat-mode-filter')?.value ?? 'all';
  workspaceLayout.applyChatFilter();
};
document.addEventListener('submit', event => {
  if (event.target.id === 'chat-filter-form') {
    event.preventDefault();
    syncChatFilter();
  }
});
document.addEventListener('input', event => {
  if (event.target.id === 'chat-search-query' || event.target.id === 'chat-mode-filter') syncChatFilter();
});
document.addEventListener('change', event => {
  if (event.target.id === 'chat-mode-filter') {
    state.chatModeFilter = event.target.value;
    state.chatQuery = $('#chat-search-query').value;
    renderPage({ reuseChats: true });
  }
});
document.addEventListener('input', event => {
  const input = event.target;
  if (input.dataset.contextKey) {
    state.draft.wechat.context ??= {};
    state.draft.wechat.context.chats ??= {};
    if (input.value === '') delete state.draft.wechat.context.chats[input.dataset.contextKey];
    else state.draft.wechat.context.chats[input.dataset.contextKey] = Number(input.value);
    input.setCustomValidity(
      input.value !== '' &&
        Number(input.value) !== 0 &&
        (!Number.isSafeInteger(Number(input.value)) || Number(input.value) < 4000)
        ? '启用值至少 4000 token；填 0 关闭，留空继承全局。'
        : '',
    );
    updateDraftUI();
    return;
  }
  if (input.dataset.reader) {
    if (input.id === 'reader-account' && state.readerAccounts?.length) {
      const account = state.readerAccounts.find(a => a.dbPath === input.value);
      state.readerDraft.myWxid = account?.myWxid || '';
      state.readerDraft.dbPath = account?.dbPath || '';
      if ($('#reader-path')) $('#reader-path').value = state.readerDraft.dbPath;
    } else state.readerDraft[input.dataset.reader] = input.value;
    if (input.id === 'reader-path') {
      state.readerDraft.myWxid = '';
      state.readerAccounts = [];
      if ($('#reader-account')) $('#reader-account').innerHTML = '<option value="">点击“识别此目录”识别账号</option>';
    }
    state.readerError = '';
    updateDraftUI();
    paintReaderSetup();
    return;
  }
  if (!input.dataset.path || !state.draft) return;
  let value = input.type === 'checkbox' ? input.checked : input.type === 'number' ? Number(input.value) : input.value;
  if (input.dataset.transform === 'lines')
    value = input.value
      .split('\n')
      .map(v => v.trim())
      .filter(Boolean);
  if (input.dataset.transform === 'seconds') value = Math.round(Number(input.value) * 1000);
  if (input.dataset.transform === 'number') value = Number(input.value);
  setPath(state.draft, input.dataset.path, value);
  updateDraftUI();
});
document.addEventListener('change', event => {
  if (event.target.dataset.wakeKey) {
    const key = event.target.dataset.wakeKey;
    state.draft.wechat.chatModes ??= {};
    if (event.target.value === 'inherit') delete state.draft.wechat.chatModes[key];
    else state.draft.wechat.chatModes[key] = event.target.value;
    updateDraftUI();
    return;
  }
  if (event.target.dataset.stickerKey) {
    const key = event.target.dataset.stickerKey;
    state.draft.wechat.stickers ??= {};
    state.draft.wechat.stickers.chats ??= {};
    if (event.target.value === 'inherit') delete state.draft.wechat.stickers.chats[key];
    else state.draft.wechat.stickers.chats[key] = event.target.value === 'on';
    updateDraftUI();
    return;
  }
  if (event.target.dataset.searchKey) {
    const key = event.target.dataset.searchKey;
    state.draft.wechat.search ??= {};
    state.draft.wechat.search.chats ??= {};
    if (event.target.value === 'inherit') delete state.draft.wechat.search.chats[key];
    else state.draft.wechat.search.chats[key] = event.target.value === 'on';
    updateDraftUI();
    return;
  }
  if (event.target.dataset.proactiveKey) {
    const key = event.target.dataset.proactiveKey;
    state.draft.wechat.proactive ??= {};
    state.draft.wechat.proactive.chats ??= {};
    state.draft.wechat.proactive.chats[key] = event.target.value === 'on';
    updateDraftUI();
    return;
  }
  if (event.target.dataset.personaKey) {
    const key = event.target.dataset.personaKey;
    state.draft.persona.chats ??= {};
    if (event.target.value) state.draft.persona.chats[key] = event.target.value;
    else delete state.draft.persona.chats[key];
    updateDraftUI();
  }
});
document.addEventListener('click', async event => {
  const button = event.target.closest('button');
  if (!button) return;
  if (
    button.hasAttribute('data-repair-wechat') ||
    (button.id === 'job-recovery' && button.dataset.hookRepair === 'true')
  ) {
    if (hasDraft()) return toast('请先保存或放弃草稿，再修复微信连接。');
    return openProcessRecovery({
      api,
      modal,
      refreshStatus,
      toast,
      repairWeChat: true,
      onRecovered: async () => {
        closeModal();
        await runAction('wechat-open');
      },
    });
  }
  if (sessionGroupUI.click(button)) return;
  if (memoryUI.click(button)) return;
  if (personaCategoryUI.click(button)) return;
  if (button.matches('[data-process-recovery]') || button.id === 'job-recovery')
    return openProcessRecovery({ api, modal, refreshStatus, toast });
  if (button.hasAttribute('data-close')) return closeModal();
  if (button.dataset.action) return runAction(button.dataset.action, button.dataset.key);
  if (button.dataset.browse) return browse(button);
  if (button.dataset.mode) {
    state.draft.wechat.wake_mode = button.dataset.mode;
    const target = $('#behavior-mode') ?? $('#overview-mode');
    if (target) target.innerHTML = modeSelector();
    updateDraftUI();
    return;
  }
  if (button.dataset.layoutControl) {
    document.getElementById(button.dataset.layoutControl)?.click();
    return;
  }
  if (button.dataset.addChatKind) return addChats(button.dataset.addChatKind);
  if (button.dataset.chatSelect || button.dataset.chatDetailTab) {
    const key = button.dataset.chatSelect ?? state.selectedChat;
    const tab = button.dataset.chatDetailTab ?? state.chatDetailTab ?? 'summary';
    if (!(await workspaceLayout.selectChatDetail(key, tab))) {
      state.selectedChat = key;
      state.chatDetailTab = tab;
      await renderPage();
    }
    return;
  }
  if (button.dataset.kind) {
    state.chatKind = button.dataset.kind;
    renderPage({ reuseChats: true });
    return;
  }
  if (button.dataset.rebindGroup) return reconnectGroup(button.dataset.rebindGroup);
  if (button.dataset.role) {
    state.selectedRole = button.dataset.role;
    renderPage();
    return;
  }
  if (button.dataset.removeId) {
    const kind = button.dataset.chatKind ?? (state.chatKind === 'groups' ? 'groups' : 'private');
    state.draft.wechat.whitelist[kind] = state.draft.wechat.whitelist[kind].filter(
      id => String(id) !== button.dataset.removeId,
    );
    const key = `wechat:${kind === 'groups' ? 'group' : 'private'}:${button.dataset.removeId}`;
    delete state.draft.persona.chats?.[key];
    renderPage();
    updateDraftUI();
    return;
  }
  if (['add-chat', 'empty-add-chat'].includes(button.id)) return addChats();
  if (button.id === 'choose-assistant-admin') return chooseAssistantAdmin();
  if (button.id === 'new-role') return newRole();
  if (button.id === 'import-role') return importRole();
  if (button.id === 'save-role') return saveRole();
  if (button.id === 'delete-role') return deletePersona();
  if (button.id === 'set-default-role') {
    state.draft.persona.default = state.selectedRole;
    renderPage();
    updateDraftUI();
    return;
  }
  if (button.id === 'save-reader') return saveReader();
  if (button.id === 'detect-reader') return discoverReader(true);
  if (button.id === 'scan-reader') return discoverReader(false);
  if (button.id === 'copy-plugin-path') return copyPluginPath(button);
  if (button.id === 'open-plugin-folder') {
    window.desktop?.openPluginFolder().catch(() => toast('无法打开插件目录。'));
    return;
  }
  if (button.id === 'retry-page') return renderPage();
  if (['retry-settings', 'reload-log'].includes(button.id)) return renderSettingsModal();
  if (button.id === 'export-log') {
    if (window.desktop) {
      window.desktop
        .exportLog($('#log-view').textContent, state.logs?.file || 'wechatagent.log')
        .then(result => {
          if (result.saved) toast('日志已保存。');
        })
        .catch(() => toast('无法保存日志，请重试。'));
      return;
    }
    const blob = new Blob([$('#log-view').textContent], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = state.logs?.file || 'wechatagent.log';
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    return;
  }
  if (button.id === 'ack-dsh') {
    confirmAction(
      '确认已完整重开 DSH',
      '请先在诊断页准备配置，再从 DSH 托盘完全退出并重新打开。此确认会清除重开提示，不会替你退出 DSH。',
      '确认已重开',
      async () => {
        try {
          await api('/api/dsh-reopened', {});
          await refreshStatus();
          toast('已确认，请重启服务应用设置。');
        } catch (error) {
          showError(error.message);
        }
      },
    );
  }
});
function discardDrafts() {
  confirmAction('放弃未保存的更改', '已保存的设置和人格不会受影响。', '放弃更改', () => {
    state.draft = structuredClone(state.config);
    state.roleDrafts.clear();
    state.readerDraft = null;
    renderPage();
    updateDraftUI();
  });
}
$('#save-button').addEventListener('click', saveAll);
$('#discard-button').addEventListener('click', discardDrafts);
$('#settings-save-button')?.addEventListener('click', saveAll);
$('#settings-discard-button')?.addEventListener('click', discardDrafts);
$('#settings-button')?.addEventListener('click', () => {
  if ($('#settings-dialog')?.open) closeSettingsModal({ restoreHash: true });
  else {
    const target = '#settings/' + (state.settingsSection ?? 'chat');
    if (location.hash === target) void openSettingsModal(state.settingsSection ?? 'chat');
    else location.hash = target;
  }
});
$('#annual-report-button')?.addEventListener('click', () => {
  void annualReportDeck.open();
});
$('#settings-dialog-close')?.addEventListener('click', () => $('#settings-dialog').close());
$('#settings-dialog')?.addEventListener('close', () => {
  $('#settings-dialog').returnValue = '';
  closeSettingsModal({ restoreHash: true });
});
if (!('closedBy' in HTMLDialogElement.prototype)) {
  const settingsDialog = $('#settings-dialog');
  if (settingsDialog) {
    const outside = event => {
      const r = settingsDialog.getBoundingClientRect();
      return event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom;
    };
    let pressedOutside = false;
    settingsDialog.addEventListener('pointerdown', event => {
      pressedOutside = event.target === settingsDialog && outside(event);
    });
    settingsDialog.addEventListener('pointerup', event => {
      if (pressedOutside && outside(event)) settingsDialog.close();
      pressedOutside = false;
    });
  }
}
$('#modal-close').addEventListener('click', closeModal);
$('#modal').addEventListener('cancel', event => {
  event.preventDefault();
  closeModal();
});
$('#modal').addEventListener('click', event => {
  if (event.target === $('#modal')) {
    const bounds = $('#modal').getBoundingClientRect();
    if (
      event.clientX < bounds.left ||
      event.clientX > bounds.right ||
      event.clientY < bounds.top ||
      event.clientY > bounds.bottom
    )
      closeModal();
  }
});
$('#job-close').addEventListener('click', () => {
  $('#job-panel').hidden = true;
  syncJobPanelHost();
  if (state.job?.state === 'running') toast('操作继续在后台执行，完成后可刷新查看结果。');
});
$('#activity-button').addEventListener('click', () => {
  if (state.job) {
    $('#job-panel').hidden = false;
    syncJobPanelHost();
    paintJob();
  }
});
$('#job-retry').addEventListener('click', () => {
  if (state.jobBody?.action === 'reader-connect') saveReader(state.jobBody.autoKey);
  else if (state.jobBody) runAction(state.jobBody.action, state.jobBody.conversationKey);
  else toast('请回到对应页面重新执行。');
});
const mobileNavigation = matchMedia('(max-width:640px)');
function paintNavigation() {
  const open = mobileNavigation.matches && document.body.classList.contains('nav-open');
  $('#sidebar').inert = mobileNavigation.matches && !open;
  $('#sidebar').setAttribute('aria-hidden', String(mobileNavigation.matches && !open));
  $('#menu-button').setAttribute('aria-expanded', String(open));
  $('#menu-button').setAttribute('aria-label', open ? '关闭导航' : '打开导航');
}
$('#menu-button').addEventListener('click', () => {
  document.body.classList.toggle('nav-open');
  paintNavigation();
});
mobileNavigation.addEventListener('change', () => {
  document.body.classList.remove('nav-open');
  paintNavigation();
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && !$('#modal').open && document.body.classList.contains('nav-open')) {
    document.body.classList.remove('nav-open');
    paintNavigation();
    $('#menu-button').focus();
  }
});
paintNavigation();
$('#quit-console').addEventListener('click', () => {
  if (hasDraft()) return toast('请先保存或放弃草稿，再退出控制台。');
  const automatic = window.desktop?.shutdownOnExit === true;
  confirmAction(
    automatic ? '退出并停止后台服务' : window.desktop ? '退出应用' : '退出控制台',
    automatic
      ? '退出前会停止本实例的消息读取、自动回复、主动聊天和发送队列。微信和外部 DSH 会继续运行。下次打开应用后可重新启动服务。'
      : '当前只关闭管理界面，聊天服务继续运行；需要停止时请先手动停止服务。',
    automatic ? '停止并退出' : window.desktop ? '退出应用' : '退出控制台',
    async () => {
      try {
        await api('/api/quit', {});
        state.closed = true;
        if (window.desktop) {
          $('#connection-label').innerHTML =
            '<i class="dot"></i><span>' + (automatic ? '正在退出并停止后台服务…' : '正在退出应用…') + '</span>';
          return;
        }
        $('#connection-label').innerHTML = '<i class="dot"></i>控制台已关闭';
        $('#page-body').innerHTML = empty(
          '控制台已关闭',
          '聊天服务继续运行。需要管理时，重新双击 WeChatAgent-Console.vbs。',
          '',
          'power',
        );
      } catch (error) {
        showError(error.message);
      }
    },
  );
});
if (window.desktop) {
  document.body.classList.add('desktop-mode');
  $('.brand span').textContent = '桌面应用';
  $('.breadcrumb > span:first-of-type').textContent = 'WeChatAgent';
  $('.version').textContent = 'v0.4.0';
  const updateTrigger = $('#check-updates');
  if (updateTrigger) {
    updateTrigger.title = '关闭窗口收起到托盘 · 点击检查更新';
    updateTrigger.setAttribute('aria-label', '当前版本 v0.4.0，点击检查更新');
  }
  const quitButton = $('#quit-console');
  if (quitButton) {
    quitButton.setAttribute('aria-label', '退出应用');
    quitButton.title = '退出应用';
  }
}
document.addEventListener('click', event => {
  if (
    document.body.classList.contains('nav-open') &&
    !event.target.closest('.sidebar') &&
    !event.target.closest('#menu-button')
  ) {
    document.body.classList.remove('nav-open');
    paintNavigation();
  }
});
window.addEventListener('hashchange', async () => {
  const next = consoleRoute(location.hash);
  if (next.page === 'settings') {
    selectRoute(location.hash);
    if (!state.backgroundRendered) await renderPage();
    else await renderPage({ settingsOnly: true });
    return;
  }
  const scroller = $('#workspace-scroll');
  pageScroll.set(routeKey(currentRoute), scroller ? scroller.scrollTop : window.scrollY);
  selectRoute(location.hash);
  const selectedRoute = routeKey(currentRoute);
  document.body.classList.remove('nav-open');
  paintNavigation();
  await renderPage({ reuseChats: next.page === 'chats' && !next.detail && state.chatDetailTab !== 'usage' });
  if (routeKey(currentRoute) === selectedRoute) {
    const top = pageScroll.get(selectedRoute) ?? 0;
    if (scroller) scroller.scrollTo(0, top);
    else window.scrollTo(0, top);
  }
});
document.addEventListener('click', event => {
  for (const menu of document.querySelectorAll('.action-menu[open]'))
    if (!menu.contains(event.target)) menu.open = false;
});
window.addEventListener('beforeunload', event => {
  if (hasDraft() || document.querySelector('#chat-settings-form [type=submit]:not(:disabled)')) {
    event.preventDefault();
    event.returnValue = '';
  }
});
function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  $('#theme-button').innerHTML = icon(theme === 'dark' ? 'sun' : 'moon') + '<span>切换主题</span>';
  $('#theme-button').setAttribute('aria-label', theme === 'dark' ? '切换浅色主题' : '切换深色主题');
  window.desktop?.setTheme(theme).catch(() => {});
}
let savedTheme;
try {
  savedTheme = localStorage.getItem('wechatagent-console-theme');
} catch {}
applyTheme(
  window.desktop?.initialTheme ??
    (savedTheme === 'dark' || savedTheme === 'light'
      ? savedTheme
      : matchMedia('(prefers-color-scheme: dark)').matches
        ? 'dark'
        : 'light'),
);
$('#theme-button').addEventListener('click', () => {
  const theme = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  applyTheme(theme);
  try {
    localStorage.setItem('wechatagent-console-theme', theme);
  } catch {}
});
initAppearance({ modal, closeModal, toast, escapeHtml, icon });
$('#refresh-button').addEventListener('click', async () => {
  if (state.refreshing) return;
  const button = $('#refresh-button');
  state.refreshing = true;
  button.disabled = true;
  button.classList.add('is-refreshing');
  button.setAttribute('aria-label', '正在刷新');
  try {
    if (!state.config) {
      await load();
      return;
    }
    if (hasDraft()) {
      await refreshStatus();
      toast('状态已刷新，未保存的草稿已保留。');
      return;
    }
    const [config, roles] = await Promise.all([api('/api/config'), api('/api/roles')]);
    // A user can begin editing while the refresh request is in flight.
    if (hasDraft()) {
      await refreshStatus();
      toast('状态已刷新，新输入的草稿已保留。');
      return;
    }
    state.config = config.config;
    state.draft = structuredClone(config.config);
    state.revision = config.revision;
    state.roles = roles.roles;
    personaCategoryUI.setData(roles.categories);
    state.reader = null;
    state.readerDraft = null;
    await renderPage();
    await refreshStatus();
  } catch (error) {
    showError(error.message);
  } finally {
    state.refreshing = false;
    button.disabled = false;
    button.classList.remove('is-refreshing');
    button.setAttribute('aria-label', '刷新当前页面');
  }
});
load().catch(error => {
  $('#connection-label').innerHTML = '<i class="dot failed"></i><span>控制台未连接</span>';
  $('#connection-label').setAttribute('aria-label', '控制台未连接，查看详情');
  showError(error.message || '控制台未连接，请重新双击控制台入口。');
  $('#page-body').innerHTML = empty(
    '暂时无法打开控制台',
    '检查本机配置后点击右上角刷新，或重新双击控制台入口。',
    '',
    'plug',
  );
});
setInterval(() => {
  if (!document.hidden && state.token) refreshStatus();
}, 5000);

document.addEventListener('click', async event => {
  const target = event.target.closest('[data-assistant-status],[data-assistant-cancel]');
  if (!target) return;
  target.disabled = true;
  try {
    const action = target.dataset.assistantCancel ? 'cancel' : 'status',
      result = await api('/api/assistant-task/' + action, {
        key: target.dataset.assistantCancel ?? target.dataset.assistantStatus,
        ...(target.dataset.assistantTaskId ? { taskId: target.dataset.assistantTaskId } : {}),
      });
    if (action === 'cancel') toast('已请求取消任务。');
    else
      modal(
        '助手任务状态',
        '<pre class="log-output">' +
          escapeHtml(
            result.text ?? (result.running ? '任务正在执行，请在 DSH 查看进度或审批。' : '当前没有正在执行的任务。'),
          ) +
          '</pre>',
      );
    await renderPage();
  } catch (error) {
    toast(error.message);
  } finally {
    target.disabled = false;
  }
});

// Context repair is local configuration maintenance, separate from paid compaction.
document.addEventListener('click', event => {
  const button = event.target.closest('[data-context-repair]');
  if (!button || button.disabled) return;
  if (hasDraft()) {
    toast('请先保存或放弃草稿，再修复上下文。');
    return;
  }
  confirmAction(
    '修复这个聊天的上下文',
    '重新绑定当前人格前缀并刷新模型可见窗口。会话 ID、原始历史与能力权限保留；不调用模型，不补发此前失败的消息。',
    '修复上下文',
    async () => {
      button.disabled = true;
      button.setAttribute('aria-busy', 'true');
      try {
        await api('/api/sessions/repair-context', {
          key: button.dataset.contextRepair,
          expectedSessionId: button.dataset.contextSession,
          confirmed: true,
        });
        await renderPage();
        toast('已重新绑定上下文，下一条新消息将验证修复结果。');
      } catch (error) {
        showError(error.message);
      } finally {
        button.disabled = false;
        button.removeAttribute('aria-busy');
      }
    },
  );
});
// ---------- 人格编辑器大纲 ----------
// 列出 Markdown 标题（# 至 ####），点击后把光标与滚动位置移到该标题；少于 2 个标题时隐藏
function paintRoleOutline() {
  const outline = $('#role-outline'),
    editor = $('#role-content');
  if (!outline || !editor) return;
  const headings = [];
  let offset = 0;
  for (const line of editor.value.split('\n')) {
    const match = /^(#{1,4})\s+(.+)/.exec(line);
    if (match) headings.push({ level: match[1].length, text: match[2].replace(/[*_`]/g, '').trim(), offset });
    offset += line.length + 1;
  }
  outline.hidden = headings.length < 2;
  outline.replaceChildren(
    ...headings.slice(0, 40).map(heading => {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'role-outline-item level-' + heading.level;
      item.textContent = heading.text;
      item.addEventListener('click', () => jumpInEditor(editor, heading.offset));
      return item;
    }),
  );
}
// 文本框会自动换行，按行号估算滚动位置不准；用同宽同字体的隐藏副本量出标题之前文字的实际高度
function jumpInEditor(editor, offset) {
  const style = getComputedStyle(editor),
    mirror = document.createElement('div');
  for (const name of [
    'fontFamily',
    'fontSize',
    'fontWeight',
    'lineHeight',
    'letterSpacing',
    'paddingTop',
    'paddingRight',
    'paddingLeft',
    'wordBreak',
    'overflowWrap',
    'tabSize',
  ])
    mirror.style[name] = style[name];
  mirror.style.position = 'absolute';
  mirror.style.visibility = 'hidden';
  mirror.style.whiteSpace = 'pre-wrap';
  mirror.style.boxSizing = 'border-box';
  mirror.style.width = editor.clientWidth + 'px';
  mirror.textContent = editor.value.slice(0, offset);
  document.body.append(mirror);
  const before = mirror.scrollHeight - parseFloat(style.paddingTop);
  mirror.remove();
  editor.focus({ preventScroll: true });
  editor.setSelectionRange(offset, offset);
  editor.scrollTop = Math.max(0, before - parseFloat(style.lineHeight || '20'));
}

// ---------- 较长的帮助文字默认收起 ----------
// 超过两行的说明收起为两行，可点击"展开说明"查看全文，避免设置页满屏小字
function clampLongHelp(root) {
  const notes = [...root.querySelectorAll('.field > small, .switch-row p')].filter(note => !note.dataset.clamp);
  for (const note of notes) {
    note.dataset.clamp = 'checked';
    note.classList.add('help-clamped');
  }
  // Read the entire batch before changing classes or inserting buttons.
  const overflow = notes.map(note => note.scrollHeight > note.clientHeight + 1);
  for (const [index, note] of notes.entries()) {
    if (!overflow[index]) {
      note.classList.remove('help-clamped');
      continue;
    }
    const more = document.createElement('button');
    more.type = 'button';
    more.className = 'link-button help-more';
    more.textContent = '展开说明';
    more.setAttribute('aria-expanded', 'false');
    more.addEventListener('click', () => {
      const open = !note.classList.toggle('help-clamped');
      more.textContent = open ? '收起说明' : '展开说明';
      more.setAttribute('aria-expanded', String(open));
    });
    note.after(more);
  }
}
for (const id of ['page-body', 'modal-content', 'settings-dialog-body']) {
  const root = document.getElementById(id);
  if (root) new MutationObserver(() => clampLongHelp(root)).observe(root, { childList: true });
}
