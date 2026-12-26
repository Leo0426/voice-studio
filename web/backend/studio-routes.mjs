import { reviewSettings } from './audio-review.mjs';
import { openaiUploadLimit } from './openai.mjs';
import { runTask } from './task-history.mjs';
import { transcriptRequest } from './transcript-studio.mjs';

function reject(status, message) {
  throw Object.assign(new Error(message), { status });
}

export async function studioRequest({ path, url, req, res, signal, access, token, openai, live, readMultipart, readObject }) {
  access.requirePermissions(token);
  const project = /^\/api\/studio\/projects\/(dubbing|transcript)(?:\/([a-f0-9-]{36}))?$/.exec(path);
  if (project) {
    const [, kind, id] = project;
    if (req.method === 'GET') return access.readProjects(token, kind, id);
    if (req.method === 'POST' || (id && req.method === 'DELETE')) {
      const input = await readObject(req, 4 * 1024 * 1024);
      return access.writeProject(token, kind, id, input, req.method === 'DELETE');
    }
  }
  if (req.method !== 'POST') reject(405, '该接口需要 POST 请求。');
  function authorize(...permissions) {
    access.requirePermissions(token, ...permissions);
    return access.beginOperation(token, permissions[0]);
  }
  switch (path) {
  case '/api/studio/transcript':
  case '/api/studio/captions': {
    const permission = path.endsWith('/captions') ? 'stt.local' : 'stt.openai';
    access.requirePermissions(token, permission);
    const track = (task, execute) => runTask({ access, token, permission, task, execute, signal });
    return transcriptRequest({ path, url, req, res, signal, openai, track, authorize: () => access.requirePermissions(token, permission) });
  }
  case '/api/studio/review': {
    access.requirePermissions(token, 'stt.openai');
    const form = await readMultipart(req, openaiUploadLimit + 64 * 1024, '请选择 25 MB 以内的试音或录音。');
    const settings = reviewSettings(form);
    const file = form.get('file');
    if (form.getAll('file').length !== 1 || !(file instanceof Blob) || !file.size) reject(400, '请选择一个录音文件。');
    if (file.size > openaiUploadLimit) reject(413, '请选择 25 MB 以内的试音或录音。');
    const format = /\.(wav|mp3)$/i.exec(file.name ?? '')?.[1].toLowerCase();
    if (!format) reject(415, '录音分析支持 WAV 和 MP3。');
    authorize('stt.openai', ...(settings.output === 'audio' ? ['tts.openai'] : []));
    return openai.review(Buffer.from(await file.arrayBuffer()), format, settings, signal);
  }
  case '/api/studio/live/session': {
    access.requirePermissions(token, 'stt.openai');
    const input = await readObject(req, 96 * 1024);
    if (!['captions', 'translation', 'rehearsal'].includes(input.mode)) reject(400, '未知的实时语音模式。');
    authorize('stt.openai', ...(input.mode !== 'captions' ? ['tts.openai'] : []));
    return live.session(input, signal);
  }
  case '/api/studio/live/voices': {
    access.requirePermissions(token, 'voices.manage');
    const input = await readObject(req);
    const owner = authorize('voices.manage').user.id;
    const voice = await live.designVoice(input, signal);
    access.saveStudioVoice(owner, voice);
    access.requirePermissions(token, 'voices.manage');
    return voice;
  }
  default:
    reject(404, '接口不存在。');
  }
}
