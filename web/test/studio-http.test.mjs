import assert from 'node:assert/strict';
import test from 'node:test';
import { createOpenAISpeech } from '../backend/openai.mjs';
import { testServer, sessionHeaders } from './session-fixture.mjs';

function wave() {
  const sample = Buffer.alloc(48);
  sample.write('RIFF'); sample.writeUInt32LE(40, 4); sample.write('WAVEfmt ', 8);
  sample.writeUInt32LE(16, 16); sample.writeUInt16LE(1, 20); sample.writeUInt16LE(1, 22);
  sample.writeUInt32LE(24000, 24); sample.writeUInt32LE(48000, 28);
  sample.writeUInt16LE(2, 32); sample.writeUInt16LE(16, 34);
  sample.write('data', 36); sample.writeUInt32LE(4, 40);
  return sample;
}

function recording(action, fields) {
  const form = new FormData();
  form.set('action', action);
  form.set('file', new Blob([wave()], { type: 'audio/wav' }), 'sample.wav');
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  return form;
}

test('问答、摘要、点评和示范都向音频模型发送原录音，返回对应的成品', async t => {
  const requests = [];
  const openai = createOpenAISpeech({ key: () => 'test-key', fetchImpl: async (url, init) => {
    assert.equal(url, 'https://api.openai.com/v1/chat/completions');
    const body = JSON.parse(init.body);
    requests.push(body);
    assert.equal(body.model, 'gpt-audio-1.5');
    assert.equal(body.store, false);
    assert.deepEqual(body.messages[1].content[1], { type: 'input_audio', input_audio: { data: wave().toString('base64'), format: 'wav' } });
    const message = body.audio ? { audio: { transcript: '示范', data: wave().toString('base64') } } : { content: '分析结果' };
    return Response.json({ choices: [{ finish_reason: 'stop', message }] });
  } });
  const { origin, headers } = await testServer(t, { openai });
  async function post(action, fields) {
    return fetch(origin + '/api/studio/review', { method: 'POST', headers: { ...headers, Origin: origin }, body: recording(action, fields) });
  }
  for (const [action, input] of [['question', { question: '说了什么？', context: '此前提到配音' }], ['summary', {}], ['critique', { script: '请听', question: '停顿呢？' }]]) {
    const response = await post(action, input);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { text: '分析结果' });
    for (const value of Object.values(input)) assert.ok(requests.at(-1).messages[1].content[0].text.includes(value));
  }
  const demo = await post('demo', { script: '请听', output: 'audio', feedback: '稍微慢一点' });
  assert.equal(demo.status, 200);
  assert.deepEqual(await demo.json(), { text: '示范', audio: wave().toString('base64') });
  assert.ok(requests.at(-1).messages[1].content[0].text.includes('稍微慢一点'));
  assert.equal((await post('critique', {})).status, 400);
  assert.equal((await post('question', { question: '' })).status, 400);
  assert.equal((await post('demo', { script: '示范', output: 'text' })).status, 400);
  assert.equal(requests.length, 4);
});

test('工作室服务端按会话和输出方式检查权限，在发起供应商请求前拒绝越权', async t => {
  const issued = [];
  const live = {
    session: async ({ mode }) => { issued.push(mode); return { sdp: 'v=0' }; },
    designVoice: async () => { issued.push('voice'); return { id: 'voice_test' }; },
  };
  const { origin, headers } = await testServer(t, { live, openai: { review: () => { throw new Error('不应调用云服务'); } } });
  const post = (path, body, auth = headers) => fetch(origin + path, {
    method: 'POST', headers: { Origin: origin, ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const role = (await (await post('/api/admin/roles', { name: '听写', permissions: ['stt.openai'] })).json()).role;
  const login = { username: 'listener', password: 'listener-test-password' };
  assert.equal((await post('/api/admin/users', { ...login, roleIds: [role.id] })).status, 200);
  const limited = await sessionHeaders(await post('/api/auth/login', login, {}));
  const path = '/api/studio/live/session';
  assert.equal((await post(path, { mode: 'captions' }, {})).status, 401);
  assert.equal((await post(path, { mode: 'captions' }, limited)).status, 200);
  for (const mode of ['translation', 'rehearsal']) assert.equal((await post(path, { mode }, limited)).status, 403);
  assert.equal((await post('/api/studio/live/voices', { name: '角色' }, limited)).status, 403);
  const speech = await fetch(origin + '/api/studio/review', { method: 'POST', headers: { Origin: origin, ...limited },
    body: recording('question', { question: '说了什么？', output: 'audio' }) });
  assert.equal(speech.status, 403);
  assert.deepEqual(issued, ['captions']);
});

test('异常或不完整的云端音频不会被当作可播放的示范', async () => {
  const client = createOpenAISpeech({ key: () => 'test-key', fetchImpl: async () => Response.json({
    choices: [{ finish_reason: 'stop', message: { audio: { data: Buffer.from('invalid').toString('base64') } } }],
  }) });
  await assert.rejects(client.review(wave(), 'wav', { action: 'demo', output: 'audio', script: '朗读' }), { status: 502 });
});

test('模拟文字建声后从个人配置读取，重新登录可用，其他账号不可见', async t => {
  const saved = { id: 'voice_role_42', name: '主持人', prompt: '成年、中低音、平稳' };
  const { origin, headers } = await testServer(t, {
    live: { designVoice: async () => saved }, openai: { config: async () => ({ available: true }) },
    speech: { config: async () => ({}) },
  });
  const post = (path, body, auth = headers) => fetch(origin + path, { method: 'POST',
    headers: { Origin: origin, ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const voices = async auth => (await (await fetch(origin + '/api/config', { headers: auth })).json()).openai.designedVoices ?? [];
  assert.equal((await post('/api/studio/live/voices', saved)).status, 200);
  const owner = await sessionHeaders(await post('/api/auth/login', { username: 'tester', password: 'local-fixture-password' }, {}));
  assert.deepEqual(await voices(owner), [saved]);
  const login = { username: 'other-member', password: 'workspace-member' };
  assert.equal((await post('/api/admin/users', login)).status, 200);
  const member = await sessionHeaders(await post('/api/auth/login', login, {}));
  assert.deepEqual(await voices(member), []);
});
