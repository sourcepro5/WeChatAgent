import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

// Foreground keyboard-simulation sender for clients without a usable Hook.
// It drives the selected clean WeChat window with Ctrl+F / clipboard / Enter;
// delivery is still decided by the reader's database receipt.
export const INPUT_BACKEND = 'wechat-input';
export const INPUT_INTEGRATION = 'WeChatAgent-Input-1';
// Operations that never stage or submit chat content.
export const INPUT_CONTROL_OPERATIONS = new Set(['health']);
const fault = code => Object.assign(new Error(code), { code });
const safePath = value => typeof value === 'string' && value.length > 0 && value.length <= 1024 && !/[\r\n"\0]/.test(value);
const localPython = 'state/input/venv/Scripts/python.exe';
// A held session: segment and age limits, and how much longer than the sender
// the worker waits, so a request is never written to a worker that gave up.
const BATCH_SEGMENTS = 20;
const BATCH_MAX_MS = 90000;
const WORKER_GRACE_MS = 1500;

function inputPython(root, configured) {
  const fallback = path.resolve(root, localPython);
  const selected = configured ? path.resolve(root, configured) : fallback;
  if (selected !== fallback || fs.existsSync(selected)) return selected;
  try {
    const distribution = JSON.parse(fs.readFileSync(path.join(root, 'config/distribution.json'), 'utf8').replace(/^\uFEFF/, ''));
    if (distribution.installed === true && safePath(distribution.foregroundInputPython)) {
      return path.resolve(root, distribution.foregroundInputPython);
    }
  } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
  }
  return fallback;
}

export function inputSettings(config, root) {
  const settings = config.input ?? {};
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw fault('INPUT_CONFIG_INVALID');
  const executable = settings.wechatExecutable === undefined || settings.wechatExecutable === ''
    ? config.hook?.wechatExecutable : settings.wechatExecutable;
  if (!safePath(executable)) throw fault('INPUT_CLIENT_REQUIRED');
  if (!/^weixin\.exe$/i.test(path.basename(executable))) throw fault('INPUT_CLIENT_INVALID');
  if (settings.python !== undefined && settings.python !== '' && !safePath(settings.python)) throw fault('INPUT_PYTHON_INVALID');
  if (settings.paused !== undefined && typeof settings.paused !== 'boolean') throw fault('INPUT_PAUSED_INVALID');
  if (settings.voiceSend !== undefined && typeof settings.voiceSend !== 'boolean') throw fault('INPUT_VOICE_CONFIG_INVALID');
  if (settings.sendKey !== undefined && !['enter', 'ctrl-enter'].includes(settings.sendKey)) throw fault('INPUT_SEND_KEY_INVALID');
  const operationTimeoutMs = settings.operationTimeoutMs ?? 20000;
  if (!Number.isInteger(operationTimeoutMs) || operationTimeoutMs < 5000 || operationTimeoutMs > 30000) throw fault('INPUT_TIMEOUT_INVALID');
  const voiceTestTargets = settings.voiceTestTargets ?? [];
  if (!Array.isArray(voiceTestTargets) || voiceTestTargets.length > 5 || !voiceTestTargets.every(item => typeof item === 'string' && /^[1-9][0-9]{0,15}$/.test(item))) {
    throw fault('INPUT_VOICE_TEST_TARGETS_INVALID');
  }
  const idleMs = settings.idleMs ?? 2000;
  if (!Number.isInteger(idleMs) || idleMs < 0 || idleMs > 30000) throw fault('INPUT_IDLE_INVALID');
  // Longest wait for the next text segment of a reply before the foreground is given back.
  const batchHoldMs = settings.batchHoldMs ?? 5000;
  if (!Number.isInteger(batchHoldMs) || batchHoldMs < 1000 || batchHoldMs > 15000) throw fault('INPUT_BATCH_HOLD_INVALID');
  return {
    wechatExecutable: path.resolve(root, executable),
    python: inputPython(root, settings.python),
    operationTimeoutMs,
    idleMs,
    batchHoldMs,
    sendKey: settings.sendKey ?? 'enter',
    paused: settings.paused === true,
    voiceSend: settings.voiceSend === true,
    voiceTestTargets: [...voiceTestTargets],
  };
}

export function inputAccountProblem(health, account) {
  if (health?.backend !== INPUT_BACKEND || health.integration !== INPUT_INTEGRATION || health.ocr !== false) return 'INPUT_HEALTH_INVALID_RESPONSE';
  if (health.hookLoaded !== false) return 'INPUT_CLIENT_HAS_HOOK';
  if (!Array.isArray(health.databaseAccounts) || health.databaseAccounts.length !== 1 ||
      typeof health.databaseAccounts[0] !== 'string' || typeof account !== 'string' || !account) return 'INPUT_ACCOUNT_UNVERIFIED';
  if (health.databaseAccounts[0].toLowerCase() !== account.toLowerCase()) return 'INPUT_ACCOUNT_MISMATCH';
  return health.ready === true ? '' : 'INPUT_WINDOW_NOT_READY';
}

// Without a control tree the only guard against opening the wrong chat is the
// search text itself: WeChat's search matches substrings, so the target name
// must not occur inside any other contact or group name.
export function uniqueSearchName(name, wxid, contacts) {
  if (typeof name !== 'string' || !name.trim() || name.length > 200 || /[\r\n\0]/.test(name)) return 'INPUT_TARGET_NAME_MISSING';
  if (!Array.isArray(contacts) || contacts.length >= 100) return 'INPUT_TARGET_AMBIGUOUS';
  const needle = name.toLowerCase();
  const matching = contacts.filter(item => typeof item?.displayName === 'string' && item.displayName.toLowerCase().includes(needle));
  if (matching.length !== 1 || matching[0].username !== wxid || matching[0].displayName !== name || matching[0].ambiguous) return 'INPUT_TARGET_AMBIGUOUS';
  return '';
}

// Read-only voice tools for the console: "voice-diagnose" reports the client and the
// audio route, "voice-check" sends a tone through the virtual cable and listens for it.
// They work with any sender backend, type nothing and send nothing to WeChat.
export const INPUT_VOICE_TOOLS = new Set(['voice-diagnose', 'voice-check']);
export function inputVoiceTool(root, operation, { spawnImpl = spawn, timeoutMs = 15000 } = {}) {
  if (!INPUT_VOICE_TOOLS.has(operation)) return Promise.reject(fault('INPUT_OPERATION_UNSUPPORTED'));
  const directory = path.resolve(root);
  let settings;
  try {
    const config = JSON.parse(fs.readFileSync(path.join(directory, 'config/wechatagent.json'), 'utf8').replace(/^\uFEFF/, ''));
    settings = { python: inputPython(directory, config.input?.python) };
  } catch { return Promise.reject(fault('INPUT_CONFIG_INVALID')); }
  if (!fs.existsSync(settings.python)) return Promise.reject(fault('INPUT_DEPENDENCIES_MISSING'));
  return new Promise((resolve, reject) => {
    let output = '', timedOut = false;
    const child = spawnImpl(settings.python, ['-B', path.join(directory, 'scripts/input-worker.py'), '--workspace', directory, '--parent-pid', String(process.pid)], {
      cwd: directory, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, PYTHONUTF8: '1', PYTHONUNBUFFERED: '1' },
    });
    const timer = setTimeout(() => { timedOut = true; child.kill(); }, timeoutMs);
    child.on('error', () => { clearTimeout(timer); reject(fault('INPUT_WORKER_START_FAILED')); });
    child.stdout.on('data', bytes => { if (output.length < 32768) output += bytes.toString('utf8'); });
    child.stderr.resume();
    child.stdin.on('error', () => {});
    child.on('close', () => {
      clearTimeout(timer);
      if (timedOut) return reject(fault('INPUT_OPERATION_TIMEOUT'));
      try {
        const result = JSON.parse(output);
        if (result.ok === true) return resolve(result.data);
        reject(fault(/^[A-Z][A-Z0-9_]{2,79}$/.test(result.code ?? '') ? result.code : 'INPUT_WORKER_FAILED'));
      } catch { reject(fault('INPUT_WORKER_FAILED')); }
    });
    child.stdin.end(JSON.stringify({ operation }));
  });
}

// A request normally has its own bounded Python process. Consecutive text
// segments of one reply to one chat ({batch: {id, more}}) share one process
// instead: WeChat is brought forward and the chat is searched once, each
// segment is still sent and answered on its own, and the worker restores the
// foreground when the batch ends. The queue serializes desktop operations,
// and the worker also holds a Windows mutex.
export class InputSender {
  constructor(root, { spawnImpl = spawn, holdMs } = {}) {
    this.root = path.resolve(root);
    this.spawn = spawnImpl;
    this.holdMs = holdMs; // overrides input.batchHoldMs
    this.tail = Promise.resolve();
    this.queued = 0;
    this.closed = false;
    this.children = new Map();
    this.session = null;
  }
  get busy() { return this.queued > 0 || this.session !== null; }
  request(operation, payload = {}, options = {}) {
    if (this.closed) return Promise.reject(fault('API_HTTP_409'));
    if (this.queued >= 4) return Promise.reject(fault('API_HTTP_429'));
    const expiresAt = Date.now() + 60000;
    this.queued++;
    const result = this.tail.then(() => {
      if (this.closed) throw fault('API_HTTP_409');
      if (Date.now() >= expiresAt) throw fault('API_HTTP_429');
      return this.run(operation, payload, options);
    });
    this.tail = result.catch(() => {});
    return result.finally(() => { this.queued--; });
  }
  // Give the foreground back now if this batch (or any batch) still holds it.
  release(batchId) {
    this.tail = this.tail.then(() => {
      const session = this.session;
      if (session && (batchId === undefined || session.batch === batchId)) return this.#end(session);
    }).catch(() => {});
    return this.tail;
  }
  // No next segment arrived in time. A segment that is already queued goes first.
  #expire(session, wait) {
    this.tail = this.tail.then(() => {
      if (this.session === session && session.wait === wait) return this.#end(session);
    }).catch(() => {});
  }
  #spawnWorker(settings) {
    return this.spawn(settings.python, ['-B', path.join(this.root, 'scripts/input-worker.py'), '--workspace', this.root, '--parent-pid', String(process.pid)], {
      cwd: this.root, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, PYTHONUTF8: '1', PYTHONUNBUFFERED: '1' },
    });
  }
  #open(settings, batch, chat, holdMs) {
    const child = this.#spawnWorker(settings);
    const session = { child, batch, chat, holdMs, segments: 0, startedAt: Date.now(), holdUntil: Infinity, ending: false, output: '', current: null };
    session.closed = new Promise(resolve => { session.resolveClosed = resolve; });
    this.children.set(child, false);
    this.session = session;
    const finish = () => {
      if (session.finished) return;
      session.finished = true;
      clearTimeout(session.idle);
      clearTimeout(session.killTimer);
      this.children.delete(child);
      if (this.session === session) this.session = null;
      const rest = session.output.trim();
      session.output = '';
      if (rest) this.#answer(session, rest); // a worker that failed before its first segment prints one result
      session.current?.lost(); // closed without an answer: the result is unknown
      session.resolveClosed();
    };
    child.on('error', () => { session.startFailed = true; finish(); });
    child.on('close', finish);
    child.stdout.on('data', bytes => {
      session.output += bytes.toString('utf8');
      for (let at; (at = session.output.indexOf('\n')) >= 0;) {
        const line = session.output.slice(0, at);
        session.output = session.output.slice(at + 1);
        this.#answer(session, line);
      }
      if (Buffer.byteLength(session.output) > 32768) this.#stop(session);
    });
    child.stderr.resume();
    child.stdin.on('error', () => {});
    return session;
  }
  #answer(session, line) {
    let result;
    try { result = JSON.parse(line); } catch { return this.#stop(session); }
    session.current?.answer(result);
  }
  #stop(session) {
    session.ending = true;
    session.child.kill();
  }
  // The worker is leaving on its own; make sure a stuck one cannot block the queue.
  #closing(session) {
    session.ending = true;
    clearTimeout(session.idle);
    session.killTimer ??= setTimeout(() => session.child.kill(), 3000);
  }
  #end(session) {
    if (!session.ending && !session.finished) session.child.stdin.end(JSON.stringify({ operation: 'release' }) + '\n');
    if (!session.finished) this.#closing(session);
    return session.closed;
  }
  #exchange(session, operation, payload, settings) {
    const control = INPUT_CONTROL_OPERATIONS.has(operation);
    return new Promise((resolve, reject) => {
      if (!control) {
        clearTimeout(session.idle);
        session.holdUntil = Infinity;
        session.wait = null;
      }
      let timedOut = false;
      // A timed-out send may already have pressed Enter: only the receipt decides.
      const timer = setTimeout(() => { timedOut = true; this.#stop(session); }, settings.operationTimeoutMs);
      const settle = () => { clearTimeout(timer); session.current = null; };
      session.current = {
        answer: result => {
          settle();
          if (result.ok === true) {
            if (!control) {
              session.segments++;
              if (payload.hold === true) {
                const wait = session.wait = {};
                session.holdUntil = Date.now() + session.holdMs;
                session.idle = setTimeout(() => this.#expire(session, wait), session.holdMs);
              } else this.#closing(session);
            }
            return resolve(result.data);
          }
          const code = /^[A-Z][A-Z0-9_]{2,79}$/.test(result.code ?? '') ? result.code : 'INPUT_WORKER_FAILED';
          if (control) return reject(fault(code));
          this.#closing(session); // a failed segment ends the batch in the worker
          const error = fault(result.attempted ? 'INPUT_SEND_UNCONFIRMED' : result.retryable ? 'API_HTTP_429' : 'API_HTTP_409');
          error.cause = fault(code);
          error.senderCode = code;
          if (result.detail && typeof result.detail === 'object') error.detail = result.detail;
          reject(error);
        },
        lost: () => {
          settle();
          reject(fault(session.startFailed ? 'INPUT_WORKER_START_FAILED'
            : !control ? 'INPUT_SEND_UNCONFIRMED' : timedOut ? 'INPUT_OPERATION_TIMEOUT' : 'INPUT_HEALTH_INVALID_RESPONSE'));
        },
      };
      session.child.stdin.write(JSON.stringify({ ...payload, operation }) + '\n');
    });
  }
  async run(operation, payload, options = {}) {
    const control = INPUT_CONTROL_OPERATIONS.has(operation);
    const voice = operation === 'voice';
    let settings, input;
    try {
      const config = JSON.parse(fs.readFileSync(path.join(this.root, 'config/wechatagent.json'), 'utf8').replace(/^\uFEFF/, ''));
      if (config.runtime.sender !== INPUT_BACKEND) throw fault('API_HTTP_409');
      settings = inputSettings(config, this.root);
      if (!control && settings.paused) throw fault('API_HTTP_429');
      if (voice && !settings.voiceSend) throw fault('API_HTTP_409');
      if (!fs.existsSync(settings.python)) throw fault('INPUT_DEPENDENCIES_MISSING');
      input = JSON.stringify({ ...payload, operation });
      const maxBytes = voice ? 4 * Math.ceil(59 * 32000 / 3) + 4095 : 65536;
      if (Buffer.byteLength(input) > maxBytes) throw fault('API_HTTP_400');
    } catch (error) {
      // Paused, switched to another backend or misconfigured: the held chat is given back first.
      if (this.session) await this.#end(this.session);
      throw error;
    }
    const batch = operation === 'text' && /^[a-f0-9]{64}$/.test(options.batch?.id ?? '') ? options.batch : null;
    const chat = batch ? JSON.stringify([payload.account, payload.kind, payload.target, payload.name]) : '';
    const holdMs = this.holdMs ?? settings.batchHoldMs;
    const held = { hold: true, holdMs: holdMs + WORKER_GRACE_MS };
    const session = this.session;
    if (session) {
      const usable = !session.ending && Date.now() < session.holdUntil;
      // Health is answered inside the held session and leaves its waiting time unchanged.
      if (usable && operation === 'health') return this.#exchange(session, operation, payload, settings);
      if (usable && batch && session.batch === batch.id && session.chat === chat) {
        const more = batch.more === true && session.segments + 1 < BATCH_SEGMENTS && Date.now() - session.startedAt < BATCH_MAX_MS;
        return this.#exchange(session, operation, more ? { ...payload, ...held } : payload, settings);
      }
      // Another chat, another reply or another kind of send: restore first, then start over.
      await this.#end(session);
    }
    if (this.children.size) throw fault('API_HTTP_429');
    // The request may have waited in the queue: what allowed it then is checked again now.
    const precheck = typeof options.precheck === 'function' ? options.precheck : null;
    if (precheck) {
      const problem = await precheck().catch(() => 'INPUT_VOICE_NOT_AUTHORIZED');
      if (problem) {
        const error = fault('API_HTTP_409');
        error.senderCode = problem;
        throw error;
      }
    }
    if (batch?.more === true) return this.#exchange(this.#open(settings, batch.id, chat, holdMs), operation, { ...payload, ...held }, settings);
    return new Promise((resolve, reject) => {
      let output = '', finished = false, timedOut = false, killDeadline;
      const child = this.#spawnWorker(settings);
      this.children.set(child, voice);
      const cancel = () => {
        if (voice) child.stdin.end(); // Let the worker release its record key before it exits.
        else child.kill();
      };
      const done = (error, value) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        clearTimeout(killDeadline);
        error ? reject(error) : resolve(value);
      };
      // A timed-out send may already have pressed Enter: only the receipt decides.
      const timer = setTimeout(() => {
        timedOut = true;
        cancel();
        if (!finished) killDeadline = setTimeout(() => done(fault(control ? 'INPUT_OPERATION_TIMEOUT' : 'INPUT_SEND_UNCONFIRMED')), 1000);
      }, voice ? 75000 : settings.operationTimeoutMs);
      child.on('error', () => {
        this.children.delete(child);
        done(fault('INPUT_WORKER_START_FAILED'));
      });
      child.stdout.on('data', bytes => {
        output += bytes.toString('utf8');
        // A recording worker asks once, right before the record key, whether it may still record.
        for (let at; voice && (at = output.indexOf('\n')) >= 0;) {
          const line = output.slice(0, at);
          output = output.slice(at + 1);
          let ask;
          try { ask = JSON.parse(line); } catch { continue; }
          if (ask?.ask !== 'record') continue;
          const answer = problem => { if (!child.stdin.destroyed) child.stdin.write(JSON.stringify({ allowed: !problem, code: problem || undefined }) + '\n'); };
          if (!precheck) answer('');
          else precheck().then(answer, () => answer('INPUT_VOICE_NOT_AUTHORIZED'));
        }
        if (Buffer.byteLength(output) > 32768) {
          timedOut = true;
          cancel();
        }
      });
      child.stderr.resume();
      child.stdin.on('error', () => {});
      child.on('close', () => {
        this.children.delete(child);
        if (timedOut) return done(fault(control ? 'INPUT_OPERATION_TIMEOUT' : 'INPUT_SEND_UNCONFIRMED'));
        try {
          const result = JSON.parse(output);
          if (result.ok === true) return done(null, result.data);
          const code = /^[A-Z][A-Z0-9_]{2,79}$/.test(result.code ?? '') ? result.code : 'INPUT_WORKER_FAILED';
          if (control) return done(fault(code));
          const error = fault(result.attempted ? 'INPUT_SEND_UNCONFIRMED' : result.retryable ? 'API_HTTP_429' : 'API_HTTP_409');
          error.cause = fault(code);
          error.senderCode = code;
          // What the worker knows about an interrupted recording (when the key went down and up).
          if (result.detail && typeof result.detail === 'object') error.detail = result.detail;
          done(error);
        } catch {
          done(fault(control ? 'INPUT_HEALTH_INVALID_RESPONSE' : 'INPUT_SEND_UNCONFIRMED'));
        }
      });
      if (voice) child.stdin.write(input + '\n');
      else child.stdin.end(input);
    });
  }
  close() {
    this.closed = true;
    const session = this.session;
    for (const [child, voice] of this.children) {
      if (session?.child === child && !session.current) void this.#end(session); // waiting between segments: let it restore
      else if (voice) child.stdin.end();
      else child.kill();
    }
  }
}
