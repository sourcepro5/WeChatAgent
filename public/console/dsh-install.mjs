export const DSH_SDK_VERSION = '0.2.0-rc.2';
export const DSH_VERIFIED_VERSION = '0.4.0-rc.2';
export const DSH_INSTALL_URL = 'https://www.deepseek.com/harness/';

export function dshInstallCard({ header, field, pluginPathField }) {
  return `<section class="card setup-dsh-card">${header('3. 安装并连接 DSH', '', '', 'plug')}<p class="modal-description">DSH 不再内置，请单独安装并登录账号（已验证 ${DSH_VERIFIED_VERSION}）。</p><div class="button-row"><a class="button" href="${DSH_INSTALL_URL}" target="_blank" rel="noopener noreferrer">下载安装 DSH</a></div><div class="space-top">${field('DSH 程序位置', 'runtime.dshDesktop', { full: true, browse: 'exe', placeholder: 'DeepSeek Harness.exe' })}</div>${pluginPathField()}<div class="button-row space-top"><button class="button" data-action="dsh-open">打开 DSH</button><button class="button" id="open-plugin-folder">打开插件目录</button></div></section>`;
}
