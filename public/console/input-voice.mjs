// 前台录音发语音: the diagnosis table, the no-send audio check and the confirmed trial send.
// inputVoiceRows and the message tables are pure, so they can be tested without a page.

const CLIENT_ERRORS = {
  INPUT_WECHAT_NOT_RUNNING: '所选的微信没有运行。点“打开匹配微信”并登录。',
  INPUT_ACCOUNT_UNVERIFIED: '微信已打开但还没有登录，或读不到账号数据库。登录后再检查。',
  INPUT_CLIENT_REQUIRED: '还没有选择微信程序。在上方“模拟输入使用的干净微信”里选择 Weixin.exe。',
  INPUT_CLIENT_HAS_PROXY_DLL: '微信目录里有 version.dll。请换用干净的微信目录。',
  INPUT_WINDOW_OR_ACCOUNT_AMBIGUOUS: '找到多个微信窗口或账号。只保留一个登录的微信。',
  INPUT_CLIENT_UNVERIFIED: '无法检查微信进程。请以相同权限运行本程序和微信。',
};

// Why a send was refused or interrupted, and what to do about it.
export const INPUT_VOICE_MESSAGES = {
  INPUT_VOICE_UNSUPPORTED: '前台录音没有开启，或微信不是 4.2.0.12。',
  INPUT_VOICE_VERSION_UNSUPPORTED: '微信不是 4.2.0.12，前台录音不可用。',
  INPUT_VOICE_FILEHELPER_ONLY: '这个聊天不能接收前台语音：只有文件传输助手和已获语音识别插件授权的私聊好友可以。',
  INPUT_VOICE_NOT_AUTHORIZED: '这个好友的语音识别授权已撤销或插件已停用，这条语音没有录制。',
  INPUT_ACCOUNT_CHANGED: '读取程序或微信换了账号，这条语音没有录制。',
  INPUT_USER_ACTIVE: '你刚操作过键盘或鼠标，这次没有开始录音。停手几秒后再试。',
  INPUT_MODIFIER_HELD: 'Shift、Ctrl 或 Alt 正被按住，这次没有开始录音。松开后再试。',
  INPUT_DESKTOP_BUSY: '另一条消息正在发送。稍后再试。',
  INPUT_PAUSED: '模拟输入已暂停。关闭“暂停模拟输入自动发送”后再试。',
  INPUT_DRAFT_PRESENT: '文件传输助手的输入框里有草稿。发出或清空后再试。',
  INPUT_TARGET_NOT_FOUND: '搜索不到文件传输助手。请在微信里打开一次文件传输助手。',
  INPUT_TARGET_NOT_ALLOWED: '文件传输助手不在允许的私聊里。',
  INPUT_FOREGROUND_DENIED: '无法把微信切到前台。',
  INPUT_FOREGROUND_CHANGED: '录音时窗口被切走，录音已停止。',
  INPUT_VOICE_CANCELLED: '录音时被暂停、关闭或服务退出，录音已停止。',
  INPUT_VOICE_RECORDING_INTERRUPTED: '录音被中断。',
  INPUT_VOICE_KEY_STUCK: '录音键没有成功松开。请手动按一下右 Alt，并检查微信里是否还在录音。',
  VOICE_CABLE_NOT_READY: '没有找到唯一的 CABLE Input 和 CABLE Output。',
  VOICE_CABLE_NOT_DEFAULT_CAPTURE: '旧版本要求 CABLE Output 是系统默认录音设备；现在只需在音量合成器里给微信单独选择它。',
  VOICE_CABLE_PLAYBACK_MISSING: '没有找到 CABLE Input。安装 VB-CABLE 后重启电脑。',
  VOICE_CABLE_CAPTURE_MISSING: '没有找到 CABLE Output。安装 VB-CABLE 后重启电脑。',
  VOICE_CABLE_PLAYBACK_DUPLICATE: '系统里有多个 CABLE Input，在声音设置里停用多余的。',
  VOICE_CABLE_CAPTURE_DUPLICATE: '系统里有多个 CABLE Output，在声音设置里停用多余的。',
  VOICE_ROUTE_UNVERIFIED: '虚拟音频线已就绪，微信录音输入还没验证。先试发到文件传输助手。',
  VOICE_ROUTE_FAILED: '上一次前台语音没有对上回执，微信可能没用 CABLE Output 录音。核对音量合成器里微信的输入设备后再试发。',
  VOICE_CABLE_PLAYBACK_FAILED: '无法向 CABLE Input 播放音频。',
  VOICE_CABLE_PLAYBACK_TIMEOUT: '向 CABLE Input 播放音频超时。',
  VOICE_CABLE_CAPTURE_FAILED: '无法从 CABLE Output 录音。',
  VOICE_AUDIO_API_UNAVAILABLE: '无法读取 Windows 的音频设备列表。',
  INPUT_DEPENDENCIES_MISSING: '模拟输入的运行环境还没准备好。点“检查模拟输入依赖”。',
  INPUT_OPERATION_TIMEOUT: '检查超时，请重试。',
  VOICE_DESKTOP_DURATION_LIMIT: '语音超过 59 秒，前台录音发不了。',
  VOICE_NATIVE_REJECTED: '发送被拒绝，没有开始录音。',
};

// What the receipt search found for a clip that was (or may have been) sent.
export const INPUT_VOICE_RECEIPTS = {
  VOICE_RECEIPT_NOT_FOUND: '文件传输助手里没有出现新的语音消息，微信没开始录音。最可能的原因：微信的按住说话快捷键不是右 Alt。也请确认音量合成器里微信的输入设备是 CABLE Output。',
  VOICE_RECEIPT_OTHER_VOICE: '出现了新的语音消息，但内容和播放的音频对不上：微信很可能在用实体麦克风录音（也可能是你手动发了语音）。把音量合成器里微信的输入设备改成 CABLE Output 后再试发。',
  VOICE_RECEIPT_AMBIGUOUS: '同时出现了多条可能的语音消息，无法确定哪一条是这次发送的。请在微信里人工核对。',
  VOICE_RECEIPT_AUDIO_PENDING: '语音消息已出现，音频还没有写入数据库，稍后会再核对。',
  VOICE_RECEIPT_SERVER_PENDING: '语音消息已出现，还没有拿到服务器消息 ID，稍后会再核对。',
  VOICE_RECEIPT_CLAIMED: '匹配到的语音消息已属于另一次投递。',
  VOICE_RECEIPT_TRUNCATED: '语音已发出，但只录到一部分。请在微信里听一下并决定是否重发。',
  VOICE_RECEIPT_QUERY_REJECTED: '读取程序拒绝了回执查询，暂时无法核对这条语音。请确认读取服务已更新并重启，之后再查询会继续核对原回执。',
  VOICE_RECEIPT_TOO_SHORT: '语音不足 1 秒，无法用音频比对确认，请在微信里人工核对。',
};

const row = (label, value, state, remedy = '') => ({ label, value, state, remedy });

// Where to set WeChat's own microphone, for the configured client.
const MIXER = 'Windows“设置 → 系统 → 声音 → 音量合成器”的“应用”列表里，找到微信（它要在运行，并且最近用过声音，才会出现在列表里），把“输入设备”选为 CABLE Output (VB-Audio Virtual Cable)，输出设备不用改。';
const ROUTE_FAILED = {
  VOICE_RECEIPT_NOT_FOUND: '上一次试发后文件传输助手里没有出现新的语音：微信没开始录音。核对音量合成器里微信的输入设备是 CABLE Output，以及微信“设置 → 快捷键”里按住说话是右 Alt，然后再试发。',
  VOICE_RECEIPT_OTHER_VOICE: '上一次试发录到了语音，但不是播放的那段：微信很可能仍在用实体麦克风录音。按下面的办法把微信的输入设备改成 CABLE Output，然后再试发。',
};

export function inputVoiceRouteRow(report) {
  const route = report?.route, client = report?.client ?? {};
  if (!route) return null;
  const when = route.at ? new Date(route.at).toLocaleString('zh-CN', { hour12: false }) : '';
  if (route.state === 'system') return row('微信录音输入', '沿用系统默认（CABLE Output）', 'ok', '');
  if (route.state === 'verified') return row('微信录音输入', '已验证' + (when ? '（' + when + ' 的发送与播放内容一致）' : ''), 'ok',
    '如果之后在音量合成器里改了微信的输入设备，下一次语音没对上时会自动回到“待验证”。');
  const target = client.executable ? '目标是 ' + client.executable + ' 这个微信。' : '';
  if (route.state === 'failed') return row('微信录音输入', '上次试发没对上' + (when ? '（' + when + '）' : ''), 'error',
    (ROUTE_FAILED[route.reason] ?? ROUTE_FAILED.VOICE_RECEIPT_NOT_FOUND) + MIXER + target);
  return row('微信录音输入', '待验证', 'warn',
    (route.reason === 'VOICE_ROUTE_SYSTEM_CHANGED' ? '上次是在系统默认输入为 CABLE Output 时验证的，系统默认输入已经改了，需要重新验证。' : '')
    + MIXER + target + '程序读不到微信实际用的是哪个麦克风，设置好后点“试发到文件传输助手”，回执和播放内容对上才算验证通过；验证通过之前，模型不会被告知可以回语音。');
}

export function inputVoiceInstanceRow(report) {
  const instances = report?.client?.instances;
  if (!instances) return null;
  const others = instances.others ?? [];
  const notes = [];
  if (instances.same > 1) notes.push('这个程序文件正开着 ' + instances.same + ' 个微信窗口。Windows 按程序文件保存输入设备，它们会共用这项设置。');
  if (others.length) notes.push('另有 ' + others.length + ' 个其他位置的微信在运行（' + others.join('；') + '）。音量合成器里可能会出现多个同名的微信，各自的输入设备是分开的；为免改错，可以先退出它们再设置，设置后用试发确认。');
  return row('微信实例', instances.same + ' 个使用所选程序' + (others.length ? '，另有 ' + others.length + ' 个其他微信' : ''), notes.length ? 'warn' : 'ok', notes.join(''));
}

// One row per thing foreground voice depends on: its current value, whether it is fine, and what to do if not.
export function inputVoiceRows(diagnosis) {
  const report = diagnosis?.report ?? {};
  if (report.toolError) return [row('检查', '未完成', 'error', INPUT_VOICE_MESSAGES[report.toolError] ?? '检查程序没有运行成功（' + report.toolError + '）。')];
  const rows = [];
  const input = report.backend === 'wechat-input';
  rows.push(row('发送后端', input ? '前台模拟输入' : '不是前台模拟输入', input ? 'ok' : 'error',
    input ? '' : '前台录音只在前台模拟输入下可用。把上方“发送后端”改为前台模拟输入并保存，然后完全退出微信、点“打开匹配微信”、重启服务。'));
  rows.push(row('前台录音开关', report.enabled ? (report.paused ? '已开启，模拟输入已暂停' : '已开启') : '未开启', report.enabled && !report.paused ? 'ok' : 'error',
    !report.enabled ? '打开上方的“前台录音发语音（实验）”并保存。' : report.paused ? '关闭上方的“暂停模拟输入自动发送”并保存。' : ''));
  const client = report.client ?? {};
  const versionOk = client.version === report.requiredVersion;
  rows.push(row('微信版本', client.version || '未知', versionOk ? 'ok' : 'error',
    versionOk ? '' : '前台录音只在微信 ' + (report.requiredVersion ?? '4.2.0.12') + ' 上可用。在“模拟输入使用的干净微信”里选择这个版本的 Weixin.exe。'));
  const accounts = client.accounts ?? [];
  const readerAccount = diagnosis?.reader?.account;
  let accountState = 'ok', accountValue = accounts.join('、'), accountRemedy = '';
  if (client.error) [accountState, accountValue, accountRemedy] = ['error', '未检测到', CLIENT_ERRORS[client.error] ?? '无法确认微信账号（' + client.error + '）。'];
  else if (client.hookLoaded) [accountState, accountRemedy] = ['error', '这个微信进程加载了 Hook 模块。从托盘完全退出微信，再点“打开匹配微信”。'];
  else if (accounts.length !== 1) [accountState, accountValue, accountRemedy] = ['error', accounts.length ? accountValue : '未登录', '需要恰好一个已登录的账号。'];
  else if (readerAccount && readerAccount.toLowerCase() !== accounts[0].toLowerCase()) [accountState, accountRemedy] = ['error', '微信登录的账号和读取程序的账号（' + readerAccount + '）不一致。'];
  else if (client.visible === false) [accountState, accountRemedy] = ['warn', '微信主窗口只在托盘里。恢复主窗口（最小化可以）。'];
  rows.push(row('微信账号', accountValue, accountState, accountRemedy));
  const audio = report.audio ?? {};
  if (!audio.playback) rows.push(row('音频设备', '无法读取', 'error', INPUT_VOICE_MESSAGES[audio.problem] ?? '无法读取 Windows 的音频设备列表。'));
  else {
    const endpoint = (label, side, name) => {
      const count = audio[side].count;
      return row(label, count === 1 ? '已找到 ' + name : count ? '找到 ' + count + ' 个 ' + name : '没有找到 ' + name, count === 1 ? 'ok' : 'error',
        count === 1 ? '' : count ? '系统里有多个同名的 ' + name + '。在“声音设置”里停用多余的，只留一个。' : '安装 VB-CABLE（vb-audio.com/Cable），安装后重启电脑。');
    };
    rows.push(endpoint('VB-CABLE 播放端点', 'playback', 'CABLE Input'));
    rows.push(endpoint('VB-CABLE 录音端点', 'capture', 'CABLE Output'));
    // The system defaults are only information: WeChat can be given CABLE Output on its own.
    const capture = (label, role) => row(label, audio[role].name || '没有', 'info',
      audio[role].cable ? '是 CABLE Output（旧的配置方式，仍可用）。其他程序也会从虚拟音频线录音；想让它们照常用实体麦克风，把这里改回实体麦克风，再按下面的“微信录音输入”只给微信选 CABLE Output。'
        : '仅供参考，不需要改成 CABLE Output。其他程序继续用这个麦克风，只给微信单独选择 CABLE Output 即可（见“微信录音输入”）。');
    rows.push(capture('系统默认录音设备', 'defaultCapture'));
    rows.push(capture('系统默认通信录音设备', 'defaultCommunications'));
  }
  const instanceRow = inputVoiceInstanceRow(report), routeRow = inputVoiceRouteRow(report);
  if (instanceRow) rows.push(instanceRow);
  if (routeRow) rows.push(routeRow);
  rows.push(row('微信录音快捷键', '程序按住右 Alt', 'manual',
    '程序读不到微信里的设置。请在微信“设置 → 快捷键”确认按住说话（发送语音）的快捷键是右 Alt。不一致时试发会显示“没有出现新的语音消息”。'));
  const target = diagnosis?.target;
  if (!target) rows.push(row('文件传输助手', '未检查', 'warn', '读取服务没有运行，无法检查白名单和语音合成插件。启动服务后再检查。'));
  else if (!target.found) rows.push(row('文件传输助手', '读取程序里没有这个聊天', 'error', '在微信里打开一次文件传输助手，再同步读取程序。'));
  else {
    rows.push(row('文件传输助手', target.whitelisted ? '已在允许的私聊里' : '不在允许的私聊里', target.whitelisted ? 'ok' : 'error',
      target.whitelisted ? '' : '在“聊天”页把文件传输助手加入允许的私聊。'));
    rows.push(row('语音合成插件', target.synthesis === 1 ? '已授权 1 个' : target.synthesis ? '授权了 ' + target.synthesis + ' 个' : '没有授权', target.synthesis === 1 ? 'ok' : 'error',
      target.synthesis === 1 ? '' : target.synthesis ? '一个聊天只能使用一个语音合成插件，请只保留一个。' : '在“能力”页为文件传输助手启用并授权一个语音合成插件（例如语音对话 API）。模型只有在这一项就绪时才会被告知可以回语音。'));
  }
  const adapter = diagnosis?.adapter;
  rows.push(!adapter ? row('运行中的服务', '没有运行', 'warn', '启动服务后才能试发。')
    : adapter.backend !== 'wechat-input' ? row('运行中的服务', '正在用其他发送后端运行', 'warn', '保存设置后重启服务，新的发送后端才会生效。')
      : adapter.voiceSend ? row('运行中的服务', '可以发送前台语音', 'ok')
        : adapter.voiceTrial ? row('运行中的服务', '可以试发，回复暂不发语音', 'warn', '虚拟音频线已就绪，微信录音输入还没验证。试发成功后，模型才会被告知可以回语音。')
        : row('运行中的服务', '前台语音不可用', 'error', INPUT_VOICE_MESSAGES[adapter.voiceError] ?? (adapter.paused ? INPUT_VOICE_MESSAGES.INPUT_PAUSED : '按上面各项处理后重启服务。')));
  return rows;
}

// One sentence for the result of a send or of a status query.
export function inputVoiceOutcome(result) {
  if (!result) return { state: 'error', text: '没有结果。' };
  if (result.status === 'confirmed') return { state: 'ok', text: '已送达：数据库里出现了这条语音，音频与播放内容一致，服务器消息 ID 已核对。请在微信里点开气泡，确认能播放、没有明显截断。' };
  if (result.status === 'rejected') {
    const code = result.reason ?? result.error;
    return { state: 'error', text: '没有发送：' + (INPUT_VOICE_MESSAGES[code] ?? '发送被拒绝（' + (code ?? '未知原因') + '）。') };
  }
  const interrupted = result.submitState === 'unknown'
    ? '录音被中断' + (result.interruption && INPUT_VOICE_MESSAGES[result.interruption] ? '（' + INPUT_VOICE_MESSAGES[result.interruption].replace(/。$/, '') + '）' : '') + '，可能已经发出半截语音。'
    : '';
  if (result.status === 'pending') return { state: 'pending', text: interrupted + '正在核对回执…' + (INPUT_VOICE_RECEIPTS[result.receiptNote] ? ' ' + INPUT_VOICE_RECEIPTS[result.receiptNote] : '') };
  return { state: 'warn', text: interrupted + '未能确认送达。' + (INPUT_VOICE_RECEIPTS[result.receiptNote] ?? '请在微信里人工核对。') + ' 这次投递不会自动重发。' };
}

export function inputVoiceCheckText(result) {
  if (!result?.ok) return { state: 'error', text: '音频自检没有完成：' + (INPUT_VOICE_MESSAGES[result?.code] ?? '未知原因（' + (result?.code ?? '') + '）。') };
  const level = Math.round((result.audio?.level ?? 0) / (result.audio?.expectedLevel || 1) * 100);
  return result.audio?.heard
    ? { state: 'ok', text: '虚拟音频线正常：测试音从 CABLE Input 播放，并在 CABLE Output 录到了（电平约为原始的 ' + level + '%）。没有发送任何微信消息。这一步不检查微信用的是哪个麦克风，那要靠试发验证。' }
    : { state: 'error', text: '测试音已播放，但 CABLE Output 几乎没有录到声音（电平约 ' + level + '%）。请在“声音设置”里检查 CABLE Input 和 CABLE Output 是否被静音或音量过低。' };
}

export function createInputVoiceUI({ api, toast, confirmAction, escapeHtml }) {
  const view = { diagnosis: null, loading: false, check: null, checking: false, trial: null, sending: false, error: '' };
  const tag = state => state === 'ok' ? '<span class="status-tag ok">正常</span>' : state === 'manual' ? '<span class="status-tag">需人工确认</span>' : state === 'info' ? '<span class="status-tag muted">参考</span>'
    : state === 'warn' ? '<span class="status-tag warn">注意</span>' : '<span class="status-tag error">需处理</span>';
  const line = (result, id) => result ? `<p class="notice ${result.state === 'ok' ? 'plain' : result.state === 'error' ? 'error-notice' : ''}" id="${id}" role="status"><span>${escapeHtml(result.text)}</span></p>` : '';
  function body() {
    const rows = view.diagnosis ? inputVoiceRows(view.diagnosis) : [];
    const table = rows.length ? `<div class="table-wrap"><table><thead><tr><th>项目</th><th>当前</th><th>状态</th><th>处理办法</th></tr></thead><tbody>${rows.map(item =>
      `<tr><td>${escapeHtml(item.label)}</td><td>${escapeHtml(item.value)}</td><td>${tag(item.state)}</td><td>${escapeHtml(item.remedy)}</td></tr>`).join('')}</tbody></table></div>`
      : `<p class="subtle">${view.loading ? '正在检查…' : '点“检查录音配置”查看各项状态。检查只读取设备和窗口信息，不播放声音，也不发送消息。'}</p>`;
    return `${view.error ? `<p class="notice error-notice" role="alert"><span>${escapeHtml(view.error)}</span></p>` : ''}${table}
      <div class="button-row"><button class="button" data-input-voice="diagnose" ${view.loading ? 'disabled' : ''}>检查录音配置</button><button class="button" data-input-voice="check" ${view.checking ? 'disabled' : ''}>${view.checking ? '正在自检…' : '音频自检（不发送）'}</button><button class="button" data-input-voice="trial" ${view.sending ? 'disabled' : ''}>${view.sending ? '正在试发…' : '试发到文件传输助手…'}</button></div>
      ${line(view.check, 'input-voice-check')}${line(view.trial, 'input-voice-trial')}
      <p class="subtle">音频自检只验证虚拟音频线本身：向 CABLE Input 播放一段测试音并从 CABLE Output 录回来，不经过微信，也不说明微信用的是哪个麦克风。试发会把微信切到前台、按住右 Alt 录音，并向文件传输助手发出一条真实语音，需要你确认后才执行；回执和播放内容对上，“微信录音输入”才变为已验证。</p>
      <p class="subtle">给微信单独选了 CABLE Output 之后，微信里你自己按住说话发的语音和语音通话也会用它，对方会听不到你。需要用实体麦克风时，在音量合成器里把微信的输入设备改回“默认”（之后要重新试发验证）。</p>`;
  }
  const paint = () => { const panel = document.getElementById('input-voice-panel'); if (panel) panel.innerHTML = body(); };
  const failed = error => { view.error = error?.message ?? '操作失败。'; };
  async function diagnose() {
    view.loading = true; view.error = ''; paint();
    try { view.diagnosis = await api('/api/input-voice'); } catch (error) { failed(error); }
    view.loading = false; paint();
  }
  async function check() {
    view.checking = true; view.check = null; view.error = ''; paint();
    try { view.check = inputVoiceCheckText(await api('/api/input-voice/check', {})); } catch (error) { failed(error); }
    view.checking = false; paint();
  }
  async function follow(deliveryId) {
    for (let attempt = 0; attempt < 30; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 2500));
      let result;
      try { result = await api('/api/input-voice/trial?id=' + encodeURIComponent(deliveryId)); } catch { continue; }
      view.trial = inputVoiceOutcome(result); paint();
      if (result.status !== 'pending') return;
    }
  }
  async function trial() {
    view.sending = true; view.trial = { state: 'pending', text: '正在合成并录音，请不要操作键盘和鼠标…' }; view.error = ''; paint();
    try {
      const result = await api('/api/input-voice/trial', { confirm: true });
      view.trial = inputVoiceOutcome(result); paint();
      if (result.status === 'pending' && result.deliveryId) await follow(result.deliveryId);
    } catch (error) { view.trial = null; failed(error); }
    view.sending = false; paint();
  }
  document.addEventListener('click', event => {
    const button = event.target.closest?.('[data-input-voice]');
    if (!button || button.disabled) return;
    const action = button.dataset.inputVoice;
    if (action === 'diagnose') void diagnose();
    else if (action === 'check') void check();
    else if (action === 'trial') confirmAction('试发一条语音到文件传输助手',
      '将把微信切到前台，按住右 Alt 录音几秒，并向文件传输助手发出一条真实的语音消息。期间请不要操作键盘和鼠标，也不要切换窗口。', '确认试发', () => { void trial(); });
  });
  // The card body; call after the page that contains it has been rendered.
  return { card: () => `<div id="input-voice-panel">${body()}</div>` };
}
