export function createAnnualReportDeck({
  api,
  state,
  escapeHtml: esc,
  icon,
  toast,
}) {
  let overview = null;
  let report = null;
  let year = new Date().getFullYear();
  let chat = 'all';
  let includeAssistant = false;
  let masked = false;
  let wildestIndex = 0;
  let slide = 0;
  let subview = 'cards'; // 'cards' | 'context' | 'send'
  let contextData = null;
  let sendState = null;
  let loading = false;
  let busyNarrative = false;
  let errorMessage = '';
  let initialized = false;

  const fmtDate = ms => (ms ? new Date(ms).toLocaleDateString('zh-CN') : '—');
  const scrubText = text =>
    String(text ?? '')
      .replace(/\bwxid_[a-zA-Z0-9_-]+\b/gi, '[微信号]')
      .replace(/\b1[3-9]\d{9}\b/g, '[手机号]')
      .replace(/\b\d{8,}\b/g, '[数字]');

  function viewReport(raw, forceMask = masked) {
    if (!raw || !forceMask) return raw;
    const copy = structuredClone(raw);
    const aliases = new Map();
    let f = 0, g = 0;
    const alias = (baseKey, kind) => {
      if (!baseKey || baseKey === 'all') return '全部聊天';
      if (!aliases.has(baseKey)) {
        const isGroup = kind === 'group' || String(baseKey).startsWith('wechat:group:');
        aliases.set(baseKey, isGroup ? `群聊 ${++g}` : `好友 ${String.fromCharCode(64 + (++f))}`);
      }
      return aliases.get(baseKey);
    };
    const maskQuote = q => {
      if (!q) return q;
      q.chatName = alias(q.baseChat);
      q.text = scrubText(q.text);
      return q;
    };
    if (copy.scopeChat !== 'all') copy.scopeLabel = alias(copy.scopeChat);
    for (const c of copy.social.topChats) c.name = alias(c.key, c.kind);
    if (copy.rhythm.peakDay?.sample) maskQuote(copy.rhythm.peakDay.sample);
    maskQuote(copy.rhythm.latestNight);
    maskQuote(copy.style.longestReply);
    for (const p of copy.style.topPhrases) {
      p.exampleChatName = alias(String(p.exampleChat).replace(/:(assistant|assistant-chat)$/, ''));
      p.exampleText = scrubText(p.exampleText);
    }
    for (const w of copy.wildQuestionCandidates) {
      w.chatName = alias(w.baseChat);
      w.senderName = '某位好友';
      w.questionText = scrubText(w.questionText);
      w.replyText = scrubText(w.replyText);
    }
    copy.wildestQuestion = copy.wildQuestionCandidates[0] ?? null;
    for (const t of copy.timeline) {
      t.checkpointText = scrubText(t.checkpointText);
      maskQuote(t.sample);
    }
    for (const h of copy.highlights) maskQuote(h.quote);
    if (copy.narrative) {
      copy.narrative.wildestComment = scrubText(copy.narrative.wildestComment ?? '');
      copy.narrative.letter = scrubText(copy.narrative.letter ?? '');
    }
    return copy;
  }

  function currentWildest(view) {
    const list = view?.wildQuestionCandidates ?? [];
    if (!list.length) return null;
    return list[wildestIndex % list.length];
  }

  function formatWeChatText(raw, useMask) {
    const view = viewReport(raw, useMask);
    const s = view.summary;
    const wild = currentWildest(view);
    const clip = (t, n) => {
      const a = Array.from(String(t ?? ''));
      return a.length > n ? a.slice(0, n).join('') + '…' : String(t ?? '');
    };
    return [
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
      view.style.topPhrases.length ? `💬 年度口头禅：${view.style.topPhrases.slice(0, 6).map(p => `「${p.phrase}」`).join(' ')}` : '',
      view.rhythm.latestNight ? `🌙 最晚的一句（${view.rhythm.latestNight.dateText}）：「${clip(view.rhythm.latestNight.text, 80)}」` : '',
      wild
        ? [
            '',
            `🤯 年度最离谱的问题（${wild.dateText} · ${wild.chatName}）`,
            `问：「${clip(wild.questionText, 120)}」`,
            wild.replyText ? `AI 回：「${clip(wild.replyText, 120)}」` : '',
            view.narrative?.wildestComment ? `点评：${view.narrative.wildestComment}` : '',
          ]
            .filter(Boolean)
            .join('\n')
        : '',
      view.narrative?.letter ? `\n✉️ 给 ${view.year} 年的一段话：\n${view.narrative.letter}` : '',
      `\n—— 由 WeChatAgent 本地生成${useMask ? '（已脱敏）' : ''}`,
    ]
      .filter(Boolean)
      .join('\n');
  }

  function renderHeatmap(view) {
    const start = new Date(view.year, 0, 1);
    const end = new Date(view.year, 11, 31);
    const counts = view.rhythm.dailyCounts ?? {};
    const max = Math.max(1, ...Object.values(counts));
    const cells = [];
    const pad = n => String(n).padStart(2, '0');
    const startOffset = (start.getDay() + 6) % 7;
    for (let i = 0; i < startOffset; i++) cells.push('<span class="ar-heat-cell empty" aria-hidden="true"></span>');
    for (let d = new Date(start); d <= end; d.setDate(d.getDate() + 1)) {
      const key = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
      const c = counts[key] ?? 0;
      const level = c === 0 ? 0 : c >= max * 0.75 ? 4 : c >= max * 0.45 ? 3 : c >= max * 0.2 ? 2 : 1;
      cells.push(`<span class="ar-heat-cell l${level}" title="${key}：AI 开口 ${c} 次"></span>`);
    }
    return `<div class="ar-heatmap" role="img" aria-label="${view.year} 年每日活跃热力图">${cells.join('')}</div>`;
  }

  function renderHourlyBars(view) {
    const hours = view.rhythm.hourlyCounts ?? Array(24).fill(0);
    const max = Math.max(1, ...hours);
    return `<div class="ar-hours" role="img" aria-label="24 小时活跃分布">${hours
      .map((count, h) => {
        const pct = Math.max(count ? 12 : 4, Math.round((count / max) * 100));
        return `<div class="ar-hour-col" title="${String(h).padStart(2, '0')}:00 档 · ${count} 次"><span class="ar-hour-bar" style="height:${pct}%"></span><small>${h % 6 === 0 ? String(h).padStart(2, '0') : ''}</small></div>`;
      })
      .join('')}</div>`;
  }

  function buildSlides(view) {
    const s = view.summary;
    const wild = currentWildest(view);
    const wildCount = view.wildQuestionCandidates.length;
    const heroKeyword = view.narrative?.keyword || (s.proactiveCount >= 10 ? '念念不忘' : s.aiMessages >= 500 ? '朝夕相伴' : '细水长流');
    const heroSubtitle = view.narrative?.subtitle || `${view.year} 年，AI 在 ${s.activeDays} 个日子里认真回应了 ${s.aiMessages.toLocaleString()} 次`;
    const maxChat = Math.max(1, ...view.social.topChats.map(c => c.aiCount));
    const totalLen = Math.max(1, view.style.lengthBuckets.short + view.style.lengthBuckets.medium + view.style.lengthBuckets.long);

    return [
      {
        id: 'cover',
        badge: `${view.year} 年度回忆 · ${view.scopeLabel}`,
        title: heroKeyword,
        html: `<p class="ar-subtitle">${esc(heroSubtitle)}</p>
          <p class="ar-persona-note">主力人格：<strong>${esc(s.personaName)}</strong>${s.topModel ? ` · 模型：${esc(s.topModel)}` : ''}</p>
          <div class="ar-kpi-grid">
            <div class="ar-kpi"><span>陪伴天数</span><strong>${s.activeDays}</strong><small>${fmtDate(s.firstAiAt)} 起</small></div>
            <div class="ar-kpi"><span>AI 对话回复</span><strong>${s.aiMessages.toLocaleString()}</strong><small>纯文字 · 收到 ${s.incomingMessages.toLocaleString()} 条</small></div>
            <div class="ar-kpi"><span>累计字数</span><strong>${s.totalAiChars.toLocaleString()}</strong><small>均长 ${s.avgAiChars} 字</small></div>
            <div class="ar-kpi"><span>表情包 / 主动</span><strong>${s.stickerCount} / ${s.proactiveCount}</strong><small>张表情包（另计）· 次搭话</small></div>
          </div>`,
      },
      {
        id: 'wildest',
        badge: '🤯 收到最离谱的问题',
        title: wild ? `${wild.chatName} · ${wild.dateText}` : '今年大家都很正经',
        html: wild
          ? `<div class="ar-wild-top">
              <div class="ar-tag-row">${wild.tags.map(t => `<span class="status-tag warn">${esc(t)}</span>`).join('')}</div>
              ${wildCount > 1 ? `<button type="button" class="button small" data-ar-next-wild>换一条（${(wildestIndex % wildCount) + 1}/${wildCount}）</button>` : ''}
            </div>
            <div class="ar-dialog-bubble user"><span class="ar-bubble-role">${esc(wild.senderName || '问')}</span><p>${esc(wild.questionText)}</p></div>
            ${wild.replyText ? `<div class="ar-dialog-bubble ai"><span class="ar-bubble-role">AI 回</span><p>${esc(wild.replyText)}</p></div>` : '<p class="subtle">这条提问后 AI 选择了沉默或未记录后续回复。</p>'}
            ${view.narrative?.wildestComment ? `<p class="ar-wild-comment"><strong>AI 点评：</strong>${esc(view.narrative.wildestComment)}</p>` : ''}
            <div class="ar-quote-foot"><button type="button" class="text-link" data-ar-context-chat="${esc(wild.chat)}" data-ar-context-seq="${wild.seq}">查看当时前后对话 ${icon('arrow')}</button></div>`
          : '<p class="subtle">今年收到的消息里暂未筛选出特别离谱的脑洞提问。</p>',
      },
      {
        id: 'rhythm',
        badge: '🌙 时间节律',
        title: `${String(view.rhythm.peakHour.hour).padStart(2, '0')}:00 档最爱说话`,
        html: `${renderHeatmap(view)}
          <div class="ar-hours-wrap"><span class="subtle">24 小时活跃分布</span>${renderHourlyBars(view)}</div>
          <div class="ar-stack-quotes">
            ${
              view.rhythm.latestNight
                ? `<div class="ar-quote"><div class="ar-quote-head"><strong>🌙 最熬夜的一句</strong><span>${esc(view.rhythm.latestNight.dateText)} · ${esc(view.rhythm.latestNight.chatName)}</span></div><blockquote>「${esc(view.rhythm.latestNight.text)}」</blockquote><div class="ar-quote-foot"><button type="button" class="text-link" data-ar-context-chat="${esc(view.rhythm.latestNight.chat)}" data-ar-context-seq="${view.rhythm.latestNight.seq}">查看上下文 ${icon('arrow')}</button></div></div>`
                : ''
            }
            ${
              view.rhythm.peakDay?.sample
                ? `<div class="ar-quote"><div class="ar-quote-head"><strong>🔥 话痨巅峰日 · ${esc(view.rhythm.peakDay.date)}（${view.rhythm.peakDay.count} 句）</strong></div><blockquote>「${esc(view.rhythm.peakDay.sample.text)}」</blockquote><div class="ar-quote-foot"><button type="button" class="text-link" data-ar-context-chat="${esc(view.rhythm.peakDay.sample.chat)}" data-ar-context-seq="${view.rhythm.peakDay.sample.seq}">查看上下文 ${icon('arrow')}</button></div></div>`
                : ''
            }
          </div>`,
      },
      {
        id: 'social-style',
        badge: '💬 社交版图 & 口头禅',
        title: `私聊 ${view.social.privateCount} 次 · 群聊 ${view.social.groupCount} 次`,
        html: `<div class="ar-rank-list">
            ${view.social.topChats
              .slice(0, 4)
              .map(
                (c, i) => `<div class="ar-rank-row">
                  <div class="ar-rank-head"><strong>${i + 1}. ${esc(c.name)}</strong><span>${c.aiCount} 次（${c.share}%）</span></div>
                  <div class="ar-bar-track"><i style="width:${Math.max(4, Math.round((c.aiCount / maxChat) * 100))}%"></i></div>
                </div>`,
              )
              .join('') || '<p class="subtle">暂无聊天分布数据。</p>'}
          </div>
          <div class="ar-section-split">
            <span class="subtle">高频口头禅（点击查看原话）</span>
            <div class="ar-phrase-cloud">
              ${view.style.topPhrases
                .slice(0, 10)
                .map(
                  p => `<button type="button" class="ar-phrase-pill" data-ar-context-chat="${esc(p.exampleChat)}" data-ar-context-seq="${p.exampleSeq}"><span>${esc(p.phrase)}</span><small>${p.count}</small></button>`,
                )
                .join('') || '<p class="subtle">记录较少，暂未形成高频口头禅。</p>'}
            </div>
            <div class="ar-length-strip">
              <span>短句：<strong>${Math.round((view.style.lengthBuckets.short / totalLen) * 100)}%</strong></span>
              <span>中句：<strong>${Math.round((view.style.lengthBuckets.medium / totalLen) * 100)}%</strong></span>
              <span>长回复：<strong>${Math.round((view.style.lengthBuckets.long / totalLen) * 100)}%</strong></span>
              <span>笑声：<strong>${view.style.laughCount}</strong></span>
            </div>
          </div>`,
      },
      {
        id: 'stickers-quarters',
        badge: '🎭 表情包 & 四季回忆',
        title: '这一年的记忆切片',
        html: `${
          view.stickers.length
            ? `<div class="ar-sticker-row">${view.stickers
                .slice(0, 4)
                .map(
                  (st, idx) => `<div class="ar-sticker-item" data-ar-sticker-id="${esc(st.id)}" data-ar-scope="${esc(view.accountScope)}"><div class="ar-sticker-thumb"><span>#${idx + 1}</span></div><strong>${st.count} 次</strong>${st.name ? `<small title="${esc(st.name)}">${esc(st.name)}</small>` : ''}</div>`,
                )
                .join('')}</div>`
            : '<p class="subtle">这一年里暂未发送表情包。</p>'
        }
          <div class="ar-quarter-grid">${view.timeline
            .map(
              q => `<article class="ar-quarter">
                <div class="ar-quarter-head"><strong>${esc(q.label)}</strong><span>${q.aiCount} 句</span></div>
                ${q.checkpointText ? `<p class="ar-quarter-cp">${esc(q.checkpointText)}</p>` : ''}
                ${q.sample ? `<blockquote>「${esc(q.sample.text)}」</blockquote><button type="button" class="text-link" data-ar-context-chat="${esc(q.sample.chat)}" data-ar-context-seq="${q.sample.seq}">上下文 ${icon('arrow')}</button>` : '<p class="subtle">这一季比较安静</p>'}
              </article>`,
            )
            .join('')}</div>`,
      },
      {
        id: 'letter',
        badge: '✉️ 收官寄语 & 分享',
        title: `致 ${view.year} 年`,
        html: `${
          view.narrative?.letter
            ? `<p class="ar-letter-body">${esc(view.narrative.letter).replace(/\n/g, '<br>')}</p>`
            : `<div class="ar-letter-empty"><p>当前为本地统计版（零 Token）。连接 DSH 后可让 AI 用「${esc(s.personaName)}」的口吻为这一年写下专属点评与来信。</p></div>`
        }
          <div class="button-row space-top">
            <button type="button" class="button" data-ar-narrative ${busyNarrative ? 'disabled' : ''}>${icon('chat')}${busyNarrative ? '正在生成 AI 点评…' : view.narrative ? '重新生成 AI 点评' : '让 AI 写点评与寄语'}</button>
            <button type="button" class="button" data-ar-export>${icon('download')}导出 HTML</button>
            <button type="button" class="button primary" data-ar-open-send>${icon('send')}发送到我的微信</button>
          </div>
          ${
            view.usage.calls
              ? `<details class="advanced"><summary>幕后模型账单（调用 ${view.usage.calls.toLocaleString()} 次）</summary>
                  <div class="ar-usage-strip">
                    <span>输入：<strong>${view.usage.inputTokens.toLocaleString()}</strong></span>
                    <span>输出：<strong>${view.usage.outputTokens.toLocaleString()}</strong></span>
                    <span>缓存命中：<strong>${view.usage.cacheReadRate == null ? '—' : (view.usage.cacheReadRate * 100).toFixed(1) + '%'}</strong></span>
                  </div>
                </details>`
              : ''
          }`,
      },
    ];
  }

  function dialogEl() {
    return document.getElementById('annual-report-dialog');
  }

  function hydrateStickers(container) {
    container.querySelectorAll('.ar-sticker-item[data-ar-sticker-id]').forEach(item => {
      const id = item.dataset.arStickerId, scope = item.dataset.arScope;
      if (!/^[a-f0-9]{64}$/.test(id) || !/^[a-f0-9]{64}$/.test(scope)) return;
      api(`/api/annual-report/sticker?id=${id}&scope=${scope}`)
        .then(res => {
          if (res?.mime && res?.base64 && item.isConnected) {
            const box = item.querySelector('.ar-sticker-thumb');
            if (box) box.innerHTML = `<img src="data:${esc(res.mime)};base64,${esc(res.base64)}" alt="${esc(res.name || '常用表情包')}">`;
          }
        })
        .catch(() => {
          if (!item.isConnected) return;
          const box = item.querySelector('.ar-sticker-thumb');
          if (box && !box.querySelector('img')) box.innerHTML = '<span>已清理</span>';
        });
    });
  }

  function renderDialog() {
    const dialog = dialogEl();
    if (!dialog) return;

    const chatOptions = [
      { key: 'all', label: '全部聊天' },
      ...(overview?.chats ?? []).map(c => ({
        key: c.key,
        label: state.names.get(c.key) || (c.kind === 'groups' ? '群聊' : '好友') + ' · ' + c.id.slice(-4),
      })),
    ];
    const header = `<div class="ar-deck-header">
      <div class="ar-deck-title">
        <svg aria-hidden="true"><use href="/icons.svg#history"></use></svg>
        <h2 id="annual-report-dialog-title">AI 年度回忆</h2>
      </div>
      <div class="ar-deck-filters">
        <select id="ar-year" aria-label="年份">${(report?.years ?? [year]).map(y => `<option value="${y}" ${y === year ? 'selected' : ''}>${y} 年</option>`).join('')}</select>
        <select id="ar-chat" aria-label="聊天范围">${chatOptions.map(c => `<option value="${esc(c.key)}" ${c.key === chat ? 'selected' : ''}>${esc(c.label)}</option>`).join('')}</select>
        <label class="ar-pill-check" title="隐藏好友和群名称"><input type="checkbox" id="ar-mask" ${masked ? 'checked' : ''}><span>脱敏</span></label>
        <label class="ar-pill-check" title="包含助手模式记录"><input type="checkbox" id="ar-assistant" ${includeAssistant ? 'checked' : ''}><span>含助手</span></label>
        <button type="button" class="icon-button" data-ar-close aria-label="关闭年度报告"><svg aria-hidden="true"><use href="/icons.svg#close"></use></svg></button>
      </div>
    </div>`;

    let body = '';
    let footer = '';

    if (loading) {
      body = '<div class="ar-deck-stage"><div class="loading-state">正在整理这一年的聊天回忆…</div></div>';
    } else if (errorMessage) {
      body = `<div class="ar-deck-stage"><div class="empty-state"><h3>暂时无法生成年度报告</h3><p>${esc(errorMessage)}</p><button type="button" class="button" data-ar-reload>重试</button></div></div>`;
    } else if (!report || !report.summary.aiMessages) {
      body = `<div class="ar-deck-stage"><div class="empty-state"><h3>${year} 年暂无 AI 回复记录</h3><p>当前年份和范围内还没有已确认发出的 AI 消息。可切换其他年份或范围。</p></div></div>`;
    } else if (subview === 'context' && contextData) {
      body = `<div class="ar-deck-stage">
        <div class="ar-subview-bar"><strong>当时前后对话</strong><button type="button" class="button small" data-ar-back>返回卡片</button></div>
        <div class="ar-context-list">${contextData.rows
          .map(
            r => `<div class="ar-context-row ${r.outgoing ? 'ai' : 'user'} ${r.target ? 'is-target' : ''}">
              <div class="ar-context-meta"><strong>${esc(masked && !r.outgoing ? '某位好友' : r.senderName)}</strong><span>${esc(r.dateText)}</span></div>
              <p>${esc(masked ? scrubText(r.text) : r.text)}</p>
            </div>`,
          )
          .join('')}</div>
      </div>`;
    } else if (subview === 'send' && sendState) {
      body = `<div class="ar-deck-stage">
        <div class="ar-subview-bar"><strong>发送年度报告到我的微信</strong><button type="button" class="button small" data-ar-back>返回卡片</button></div>
        ${sendState.error ? `<p class="inline-error" role="alert">${esc(sendState.error)}</p>` : ''}
        <p class="ar-send-tip">选择接收这份报告的微信账号（推荐选「文件传输助手」发给自己，或选择你的另一个微信号）。需保持微信已登录且消息桥接已启动。</p>
        <div class="field"><input id="ar-target-search" type="search" placeholder="搜索账号、备注或文件传输助手" value="${esc(sendState.query)}"></div>
        <div class="ar-target-list" id="ar-target-list" role="radiogroup" aria-label="接收账号">
          ${sendState.targets
            .map(
              t => `<label class="ar-target-item"><input type="radio" name="ar-target" value="${esc(t.wxid)}" data-name="${esc(t.name)}" ${t.wxid === sendState.wxid ? 'checked' : ''}><span><strong>${esc(t.name)}</strong><small>${t.pinned ? '发给自己 · 推荐' : t.kind === 'group' ? '群聊' : '个人账号'}${t.hint ? ' · ' + esc(t.hint) : ''}</small></span></label>`,
            )
            .join('') || '<p class="subtle" style="padding:10px">未读取到可选会话，请先登录微信并启动读取服务。</p>'}
        </div>
        <label class="ar-check"><input type="checkbox" id="ar-send-mask" ${sendState.masked ? 'checked' : ''}><span>发送前脱敏（隐藏好友/群名）</span></label>
        <div class="field"><label for="ar-send-text">发送内容预览</label><textarea id="ar-send-text" rows="5">${esc(sendState.text)}</textarea></div>
      </div>`;
      footer = `<div class="ar-deck-footer">
        <button type="button" class="button" data-ar-back>返回</button>
        <button type="button" class="button primary" data-ar-confirm-send ${!sendState.targets.length || sendState.sending ? 'disabled' : ''}>${icon('send')}${sendState.sending ? '正在发送并等待回执…' : `确认发送给「${esc(sendState.name)}」`}</button>
      </div>`;
    } else {
      const view = viewReport(report);
      const slides = buildSlides(view);
      slide = Math.max(0, Math.min(slide, slides.length - 1));
      const cur = slides[slide];
      const progress = `<div class="ar-progress" role="tablist" aria-label="报告页码">${slides
        .map(
          (item, idx) => `<button type="button" class="ar-progress-seg ${idx === slide ? 'active' : idx < slide ? 'seen' : ''}" role="tab" aria-selected="${idx === slide}" data-ar-goto="${idx}" title="${esc(item.badge)}"></button>`,
        )
        .join('')}</div>`;
      body = `${progress}<div class="ar-deck-stage">
        <article class="ar-story-slide" data-slide="${esc(cur.id)}">
          <span class="status-tag ok">${esc(cur.badge)}</span>
          <h3 class="ar-slide-title">${esc(cur.title)}</h3>
          <div class="ar-slide-body">${cur.html}</div>
        </article>
      </div>`;
      footer = `<div class="ar-deck-footer">
        <button type="button" class="button" data-ar-prev ${slide === 0 ? 'disabled' : ''}>上一页</button>
        <div class="ar-deck-footer-mid">
          <span class="ar-page-num">${slide + 1} / ${slides.length}</span>
          <button type="button" class="button small" data-ar-open-send title="发送年度报告给我的微信">${icon('send')}发到微信</button>
        </div>
        <button type="button" class="button primary" data-ar-next>${slide === slides.length - 1 ? '完成' : '下一页'}</button>
      </div>`;
    }

    dialog.innerHTML = `${header}${body}${footer}`;
    hydrateStickers(dialog);
    bindDialogControls(dialog);
  }

  function bindDialogControls(dialog) {
    dialog.querySelector('#ar-year')?.addEventListener('change', event => {
      year = Number(event.target.value);
      wildestIndex = 0;
      slide = 0;
      subview = 'cards';
      void loadReport();
    });
    dialog.querySelector('#ar-chat')?.addEventListener('change', event => {
      chat = event.target.value;
      wildestIndex = 0;
      slide = 0;
      subview = 'cards';
      void loadReport();
    });
    dialog.querySelector('#ar-mask')?.addEventListener('change', event => {
      masked = event.target.checked;
      renderDialog();
    });
    dialog.querySelector('#ar-assistant')?.addEventListener('change', event => {
      includeAssistant = event.target.checked;
      wildestIndex = 0;
      subview = 'cards';
      void loadReport();
    });
    if (subview === 'send' && sendState) {
      const searchInput = dialog.querySelector('#ar-target-search');
      const listEl = dialog.querySelector('#ar-target-list');
      searchInput?.addEventListener('input', () => {
        sendState.query = searchInput.value;
        const q = searchInput.value.trim().toLocaleLowerCase();
        listEl?.querySelectorAll('.ar-target-item').forEach(row => {
          row.hidden = Boolean(q) && !row.textContent.toLocaleLowerCase().includes(q);
        });
      });
      listEl?.querySelectorAll('input[name="ar-target"]').forEach(radio => {
        radio.addEventListener('change', () => {
          sendState.wxid = radio.value;
          sendState.name = radio.dataset.name || radio.value;
          const btn = dialog.querySelector('[data-ar-confirm-send]');
          if (btn) btn.innerHTML = `${icon('send')}确认发送给「${esc(sendState.name)}」`;
        });
      });
      dialog.querySelector('#ar-send-mask')?.addEventListener('change', event => {
        sendState.masked = event.target.checked;
        sendState.text = formatWeChatText(report, sendState.masked);
        const ta = dialog.querySelector('#ar-send-text');
        if (ta) ta.value = sendState.text;
      });
      dialog.querySelector('#ar-send-text')?.addEventListener('input', event => {
        sendState.text = event.target.value;
      });
    }
  }

  async function loadReport() {
    loading = true;
    errorMessage = '';
    renderDialog();
    try {
      overview = await api('/api/memory');
      if (!overview.available) {
        errorMessage = overview.message || '请先连接并验证微信账号，再查看年度报告。';
        report = null;
      } else {
        const res = await api(
          `/api/annual-report?scope=${encodeURIComponent(overview.accountScope)}&year=${year}&chat=${encodeURIComponent(chat)}&includeAssistant=${includeAssistant ? '1' : '0'}`,
        );
        if (!res.available) {
          errorMessage = res.message || '暂不可用';
          report = null;
        } else {
          report = res.report;
          year = report.year;
          if (report.narrative?.wildestSeq != null) {
            const idx = (report.wildQuestionCandidates ?? []).findIndex(w => w.seq === report.narrative.wildestSeq);
            if (idx >= 0) wildestIndex = idx;
          }
        }
      }
    } catch (error) {
      errorMessage = error.message;
      report = null;
    } finally {
      loading = false;
      renderDialog();
    }
  }

  async function openContext(chatKey, seq) {
    if (!report) return;
    try {
      contextData = await api(`/api/annual-report/context?scope=${encodeURIComponent(report.accountScope)}&chat=${encodeURIComponent(chatKey)}&seq=${encodeURIComponent(seq)}`);
      subview = 'context';
      renderDialog();
    } catch (error) {
      toast('无法读取上下文：' + error.message);
    }
  }

  async function openSendSubview() {
    if (!report) return;
    sendState = {
      targets: [],
      wxid: 'filehelper',
      name: '文件传输助手',
      query: '',
      masked,
      text: formatWeChatText(report, masked),
      error: '',
      sending: false,
    };
    subview = 'send';
    renderDialog();
    try {
      const data = await api('/api/annual-report/targets');
      sendState.targets = data.targets ?? [];
      if (sendState.targets.length) {
        sendState.wxid = sendState.targets[0].wxid;
        sendState.name = sendState.targets[0].name;
      }
    } catch (error) {
      sendState.error = error.message;
    }
    renderDialog();
  }

  function exportHtml() {
    const view = viewReport(report);
    if (!view) return;
    const wild = currentWildest(view);
    const s = view.summary;
    const doc = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${view.year} AI 年度回忆报告 · WeChatAgent</title><style>body{margin:0;padding:32px 18px;font-family:'Segoe UI','Microsoft YaHei',sans-serif;background:#f4f6f5;color:#23302b;line-height:1.7}.wrap{max-width:760px;margin:0 auto;display:grid;gap:16px}.card{background:#fff;border:1px solid #dfe6e2;border-radius:16px;padding:22px}.tag{display:inline-block;padding:3px 10px;border-radius:999px;background:#e6efe9;color:#345943;font-size:12px}h1{margin:10px 0 6px;font-size:28px}h2{margin:0 0 12px;font-size:17px}.kpis{display:grid;grid-template-columns:repeat(4,1fr);gap:10px;margin-top:16px}.kpi{background:#f8faf9;border-radius:12px;padding:12px}.kpi strong{display:block;font-size:22px}.bubble{padding:12px 14px;border-radius:12px;margin:8px 0}.user{background:#f4f6f5}.ai{background:#e6efe9}blockquote{margin:8px 0;padding:10px 14px;border-left:3px solid #426b58;background:#f8faf9;border-radius:8px}.muted{color:#627068;font-size:12px}@media(max-width:600px){.kpis{grid-template-columns:1fr 1fr}}</style></head><body><div class="wrap"><section class="card"><span class="tag">${view.year} AI 年度回忆 · ${esc(view.scopeLabel)}</span><h1>${esc(view.narrative?.keyword || '朝夕相伴')}</h1><p class="muted">${esc(view.narrative?.subtitle || '')}</p><div class="kpis"><div class="kpi"><span class="muted">陪伴天数</span><strong>${s.activeDays}</strong></div><div class="kpi"><span class="muted">AI 开口</span><strong>${s.aiMessages}</strong></div><div class="kpi"><span class="muted">累计字数</span><strong>${s.totalAiChars}</strong></div><div class="kpi"><span class="muted">主动搭话</span><strong>${s.proactiveCount}</strong></div></div></section>${wild ? `<section class="card"><h2>🤯 收到最离谱的问题</h2><p class="muted">${esc(wild.dateText)} · ${esc(wild.chatName)}</p><div class="bubble user"><strong>问：</strong>${esc(wild.questionText)}</div>${wild.replyText ? `<div class="bubble ai"><strong>AI 回：</strong>${esc(wild.replyText)}</div>` : ''}${view.narrative?.wildestComment ? `<p>${esc(view.narrative.wildestComment)}</p>` : ''}</section>` : ''}${view.rhythm.latestNight ? `<section class="card"><h2>🌙 最熬夜的一句</h2><p class="muted">${esc(view.rhythm.latestNight.dateText)}</p><blockquote>${esc(view.rhythm.latestNight.text)}</blockquote></section>` : ''}${view.style.topPhrases.length ? `<section class="card"><h2>💬 年度口头禅</h2><p>${view.style.topPhrases.map(p => `「${esc(p.phrase)}」(${p.count})`).join(' · ')}</p></section>` : ''}${view.narrative?.letter ? `<section class="card"><h2>✉️ AI 的年度来信</h2><p>${esc(view.narrative.letter).replace(/\n/g, '<br>')}</p></section>` : ''}<p class="muted" style="text-align:center">由 WeChatAgent 本地生成${masked ? '（已脱敏）' : ''}</p></div></body></html>`;
    const blob = new Blob([doc], { type: 'text/html;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `WeChatAgent-年度报告-${view.year}${masked ? '-脱敏' : ''}.html`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    toast('已导出离线 HTML 年度报告');
  }

  function ensureBound() {
    if (initialized) return;
    const dialog = dialogEl();
    if (!dialog) return;
    initialized = true;
    dialog.addEventListener('close', () => {
      document.getElementById('annual-report-button')?.setAttribute('aria-expanded', 'false');
    });
    if (!('closedBy' in HTMLDialogElement.prototype)) {
      dialog.addEventListener('click', event => {
        if (event.target === dialog) dialog.close();
      });
    }
    dialog.addEventListener('keydown', event => {
      if (subview !== 'cards' || !report?.summary?.aiMessages) return;
      if (['INPUT', 'TEXTAREA', 'SELECT'].includes(event.target?.tagName)) return;
      if (event.key === 'ArrowLeft' && slide > 0) {
        event.preventDefault();
        slide--;
        renderDialog();
      } else if (event.key === 'ArrowRight' && slide < 5) {
        event.preventDefault();
        slide++;
        renderDialog();
      }
    });
    dialog.addEventListener('click', event => {
      const btn = event.target.closest('button');
      if (!btn || !dialog.contains(btn)) return;
      if (btn.hasAttribute('data-ar-close')) { dialog.close(); return; }
      if (btn.hasAttribute('data-ar-reload')) { void loadReport(); return; }
      if (btn.hasAttribute('data-ar-back')) { subview = 'cards'; renderDialog(); return; }
      if (btn.hasAttribute('data-ar-prev')) { if (slide > 0) { slide--; renderDialog(); } return; }
      if (btn.hasAttribute('data-ar-next')) {
        if (slide < 5) { slide++; renderDialog(); }
        else dialog.close();
        return;
      }
      if (btn.dataset.arGoto !== undefined) {
        slide = Number(btn.dataset.arGoto);
        subview = 'cards';
        renderDialog();
        return;
      }
      if (btn.hasAttribute('data-ar-next-wild')) {
        wildestIndex++;
        renderDialog();
        return;
      }
      if (btn.dataset.arContextChat && btn.dataset.arContextSeq) {
        void openContext(btn.dataset.arContextChat, Number(btn.dataset.arContextSeq));
        return;
      }
      if (btn.hasAttribute('data-ar-open-send')) {
        void openSendSubview();
        return;
      }
      if (btn.hasAttribute('data-ar-export')) {
        exportHtml();
        return;
      }
      if (btn.hasAttribute('data-ar-narrative')) {
        if (!report || busyNarrative) return;
        busyNarrative = true;
        renderDialog();
        api('/api/annual-report/narrative', {
          scope: report.accountScope,
          year: report.year,
          chat: report.scopeChat,
          includeAssistant: report.includeAssistant,
        })
          .then(res => {
            if (res?.narrative && report) report.narrative = res.narrative;
            toast('AI 年度点评与寄语已生成');
          })
          .catch(error => {
            toast('生成 AI 点评失败：' + error.message);
          })
          .finally(() => {
            busyNarrative = false;
            renderDialog();
          });
        return;
      }
      if (btn.hasAttribute('data-ar-confirm-send')) {
        if (!sendState || !report || sendState.sending) return;
        const text = (sendState.text ?? '').trim();
        if (!sendState.wxid || !text) {
          sendState.error = '请选择接收账号并确保发送内容不为空。';
          renderDialog();
          return;
        }
        sendState.sending = true;
        sendState.error = '';
        renderDialog();
        api('/api/annual-report/send', {
          confirmed: true,
          scope: report.accountScope,
          wxid: sendState.wxid,
          targetName: sendState.name,
          year: report.year,
          chat: report.scopeChat,
          includeAssistant: report.includeAssistant,
          masked: sendState.masked,
          wildestSeq: currentWildest(report)?.seq ?? null,
          text,
        })
          .then(result => {
            toast(`年度报告已发送给「${result.targetName || sendState.name}」`);
            subview = 'cards';
            renderDialog();
          })
          .catch(error => {
            sendState.sending = false;
            sendState.error = error.message;
            renderDialog();
          });
      }
    });
  }

  async function open() {
    ensureBound();
    const dialog = dialogEl();
    if (!dialog) return;
    slide = 0;
    subview = 'cards';
    document.getElementById('annual-report-button')?.setAttribute('aria-expanded', 'true');
    if (!dialog.open) dialog.showModal();
    await loadReport();
  }

  return { open, buildSlides, formatWeChatText };
}
