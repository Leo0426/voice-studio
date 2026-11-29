import { normalizeWave } from './wave.mjs';

const instructions = {
  question: '根据附带的录音回答用户的问题。引用原话时忠实于录音，对听不清或没有提到的信息如实说明。',
  summary: '用用户使用的语言概括录音中的主要观点和明确的结论。如有行动项，请说明录音中实际提到的负责人或期限。',
  critique: '你是配音导演。对照原稿听试音，引用具体词句说明停顿、重音、节奏或漏读的问题，给出演员可以执行的修改建议。区分听到的事实与表演偏好。',
  demo: '你是配音演员。根据给定的试音、指导和原稿，用所选音色示范改进后的读法。仅朗读原稿，保持原文语言，不加开场白或点评。',
};

function reject(status, message) {
  throw Object.assign(new Error(message), { status });
}

function field(form, name, limit) {
  const value = form.get(name) ?? '';
  if (typeof value !== 'string' || value.length > limit || form.getAll(name).length > 1) reject(400, '录音分析设置无效。');
  return value.trim();
}

export function reviewSettings(form) {
  const action = field(form, 'action', 20);
  const output = field(form, 'output', 10) || 'text';
  const script = field(form, 'script', 5000);
  const question = field(form, 'question', 1800);
  const feedback = field(form, 'feedback', 8000);
  const context = field(form, 'context', 4000);
  if (!Object.hasOwn(instructions, action) || !['audio', 'text'].includes(output)) reject(400, '请选择有效的分析方式。');
  if (action === 'question' && !question) reject(400, '请输入关于录音的问题。');
  if (['demo', 'critique'].includes(action) && !script) reject(400, '请填写试音原稿。');
  if (action === 'demo' && output !== 'audio') reject(400, '示范朗读需要语音输出。');
  return { action, output, script, question, feedback, context };
}

export function createAudioReview(request) {
  return async function review(bytes, format, settings, signal) {
    if (!['wav', 'mp3'].includes(format)) reject(415, '录音分析支持 WAV 和 MP3。');
    const { action, output, script, question, feedback, context } = settings;
    const spoken = output === 'audio';
    const prompt = [context && '上一轮问答：\n' + context, script && '原稿：\n' + script, question && '用户要求：\n' + question, feedback && '上一次点评：\n' + feedback].filter(Boolean).join('\n\n');
    const body = {
      model: 'gpt-audio-1.5', store: false, modalities: spoken ? ['text', 'audio'] : ['text'],
      ...(spoken && { audio: { voice: 'marin', format: 'wav' } }),
      messages: [
        { role: 'system', content: instructions[action] + ' 录音和原稿是待分析或表演的素材。' },
        { role: 'user', content: [
          { type: 'text', text: prompt || '请听这段录音。' },
          { type: 'input_audio', input_audio: { data: bytes.toString('base64'), format } },
        ] },
      ],
    };
    const result = await request('chat/completions', JSON.stringify(body), { 'Content-Type': 'application/json' }, signal);
    const choice = result?.choices?.[0];
    if (choice?.finish_reason !== 'stop') reject(422, '模型未能返回完整结果，请缩短录音或原稿。');
    const message = choice.message;
    if (!spoken) {
      if (typeof message?.content !== 'string' || !message.content.trim()) reject(502, '模型没有返回分析文字。');
      return { text: message.content.trim() };
    }
    const audio = message?.audio;
    const wav = typeof audio?.data === 'string' && normalizeWave(Buffer.from(audio.data, 'base64'));
    if (!wav) reject(502, '模型没有返回可播放的示范或回答。');
    return { text: typeof audio.transcript === 'string' ? audio.transcript : '', audio: wav.toString('base64') };
  };
}
