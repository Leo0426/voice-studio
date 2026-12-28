import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createOpenAISpeech } from '../backend/openai.mjs';
import { readTranscriptionStream } from '../backend/transcription-stream.mjs';
import { readTranscriptEvents, subtitles } from '../public/transcript-studio.js';
import { testServer } from './session-fixture.mjs';

function pcmWave(bytes) {
  const file = Buffer.alloc(44 + bytes);
  file.write('RIFF'); file.writeUInt32LE(36 + bytes, 4); file.write('WAVEfmt ', 8);
  file.writeUInt32LE(16, 16); file.writeUInt16LE(1, 20); file.writeUInt16LE(1, 22);
  file.writeUInt32LE(16000, 24); file.writeUInt32LE(32000, 28); file.writeUInt16LE(2, 32);
  file.writeUInt16LE(16, 34); file.write('data', 36); file.writeUInt32LE(bytes, 40);
  return file;
}

test('增量 SSE 保留跨数据包的中文，只接受具有最终文本的流', async () => {
  const encoder = new TextEncoder();
  const raw = encoder.encode('data: {"type":"transcript.text.delta","delta":"语音"}\r\n\r\ndata: {"type":"transcript.text.done","text":"语音。","languages":[{"code":"zh"}]}\n\n');
  const chunks = new ReadableStream({ start(out) { for (const byte of raw) out.enqueue(Uint8Array.of(byte)); out.close(); } });
  const deltas = [];
  const result = await readTranscriptionStream(new Response(chunks), delta => deltas.push(delta));
  assert.deepEqual(deltas, ['语音']);
  assert.deepEqual(result, { text: '语音。', languages: ['zh'] });
  await assert.rejects(readTranscriptionStream(new Response('data: {"type":"transcript.text.delta","delta":"半句"}\n\n'), () => {}), /未完成/);
});

test('字幕输出保留声学边界、正确时间格式和说话人', async () => {
  const cues = [{ start: 0.012, end: 3723.45, speaker: '说话人 2', text: 'A < B' }];
  assert.equal(subtitles(cues, 'vtt'), 'WEBVTT\n\n1\n00:00:00.012 --> 01:02:03.450\n说话人 2：A &lt; B\n');
  assert.match(subtitles(cues, 'srt'), /00:00:00,012 --> 01:02:03,450/);
  await assert.rejects(readTranscriptEvents(new Response('{"type":"part","text":"未完"}\n'), () => {}), /尚未完成/);
});

const ffmpeg = ['ffmpeg', '/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg'].some(bin => spawnSync(bin, ['-version'], { stdio: 'ignore' }).status === 0);
test('超过 25 MB 的录音由正常 HTTP 入口分片，逐段增量、语言和完整历史一致', { skip: !ffmpeg }, async t => {
  let calls = 0, bytes = 0;
  const openai = createOpenAISpeech({ key: () => 'sk-test-fixture', fetchImpl: async (url, init) => {
    assert.equal(url, 'https://api.openai.com/v1/audio/transcriptions');
    assert.equal(init.body.get('stream'), 'true');
    assert.equal(init.body.get('model'), 'gpt-transcribe');
    const wav = init.body.get('file');
    assert(wav.size < 25_000_000); bytes += wav.size - 44;
    if (calls) assert.match(init.body.get('prompt'), /第/);
    const text = '第' + (++calls) + '段';
    return new Response('data: ' + JSON.stringify({ type: 'transcript.text.delta', delta: text }) + '\n\ndata: ' +
      JSON.stringify({ type: 'transcript.text.done', text, languages: [{ code: 'zh' }] }) + '\n\n');
  } });
  const { origin, headers } = await testServer(t, { openai });
  const pcmLength = 26_000_000;
  const res = await fetch(origin + '/api/studio/transcript?filename=long.wav', { method: 'POST',
    headers: { ...headers, Origin: origin, 'Content-Type': 'audio/wav' }, body: pcmWave(pcmLength) });
  const events = [];
  await readTranscriptEvents(res, event => events.push(event));
  assert.equal(bytes, pcmLength);
  assert.equal(calls, 3);
  assert.deepEqual(events.filter(x => x.type === 'delta').map(x => x.text), ['第1段', '第2段', '第3段']);
  assert.deepEqual(events.at(-1).languages, ['zh']);
  const download = await fetch(origin + '/api/history/' + events.at(-1).taskId + '/download', { headers });
  assert.equal(await download.text(), '第1段\n第2段\n第3段');
});

test('取消解码会停止子进程、删除暂存录音并记录取消状态', { timeout: 10_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'caption-cancel-fixture-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const marker = join(dir, 'started.json'), decoder = join(dir, 'decoder');
  await writeFile(decoder, `#!/usr/bin/env node
require('node:fs').writeFileSync(${JSON.stringify(marker)}, JSON.stringify({pid: process.pid, raw: process.argv.at(-1)}));
setInterval(() => {}, 1000);
`, { mode: 0o700 });
  const previous = process.env.VOICE_STUDIO_FFMPEG;
  process.env.VOICE_STUDIO_FFMPEG = decoder;
  t.after(() => { if (previous === undefined) delete process.env.VOICE_STUDIO_FFMPEG; else process.env.VOICE_STUDIO_FFMPEG = previous; });
  const { origin, headers } = await testServer(t);
  const controller = new AbortController();
  t.after(() => controller.abort());
  const response = await fetch(origin + '/api/studio/captions', {
    method: 'POST', headers: { ...headers, Origin: origin, 'Content-Type': 'audio/wav' },
    signal: controller.signal, body: pcmWave(32_000),
  });
  assert.equal(response.status, 200);
  let started;
  for (let i = 0; i < 100 && !started; i++) {
    try { started = JSON.parse(await readFile(marker, 'utf8')); } catch { await delay(20); }
  }
  assert(started);
  controller.abort();
  let task;
  for (let i = 0; i < 100 && !task; i++) {
    const history = await (await fetch(origin + '/api/history', { headers })).json();
    task = history.tasks[0];
    if (!task) await delay(20);
  }
  assert.equal(task.status, 'cancelled');
  assert.throws(() => process.kill(started.pid, 0), { code: 'ESRCH' });
  for (let i = 0; i < 100; i++) {
    const exists = await access(dirname(started.raw)).then(() => true, () => false);
    if (!exists) return;
    await delay(20);
  }
  assert.fail('本次转写的临时目录仍然存在');
});

test('本地真实模型可从登录入口生成带人物标签的可导出字幕', { skip: !process.env.VOICE_STUDIO_CAPTION_SAMPLE }, async t => {
  const { origin, headers } = await testServer(t);
  const file = await readFile(process.env.VOICE_STUDIO_CAPTION_SAMPLE);
  const response = await fetch(origin + '/api/studio/captions?speakers=1&language=zh&filename=interview.wav', {
    method: 'POST', headers: { ...headers, Origin: origin, 'Content-Type': 'audio/wav' }, body: file,
  });
  const events = [];
  await readTranscriptEvents(response, event => events.push(event));
  const cues = events.filter(x => x.type === 'cue');
  assert(cues.length > 0 && cues.every(cue => cue.end > cue.start && cue.speaker && cue.text));
  assert.deepEqual(events.at(-1).languages, ['zh']);
  if (process.env.VOICE_STUDIO_EXPECTED_SPEAKERS) {
    assert.equal(new Set(cues.map(cue => cue.speaker)).size, Number(process.env.VOICE_STUDIO_EXPECTED_SPEAKERS));
  }
  assert.match(subtitles(cues, 'srt'), /\d\d:\d\d:\d\d,\d{3} --> /);
  assert.match(subtitles(cues, 'vtt'), /^WEBVTT\n/);
});
