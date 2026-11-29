import { transcriptionSettings } from './openai.mjs';
import { createOpenAIKeyStore } from './openai-key.mjs';

const translationLanguages = new Set(['en', 'zh', 'es', 'pt', 'fr', 'ja', 'ru', 'de', 'ko', 'hi', 'id', 'vi', 'it']);
const voiceID = /^voice_[A-Za-z0-9_-]{1,120}$/;
const baseURL = 'https://api.openai.com/v1/';

function problem(status, message) {
  return Object.assign(new Error(message), { status });
}

function field(value, limit, label, required = false) {
  if (value == null && !required) return '';
  if (typeof value !== 'string' || [...value].length > limit || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value)) {
    throw problem(400, label + '格式或长度无效。');
  }
  const result = value.trim();
  if (!result && required) throw problem(400, '请填写' + label + '。');
  return result;
}

const line = { type: 'integer', minimum: 1, description: '用户指定的台词序号，从 1 开始。' };
function action(name, description, properties) {
  return { type: 'function', name, description, strict: true,
    parameters: { type: 'object', properties, required: Object.keys(properties), additionalProperties: false } };
}
const tools = [
  action('redub_line', '依照用户的明确要求重配指定行，保留该行的原文。', { line, instructions: { type: 'string', description: '用户给这句的表演指导。' } }),
  action('play_line', '播放用户指定的已合成台词。', { line }),
];

function rehearsal(input) {
  const role = field(input.scene, 1500, '排练设定');
  const voice = field(input.voice, 128, '角色音色');
  const delivery = field(input.voicePrompt, 2000, '音色描述');
  if (voice && voice !== 'marin' && !voiceID.test(voice)) throw problem(400, '角色音色 ID 无效。');
  return {
    model: 'gpt-live-1.1', store: false,
    instructions: [
      '你是 Voice Studio 的对戏搭档。按用户设定扮演角色，听到用户插话时自然回应。用户明确要求重配或播放第几句台词时委派给后端编辑工具，根据实际工具结果报告进度。没有序号先询问。',
      role && '排练场景：' + role,
      delivery && '角色声音特征：' + delivery,
    ].filter(Boolean).join('\n'),
    audio: { output: { voice: voiceID.test(voice) ? { id: voice } : 'marin' } },
    client: { data_channel: { allowed_client_events: ['session.close', 'response.item.create', 'response.create'] } },
    delegation: { type: 'responses', responses: {
      model: 'gpt-6-luna', tools, parallel_tool_calls: false,
      instructions: '根据用户最近一次明确的台词编辑或播放请求选择工具。工具返回后用用户的语言简短报告真实结果。没有有效的台词序号时请用户说明。',
    } },
  };
}

export function createLiveStudio({ key, configurationFile, environment, fetchImpl = fetch } = {}) {
  const credentials = createOpenAIKeyStore({ key, configurationFile, environment });
  async function request(path, body, signal, temporaryKey) {
    const accessKey = temporaryKey ?? (await credentials.read()).value;
    if (!accessKey) throw problem(503, '请先在工作台配置 OpenAI Key。');
    const timeout = AbortSignal.timeout(45_000);
    const isSDP = typeof body === 'string';
    try {
      const response = await fetchImpl(baseURL + path, {
        method: 'POST', redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        headers: { Authorization: 'Bearer ' + accessKey, 'Content-Type': isSDP ? 'application/sdp' : 'application/json' },
        body: isSDP ? body : JSON.stringify(body),
      });
      if (!response.ok) {
        await response.body?.cancel();
        if (response.status === 429) throw problem(429, 'OpenAI 额度或并发数已达上限，请稍后重试。');
        if ([401, 403, 404].includes(response.status)) throw problem(502, '请检查 OpenAI 项目密钥、模型权限或角色音色是否可用。');
        if ([400, 422].includes(response.status)) throw problem(422, 'OpenAI 未接受会话或声音设置，请检查后重试。');
        throw problem(502, 'OpenAI 实时服务暂时不可用。');
      }
      return isSDP ? await response.text() : await response.json();
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      if (timeout.aborted) throw problem(504, '连接 OpenAI 超时，请重试。');
      if (error.status) throw error;
      throw problem(502, '无法连接 OpenAI 实时服务，请检查网络并重试。');
    }
  }

  async function session(input, signal) {
    const sdp = input?.sdp;
    if (typeof sdp !== 'string' || !/^v=0\r?\n/.test(sdp) || sdp.length > 65_536) throw problem(400, '浏览器的 WebRTC 会话描述无效。');
    let answer;
    if (input.mode === 'rehearsal') {
      const response = await request('live/sessions', {
        session: rehearsal(input), transport: { type: 'webrtc', sdp },
      }, signal);
      answer = response?.transport?.sdp;
    } else {
      let path, settings;
      if (input.mode === 'translation') {
        if (!translationLanguages.has(input.language)) throw problem(400, '请选择支持的翻译目标语言。');
        path = 'realtime/translations';
        settings = { model: 'gpt-realtime-translate', audio: {
          input: { transcription: { model: 'gpt-realtime-whisper' } }, output: { language: input.language },
        } };
      } else if (input.mode === 'captions') {
        path = 'realtime';
        const { codes, terms } = transcriptionSettings({ languages: input.languages, keywords: input.keywords });
        const transcription = { model: 'gpt-live-transcribe' };
        if (input.delay != null) {
          if (!['minimal', 'low', 'medium', 'high', 'xhigh'].includes(input.delay)) throw problem(400, '请选择有效的出字延迟。');
          transcription.delay = input.delay;
        }
        if (codes.length) transcription.languages = codes;
        if (terms.length) transcription.keywords = terms;
        settings = { type: 'transcription', audio: { input: { transcription, turn_detection: null } } };
      } else throw problem(400, '实时工作模式无效。');
      const secret = await request(path + '/client_secrets', { session: settings, expires_after: { anchor: 'created_at', seconds: 30 } }, signal);
      if (typeof secret?.value !== 'string' || !secret.value) throw problem(502, 'OpenAI 未提供实时会话凭据。');
      answer = await request(path + '/calls', sdp, signal, secret.value);
    }
    if (typeof answer !== 'string' || !/^v=0\r?\n/.test(answer)) throw problem(502, 'OpenAI 未返回有效的 WebRTC 会话描述。');
    return { sdp: answer };
  }

  async function designVoice(input, signal) {
    const name = field(input?.name, 256, '角色名称', true);
    const prompt = field(input?.prompt, 2000, '音色描述', true);
    const voice = await request('audio/voices', { type: 'prompt', name, prompt, model: 'auto' }, signal);
    if (!voiceID.test(voice?.id)) throw problem(502, 'OpenAI 未返回有效的角色音色 ID。');
    return { id: voice.id, name, prompt };
  }
  return { session, designVoice };
}
