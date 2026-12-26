import { confirmStudio, mountProjects } from './studio-projects.js';
import { importSubtitles, mountTranscriptEditor, validateTranscript } from './transcript-editor.js';
import { protectedFetch } from './session.js';

function stamp(seconds, decimal = '.') {
  const ms = Math.round(seconds * 1000);
  const pad = n => String(n).padStart(2, '0');
  return pad(Math.floor(ms / 3600000)) + ':' + pad(Math.floor(ms / 60000) % 60) + ':' +
    pad(Math.floor(ms / 1000) % 60) + decimal + String(ms % 1000).padStart(3, '0');
}

export function subtitles(cues, format) {
  validateTranscript(cues, true);
  const decimal = format === 'srt' ? ',' : '.';
  const escape = text => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replace(/\s+/g, ' ').trim();
  const blocks = cues.map(({ start, end, speaker, text }, i) => {
    const content = (speaker ? escape(speaker) + '：' : '') + escape(text);
    return (i + 1) + '\n' + stamp(start, decimal) + ' --> ' + stamp(end, decimal) + '\n' + content;
  });
  return (format === 'vtt' ? 'WEBVTT\n\n' : '') + blocks.join('\n\n') + '\n';
}

export async function readTranscriptEvents(response, onEvent) {
  if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || '录音处理失败。');
  const reader = response.body.getReader(), decoder = new TextDecoder();
  let pending = '', done = false;
  function consume(line) {
    if (!line.trim()) return;
    const event = JSON.parse(line);
    if (event.type === 'error') throw new Error(event.message);
    if (event.type === 'done') done = true;
    onEvent(event);
  }
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      pending += decoder.decode(part.value, { stream: true });
      let stop;
      while ((stop = pending.indexOf('\n')) >= 0) {
        consume(pending.slice(0, stop));
        pending = pending.slice(stop + 1);
      }
    }
    consume(pending + decoder.decode());
    if (!done) throw new Error('连接已中断，转写尚未完成。');
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export function mountTranscript(container, { config, can, signal }) {
  container.innerHTML = `<div class="transcript-grid">
    <div class="card"><h2>录音文件</h2><fieldset class="transcript-fields">
      <label>录音文件（也可为已打开的字幕关联原声）<input type="file" data-id="file" accept="audio/*,video/mp4,video/webm,.m4a,.mpga,.flac,.caf,.aiff"></label>
      <span class="hint">单个文件最大 512 MiB，最长 4 小时。</span>
      <audio data-id="player" controls hidden preload="metadata"></audio>
      <label>或导入字幕<input type="file" data-id="import" accept=".srt,.vtt"></label>
      <span class="hint">支持 UTF-8 纯文本 SRT / VTT。「姓名：」前缀作为说话人。导入不调用转写。</span>
      <label>处理方式<select data-id="mode"></select></label>
      <label>录音语言<select data-id="language"><option value="">自动检测</option><option value="zh">中文</option><option value="en">英语</option><option value="ja">日语</option><option value="ko">韩语</option><option value="fr">法语</option><option value="de">德语</option><option value="es">西班牙语</option></select></label>
      <label data-id="background">转写提示（可选）<textarea data-id="prompt" rows="2" maxlength="1000" placeholder="录音背景、人名或术语"></textarea></label>
      <label data-id="who"><input data-id="speakers" type="checkbox" checked> 区分说话人</label>
      <label data-id="count-row">已知发言人数（可选）<input data-id="count" type="number" min="1" max="20" step="1" placeholder="自动估计"></label>
      <p class="hint" data-id="note"></p>
    </fieldset>
    <div class="actions"><button class="primary" data-id="run" disabled>开始处理</button><button class="secondary" data-id="cancel" hidden>取消</button></div>
    <p class="message" role="status" data-id="status"></p></div>
    <div class="card"><div class="card-head"><h2>转写结果</h2></div>
      <p class="hint" data-id="empty">选择录音开始处理。</p>
      <div class="transcript-text" data-id="text"></div><div class="caption-list" data-id="cues"></div>
      <div class="transcript-edit" data-id="edit" hidden></div>
      <div class="actions" data-id="downloads" hidden><button class="secondary" data-format="txt">下载 TXT</button><button class="secondary" data-format="srt">下载 SRT</button><button class="secondary" data-format="vtt">下载 VTT</button></div>
    </div></div>`;
  const get = id => container.querySelector('[data-id="' + id + '"]');
  const mode = get('mode'), file = get('file'), player = get('player'), status = get('status');
  const run = get('run'), cancel = get('cancel'), result = get('text'), list = get('cues');
  const fields = container.querySelector('fieldset');
  if (can('stt.openai')) mode.add(new Option('OpenAI · 长录音流式转写', 'cloud'));
  if (can('stt.local')) mode.add(new Option('本地 · 带时间码字幕', 'local'));
  if (!config.openai?.available && can('stt.local')) mode.value = 'local';
  let source, operation, cues = [], parts = [], finished = false;
  let draft, stopAt, filename = '', timed = false;
  async function play(row) {
    try { stopAt = row.end; player.currentTime = row.start; await player.play(); }
    catch { stopAt = null; status.textContent = '浏览器无法播放该文件，请转换为 WAV、MP3 或 M4A 后再试。'; }
  }
  const editor = mountTranscriptEditor(get('edit'), { changed: () => projects.changed(), play, stamp, hasAudio: () => Boolean(source) });
  function complete(rows, withTimes, name) {
    finished = true; timed = withTimes; filename = name;
    list.replaceChildren(); result.replaceChildren(); get('empty').hidden = true;
    editor.load(rows, timed); update();
  }
  function clearAudio() {
    stopAt = null; player.pause(); player.removeAttribute('src'); player.load();
    if (source) URL.revokeObjectURL(source);
    source = null; player.hidden = true;
  }
  const projects = mountProjects(container, 'transcript', {
    signal,
    capture() { return { version: 1, filename, ...editor.read() }; },
    clear() { file.value = ''; clearAudio(); reset(); },
    restore(data) {
      validateTranscript(data.rows, data.timed);
      file.value = ''; clearAudio(); reset();
      complete(data.rows, data.timed, data.filename);
      return '已打开 ' + data.filename + '。项目不含原录音，可重新选择文件回听。';
    },
  });
  const isLocal = () => mode.value === 'local';

  function update() {
    projects.lock(Boolean(operation));
    fields.disabled = Boolean(operation);
    run.disabled = Boolean(operation) || !file.files.length || (!isLocal() && !config.openai?.available);
    cancel.hidden = !operation;
    get('background').hidden = isLocal();
    get('who').hidden = !isLocal();
    get('count-row').hidden = !isLocal() || !get('speakers').checked;
    get('note').textContent = isLocal()
      ? '服务主机根据原声对齐字幕。多人抢话、背景音乐和相近的音色可能影响标注。'
      : '音频按停顿分片发送至 OpenAI，识别出的文字会陆续显示。';
    get('downloads').hidden = !finished;
    container.querySelectorAll('[data-format]').forEach(button => { button.hidden = button.dataset.format !== 'txt' && !timed; });
  }

  function reset() {
    editor.load([], false); filename = ''; timed = false;
    cues = []; parts = []; draft = null; finished = false; stopAt = null;
    list.replaceChildren(); result.replaceChildren();
    get('empty').hidden = false; status.textContent = ''; status.classList.remove('error');
    update();
  }
  mode.addEventListener('change', update);
  get('speakers').addEventListener('change', update);
  file.addEventListener('change', () => {
    clearAudio();
    source = file.files.length ? URL.createObjectURL(file.files[0]) : null;
    if (source) player.src = source;
    player.hidden = !source; player.load(); update();
    if (finished) { editor.draw(); status.textContent = '已保留当前文字。点击开始处理将重新转写。'; }
  });
  get('import').onchange = async event => {
    const input = event.target.files[0];
    event.target.value = '';
    if (!input || operation) return;
    if (input.size > 4 * 1024 * 1024) { status.textContent = '请导入不超过 4 MiB 的字幕文件。'; return; }
    try {
      operation = new AbortController(); update();
      const rows = importSubtitles(await input.text());
      if (projects.dirty && !await confirmStudio(container, '导入字幕会替换当前未保存的文字。', '继续导入')) return;
      signal.throwIfAborted();
      projects.reset(); reset(); complete(rows, true, input.name); projects.changed();
      status.textContent = '已导入 ' + rows.length + ' 段。可选择原录音回听。';
    } catch (error) { status.textContent = error.message; status.classList.add('error'); }
    finally { operation = null; update(); }
  };
  player.addEventListener('timeupdate', () => {
    if (stopAt != null && player.currentTime >= stopAt) { stopAt = null; player.pause(); }
  });
  player.addEventListener('seeking', () => { if (stopAt != null && player.currentTime > stopAt) stopAt = null; });
  container.addEventListener('studio-hidden', () => { player.pause(); });

  function event(item) {
    if (signal.aborted) return;
    if (item.type === 'status') { status.textContent = item.message; return; }
    if (item.type === 'chunk') {
      status.textContent = '正在转写 ' + stamp(item.start).slice(0, 8) + ' / ' + stamp(item.duration).slice(0, 8);
      draft = document.createElement('p'); result.append(draft);
    } else if (item.type === 'delta') {
      get('empty').hidden = true;
      draft.append(document.createTextNode(item.text));
    } else if (item.type === 'part') {
      get('empty').hidden = true; draft.textContent = item.text; parts.push(item.text);
    } else if (item.type === 'cue') {
      get('empty').hidden = true; cues.push(item);
      const row = document.createElement('div'); row.className = 'caption-row';
      const seek = document.createElement('button'); seek.type = 'button'; seek.className = 'text-button caption-time';
      seek.textContent = stamp(item.start); seek.title = '回听至 ' + stamp(item.end);
      seek.onclick = () => play(item);
      const words = document.createElement('div');
      if (item.speaker) {
        const label = document.createElement('small'); label.textContent = item.speaker; words.append(label);
      }
      const text = document.createElement('p'); text.textContent = item.text; words.append(text); row.append(seek, words); list.append(row);
    } else if (item.type === 'done') {
      const rows = cues.length ? cues : parts.map(text => ({ text }));
      if (!rows.length) throw new Error('没有识别到语音。');
      complete(rows, Boolean(cues.length), file.files[0].name);
      projects.changed();
      status.textContent = '已完成' + (item.languages?.length ? ' · ' + item.languages.join('、') : '') +
        (cues.length ? ' · ' + cues.length + ' 段字幕' : '');
    }
  }

  run.onclick = async () => {
    const input = file.files[0];
    if (operation || !input) return;
    if (!input.size || input.size > 512 * 1024 * 1024) { status.textContent = '请选择大于零且不超过 512 MiB 的文件。'; return; }
    if (isLocal() && !get('count-row').hidden && !get('count').reportValidity()) return;
    if (projects.dirty && !await confirmStudio(container, '重新转写将替换当前未保存的文字。', '开始处理')) return;
    if (signal.aborted) return;
    projects.reset(); reset();
    const request = new AbortController();
    operation = request; update();
    const params = new URLSearchParams({ filename: input.name, language: get('language').value });
    if (isLocal() && get('speakers').checked) { params.set('speakers', '1'); if (get('count').value) params.set('count', get('count').value); }
    if (!isLocal()) params.set('prompt', get('prompt').value);
    const route = isLocal() ? 'captions' : 'transcript';
    status.textContent = '正在上传录音…';
    try {
      const response = await protectedFetch('/api/studio/' + route + '?' + params, {
        method: 'POST', body: input, signal: request.signal,
        headers: { 'Content-Type': input.type || 'application/octet-stream' },
      });
      await readTranscriptEvents(response, event);
    } catch (error) {
      if (request.signal.aborted) status.textContent = '处理已取消。';
      else { status.textContent = error.message; status.classList.add('error'); }
    } finally { operation = null; if (!signal.aborted) update(); }
  };
  cancel.onclick = () => operation?.abort();
  signal.addEventListener('abort', () => { operation?.abort(); player.pause(); if (source) URL.revokeObjectURL(source); }, { once: true });
  container.querySelectorAll('[data-format]').forEach(button => {
    button.onclick = () => {
      const format = button.dataset.format;
      let rows;
      try { ({ rows } = editor.read()); }
      catch (error) { status.textContent = error.message; status.classList.add('error'); return; }
      status.classList.remove('error'); status.textContent = '已导出 ' + format.toUpperCase() + '。';
      const text = format === 'txt' ? rows.map(cue => (timed && cue.speaker ? cue.speaker + '：' : '') + cue.text).join('\n') : subtitles(rows, format);
      const link = document.createElement('a');
      link.href = URL.createObjectURL(new Blob([text], { type: format === 'vtt' ? 'text/vtt;charset=utf-8' : 'text/plain;charset=utf-8' }));
      link.download = (filename.replace(/\.[^.]*$/, '') || 'transcript') + '.' + format;
      link.click(); setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    };
  });
  update();
}
