import {pluginConfigUi} from './plugin-config-ui.mjs';
import {createPluginUiHost,pluginUiHeaders} from './plugin-ui.mjs';
import {inspectWeChatClient} from './wechat-client-selection.mjs';
import {feedbackSnapshot,saveFeedback} from '../packages/dsh-social-bridge-plugin/assistant-feedback.mjs';
import {createMemoryConsole} from './memory-console.mjs';
import {buildAnnualReport,readQuoteContext,readAnnualStickerImage,buildNarrativePrompt,parseNarrativeResponse,saveAnnualNarrative,formatAnnualReportMessage} from './annual-report.mjs';
import {createSettingsActionRunner,settingsActionBytes} from './plugin-settings-actions.mjs';
import {createVoiceHostStatus} from './voice-host-status.mjs';
import fs from 'node:fs';
import {createPersonaCategories} from './persona-categories.mjs';
import {createUpdateChecker} from './update-check.mjs';
import {builtinCatalog,applyBuiltinUpdate,extensionPresentation} from './extension-status.mjs';
import {pluginCatalog,updatePlugin,archivePlugin,runtimeCatalog,scanPlugins,capabilityCandidates} from '../packages/plugin-api/catalog.mjs';
import {hostCompatibility,HOST_RUNTIME,PLUGIN_HOT_RELOAD,VOICE_ADAPTER_CAPABILITIES,pluginMatchesRuntime} from '../packages/plugin-api/contract.mjs';
import {packageFiles,inspectPackage} from '../packages/plugin-api/catalog.mjs';
import {PluginInstaller} from '../packages/plugin-api/installer.mjs';
import {packZip} from '../packages/plugin-api/zip.mjs';
import {bundledExtensionCatalog,saveBundledExtension} from './bundled-extensions.mjs';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { validateConfig, projectRoot } from './project-config.mjs';
import { withoutLiveSettings } from '../public/console/layout-model.mjs';
import { conversationId } from './hook-onebot.mjs';
import { inputVoiceTool } from './input-sender.mjs';
import { outputFeature } from './voice-synthesis.mjs';
import { PLUGIN_RUNTIME_ROUTE } from './voice-send.mjs';
import { runConsoleCommand, taskFailureMessage, windowsPowerShellEnvironment, windowsPowerShellExecutable } from './console-process.mjs';
import { personaError,personaReferences } from '../public/console/persona-files.mjs';
import {applyChatSettings} from '../public/console/conversation-settings.mjs';
import { runReaderSetup, readerSetupMessage } from './reader-setup.mjs';
import { dshConfigurationMatches,sameProjectPath } from './dsh-configuration.mjs';
import { createProcessRecovery,startupConflictPorts } from './process-recovery.mjs';
import { readerAccountId, cachedReaderAccount, applyReaderAccount,activeReaderAccount } from './reader-account-state.mjs';
import {verifyWeChatAccount} from './wechat-account-check.mjs';

const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const fault = (message, status = 400) => Object.assign(new Error(message), { status });
const setupCode = value => typeof value==='string'&&/^(?:READER|WECHAT|HOOK|REVIEWED)_[A-Z0-9_]{1,65}$/.test(value)?value:'';
const atomic = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(temp, file);
};
const optionalJson = (file, fallback = {}) => fs.existsSync(file) ? readJson(file) : fallback;
const roleName = name => typeof name === 'string' && /^[^\\/\0.][^\\/\0]{0,60}$/.test(name) && !name.includes('..') && !/[<>:"|?*\r\n]/.test(name) && !/[. ]$/.test(name) && !/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i.test(name);
const portOpen = port => new Promise(resolve => {
  const socket = net.connect({ host: '127.0.0.1', port });
  const finish = value => { socket.destroy(); resolve(value); };
  socket.setTimeout(600); socket.once('connect', () => finish(true)); socket.once('error', () => finish(false)); socket.once('timeout', () => finish(false));
});

export function validateConsoleConfig(config, root) {
  try { validateConfig(config); } catch (error) {
    const translations = [
      [/distinct|ports|Required ports/, '端口必须为 1024–65535 的整数，且不能互相重复。'],
      [/loopback/, '发送后端地址必须是本机回环 HTTP 地址。'],
      [/matching|version/, '请选择受支持且与发送组件匹配的微信版本及程序。'],
      [/persona/, '人格名称不能包含路径、点号前缀或无效字符。'],
      [/OneBot IDs/, '聊天 ID 必须是有效的正整数。'],
      [/nicknames|Python/, '请填写 Python 程序位置与至少一个账号昵称。'],
      [/provider|model/, '请填写有效的模型提供方与模型标识。'],
      [/wake_mode/, '请选择自然参与或唤醒后回复。'],
      [/sticker/, '表情发送与标签缓存必须使用开关值，聊天覆盖设置需要有效聊天 ID。'],
      [/webReader/, '网页阅读设置必须是开关值。'],
      [/search/, '请检查联网搜索开关、聊天 ID 和单轮次数范围。每轮搜索次数为 1–3，摘要长度为 256–3000 字符。'],
      [/proactive/, '请检查主动聊天开关、内容方向、时间段和间隔。时间为 HH:MM，主动间隔为 30–1440 分钟。'],
      [/context/, '请检查上下文压缩设置：阈值为 4,000–2,000,000 token，空闲等待为 15–3,600 秒；单个聊天填 0 可关闭。'],
      [/Hook/, '请检查发送请求超时、回执等待时间和并发上限。'],
    ];
    throw fault(translations.find(([pattern]) => pattern.test(error.message))?.[1] ?? '配置格式无效，请检查连接与回复设置。');
  }
  for (const value of [config.runtime.python, config.runtime.dshDesktop ?? '']) {
    if (typeof value !== 'string' || /[\0\r\n"]/.test(value) || value.length > 1024) throw fault('程序路径包含无效字符。');
  }
  for (const list of [config.account.nicknames, config.wechat.wake_words]) {
    if (!Array.isArray(list) || list.length > 50 || list.some(v => typeof v !== 'string' || !v.trim() || v.length > 100)) throw fault('昵称与唤醒词必须是有效文字，每项不超过 100 字。');
  }
  const ranges = { batch_ms: [0, 60000], min_interval_ms: [0, 3600000], private_min_interval_ms: [0, 3600000], max_per_minute: [1, 1000], max_per_ten_minutes: [1, 10000] };
  for (const [key, [low, high]] of Object.entries(ranges)) {
    if (!Number.isInteger(config.social?.[key]) || config.social[key] < low || config.social[key] > high) throw fault(`回复频率 ${key} 必须在 ${low}–${high} 范围内。`);
  }
  for (const [key, value] of Object.entries(config.persona.chats ?? {})) {
    if (!/^wechat:(private|group):[1-9]\d*$/.test(key) || !roleName(value)) throw fault('聊天人格映射无效。');
  }
  for (const name of [config.persona.default, ...Object.values(config.persona.chats ?? {})]) {
    if (!roleName(name) || !fs.existsSync(path.join(root, 'roles', name + '.md'))) throw fault(`找不到人格「${name}」，请先在“人格”页面创建。`);
  }
  for (const key of ['allowStickerCdn', 'allowStickerCdnAlias']) {
    if (typeof config.wechat.media?.[key] !== 'boolean') throw fault('图片设置必须是开关值。');
  }
  return config;
}

import {allowedConversation,validateConversationSettings,conversationWorkMode} from '../packages/dsh-social-bridge-plugin/conversation-policy.mjs';
export function createConsole({ root = projectRoot, port = 3210, runner, readerSetup = runReaderSetup, accountVerifier = verifyWeChatAccount, fetchImpl = fetch, nodeExecutable = process.execPath, filePicker, onQuit, processProbe, processStop, voiceCapabilities, wechatClientInspector = inspectWeChatClient, voiceTool = inputVoiceTool, voicePlugins } = {}) {
  const updates=createUpdateChecker({root,fetchImpl});
  const publicDir = path.join(projectRoot, 'public', 'console');
  const pluginInstaller=new PluginInstaller(root);
  const voiceStatus=createVoiceHostStatus({root,...(voiceCapabilities?{readCapabilities:voiceCapabilities}:{})});
  const personaCategories=createPersonaCategories(root);
  const categorySnapshot=()=>{try{return personaCategories.read();}catch(error){return {categories:[],assignments:{},revision:null,error:error.message};}};
  const configFile = path.join(root, 'config', 'wechatagent.json');
  const preferenceFile = path.join(root, 'state', 'console-state.json');
  const deletedPersonaFile = name => path.join(root,'state','deleted-personas',hash(name.toLocaleLowerCase())+'.json');
  const readerFile = path.join(root, 'state', 'weflow', 'WeFlow-config.json');
  const readerRevision = () => hash(JSON.stringify(optionalJson(readerFile)));
  const readerVerified = () => optionalJson(preferenceFile).readerVerifiedRevision === readerRevision();
  const csrf = crypto.randomBytes(32).toString('hex');
  const pluginPages = createPluginUiHost({root, secret: csrf});
  const settingsActions=createSettingsActionRunner({root,describe:item=>pluginPages.describe(item)});
  const jobs = new Map(); let activeJob = null; let latestJob = null; let protectingCredential = false;
  let processRecoveryBusy=false;
  let shutdownPromise=null,shuttingDown=false;
  const processRecovery=createProcessRecovery({root,probe:processProbe,stop:processStop});
  let statusPromise; let statusTime = 0;
  const memoryView=createMemoryConsole({root,configFor:()=>snapshot().config,plugin});
  const snapshot = () => {
    const raw = fs.readFileSync(fs.existsSync(configFile) ? configFile : path.join(root, 'config', 'wechatagent.example.json'), 'utf8');
    return { config: JSON.parse(raw.replace(/^\uFEFF/, '')), revision: hash(raw) };
  };
  const safeText = input => {
    let text = String(input ?? '');
    for (const relative of ['state/social-dsh-token.txt', 'state/hook/native-token.txt']) {
      const file = path.join(root, relative);
      if (fs.existsSync(file)) { const secret = fs.readFileSync(file, 'utf8').trim(); if (secret) text = text.split(secret).join('[已隐藏]'); }
    }
    let io = {}; try { io = optionalJson(path.join(root, 'state', 'wechat-io-config.json')); } catch {}
    if (io.reader_token) text = text.split(io.reader_token).join('[已隐藏]');
    return text.replace(/(Bearer\s+)[^\s"']+/gi, '$1[已隐藏]').replace(/((?:decryptKey|access_token|api[_-]?key|password|reader_token)\s*[":=]+\s*")[^"]*/gi, '$1[已隐藏]').replace(/userdpapi:[A-Za-z0-9+/=]+/g, '[已隐藏凭据]').replace(/\b[0-9a-f]{64}\b/gi, '[已隐藏凭据]');
  };
  const backup = file => {
    if (!fs.existsSync(file)) return;
    const dir = path.join(root, 'state', 'console-backups');
    fs.mkdirSync(dir, { recursive: true });
    fs.copyFileSync(file, path.join(dir, `${path.basename(file)}.${Date.now()}.${crypto.randomBytes(3).toString('hex')}.bak`));
  };
  const markPending = (dsh = false) => {
    const previous = optionalJson(preferenceFile);
    atomic(preferenceFile, { ...previous, pendingApply: true, dshRestartRequired: previous.dshRestartRequired || dsh });
    statusTime = 0;
  };
  const assertIdle = () => { if(shuttingDown)throw fault('正在退出并停止后台服务，请等待操作完成。',409);if (activeJob || protectingCredential || processRecoveryBusy) throw fault('有操作正在进行，请等它完成后再保存或执行其他操作。', 409); };
  function shutdown() {
    if(shutdownPromise)return shutdownPromise;
    assertIdle();shuttingDown=true;let output='';
    shutdownPromise=Promise.resolve().then(()=>execute({...command('stop'),timeoutMs:70000},chunk=>{output=safeText(output+chunk.toString()).slice(-12000);})).then(code=>{
      const logDir=path.join(root,'state','logs');fs.mkdirSync(logDir,{recursive:true});
      fs.writeFileSync(path.join(logDir,'shutdown.log'),new Date().toISOString()+'\n'+output+'\nexit='+code+'\n');
      if(code!==0)throw fault('后台服务未能全部停止。请查看运行日志 shutdown.log 后重试退出。',503);
      statusTime=0;return {ok:true};
    }).catch(error=>{shuttingDown=false;shutdownPromise=null;throw error;});
    return shutdownPromise;
  }
  async function remote(url, token, timeout = 2200) {
    const response = await fetchImpl(url, { headers: token ? { Authorization: `Bearer ${token}` } : {}, signal: AbortSignal.timeout(timeout) });
    if (!response.ok) throw fault('连接服务暂不可用。请检查服务是否启动。', 503);
    const data = await response.json();
    if (data.success === false) throw fault('读取服务返回错误，请查看运行日志。', 503);
    return data;
  }
  async function reader(route) {
    const { config } = snapshot(); const io = optionalJson(path.join(root, 'state', 'wechat-io-config.json'));
    if (!io.reader_token) throw fault('读取连接尚未准备，请先启动服务。', 503);
    return remote(`http://127.0.0.1:${config.ports.weflow}${route}`, io.reader_token, 5000);
  }
  // 前台录音发语音. Diagnosis and the audio check never send anything to WeChat; only the
  // trial does, and only after the user confirmed it in the console.
  const voiceCode = error => /^[A-Z][A-Z0-9_]{2,79}$/.test(error?.code ?? '') ? error.code : /^[A-Z][A-Z0-9_]{2,79}$/.test(error?.message ?? '') ? error.message : 'INPUT_WORKER_FAILED';
  // Long enough (about four seconds) for the receipt's audio comparison to be clear.
  const TRIAL_TEXT = '这是一条前台录音测试语音，用来确认微信是从虚拟音频线录音的。';
  let lastTrial = '';
  async function filehelperTarget() {
    const sessions = await reader('/api/v1/sessions?limit=500');
    const session = (sessions.sessions ?? []).find(item => item.username === 'filehelper');
    if (!session) return { found: false };
    const id = String(conversationId('filehelper', session.displayName, session.conversationId));
    const key = 'wechat:private:' + id;
    let synthesis = 0;
    try { synthesis = voicePlugins ? voicePlugins(key) : capabilityCandidates(root, outputFeature, key).length; } catch {}
    return { found: true, key, whitelisted: snapshot().config.wechat.whitelist.private.map(String).includes(id), synthesis };
  }
  async function inputVoiceDiagnosis() {
    const { config } = snapshot();
    const io = optionalJson(path.join(root, 'state', 'wechat-io-config.json'));
    const [report, readerState, adapter, target] = await Promise.all([
      voiceTool(root, 'voice-diagnose').catch(error => ({ toolError: voiceCode(error) })),
      io.reader_token ? remote(`http://127.0.0.1:${config.ports.weflow}/api/v1/reader/status`, io.reader_token).catch(() => null) : null,
      remote(`http://127.0.0.1:${config.ports.adapter}/status`).catch(() => null),
      filehelperTarget().catch(() => null),
    ]);
    return { report, target,
      reader: readerState?.accountDirectory ? { account: String(readerState.accountDirectory) } : null,
      adapter: adapter ? { backend: String(adapter.backend ?? ''), voiceSend: adapter.foreground_voice_send === true, voiceTrial: adapter.foreground_voice_trial === true,
        voiceRoute: ['system', 'verified', 'unverified', 'failed'].includes(adapter.foreground_voice_route) ? adapter.foreground_voice_route : '',
        voiceError: /^[A-Z][A-Z0-9_]{2,79}$/.test(adapter.foreground_voice_error ?? '') ? adapter.foreground_voice_error : '', paused: adapter.paused === true } : null };
  }
  function voiceSendToken() {
    const tokenFile = path.join(root, 'state', 'voice-send.token');
    try { const token = fs.readFileSync(tokenFile, 'utf8').trim(); if (/^[a-f0-9]{64}$/.test(token)) return token; }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    const token = crypto.randomBytes(32).toString('hex');
    fs.mkdirSync(path.dirname(tokenFile), { recursive: true });
    fs.writeFileSync(tokenFile, token, { mode: 0o600 });
    return token;
  }
  async function voiceTestTarget(config, id) {
    if (!/^[1-9][0-9]{0,15}$/.test(id) || !(config.input?.voiceTestTargets ?? []).includes(id)) throw fault('这个聊天不在前台录音的测试目标（input.voiceTestTargets）里。', 409);
    const sessions = await reader('/api/v1/sessions?limit=500');
    const session = (sessions.sessions ?? []).find(item => !item.username?.includes('@chatroom') && item.username !== 'filehelper' &&
      String(conversationId(item.username, item.displayName, item.conversationId)) === id);
    if (!session) return { found: false };
    const key = 'wechat:private:' + id;
    let synthesis = 0;
    try { synthesis = voicePlugins ? voicePlugins(key) : capabilityCandidates(root, outputFeature, key).length; } catch {}
    return { found: true, key, whitelisted: config.wechat.whitelist.private.map(String).includes(id), synthesis };
  }
  function voiceTrialConfig() {
    const { config } = snapshot();
    if (config.runtime.sender !== 'wechat-input' || config.input?.voiceSend !== true) throw fault('请先把发送后端设为前台模拟输入并开启前台录音，保存后重启服务。', 409);
    return config;
  }
  async function voiceTrial(deliveryId, send) {
    const config = voiceTrialConfig();
    const response = await fetchImpl(`http://127.0.0.1:${config.ports.adapter}/api/voice/send${send ? '-text' : '/' + deliveryId}`, {
      method: send ? 'POST' : 'GET', signal: AbortSignal.timeout(send ? 110000 : 8000),
      headers: { Authorization: 'Bearer ' + voiceSendToken(), ...(send ? { 'Content-Type': 'application/json' } : {}) },
      ...(send ? { body: JSON.stringify(send) } : {}),
    }).catch(() => { throw fault('消息桥接服务没有响应，请确认服务已启动。', 503); });
    const result = await response.json().catch(() => ({}));
    if (!response.ok && !result.error) throw fault('消息桥接服务返回异常，请查看运行日志。', 503);
    const pick = ({ deliveryId, status, error, reason, durationMs, messageId, serverMessageId, receiptSource, submitState, interruption, receiptNote, truncated }) =>
      ({ deliveryId, status, error, reason, durationMs, messageId, serverMessageId, receiptSource, submitState, interruption, receiptNote, truncated });
    return { deliveryId, ...pick(result), ...(result.error && !result.status ? { status: 'rejected' } : {}) };
  }
  async function stickerManager(route,body) {
    const {config}=snapshot(),io=optionalJson(path.join(root,'state','wechat-io-config.json'));
    if(!io.reader_token)throw fault('请先连接微信并启动读取服务，再管理表情包。',503);
    let response;
    try{response=await fetchImpl(`http://127.0.0.1:${config.ports.weflow}/api/v1/stickers/manage${route}`,{method:body===undefined?'GET':'POST',headers:{Authorization:'Bearer '+io.reader_token,...(body===undefined?{}:{'Content-Type':'application/json'})},...(body===undefined?{}:{body:JSON.stringify(body)}),signal:AbortSignal.timeout(15000)});}
    catch{throw fault('表情池暂时无法连接，请确认读取服务已启动。',503);}
    const data=await response.json();
    if(!response.ok){
      const messages={STICKER_MANAGER_ACCOUNT_CHANGED:'微信账号已变化，请刷新表情管理页面后重试。',STICKER_MANAGER_CHANGED:'表情池已更新，请刷新列表后重试。',STICKER_MANAGER_BUSY:'已有图片正在导入，请稍后重试。',STICKER_MANAGER_FULL:'表情池已满 50 张，请先删除不需要的表情再添加。',STICKER_MANAGER_TOO_LARGE:'每张图片不能超过 8 MB。',STICKER_MANAGER_INVALID_IMAGE:'图片无效或过大。支持 GIF、PNG、JPG、WebP，最多 64 帧、边长不超过 4096 像素。',STICKER_MANAGER_INVALID:'请检查名称、描述和标签：名称与描述最多 120 字，标签最多 6 个、每个最多 16 字。',STICKER_MANAGER_NOT_FOUND:'这张表情已移除，请刷新列表。',STICKER_MANAGER_INTEGRITY:'图片校验失败，原有表情未修改。'};
      throw fault(messages[data.error]??(response.status===404?'读取服务尚未加载表情管理功能，请退出重开 WeChatAgent 并重启服务。':'表情管理暂时不可用，请查看读取服务日志。'),[400,404,409,413].includes(response.status)?response.status:503);
    }
    return data;
  }
  // Concurrent read-only panels can share the same in-flight identity check.
  // A completed check is never reused by a subsequent request or a write.
  let pendingHealth;
  async function pluginConnection({ share = true } = {}) {
    const { config } = snapshot();
    const tokenFile = path.join(root, 'state', 'social-dsh-token.txt');
    if (!fs.existsSync(tokenFile)) throw fault('模型连接尚未准备，请先打开 DSH 并启用本项目插件。', 503);
    const token = fs.readFileSync(tokenFile, 'utf8').trim();
    const origin = `http://127.0.0.1:${config.ports.dshPlugin}`;
    if (share && pendingHealth?.origin === origin && pendingHealth.token === token) return pendingHealth.request;
    const request = remote(origin + '/health', token).then(health => {
      if (health.project !== 'WeChatAgent' || !sameProjectPath(health.projectRoot, root))
        throw fault('DSH 插件连接到其他项目，请启用当前项目插件。', 503);
      return { origin, token, health };
    });
    if (!share) return request;
    pendingHealth = { origin, token, request };
    try { return await request; }
    finally { if (pendingHealth?.request === request) pendingHealth = undefined; }
  }
  async function plugin(route, body, connection) {
    const { origin, token, health } = connection ?? await pluginConnection({ share: body === undefined });
    if (route === '/health' && body === undefined) return health;
    if(route==='/extensions'&&health.ok===false)throw fault('DSH 插件账号未就绪，请重开 DSH。',409);
    if(body===undefined)return remote(origin + route, token, 5000);
    const response=await fetchImpl(origin + route,{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(60000)});
    const result=await response.json();
    if(!response.ok){const messages={ACCOUNT_SWITCH_REQUIRES_DSH_RESTART:'微信账号已切换，请重开 DSH 后重试。',session_busy:'此聊天正在回复，请等待完成后再修复。',HISTORY_REPAIR_SESSION_CHANGED:'当前会话已变化，请刷新后重试。',HISTORY_REPAIR_CHAT_NOT_ALLOWED:'聊天范围已变化，请刷新后重试。',HISTORY_REPAIR_CONFIRM_REQUIRED:'请先确认修复这个聊天的上下文。',HISTORY_REPAIR_UNAVAILABLE:'此会话不使用原生人格前缀，无需执行此项修复。',HISTORY_ACCOUNT_CHANGED:'微信账号已切换，请重开 DSH 后重试。',HISTORY_NATIVE_PREFIX_UNAVAILABLE:'DSH 提示词服务尚未就绪，请完整退出并重新打开 DSH。',SESSION_GROUP_SERVICE_UNAVAILABLE:'DSH 工作区服务尚未就绪，请从托盘完整退出并重开 DSH。',SESSION_GROUP_INVALID_NAME:'分组名称需要 1–60 个字符。',SESSION_GROUP_INVALID_PATH:'请选择一个已存在、可访问的完整目录。',SESSION_GROUP_CHANGED:'工作区列表已变化，请刷新会话页面后重试。',SESSION_GROUP_NOT_FOUND:'工作区已被移除，请刷新后重新选择。',SESSION_GROUP_DUPLICATE_NAME:'DSH 中已有同名工作区，请换一个名称。',SESSION_GROUP_NOT_EMPTY:'此工作区仍有未归档的 DSH 会话，请先移走它们。',SESSION_GROUP_SESSION_BUSY:'此聊天正在回复或维护，请稍后再移动。',SESSION_GROUP_SESSION_CHANGED:'当前会话已变化，请刷新后重新移动。',SESSION_GROUP_ACCOUNT_CHANGED:'微信账号已切换，请重开 DSH 后重试。',SESSION_GROUP_CHAT_NOT_ALLOWED:'请选择聊天范围中已保存的聊天。',SESSION_GROUP_CONFIRM_REQUIRED:'请确认跨目录移动时保留历史的方式。',SESSION_GROUP_SOURCE_UNAVAILABLE:'原会话的工作目录无法访问，请恢复该目录后再移动。'};throw fault(messages[result.error]??(route==='/repair-context'?(messages[result.detail]??'上下文修复未完成，原会话已保留。请检查 DSH 运行日志。'):route.startsWith('/plugin-actions/')?'插件操作暂未完成，请检查插件授权并确认 DSH 已加载新版宿主。':'工作区操作未完成，原会话仍保留。请检查 DSH 运行日志后重试。'),[400,404,409].includes(response.status)?response.status:503);}
    return result;
  }
  async function voiceRuntime(method){
    if(method==='GET'&&!fs.existsSync(path.join(root,'state','voice-send.token')))return null;
    const {config}=snapshot();
    const response=await fetchImpl(`http://127.0.0.1:${config.ports.adapter}${PLUGIN_RUNTIME_ROUTE}`,{
      method,headers:{Authorization:'Bearer '+voiceSendToken()},signal:AbortSignal.timeout(method==='GET'?2200:12000),
    });
    if(response.status===404||response.status===405)return {};
    if(!response.ok)throw fault('语音适配器当前不可用。',503);
    return response.json();
  }
  async function pluginActivation(id,revision,enabled,items){
    const targets=[];
    if(items.some(item=>pluginMatchesRuntime(item)))targets.push({label:'DSH 插件宿主',load:()=>plugin('/extensions')});
    if(items.some(item=>pluginMatchesRuntime(item,VOICE_ADAPTER_CAPABILITIES)))targets.push({label:'语音适配器',load:()=>voiceRuntime('POST')});
    const hosts=await Promise.all(targets.map(async({label,load})=>{
      const status=(state,reason)=>({host:label,state,reason});
      try{
        const report=await load();
        if(report.hotReload!==PLUGIN_HOT_RELOAD)return status('restart-required','需要重启以加载支持热启停的新版宿主。');
        if(report.revision!==revision)return status('pending',report.busy?'正在处理会话，空闲后生效。':'正在同步插件配置。');
        const row=report.extensions?.find(item=>item.id===id);
        if(enabled?row?.active:!row?.loaded)return status('applied','');
        if(row?.dependency)return status('waiting-dependency',row.reason);
        return status('unavailable',row?.reason??'插件暂未加载。');
      }catch(error){
        return error.status===409
          ? status('restart-required','账号状态已变化，请重启该宿主。')
          : status('pending','暂未连通，等待对应服务就绪。');
      }
    }));
    const pending=hosts.filter(host=>host.state!=='applied');
    return {
      state:pending.some(host=>host.state==='restart-required')?'restart-required':pending[0]?.state??'applied',
      hosts,message:pending.length?'插件设置已保存。'+pending.map(host=>host.host+'：'+host.reason).join(' '):'',
    };
  }
  const messageFile = path.join(root, 'state', 'social-messages.json');
  const readMessages = () => optionalJson(messageFile, { chats: {} });
  let lastSummary;
  function messageSummary() {
    const files = [messageFile];
    try {
      const account = activeReaderAccount(root);
      files.push(path.join(root, 'state', 'accounts', account.id || account.legacyId || 'legacy', 'assistant-group-chat.json'));
    } catch {}
    // The bridge atomically replaces these files. Cache only the small dashboard
    // summary and recheck both the account path and file identities on every poll.
    const version = files.map(file => {
      const stat = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
      return stat ? [file, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join('|') : file;
    }).join('\n');
    if (lastSummary?.version === version) return lastSummary.value;
    const keys = new Set(), recent = [];
    let received = 0, sent = 0, pending = 0;
    for (const file of files) {
      for (const [key, messages] of Object.entries(optionalJson(file).chats ?? {})) {
        keys.add(key);
        for (const row of messages) {
          if (row.outgoing) sent++;
          else {
            received++;
            if (!row.processed) pending++;
          }
          if (recent.length === 6 && row.timestamp <= recent[5].row.timestamp) continue;
          let index = recent.length;
          while (index > 0 && recent[index - 1].row.timestamp < row.timestamp) index--;
          recent.splice(index, 0, { key, row });
          if (recent.length > 6) recent.pop();
        }
      }
    }
    const value = {
      stats: { received, sent, pending, chats: keys.size },
      recent: recent.map(({key, row}) => ({ key, name: row.conversation_name, text: row.text?.slice(0, 100), outgoing: row.outgoing, timestamp: row.timestamp })),
    };
    lastSummary = { version, value };
    return value;
  }
  async function getStatus() {
    if (statusPromise && Date.now() - statusTime < 3000) return statusPromise;
    statusTime = Date.now();
    statusPromise = (async () => {
      const { config } = snapshot();
      const io = optionalJson(path.join(root, 'state', 'wechat-io-config.json'));
      const tokenFile = path.join(root, 'state', 'social-dsh-token.txt');
      const token = fs.existsSync(tokenFile) ? fs.readFileSync(tokenFile, 'utf8').trim() : '';
      const results = await Promise.allSettled([
        io.reader_token ? remote(`http://127.0.0.1:${config.ports.weflow}/api/v1/reader/status`, io.reader_token) : Promise.reject(),
        io.reader_token ? remote(`http://127.0.0.1:${config.ports.weflow}/api/v1/sessions?limit=1`, io.reader_token) : Promise.reject(),
        remote(`http://127.0.0.1:${config.ports.adapter}/status`),
        token ? remote(`http://127.0.0.1:${config.ports.dshPlugin}/health`, token) : Promise.reject(),
        portOpen(config.ports.onebot),
      ]);
      const value = index => results[index].status === 'fulfilled' ? results[index].value : null;
      const readerState = value(0), adapter = value(2), health = value(3);
      const matchesDsh=dshConfigurationMatches(root,snapshot().config,health);
      if(optionalJson(preferenceFile).dshRestartRequired && matchesDsh)atomic(preferenceFile,{...optionalJson(preferenceFile),dshRestartRequired:false});
      const dshReady = health?.ok === true && health.project === 'WeChatAgent' && sameProjectPath(health.projectRoot,root) && health.contextMode === 'native-session-v1' && health.behaviorPolicy === 'local-config-only-v1' && health.imageInput === 'native-attachment-v1' && (!optionalJson(preferenceFile).dshRestartRequired || matchesDsh);
      const readerReady = !!readerState && !!value(1) && !readerState.lastError;
      const bridgeReady = !!value(4) && adapter?.ob_connected === true;
      const inputSender = config.runtime.sender === 'wechat-input';
      const hookReady = inputSender
        ? adapter?.backend === config.runtime.sender && adapter?.sender_connected === true && adapter?.sender_account_verified === true
        : adapter?.hook_connected === true && adapter?.hook_account_verified === true && adapter?.version === config.hook.expectedVersion;
      const ready = readerReady && bridgeReady && hookReady && dshReady && adapter?.reader_connected === true;
      const summary = messageSummary();
      const services = [
        { id: 'reader', label: '微信读取', ready: readerReady, detail: readerReady ? '数据库可读，消息同步正常' : readerState?.lastError ? '读取异常，请重新连接并验证' : readerFailureDetail(), port: config.ports.weflow },
        { id: 'bridge', label: '消息桥接', ready: bridgeReady && hookReady && adapter?.reader_connected === true, detail: bridgeReady && hookReady && adapter?.reader_connected ? (inputSender ? (adapter.paused ? '前台模拟输入已暂停，读取连接正常' : '前台模拟输入就绪，账号已核验') : '收发连接正常，账号已核验') : !hookReady ? (inputSender ? '等待干净微信登录并保持主窗口打开' : '等待匹配微信登录与发送连接') : '等待消息桥接连接', port: config.ports.adapter },
        { id: 'dsh', label: '模型连接', ready: dshReady, detail: dshReady ? 'DSH 插件已连接' : '打开 DSH（负责调用模型的桌面程序）并启用本项目插件', port: config.ports.dshPlugin },
      ];
      const running = !!readerState || !!adapter || !!value(4);
      return { ready, running, services, lastError: safeText(adapter?.last_error ?? ''),
        ...summary,
        ...optionalJson(preferenceFile), activeJob: activeJob ? jobs.get(activeJob) : null, latestJob: latestJob ? jobs.get(latestJob) : null, updatedAt: Date.now() };
    })();
    return statusPromise;
  }
  function command(action, body = {}) {
    const ps = (file, ...args) => ({ exe: windowsPowerShellExecutable(), args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(root, 'scripts', 'console-powershell.ps1'), '-ScriptPath', path.join(root, 'scripts', file), '-ArgumentsBase64', Buffer.from(JSON.stringify(args), 'utf8').toString('base64')] });
    const node = (file, ...args) => ({ exe: nodeExecutable, args: [path.join(root, 'scripts', file), ...args] });
    if (['start', 'stop', 'restart', 'prepare'].includes(action)) return ps('manage.ps1', action);
    if (action === 'setup') return ps(fs.existsSync(path.join(root, 'config', 'distribution.json')) ? 'check-runtime.ps1' : 'setup.ps1');
    if (action === 'dsh-open') return ps('launch-dsh.ps1');
    if (action === 'input-setup') return { ...ps('setup-input.ps1'), timeoutMs: 180000 };
    if (action === 'wechat-open') return ps('launch-hook-wechat.ps1', ...(snapshot().config.runtime.sender === 'wechat-hook' && fs.existsSync(path.join(root,'state/hook/native/build.previous.json')) ? ['-UpdateHook'] : []));
    if (action === 'hook-build') return ps('build-hook.ps1');
    if (action === 'hook-pin') return ps('pin-hook-client.ps1');
    if (action === 'hook-unpin') return ps('pin-hook-client.ps1', '-Unlock');
    if (action === 'hook-check') return node('hook-onebot.mjs', '--check');
    if (action === 'reader-check') return { exe: snapshot().config.runtime.python, args: ['-B', path.join(root, 'scripts', 'reader-api.py'), '--check'] };
    if (['sessions-configure', 'sessions-compact'].includes(action)) {
      const key = body.conversationKey;
      const config = snapshot().config;
      const match = /^wechat:(private|group):([1-9]\d*)$/.exec(key ?? '');
      if (!match || !config.wechat.whitelist[match[1] === 'group' ? 'groups' : 'private'].map(String).includes(match[2])) throw fault('请从已允许的聊天中选择需要管理的会话。');
      return node('manage-dsh-sessions.mjs', action === 'sessions-compact' ? 'compact' : 'configure', key);
    }
    throw fault('不支持此操作。');
  }
  const execute = runner ?? ((spec, onOutput) => runConsoleCommand(spec, onOutput, { cwd: root, timeoutMs: spec.timeoutMs }));
  function readerFailureDetail() {
    const file = path.join(root, 'state', 'logs', 'reader.stderr.log');
    if (!fs.existsSync(file)) return '请在首次配置中连接并验证微信';
    const output = fs.readFileSync(file, 'utf8').slice(-8000);
    return output.trim() ? taskFailureMessage(output, 1, { inline: true }) : '等待读取服务启动';
  }
  function readerRequest(body) {
    if (body.revision !== readerRevision()) throw fault('读取配置已变化，请重新载入后再连接。', 409);
    const settings = optionalJson(readerFile);
    for (const key of ['dbPath', 'myWxid', 'decryptKey']) {
      if (typeof body[key] !== 'string' || body[key].length > 4096 || /[\0\r\n]/.test(body[key])) throw fault('读取设置包含无效字符。');
    }
    if (typeof body.autoKey !== 'boolean') throw fault('请选择自动连接或手动验证。');
    const dbPath = body.dbPath.trim(), myWxid = body.myWxid.trim();
    if(!dbPath||!myWxid)throw fault('请先识别账号目录，并明确选择当前登录的微信账号。');
    const selectedId = readerAccountId(root, { dbPath, myWxid });
    const currentId = readerAccountId(root, settings);
    const cached = selectedId ? cachedReaderAccount(root, selectedId) : null;
    const request = { operation: 'connect', dbPath, myWxid,
      decryptKey: body.decryptKey.trim() || (selectedId === currentId ? settings.decryptKey : cached?.reader?.decryptKey) || '',
      autoKey: body.autoKey, wechatExecutable: snapshot().config.hook.wechatExecutable };
    if (!request.dbPath || !request.myWxid) throw fault('请先自动查找账号或选择微信账号文件夹。');
    return request;
  }
  function startJob(body) {
    assertIdle();
    const connectRequest = body.action === 'reader-connect' ? readerRequest(body) : null;
    const checkRevision = readerRevision();
    const initialConfigRevision = snapshot().revision;
    const spec = connectRequest ? {} : command(body.action, body);
    spec.timeoutMs = ['setup', 'hook-build', 'hook-test'].includes(body.action) ? 1200000 : body.action === 'input-setup' ? 300000 : ['start', 'restart'].includes(body.action) ? 180000 : 150000;
    const id = crypto.randomUUID();
    const job = { id, action: body.action, state: 'running', startedAt: Date.now(), output: '', exitCode: null };
    jobs.set(id, job); activeJob = id; latestJob = id;
    while (jobs.size > 30) jobs.delete(jobs.keys().next().value);
    const output = chunk => { job.output = safeText(job.output + chunk.toString()).slice(-40000); };
    Promise.resolve().then(async () => {
      if (!connectRequest) return execute(spec, output);
      job.phase='checking-wechat';
      await accountVerifier({root,config:snapshot().config,settings:connectRequest,fetchImpl,wait:false,requireReady:false});
      job.phase='validating-database';
      const result = await readerSetup({ root, python: snapshot().config.runtime.python, request: connectRequest, onProgress: message => output(message + '\n') });
      if (!result.ok) { job.message = readerSetupMessage(result.code);if(setupCode(result.code)){job.code=setupCode(result.code);output('['+job.code+'] ');}output(job.message + '\n'); return 1; }
      if (checkRevision !== readerRevision()) throw fault('读取配置已在其他程序中变化。请刷新后重试，当前配置未覆盖。', 409);
      if (!/^userdpapi:[A-Za-z0-9+/=]+$/.test(result.protectedKey ?? '') || !result.dbPath || !result.myWxid) throw fault('凭据保护或数据库验证未完成，原配置已保留。');
      if (initialConfigRevision !== snapshot().revision) throw fault('其他设置已在验证期间变化。请刷新后重试，原账号配置已保留。', 409);
      const previousReader = optionalJson(readerFile);
      const settings = { ...previousReader, dbPath: result.dbPath, myWxid: result.myWxid, decryptKey: result.protectedKey };
      if(readerAccountId(root,settings)!==readerAccountId(root,connectRequest))throw new Error('READER_ACCOUNT_RESULT_MISMATCH');
      job.phase='confirming-wechat-account';
      output('数据库已验证，正在确认微信实时账号；尚未保存切换结果…\n');
      await accountVerifier({root,config:snapshot().config,settings,fetchImpl,onProgress:message=>output(message+'\n')});
      if(checkRevision!==readerRevision()||initialConfigRevision!==snapshot().revision)throw fault('配置已在账号核对期间变化。请刷新后重试，原账号配置未覆盖。',409);
      const previousId = readerAccountId(root, previousReader), nextId = readerAccountId(root, settings);
      if (previousId && previousId !== nextId) {
        job.phase='stopping-services';
        output('新账号已验证，正在停止旧账号的读取与消息服务…\n');
        const stopped = await execute(command('stop'), output);
        if (stopped !== 0) throw fault('旧账号服务未能停止，原账号配置已保留。请先停止服务后再切换。');
        const ports = snapshot().config.ports;
        if ((await Promise.all([ports.weflow, ports.onebot, ports.adapter].map(portOpen))).some(Boolean)) throw fault('旧账号服务端口仍在使用，原账号配置已保留。请退出占用服务后再切换。');
        if (checkRevision !== readerRevision() || initialConfigRevision !== snapshot().revision) throw fault('配置已在停止服务期间变化。请刷新后重试，原账号配置未覆盖。', 409);
      }
      job.phase='switching-account';
      await accountVerifier({root,config:snapshot().config,settings,fetchImpl,wait:false});
      if(checkRevision!==readerRevision()||initialConfigRevision!==snapshot().revision)throw fault('配置已在保存账号前变化。请刷新后重试，原账号配置未覆盖。',409);
      backup(readerFile); backup(configFile);
      const applied = applyReaderAccount(root, previousReader, settings, snapshot().config);
      markPending(applied.needsDshRestart);
      atomic(preferenceFile, { ...optionalJson(preferenceFile), readerVerifiedRevision: readerRevision() });
      job.readerConfigured = true; job.accountSwitched = applied.changed;
      job.dshRestartRequired = applied.needsDshRestart;
      job.phase='complete';
      output(applied.changed ? '已切换并保存账号。聊天范围按账号保存；请完整重开 DSH，再启动助手服务。\n' : applied.needsDshRestart ? '微信数据库已验证并保存。如果 DSH 已打开，请完整重开 DSH，再启动助手服务。\n' : '微信数据库已验证并保存。可以继续启动服务。\n');
      return 0;
    }).then(async code => {
      job.exitCode = code; job.state = code === 0 ? 'succeeded' : 'failed';
      if (code !== 0 && ['start', 'restart'].includes(body.action) && /reader exited/.test(job.output)) {
        const file = path.join(root, 'state', 'logs', 'reader.stderr.log');
        if (fs.existsSync(file)) output('\n读取器错误：\n' + fs.readFileSync(file, 'utf8').slice(-8000));
      }
      if (code !== 0 && !job.message) job.message = taskFailureMessage(job.output, code);
      if (code === 0 && body.action === 'reader-check' && checkRevision === readerRevision()) {
        atomic(preferenceFile, { ...optionalJson(preferenceFile), readerVerifiedRevision: checkRevision }); job.readerConfigured = true;
      }
      if (code === 0 && ['start', 'restart'].includes(body.action)) {
        if(initialConfigRevision!==snapshot().revision)throw fault('设置在启动期间发生变化，请重新应用。',409);
        if(optionalJson(preferenceFile).dshRestartRequired){
          const health=await remote('http://127.0.0.1:'+snapshot().config.ports.dshPlugin+'/health',fs.readFileSync(path.join(root,'state/social-dsh-token.txt'),'utf8').trim());
          if(!dshConfigurationMatches(root,snapshot().config,health))throw fault('DSH 仍未加载当前模型或插件配置。请准备配置，从托盘完整退出并重开 DSH，然后重试。',409);
        }
        atomic(preferenceFile, { ...optionalJson(preferenceFile), pendingApply: false, dshRestartRequired:false });
      }
    }).catch(error => { job.state = 'failed'; job.exitCode = 1; job.message = error.status ? error.message : connectRequest ? readerSetupMessage(error.message) : taskFailureMessage(job.output, 1);if(connectRequest&&setupCode(error.code??error.message)){job.code=setupCode(error.code??error.message);output('['+job.code+'] ');}output(job.message); }).finally(() => {
      job.finishedAt = Date.now(); activeJob = null; statusTime = 0;
    });
    return job;
  }
  async function readBody(req,limit=128*1024) {
    let size = 0; const chunks = [];
    for await (const chunk of req) { size += chunk.length; if (size > limit) throw fault('提交内容过大。', 413); chunks.push(chunk); }
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw fault('表单内容无效。'); }
  }
  async function nativeHelper(kind, input) {
    if (process.platform !== 'win32') throw fault('文件选择与凭据保护需要 Windows。');
    return new Promise((resolve, reject) => {
      const child = spawn(windowsPowerShellExecutable(), ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', path.join(projectRoot, 'scripts', 'console-native.ps1'), kind], { windowsHide: true, shell: false, env: windowsPowerShellEnvironment() });
      let output = ''; let error = '';
      child.stdout.on('data', b => { output += b.toString(); }); child.stderr.on('data', b => { error += b.toString(); });
      child.once('error', () => reject(fault('无法打开 Windows 选择窗口。')));
      child.once('close', code => code === 0 ? resolve(output.trim()) : reject(fault(kind === 'protect' ? '无法保护读取凭据。原有设置未修改。' : '文件选择失败，请手动填写路径。')));
      child.stdin.end(input ?? '');
    });
  }
  const server = http.createServer(async (req, res) => {
    const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'" };
    const reply = (status, body, type = 'application/json; charset=utf-8') => { res.writeHead(status, { ...headers, 'Content-Type': type }); res.end(type.startsWith('application/json') ? JSON.stringify(body) : body); };
    try {
      const boundPort = server.address()?.port ?? port;
      const expectedHost = `127.0.0.1:${boundPort}`;
      if (req.headers.host !== expectedHost) throw fault('请通过本机控制台地址访问。', 403);
      const origin = `http://${expectedHost}`;
      const url = new URL(req.url, origin);
      const route = url.pathname;
      // Sandboxed plugin pages have an opaque origin, so their own subresource
      // loads arrive as Origin: null / cross-site. Only these static GETs are exempt.
      if (req.method === 'GET' && route.startsWith('/plugin-ui/')) {
        if (req.headers.origin && !['null', origin].includes(req.headers.origin)) throw fault('不允许其他网站访问本机控制台。', 403);
        const page = pluginPages.resolve(route);
        if (!page) return reply(404, { error: '页面不存在。' });
        res.writeHead(200, pluginUiHeaders(origin, page.base, page.type)); res.end(fs.readFileSync(page.file)); return;
      }
      if ((req.headers.origin && req.headers.origin !== origin) || req.headers['sec-fetch-site'] === 'cross-site') throw fault('不允许其他网站访问本机控制台。', 403);
      if (req.method === 'GET' && !route.startsWith('/api/')) {
        if(route==='/plugin-contract.mjs')return reply(200,fs.readFileSync(path.join(projectRoot,'packages/plugin-api/contract.mjs'),'utf8'),'text/javascript; charset=utf-8');
        if(route==='/plugin-api.md'){res.writeHead(200,{'Content-Type':'text/plain; charset=utf-8','Content-Disposition':'attachment; filename="WeChatAgent-plugin-api-v2.md"','X-Content-Type-Options':'nosniff'});res.end(fs.readFileSync(path.join(projectRoot,'docs/PLUGIN_DEVELOPMENT.md')));return;}
        if(route==='/plugin-example.zip'){const example=path.join(projectRoot,'examples/plugins/chat-notes');inspectPackage(example);res.writeHead(200,{'Content-Type':'application/zip','Content-Disposition':'attachment; filename="chat-notes-1.1.0.zip"','X-Content-Type-Options':'nosniff'});res.end(packZip(packageFiles(example)));return;}
        const assets = { '/': ['index.html', 'text/html; charset=utf-8'], '/index.html': ['index.html', 'text/html; charset=utf-8'], '/console.css': ['console.css', 'text/css; charset=utf-8'], '/console.js': ['console.js', 'text/javascript; charset=utf-8'], '/persona-files.mjs': ['persona-files.mjs', 'text/javascript; charset=utf-8'], '/appearance.js': ['appearance.js', 'text/javascript; charset=utf-8'], '/appearance.css': ['appearance.css', 'text/css; charset=utf-8'], '/icons.svg': ['icons.svg', 'image/svg+xml'], '/app-icon.png': ['app-icon.png', 'image/png'], '/favicon.svg': ['app-icon.png', 'image/png'] };
        assets['/extension-market.js']=['extension-market.js','text/javascript; charset=utf-8'];assets['/extension-market.css']=['extension-market.css','text/css; charset=utf-8'];
        assets['/plugin-config-ui.mjs']=['plugin-config-ui.mjs','text/javascript; charset=utf-8'];assets['/plugin-frame.mjs']=['plugin-frame.mjs','text/javascript; charset=utf-8'];assets['/plugins.js']=['plugins.js','text/javascript; charset=utf-8'];assets['/plugins.css']=['plugins.css','text/css; charset=utf-8'];
        assets['/external-links.js']=['external-links.js','text/javascript; charset=utf-8'];
        assets['/sticker-manager.js']=['sticker-manager.js','text/javascript; charset=utf-8'];assets['/sticker-manager.css']=['sticker-manager.css','text/css; charset=utf-8'];
        assets['/updates.js']=['updates.js','text/javascript; charset=utf-8'];
        for(const file of ['workspace-layout.js','layout-model.mjs','session-usage.js'])assets['/'+file]=[file,'text/javascript; charset=utf-8'];
        assets['/workspace-layout.css']=['workspace-layout.css','text/css; charset=utf-8'];
        assets['/assistant-feedback.js']=['assistant-feedback.js','text/javascript; charset=utf-8'];
        assets['/memory-view.js']=['memory-view.js','text/javascript; charset=utf-8'];assets['/memory-view.css']=['memory-view.css','text/css; charset=utf-8'];
        assets['/annual-report-view.js']=['annual-report-view.js','text/javascript; charset=utf-8'];assets['/annual-report.css']=['annual-report.css','text/css; charset=utf-8'];
        assets['/conversation-settings.mjs']=['conversation-settings.mjs','text/javascript; charset=utf-8'];
        assets['/input-voice.mjs']=['input-voice.mjs','text/javascript; charset=utf-8'];
        assets['/dsh-catalog.mjs']=['dsh-catalog.mjs','text/javascript; charset=utf-8'];
        assets['/persona-delete.js']=['persona-delete.js','text/javascript; charset=utf-8'];
        assets['/persona-categories.js']=['persona-categories.js','text/javascript; charset=utf-8'];assets['/persona-categories.css']=['persona-categories.css','text/css; charset=utf-8'];
        assets['/dsh-install.mjs']=['dsh-install.mjs','text/javascript; charset=utf-8'];
        assets['/session-groups.js']=['session-groups.js','text/javascript; charset=utf-8'];assets['/session-groups.css']=['session-groups.css','text/css; charset=utf-8'];
        assets['/process-recovery.js']=['process-recovery.js','text/javascript; charset=utf-8'];assets['/process-recovery.css']=['process-recovery.css','text/css; charset=utf-8'];
        assets['/motion.js']=['motion.js','text/javascript; charset=utf-8'];assets['/motion.css']=['motion.css','text/css; charset=utf-8'];
        assets['/liquid-glass.js']=['liquid-glass.js','text/javascript; charset=utf-8'];assets['/liquid-glass.css']=['liquid-glass.css','text/css; charset=utf-8'];
        assets['/theme-presets.js']=['theme-presets.js','text/javascript; charset=utf-8'];assets['/theme-presets.css']=['theme-presets.css','text/css; charset=utf-8'];
        assets['/dsh-access.js']=['dsh-access.js','text/javascript; charset=utf-8'];assets['/extensions.js']=['extensions.js','text/javascript; charset=utf-8'];
        if (!assets[route]) return reply(404, { error: '页面不存在。' });
        // 静态文件允许浏览器缓存，但每次都向服务器校验（no-cache + ETag）：文件未修改时返回 304，
        // 不再每次启动都整份重新下载；ETag 由文件大小与修改时间组成，修改后立即生效。接口仍为 no-store。
        const [file, type] = assets[route]; const filePath = path.join(publicDir, file); const stat = fs.statSync(filePath);
        const etag = `W/"${stat.size.toString(36)}-${Math.trunc(stat.mtimeMs).toString(36)}"`;
        if (req.headers['if-none-match'] === etag) { res.writeHead(304, { ...headers, 'Cache-Control': 'no-cache', ETag: etag }); res.end(); return; }
        res.writeHead(200, { ...headers, 'Cache-Control': 'no-cache', ETag: etag, 'Content-Type': type }); res.end(fs.readFileSync(filePath)); return;
      }
      if (req.method === 'GET' && route === '/api/info') return reply(200, { project: 'WeChatAgent Console', root, version: 1, token: csrf });
      if (req.headers['x-console-token'] !== csrf) throw fault('控制台连接已更新，请刷新页面。', 401);
      if(req.method==='GET'&&route==='/api/updates')return reply(200,await updates.check());
      if(req.method==='GET'&&route==='/api/assistant-feedback')return reply(200,feedbackSnapshot(root));
      if(req.method==='GET'&&route==='/api/memory')return reply(200,memoryView.overview());
      if(req.method==='GET'&&route==='/api/memory/members')return reply(200,memoryView.members(url.searchParams));
      if(req.method==='GET'&&route==='/api/memory/summaries')return reply(200,await memoryView.summaries(url.searchParams));
      if(req.method==='GET'&&route==='/api/annual-report'){
        const account=activeReaderAccount(root),scope=account.id||account.legacyId;
        if(!scope||!/^[a-f0-9]{64}$/.test(scope))return reply(200,{available:false,message:'请先连接并验证微信账号，再查看年度报告。'});
        const expected=url.searchParams.get('scope');
        if(expected&&expected!==scope)throw fault('微信账号已切换，请刷新页面。',409);
        const {config}=snapshot(),buffer=readMessages(),names=new Map();
        for(const [k,list] of Object.entries(buffer.chats??{})){const lastName=list.at(-1)?.conversation_name;if(lastName)names.set(k,lastName);}
        const yearParam=url.searchParams.get('year');
        const scopeChat=url.searchParams.get('chat')||'all';
        const includeAssistant=url.searchParams.get('includeAssistant')==='1';
        const report=buildAnnualReport({root,accountScope:scope,year:yearParam?Number(yearParam):undefined,scopeChat,includeAssistant,config,names});
        return reply(200,{available:true,report});
      }
      if(req.method==='GET'&&route==='/api/annual-report/context'){
        const account=activeReaderAccount(root),scope=account.id||account.legacyId;
        if(!scope||!/^[a-f0-9]{64}$/.test(scope))throw fault('请先连接并验证微信账号。',409);
        const expected=url.searchParams.get('scope');
        if(expected&&expected!==scope)throw fault('微信账号已切换，请刷新页面。',409);
        return reply(200,readQuoteContext({root,accountScope:scope,chat:url.searchParams.get('chat'),seq:url.searchParams.get('seq')}));
      }
      if(req.method==='GET'&&route==='/api/annual-report/sticker'){
        const account=activeReaderAccount(root),scope=account.id||account.legacyId;
        if(!scope||!/^[a-f0-9]{64}$/.test(scope))throw fault('请先连接并验证微信账号。',409);
        const expected=url.searchParams.get('scope'),id=url.searchParams.get('id');
        if(expected&&expected!==scope)throw fault('微信账号已切换，请刷新页面。',409);
        if(!/^[a-f0-9]{64}$/.test(id??''))throw fault('表情编号无效。');
        return reply(200,readAnnualStickerImage({root,id}));
      }
      if(req.method==='GET'&&route==='/api/annual-report/targets'){
        const account=activeReaderAccount(root),scope=account.id||account.legacyId;
        if(!scope||!/^[a-f0-9]{64}$/.test(scope))throw fault('请先连接并验证微信账号，再选择发送对象。',409);
        const keyword=(url.searchParams.get('keyword')??'').slice(0,80).trim().toLocaleLowerCase();
        const io=optionalJson(path.join(root,'state','wechat-io-config.json'));
        const [sessionData,contactData]=await Promise.all([
          reader('/api/v1/sessions?limit=300').catch(()=>({sessions:[]})),
          reader('/api/v1/contacts?kind=private&keyword='+encodeURIComponent(keyword)+'&limit=100&refresh=0').catch(()=>({contacts:[]})),
        ]);
        const byWxid=new Map();
        const pushTarget=(wxid,name,kind,extra={})=>{
          if(!wxid||wxid===io.self_wxid||!/^[a-zA-Z0-9_@.-]{1,128}$/.test(wxid))return;
          const existing=byWxid.get(wxid);
          if(existing){if(!existing.name&&name)existing.name=name;Object.assign(existing,extra);return;}
          byWxid.set(wxid,{wxid,name:name||wxid,kind,pinned:wxid==='filehelper',...extra});
        };
        for(const s of sessionData.sessions??[]){
          if(!s?.username)continue;
          const kind=s.username.includes('@chatroom')?'group':'private';
          pushTarget(s.username,s.username==='filehelper'?'文件传输助手':(s.displayName||s.remark||s.nickname||s.username),kind,{recent:true});
        }
        for(const c of contactData.contacts??[]){
          if(!c?.username||c.username.includes('@chatroom'))continue;
          pushTarget(c.username,c.username==='filehelper'?'文件传输助手':(c.remark||c.displayName||c.nickname||c.username),'private');
        }
        if(!byWxid.has('filehelper'))pushTarget('filehelper','文件传输助手','private',{recent:false,hint:'发给自己（如发送失败请先在微信中打开一次文件传输助手）'});
        const targets=[...byWxid.values()]
          .filter(t=>!keyword||t.name.toLocaleLowerCase().includes(keyword)||t.wxid.toLocaleLowerCase().includes(keyword))
          .sort((a,b)=>(b.pinned?1:0)-(a.pinned?1:0)||(a.kind===b.kind?0:a.kind==='private'?-1:1)||(b.recent?1:0)-(a.recent?1:0)||a.name.localeCompare(b.name,'zh-CN'))
          .slice(0,80);
        return reply(200,{accountScope:scope,targets});
      }
      if (req.method === 'GET' && route === '/api/config') return reply(200, { ...snapshot(), ...optionalJson(preferenceFile) });
      if(req.method==='GET'&&route==='/api/sticker-pool')return reply(200,await reader('/api/v1/stickers/pool-status'));
      if(req.method==='GET'&&route==='/api/sticker-manager')return reply(200,await stickerManager(''));
      if(req.method==='GET'&&route==='/api/sticker-manager/image'){
        const id=url.searchParams.get('id'),scope=url.searchParams.get('scope');
        if(!/^[a-f0-9]{64}$/.test(id??'')||!/^[a-f0-9]{64}$/.test(scope??''))throw fault('请选择当前账号中的表情。');
        return reply(200,await stickerManager('/image?id='+id+'&scope='+scope+'&animated='+(url.searchParams.get('animated')==='1'?'1':'0')));
      }
      if(req.method==='GET'&&route==='/api/dsh-catalog'){const key=url.searchParams.get('conversationKey');if(key&&!allowedConversation(snapshot().config.wechat,key))throw fault('请先保存聊天范围。');return reply(200,await plugin('/dsh-catalog'+(key?'?conversationKey='+encodeURIComponent(key):'')));}
      if(req.method==='GET'&&route==='/api/meme-library-status'){try{return reply(200,await plugin('/meme-library/status'));}catch{return reply(200,{available:false,installed:false,reason:'DSH_PLUGIN_UNAVAILABLE'});}}
      const hostStatus=req.method==='GET'&&/^\/api\/plugins\/([a-z][a-z0-9-]{0,39})\/host-status$/.exec(route);
      if(hostStatus){const item=scanPlugins(root).find(item=>item.id===hostStatus[1]&&!item.invalid);if(!item)throw fault('插件已卸载或清单无效。',404);return reply(200,item.permissions.includes('audio_read')?{voice:await voiceStatus.status(item.id)}:{});}
      if(req.method==='GET'&&(route==='/api/extensions'||route==='/api/plugins')){
        const saved=snapshot();let connected=false,runtime=[],pluginApiReady=false,live=null;
        try {
          const connection = await pluginConnection();
          live = connection.health;
          connected = !!live.ok;
          pluginApiReady = live.pluginRuntime === HOST_RUNTIME;
          if (pluginApiReady) runtime = (await plugin('/extensions', undefined, connection)).extensions ?? [];
        } catch {}
        let catalog=pluginCatalog(root,runtime);
        if(catalog.plugins.some(item=>item.enabled&&pluginMatchesRuntime(item,VOICE_ADAPTER_CAPABILITIES))){
          const voice=await voiceRuntime('GET').catch(()=>null);
          if(voice?.revision===catalog.revision&&Array.isArray(voice.extensions))catalog=pluginCatalog(root,[...voice.extensions,...runtime]);
        }
        catalog=runtimeCatalog(catalog,live);
        for(const item of catalog.plugins){Object.assign(item,pluginConfigUi(root,item),pluginPages.describe(item));if(item.requestedPermissions?.includes('audio_read'))item.serviceStatus=voiceStatus.card(item.id);}
        if(route==='/api/plugins')return reply(200,catalog);
        return reply(200,{...builtinCatalog(saved.config,saved.revision,connected),plugins:catalog.plugins,pluginRevision:catalog.revision,pluginError:catalog.error??null,canInstallZip:true,pluginApiReady});
      }
      if (req.method === 'GET' && route === '/api/deployment') {
        const distribution = optionalJson(path.join(root, 'config', 'distribution.json'));
        const readerSettings = optionalJson(path.join(root, 'state', 'weflow', 'WeFlow-config.json'));
        return reply(200, { installed: !!distribution.installed, version: distribution.version ?? '0.4.1', configured: !!readerSettings.dbPath && !!readerSettings.myWxid && !!readerSettings.decryptKey && readerVerified(), pluginPath: path.join(root, 'packages', 'dsh-social-bridge-plugin') });
      }
      if (req.method === 'GET' && route === '/api/status') return reply(200, await getStatus());
      if (req.method === 'GET' && route === '/api/input-voice') return reply(200, await inputVoiceDiagnosis());
      if (req.method === 'GET' && route === '/api/input-voice/trial') {
        const id = url.searchParams.get('id') ?? '';
        if (!/^trial-[a-f0-9]{32}$/.test(id)) throw fault('试发编号无效。', 400);
        return reply(200, await voiceTrial(id));
      }
      if(req.method==='GET' && route==='/api/process-recovery'){
        assertIdle();const config=snapshot();
        if(url.searchParams.get('purpose')==='hook-repair')return reply(200,{...await processRecovery.scan(config.config,config.revision,{includeMatchingWeChat:true,matchingWeChatOnly:true}),purpose:'hook-repair'});
        const status=await getStatus();
        const healthyPorts=[];
        if(status.services.find(service=>service.id==='reader')?.ready)healthyPorts.push(config.config.ports.weflow);
        if(status.services.find(service=>service.id==='bridge')?.ready)healthyPorts.push(config.config.ports.onebot,config.config.ports.adapter,Number(new URL(config.config.hook.baseUrl).port||80));
        if(status.services.find(service=>service.id==='dsh')?.ready)healthyPorts.push(config.config.ports.dshPlugin);
        const conflictPorts=startupConflictPorts(jobs.get(latestJob)?.output,Object.values(config.config.ports));
        return reply(200,await processRecovery.scan(config.config,config.revision,{healthyPorts:healthyPorts.filter(port=>!conflictPorts.includes(port)),includeMatchingWeChat:/HOOK_COMPONENT_UPDATE_PENDING|HOOK_CLIENT_UNHEALTHY|HOOK_INITIALIZATION_TIMEOUT|HOOK_NOT_LISTENING/.test(jobs.get(latestJob)?.output??'')}));
      }

      if (req.method === 'GET' && route === '/api/persona-categories') return reply(200,personaCategories.read());
      if (req.method === 'GET' && route === '/api/roles') {
        const names = fs.existsSync(path.join(root, 'roles')) ? fs.readdirSync(path.join(root, 'roles')).filter(n => n.endsWith('.md') && n !== 'README.md' && roleName(n.slice(0, -3))) : [];
        return reply(200, { categories: categorySnapshot(), roles: names.map(file => { const content = fs.readFileSync(path.join(root, 'roles', file), 'utf8'); return { name: file.slice(0, -3), content, revision: hash(content) }; }) });
      }
      if (req.method === 'GET' && route === '/api/contacts') {
        const kind = url.searchParams.get('kind') === 'groups' ? 'groups' : 'private';
        const keyword = (url.searchParams.get('keyword') ?? '').slice(0, 100).trim();
        // Sessions contain selected chats only; discovery must use the contact catalog.
        const data = await reader(`/api/v1/contacts?kind=${kind}&keyword=${encodeURIComponent(keyword)}&limit=100&refresh=1`);
        const io = optionalJson(path.join(root, 'state', 'wechat-io-config.json'));
        const rows = data.contacts ?? [];
        const contacts = rows.filter(c => c.username && c.username !== io.self_wxid && (c.username.includes('@chatroom') ? 'groups' : 'private') === kind)
          .map(c => ({ name: c.remark || c.displayName || c.nickname || c.username, id: String(conversationId(c.username, c.displayName, c.conversationId)), ambiguous: c.ambiguous === true,
            ...(kind==='private'&&url.searchParams.get('includeIdentity')==='1'?{wechatId:c.username}:{}),
            ...(kind==='groups'&&c.conversationId!==undefined?{groupRef:c.username}:{}) }));
        const counts = new Map(); for (const row of contacts) counts.set(row.id, (counts.get(row.id) ?? 0) + 1);
        return reply(200, { contacts: contacts.map(c => ({ ...c, ambiguous: c.ambiguous || counts.get(c.id) > 1 })) });
      }
      if (req.method === 'GET' && route === '/api/chats') {
        const buffer = readMessages();
        return reply(200, { chats: Object.entries(buffer.chats ?? {}).map(([key, rows]) => ({ key, name: rows.at(-1)?.conversation_name ?? key, lastAt: rows.at(-1)?.timestamp ?? 0 })) });
      }
      if (req.method === 'GET' && route === '/api/sessions') return reply(200, await plugin('/sessions'));
      if(req.method==='POST'&&route==='/api/sessions/repair-context'){
        const value=await readBody(req),key=String(value.key??'');
        if(value.confirmed!==true)throw fault('请先确认修复这个聊天的上下文。',400);
        const w=snapshot().config.wechat,match=/^wechat:(private|group):([1-9]\d*)$/.exec(key);
        if(!match||!(w.whitelist[match[1]==='group'?'groups':'private']??[]).map(String).includes(match[2]))throw fault('请选择聊天范围中已保存的聊天。',403);
        if(typeof value.expectedSessionId!=='string'||!/^social-[a-f0-9]{32}$/.test(value.expectedSessionId))throw fault('当前会话已变化，请刷新后重试。',409);
        return reply(200,await plugin('/repair-context',{conversationKey:key,expectedSessionId:value.expectedSessionId,confirmed:true}));
      }
      if(req.method==='GET'&&route==='/api/session-groups'){try{return reply(200,await plugin('/session-groups'));}catch{return reply(200,{available:false,groups:[],revision:''});}}
      if (req.method === 'GET' && route === '/api/job') {
        const job = jobs.get(url.searchParams.get('id')); if (!job) throw fault('此操作记录已过期。', 404); return reply(200, job);
      }
      if (req.method === 'GET' && route === '/api/logs') {
        const dir = path.join(root, 'state', 'logs');
        const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter(n => /^[a-zA-Z0-9._-]+\.log$/.test(n)).sort() : [];
        const name = url.searchParams.get('file') ?? files.find(n => n === 'bridge.stdout.log') ?? files[0];
        if (name && !files.includes(name)) throw fault('日志文件不存在。', 404);
        let content = '';
        if (name) { const file = path.join(dir, name); const fd = fs.openSync(file, 'r'); try { const size = fs.fstatSync(fd).size; const bytes = Buffer.alloc(Math.min(size, 120000)); fs.readSync(fd, bytes, 0, bytes.length, Math.max(0, size - bytes.length)); content = safeText(bytes.toString('utf8')); } finally { fs.closeSync(fd); } }
        return reply(200, { files, file: name ?? '', content });
      }
      if (req.method === 'GET' && route === '/api/reader-config') {
        const settings = optionalJson(path.join(root, 'state', 'weflow', 'WeFlow-config.json'));
        return reply(200, { dbPath: /^(userdpapi:|safe:)/.test(settings.dbPath ?? '') ? '' : settings.dbPath ?? '', myWxid: /^(userdpapi:|safe:)/.test(settings.myWxid ?? '') ? '' : settings.myWxid ?? '', hasKey: !!settings.decryptKey, hasPath: !!settings.dbPath, hasAccount: !!settings.myWxid, verified: readerVerified(), revision: hash(JSON.stringify(settings)) });
      }
      if (req.method !== 'POST') throw fault('接口不存在。', 404);
      if (!req.headers['content-type']?.startsWith('application/json')) throw fault('请使用控制台表单。', 415);
      const settingsAction=/^\/api\/plugins\/([a-z][a-z0-9-]{0,39})\/settings-actions\/([a-z][a-z0-9-]{0,19})$/.exec(route);
      const bodyLimit=settingsAction?settingsActionBytes(settingsAction[1],settingsAction[2])
        :['/api/sticker-manager/import','/api/plugins/inspect'].includes(route)?11300000:128*1024;
      const body = await readBody(req,bodyLimit);
      if(route==='/api/annual-report/narrative'){
        const account=activeReaderAccount(root),scope=account.id||account.legacyId;
        if(!scope||!/^[a-f0-9]{64}$/.test(scope))throw fault('请先连接并验证微信账号。',409);
        if(body.scope&&body.scope!==scope)throw fault('微信账号已切换，请刷新页面。',409);
        const {config}=snapshot(),buffer=readMessages(),names=new Map();
        for(const [k,list] of Object.entries(buffer.chats??{})){const lastName=list.at(-1)?.conversation_name;if(lastName)names.set(k,lastName);}
        const year=body.year!==undefined?Number(body.year):undefined;
        const scopeChat=typeof body.chat==='string'&&body.chat?body.chat:'all';
        const includeAssistant=body.includeAssistant===true;
        const report=buildAnnualReport({root,accountScope:scope,year,scopeChat,includeAssistant,config,names});
        if(report.summary.aiMessages===0)throw fault('这一年暂无 AI 回复记录，无法生成 AI 点评。',400);
        let personaText='';
        try{const roleFile=path.join(root,'roles',`${report.summary.personaName}.md`);if(fs.existsSync(roleFile))personaText=fs.readFileSync(roleFile,'utf8');}catch{}
        const prompt=buildNarrativePrompt({report,personaText});
        const generated=await plugin('/annual-report/narrative',{prompt});
        const narrative=parseNarrativeResponse(generated.text,report);
        if(generated.model)narrative.model=generated.model;
        saveAnnualNarrative({root,accountScope:scope,year:report.year,scopeChat,includeAssistant,narrative});
        return reply(200,{ok:true,narrative});
      }
      if(route==='/api/annual-report/send'){
        if(body.confirmed!==true)throw fault('请先确认接收账号和内容后再发送。',400);
        const account=activeReaderAccount(root),scope=account.id||account.legacyId;
        if(!scope||!/^[a-f0-9]{64}$/.test(scope))throw fault('请先登录并验证微信账号，再发送年度报告。',409);
        if(body.scope&&body.scope!==scope)throw fault('当前登录的微信账号已切换，请刷新页面后重试。',409);
        const wxid=typeof body.wxid==='string'?body.wxid.trim():'';
        if(!wxid||!/^[a-zA-Z0-9_@.-]{1,128}$/.test(wxid))throw fault('请选择有效的接收账号。',400);
        const {config}=snapshot();
        let messageText=typeof body.text==='string'?body.text.trim():'';
        if(!messageText){
          const buffer=readMessages(),names=new Map();
          for(const [k,list] of Object.entries(buffer.chats??{})){const lastName=list.at(-1)?.conversation_name;if(lastName)names.set(k,lastName);}
          const report=buildAnnualReport({root,accountScope:scope,year:body.year?Number(body.year):undefined,scopeChat:body.chat||'all',includeAssistant:body.includeAssistant===true,config,names});
          messageText=formatAnnualReportMessage(report,{masked:body.masked===true,wildestSeq:Number.isSafeInteger(body.wildestSeq)?body.wildestSeq:null});
        }
        if(!messageText||Buffer.byteLength(messageText,'utf8')>7500)throw fault('报告文本为空或超出单条消息上限（7500 字节）。',400);
        const deliveryId='annual-'+crypto.randomBytes(12).toString('hex');
        const response=await fetchImpl(`http://127.0.0.1:${config.ports.adapter}/api/console/send-text`,{
          method:'POST',signal:AbortSignal.timeout(30000),
          headers:{Authorization:'Bearer '+voiceSendToken(),'Content-Type':'application/json'},
          body:JSON.stringify({wxid,text:messageText,deliveryId}),
        }).catch(()=>{throw fault('消息桥接服务未启动或无响应，请先登录微信并启动服务后再发送。',503);});
        const result=await response.json().catch(()=>({}));
        if(!response.ok||result.ok!==true){
          const errorMap={
            HOOK_LOGIN_REQUIRED:'请先登录微信客户端再发送。',
            TARGET_SELF_UNSUPPORTED:'微信不支持直接给当前微信号本身发消息，请选择「文件传输助手」或你的另一个微信号。',
            SENDER_BUSY:'当前正在发送其他消息，请稍候几秒再试。',
            INPUT_PAUSED:'前台模拟输入已暂停，请先恢复后再发送。',
            TEXT_DELIVERY_UNCONFIRMED:'消息已提交，但暂未收到微信数据库回执，请在微信中确认是否到达。',
            NATIVE_SEND_REJECTED:'微信发送被拒绝，请确认已打开目标会话或文件传输助手。',
          };
          throw fault(errorMap[result.error]??`发送失败（${result.error||'ADAPTER_ERROR'}），请确认微信已登录且服务已启动。`,[400,409].includes(response.status)?response.status:503);
        }
        return reply(200,{ok:true,wxid,targetName:typeof body.targetName==='string'?body.targetName.slice(0,80):wxid,messageId:result.message_id??null,receipt:result.receipt??'confirmed'});
      }
      if(route==='/api/updates/check')return reply(200,await updates.check({force:true}));
      if (route === '/api/jobs') return reply(202, startJob(body));
      assertIdle();
      if (route === '/api/input-voice/check') {
        // Plays a tone into the virtual cable and listens on its other end. No WeChat, no message.
        try { return reply(200, { ok: true, ...(await voiceTool(root, 'voice-check')) }); }
        catch (error) { return reply(200, { ok: false, code: voiceCode(error) }); }
      }
      if (route === '/api/input-voice/trial') {
        if (body.confirm !== true) throw fault('试发会向文件传输助手发送一条真实语音，需要先确认。', 400);
        const trialConfig = voiceTrialConfig();
        // Optional: a private chat listed in input.voiceTestTargets instead of the file transfer helper.
        const target = body.target === undefined ? await filehelperTarget() : await voiceTestTarget(trialConfig, String(body.target));
        if (!target.found) throw fault('读取程序里没有找到文件传输助手，请先在微信里打开一次文件传输助手。', 409);
        if (!target.whitelisted) throw fault('请先把文件传输助手加入允许的私聊。', 409);
        if (target.synthesis !== 1) throw fault('请先为文件传输助手授权一个可用的语音合成插件。', 409);
        // A trial whose receipt is still being looked for may yet arrive: never record a second clip on top of it.
        if (lastTrial && (await voiceTrial(lastTrial).catch(() => ({ status: 'pending' }))).status === 'pending') {
          throw fault('上一次试发还在核对回执，请等结果出来后再试。', 409);
        }
        const deliveryId = 'trial-' + crypto.randomBytes(16).toString('hex');
        lastTrial = deliveryId;
        return reply(200, await voiceTrial(deliveryId, { conversationKey: target.key, deliveryId, text: TRIAL_TEXT }));
      }
      if(route==='/api/plugins/inspect'){const result=pluginInstaller.inspect(body);let live=null;try{live=await plugin('/health');}catch{}const staged=pluginInstaller.tickets.get(result.ticket)?.folder;return reply(200,{...result,hasPages:!!staged&&fs.existsSync(path.join(staged,'ui.json')),compatibility:hostCompatibility(result.plugin,live)});}
      if(route==='/api/plugins/install'){
        const before=body.replace?scanPlugins(root):[];
        const result=pluginInstaller.install(body);
        pluginPages.revoke(result.id);settingsActions.cancel(result.id);
        if(result.updated){
          const versions=[before.find(item=>item.id===result.id),scanPlugins(root).find(item=>item.id===result.id)].filter(Boolean);
          result.activation=await pluginActivation(result.id,result.revision,false,versions);
        }
        return reply(200,result);
      }
      if(route==='/api/plugins/cancel')return reply(200,pluginInstaller.cancel(body.ticket));
      if(settingsAction){
        const controller=new AbortController(),closed=()=>{if(!res.writableEnded)controller.abort();};res.once('close',closed);
        try{return reply(200,await settingsActions.run(settingsAction[1],settingsAction[2],body,{signal:controller.signal}));}
        catch(error){if(controller.signal.aborted||res.destroyed)return;throw error;}
        finally{res.removeListener('close',closed);}
      }
      const pluginRoute=/^\/api\/plugins\/([a-z][a-z0-9-]{0,39})(\/uninstall)?$/.exec(route);
      if(pluginRoute){
        const [,id,uninstall]=pluginRoute;
        const item=scanPlugins(root).find(item=>item.id===id);
        if(body.packageRevision!==undefined&&item?.revision!==body.packageRevision)throw fault('插件包已变化，请重新打开配置页。',409);
        if(!uninstall&&body.enabled===true){let live=null;try{live=await plugin('/health');}catch{}if(item&&!item.invalid&&live){const compatibility=hostCompatibility(item,live);if(!compatibility.compatible)throw fault(compatibility.reason,409);}}
        const result=uninstall?archivePlugin(root,id,body.revision):updatePlugin(root,id,body);
        if(uninstall)pluginPages.revoke(id);
        settingsActions.cancel(id);
        const activation=await pluginActivation(id,result.revision,!uninstall&&body.enabled===true,item?[item]:[]);
        return reply(200,{ok:true,revision:result.revision,activation});
      }
      const pluginAction=/^\/api\/plugins\/([a-z][a-z0-9-]{0,39})\/actions\/([a-z][a-z0-9-]{0,19})$/.exec(route);
      if(pluginAction){if(!allowedConversation(snapshot().config.wechat,body.key))throw fault('请选择已允许的聊天。',403);return reply(200,await plugin('/plugin-actions/'+pluginAction[1]+'/'+pluginAction[2],{conversationKey:body.key,args:body.args??{}}));}
      if(['/api/sticker-manager/import','/api/sticker-manager/edit','/api/sticker-manager/delete'].includes(route))return reply(200,await stickerManager('/'+route.split('/').at(-1),body));
      if(/^\/api\/session-groups\/(create|rename|delete|move)$/.test(route))return reply(200,await plugin(route.slice('/api'.length),body));
      if(route==='/api/group-bindings'){
        const config=snapshot();
        if(body.revision!==config.revision)throw fault('配置已变化，请刷新后重新关联群聊。',409);
        if(!config.config.wechat.whitelist.groups.map(String).includes(String(body.id))||typeof body.groupRef!=='string'||!/^[A-Za-z0-9_.-]{1,200}@chatroom$/.test(body.groupRef))throw fault('请选择已保存的原会话和当前微信中的群聊。');
        const io=readJson(path.join(root,'state/wechat-io-config.json'));
        const response=await fetchImpl('http://127.0.0.1:'+config.config.ports.weflow+'/api/v1/group-bindings',{method:'POST',headers:{Authorization:'Bearer '+io.reader_token,'Content-Type':'application/json'},body:JSON.stringify({username:body.groupRef,conversationId:String(body.id)}),signal:AbortSignal.timeout(8000)});
        const value=await response.json();
        if(!response.ok){const text=value.error==='GROUP_BINDING_ALREADY_ASSIGNED'?'原会话已绑定另一个真实群，请勿把不同群的历史合并。':value.error==='GROUP_BINDING_ALREADY_SELECTED'?'该群已添加到其他聊天，请先核对聊天范围中的重复项。':'群资料尚未准备好，请在匹配微信中打开该群，再刷新搜索。';throw fault(text,409);}
        statusTime=0;return reply(200,{ok:true,id:String(body.id),name:value.displayName});
      }
      if(['/api/assistant-task/status','/api/assistant-task/cancel','/api/assistant-task/list'].includes(route))return reply(200,await plugin(route.slice(4),{conversationKey:body.key,taskId:body.taskId,localControl:true}));
      if (route === '/api/proactive-once') {
        const {config,revision}=snapshot(), {key}=body, w=config.wechat;
        if (body.revision!==revision) throw fault('配置已变化，请重新打开此聊天设置。',409);
        if (!allowedConversation(w,key)||conversationWorkMode(w,key)!=='social'||
            w.proactive?.enabled!==true||w.proactive?.chats?.[key]!==true)
          throw fault('请先为此聊天开启主动聊天并保存。',409);
        const hint=body.hint??'';
        if(typeof hint!=='string'||hint.length>500||/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(hint))
          throw fault('本次提示限 500 字，请删除特殊控制字符。',400);
        const ticket=crypto.randomBytes(32).toString('hex');
        const dir=path.join(root,'state','proactive'),file=path.join(dir,'once-'+ticket+'.json');
        fs.mkdirSync(dir,{recursive:true});
        fs.writeFileSync(file,JSON.stringify({key,revision,at:Date.now(),hintHash:hash(hint)}),{flag:'wx',mode:0o600});
        try {
          const response=await fetchImpl('http://127.0.0.1:'+config.ports.onebot+'/proactive-once',{
            method:'POST',redirect:'error',headers:{'X-Proactive-Ticket':ticket},body:hint,signal:AbortSignal.timeout(150000),
          });
          if(response.status===404) return reply(200,{code:'offline'});
          const result=await response.json();
          return reply(200,{code:result.code});
        } catch {
          return reply(200,{code:fs.existsSync(file)?'offline':'unconfirmed'});
        } finally {
          fs.rmSync(file,{force:true});
        }
      }
      if (route === '/api/chat-settings') {
        const previous = snapshot();
        if (body.revision !== previous.revision) throw fault('配置已变化，请重新打开此会话设置。', 409);
        if (!allowedConversation(previous.config.wechat, body.key)) throw fault('只能设置已保存到聊天范围的会话。');
        const config = structuredClone(previous.config);
        applyChatSettings(config, body.key, body.settings, body.access);
        validateConsoleConfig(config, root);
        const workModeChanged=conversationWorkMode(previous.config.wechat,body.key)!==conversationWorkMode(config.wechat,body.key);
        if(workModeChanged){
          const local=readMessages();
          if(local.pendingReplies?.[body.key]||local.pendingRequests?.[body.key])throw fault('此会话还有待处理的回复，请完成当前任务后再切换模式。',409);
          // Offline configuration remains possible; a connected busy session must finish first.
          try{const sessions=await plugin('/sessions'),session=sessions.sessions.find(item=>item.conversationKey===body.key);if(session?.running)throw fault('此会话正在执行，请等待完成或取消任务后再切换模式。',409);}catch(error){if(error.status===409)throw error;}
        }
        const personaChanged = (previous.config.persona.chats?.[body.key] ?? null) !== (config.persona.chats?.[body.key] ?? null);
        backup(configFile); atomic(configFile, config);
        if (personaChanged) markPending();
        statusTime = 0;
        let modeReady=false;
        if(workModeChanged)try{await plugin('/configure',{conversationKey:body.key,workMode:conversationWorkMode(config.wechat,body.key)});modeReady=true;}catch{}
        return reply(200, { ...snapshot(), ...optionalJson(preferenceFile), personaChanged,workModeChanged,modeReady });
      }
      if(route==='/api/dsh-access'){const previous=snapshot();if(body.revision!==previous.revision)throw fault('配置已变化，请重新打开此聊天设置。',409);if(!allowedConversation(previous.config.wechat,body.key))throw fault('只能为已允许的聊天分配技能。');const config=structuredClone(previous.config);config.wechat.dshAccess??={chats:{}};config.wechat.dshAccess.chats[body.key]={skills:body.skills,tools:body.tools};validateConversationSettings(config.wechat);backup(configFile);atomic(configFile,config);statusTime=0;return reply(200,{...snapshot(),pendingApply:false});}
      if(route==='/api/extensions/meme-search')throw fault('表情素材工具由 DSH 项目插件提供，请在 DSH 授权页分配到聊天。',410);
      const builtinRoute=/^\/api\/extensions\/(native-member-memory|dsh-meme|native-web-reader|native-search|native-stickers|native-proactive|native-context)$/.exec(route);
      if(builtinRoute) {
        const previous=snapshot();
        if(body.revision!==previous.revision)throw fault('配置已变化，请重新打开扩展设置。',409);
        let config;try{config=validateConsoleConfig(applyBuiltinUpdate(previous.config,builtinRoute[1],body),root);}catch(error){throw error.status?error:fault(error.message);}
        backup(configFile);atomic(configFile,config);
        return reply(200,{...snapshot(),...optionalJson(preferenceFile)});
      }
      if (route === '/api/reader-accounts') {
        if (typeof body.dbPath !== 'string' || body.dbPath.length > 4096 || /[\0\r\n]/.test(body.dbPath)) throw fault('目录包含无效字符。');
        protectingCredential = true;
        try {
          const result = await readerSetup({ root, python: snapshot().config.runtime.python, request: { operation: 'discover', dbPath: body.dbPath.trim() } });
          if (!result.ok) throw fault(readerSetupMessage(result.code));
          return reply(200, { accounts: result.accounts });
        } catch (error) { throw error.status ? error : fault(readerSetupMessage(error.message)); }
        finally { protectingCredential = false; }
      }
      if (route === '/api/quit') {
        reply(200, { ok: true });
        setTimeout(() => { if (onQuit) onQuit(); else { server.closeAllConnections(); server.close(); } }, 100);
        return;
      }
      if (route === '/api/config') {
        const previous = snapshot();
        if (body.revision !== previous.revision) throw fault('配置已在其他窗口更新，请重新载入后再保存。', 409);
        const candidate=structuredClone(body.config);
        const hookChanged=candidate?.hook?.wechatExecutable!==previous.config.hook.wechatExecutable||candidate?.hook?.expectedVersion!==previous.config.hook.expectedVersion;
        if(hookChanged){
          const selected=await wechatClientInspector({root,executable:candidate?.hook?.wechatExecutable});
          if(res.destroyed)return;
          assertIdle();
          if(snapshot().revision!==previous.revision)throw fault('配置已在检查微信程序期间变化，请刷新后重试。',409);
          candidate.hook.wechatExecutable=selected.path;candidate.hook.expectedVersion=selected.version;
        }
        const config = validateConsoleConfig(candidate, root);
        if (Object.values(config.ports).includes(boundPort) || Number(new URL(config.hook.baseUrl).port || 80) === boundPort) throw fault('服务端口不能与当前控制台端口重复。');
        backup(configFile); atomic(configFile, config);
        if(JSON.stringify(withoutLiveSettings(previous.config))!==JSON.stringify(withoutLiveSettings(config)))markPending(JSON.stringify(previous.config.dsh) !== JSON.stringify(config.dsh) || previous.config.ports.dshPlugin !== config.ports.dshPlugin);
        return reply(200, { ...snapshot(), ...optionalJson(preferenceFile) });
      }
      if(route==='/api/assistant-feedback')return reply(200,saveFeedback(root,body));
      if (route === '/api/persona-categories') return reply(200,personaCategories.update(body));
      if (route === '/api/roles/delete') {
        if(personaError(body.name,'check'))throw fault('请选择有效的人格，不能删除说明文件或文件路径。');
        if(body.confirmed!==true)throw fault('请先确认删除人格。',409);
        const directory=path.join(root,'roles');
        if(!fs.existsSync(directory))throw fault('人格已不存在，请刷新后重试。',404);
        if(fs.lstatSync(directory).isSymbolicLink())throw fault('人格目录为链接，不能通过此入口删除。');
        const filename=fs.readdirSync(directory).find(name=>name.toLocaleLowerCase()===(body.name+'.md').toLocaleLowerCase());
        if(!filename)throw fault('人格已不存在，请刷新后重试。',404);
        const name=filename.slice(0,-3),file=path.join(directory,filename),stat=fs.lstatSync(file);
        if(!stat.isFile()||stat.isSymbolicLink())throw fault('此人格不是普通文件，不能删除。');
        if(body.revision!==hash(fs.readFileSync(file,'utf8')))throw fault('人格已被修改，请重新载入后再删除。',409);
        const references=personaReferences(snapshot().config.persona,name,snapshot().config.wechat.modeSettings);
        if(references.default)throw fault('此人格是默认人格，请先切换默认人格并保存设置。',409);
        if(references.chats.length)throw fault('有聊天正在使用此人格，请先切换聊天人格并保存设置。',409);
        backup(file);
        const marker=deletedPersonaFile(name),previous=fs.existsSync(marker)?fs.readFileSync(marker,'utf8'):null;
        atomic(marker,{version:1,name});
        let restoreCategories;
        try{restoreCategories=personaCategories.forget(name);fs.unlinkSync(file);}catch(error){restoreCategories?.();if(previous===null)fs.unlinkSync(marker);else atomic(marker,previous);throw error;}
        return reply(200,{ok:true,name});
      }
      if (route === '/api/roles') {
        const error = personaError(body.name, body.content);
        if (error) throw fault(error);
        fs.mkdirSync(path.join(root, 'roles'), { recursive: true });
        const file = path.join(root, 'roles', body.name + '.md');
        const exists = fs.existsSync(file);
        if (exists && body.revision !== hash(fs.readFileSync(file, 'utf8'))) throw fault('同名人格已存在或已被修改，请重新载入或换一个名称。', 409);
        if (!exists && body.revision) throw fault('人格文件已被移动，请重新载入。', 409);
        backup(file); atomic(file, body.content);
        const marker=deletedPersonaFile(body.name);if(fs.existsSync(marker))fs.unlinkSync(marker);
        markPending();
        return reply(200, { ok: true, revision: hash(body.content), categories: categorySnapshot() });
      }
      if(route==='/api/wechat-client')return reply(200,await wechatClientInspector({root,executable:body.path}));
      if (route === '/api/browse') {
        if (!['exe', 'folder', 'workspace'].includes(body.kind)) throw fault('无效的文件类型。');
        return reply(200, { path: filePicker ? await filePicker(body.kind) : await nativeHelper(body.kind) });
      }
      if (route === '/api/dsh-reopened') {
        const health=await plugin('/health');
        if(!dshConfigurationMatches(root,snapshot().config,health))throw fault('DSH 尚未加载当前模型或插件版本，请准备配置并完整重开 DSH。',409);
        atomic(preferenceFile, { ...optionalJson(preferenceFile), dshRestartRequired: false }); statusTime = 0;
        return reply(200, { ok: true });
      }
      if(route==='/api/process-recovery/prepare')return reply(200,await processRecovery.prepare(body.scanId,body.ids,snapshot().revision));
      if(route==='/api/process-recovery/stop'){
        processRecoveryBusy=true;
        try{return reply(200,await processRecovery.stop(body.confirmation,body.confirmed,snapshot().revision));}
        finally{processRecoveryBusy=false;statusTime=0;}
      }
      if (route === '/api/reader-config') {
        const file = path.join(root, 'state', 'weflow', 'WeFlow-config.json');
        const settings = optionalJson(file);
        if (body.revision !== hash(JSON.stringify(settings))) throw fault('读取配置已变化，请重新载入后保存。', 409);
        for (const key of ['dbPath', 'myWxid', 'decryptKey']) {
          if (typeof body[key] !== 'string' || body[key].length > 4096 || /[\0\r\n]/.test(body[key])) throw fault('读取设置包含无效字符。');
        }
        if ((!body.dbPath.trim() && !settings.dbPath) || (!body.myWxid.trim() && !settings.myWxid) || (!body.decryptKey.trim() && !settings.decryptKey)) throw fault('首次配置需要数据库目录、账号标识和读取凭据。');
        const proposed = { ...settings, dbPath: body.dbPath.trim() || settings.dbPath, myWxid: body.myWxid.trim() || settings.myWxid };
        if (readerAccountId(root, proposed) !== readerAccountId(root, settings)) throw fault('切换账号请使用“连接并验证微信”，验证通过后会安全停止旧服务并切换。', 409);
        if (body.dbPath.trim()) settings.dbPath = body.dbPath.trim();
        if (body.myWxid.trim()) settings.myWxid = body.myWxid.trim();
        if (body.decryptKey.trim()) {
          protectingCredential = true;
          try {
            settings.decryptKey = await nativeHelper('protect', body.decryptKey.trim());
            if (!/^userdpapi:[A-Za-z0-9+/=]+$/.test(settings.decryptKey)) throw fault('凭据保护失败，原有配置未修改。');
          } finally { protectingCredential = false; }
        }
        if (body.revision !== hash(JSON.stringify(optionalJson(file)))) throw fault('读取配置已变化，请重新载入后保存。', 409);
        backup(file); atomic(file, settings); markPending(); return reply(200, { ok: true });
      }
      throw fault('接口不存在。', 404);
    } catch (error) {
      const message = error.code === 'ENOENT' ? '所需文件尚未准备，请检查连接设置。' : error.status ? error.message : '操作失败，请检查配置和本机文件。';
      reply(error.status ?? 500, { error: safeText(message) });
    }
  });
  server.requestTimeout = 180000;
  const start=()=>new Promise((resolve,reject)=>{
    let attempts=0;
    const listen=()=>{
      attempts++;
      const ready=()=>{server.removeListener('error',failed);resolve(server.address());};
      const failed=error=>{server.removeListener('listening',ready);if(port===0&&attempts<16&&['EADDRINUSE','EACCES'].includes(error.code)){listen();return;}reject(error);};
      server.once('error',failed);
      server.once('listening',ready);
      // Windows port 0 can choose a browser-blocked service port (e.g. 6667).
      server.listen(port===0?crypto.randomInt(20000,60000):port,'127.0.0.1');
    };
    listen();
  });
  server.on('close',()=>{pluginInstaller.dispose();settingsActions.close();});
  return { server, shutdown, isBusy: () => shuttingDown || !!activeJob || protectingCredential || processRecoveryBusy, close: () => { server.closeAllConnections(); server.close(); }, start };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.WECHATAGENT_CONSOLE_PORT ?? 3210);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Invalid console port');
  const app = createConsole({ port });
  await app.start();
  console.log(`WeChatAgent Console: http://127.0.0.1:${port}`);
}
