import test from 'node:test';
import assert from 'node:assert/strict';
import { createLiveStudio } from '../backend/live-studio.mjs';
import { captionRows, liveToolRunner, transcriptDownload } from '../public/live-studio.js';

const sdp = 'v=0\r\ns=offer\r\n';
const answer = 'v=0\r\ns=answer\r\n';
function service() {
  const calls = [];
  const fetchImpl = async (address, options) => {
    const path = new URL(address).pathname.slice(4);
    const body = options.headers['Content-Type'] === 'application/json' ? JSON.parse(options.body) : options.body;
    calls.push({ path, key: options.headers.Authorization, body });
    if (path.endsWith('/client_secrets')) return Response.json({ value: 'temporary', session: { private: true } });
    if (path.endsWith('/calls')) return new Response(answer);
    if (path === 'live/sessions') return Response.json({ transport: { sdp: answer }, session: { private: true } });
    if (path === 'audio/voices') return Response.json({ id: 'voice_test' });
    throw new Error('unexpected endpoint');
  };
  return { ...createLiveStudio({ key: () => 'project', fetchImpl }), calls };
}

test('caption credentials configure a transcription-only session and never leave the server', async () => {
  const api = service();
  assert.deepEqual(await api.session({ mode: 'captions', sdp }), { sdp: answer });
  assert.deepEqual(api.calls.map(call => [call.path, call.key]), [
    ['realtime/client_secrets', 'Bearer project'], ['realtime/calls', 'Bearer temporary'],
  ]);
  assert.equal(api.calls[0].body.session.type, 'transcription');
  assert.deepEqual(api.calls[0].body.session.audio.input, {
    transcription: { model: 'gpt-live-transcribe' }, turn_detection: null,
  });
  assert.equal(api.calls[1].body, sdp);
});

test('caption latency, multilingual hints and deduplicated keywords reach the transcription model', async () => {
  const api = service();
  await api.session({ mode: 'captions', sdp, delay: 'minimal', languages: ['zh', 'en'], keywords: ['Voice Studio', 'Voice Studio'] });
  assert.deepEqual(api.calls[0].body.session.audio.input.transcription, {
    model: 'gpt-live-transcribe', delay: 'minimal', languages: ['zh', 'en'], keywords: ['Voice Studio'],
  });
  for (const extra of [{ delay: 'zero' }, { keywords: ['<name>'] }, { languages: ['long-language-name'] }]) {
    await assert.rejects(api.session({ mode: 'captions', sdp, ...extra }), { status: 400 });
  }
  assert.equal(api.calls.length, 2);
});

test('translation session uses the dedicated call endpoint and enables bilingual captions', async () => {
  const api = service();
  assert.deepEqual(await api.session({ mode: 'translation', language: 'zh', sdp }), { sdp: answer });
  assert.deepEqual(api.calls.map(call => call.path), ['realtime/translations/client_secrets', 'realtime/translations/calls']);
  assert.deepEqual(api.calls[0].body.session.audio, {
    input: { transcription: { model: 'gpt-realtime-whisper' } }, output: { language: 'zh' },
  });
});

test('rehearsal configures the designed voice, current scene, and sequential dubbing tools', async () => {
  const api = service();
  assert.deepEqual(await api.session({ mode: 'rehearsal', scene: '演主持人', voice: 'voice_test', sdp }), { sdp: answer });
  const [{ path, body, key }] = api.calls;
  assert.equal(key, 'Bearer project');
  assert.equal(path, 'live/sessions');
  assert.deepEqual(body.transport, { type: 'webrtc', sdp });
  assert.equal(body.session.model, 'gpt-live-1.1');
  assert.match(body.session.instructions, /演主持人/);
  assert.deepEqual(body.session.audio.output.voice, { id: 'voice_test' });
  assert.deepEqual(body.session.delegation.responses.tools.map(t => t.name), ['redub_line', 'play_line']);
  assert.equal(body.session.delegation.responses.parallel_tool_calls, false);
  assert.ok(!body.session.client.data_channel.allowed_client_events.includes('session.update'));
});

test('prompt-designed voices and all session inputs are validated before upstream work', async () => {
  const api = service();
  for (const options of [{ mode: 'wrong', sdp }, { mode: 'translation', language: 'xxx', sdp }, { mode: 'captions', sdp: 'invalid' },
    { mode: 'rehearsal', voice: 'unexpected', sdp }, { mode: 'rehearsal', sdp, scene: 'x'.repeat(1501) }]) {
    await assert.rejects(api.session(options), { status: 400 });
  }
  await assert.rejects(api.designVoice({ name: 'N', prompt: ' ' }), { status: 400 });
  assert.equal(api.calls.length, 0);
  assert.deepEqual(await api.designVoice({ name: '主持', prompt: '舒缓' }), { id: 'voice_test', name: '主持', prompt: '舒缓' });
  assert.deepEqual(api.calls[0].body, { type: 'prompt', name: '主持', prompt: '舒缓', model: 'auto' });
});

test('live session errors do not expose upstream credentials or raw errors', async () => {
  const api = createLiveStudio({ key: () => 'project', fetchImpl: async () => new Response('private-error', { status: 401 }) });
  await assert.rejects(api.session({ mode: 'captions', sdp }), e => e.status === 502 && !e.message.includes('private-error'));
  const wrong = createLiveStudio({ key: () => 'project', fetchImpl: async () => Response.json({ value: null }) });
  await assert.rejects(wrong.session({ mode: 'captions', sdp }), { status: 502 });
});

test('caption deltas reconcile with final text and the microphone commit chain', () => {
  const rows = captionRows();
  rows.update({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'c', delta: '三' });
  for (const [id, previous] of [['a', null], ['b', 'a'], ['c', 'b']]) {
    rows.update({ type: 'input_audio_buffer.committed', item_id: id, previous_item_id: previous });
  }
  for (const [id, text] of [['c', '第三句'], ['b', '第二句'], ['a', '第一句']]) {
    rows.update({ type: 'conversation.item.input_audio_transcription.completed', item_id: id, transcript: text });
  }
  rows.update({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'b', delta: '迟到' });
  assert.equal(rows.value(), '第一句\n第二句\n第三句');
});

test('Live tools execute a completed call once and resume with its actual result', async () => {
  const calls = [], events = [];
  const run = liveToolRunner({ redubLine: async args => calls.push(args), playLine: async () => { throw new Error('尚未生成'); } },
    new AbortController().signal, event => events.push(event));
  const envelope = (id, name, args) => ({ type: 'response.event', event: { type: 'response.output_item.done',
    item: { type: 'function_call', call_id: id, name, arguments: JSON.stringify(args) } } });
  const redub = envelope('first', 'redub_line', { line: 2, instructions: '慢一点' });
  await run(redub); await run(redub);
  await run(envelope('second', 'play_line', { line: 1 }));
  assert.equal(calls.length, 1); assert.equal(calls[0].line, 2);
  assert.deepEqual(events.map(e => e.type), ['response.item.create', 'response.create', 'response.item.create', 'response.create']);
  assert.deepEqual(JSON.parse(events[0].item.output), { ok: true, line: 2 });
  assert.deepEqual(JSON.parse(events[2].item.output), { ok: false, error: '尚未生成' });
});

test('editable transcript download uses corrected text and preserves speaker or language columns', () => {
  assert.equal(transcriptDownload('captions', '第一句。\n更正后的第二句。', ''), '第一句。\n更正后的第二句。\n');
  assert.equal(transcriptDownload('translation', 'Good morning.', '早上好。'), '原文\nGood morning.\n\n译文\n早上好。\n');
  assert.equal(transcriptDownload('rehearsal', '开始。', '准备好了。'), '我的台词\n开始。\n\n对练搭档\n准备好了。\n');
});
