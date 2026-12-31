export function startUpdateUI({ api, toast }) {
  const button = document.querySelector('#check-updates'),
    banner = document.querySelector('#update-banner');
  if (!button || !banner) return;
  const dot = button.querySelector('.update-dot');
  const show = result => {
    if (result.status !== 'available') return;
    document.querySelector('#update-message').textContent =
      '发现 ' +
      result.latestVersion +
      (result.sameVersionBuild ? ' 的更新构建' : ' 新版本') +
      '，可下载后运行安装包更新。';
    document.querySelector('#update-download').href = result.downloadUrl;
    document.querySelector('#update-notes').href = result.releaseUrl;
    banner.hidden = false;
    button.classList.add('has-update');
    button.title = `发现 ${result.latestVersion} 更新，点击重新检查`;
    button.setAttribute('aria-label', `发现 ${result.latestVersion} 更新，点击检查更新`);
    if (dot) dot.hidden = false;
  };
  const check = async manual => {
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
    try {
      const result = await api(manual ? '/api/updates/check' : '/api/updates', manual ? {} : undefined);
      show(result);
      if (manual)
        toast(
          result.status === 'available'
            ? '发现更新，下载入口已显示。'
            : result.status === 'up_to_date'
              ? '当前已是最新版本。'
              : result.status === 'not_published'
                ? '暂未发布可用更新。'
                : '暂时无法连接更新服务，请稍后再试。',
        );
    } catch {
      if (manual) toast('更新检查暂时不可用，请稍后再试。');
    } finally {
      button.disabled = false;
      button.removeAttribute('aria-busy');
    }
  };
  button.addEventListener('click', () => check(true));
  document.querySelector('#dismiss-update').addEventListener('click', () => {
    banner.hidden = true;
  });
  void check(false);
}
