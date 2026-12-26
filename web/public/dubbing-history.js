import { protectedFetch } from './session.js';
import { downloadBlob } from './studio-archive.js';
import { measureTake } from './dubbing-audio.js';

// 仅记录任务引用及生成时的台词与参数，旧音频在试听或恢复时按需获取。
export function versionOf(take) {
  if (!take?.task || !take.source) return;
  return { ...take.source, task: take.task, transcript: take.check?.transcript };
}

export function remember(versions = [], take, remove) {
  const previous = versionOf(take);
  const items = previous ? [previous, ...versions] : versions;
  return items.filter(item => item.task !== remove).slice(0, 9);
}

export function versionSource(line, request) {
  return { text: line.text, instructions: line.instructions, spoken: request.text, model: request.model, voice: request.voice };
}

export function versionMatches(version, request) {
  return version.model === request.model && version.voice === request.voice && version.spoken === request.text &&
    (version.model === 'qwen' || version.instructions.trim() === request.instructions);
}

async function loadRecording(task, signal) {
  const response = await protectedFetch('/api/history/' + task + '/download', { signal });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error('读取项目音频失败，请重试。');
  const blob = await response.blob();
  signal.throwIfAborted();
  return blob.type === 'audio/wav' ? blob : null;
}

async function loadTake(task, signal) {
  const blob = await loadRecording(task, signal);
  if (!blob) return null;
  const take = { task, blob };
  try { await measureTake(take, signal); }
  catch (error) {
    if (error.name === 'EncodingError') return null;
    throw error;
  }
  return take;
}

// 限制同时请求及解码的录音数量。全部读取成功后由编辑器一次性切换项目。
export async function readTakes(lines, signal, progress, load = loadTake) {
  signal.throwIfAborted();
  const tasks = lines.map((line, index) => ({ index, task: line.task })).filter(item => item.task);
  const takes = new Array(lines.length);
  if (!tasks.length) return takes;
  const request = new AbortController();
  const abort = () => request.abort();
  signal.addEventListener('abort', abort, { once: true });
  let next = 0, completed = 0;
  async function worker() {
    while (next < tasks.length) {
      request.signal.throwIfAborted();
      const { index, task } = tasks[next++];
      takes[index] = await load(task, request.signal);
      request.signal.throwIfAborted();
      progress(++completed, tasks.length);
    }
  }
  try {
    progress(0, tasks.length);
    await Promise.all(Array.from({ length: Math.min(4, tasks.length) }, worker));
    signal.throwIfAborted();
    return takes;
  } finally {
    signal.removeEventListener('abort', abort);
    abort();
  }
}

export function mountVersions(panel, { line, index, interact, onPlay, onRestore }) {
  panel.innerHTML = `<summary>录音版本</summary>
    <div class="dub-toolbar">
      <label>选择版本<select></select></label>
      <button type="button" class="secondary">试听版本</button>
      <button type="button" class="secondary">恢复此版</button>
      <button type="button" class="text-button">下载此版</button>
    </div><p></p><p class="dub-error" role="alert" hidden></p><audio controls hidden preload="none"></audio>`;
  const select = panel.querySelector('select'), info = panel.querySelector('p');
  const errorText = panel.querySelector('[role=alert]');
  const [listen, restore, download] = panel.querySelectorAll('button');
  const audio = panel.querySelector('audio');
  audio.setAttribute('aria-label', '试听第 ' + (index + 1) + ' 句历史录音');
  audio.onplay = () => onPlay(audio);
  let records = [], url;
  function stop() {
    if (!url) return;
    audio.pause(); audio.removeAttribute('src'); audio.load(); audio.hidden = true;
    URL.revokeObjectURL(url); url = undefined;
  }
  function describe() {
    errorText.hidden = true;
    const data = records[select.selectedIndex];
    info.textContent = data ? '原文 · ' + data.text + (data.spoken !== data.text ? '　读法 · ' + data.spoken : '') +
      (data.instructions ? '　指导 · ' + data.instructions : '') : '';
  }
  select.onchange = () => { stop(); describe(); };
  panel.ontoggle = () => { if (!panel.open) stop(); };
  function render() {
    stop();
    records = [versionOf(line.take), ...(line.versions || [])].filter(Boolean);
    panel.hidden = records.length === 0;
    panel.querySelector('summary').textContent = '录音版本 · ' + records.length;
    select.replaceChildren(...records.map((data, i) => {
      const current = data.task === line.take?.task;
      const label = current ? '当前录音' : '旧版 ' + (i + (line.take ? 0 : 1));
      return new Option(label + ' · ' + data.model + ' / ' + data.voice, data.task);
    }));
    if (records.length > 1 && line.take) select.selectedIndex = 1;
    describe();
  }
  function action(button, done, work) {
    button.onclick = () => interact(async signal => {
      errorText.hidden = true;
      try {
        const record = records[select.selectedIndex];
        const blob = record.task === line.take?.task ? line.take.blob : await loadRecording(record.task, signal);
        if (!blob) throw new Error('历史音频已删除或不可用。');
        await work(record, blob, signal);
      } catch (error) {
        if (!signal.aborted) { errorText.textContent = error.message; errorText.hidden = false; }
        throw error;
      }
    }, done);
  }
  action(listen, '正在试听所选录音。', async (_, blob) => {
    stop(); url = URL.createObjectURL(blob);
    audio.src = url; audio.hidden = false;
    try { await audio.play(); }
    catch { throw new Error('请点击版本播放器继续试听。'); }
  });
  action(download, '已下载所选录音。', (record, blob) => {
    downloadBlob(blob, '第' + (index + 1) + '句-' + record.task.slice(0, 8) + '.wav');
  });
  action(restore, '已恢复所选版本，未调用合成。', onRestore);
  render();
  return {
    render, stop,
    lock(value) { select.disabled = listen.disabled = restore.disabled = download.disabled = value; },
  };
}
