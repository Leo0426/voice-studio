import assert from 'node:assert/strict';
import test from 'node:test';
import { compareDubbingText, dubbedWave, dubbingFindings, splitDubbingScript } from '../public/dubbing.js';
import { normalizeWave } from '../backend/wave.mjs';

test('中文稿按句拆分，角色和行内指导延续到无标记的下一行', () => {
  assert.deepEqual(splitDubbingScript('雨停了。\r\n小林（轻声）：出发吧！可以吗？\n路不远。\n小陈：好。'), [
    { role: '旁白', instructions: '', text: '雨停了。' },
    { role: '小林', instructions: '轻声', text: '出发吧！' },
    { role: '小林', instructions: '轻声', text: '可以吗？' },
    { role: '小林', instructions: '轻声', text: '路不远。' },
    { role: '小陈', instructions: '', text: '好。' },
  ]);
});

test('超长台词遵守模型 Unicode 字数约束，保留所有发音内容', () => {
  const text = '😊中文，'.repeat(600);
  const output = splitDubbingScript('Alice: ' + text, 7);
  assert.ok(output.every(line => line.role === 'Alice' && Array.from(line.text).length <= 7));
  assert.equal(output.map(line => line.text).join(''), text);
  for (const input of ['https://example.org', '10:30 见。']) {
    const rows = splitDubbingScript(input);
    assert.equal(rows[0].role, '旁白');
    assert.equal(rows.map(line => line.text).join(''), input);
  }
});

test('转写差异忽略空白、标点、大小写和全角，能分别定位漏读与多读', () => {
  assert.equal(compareDubbingText('早上好，ＡＢＣ！', '早 上好 abc。').different, false);
  let diff = compareDubbingText('今天去上海看演出。', '今天去海看场演出。');
  assert.equal(diff.different, true);
  assert.deepEqual(diff.left.filter(t => t.changed), [{ text: '上', changed: true }]);
  assert.deepEqual(diff.right.filter(t => t.changed), [{ text: '场', changed: true }]);
  diff = compareDubbingText('前' + '女'.repeat(2000) + '后', '前' + '南'.repeat(2000) + '后');
  assert.equal(diff.left[1].text.length, 2000);
  assert.equal(diff.left[0].changed || diff.left.at(-1).changed, false);
});

test('多段合成的 WAV 帧数、顺序、采样率与 RIFF 长度匹配', async () => {
  const first = new Uint8Array([1, 0, 2, 0]), second = new DataView(Uint8Array.of(3, 0).buffer);
  const wave = dubbedWave([first, second], 24000);
  const bytes = Buffer.from(await wave.arrayBuffer());
  assert.equal(wave.type, 'audio/wav');
  assert.deepEqual(normalizeWave(bytes), bytes);
  assert.equal(bytes.readUInt32LE(24), 24000);
  assert.equal(bytes.readUInt32LE(40), 6);
  assert.deepEqual([...bytes.subarray(44)], [1, 0, 2, 0, 3, 0]);
  assert.throws(() => dubbedWave([], 24000), /WAV/);
});

test('将疑似漏读、重复和数字变化分类，等价数字写法不会标成数值变化', () => {
  const labels = (a, b) => dubbingFindings(a, b, compareDubbingText(a, b));
  assert.ok(labels('去上海看看。', '去上海。').includes('疑似漏读'));
  assert.ok(labels('我喜欢这个。', '我我喜欢这个。').includes('疑似重复'));
  assert.ok(labels('总数为 1500 人。', '总数为 150 人。').includes('疑似数字不一致'));
  assert.ok(labels('原价3.5元', '原价35元').includes('疑似数字不一致'));
  assert.ok(labels('低至-5度', '低至5度').includes('疑似数字不一致'));
  assert.ok(labels('优惠5%', '优惠5').includes('疑似数字不一致'));
  assert.ok(!labels('总数为 1,500 人。', '总数为一千五百人。').includes('疑似数字不一致'));
});

test('真实转写的繁简字、中文数字只在影响台词时提示，差异保留原写法', () => {
  for (const [script, actual] of [
    ['今天有12位来宾。', '今天有十二位来宾。'],
    ['谢谢大家。', '謝謝大家。'],
    ['來賓共有十二位。', '来宾共有12位。'],
    ['这款售价 3.5 元。', '這款售價三點五元。'],
  ]) {
    const diff = compareDubbingText(script, actual);
    assert.equal(diff.different, false, script);
    assert.deepEqual(dubbingFindings(script, actual, diff), []);
  }
  const script = '買2盒茶，謝謝。', actual = '买三盒茶，谢谢。';
  const diff = compareDubbingText(script, actual);
  assert.deepEqual(diff.left.filter(t => t.changed).map(t => t.text), ['2']);
  assert.deepEqual(diff.right.filter(t => t.changed).map(t => t.text), ['三']);
  assert.deepEqual(dubbingFindings(script, actual, diff), ['疑似数字不一致']);
});
