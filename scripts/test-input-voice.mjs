// 前台录音发语音 in the console: what the diagnosis shows, and that checking never sends.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { createConsole } from './console-server.mjs';
import { conversationId } from './hook-onebot.mjs';
import { inputVoiceTool, INPUT_VOICE_TOOLS } from './input-sender.mjs';
import { inputVoiceRows, inputVoiceOutcome, inputVoiceCheckText, INPUT_VOICE_MESSAGES, INPUT_VOICE_RECEIPTS } from '../public/console/input-voice.mjs';

const ready = {
  backend: 'wechat-input', recordKey: 'right-alt', requiredVersion: '4.2.0.12', target: 'filehelper', enabled: true, paused: false,
  client: { version: '4.2.0.12', executable: 'E:\\WeChatAgent\\state\\hook\\wechat-4.2.0.12\\Weixin.exe', instances: { same: 1, others: [] },
    accounts: ['wxid_a_1234'], visible: true, hookLoaded: false, running: true },
  // The physical microphone stays the system default; WeChat alone records from CABLE Output.
  audio: { playback: { expected: 'CABLE Input (VB-Audio Virtual C', count: 1 }, capture: { expected: 'CABLE Output (VB-Audio Virtual ', count: 1 },
    defaultCapture: { name: '麦克风 (Realtek(R) Audio)', cable: false }, defaultCommunications: { name: '麦克风 (Realtek(R) Audio)', cable: false },
    problem: '', systemRoute: 'physical' },
  route: { state: 'verified', systemRoute: 'physical', at: 1794900000000 },
};
const all = { report: ready, reader: { account: 'wxid_a_1234' }, target: { found: true, key: 'wechat:private:1', whitelisted: true, synthesis: 1 },
  adapter: { backend: 'wechat-input', voiceSend: true, voiceTrial: true, voiceRoute: 'verified', voiceError: '', paused: false } };
const states = rows => Object.fromEntries(rows.map(item => [item.label, item.state]));
const remedy = (rows, label) => rows.find(item => item.label === label).remedy;
const change = patch => { const copy = structuredClone(all); patch(copy); return inputVoiceRows(copy); };

test('the diagnosis lists every dependency with its own state and a concrete fix', () => {
  const rows = inputVoiceRows(all);
  assert.deepEqual(rows.map(item => item.label), ['发送后端', '前台录音开关', '微信版本', '微信账号', 'VB-CABLE 播放端点', 'VB-CABLE 录音端点',
    '系统默认录音设备', '系统默认通信录音设备', '微信实例', '微信录音输入', '微信录音快捷键', '文件传输助手', '语音合成插件', '运行中的服务']);
  // A physical microphone as system default is information only, never a problem.
  assert.deepEqual(rows.filter(item => item.state !== 'ok').map(item => [item.label, item.state]),
    [['系统默认录音设备', 'info'], ['系统默认通信录音设备', 'info'], ['微信录音快捷键', 'manual']]);
  assert.match(remedy(rows, '系统默认录音设备'), /不需要改成 CABLE Output/);
  assert.equal(rows.find(item => item.label === '系统默认录音设备').value, '麦克风 (Realtek(R) Audio)');
  assert.match(rows.find(item => item.label === '微信录音输入').value, /^已验证/);
  assert(rows.filter(item => item.state === 'ok' && !['微信录音输入'].includes(item.label)).every(item => item.remedy === ''));
  assert.match(remedy(rows, '微信录音快捷键'), /右 Alt/);
  assert.equal(rows.find(item => item.label === '微信账号').value, 'wxid_a_1234');

  // This machine today: Hook backend, voice switched off, WeChat closed, no VB-CABLE, a headset as microphone.
  const here = change(d => {
    Object.assign(d.report, { backend: 'wechat-hook', enabled: false, client: { version: '4.2.0.12', error: 'INPUT_WECHAT_NOT_RUNNING' } });
    d.report.audio.playback.count = d.report.audio.capture.count = 0;
    d.report.audio.defaultCapture = d.report.audio.defaultCommunications = { name: '耳机式麦克风 (HyperX Virtual Surround', cable: false };
    d.report.audio.problem = 'VOICE_CABLE_PLAYBACK_MISSING';
    d.report.route = { state: 'unverified', systemRoute: 'physical' };
    d.report.client.instances = { same: 1, others: ['D:\\Weixin\\Weixin.exe'] };
    d.adapter = { backend: 'wechat-hook', voiceSend: false, voiceError: '', paused: false };
  });
  assert.deepEqual(states(here), { 发送后端: 'error', 前台录音开关: 'error', 微信版本: 'ok', 微信账号: 'error', 'VB-CABLE 播放端点': 'error', 'VB-CABLE 录音端点': 'error',
    系统默认录音设备: 'info', 系统默认通信录音设备: 'info', 微信实例: 'warn', 微信录音输入: 'warn', 微信录音快捷键: 'manual', 文件传输助手: 'ok', 语音合成插件: 'ok', 运行中的服务: 'warn' });
  assert.match(remedy(here, 'VB-CABLE 播放端点'), /安装 VB-CABLE/);
  assert.equal(here.find(item => item.label === '系统默认录音设备').value, '耳机式麦克风 (HyperX Virtual Surround');
  // Another WeChat program is running: the mixer may list it too, and its setting is separate.
  assert.match(remedy(here, '微信实例'), /D:\\Weixin\\Weixin\.exe.*各自的输入设备是分开的/);
  assert.match(remedy(here, '微信账号'), /打开匹配微信/);
  assert.match(remedy(here, '发送后端'), /前台模拟输入/);

  // Each single problem is named on its own row.
  assert.match(remedy(change(d => { d.report.client.version = '4.1.10.27'; }), '微信版本'), /4\.2\.0\.12/);
  assert.match(remedy(change(d => { d.report.client.hookLoaded = true; }), '微信账号'), /Hook/);
  assert.match(remedy(change(d => { d.reader.account = 'wxid_other'; }), '微信账号'), /不一致/);
  assert.equal(states(change(d => { d.report.client.visible = false; }))['微信账号'], 'warn');
  assert.match(remedy(change(d => { d.report.audio.capture.count = 2; }), 'VB-CABLE 录音端点'), /多个/);
  assert.match(remedy(change(d => { d.report.paused = true; }), '前台录音开关'), /暂停/);
  assert.match(remedy(change(d => { d.target.whitelisted = false; }), '文件传输助手'), /允许的私聊/);
  assert.match(remedy(change(d => { d.target.synthesis = 0; }), '语音合成插件'), /授权一个语音合成插件/);
  assert.match(remedy(change(d => { d.target.synthesis = 2; }), '语音合成插件'), /只保留一个/);
  assert.match(remedy(change(d => { d.adapter = { backend: 'wechat-input', voiceSend: false, voiceError: 'VOICE_CABLE_CAPTURE_MISSING' }; }), '运行中的服务'), /CABLE Output/);
  assert.equal(states(change(d => { d.adapter = null; }))['运行中的服务'], 'warn');
  assert.equal(states(change(d => { d.target = null; }))['文件传输助手'], 'warn');
  assert.deepEqual(inputVoiceRows({ report: { toolError: 'INPUT_DEPENDENCIES_MISSING' } }).map(item => item.state), ['error']);
  assert.deepEqual(states(change(d => { d.report.audio = { problem: 'VOICE_AUDIO_API_UNAVAILABLE' }; }))['音频设备'], 'error');
});

test('WeChat\'s own input: per-app guidance, unverified is not ready, a failed trial names the likely cause', () => {
  const route = patch => change(d => { Object.assign(d.report.route, patch); });
  const unverified = route({ state: 'unverified', at: undefined });
  assert.equal(states(unverified)['微信录音输入'], 'warn');
  const guide = remedy(unverified, '微信录音输入');
  assert.match(guide, /设置 → 系统 → 声音 → 音量合成器/);
  assert.match(guide, /输入设备.*CABLE Output/);
  assert.match(guide, /wechat-4\.2\.0\.12\\Weixin\.exe/); // names the configured clean client
  assert.match(guide, /试发到文件传输助手/);
  assert.match(guide, /模型不会被告知可以回语音/);
  // The running service reports "trial only" instead of ready.
  const trialOnly = change(d => { d.report.route.state = 'unverified'; d.adapter = { backend: 'wechat-input', voiceSend: false, voiceTrial: true, voiceRoute: 'unverified', voiceError: 'VOICE_ROUTE_UNVERIFIED' }; });
  assert.deepEqual([states(trialOnly)['运行中的服务'], trialOnly.find(item => item.label === '运行中的服务').value], ['warn', '可以试发，回复暂不发语音']);
  assert.match(remedy(route({ state: 'failed', reason: 'VOICE_RECEIPT_OTHER_VOICE' }), '微信录音输入'), /实体麦克风/);
  assert.match(remedy(route({ state: 'failed', reason: 'VOICE_RECEIPT_NOT_FOUND' }), '微信录音输入'), /右 Alt/);
  assert.equal(states(route({ state: 'failed', reason: 'VOICE_RECEIPT_NOT_FOUND' }))['微信录音输入'], 'error');
  assert.match(remedy(route({ state: 'unverified', reason: 'VOICE_ROUTE_SYSTEM_CHANGED' }), '微信录音输入'), /重新验证/);
  // The earlier setup still counts as ready, and says what it does to other programs.
  const legacy = change(d => { d.report.route = { state: 'system', systemRoute: 'cable' }; d.report.audio.systemRoute = 'cable';
    d.report.audio.defaultCapture = d.report.audio.defaultCommunications = { name: 'CABLE Output (VB-Audio Virtual ', cable: true }; });
  assert.equal(states(legacy)['微信录音输入'], 'ok');
  assert.match(remedy(legacy, '系统默认录音设备'), /其他程序也会从虚拟音频线录音/);
  // Several windows of the same client file share the setting.
  assert.match(remedy(change(d => { d.report.client.instances = { same: 2, others: [] }; }), '微信实例'), /共用这项设置/);
  // Unknown instances (the list could not be read): no row rather than a guess.
  assert(!change(d => { delete d.report.client.instances; }).some(item => item.label === '微信实例'));
});

test('results say what happened and what to do, including a wrong shortcut and a half-sent clip', () => {
  assert.equal(inputVoiceOutcome({ status: 'confirmed' }).state, 'ok');
  const refused = inputVoiceOutcome({ status: 'rejected', error: 'VOICE_NATIVE_REJECTED', reason: 'INPUT_DRAFT_PRESENT' });
  assert.deepEqual([refused.state, /草稿/.test(refused.text), /没有发送/.test(refused.text)], ['error', true, true]);
  const nothing = inputVoiceOutcome({ status: 'unconfirmed', submitState: 'submitted', receiptNote: 'VOICE_RECEIPT_NOT_FOUND' });
  assert.deepEqual([nothing.state, /快捷键/.test(nothing.text), /不会自动重发/.test(nothing.text)], ['warn', true, true]);
  const half = inputVoiceOutcome({ status: 'unconfirmed', submitState: 'unknown', interruption: 'INPUT_FOREGROUND_CHANGED', receiptNote: 'VOICE_RECEIPT_TRUNCATED', truncated: true });
  assert(/录音被中断/.test(half.text) && /窗口被切走/.test(half.text) && /只录到一部分/.test(half.text));
  assert.equal(inputVoiceOutcome({ status: 'pending', submitState: 'submitted' }).state, 'pending');
  assert.match(inputVoiceOutcome({ status: 'unconfirmed', receiptNote: 'VOICE_RECEIPT_OTHER_VOICE' }).text, /手动发了语音/);
  assert.equal(inputVoiceCheckText({ ok: true, audio: { heard: true, level: 0.17, expectedLevel: 0.1726 } }).state, 'ok');
  assert.match(inputVoiceCheckText({ ok: true, audio: { heard: true, level: 0.17, expectedLevel: 0.1726 } }).text, /没有发送任何微信消息/);
  assert.match(inputVoiceCheckText({ ok: true, audio: { heard: false, level: 0, expectedLevel: 0.1726 } }).text, /静音/);
  assert.match(inputVoiceCheckText({ ok: false, code: 'VOICE_CABLE_NOT_READY' }).text, /CABLE Input/);
  assert.match(inputVoiceOutcome({ status: 'unconfirmed', receiptNote: 'VOICE_RECEIPT_OTHER_VOICE' }).text, /实体麦克风/);
  assert.match(inputVoiceCheckText({ ok: true, audio: { heard: true, level: 0.17, expectedLevel: 0.1726 } }).text, /要靠试发验证/);
  assert.match(inputVoiceOutcome({ status: 'rejected', error: 'VOICE_ROUTE_UNVERIFIED' }).text, /试发/);
  for (const text of [...Object.values(INPUT_VOICE_MESSAGES), ...Object.values(INPUT_VOICE_RECEIPTS)]) assert(text.endsWith('。'), text);
});

test('the voice tools run one read-only worker each and refuse anything else', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wechat-voice-tool-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'config'));
  const python = path.join(root, 'python.exe');
  fs.writeFileSync(python, '');
  // Works with any sender backend: the diagnosis is there to prepare the switch.
  fs.writeFileSync(path.join(root, 'config/wechatagent.json'), JSON.stringify({ runtime: { sender: 'wechat-hook' }, input: { python } }));
  const seen = [];
  const spawnImpl = reply => (exe, args) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter(); child.stderr = { resume() {} }; child.kill = () => setImmediate(() => child.emit('close', null));
    child.stdin = { on() {}, end(text) { seen.push([exe, args.at(-3), JSON.parse(text)]); if (reply !== 'hang') setImmediate(() => { child.stdout.emit('data', Buffer.from(JSON.stringify(reply))); child.emit('close', 0); }); } };
    return child;
  };
  assert.deepEqual([...INPUT_VOICE_TOOLS], ['voice-diagnose', 'voice-check']);
  assert.deepEqual(await inputVoiceTool(root, 'voice-diagnose', { spawnImpl: spawnImpl({ ok: true, data: ready }) }), ready);
  assert.deepEqual(seen[0], [python, path.resolve(root), { operation: 'voice-diagnose' }]);
  await assert.rejects(inputVoiceTool(root, 'voice-check', { spawnImpl: spawnImpl({ ok: false, code: 'VOICE_CABLE_NOT_READY' }) }), { message: 'VOICE_CABLE_NOT_READY' });
  await assert.rejects(inputVoiceTool(root, 'voice-check', { spawnImpl: spawnImpl('hang'), timeoutMs: 30 }), { message: 'INPUT_OPERATION_TIMEOUT' });
  for (const operation of ['voice', 'text', 'health']) await assert.rejects(inputVoiceTool(root, operation, { spawnImpl: () => assert.fail('must not start') }), { message: 'INPUT_OPERATION_UNSUPPORTED' });
  fs.rmSync(python);
  await assert.rejects(inputVoiceTool(root, 'voice-diagnose', { spawnImpl: () => assert.fail('must not start') }), { message: 'INPUT_DEPENDENCIES_MISSING' });
});

async function consoleFixture(t, { sender = 'wechat-input', voiceSend = true, plugins = 1, whitelisted = true, adapterStatus = {}, testTargets } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'WeChatAgent voice console '));
  const config = JSON.parse(fs.readFileSync('config/wechatagent.example.json', 'utf8'));
  const filehelper = String(conversationId('filehelper', '文件传输助手', undefined));
  config.runtime.sender = sender;
  const friend = String(conversationId('wxid_friend', '好友', undefined));
  config.input = { ...config.input, wechatExecutable: path.join(root, 'Weixin.exe'), voiceSend, ...(testTargets ? { voiceTestTargets: testTargets(friend) } : {}) };
  config.wechat.whitelist.private = whitelisted ? [filehelper, friend] : [];
  for (const dir of ['config', 'roles', 'state']) fs.mkdirSync(path.join(root, dir), { recursive: true });
  fs.writeFileSync(path.join(root, 'config/wechatagent.json'), JSON.stringify(config));
  fs.writeFileSync(path.join(root, 'roles', config.persona.default + '.md'), 'Fixture persona');
  fs.writeFileSync(path.join(root, 'state/wechat-io-config.json'), JSON.stringify({ reader_token: 'fixture-reader-token' }));
  const calls = { tools: [], adapter: [] };
  let trial = { status: 'pending', submitted: true, submitState: 'submitted', durationMs: 2100 };
  const fetchImpl = async (input, options = {}) => {
    const url = new URL(input);
    if (url.pathname === '/api/v1/reader/status') return Response.json({ success: true, accountDirectory: 'wxid_a_1234', ownWxid: 'wxid_a' });
    if (url.pathname === '/api/v1/sessions') return Response.json({ success: true, sessions: [{ username: 'filehelper', displayName: '文件传输助手' }, { username: 'wxid_friend', displayName: '好友' }] });
    if (url.pathname === '/status') return Response.json({ backend: sender, foreground_voice_send: true, foreground_voice_trial: true, foreground_voice_route: 'verified', foreground_voice_error: '', paused: false, ...adapterStatus });
    if (url.pathname.startsWith('/api/voice/send')) {
      const body = options.body ? JSON.parse(options.body) : null;
      calls.adapter.push({ path: url.pathname, method: options.method, authorization: options.headers.Authorization, body });
      return Response.json({ deliveryId: body?.deliveryId ?? url.pathname.split('/').at(-1), ...trial, secretField: 'must not pass through' }, { status: trial.status === 'pending' ? 202 : 200 });
    }
    return new Response('{}');
  };
  const voiceTool = async (directory, operation) => {
    calls.tools.push(operation);
    assert.equal(directory, root);
    if (operation === 'voice-diagnose') return ready;
    return { audio: { heard: true, level: 0.17, expectedLevel: 0.1726, toneMs: 500 } };
  };
  const app = createConsole({ root, port: 0, runner: async () => 0, fetchImpl, processProbe: async () => [], voiceTool, voicePlugins: () => plugins });
  const address = await app.start();
  t.after(async () => { app.server.closeAllConnections(); if (app.server.listening) await new Promise(resolve => app.server.close(resolve)); fs.rmSync(root, { recursive: true, force: true }); });
  const base = 'http://127.0.0.1:' + address.port, info = await fetch(base + '/api/info').then(response => response.json());
  const headers = { 'X-Console-Token': info.token, 'Content-Type': 'application/json' };
  const get = async route => { const response = await fetch(base + route, { headers }); return { status: response.status, body: await response.json() }; };
  const post = async (route, body = {}) => { const response = await fetch(base + route, { method: 'POST', headers, body: JSON.stringify(body) }); return { status: response.status, body: await response.json() }; };
  return { root, calls, get, post, filehelper, friend, setTrial: value => { trial = value; } };
}

test('checking the configuration and the audio never contacts the sender; a trial needs confirmation and every prerequisite', async t => {
  const f = await consoleFixture(t);
  const diagnosis = await f.get('/api/input-voice');
  assert.equal(diagnosis.status, 200);
  assert.deepEqual(diagnosis.body.report, ready);
  assert.deepEqual(diagnosis.body.reader, { account: 'wxid_a_1234' });
  assert.deepEqual(diagnosis.body.target, { found: true, key: 'wechat:private:' + f.filehelper, whitelisted: true, synthesis: 1 });
  assert.deepEqual(diagnosis.body.adapter, { backend: 'wechat-input', voiceSend: true, voiceTrial: true, voiceRoute: 'verified', voiceError: '', paused: false });
  assert.deepEqual(states(inputVoiceRows(diagnosis.body))['运行中的服务'], 'ok');
  const check = await f.post('/api/input-voice/check');
  assert.deepEqual(check.body, { ok: true, audio: { heard: true, level: 0.17, expectedLevel: 0.1726, toneMs: 500 } });
  assert.deepEqual([f.calls.tools, f.calls.adapter], [['voice-diagnose', 'voice-check'], []]);

  assert.equal((await f.post('/api/input-voice/trial')).status, 400); // no confirmation, nothing sent
  assert.equal(f.calls.adapter.length, 0);
  const sent = await f.post('/api/input-voice/trial', { confirm: true });
  assert.equal(sent.status, 200);
  assert.match(sent.body.deliveryId, /^trial-[a-f0-9]{32}$/);
  assert.deepEqual({ ...sent.body, deliveryId: undefined }, { deliveryId: undefined, status: 'pending', durationMs: 2100, submitState: 'submitted' });
  const [request] = f.calls.adapter;
  assert.deepEqual([request.path, request.method, request.body.conversationKey, request.body.deliveryId], ['/api/voice/send-text', 'POST', 'wechat:private:' + f.filehelper, sent.body.deliveryId]);
  assert.match(request.authorization, /^Bearer [a-f0-9]{64}$/);
  assert.equal(fs.readFileSync(path.join(f.root, 'state/voice-send.token'), 'utf8'), request.authorization.slice(7));
  f.setTrial({ status: 'confirmed', messageId: '5', serverMessageId: '900000000000000005', receiptSource: 'recorded-audio', durationMs: 2100 });
  const followed = await f.get('/api/input-voice/trial?id=' + sent.body.deliveryId);
  assert.deepEqual([followed.body.status, followed.body.receiptSource, f.calls.adapter[1].method, f.calls.adapter[1].path], ['confirmed', 'recorded-audio', 'GET', '/api/voice/send/' + sent.body.deliveryId]);
  assert.equal((await f.get('/api/input-voice/trial?id=fixture-id')).status, 400); // only its own trial deliveries
  assert.equal(f.calls.adapter.length, 2);
  // The last trial is confirmed: another may run. While one is pending, a second is refused before recording.
  const next = await f.post('/api/input-voice/trial', { confirm: true });
  assert.equal(next.status, 200);
  f.setTrial({ status: 'pending', submitted: true, submitState: 'unknown', durationMs: 2100 });
  const posts = () => f.calls.adapter.filter(call => call.method === 'POST').length;
  const before = posts();
  const blocked = await f.post('/api/input-voice/trial', { confirm: true });
  assert.deepEqual([blocked.status, /还在核对回执/.test(blocked.body.error)], [409, true]);
  assert.equal(posts(), before);
});

test('a trial may go to a chat listed in input.voiceTestTargets, and to no other chat', async t => {
  const f = await consoleFixture(t, { testTargets: friend => [friend] });
  const sent = await f.post('/api/input-voice/trial', { confirm: true, target: f.friend });
  assert.equal(sent.status, 200);
  assert.deepEqual([f.calls.adapter[0].body.conversationKey, /^trial-[a-f0-9]{32}$/.test(f.calls.adapter[0].body.deliveryId)], ['wechat:private:' + f.friend, true]);
  for (const target of [f.filehelper, '1', 'x', 123]) {
    f.setTrial({ status: 'confirmed', durationMs: 2100 });
    const refused = await f.post('/api/input-voice/trial', { confirm: true, target });
    assert.equal(refused.status, 409, String(target));
    assert.match(refused.body.error, /voiceTestTargets/);
  }
  assert.equal(f.calls.adapter.filter(call => call.method === 'POST').length, 1);
  const unlisted = await consoleFixture(t);
  assert.equal((await unlisted.post('/api/input-voice/trial', { confirm: true, target: unlisted.friend })).status, 409);
  assert.equal(unlisted.calls.adapter.length, 0);
});

test('a trial is refused before the sender when the backend, the switch, the chat or the plugin is not ready', async t => {
  for (const [options, pattern] of [[{ sender: 'wechat-hook' }, /前台模拟输入/], [{ voiceSend: false }, /开启前台录音/], [{ whitelisted: false }, /允许的私聊/], [{ plugins: 0 }, /语音合成插件/], [{ plugins: 2 }, /语音合成插件/]]) {
    const f = await consoleFixture(t, options);
    const refused = await f.post('/api/input-voice/trial', { confirm: true });
    assert.equal(refused.status, 409, JSON.stringify(options));
    assert.match(refused.body.error, pattern);
    assert.equal(f.calls.adapter.length, 0);
  }
});
