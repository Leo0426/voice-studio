import assert from 'node:assert/strict';
import test from 'node:test';
import { testServer, sessionHeaders } from './session-fixture.mjs';
import { pronunciationDictionary, dubbingTimeline } from '../public/dubbing-tools.js';
import { importSubtitles, mergeCaptions, replaceTranscript, splitCaption, validateTranscript } from '../public/transcript-editor.js';
import { subtitles } from '../public/transcript-studio.js';

const path = '/api/studio/projects/dubbing';
const transcript = '/api/studio/projects/transcript';
const content = { version: 1, script: '甲：AI。', model: 'qwen', dictionary: 'AI=人工智能',
  lines: [{ text: 'AI。', instructions: '', voice: 'A', role: '甲', pause: 500 }] };
const project = { title: '个人配音', content };

async function fixture(t) {
  const { origin, headers } = await testServer(t);
  return (url, body, auth = headers, method = body ? 'POST' : 'GET') => fetch(origin + url, {
    headers: { Origin: origin, 'Content-Type': 'application/json', ...auth }, method, body: JSON.stringify(body),
  });
}

test('个人项目跨会话恢复，列表不含正文，旧版本不能覆盖或删除新稿', async t => {
  const send = await fixture(t);
  assert.equal((await send(path, project, {})).status, 401);
  const item = await (await send(path, project)).json();
  const url = path + '/' + item.id;
  assert.equal(item.revision, 1);
  const login = await sessionHeaders(await send('/api/auth/login', { username: 'tester', password: 'local-fixture-password' }, {}));
  assert.deepEqual(await (await send(path, undefined, login)).json(), { projects: [item] });
  assert.deepEqual(await (await send(url, undefined, login)).json(), { ...item, content });
  assert.deepEqual(await (await send(transcript)).json(), { projects: [] });
  const draft = { ...project, title: '新稿', revision: 1 };
  assert.equal((await (await send(url, draft)).json()).revision, 2);
  assert.equal((await send(url, draft)).status, 409);
  assert.equal((await send(url, { revision: 1 }, login, 'DELETE')).status, 409);
  assert.equal((await (await send(url)).json()).title, '新稿');
  assert.equal((await send(url, { revision: 2 }, login, 'DELETE')).status, 200);
  assert.equal((await send(url)).status, 404);
});

test('本地配音角色只能管理自己的脚本，不能读写其他账号或转写项目', async t => {
  const send = await fixture(t);
  const item = await (await send(path, project)).json();
  const url = path + '/' + item.id;
  const { role } = await (await send('/api/admin/roles', { name: '仅配音', permissions: ['tts.local'] })).json();
  const user = { username: 'local-actor', password: 'local-only-fixture' };
  assert.equal((await send('/api/admin/users', { ...user, roleIds: [role.id] })).status, 200);
  const other = await sessionHeaders(await send('/api/auth/login', user, {}));
  assert.deepEqual(await (await send(path, undefined, other)).json(), { projects: [] });
  assert.equal((await send(url, undefined, other)).status, 404);
  assert.equal((await send(url, { ...project, revision: 1 }, other)).status, 404);
  assert.equal((await send(url, { revision: 1 }, other, 'DELETE')).status, 404);
  assert.equal((await send(path, project, other)).status, 200);
  assert.equal((await send(transcript, undefined, other)).status, 403);
  assert.equal((await send(transcript, project, other)).status, 403);
  assert.deepEqual(await (await send(url)).json(), { ...item, content });
});

test('项目保存拒绝异常停顿、非任务路径、错误时间码和空正文', async t => {
  const send = await fixture(t);
  for (const patch of [{ pause: -1 }, { pause: 0.1 }, { pause: 10001 }, { task: '../other' }]) {
    assert.equal((await send(path, { ...project, content: { ...content, lines: [{ ...content.lines[0], ...patch }] } })).status, 400);
  }
  const data = { version: 1, filename: '会议.mp3', timed: true, rows: [{ text: '内容', speaker: '甲', start: 0, end: 1 }] };
  for (const patch of [{ text: ' ' }, { start: 1 }, { end: 0.0004 }]) {
    assert.equal((await send(transcript, { title: '记录', content: { ...data, rows: [{ ...data.rows[0], ...patch }] } })).status, 400);
  }
  const item = await (await send(transcript, { title: '记录', content: data })).json();
  assert.deepEqual((await (await send(transcript + '/' + item.id)).json()).content, data);
});

test('发音别名按最长原词单次匹配，不递归替换，不改变未命中内容', () => {
  const read = pronunciationDictionary('AI=人工智能\nAI模型=智能模型\n人工智能=智能\n😊=微笑');
  assert.equal(read('AI模型与AI😊'), '智能模型与人工智能微笑');
  assert.equal(read('ai模型'), 'ai模型');
  for (const bad of ['AI=', 'A=B=C', '未定义', '词=读\n词=音']) assert.throws(() => pronunciationDictionary(bad), /词典/);
});

test('配音时间轴按采样数累加，末尾静音不延长字幕，SRT 和 VTT 可再次导入', () => {
  const lines = [{ text: 'AI & <测试>', role: '旁白', pause: 500 }, { text: '好', role: '乙', pause: 100 }];
  const { cues, frames } = dubbingTimeline(lines, [24000, 48000], 24000);
  assert.equal(frames, 86400);
  assert.deepEqual(cues.map(c => [c.start, c.end, c.silence]), [[0, 1, 12000], [1.5, 3.5, 2400]]);
  for (const format of ['srt', 'vtt']) {
    const file = subtitles(cues, format);
    assert.deepEqual(importSubtitles('\uFEFF' + file.replaceAll('\n', '\r\n')), cues.map(({ silence, ...cue }) => cue));
  }
  assert.throws(() => dubbingTimeline(lines, [1, 0], 24000));
  assert.equal(dubbingTimeline([{ ...lines[0], pause: 0 }, lines[1]], [24000, 48000], 24000).cues[1].start, 1);
});

test('VTT 识别说话人、样式和内嵌时间标记，同一时间段内的不同角色分别保留', () => {
  const vtt = [
    'WEBVTT 访谈', 'STYLE\n::cue { color: white; }', 'REGION\nid:介绍', 'NOTE 说明',
    '开场\n00:01.000 --> 00:02.000 align:start\n<v.host 小林 &amp; 同学><b>你</b><00:01.300><i>好</i>！',
    '00:02.000 --> 00:04.500\n<v 李老师><c.green>你好。</c></v>\n<v 主持人><lang zh>请坐。</lang></v>',
    '00:05.000 --> 00:06.000\n&lt;v 原样&gt;字面量 &amp;lt; &gt; &#x41;',
  ].join('\n\n');
  const rows = [
    { start: 1, end: 2, speaker: '小林 & 同学', text: '你好！' },
    { start: 2, end: 4.5, speaker: '李老师', text: '你好。' },
    { start: 2, end: 4.5, speaker: '主持人', text: '请坐。' },
    { start: 5, end: 6, speaker: '', text: '<v 原样>字面量 &lt; > A' },
  ];
  assert.deepEqual(importSubtitles(vtt), rows);
  assert.deepEqual(importSubtitles(vtt.replaceAll('\n', '\r')), rows);
  assert.deepEqual(importSubtitles(subtitles(rows, 'vtt')), rows);
  assert.throws(() => importSubtitles('WEBVTT\n\n00:01.000 --> 00:02.000\n<v 甲><i></i>'), /第 1 段/);
});

test('导入带样式的 SRT 不朗读排版标签，正文中的转义字面量保留', () => {
  const file = '1\n00:00:00,000 --> 00:00:01,000\n<i>助理：</i><font color="white">请看</font><br/>&lt;b&gt; &amp; &lt;/b&gt;';
  assert.deepEqual(importSubtitles(file), [{ start: 0, end: 1, speaker: '助理', text: '请看\n<b> & </b>' }]);
});

test('字幕允许重叠，拒绝时间倒退、毫秒取整后空段和无效字幕', () => {
  const rows = [{ start: 0, end: 1, text: '甲' }, { start: 0.5, end: 2, text: '乙' }];
  validateTranscript(rows, true);
  assert.throws(() => subtitles(rows.toReversed(), 'srt'), /上一段/);
  assert.throws(() => subtitles([{ ...rows[0], end: 0.0004 }], 'vtt'), /毫秒/);
  assert.throws(() => importSubtitles('1\n00:92:00,123 --> 00:93:00,000\n内容'), /时间/);
  assert.throws(() => importSubtitles('无时间码'));
  validateTranscript([{ text: '纯文本' }], false);
});

test('改名只作用于同名说话人，批量替换保留原文可撤销，拆分合并保留边界', () => {
  const rows = [{ text: '你好世界', speaker: '说话人 1', start: 0, end: 1 }, { text: '你好', speaker: '说话人 10', start: 1, end: 2 }];
  const split = splitCaption(rows, 0, 2);
  assert.deepEqual(split.map(row => row.start), [0, 0.5, 1]);
  assert.deepEqual(mergeCaptions(split, 0), rows);
  assert.throws(() => mergeCaptions(rows, 0), /说话人/);
  assert.throws(() => splitCaption(rows, 0, 0), /光标/);
  const result = replaceTranscript(split, 'speaker', '说话人 1', '小陈');
  assert.equal(result.count, 2);
  assert.deepEqual(result.rows.map(row => row.speaker), ['小陈', '小陈', '说话人 10']);
  assert.equal(split[0].speaker, '说话人 1');
  assert.equal(replaceTranscript(rows, 'text', '你好', '$&').rows[0].text, '$&世界');
  assert.throws(() => replaceTranscript(rows, 'text', '你好', ''), /空白/);
});
