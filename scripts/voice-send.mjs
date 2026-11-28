import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import { encodeVoice, validateSilk, voicePcm } from './decode-wechat-voice.mjs';
import {VoiceSynthesis,outputFeature} from './voice-synthesis.mjs';
import { inputSettings } from './input-sender.mjs';
import { capabilityCandidates } from '../packages/plugin-api/catalog.mjs';

const route = '/api/voice/send';
const textRoute = '/api/voice/send-text';
export const PLUGIN_RUNTIME_ROUTE = '/api/voice/plugin-runtime';
const maxWavBytes = 2 * 1024 * 1024;
const maxRequestBytes = 4 * Math.ceil(maxWavBytes / 3) + 1024;
const deliveryPattern = /^[A-Za-z0-9_-]{1,80}$/;
// Host-owned deliveries (Realtime turns, DSH voice replies) cannot be claimed by API callers.
const dialogueId = /^(?:realtime|dsh)-[a-f0-9]{64}$/;
const chatPattern = /^wechat:(private|group):([1-9][0-9]{0,15})$/;
const operationPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const nativeReceiptRoute = '/WeChatAgent/voice-deliveries/';
const bad = (code, status) => Object.assign(new Error(code), { code, status });
const sha256 = data => crypto.createHash('sha256').update(data).digest('hex');
const localId = value => Number.isSafeInteger(Number(value)) && /^[1-9][0-9]*$/.test(String(value));
const serverId = value => /^[1-9][0-9]{0,31}$/.test(String(value));
const fingerprintWindowMs = 60000;
// Foreground recording: how long a submitted clip is looked for, and how long one send
// call waits for it before answering "pending".
const recordedReceiptMs = 60000;
const recordedReceiptWaitMs = 8000;
const recordedFullCoverage = 0.9;

// Level contour of 16 kHz mono PCM, one byte per 50 ms (dB, 0..90). The reader computes
// the same contour for a recorded clip and compares the two.
export function voiceEnvelope(pcm) {
  const frame = 800, count = Math.floor(pcm.length / 2 / frame), levels = Buffer.alloc(count);
  for (let index = 0; index < count; index++) {
    let total = 0;
    for (let offset = index * frame * 2, end = offset + frame * 2; offset < end; offset += 2) {
      const value = pcm.readInt16LE(offset);
      total += value * value;
    }
    levels[index] = Math.min(90, Math.floor(20 * Math.log10(Math.sqrt(total / frame) + 1) + 0.5));
  }
  return levels;
}
const recordTime = value => Number.isSafeInteger(value) && value > 0 ? value : undefined;
// A console trial to the file transfer helper: the one recording allowed before WeChat's
// recording input has been proven, because its receipt is what proves it.
export const trialDelivery = /^trial-[a-f0-9]{32}$/;
// Who may receive a foreground recording, decided from the live configuration every time it is asked:
//   - the file transfer helper: anything (trials, replies, API sends);
//   - a whitelisted private chat that an enabled speech-recognition plugin (voice-input-v1) is
//     authorized for: model replies (DSH and Realtime deliveries) only;
//   - a private chat in input.voiceTestTargets: console/API trials only.
// purpose: 'trial' | 'reply' | 'send'. Returns '' when allowed, otherwise the refusal code.
export function desktopVoiceProblem(root, project, { wxid, kind, target, purpose }) {
  if (wxid === 'filehelper') return '';
  if (kind !== 'private') return 'INPUT_VOICE_FILEHELPER_ONLY';
  if (!(project?.wechat?.whitelist?.private ?? []).map(String).includes(String(target))) return 'INPUT_TARGET_NOT_ALLOWED';
  if (purpose === 'trial') {
    try { return inputSettings(project, root).voiceTestTargets.includes(String(target)) ? '' : 'INPUT_VOICE_FILEHELPER_ONLY'; }
    catch { return 'INPUT_VOICE_FILEHELPER_ONLY'; }
  }
  if (purpose === 'reply') return capabilityCandidates(root, 'voice.transcribe@1', 'wechat:private:' + target).length ? '' : 'INPUT_VOICE_NOT_AUTHORIZED';
  return 'INPUT_VOICE_FILEHELPER_ONLY';
}
const voicePurpose = deliveryId => trialDelivery.test(deliveryId) ? 'trial' : dialogueId.test(deliveryId) ? 'reply' : 'send';

// Receipt results that say something about WeChat's recording input.
const routeFailures = new Set(['VOICE_RECEIPT_NOT_FOUND', 'VOICE_RECEIPT_OTHER_VOICE']);

function applyNativeMapping(job, mapping) {
  if (!job.receiptAccount || mapping?.operationId !== job.operationId || mapping.target !== job.wxid) return false;
  if (mapping.state === 'accepted' && mapping.ret === 0 && !job.submitted) {
    job.submitted = true;
    return true;
  }
  if (mapping.state === 'rejected' && mapping.ret === 1 && !job.submitted && !job.rejected) {
    job.rejected = true;
    return true;
  }
  return false;
}

function replaceFile(file, value) {
  const temp = file + '.' + crypto.randomUUID() + '.tmp';
  try {
    fs.writeFileSync(temp, value, { flag: 'wx', flush: true, mode: 0o600 });
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

function json(res, status, body) {
  if (res.destroyed) return;
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'close' });
  res.end(JSON.stringify(body));
}

async function readUpload(req, textOnly) {
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw bad('VOICE_JSON_REQUIRED', 415);
  }
  const limit = textOnly ? 32 * 1024 : maxRequestBytes;
  if (Number(req.headers['content-length']) > limit) throw bad('VOICE_TOO_LARGE', 413);
  const timer = setTimeout(() => req.destroy(), 10000);
  timer.unref();
  let size = 0;
  const chunks = [];
  try {
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      size += chunk.length;
      if (size > limit) throw bad('VOICE_TOO_LARGE', 413);
      chunks.push(chunk);
    }
  } finally {
    clearTimeout(timer);
  }
  let data;
  try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw bad('VOICE_INVALID_REQUEST', 400); }
  const { conversationKey, deliveryId, wavBase64, text } = data ?? {};
  const chat = typeof conversationKey === 'string' && chatPattern.exec(conversationKey);
  if (!chat || !Number.isSafeInteger(Number(chat[2])) || typeof deliveryId !== 'string' || !deliveryPattern.test(deliveryId) ||
      dialogueId.test(deliveryId)) {
    throw bad('VOICE_INVALID_REQUEST', 400);
  }
  if (textOnly) {
    if (wavBase64 !== undefined || typeof text !== 'string' || !text.trim() || text.length > 4096) {
      throw bad('VOICE_TTS_INVALID_TEXT', 400);
    }
    return {deliveryId, kind: chat[1], target: chat[2], text: text.trim()};
  }
  if (text !== undefined || typeof wavBase64 !== 'string' || !wavBase64.length || wavBase64.length % 4 ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(wavBase64)) throw bad('VOICE_INVALID_REQUEST', 400);
  const wav = Buffer.from(wavBase64, 'base64');
  if (wav.length > maxWavBytes) throw bad('VOICE_TOO_LARGE', 413);
  if (wav.toString('base64') !== wavBase64) throw bad('VOICE_INVALID_REQUEST', 400);
  return { deliveryId, kind: chat[1], target: chat[2], wav };
}

export class VoiceSend {
  constructor(adapter) {
    this.adapter = adapter;
    this.tokenFile = path.join(adapter.directory, 'state', 'voice-send.token');
    this.directory = path.join(adapter.directory, 'state', 'voice-deliveries');
    this.synthesis = new VoiceSynthesis(adapter.directory, {fetchImpl: adapter.fetch});
    this.active = new Set();
    this.receiptPolls = new Set();
    this.requests = 0;
    this.recordedWaitMs = recordedReceiptWaitMs;
  }

  handle(req, res) {
    if (req.url !== PLUGIN_RUNTIME_ROUTE && req.url !== route && req.url !== textRoute && !req.url?.startsWith(route + '/')) return false;
    void this.request(req, res).catch(error => {
      const status = error.status ?? (error.message === 'TARGET_MAPPING_AMBIGUOUS_OR_MISSING' ? 409 : 503);
      const code = typeof error.code === 'string' && error.code.startsWith('VOICE_') ? error.code : 'VOICE_BACKEND_UNAVAILABLE';
      json(res, status, { error: code });
    });
    return true;
  }

  authorized(header) {
    const supplied = /^Bearer ([a-f0-9]{64})$/.exec(header ?? '')?.[1];
    if (!supplied) return false;
    let token;
    try { token = fs.readFileSync(this.tokenFile, 'utf8').trim(); }
    catch (error) { if (error.code === 'ENOENT') return false; throw error; }
    return /^[a-f0-9]{64}$/.test(token) &&
      crypto.timingSafeEqual(Buffer.from(token, 'hex'), Buffer.from(supplied, 'hex'));
  }

  async request(req, res) {
    if (!this.authorized(req.headers.authorization)) throw bad('VOICE_UNAUTHORIZED', 401);
    if (req.url === PLUGIN_RUNTIME_ROUTE) return this.requestPluginRuntime(req,res);
    const textOnly = req.url === textRoute;
    const id = req.url === route || textOnly ? null : req.url.slice(route.length + 1);
    if (id !== null && !deliveryPattern.test(id)) throw bad('VOICE_INVALID_REQUEST', 400);
    if (req.method !== (id === null ? 'POST' : 'GET')) throw bad('VOICE_METHOD_NOT_ALLOWED', 405);
    if (this.requests >= 4) throw bad('VOICE_SENDER_BUSY', 429);
    this.requests++;
    try {
      const upload = id === null ? await readUpload(req, textOnly) : null;
      const deliveryId = id ?? upload.deliveryId;
      if (this.active.has(deliveryId)) throw bad('VOICE_SENDER_BUSY', 429);
      this.active.add(deliveryId);
      try {
        const job = this.load(deliveryId);
        if (!job && !upload) throw bad('VOICE_DELIVERY_NOT_FOUND', 404);
        const result = job ? await this.status(job, upload) : textOnly ? await this.sendText(upload) : await this.send(upload);
        json(res, result.status === 'pending' ? 202 : 200, result);
      } finally {
        this.active.delete(deliveryId);
      }
    } finally {
      this.requests--;
    }
  }

  async requestPluginRuntime(req,res) {
    if(req.method==='GET')return json(res,200,this.synthesis.runtimeStatus());
    if(req.method!=='POST')throw bad('VOICE_METHOD_NOT_ALLOWED',405);
    if(this.adapter.stopped)throw bad('VOICE_BACKEND_UNAVAILABLE',503);
    if(this.requests>=4)throw bad('VOICE_SENDER_BUSY',429);
    req.resume();
    this.requests++;
    try{
      this.adapter.reload();
      const {account}=await this.adapter.checkNative();
      if(this.adapter.stopped)throw bad('VOICE_BACKEND_UNAVAILABLE',503);
      const runtime=await this.synthesis.runtimeFor(account);
      return json(res,200,await runtime.applyChanges());
    }finally{this.requests--;}
  }

  file(deliveryId) {
    return path.join(this.directory, sha256(deliveryId) + '.json');
  }

  load(deliveryId) {
    try {
      const job = JSON.parse(fs.readFileSync(this.file(deliveryId), 'utf8'));
      if (job.deliveryId !== deliveryId || job.version !== 1 || !operationPattern.test(job.operationId) ||
          !chatPattern.test('wechat:' + job.kind + ':' + job.target) || !Array.isArray(job.baseline) ||
          !Number.isSafeInteger(job.startedAt) || !Number.isSafeInteger(job.deadline) ||
          (job.localId !== undefined && !localId(job.localId)) ||
          (job.desktopState !== undefined && !['recording', 'submitted', 'unknown'].includes(job.desktopState)) ||
          (job.silkSha256 !== undefined && !/^[a-f0-9]{64}$/.test(job.silkSha256))) throw bad('VOICE_STATE_INVALID', 503);
      return job;
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }

  save(job, create = false) {
    fs.mkdirSync(this.directory, { recursive: true });
    const dest = this.file(job.deliveryId);
    if (create) {
      try { fs.writeFileSync(dest, JSON.stringify(job), { flag: 'wx', flush: true, mode: 0o600 }); }
      catch (error) {
        if (error.code === 'EEXIST') throw bad('VOICE_SENDER_BUSY', 429);
        throw error;
      }
      return;
    }
    replaceFile(dest, JSON.stringify(job));
  }

  fingerprintFile(job) {
    return path.join(this.directory, 'content-claims', sha256(JSON.stringify([job.receiptAccount ?? job.senderAccount, job.wxid, job.silkSha256])));
  }

  reserveFingerprint(job) {
    const file = this.fingerprintFile(job);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const options = { flag: 'wx', flush: true, mode: 0o600 };
    try { fs.writeFileSync(file, job.deliveryId, options); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const previous = this.load(fs.readFileSync(file, 'utf8'));
      if (previous && this.fingerprintFile(previous) === file && this.ownsUniqueFingerprint(previous) &&
          (previous.rejected || previous.confirmed && job.baseline.includes(previous.localId))) {
        replaceFile(file, job.deliveryId);
        return;
      }
      // An unresolved earlier send makes these bytes ambiguous for both deliveries.
      try { fs.writeFileSync(file + '.multiple', '', options); }
      catch (markerError) { if (markerError.code !== 'EEXIST') throw markerError; }
    }
  }

  ownsUniqueFingerprint(job) {
    if (!job.silkSha256) return false;
    const file = this.fingerprintFile(job);
    try { if (fs.readFileSync(file, 'utf8') !== job.deliveryId) return false; }
    catch (error) { if (error.code === 'ENOENT') return false; throw error; }
    try { fs.statSync(file + '.multiple'); return false; }
    catch (error) { if (error.code === 'ENOENT') return true; throw error; }
  }

  checkAllowed(kind, target) {
    this.adapter.reload();
    if (this.adapter.stopped) throw bad('VOICE_BACKEND_UNAVAILABLE', 503);
    if (!this.adapter.allowed(kind, target)) throw bad('VOICE_CONVERSATION_NOT_ALLOWED', 403);
  }

  async identity(kind, target, job, { cached = false } = {}) {
    this.checkAllowed(kind, target);
    const { account, senderAccount, receiptAccount, voiceSenderWxid, voiceSend, voiceTrial, voiceRoute, voiceTransport, voiceTargets } =
      await (cached && this.adapter.cachedNative ? this.adapter.cachedNative() : this.adapter.checkNative());
    const wxid = await this.adapter.resolveTarget(kind, target);
    this.checkAllowed(kind, target);
    if (job?.transport && job.transport !== (voiceTransport ?? 'native')) throw bad('VOICE_BACKEND_CHANGED', 409);
    if (job && (job.account !== account || job.wxid !== wxid || job.senderAccount && job.senderAccount !== senderAccount ||
        job.receiptAccount && job.receiptAccount !== receiptAccount)) {
      throw bad('VOICE_ACCOUNT_OR_TARGET_CHANGED', 409);
    }
    if (voiceTargets && !voiceTargets.includes(wxid)) {
      throw bad('VOICE_HOOK_TARGET_NOT_ALLOWED', 403);
    }
    return { account, senderAccount, receiptAccount, voiceSenderWxid, wxid, voiceSend, voiceTrial: voiceTrial === true, voiceRoute, voiceTransport: voiceTransport ?? 'native' };
  }

  async sendText({deliveryId, kind, target, text}) {
    return this.generateAndSend({deliveryId, kind, target, text});
  }

  // Whether this chat can receive a synthesized voice reply right now.
  // Asked before every model turn, under a short time limit, so it uses the sender's last health
  // check instead of starting a new one (in input mode that would start a worker and wait for the
  // desktop lock). The send itself checks everything again. A "no" carries its reason.
  async capability(kind, target) {
    let identity;
    try { identity = await this.identity(kind, target, undefined, { cached: true }); }
    catch (error) {
      const code = error?.code ?? error?.message;
      return {voice: false, reason: /^[A-Z][A-Z0-9_]{2,79}$/.test(code ?? '') ? code : 'SENDER_UNAVAILABLE'};
    }
    if (!identity.voiceSend) {
      const why = identity.voiceTransport === 'desktop' ? this.adapter.status?.foreground_voice_error : '';
      return {voice: false, reason: /^[A-Z][A-Z0-9_]{2,79}$/.test(why ?? '') ? why : 'VOICE_UNSUPPORTED'};
    }
    // The same rule as the send itself, for a model reply in this chat.
    if (identity.voiceTransport === 'desktop') {
      this.adapter.reload();
      const problem = desktopVoiceProblem(this.adapter.directory, this.adapter.project, { wxid: identity.wxid, kind, target, purpose: 'reply' });
      if (problem) return {voice: false, reason: problem};
    }
    const plugins = this.synthesis.candidates('wechat:' + kind + ':' + target, outputFeature).length;
    return plugins === 1 ? {voice: true} : {voice: false, reason: plugins ? 'VOICE_TTS_PLUGIN_CONFLICT' : 'VOICE_TTS_PLUGIN_DISABLED'};
  }

  // A DSH reply chosen as voice. The bridge's 64-hex delivery ID names one
  // logical reply; retries query the same delivery. fallback is true only when
  // nothing was submitted, so the caller may send the same text once instead.
  async speakReply({kind, target, text, deliveryId}) {
    const id = 'dsh-' + deliveryId;
    if (!dialogueId.test(id) || typeof text !== 'string' || !text.trim() || text.length > 4096) throw bad('VOICE_INVALID_REQUEST', 400);
    if (this.active.has(id)) return {deliveryId: id, status: 'pending'};
    this.active.add(id);
    const submitted = () => {
      const job = this.load(id);
      return !!job && !!(job.submitted || job.localId || job.confirmed || job.synthesisState === 'ready' && !job.rejected);
    };
    try {
      const job = this.load(id);
      let result;
      if (job) {
        if (job.kind !== kind || job.target !== target || job.textSha256 !== sha256(text.trim())) throw bad('VOICE_DELIVERY_ID_CONFLICT', 409);
        result = await this.status(job, null);
      } else {
        try { result = await this.generateAndSend({deliveryId: id, kind, target, text: text.trim()}); }
        catch (error) {
          const code = typeof error.code === 'string' && error.code.startsWith('VOICE_') ? error.code : 'VOICE_BACKEND_UNAVAILABLE';
          return {deliveryId: id, status: 'rejected', error: code, fallback: !submitted()};
        }
        if (result.status === 'pending') this.followReceipt(id);
      }
      return {...result, fallback: result.status === 'rejected' && !submitted()};
    } finally {
      this.active.delete(id);
    }
  }

  followReceipt(deliveryId) {
    if (this.adapter.stopped || this.receiptPolls.size >= 8) return;
    const controller = new AbortController();
    this.adapter.controllers.add(controller);
    const task = this.pollReceipt(deliveryId, controller.signal).catch(() => {}).finally(() => {
      this.adapter.controllers.delete(controller);
      this.receiptPolls.delete(task);
    });
    this.receiptPolls.add(task);
  }

  async pollReceipt(deliveryId, signal) {
    const initial = this.load(deliveryId);
    while (initial && !signal.aborted && Date.now() < initial.deadline) {
      await sleep(800, undefined, {signal});
      if (signal.aborted || this.active.has(deliveryId)) continue;
      this.active.add(deliveryId);
      try {
        const job = this.load(deliveryId);
        if (!job || (await this.status(job, null)).status !== 'pending') return;
      } catch (error) {
        if (signal.aborted || [403, 409].includes(error.status)) return;
      } finally {
        this.active.delete(deliveryId);
      }
    }
  }

  async close() {
    await this.synthesis.close();
    await Promise.allSettled(this.receiptPolls);
  }

  // Text-to-voice through the chat's voice-output-v1 plugin, then the native send.
  desktopTarget(identity, kind, target, deliveryId) {
    this.adapter.reload();
    return !desktopVoiceProblem(this.adapter.directory, this.adapter.project, { wxid: identity.wxid, kind, target, purpose: voicePurpose(deliveryId) });
  }

  // Replies need a proven route; a desktop trial needs only the cable and the switch.
  mayRecord(identity, deliveryId) {
    return identity.voiceSend || identity.voiceTransport === 'desktop' && identity.voiceTrial && trialDelivery.test(deliveryId);
  }

  async generateAndSend({deliveryId, kind, target, text}, permitted = () => true) {
    const identity = await this.identity(kind, target);
    if (!this.mayRecord(identity, deliveryId)) throw bad(identity.voiceTrial ? 'VOICE_ROUTE_UNVERIFIED' : 'VOICE_UNSUPPORTED', identity.voiceTrial ? 409 : 501);
    if (identity.voiceTransport === 'desktop' && !this.desktopTarget(identity, kind, target, deliveryId)) throw bad('VOICE_FILEHELPER_ONLY', 403);
    if (!permitted()) throw bad('VOICE_TTS_PERMISSION_CHANGED', 403);
    const key = 'wechat:' + kind + ':' + target;
    const selected = this.synthesis.selected(key, outputFeature);
    const startedAt = Date.now();
    const job = {
      version: 1, deliveryId, kind, target, account: identity.account, wxid: identity.wxid,
      senderAccount: identity.senderAccount, receiptAccount: identity.receiptAccount,
      transport: identity.voiceTransport, operationId: crypto.randomUUID(),
      ...(text === undefined ? {} : {textSha256: sha256(text)}),
      synthesisState: 'synthesizing', durationMs: 0, startedAt, deadline: startedAt + 35000, baseline: [],
    };
    this.save(job, true);
    try {
      const {wav, allowed} = await this.synthesis.generate({account: identity.account, key, text, selected, feature: outputFeature});
      return await this.send({deliveryId, kind, target, wav}, job, () => allowed() && permitted());
    } catch (error) {
      if (job.synthesisState === 'synthesizing') {
        job.synthesisState = 'failed';
        job.synthesisError = /^VOICE_[A-Z_]{1,55}$/.test(error.code) ? error.code : 'VOICE_TTS_FAILED';
        this.save(job);
      }
      throw error;
    }
  }

  async send({ deliveryId, kind, target, wav }, prepared, authorized = () => true) {
    const adapter = this.adapter;
    const identity = await this.identity(kind, target, prepared);
    if (!this.mayRecord(identity, deliveryId)) throw bad(identity.voiceTrial ? 'VOICE_ROUTE_UNVERIFIED' : 'VOICE_UNSUPPORTED', identity.voiceTrial ? 409 : 501);
    if (prepared && prepared.transport !== identity.voiceTransport) throw bad('VOICE_BACKEND_CHANGED', 409);
    const desktop = identity.voiceTransport === 'desktop';
    if (desktop && !this.desktopTarget(identity, kind, target, deliveryId)) throw bad('VOICE_FILEHELPER_ONLY', 403);
    const pcm = desktop ? voicePcm(wav) : null;
    if (pcm && pcm.length > 59 * 32000) throw bad('VOICE_DESKTOP_DURATION_LIMIT', 400);
    const encoded = desktop ? null : await encodeVoice(wav);
    const audio = desktop ? { pcmBase64: pcm.toString('base64'), durationMs: Math.ceil(pcm.length / 32) }
      : { silkBase64: encoded.silk.toString('base64'), durationMs: encoded.durationMs };
    const key = kind + ':' + target;
    if (adapter.targetsSending.has(key) || adapter.targetsSending.size >= (adapter.hook.maxConcurrentSends ?? 4)) {
      throw bad('VOICE_SENDER_BUSY', 429);
    }
    adapter.targetsSending.add(key);
    try {
      const rows = await adapter.messages(identity.wxid);
      const current = await this.identity(kind, target, identity);
      if (!this.mayRecord(current, deliveryId)) throw bad(current.voiceTrial ? 'VOICE_ROUTE_UNVERIFIED' : 'VOICE_UNSUPPORTED', current.voiceTrial ? 409 : 501);
      if (current.voiceTransport !== identity.voiceTransport) throw bad('VOICE_BACKEND_CHANGED', 409);
      if (!authorized()) throw bad('VOICE_TTS_PERMISSION_CHANGED', 403);
      const startedAt = Date.now();
      const job = {
        ...prepared,
        version: 1, deliveryId, kind, target, account: current.account, wxid: current.wxid,
        operationId: prepared?.operationId ?? crypto.randomUUID(), sha256: sha256(wav), durationMs: audio.durationMs, startedAt,
        transport: current.voiceTransport,
        senderAccount: current.senderAccount, receiptAccount: current.receiptAccount,
        deadline: startedAt + (desktop ? 75000 : (adapter.receiptOverride ?? adapter.hook.receiptTimeoutMs ?? 18000)),
        baseline: rows.map(row => row.localId).filter(localId).map(String),
      };
      if (prepared) job.synthesisState = 'ready';
      if (job.receiptAccount) {
        const { start, end } = validateSilk(encoded.silk);
        job.silkSha256 = sha256(encoded.silk.subarray(start, end));
        job.baselineServerIds = rows.map(row => String(row.serverId)).filter(serverId);
      }
      if (desktop) {
        // Saved before the record key is pressed: what was in the chat, whose reader
        // account this is, and the level contour of the clip. After a crash this record
        // says "a recording may have been sent"; it is never recorded a second time.
        job.baselineServerIds = rows.map(row => String(row.serverId)).filter(serverId);
        job.readerAccount = adapter.ownWxid;
        job.envelope = voiceEnvelope(pcm).toString('base64url');
        job.desktopState = 'recording';
        // How WeChat's input was known when this clip was recorded.
        job.voiceRoute = current.voiceRoute || undefined;
      }
      this.save(job, !prepared);
      if (prepared) prepared.synthesisState = 'ready';
      if (job.silkSha256) this.reserveFingerprint(job);
      let result;
      try {
        result = await adapter.native('/SendVoiceMsg', {
          wxidorgid: job.wxid, operationId: job.operationId, ...audio, ...(desktop ? { voicePurpose: voicePurpose(deliveryId) } : {}),
          ...(current.voiceSenderWxid ? {accountWxid: current.voiceSenderWxid} : {}),
        }, job.senderAccount ?? job.account);
      } catch (error) {
        if (/^API_HTTP_(400|401|403|409|413|429)$/.test(error.message)) {
          // Refused before the record key went down: nothing was sent.
          job.rejected = true;
          if (/^[A-Z][A-Z0-9_]{2,79}$/.test(error.senderCode ?? '')) job.rejectionCode = error.senderCode;
        } else if (desktop) {
          // The key was pressed, or the worker was lost: a clip may be on its way.
          job.desktopState = 'unknown';
          if (/^[A-Z][A-Z0-9_]{2,79}$/.test(error.senderCode ?? '')) job.interruption = error.senderCode;
          job.recordStartedAt = recordTime(error.detail?.recordStartedAt);
          job.recordEndedAt = recordTime(error.detail?.recordEndedAt);
        }
      }
      if (job.receiptAccount) applyNativeMapping(job, result);
      else {
        if (Number.isInteger(result?.ret) && result.ret !== 0) job.rejected = true;
        if (result?.ret === 0 && localId(result.localId)) job.localId = String(result.localId);
      }
      if (desktop && !job.rejected) {
        if (result?.ret === 0) {
          job.submitted = true;
          job.desktopState = 'submitted';
          job.recordStartedAt = recordTime(result.recordStartedAt);
          job.recordEndedAt = recordTime(result.recordEndedAt);
        } else job.desktopState = 'unknown';
        job.submittedAt = Date.now();
        job.deadline = job.submittedAt + (adapter.receiptOverride ?? recordedReceiptMs);
      }
      if (job.rejected || job.localId || job.submitted || desktop) this.save(job);
      if (desktop && !job.rejected) {
        // A recording usually reaches the database within a few seconds.
        const until = Math.min(job.deadline, Date.now() + this.recordedWaitMs);
        while (!job.confirmed && !adapter.stopped) {
          await this.checkRecordedReceipt(job);
          if (job.confirmed || job.localId || Date.now() + 800 >= until) break;
          await sleep(800);
        }
        this.noteRoute(job);
      }
      return this.response(job);
    } finally {
      adapter.targetsSending.delete(key);
    }
  }

  async status(job, upload) {
    const identity = await this.identity(job.kind, job.target, job);
    const sameInput = !upload || (upload.text === undefined
      ? !job.textSha256 && sha256(upload.wav) === job.sha256
      : sha256(upload.text) === job.textSha256);
    if (upload && (upload.kind !== job.kind || upload.target !== job.target || !sameInput)) {
      throw bad('VOICE_DELIVERY_ID_CONFLICT', 409);
    }
    if (job.rejected || job.confirmed || ['synthesizing', 'failed'].includes(job.synthesisState)) return this.response(job);
    const transport = job.transport ?? 'native';
    const needsMapping = !job.localId && transport === 'native';
    if (needsMapping && identity.voiceSend && identity.voiceTransport === transport) {
      // A lost submit response is recovered by reading the backend's operation mapping.
      const mapping = await this.adapter.native(nativeReceiptRoute + job.operationId, undefined, job.senderAccount ?? job.account).catch(() => null);
      if (mapping?.operationId === job.operationId) {
        if (job.receiptAccount) {
          if (applyNativeMapping(job, mapping)) this.save(job);
        } else if (localId(mapping.localId)) {
          job.localId = String(mapping.localId);
          this.save(job);
        }
      }
    }
    if (transport === 'desktop') {
      // Only the original receipt is looked for; this path never records again.
      if (!job.localId) await this.checkRecordedReceipt(job);
      this.noteRoute(job);
      return this.response(job);
    }
    if (!job.localId) {
      if (!job.rejected && job.submitted && job.silkSha256) await this.checkContentReceipt(job);
      return this.response(job);
    }
    if (job.baseline.includes(job.localId)) return this.response(job);
    const rows = await this.adapter.messages(job.wxid);
    const matching = rows.filter(row => (row.isSend === 1 || row.isSend === true) && row.localType === 34 &&
      String(row.localId) === job.localId && Number(row.createTime) >= Math.floor(job.startedAt / 1000));
    if (matching.length === 1 && serverId(matching[0].serverId) &&
        !job.baselineServerIds?.includes(String(matching[0].serverId))) {
      await this.identity(job.kind, job.target, job);
      this.confirm(job);
    }
    return this.response(job);
  }

  async checkContentReceipt(job) {
    if (!this.ownsUniqueFingerprint(job)) return;
    const after = Math.floor(job.startedAt / 1000);
    const before = Math.floor(Math.min(job.deadline, job.startedAt + fingerprintWindowMs) / 1000);
    const query = new URLSearchParams({
      talker: job.wxid, account: job.receiptAccount ?? job.senderAccount, digest: job.silkSha256,
      after: String(after), before: String(before), baseline: job.baseline.join(','),
    });
    const result = await this.adapter.reader('/api/v1/outgoing-voice-receipt?' + query).catch(() => null);
    const match = result?.match;
    if (!match || !localId(match.localId) || job.baseline.includes(String(match.localId)) ||
        !serverId(match.serverId) || job.baselineServerIds?.includes(String(match.serverId)) ||
        !Number.isSafeInteger(match.createTime) ||
        match.createTime < after || match.createTime > before) return;
    await this.identity(job.kind, job.target, job);
    if (!this.ownsUniqueFingerprint(job)) return;
    job.localId = String(match.localId);
    job.serverMessageId = String(match.serverId);
    this.confirm(job);
  }

  // What a foreground clip proves about WeChat's recording input. Found with matching audio
  // (whole or cut short): WeChat records from CABLE Output. A normal recording that produced
  // no message, or a message with other audio, when the search is over: it does not, or the
  // shortcut is wrong. Interrupted recordings prove nothing either way.
  noteRoute(job) {
    if (job.transport !== 'desktop' || job.routeNoted || job.rejected) return;
    let state, reason;
    if ((job.confirmed || job.truncated) && job.receiptSource === 'recorded-audio') state = 'verified';
    else if (job.desktopState === 'submitted' && Date.now() >= job.deadline && routeFailures.has(job.receiptNote)) [state, reason] = ['failed', job.receiptNote];
    else return;
    let executable;
    try { executable = inputSettings(this.adapter.project, this.adapter.directory).wechatExecutable; } catch { return; }
    const file = path.join(this.adapter.directory, 'state', 'input', 'voice-route.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    replaceFile(file, JSON.stringify({ version: 1, executable, account: job.account, state, ...(reason ? { reason } : {}),
      systemRoute: job.voiceRoute === 'system' ? 'cable' : 'physical', at: Date.now(), deliveryId: job.deliveryId }));
    job.routeNoted = true;
    this.save(job);
  }

  claimFile(job, messageId) {
    return path.join(this.directory, 'recorded-claims', sha256(JSON.stringify([job.account, job.wxid, String(messageId)])));
  }

  // The receipt of a foreground recording. A new voice message at about the right time
  // proves nothing: the user may have sent one by hand. The reader decodes each new
  // outgoing voice message of this account in this chat and compares its level contour
  // with the clip that was played; it must be the only clear match, have a new local ID
  // and a non-zero server ID, and must not belong to another delivery.
  async checkRecordedReceipt(job) {
    if (job.transport !== 'desktop' || job.rejected || job.confirmed || job.localId || !job.desktopState || !job.envelope ||
        !job.readerAccount || this.adapter.ownWxid !== job.readerAccount) return;
    const note = code => { if (job.receiptNote !== code) { job.receiptNote = code; this.save(job); } };
    // Under a second and a half there is too little audio to tell one clip from another.
    if (Buffer.from(job.envelope, 'base64url').length < 30) return note('VOICE_RECEIPT_TOO_SHORT');
    const from = job.recordStartedAt ?? job.startedAt;
    const to = job.recordEndedAt ?? job.submittedAt ?? job.startedAt + 80000;
    const after = Math.floor(from / 1000) - 2, before = Math.floor(to / 1000) + 30;
    const query = new URLSearchParams({
      // Padded, so a strict base64 decoder accepts it as well.
      talker: job.wxid, account: job.readerAccount, envelope: job.envelope + '='.repeat((4 - job.envelope.length % 4) % 4),
      after: String(after), before: String(before), baseline: job.baseline.slice(-100).join(','),
    });
    let refused = false;
    const result = await this.adapter.reader('/api/v1/recorded-voice-receipt?' + query).catch(error => { refused = /^API_HTTP_4\d\d$/.test(error?.message ?? ''); return null; });
    // The reader refused the question itself: say so instead of waiting silently.
    if (!result) return refused ? note('VOICE_RECEIPT_QUERY_REJECTED') : undefined;
    const match = result.match;
    if (!match) {
      const reasons = { none: 'VOICE_RECEIPT_NOT_FOUND', mismatch: 'VOICE_RECEIPT_OTHER_VOICE', ambiguous: 'VOICE_RECEIPT_AMBIGUOUS',
        unreadable: 'VOICE_RECEIPT_AUDIO_PENDING', 'no-server-id': 'VOICE_RECEIPT_SERVER_PENDING' };
      if (reasons[result.reason]) note(reasons[result.reason]);
      return;
    }
    if (!localId(match.localId) || job.baseline.includes(String(match.localId)) ||
        !serverId(match.serverId) || job.baselineServerIds?.includes(String(match.serverId)) ||
        !Number.isSafeInteger(match.createTime) || match.createTime < after || match.createTime > before ||
        typeof match.coverage !== 'number') return;
    await this.identity(job.kind, job.target, job);
    // One message confirms one delivery.
    const claim = this.claimFile(job, match.localId);
    fs.mkdirSync(path.dirname(claim), { recursive: true });
    try { fs.writeFileSync(claim, job.deliveryId, { flag: 'wx', flush: true, mode: 0o600 }); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (fs.readFileSync(claim, 'utf8') !== job.deliveryId) return note('VOICE_RECEIPT_CLAIMED');
    }
    job.localId = String(match.localId);
    job.serverMessageId = String(match.serverId);
    job.receiptSource = 'recorded-audio';
    job.recordedMs = Number.isSafeInteger(match.durationMs) ? match.durationMs : undefined;
    if (match.coverage < recordedFullCoverage) {
      // The message exists but holds only part of the clip: sent, and cut short.
      job.truncated = true;
      job.receiptNote = 'VOICE_RECEIPT_TRUNCATED';
      this.save(job);
      return;
    }
    delete job.receiptNote;
    this.confirm(job);
  }

  confirm(job) {
    job.confirmed = true;
    this.save(job);
    this.adapter.status.confirmed_sends++;
  }

  response(job) {
    const result = { deliveryId: job.deliveryId, durationMs: job.durationMs };
    if (job.synthesisState === 'failed') return {...result, status: 'rejected', error: job.synthesisError};
    if (job.rejected) return { ...result, status: 'rejected', error: 'VOICE_NATIVE_REJECTED', ...(job.rejectionCode ? { reason: job.rejectionCode } : {}) };
    if (job.confirmed) return {
      ...result, status: 'confirmed', messageId: job.localId, receipt: 'wechat-server-id',
      ...(job.serverMessageId ? { serverMessageId: job.serverMessageId, receiptSource: job.receiptSource ?? 'silk-sha256' } : {}),
    };
    // Foreground recording: say whether the key was released normally ("submitted") or the
    // recording was interrupted ("unknown"), and what the receipt search has found so far.
    const recording = job.desktopState ? {
      submitState: job.desktopState === 'submitted' ? 'submitted' : 'unknown',
      ...(job.interruption ? { interruption: job.interruption } : {}),
      ...(job.receiptNote ? { receiptNote: job.receiptNote } : {}),
      ...(job.truncated ? { truncated: true, messageId: job.localId, serverMessageId: job.serverMessageId } : {}),
    } : {};
    // A clip that was cut short was sent, but not as intended: it stays unconfirmed.
    const waiting = Date.now() < job.deadline && !job.truncated;
    return { ...result, ...(job.submitted ? { submitted: true } : {}), ...recording, status: waiting ? 'pending' : 'unconfirmed' };
  }
}
