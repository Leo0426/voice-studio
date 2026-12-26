const millis = seconds => Math.round(seconds * 1000);

export function validateTranscript(rows, timed) {
  if (!rows.length) throw new Error('没有可保存的转写结果。');
  let previous = -1;
  for (const [index, row] of rows.entries()) {
    const prefix = '第 ' + (index + 1) + ' 段';
    if (!row.text.trim()) throw new Error(prefix + '文字不能为空。');
    if (!timed) continue;
    if (!Number.isFinite(row.start) || !Number.isFinite(row.end) || row.start < 0 || row.end > 86400 ||
        millis(row.start) >= millis(row.end)) throw new Error(prefix + '需要有效的起止时间，结束至少晚 1 毫秒。');
    if (millis(row.start) < previous) throw new Error(prefix + '开始时间早于上一段。');
    previous = millis(row.start);
  }
}

const entities = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'", nbsp: '\u00a0', lrm: '\u200e', rlm: '\u200f' };

function decodeText(value) {
  return value.replace(/&(lt|gt|amp|quot|apos|nbsp|lrm|rlm|#\d{1,7}|#x[\da-fA-F]{1,6});/g, (raw, name) => {
    if (name[0] !== '#') return entities[name];
    const code = name[1] === 'x' ? parseInt(name.slice(2), 16) : Number(name.slice(1));
    return code && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff) ? String.fromCodePoint(code) : raw;
  });
}

// 按原始标签分段后才解码转义字符，避免把正文里的 &lt;v …&gt; 误当成角色。
function cueRows(source, start, end, index) {
  const rows = [];
  let speaker = '', text = '', from = 0, inRubyText = false;
  function flush() {
    const value = decodeText(text).trim();
    text = '';
    if (!value) return;
    const role = !speaker && /^([^：\n]{1,128})：(.+)$/s.exec(value);
    rows.push({ start, end, speaker: speaker || role?.[1]?.trim() || '', text: role?.[2] ?? value });
  }
  for (const token of source.matchAll(/<([^<>\n]+)>/g)) {
    if (!inRubyText) text += source.slice(from, token.index);
    from = token.index + token[0].length;
    const tag = token[1].trim();
    if (tag === 'rt' || tag === '/rt') { inRubyText = tag === 'rt'; continue; }
    if (inRubyText) continue;
    const voice = /^v(?:\.[^\s]+)?\s+(.+)$/.exec(tag);
    if (voice || tag === '/v') {
      flush();
      speaker = voice ? decodeText(voice[1]).trim() : '';
      if (speaker.length > 128) throw new Error('第 ' + index + ' 段的说话人名称过长。');
    } else if (/^br\s*\/?$/i.test(tag)) text += '\n';
    else if (!/^\/?(?:b|u|i|c|font|ruby|lang)(?:[\s.].*)?$/i.test(tag) &&
             !/^(?:\d{2,}:)?\d{2}:\d{2}\.\d{3}$/.test(tag)) text += token[0];
  }
  if (!inRubyText) text += source.slice(from);
  flush();
  if (!rows.length) throw new Error('第 ' + index + ' 段文字不能为空。');
  return rows;
}

export function importSubtitles(source) {
  const blocks = source.trim().replace(/\r\n?/g, '\n').split(/\n[ \t]*\n+/);
  const vtt = /^WEBVTT(?:\s|$)/.test(blocks[0]);
  if (vtt) blocks.shift();
  const time = value => {
    const match = /^(?:(\d{2,}):)?([0-5]\d):([0-5]\d)[.,](\d{3})$/.exec(value);
    if (!match) throw new Error('字幕时间格式有误，请使用 SRT 或 VTT。');
    return Number(match[1] || 0) * 3600 + Number(match[2]) * 60 + Number(match[3]) + Number(match[4]) / 1000;
  };
  const rows = blocks.filter(block => !/^NOTE(?:\s|$)/.test(block) &&
    !(vtt && /^(STYLE|REGION)[ \t]*\n/.test(block) && !block.includes('-->'))).flatMap((block, index) => {
    const lines = block.trim().split('\n');
    if (!lines[0].includes('-->')) lines.shift();
    const match = /^(\S+)\s+-->\s+(\S+)/.exec(lines.shift() || '');
    if (!match) throw new Error('无法读取第 ' + (index + 1) + ' 段时间码。');
    return cueRows(lines.join('\n'), time(match[1]), time(match[2]), index + 1);
  });
  validateTranscript(rows, true);
  return rows;
}

export function replaceTranscript(rows, field, from, to) {
  if (!from) throw new Error('请先输入查找内容。');
  if (field === 'speaker' && to.length > 128) throw new Error('说话人名称过长。');
  let count = 0, total = 0;
  const updated = rows.map(row => {
    const value = row[field];
    if (field === 'speaker' ? value !== from : !value.includes(from)) return row;
    const matches = field === 'speaker' ? 1 : value.split(from).length - 1;
    count += matches;
    total += value.length + (to.length - from.length) * matches;
    if (total > 4000000) throw new Error('替换后内容过长。');
    const next = field === 'speaker' ? to.trim() : value.replaceAll(from, () => to);
    if (field === 'text' && !next.trim()) throw new Error('替换后会产生空白段落，请逐段修改。');
    return { ...row, [field]: next };
  });
  if (!count) throw new Error('没有找到匹配内容。');
  return { rows: updated, count };
}

export function splitCaption(rows, index, offset) {
  const row = rows[index];
  const left = row.text.slice(0, offset), right = row.text.slice(offset);
  if (!left.trim() || !right.trim() || /[\uD800-\uDBFF]$/.test(left)) throw new Error('请先将光标放在要拆分的两个字之间。');
  const start = millis(row.start), end = millis(row.end);
  const position = start + Math.round((end - start) * Array.from(left).length / Array.from(row.text).length);
  if (position <= start || position >= end) throw new Error('时间太短，无法拆分。');
  const result = rows.toSpliced(index, 1, { ...row, text: left.trim(), end: position / 1000 },
    { ...row, text: right.trim(), start: position / 1000 });
  validateTranscript(result, true);
  return result;
}

export function mergeCaptions(rows, index) {
  const row = rows[index], next = rows[index + 1];
  if (!next || row.speaker !== next.speaker) throw new Error('只可合并相邻且说话人相同的两段字幕。');
  const gap = /[a-z0-9.,!?]$/i.test(row.text) && /^[a-z0-9]/i.test(next.text) ? ' ' : '';
  const result = rows.toSpliced(index, 2, { ...row, text: row.text + gap + next.text, end: Math.max(row.end, next.end) });
  validateTranscript(result, true);
  return result;
}

export function mountTranscriptEditor(panel, { changed, play, hasAudio, stamp }) {
  panel.innerHTML = `<div class="edit-tools">
    <select aria-label="查找范围"><option value="text">正文</option><option value="speaker">说话人（全名）</option></select>
    <input type="search" placeholder="查找" aria-label="查找" maxlength="500">
    <input placeholder="替换为" aria-label="替换为" maxlength="500">
    <button class="secondary">全部替换</button><button class="text-button">撤销操作</button>
    </div><p class="hint" role="status"></p>
    <div class="edit-pager"><button class="text-button">上一页</button><span></span><button class="text-button">下一页</button></div>
    <div class="caption-list"></div>`;
  const [replace, undo, prev, next] = panel.querySelectorAll('button');
  const [search, replacement] = panel.querySelectorAll('input');
  const scope = panel.querySelector('select'), info = panel.querySelector('p'), list = panel.querySelector('.caption-list');
  const pageSize = 40;
  let rows = [], timed, page = 0, backup;
  function message(text, error = false) {
    info.textContent = text; info.classList.toggle('error', error);
  }
  function draw() {
    const term = search.value;
    const matches = rows.map((row, index) => ({ row, index })).filter(({ row }) =>
      !term || (scope.value === 'speaker' ? row.speaker === term : row.text.includes(term)));
    const pages = Math.max(1, Math.ceil(matches.length / pageSize));
    page = Math.min(pages - 1, Math.max(0, page));
    panel.querySelector('span').textContent = matches.length + ' 段 · ' + (page + 1) + ' / ' + pages;
    prev.disabled = !page; next.disabled = page >= pages - 1; undo.disabled = !backup; replace.disabled = !term || !matches.length;
    list.replaceChildren(); list.scrollTop = 0;
    for (const { row, index } of matches.slice(page * pageSize, (page + 1) * pageSize)) {
      const item = document.createElement('div');
      item.className = 'edit-row';
      item.innerHTML = `<div class="edit-fields"><strong></strong><button class="text-button caption-time"></button>
        <label>开始（秒）<input type="number" min="0" max="86400" step="0.001"></label>
        <label>结束（秒）<input type="number" min="0" max="86400" step="0.001"></label>
        <label>说话人<input maxlength="128"></label></div><textarea rows="2"></textarea>`;
      item.querySelector('strong').textContent = '#' + (index + 1);
      const seek = item.querySelector('button'), text = item.querySelector('textarea');
      text.setAttribute('aria-label', '第 ' + (index + 1) + ' 段正文');
      text.value = row.text;
      text.oninput = () => { row.text = text.value; edit(); };
      function edit() {
        backup = null; undo.disabled = true; changed(); message('');
        if (timed) {
          seek.disabled = !hasAudio() || !Number.isFinite(row.start) || !Number.isFinite(row.end) || row.start < 0 || row.end <= row.start;
          seek.textContent = Number.isFinite(row.start) && row.start >= 0 ? '回听 ' + stamp(row.start) : '回听';
        }
      }
      if (timed) {
        const tools = document.createElement('div');
        tools.className = 'edit-tools';
        tools.innerHTML = '<button class="text-button">在光标处拆分</button><button class="text-button">合并下一段</button>';
        const [split, merge] = tools.querySelectorAll('button');
        merge.disabled = Boolean(term) || index + 1 >= rows.length;
        function restructure(work, note) {
          try {
            validateTranscript(rows, true);
            const updated = work();
            backup = rows; rows = updated; search.value = ''; changed();
            page = Math.floor(index / pageSize); draw();
            list.children[index % pageSize]?.scrollIntoView({ block: 'nearest' });
            message(note);
          } catch (error) { message(error.message, true); }
        }
        split.onclick = () => restructure(() => splitCaption(rows, index, text.selectionStart), '已按字数估算分界时间，请回听微调。');
        merge.onclick = () => restructure(() => mergeCaptions(rows, index), '已合并相邻字幕。');
        item.append(tools);
        seek.textContent = Number.isFinite(row.start) ? '回听 ' + stamp(row.start) : '回听';
        seek.disabled = !hasAudio() || !Number.isFinite(row.start) || !Number.isFinite(row.end) || row.start < 0 || row.end <= row.start; seek.onclick = () => play(row);
        for (const [i, input] of item.querySelectorAll('input').entries()) {
          const key = ['start', 'end', 'speaker'][i];
          input.value = i === 2 ? row[key] : Number.isFinite(row[key]) ? row[key].toFixed(3) : '';
          input.oninput = () => { row[key] = i === 2 ? input.value : input.valueAsNumber; edit(); };
        }
      } else {
        item.querySelectorAll('button,label').forEach(el => el.remove());
        text.rows = 8;
      }
      list.append(item);
    }
  }
  search.oninput = scope.onchange = () => { page = 0; draw(); message(''); };
  prev.onclick = () => { page--; draw(); };
  next.onclick = () => { page++; draw(); };
  replace.onclick = () => {
    try {
      const result = replaceTranscript(rows, scope.value, search.value, replacement.value);
      backup = rows; rows = result.rows; search.value = ''; changed(); draw();
      message('已替换 ' + result.count + ' 处，可在下一次编辑前撤销。');
    } catch (error) { message(error.message, true); }
  };
  undo.onclick = () => { rows = backup; backup = null; search.value = ''; changed(); draw(); message('已撤销上次操作。'); };
  return {
    draw,
    load(values, withTimes) {
      rows = values; timed = withTimes; page = 0; backup = null;
      search.value = replacement.value = ''; scope.value = 'text'; scope.hidden = !timed;
      panel.hidden = !rows.length; message(''); draw();
    },
    snapshot() { return { rows, timed }; },
    read() { validateTranscript(rows, timed); return { rows, timed }; },
  };
}
