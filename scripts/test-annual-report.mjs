import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { HistoryStore } from '../packages/dsh-social-bridge-plugin/history-store.mjs';
import {
  buildAnnualReport,
  readQuoteContext,
  maskReport,
  buildNarrativePrompt,
  parseNarrativeResponse,
  saveAnnualNarrative,
  formatAnnualReportMessage,
} from './annual-report.mjs';
import { createConsole } from './console-server.mjs';
import { createAnnualReportDeck } from '../public/console/annual-report-view.js';
import { consoleRoute } from '../public/console/layout-model.mjs';

const account = 'a'.repeat(64);
const otherAccount = 'b'.repeat(64);
const friendKey = 'wechat:private:123';
const groupKey = 'wechat:group:456';
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function setupFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wechat-annual-report-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const dir of ['config', 'state/weflow', 'roles']) fs.mkdirSync(path.join(root, dir), { recursive: true });
  const config = JSON.parse(fs.readFileSync('config/wechatagent.example.json', 'utf8'));
  config.wechat.whitelist = { private: ['123'], groups: ['456'] };
  fs.writeFileSync(path.join(root, 'config/wechatagent.json'), JSON.stringify(config));
  fs.writeFileSync(path.join(root, 'roles', config.persona.default + '.md'), '测试人格内容');
  fs.writeFileSync(path.join(root, 'state/weflow/active-account.json'), JSON.stringify({ id: account, legacyId: account }));
  fs.writeFileSync(
    path.join(root, 'state/wechat-io-config.json'),
    JSON.stringify({ reader_base_url: 'http://127.0.0.1:5032', reader_token: 'reader-token', self_wxid: 'wxid_self_001' }),
  );

  const store = new HistoryStore(root, account);
  const ts = (m, d, h, min) => Math.floor(new Date(2026, m - 1, d, h, min, 0).getTime() / 1000);

  // Set up collected sticker pool on disk with a real GIF + group-bound sticker_id mapping
  const gifBytes = Buffer.from('GIF89a\x01\x00\x01\x00\x80\x00\x00\x00\x00\x00\xff\xff\xff!\xf9\x04\x01\x00\x00\x00\x00,\x00\x00\x00\x00\x01\x00\x01\x00\x00\x02\x02D\x01\x00;', 'binary');
  const stickerDigest = crypto.createHash('sha256').update(gifBytes).digest('hex');
  const stickerAccountKey = 'c'.repeat(64);
  const boundFriendSticker = crypto.createHash('sha256').update(`group-sticker:${stickerAccountKey}:${friendKey}:${stickerDigest}`).digest('hex');
  const boundGroupSticker = crypto.createHash('sha256').update(`group-sticker:${stickerAccountKey}:${groupKey}:${stickerDigest}`).digest('hex');
  const stickerDir = path.join(root, 'state/stickers/collected', stickerAccountKey.slice(0, 32));
  fs.mkdirSync(stickerDir, { recursive: true });
  fs.writeFileSync(path.join(stickerDir, `${stickerDigest}.gif`), gifBytes);
  fs.writeFileSync(path.join(stickerDir, 'index.json'), JSON.stringify({
    version: 2,
    account: stickerAccountKey,
    entries: { [stickerDigest]: { name: '开心猫猫', manualLabel: { description: '开心猫猫', tags: ['猫猫'] }, fields: { md5: '0'.repeat(32), len: gifBytes.length } } },
    waiting: {},
    archive: {},
    pending: {},
    aliases: { [boundFriendSticker]: { digest: stickerDigest, key: friendKey } },
  }));

  // Regular chat + catchphrases + proactive
  store.append(friendKey, {
    id: 'm1', message_id: '1', sender_id: '123', sender_name: '小明', conversation_name: '小明 <好友>',
    timestamp: ts(2, 14, 21, 10), text: '今天吃什么好？',
  });
  store.append(friendKey, {
    id: 'a1', delivery_id: 'd1', outgoing: true, delivery_status: 'confirmed', conversation_name: '小明 <好友>',
    timestamp: ts(2, 14, 21, 11), text: '哈哈哈当然是火锅啦，冬天不吃火锅怎么行！',
  });
  // Pure sticker sends (as recorded by social-engine.js) must NOT be counted as text dialogue!
  store.append(friendKey, {
    id: 's1', delivery_id: 'ds1', outgoing: true, delivery_status: 'confirmed', conversation_name: '小明 <好友>',
    timestamp: ts(2, 14, 21, 12), text: '[已发送微信原生表情包]', sticker_id: boundFriendSticker,
  });
  store.append(groupKey, {
    id: 's2', delivery_id: 'ds2', outgoing: true, delivery_status: 'confirmed', conversation_name: '测试群',
    timestamp: ts(3, 1, 3, 55), text: '[已发送微信原生表情包]', sticker_id: boundGroupSticker,
  });
  store.append(friendKey, {
    id: 'm-sticker', message_id: '99', sender_id: '123', sender_name: '小明', conversation_name: '小明 <好友>',
    timestamp: ts(2, 14, 21, 13), text: '[表情包：附件为静态画面或动画采样画面]',
  });
  store.append(friendKey, {
    id: 'a2', delivery_id: 'd2', outgoing: true, delivery_status: 'confirmed', proactive: true, conversation_name: '小明 <好友>',
    timestamp: ts(5, 20, 2, 35), text: '哈哈哈这么晚还没睡呀？快去休息吧！',
  });
  // Unconfirmed draft must NOT be counted as AI message
  store.append(friendKey, {
    id: 'draft-1', delivery_id: 'd-draft', outgoing: true, delivery_status: 'failed', conversation_name: '小明 <好友>',
    timestamp: ts(5, 20, 2, 36), text: '这条草稿没有发出去，不应进入统计',
  });
  // Wildest question received in group chat + AI reply
  store.append(groupKey, {
    id: 'g0', message_id: '10', sender_id: '999', sender_name: '阿强', conversation_name: '测试群',
    timestamp: ts(8, 12, 1, 15), text: '先铺垫一句上下文',
  });
  store.append(groupKey, {
    id: 'g1', message_id: '11', sender_id: '999', sender_name: '阿强', conversation_name: '测试群',
    timestamp: ts(8, 12, 1, 16), text: '灵魂发问：如果明天外星人统治世界并且把猫咪变成地球总统，我们还能摸鱼吗？？',
  });
  store.append(groupKey, {
    id: 'g2', delivery_id: 'd3', outgoing: true, delivery_status: 'confirmed', conversation_name: '测试群',
    timestamp: ts(8, 12, 1, 17), text: '哈哈哈好家伙，真要猫咪当总统的话，怕是每天都得上交小鱼干才能摸鱼！',
  });
  store.append(groupKey, {
    id: 'g3', message_id: '12', sender_id: '999', sender_name: '阿强', conversation_name: '测试群',
    timestamp: ts(8, 12, 1, 18), text: '后续上下文验证',
  });
  // Checkpoint + usage
  store.db.prepare('INSERT INTO checkpoints(chat,at,text,source_hash) VALUES(?,?,?,?)').run(
    groupKey, ts(8, 15, 12, 0) * 1000, '八月大家讨论了外星人与猫咪统治世界的脑洞。', 'h1',
  );
  store.db.prepare('INSERT INTO usage(id,chat,session,at,provider,model,purpose,status,u,r,w,o) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(
    'u1', friendKey, 's1', ts(2, 14, 21, 11) * 1000, 'deepseek-account', 'deepseek-flash', 'chat', 'settled', 400, 600, 0, 120,
  );
  store.close();

  return { root, config, stickerDigest };
}

test('annual report aggregates confirmed AI replies, wildest question, rhythm, stickers and context cleanly', t => {
  const { root, config, stickerDigest } = setupFixture(t);
  const report = buildAnnualReport({
    root,
    accountScope: account,
    year: 2026,
    config,
    names: new Map([[friendKey, '小明 <好友>'], [groupKey, '测试群']]),
    now: () => new Date(2026, 11, 31, 14, 0, 0).getTime(),
  });

  assert.equal(report.year, 2026);
  assert.equal(report.summary.aiMessages, 3, 'sticker-only sends and failed drafts must be excluded from text dialogue');
  assert.equal(report.summary.proactiveCount, 1);
  assert.equal(report.summary.stickerCount, 2);
  assert.equal(report.summary.activeDays, 3);
  assert.equal(report.rhythm.latestNight.timeText, '02:35', 'sticker at 03:55 must not override text latestNight');
  assert(!report.style.topPhrases.some(p => /表情|原生|已发送/.test(p.phrase)), 'sticker placeholders must never enter catchphrases');
  assert.equal(report.stickers.length, 1, 'same sticker bound in two chats must merge into one canonical digest');
  assert.equal(report.stickers[0].id, stickerDigest);
  assert.equal(report.stickers[0].count, 2);
  assert.equal(report.stickers[0].name, '开心猫猫');
  assert.equal(report.stickers[0].hasImage, true);
  assert(report.style.topPhrases.some(p => p.phrase.includes('哈哈')));
  assert.equal(report.usage.calls, 1);
  assert.equal(report.usage.cacheReadTokens, 600);

  // Wildest question received must surface the alien-cat question paired with AI's actual reply
  assert(report.wildestQuestion, 'must detect wildest question');
  assert.match(report.wildestQuestion.questionText, /外星人统治世界/);
  assert.match(report.wildestQuestion.replyText, /上交小鱼干/);
  assert(report.wildestQuestion.tags.includes('脑洞大开') || report.wildestQuestion.tags.includes('灵魂拷问'));

  // Context replay returns surrounding real rows with target highlighted
  const ctx = readQuoteContext({ root, accountScope: account, chat: groupKey, seq: report.wildestQuestion.seq, radius: 2 });
  assert(ctx.rows.some(r => r.text.includes('先铺垫一句上下文')));
  assert(ctx.rows.some(r => r.target && r.text.includes('外星人统治世界')));
  assert(ctx.rows.some(r => r.text.includes('后续上下文验证')));

  // Privacy masking scrubs names & wxid/phone patterns
  const masked = maskReport(report);
  assert(!JSON.stringify(masked.social.topChats).includes('小明'));
  assert(!JSON.stringify(masked.wildestQuestion).includes('阿强'));

  // Narrative parsing validates wildestSeq against real candidates only (anti-hallucination)
  const prompt = buildNarrativePrompt({ report, personaText: '你是幽默的朋友' });
  assert(prompt.includes('外星人统治世界'));
  const parsed = parseNarrativeResponse(
    JSON.stringify({ keyword: '猫星摸鱼', subtitle: '脑洞拉满的一年', wildestSeq: 999999, wildestComment: '这问题太抽象了', letter: '今年辛苦啦！' }),
    report,
  );
  assert.equal(parsed.wildestSeq, report.wildestQuestion.seq, 'hallucinated seq must fall back to real candidate');
  saveAnnualNarrative({ root, accountScope: account, year: 2026, narrative: parsed });
  const reloaded = buildAnnualReport({ root, accountScope: account, year: 2026, config });
  assert.equal(reloaded.narrative.keyword, '猫星摸鱼');

  const msg = formatAnnualReportMessage(reloaded, { masked: true });
  assert(msg.includes('2026 AI 年度回忆报告'));
  assert(msg.includes('年度最离谱的问题'));
  assert(msg.includes('外星人统治世界'));
  assert(msg.includes('猫星摸鱼'));
  assert(!msg.includes('阿强'));
});

test('console annual report routes enforce auth, list user targets with filehelper first, and send only after confirmation', async t => {
  const { root } = setupFixture(t);
  const sentPayloads = [];
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    if (u.pathname === '/api/v1/sessions') {
      return new Response(JSON.stringify({
        sessions: [
          { username: 'wxid_self_001', displayName: '我自己' },
          { username: 'wxid_alt_account', displayName: '我的小号' },
          { username: 'filehelper', displayName: '文件传输助手' },
        ],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.pathname === '/api/v1/contacts') {
      return new Response(JSON.stringify({
        contacts: [{ username: 'wxid_friend_2', remark: '备用号' }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.pathname === '/api/console/send-text') {
      sentPayloads.push({ auth: init.headers?.Authorization, body: JSON.parse(init.body) });
      return new Response(JSON.stringify({ ok: true, message_id: 777, receipt: 'wechat-server-id' }), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({}), { status: 404 });
  };

  const app = createConsole({
    root,
    port: 0,
    runner: async () => { throw Error('NO_JOBS'); },
    fetchImpl,
  });
  const addr = await app.start();
  t.after(async () => {
    app.server.closeAllConnections();
    await new Promise(resolve => app.server.close(resolve));
  });
  const base = `http://127.0.0.1:${addr.port}`;
  const info = await fetch(base + '/api/info').then(r => r.json());
  const headers = { 'X-Console-Token': info.token };

  // Static assets served cleanly
  for (const asset of ['/annual-report-view.js', '/annual-report.css']) {
    assert.equal((await fetch(base + asset)).status, 200);
  }
  assert.equal((await fetch(base + '/api/annual-report')).status, 401);

  // Report GET + sticker image GET
  const repRes = await fetch(base + '/api/annual-report?year=2026', { headers }).then(r => r.json());
  assert.equal(repRes.available, true);
  assert.equal(repRes.report.summary.aiMessages, 3);
  assert.match(repRes.report.wildestQuestion.questionText, /外星人统治世界/);
  const stickerImg = await fetch(`${base}/api/annual-report/sticker?id=${repRes.report.stickers[0].id}&scope=${account}`, { headers }).then(r => r.json());
  assert.equal(stickerImg.mime, 'image/gif');
  assert(stickerImg.base64.length > 10);
  assert.equal(stickerImg.name, '开心猫猫');

  // Targets GET pins filehelper first and excludes self_wxid
  const targetsRes = await fetch(base + '/api/annual-report/targets', { headers }).then(r => r.json());
  assert.equal(targetsRes.targets[0].wxid, 'filehelper');
  assert(!targetsRes.targets.some(item => item.wxid === 'wxid_self_001'));
  assert(targetsRes.targets.some(item => item.wxid === 'wxid_alt_account'));

  // Send requires confirmation and valid account scope
  const unconfirmed = await fetch(base + '/api/annual-report/send', {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ wxid: 'wxid_alt_account', year: 2026 }),
  });
  assert.equal(unconfirmed.status, 400);

  const wrongScope = await fetch(base + '/api/annual-report/send', {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ confirmed: true, scope: otherAccount, wxid: 'wxid_alt_account', year: 2026 }),
  });
  assert.equal(wrongScope.status, 409);

  // Confirmed send forwards to adapter with bearer token and user-chosen wxid
  const sent = await fetch(base + '/api/annual-report/send', {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      confirmed: true,
      scope: account,
      wxid: 'wxid_alt_account',
      targetName: '我的小号',
      year: 2026,
      masked: true,
    }),
  });
  assert.equal(sent.status, 200);
  const sentJson = await sent.json();
  assert.equal(sentJson.ok, true);
  assert.equal(sentJson.wxid, 'wxid_alt_account');
  assert.equal(sentJson.messageId, 777);
  assert.equal(sentPayloads.length, 1);
  assert.match(sentPayloads[0].auth, /^Bearer [a-f0-9]{64}$/);
  assert.equal(sentPayloads[0].body.wxid, 'wxid_alt_account');
  assert.match(sentPayloads[0].body.text, /年度最离谱的问题/);
});

test('annual report uses a pinned topbar button and paged story cards rather than a separate memory page', async t => {
  const { root, config } = setupFixture(t);
  const report = buildAnnualReport({
    root,
    accountScope: account,
    year: 2026,
    config,
    names: new Map([[friendKey, '小明 <好友>'], [groupKey, '测试群']]),
  });
  const html = fs.readFileSync('public/console/index.html', 'utf8');
  assert.match(html, /class="topbar-actions"[\s\S]*id="annual-report-button"[^>]*aria-controls="annual-report-dialog"/);
  assert.match(html, /<dialog id="annual-report-dialog" class="annual-report-dialog" closedby="any"/);
  assert.deepEqual(consoleRoute('#memory/annual'), { page: 'memory', section: 'members' });

  const deck = createAnnualReportDeck({
    api: async () => ({}),
    state: { names: new Map([[friendKey, '小明 <好友>']]) },
    escapeHtml: esc,
    icon: () => '',
    toast: () => {},
  });
  const slides = deck.buildSlides(report);
  assert.equal(slides.length, 6);
  assert.equal(slides[1].id, 'wildest');
  assert(slides[1].badge.includes('收到最离谱的问题'));
  assert(slides[1].html.includes('外星人统治世界'));
  assert(slides[3].html.includes('小明 &lt;好友&gt;'));
  assert(!slides[3].html.includes('小明 <好友>'));
  assert(slides[5].html.includes('发送到我的微信'));
});
