import { audioTypes, stamp, transcriptionFields, transcriptSettings } from './transcript-core.js';
import { TranscriptQueue, exportTranscripts } from './transcript-queue.js';
import { createArchive, downloadBlob } from './studio-archive.js';
import { confirmStudio } from './studio-projects.js';

const labels = { pending: '待处理', running: '处理中', done: '已完成', failed: '失败', cancelled: '已取消' };
const durationLabel = seconds => seconds < 1 ? Math.max(1, Math.round(seconds * 1000)) + ' 毫秒' : stamp(seconds).split('.')[0];
const button = (text, action) => {
  const el = document.createElement('button');
  el.className = 'text-button';
  el.textContent = text;
  el.onclick = action;
  return el;
};

export function mountBatch(container, ctx) {
  container.innerHTML = `<div class="transcript-grid batch-grid">
    <div class="card">
      <h2>批量转写</h2>
      <label class="batch-drop">点击选择或拖入多个录音
        <small>单个文件最大 512 MiB，最长 4 小时</small>
        <input type="file" data-id="files" accept="${audioTypes}" multiple>
      </label>
      <p class="message error" data-id="rejected" role="alert"></p>
      <fieldset class="transcript-fields">${transcriptionFields}</fieldset>
      <div class="actions">
        <button class="primary" data-id="start">开始处理</button>
        <button class="secondary" data-id="pause" hidden>本条完成后暂停</button>
        <button class="secondary" data-id="stop" hidden>停止</button>
      </div>
      <p class="message">只处理本次开始时的待处理文件。离开工作室会清空队列。原文可从任务历史下载，请先保存字幕和修订稿。</p>
    </div>
    <div class="card batch-work">
      <div class="card-head"><h2>处理队列</h2><button class="text-button" data-id="clear">清空队列</button></div>
      <p data-id="summary" role="status"></p>
      <p class="message" data-id="totals"></p>
      <progress data-id="progress" aria-label="已处理文件数" hidden></progress>
      <ol data-id="list" class="batch-list"></ol>
      <div class="batch-export" data-id="export" hidden>
        <div class="card-head"><h3>保存勾选的结果</h3><button class="text-button" data-id="toggle">取消全选</button></div>
        <div class="actions">
          <label><input type="checkbox" value="txt" checked> TXT</label>
          <label><input type="checkbox" value="srt" checked> SRT</label>
          <label><input type="checkbox" value="vtt"> VTT</label>
          <button class="secondary" data-id="download">下载 ZIP</button>
        </div>
        <p class="message" data-id="formats"></p>
        <div class="actions"><button class="secondary" data-id="save">另存为个人项目</button></div>
        <p class="message">每份新建一个「长录音与字幕」项目，保留修订和时间码，不存原声。跳过本次队列中已保存且未再修改的结果。</p>
      </div>
      <p data-id="status" class="message" role="status"></p>
    </div>
  </div>`;
  const get = id => container.querySelector('[data-id="' + id + '"]');
  const list = get('list'), start = get('start'), picker = get('files'), drop = picker.parentElement;
  const fields = container.querySelector('fieldset');
  const queue = new TranscriptQueue({ signal: ctx.signal, update });
  const settings = transcriptSettings(container, ctx, update, true);
  const views = new Map();
  let exporting = false, measuring = false, saving = false;
  const selectedItems = () => queue.items.filter(job => job.state === 'done' && job.include !== false);
  function totals() {
    const bytes = queue.items.reduce((sum, job) => sum + job.file.size, 0);
    const known = queue.items.filter(job => job.duration > 0);
    const duration = known.reduce((sum, job) => sum + job.duration, 0);
    const time = known.length === queue.items.length ? '总时长 ' : '已读取 ' + known.length + ' 份时长，共 ';
    get('totals').textContent = queue.items.length ? (bytes < 1048576 ? Math.ceil(bytes / 1024) + ' KiB' : (bytes / 1048576).toFixed(1) + ' MiB') +
      (known.length ? ' · ' + time + durationLabel(duration) : '') : '';
  }
  // 仅用本机播放器读元数据，不支持的格式交给 FFmpeg 在实际转写时判断。
  async function measure() {
    if (measuring) return;
    measuring = true;
    try {
      const audio = new Audio();
      audio.preload = 'metadata';
      while (!ctx.signal.aborted) {
        const item = queue.items.find(job => job.duration === undefined);
        if (!item) break;
        const url = URL.createObjectURL(item.file);
        await new Promise(resolve => {
          const finish = () => {
            audio.onloadedmetadata = audio.onerror = null;
            clearTimeout(timer);
            ctx.signal.removeEventListener('abort', finish);
            item.duration = Number.isFinite(audio.duration) ? audio.duration : 0;
            audio.removeAttribute('src'); audio.load(); URL.revokeObjectURL(url);
            resolve();
          };
          const timer = setTimeout(finish, 4000);
          ctx.signal.addEventListener('abort', finish, { once: true });
          audio.onloadedmetadata = audio.onerror = finish;
          audio.src = url;
        });
        if (views.has(item)) { draw(item); totals(); }
      }
    } finally { measuring = false; }
  }
  function say(message, error = false) {
    if (ctx.signal.aborted) return;
    get('status').textContent = message;
    get('status').classList.toggle('error', error);
  }
  async function edit(item) {
    try {
      await ctx.openTranscript(item, (result, project) => {
        item.result = result; item.project = project; item.message = '';
        if (!project) { item.edited = true; item.exported = false; }
        if (views.has(item)) update(item);
      });
    } catch (error) { say(error.message, true); }
  }
  function draw(item) {
    let row = views.get(item);
    if (!row) {
      row = document.createElement('li');
      row.innerHTML = '<div><strong></strong><small></small><p></p></div><div class="batch-row-tools"></div>';
      row.querySelector('strong').textContent = item.file.name;
      views.set(item, row);
      list.append(row);
    }
    const state = row.querySelector('small');
    const size = item.file.size < 1048576 ? Math.ceil(item.file.size / 1024) + ' KiB' : (item.file.size / 1048576).toFixed(2) + ' MiB';
    state.textContent = [labels[item.state], size, item.duration > 0 && durationLabel(item.duration),
      item.state !== 'pending' && (item.local ? '本地' : 'OpenAI'),
      item.result?.timed && item.result.rows.length + ' 段字幕', item.edited && '已校订',
      item.project && '已保存至「' + item.project.title + '」'].filter(Boolean).join(' · ');
    row.inert = saving && item.state === 'done';
    row.querySelector('p').textContent = item.message;
    row.querySelector('p').classList.toggle('error', item.state === 'done' && Boolean(item.message));
    if (row.dataset.state === item.state) {
      if (item.state === 'done') row.querySelector('input').checked = item.include !== false;
      return;
    }
    row.dataset.state = item.state;
    const actions = row.lastElementChild;
    actions.replaceChildren();
    if (item.state === 'running') {
      actions.append(button('取消此项', () => queue.cancelCurrent()));
      return;
    }
    if (item.state === 'done') {
      const select = document.createElement('input');
      select.type = 'checkbox'; select.checked = item.include !== false;
      select.setAttribute('aria-label', '选择 ' + item.file.name);
      select.onchange = () => { item.include = select.checked; update(item); };
      actions.append(select, button('校订', () => edit(item)));
    }
    if (item.state === 'cancelled' || item.state === 'failed') {
      actions.append(button('重新排队', () => { queue.retry(item); say('已排队，点击开始后重试。'); }));
    }
    actions.append(button('移除', async () => {
      if (item.state === 'done' && !await confirmStudio(container, '移除「' + item.file.name + '」的队列结果？未导出的字幕和修订将从队列移除。', '移除')) return;
      queue.remove(item);
    }));
  }
  function update(item) {
    if (ctx.signal.aborted) return;
    if (item) draw(item);
    else {
      for (const [key, row] of views) {
        if (!queue.items.includes(key)) { row.remove(); views.delete(key); }
      }
      queue.items.forEach(draw);
    }
    const counts = {};
    if (!item) totals();
    for (const job of queue.items) {
      counts[job.state] = (counts[job.state] || 0) + 1;
    }
    const size = queue.items.length;
    get('summary').textContent = size ? ['共 ' + size + ' 个文件', ...Object.keys(labels)
      .filter(key => counts[key]).map(key => labels[key] + ' ' + counts[key])].join(' · ') : '添加录音后可逐个处理，完成的文件可单独校订。';
    const progress = get('progress');
    progress.hidden = !size; progress.max = size || 1;
    progress.value = size - (counts.pending || 0) - (counts.running || 0);
    start.hidden = fields.disabled = queue.running;
    start.disabled = !counts.pending || !settings.available();
    start.textContent = counts.pending ? '开始处理 ' + counts.pending + ' 个文件' : '开始处理';
    get('pause').hidden = get('stop').hidden = !queue.running;
    get('pause').textContent = queue.pausing ? '取消暂停' : '本条完成后暂停';
    get('clear').disabled = !size || queue.running || exporting || saving;
    get('export').hidden = !counts.done;
    const selected = Array.from(get('export').querySelectorAll('input:checked'), input => input.value);
    const checked = selectedItems();
    const unsaved = checked.filter(job => !job.project).length;
    get('save').disabled = saving || !unsaved;
    get('save').textContent = unsaved ? '另存为个人项目（' + unsaved + '）' : '另存为个人项目';
    get('toggle').disabled = saving;
    get('toggle').textContent = checked.length === counts.done ? '取消全选' : '全选';
    const timed = checked.filter(job => job.result.timed).length;
    const text = selected.includes('txt') ? checked.length : 0;
    const total = text + timed * selected.filter(format => format !== 'txt').length;
    get('download').disabled = !total || exporting;
    get('formats').textContent = '已选 ' + checked.length + ' 条，共 ' + total + ' 份文件。仅带时间码的结果导出字幕，重名文件自动编号。';
  }
  function add(files) {
    const rejected = queue.add(files);
    void measure();
    get('rejected').textContent = rejected.length ? '未加入 · ' + rejected.join('、') : '';
    say(queue.running ? '新文件已加入下轮待处理列表。' : '');
  }
  picker.onchange = () => { add(picker.files); picker.value = ''; };
  drop.ondragover = event => { event.preventDefault(); drop.classList.add('over'); };
  drop.ondragleave = () => drop.classList.remove('over');
  drop.ondrop = event => { event.preventDefault(); drop.classList.remove('over'); add(event.dataTransfer.files); };
  start.onclick = async () => {
    const options = settings.read();
    if (!options) return;
    say('');
    await queue.run(options);
    if (!ctx.signal.aborted && queue.items.some(job => job.state === 'pending')) say('仍有待处理文件。确认设置后可继续。');
  };
  get('pause').onclick = () => queue.pause();
  get('stop').onclick = () => queue.stop();
  get('clear').onclick = async () => {
    if (!await confirmStudio(container, '清空队列？请先导出字幕和修订稿。个人任务历史仍会保留。', '清空队列')) return;
    queue.items.length = 0; get('rejected').textContent = ''; say(''); update();
  };
  get('export').onchange = () => update();
  get('toggle').onclick = () => {
    const select = queue.items.some(job => job.state === 'done' && job.include === false);
    for (const job of queue.items) if (job.state === 'done') job.include = select;
    update();
  };
  ctx.forgetBatchProject = id => {
    for (const job of queue.items) {
      if (job.project?.id === id) { job.project = undefined; update(job); }
    }
  };
  get('save').onclick = async () => {
    saving = true; update();
    try {
      const { saved, failed } = await ctx.saveTranscripts(queue.items, (item, count, total) => {
        update(item);
        say('正在保存项目 ' + count + ' / ' + total);
      });
      say('已另存 ' + saved + ' 个项目，可在「长录音与字幕」打开。' + (failed ? '另有 ' + failed + ' 份保存失败，请检查对应文件。' : ''), Boolean(failed));
    } catch (error) {
      if (!ctx.signal.aborted) say(error.message, true);
    } finally { saving = false; update(); }
  };
  get('download').onclick = async () => {
    const formats = Array.from(get('export').querySelectorAll('input:checked'), input => input.value);
    try {
      exporting = true; update();
      const selected = selectedItems().map(item => ({ item, result: item.result }));
      const files = exportTranscripts(selected.map(entry => entry.item), formats);
      say('正在打包…');
      const zip = await createArchive(files, ctx.signal);
      downloadBlob(zip, '批量转写.zip');
      for (const { item, result } of selected) {
        if (item.result === result && (result.timed ? formats.some(f => f !== 'txt') : formats.includes('txt'))) item.exported = true;
      }
      say('已打包 ' + files.length + ' 份文件。');
    } catch (error) { say(error.message, true); }
    finally { exporting = false; update(); }
  };
  window.addEventListener('beforeunload', event => {
    const unsaved = queue.items.some(item => !item.project && !item.exported && (item.edited || item.result?.timed));
    if (queue.running || saving || exporting || unsaved) { event.preventDefault(); event.returnValue = true; }
  }, { signal: ctx.signal });
  ctx.signal.addEventListener('abort', () => views.clear(), { once: true });
  update();
}
