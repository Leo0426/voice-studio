import { validateTranscript } from './transcript-editor.js';
import { protectedFetch } from './session.js';

export const audioTypes = 'audio/*,video/mp4,video/webm,.mov,.mkv,.m4a,.mpga,.flac,.caf,.aiff,.opus,.ogg';
export function stamp(seconds, decimal = '.') {
  const ms = Math.round(seconds * 1000);
  const pad = n => String(n).padStart(2, '0');
  return pad(Math.floor(ms / 3600000)) + ':' + pad(Math.floor(ms / 60000) % 60) + ':' +
    pad(Math.floor(ms / 1000) % 60) + decimal + String(ms % 1000).padStart(3, '0');
}

export function subtitles(cues, format) {
  validateTranscript(cues, true);
  const decimal = format === 'srt' ? ',' : '.';
  const escape = text => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replace(/\s+/g, ' ').trim();
  const blocks = cues.map(({ start, end, speaker, text }, i) => {
    const content = (speaker ? escape(speaker) + '：' : '') + escape(text);
    return (i + 1) + '\n' + stamp(start, decimal) + ' --> ' + stamp(end, decimal) + '\n' + content;
  });
  return (format === 'vtt' ? 'WEBVTT\n\n' : '') + blocks.join('\n\n') + '\n';
}

export async function readTranscriptEvents(response, onEvent) {
  if (!response.ok) throw Object.assign(new Error((await response.json().catch(() => ({}))).error || '录音处理失败。'), { status: response.status });
  const reader = response.body.getReader(), decoder = new TextDecoder();
  let pending = '', done = false;
  function consume(line) {
    if (!line.trim()) return;
    const event = JSON.parse(line);
    if (event.type === 'error') throw Object.assign(new Error(event.message), { status: event.status });
    if (event.type === 'done') done = true;
    onEvent(event);
  }
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      pending += decoder.decode(part.value, { stream: true });
      let stop;
      while ((stop = pending.indexOf('\n')) >= 0) {
        consume(pending.slice(0, stop));
        pending = pending.slice(stop + 1);
      }
    }
    consume(pending + decoder.decode());
    if (!done) throw new Error('连接已中断，转写尚未完成。');
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export const transcriptionFields = `      <label>处理方式<select data-id="mode"></select></label>
      <label>录音语言<select data-id="language"><option value="">自动检测</option><option value="zh">中文</option><option value="en">英语</option><option value="ja">日语</option><option value="ko">韩语</option><option value="fr">法语</option><option value="de">德语</option><option value="es">西班牙语</option></select></label>
      <label data-id="background">转写提示（可选）<textarea data-id="prompt" rows="2" maxlength="1000" placeholder="录音背景、人名或术语"></textarea></label>
      <label data-id="who"><input data-id="speakers" type="checkbox" checked> 区分说话人</label>
      <label data-id="count-row">已知发言人数（可选）<input data-id="count" type="number" min="1" max="20" step="1" placeholder="自动估计"></label>
      <p class="hint" data-id="note"></p>
`;

export function transcriptSettings(container, { config, can }, onChange, preferLocal = false) {
  const get = id => container.querySelector('[data-id="' + id + '"]');
  const mode = get('mode');
  if (can('stt.openai')) mode.add(new Option('OpenAI · 长录音流式转写', 'cloud'));
  if (can('stt.local')) mode.add(new Option('本地 · 带时间码字幕', 'local'));
  if ((preferLocal || !config.openai?.available) && can('stt.local')) mode.value = 'local';
  const local = () => mode.value === 'local';
  function update() {
    get('background').hidden = local();
    get('who').hidden = !local();
    get('count-row').hidden = !local() || !get('speakers').checked;
    get('note').textContent = local()
      ? '服务主机根据原声对齐字幕，需要 FFmpeg 和本地字幕模型。'
      : config.openai?.available ? '音频按停顿分片发送至 OpenAI，按用量计费。云端结果只有正文。' : '使用云端转写需要配置 OpenAI 密钥。';
  }
  mode.onchange = get('speakers').onchange = () => { update(); onChange(); };
  update();
  return {
    available: () => local() || (mode.value === 'cloud' && config.openai?.available),
    read() {
      if (!get('count-row').hidden && !get('count').reportValidity()) return;
      const params = new URLSearchParams({ language: get('language').value });
      if (local() && get('speakers').checked) {
        params.set('speakers', '1');
        if (get('count').value) params.set('count', get('count').value);
      }
      if (!local()) params.set('prompt', get('prompt').value);
      return { local: local(), query: params.toString() };
    },
  };
}

export async function requestTranscript(input, settings, signal, onEvent) {
  const params = new URLSearchParams(settings.query);
  params.set('filename', input.name);
  const route = settings.local ? 'captions' : 'transcript';
  const response = await protectedFetch('/api/studio/' + route + '?' + params, {
    method: 'POST', body: input, signal,
    headers: { 'Content-Type': input.type || 'application/octet-stream' },
  });
  return readTranscriptEvents(response, onEvent);
}

export function transcriptText({ rows, timed }, format) {
  if (format === 'txt') {
    validateTranscript(rows, timed);
    return rows.map(cue => (timed && cue.speaker ? cue.speaker + '：' : '') + cue.text).join('\n');
  }
  if (!timed || !['srt', 'vtt'].includes(format)) throw new Error('只有带时间码的文字可以导出字幕。');
  return subtitles(rows, format);
}
