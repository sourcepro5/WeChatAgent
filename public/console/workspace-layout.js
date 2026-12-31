import {
  SETTINGS_SECTIONS,
  STICKER_SECTIONS,
  CAPABILITY_SECTIONS,
  chatRows,
  filterChats,
  chatSearchText,
  effectiveChatFeature,
} from './layout-model.mjs';

export function createWorkspaceLayout({
  api,
  state,
  escapeHtml: esc,
  icon,
  header,
  field,
  toggle,
  empty,
  sessionGroupUI,
  sessionUsage,
  getCards,
  contextSettingsCard,
  feedbackCard,
  connectionsPage,
  logsPage,
  toolsPage,
  dshPage,
  stickerPage,
}) {
  // 设置页把"诊断、运行日志、开发者选项"归为"维护"一组，与真正的设置分开
  const MAINTENANCE_SECTIONS = ['diagnostics', 'logs', 'advanced'];
  const tabs = (base, sections, active) => {
    const link = ([id, name]) =>
      `<a href="#${base}/${id}" ${id === active ? 'aria-current="page"' : ''}>${esc(name)}</a>`;
    const entries = Object.entries(sections),
      maintenance = entries.filter(([id]) => base === 'settings' && MAINTENANCE_SECTIONS.includes(id));
    const body =
      entries
        .filter(entry => !maintenance.includes(entry))
        .map(link)
        .join('') +
      (maintenance.length
        ? '<span class="workspace-tabs-group" aria-hidden="true">维护</span>' + maintenance.map(link).join('')
        : '');
    return `<nav class="workspace-tabs" aria-label="${base === 'settings' ? '应用设置' : base === 'stickers' ? '表情包分类' : '能力分类'}">${body}</nav>`;
  };
  const scope = message => `<p class="scope-note">${icon('info')}${esc(message)}</p>`;
  // 工作区分组与会话（任务、用量）都由 DSH 提供；DSH 离线时合并成一条提示，列出受影响的功能，而不是各报一次
  const DSH_HINT = '打开 DSH 并启用插件后自动恢复。';
  const dshNotice = (groupsDown, sessionsDown) => {
    const affected = [groupsDown && '工作区分组', sessionsDown && '任务与用量'].filter(Boolean);
    if (!affected.length) return '';
    const reason = (groupsDown && sessionGroupUI.unavailableMessage()) || DSH_HINT;
    return `<div class="notice plain" role="status">${icon('info')}<span><strong>${esc(affected.join('、'))}暂不可用</strong>。${esc(reason)}</span></div>`;
  };
  const recovery = () =>
    `<section class="card">${header('端口与进程排查', '', '', 'tool')}<p class="card-description">检查端口占用与相关进程，停止前需再次确认。</p><button class="button" data-process-recovery>检查端口与进程</button></section>`;
  let chatView;
  let chatRender = 0;
  function canReuseChats() {
    return chatView?.config === state.config && !chatView.sessionsDown && chatView.groups.available &&
      Date.now() - chatView.loadedAt < 5000;
  }
  async function chatsPage({ reuseChats = false } = {}) {
    const render = ++chatRender;
    if (!reuseChats || !canReuseChats()) {
      const [sessions, groups] = await Promise.allSettled([api('/api/sessions'), api('/api/session-groups')]);
      if (render !== chatRender) return null;
      chatView = {
        config: state.config,
        sessions: sessions.value?.sessions ?? [],
        sessionsDown: sessions.status === 'rejected',
        groups: groups.value ?? { available: false, groups: [], assignments: {} },
        loadedAt: Date.now(),
      };
    }
    const { sessions, groups, sessionsDown } = chatView;
    const savedKeys = new Set(chatRows(state.config).map(row => row.key));
    sessionGroupUI.prepare(groups, sessions, savedKeys);
    // 类型（全部/好友/群聊）与分组决定渲染哪些行；关键词与模式只切换显隐，输入时就地筛选（见 applyChatFilter）
    const all = chatRows(state.draft, state.names, sessions),
      scoped = filterChats(all, { kind: state.chatKind ?? 'all' }).filter(row => sessionGroupUI.visible(row.key));
    const matching = new Set(
        filterChats(scoped, { mode: state.chatModeFilter ?? 'all', query: state.chatQuery ?? '' }).map(row => row.key),
      ),
      rows = scoped.filter(row => matching.has(row.key));
    const selected = rows.find(row => row.key === state.selectedChat) ?? rows[0];
    chatView.savedKeys = savedKeys;
    state.selectedChat = selected?.key ?? null;
    const toolbar = `<div class="chat-toolbar"><div class="segmented" aria-label="聊天类型">${[
      ['all', '全部'],
      ['private', '好友'],
      ['groups', '群聊'],
    ]
      .map(
        ([kind, name]) =>
          `<button data-kind="${kind}" class="${(state.chatKind ?? 'all') === kind ? 'selected' : ''}" aria-pressed="${(state.chatKind ?? 'all') === kind}">${name} · ${all.filter(row => kind === 'all' || row.kind === kind).length}</button>`,
      )
      .join(
        '',
      )}</div><details class="action-menu"><summary class="button primary">${icon('plus')}添加聊天</summary><div><button data-add-chat-kind="private">添加好友</button><button data-add-chat-kind="groups">添加群聊</button></div></details></div>`;
    const filters = `<form id="chat-filter-form" class="chat-filters"><div class="field"><label for="chat-search-query">查找聊天</label><input id="chat-search-query" type="search" value="${esc(state.chatQuery ?? '')}" placeholder="名称、人格或 ID"></div><div class="field"><label for="chat-mode-filter">工作模式</label><select id="chat-mode-filter"><option value="all">全部模式</option><option value="social" ${state.chatModeFilter === 'social' ? 'selected' : ''}>聊天模式</option><option value="assistant" ${state.chatModeFilter === 'assistant' ? 'selected' : ''}>助手模式</option></select></div></form>`;
    const list = `<section class="card chat-picker" aria-label="聊天列表">${filters}<p class="subtle" id="chat-filter-count">显示 ${rows.length} / ${all.length} 个聊天</p><div class="chat-picker-list" data-total="${all.length}">${scoped.map(row => `<button class="chat-picker-item" data-chat-select="${esc(row.key)}" data-chat-mode="${row.mode}" data-chat-search="${esc(chatSearchText(row))}" ${matching.has(row.key) ? '' : 'hidden'} ${row.key === selected?.key ? 'aria-current="true"' : ''}><span class="avatar">${icon(row.kind === 'groups' ? 'users' : 'person')}</span><span><strong>${esc(row.name)}</strong><small>${row.mode === 'assistant' ? '助手模式' : '聊天模式'} · ${esc(row.persona)}</small></span>${!savedKeys.has(row.key) ? '<span class="chat-row-status">待保存</span>' : row.session?.running ? '<span class="chat-row-status">执行中</span>' : ''}</button>`).join('')}<p class="empty-state" id="chat-filter-empty" ${rows.length ? 'hidden' : ''}>没有匹配的聊天，试试其他筛选。</p></div></section>`;
    const detail = selected
      ? await chatDetail(selected, savedKeys.has(selected.key))
      : `<section class="card">${empty('暂无聊天', '添加好友或群聊后即可在这里管理。', '<button class="button" data-add-chat-kind="private">添加好友</button>', 'users')}</section>`;
    if (render !== chatRender) return null;
    return `<div class="section-stack">${toolbar}${sessionGroupUI.isAvailable() ? sessionGroupUI.toolbar() : ''}${dshNotice(!sessionGroupUI.isAvailable(), sessionsDown)}<div class="chat-workspace">${list}${detail}</div>${scope('新增或移除聊天需保存并重启服务。')}</div>`;
  }
  // Switching between rows only changes the detail pane. Tasks always query
  // their own chat, and usage requires the latest session counters.
  async function selectChatDetail(key, tab = 'summary') {
    const list = document.querySelector('.chat-picker-list');
    let detail = document.querySelector('.chat-workspace > .chat-detail');
    if (!chatView || !list || !detail) return false;
    const view = chatView;
    const row = chatRows(state.draft, state.names, view.sessions).find(item => item.key === key);
    if (!row) return false;
    const render = ++chatRender;
    const saved = view.savedKeys.has(key);
    state.selectedChat = key;
    state.chatDetailTab = tab;
    for (const item of list.querySelectorAll('[data-chat-select]')) {
      if (item.dataset.chatSelect === key) item.setAttribute('aria-current', 'true');
      else item.removeAttribute('aria-current');
    }
    const current = () => render === chatRender && detail?.isConnected;
    const loadTasks = tab === 'tasks' && saved && row.mode === 'assistant';
    const refresh = tab === 'usage' || (tab === 'summary' && Date.now() - (view.sessionsUpdatedAt ?? view.loadedAt) > 5000);
    if (loadTasks || refresh) {
      const preview = await chatDetail(row, saved, { loading: loadTasks || tab === 'usage' });
      if (!current()) return true;
      detail.outerHTML = preview;
      detail = document.querySelector('.chat-workspace > .chat-detail');
    }
    if (refresh) {
      try {
        const { sessions = [] } = await api('/api/sessions');
        if (!current()) return true;
        row.session = sessions.find(item => item.conversationKey === key);
        view.sessions = sessions;
        view.sessionsDown = false;
        // A session-only refresh cannot extend the lifetime of the group list.
        view.sessionsUpdatedAt = Date.now();
        sessionGroupUI.prepare(view.groups, sessions, view.savedKeys);
      } catch {
        if (!current()) return true;
        const content = detail.querySelector('.chat-detail-body');
        const notice = '<p class="subtle">暂时无法更新会话状态，请刷新后重试。</p>';
        if (tab === 'usage') content.innerHTML = notice;
        else content.insertAdjacentHTML('afterbegin', notice);
        return true;
      }
    }
    const markup = await chatDetail(row, saved);
    if (current()) detail.outerHTML = markup;
    return true;
  }
  async function chatDetail(row, saved, { loading = false } = {}) {
    const { key, session } = row,
      tab = ['summary', 'tasks', 'usage'].includes(state.chatDetailTab) ? state.chatDetailTab : 'summary';
    const headerHtml = `<div class="chat-detail-heading"><div><span class="status-tag">${row.kind === 'groups' ? '群聊' : '好友'} · ${row.mode === 'assistant' ? '助手模式' : '聊天模式'}</span><h2>${esc(row.name)}</h2></div><div class="button-row"><button class="button" data-chat-settings="${esc(key)}" ${saved ? '' : 'disabled'}>设置此聊天</button><details class="action-menu"><summary class="button" aria-label="${esc(row.name)}的更多操作">更多</summary><div>${saved ? `<button data-action="sessions-configure" data-key="${esc(key)}">${session ? '同步会话名称' : '初始化会话'}</button>` : ''}${row.kind === 'groups' && saved ? `<button data-rebind-group="${esc(row.id)}">重新关联原群</button>` : ''}<button class="danger-text" data-remove-id="${esc(row.id)}" data-chat-kind="${row.kind}">移出允许范围</button></div></details></div></div>`;
    const navigation = `<nav class="workspace-tabs compact" aria-label="此聊天的详情">${[
      ['summary', '概况'],
      ['tasks', '任务与文件'],
      ['usage', '历史与用量'],
    ]
      .map(([id, name]) => `<button data-chat-detail-tab="${id}" aria-pressed="${id === tab}">${name}</button>`)
      .join('')}</nav>`;
    let body;
    if (loading) body = '<p class="subtle" role="status">正在读取…</p>';
    else if (tab === 'summary') {
      const features = [
        ['search', '联网搜索'],
        ['stickers', '表情发送'],
        ['proactive', '主动聊天'],
        ['context', '上下文压缩'],
      ];
      body = `<dl class="chat-facts"><div><dt>当前人格</dt><dd>${esc(row.persona)}</dd></div><div><dt>会话状态</dt><dd>${!saved ? '新增待保存' : session ? (session.running ? '任务执行中' : '已建立') : '等待初始化'}</dd></div>${features
        .map(([id, name]) => {
          const status = effectiveChatFeature(state.draft, key, id),
            inactive = id === 'proactive' && row.mode === 'assistant';
          return `<div><dt>${name}</dt><dd>${inactive ? '此模式不适用' : status.enabled ? '开启' : '关闭'}<small>${inactive ? '主动聊天仅在聊天模式使用' : esc(status.source)}</small></dd></div>`;
        })
        .join(
          '',
        )}</dl>${row.kind === 'groups' && saved ? `<button class="button space-top" data-memory-open="${esc(key)}" data-memory-section="members">查看群友记忆</button>` : ''}`;
      if (saved && !session)
        body += `<button class="button" data-action="sessions-configure" data-key="${esc(key)}">初始化此聊天的会话</button>`;
    } else if (tab === 'tasks') body = await taskPanel(row, saved);
    else
      body = session
        ? `<div class="chat-context">${contextStat(session, key)}<div class="button-row"><button class="button" data-action="sessions-compact" data-key="${esc(key)}">压缩上下文</button><button class="button" data-memory-open="${esc(key)}" data-memory-section="summaries">查看压缩记忆</button>${session.prefixRepairAvailable === true ? `<button class="button" data-context-repair="${esc(key)}" data-context-session="${esc(session.sessionId)}" ${session.running ? 'disabled title="请等待当前回复完成"' : ''}>修复上下文</button>` : ''}</div>${session.prefixRecovery?.status === 'required' ? '<p class="inline-error" role="status">人格前缀校验未通过，可点“修复上下文”重新绑定。</p>' : session.prefixRecovery?.status === 'rebound' ? '<p class="subtle" role="status">已重新绑定，等待下一条消息验证。</p>' : ''}</div>${sessionUsage(session.usage)}<details class="technical-details"><summary>技术信息</summary><dl class="chat-facts"><div><dt>聊天 ID</dt><dd class="mono">${esc(key)}</dd></div><div><dt>DSH 会话</dt><dd class="mono">${esc(session.sessionId)}</dd></div><div><dt>初始化 / 压缩 / 历史会话</dt><dd>${session.initializations ?? 0} / ${session.compactions ?? 0} / ${session.previousSessionCount ?? 0}</dd></div></dl></details>`
        : '<p class="empty-state">此聊天尚未初始化 DSH 会话。</p>';
    return `<section class="card chat-detail">${headerHtml}${saved ? sessionGroupUI.control(key) : ''}${navigation}<div class="chat-detail-body">${body}</div></section>`;
  }
  // 当前上下文与压缩阈值：数字 + 进度条（<progress> 元素，不需要内联样式，符合控制台的 CSP）
  function contextStat(session, key) {
    const own = state.draft.wechat.context?.chats?.[key];
    const threshold = own === 0 ? 0 : (own ?? state.draft.wechat.context?.maxTokens ?? 100000);
    const tokens = Number.isSafeInteger(session.contextTokens) ? session.contextTokens : null;
    const status =
      session.contextAuto?.status === 'compacting'
        ? ' · 正在压缩'
        : session.contextAuto?.status === 'failed'
          ? ' · 等待重试'
          : '';
    const meter =
      threshold && tokens !== null
        ? `<progress class="usage-meter" max="${threshold}" value="${Math.min(tokens, threshold)}" aria-label="当前上下文占压缩阈值的比例"></progress>`
        : '';
    return `<div class="usage-stat"><span>当前上下文${session.contextTokenSource === 'estimated' ? '（估算）' : ''}</span><strong>${tokens === null ? '等待统计' : tokens.toLocaleString() + ' token'}</strong><small>${threshold ? '压缩阈值 ' + threshold.toLocaleString() + ' token' : '此聊天已关闭自动压缩'}${status}</small>${meter}</div>`;
  }
  async function taskPanel(row, saved) {
    if (row.mode !== 'assistant')
      return '<p class="empty-state">聊天模式不执行助手任务，可在“设置此聊天”中切换。</p>';
    const files = state.draft.wechat.assistant?.fileTransferChats?.[row.key] === true;
    let body = `<div class="notice plain"><span>微信文件收发${files ? '已开启（单文件上限 50 MB）' : '未开启，可在“能力与权限”中开启'}。</span></div>`;
    if (!saved) return body + '<p class="subtle">请先保存新增聊天。</p>';
    try {
      const data = await api('/api/assistant-task/list', { key: row.key }),
        tasks = data.tasks ?? [];
      body += tasks.length
        ? `<div class="assistant-task-list">${tasks
            .map(task => {
              const live = ['queued', 'running', 'waiting_approval', 'waiting_input', 'cancelling'].includes(
                task.state,
              );
              return `<article><div><strong>${esc(task.stage || task.state)}</strong><small>${esc(task.id)} · ${new Date(task.createdAt).toLocaleString()}</small>${task.error ? `<p class="inline-error">${esc(task.error)}</p>` : ''}</div><div class="button-row"><button class="button small" data-assistant-status="${esc(row.key)}" data-assistant-task-id="${esc(task.id)}">详情</button>${live ? `<button class="button small" data-assistant-cancel="${esc(row.key)}" data-assistant-task-id="${esc(task.id)}">取消任务</button>` : ''}</div></article>`;
            })
            .join('')}</div>`
        : '<p class="empty-state">暂无助手任务。</p>';
    } catch {
      body += '<p class="subtle">暂时无法读取任务列表，请检查 DSH 连接。</p>';
    }
    return body;
  }
  function diagnostics() {
    const services = state.status?.services ?? [];
    return `<section class="card">${header('连接诊断', '', '', 'plug')}<div class="diagnostic-status">${services.map(service => `<span class="status-tag ${service.ready ? 'ok' : 'warn'}">${esc(service.label ?? service.name ?? service.id)}：${service.ready ? '已就绪' : '未就绪'}</span>`).join('')}</div><div class="tool-row"><div><h3>检查数据库读取</h3><p>核对账号与读取凭据。</p></div><button class="button" data-action="reader-check">检查读取</button></div><div class="tool-row"><div><h3>检查后台发送</h3><p>核对微信版本与发送组件。</p></div><button class="button" data-action="hook-check">检查发送</button></div><div class="tool-row"><div><h3>修复微信连接</h3><p>重新打开匹配微信，可能需要重新登录。</p></div><button class="button" data-repair-wechat>修复微信连接…</button></div><div class="tool-row"><div><h3>准备连接配置</h3><p>更新 DSH 插件配置，修改模型或端口后执行。</p></div><div class="button-row"><button class="button" data-action="prepare">准备配置</button><button class="button" id="ack-dsh">确认已重开 DSH</button></div></div><a class="text-link" href="#settings/logs">查看运行日志 ${icon('arrow')}</a></section>`;
  }
  async function settingsPage() {
    const section = state.settingsSection ?? 'chat',
      cards = getCards();
    let body;
    if (section === 'chat')
      body =
        cards.participation +
        `<section class="card">${header('分条发送', '')}<div class="form-grid">${field('单次回复最多分条数', 'wechat.replyLayout.maxMessages', { transform: 'number', options: [[0, '不限制（由模型决定）'], [1, '不分条（整条发送）'], ...Array.from({ length: 19 }, (_, i) => [i + 2, i === 0 ? '最多 2 条（默认）' : `最多 ${i + 2} 条`])] })}</div><p class="subtle">发送“停止分段”可中断未发出的分段（群聊需 @）。</p></section>` +
        cards.rhythm +
        cards.proactive;
    else if (section === 'assistant') body = cards.admins + feedbackCard();
    else if (section === 'context') body = contextSettingsCard();
    else if (section === 'connections')
      body =
        connectionsPage() +
        `<div class="button-row"><a class="button" href="#setup">配置向导</a><a class="button" href="#settings/diagnostics">连接诊断</a></div>`;
    else if (section === 'diagnostics') {
      try {
        state.status = await api('/api/status');
      } catch {}
      body = diagnostics() + recovery();
    } else if (section === 'logs') body = await logsPage();
    else if (section === 'advanced')
      body = `<details class="card technical-details"><summary>开发者工具</summary><p class="subtle">仅供源码开发环境使用。</p>${toolsPage()}</details>`;
    else
      body = `<section class="card">${header('外观', '')}<div class="button-row"><button class="button" data-layout-control="theme-button">切换浅色 / 深色</button>${globalThis.window?.desktop?.chooseBackground ? '<button class="button" data-layout-control="appearance-button">背景图片与外观</button>' : ''}</div></section><section class="card">${header('数据目录', '')}<p class="mono data-location">${esc(state.root)}</p><p class="subtle">版本：${esc(state.deployment?.version ?? '开发版')}</p><div class="button-row space-top"><button type="button" class="button small" data-layout-control="check-updates">检查更新</button><a class="text-link" href="https://github.com/sourcepro5/WeChatAgent" target="_blank" rel="noopener noreferrer">GitHub 项目 ${icon('arrow')}</a></div></section>`;
    return (
      tabs('settings', SETTINGS_SECTIONS, section) +
      `<div class="section-stack">${body}</div>`
    );
  }
  function networkPage() {
    const cards = getCards();
    return (
      tabs('extensions', CAPABILITY_SECTIONS, 'network') +
      `<div class="section-stack">${cards.search}${cards.reader}<a class="button" href="#chats">为单个聊天设置能力</a></div>`
    );
  }
  async function capabilityPage() {
    const section = state.capabilitySection ?? 'catalog';
    if (section === 'network') return networkPage();
    return tabs('extensions', CAPABILITY_SECTIONS, section) + (section === 'dsh' ? await dshPage() : '');
  }
  async function stickersPage() {
    const section = state.stickerSection ?? 'library',
      cards = getCards();
    let body;
    // 表情库依赖读取服务；服务离线时只在本栏提示，分类标签与其余设置（收集、来源、发送）仍可使用
    if (section === 'library')
      body = await stickerPage().catch(
        error =>
          `<section class="card" role="alert">${empty('暂时无法读取表情库', error.message, '<button class="button" id="retry-page">重试</button>', 'image')}</section>`,
      );
    else if (section === 'collection')
      body = `<section class="card">${header('自动收集与共享', '')}${toggle('收集允许聊天的表情', 'wechat.stickers.collectEnabled', '最多 50 张，满池后由 DS 筛选保留。')}${toggle('好友与群聊共享表情池', 'wechat.stickers.shareEnabled', '关闭后仅用于原来源聊天。')}${toggle('自动学习表情标签', 'wechat.stickers.labelCache', '看图时顺便学习，不额外调用模型。')}<p id="sticker-pool-status" class="card-description" role="status">正在读取表情池状态…</p></section>`;
    else if (section === 'sources')
      body = `<section class="card">${header('dsh-meme 图库与补图', '')}<div class="button-row"><button class="button" data-extension-details="dsh-meme">配置图库接入</button><button class="button" data-meme-guide>安装教程</button></div><p class="subtle space-top">联网补图需同时开启对应聊天的联网搜索与表情发送。</p><a class="text-link" href="#extensions/network">联网搜索设置</a></section><details class="card technical-details"><summary>缺失资源下载与兼容</summary>${cards.media}</details>`;
    else
      body = `<section class="card">${header('表情发送', '')}${toggle('允许发送原生表情包', 'wechat.stickers.enabled', '可在单个聊天中单独开关。')}<div class="form-grid">${field('每轮候选数量', 'wechat.stickers.candidateLimit', { type: 'number', min: 1, max: 20, step: 1, required: true, help: '1–20，默认 8，每轮提供给模型挑选的上限。' })}</div><a class="text-link" href="#chats">查看单个聊天的发送设置</a></section>`;
    return tabs('stickers', STICKER_SECTIONS, section) + `<div class="section-stack">${body}</div>`;
  }
  // 就地应用关键词与模式筛选：与 filterChats 使用同一套匹配规则（chatSearchText），不重新渲染页面
  function applyChatFilter() {
    const list = document.querySelector('.chat-picker-list');
    if (!list) return;
    const needle = (state.chatQuery ?? '').trim().toLocaleLowerCase(),
      mode = state.chatModeFilter ?? 'all';
    let shown = 0;
    for (const item of list.querySelectorAll('[data-chat-select]')) {
      const visible =
        (mode === 'all' || item.dataset.chatMode === mode) && (!needle || item.dataset.chatSearch.includes(needle));
      item.hidden = !visible;
      if (visible) shown++;
    }
    const count = document.getElementById('chat-filter-count');
    if (count) count.textContent = `显示 ${shown} / ${list.dataset.total} 个聊天`;
    const empty = document.getElementById('chat-filter-empty');
    if (empty) empty.hidden = shown > 0;
  }
  return { chatsPage, selectChatDetail, settingsPage, networkPage, capabilityPage, stickersPage, applyChatFilter };
}
