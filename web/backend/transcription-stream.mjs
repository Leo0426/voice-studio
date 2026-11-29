// 只提交 done 中的完整文本，避免半截网络响应被保存为完成的转写。
export async function readTranscriptionStream(response, onDelta) {
  const body = response.body.pipeThrough(new TextDecoderStream());
  let pending = '', data = [], result;
  async function event() {
    if (!data.length) return;
    const payload = data.join('\n');
    data = [];
    if (payload === '[DONE]') return;
    const message = JSON.parse(payload);
    if (message.type === 'transcript.text.delta' && typeof message.delta === 'string') {
      await onDelta(message.delta);
    } else if (message.type === 'transcript.text.done' && typeof message.text === 'string') {
      result = { text: message.text, languages: (message.languages || []).map(entry => entry.code).filter(code => typeof code === 'string') };
    } else if (message.type === 'error' || message.error) {
      throw new Error('上游转写失败。');
    }
  }
  for await (const chunk of body) {
    pending += chunk;
    let end;
    while ((end = pending.indexOf('\n')) >= 0) {
      const line = pending.slice(0, end).replace(/\r$/, '');
      pending = pending.slice(end + 1);
      if (!line) await event();
      else if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
    }
    if (pending.length > 2_000_000) throw new Error('转写事件过长。');
  }
  if (pending.startsWith('data:')) data.push(pending.slice(5).trimStart());
  await event();
  if (!result) throw new Error('转写未完成。');
  return result;
}
