import { protectedFetch } from './session.js';
import { simplifiedVariant } from './dubbing-variants.js';

const lengthOf = text => Array.from(text).length;

export function splitDubbingScript(script, limit = 800) {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('朗读模型未提供有效的字数上限。');
  const segmenter = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter(undefined, { granularity: 'sentence' }) : null;
  const lines = [];
  let role = '旁白', instructions = '';
  for (const raw of script.split(/\r\n?|\n/u)) {
    const line = raw.trim();
    if (!line) continue;
    const marker = /^([^：:，,。；;！!？?.（）()]{1,16}?)(?:[（(]([^（）()]*)[）)])?\s*[：:](.*)$/u.exec(line);
    let speech = line;
    if (marker && !/^\/\//u.test(marker[3]) && !/^\d+$/u.test(marker[1].trim())) {
      role = marker[1].trim() || '旁白';
      instructions = marker[2]?.trim() || '';
      speech = marker[3].trim();
    }
    if (!speech) continue;
    const sentences = segmenter ? Array.from(segmenter.segment(speech), item => item.segment) : speech.match(/[^。！？.!?]+[。！？.!?]*|[。！？.!?]+/gu);
    for (const sentence of sentences || []) {
      const chars = Array.from(sentence.trim());
      for (let start = 0; start < chars.length;) {
        let end = Math.min(start + limit, chars.length);
        if (end < chars.length) {
          for (let cut = end; cut > start + Math.floor(limit / 2); cut--) {
            if (/[\s，,、；;：:]/u.test(chars[cut - 1])) { end = cut; break; }
          }
        }
        const text = chars.slice(start, end).join('').trim();
        if (text) lines.push({ role, instructions, text });
        start = end;
      }
    }
  }
  return lines;
}

const numericPattern = /[+-]?\d+(?:,\d{3})*(?:\.\d+)?[%‰]?|[零〇一二两三四五六七八九十百千万亿]+(?:点[零〇一二两三四五六七八九]+)?/gu;
const japaneseOrKorean = /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
function comparisonTokens(value, foldHan) {
  const raw = Array.from(value.normalize('NFKC').replaceAll('−', '-').toLowerCase());
  const canonical = raw.map(c => foldHan ? simplifiedVariant(c) : c);
  const normalized = canonical.join('');
  const tokens = [];
  let index = 0, offset = 0;
  function appendBefore(end) {
    while (index < raw.length && offset < end) {
      const text = raw[index], key = canonical[index];
      if (!/[\p{P}\p{Z}\s]/u.test(key)) tokens.push({ text, key });
      index++; offset += key.length;
    }
  }
  for (const match of normalized.matchAll(numericPattern)) {
    appendBefore(match.index);
    const end = index + Array.from(match[0]).length;
    tokens.push({ text: raw.slice(index, end).join(''), key: '#' + numericSpelling(match[0]) });
    index = end; offset += match[0].length;
  }
  appendBefore(normalized.length);
  return tokens;
}

// 按实际字词对齐，繁简、大小写、标点和相同数字的不同写法不影响结果。
export function compareDubbingText(script, transcript) {
  const foldHan = !japaneseOrKorean.test(script + transcript);
  const a = comparisonTokens(script, foldHan), b = comparisonTokens(transcript, foldHan);
  const piece = (tokens, start, end) => tokens.slice(start, end).map(t => t.text).join('');
  let start = 0, endA = a.length, endB = b.length;
  while (start < endA && start < endB && a[start].key === b[start].key) start++;
  while (endA > start && endB > start && a[endA - 1].key === b[endB - 1].key) { endA--; endB--; }
  const left = [], right = [];
  function add(list, value, changed = false) {
    if (!value) return;
    if (list.at(-1)?.changed === changed) list.at(-1).text += value;
    else list.push({ text: value, changed });
  }
  add(left, piece(a, 0, start)); add(right, piece(b, 0, start));
  const height = endA - start + 1, width = endB - start + 1;
  if (height * width > 2_000_000) {
    add(left, piece(a, start, endA), true);
    add(right, piece(b, start, endB), true);
  } else {
    const table = new Uint32Array(height * width);
    for (let i = height - 2; i >= 0; i--) {
      for (let j = width - 2; j >= 0; j--) {
        const k = i * width + j;
        table[k] = a[start + i].key === b[start + j].key ? table[k + width + 1] + 1 : Math.max(table[k + width], table[k + 1]);
      }
    }
    let i = 0, j = 0;
    while (i < height - 1 || j < width - 1) {
      if (i < height - 1 && j < width - 1 && a[start + i].key === b[start + j].key) {
        add(left, a[start + i++].text); add(right, b[start + j++].text);
      } else if (i < height - 1 && (j === width - 1 || table[(i + 1) * width + j] >= table[i * width + j + 1])) {
        add(left, a[start + i++].text, true);
      } else {
        add(right, b[start + j++].text, true);
      }
    }
  }
  add(left, piece(a, endA)); add(right, piece(b, endB));
  return { different: endA !== start || endB !== start, left, right };
}

// 将常见中文整数和小数统一为数字串，减少字幕书写习惯导致的数字误报。
function numericSpelling(number) {
  const digits = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
  const units = { 十: 10, 百: 100, 千: 1000, 万: 10000, 亿: 100000000 };
  if (/\d/u.test(number)) return number.replaceAll(',', '');
  const [integer, fraction] = number.split('点');
  const decimals = fraction ? '.' + Array.from(fraction, c => digits[c]).join('') : '';
  if (!/[十百千万亿]/u.test(integer)) return Array.from(integer, c => digits[c]).join('') + decimals;
  let total = 0, group = 0, digit = 0;
  for (const c of integer) {
    const unit = units[c];
    if (!unit) digit = digits[c];
    else if (unit < 10000) { group += (digit || 1) * unit; digit = 0; }
    else if (unit === 10000) { total += (group + digit) * unit; group = digit = 0; }
    else { total = (total + group + digit) * unit; group = digit = 0; }
  }
  return String(total + group + digit) + decimals;
}

function numberStrings(text) {
  const normalized = Array.from(text.normalize('NFKC').replaceAll('−', '-'), simplifiedVariant).join('');
  return Array.from(normalized.matchAll(numericPattern), match => numericSpelling(match[0]));
}

export function dubbingFindings(script, transcript, diff) {
  if (!diff.different) return [];
  const labels = [];
  if (JSON.stringify(numberStrings(script)) !== JSON.stringify(numberStrings(transcript))) labels.push('疑似数字不一致');
  const removed = diff.left.filter(t => t.changed).reduce((sum, t) => sum + lengthOf(t.text), 0);
  const added = diff.right.filter(t => t.changed).reduce((sum, t) => sum + lengthOf(t.text), 0);
  if (removed > added) labels.push('疑似漏读');
  const repeats = diff.right.some((token, i, tokens) => token.changed &&
    (tokens[i - 1]?.text.endsWith(token.text) || tokens[i + 1]?.text.startsWith(token.text)));
  if (repeats) labels.push('疑似重复');
  else if (added > removed) labels.push('疑似多读');
  return labels.length ? labels : ['疑似字词差异'];
}

export function dubbedWave(chunks, sampleRate) {
  const size = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  if (!size || size % 2 || size > 0xffffffff - 36) throw new Error('音频长度超出 WAV 文件范围。');
  const header = new DataView(new ArrayBuffer(44));
  function tag(at, text) { Array.from(text).forEach((c, i) => header.setUint8(at + i, c.charCodeAt(0))); }
  tag(0, 'RIFF'); header.setUint32(4, size + 36, true); tag(8, 'WAVE');
  tag(12, 'fmt '); header.setUint32(16, 16, true); header.setUint16(20, 1, true);
  header.setUint16(22, 1, true); header.setUint32(24, sampleRate, true); header.setUint32(28, sampleRate * 2, true);
  header.setUint16(32, 2, true); header.setUint16(34, 16, true); tag(36, 'data'); header.setUint32(40, size, true);
  return new Blob([header, ...chunks], { type: 'audio/wav' });
}

async function assemble(lines, signal) {
  const rate = 24000;
  const decoder = new OfflineAudioContext(1, 1, rate);
  const chunks = [];
  for (const line of lines) {
    signal.throwIfAborted();
    const buffer = await decoder.decodeAudioData(await line.take.blob.arrayBuffer());
    const channels = Array.from({ length: buffer.numberOfChannels }, (_, index) => buffer.getChannelData(index));
    const pcm = new DataView(new ArrayBuffer(buffer.length * 2));
    for (let i = 0; i < buffer.length; i++) {
      let sample = 0;
      for (const channel of channels) sample += channel[i];
      sample = Math.max(-1, Math.min(1, sample / channels.length));
      pcm.setInt16(i * 2, Math.round(sample * (sample < 0 ? 32768 : 32767)), true);
    }
    chunks.push(pcm);
  }
  signal.throwIfAborted();
  return dubbedWave(chunks, rate);
}

async function post(path, options) {
  const response = await protectedFetch('/api/openai/' + path, { ...options, method: 'POST' });
  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw new Error(error.error || '语音请求失败，请重试。');
  }
  return response;
}

function element(tag, className, content) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (content != null) el.textContent = content;
  return el;
}

export function mountDubbing(container, ctx) {
  const catalog = ctx.config.openai;
  container.innerHTML = `
    <div class="dub-work">
      <div class="dub-head"><h2>多角色配音</h2><p>每行用「角色名：台词」分配音色，也可以直接粘贴文章。</p></div>
      <label>配音稿<textarea data-dub="script" rows="5" placeholder="旁白：雨刚停。&#10;小林（轻声）：我们走吧。"></textarea></label>
      <div class="dub-toolbar"><label>朗读模型<select data-dub="model"></select></label><button class="secondary" data-dub="parse" type="button">拆分台词</button></div>
      <div class="dub-voices" data-dub="roles"></div>
      <label class="dub-auto" data-dub="auto-label" hidden><input type="checkbox" data-dub="auto">生成后逐句校对（每句另调用一次云端转写）</label>
      <div class="dub-toolbar" data-dub="actions" hidden>
        <button class="primary" type="button" data-dub="generate">生成待配台词</button>
        <button class="secondary" type="button" data-dub="verify">校对待核台词</button>
        <button class="secondary" type="button" data-dub="export">导出整篇 WAV</button>
        <button class="secondary" type="button" data-dub="cancel" hidden>停止</button>
      </div>
      <div class="dub-toolbar" data-dub="audition" hidden>
        <label>连续试听范围<select data-dub="filter"></select></label>
        <button class="secondary" type="button" data-dub="listen">连续试听</button>
        <audio data-dub="playlist" controls hidden></audio>
      </div>
      <p data-dub="summary"></p><p data-dub="status" role="status" aria-live="polite"></p>
      <ol data-dub="lines" class="dub-lines"></ol>
    </div>`;
  const get = name => container.querySelector('[data-dub="' + name + '"]');
  const script = get('script'), model = get('model'), list = get('lines'), roleList = get('roles');
  const actions = get('actions'), parse = get('parse'), generate = get('generate'), verify = get('verify');
  const autoCheck = get('auto'), autoLabel = get('auto-label');
  const audition = get('audition'), filter = get('filter'), listen = get('listen'), playlist = get('playlist');
  const save = get('export'), cancel = get('cancel'), status = get('status'), summary = get('summary');
  const models = catalog.models || [], voices = catalog.voices || [];
  for (const option of models) model.add(new Option(option.name, option.id));
  const canSpeak = catalog.available && ctx.can('tts.openai'), canVerify = catalog.available && ctx.can('stt.openai');
  autoCheck.checked = canVerify;
  const bindings = new Map(), views = new Map();
  let lines = [], nextId = 0, active, imported = '', playing, queue = [], disposed = false;
  const limit = () => models.find(item => item.id === model.value)?.maxTextLength || 800;
  const dirtyScript = () => imported !== script.value;
  const draft = line => ({ text: line.text.trim(), instructions: line.instructions.trim(), voice: bindings.get(line.role), model: model.value, format: 'wav' });
  function isCurrent(line) { return line.take?.signature === JSON.stringify(draft(line)); }
  function valid(line) { return Boolean(line.text.trim()) && lengthOf(line.text.trim()) <= limit() && lengthOf(line.instructions.trim()) <= 1000; }
  function say(message, error = false) { status.textContent = message; status.classList.toggle('dub-error', error); }
  function saveScript() {
    imported = lines.map(line => line.role + (line.instructions ? '（' + line.instructions + '）' : '') + '：' + line.text).join('\n');
    script.value = imported;
  }
  function pause() { playing?.pause(); playing = undefined; }
  function stopPlaylist() {
    queue = []; playlist.pause(); playlist.removeAttribute('src'); playlist.load(); playlist.hidden = true;
  }
  async function nextInPlaylist() {
    if (!queue.length) { stopPlaylist(); return; }
    const line = queue.shift();
    playlist.src = line.take.url; playlist.hidden = false;
    try { await playlist.play(); }
    catch (error) { if (error.name !== 'AbortError') say('请使用播放器的播放按钮继续试听。', true); }
  }
  playlist.onplay = () => { if (playing !== playlist) pause(); playing = playlist; };
  playlist.onended = nextInPlaylist;
  const auditionLines = () => lines.filter(line => !filter.value || line.role === filter.value);
  function release(line) { if (line.take) URL.revokeObjectURL(line.take.url); }
  function refresh() {
    if (disposed) return;
    const busy = Boolean(active), dirty = dirtyScript(), locked = dirty || busy;
    script.disabled = busy;
    parse.disabled = busy || !script.value.trim() || (!dirty && lines.length > 0);
    model.disabled = busy || !models.length;
    for (const select of roleList.querySelectorAll('select')) select.disabled = locked;
    actions.hidden = !lines.length;
    autoLabel.hidden = !lines.length || !canVerify; autoCheck.disabled = locked;
    audition.hidden = !lines.length;
    filter.disabled = locked;
    const selected = auditionLines();
    listen.disabled = locked || !selected.length || !selected.every(isCurrent);
    listen.title = listen.disabled ? '请先生成所选范围中的全部台词。' : '';
    cancel.hidden = !busy;
    let ready = 0, checked = 0, failedChecks = 0, invalid = false;
    for (const line of lines) {
      const ui = views.get(line.id);
      const current = isCurrent(line), correct = valid(line);
      if (current) ready++;
      if (current && line.take?.check) checked++;
      if (current && line.take?.checkError) failedChecks++;
      if (!correct) invalid = true;
      ui.text.disabled = locked;
      ui.directions.disabled = locked;
      ui.render.disabled = locked || !canSpeak || !correct;
      ui.check.disabled = locked || !canVerify || !current;
      ui.render.textContent = line.take ? '重新生成此句' : '生成此句';
      let state = '待配音';
      if (!correct) state = '请检查台词或指导长度';
      else if (line.take && !current) state = '已修改，待重新生成';
      else if (line.take?.check) state = line.take.check.different ? line.take.check.labels.join(' · ') : '已核对';
      else if (line.take) state = line.take.checkError ? '校对失败，可重试' : '已配音';
      ui.state.textContent = state;
      ui.result.hidden = !current || !(line.take?.check || line.take?.checkError);
      ui.audio.hidden = !line.take;
    }
    generate.disabled = locked || !canSpeak || invalid || ready === lines.length;
    verify.disabled = locked || !canVerify || ready === checked;
    verify.hidden = !ctx.can('stt.openai');
    save.disabled = locked || !lines.length || ready !== lines.length;
    summary.textContent = lines.length ? (dirty ? '稿件已修改，重新拆分后可继续配音。' : '共 ' + lines.length + ' 句 · 已配音 ' + ready + ' 句 · 已核对 ' + checked + ' 句' + (failedChecks ? ' · 校对失败 ' + failedChecks + ' 句' : '')) : '';
  }
  function renderRoles() {
    roleList.replaceChildren();
    const previous = filter.value;
    filter.replaceChildren(new Option('全部角色', ''));
    for (const [index, role] of Array.from(new Set(lines.map(line => line.role))).entries()) {
      filter.add(new Option('仅听' + role, role));
      if (!bindings.has(role)) bindings.set(role, voices[index % voices.length]?.id || 'marin');
      const label = element('label', '', role + '的音色'), select = element('select');
      for (const voice of voices) select.add(new Option(voice.name, voice.id));
      select.value = bindings.get(role);
      select.onchange = () => { stopPlaylist(); bindings.set(role, select.value); refresh(); };
      label.append(select); roleList.append(label);
    }
    if (Array.from(filter.options).some(item => item.value === previous)) filter.value = previous;
  }
  function renderCheck(line) {
    const output = views.get(line.id).result;
    output.replaceChildren();
    const check = line.take?.check;
    if (!check) {
      if (line.take?.checkError) output.append(element('p', 'dub-error', line.take.checkError));
      return;
    }
    output.append(element('p', '', '实际转写 · ' + check.transcript));
    if (!check.different) { output.append(element('p', '', '字词相符，已统一标点、空白、大小写、常见繁简字及数字写法。')); return; }
    for (const [label, tokens] of [['原稿字词', check.left], ['转写字词', check.right]]) {
      const row = element('p', '', label + ' · ');
      for (const token of tokens) row.append(element(token.changed ? 'mark' : 'span', '', token.text));
      output.append(row);
    }
  }
  function drawLines() {
    views.clear(); list.replaceChildren();
    for (const [index, line] of lines.entries()) {
      const item = element('li', 'dub-line');
      item.innerHTML = `<div class="dub-line-head"><strong></strong><span></span></div>
        <label>台词<textarea rows="2"></textarea></label>
        <label>朗读指导<input placeholder="例如，放慢最后三个字"></label>
        <div class="dub-toolbar"><button class="secondary" type="button"></button><button class="secondary" type="button">转写校对</button></div>
        <audio controls preload="none" hidden></audio><div class="dub-check" hidden></div>`;
      const text = item.querySelector('textarea'), directions = item.querySelector('input');
      const [render, check] = item.querySelectorAll('button');
      const state = item.querySelector('span'), audio = item.querySelector('audio'), result = item.querySelector('.dub-check');
      item.querySelector('strong').textContent = (index + 1) + ' · ' + line.role;
      audio.setAttribute('aria-label', '试听第 ' + (index + 1) + ' 句');
      audio.onplay = () => { if (!playlist.hidden) stopPlaylist(); if (playing !== audio) pause(); playing = audio; };
      if (line.take) audio.src = line.take.url;
      text.value = line.text; directions.value = line.instructions;
      text.oninput = () => { if (!playlist.hidden) stopPlaylist(); line.text = text.value; saveScript(); refresh(); };
      directions.oninput = () => { if (!playlist.hidden) stopPlaylist(); line.instructions = directions.value; saveScript(); refresh(); };
      render.onclick = () => interact(signal => synthesize(line, draft(line), signal), '此句已生成。');
      check.onclick = () => interact(signal => review(line, signal), '此句已完成转写校对。');
      check.hidden = !ctx.can('stt.openai');
      views.set(line.id, { text, directions, render, check, state, audio, result });
      renderCheck(line);
      list.append(item);
    }
  }
  async function run(work, external) {
    if (disposed) throw new Error('工作台已关闭。');
    if (active) throw new Error('配音工作台正在处理其他操作。');
    if (dirtyScript()) throw new Error('请先拆分已修改的配音稿。');
    const job = new AbortController();
    const abort = () => job.abort();
    if (external?.aborted || ctx.signal?.aborted) abort();
    external?.addEventListener('abort', abort, { once: true });
    active = job; refresh();
    try { job.signal.throwIfAborted(); return await work(job.signal); }
    finally { external?.removeEventListener('abort', abort); active = undefined; refresh(); }
  }
  function interact(work, message) {
    say('正在处理…');
    return run(work).then(() => say(message), error => say(error.name === 'AbortError' ? '已停止，已完成的台词可以继续使用。' : error.message, true));
  }
  async function synthesize(line, request, signal) {
    if (!canSpeak) throw new Error('生成台词需要 OpenAI 合成权限和可用密钥。');
    if (!request.text || lengthOf(request.text) > limit() || lengthOf(request.instructions) > 1000) throw new Error('请检查台词和朗读指导长度。');
    const response = await post('synthesize', { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(request), signal });
    const blob = await response.blob();
    signal.throwIfAborted();
    const ui = views.get(line.id);
    const url = URL.createObjectURL(blob);
    if (!playlist.hidden) stopPlaylist();
    ui.audio.pause(); ui.audio.src = url;
    release(line);
    const changed = line.text !== request.text || line.instructions !== request.instructions;
    line.text = request.text; line.instructions = request.instructions;
    if (changed) saveScript();
    ui.text.value = line.text; ui.directions.value = line.instructions;
    line.take = { url, blob, signature: JSON.stringify(request) };
    renderCheck(line); refresh();
    if (autoCheck.checked && canVerify) {
      try { await review(line, signal); }
      catch (error) {
        if (signal.aborted) throw error;
        line.take.checkError = error.message;
        renderCheck(line); refresh();
      }
    }
  }
  async function review(line, signal) {
    if (!canVerify || !isCurrent(line)) throw new Error('请先生成此句，并确认账号拥有 OpenAI 转写权限。');
    const form = new FormData();
    form.set('file', line.take.blob, line.id + '.wav');
    const response = await post('transcribe', { body: form, signal });
    const { text } = await response.json();
    signal.throwIfAborted();
    if (typeof text !== 'string' || !text.trim()) throw new Error('转写结果为空。');
    delete line.take.checkError;
    const diff = compareDubbingText(line.text, text);
    line.take.check = { transcript: text, ...diff, labels: dubbingFindings(line.text, text, diff) };
    renderCheck(line); refresh();
  }
  async function batch(selected, process, label, signal) {
    for (const [index, line] of selected.entries()) {
      signal.throwIfAborted();
      say(label + ' ' + (index + 1) + ' / ' + selected.length + ' · ' + line.role);
      await process(line, signal);
    }
  }
  parse.onclick = () => {
    const parsed = splitDubbingScript(script.value, limit());
    if (!parsed.length) { say('请至少输入一句台词。', true); return; }
    stopPlaylist(); pause();
    const remaining = new Map();
    const key = line => JSON.stringify([line.role, line.instructions, line.text]);
    for (const line of lines) {
      const k = key(line);
      if (!remaining.has(k)) remaining.set(k, []);
      remaining.get(k).push(line);
    }
    lines = parsed.map(line => remaining.get(key(line))?.shift() || { ...line, id: 'line-' + ++nextId });
    for (const pool of remaining.values()) pool.forEach(release);
    imported = script.value;
    renderRoles(); drawLines(); refresh(); say('可逐句编辑、生成和试听。');
  };
  script.oninput = () => { if (!playlist.hidden) stopPlaylist(); refresh(); };
  model.onchange = filter.onchange = () => { stopPlaylist(); refresh(); };
  listen.onclick = () => { pause(); queue = auditionLines(); void nextInPlaylist(); };
  container.addEventListener('studio-hidden', () => { stopPlaylist(); pause(); });
  generate.onclick = () => interact(signal => batch(lines.filter(line => !isCurrent(line)), (line, s) => synthesize(line, draft(line), s), '正在配音', signal), '待配台词均已生成。');
  verify.onclick = () => interact(signal => batch(lines.filter(line => isCurrent(line) && !line.take.check), review, '正在校对', signal), '已完成转写校对，请试听疑似差异处。');
  save.onclick = () => interact(async signal => {
    const blob = await assemble(lines, signal);
    const url = URL.createObjectURL(blob), link = element('a');
    link.href = url; link.download = '多角色配音.wav'; container.append(link); link.click(); link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  }, '已导出整篇 WAV。');
  cancel.onclick = () => active?.abort();
  const describe = ({ id, text, role }) => ({ id, text, role });
  function findLine(id) {
    const line = lines.find(item => item.id === id);
    if (!line) throw new Error('找不到这句台词，请先拆分稿件并重新获取台词列表。');
    return line;
  }
  ctx.dubbing = {
    listLines: () => lines.map(describe),
    reviseLine: ({ id, text, instructions, signal }) => run(async currentSignal => {
      const line = findLine(id), request = draft(line);
      if (text !== undefined) {
        if (typeof text !== 'string') throw new Error('替换台词必须是文字。');
        request.text = text.trim();
      }
      if (instructions !== undefined) {
        if (typeof instructions !== 'string') throw new Error('朗读指导必须是文字。');
        request.instructions = instructions.trim();
      }
      await synthesize(line, request, currentSignal);
      say('已更新并重新生成此句。');
      return describe(line);
    }, signal),
    async playLine({ id }) {
      if (disposed || dirtyScript()) throw new Error('请先打开最新配音稿。');
      const line = findLine(id);
      if (!isCurrent(line)) throw new Error('请先生成这句台词。');
      const audio = views.get(id).audio;
      audio.currentTime = 0;
      await audio.play();
      return describe(line);
    },
  };
  function dispose() {
    disposed = true; active?.abort(); stopPlaylist(); pause(); lines.forEach(release); lines = [];
    bindings.clear(); views.clear(); list.replaceChildren(); script.value = ''; roleList.replaceChildren();
  }
  ctx.signal?.addEventListener('abort', dispose, { once: true });
  if (ctx.signal?.aborted) dispose();
  else if (!canSpeak) say('生成配音需要 OpenAI 合成权限和已配置的密钥。');
  refresh();
  return dispose;
}
