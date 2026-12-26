import test from 'node:test';
import assert from 'node:assert/strict';
import { crc32 } from 'node:zlib';
import { TranscriptQueue, checkRecording, transcribeRecording, exportTranscripts } from '../public/transcript-queue.js';
import { createArchive } from '../public/studio-archive.js';
import { readTranscriptEvents, transcriptText } from '../public/transcript-core.js';

const recording = name => new File(['sample'], name, { type: 'audio/wav' });
const plain = text => ({ rows: [{ text }], timed: false });
const timed = { rows: [{ start: 1, end: 1.4, speaker: '小林', text: '开场' }], timed: true };
const queueFor = (process, signal = new AbortController().signal) => new TranscriptQueue({ process, signal, update() {} });

test('逐个处理，单项失败不影响后续，重试时不会重复提交成功项', async () => {
  const calls = [];
  let busy = false;
  const queue = queueFor(async (file, settings) => {
    assert.equal(busy, false);
    busy = true;
    calls.push([file.name, settings.local]);
    await Promise.resolve();
    busy = false;
    if (calls.length === 2) throw new Error('录音损坏');
    return plain(file.name);
  });
  const bad = new File([], 'empty.wav');
  assert.match(checkRecording({ size: 512 * 1024 * 1024 + 1 }), /超过/);
  assert.equal(queue.add([recording('甲.wav'), bad, recording('乙.wav'), recording('丙.wav')]).length, 1);
  await Promise.all([queue.run({ local: true }), queue.run({ local: false })]);
  assert.deepEqual(queue.items.map(item => item.state), ['done', 'failed', 'done']);
  assert.equal(queue.items[1].message, '录音损坏');
  queue.retry(queue.items[1]);
  await queue.run({ local: false });
  assert.deepEqual(calls, [['甲.wav', true], ['乙.wav', true], ['丙.wav', true], ['乙.wav', false]]);
});

test('暂停、移除、运行中追加、取消当前和退出后的文件不会越过队列控制', async () => {
  const session = new AbortController();
  const calls = [];
  const queue = queueFor(async file => {
    calls.push(file.name);
    if (calls.length === 1) queue.pause();
    if (calls.length === 2) { queue.add([recording('新文件')]); queue.cancelCurrent(); }
    if (calls.length === 4) session.abort();
    return plain(file.name);
  }, session.signal);
  queue.add(['甲', '乙', '丙', '丁'].map(recording));
  await queue.run({});
  assert.deepEqual(calls, ['甲']);
  queue.remove(queue.items[2]);
  await queue.run({});
  assert.deepEqual(queue.items.map(item => item.state), ['done', 'cancelled', 'done', 'pending']);
  await queue.run({});
  await queue.run({});
  assert.deepEqual(calls, ['甲', '乙', '丁', '新文件']);
  assert.deepEqual(queue.items, []);
});

test('停止能中断正在读取的录音，限流或权限变化暂停余下请求', async () => {
  for (const status of [0, 401, 403, 409, 429, 503]) {
    const queue = queueFor(async (_, __, signal) => {
      if (status) throw Object.assign(new Error('暂时不可用'), { status });
      await new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason));
        queue.stop();
      });
    });
    queue.add(['甲', '乙'].map(recording));
    await queue.run({});
    assert.deepEqual(queue.items.map(item => item.state), [status ? 'failed' : 'cancelled', 'pending']);
  }
});

test('流式转写只收录定稿，时间码沿用本地模型结果，断流不能算成功', async () => {
  const process = async (local, events) => transcribeRecording(recording('test'), { local }, new AbortController().signal,
    () => {}, async (_, __, ___, emit) => readTranscriptEvents(new Response(events.map(e => JSON.stringify(e)).join('\n')), emit));
  const done = { type: 'done' };
  assert.deepEqual(await process(false, [{ type: 'delta', text: '草稿' }, { type: 'part', text: '定稿' }, done]), plain('定稿'));
  assert.deepEqual(await process(true, [{ type: 'cue', ...timed.rows[0] }, done]), timed);
  await assert.rejects(process(false, [{ type: 'part', text: '一半' }]), /中断/);
  assert.throws(() => transcriptText(plain('正文'), 'srt'), /时间码/);
});

test('ZIP 可同时保存中文重名、云端正文和本地字幕，各文件头、目录、校验值及内容一致', async () => {
  const items = [plain('会议'), timed, plain('另一份')].map((result, index) => ({
    state: 'done', result, file: recording(index === 2 ? '../片段.wav' : '片段.wav'),
  }));
  items.push({ state: 'failed' });
  const entries = exportTranscripts(items, ['txt', 'srt', 'vtt']);
  assert.equal(entries.length, 5);
  assert.deepEqual(entries.slice(0, 3).map(entry => entry.name), ['片段.txt', '片段 (2).txt', '片段 (2).srt']);
  assert.match(entries[3].data, /WEBVTT[\s\S]+小林：开场/);
  assert.ok(entries.every(entry => !entry.name.includes('/')));
  const blob = await createArchive(entries);
  const zip = Buffer.from(await blob.arrayBuffer());
  const tail = zip.length - 22;
  assert.equal(zip.readUInt32LE(tail), 0x06054b50);
  assert.equal(zip.readUInt16LE(tail + 10), entries.length);
  let offset = zip.readUInt32LE(tail + 16);
  for (const { name, data } of entries) {
    assert.equal(zip.readUInt32LE(offset), 0x02014b50);
    const local = zip.readUInt32LE(offset + 42);
    assert.equal(zip.readUInt32LE(local), 0x04034b50);
    assert.equal(zip.readUInt16LE(local + 6), 0x800);
    assert.equal(zip.readUInt32LE(local + 14), crc32(data));
    const length = zip.readUInt16LE(offset + 28);
    assert.equal(zip.toString('utf8', offset + 46, offset + 46 + length), name);
    const start = local + 30 + length;
    assert.equal(zip.toString('utf8', start, start + zip.readUInt32LE(local + 18)), data);
    offset += 46 + length;
  }
  assert.equal(offset, tail);
  await assert.rejects(createArchive(entries, AbortSignal.abort()), { name: 'AbortError' });
  assert.throws(() => exportTranscripts([items[0]], ['vtt']), /勾选 TXT/);
});
