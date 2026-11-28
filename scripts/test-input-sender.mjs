import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { InputSender, inputSettings, inputAccountProblem, uniqueSearchName, INPUT_BACKEND } from './input-sender.mjs';
import { HookOneBot } from './hook-onebot.mjs';
import { MessageBuffer } from '../components/qq-bridge/src/core/message-buffer.js';
import { SocialEngine } from '../components/qq-bridge/src/core/social-engine.js';
import { WechatOneBotAdapter } from '../components/qq-bridge/src/adapters/wechat/wechat-onebot-adapter.js';

function fixture(t, input = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wechat-input-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const config = JSON.parse(fs.readFileSync('config/wechatagent.example.json', 'utf8'));
  config.runtime.sender = INPUT_BACKEND;
  config.wechat.whitelist = { private: ['123'], groups: [] };
  const python = path.join(root, 'python.exe');
  fs.writeFileSync(python, '');
  config.input = { wechatExecutable: path.join(root, 'client', 'Weixin.exe'), python, ...input };
  fs.mkdirSync(path.join(root, 'config'));
  fs.mkdirSync(path.join(root, 'state'));
  const write = () => fs.writeFileSync(path.join(root, 'config/wechatagent.json'), JSON.stringify(config));
  write();
  fs.writeFileSync(path.join(root, 'state/wechat-io-config.json'), JSON.stringify({ reader_base_url: 'http://127.0.0.1:5032', reader_token: 'x' }));
  return { root, config, write };
}

// A child process double: replies with the given worker JSON, or never closes.
function fakeSpawn(replies, seen = []) {
  return (exe, args) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.stderr.resume = () => {};
    let input = '';
    child.stdin = { on() {}, end(text) { input = text; seen.push(JSON.parse(input)); const reply = replies.shift(); if (reply !== 'hang') setImmediate(() => { child.stdout.emit('data', Buffer.from(JSON.stringify(reply))); child.emit('close', 0); }); } };
    child.kill = () => setImmediate(() => child.emit('close', null));
    return child;
  };
}

test('an installed workspace can reuse the matched client and bundled foreground runtime', t => {
  const {root, config} = fixture(t);
  const bundled = path.join(root, 'bundled', 'python.exe');
  fs.mkdirSync(path.dirname(bundled));
  fs.writeFileSync(bundled, '');
  fs.writeFileSync(path.join(root, 'config/distribution.json'), JSON.stringify({installed:true, foregroundInputPython:bundled}));
  const explicit = config.input.python;
  config.input = {wechatExecutable:'', python:''};
  assert.equal(inputSettings(config, root).wechatExecutable, path.resolve(root,config.hook.wechatExecutable));
  assert.equal(inputSettings(config, root).python, bundled);
  config.input.python = 'state/input/venv/Scripts/python.exe';
  assert.equal(inputSettings(config, root).python, bundled);
  config.input.python = explicit;
  assert.equal(inputSettings(config, root).python, explicit);
});

test('settings require a clean client path and bound timing values', t => {
  const { root, config } = fixture(t);
  const settings = inputSettings(config, root);
  assert.equal(settings.sendKey, 'enter');
  assert.equal(settings.idleMs, 2000);
  assert.equal(settings.operationTimeoutMs, 20000);
  assert.equal(settings.batchHoldMs, 5000);
  for (const [patch, code] of [[{ wechatExecutable: undefined }, 'INPUT_CLIENT_REQUIRED'], [{ wechatExecutable: 'C:/x/WeChat.exe' }, 'INPUT_CLIENT_INVALID'],
    [{ sendKey: 'space' }, 'INPUT_SEND_KEY_INVALID'], [{ operationTimeoutMs: 1000 }, 'INPUT_TIMEOUT_INVALID'], [{ idleMs: -1 }, 'INPUT_IDLE_INVALID'], [{ batchHoldMs: 500 }, 'INPUT_BATCH_HOLD_INVALID'], [{ batchHoldMs: 20000 }, 'INPUT_BATCH_HOLD_INVALID'], [{ paused: 'yes' }, 'INPUT_PAUSED_INVALID']]) {
    assert.throws(() => inputSettings({ input: { ...config.input, ...patch } }, root), { code }, JSON.stringify(patch));
  }
});

test('health is accepted only from a hook-free client with the reader account', () => {
  const ok = { backend: INPUT_BACKEND, integration: 'WeChatAgent-Input-1', ocr: false, hookLoaded: false, databaseAccounts: ['wxid_a_1234'], ready: true };
  assert.equal(inputAccountProblem(ok, 'WXID_A_1234'), '');
  assert.equal(inputAccountProblem({ ...ok, hookLoaded: true }, 'wxid_a_1234'), 'INPUT_CLIENT_HAS_HOOK');
  assert.equal(inputAccountProblem({ ...ok, ocr: true }, 'wxid_a_1234'), 'INPUT_HEALTH_INVALID_RESPONSE');
  assert.equal(inputAccountProblem({ ...ok, databaseAccounts: ['a', 'b'] }, 'a'), 'INPUT_ACCOUNT_UNVERIFIED');
  assert.equal(inputAccountProblem(ok, 'wxid_other'), 'INPUT_ACCOUNT_MISMATCH');
  assert.equal(inputAccountProblem({ ...ok, ready: false }, 'wxid_a_1234'), 'INPUT_WINDOW_NOT_READY');
});

test('a search name must not occur inside any other contact or group name', () => {
  const me = { username: 'wxid_ming', displayName: '小明' };
  assert.equal(uniqueSearchName('小明', 'wxid_ming', [me]), '');
  assert.equal(uniqueSearchName('小明', 'wxid_ming', [me, { username: 'g@chatroom', displayName: '小明同学群' }]), 'INPUT_TARGET_AMBIGUOUS');
  assert.equal(uniqueSearchName('小明', 'wxid_ming', [{ ...me, ambiguous: true }]), 'INPUT_TARGET_AMBIGUOUS');
  assert.equal(uniqueSearchName('小明', 'wxid_ming', [{ username: 'wxid_other', displayName: '小明' }]), 'INPUT_TARGET_AMBIGUOUS');
  assert.equal(uniqueSearchName('Ming', 'wxid_ming', [{ username: 'wxid_ming', displayName: 'Ming' }, { username: 'x', displayName: 'MINGLE' }]), 'INPUT_TARGET_AMBIGUOUS');
  assert.equal(uniqueSearchName('', 'wxid_ming', [me]), 'INPUT_TARGET_NAME_MISSING');
  assert.equal(uniqueSearchName('a\nb', 'wxid_ming', [me]), 'INPUT_TARGET_NAME_MISSING');
  assert.equal(uniqueSearchName('小明', 'wxid_ming', Array(100).fill(me)), 'INPUT_TARGET_AMBIGUOUS');
});

test('worker results map to submit, retry, rejection and receipt-only outcomes', async t => {
  const { root } = fixture(t);
  const seen = [];
  const sender = new InputSender(root, { spawnImpl: fakeSpawn([
    { ok: true, data: { ret: 0, submitted: true } },
    { ok: false, code: 'INPUT_USER_ACTIVE', attempted: false, retryable: true },
    { ok: false, code: 'INPUT_DRAFT_PRESENT', attempted: false },
    { ok: false, code: 'INPUT_SUBMIT_UNCONFIRMED', attempted: true },
    { ok: false, code: 'INPUT_WECHAT_NOT_RUNNING', attempted: false },
  ], seen) });
  assert.deepEqual(await sender.request('text', { text: 'hi' }), { ret: 0, submitted: true });
  assert.equal(seen[0].operation, 'text');
  await assert.rejects(sender.request('text', {}), error => error.message === 'API_HTTP_429' && error.senderCode === 'INPUT_USER_ACTIVE');
  await assert.rejects(sender.request('text', {}), error => error.message === 'API_HTTP_409' && error.senderCode === 'INPUT_DRAFT_PRESENT');
  await assert.rejects(sender.request('text', {}), error => error.message === 'INPUT_SEND_UNCONFIRMED' && error.senderCode === 'INPUT_SUBMIT_UNCONFIRMED');
  await assert.rejects(sender.request('health', {}), { message: 'INPUT_WECHAT_NOT_RUNNING' });
});

test('a timed-out send is never treated as rejected; pause and backend changes block new sends', async t => {
  const f = fixture(t, { operationTimeoutMs: 5000 });
  const sender = new InputSender(f.root, { spawnImpl: fakeSpawn(['hang']) });
  const started = Date.now();
  await assert.rejects(sender.request('text', {}), { message: 'INPUT_SEND_UNCONFIRMED' });
  assert(Date.now() - started >= 5000);
  f.config.input.paused = true; f.write();
  await assert.rejects(sender.request('text', {}), { message: 'API_HTTP_429' });
  f.config.runtime.sender = 'wechat-hook'; f.write();
  await assert.rejects(sender.request('health', {}), { message: 'API_HTTP_409' });
  f.config.runtime.sender = INPUT_BACKEND; f.config.input.paused = false; f.config.input.python = path.join(f.root, 'missing.exe'); f.write();
  await assert.rejects(sender.request('health', {}), { message: 'INPUT_DEPENDENCIES_MISSING' });
});

test('the adapter resolves a unique display name and refuses ambiguous or unsupported sends before the desktop', async t => {
  const { root } = fixture(t);
  const contacts = { '小明': [{ username: 'wxid_ming', displayName: '小明' }], '小红': [{ username: 'wxid_hong', displayName: '小红' }, { username: 'wxid_hong2', displayName: '小红帽' }] };
  const fetchImpl = async url => {
    const target = new URL(url);
    if (target.pathname === '/api/v1/sessions') return Response.json({ sessions: [{ username: 'wxid_ming', displayName: '小明', conversationId: 123 }, { username: 'wxid_hong', displayName: '小红', conversationId: 456 }] });
    if (target.pathname === '/api/v1/contacts') return Response.json({ contacts: contacts[target.searchParams.get('keyword')] ?? [] });
    return new Response('{}', { status: 404 });
  };
  const calls = [];
  const inputSender = { request: async (operation, payload) => { calls.push([operation, payload]); return { ret: 0 }; }, close() {} };
  const adapter = new HookOneBot({ directory: root, fetchImpl, inputSender });
  assert.equal(adapter.senderBackend, INPUT_BACKEND);
  assert.equal(adapter.hook.maxConcurrentSends, 1);
  assert.deepEqual(await adapter.native('/SendTextMsg', { wxidorgid: 'wxid_ming', msg: '你好' }, 'acct'), { ret: 0 });
  assert.deepEqual(calls[0], ['text', { account: 'acct', kind: 'private', target: '123', name: '小明', text: '你好' }]);
  await assert.rejects(adapter.native('/SendTextMsg', { wxidorgid: 'wxid_hong', msg: 'x' }, 'acct'), error => error.message === 'API_HTTP_409' && error.senderCode === 'INPUT_TARGET_AMBIGUOUS');
  await assert.rejects(adapter.native('/SendStickerMsg', { wxidorgid: 'wxid_ming' }, 'acct'), error => error.senderCode === 'INPUT_OPERATION_UNSUPPORTED');
  assert.equal(calls.length, 1);
});

// --- consecutive text segments in one foreground session ---------------------
const HEALTH = { pid: 1, version: '4.1.10.27', databaseAccounts: ['acct'], backend: INPUT_BACKEND, integration: 'WeChatAgent-Input-1',
  ready: true, hookLoaded: false, ocr: false, paused: false, fileSend: true };
const WXID = { '小明': 'wxid_ming', '小红': 'wxid_hong' };
const CHAT = { account: 'acct', kind: 'private', target: '123', name: '小明' };
const OTHER = { account: 'acct', kind: 'private', target: '456', name: '小红' };
const SUBMITTED = { ret: 0, submitted: true, receiptRequired: true };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, label = 'condition') {
  for (let i = 0; i < 1500; i++) { if (check()) return; await sleep(2); }
  assert.fail('timeout waiting for ' + label);
}

// A worker and desktop double. It follows the worker's line protocol and logs
// what a real desktop would see: activations, searches, submitted texts and
// restores. A submitted text also becomes a sent row in the fake database.
// on[text] = {fail: {...}} answers a failure before anything is typed;
// on[text] = {crash: true} loses the worker right after the send key;
// on[text] = {submitted() {}} runs right after the send key.
function desktop(on = {}) {
  const log = { workers: 0, activations: 0, searches: [], submits: [], restores: 0, requests: [], rows: [] };
  const spawnImpl = () => {
    log.workers++;
    const child = new EventEmitter();
    child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.stderr.resume = () => {};
    let chat = null, closed = false;
    const close = restore => {
      if (closed) return;
      closed = true;
      if (chat && restore) log.restores++;
      chat = null;
      setImmediate(() => child.emit('close', restore ? 0 : null));
    };
    const say = (result, line) => child.stdout.emit('data', Buffer.from(JSON.stringify(result) + (line ? '\n' : '')));
    const handle = (request, line) => setImmediate(() => {
      if (closed) return;
      log.requests.push(request);
      if (request.operation === 'release') return close(true);
      if (request.operation === 'health') { say({ ok: true, data: HEALTH }, line); if (!line) close(true); return; }
      const event = on[request.text ?? request.operation] ?? {};
      if (event.fail && !event.used) {
        event.used = true;
        close(true);
        return say({ ok: false, attempted: false, ...event.fail }, line);
      }
      if (chat !== request.name) { log.activations++; log.searches.push(request.name); chat = request.name; }
      log.submits.push(request.text ?? '[' + request.operation + ']');
      if (request.operation === 'text') log.rows.push({ talker: WXID[request.name], isSend: true, localType: 1, localId: log.rows.length + 1,
        serverId: String(9000 + log.rows.length), createTime: Math.floor(Date.now() / 1000), content: request.text });
      event.submitted?.();
      if (event.crash && !event.used) { event.used = true; return close(false); }
      if (request.hold !== true) close(true); // restored before the last answer
      say({ ok: true, data: SUBMITTED }, line || request.hold === true);
    });
    child.stdin = { on() {},
      write(text) { for (const line of text.split('\n')) if (line) handle(JSON.parse(line), true); },
      end(text) { if (!text) return setImmediate(() => close(true)); handle(JSON.parse(text), text.endsWith('\n')); } };
    child.kill = () => close(false);
    return child;
  };
  return { log, spawnImpl };
}
const texts = log => log.requests.filter(request => request.operation === 'text');
const batchOf = n => ({ id: String(n).repeat(64) });

test('three consecutive text segments share one worker: one activation, one search, one restore', async t => {
  const { root } = fixture(t);
  const d = desktop(), sender = new InputSender(root, { spawnImpl: d.spawnImpl, holdMs: 3000 });
  assert.deepEqual(await sender.request('text', { ...CHAT, text: '一' }, { batch: { ...batchOf(1), more: true } }), SUBMITTED);
  assert.equal(sender.busy, true); // the chat is still open
  assert.equal((await sender.request('health', { account: 'acct' })).backend, INPUT_BACKEND);
  assert.deepEqual(await sender.request('text', { ...CHAT, text: '二' }, { batch: { ...batchOf(1), more: true } }), SUBMITTED);
  assert.deepEqual(await sender.request('text', { ...CHAT, text: '三' }, { batch: { ...batchOf(1), more: false } }), SUBMITTED);
  await until(() => !sender.busy, 'the session to close');
  assert.deepEqual({ ...d.log, requests: undefined, rows: undefined }, { workers: 1, activations: 1, searches: ['小明'], submits: ['一', '二', '三'], restores: 1, requests: undefined, rows: undefined });
  assert.deepEqual(d.log.requests.map(request => [request.operation, request.hold === true]), [['text', true], ['health', false], ['text', true], ['text', false]]);
  assert(texts(d.log).slice(0, 2).every(request => request.holdMs > 3000)); // the worker waits a little longer than the sender
});

test('a worker lost after the second submit leaves that segment unconfirmed and repeats nothing', async t => {
  const { root } = fixture(t);
  const d = desktop({ '二': { crash: true } }), sender = new InputSender(root, { spawnImpl: d.spawnImpl, holdMs: 3000 });
  const batch = { ...batchOf(2), more: true };
  await sender.request('text', { ...CHAT, text: '一' }, { batch });
  await assert.rejects(sender.request('text', { ...CHAT, text: '二' }, { batch }), error => error.message === 'INPUT_SEND_UNCONFIRMED' && error.senderCode === undefined);
  assert.equal(sender.busy, false);
  assert.deepEqual(d.log.submits, ['一', '二']);
  // What is sent afterwards starts a new session; the sender never replays earlier segments.
  await sender.request('text', { ...CHAT, text: '三' }, { batch: { ...batchOf(2), more: false } });
  assert.deepEqual(d.log.submits, ['一', '二', '三']);
  assert.deepEqual([d.log.workers, d.log.activations, d.log.searches.length], [2, 2, 2]);
});

test('a failed segment, another chat, another kind of send, a pause, an idle hold and a release each end the session', async t => {
  const f = fixture(t);
  f.config.wechat.whitelist.private.push('456'); f.write();
  const more = n => ({ batch: { ...batchOf(n), more: true } });
  const start = async on => {
    const d = desktop(on), sender = new InputSender(f.root, { spawnImpl: d.spawnImpl, holdMs: 1000 });
    await sender.request('text', { ...CHAT, text: '一' }, more(3));
    assert.deepEqual([sender.busy, d.log.restores], [true, 0]);
    return { d, sender };
  };
  // The user switched away: this segment is refused untouched and the worker has already left.
  let { d, sender } = await start({ '二': { fail: { code: 'INPUT_FOREGROUND_CHANGED' } } });
  await assert.rejects(sender.request('text', { ...CHAT, text: '二' }, more(3)), error => error.message === 'API_HTTP_409' && error.senderCode === 'INPUT_FOREGROUND_CHANGED');
  await until(() => !sender.busy);
  assert.deepEqual([d.log.submits, d.log.restores], [['一'], 1]);
  // User input between segments is a retry later, in a new session.
  ({ d, sender } = await start({ '二': { fail: { code: 'INPUT_USER_ACTIVE', retryable: true } } }));
  await assert.rejects(sender.request('text', { ...CHAT, text: '二' }, more(3)), error => error.message === 'API_HTTP_429' && error.senderCode === 'INPUT_USER_ACTIVE');
  await sender.request('text', { ...CHAT, text: '二' }, { batch: { ...batchOf(3), more: false } });
  assert.deepEqual([d.log.submits, d.log.activations, d.log.restores], [['一', '二'], 2, 2]);
  // Another chat is searched again, after the first one was restored.
  ({ d, sender } = await start());
  await sender.request('text', { ...OTHER, text: '甲' }, { batch: { ...batchOf(3), more: false } });
  assert.deepEqual([d.log.searches, d.log.activations, d.log.restores, d.log.workers], [['小明', '小红'], 2, 2, 2]);
  assert.deepEqual(d.log.requests.map(request => request.operation), ['text', 'release', 'text']);
  // Another reply to the same chat does not inherit the session either.
  ({ d, sender } = await start());
  await sender.request('text', { ...CHAT, text: '乙' }, { batch: { ...batchOf(4), more: false } });
  assert.deepEqual([d.log.searches.length, d.log.restores], [2, 2]);
  // A text without a batch and a file take the single-send path.
  ({ d, sender } = await start());
  await sender.request('text', { ...CHAT, text: '单条' });
  await sender.request('file', { ...CHAT, path: 'x', md5: 'y', size: 1 });
  assert.deepEqual(d.log.requests.map(request => [request.operation, 'hold' in request]), [['text', true], ['release', false], ['text', false], ['file', false]]);
  assert.deepEqual([d.log.workers, d.log.restores], [3, 3]);
  // Pausing gives the chat back before the next segment is refused.
  ({ d, sender } = await start());
  f.config.input.paused = true; f.write();
  await assert.rejects(sender.request('text', { ...CHAT, text: '二' }, more(3)), { message: 'API_HTTP_429' });
  assert.deepEqual([sender.busy, d.log.submits, d.log.restores], [false, ['一'], 1]);
  f.config.input.paused = false; f.write();
  // Nothing follows: the hold ends by itself.
  ({ d, sender } = await start());
  await sleep(120);
  assert.equal(d.log.restores, 0);
  await until(() => !sender.busy && d.log.restores === 1, 'the idle hold to end');
  assert.deepEqual(d.log.requests.map(request => request.operation), ['text', 'release']);
  // An explicit release only ends its own batch.
  ({ d, sender } = await start());
  await sender.release(batchOf(9).id);
  assert.equal(sender.busy, true);
  await sender.release(batchOf(3).id);
  assert.deepEqual([sender.busy, d.log.restores], [false, 1]);
  // Closing the sender lets a waiting worker restore instead of killing it.
  ({ d, sender } = await start());
  sender.close();
  await until(() => d.log.restores === 1);
});

// The whole chain: reply engine -> bridge adapter -> OneBot adapter -> sender -> worker double,
// with delivery decided by the fake database rows the worker double writes.
function chain(t, { on, reply = 'RESPOND: 第一句\n\n第二句\n\n第三句', quota = 100, holdMs = 5000 } = {}) {
  const f = fixture(t);
  f.config.wechat.whitelist.private.push('456'); f.write();
  const d = desktop(on), inputSender = new InputSender(f.root, { spawnImpl: d.spawnImpl, holdMs });
  const sessions = [{ username: 'wxid_ming', displayName: '小明', conversationId: 123 }, { username: 'wxid_hong', displayName: '小红', conversationId: 456 }];
  const fetchImpl = async url => {
    const target = new URL(url);
    if (target.pathname === '/api/v1/reader/status') return Response.json({ backend: 'weflow-cli-nt', ownWxid: 'wxid_self', accountDirectory: 'acct' });
    if (target.pathname === '/api/v1/sessions') return Response.json({ sessions });
    if (target.pathname === '/api/v1/contacts') return Response.json({ contacts: sessions.filter(item => item.displayName === target.searchParams.get('keyword')) });
    if (target.pathname === '/api/v1/messages') return Response.json({ messages: d.log.rows.filter(row => row.talker === target.searchParams.get('talker')) });
    return new Response('{}', { status: 404 });
  };
  const adapter = new HookOneBot({ directory: f.root, fetchImpl, inputSender, pollMs: 2, receiptTimeoutMs: 200 });
  const actions = [], bridge = new WechatOneBotAdapter();
  bridge.server.action = async (action, params) => {
    actions.push({ action, params });
    const result = await adapter.action({ action, params });
    if (result.status === 'ok') return result;
    throw Object.assign(Error(result.message), { code: result.message, data: result.data });
  };
  const buffer = new MessageBuffer(path.join(f.root, 'messages.json')), logs = [];
  const engine = new SocialEngine({ buffer, batchMs: 1, privateMinIntervalMs: 0, maxPerMinute: quota, maxPerTenMinutes: 1000, maxTextPartsFor: () => 0,
    deliveryRetry: { busyDelayMs: 5, busyTimeoutMs: 1000, maxBusyRetries: 2, receiptDelayMs: 5, maxReceiptChecks: 2 },
    stickerPolicyFor: () => ({ enabled: false }), decide: async () => reply, log: line => logs.push(line),
    releaseSend: (message, batchId) => bridge.releaseTextBatch({ batchId }),
    send: (message, text, options) => bridge.sendText({ kind: message.kind, target: message.conversation_id, text, deliveryId: options.deliveryId, batch: options.batch }) });
  t.after(() => { engine.stop(); inputSender.close(); });
  const key = 'wechat:private:123';
  const message = { platform: 'wechat', kind: 'private', conversation_id: '123', sender_id: '123', self_id: '99', message_id: 'incoming-1', text: '讲三句', timestamp: Date.now() / 1000 };
  const sends = () => actions.filter(item => item.action === 'send_private_msg');
  const idle = () => !engine.running.has(key) && !inputSender.busy;
  return { ...f, d, inputSender, adapter, actions, engine, buffer, logs, key, message, sends, idle };
}
const parts = ['第一句', '第二句', '第三句'];

test('a three-part reply brings WeChat forward once, searches once, sends three messages and restores once', async t => {
  const c = chain(t);
  c.engine.receive(c.message);
  await until(() => c.buffer.unread(c.key).length === 0 && c.idle(), 'the reply to finish');
  assert.deepEqual([c.d.log.activations, c.d.log.searches, c.d.log.submits, c.d.log.restores], [1, ['小明'], parts, 1]);
  // Every part is its own delivery with its own database receipt.
  const sent = c.sends().map(item => item.params);
  assert.equal(new Set(sent.map(params => params.wechatagent_delivery_id)).size, 3);
  assert.equal(new Set(sent.map(params => params.wechatagent_batch_id)).size, 1);
  assert.deepEqual(sent.map(params => params.wechatagent_batch_more), [true, true, false]);
  const records = sent.map(params => c.adapter.textDeliveries.get(c.adapter.textDeliveries.key('private', '123', params.wechatagent_delivery_id, params.message[0].data.text)));
  assert.deepEqual(records.map(record => [record.state, record.response.message_id]), [['confirmed', 1], ['confirmed', 2], ['confirmed', 3]]);
  assert.equal(c.buffer.recent(c.key).filter(row => row.outgoing && row.delivery_status === 'confirmed').length, 3);
  assert.equal(c.actions.some(item => item.action === 'release_text_batch'), false);
  assert.equal(c.adapter.status.confirmed_sends, 3);
});

test('a single-part reply keeps the single-send path', async t => {
  const c = chain(t, { reply: 'RESPOND: 只有一句' });
  c.engine.receive(c.message);
  await until(() => c.buffer.unread(c.key).length === 0 && c.idle());
  assert.equal('wechatagent_batch_id' in c.sends()[0].params, false);
  assert.deepEqual(texts(c.d.log).map(request => 'hold' in request), [false]);
  assert.deepEqual([c.d.log.activations, c.d.log.restores], [1, 1]);
});

test('a part that has to wait for the reply quota lets the foreground go first', async t => {
  const c = chain(t, { quota: 2 });
  c.engine.receive(c.message);
  await until(() => c.d.log.submits.length === 2 && c.engine.timers.has(c.key) && c.idle(), 'the reply to park');
  assert.deepEqual(c.sends().map(item => item.params.wechatagent_batch_more), [true, false]);
  assert.deepEqual([c.d.log.activations, c.d.log.restores, c.d.log.submits], [1, 1, parts.slice(0, 2)]);
  assert.equal(c.buffer.pendingReplies.get(c.key).parts[2].state, 'queued'); // sent later, in a new session
});

test('"停止分段" after the first part sends nothing more and releases the chat at once', async t => {
  let c;
  c = chain(t, { holdMs: 5000, on: { '第一句': { submitted: () => c.engine.receive({ ...c.message, message_id: 'stop-1', text: '停止分段' }) } } });
  c.engine.receive(c.message);
  await until(() => c.buffer.pendingReplies.size === 0 && c.idle(), 'the reply to stop');
  assert.deepEqual(c.d.log.submits.filter(text => parts.includes(text)), ['第一句']);
  assert.equal(c.actions.filter(item => item.action === 'release_text_batch').length, 1);
  assert.equal(c.d.log.restores, c.d.log.activations);
  assert.equal(c.buffer.recent(c.key).filter(row => row.outgoing && row.delivery_status === 'confirmed' && parts.includes(row.text)).length, 1);
});

test('when the user switches window after the first part, the remaining parts are never typed', async t => {
  const c = chain(t, { on: { '第二句': { fail: { code: 'INPUT_FOREGROUND_CHANGED' } } } });
  c.engine.receive(c.message);
  await until(() => c.sends().length === 2 && c.idle(), 'the second part to be refused');
  await sleep(60);
  assert.deepEqual([c.d.log.submits, c.d.log.activations, c.d.log.restores], [['第一句'], 1, 1]);
  assert(c.logs.some(line => line.includes('INPUT_FOREGROUND_CHANGED')));
  // The next pass over this reply reads the recorded refusal; it does not type again.
  c.engine.replay(c.key);
  await until(() => c.buffer.pendingReplies.size === 0 && c.idle(), 'the reply to retire');
  assert.deepEqual([c.d.log.submits, c.d.log.activations], [['第一句'], 1]);
  assert.equal(c.buffer.pendingReplies.size, 0);
  assert(c.buffer.contextNotices.get(c.key).text.includes('未发送部分已取消'));
});

test('a worker lost after the second submit: earlier parts are not sent again and the original receipts are reused', async t => {
  const c = chain(t, { on: { '第二句': { crash: true } } });
  c.engine.receive(c.message);
  await until(() => c.buffer.pendingReplies.size === 0 && c.idle(), 'the reply to retire');
  assert.deepEqual(c.d.log.submits, ['第一句', '第二句']);
  assert(c.buffer.contextNotices.get(c.key).text.includes('第 2 条发送未确认'));
  const [first, second] = c.sends().map(item => item.params);
  const record = params => c.adapter.textDeliveries.get(c.adapter.textDeliveries.key('private', '123', params.wechatagent_delivery_id, params.message[0].data.text));
  assert.deepEqual([record(first).state, record(second).state], ['confirmed', 'unconfirmed']);
  // Asking again with the same delivery IDs only reads the receipts: no key is pressed.
  const again = [];
  for (const params of [first, second]) again.push(await c.adapter.action({ action: 'send_private_msg', params }));
  assert.deepEqual(again.map(result => [result.status, result.data.message_id]), [['ok', 1], ['ok', 2]]);
  assert.equal(again[0].data.reused, true);
  assert.deepEqual(c.d.log.submits, ['第一句', '第二句']);
  assert.equal(c.d.log.activations, 1);
});

function captureLog(t) {
  const lines = [], original = console.log;
  console.log = (...args) => { lines.push(args.join(' ')); };
  t.after(() => { console.log = original; });
  return lines;
}

test('a queued recording is checked again when the queue reaches it and when the worker is about to press the key', async t => {
  const { root, config, write } = fixture(t, { voiceSend: true });
  config.input.voiceSend = true; write();
  const spawned = [];
  // A recording worker: asks once before the key, then reports what the host answered.
  const spawnImpl = () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.stderr.resume = () => {};
    const record = { answers: [] };
    spawned.push(record);
    child.stdin = { destroyed: false, on() {}, end() {},
      write(text) {
        const message = JSON.parse(text);
        if (message.operation === 'voice') return setImmediate(() => child.stdout.emit('data', Buffer.from(JSON.stringify({ ask: 'record' }) + '\n')));
        record.answers.push(message);
        setImmediate(() => {
          child.stdout.emit('data', Buffer.from(JSON.stringify(message.allowed ? { ok: true, data: { ret: 0, submitted: true } }
            : { ok: false, code: message.code, attempted: false })));
          child.emit('close', 0);
        });
      } };
    child.kill = () => setImmediate(() => child.emit('close', null));
    return child;
  };
  const sender = new InputSender(root, { spawnImpl });
  let state = '';
  const precheck = async () => state;
  const voice = () => sender.request('voice', { account: 'acct', kind: 'private', target: '123', name: '小明', wxid: 'wxid_ming', pcmBase64: 'AAAA', voicePurpose: 'reply', confirmRecording: true }, { precheck });
  assert.deepEqual(await voice(), { ret: 0, submitted: true });
  assert.deepEqual(spawned[0].answers, [{ allowed: true }]);
  // Revoked while waiting in the queue: refused before any worker starts.
  let release;
  const blocker = sender.request('health', {}, {}); void blocker.catch(() => {});
  state = 'INPUT_VOICE_NOT_AUTHORIZED';
  await assert.rejects(voice(), error => error.message === 'API_HTTP_409' && error.senderCode === 'INPUT_VOICE_NOT_AUTHORIZED');
  assert.equal(spawned.filter(item => item.answers.length).length, 1);
  // Revoked after the worker started but before the key: the worker is told no.
  state = '';
  const pending = voice();
  await new Promise(resolve => setTimeout(resolve, 0));
  state = 'INPUT_ACCOUNT_CHANGED';
  await assert.rejects(pending, error => error.message === 'API_HTTP_409' && error.senderCode === 'INPUT_ACCOUNT_CHANGED');
  assert.deepEqual(spawned.at(-1).answers, [{ allowed: false, code: 'INPUT_ACCOUNT_CHANGED' }]);
  void release;
});

test('a paste that read back differently is retried from scratch and the reply is completed', async t => {
  const lines = captureLog(t);
  const c = chain(t, { on: { '第二句': { fail: { code: 'INPUT_CONTENT_MISMATCH', retryable: true, detail: { mismatch: ['ansi', 'ansi'], expectedLength: 3 } } } } });
  c.engine.receive(c.message);
  await until(() => c.buffer.unread(c.key).length === 0 && c.buffer.pendingReplies.size === 0 && c.idle(), 'the reply to finish');
  assert.deepEqual(c.d.log.submits, parts);
  // The retry is the same delivery, in a new session: WeChat is brought forward and searched again.
  const second = c.sends().filter(item => item.params.message[0].data.text === '第二句');
  assert.equal(second.length, 2);
  assert.equal(second[0].params.wechatagent_delivery_id, second[1].params.wechatagent_delivery_id);
  assert.deepEqual([c.d.log.activations, c.d.log.searches], [2, ['小明', '小明']]);
  assert.equal(c.buffer.recent(c.key).filter(row => row.outgoing && row.delivery_status === 'confirmed').length, 3);
  // The adapter log says why, without the text.
  const logged = lines.filter(line => line.includes('[Input] text_not_submitted'));
  assert.equal(logged.length, 1);
  assert.match(logged[0], /code=INPUT_CONTENT_MISMATCH mismatch=ansi,ansi length=3 operation=[a-f0-9]{12}$/);
  assert(!logged[0].includes('第二句'));
});

test('text that could not be cleared from the input box is not pasted again and is reported', async t => {
  const lines = captureLog(t);
  const c = chain(t, { on: { '第二句': { fail: { code: 'INPUT_DISCARD_FAILED', detail: { after: 'INPUT_ACCOUNT_CHANGED' } } } } });
  c.engine.receive(c.message);
  await until(() => c.buffer.pendingReplies.size === 0 && c.idle(), 'the reply to retire');
  await sleep(40);
  assert.deepEqual(c.d.log.submits, ['第一句']);
  assert.equal(c.sends().filter(item => item.params.message[0].data.text === '第二句').length, 1);
  assert(lines.some(line => /code=INPUT_DISCARD_FAILED after=INPUT_ACCOUNT_CHANGED/.test(line)));
  assert(lines.some(line => line.includes('clear it by hand')));
  assert.equal(c.adapter.status.last_error, 'INPUT_DISCARD_FAILED');
});
