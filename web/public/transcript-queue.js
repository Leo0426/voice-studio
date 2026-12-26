import { requestTranscript, stamp, transcriptText } from './transcript-core.js';
import { validateTranscript } from './transcript-editor.js';
import { uniqueNames } from './studio-archive.js';

const maxFileBytes = 512 * 1024 * 1024;

export function checkRecording(file) {
  if (!file.size) return '文件为空';
  if (file.size > maxFileBytes) return '文件超过 512 MiB';
  if (!/^audio\//.test(file.type) && !/\.(wav|wave|mp3|mpga|mp4|m4a|mov|webm|ogg|oga|flac|aac|caf|aiff?|aifc|mkv|opus|mpeg)$/i.test(file.name)) {
    return '不支持此格式';
  }
  return '';
}

export async function transcribeRecording(file, settings, signal, progress, send = requestTranscript) {
  const rows = [];
  await send(file, settings, signal, item => {
    signal.throwIfAborted();
    if (item.type === 'status') progress(item.message);
    if (item.type === 'chunk') progress('转写中 · ' + stamp(item.start).slice(0, 8) + ' / ' + stamp(item.duration).slice(0, 8));
    if (item.type === 'part' && item.text?.trim()) rows.push({ text: item.text });
    if (item.type === 'cue') {
      rows.push({ start: item.start, end: item.end, speaker: item.speaker || '', text: item.text });
      if (rows.length === 1 || rows.length % 10 === 0) progress('已识别 ' + rows.length + ' 段');
    }
  });
  if (!rows.length) throw new Error('没有识别到语音。');
  return { rows, timed: settings.local };
}

// 一次只占一个长录音处理名额。开始时固定本轮的文件和选项，暂停后等待用户再次启动。
export class TranscriptQueue {
  items = [];
  running = false;
  pausing = false;
  #request;
  #process;
  #update;
  #signal;

  constructor({ signal, update, process = transcribeRecording }) {
    this.#signal = signal;
    this.#update = update;
    this.#process = process;
    signal.addEventListener('abort', () => {
      this.stop();
      this.items.length = 0;
    }, { once: true });
  }

  add(files) {
    this.#signal.throwIfAborted();
    const rejected = [];
    for (const file of files) {
      const error = checkRecording(file);
      if (error) rejected.push(file.name + '（' + error + '）');
      else this.items.push({ file, state: 'pending', message: '' });
    }
    this.#update();
    return rejected;
  }

  remove(item) {
    const index = this.items.indexOf(item);
    if (index < 0 || item.state === 'running') return;
    this.items.splice(index, 1);
    this.#update();
  }

  retry(item) {
    if (item.state !== 'failed' && item.state !== 'cancelled') return;
    item.state = 'pending';
    item.message = '';
    this.#update();
  }

  pause() {
    if (!this.running) return;
    this.pausing = !this.pausing;
    this.#update();
  }

  stop() {
    this.pausing = true;
    this.#request?.abort();
  }

  cancelCurrent() {
    this.#request?.abort();
  }

  async run(settings) {
    if (this.running || this.#signal.aborted) return;
    const tasks = this.items.filter(item => item.state === 'pending');
    this.running = true;
    this.pausing = false;
    const options = { ...settings };
    try {
      for (const item of tasks) {
        if (this.pausing || this.#signal.aborted) break;
        if (!this.items.includes(item)) continue;
        const request = new AbortController();
        this.#request = request;
        item.state = 'running';
        item.local = options.local;
        const progress = message => {
          item.message = message;
          if (!this.#signal.aborted) this.#update(item);
        };
        progress('正在上传…');
        try {
          const result = await this.#process(item.file, options, request.signal, progress);
          request.signal.throwIfAborted();
          item.result = result;
          item.state = 'done';
          progress('');
        } catch (error) {
          item.state = request.signal.aborted ? 'cancelled' : 'failed';
          if ([401, 403, 409, 429, 503].includes(error.status)) this.pausing = true;
          progress(request.signal.aborted ? '' : error.message);
        } finally { this.#request = null; }
      }
    } finally {
      this.running = this.pausing = false;
      if (!this.#signal.aborted) this.#update();
    }
  }
}

// 一份结果对应一个新项目。已成功的项目不重复写入，单份格式问题允许修正后再存。
export async function saveTranscriptCopies(items, write, progress, signal) {
  const next = uniqueNames();
  const tasks = items.filter(item => item.state === 'done')
    .map(item => ({ item, title: next(item.file.name) }))
    .filter(({ item }) => item.include !== false && !item.project);
  let saved = 0, failed = 0;
  for (const { item, title } of tasks) {
    signal.throwIfAborted();
    const { rows, timed } = item.result;
    let valid = false;
    try {
      validateTranscript(rows, timed);
      valid = true;
      item.project = await write(item, { version: 1, filename: item.file.name, rows, timed }, title);
      item.message = '';
      saved++;
    } catch (error) {
      signal.throwIfAborted();
      item.message = '保存失败 · ' + error.message;
      failed++;
      if (valid && ![400, 413].includes(error.status)) throw error;
    } finally {
      if (!signal.aborted) progress(item, saved + failed, tasks.length);
    }
  }
  return { saved, failed };
}

export function exportTranscripts(items, formats) {
  const next = uniqueNames(), entries = [];
  for (const item of items) {
    if (item.state !== 'done') continue;
    const stem = next(item.file.name.replace(/\.[^.]*$/, ''));
    for (const format of formats) {
      if (!item.result.timed && format !== 'txt') continue;
      try {
        entries.push({ name: stem + '.' + format, data: transcriptText(item.result, format) });
      } catch (error) { throw new Error('「' + item.file.name + '」' + error.message); }
    }
  }
  if (!entries.length) throw new Error('没有符合所选格式的结果。云端转写请勾选 TXT。');
  return entries;
}
