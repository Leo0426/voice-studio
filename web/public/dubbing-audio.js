import { dubbingTimeline } from './dubbing-tools.js';
import { createArchive } from './studio-archive.js';
import { subtitles } from './transcript-core.js';

export const dubbingRate = 24000;

export function dubbedWave(chunks, sampleRate) {
  const size = chunks.reduce((sum, chunk) => sum + (chunk.size ?? chunk.byteLength), 0);
  if (!size || size % 2 || size > 0xffffffff - 36) throw new Error('音频长度超出 WAV 文件范围。');
  const header = new DataView(new ArrayBuffer(44));
  function tag(at, text) { Array.from(text).forEach((c, i) => header.setUint8(at + i, c.charCodeAt(0))); }
  tag(0, 'RIFF'); header.setUint32(4, size + 36, true); tag(8, 'WAVE');
  tag(12, 'fmt '); header.setUint32(16, 16, true); header.setUint16(20, 1, true);
  header.setUint16(22, 1, true); header.setUint32(24, sampleRate, true); header.setUint32(28, sampleRate * 2, true);
  header.setUint16(32, 2, true); header.setUint16(34, 16, true); tag(36, 'data'); header.setUint32(40, size, true);
  return new Blob([header, ...chunks], { type: 'audio/wav' });
}

let decoder;
async function decode(take, signal) {
  signal.throwIfAborted();
  decoder ??= new OfflineAudioContext(1, 1, dubbingRate);
  const buffer = await decoder.decodeAudioData(await take.blob.arrayBuffer());
  signal.throwIfAborted();
  take.frames = buffer.length;
  return buffer;
}

export async function measureTake(take, signal) {
  if (!take.frames) await decode(take, signal);
  return take.frames;
}

async function mono(take, signal) {
  const buffer = await decode(take, signal);
  const first = buffer.getChannelData(0);
  if (buffer.numberOfChannels === 1) return first;
  for (let c = 1; c < buffer.numberOfChannels; c++) {
    const samples = buffer.getChannelData(c);
    for (let i = 0; i < first.length; i++) first[i] += samples[i];
  }
  for (let i = 0; i < first.length; i++) first[i] /= buffer.numberOfChannels;
  return first;
}

// 只解码当前区间有声的片段。静音复用同一个 Blob，避免为每条长音轨分配整篇 PCM。
export async function renderWave({ clips, frames }, load, signal, role) {
  if (frames * 2 > 0xffffffff - 36) throw new Error('音频长度超出 WAV 文件范围。');
  const points = [];
  for (const clip of clips) {
    if (role !== undefined && clip.role !== role) continue;
    points.push({ at: clip.from, clip }, { at: clip.to, clip });
  }
  points.sort((a, b) => a.at - b.at);
  points.push({ at: frames });
  const chunks = [], active = new Map();
  const block = 10 * dubbingRate;
  const silence = new Blob([new Uint8Array(2 * block)]);
  let position = 0;
  for (const { at, clip } of points) {
    signal.throwIfAborted();
    while (position < at) {
      const length = Math.min(at - position, block);
      if (!active.size) chunks.push(length === block ? silence : silence.slice(0, length * 2));
      else {
        const mixed = new Float32Array(length);
        for (const [part, samples] of active) {
          const offset = position - part.from;
          for (let i = 0; i < length; i++) mixed[i] += samples[offset + i];
        }
        const pcm = new DataView(new ArrayBuffer(2 * length));
        for (let i = 0; i < length; i++) {
          const level = Math.max(-1, Math.min(1, mixed[i] / active.size));
          pcm.setInt16(i * 2, Math.round(level * (level < 0 ? 32768 : 32767)), true);
        }
        chunks.push(new Blob([pcm]));
      }
      position += length;
    }
    if (!clip) break;
    if (at === clip.to) active.delete(clip);
    else {
      const samples = await load(clip.index);
      if (samples.length !== clip.to - clip.from) throw new Error('录音时长发生变化，请重新加载。');
      active.set(clip, samples);
    }
  }
  signal.throwIfAborted();
  return dubbedWave(chunks, dubbingRate);
}

export async function assemble(lines, signal, format, aligned, progress) {
  const lengths = [];
  for (const line of lines) lengths.push(await measureTake(line.take, signal));
  const timeline = dubbingTimeline(lines, lengths, dubbingRate, aligned);
  const load = index => mono(lines[index].take, signal);
  if (format === 'wav') return renderWave(timeline, load, signal);
  if (format === 'stems') {
    const roles = [...new Set(lines.map(line => line.role))];
    if ((44 + timeline.frames * 2) * roles.length >= 0xffffffff) throw new Error('分轨总大小超过 4 GiB，请分批导出。');
    async function* tracks() {
      for (const [i, role] of roles.entries()) {
        progress?.('正在导出音轨 ' + (i + 1) + ' / ' + roles.length + ' · ' + role);
        const data = await renderWave(timeline, load, signal, role);
        yield { name: role + '.wav', data };
      }
    }
    return createArchive(tracks(), signal);
  }
  return new Blob([subtitles(timeline.cues, format)], { type: format === 'vtt' ? 'text/vtt' : 'text/plain' });
}
