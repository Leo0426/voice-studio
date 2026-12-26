// 单次从左到右匹配，长词优先，替换结果不再进入词典。
export function pronunciationDictionary(source) {
  const root = new Map();
  for (const [index, raw] of source.split(/\r?\n/).entries()) {
    if (!raw.trim()) continue;
    const [word, reading, extra] = raw.split('=').map(part => part.trim());
    if (!word || !reading || extra !== undefined || word.length > 100 || reading.length > 200) {
      throw new Error('词典第 ' + (index + 1) + ' 行应为 原词=读法，原词最多 100 字，读法最多 200 字。');
    }
    let node = root;
    for (const c of word) {
      if (!node.has(c)) node.set(c, new Map());
      node = node.get(c);
    }
    if (node.has(null)) throw new Error('词典中重复定义了「' + word + '」。');
    node.set(null, reading);
  }
  return text => {
    if (!root.size) return text;
    const chars = Array.from(text);
    let result = '';
    for (let i = 0; i < chars.length;) {
      let node = root, next = i + 1, replacement = chars[i];
      for (let j = i; j < chars.length; j++) {
        node = node.get(chars[j]);
        if (!node) break;
        if (node.has(null)) { next = j + 1; replacement = node.get(null); }
      }
      result += replacement;
      i = next;
    }
    return result;
  };
}

export function dubbingTimeline(lines, lengths, rate, aligned = false) {
  let frames = 0;
  const clips = [];
  const cues = lines.map(({ text, role, pause = 0, slot }, index) => {
    const length = lengths[index];
    if (!Number.isSafeInteger(length) || length <= 0 || !Number.isInteger(pause) || pause < 0 || pause > 10000) {
      throw new Error('请检查音频长度和句末停顿。');
    }
    if (aligned && (!slot || !Number.isInteger(slot.start) || !Number.isInteger(slot.end) ||
        slot.start < (lines[index - 1]?.slot?.start ?? 0) || slot.start >= slot.end || slot.end > 86400000)) {
      throw new Error('第 ' + (index + 1) + ' 句的字幕时间无效。');
    }
    const from = aligned ? Math.round(slot.start * rate / 1000) : frames;
    const to = from + length;
    const silence = aligned ? 0 : Math.round(rate * pause / 1000);
    clips.push({ from, to, index, role });
    frames = aligned ? Math.max(frames, to, Math.round(slot.end * rate / 1000)) : to + silence;
    return { text, speaker: role, start: from / rate, end: to / rate, silence };
  });
  return { cues, frames, clips };
}

// 时间码在项目中使用整数毫秒，音频拼接和分轨统一使用实际采样位置。
export function captionLines(rows) {
  if (rows.length > 5000) throw new Error('字幕超过 5000 段，请分批转为配音稿。');
  return rows.map(({ start, end, text, speaker }, index) => {
    const role = speaker?.trim() || '旁白';
    if (role.length > 64 || text.length > 16000) throw new Error('第 ' + (index + 1) + ' 段的角色名或正文过长。');
    return { role, instructions: '', text, pause: 0, slot: { start: Math.round(start * 1000), end: Math.round(end * 1000) } };
  });
}
