import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {Readable} from 'node:stream';
import {
  PLUGIN_IMAGE_MAX_BYTES, PluginRuntime, sendPluginImage, validatePluginImage,
} from '../packages/plugin-api/index.mjs';
import {PluginInstaller} from '../packages/plugin-api/installer.mjs';
import {configuration, updatePlugin} from '../packages/plugin-api/catalog.mjs';
import {packZip} from '../packages/plugin-api/zip.mjs';
import {HookOneBot, conversationId} from './hook-onebot.mjs';

const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZlS8AAAAASUVORK5CYII=';
const PNG = Buffer.from(PNG_BASE64, 'base64');
const GROUP_KEY = 'wechat:group:456';

function sandbox(t, {groups = ['456'], privateIds = []} = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wechat-plugin-image-'));
  fs.mkdirSync(path.join(root, 'config'), {recursive: true});
  fs.writeFileSync(path.join(root, 'config/wechatagent.json'), JSON.stringify({
    wechat: {whitelist: {groups, private: privateIds}},
  }));
  t.after(() => fs.rmSync(root, {recursive: true, force: true, maxRetries: 10, retryDelay: 50}));
  return root;
}

function installImagePlugin(root, {id = 'img-fixture', permissions = ['reply'], image = {mimeType: 'image/png', base64: PNG_BASE64}} = {}) {
  const code = `export function setup(api){api.registerTool({id:'image',description:'fixture image',parameters:{type:'object',properties:{},additionalProperties:false},async execute(ctx){try{const result=await ctx.replyImage(${JSON.stringify(image)});return {content:JSON.stringify(result)};}catch(error){return {content:'ERR:'+error.message,isError:true};}}})}`;
  const manifest = {id, name: id, description: 'fixture image plugin', version: '1.0.0', apiVersion: 2, host: 'wechatagent', permissions};
  const zip = packZip([
    {name: 'plugin.json', data: Buffer.from(JSON.stringify(manifest))},
    {name: 'index.mjs', data: Buffer.from(code)},
  ]);
  const installer = new PluginInstaller(root);
  const preview = installer.inspect({name: id + '.zip', zip: zip.toString('base64')});
  installer.install({ticket: preview.ticket, revision: preview.revision});
  updatePlugin(root, id, {
    revision: configuration(root).revision, enabled: true, permissions, chats: [GROUP_KEY], settings: {},
  });
  installer.dispose();
}

test('plugin image validation accepts canonical PNG/JPEG/WebP and rejects malformed or oversized payloads', () => {
  assert.deepEqual(validatePluginImage({mimeType: 'image/png', base64: PNG_BASE64}), {mimeType: 'image/png', base64: PNG_BASE64});
  assert.throws(() => validatePluginImage({mimeType: 'image/png', base64: 'AAAA'}), /PLUGIN_IMAGE_INVALID/);
  assert.throws(() => validatePluginImage({mimeType: 'image/png', base64: PNG_BASE64, path: '/tmp/x.png'}), /PLUGIN_IMAGE_INVALID/);
  assert.throws(() => validatePluginImage({mimeType: 'image/png', base64: PNG_BASE64 + '\n'}), /PLUGIN_IMAGE_INVALID/);
  assert.throws(() => validatePluginImage(null), /PLUGIN_IMAGE_INVALID/);
  assert.equal(PLUGIN_IMAGE_MAX_BYTES, 4 * 1024 * 1024);
});

test('PluginRuntime ctx.replyImage reply permission, per-turn limit and schedule replyDisabled checks work end to end', async t => {
  const root = sandbox(t);
  installImagePlugin(root);
  installImagePlugin(root, {id: 'img-denied', permissions: []});
  const calls = [];
  const runtime = new PluginRuntime({
    root, accountScope: 'a'.repeat(64), sendImage: async payload => {
      calls.push(structuredClone(payload));
      return {state: 'accepted', accepted: true, confirmed: false, id: 'fixture-image'};
    },
  });
  t.after(() => runtime.dispose());
  await runtime.sync();
  const turn = {conversationKey: GROUP_KEY, conversationName: 'Fixture', actorId: 'wxid_admin', sessionId: 'session-a', toolCalls: 0, replies: []};
  const first = await runtime.execute('img-fixture__image', {}, turn);
  assert.equal(first.isError, false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].conversationKey, GROUP_KEY);
  assert.deepEqual(calls[0].image, {mimeType: 'image/png', base64: PNG_BASE64});
  assert.equal(turn.imageReplies, 1);
  assert.equal(turn.replies.length, 0);
  assert.match(first.content, /"state":"accepted"/);

  const second = await runtime.execute('img-fixture__image', {}, turn);
  assert.equal(second.isError, false);
  const third = await runtime.execute('img-fixture__image', {}, turn);
  assert.equal(third.isError, true);
  assert.match(third.content, /PLUGIN_IMAGE_LIMIT/);
  assert.equal(calls.length, 2);

  const scheduled = {conversationKey: GROUP_KEY, conversationName: 'Fixture', actorId: 'wxid_admin', sessionId: 'session-a', toolCalls: 0, replies: [], replyDisabled: true};
  const scheduledResult = await runtime.execute('img-fixture__image', {}, scheduled);
  assert.equal(scheduledResult.isError, true);
  assert.match(scheduledResult.content, /PLUGIN_ACTION_REPLY_UNAVAILABLE/);
  assert.equal(calls.length, 2, 'scheduled plugin hook cannot queue an image');

  const deniedTurn = {conversationKey: GROUP_KEY, conversationName: 'Fixture', actorId: 'wxid_admin', sessionId: 'session-a', toolCalls: 0, replies: []};
  const denied = await runtime.execute('img-denied__image', {}, deniedTurn);
  assert.equal(denied.isError, true);
  assert.match(denied.content, /PLUGIN_PERMISSION_DENIED/);
  assert.equal(calls.length, 2);
});

test('sendPluginImage posts the validated payload to the loopback adapter contract and requires accepted state', async t => {
  let received;
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    received = {method: req.method, path: req.url, body: JSON.parse(Buffer.concat(chunks).toString('utf8'))};
    res.writeHead(200, {'Content-Type': 'application/json'});
    res.end(JSON.stringify({ok: true, state: 'accepted', accepted: true, confirmed: false, id: 'accepted-image-id'}));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const root = sandbox(t);
  fs.writeFileSync(path.join(root, 'config/wechatagent.json'), JSON.stringify({ports: {adapter: server.address().port}, wechat: {whitelist: {groups: ['456'], private: []}}}));
  const result = await sendPluginImage({root, key: GROUP_KEY, image: {mimeType: 'image/png', base64: PNG_BASE64}});
  assert.deepEqual(result, {state: 'accepted', accepted: true, confirmed: false, id: 'accepted-image-id'});
  assert.equal(received.method, 'POST');
  assert.equal(received.path, '/plugin-image');
  assert.deepEqual(received.body, {conversationKey: GROUP_KEY, image: {mimeType: 'image/png', base64: PNG_BASE64}});
});

test('HookOneBot stages the image inside outgoing-images, calls native SendImgMsg and cleans up', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'WeChatAgent plugin image '));
  t.after(() => fs.rmSync(directory, {recursive: true, force: true, maxRetries: 5, retryDelay: 50}));
  const group = 'fixture@chatroom';
  const groupId = conversationId(group, 'Fixture Group');
  const account = 'wxid_fixture_account';
  const token = 'a'.repeat(64);
  const config = {
    runtime: {sender: 'wechat-hook', weflowMode: 'nt'},
    hook: {baseUrl: 'http://127.0.0.1:30001', expectedVersion: '4.2.0.12', requestTimeoutMs: 5000, receiptTimeoutMs: 1000, maxConcurrentSends: 4},
    ports: {adapter: 0}, account: {nicknames: ['Fixture']},
    wechat: {whitelist: {private: [], groups: [String(groupId)]}},
  };
  fs.mkdirSync(path.join(directory, 'config'), {recursive: true});
  fs.mkdirSync(path.join(directory, 'state/hook'), {recursive: true});
  fs.writeFileSync(path.join(directory, 'config/wechatagent.json'), JSON.stringify(config));
  fs.writeFileSync(path.join(directory, 'state/wechat-io-config.json'), JSON.stringify({reader_token: 'fixture-reader-token', reader_base_url: 'http://127.0.0.1:5031'}));
  fs.writeFileSync(path.join(directory, 'state/hook/native-token.txt'), token);
  const calls = [];
  let imageReady = true;
  const fetchImpl = async (input, options = {}) => {
    const url = new URL(input);
    const body = options.body ? JSON.parse(options.body) : undefined;
    calls.push({path: url.pathname, body});
    if (url.port === '5031') {
      assert.equal(options.headers?.Authorization, 'Bearer fixture-reader-token');
      if (url.pathname === '/api/v1/reader/status') return Response.json({backend: 'weflow-cli-nt', ownWxid: 'wxid_self', accountDirectory: account});
      if (url.pathname === '/api/v1/sessions') return Response.json({success: true, sessions: [{username: group, displayName: 'Fixture Group'}]});
      throw new Error('Unexpected reader route ' + url.pathname);
    }
    assert.equal(url.port, '30001');
    assert.equal(options.headers?.Authorization, 'Bearer ' + token);
    if (url.pathname === '/WeChatAgent/health') {
      return Response.json({integration: 'WeChatAgent-1', backend: 'wechat-hook', version: '4.2.0.12', profile: '4.2.0.12-stickers-v2', startupState: 'ready', databaseAccounts: [account], nativeTextSend: true, nativeStickerSend: true, nativeImageSend: imageReady, nativeMentionSend: true});
    }
    if (url.pathname === '/SendImgMsg') {
      assert.equal(options.headers?.['X-WeChatAgent-Account'], account);
      const imagePath = body.path;
      assert(imagePath.startsWith(path.join(directory, 'state', 'hook', 'outgoing-images') + path.sep));
      assert.equal(fs.existsSync(imagePath), true);
      assert.deepEqual(fs.readFileSync(imagePath), PNG);
      return Response.json({ret: 0, retmsg: 'accepted'});
    }
    throw new Error('Unexpected native route ' + url.pathname);
  };
  const adapter = new HookOneBot({directory, fetchImpl});
  const image = {mimeType: 'image/png', base64: PNG_BASE64};
  const adapterKey = 'wechat:group:' + groupId;
  const accepted = await adapter.sendPluginImage({conversationKey: adapterKey, image});
  assert.equal(accepted.state, 'accepted');
  assert.equal(accepted.accepted, true);
  assert.equal(accepted.confirmed, false);
  assert.equal(adapter.status.native_image_send, true);
  const send = calls.find(call => call.path === '/SendImgMsg');
  assert.equal(send.body.wxidorgid, group);
  assert.equal(fs.existsSync(send.body.path), false, 'successful native acceptance removes the temporary staged image');

  await assert.rejects(adapter.sendPluginImage({conversationKey: adapterKey, image: {mimeType: 'image/png', base64: 'AAAA'}}), /PLUGIN_IMAGE_INVALID/);
  await assert.rejects(adapter.sendPluginImage({conversationKey: 'wechat:group:999', image}), /PLUGIN_IMAGE_CONVERSATION_NOT_ALLOWED/);
  imageReady = false;
  await assert.rejects(adapter.sendPluginImage({conversationKey: adapterKey, image}), /PLUGIN_IMAGE_NATIVE_UNAVAILABLE/);
  assert.equal(calls.filter(call => call.path === '/SendImgMsg').length, 1);
});

test('plugin-image HTTP handler rejects cross-origin requests and returns accepted status for valid JSON', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'WeChatAgent plugin-image-handler '));
  t.after(() => fs.rmSync(directory, {recursive: true, force: true, maxRetries: 5, retryDelay: 50}));
  const account = 'wxid_fixture_account', group = 'fixture@chatroom';
  const groupId = conversationId(group, 'Fixture Group');
  fs.mkdirSync(path.join(directory, 'config'), {recursive: true});
  fs.mkdirSync(path.join(directory, 'state/hook'), {recursive: true});
  fs.writeFileSync(path.join(directory, 'config/wechatagent.json'), JSON.stringify({
    runtime: {sender: 'wechat-hook', weflowMode: 'nt'},
    hook: {baseUrl: 'http://127.0.0.1:30001', expectedVersion: '4.2.0.12', requestTimeoutMs: 5000},
    ports: {adapter: 0}, account: {nicknames: []}, wechat: {whitelist: {private: [], groups: [String(groupId)]}},
  }));
  fs.writeFileSync(path.join(directory, 'state/wechat-io-config.json'), JSON.stringify({reader_token: 'r', reader_base_url: 'http://127.0.0.1:5031'}));
  fs.writeFileSync(path.join(directory, 'state/hook/native-token.txt'), 'a'.repeat(64));
  const adapter = new HookOneBot({directory, fetchImpl: async () => { throw new Error('handler stub should not fetch'); }});
  adapter.sendPluginImage = async body => {
    assert.equal(body.conversationKey, GROUP_KEY);
    return {id: 'fixture', state: 'accepted', accepted: true, confirmed: false};
  };
  const call = async ({origin, payload}) => new Promise(resolve => {
    const req = Readable.from([Buffer.from(JSON.stringify(payload))]);
    req.headers = {origin};
    let status;
    adapter.handlePluginImage(req, {
      destroyed: false,
      writeHead(code) { status = code; },
      end(text) { resolve({status, body: JSON.parse(text)}); },
    });
  });
  const rejected = await call({origin: 'https://evil.example', payload: {conversationKey: GROUP_KEY, image: {mimeType: 'image/png', base64: PNG_BASE64}}});
  assert.equal(rejected.status, 403);
  assert.equal(rejected.body.code, 'PLUGIN_IMAGE_DENIED');
  const ok = await call({origin: undefined, payload: {conversationKey: GROUP_KEY, image: {mimeType: 'image/png', base64: PNG_BASE64}}});
  assert.equal(ok.status, 200);
  assert.equal(ok.body.ok, true);
  assert.equal(ok.body.state, 'accepted');
});
