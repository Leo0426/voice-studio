import { confirmStudio, mountProjects } from './studio-projects.js';
import { pronunciationDictionary, captionLines } from './dubbing-tools.js';
import { stamp } from './transcript-core.js';
import { importSubtitles } from './transcript-editor.js';
import { downloadBlob } from './studio-archive.js';
import { assemble, dubbingRate, measureTake } from './dubbing-audio.js';
import { readTakes, mountVersions, remember, versionMatches, versionSource } from './dubbing-history.js';

import { protectedFetch } from './session.js';
import { simplifiedVariant } from './dubbing-variants.js';

export { dubbedWave } from './dubbing-audio.js';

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

async function post(path, options) {
  const response = await protectedFetch('/api/' + path, { ...options, method: 'POST' });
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
  const catalog = ctx.config.openai, device = ctx.config.qwen;
  const canLocal = ctx.can('tts.local') && !ctx.config.cloudOnly;
  const canCloud = ctx.can('tts.openai');
  container.innerHTML = `
    <div class="dub-work">
      <div class="dub-head"><h2>多角色配音</h2><p>每行用「角色名：台词」分配音色，也可以直接粘贴文章。</p></div>
      <label>配音稿<textarea data-dub="script" rows="5" placeholder="旁白：雨刚停。&#10;小林（轻声）：我们走吧。"></textarea></label>
      <div class="dub-toolbar"><label>导入 TXT、SRT 或 VTT<input type="file" data-dub="import" accept=".txt,.srt,.vtt,text/plain,text/vtt"></label><label>朗读模型<select data-dub="model"></select></label><button class="secondary" data-dub="parse" type="button">拆分台词</button></div>
      <div data-dub="timing" class="dub-timing" hidden>
        <label class="dub-auto"><input type="checkbox" data-dub="aligned">按原字幕时间配音</label>
        <p data-dub="timing-help"></p>
      </div>
      <details><summary>发音词典 · 可选</summary>
        <label>每行一个「原词=读法」，区分大小写。仅改变朗读和校对，字幕保留原文。
          <textarea rows="3" maxlength="16000" data-dub="dictionary" placeholder="重庆=虫庆&#10;AI=诶爱"></textarea></label>
      </details>
      <p class="dub-error" data-dub="warning" role="alert"></p>
      <div class="dub-voices" data-dub="roles"></div>
      <label class="dub-auto" data-dub="auto-label" hidden><input type="checkbox" data-dub="auto">生成后逐句校对（每句另调用一次云端转写）</label>
      <div class="dub-toolbar" data-dub="actions" hidden>
        <button class="primary" type="button" data-dub="generate">生成待配台词</button>
        <button class="secondary" type="button" data-dub="verify">校对待核台词</button>
        <button class="secondary" type="button" data-dub="export">导出整篇 WAV</button>
        <button class="secondary" type="button" data-dub="srt">导出 SRT</button>
        <button class="secondary" type="button" data-dub="vtt">导出 VTT</button>
        <button class="secondary" type="button" data-dub="stems" title="每个角色导出一条与整篇等长的 WAV">角色分轨 ZIP</button>
        <button class="secondary" type="button" data-dub="cancel" hidden>停止</button>
      </div>
      <div class="dub-toolbar" data-dub="audition" hidden>
        <label>连续试听范围<select data-dub="filter"></select></label>
        <button class="secondary" type="button" data-dub="listen">连续试听</button>
        <audio data-dub="playlist" controls hidden></audio>
      </div>
      <p data-dub="summary"></p><p data-dub="status" role="status" aria-live="polite"></p>
      <form class="dub-toolbar dub-pager" data-dub="pager" hidden>
        <button class="text-button" type="button" data-dub="prev">上一页</button>
        <span data-dub="range"></span>
        <button class="text-button" type="button" data-dub="next">下一页</button>
        <input aria-label="台词序号" data-dub="position" type="number" required min="1" placeholder="序号">
        <button type="submit" class="secondary">定位</button>
        <button class="text-button" type="button" data-dub="issue">下一处问题</button>
      </form>
      <ol data-dub="lines" class="dub-lines"></ol>
    </div>`;
  const get = name => container.querySelector('[data-dub="' + name + '"]');
  const script = get('script'), model = get('model'), list = get('lines'), roleList = get('roles');
  const actions = get('actions'), parse = get('parse'), generate = get('generate'), verify = get('verify');
  const autoCheck = get('auto'), autoLabel = get('auto-label');
  const audition = get('audition'), filter = get('filter'), listen = get('listen'), playlist = get('playlist');
  const save = get('export'), cancel = get('cancel'), status = get('status'), summary = get('summary');
  const dictionary = get('dictionary'), warning = get('warning');
  const aligned = get('aligned');
  const pager = get('pager'), position = get('position'), issue = get('issue');
  const pageSize = 20;
  let first = 0, issues = [], lastIssue = -1;
  const models = canCloud ? [...(catalog.models || [])] : [];
  if (canLocal) models.unshift({ id: 'qwen', name: '本机 · Qwen', maxTextLength: device?.maxTextLength || 800 });
  for (const option of models) model.add(new Option(option.name, option.id));
  if (canLocal && !device?.available && canCloud && catalog.available && models.length > 1) model.selectedIndex = 1;
  const initialModel = model.value;
  const supported = () => models.some(item => item.id === model.value);
  const local = () => model.value === 'qwen';
  const voices = () => supported() ? (local() ? device : catalog)?.voices || [] : [];
  const canSpeak = () => Boolean(voices().length && (local() ? device?.available && canLocal : catalog.available && canCloud));
  const canVerify = () => supported() && canCloud && !local() && catalog.available && ctx.can('stt.openai');
  autoCheck.checked = canVerify();
  const localBindings = new Map(), cloudBindings = new Map(), views = new Map();
  const bindings = () => local() ? localBindings : cloudBindings;
  let lines = [], nextId = 0, active, imported = '', playing, playlistURL, disposed = false;
  let pronounce = pronunciationDictionary(''), dictionaryError = '';
  const limit = () => models.find(item => item.id === model.value)?.maxTextLength || 800;
  const dirtyScript = () => imported !== script.value;
  const readings = new WeakMap();
  function read(line) {
    const cached = readings.get(line);
    if (cached?.text === line.text && cached.dictionary === pronounce) return cached.spoken;
    const spoken = pronounce(line.text.trim());
    readings.set(line, { text: line.text, dictionary: pronounce, spoken });
    return spoken;
  }
  const draft = line => ({ text: read(line), instructions: local() ? '' : line.instructions.trim(), voice: bindings().get(line.role), model: model.value, format: 'wav' });
  function isCurrent(line) { return !dictionaryError && line.take?.signature === JSON.stringify(draft(line)); }
  function valid(line) { return !dictionaryError && Boolean(line.text.trim()) && lengthOf(draft(line).text) <= limit() && lengthOf(draft(line).instructions) <= 1000; }
  function loadDictionary() {
    try { pronounce = pronunciationDictionary(dictionary.value); dictionaryError = ''; }
    catch (error) { dictionaryError = error.message; pronounce = text => text; }
  }
  function say(message, error = false) { status.textContent = message; status.classList.toggle('dub-error', error); }
  function saveScript() {
    imported = lines.map(line => line.role + (line.instructions ? '（' + line.instructions + '）' : '') + '：' + line.text).join('\n');
    script.value = imported; projects.changed();
  }
  function pause() { playing?.pause(); playing = undefined; }
  function stopPlaylist() {
    playlist.pause(); playlist.removeAttribute('src'); playlist.load(); playlist.hidden = true;
    if (playlistURL) URL.revokeObjectURL(playlistURL);
    playlistURL = undefined;
  }
  playlist.onplay = () => { if (playing !== playlist) pause(); playing = playlist; };

  const auditionLines = () => lines.filter(line => !filter.value || line.role === filter.value);
  function clearViews() {
    for (const view of views.values()) {
      view.versions.stop(); view.audio.pause();
      if (playing === view.audio) playing = undefined;
      if (view.audio.src) URL.revokeObjectURL(view.audio.src);
    }
    views.clear(); list.replaceChildren();
  }
  function refresh() {
    if (disposed) return;
    const busy = Boolean(active), dirty = dirtyScript(), locked = dirty || busy;
    projects.lock(busy);
    get('timing').hidden = !lines[0]?.slot;
    aligned.disabled = locked;
    script.readOnly = aligned.checked;
    get('timing-help').textContent = aligned.checked
      ? '按原始起点播放，读不完的台词会与后文叠加。可在下方逐句改稿，导出字幕按实际发声时长对齐。'
      : '按台词顺序拼接并加入句末停顿。重新拆分整稿会移除原时间码。';
    get('import').disabled = dictionary.disabled = script.disabled = busy;
    warning.textContent = dictionaryError || (!supported() ? '原模型不可用，仍可使用已保存的录音。如需生成，请先选择可用模型并确认音色。' :
      canSpeak() ? (local() ? '本机模式仅使用台词和音色，保留朗读指导，不调用云端校对。' : '将台词与朗读指导发送到 OpenAI，生成及转写校对均按云端用量计费。') :
      local() ? '本机模型未就绪，请在设备工具安装 Qwen 预置音色模型。' : '生成配音需要 OpenAI 合成权限和已配置的密钥。');
    warning.classList.toggle('dub-error', Boolean(dictionaryError || !canSpeak()));
    parse.disabled = busy || !script.value.trim() || (!dirty && lines.length > 0);
    model.disabled = busy || !models.length;
    for (const select of roleList.querySelectorAll('select')) select.disabled = locked;
    actions.hidden = !lines.length;
    autoLabel.hidden = !lines.length || !canVerify(); autoCheck.disabled = locked;
    audition.hidden = !lines.length;
    filter.disabled = locked;
    const selected = auditionLines();
    const availableVoices = new Set(voices().map(option => option.id));
    const badPause = lines.some(line => !Number.isInteger(line.pause) || line.pause < 0 || line.pause > 10000);
    listen.disabled = badPause || locked || !selected.length || !selected.every(isCurrent);
    listen.title = listen.disabled ? '请先生成所选范围中的全部台词。' : '';
    cancel.hidden = !busy;
    let ready = 0, checked = 0, failedChecks = 0, invalid = false, over = 0, overlaps = 0, until = 0;
    issues = [];
    for (const [index, line] of lines.entries()) {
      const ui = views.get(line.id);
      const current = isCurrent(line), correct = valid(line);
      if (current) ready++;
      if (current && line.take?.check) checked++;
      if (current && line.take?.checkError) failedChecks++;
      const noVoice = !availableVoices.has(bindings().get(line.role));
      const badInput = !correct || (noVoice && !current);
      if (badInput) invalid = true;
      let problem = badInput || (current && (line.take.check?.different || line.take.checkError)) ||
        !Number.isInteger(line.pause) || line.pause < 0 || line.pause > 10000;
      if (line.slot) {
        const { start, end } = line.slot;
        const duration = current ? line.take.frames * 1000 / dubbingRate : 0;
        const overflow = duration - (end - start);
        const overlap = duration && start < until;
        if (overflow > 0) over++;
        if (overlap) overlaps++;
        if (duration) until = Math.max(until, start + duration);
        if (aligned.checked && (overflow > 0 || overlap)) problem = true;
        if (ui) {
          ui.time.textContent = '原字幕 ' + stamp(start / 1000) + ' – ' + stamp(end / 1000) +
            (duration ? ' · 实读 ' + (duration / 1000).toFixed(3) + ' 秒' : '') +
            (overflow > 0 ? ' · 超出 ' + Math.ceil(overflow) + ' 毫秒' : '') +
            (aligned.checked && overlap ? ' · 与前文重叠' : '');
          ui.time.classList.toggle('dub-error', aligned.checked && (overflow > 0 || Boolean(overlap)));
        }
      }
      if (problem) issues.push(index);
      if (!ui) continue;
      ui.text.disabled = locked;
      ui.directions.disabled = locked || local();
      ui.gap.disabled = locked || aligned.checked;
      ui.gap.parentElement.hidden = aligned.checked;
      ui.reading.hidden = draft(line).text === line.text.trim();
      ui.reading.textContent = ui.reading.hidden ? '' : '实际朗读 · ' + draft(line).text;
      ui.render.disabled = locked || !canSpeak() || noVoice || !correct;
      ui.check.hidden = !canVerify();
      ui.check.disabled = locked || !canVerify() || !current;
      ui.render.textContent = line.take ? '重新生成此句' : '生成此句';
      let state = '待配音';
      if (noVoice && !current) state = '请选择可用音色';
      else if (!correct) state = '请检查台词或指导长度';
      else if (line.take && !current) state = '已修改，待重新生成';
      else if (line.take?.check) state = line.take.check.different ? line.take.check.labels.join(' · ') : '已核对';
      else if (line.take) state = line.take.checkError ? '校对失败，可重试' : '已配音';
      ui.state.textContent = state;
      ui.result.hidden = !current || !(line.take?.check || line.take?.checkError);
      ui.audio.hidden = !line.take;
      ui.versions.lock(locked);
    }
    generate.disabled = locked || !canSpeak() || invalid || ready === lines.length;
    verify.disabled = locked || !canVerify() || ready === checked;
    verify.hidden = !canVerify();
    save.disabled = get('srt').disabled = get('vtt').disabled = get('stems').disabled = badPause || locked || !lines.length || ready !== lines.length;
    summary.textContent = badPause ? '请将句末停顿设为 0 至 10000 的整数毫秒。' : lines.length ? (dirty ? '稿件已修改，重新拆分后可继续配音。' : '共 ' + lines.length + ' 句 · 已配音 ' + ready + ' 句 · 已核对 ' + checked + ' 句' + (failedChecks ? ' · 校对失败 ' + failedChecks + ' 句' : '')) : '';
    if (!dirty && aligned.checked && (over || overlaps)) summary.textContent += ' · 超时 ' + over + ' 句 · 重叠 ' + overlaps + ' 句';
    pager.hidden = lines.length <= pageSize;
    position.max = lines.length;
    get('range').textContent = '第 ' + (first + 1) + '–' + Math.min(first + pageSize, lines.length) + ' 句';
    get('prev').disabled = first === 0;
    get('next').disabled = first + pageSize >= lines.length;
    issue.hidden = !issues.length;
    issue.textContent = '下一处问题（' + issues.length + '）';
  }
  function renderRoles() {
    const options = voices();
    roleList.replaceChildren();
    const previous = filter.value;
    filter.replaceChildren(new Option('全部角色', ''));
    for (const [index, role] of Array.from(new Set(lines.map(line => line.role))).entries()) {
      filter.add(new Option('仅听' + role, role));
      if (!bindings().has(role)) bindings().set(role, options[index % options.length]?.id || '');
      const label = element('label', '', role + '的音色'), select = element('select');
      for (const voice of options) select.add(new Option(voice.name, voice.id));
      const assigned = bindings().get(role);
      if (!options.some(item => item.id === assigned)) select.add(new Option((assigned || '音色') + '（不可用）', assigned));
      select.value = assigned;
      select.onchange = () => { stopPlaylist(); bindings().set(role, select.value); projects.changed(); refresh(); };
      label.append(select); roleList.append(label);
    }
    if (Array.from(filter.options).some(item => item.value === previous)) filter.value = previous;
  }
  function renderCheck(line) {
    const output = views.get(line.id)?.result;
    if (!output) return;
    output.replaceChildren();
    const check = line.take?.check;
    if (!check) {
      if (line.take?.checkError) output.append(element('p', 'dub-error', line.take.checkError));
      return;
    }
    output.append(element('p', '', '实际转写 · ' + check.transcript));
    if (!check.different) { output.append(element('p', '', '字词相符，已统一标点、空白、大小写、常见繁简字及数字写法。')); return; }
    for (const [label, tokens] of [['朗读稿字词', check.left], ['转写字词', check.right]]) {
      const row = element('p', '', label + ' · ');
      for (const token of tokens) row.append(element(token.changed ? 'mark' : 'span', '', token.text));
      output.append(row);
    }
  }
  function drawLines(start = 0) {
    clearViews();
    first = start;
    lastIssue = first - 1;
    position.value = '';
    for (let index = first; index < Math.min(first + pageSize, lines.length); index++) {
      const line = lines[index];
      const item = element('li', 'dub-line');
      item.innerHTML = `<div class="dub-line-head"><strong></strong><span></span></div>
        <small class="dub-time" hidden></small>
        <label>台词<textarea rows="2"></textarea></label>
        <p class="hint dub-reading" hidden></p>
        <div class="dub-settings"><label>朗读指导<input placeholder="例如，放慢最后三个字"></label>
        <label>句末停顿（毫秒）<input type="number" min="0" max="10000" step="1" required></label></div>
        <div class="dub-toolbar"><button class="secondary" type="button"></button><button class="secondary" type="button">转写校对</button></div>
        <audio controls preload="none" hidden></audio><details class="dub-versions" hidden></details>
        <div class="dub-check" hidden></div>`;
      const text = item.querySelector('textarea'), directions = item.querySelector('input');
      const reading = item.querySelector('.dub-reading'), gap = item.querySelector('input[type=number]');
      const time = item.querySelector('.dub-time');
      time.hidden = !line.slot;
      gap.value = line.pause;
      gap.oninput = () => { stopPlaylist(); line.pause = gap.valueAsNumber; projects.changed(); refresh(); };
      const [render, check] = item.querySelectorAll('button');
      const state = item.querySelector('span'), audio = item.querySelector('audio'), result = item.querySelector('.dub-check');
      item.querySelector('strong').textContent = (index + 1) + ' · ' + line.role;
      audio.setAttribute('aria-label', '试听第 ' + (index + 1) + ' 句');
      const onPlay = player => { if (!playlist.hidden) stopPlaylist(); if (playing !== player) pause(); playing = player; };
      audio.onplay = () => onPlay(audio);
      if (line.take) audio.src = URL.createObjectURL(line.take.blob);
      text.value = line.text; directions.value = line.instructions;
      text.oninput = () => { if (!playlist.hidden) stopPlaylist(); line.text = text.value; saveScript(); refresh(); };
      directions.oninput = () => { if (!playlist.hidden) stopPlaylist(); line.instructions = directions.value; saveScript(); refresh(); };
      render.onclick = () => interact(signal => synthesize(line, draft(line), signal), '此句已生成。');
      check.onclick = () => interact(signal => review(line, signal), '此句已完成转写校对。');
      check.hidden = !ctx.can('stt.openai');
      const versions = mountVersions(item.querySelector('.dub-versions'), {
        line, index, interact, onPlay, onRestore: (record, blob, signal) => restoreTake(line, record, blob, signal),
      });
      views.set(line.id, { text, directions, gap, time, reading, render, check, state, audio, result, versions });
      renderCheck(line);
      list.append(item);
    }
  }
  function locate(index) {
    if (!Number.isInteger(index) || !lines[index]) return;
    const start = index - index % pageSize;
    if (first !== start) { drawLines(start); refresh(); }
    const field = views.get(lines[index].id).text;
    field.scrollIntoView({ block: 'center' });
    field.focus({ preventScroll: true });
    lastIssue = index;
  }
  pager.onsubmit = event => { event.preventDefault(); locate(position.valueAsNumber - 1); };
  get('prev').onclick = () => locate(first - pageSize);
  get('next').onclick = () => locate(first + pageSize);
  issue.onclick = () => locate(issues.find(index => index > lastIssue) ?? issues[0]);
  async function run(work, external) {
    if (disposed) throw new Error('工作台已关闭。');
    if (active || projects.busy) throw new Error('配音工作台正在处理其他操作。');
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
  async function synthesize(line, request, signal, revision) {
    if (dictionaryError || !canSpeak() || !voices().some(voice => voice.id === request.voice)) throw new Error(dictionaryError || '请检查当前朗读引擎和音色是否可用。');
    if (!request.text || lengthOf(request.text) > limit() || lengthOf(request.instructions) > 1000) throw new Error('请检查台词和朗读指导长度。');
    const response = await post(local() ? 'qwen/synthesize' : 'openai/synthesize', { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(local() ? { text: request.text, voice: request.voice } : request), signal });
    const blob = await response.blob();
    signal.throwIfAborted();
    const take = { blob, task: response.headers.get('X-Voice-Task-Id'), signature: JSON.stringify(request) };
    await measureTake(take, signal);
    selectTake(line, take, request, revision);
    if (autoCheck.checked && canVerify()) {
      try { await review(line, signal); }
      catch (error) {
        if (signal.aborted) throw error;
        line.take.checkError = error.message;
        renderCheck(line); refresh();
      }
    }
  }
  function selectTake(line, take, request, revision, transcript) {
    const ui = views.get(line.id);
    stopPlaylist(); pause();
    line.versions = remember(line.versions, line.take, take.task);
    if (revision) {
      Object.assign(line, revision);
      if (ui) { ui.text.value = line.text; ui.directions.value = line.instructions; }
      saveScript();
    }
    line.take = { ...take, source: versionSource(line, request) };
    if (ui) {
      if (ui.audio.src) URL.revokeObjectURL(ui.audio.src);
      ui.audio.src = URL.createObjectURL(take.blob);
    }
    if (transcript) setCheck(line, transcript);
    projects.changed(); ui?.versions.render(); renderCheck(line); refresh();
  }
  async function restoreTake(line, record, blob, signal) {
    const revision = { text: record.text, instructions: record.instructions };
    const request = draft({ ...line, ...revision });
    if (dictionaryError || !versionMatches(record, request)) {
      throw new Error('请先切换到 ' + record.model + ' / ' + record.voice + ' 并核对词典读法。恢复此句不会更改其他台词的设置。');
    }
    const changed = line.text !== revision.text || line.instructions !== revision.instructions;
    if (changed && !await confirmStudio(container, '恢复此版将同时还原台词和朗读指导。', '恢复录音和台词')) {
      throw new Error('已保留当前台词。');
    }
    const take = { blob, task: record.task, signature: JSON.stringify(request) };
    await measureTake(take, signal);
    selectTake(line, take, request, changed ? revision : null, record.transcript);
  }
  async function review(line, signal) {
    if (!canVerify() || !isCurrent(line)) throw new Error('请先生成此句，并确认账号拥有 OpenAI 转写权限。');
    const form = new FormData();
    form.set('file', line.take.blob, line.id + '.wav');
    const response = await post('openai/transcribe', { body: form, signal });
    const { text } = await response.json();
    signal.throwIfAborted();
    if (typeof text !== 'string' || !text.trim()) throw new Error('转写结果为空。');
    delete line.take.checkError;
    setCheck(line, text); views.get(line.id)?.versions.render(); projects.changed();
    renderCheck(line); refresh();
  }
  function setCheck(line, text) {
    const spoken = draft(line).text;
    const diff = compareDubbingText(spoken, text);
    line.take.check = { transcript: text, ...diff, labels: dubbingFindings(spoken, text, diff) };
  }
  async function batch(selected, process, label, signal) {
    for (const [index, line] of selected.entries()) {
      signal.throwIfAborted();
      say(label + ' ' + (index + 1) + ' / ' + selected.length + ' · ' + line.role);
      await process(line, signal);
    }
  }
  async function fromTranscript({ rows, timed }, filename, signal = ctx.signal) {
    const importedLines = timed ? captionLines(rows) : splitDubbingScript(rows.map(row => '旁白：' + row.text.replace(/\r?\n/g, ' ')).join('\n'), limit());
    if (!importedLines.length || importedLines.length > 5000) throw new Error('配音稿需包含 1 至 5000 句台词。');
    if (script.value.trim() && !await confirmStudio(document.body, '用「' + filename + '」新建配音稿？当前配音稿的未保存修改将丢失。', '新建配音稿')) return false;
    signal.throwIfAborted();
    clear(); projects.reset();
    lines = importedLines.map(line => ({ ...line, id: 'line-' + ++nextId }));
    aligned.checked = timed;
    autoCheck.checked = false;
    saveScript(); renderRoles(); drawLines(); refresh();
    say('已从「' + filename + '」导入 ' + lines.length + ' 句。请确认引擎和角色音色后生成。');
    return true;
  }
  get('import').onchange = async event => {
    const file = event.target.files[0];
    event.target.value = '';
    if (!file || active || projects.busy) return;
    const job = new AbortController();
    active = job; refresh();
    try {
      if (file.size > 4 * 1024 * 1024) throw new Error('文稿过大，请分批导入。');
      const text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer()).trim();
      if (/\.(srt|vtt)$/i.test(file.name)) {
        await fromTranscript({ timed: true, rows: importSubtitles(text) }, file.name, job.signal);
        return;
      }
      if (!text || text.length > 500000 || text.includes('\0')) throw new Error('请选择非空的 UTF-8 文稿，最多 50 万字符。');
      if (script.value.trim() && !await confirmStudio(container, '用导入的文稿替换当前稿件？拆分时将保留内容相同的台词。', '替换稿件')) return;
      job.signal.throwIfAborted();
      stopPlaylist(); pause(); aligned.checked = false; script.value = text; projects.changed();
      say('已导入 ' + file.name + '，请检查并拆分台词。');
    } catch (error) { say(error instanceof TypeError ? '请使用 UTF-8 编码的 TXT 文稿。' : error.message, true); }
    finally { active = undefined; refresh(); }
  };
  parse.onclick = async () => {
    const parsed = splitDubbingScript(script.value, limit());
    if (parsed.length > 5000) { say('文稿超过 5000 句，请分批配音。', true); return; }
    if (!parsed.length) { say('请至少输入一句台词。', true); return; }
    if (lines[0]?.slot && !await confirmStudio(container, '重新拆分会移除原字幕时间码。如果需要保留时间码，可逐句编辑。', '重新拆分')) return;
    stopPlaylist(); pause();
    const remaining = new Map();
    const key = line => JSON.stringify([line.role, line.instructions, line.text]);
    for (const line of lines) {
      const k = key(line);
      if (!remaining.has(k)) remaining.set(k, []);
      remaining.get(k).push(line);
    }
    lines = parsed.map(line => remaining.get(key(line))?.shift() || { ...line, pause: 0, id: 'line-' + ++nextId });
    for (const line of lines) delete line.slot;
    aligned.checked = false;
    imported = script.value; projects.changed();
    renderRoles(); drawLines(); refresh(); say('可逐句编辑、生成和试听。');
  };
  dictionary.oninput = () => { stopPlaylist(); loadDictionary(); projects.changed(); refresh(); };
  aligned.onchange = () => { stopPlaylist(); projects.changed(); refresh(); };
  script.oninput = () => { projects.changed(); if (!playlist.hidden) stopPlaylist(); refresh(); };
  model.onchange = () => { stopPlaylist(); autoCheck.checked = canVerify(); renderRoles(); projects.changed(); refresh(); };
  filter.onchange = () => { stopPlaylist(); refresh(); };
  listen.onclick = () => interact(async signal => {
    stopPlaylist(); pause();
    const blob = await assemble(auditionLines(), signal, 'wav', aligned.checked);
    if (container.hidden) return;
    playlistURL = URL.createObjectURL(blob);
    playlist.src = playlistURL; playlist.hidden = false;
    try { await playlist.play(); }
    catch (error) { if (error.name !== 'AbortError') throw new Error('请使用播放器的播放按钮继续试听。'); }
  }, '试听音频已就绪。');
  container.addEventListener('studio-hidden', () => { stopPlaylist(); pause(); });
  generate.onclick = () => interact(signal => batch(lines.filter(line => !isCurrent(line)), (line, s) => synthesize(line, draft(line), s), '正在配音', signal), '待配台词均已生成。');
  verify.onclick = () => interact(signal => batch(lines.filter(line => isCurrent(line) && !line.take.check), review, '正在校对', signal), '已完成转写校对，请试听疑似差异处。');
  for (const [button, format] of [[save, 'wav'], [get('srt'), 'srt'], [get('vtt'), 'vtt'], [get('stems'), 'stems']]) {
    button.onclick = () => interact(async signal => {
      const blob = await assemble(lines, signal, format, aligned.checked, say);
      downloadBlob(blob, format === 'stems' ? '角色分轨.zip' : '多角色配音.' + format);
    }, format === 'stems' ? '已导出等长的角色分轨。' : '已导出整篇 ' + format.toUpperCase() + '。');
  }
  cancel.onclick = () => active?.abort();
  const describe = ({ id, text, role }) => ({ id, text, role });
  function findLine(id) {
    const line = lines.find(item => item.id === id);
    if (!line) throw new Error('找不到这句台词，请先拆分稿件并重新获取台词列表。');
    return line;
  }
  ctx.dubbing = {
    async fromTranscript(data, filename) {
      if (active || projects.busy || disposed) throw new Error('请先完成当前配音或项目操作。');
      return fromTranscript(data, filename);
    },
    listLines: () => lines.map(describe),
    reviseLine: ({ id, text, instructions, signal }) => run(async currentSignal => {
      if (local()) throw new Error('实时指导需要在脚本配音中选择 OpenAI 朗读模型。');
      const line = findLine(id), revision = {};
      if (text !== undefined) {
        if (typeof text !== 'string') throw new Error('替换台词必须是文字。');
        revision.text = text.trim();
      }
      if (instructions !== undefined) {
        if (typeof instructions !== 'string') throw new Error('朗读指导必须是文字。');
        revision.instructions = instructions.trim();
      }
      await synthesize(line, draft({ ...line, ...revision }), currentSignal, revision);
      say('已更新并重新生成此句。');
      return describe(line);
    }, signal),
    async playLine({ id }) {
      if (disposed || dirtyScript()) throw new Error('请先打开最新配音稿。');
      const line = findLine(id);
      if (!isCurrent(line)) throw new Error('请先生成这句台词。');
      if (!views.has(id)) { drawLines(Math.floor(lines.indexOf(line) / pageSize) * pageSize); refresh(); }
      const audio = views.get(id).audio;
      audio.currentTime = 0;
      await audio.play();
      return describe(line);
    },
  };
  function clear() {
    stopPlaylist(); pause(); lines = [];
    if (!supported()) model.value = initialModel;
    model.querySelector('option:disabled')?.remove();
    aligned.checked = false;
    localBindings.clear(); cloudBindings.clear(); script.value = imported = dictionary.value = ''; loadDictionary();
    renderRoles(); drawLines(); refresh(); say('');
  }
  const projects = mountProjects(container, 'dubbing', {
    signal: ctx.signal, clear,
    capture() {
      if (!script.value.trim()) throw new Error('请先填写配音稿。');
      if (dictionaryError) throw new Error(dictionaryError);
      if (lines.some(line => !Number.isInteger(line.pause) || line.pause < 0 || line.pause > 10000)) {
        throw new Error('请将句末停顿设为 0 至 10000 的整数毫秒。');
      }
      if (dirtyScript() && lines.length) throw new Error('请先拆分修改后的配音稿，再保存项目。');
      return { version: 1, script: script.value, model: model.value, dictionary: dictionary.value, aligned: aligned.checked,
        lines: lines.map(line => ({
          text: line.text, role: line.role, instructions: line.instructions, pause: line.pause, slot: line.slot, voice: bindings().get(line.role),
          versions: isCurrent(line) ? line.versions : remember(line.versions, line.take),
          ...(isCurrent(line) && { task: line.take.task, transcript: line.take.check?.transcript }),
        })) };
    },
    async restore(data, { signal, progress }) {
      const takes = await readTakes(data.lines, signal, progress);
      signal.throwIfAborted();
      const missing = data.lines.filter((record, i) => record.task && !takes[i]).length;
      clear();
      lines = data.lines.map(({ role, instructions, text, pause, slot, versions }, index) =>
        ({ role, instructions, text, pause, slot, versions, id: 'line-' + ++nextId, take: takes[index] }));
      aligned.checked = Boolean(data.aligned);
      script.value = data.script; imported = lines.length ? script.value : '';
      dictionary.value = data.dictionary; loadDictionary();
      if (!models.some(item => item.id === data.model)) {
        const unavailable = new Option(data.model + '（不可用）', data.model);
        unavailable.disabled = true; model.add(unavailable);
      }
      model.value = data.model;
      autoCheck.checked = false;
      for (const record of data.lines) bindings().set(record.role, record.voice);
      renderRoles();
      for (const [index, line] of lines.entries()) {
        if (!line.take) continue;
        line.take.signature = JSON.stringify(draft(line));
        line.take.source = versionSource(line, draft(line));
        if (data.lines[index].transcript) setCheck(line, data.lines[index].transcript);
      }
      drawLines(); refresh();
      if (missing) return missing + ' 句的历史音频不可用，请重新生成。';
    },
  });
  function dispose() {
    disposed = true; active?.abort(); stopPlaylist(); pause(); clearViews(); lines = [];
    localBindings.clear(); cloudBindings.clear(); script.value = ''; roleList.replaceChildren();
  }
  ctx.signal?.addEventListener('abort', dispose, { once: true });
  if (ctx.signal?.aborted) dispose();

  refresh();
  return dispose;
}
