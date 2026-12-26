import { accountAddress, can, protectedFetch, readSession, watchSession } from './session.js';
import { mountReview } from './audio-review.js';
import { mountDubbing } from './dubbing.js';
import { mountTranscript } from './transcript-studio.js';
import { mountBatch } from './batch-studio.js';
import { mountLive } from './live-studio.js';

const page = new AbortController();
const tabs = [
  { id: 'dubbing', permissions: ['tts.openai', 'tts.local'], mount: mountDubbing },
  { id: 'review', permissions: ['stt.openai'], mount: mountReview },
  { id: 'transcript', permissions: ['stt.openai', 'stt.local'], mount: mountTranscript },
  { id: 'batch', permissions: ['stt.openai', 'stt.local'], mount: mountBatch },
  { id: 'live', permissions: ['stt.openai', 'voices.manage'], mount: mountLive },
];

function lock() {
  document.body.classList.add('session-pending');
  page.abort();
  for (const dialog of document.querySelectorAll('dialog.studio-confirm[open]')) dialog.close('cancel');
  for (const tab of tabs) document.getElementById(tab.id).replaceChildren();
}
window.addEventListener('pagehide', lock, { once: true });
window.addEventListener('storage', event => {
  if (event.key === 'voice-studio.session-proof' || event.key === null) { lock(); location.reload(); }
});
document.getElementById('session-retry').onclick = () => location.reload();

async function start() {
  const session = await readSession();
  if (!session.user?.active) { location.replace(accountAddress()); return; }
  watchSession(session, next => {
    lock();
    if (next?.user?.active) location.reload();
    else location.replace(accountAddress());
  });
  const response = await protectedFetch('/api/config', { signal: page.signal });
  if (!response.ok) throw new Error('无法读取工作室配置。');
  const config = await response.json();
  const ctx = { config, can, userId: session.user.id, signal: page.signal, dubbing: {} };
  function lineId(line) {
    const item = Number.isSafeInteger(line) && line > 0 && ctx.dubbing.listLines?.()[line - 1];
    if (!item) throw new Error('请先在脚本配音中准备对应的台词。');
    return item.id;
  }
  ctx.redubLine = async ({ line, instructions, signal }) => {
    if (!can('tts.openai')) throw new Error('当前账号缺少配音权限。');
    await ctx.dubbing.reviseLine({ id: lineId(line), instructions, signal });
    return { line, status: '已重新配音' };
  };
  ctx.playLine = async ({ line }) => {
    await ctx.dubbing.playLine({ id: lineId(line) });
    return { line, status: '播放成功' };
  };
  const links = document.querySelector('.studio-tools');
  document.querySelector('.skip').onclick = event => {
    event.preventDefault();
    const target = links.querySelector('[aria-current]') || document.getElementById('studio-account');
    target.focus();
    target.scrollIntoView({ block: 'nearest' });
  };
  const available = tabs.filter(tab => tab.permissions.some(can));
  for (const tab of tabs) {
    const enabled = available.includes(tab);
    links.querySelector('a[href="#' + tab.id + '"]').hidden = !enabled;
    if (enabled) tab.mount(document.getElementById(tab.id), ctx);
  }
  const notice = document.getElementById('studio-notice');
  const cloudTools = ['stt.openai', 'tts.openai', 'voices.manage'].some(can);
  if (!available.length || (cloudTools && !config.openai?.available)) {
    notice.hidden = false;
    notice.textContent = !available.length ? '当前账号没有创作工具的使用权限。' : '云端功能需要工作区配置 OpenAI 密钥。';
    if (available.length && can('keys.manage')) {
      const key = document.createElement('a');
      key.href = '/account.html?returnTo=%2Fstudio.html#openai-key';
      key.textContent = '打开密钥设置';
      notice.append(' ', key);
    }
  }
  const account = document.getElementById('studio-account');
  account.textContent = session.user.username;
  function select() {
    const current = available.find(tab => '#' + tab.id === location.hash) ?? available[0];
    for (const tab of available) {
      const panel = document.getElementById(tab.id);
      const selected = tab === current;
      if (!selected && !panel.hidden) panel.dispatchEvent(new Event('studio-hidden'));
      panel.hidden = !selected;
      const link = links.querySelector('a[href="#' + tab.id + '"]');
      if (selected) link.setAttribute('aria-current', 'page'); else link.removeAttribute('aria-current');
    }
    account.href = accountAddress();
  }
  if (page.signal.aborted) return;
  select();
  window.addEventListener('hashchange', select, { signal: page.signal });
  document.body.classList.remove('session-pending');
}
start().catch(() => {
  document.getElementById('session-status').textContent = '工作室暂时无法打开，请检查连接后重试。';
  document.getElementById('session-retry').hidden = false;
});
