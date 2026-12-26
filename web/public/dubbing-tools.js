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

export function dubbingTimeline(lines, lengths, rate) {
  let frames = 0;
  const cues = lines.map(({ text, role, pause = 0 }, index) => {
    const length = lengths[index];
    if (!Number.isSafeInteger(length) || length <= 0 || !Number.isInteger(pause) || pause < 0 || pause > 10000) {
      throw new Error('请检查音频长度和句末停顿。');
    }
    const start = frames / rate;
    frames += length;
    const end = frames / rate;
    const silence = Math.round(rate * pause / 1000);
    frames += silence;
    return { text, speaker: role, start, end, silence };
  });
  return { cues, frames };
}
