import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
async function freePort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}
async function ready(port, token) {
  for (let i = 0; i < 100; i++) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`, { headers: { authorization: `Bearer ${token}` } });
      if (response.ok) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('plugin did not start');
}

test('DSH plugin creates one safe session per group and resumes mappings', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'social-plugin-'));
  const packageDir = path.join(dir, 'node_modules', '@deepseek-ai', 'dsh-llm');
  fs.mkdirSync(packageDir, { recursive: true });
  fs.writeFileSync(path.join(packageDir, 'package.json'), '{"type":"module","exports":"./index.js"}');
  fs.writeFileSync(path.join(packageDir, 'index.js'), 'export class BlockAssembler {} export const createUserMessage = (value) => value;');
  fs.copyFileSync(path.join(root, 'packages', 'dsh-social-bridge-plugin', 'index.js'), path.join(dir, 'index.js'));
  fs.writeFileSync(path.join(dir, 'native-context.mjs'), fs.readFileSync(path.join(root, 'packages', 'dsh-social-bridge-plugin', 'native-context.mjs'), 'utf8').replace("'../../scripts/reader-account-state.mjs'", JSON.stringify(pathToFileURL(path.join(root, 'scripts/reader-account-state.mjs')).href)).replace("'../plugin-api/contract.mjs'",JSON.stringify(pathToFileURL(path.join(root,'packages/plugin-api/contract.mjs')).href)));
  fs.copyFileSync(path.join(root, 'packages', 'dsh-social-bridge-plugin', 'image-input.mjs'), path.join(dir, 'image-input.mjs'));
  fs.copyFileSync(path.join(root, 'packages', 'dsh-social-bridge-plugin', 'deadline.mjs'), path.join(dir, 'deadline.mjs'));
  fs.copyFileSync(path.join(root, 'packages', 'dsh-social-bridge-plugin', 'session-groups.mjs'), path.join(dir, 'session-groups.mjs'));
  fs.copyFileSync(path.join(root, 'packages', 'dsh-social-bridge-plugin', 'local-policy.mjs'), path.join(dir, 'local-policy.mjs'));
  for(const name of ['fish-notebook.mjs','fish-notebook-policy.mjs','fish-notebook-store.mjs','memory-summary.mjs','reply-layout-policy.mjs','assistant-notifications.mjs','assistant-tasks.mjs','assistant-control.mjs','social-tool-restrict.mjs','plugin-catalog.mjs','work-modes.mjs'])fs.copyFileSync(path.join(root,'packages/dsh-social-bridge-plugin',name),path.join(dir,name));
  fs.writeFileSync(path.join(dir,'assistant-feedback.mjs'),fs.readFileSync(path.join(root,'packages/dsh-social-bridge-plugin/assistant-feedback.mjs'),'utf8').replace("'../../scripts/reader-account-state.mjs'",JSON.stringify(pathToFileURL(path.join(root,'scripts/reader-account-state.mjs')).href)));
  for(const name of ['prompt-context.mjs','member-memory.mjs','member-memory-policy.mjs','meme-library.mjs','meme-library-policy.mjs','model-search.mjs','dsh-access.mjs','file-tools.mjs','file-transfers.mjs','assistant-policy.mjs','conversation-policy.mjs','dsh-bundled.mjs','sticker-pool-review.mjs','dsh-migration.mjs','dsh-search.mjs','search-provider.mjs','search-budget.mjs','search-policy.mjs','weather-query.mjs','weather-source.mjs','social-tool-policy.mjs','context-policy.mjs','history-policy.mjs','history-store.mjs','history-runtime.mjs','usage-summary.mjs','request-window.mjs'])fs.copyFileSync(path.join(root,'packages','dsh-social-bridge-plugin',name),path.join(dir,name));
  for(const name of ['web-reader.mjs','web-reader-policy.mjs','web-reader-fetch.mjs','web-reader-content.mjs','web-reader-zxsj.mjs'])fs.copyFileSync(path.join(root,'packages/dsh-social-bridge-plugin',name),path.join(dir,name));
  fs.cpSync(path.join(root,'packages/dsh-social-bridge-plugin/skills'),path.join(dir,'skills'),{recursive:true});
  for(const name of ['htmlparser2','entities','domhandler','domutils','dom-serializer','domelementtype'])fs.cpSync(path.join(root,'packages/dsh-social-bridge-plugin/node_modules',name),path.join(dir,'node_modules',name),{recursive:true});
  fs.mkdirSync(path.join(dir,'state'));
  fs.writeFileSync(path.join(dir,'state/bridge-config.json'),JSON.stringify({role:'固定测试人格',persona_name:'测试人格',roles:{}}));
  fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}');
  const { apply } = await import(pathToFileURL(path.join(dir, 'index.js')).href);
  const oldToken = process.env.SOCIAL_DSH_TOKEN;
  process.env.SOCIAL_DSH_TOKEN = 'test-plugin-token';
  const statePath = path.join(dir, 'sessions.json');
  const tokenFile = path.join(dir, 'token.txt');
  fs.writeFileSync(tokenFile, 'test-plugin-token');
  const port = await freePort();
  const savedSessions = new Map();
  const setup = (resumeExpected = false) => {
    const agents = new Map(), calls = { create: [], resume: [], preset: [] };
    let handler, disposer;
    const hooks = new Map();
    const register = (sid) => {
      if (!savedSessions.has(sid)) {
        const events = [], nodes = [];
        const session = { id: sid, surface: { nodes }, snapshotEvents: () => [...events],
          append(type, data) {
            const event = { seq: events.length, type, data }; events.push(event);
            if (type === 'user/message' || type === 'assistant/message') nodes.push(event.seq);
            handler(session, event); return event;
          } };
        savedSessions.set(sid, session);
      }
      const session = savedSessions.get(sid);
      const agent = { followup(message) {
        assert.equal(message.source.kind, 'wechat-social-bridge');
        queueMicrotask(async () => {
          handler(session, { type: 'turn/start', data: { turn: 1 } });
          const decision = await hooks.get('agent/pre-step')({ agent }, async () => ({ kind: 'enter', messages: [message] }));
          await hooks.get('agent/request')({ agent }, async () => ({ provider: 'deepseek-official', model: 'deepseek-flash' }));
          for (const input of decision.messages) session.append('user/message', input);
          handler(session, { type: 'assistant/message', data: { turn: 1,
            message: { content: [{ type: 'text', text: 'SILENT' }] } } });
          handler(session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
        });
      } };
      agent.session = session;
      agent.ctx = {tools:{register:()=>()=>{}}};
      agents.set(sid, agent);
      return { dispose: async () => { agents.delete(sid); } };
    };
    const ctx = {
      logger: () => ({ info() {}, warn() {} }),
      on: (eventName, fn) => { if (eventName === 'session/event') handler = fn; else hooks.set(eventName, fn); },
      effect: (fn) => { disposer = fn(); },
      agentPresets: { resolve: async (id) => { calls.preset.push(id); return { id }; }, mount: async (agentCtx,id) => { agentCtx.preset=id; return {id}; } },
      sessions: { get: sid => savedSessions.get(sid), flush: async () => true },
      sessionTitle: { get: session => session.title, rename: (session, title) => { session.title = { title }; return session.title; } },
      agents: {
        get: (sid) => agents.get(sid),
        create: async (options) => { assert.equal(resumeExpected, false); calls.create.push(options); const handle=register(options.sessionId); await options.setup(agents.get(options.sessionId).ctx); return handle; },
        resume: async (options) => { assert.deepEqual(options.agentOptions, { provider: 'deepseek-official', model: 'deepseek-flash' }, 'restored sessions require explicit model options'); calls.resume.push(options); const handle=register(options.resumeSessionId); await options.setup(agents.get(options.resumeSessionId).ctx); return handle; },
      },
    };
    return { ctx, calls, stop: () => disposer() };
  };
  const request = async (key) => {
    const response = await fetch(`http://127.0.0.1:${port}/followup`, {
      method: 'POST', headers: { authorization: 'Bearer test-plugin-token', 'content-type': 'application/json' },
      body: JSON.stringify({ conversationKey: key, message: '观察群聊' }),
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  try {
    const first = setup();
    apply(first.ctx, { port, statePath, cwd: dir, projectRoot:dir, provider: 'deepseek-official', model: 'deepseek-flash' });
    await ready(port, 'test-plugin-token');
    const a = await request('wechat:group:A');
    const b = await request('wechat:group:B');
    assert.equal(a.text, 'SILENT');
    assert.notEqual(a.sessionId, b.sessionId);
    assert.equal(first.calls.create.length, 2);
    assert.equal(first.calls.create[0].meta.agentPreset, 'wechat-social');
    await first.stop();
    delete process.env.SOCIAL_DSH_TOKEN;
    const second = setup(true);
    apply(second.ctx, { port, statePath, tokenFile, cwd: dir, projectRoot:dir, provider: 'deepseek-official', model: 'deepseek-flash' });
    await ready(port, 'test-plugin-token');
    const restored = await request('wechat:group:A');
    assert.equal(restored.sessionId, a.sessionId);
    assert.equal(second.calls.resume.length, 1);
    assert.deepEqual(second.calls.resume[0].agentOptions, first.calls.create[0].agentOptions);
    assert.equal(second.calls.create.length, 0);
    await second.stop();
  } finally {
    if (oldToken === undefined) delete process.env.SOCIAL_DSH_TOKEN;
    else process.env.SOCIAL_DSH_TOKEN = oldToken;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('DSH plugin forwards llmProvider to ctx.web.search for DSH 0.4.0-rc.2 and falls back on older runtimes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'social-plugin-web-'));
  const packageDir = path.join(dir, 'node_modules', '@deepseek-ai', 'dsh-llm');
  fs.mkdirSync(packageDir, { recursive: true });
  fs.writeFileSync(path.join(packageDir, 'package.json'), '{"type":"module","exports":"./index.js"}');
  fs.writeFileSync(path.join(packageDir, 'index.js'), 'export class BlockAssembler {} export const createUserMessage = (value) => value;');
  fs.copyFileSync(path.join(root, 'packages', 'dsh-social-bridge-plugin', 'index.js'), path.join(dir, 'index.js'));
  fs.writeFileSync(path.join(dir, 'native-context.mjs'), fs.readFileSync(path.join(root, 'packages', 'dsh-social-bridge-plugin', 'native-context.mjs'), 'utf8').replace("'../../scripts/reader-account-state.mjs'", JSON.stringify(pathToFileURL(path.join(root, 'scripts/reader-account-state.mjs')).href)).replace("'../plugin-api/contract.mjs'", JSON.stringify(pathToFileURL(path.join(root, 'packages/plugin-api/contract.mjs')).href)));
  for (const name of ['image-input.mjs','deadline.mjs','session-groups.mjs','local-policy.mjs','fish-notebook.mjs','fish-notebook-policy.mjs','fish-notebook-store.mjs','memory-summary.mjs','reply-layout-policy.mjs','assistant-notifications.mjs','assistant-tasks.mjs','assistant-control.mjs','social-tool-restrict.mjs','plugin-catalog.mjs','work-modes.mjs','prompt-context.mjs','member-memory.mjs','member-memory-policy.mjs','meme-library.mjs','meme-library-policy.mjs','model-search.mjs','dsh-access.mjs','file-tools.mjs','file-transfers.mjs','assistant-policy.mjs','conversation-policy.mjs','dsh-bundled.mjs','sticker-pool-review.mjs','dsh-migration.mjs','dsh-search.mjs','search-provider.mjs','search-budget.mjs','search-policy.mjs','weather-query.mjs','weather-source.mjs','social-tool-policy.mjs','context-policy.mjs','history-policy.mjs','history-store.mjs','history-runtime.mjs','usage-summary.mjs','request-window.mjs','web-reader.mjs','web-reader-policy.mjs','web-reader-fetch.mjs','web-reader-content.mjs','web-reader-zxsj.mjs']) {
    fs.copyFileSync(path.join(root, 'packages', 'dsh-social-bridge-plugin', name), path.join(dir, name));
  }
  fs.writeFileSync(path.join(dir, 'assistant-feedback.mjs'), fs.readFileSync(path.join(root, 'packages/dsh-social-bridge-plugin/assistant-feedback.mjs'), 'utf8').replace("'../../scripts/reader-account-state.mjs'", JSON.stringify(pathToFileURL(path.join(root, 'scripts/reader-account-state.mjs')).href)));
  fs.cpSync(path.join(root, 'packages/dsh-social-bridge-plugin/skills'), path.join(dir, 'skills'), { recursive: true });
  for (const name of ['htmlparser2','entities','domhandler','domutils','dom-serializer','domelementtype']) fs.cpSync(path.join(root, 'packages/dsh-social-bridge-plugin/node_modules', name), path.join(dir, 'node_modules', name), { recursive: true });
  fs.mkdirSync(path.join(dir, 'state'));
  fs.mkdirSync(path.join(dir, 'config'));
  fs.writeFileSync(path.join(dir, 'state/bridge-config.json'), JSON.stringify({ role: '固定测试人格', persona_name: '测试人格', roles: {} }));
  fs.writeFileSync(path.join(dir, 'config/wechatagent.json'), JSON.stringify({ wechat: { whitelist: { private: ['101', '102'], groups: [] }, search: { enabled: true, cache: false, maxSearchesPerTurn: 2 } } }));
  fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}');
  const { apply } = await import(pathToFileURL(path.join(dir, 'index.js')).href);
  const tokenFile = path.join(dir, 'token.txt');
  fs.writeFileSync(tokenFile, 'test-web-token');
  const port = await freePort();
  const webRequests = [];
  const agents = new Map(), savedSessions = new Map(), hooks = new Map();
  let handler, disposer;
  const register = (sid, withRequestContext) => {
    const events = [], nodes = [];
    const session = {
      id: sid, surface: { nodes }, snapshotEvents: () => [...events],
      ...(withRequestContext ? { requestContext: () => ({ provider: 'deepseek-account' }) } : {}),
      append(type, data) {
        const event = { seq: events.length, type, data }; events.push(event);
        if (type === 'user/message' || type === 'assistant/message') nodes.push(event.seq);
        handler(session, event); return event;
      },
    };
    savedSessions.set(sid, session);
    const registeredTools = new Map();
    const agent = {
      session,
      ctx: { tools: { register: (tool) => { registeredTools.set(tool.name, tool); return () => registeredTools.delete(tool.name); } } },
      followup(message) {
        queueMicrotask(async () => {
          handler(session, { type: 'turn/start', data: { turn: 1 } });
          const decision = await hooks.get('agent/pre-step')({ agent }, async () => ({ kind: 'enter', messages: [message] }));
          await hooks.get('agent/request')({ agent }, async () => ({ provider: 'deepseek-account', model: 'deepseek-flash' }));
          for (const input of decision.messages) session.append('user/message', input);
          const searchTool = registeredTools.get('wechat_web_search');
          assert(searchTool, 'wechat_web_search must be registered');
          const toolOut = await searchTool.execute({ query: 'DeepSeek 新版本' });
          assert.equal(toolOut.isError, false);
          assert.match(toolOut.content, /DSH 0\.4\.0-rc\.2 摘要/);
          handler(session, { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: 'SILENT' }] } } });
          handler(session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
        });
      },
    };
    agents.set(sid, agent);
    return { dispose: async () => { agents.delete(sid); } };
  };
  let nextWithRequestContext = true;
  const ctx = {
    logger: () => ({ info() {}, warn() {} }),
    get: (service) => service === 'web' ? {
      search: async (request) => {
        webRequests.push(request);
        return { sources: [{ url: 'https://www.deepseek.com/', title: 'DeepSeek', summary: 'DSH 0.4.0-rc.2 摘要' }] };
      },
    } : undefined,
    on: (eventName, fn) => { if (eventName === 'session/event') handler = fn; else hooks.set(eventName, fn); },
    effect: (fn) => { disposer = fn(); },
    agentPresets: { resolve: async (id) => ({ id }), mount: async (agentCtx, id) => { agentCtx.preset = id; return { id }; } },
    sessions: { get: (sid) => savedSessions.get(sid), flush: async () => true },
    sessionTitle: { get: (session) => session.title, rename: (session, title) => { session.title = { title }; return session.title; } },
    agents: {
      get: (sid) => agents.get(sid),
      withInitiator: (_agent, fn) => fn(),
      create: async (options) => { const handle = register(options.sessionId, nextWithRequestContext); await options.setup(agents.get(options.sessionId).ctx); return handle; },
      resume: async (options) => { const handle = register(options.resumeSessionId, nextWithRequestContext); await options.setup(agents.get(options.resumeSessionId).ctx); return handle; },
    },
  };
  const oldToken = process.env.SOCIAL_DSH_TOKEN;
  delete process.env.SOCIAL_DSH_TOKEN;
  try {
    apply(ctx, { port, statePath: path.join(dir, 'sessions.json'), tokenFile, cwd: dir, projectRoot: dir, provider: 'custom-provider', model: 'deepseek-flash' });
    await ready(port, 'test-web-token');
    const post = (key) => fetch(`http://127.0.0.1:${port}/followup`, {
      method: 'POST',
      headers: { authorization: 'Bearer test-web-token', 'content-type': 'application/json' },
      body: JSON.stringify({ conversationKey: key, message: '帮我查一下 DeepSeek 新版本' }),
    });
    nextWithRequestContext = true;
    assert.equal((await post('wechat:private:101')).status, 200);
    nextWithRequestContext = false;
    assert.equal((await post('wechat:private:102')).status, 200);
    assert.equal(webRequests.length, 2);
    assert.equal(webRequests[0].llmProvider, 'deepseek-account', '0.4.0-rc.2 session requestContext provider must be forwarded');
    assert.equal(webRequests[1].llmProvider, 'custom-provider', 'legacy session without requestContext must fall back to configured provider');
    await disposer();
  } finally {
    if (oldToken !== undefined) process.env.SOCIAL_DSH_TOKEN = oldToken;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
