// The speech plugin's real settings page, driven through its own DOM events in headless Electron:
// custom OpenAI-compatible TTS, model and voice typed by hand -> 试听 -> save -> reopen.
// The page talks to the real plugin package through the host's settings-action runner, and the
// plugin calls a local mock /v1/audio/speech. Credentials and audio are fixtures.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { PluginInstaller } from '../packages/plugin-api/installer.mjs';
import { configuration, packageFiles, scanPlugins, updatePlugin } from '../packages/plugin-api/catalog.mjs';
import { packZip } from '../packages/plugin-api/zip.mjs';
import { createSettingsActionRunner } from './plugin-settings-actions.mjs';
import { waveFile } from '../optional-extensions/speech-synthesis/lib/wav.mjs';

const electron = process.env.ELECTRON_PATH ?? path.resolve(import.meta.dirname, '../../WeChatAgent-public/node_modules/electron/dist/electron.exe');
const SECRETS = ['apiKey', 'ttsKey', 'realtimeAsrKey', 'fileAsrKey'];
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const body = async req => { let text = ''; for await (const part of req) text += part; return text; };

// Page scripts, run inside the settings page (as the user would: clicks, typing, change events).
async function fillAndListen() {
  const $ = id => document.getElementById(id), fire = (node, type) => node.dispatchEvent(new Event(type, { bubbles: true }));
  const until = async check => { for (let i = 0; i < 300; i++) { const v = check(); if (v) return v; await new Promise(r => setTimeout(r, 50)); } throw new Error('timeout'); };
  $('edit-tts').click();
  (await until(() => $('tab-custom'))).click();
  const method = await until(() => $('f-method'));
  method.value = 'speech'; fire(method, 'change');
  const endpoint = await until(() => $('f-endpoint'));
  endpoint.value = window.__mock + '/v1'; fire(endpoint, 'input');
  const key = $('f-key'); key.value = 'sk-fixture-key'; fire(key, 'input');
  const model = await until(() => $('f-model')), voice = await until(() => $('f-voice'));
  const kinds = [model.tagName, voice.tagName];
  model.value = 'breeze-tts-2'; fire(model, 'input');
  voice.value = 'voc_fixture'; fire(voice, 'input');
  const combos = [...document.querySelectorAll('.combo')].map(node => node.textContent);
  $('check-run').click();
  await until(() => document.querySelector('audio') || /失败|请检查/.test($('capability-list').textContent));
  const audio = !!document.querySelector('audio'), shown = $('capability-list').textContent.slice(0, 400);
  const collected = await window.__collect(true);
  await fetch('/save', { method: 'POST', body: JSON.stringify(collected) }).then(r => r.json());
  const tts = collected.services?.tts ?? {};
  return { kinds, combos, audio, shown, entry: tts.entry, method: tts.method, profile: tts.profiles?.['custom/speech'] ?? null };
}
async function reopenAndRead() {
  const $ = id => document.getElementById(id);
  const until = async check => { for (let i = 0; i < 300; i++) { const v = check(); if (v) return v; await new Promise(r => setTimeout(r, 50)); } throw new Error('timeout'); };
  const summary = $('capability-list').textContent;
  $('edit-tts').click();
  const model = await until(() => $('f-model')), voice = await until(() => $('f-voice'));
  return { summary, model: model.value, voice: voice.value, combos: [...document.querySelectorAll('.combo')].map(node => node.textContent) };
}

async function pickFromListAndSwitch() {
  const $ = id => document.getElementById(id), fire = (node, type) => node.dispatchEvent(new Event(type, { bubbles: true }));
  const until = async check => { for (let i = 0; i < 300; i++) { const v = check(); if (v) return v; await new Promise(r => setTimeout(r, 50)); } throw new Error('timeout'); };
  $('edit-tts').click();
  (await until(() => $('read-lists'))).click();
  // The model becomes a list once the service returned one.
  const select = await until(() => $('f-model')?.tagName === 'SELECT' && $('f-model'));
  const options = [...select.options].filter(option => option.value && !option.value.startsWith('\u0000')).map(option => option.value.split('\n').pop());
  const value = [...select.options].find(option => option.value.endsWith('\nbreeze-tts-3')).value;
  select.value = value; fire(select, 'change');
  $('check-run').click();
  await until(() => document.querySelector('audio') || /失败|请检查/.test($('capability-list').textContent));
  // Another service has its own settings; coming back shows the custom ones again.
  $('tab-provider').click();
  const service = await until(() => $('f-service'));
  service.value = 'siliconflow'; fire(service, 'change');
  const otherModel = (await until(() => $('f-model'))).value;
  $('tab-custom').click();
  const back = await until(() => $('f-model'));
  const collected = await window.__collect(true);
  return { options, otherModel, backModel: back.value.split('\n').pop(), backVoice: $('f-voice').value,
    profiles: Object.fromEntries(Object.entries(collected.services.tts.profiles).map(([key, profile]) => [key, { model: profile.model ?? '', voice: profile.voice ?? '' }])) };
}

// Electron main: open the page, run the first script, open the page again, run the second one.
const electronMain = `
const { app, BrowserWindow } = require('electron');
const fs = require('fs');
app.commandLine.appendSwitch('disable-gpu');
const { base, scripts } = JSON.parse(fs.readFileSync(process.env.PAGE_PLAN, 'utf8'));
const ready = "(async () => { for (let i = 0; i < 300; i++) { if (document.getElementById('edit-tts')) return true; await new Promise(r => setTimeout(r, 50)); } throw new Error('page did not render'); })()";
app.whenReady().then(async () => {
  const out = {};
  try {
    const win = new BrowserWindow({ show: false, webPreferences: { backgroundThrottling: false } });
    for (const [name, code] of scripts) {
      await win.loadURL(base + '/settings.html');
      await win.webContents.executeJavaScript(ready);
      out[name] = await win.webContents.executeJavaScript('(' + code + ')()');
    }
  } catch (error) { out.error = String(error && error.stack || error); }
  process.stdout.write('RESULT ' + JSON.stringify(out) + '\\n');
  app.exit(0);
});
`;

test('custom OpenAI-compatible TTS: typed model and voice reach 试听, survive saving and come back on reopen', { skip: !fs.existsSync(electron) && 'Electron not found (set ELECTRON_PATH)', timeout: 120000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'WeChatAgent speech page '));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  fs.mkdirSync(path.join(root, 'config'), { recursive: true });
  fs.writeFileSync(path.join(root, 'config/wechatagent.json'), JSON.stringify({ wechat: { whitelist: { private: ['123'], groups: [] } } }));
  const installer = new PluginInstaller(root);
  installer.install(installer.inspect({ name: 'speech-synthesis.zip', zip: packZip(packageFiles(path.resolve(import.meta.dirname, '../optional-extensions/speech-synthesis'))).toString('base64') }));
  installer.dispose();
  updatePlugin(root, 'speech-synthesis', { revision: configuration(root).revision, enabled: true, permissions: ['audio_read', 'audio_synthesize'], chats: ['wechat:private:123'], settings: {} });
  const runner = createSettingsActionRunner({ root, describe: () => ({ ui: { settings: { actions: ['models', 'check', 'check-input', 'credentials', 'validate', 'query-voice'] } } }) });
  t.after(() => runner.close());
  const packageRevision = scanPlugins(root).find(item => item.id === 'speech-synthesis').revision;

  // The OpenAI-compatible speech service: records what it is asked, answers with a 24 kHz mono WAV.
  const requests = [];
  const speech = http.createServer(async (req, res) => {
    const text = await body(req);
    requests.push({ method: req.method, url: req.url, authorization: req.headers.authorization, body: text ? JSON.parse(text) : null });
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ data: [{ id: 'breeze-tts-2' }, { id: 'breeze-tts-3' }] }));
    }
    if (req.method === 'POST' && req.url === '/v1/audio/speech') {
      res.writeHead(200, { 'Content-Type': 'audio/wav' });
      return res.end(waveFile(Buffer.alloc(24000 * 2, 5), 24000));
    }
    res.writeHead(404); res.end();
  });
  const speechPort = await listen(speech);
  t.after(() => new Promise(resolve => { speech.closeAllConnections(); speech.close(resolve); }));

  // The host side of the settings page: the page files, a page SDK, the saved settings (secrets masked),
  // the plugin's settings actions, and saving the way the host does (a blank secret keeps the saved one).
  const ui = path.join(root, 'plugins/speech-synthesis/ui');
  const saved = () => configuration(root).config.plugins['speech-synthesis'].settings ?? {};
  const sdk = `const json = (url, data) => fetch(url, { method: 'POST', body: JSON.stringify(data ?? null) }).then(r => r.json());
let collect;
window.__mock = 'http://127.0.0.1:${speechPort}';
window.__collect = enabled => collect({ enabled });
export default {
  info: async () => ({ runAllowed: true, mode: 'settings', enabled: true, chats: [{ key: 'wechat:private:123', name: '测试聊天' }] }),
  settings: { get: async () => ({ values: await json('/state'), schema: {} }) },
  actions: { call: (action, args) => json('/action', { action, args }) },
  on() { return () => {}; },
  onCollect(handler) { collect = handler; },
};`;
  const host = http.createServer(async (req, res) => {
    const send = (status, value, type = 'application/json') => { res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' }); res.end(type === 'application/json' ? JSON.stringify(value) : value); };
    try {
      const route = new URL(req.url, 'http://x').pathname;
      if (route === '/__sdk.mjs') return send(200, sdk, 'text/javascript');
      if (route === '/state') { const values = structuredClone(saved()); for (const name of SECRETS) if (values[name]) values[name] = ''; return send(200, values); }
      if (route === '/action') { const { action, args } = JSON.parse(await body(req)); return send(200, await runner.run('speech-synthesis', action, { packageRevision, args })); }
      if (route === '/save') {
        const next = JSON.parse(await body(req)), previous = saved();
        for (const name of SECRETS) if (!next[name] && previous[name]) next[name] = previous[name];
        updatePlugin(root, 'speech-synthesis', { revision: configuration(root).revision, enabled: true, permissions: ['audio_read', 'audio_synthesize'], chats: ['wechat:private:123'], settings: next });
        return send(200, { ok: true });
      }
      const file = path.join(ui, path.normalize(decodeURIComponent(route)));
      if (!file.startsWith(ui) || !fs.existsSync(file)) return send(404, {});
      const type = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.mjs': 'text/javascript' }[path.extname(file)] ?? 'application/octet-stream';
      return send(200, fs.readFileSync(file), type);
    } catch (error) { return send(500, { ok: false, message: String(error.message) }); }
  });
  const hostPort = await listen(host);
  t.after(() => new Promise(resolve => { host.closeAllConnections(); host.close(resolve); }));

  const mainFile = path.join(root, 'electron-main.cjs'), planFile = path.join(root, 'plan.json');
  fs.writeFileSync(mainFile, electronMain);
  fs.writeFileSync(planFile, JSON.stringify({ base: 'http://127.0.0.1:' + hostPort, scripts: [['first', fillAndListen.toString()], ['reopened', reopenAndRead.toString()], ['listed', pickFromListAndSwitch.toString()]] }));
  const output = await new Promise((resolve, reject) => {
    const child = spawn(electron, [mainFile], { env: (({ ELECTRON_RUN_AS_NODE, ...rest }) => ({ ...rest, PAGE_PLAN: planFile }))(process.env), windowsHide: true });
    let text = '';
    child.stdout.on('data', data => { text += data; });
    let errors = '';
    child.stderr.on('data', data => { errors += data; });
    child.on('close', () => { if (!text.includes('RESULT ')) text += '\nSTDERR ' + errors.slice(0, 1500); });
    const timer = setTimeout(() => { child.kill(); reject(new Error('Electron timed out')); }, 90000);
    child.on('close', () => { clearTimeout(timer); resolve(text); });
  });
  const line = output.split('\n').find(item => item.startsWith('RESULT '));
  assert(line, 'no result from Electron: ' + output.slice(0, 500));
  const result = JSON.parse(line.slice(7));
  assert.equal(result.error, undefined, result.error);

  // No candidates for a custom service: plain inputs, and nothing next to them reads "null".
  assert.deepEqual(result.first.kinds, ['INPUT', 'INPUT']);
  assert(result.first.combos.every(text => !text.includes('null')), JSON.stringify(result.first.combos));
  // 试听 used the unsaved, typed values, without reading any model list first.
  const synth = requests.filter(item => item.url === '/v1/audio/speech');
  assert.equal(synth.length, 2, JSON.stringify(requests.map(item => item.url)));
  assert.equal(synth[0].body.model, 'breeze-tts-2');
  assert.equal(synth[0].body.voice, 'voc_fixture');
  assert.equal(synth[0].authorization, 'Bearer sk-fixture-key');
  // Typing by hand needs no model list: the list was only read in the last phase, after the first 试听.
  assert(requests.findIndex(item => item.url.endsWith('/models')) > requests.indexOf(synth[0]));
  assert.equal(result.first.audio, true);
  // What the page handed to the host to save, and what was stored.
  assert.deepEqual([result.first.entry, result.first.method], ['custom', 'speech']);
  assert.equal(result.first.profile.model, 'breeze-tts-2');
  assert.equal(result.first.profile.voice, 'voc_fixture');
  assert.equal(result.first.profile.endpoint, 'http://127.0.0.1:' + speechPort + '/v1');
  const stored = saved();
  assert.equal(stored.services.tts.profiles['custom/speech'].model, 'breeze-tts-2');
  assert.equal(stored.services.tts.profiles['custom/speech'].voice, 'voc_fixture');
  assert.equal(stored.ttsKey, 'sk-fixture-key');
  // Reopened: both come back, and the summary names the service.
  assert.equal(result.reopened.model, 'breeze-tts-2');
  assert.equal(result.reopened.voice, 'voc_fixture');
  assert(result.reopened.combos.every(text => !text.includes('null')));
  assert.match(result.reopened.summary, /自定义 API/);
  // Picking from the list that was read updates the current settings, and 试听 uses it.
  assert.deepEqual(result.listed.options, ['breeze-tts-2', 'breeze-tts-3']);
  assert.deepEqual([synth[1].body.model, synth[1].body.voice], ['breeze-tts-3', 'voc_fixture']);
  // Each service and protocol keeps its own model and voice.
  assert.notEqual(result.listed.otherModel.split('\n').pop(), 'breeze-tts-3');
  assert.deepEqual([result.listed.backModel, result.listed.backVoice], ['breeze-tts-3', 'voc_fixture']);
  assert.deepEqual(result.listed.profiles['custom/speech'], { model: 'breeze-tts-3', voice: 'voc_fixture' });
  assert(Object.entries(result.listed.profiles).filter(([key]) => key !== 'custom/speech').every(([, profile]) => profile.model !== 'breeze-tts-3' && profile.voice !== 'voc_fixture'));
});
