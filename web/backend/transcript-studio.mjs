import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { constants } from 'node:fs';
import { access, mkdtemp, open, rm, stat } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { taskLabel } from './task-history.mjs';

const rate = 16_000;
const bytesPerSecond = rate * 2;
const maxUpload = 512 * 1024 * 1024;
const maxSeconds = 4 * 60 * 60;
const worker = fileURLToPath(new URL('./caption-worker.py', import.meta.url));
const captionHome = () => process.env.VOICE_STUDIO_CAPTION_HOME || join(homedir(), '.local/share/voice-studio/captions');
const installMessage = '请在服务主机运行 python3 web/backend/setup-captions.py 安装字幕和说话人模型。';
const fail = (status, message) => Object.assign(new Error(message), { status });
let jobs = 0;

async function whichFFmpeg() {
  if (process.env.VOICE_STUDIO_FFMPEG) return process.env.VOICE_STUDIO_FFMPEG;
  for (const path of ['/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg', '/usr/bin/ffmpeg']) {
    try { await access(path, constants.X_OK); return path; } catch {}
  }
  return 'ffmpeg';
}

async function receiveAudio(req, file, signal) {
  if (Number(req.headers['content-length']) > maxUpload) throw fail(413, '文件超过 512 MiB。');
  const out = await open(file, 'wx', 0o600);
  let total = 0;
  try {
    for await (const data of req.iterator({ destroyOnReturn: false })) {
      signal.throwIfAborted();
      total += data.length;
      if (total > maxUpload) { req.resume(); throw fail(413, '文件超过 512 MiB。'); }
      await out.writeFile(data);
    }
  } finally { await out.close(); }
  if (!total) throw fail(400, '音频文件为空。');
}

async function childProcess(binary, args, signal, onLine) {
  signal.throwIfAborted();
  const child = spawn(binary, args, { stdio: ['ignore', onLine ? 'pipe' : 'ignore', 'ignore'] });
  let spawnError;
  const stop = () => child.kill('SIGKILL');
  const closed = new Promise((resolve, reject) => {
    child.once('error', error => { spawnError = error; });
    child.once('close', code => {
      if (signal.aborted) reject(signal.reason);
      else if (spawnError) reject(spawnError);
      else if (code !== 0) reject(new Error('处理音频的进程中止。'));
      else resolve();
    });
  });
  signal.addEventListener('abort', stop, { once: true });
  // 注册拒绝处理后再读 stdout，避免进程启动失败先触发 unhandledRejection。
  const lines = onLine ? (async () => {
    const reader = createInterface({ input: child.stdout, crlfDelay: Infinity });
    try { for await (const line of reader) if (line) await onLine(line); }
    finally { reader.close(); }
  })() : undefined;
  try { await Promise.all([closed, lines]); }
  catch (error) {
    stop();
    await closed.catch(() => {});
    throw error;
  } finally { signal.removeEventListener('abort', stop); }
}

async function decode(input, raw, signal) {
  try {
    await childProcess(await whichFFmpeg(), [
      '-nostdin', '-hide_banner', '-loglevel', 'error', '-xerror', '-protocol_whitelist', 'file',
      '-format_whitelist', 'wav,mp3,mov,matroska,webm,ogg,flac,mpeg,aac,aiff,caf',
      '-i', input, '-map', '0:a:0', '-vn', '-ac', '1', '-ar', String(rate),
      '-t', String(maxSeconds + 1), '-c:a', 'pcm_s16le', '-f', 's16le', raw,
    ], signal);
  } catch (error) {
    signal.throwIfAborted();
    if (error.code === 'ENOENT') throw fail(503, '服务主机需要安装 FFmpeg 才能解码长录音。');
    throw fail(422, '无法解码这段音频，请检查文件和音轨。');
  }
  const { size } = await stat(raw);
  if (!size) throw fail(422, '未找到音轨。');
  if (size > maxSeconds * bytesPerSecond) throw fail(413, '单次录音最长为 4 小时。');
  return size;
}

// 在片段末尾 20 秒找平均振幅最低的 200 毫秒窗口，优先在停顿处切。
export function quietCut(pcm) {
  const window = bytesPerSecond / 5;
  const begin = Math.max(0, pcm.length - 20 * bytesPerSecond);
  let cut = pcm.length, quietest = Infinity;
  for (let offset = begin; offset + window <= pcm.length; offset += window) {
    let energy = 0;
    for (let i = offset; i < offset + window; i += 8) energy += Math.abs(pcm.readInt16LE(i));
    if (energy <= quietest) { quietest = energy; cut = offset + window / 2; }
  }
  return cut;
}

function wave(pcm) {
  const header = Buffer.alloc(44);
  header.write('RIFF'); header.writeUInt32LE(36 + pcm.length, 4); header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24); header.writeUInt32LE(bytesPerSecond, 28); header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34); header.write('data', 36); header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

export async function transcribeChunks(raw, size, options, openai, emit, signal) {
  const input = await open(raw);
  const maxChunk = 5 * 60 * bytesPerSecond;
  const collected = [], languages = new Set();
  let position = 0;
  try {
    while (position < size) {
      signal.throwIfAborted();
      const length = Math.min(maxChunk, size - position);
      const bytes = Buffer.allocUnsafe(length);
      let received = 0;
      while (received < length) {
        const read = await input.read(bytes, received, length - received, position + received);
        if (!read.bytesRead) throw fail(500, '无法读取完整的录音片段。');
        received += read.bytesRead;
      }
      const count = position + length < size ? quietCut(bytes) : length;
      const previous = collected.at(-1) || '';
      const remaining = Math.max(0, 998 - [...options.prompt].length);
      const suffix = remaining ? [...previous].slice(-Math.min(300, remaining)).join('') : '';
      const prompt = [options.prompt, suffix].filter(Boolean).join('\n');
      await emit({ type: 'chunk', start: position / bytesPerSecond, duration: size / bytesPerSecond });
      const result = await openai.transcribe(wave(bytes.subarray(0, count)), 'wav', { ...options, prompt }, signal,
        delta => emit({ type: 'delta', text: delta }));
      position += count;
      if (result.text) collected.push(result.text);
      for (const code of result.languages || []) languages.add(code);
      await emit({ type: 'part', text: result.text, end: position / bytesPerSecond, duration: size / bytesPerSecond });
    }
  } finally { await input.close(); }
  return { text: collected.join('\n'), languages: [...languages] };
}

async function localCaptions(raw, speakers, language, count, emit, signal) {
  const root = captionHome(), python = join(root, 'venv/bin/python'), models = join(root, 'models');
  const files = ['whisper-base/model.bin', ...(speakers ? ['speaker.onnx', 'segmentation.onnx'] : [])];
  try {
    await Promise.all([access(python, constants.X_OK), ...files.map(file => access(join(models, file)))]);
  } catch { throw fail(503, installMessage); }
  const lines = [];
  let languages;
  try {
    await childProcess(python, [worker, raw, models, speakers ? '1' : '0', language, count], signal, async line => {
      const event = JSON.parse(line);
      if (event.type === 'done') { languages = event.languages; return; }
      if (event.type === 'cue') {
        if (!Number.isFinite(event.start) || !Number.isFinite(event.end) || event.start < 0 || event.end <= event.start || !event.text?.trim()) return;
        lines.push((event.speaker ? event.speaker + '：' : '') + event.text);
      }
      await emit(event);
    });
  } catch {
    signal.throwIfAborted();
    throw fail(503, '本地字幕引擎运行失败，请检查内存或重新安装模型。');
  }
  if (!languages) throw fail(502, '字幕引擎未完成。');
  return { text: lines.join('\n'), languages };
}

export async function transcriptRequest({ path, req, res, url, signal, openai, authorize, track }) {
  const local = path === '/api/studio/captions';
  const language = url.searchParams.get('language') || '';
  if (language && !/^[a-z]{2,3}$/.test(language)) throw fail(400, '请输入有效的语言代码。');
  const prompt = url.searchParams.get('prompt') || '';
  if ([...prompt].length > 1000) throw fail(400, '背景提示最长为 1000 字。');
  if (jobs >= 2) throw fail(429, '长录音处理队列已满，请稍后再试。');
  const count = url.searchParams.get('count') || '-1';
  if (count !== '-1' && !/^(?:[1-9]|1[0-9]|20)$/.test(count)) throw fail(400, '人数应为 1 到 20 之间的整数。');
  jobs++;
  let folder;
  try {
    folder = await mkdtemp(join(tmpdir(), 'voice-transcript-'));
    const input = join(folder, 'recording'), raw = join(folder, 'decoded.pcm');
    await receiveAudio(req, input, signal);
    authorize();
    const task = { kind: 'stt', engine: local ? 'whisper' : 'openai', format: 'txt', label: taskLabel(url.searchParams.get('filename'), '录音转写') };
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'X-Accel-Buffering': 'no' });
    const emit = async event => {
      signal.throwIfAborted();
      if (!res.write(JSON.stringify(event) + '\n')) await once(res, 'drain', { signal });
    };
    try {
      const execute = async () => {
        await emit({ type: 'status', message: '正在解码音轨…' });
        const size = await decode(input, raw, signal);
        await rm(input);
        const result = local ? await localCaptions(raw, url.searchParams.get('speakers') === '1', language, count, emit, signal)
          : await transcribeChunks(raw, size, { prompt, languages: language ? [language] : [] }, openai, emit, signal);
        if (!result.text) throw fail(422, '未识别到可转写的人声。');
        return result;
      };
      const outcome = track ? await track(task, execute) : { result: await execute() };
      await emit({ type: 'done', languages: outcome.result.languages, taskId: outcome.id });
    } catch (error) {
      if (!signal.aborted) await emit({ type: 'error', status: error.status || 500, message: error.status ? error.message : '处理录音失败，请重试。' });
    } finally { if (!res.destroyed) res.end(); }
  } finally {
    jobs--;
    if (folder) await rm(folder, { recursive: true, force: true });
  }
}
