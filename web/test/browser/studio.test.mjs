import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { crc32 } from 'node:zlib';
import { chromium, webkit } from 'playwright-core';
import { testServer } from '../session-fixture.mjs';
import { dubbedWave } from '../../public/dubbing-audio.js';

// 不使用真实模型、账号、密钥或录音，保留本机 HTTP、项目存储、解码和下载路径。
const audio = Buffer.from(await dubbedWave([new Int16Array(2400).fill(1234)], 24000).arrayBuffer());
const input = name => ({ name, mimeType: 'audio/wav', buffer: audio });
async function setup(t, browser, tab) {
  const requests = [];
  const { origin, headers } = await testServer(t, {
    speech: {
      config: () => ({ qwen: { available: true, voices: [{ id: 'a', name: '甲' }, { id: 'b', name: '乙' }] } }),
      synthesize(data) { requests.push(data); return audio; },
    },
    openai: { config: () => ({ available: false }) },
  });
  const context = await browser.newContext({ viewport: { width: 1024, height: 800 } });
  t.after(() => context.close());
  const [name, value] = headers.Cookie.split('=');
  await context.addCookies([{ name, value, domain: '127.0.0.1', path: '/api' }]);
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.addInitScript(proof => {
    const key = 'voice-studio.session-proof';
    if (!localStorage.getItem(key)) localStorage.setItem(key, proof);
  }, headers['X-Voice-Proof']);
  await page.goto(origin + '/studio.html#' + tab);
  await page.locator('#' + tab).waitFor();
  const dub = id => page.locator('[data-dub="' + id + '"]');
  const batch = id => page.locator('#batch [data-id="' + id + '"]');
  const action = id => page.locator('section:visible [data-action="' + id + '"]');
  const message = text => page.locator('section:visible .project-panel p').filter({ hasText: text }).waitFor();
  const open = async () => {
    const list = page.locator('section:visible .project-tools select');
    await list.locator('option').nth(1).waitFor({ state: 'attached' });
    await list.selectOption({ index: 1 });
    await action('open').click();
  };
  const download = async button => {
    const [file] = await Promise.all([page.waitForEvent('download'), button.click()]);
    return readFile(await file.path());
  };
  return { origin, headers, page, requests, dub, batch, action, message, open, download };
}

function files(zip) {
  const entries = new Map();
  let offset = 0;
  while (zip.readUInt32LE(offset) === 0x04034b50) {
    const size = zip.readUInt32LE(offset + 18), length = zip.readUInt16LE(offset + 26);
    const name = zip.toString('utf8', offset + 30, offset + 30 + length);
    const start = offset + 30 + length + zip.readUInt16LE(offset + 28);
    const data = zip.subarray(start, start + size);
    assert.equal(zip.readUInt32LE(offset + 14), crc32(data));
    entries.set(name, data);
    offset = start + size;
  }
  assert.equal(zip.readUInt32LE(offset), 0x02014b50);
  assert.equal(entries.size, zip.readUInt16LE(zip.length - 12));
  return entries;
}

for (const engine of [chromium, webkit]) test(engine.name(), async t => {
  const browser = await engine.launch();
  t.after(() => browser.close());

  await t.test('同名录音分开校订、打包和保存，刷新后可恢复项目', async t => {
    const { page, batch, open, message, download } = await setup(t, browser, 'batch');
    const events = [{ type: 'cue', start: 0, end: 0.1, speaker: '主持人', text: '原文' }, { type: 'done' }];
    await page.route('**/api/studio/captions?*', route => route.fulfill({
      contentType: 'application/x-ndjson', body: events.map(event => JSON.stringify(event)).join('\n'),
    }));
    await batch('files').setInputFiles([input('访谈.wav'), input('访谈.wav')]);
    await batch('start').click();
    await batch('summary').filter({ hasText: '已完成 2' }).waitFor();
    await page.locator('.batch-list li').first().getByRole('button', { name: '校订' }).click();
    await page.locator('.edit-row textarea').fill('已校订');
    await page.click('a[href="#batch"]');
    const zip = files(await download(batch('download')));
    assert.equal(zip.get('访谈.txt').toString(), '主持人：已校订');
    assert.match(zip.get('访谈 (2).srt').toString(), /主持人：原文/);
    await batch('save').click();
    await batch('status').filter({ hasText: '已另存 2 个项目' }).waitFor();
    assert.ok(await batch('save').isDisabled());
    await page.reload();
    await batch('summary').filter({ hasText: '添加录音后' }).waitFor();
    await page.click('a[href="#transcript"]');
    await open(); await message('已打开');
    assert.equal(await page.locator('.edit-row textarea').inputValue(), '原文');
    assert.ok(await page.locator('[data-id=player]').isHidden());
    assert.equal(await page.locator('#transcript .project-tools select option').count(), 3);
  });

  await t.test('字幕转配音保留角色，旧版可恢复，整篇和分轨采样位置相同', async t => {
    const { page, requests, dub, action, message, open, download } = await setup(t, browser, 'transcript');
    const vtt = 'WEBVTT\n\n00:01.000 --> 00:01.050\n<v 小陈>开场。\n\n00:01.080 --> 00:02.000\n<v 主持人><i>你好。</i>';
    await page.locator('#transcript [data-id=import]').setInputFiles({
      name: '访谈.vtt', mimeType: 'text/vtt', buffer: Buffer.from(vtt),
    });
    await page.locator('[data-id=dub]').click();
    await dub('aligned').waitFor();
    assert.equal(requests.length, 0);
    const generate = async () => {
      await dub('generate').click();
      await dub('status').filter({ hasText: '均已生成' }).waitFor();
    };
    await generate();
    assert.deepEqual(requests.map(r => r.text), ['开场。', '你好。']);
    assert.match(await dub('summary').innerText(), /超时 1 句 · 重叠 1 句/);
    const first = page.locator('.dub-line').first();
    await first.locator('textarea').fill('新稿。');
    await generate();
    await action('save').click(); await message('已保存');
    await page.reload(); await open(); await message('已打开项目');
    await first.locator('summary').click();
    await first.getByRole('button', { name: '恢复此版' }).click();
    await page.locator('dialog[open] [value=ok]').click();
    await dub('status').filter({ hasText: '已恢复所选版本' }).waitFor();
    assert.equal(await first.locator('textarea').inputValue(), '开场。');
    const wav = await download(dub('export'));
    const tracks = files(await download(dub('stems')));
    assert.equal(wav.length, 44 + 2 * 24000 * 2);
    for (const [name, frame] of [['小陈.wav', 24000], ['主持人.wav', 25920]]) {
      const track = tracks.get(name);
      assert.equal(track.length, wav.length);
      assert.ok(track.subarray(44, 44 + 2 * frame).every(byte => !byte));
      assert.equal(track.readInt16LE(44 + 2 * frame), 1234);
    }
    assert.match((await download(dub('srt'))).toString(), /00:00:01,080 --> 00:00:01,180\n主持人：你好。/);
    assert.equal(requests.length, 3);
  });

  await t.test('跨页定位和校正，取消打开长项目保留编辑中的文稿', async t => {
    const { page, requests, dub, action, message, open } = await setup(t, browser, 'dubbing');
    await dub('script').fill(Array.from({ length: 21 }, (_, i) => '甲：第 ' + (i + 1) + ' 句。').join('\n'));
    await dub('parse').click();
    assert.equal(await page.locator('.dub-line').count(), 20);
    await dub('position').fill('21');
    await dub('position').press('Enter');
    const line = page.locator('.dub-line textarea').first();
    await line.fill('');
    await dub('prev').click();
    await dub('issue').click();
    assert.equal(await line.inputValue(), '');
    await line.fill('末句。');
    await dub('generate').click();
    await dub('status').filter({ hasText: '均已生成' }).waitFor();
    assert.equal(requests[20].text, '末句。');
    await action('save').click(); await message('已保存');
    await dub('script').fill('保留这份草稿。');
    const gate = Promise.withResolvers();
    let calls = 0;
    await page.route('**/api/history/*/download', async route => {
      if (++calls === 1) return route.continue();
      await gate.promise;
      await route.abort().catch(() => {});
    });
    try {
      await open();
      await page.locator('dialog[open] [value=ok]').click();
      await message('正在读取项目录音 1 / 21');
      await action('cancel-open').click();
      await message('已取消打开');
      assert.ok(calls <= 5);
      assert.equal(await dub('script').inputValue(), '保留这份草稿。');
      assert.ok(await dub('script').isEditable());
    } finally { gate.resolve(); }
  });

  await t.test('另一个标签页更换账号时中断批处理，清空原队列', async t => {
    const { origin, headers, page, batch } = await setup(t, browser, 'batch');
    const post = (path, data) => fetch(origin + path, {
      method: 'POST', headers: { ...headers, Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(data),
    });
    const { role } = await (await post('/api/admin/roles', { name: '转写', permissions: ['stt.local'] })).json();
    const user = { username: 'second', password: 'isolated-fixture-password' };
    assert.equal((await post('/api/admin/users', { ...user, roleIds: [role.id] })).status, 200);
    const other = await page.context().newPage();
    await other.goto(origin + '/studio.html#transcript');
    await other.locator('#studio-account').filter({ hasText: 'tester' }).waitFor();
    const gate = Promise.withResolvers();
    let calls = 0;
    await page.route('**/api/studio/captions?*', async route => {
      calls++;
      await gate.promise;
      await route.abort().catch(() => {});
    });
    try {
      await page.setViewportSize({ width: 320, height: 740 });
      await batch('files').setInputFiles([input('甲.wav'), input('乙.wav')]);
      assert.equal(await page.evaluate(() => document.body.scrollWidth), 320);
      const request = page.waitForRequest('**/api/studio/captions?*');
      await batch('start').click();
      await request;
      await batch('summary').filter({ hasText: '处理中 1' }).waitFor();
      const changed = await other.evaluate(async user => {
        const res = await fetch('/api/auth/login', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(user),
        });
        if (res.ok) localStorage.setItem('voice-studio.session-proof', (await res.json()).browserProof);
        return res.status;
      }, user);
      assert.equal(changed, 200);
      await page.locator('#studio-account').filter({ hasText: 'second' }).waitFor();
      await batch('summary').filter({ hasText: '添加录音后' }).waitFor();
      assert.equal(await page.locator('.batch-list li').count(), 0);
      assert.equal(await page.locator('.studio-tools a[href="#dubbing"]:visible').count(), 0);
      assert.equal(calls, 1);
    } finally { gate.resolve(); }
  });
});
