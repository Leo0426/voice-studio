import { confirmStudio, mountProjects } from './studio-projects.js';
import { importSubtitles, mountTranscriptEditor, validateTranscript } from './transcript-editor.js';
import { downloadBlob } from './studio-archive.js';
import { saveTranscriptCopies } from './transcript-queue.js';
import { audioTypes, stamp, transcriptSettings, requestTranscript, transcriptionFields, transcriptText } from './transcript-core.js';

export { readTranscriptEvents, subtitles } from './transcript-core.js';

export function mountTranscript(container, ctx) {
  const { signal } = ctx;
  container.innerHTML = `<div class="transcript-grid">
    <div class="card"><h2>录音文件</h2><fieldset class="transcript-fields">
      <label>录音文件（也可为已打开的字幕关联原声）<input type="file" data-id="file" accept="${audioTypes}"></label>
      <span class="hint">单个文件最大 512 MiB，最长 4 小时。</span>
      <audio data-id="player" controls hidden preload="metadata"></audio>
      <label>或导入字幕<input type="file" data-id="import" accept=".srt,.vtt"></label>
      <span class="hint">支持 UTF-8 的 SRT / VTT。可识别「姓名：」前缀和 VTT 说话人标签。导入不调用转写。</span>
      ${transcriptionFields}
    </fieldset>
    <div class="actions"><button class="primary" data-id="run" disabled>开始处理</button><button class="secondary" data-id="cancel" hidden>取消</button></div>
    <p class="message" role="status" data-id="status"></p></div>
    <div class="card"><div class="card-head"><h2>转写结果</h2></div>
      <p class="hint" data-id="empty">选择录音开始处理。</p>
      <div class="transcript-text" data-id="text"></div><div class="caption-list" data-id="cues"></div>
      <div class="transcript-edit" data-id="edit" hidden></div>
      <div class="actions" data-id="downloads" hidden><button class="secondary" data-format="txt">下载 TXT</button><button class="secondary" data-format="srt">下载 SRT</button><button class="secondary" data-format="vtt">下载 VTT</button>
        <button class="primary" data-id="dub" hidden>转为配音稿</button>
      </div>
    </div></div>`;
  const get = id => container.querySelector('[data-id="' + id + '"]');
  const file = get('file'), player = get('player'), status = get('status');
  const run = get('run'), cancel = get('cancel'), result = get('text'), list = get('cues');
  const fields = container.querySelector('fieldset');
  get('dub').hidden = !ctx.dubbing?.fromTranscript;
  get('dub').onclick = async () => {
    try {
      get('dub').disabled = true;
      const opened = await ctx.dubbing.fromTranscript(editor.read(), filename);
      if (opened) location.hash = 'dubbing';
    } catch (error) { status.textContent = error.message; status.classList.add('error'); }
    finally { if (!signal.aborted) get('dub').disabled = false; }
  };
  const settings = transcriptSettings(container, ctx, update);
  let attached;
  let source, operation, cues = [], parts = [], finished = false;
  let draft, stopAt, filename = '', timed = false;
  async function play(row) {
    try { stopAt = row.end; player.currentTime = row.start; await player.play(); }
    catch { stopAt = null; status.textContent = '浏览器无法播放该文件，请转换为 WAV、MP3 或 M4A 后再试。'; }
  }
  const editor = mountTranscriptEditor(get('edit'), { changed: () => {
    projects.changed();
    if (attached) attached.update(editor.snapshot());
  }, play, stamp, hasAudio: () => Boolean(source) });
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
    saved(item) {
      ctx.forgetBatchProject?.(item.id);
      attached?.update(editor.snapshot(), item);
    },
    removed(id) { ctx.forgetBatchProject?.(id); },
    capture() { return { version: 1, filename, ...editor.read() }; },
    clear() { file.value = ''; clearAudio(); reset(); },
    restore(data) {
      validateTranscript(data.rows, data.timed);
      file.value = ''; clearAudio(); reset();
      complete(data.rows, data.timed, data.filename);
      return '已打开 ' + data.filename + '。项目不含原录音，可重新选择文件回听。';
    },
  });
  ctx.saveTranscripts = (items, progress) => projects.saveCopies(write => saveTranscriptCopies(items,
    (item, content, title) => write(content, title, attached?.item === item), progress, signal));
  ctx.openTranscript = async (item, onEdit) => {
    if (operation || projects.busy) throw new Error('请先完成当前转写或项目操作。');
    if (projects.dirty && !await confirmStudio(document.body, '打开批量结果将替换当前转写编辑区。批量修订仍保留在本次队列中，其他未保存的内容将丢失。', '继续打开')) return;
    signal.throwIfAborted();
    projects.reset(item.project); reset(); clearAudio(); file.value = '';
    source = URL.createObjectURL(item.file); player.src = source; player.hidden = false;
    attached = { item, update: onEdit };
    complete(item.result.rows.map(row => ({ ...row })), item.result.timed, item.file.name);
    status.textContent = '正在校订「' + item.file.name + '」。修改同步至本次批量导出，可另存为个人项目。';
    location.hash = 'transcript';
  };

  function update() {
    projects.lock(Boolean(operation));
    fields.disabled = Boolean(operation);
    run.disabled = Boolean(operation) || !file.files.length || !settings.available();
    cancel.hidden = !operation;
    get('downloads').hidden = !finished;
    container.querySelectorAll('[data-format]').forEach(button => { button.hidden = button.dataset.format !== 'txt' && !timed; });
  }

  function reset() {
    attached = null; editor.load([], false); filename = ''; timed = false;
    cues = []; parts = []; draft = null; finished = false; stopAt = null;
    list.replaceChildren(); result.replaceChildren();
    get('empty').hidden = false; status.textContent = ''; status.classList.remove('error');
    update();
  }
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
      const rows = importSubtitles(new TextDecoder('utf-8', { fatal: true }).decode(await input.arrayBuffer()));
      if (operation.signal.aborted) return;
      if (projects.dirty && !await confirmStudio(container, '导入字幕会替换当前未保存的文字。', '继续导入')) return;
      signal.throwIfAborted();
      projects.reset(); reset(); complete(rows, true, input.name); projects.changed();
      status.textContent = '已导入 ' + rows.length + ' 段。可选择原录音回听。';
    } catch (error) {
      status.textContent = error instanceof TypeError ? '请使用 UTF-8 编码的字幕文件。' : error.message;
      status.classList.add('error');
    } finally { operation = null; if (!signal.aborted) update(); }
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
      get('empty').hidden = true; draft.textContent = item.text; if (item.text?.trim()) parts.push(item.text);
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
    const options = settings.read();
    if (!options) return;
    if (projects.dirty && !await confirmStudio(container, '重新转写将替换当前未保存的文字。', '开始处理')) return;
    if (signal.aborted) return;
    projects.reset(); reset();
    const request = new AbortController();
    operation = request; update();
    status.textContent = '正在上传录音…';
    try {
      await requestTranscript(input, options, request.signal, event);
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
      const text = transcriptText({ rows, timed }, format);
      const blob = new Blob([text], { type: format === 'vtt' ? 'text/vtt;charset=utf-8' : 'text/plain;charset=utf-8' });
      downloadBlob(blob, (filename.replace(/\.[^.]*$/, '') || 'transcript') + '.' + format);
    };
  });
  update();
}
