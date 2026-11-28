import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pcmWav, decodeVoice, encodeVoice, validateSilk, voicePcm } from './decode-wechat-voice.mjs';
import { execFileSync } from 'node:child_process';
import { HookOneBot } from './hook-onebot.mjs';
import { voiceEnvelope } from './voice-send.mjs';
import {PluginInstaller} from '../packages/plugin-api/installer.mjs';
import {configuration, packageFiles, scanPlugins, updatePlugin} from '../packages/plugin-api/catalog.mjs';
import {featurePlugins} from '../packages/plugin-api/catalog.mjs';
import {packZip} from '../packages/plugin-api/zip.mjs';
import {createSettingsActionRunner} from './plugin-settings-actions.mjs';
import {ReverseOneBotServer} from '../components/qq-bridge/src/onebot/reverse-ws-server.js';

const token = 'b'.repeat(64);
const account = 'wxid_fixture_1234';
const chat = 'fixture@chatroom';
const target = '123';
const wav = pcmWav(Buffer.alloc(3200));
const route = '/api/voice/send';
const row = (fields = {}) => ({
  localId: 2, localType: 34, isSend: 1, createTime: Math.floor(Date.now() / 1000),
  serverId: '900000000000000001', ...fields,
});

async function fixture(t, { capable = true, receiptTimeoutMs = 30000, loseResponse = false, desktop = false, privateChat = false, hookVoice = false, stream = false } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'WeChatAgent-voice-send-'));
  const config = {
    runtime: { sender: 'wechat-hook', weflowMode: 'nt' },
    ports: { adapter: 0 },
    account: {nicknames: ['Fixture']},
    hook: { baseUrl: 'http://127.0.0.1:30001', expectedVersion: '4.2.0.12' },
    wechat: { whitelist: { private: [], groups: [target] } },
  };
  const filehelperMode = desktop || privateChat;
  const backend = {
    account, readerOwnWxid: 'wxid_fixture', chat: filehelperMode ? 'filehelper' : chat, rows: [], submissions: [], textSubmissions: [], ret: 0, loseVoice: false, dropTextReceipt: false,
    capable, targetRows: new Map(),
    contentReceipt: null, receiptQueries: [], hookVoiceState: privateChat ? 'accepted' : 'queued', hookVoiceMapping: {}, hookVoiceTestOnly: false,
    // Foreground recording: what the worker answers, and what the reader's audio matcher finds.
    voice: null, recorded: { match: null, reason: 'none', candidates: 0 }, recordedQueries: [],
    // How WeChat's microphone is known: 'system' = both system defaults are CABLE Output (earlier setup);
    // 'physical' = defaults are a real microphone, so the route file written after a trial decides.
    systemRoute: 'system',
  };
  if (desktop) {
    config.runtime.sender = 'wechat-input';
    config.input = { wechatExecutable: path.join(directory, 'Weixin.exe'), voiceSend: true };
  }
  if (filehelperMode) config.wechat.whitelist = { private: [target, '124'], groups: [] };
  for (const folder of ['config', 'state/hook']) fs.mkdirSync(path.join(directory, folder), { recursive: true });
  fs.writeFileSync(path.join(directory, 'state/wechat-io-config.json'), JSON.stringify({
    reader_base_url: 'http://127.0.0.1:5031', reader_token: 'reader-token',
  }));
  fs.writeFileSync(path.join(directory, 'state/hook/native-token.txt'), 'a'.repeat(64));
  const tokenFile = path.join(directory, 'state/voice-send.token');
  fs.writeFileSync(tokenFile, token);
  const saveConfig = () => fs.writeFileSync(path.join(directory, 'config/wechatagent.json'), JSON.stringify(config));
  saveConfig();
  const fetchImpl = async (input, options) => {
    const url = new URL(input);
    const native = url.port === '30001';
    assert.equal(options.headers.Authorization, 'Bearer ' + (native ? 'a'.repeat(64) : 'reader-token'));
    if (url.pathname === '/api/v1/reader/status') {
      return Response.json({ backend: 'weflow-cli-nt', ownWxid: backend.readerOwnWxid, accountDirectory: backend.account });
    }
    if (url.pathname === '/api/v1/push/messages') {
      return new Response(new ReadableStream({
        start(controller) {
          backend.emitVoice = payload => controller.enqueue(Buffer.from('data: ' + JSON.stringify(payload) + '\n\n'));
          options.signal.addEventListener('abort', () => controller.close(), {once: true});
        },
      }), {headers: {'Content-Type': 'text/event-stream'}});
    }
    if (url.pathname.startsWith('/api/v1/voices/')) {
      backend.audioReads = (backend.audioReads ?? 0) + 1;
      return Response.json({id: url.pathname.split('/').at(-1), conversationKey: url.searchParams.get('conversationKey'),
        b64: wav.toString('base64'), sha256: crypto.createHash('sha256').update(wav).digest('hex'),
        mime: 'audio/wav', filename: 'voice.wav', durationSeconds: 0.1});
    }
    if (url.pathname === '/WeChatAgent/health') {
      return Response.json({
        backend: 'wechat-hook', integration: 'WeChatAgent-1', version: '4.2.0.12',
        profile: '4.2.0.12-stickers-v2', nativeTextSend: true, nativeStickerSend: true,
        nativeVoiceSend: backend.capable, databaseAccounts: [backend.account],
        ...(hookVoice ? {nativeVoiceProtocol: 'silk-receipt-v1', nativeVoiceTestOnly: backend.hookVoiceTestOnly} : {}),
      });
    }
    if (url.pathname === '/api/v1/sessions') return Response.json({ sessions: [
      { username: backend.chat, conversationId: target, displayName: filehelperMode ? '文件传输助手' : 'fixture' },
      ...(filehelperMode ? [{ username: 'wxid_other', conversationId: '124', displayName: '测试好友' }] : []),
      ...(desktop ? [{ username: 'wxid_b', conversationId: '126', displayName: '未授权好友' }] : []),
    ] });
    if (desktop && url.pathname === '/api/v1/contacts') {
      const people = [{ username: 'filehelper', displayName: '文件传输助手' }, { username: 'wxid_other', displayName: '测试好友' }, { username: 'wxid_b', displayName: '未授权好友' }];
      return Response.json({ contacts: people.filter(item => item.displayName.includes(url.searchParams.get('keyword') ?? '')) });
    }
    if (url.pathname === '/api/v1/messages') {
      const talker = url.searchParams.get('talker');
      if (talker === backend.chat) return Response.json({ messages: backend.rows });
      assert((privateChat || desktop) && ['wxid_other', 'wxid_b', chat].includes(talker));
      return Response.json({ messages: backend.targetRows.get(talker) ?? [] });
    }
    if (url.pathname === '/api/v1/recorded-voice-receipt') {
      backend.recordedQueries.push(url.searchParams);
      if (backend.recordedRefused) return Response.json({ success: false, error: 'Invalid voice receipt query' }, { status: 400 });
      return Response.json({ success: true, ...(typeof backend.recorded === 'function' ? backend.recorded(url.searchParams) : backend.recorded) });
    }
    if (url.pathname === '/api/v1/outgoing-voice-receipt') {
      backend.receiptQueries.push(url.searchParams);
      const match = backend.contentReceipt?.(url.searchParams) ?? null;
      return Response.json({ success: true, match });
    }
    assert.equal(options.headers['X-WeChatAgent-Account'], backend.account);
    if (url.pathname === '/SendTextMsg') {
      const body = JSON.parse(options.body);
      backend.textSubmissions.push(body);
      if (!backend.dropTextReceipt) {
        // The NT reader later shows the sent text with a server ID.
        const talker = body.wxidorgid, rows = talker === backend.chat ? backend.rows : backend.targetRows.get(talker) ?? [];
        rows.push({ localId: 100 + backend.textSubmissions.length, localType: 1, isSend: 1, createTime: Math.floor(Date.now() / 1000),
          serverId: '91000000000000000' + backend.textSubmissions.length, content: body.msg });
        if (talker !== backend.chat) backend.targetRows.set(talker, rows);
      }
      return Response.json({ ret: 0 });
    }
    if (url.pathname === '/SendVoiceMsg') {
      backend.submissions.push(JSON.parse(options.body));
      if (hookVoice) assert.equal(backend.submissions.at(-1).accountWxid, 'wxid_fixture');
      if (loseResponse || backend.loseVoice) throw new TypeError('fixture lost submit response');
      if (hookVoice) {
        const {operationId, wxidorgid} = backend.submissions.at(-1);
        return Response.json({ret: 0, operationId, target: wxidorgid, state: backend.hookVoiceState});
      }
      return Response.json({ ret: backend.ret, localId: 2 });
    }
    const receipt = backend.submissions.find(item => url.pathname === '/WeChatAgent/voice-deliveries/' + item.operationId);
    if (receipt) {
      if (hookVoice) return Response.json({
        ret: backend.hookVoiceState === 'rejected' ? 1 : 0,
        operationId: receipt.operationId, target: receipt.wxidorgid, state: backend.hookVoiceState,
        ...backend.hookVoiceMapping,
      });
      return Response.json({ operationId: receipt.operationId, localId: 2 });
    }
    assert.fail('Unexpected adapter route ' + url.pathname);
  };
  let adapter;
  const restart = async () => {
    if (adapter) await adapter.stop();
    const inputSender = desktop ? {
      async request(operation, payload, options) {
        if (operation === 'health') {
          backend.healthCalls = (backend.healthCalls ?? 0) + 1;
          // Mirrors input-worker.py voice_route(): the route file must name this client and account.
          let route = 'unverified';
          if (backend.systemRoute === 'system') route = 'system';
          else {
            try {
              const saved = JSON.parse(fs.readFileSync(path.join(directory, 'state/input/voice-route.json'), 'utf8'));
              if (saved.executable === path.join(directory, 'Weixin.exe') && saved.account === backend.account.toLowerCase()) route = saved.state;
            } catch {}
          }
          const ready = capable && ['system', 'verified'].includes(route);
          return {
            backend: 'wechat-input', integration: 'WeChatAgent-Input-1', ocr: false, hookLoaded: false,
            version: '4.2.0.12', databaseAccounts: [backend.account], ready: true, voiceSend: ready,
            ...(capable ? { voiceTrial: true, voiceRoute: route } : {}),
            ...(capable && !ready ? { voiceSendError: route === 'failed' ? 'VOICE_ROUTE_FAILED' : 'VOICE_ROUTE_UNVERIFIED' } : {}),
          };
        }
        assert.equal(operation, 'voice');
        // As the real sender: the queue reaches the request, then the grant is checked again.
        await backend.beforeDequeue?.();
        const problem = options?.precheck ? await options.precheck() : '';
        if (problem) throw Object.assign(new Error('API_HTTP_409'), { senderCode: problem });
        backend.submissions.push(payload);
        if (backend.voice) return backend.voice(payload);
        return { ret: 0, submitted: true };
      },
      close() {},
    } : undefined;
    adapter = new HookOneBot({ directory, fetchImpl, receiptTimeoutMs, inputSender });
    adapter.voiceSend.recordedWaitMs = 0; // one receipt check per call instead of waiting for it
    adapter.connectOneBot = async () => {};
    if (!stream) adapter.receiveSse = async () => {};
    await adapter.start();
  };
  t.after(async () => {
    if (adapter?.server?.listening) await adapter.stop();
    assert.equal(path.dirname(directory), os.tmpdir());
    fs.rmSync(directory, { recursive: true, force: true });
  });
  await restart();
  const call = async (url, { auth = token, body } = {}) => {
    const response = await fetch('http://127.0.0.1:' + adapter.server.address().port + url, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: 'Bearer ' + auth, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { http: response.status, body: await response.json() };
  };
  const submit = (overrides = {}, options) => call(route, { ...options, body: {
    deliveryId: 'fixture-id', conversationKey: 'wechat:' + (filehelperMode ? 'private:' : 'group:') + target,
    wavBase64: wav.toString('base64'), ...overrides,
  } });
  return { backend, config, saveConfig, restart, submit, call, directory, tokenFile,
    status: (id = 'fixture-id') => call(route + '/' + id), adapter: () => adapter };
}

test('the loopback voice route requires its own token, a whitelisted target and a capable backend', async t => {
  const f = await fixture(t, { capable: false });
  fs.unlinkSync(f.tokenFile);
  assert.deepEqual(await f.submit(), { http: 401, body: { error: 'VOICE_UNAUTHORIZED' } });
  fs.writeFileSync(f.tokenFile, token);
  assert.equal((await f.submit({}, { auth: 'a'.repeat(64) })).http, 401);
  assert.deepEqual(await f.submit({ conversationKey: 'wechat:group:456' }), {
    http: 403, body: { error: 'VOICE_CONVERSATION_NOT_ALLOWED' },
  });
  assert.deepEqual(await f.submit(), { http: 501, body: { error: 'VOICE_UNSUPPORTED' } });
  assert.equal(f.backend.submissions.length, 0);
});

test('only a unique outgoing type-34 row with a server receipt confirms a SILK delivery', async t => {
  const f = await fixture(t);
  assert.equal((await f.submit({ wavBase64: 'AAAA' })).body.error, 'VOICE_INVALID_WAV');
  assert.equal((await f.submit({ wavBase64: Buffer.alloc(2 * 1024 * 1024 + 1).toString('base64') })).http, 413);
  assert.equal((await f.submit()).http, 202);
  const [submission] = f.backend.submissions;
  assert.equal(submission.wxidorgid, chat);
  assert.equal(submission.durationMs, 100);
  assert.equal((await decodeVoice(Buffer.from(submission.silkBase64, 'base64'))).durationSeconds, 0.1);
  for (const rows of [[row({ localType: 49 })], [row({ isSend: 0 })], [row({ serverId: '0' })],
    [row({ localId: 3 })], [row(), row()]]) {
    f.backend.rows = rows;
    assert.equal((await f.status()).body.status, 'pending');
  }
  f.backend.rows = [row()];
  const confirmed = await f.status();
  assert.deepEqual(confirmed, { http: 200, body: {
    status: 'confirmed', deliveryId: 'fixture-id', durationMs: 100, messageId: '2', receipt: 'wechat-server-id',
  } });
  assert.deepEqual(await f.submit(), confirmed);
  const different = Buffer.from(wav);
  different[44] = 1;
  assert.equal((await f.submit({ wavBase64: different.toString('base64') })).body.error, 'VOICE_DELIVERY_ID_CONFLICT');
  assert.equal(f.backend.submissions.length, 1);
});

test('a delivery belonging to a removed transport cannot be replayed through Hook', async t => {
  const f = await fixture(t);
  await f.submit();
  const file = f.adapter().voiceSend.file('fixture-id');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  saved.transport = 'helper';
  fs.writeFileSync(file, JSON.stringify(saved));
  await f.restart();
  assert.deepEqual(await f.status(), {http: 409, body: {error: 'VOICE_BACKEND_CHANGED'}});
  assert.deepEqual(await f.submit(), {http: 409, body: {error: 'VOICE_BACKEND_CHANGED'}});
  assert.equal(f.backend.submissions.length, 1);
  assert.equal(f.backend.receiptQueries.length, 0);
});

test('a lost submission response survives restart and recovers a late receipt without resending', async t => {
  const f = await fixture(t, { loseResponse: true, receiptTimeoutMs: 0 });
  assert.equal((await f.submit()).body.status, 'unconfirmed');
  await f.restart();
  assert.equal((await f.submit()).body.status, 'unconfirmed');
  f.backend.rows = [row()];
  assert.equal((await f.status()).body.status, 'confirmed');
  assert.equal(f.backend.submissions.length, 1);
});

test('the 4.2 Hook accepts a suffixed reader account and recovers its SILK receipt', async t => {
  const f = await fixture(t, {hookVoice: true, loseResponse: true});
  f.backend.readerOwnWxid = account;
  f.backend.rows = [row({localId: 1, serverId: '900000000000000000'})];
  assert.equal((await f.submit()).body.status, 'pending');
  assert.equal(f.backend.submissions[0].accountWxid, 'wxid_fixture');
  await f.restart();
  assert.equal((await f.status()).body.submitted, undefined);
  assert.equal(f.backend.receiptQueries.length, 0);
  f.backend.hookVoiceState = 'accepted';
  f.backend.hookVoiceMapping = {target: 'other@chatroom'};
  assert.equal((await f.status()).body.submitted, undefined);
  assert.equal(f.backend.receiptQueries.length, 0);
  f.backend.hookVoiceMapping = {};
  const silk = Buffer.from(f.backend.submissions[0].silkBase64, 'base64');
  const {start, end} = validateSilk(silk);
  f.backend.contentReceipt = query => {
    assert.equal(query.get('talker'), chat);
    assert.equal(query.get('account'), account);
    assert.equal(query.get('baseline'), '1');
    assert.equal(query.get('digest'), crypto.createHash('sha256').update(silk.subarray(start, end)).digest('hex'));
    return row({createTime: Number(query.get('after'))});
  };
  assert.deepEqual((await f.status()).body, {
    deliveryId: 'fixture-id', durationMs: 100, status: 'confirmed', messageId: '2',
    serverMessageId: '900000000000000001', receipt: 'wechat-server-id', receiptSource: 'silk-sha256',
  });
  assert.equal((await f.submit()).body.status, 'confirmed');
  assert.equal(f.backend.submissions.length, 1);
});

test('the 4.2 Hook never resubmits an operation after queue rejection', async t => {
  const f = await fixture(t, {hookVoice: true});
  assert.equal((await f.submit()).body.status, 'pending');
  f.backend.hookVoiceState = 'uncertain';
  assert.equal((await f.status()).body.status, 'pending');
  f.backend.hookVoiceState = 'rejected';
  assert.equal((await f.status()).body.status, 'rejected');
  assert.equal((await f.submit()).body.status, 'rejected');
  assert.equal(f.backend.receiptQueries.length, 0);
  assert.equal(f.backend.submissions.length, 1);
});

test('the opt-in 4.2 voice candidate rejects other chats before submission', async t => {
  const f = await fixture(t, {hookVoice: true});
  f.backend.hookVoiceTestOnly = true;
  assert.deepEqual(await f.submit(), {http: 403, body: {error: 'VOICE_HOOK_TARGET_NOT_ALLOWED'}});
  assert.equal(f.backend.submissions.length, 0);
});

test('an existing type-34 row and changes to authorization cannot confirm a delivery', async t => {
  const f = await fixture(t);
  f.backend.rows = [row()];
  await f.submit();
  assert.equal((await f.status()).body.status, 'pending');
  f.backend.account = 'wxid_other_1234';
  assert.equal((await f.status()).body.error, 'VOICE_ACCOUNT_OR_TARGET_CHANGED');
  f.backend.account = account;
  f.backend.chat = 'different@chatroom';
  assert.equal((await f.status()).body.error, 'VOICE_ACCOUNT_OR_TARGET_CHANGED');
  f.config.wechat.whitelist.groups = [];
  f.saveConfig();
  assert.equal((await f.status()).body.error, 'VOICE_CONVERSATION_NOT_ALLOWED');
  assert.equal(f.backend.submissions.length, 1);
});

test('a definite backend rejection persists and is never resubmitted', async t => {
  const f = await fixture(t);
  f.backend.ret = 7;
  assert.equal((await f.submit()).body.status, 'rejected');
  await f.restart();
  assert.equal((await f.submit()).body.status, 'rejected');
  assert.equal(f.backend.submissions.length, 1);
});

// A clip with a changing level, like speech: one second per entry of the pattern.
const speech = (seconds = 3) => {
  const pcm = Buffer.alloc(seconds * 32000);
  for (let index = 0; index < pcm.length / 2; index++) {
    const frame = Math.floor(index / 1600), level = [9000, 300, 6000, 1200, 12000, 80, 4000, 2500][frame % 8];
    pcm.writeInt16LE(Math.round(level * Math.sin(index / 5)), index * 2);
  }
  return pcmWav(pcm);
};
const recordedMatch = (fields = {}) => ({ reason: 'matched', candidates: 1, match: {
  localId: 5, serverId: '900000000000000005', createTime: Math.floor(Date.now() / 1000), score: 0.93, coverage: 1, durationMs: 3900, ...fields } });
const recordedAt = () => ({ recordStartedAt: Date.now() - 4000, recordEndedAt: Date.now() - 100 });
// The per-turn question reuses the sender's last check; after changing the state, start from a fresh one.
const freshCapability = (voiceSend, chat) => { voiceSend.adapter.nativeCache = null; return voiceSend.capability('private', chat); };

test('a clip too short to compare stays unconfirmed even when a voice row appears at the same time', async t => {
  const f = await fixture(t, { desktop: true, receiptTimeoutMs: 0 });
  assert.deepEqual(await f.submit({ conversationKey: 'wechat:private:124' }), {
    http: 403, body: { error: 'VOICE_FILEHELPER_ONLY' },
  });
  const first = (await f.submit()).body;
  assert.deepEqual([first.status, first.submitState, first.receiptNote], ['unconfirmed', 'submitted', 'VOICE_RECEIPT_TOO_SHORT']);
  const [submission] = f.backend.submissions;
  assert.equal(submission.wxid, 'filehelper');
  assert.deepEqual(Buffer.from(submission.pcmBase64, 'base64'), wav.subarray(44));
  await f.restart();
  f.backend.rows = [row()];
  assert.equal((await f.submit()).body.status, 'unconfirmed');
  assert.equal(f.backend.submissions.length, 1);
  assert.equal(f.backend.recordedQueries.length, 0);
});

test('a foreground recording is confirmed only by its own audio receipt, and a hand-sent voice does not count', async t => {
  const f = await fixture(t, { desktop: true });
  const clip = speech(3), times = recordedAt();
  f.backend.rows = [row({ localId: 1, serverId: '900000000000000009', createTime: 1 })];
  f.backend.voice = () => ({ ret: 0, submitted: true, receiptRequired: true, ...times });
  const first = await f.submit({ wavBase64: clip.toString('base64') });
  assert.deepEqual([first.http, first.body.status, first.body.submitState, first.body.receiptNote], [202, 'pending', 'submitted', 'VOICE_RECEIPT_NOT_FOUND']);
  // What was saved before the key went down, and what the reader is asked.
  const job = f.adapter().voiceSend.load('fixture-id');
  assert.deepEqual([job.desktopState, job.baseline, job.baselineServerIds, job.readerAccount, job.recordStartedAt, job.recordEndedAt],
    ['submitted', ['1'], ['900000000000000009'], 'wxid_fixture', times.recordStartedAt, times.recordEndedAt]);
  const query = f.backend.recordedQueries.at(-1);
  assert.deepEqual([query.get('talker'), query.get('account'), query.get('baseline')], ['filehelper', 'wxid_fixture', '1']);
  assert.deepEqual(Buffer.from(query.get('envelope'), 'base64url'), voiceEnvelope(clip.subarray(44)));
  assert.equal(Buffer.from(query.get('envelope'), 'base64url').length, 60); // 3 s, one value per 50 ms
  assert(Number(query.get('after')) <= Math.floor(times.recordStartedAt / 1000) && Number(query.get('before')) > Math.floor(times.recordEndedAt / 1000));
  // A voice message the user sent by hand in the same seconds: a new type-34 row, other audio.
  f.backend.rows.push(row({ localId: 4 }));
  f.backend.recorded = { match: null, reason: 'mismatch', candidates: 1 };
  assert.deepEqual([(await f.status()).body.status, (await f.status()).body.receiptNote], ['pending', 'VOICE_RECEIPT_OTHER_VOICE']);
  // Two clips that both sound like it, a clip without a server ID yet, an old local ID, an old server ID: still nothing.
  for (const recorded of [{ match: null, reason: 'ambiguous', candidates: 2 }, { match: null, reason: 'no-server-id', candidates: 1 },
    recordedMatch({ localId: 1 }), recordedMatch({ serverId: '900000000000000009' }), recordedMatch({ serverId: '0' }), recordedMatch({ createTime: 5 })]) {
    f.backend.recorded = recorded;
    assert.equal((await f.status()).body.status, 'pending');
  }
  // The late receipt of the recording itself.
  f.backend.recorded = recordedMatch();
  assert.deepEqual((await f.status()).body, { deliveryId: 'fixture-id', durationMs: 3000, status: 'confirmed', messageId: '5',
    receipt: 'wechat-server-id', serverMessageId: '900000000000000005', receiptSource: 'recorded-audio' });
  const queries = f.backend.recordedQueries.length;
  await f.restart();
  f.backend.recorded = { match: null, reason: 'none', candidates: 0 };
  assert.equal((await f.submit({ wavBase64: clip.toString('base64') })).body.status, 'confirmed');
  assert.equal((await f.submit()).body.error, 'VOICE_DELIVERY_ID_CONFLICT');
  assert.deepEqual([f.backend.submissions.length, f.backend.recordedQueries.length], [1, queries]);
  // The same message cannot confirm a second delivery.
  f.backend.recorded = recordedMatch();
  const second = (await f.submit({ deliveryId: 'second-id', wavBase64: clip.toString('base64') })).body;
  assert.deepEqual([second.status, second.receiptNote], ['pending', 'VOICE_RECEIPT_CLAIMED']);
});

test('an interrupted recording is unknown: only its receipt is checked, a half clip is reported, nothing is recorded twice', async t => {
  const f = await fixture(t, { desktop: true });
  const clip = speech(4), times = recordedAt();
  f.backend.voice = () => { throw Object.assign(new Error('INPUT_SEND_UNCONFIRMED'), { senderCode: 'INPUT_FOREGROUND_CHANGED', detail: { phase: 'recording', ...times } }); };
  const first = (await f.submit({ wavBase64: clip.toString('base64') })).body;
  assert.deepEqual([first.status, first.submitState, first.interruption, first.submitted], ['pending', 'unknown', 'INPUT_FOREGROUND_CHANGED', undefined]);
  assert.deepEqual([f.adapter().voiceSend.load('fixture-id').desktopState, f.adapter().voiceSend.load('fixture-id').recordStartedAt], ['unknown', times.recordStartedAt]);
  await f.restart();
  f.backend.voice = () => assert.fail('an interrupted recording must not be recorded again');
  assert.equal((await f.submit({ wavBase64: clip.toString('base64') })).body.status, 'pending');
  // Releasing the key sent the first part of the clip.
  f.backend.recorded = recordedMatch({ coverage: 0.45, durationMs: 1900 });
  const half = (await f.status()).body;
  assert.deepEqual([half.status, half.truncated, half.receiptNote, half.messageId, half.submitState],
    ['unconfirmed', true, 'VOICE_RECEIPT_TRUNCATED', '5', 'unknown']);
  f.backend.recorded = recordedMatch({ localId: 6 });
  assert.equal((await f.status()).body.messageId, '5');
  assert.equal(f.backend.submissions.length, 1);

  // A worker that vanished mid-recording leaves no timing; the search window starts at the persisted start.
  const lost = await fixture(t, { desktop: true });
  lost.backend.voice = () => { throw new Error('INPUT_SEND_UNCONFIRMED'); };
  const unknown = (await lost.submit({ wavBase64: clip.toString('base64') })).body;
  assert.deepEqual([unknown.status, unknown.submitState, unknown.interruption], ['pending', 'unknown', undefined]);
  const saved = lost.adapter().voiceSend.load('fixture-id'), query = lost.backend.recordedQueries.at(-1);
  assert(Number(query.get('after')) <= Math.floor(saved.startedAt / 1000) && Number(query.get('before')) - Number(query.get('after')) <= 240);
  lost.backend.recorded = recordedMatch();
  assert.equal((await lost.status()).body.status, 'confirmed');
});

test('the receipt query is padded, and a query the reader refuses is reported instead of waiting silently', async t => {
  const f = await fixture(t, { desktop: true });
  f.backend.voice = () => ({ ret: 0, submitted: true, ...recordedAt() });
  // 5.9 s: 118 contour values, whose base64url has no natural padding.
  const clip = pcmWav(speech(6).subarray(44, 44 + 118 * 1600)).toString('base64');
  f.backend.recordedRefused = true;
  const refused = (await f.submit({ wavBase64: clip })).body;
  assert.deepEqual([refused.status, refused.submitState, refused.receiptNote], ['pending', 'submitted', 'VOICE_RECEIPT_QUERY_REJECTED']);
  const sent = f.backend.recordedQueries.at(-1).get('envelope');
  assert.equal(sent.length % 4, 0);
  assert.equal(Buffer.from(sent, 'base64url').length, 118);
  // Once the reader answers, the same delivery confirms from its original receipt.
  f.backend.recordedRefused = false;
  f.backend.recorded = recordedMatch();
  assert.equal((await f.status()).body.status, 'confirmed');
  assert.equal(f.backend.submissions.length, 1);
});

test('a refusal before the record key is a definite rejection; a late receipt still confirms after the deadline', async t => {
  const f = await fixture(t, { desktop: true });
  const clip = speech(2);
  f.backend.voice = () => { throw Object.assign(new Error('API_HTTP_429'), { senderCode: 'INPUT_USER_ACTIVE' }); };
  assert.deepEqual((await f.submit({ wavBase64: clip.toString('base64') })).body,
    { deliveryId: 'fixture-id', durationMs: 2000, status: 'rejected', error: 'VOICE_NATIVE_REJECTED', reason: 'INPUT_USER_ACTIVE' });
  f.backend.voice = null;
  assert.equal((await f.submit({ wavBase64: clip.toString('base64') })).body.status, 'rejected');
  assert.deepEqual([f.backend.submissions.length, f.backend.recordedQueries.length], [1, 0]);

  const late = await fixture(t, { desktop: true, receiptTimeoutMs: 0 });
  late.backend.voice = () => ({ ret: 0, submitted: true, ...recordedAt() });
  assert.equal((await late.submit({ wavBase64: clip.toString('base64') })).body.status, 'unconfirmed');
  late.backend.recorded = recordedMatch();
  assert.equal((await late.status()).body.status, 'confirmed');
  assert.equal(late.backend.submissions.length, 1);
});

test('WeChat records from the cable only once a trial proves it: until then only a trial may record', async t => {
  const f = await fixture(t, { desktop: true });
  f.backend.systemRoute = 'physical'; // the physical microphone stays the system default
  const clip = speech(3).toString('base64'), trial = n => 'trial-' + String(n).repeat(32);
  const routeFile = path.join(f.directory, 'state/input/voice-route.json');
  const voiceSend = f.adapter().voiceSend;
  voiceSend.synthesis = { candidates: () => [{}], selected: () => ({}), close: async () => {}, generate: async () => ({ wav: speech(3), allowed: () => true }) };
  // Not ready: the model is not offered voice, a reply or an API send does not record.
  assert.equal((await freshCapability(voiceSend, target)).voice, false);
  assert.deepEqual(await f.submit({ wavBase64: clip }), { http: 409, body: { error: 'VOICE_ROUTE_UNVERIFIED' } });
  const reply = await voiceSend.speakReply({ kind: 'private', target, text: '你好', deliveryId: 'a'.repeat(64) });
  assert.deepEqual([reply.status, reply.fallback, reply.error], ['rejected', true, 'VOICE_ROUTE_UNVERIFIED']);
  assert.equal(f.backend.submissions.length, 0);
  assert.equal(f.adapter().status.foreground_voice_route, 'unverified');
  assert.equal(f.adapter().status.foreground_voice_trial, true);

  // A trial records; its matched receipt proves the route for this client and account.
  f.backend.voice = () => ({ ret: 0, submitted: true, ...recordedAt() });
  f.backend.recorded = recordedMatch();
  const proven = (await f.submit({ deliveryId: trial(1), wavBase64: clip })).body;
  assert.deepEqual([proven.status, proven.receiptSource], ['confirmed', 'recorded-audio']);
  const saved = JSON.parse(fs.readFileSync(routeFile, 'utf8'));
  assert.deepEqual({ ...saved, at: typeof saved.at }, { version: 1, executable: path.join(f.directory, 'Weixin.exe'), account: account.toLowerCase(),
    state: 'verified', systemRoute: 'physical', at: 'number', deliveryId: trial(1) });
  assert.equal((await freshCapability(voiceSend, target)).voice, true);
  assert.equal(f.adapter().status.foreground_voice_route, 'verified');
  f.backend.recorded = recordedMatch({ localId: 6, serverId: '900000000000000006' });
  assert.equal((await f.submit({ wavBase64: clip })).body.status, 'confirmed'); // an ordinary delivery may record now
  assert.equal(f.backend.submissions.length, 2);
});

test('a trial that does not match marks the route failed, is never recorded again, and a later trial can prove it', async t => {
  const f = await fixture(t, { desktop: true, receiptTimeoutMs: 0 });
  f.backend.systemRoute = 'physical';
  const clip = speech(3).toString('base64'), trial = n => 'trial-' + String(n).repeat(32);
  const routeFile = path.join(f.directory, 'state/input/voice-route.json');
  f.backend.voice = () => ({ ret: 0, submitted: true, ...recordedAt() });
  // WeChat recorded the physical microphone: a new voice message with other audio.
  f.backend.rows = [row({ localId: 4 })];
  f.backend.recorded = { match: null, reason: 'mismatch', candidates: 1 };
  const first = (await f.submit({ deliveryId: trial(1), wavBase64: clip })).body;
  assert.deepEqual([first.status, first.receiptNote], ['unconfirmed', 'VOICE_RECEIPT_OTHER_VOICE']);
  assert.deepEqual(JSON.parse(fs.readFileSync(routeFile, 'utf8')).state, 'failed');
  assert.equal(JSON.parse(fs.readFileSync(routeFile, 'utf8')).reason, 'VOICE_RECEIPT_OTHER_VOICE');
  // Asking again, or after a restart, only reads the original receipt.
  for (let index = 0; index < 2; index++) assert.equal((await f.status(trial(1))).body.status, 'unconfirmed');
  await f.restart();
  f.backend.voice = () => assert.fail('a failed trial is never recorded again');
  assert.equal((await f.submit({ deliveryId: trial(1), wavBase64: clip })).body.status, 'unconfirmed');
  assert.equal(f.backend.submissions.length, 1);
  assert.equal(f.adapter().status.foreground_voice_route, 'failed');
  assert.equal((await freshCapability(f.adapter().voiceSend, target)).voice, false);
  // An interrupted trial says nothing about the route.
  f.backend.voice = () => { throw Object.assign(new Error('INPUT_SEND_UNCONFIRMED'), { senderCode: 'INPUT_FOREGROUND_CHANGED', detail: recordedAt() }); };
  f.backend.recorded = { match: null, reason: 'none', candidates: 0 };
  assert.equal((await f.submit({ deliveryId: trial(2), wavBase64: clip })).body.submitState, 'unknown');
  assert.equal(JSON.parse(fs.readFileSync(routeFile, 'utf8')).deliveryId, trial(1));
  // After WeChat's input is changed to CABLE Output, a new trial proves it.
  f.backend.voice = () => ({ ret: 0, submitted: true, ...recordedAt() });
  f.backend.recorded = recordedMatch({ localId: 7, serverId: '900000000000000007' });
  assert.equal((await f.submit({ deliveryId: trial(3), wavBase64: clip })).body.status, 'confirmed');
  assert.equal(JSON.parse(fs.readFileSync(routeFile, 'utf8')).state, 'verified');
  assert.equal(f.backend.submissions.length, 3);
});

test('a chat in input.voiceTestTargets accepts a trial only; replies and API sends stay with the file transfer helper', async t => {
  const f = await fixture(t, { desktop: true });
  const clip = speech(3).toString('base64'), trial = n => 'trial-' + String(n).repeat(32), friend = 'wechat:private:124';
  const voiceSend = f.adapter().voiceSend;
  voiceSend.synthesis = { candidates: () => [{}], selected: () => ({}), close: async () => {}, generate: async () => ({ wav: speech(3), allowed: () => true }) };
  f.backend.voice = () => ({ ret: 0, submitted: true, ...recordedAt() });
  // Not listed yet: even a trial is refused before the desktop.
  assert.deepEqual(await f.submit({ conversationKey: friend, deliveryId: trial(1), wavBase64: clip }), { http: 403, body: { error: 'VOICE_FILEHELPER_ONLY' } });
  f.config.input.voiceTestTargets = ['124']; f.saveConfig();
  // Listed: an ordinary delivery, a model reply and the model's voice option are still refused.
  assert.deepEqual(await f.submit({ conversationKey: friend, wavBase64: clip }), { http: 403, body: { error: 'VOICE_FILEHELPER_ONLY' } });
  const reply = await voiceSend.speakReply({ kind: 'private', target: '124', text: '你好', deliveryId: 'b'.repeat(64) });
  assert.deepEqual([reply.status, reply.fallback, reply.error], ['rejected', true, 'VOICE_FILEHELPER_ONLY']);
  assert.equal((await freshCapability(voiceSend, '124')).voice, false);
  assert.equal(f.backend.submissions.length, 0);
  // A trial records in that chat, marked as a trial for the worker.
  f.backend.recorded = recordedMatch();
  const sent = (await f.submit({ conversationKey: friend, deliveryId: trial(2), wavBase64: clip })).body;
  assert.equal(sent.status, 'confirmed', JSON.stringify(sent));
  assert.deepEqual([f.backend.submissions.length, f.backend.submissions[0].wxid, f.backend.submissions[0].name, f.backend.submissions[0].voicePurpose, f.backend.submissions[0].target],
    [1, 'wxid_other', '测试好友', 'trial', '124']);
  assert.equal(f.backend.recordedQueries.at(-1).get('talker'), 'wxid_other');
  // The file transfer helper takes the same trial.
  f.backend.recorded = recordedMatch({ localId: 8, serverId: '900000000000000008' });
  await f.submit({ deliveryId: trial(3), wavBase64: clip });
  assert.deepEqual([f.backend.submissions[1].wxid, f.backend.submissions[1].voicePurpose], ['filehelper', 'trial']);
});

// A plugin package with just a manifest and one action, installed and granted like a real one.
function installVoicePlugin(root, id, permissions, action) {
  const installer = new PluginInstaller(root);
  const code = `export function setup(api){api.registerAction({id:${JSON.stringify(action)},description:'fixture',parameters:{type:'object',properties:{},additionalProperties:true},execute:()=>({ok:true})});}`;
  const zip = packZip([{ name: 'plugin.json', data: JSON.stringify({ id, name: id, description: 'fixture', version: '1.0.0', host: 'wechatagent', apiVersion: 2, permissions }) }, { name: 'index.mjs', data: code }]);
  installer.install(installer.inspect({ name: id + '.zip', zip: zip.toString('base64') }));
  installer.dispose();
}
const grantPlugin = (root, id, permissions, chats, enabled = true) =>
  updatePlugin(root, id, { revision: configuration(root).revision, enabled, permissions, chats, settings: {} });

test('voice replies follow the speech-recognition grant: authorized friends may get voice, others never', async t => {
  const f = await fixture(t, { desktop: true });
  const A = 'wechat:private:124', B = 'wechat:private:126', id = n => String(n).repeat(64);
  f.config.wechat.whitelist.private = [target, '124', '126']; f.saveConfig();
  installVoicePlugin(f.directory, 'asr-fixture', ['audio_read'], 'transcribe');
  installVoicePlugin(f.directory, 'tts-fixture', ['audio_synthesize'], 'synthesize');
  const voiceSend = f.adapter().voiceSend;
  voiceSend.synthesis.generate = async () => ({ wav: speech(3), allowed: () => true }); // the real grant check stays
  f.backend.voice = () => ({ ret: 0, submitted: true, ...recordedAt() });
  const reply = (chat, n, text = '你好') => voiceSend.speakReply({ kind: 'private', target: chat, text, deliveryId: id(n) });
  const able = async chat => (await freshCapability(voiceSend, chat)).voice;
  const realtime = async chat => (await f.adapter().realtime.capability('private', chat)).voice;

  // Only the synthesis plugin: no voice for A (no recognition grant), no recording.
  grantPlugin(f.directory, 'tts-fixture', ['audio_synthesize'], [A, B]);
  assert.deepEqual([await able('124'), await realtime('124')], [false, false]);
  assert.deepEqual([(await reply('124', 1)).error, f.backend.submissions.length], ['VOICE_FILEHELPER_ONLY', 0]);
  // Only the recognition plugin (synthesis off): no voice either.
  grantPlugin(f.directory, 'tts-fixture', ['audio_synthesize'], [A, B], false);
  grantPlugin(f.directory, 'asr-fixture', ['audio_read'], [A]);
  assert.deepEqual(featurePlugins(f.directory, 'voice-input-v1', A).map(item => item.id), ['asr-fixture']);
  assert.equal(await able('124'), false);
  const noTts = await reply('124', 2);
  assert.deepEqual([noTts.status, noTts.error, noTts.fallback, f.backend.submissions.length], ['rejected', 'VOICE_TTS_PLUGIN_DISABLED', true, 0]);

  // Both, for A only, and no voiceTestTargets: A may get voice, B may not.
  grantPlugin(f.directory, 'tts-fixture', ['audio_synthesize'], [A, B]);
  assert.equal(f.config.input.voiceTestTargets, undefined);
  assert.deepEqual([await able('124'), await realtime('124'), await able('126'), await realtime('126')], [true, true, false, false]);
  f.backend.recorded = recordedMatch();
  const sent = await reply('124', 3);
  assert.deepEqual([sent.status, sent.messageId, sent.receiptSource, sent.fallback], ['confirmed', '5', 'recorded-audio', false]);
  assert.deepEqual([f.backend.submissions.length, f.backend.submissions[0].wxid, f.backend.submissions[0].voicePurpose, f.backend.submissions[0].confirmRecording],
    [1, 'wxid_other', 'reply', true]);
  assert.equal(f.backend.recordedQueries.at(-1).get('talker'), 'wxid_other');
  // The same reply again only reads its own receipt.
  assert.equal((await reply('124', 3)).status, 'confirmed');
  const unauthorized = await reply('126', 4);
  assert.deepEqual([unauthorized.error, unauthorized.fallback], ['VOICE_FILEHELPER_ONLY', true]);
  assert.equal(f.backend.submissions.length, 1);
  // A's grant covers model replies only: an ordinary API send or a trial still goes nowhere but the file transfer helper.
  assert.deepEqual(await f.submit({ conversationKey: A, wavBase64: speech(3).toString('base64') }), { http: 403, body: { error: 'VOICE_FILEHELPER_ONLY' } });
  assert.deepEqual(await f.submit({ conversationKey: A, deliveryId: 'trial-' + '9'.repeat(32), wavBase64: speech(3).toString('base64') }), { http: 403, body: { error: 'VOICE_FILEHELPER_ONLY' } });

  // Revoked while the reply waited in the desktop queue: not recorded, so text may replace it once.
  f.backend.beforeDequeue = () => { grantPlugin(f.directory, 'asr-fixture', ['audio_read'], []); f.backend.beforeDequeue = null; };
  const revoked = await reply('124', 5);
  assert.deepEqual([revoked.status, revoked.reason, revoked.fallback], ['rejected', 'INPUT_VOICE_NOT_AUTHORIZED', true]);
  assert.equal(f.backend.submissions.length, 1);
  assert.equal(await able('124'), false);
  // Recognition plugin disabled: same as revoked.
  grantPlugin(f.directory, 'asr-fixture', ['audio_read'], [A], false);
  assert.deepEqual([await able('124'), (await reply('124', 6)).error], [false, 'VOICE_FILEHELPER_ONLY']);
  // The reader switched accounts while the reply was queued.
  grantPlugin(f.directory, 'asr-fixture', ['audio_read'], [A]);
  f.backend.beforeDequeue = () => { f.backend.account = 'wxid_someone_else'; f.backend.beforeDequeue = null; };
  const switched = await reply('124', 7);
  assert.deepEqual([switched.status, switched.reason, switched.fallback], ['rejected', 'INPUT_ACCOUNT_CHANGED', true]);
  assert.equal(f.backend.submissions.length, 1);
});

test('the per-turn voice question uses the last sender check, gives its reason and is logged', async t => {
  const f = await fixture(t, { desktop: true });
  const A = 'wechat:private:124';
  f.config.wechat.whitelist.private = [target, '124', '126']; f.saveConfig();
  installVoicePlugin(f.directory, 'asr-fixture', ['audio_read'], 'transcribe');
  installVoicePlugin(f.directory, 'tts-fixture', ['audio_synthesize'], 'synthesize');
  grantPlugin(f.directory, 'tts-fixture', ['audio_synthesize'], [A]);
  grantPlugin(f.directory, 'asr-fixture', ['audio_read'], [A]);
  const adapter = f.adapter(), lines = [], original = console.log;
  console.log = (...args) => lines.push(args.join(' '));
  t.after(() => { console.log = original; });
  const ask = async chat => (await adapter.action({ action: 'get_voice_capability', params: { kind: 'private', target: chat } })).data;
  // No new desktop check per question: the one from startup is reused.
  const before = f.backend.healthCalls;
  assert.deepEqual(await ask('124'), { voice: true });
  assert.deepEqual(await ask('124'), { voice: true });
  assert.equal(f.backend.healthCalls, before);
  // A "no" says why.
  assert.deepEqual(await ask('126'), { voice: false, reason: 'INPUT_VOICE_NOT_AUTHORIZED' });
  grantPlugin(f.directory, 'tts-fixture', ['audio_synthesize'], [A], false);
  assert.deepEqual(await ask('124'), { voice: false, reason: 'VOICE_TTS_PLUGIN_DISABLED' });
  grantPlugin(f.directory, 'tts-fixture', ['audio_synthesize'], [A]);
  // Each answer is one log line, without message content.
  const logged = lines.filter(line => line.includes('[Voice] capability'));
  assert.equal(logged.length, 4);
  assert.match(logged[0], /\[Voice\] capability wechat:private:124 voice=yes ms=\d+$/);
  assert.match(logged[2], /wechat:private:126 voice=no reason=INPUT_VOICE_NOT_AUTHORIZED ms=\d+$/);
  // An old check is refreshed once; a route that is no longer proven is reported as such.
  f.backend.systemRoute = 'physical';
  adapter.nativeCache.at -= 60000;
  assert.deepEqual(await ask('124'), { voice: false, reason: 'VOICE_ROUTE_UNVERIFIED' });
  assert.equal(f.backend.healthCalls, before + 1);
  // A failed sender check leaves no stale "yes" behind.
  f.backend.systemRoute = 'system';
  adapter.nativeCache = null;
  const failing = adapter.inputSender.request;
  adapter.inputSender.request = async () => { throw Object.assign(new Error('INPUT_WECHAT_NOT_RUNNING'), { code: 'INPUT_WECHAT_NOT_RUNNING' }); };
  assert.equal((await ask('124')).voice, false);
  assert.equal(adapter.nativeCache, null);
  adapter.inputSender.request = failing;
  assert.deepEqual(await ask('124'), { voice: true });
  // Sending still checks the sender afresh.
  const fresh = f.backend.healthCalls;
  f.backend.voice = () => ({ ret: 0, submitted: true, ...recordedAt() });
  f.backend.recorded = recordedMatch();
  adapter.voiceSend.synthesis.generate = async () => ({ wav: speech(3), allowed: () => true });
  assert.equal((await adapter.voiceSend.speakReply({ kind: 'private', target: '124', text: '你好', deliveryId: '7'.repeat(64) })).status, 'confirmed');
  assert(f.backend.healthCalls > fresh);
});

test('the level contour agrees between adapter and reader, and survives the SILK codec with delay and gain', async t => {
  const python = process.env.VOICE_TEST_PYTHON ?? process.env.WECHATAGENT_TEST_PYTHON;
  if (!python) return t.skip('set VOICE_TEST_PYTHON to compare with the reader implementation');
  // The contour travels in a URL query exactly as the adapter sends it, for every length remainder.
  const transport = [];
  for (const frames of [117, 118, 119, 120]) {
    const levels = voiceEnvelope(speech(6).subarray(44, 44 + frames * 1600));
    const stored = levels.toString('base64url'), sent = stored + '='.repeat((4 - stored.length % 4) % 4);
    transport.push({ frames, sent: new URLSearchParams({ envelope: sent }).toString(), unpadded: new URLSearchParams({ envelope: stored }).toString(), levels: [...levels] });
  }
  const decoded = JSON.parse(execFileSync(python, ['-B', '-c', [
    'import sys, json', 'from urllib.parse import parse_qs', 'sys.path.insert(0, sys.argv[1])', 'from wechat_voice_input import decode_envelope',
    'cases = json.load(sys.stdin)',
    'print(json.dumps([[list(decode_envelope(parse_qs(c[k])["envelope"][0])) for k in ("sent", "unpadded")] for c in cases]))',
  ].join('\n'), import.meta.dirname], { input: JSON.stringify(transport), encoding: 'utf8' }));
  transport.forEach((item, index) => {
    assert.equal(item.levels.length, item.frames);
    assert.deepEqual(decoded[index], [item.levels, item.levels], 'frames ' + item.frames);
  });
  const played = speech(5).subarray(44), other = Buffer.from(played);
  for (let index = 0; index < other.length / 2; index++) {
    const level = [300, 9000, 80, 2500, 12000, 1200, 6000, 4000, 80, 9000][Math.floor(index / 2400) % 10];
    other.writeInt16LE(Math.round(level * Math.sin(index / 5)), index * 2);
  }
  // As a recording: 0.4 s of silence first, half the level, 0.6 s of silence after, then WeChat's codec.
  const recorded = Buffer.concat([Buffer.alloc(12800), Buffer.from(played), Buffer.alloc(19200)]);
  for (let offset = 12800; offset < 12800 + played.length; offset += 2) recorded.writeInt16LE(Math.round(recorded.readInt16LE(offset) / 2), offset);
  const viaCodec = async pcm => voicePcm(Buffer.from((await decodeVoice((await encodeVoice(pcmWav(pcm))).silk)).b64, 'base64'));
  const heard = await viaCodec(recorded), unrelated = await viaCodec(other);
  const script = [
    'import sys, json, base64', 'sys.path.insert(0, sys.argv[1])',
    'from wechat_voice_input import loudness_envelope, recorded_similarity, required_score',
    'data = json.load(sys.stdin)', 'pcm = lambda name: base64.b64decode(data[name])',
    'reference = loudness_envelope(pcm("played"))',
    'same = recorded_similarity(reference, pcm("heard"))',
    'diff = recorded_similarity(reference, pcm("unrelated"))',
    'print(json.dumps({"envelope": base64.b64encode(reference).decode(), "same": same, "diff": diff, "required": required_score(same[2])}))',
  ].join('\n');
  const result = JSON.parse(execFileSync(python, ['-B', '-c', script, import.meta.dirname], {
    input: JSON.stringify({ played: played.toString('base64'), heard: heard.toString('base64'), unrelated: unrelated.toString('base64') }), encoding: 'utf8' }));
  const mine = voiceEnvelope(played), theirs = Buffer.from(result.envelope, 'base64');
  assert.equal(mine.length, theirs.length);
  assert(mine.every((value, index) => Math.abs(value - theirs[index]) <= 1));
  assert(result.same[0] >= result.required && result.same[0] >= 0.85, 'recorded clip score ' + result.same[0]);
  assert.equal(result.same[1], 1);
  assert(result.diff[0] < 0.5, 'unrelated clip score ' + result.diff[0]);
});

test('the model is offered a voice reply only for a chat that can record now and has one synthesis plugin', async t => {
  const f = await fixture(t, { desktop: true });
  const voiceSend = f.adapter().voiceSend, clip = speech(2);
  let plugins = 1;
  voiceSend.synthesis = { candidates: () => Array(plugins).fill({}), selected: () => ({}), close: async () => {},
    generate: async () => ({ wav: clip, allowed: () => true }) };
  assert.equal((await freshCapability(voiceSend, target)).voice, true);
  assert.equal((await freshCapability(voiceSend, '124')).voice, false); // an ordinary friend: not opened yet
  plugins = 0;
  assert.equal((await freshCapability(voiceSend, target)).voice, false);
  plugins = 2;
  assert.equal((await freshCapability(voiceSend, target)).voice, false);
  plugins = 1;
  f.config.input.voiceSend = false; f.saveConfig();
  const capable = f.adapter().inputSender.request;
  f.adapter().inputSender.request = async (operation, payload) => operation === 'health' ? { ...(await capable(operation, payload)), voiceSend: false } : capable(operation, payload);
  assert.equal((await freshCapability(voiceSend, target)).voice, false);
  f.adapter().inputSender.request = capable;
  f.config.input.voiceSend = true; f.saveConfig();

  // A reply chosen as voice: text may replace it only when nothing was recorded.
  const id = n => String(n).repeat(64);
  f.backend.voice = () => { throw Object.assign(new Error('API_HTTP_409'), { senderCode: 'INPUT_DRAFT_PRESENT' }); };
  const refused = await voiceSend.speakReply({ kind: 'private', target, text: '第一句', deliveryId: id(1) });
  assert.deepEqual([refused.status, refused.fallback, refused.reason], ['rejected', true, 'INPUT_DRAFT_PRESENT']);
  f.backend.voice = () => { throw Object.assign(new Error('INPUT_SEND_UNCONFIRMED'), { senderCode: 'INPUT_USER_ACTIVE', detail: recordedAt() }); };
  const unknown = await voiceSend.speakReply({ kind: 'private', target, text: '第二句', deliveryId: id(2) });
  assert.deepEqual([unknown.status, unknown.fallback, unknown.submitState], ['pending', false, 'unknown']);
  f.backend.voice = () => assert.fail('the same reply must not be recorded again');
  const again = await voiceSend.speakReply({ kind: 'private', target, text: '第二句', deliveryId: id(2) });
  assert.deepEqual([again.status, again.fallback], ['pending', false]);
  f.backend.voice = () => ({ ret: 0, submitted: true, ...recordedAt() });
  f.backend.recorded = recordedMatch();
  const sent = await voiceSend.speakReply({ kind: 'private', target, text: '第三句', deliveryId: id(3) });
  assert.deepEqual([sent.status, sent.fallback, sent.receiptSource], ['confirmed', false, 'recorded-audio']);
  assert.equal(f.backend.submissions.length, 3);
});

test('native voice receipts can be recovered by a unique SILK digest after restart', async t => {
  const f = await fixture(t, { hookVoice: true, privateChat: true, loseResponse: true });
  f.backend.rows = [row({ localId: 1, serverId: '900000000000000000' })];
  await f.submit();
  await f.restart();
  const silk = Buffer.from(f.backend.submissions[0].silkBase64, 'base64');
  const { start, end } = validateSilk(silk);
  const digest = crypto.createHash('sha256').update(silk.subarray(start, end)).digest('hex');
  f.backend.contentReceipt = query => {
    assert.equal(query.get('talker'), 'filehelper');
    assert.equal(query.get('account'), 'wxid_fixture');
    assert.equal(query.get('baseline'), '1');
    assert.equal(query.get('digest'), digest);
    return row({ localId: 1, createTime: Number(query.get('after')) });
  };
  assert.equal((await f.status()).body.status, 'pending');
  assert.equal(f.backend.receiptQueries.length, 1);
  f.backend.contentReceipt = query => row({ createTime: Number(query.get('after')) });
  assert.deepEqual((await f.status()).body, {
    deliveryId: 'fixture-id', durationMs: 100, status: 'confirmed', messageId: '2',
    serverMessageId: '900000000000000001', receipt: 'wechat-server-id', receiptSource: 'silk-sha256',
  });
  assert.equal(f.backend.submissions.length, 1);
  f.backend.rows = [row()];
  await f.submit({ deliveryId: 'new-same-voice' });
  f.backend.contentReceipt = query => {
    assert.equal(query.get('baseline'), '2');
    return row({ localId: 3, createTime: Number(query.get('after')) });
  };
  assert.equal((await f.status('new-same-voice')).body.status, 'pending');
  f.backend.contentReceipt = query => row({
    localId: 3, serverId: '900000000000000002', createTime: Number(query.get('after')),
  });
  assert.equal((await f.status('new-same-voice')).body.messageId, '3');
  assert.equal((await f.status()).body.messageId, '2');
  assert.equal(f.backend.submissions.length, 2);
});

test('identical audio submitted more than once in a chat cannot confirm by content alone', async t => {
  const f = await fixture(t, { hookVoice: true, privateChat: true });
  await f.submit();
  await f.submit({ deliveryId: 'repeat-voice' });
  await f.restart();
  f.backend.contentReceipt = query => row({ createTime: Number(query.get('after')) });
  for (const id of ['fixture-id', 'repeat-voice']) assert.equal((await f.status(id)).body.status, 'pending');
  assert.equal(f.backend.receiptQueries.length, 0);
  assert.equal(f.backend.submissions.length, 2);
});

test('the installed TTS plugin tests settings and submits normalized speech once per delivery', async t => {
  const f = await fixture(t, {hookVoice: true, privateChat: true});
  const calls = [];
  const providerWav = pcmWav(Buffer.alloc(24000 * 2 * 9));
  providerWav.writeUInt32LE(24000, 24);
  providerWav.writeUInt32LE(48000, 28);
  let providerStatus = 200, revoke;
  const provider = http.createServer(async (req, res) => {
    let body = '';
    for await (const part of req) body += part;
    const transcribing = req.url.endsWith('/audio/transcriptions');
    calls.push({url: req.url, authorization: req.headers.authorization, body: body && !transcribing ? JSON.parse(body) : null});
    if (transcribing) {
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({text: '转写测试通过。'}));
    }
    if (req.method === 'GET') {
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({data: [{id: 'team/tts'}, {id: 'fixture-key'}]}));
    }
    revoke?.();
    res.writeHead(providerStatus, {'Content-Type': 'application/octet-stream'});
    res.end(providerWav);
  });
  await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    provider.closeAllConnections();
    await new Promise(resolve => provider.close(resolve));
  });
  const source = path.join(import.meta.dirname, '..', 'optional-extensions', 'speech-synthesis');
  const installer = new PluginInstaller(f.directory);
  t.after(() => installer.dispose());
  const ticket = installer.inspect({name: 'speech-synthesis.zip', zip: packZip(packageFiles(source)).toString('base64')});
  installer.install(ticket);
  const settings = {
    endpoint: 'http://127.0.0.1:' + provider.address().port + '/tenant/v1/audio/speech',
    apiKey: 'fixture-key', model: 'team/tts', voice: 'fixture-voice', recognitionModel: 'team/asr',
  };
  const set = (enabled, chats = ['wechat:private:123']) => updatePlugin(f.directory, 'speech-synthesis', {
    revision: configuration(f.directory).revision, enabled, chats, settings, permissions: ['audio_read', 'audio_synthesize'],
  });
  const text = {conversationKey: 'wechat:private:123', deliveryId: 'text-tts', text: '测试后台发送。'};
  const send = overrides => f.call('/api/voice/send-text', {body: {...text, ...overrides}});
  assert.equal((await send()).body.error, 'VOICE_TTS_PLUGIN_DISABLED');
  assert.equal(calls.length, 0);
  set(false);
  const runner = createSettingsActionRunner({root: f.directory, describe: () => ({ui: {settings: {actions: ['models', 'check', 'check-input']}}})});
  t.after(() => runner.close());
  const packageRevision = scanPlugins(f.directory).find(item => item.id === 'speech-synthesis').revision;
  const args = {packageRevision, args: {settings: {apiKey: ''}}};
  assert.deepEqual(await runner.run('speech-synthesis', 'models', {packageRevision, args: {settings: {apiKey: ''}, capability: 'tts'}}), {ok: true, models: ['team/tts']});
  const testAudio = await runner.run('speech-synthesis', 'check', args);
  assert.equal(testAudio.ok, true);
  assert.equal(testAudio.durationMs, 9000);
  // Since 1.3.0 the settings preview is 8 kHz 8-bit, at most 5 s, to fit the action result.
  const preview = Buffer.from(testAudio.preview, 'base64');
  assert.deepEqual([preview.readUInt32LE(24), preview.readUInt16LE(34), preview.readUInt32LE(40)], [8000, 8, 40000]);
  assert.equal(testAudio.clipped, true);
  assert.equal(f.backend.submissions.length, 0);
  assert.equal(calls[0].url, '/tenant/v1/models');
  assert.equal(calls[1].body.input, '你好，这是一段语音测试。');

  set(true);
  const submitted = await send();
  assert.equal(submitted.http, 202);
  assert.equal(submitted.body.submitted, true);
  assert.deepEqual(calls[2], {
    url: '/tenant/v1/audio/speech', authorization: 'Bearer fixture-key',
    body: {model: 'team/tts', voice: 'fixture-voice', input: text.text, response_format: 'wav'},
  });
  const {silkBase64} = f.backend.submissions[0];
  assert.equal((await decodeVoice(Buffer.from(silkBase64, 'base64'))).durationSeconds, 9);
  await f.restart();
  assert.equal((await send()).body.submitted, true);
  assert.equal((await send({text: '另一段文字'})).body.error, 'VOICE_DELIVERY_ID_CONFLICT');
  assert.equal(calls.length, 3);
  assert.equal(f.backend.submissions.length, 1);

  providerStatus = 401;
  assert.equal((await send({deliveryId: 'failed-tts'})).body.error, 'VOICE_TTS_AUTH');
  assert.equal((await send({deliveryId: 'failed-tts'})).body.status, 'rejected');
  assert.equal(calls.length, 4);
  providerStatus = 200;
  revoke = () => set(false);
  assert.equal((await send({deliveryId: 'revoked-tts'})).body.error, 'VOICE_TTS_PERMISSION_CHANGED');
  assert.equal(f.backend.submissions.length, 1);
  assert.deepEqual(await runner.run('speech-synthesis', 'check-input', {packageRevision, args: {settings: {apiKey: ''}, method: 'file'}}),
    {ok: true, method: 'file', text: '转写测试通过。', partials: []});
  assert.equal(calls.at(-1).url, '/tenant/v1/audio/transcriptions');
});

test('1.6.0 capabilities: TTS and single-file recognition use their own services and keys; WeChat gets one native voice', async t => {
  const f = await fixture(t, {hookVoice: true, privateChat: true});
  const calls = [];
  const providerWav = pcmWav(Buffer.alloc(16000 * 2, 4));
  const provider = http.createServer(async (req, res) => {
    let body = '';
    for await (const part of req) body += part;
    calls.push({url: req.url, authorization: req.headers.authorization});
    if (req.url.startsWith('/asr/')) {
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({text: '单条识别通过。'}));
    }
    res.writeHead(200, {'Content-Type': 'audio/wav'});
    res.end(providerWav);
  });
  await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve));
  t.after(async () => { provider.closeAllConnections(); await new Promise(resolve => provider.close(resolve)); });
  const origin = 'http://127.0.0.1:' + provider.address().port;
  const source = path.join(import.meta.dirname, '..', 'optional-extensions', 'speech-synthesis');
  const installer = new PluginInstaller(f.directory);
  t.after(() => installer.dispose());
  installer.install(installer.inspect({name: 'speech-synthesis.zip', zip: packZip(packageFiles(source)).toString('base64')}));
  const slot = (entry, method, profile) => ({entry, method, profiles: {[entry + '/' + method]: profile}});
  // Realtime recognition is configured too, at an address that is never contacted.
  const services = {version: 2, recognition: 'file', reply: 'dsh',
    tts: slot('custom', 'speech', {name: 'tts', endpoint: origin + '/tts/v1', auth: 'bearer', model: 'team/tts', voice: 'v1', speed: 1}),
    realtimeAsr: slot('custom', 'asr', {endpoint: 'ws://127.0.0.1:9/never', auth: 'none', model: 'qwen3-asr-flash-realtime'}),
    fileAsr: slot('custom', 'transcriptions', {endpoint: origin + '/asr/v1', auth: 'bearer', model: 'team/asr'}),
    owners: {tts: {entry: 'custom', origins: [origin]}, realtimeAsr: null, fileAsr: {entry: 'custom', origins: [origin]}}, legacy: null};
  updatePlugin(f.directory, 'speech-synthesis', {revision: configuration(f.directory).revision, enabled: true, chats: ['wechat:private:123'],
    permissions: ['audio_read', 'audio_synthesize'],
    settings: {voiceMode: 'separate', recognitionModel: 'team/asr', services, ttsKey: 'tts-key', fileAsrKey: 'asr-key'}});
  const submitted = await f.call('/api/voice/send-text', {body: {conversationKey: 'wechat:private:123', deliveryId: 'v16-tts', text: 'DSH 选择了语音回复。'}});
  assert.equal(submitted.http, 202);
  assert.equal(submitted.body.submitted, true);
  assert.deepEqual(calls, [{url: '/tts/v1/audio/speech', authorization: 'Bearer tts-key'}]);
  assert.equal(f.backend.submissions.length, 1);
  assert.equal((await decodeVoice(Buffer.from(f.backend.submissions[0].silkBase64, 'base64'))).durationSeconds, 1);
  const runner = createSettingsActionRunner({root: f.directory, describe: () => ({ui: {settings: {actions: ['check-input', 'credentials']}}})});
  t.after(() => runner.close());
  const packageRevision = scanPlugins(f.directory).find(item => item.id === 'speech-synthesis').revision;
  const draft = {voiceMode: 'separate', recognitionModel: 'team/asr', services, ttsKey: '', fileAsrKey: ''};
  assert.deepEqual(await runner.run('speech-synthesis', 'check-input', {packageRevision, args: {settings: draft, method: 'file'}}),
    {ok: true, method: 'file', text: '单条识别通过。', partials: []});
  assert.deepEqual(calls.at(-1), {url: '/asr/v1/audio/transcriptions', authorization: 'Bearer asr-key'});
  const sources = await runner.run('speech-synthesis', 'credentials', {packageRevision, args: {settings: draft}});
  assert.deepEqual(sources, {ok: true, sources: {tts: 'tts', realtimeAsr: 'none', fileAsr: 'fileAsr'}});
  assert(!JSON.stringify(sources).includes('tts-key'));
});

// ---- Realtime reply choice (voice-dialogue-v1) through the native Hook backend ----

// A Realtime provider on a real WebSocket. `choices` are answered in order to
// the text-only decision responses; audio responses read the last choice.
async function realtimeProvider(t, choices, {audioStatus = () => 'completed', onAudio} = {}) {
  const provider = new ReverseOneBotServer({port: 0, path: '/tenant/v1/realtime?model=realtime-fixture', token: 'fixture-key'});
  await provider.start();
  t.after(() => provider.stop());
  const events = [];
  let last;
  function sendEvent(event) {
    const body = Buffer.from(JSON.stringify(event));
    const header = body.length < 126 ? Buffer.from([129, body.length])
      : body.length < 65536 ? Buffer.from([129, 126, body.length >> 8, body.length & 255])
        : Buffer.concat([Buffer.from([129, 127, 0, 0, 0, 0]), Buffer.from([body.length >>> 24, (body.length >> 16) & 255, (body.length >> 8) & 255, body.length & 255])]);
    provider.socket.write(Buffer.concat([header, body]));
  }
  provider.on('event', event => {
    events.push(event);
    if (event.type === 'session.update') sendEvent({type: 'session.updated'});
    if (event.type === 'input_audio_buffer.commit') sendEvent({type: 'input_audio_buffer.committed'});
    if (event.type !== 'response.create') return;
    const id = 'r' + events.length;
    sendEvent({type: 'response.created', response: {id}});
    if (event.response?.output_modalities?.[0] === 'text') {
      const next = choices.shift();
      last = next;
      const raw = typeof next === 'string' ? next : JSON.stringify(next);
      sendEvent({type: 'response.output_text.delta', response_id: id, delta: raw});
      sendEvent({type: 'response.output_text.done', response_id: id, text: raw});
      sendEvent({type: 'response.done', response: {id, status: 'completed'}});
      return;
    }
    onAudio?.();
    // Segmented audio: two chunks of 50 ms at 24 kHz.
    for (let index = 0; index < 2; index++) sendEvent({type: 'response.output_audio.delta', response_id: id, delta: Buffer.alloc(2400).toString('base64')});
    sendEvent({type: 'response.output_audio_transcript.done', response_id: id, transcript: last?.text ?? ''});
    sendEvent({type: 'response.done', response: {id, status: audioStatus()}});
  });
  return {provider, events};
}

async function realtimeFixture(t, choices, providerOptions) {
  const f = await fixture(t, {hookVoice: true, privateChat: true, stream: true, receiptTimeoutMs: 1500});
  const {provider, events} = await realtimeProvider(t, choices, providerOptions);
  const installer = new PluginInstaller(f.directory);
  t.after(() => installer.dispose());
  const source = path.join(import.meta.dirname, '..', 'optional-extensions', 'speech-synthesis');
  installer.install(installer.inspect({name: 'speech-dialogue.zip', zip: packZip(packageFiles(source)).toString('base64')}));
  updatePlugin(f.directory, 'speech-synthesis', {
    revision: configuration(f.directory).revision, enabled: true, chats: ['wechat:private:124'],
    permissions: ['audio_read', 'audio_synthesize'],
    settings: {voiceMode: 'realtime', realtimeEndpoint: 'ws://127.0.0.1:' + provider.server.address().port + '/tenant/v1/realtime',
      apiKey: 'fixture-key', realtimeModel: 'realtime-fixture', voice: 'fixture-voice'},
  });
  // Voice receipts: the reader reports a unique outgoing voice for the submitted SILK.
  f.backend.contentReceipt = query => row({localId: 50, createTime: Number(query.get('after')), serverId: '920000000000000001'});
  f.backend.targetRows.set('wxid_other', []);
  const textEvent = (rawid, content) => ({event: 'message.new', type: 1, rawid, sessionId: 'wxid_other', talkerId: 'wxid_other', conversationId: '124', content});
  const voiceEvent = id => ({event: 'message.new', type: 34, rawid: 'v' + id.slice(0, 6), sessionId: 'wxid_other', talkerId: 'wxid_other',
    conversationId: '124', content: '[语音]', voice: {id, durationSeconds: 0.1}});
  const settle = async () => {
    await new Promise(resolve => setTimeout(resolve, 60));
    await f.adapter().realtimeQueue;
  };
  const records = () => fs.readdirSync(path.join(f.directory, 'state/realtime-replies')).filter(name => name.endsWith('.json'))
    .map(name => JSON.parse(fs.readFileSync(path.join(f.directory, 'state/realtime-replies', name), 'utf8')));
  return {...f, events, textEvent, voiceEvent, settle, records};
}

async function until(check, label = 'condition') {
  const deadline = Date.now() + 8000;
  while (!check()) {
    assert(Date.now() < deadline, label + ' timed out');
    await new Promise(resolve => setTimeout(resolve, 15));
  }
}

test('Realtime chooses per turn: text in -> one voice, voice in -> one text, duplicates and restarts send nothing more', async t => {
  const f = await realtimeFixture(t, [
    {mode: 'voice', text: '好，我给你念一遍。'},
    {mode: 'text', text: '这是你要复制的命令：ls -la'},
  ]);
  const asked = f.textEvent('1001', '用语音回答：你好吗？');
  f.backend.emitVoice(asked);
  await until(() => f.backend.submissions.length === 1, 'voice submit');
  await f.settle();
  assert.equal(f.backend.textSubmissions.length, 0);
  const decide = f.events.find(event => event.type === 'session.update').session;
  assert.deepEqual(decide.output_modalities, ['text']);
  assert.match(decide.instructions, /本轮可以回复文字（text）或语音（voice）/);
  assert.equal(f.events.find(event => event.type === 'conversation.item.create').item.content[0].text, '用语音回答：你好吗？');
  assert.equal(f.backend.submissions[0].wxidorgid, 'wxid_other');

  const spoken = f.voiceEvent('d'.repeat(64));
  f.backend.emitVoice(spoken);
  await until(() => f.backend.textSubmissions.length === 1, 'text submit');
  await f.settle();
  assert.equal(f.backend.textSubmissions[0].msg, '这是你要复制的命令：ls -la');
  assert.equal(f.backend.submissions.length, 1);
  await until(() => f.records().every(record => record.stage === 'sent'), 'records sent');
  assert.deepEqual(f.records().map(record => [record.input, record.mode]).sort(), [['text', 'voice'], ['voice', 'text']]);
  assert.equal(f.records().find(record => record.mode === 'text').textStatus, 'confirmed');

  // Duplicate events, then a restart with the same events: nothing is sent again.
  f.backend.emitVoice(asked);
  f.backend.emitVoice(spoken);
  await f.settle();
  await f.restart();
  f.backend.emitVoice(asked);
  f.backend.emitVoice(spoken);
  await f.settle();
  assert.deepEqual([f.backend.submissions.length, f.backend.textSubmissions.length], [1, 1]);
  assert.equal(f.events.filter(event => event.type === 'session.update').length, 2);
});

test('an invalid choice ends the turn; a definite synthesis failure sends the chosen text once', async t => {
  let audioStatus = 'incomplete';
  const f = await realtimeFixture(t, ['我就直接说吧', {mode: 'voice', text: '语音没生成，改回文字。'}], {audioStatus: () => audioStatus});
  f.backend.emitVoice(f.textEvent('2001', '你好'));
  await until(() => f.adapter().status.last_error === 'VOICE_REALTIME_CHOICE_INVALID', 'invalid choice');
  await f.settle();
  assert.deepEqual([f.backend.submissions.length, f.backend.textSubmissions.length], [0, 0]);

  const second = f.textEvent('2002', '再说一次');
  f.backend.emitVoice(second);
  await until(() => f.backend.textSubmissions.length === 1, 'fallback text');
  await f.settle();
  assert.equal(f.backend.textSubmissions[0].msg, '语音没生成，改回文字。');
  assert.equal(f.backend.submissions.length, 0);
  const record = f.records().find(item => item.fallback === 'text');
  assert.deepEqual([record.mode, record.voiceError, record.stage], ['voice', 'VOICE_REALTIME_AUDIO', 'sent']);
  audioStatus = 'completed';
  f.backend.emitVoice(second);
  await f.settle();
  assert.equal(f.backend.textSubmissions.length, 1);
});

test('permission revoked before sending stops both forms; an uncertain voice submit is only checked by receipt', async t => {
  let revoke;
  const f = await realtimeFixture(t, [{mode: 'voice', text: '撤销前的语音'}, {mode: 'voice', text: '提交结果未知的语音'}], {onAudio: () => revoke?.()});
  revoke = () => { f.config.wechat.whitelist.private = [target]; f.saveConfig(); };
  f.backend.emitVoice(f.textEvent('3001', '你好'));
  await until(() => f.events.filter(event => event.type === 'response.create').length === 2, 'audio requested');
  await f.settle();
  assert.deepEqual([f.backend.submissions.length, f.backend.textSubmissions.length], [0, 0]);

  revoke = undefined;
  f.config.wechat.whitelist.private = [target, '124'];
  f.saveConfig();
  f.backend.loseVoice = true;
  f.backend.contentReceipt = null;
  const uncertain = f.textEvent('3002', '用语音说');
  f.backend.emitVoice(uncertain);
  await until(() => f.backend.submissions.length === 1, 'uncertain voice submit');
  await f.settle();
  assert.equal(f.backend.textSubmissions.length, 0, 'an uncertain voice submit is never replaced by text');
  const record = f.records().find(item => item.text === '提交结果未知的语音');
  await f.restart();
  f.backend.loseVoice = false;
  f.backend.emitVoice(uncertain);
  await f.settle();
  assert.deepEqual([f.backend.submissions.length, f.backend.textSubmissions.length], [1, 0]);
  // A late receipt confirms the original delivery without sending again.
  f.backend.contentReceipt = query => row({localId: 51, createTime: Number(query.get('after')), serverId: '920000000000000002'});
  const status = await f.status(record.id);
  assert.equal(status.body.status, 'confirmed');
  assert.equal(status.body.receiptSource, 'silk-sha256');
  assert.equal(f.backend.submissions.length, 1);
});

test('a backend without voice offers the model text only and sends the reply as text', async t => {
  const f = await realtimeFixture(t, [{mode: 'voice', text: '本轮只能打字回复。'}]);
  f.backend.hookVoiceTestOnly = true;
  f.backend.emitVoice(f.textEvent('4001', '你好'));
  await until(() => f.backend.textSubmissions.length === 1, 'text-only reply');
  await f.settle();
  assert.match(f.events.find(event => event.type === 'session.update').session.instructions, /本轮只能回复文字/);
  assert.equal(f.backend.submissions.length, 0);
  assert.equal(f.events.filter(event => event.type === 'response.create').length, 1);
});
