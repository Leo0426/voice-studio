import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { captionLines, dubbingTimeline } from '../public/dubbing-tools.js';
import { dubbingRate, renderWave } from '../public/dubbing-audio.js';
import { readTakes, remember, versionMatches, versionSource } from '../public/dubbing-history.js';
import { subtitles } from '../public/transcript-core.js';
import { testServer } from './session-fixture.mjs';

const signal = new AbortController().signal;
const rows = [
  { start: 1, end: 2, speaker: '张老师', text: '上课了。请坐。' },
  { start: 1.8, end: 3, speaker: '小安', text: '老师好。' },
];
const load = async index => new Float32Array(index ? 12000 : 24000).fill(index ? 0.25 : 0.5);
const sample = (wave, time) => wave.readInt16LE(44 + 2 * Math.round(time * dubbingRate));

test('字幕保留多句、首段空白、重叠与尾部静音，导出字幕取实际采样时长', async () => {
  const lines = captionLines(rows);
  assert.equal(lines.length, 2);
  assert.equal(lines[0].text, rows[0].text);
  assert.equal(captionLines([{ ...rows[0], speaker: '' }])[0].role, '旁白');
  const timeline = dubbingTimeline(lines, [24000, 12000], dubbingRate, true);
  assert.equal(timeline.frames, 72000);
  assert.match(subtitles(timeline.cues, 'srt'), /00:00:01,800 --> 00:00:02,300\n小安：老师好。/);
  const wave = Buffer.from(await (await renderWave(timeline, load, signal)).arrayBuffer());
  assert.deepEqual([0, 0.99, 1, 1.8, 2, 2.3, 2.999].map(t => sample(wave, t)), [0, 0, 16384, 12288, 8192, 0, 0]);
  assert.equal(wave.readUInt32LE(40), 144000);
  assert.equal(wave.length, 144044);
  const long = dubbingTimeline(lines, [24000, 48000], dubbingRate, true);
  assert.equal(long.frames, 91200);
  assert.equal(long.cues[1].end, 3.8);
  assert.throws(() => dubbingTimeline(lines.toReversed(), [24000, 12000], dubbingRate, true));
});

test('角色分轨等长且保留其他人说话时的静音，顺序模式使用句末停顿', async () => {
  const lines = captionLines(rows);
  lines[0].pause = 1500;
  for (const aligned of [true, false]) {
    const timeline = dubbingTimeline(lines, [24000, 12000], dubbingRate, aligned);
    const starts = aligned ? [24000, 43200] : [0, 60000];
    for (const [index, line] of lines.entries()) {
      const blob = await renderWave(timeline, load, signal, line.role);
      const wave = Buffer.from(await blob.arrayBuffer());
      assert.equal(wave.length, 144044);
      const start = starts[index], end = start + (index ? 12000 : 24000);
      assert.ok(wave.subarray(44, 44 + 2 * start).every(n => !n));
      assert.equal(wave.readInt16LE(44 + 2 * start), index ? 8192 : 16384);
      assert.ok(wave.subarray(44 + 2 * end).every(n => !n));
    }
  }
});

test('分段渲染跨过长空白和音频块边界，取消不产生半成品', async () => {
  const timeline = dubbingTimeline(captionLines([{ ...rows[0], start: 21.1, end: 21.3 }]), [300000], dubbingRate, true);
  const samples = new Float32Array(300000).fill(-1);
  const wave = Buffer.from(await (await renderWave(timeline, async () => samples, signal)).arrayBuffer());
  assert.equal(sample(wave, 21.099), 0);
  assert.equal(sample(wave, 21.1), -32768);
  assert.equal(sample(wave, 31.1), -32768);
  assert.equal(wave.readInt16LE(wave.length - 2), -32768);
  await assert.rejects(renderWave(timeline, load, AbortSignal.abort()), { name: 'AbortError' });
  await assert.rejects(renderWave(timeline, load, signal), /时长/);
});

test('录音旧版本保存原稿和实际读法，切换版本去重且不携带音频内容', () => {
  const line = { text: 'AI', instructions: '轻声' };
  const request = { model: 'gpt-audio-1.5', voice: 'marin', text: '人工智能', instructions: '轻声' };
  const source = versionSource(line, request);
  const take = { task: randomUUID(), source, check: { transcript: '人工智能' }, blob: new Blob(['录音']) };
  assert.equal(versionMatches(source, request), true);
  for (const key of ['model', 'voice', 'text', 'instructions']) assert.equal(versionMatches(source, { ...request, [key]: '变更' }), false);
  const saved = remember([], take);
  assert.deepEqual(saved, [{ ...source, task: take.task, transcript: '人工智能' }]);
  assert.deepEqual(remember(saved, undefined, take.task), []);
  const many = Array.from({ length: 10 }, () => ({ ...source, task: randomUUID() }));
  assert.equal(remember(many, take).length, 9);
});

test('打开长项目时限制并行读取，乱序返回和缺失音频不影响台词顺序', async () => {
  const lines = Array.from({ length: 12 }, (_, i) => i === 1 ? {} : { task: String(i) });
  const progress = [];
  let active = 0, peak = 0;
  const first = Promise.withResolvers();
  const takes = await readTakes(lines, signal, (n, total) => progress.push([n, total]), async task => {
    peak = Math.max(peak, ++active);
    if (task === '0') await first.promise;
    if (task === '5') first.resolve();
    active--;
    return task === '8' ? null : { task };
  });
  assert.ok(peak > 1 && peak <= 4);
  assert.deepEqual(progress, Array.from({ length: 12 }, (_, i) => [i, 11]));
  assert.deepEqual(lines.map((_, i) => takes[i]?.task), lines.map((line, i) => i === 8 ? undefined : line.task));
});

test('取消读取或连接失败时，中止其他在途请求，不再推进进度或取下一条', async () => {
  const lines = Array.from({ length: 10 }, (_, i) => ({ task: String(i) }));
  for (const cancel of [true, false]) {
    const controller = new AbortController();
    const started = [], stopped = [], progress = [];
    const work = readTakes(lines, controller.signal, n => progress.push(n), async (task, current) => {
      started.push(task);
      if (task === '0' && !cancel) throw new Error('连接失败');
      return new Promise((resolve, reject) => current.addEventListener('abort', () => {
        stopped.push(task);
        reject(current.reason);
      }));
    });
    if (cancel) controller.abort();
    await assert.rejects(work, cancel ? { name: 'AbortError' } : /连接失败/);
    assert.ok(started.length > 0 && started.length <= 4);
    assert.deepEqual(stopped, started.slice(cancel ? 0 : 1));
    assert.deepEqual(progress, [0]);
  }
});

test('项目保存与还原字幕时间、录音旧版本，拒绝时间倒退、无效任务引用及重复版本', async t => {
  const { origin, headers } = await testServer(t);
  const path = origin + '/api/studio/projects/dubbing';
  const versions = [{ task: randomUUID(), text: '第一稿', instructions: '', spoken: '第一稿', voice: 'a', model: 'qwen' }];
  const lines = captionLines(rows).map(line => ({ ...line, voice: 'a', versions }));
  const content = { version: 1, script: '配音', model: 'qwen', dictionary: '', aligned: true, lines };
  const post = data => fetch(path, { method: 'POST', headers: { ...headers, Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: '访谈', content: data }) });
  const item = await (await post(content)).json();
  assert.deepEqual((await (await fetch(path + '/' + item.id, { headers })).json()).content, content);
  for (const patch of [{ slot: { start: 0, end: 1 } }, { slot: null }, { slot: { start: 1900, end: 1800 } },
    { versions: [...versions, ...versions] }, { versions: [{ ...versions[0], task: '../' }] }, { versions: new Array(10).fill(versions[0]) }]) {
    assert.equal((await post({ ...content, lines: [lines[0], { ...lines[1], ...patch }] })).status, 400);
  }
});
