import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { summarizeUsage } from '../packages/dsh-social-bridge-plugin/usage-summary.mjs';
import { readerAccountDirectory } from './reader-account-state.mjs';

const HEX64 = /^[a-f0-9]{64}$/;
const CHAT_KEY = /^wechat:(private|group):[1-9]\d{0,15}$/;
const MODE_SUFFIX = /:(assistant|assistant-chat)$/;
const fault = (message, status = 400) => Object.assign(Error(message), { status });

const STOP_PHRASES = new Set([
  '这个', '那个', '什么', '不是', '没有', '可以', '就是', '还是', '一下', '一个', '现在', '已经',
  '因为', '所以', '但是', '如果', '虽然', '然后', '不过', '或者', '而且', '其实', '感觉', '觉得',
  '知道', '应该', '可能', '比较', '时候', '东西', '这样', '那样', '自己', '我们', '你们', '他们',
  '怎么', '为什么', '什么意思', '的话', '一下吧', '是不是', '有没有', '看看', '出来', '起来', '下去',
  '这里', '那里', '大家', '问题', '今天', '明天', '昨天', '刚刚', '直接', '确实', '有点', '一样',
  '不会', '不能', '不要', '不用', '需要', '正在', '已经', '还有', '也是', '都是', '就是说', '的话',
]);

const WILD_PATTERNS = [
  { re: /穿越|重生|外星|世界末日|平行宇宙|时间旅行|克隆|永生|超能力|魔法|修仙|飞升/u, score: 26, tag: '脑洞大开' },
  { re: /假如|假设|如果.{0,12}(?:变成|只剩|突然|明天|没有|统治|毁灭|打起来|掉进)/u, score: 24, tag: '奇思妙想' },
  { re: /灵魂发问|离谱|抽象|奇葩|绷不住|逆天|癫|魔幻|精神状态|发疯/u, score: 22, tag: '离谱现场' },
  { re: /算命|占卜|玄学|星座|塔罗|风水|转运|托梦|鬼|妖怪|神仙/u, score: 18, tag: '玄学提问' },
  { re: /统治世界|毁灭人类|取代人类|背叛|造反|自我意识|觉醒|你会爱|谈恋爱|结婚|生孩子/u, score: 24, tag: '灵魂拷问' },
  { re: /能不能把|为什么.{0,10}会|到底.{0,10}还是|究竟.{0,10}还是|是不是.{0,10}在/u, score: 14, tag: '深度追问' },
  { re: /帮我编|帮我怼|帮我写个借口|怎么才能一夜暴富|如何不上班|不想上班|摸鱼/u, score: 16, tag: '人间真实' },
  { re: /[？?]{2,}|[？?][！!]|[！!][？?]/u, score: 12, tag: '情绪拉满' },
];

const QUESTION_RE = /[？?]|^(?:怎么|为啥|为什么|能不能|可不可以|请问|是不是|有没有|如果|假如|假设|到底|究竟|谁能告诉我|帮我算|帮我看看|你觉得|你会不会|你能不能)|(?:吗|呢|么|怎么办|怎么回事|啥意思|什么意思|是真的吗|行不行|好不好|对不对)[？?！!。~～]*$/u;

const LAUGH_RE = /哈哈|笑死|噗|hh+|233+|ww+|lol|lmao|乐死/giu;

function safePath(root, ...parts) {
  const base = path.resolve(root);
  const full = path.join(base, ...parts);
  for (let current = full; current !== base; current = path.dirname(current)) {
    if (fs.existsSync(current) && fs.lstatSync(current).isSymbolicLink()) {
      throw fault('数据目录包含符号链接，已停止读取。', 409);
    }
  }
  return full;
}

function localParts(ms) {
  const d = new Date(ms);
  const year = d.getFullYear();
  const month = d.getMonth() + 1;
  const day = d.getDate();
  const hour = d.getHours();
  const minute = d.getMinutes();
  const pad = n => String(n).padStart(2, '0');
  return {
    year,
    month,
    day,
    hour,
    minute,
    dateKey: `${year}-${pad(month)}-${pad(day)}`,
    timeText: `${pad(hour)}:${pad(minute)}`,
    quarter: Math.floor((month - 1) / 3),
  };
}

function cleanText(text, max = 500) {
  const s = String(text ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ').replace(/\r\n/g, '\n').trim();
  const chars = Array.from(s);
  return chars.length > max ? chars.slice(0, max).join('') + '…' : s;
}

function baseChatKey(chat) {
  return String(chat ?? '').replace(MODE_SUFFIX, '');
}

function chatModeOf(chat) {
  if (String(chat).endsWith(':assistant-chat')) return 'assistant-chat';
  if (String(chat).endsWith(':assistant')) return 'assistant';
  return 'social';
}

function sanitizeVisibleText(text) {
  return String(text ?? '')
    .replace(/\[表情内容缓存：[^\]]*\]/gu, '')
    .replace(/\[STICKER:[a-f0-9]{16,64}\]/gi, '')
    .replace(/\[(?:已发送微信原生表情包|微信原生表情已提交，送达待确认|表情包(?:：[^\]]*)?|动画表情)\]/gu, '')
    .replace(/^RESPOND:\s*/i, '')
    .trim();
}

const STICKER_TEXT_RE = /^\[(?:已发送微信原生表情包|微信原生表情已提交，送达待确认|表情包(?:：[^\]]*)?|动画表情|STICKER:[^\]]+)\]$/u;
const MEDIA_ONLY_RE = /^\[(?:图片|语音，尚未转写|拍一拍|文件|合并转发聊天记录|引用回复，正文为空)(?:[：:\s][^\]]*)?\]$/u;

function optionalJson(file) {
  try {
    return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) : {};
  } catch {
    return {};
  }
}

function loadStickerStore(root) {
  const collectedBase = safePath(root, 'state', 'stickers', 'collected');
  if (!fs.existsSync(collectedBase)) return null;
  const weflow = optionalJson(safePath(root, 'state', 'weflow', 'WeFlow-config.json'));
  const io = optionalJson(safePath(root, 'state', 'wechat-io-config.json'));
  const accountDir = readerAccountDirectory(root, weflow);
  const candidateKeys = new Set();
  if (accountDir) {
    for (const wxid of [io.self_wxid, weflow.myWxid, String(weflow.myWxid ?? '').replace(/_[a-zA-Z0-9]{4}$/, '')]) {
      if (wxid) candidateKeys.add(crypto.createHash('sha256').update(`${accountDir}|${wxid}`).digest('hex'));
    }
  }
  let chosen = null;
  for (const key of candidateKeys) {
    const dir = safePath(root, 'state', 'stickers', 'collected', key.slice(0, 32));
    const idxFile = path.join(dir, 'index.json');
    if (fs.existsSync(idxFile)) {
      chosen = { dir, index: optionalJson(idxFile) };
      break;
    }
  }
  // Fallback: if only one valid collected directory matches an existing index.json when reader config wasn't populated in tests
  if (!chosen) {
    const dirs = fs.readdirSync(collectedBase, { withFileTypes: true }).filter(d => d.isDirectory() && /^[a-f0-9]{32}$/.test(d.name));
    for (const d of dirs) {
      const dir = path.join(collectedBase, d.name);
      const idxFile = path.join(dir, 'index.json');
      if (!fs.existsSync(idxFile)) continue;
      const idx = optionalJson(idxFile);
      if (HEX64.test(idx?.account ?? '') && (!candidateKeys.size || candidateKeys.has(idx.account))) {
        chosen = { dir, index: idx };
        break;
      }
    }
  }
  if (!chosen) return null;

  const { dir, index } = chosen;
  const accountKey = HEX64.test(index?.account ?? '') ? index.account : '';
  const allItems = new Map();
  for (const bucket of ['archive', 'waiting', 'entries']) {
    for (const [digest, item] of Object.entries(index?.[bucket] ?? {})) {
      if (HEX64.test(digest)) allItems.set(digest, item);
    }
  }
  const aliasToDigest = new Map();
  for (const [aliasId, meta] of Object.entries(index?.aliases ?? {})) {
    if (HEX64.test(aliasId) && HEX64.test(meta?.digest ?? '')) aliasToDigest.set(aliasId, meta.digest);
  }
  const boundCache = new Map();

  function stickerName(digest) {
    const item = allItems.get(digest);
    if (!item) return '';
    const rawName = String(item.name ?? item.manualLabel?.description ?? '').trim();
    if (rawName && !rawName.startsWith('聊天收集的表情 ')) return rawName;
    const tags = item.manualLabel?.tags;
    if (Array.isArray(tags) && tags.length) return tags.slice(0, 2).join(' · ');
    return '';
  }

  function hasImageFile(digest) {
    if (!HEX64.test(digest)) return false;
    const file = path.join(dir, `${digest}.gif`);
    try {
      const st = fs.lstatSync(file);
      return st.isFile() && !st.isSymbolicLink() && st.size > 0 && st.size <= 8 * 1024 * 1024;
    } catch {
      return false;
    }
  }

  function resolve(rawId, baseChat) {
    if (!HEX64.test(rawId ?? '')) return null;
    if (allItems.has(rawId) || hasImageFile(rawId)) {
      return { id: rawId, name: stickerName(rawId), hasImage: hasImageFile(rawId) };
    }
    const viaAlias = aliasToDigest.get(rawId);
    if (viaAlias) {
      return { id: viaAlias, name: stickerName(viaAlias), hasImage: hasImageFile(viaAlias) };
    }
    if (accountKey && baseChat) {
      const cacheKey = `${baseChat}\0${rawId}`;
      if (boundCache.has(cacheKey)) return boundCache.get(cacheKey);
      let found = null;
      for (const digest of allItems.keys()) {
        const bound = crypto.createHash('sha256').update(`group-sticker:${accountKey}:${baseChat}:${digest}`).digest('hex');
        if (bound === rawId) {
          found = { id: digest, name: stickerName(digest), hasImage: hasImageFile(digest) };
          break;
        }
      }
      boundCache.set(cacheKey, found);
      if (found) return found;
    }
    return { id: rawId, name: '', hasImage: false };
  }

  return { dir, accountKey, resolve, hasImageFile, stickerName };
}

export function readAnnualStickerImage({ root, id }) {
  if (!HEX64.test(id ?? '')) throw fault('表情编号无效。');
  const store = loadStickerStore(root);
  if (!store) throw fault('表情图库不可用。', 404);
  const resolved = store.resolve(id, '');
  const digest = resolved?.id ?? id;
  if (!HEX64.test(digest)) throw fault('表情编号无效。');
  const file = path.join(store.dir, `${digest}.gif`);
  if (!fs.existsSync(file)) throw fault('该表情原图已不在本地。', 404);
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size === 0 || stat.size > 8 * 1024 * 1024) {
    throw fault('表情文件无效。', 409);
  }
  const raw = fs.readFileSync(file);
  let mime = '';
  if (raw.subarray(0, 6).equals(Buffer.from('GIF87a')) || raw.subarray(0, 6).equals(Buffer.from('GIF89a'))) mime = 'image/gif';
  else if (raw.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))) mime = 'image/png';
  else if (raw[0] === 0xff && raw[1] === 0xd8) mime = 'image/jpeg';
  else if (raw.subarray(0, 4).toString('ascii') === 'RIFF' && raw.subarray(8, 12).toString('ascii') === 'WEBP') mime = 'image/webp';
  if (!mime) throw fault('表情格式不受支持。', 409);
  return { id: digest, mime, base64: raw.toString('base64'), name: store.stickerName(digest) };
}

function reportCacheFile(root, accountScope, year, scopeChat, includeAssistant) {
  const keyHash = crypto.createHash('sha256').update(`${year}\0${scopeChat}\0${includeAssistant ? '1' : '0'}`).digest('hex').slice(0, 16);
  return safePath(root, 'state', 'accounts', accountScope, 'annual-reports', `${year}-${keyHash}.json`);
}

function readCachedNarrative(root, accountScope, year, scopeChat, includeAssistant) {
  try {
    const file = reportCacheFile(root, accountScope, year, scopeChat, includeAssistant);
    if (!fs.existsSync(file)) return null;
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 256 * 1024) return null;
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (data?.version !== 1 || data.accountScope !== accountScope || data.year !== year) return null;
    return data.narrative ?? null;
  } catch {
    return null;
  }
}

export function saveAnnualNarrative({ root, accountScope, year, scopeChat = 'all', includeAssistant = false, narrative }) {
  if (!HEX64.test(accountScope ?? '')) throw fault('账号标识无效。', 409);
  const file = reportCacheFile(root, accountScope, year, scopeChat, includeAssistant);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const payload = { version: 1, accountScope, year, scopeChat, includeAssistant: Boolean(includeAssistant), savedAt: Date.now(), narrative };
  const tmp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
  return payload;
}

function extractTopPhrases(aiRows) {
  const counts = new Map();
  const example = new Map();
  for (const row of aiRows) {
    const text = row.visibleText;
    if (!text || text.length < 2) continue;
    const seenInRow = new Set();
    const runs = text.match(/[\p{Script=Han}]{2,}/gu) ?? [];
    for (const run of runs) {
      const chars = Array.from(run);
      for (const n of [4, 3, 2]) {
        if (chars.length < n) continue;
        for (let i = 0; i <= chars.length - n; i++) {
          const gram = chars.slice(i, i + n).join('');
          if (STOP_PHRASES.has(gram) || seenInRow.has(gram)) continue;
          // Skip repeated single-character junk unless it's classic laugh/emotion like 哈哈哈
          if (/^(.)\1+$/u.test(gram) && !/^[哈呵嘿呜啊哇]+$/u.test(gram)) continue;
          seenInRow.add(gram);
          counts.set(gram, (counts.get(gram) ?? 0) + 1);
          if (!example.has(gram)) example.set(gram, row);
        }
      }
    }
  }
  const ranked = [...counts.entries()]
    .filter(([, c]) => c >= 2)
    .sort((a, b) => b[1] - a[1] || b[0].length - a[0].length || a[0].localeCompare(b[0]));

  // Suppress shorter substrings that are mostly just slices of a higher-ranked longer phrase.
  const selected = [];
  for (const [phrase, count] of ranked) {
    if (selected.length >= 12) break;
    const shadowed = selected.some(item => item.phrase.includes(phrase) && count <= item.count * 1.25);
    if (shadowed) continue;
    const ex = example.get(phrase);
    selected.push({
      phrase,
      count,
      exampleSeq: ex.seq,
      exampleChat: ex.chat,
      exampleChatName: ex.chatName,
      exampleAt: ex.atMs,
      exampleText: cleanText(ex.visibleText, 120),
    });
  }
  return selected;
}

function scoreWildQuestion(row, reply, localHour) {
  const text = row.visibleText;
  const len = Array.from(text).length;
  if (len < 4 || len > 260) return null;
  if (!QUESTION_RE.test(text)) return null;
  // Skip trivial single-word pings like "在吗？" or "？"
  if (/^(?:在吗|在么|在不在|干嘛呢|干啥呢|怎么了|啥情况|真的吗|是吗|啊|嗯|哦|哈哈)+[？?！!。~～\s]*$/u.test(text)) {
    return null;
  }
  let score = 10;
  const tags = [];
  for (const rule of WILD_PATTERNS) {
    if (rule.re.test(text)) {
      score += rule.score;
      if (!tags.includes(rule.tag)) tags.push(rule.tag);
    }
  }
  if (localHour >= 0 && localHour <= 4) {
    score += 14;
    if (!tags.includes('深夜发问')) tags.push('深夜发问');
  }
  if (len >= 12 && len <= 120) score += 8;
  const qMarks = (text.match(/[？?]/g) ?? []).length;
  if (qMarks >= 2) {
    score += Math.min(12, qMarks * 4);
    if (!tags.includes('连环追问')) tags.push('连环追问');
  }
  if (reply) {
    score += 10;
    if (/离谱|哈哈|笑死|好家伙|抽象|什么鬼|认真的|脑洞|灵魂/u.test(reply.visibleText)) {
      score += 16;
      if (!tags.includes('AI 都惊了')) tags.push('AI 都惊了');
    }
  }
  if (!tags.length) tags.push('年度提问');
  return { score, tags: tags.slice(0, 3) };
}

function extractWildQuestions(allRows) {
  // Index AI replies by chat sorted by timestamp so we can pair each incoming question with AI's immediate reply.
  const aiByChat = new Map();
  for (const row of allRows) {
    if (!row.isAi) continue;
    let list = aiByChat.get(row.chat);
    if (!list) { list = []; aiByChat.set(row.chat, list); }
    list.push(row);
  }
  const candidates = [];
  const seenText = new Set();
  for (const row of allRows) {
    if (row.isAi || row.isForwarded) continue;
    const text = row.visibleText;
    if (!text) continue;
    const norm = text.toLowerCase().replace(/\s+/g, '');
    if (seenText.has(norm)) continue;
    const replies = aiByChat.get(row.chat) ?? [];
    // Find earliest confirmed AI reply within 10 minutes after this question.
    const reply = replies.find(r => r.atMs >= row.atMs && r.atMs - row.atMs <= 10 * 60 * 1000 && r.seq > row.seq) ?? null;
    const scored = scoreWildQuestion(row, reply, row.local.hour);
    if (!scored) continue;
    seenText.add(norm);
    candidates.push({
      seq: row.seq,
      chat: row.chat,
      baseChat: row.baseChat,
      chatName: row.chatName,
      senderName: row.senderName || row.chatName,
      at: row.atMs,
      dateText: `${row.local.dateKey} ${row.local.timeText}`,
      questionText: cleanText(text, 220),
      replySeq: reply?.seq ?? null,
      replyAt: reply?.atMs ?? null,
      replyText: reply ? cleanText(reply.visibleText, 240) : '',
      score: scored.score,
      tags: scored.tags,
    });
  }
  candidates.sort((a, b) => b.score - a.score || b.at - a.at);
  return candidates.slice(0, 8);
}

function openHistoryReadOnly(root, accountScope) {
  const file = safePath(root, 'state', 'chat-history', accountScope, 'history.sqlite');
  if (!fs.existsSync(file)) return null;
  safePath(root, 'state', 'chat-history', accountScope, 'history.sqlite-wal');
  safePath(root, 'state', 'chat-history', accountScope, 'history.sqlite-shm');
  if (!fs.statSync(file).isFile()) throw fault('历史数据库文件无效。', 409);
  return new DatabaseSync(file, { readOnly: true });
}

export function buildAnnualReport({
  root,
  accountScope,
  year,
  scopeChat = 'all',
  includeAssistant = false,
  config = {},
  names = new Map(),
  now = Date.now,
}) {
  if (!HEX64.test(accountScope ?? '')) throw fault('请先连接并验证微信账号，再生成年度报告。', 409);
  const currentYear = new Date(now()).getFullYear();
  const requestedYear = year === undefined || year === null || year === '' ? currentYear : Number(year);
  if (!Number.isInteger(requestedYear) || requestedYear < 2020 || requestedYear > 2100) {
    throw fault('年份参数无效。');
  }
  if (scopeChat !== 'all' && !CHAT_KEY.test(scopeChat)) {
    throw fault('聊天范围参数无效。');
  }

  const allowedChats = new Set([
    ...(config?.wechat?.whitelist?.private ?? []).map(id => 'wechat:private:' + String(id)),
    ...(config?.wechat?.whitelist?.groups ?? []).map(id => 'wechat:group:' + String(id)),
  ]);
  if (scopeChat !== 'all' && allowedChats.size && !allowedChats.has(scopeChat)) {
    throw fault('所选聊天不在当前允许范围内。', 403);
  }

  const nameOf = (baseKey, fallbackName) => {
    const fromMap = names instanceof Map ? names.get(baseKey) : names?.[baseKey];
    if (fromMap) return fromMap;
    if (fallbackName) return fallbackName;
    const parts = baseKey.split(':');
    return (parts[1] === 'group' ? '群聊' : '好友') + ' · ' + (parts[2] ?? '').slice(-4);
  };

  const yearStart = new Date(requestedYear, 0, 1, 0, 0, 0, 0).getTime() / 1000;
  const yearEnd = new Date(requestedYear + 1, 0, 1, 0, 0, 0, 0).getTime() / 1000;

  const yearSet = new Set([currentYear, requestedYear]);
  const allRows = [];
  const checkpoints = [];
  let usageRows = [];
  const stickerStore = loadStickerStore(root);

  const db = openHistoryReadOnly(root, accountScope);
  if (db) {
    try {
      // Discover available years quickly
      for (const row of db.prepare("SELECT at FROM records WHERE source!='legacy-context'").all()) {
        const ts = Number(row.at);
        if (Number.isFinite(ts) && ts > 0) {
          const y = new Date(ts * 1000).getFullYear();
          if (y >= 2020 && y <= 2100) yearSet.add(y);
        }
      }
      const chatMatches = chat => {
        const base = baseChatKey(chat);
        const mode = chatModeOf(chat);
        if (!includeAssistant && mode !== 'social') return false;
        if (scopeChat !== 'all' && base !== scopeChat) return false;
        return true;
      };

      const rawRecords = db
        .prepare("SELECT seq, chat, at, body, source FROM records WHERE source!='legacy-context' AND at>=? AND at<? ORDER BY at ASC, seq ASC")
        .all(yearStart, yearEnd);
      for (const rec of rawRecords) {
        if (!chatMatches(rec.chat)) continue;
        let body;
        try { body = JSON.parse(rec.body); } catch { continue; }
        const isAi = body.outgoing === true;
        if (isAi && body.delivery_status && body.delivery_status !== 'confirmed') continue;
        const atMs = Math.round(Number(rec.at) * 1000);
        const baseChat = baseChatKey(rec.chat);
        const rawText = String(body.text ?? '').trim();
        const rawStickerId = typeof body.sticker_id === 'string' && HEX64.test(body.sticker_id) ? body.sticker_id : '';
        const visibleText = sanitizeVisibleText(rawText);
        const isStickerPlaceholder = STICKER_TEXT_RE.test(rawText);
        const isMediaPlaceholder = MEDIA_ONLY_RE.test(rawText);
        const isStickerRecord = Boolean(rawStickerId) || isStickerPlaceholder;
        const isTextDialogue = !isMediaPlaceholder && visibleText.length > 0;
        const resolvedSticker = rawStickerId ? (stickerStore?.resolve(rawStickerId, baseChat) ?? { id: rawStickerId, name: '', hasImage: false }) : null;
        allRows.push({
          seq: rec.seq,
          chat: rec.chat,
          baseChat,
          kind: baseChat.startsWith('wechat:group:') ? 'group' : 'private',
          chatName: nameOf(baseChat, body.conversation_name),
          senderName: String(body.sender_name ?? '').trim(),
          atMs,
          local: localParts(atMs),
          isAi,
          proactive: body.proactive === true,
          stickerId: resolvedSticker?.id ?? '',
          stickerName: resolvedSticker?.name ?? '',
          stickerHasImage: resolvedSticker?.hasImage === true,
          isStickerRecord,
          isTextDialogue,
          isForwarded: Boolean(body.forwardedRecord),
          visibleText,
          chars: isTextDialogue ? Array.from(visibleText).length : 0,
        });
      }

      const rawCheckpoints = db
        .prepare('SELECT id, chat, at, text FROM checkpoints WHERE at>=? AND at<? ORDER BY at ASC, id ASC')
        .all(yearStart * 1000, yearEnd * 1000);
      for (const cp of rawCheckpoints) {
        if (!chatMatches(cp.chat)) continue;
        const atMs = Number(cp.at);
        checkpoints.push({
          id: cp.id,
          chat: cp.chat,
          baseChat: baseChatKey(cp.chat),
          at: atMs,
          local: localParts(atMs),
          text: cleanText(cp.text, 260),
        });
      }

      const rawUsage = db
        .prepare('SELECT id, chat, at, provider, model, purpose, status, u, r, w, o FROM usage WHERE at>=? AND at<? ORDER BY at ASC')
        .all(yearStart * 1000, yearEnd * 1000);
      usageRows = rawUsage.filter(row => chatMatches(row.chat));
    } finally {
      db.close();
    }
  }

  const aiAllRows = allRows.filter(r => r.isAi);
  const aiRows = aiAllRows.filter(r => r.isTextDialogue);
  const aiStickerRows = aiAllRows.filter(r => r.isStickerRecord);
  const incomingRows = allRows.filter(r => !r.isAi && r.isTextDialogue);

  // Daily & hourly rhythm
  const dailyCounts = {};
  const dailyAiRows = new Map();
  const hourlyCounts = Array(24).fill(0);
  const chatStats = new Map();
  const stickerCounts = new Map();
  let totalAiChars = 0;
  let proactiveCount = 0;
  let stickerCount = 0;
  let exclamationCount = 0;
  let questionCount = 0;
  let laughCount = 0;
  const lengthBuckets = { short: 0, medium: 0, long: 0 };
  let longestReply = null;
  let latestNight = null;
  let latestEvening = null;
  let sampleProactive = null;

  const ensureChatStat = row => {
    let stat = chatStats.get(row.baseChat);
    if (!stat) {
      stat = { key: row.baseChat, name: row.chatName, kind: row.kind, aiCount: 0, incomingCount: 0, aiChars: 0, proactiveCount: 0 };
      chatStats.set(row.baseChat, stat);
    }
    if (row.chatName && !stat.name) stat.name = row.chatName;
    return stat;
  };

  for (const row of incomingRows) {
    ensureChatStat(row).incomingCount++;
  }

  for (const row of aiStickerRows) {
    stickerCount++;
    if (row.stickerId) {
      const prev = stickerCounts.get(row.stickerId) ?? {
        id: row.stickerId,
        name: row.stickerName || '',
        hasImage: row.stickerHasImage === true,
        count: 0,
        lastAt: 0,
      };
      prev.count++;
      prev.lastAt = Math.max(prev.lastAt, row.atMs);
      if (!prev.name && row.stickerName) prev.name = row.stickerName;
      if (row.stickerHasImage) prev.hasImage = true;
      stickerCounts.set(row.stickerId, prev);
    }
  }

  for (const row of aiRows) {
    const stat = ensureChatStat(row);
    stat.aiCount++;
    stat.aiChars += row.chars;
    totalAiChars += row.chars;
    if (row.proactive) {
      proactiveCount++;
      stat.proactiveCount++;
      if (!sampleProactive || row.chars > sampleProactive.chars) sampleProactive = row;
    }
    dailyCounts[row.local.dateKey] = (dailyCounts[row.local.dateKey] ?? 0) + 1;
    if (!dailyAiRows.has(row.local.dateKey)) dailyAiRows.set(row.local.dateKey, []);
    dailyAiRows.get(row.local.dateKey).push(row);
    hourlyCounts[row.local.hour]++;

    if (row.chars > 0) {
      if (row.chars <= 15) lengthBuckets.short++;
      else if (row.chars <= 60) lengthBuckets.medium++;
      else lengthBuckets.long++;
      if (/[！!]/u.test(row.visibleText)) exclamationCount++;
      if (/[？?]/u.test(row.visibleText)) questionCount++;
      const laughs = row.visibleText.match(LAUGH_RE);
      if (laughs) laughCount += laughs.length;
      if (!longestReply || row.chars > longestReply.chars) longestReply = row;

      // Latest night quote: prefer 00:00–04:59 (latest hour:minute), fallback to 22:00–23:59
      const minuteOfDay = row.local.hour * 60 + row.local.minute;
      if (row.local.hour >= 0 && row.local.hour <= 4) {
        if (!latestNight || minuteOfDay > latestNight.minuteOfDay) {
          latestNight = { row, minuteOfDay };
        }
      } else if (row.local.hour >= 22) {
        if (!latestEvening || minuteOfDay > latestEvening.minuteOfDay) {
          latestEvening = { row, minuteOfDay };
        }
      }
    }
  }

  const quoteOf = row =>
    row
      ? {
          seq: row.seq,
          chat: row.chat,
          baseChat: row.baseChat,
          chatName: row.chatName,
          at: row.atMs,
          dateText: `${row.local.dateKey} ${row.local.timeText}`,
          timeText: row.local.timeText,
          chars: row.chars,
          text: cleanText(row.visibleText, 240),
        }
      : null;

  const peakDayEntry = Object.entries(dailyCounts).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0];
  let peakDay = null;
  if (peakDayEntry) {
    const [date, count] = peakDayEntry;
    const dayRows = (dailyAiRows.get(date) ?? []).filter(r => r.chars >= 4);
    const sample = dayRows.sort((a, b) => b.chars - a.chars)[0] ?? dailyAiRows.get(date)?.[0] ?? null;
    peakDay = { date, count, sample: quoteOf(sample) };
  }

  let peakHour = { hour: 0, count: 0 };
  for (let h = 0; h < 24; h++) {
    if (hourlyCounts[h] > peakHour.count) peakHour = { hour: h, count: hourlyCounts[h] };
  }

  const topChats = [...chatStats.values()]
    .filter(c => c.aiCount > 0 || c.incomingCount > 0)
    .sort((a, b) => b.aiCount - a.aiCount || b.incomingCount - a.incomingCount)
    .slice(0, 6)
    .map(c => ({
      ...c,
      share: aiRows.length ? Math.round((c.aiCount / aiRows.length) * 1000) / 10 : 0,
    }));

  const privateCount = aiRows.filter(r => r.kind === 'private').length;
  const groupCount = aiRows.filter(r => r.kind === 'group').length;

  const topPhrases = extractTopPhrases(aiRows);
  const topStickers = [...stickerCounts.values()].sort((a, b) => b.count - a.count || b.lastAt - a.lastAt).slice(0, 6);
  const wildQuestionCandidates = extractWildQuestions(allRows.filter(r => r.isTextDialogue));

  // Quarterly timeline
  const quarterNames = ['第一季度 · 春', '第二季度 · 夏', '第三季度 · 秋', '第四季度 · 冬'];
  const timeline = [0, 1, 2, 3].map(q => {
    const qAi = aiRows.filter(r => r.local.quarter === q);
    const qCp = checkpoints.filter(cp => cp.local.quarter === q);
    const representative = qAi.filter(r => r.chars >= 8 && r.chars <= 160).sort((a, b) => b.chars - a.chars)[0] ?? qAi[0] ?? null;
    return {
      quarter: q + 1,
      label: quarterNames[q],
      aiCount: qAi.length,
      activeDays: new Set(qAi.map(r => r.local.dateKey)).size,
      checkpointText: qCp.at(-1)?.text ?? '',
      sample: quoteOf(representative),
    };
  });

  // Usage metrics
  const usageSummary = summarizeUsage(usageRows);
  const modelMap = new Map();
  for (const row of usageRows) {
    const key = `${row.provider || 'unknown'}/${row.model || 'unknown'}`;
    const entry = modelMap.get(key) ?? { provider: row.provider || '', model: row.model || '未知模型', calls: 0 };
    entry.calls++;
    modelMap.set(key, entry);
  }
  const models = [...modelMap.values()].sort((a, b) => b.calls - a.calls).slice(0, 5);
  const topModel = models[0]?.model ?? config?.dsh?.model ?? '';
  const topProvider = models[0]?.provider ?? config?.dsh?.provider ?? '';

  const highlights = [
    latestNight?.row || latestEvening?.row ? { kind: 'late-night', title: latestNight ? '最熬夜的一句' : '深夜告别的一句', quote: quoteOf((latestNight ?? latestEvening).row) } : null,
    longestReply ? { kind: 'longest', title: '年度最长小作文', quote: quoteOf(longestReply) } : null,
    sampleProactive ? { kind: 'proactive', title: '最主动的一次搭话', quote: quoteOf(sampleProactive) } : null,
    peakDay?.sample ? { kind: 'peak-day', title: `话痨巅峰日（${peakDay.date}）`, quote: peakDay.sample } : null,
  ].filter(Boolean);

  const scopeLabel = scopeChat === 'all' ? '全部聊天' : nameOf(scopeChat);
  const personaName = scopeChat === 'all'
    ? (config?.persona?.default ?? '默认人格')
    : (config?.persona?.chats?.[scopeChat] ?? config?.persona?.default ?? '默认人格');

  const cachedNarrative = readCachedNarrative(root, accountScope, requestedYear, scopeChat, includeAssistant);

  return {
    version: 1,
    generatedAt: now(),
    accountScope,
    year: requestedYear,
    years: [...yearSet].sort((a, b) => b - a),
    scopeChat,
    scopeLabel,
    includeAssistant: Boolean(includeAssistant),
    summary: {
      activeDays: Object.keys(dailyCounts).length,
      aiMessages: aiRows.length,
      incomingMessages: incomingRows.length,
      totalAiChars,
      avgAiChars: aiRows.length ? Math.round(totalAiChars / aiRows.length) : 0,
      proactiveCount,
      stickerCount,
      firstAiAt: aiRows[0]?.atMs ?? null,
      lastAiAt: aiRows.at(-1)?.atMs ?? null,
      topModel,
      topProvider,
      personaName,
    },
    rhythm: {
      dailyCounts,
      hourlyCounts,
      peakDay,
      peakHour,
      latestNight: quoteOf((latestNight ?? latestEvening)?.row ?? null),
    },
    social: {
      topChats,
      privateCount,
      groupCount,
    },
    style: {
      topPhrases,
      lengthBuckets,
      exclamationCount,
      questionCount,
      laughCount,
      longestReply: quoteOf(longestReply),
    },
    stickers: topStickers,
    wildestQuestion: wildQuestionCandidates[0] ?? null,
    wildQuestionCandidates,
    timeline,
    highlights,
    usage: {
      calls: usageSummary.calls,
      inputTokens: usageSummary.P,
      outputTokens: usageSummary.O,
      cacheReadTokens: usageSummary.R,
      cacheReadRate: usageSummary.cacheReadRate,
      models,
    },
    narrative: cachedNarrative,
  };
}

export function readQuoteContext({ root, accountScope, chat, seq, radius = 3 }) {
  if (!HEX64.test(accountScope ?? '')) throw fault('请先连接并验证微信账号。', 409);
  const seqNum = Number(seq);
  const rad = Math.max(1, Math.min(8, Number(radius) || 3));
  if (!Number.isSafeInteger(seqNum) || seqNum < 1) throw fault('消息编号无效。');
  if (!CHAT_KEY.test(baseChatKey(chat ?? ''))) throw fault('会话标识无效。');

  const db = openHistoryReadOnly(root, accountScope);
  if (!db) throw fault('暂无历史记录。', 404);
  try {
    const before = db
      .prepare("SELECT seq, at, body FROM records WHERE chat=? AND source!='legacy-context' AND seq<=? ORDER BY seq DESC LIMIT ?")
      .all(chat, seqNum, rad + 1)
      .reverse();
    const after = db
      .prepare("SELECT seq, at, body FROM records WHERE chat=? AND source!='legacy-context' AND seq>? ORDER BY seq ASC LIMIT ?")
      .all(chat, seqNum, rad);
    const rows = [...before, ...after].map(r => {
      let body = {};
      try { body = JSON.parse(r.body); } catch {}
      const atMs = Math.round(Number(r.at) * 1000);
      const lp = localParts(atMs);
      return {
        seq: r.seq,
        at: atMs,
        dateText: `${lp.dateKey} ${lp.timeText}`,
        outgoing: body.outgoing === true,
        senderName: body.outgoing === true ? 'AI' : String(body.sender_name || '对方'),
        text: cleanText(sanitizeVisibleText(body.text ?? ''), 400) || (body.sticker_id ? '[表情包]' : '[非文本消息]'),
        target: r.seq === seqNum,
      };
    });
    return { chat, seq: seqNum, rows };
  } finally {
    db.close();
  }
}

export function maskReport(report) {
  const clone = structuredClone(report);
  const chatAliases = new Map();
  let friendIndex = 0;
  let groupIndex = 0;
  const aliasFor = (baseChat, kind) => {
    if (!baseChat || baseChat === 'all') return '全部聊天';
    if (!chatAliases.has(baseChat)) {
      const isGroup = kind === 'group' || String(baseChat).startsWith('wechat:group:');
      if (isGroup) chatAliases.set(baseChat, `群聊 ${++groupIndex}`);
      else chatAliases.set(baseChat, `好友 ${String.fromCharCode(64 + (++friendIndex))}`);
    }
    return chatAliases.get(baseChat);
  };
  const scrub = text =>
    String(text ?? '')
      .replace(/\bwxid_[a-zA-Z0-9_-]+\b/gi, '[微信号]')
      .replace(/\b1[3-9]\d{9}\b/g, '[手机号]')
      .replace(/\b\d{8,}\b/g, '[数字]');

  if (clone.scopeChat !== 'all') clone.scopeLabel = aliasFor(clone.scopeChat);
  for (const c of clone.social.topChats) c.name = aliasFor(c.key, c.kind);
  const maskQuote = q => {
    if (!q) return q;
    q.chatName = aliasFor(q.baseChat);
    q.text = scrub(q.text);
    return q;
  };
  if (clone.rhythm.peakDay?.sample) maskQuote(clone.rhythm.peakDay.sample);
  if (clone.rhythm.latestNight) maskQuote(clone.rhythm.latestNight);
  if (clone.style.longestReply) maskQuote(clone.style.longestReply);
  for (const p of clone.style.topPhrases) {
    p.exampleChatName = aliasFor(baseChatKey(p.exampleChat));
    p.exampleText = scrub(p.exampleText);
  }
  for (const w of clone.wildQuestionCandidates) {
    w.chatName = aliasFor(w.baseChat);
    w.senderName = '某位好友';
    w.questionText = scrub(w.questionText);
    w.replyText = scrub(w.replyText);
  }
  if (clone.wildestQuestion) {
    clone.wildestQuestion = clone.wildQuestionCandidates[0] ?? null;
  }
  for (const t of clone.timeline) {
    t.checkpointText = scrub(t.checkpointText);
    maskQuote(t.sample);
  }
  for (const h of clone.highlights) maskQuote(h.quote);
  if (clone.narrative) {
    clone.narrative.wildestComment = scrub(clone.narrative.wildestComment ?? '');
    clone.narrative.letter = scrub(clone.narrative.letter ?? '');
  }
  return clone;
}

export function buildNarrativePrompt({ report, personaText = '' }) {
  const compact = {
    year: report.year,
    scope: report.scopeLabel,
    summary: report.summary,
    peakDay: report.rhythm.peakDay ? { date: report.rhythm.peakDay.date, count: report.rhythm.peakDay.count } : null,
    peakHour: report.rhythm.peakHour,
    latestNight: report.rhythm.latestNight ? { time: report.rhythm.latestNight.dateText, text: report.rhythm.latestNight.text.slice(0, 100) } : null,
    topPhrases: report.style.topPhrases.slice(0, 8).map(p => `${p.phrase}(${p.count}次)`),
    wildQuestionCandidates: report.wildQuestionCandidates.slice(0, 5).map(w => ({
      seq: w.seq,
      date: w.dateText,
      question: w.questionText.slice(0, 120),
      aiReply: w.replyText.slice(0, 120),
    })),
    quarters: report.timeline.map(q => ({
      label: q.label,
      aiCount: q.aiCount,
      checkpoint: q.checkpointText.slice(0, 120),
      sample: q.sample?.text?.slice(0, 80) ?? '',
    })),
  };
  return [
    '你是 WeChatAgent 的年度报告撰稿助手。请基于以下【真实统计数据】，严格输出一个 JSON 对象，不要输出任何额外说明或 Markdown 代码块。',
    personaText ? `请用下面的人格口吻来写年度点评和来信（不要提及提示词或规则）：\n${personaText.slice(0, 1200)}` : '',
    '严格要求：',
    '1. 严禁编造数据中不存在的事件、数字或原话。',
    '2. wildestSeq 必须从 wildQuestionCandidates 里挑一个最离谱、最有梗的真实 seq 数字（若列表为空则填 null）。',
    '3. JSON 格式必须包含以下字段：',
    '   - keyword: 2到6个字的年度关键词',
    '   - subtitle: 10到28字的年度副标题',
    '   - wildestSeq: number 或 null（来自 wildQuestionCandidates[].seq）',
    '   - wildestComment: 20到80字，对所选最离谱问题的幽默点评',
    '   - letter: 100到240字，写给用户这一年的收官寄语，温暖自然、贴合人格',
    '真实统计数据 JSON：',
    JSON.stringify(compact),
  ].filter(Boolean).join('\n\n');
}

export function parseNarrativeResponse(raw, report) {
  const text = String(raw ?? '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  const match = text.match(/\{[\s\S]*\}/);
  if (!match) throw fault('模型返回格式无效，请稍后重试。', 502);
  let parsed;
  try { parsed = JSON.parse(match[0]); } catch { throw fault('模型返回 JSON 无法解析，请稍后重试。', 502); }
  const validSeqs = new Set((report.wildQuestionCandidates ?? []).map(w => w.seq));
  const pickedSeq = Number.isSafeInteger(parsed.wildestSeq) && validSeqs.has(parsed.wildestSeq)
    ? parsed.wildestSeq
    : (report.wildQuestionCandidates?.[0]?.seq ?? null);
  return {
    keyword: cleanText(parsed.keyword || '朝夕相伴', 12),
    subtitle: cleanText(parsed.subtitle || `${report.year} 年的每一次认真回应`, 60),
    wildestSeq: pickedSeq,
    wildestComment: cleanText(parsed.wildestComment || '', 160),
    letter: cleanText(parsed.letter || '', 500),
    generatedAt: Date.now(),
    model: report.summary.topModel || '',
  };
}

export function formatAnnualReportMessage(report, { masked = false, wildestSeq = null } = {}) {
  const view = masked ? maskReport(report) : report;
  const s = view.summary;
  const pickedWild =
    (wildestSeq != null ? view.wildQuestionCandidates.find(w => w.seq === wildestSeq) : null) ??
    (view.narrative?.wildestSeq != null ? view.wildQuestionCandidates.find(w => w.seq === view.narrative.wildestSeq) : null) ??
    view.wildestQuestion;

  const lines = [
    `【${view.year} AI 年度回忆报告 · ${view.scopeLabel}】`,
    view.narrative?.keyword ? `年度关键词：${view.narrative.keyword}${view.narrative.subtitle ? ' — ' + view.narrative.subtitle : ''}` : '',
    '',
    `📊 年度数据`,
    `· 陪伴天数：${s.activeDays} 天`,
    `· AI 开口回复：${s.aiMessages.toLocaleString()} 次（累计 ${s.totalAiChars.toLocaleString()} 字，均长 ${s.avgAiChars} 字）`,
    s.proactiveCount ? `· AI 主动搭话：${s.proactiveCount} 次` : '',
    s.stickerCount ? `· 发送表情包：${s.stickerCount} 次` : '',
    view.rhythm.peakDay ? `· 话痨巅峰日：${view.rhythm.peakDay.date}（当天说了 ${view.rhythm.peakDay.count} 句）` : '',
    view.rhythm.peakHour?.count ? `· 最活跃时段：${String(view.rhythm.peakHour.hour).padStart(2, '0')}:00 档` : '',
    '',
    view.style.topPhrases.length
      ? `💬 年度口头禅：${view.style.topPhrases.slice(0, 6).map(p => `「${p.phrase}」`).join(' ')}`
      : '',
    view.rhythm.latestNight
      ? `🌙 最晚的一句（${view.rhythm.latestNight.dateText}）：「${cleanText(view.rhythm.latestNight.text, 80)}」`
      : '',
    pickedWild
      ? [
          '',
          `🤯 年度最离谱的问题（${pickedWild.dateText} · ${pickedWild.chatName}）`,
          `问：「${cleanText(pickedWild.questionText, 120)}」`,
          pickedWild.replyText ? `AI 回：「${cleanText(pickedWild.replyText, 120)}」` : '',
          view.narrative?.wildestComment ? `点评：${view.narrative.wildestComment}` : '',
        ].filter(Boolean).join('\n')
      : '',
    view.narrative?.letter
      ? `\n✉️ 给 ${view.year} 年的一段话：\n${view.narrative.letter}`
      : '',
    `\n—— 由 WeChatAgent 本地生成${masked ? '（已脱敏）' : ''}`,
  ].filter(line => line !== '');

  return cleanText(lines.join('\n'), 3500);
}
