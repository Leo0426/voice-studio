import { MicrophoneRecording } from './recording.js';
import { protectedFetch } from './session.js';

const maxBytes = 25_000_000;
const titles = { question: '录音问答', summary: '内容摘要', critique: '试音点评', demo: '示范朗读' };

export function mountReview(container, ctx) {
  container.innerHTML = `
    <div class="review-grid">
      <form class="card">
        <fieldset class="review-fields">
          <h2>录音分析</h2>
          <label>录音文件 · WAV 或 MP3，最大 25 MB<input type="file" name="file" accept=".wav,.mp3,audio/wav,audio/mpeg"></label>
          <div><button class="secondary" type="button" name="record">使用麦克风录音</button></div>
          <audio controls name="source" aria-label="原始录音" hidden></audio>
          <label>分析方式<select name="action"><option value="question">录音问答</option><option value="summary">内容摘要</option><option value="critique">试音点评</option></select></label>
          <label data-script hidden>试音原稿<textarea name="script" rows="4" maxlength="5000" placeholder="粘贴试音应当朗读的文字"></textarea></label>
          <label><span data-question>问题</span><textarea name="question" rows="3" maxlength="1800" placeholder="录音里确认了哪些修改？"></textarea></label>
          <label data-spoken><input name="spoken" type="checkbox">同时生成语音回答</label>
          <div><button type="submit" class="primary" name="submitReview">分析录音</button></div>
        </fieldset>
        <div class="actions"><button class="secondary" type="button" name="cancel" hidden>取消请求</button></div>
        <p role="status" class="message"></p>
      </form>
      <div class="card review-results"><h2>分析结果</h2><p class="empty-text">提交录音后，回答和试音点评会显示在这里。</p><div data-results></div></div>
    </div>`;
  const form = container.querySelector('form');
  const el = form.elements;
  const source = container.querySelector('audio[name="source"]');
  const status = container.querySelector('[role="status"]');
  const results = container.querySelector('[data-results]');
  const urls = new Set();
  let file, sourceUrl, recorder, pending, recording = false, lastExchange = '';
  function objectURL(blob) {
    const url = URL.createObjectURL(blob);
    urls.add(url);
    return url;
  }
  function setFile(next) {
    source.pause();
    if (sourceUrl) { URL.revokeObjectURL(sourceUrl); urls.delete(sourceUrl); }
    lastExchange = '';
    file = null;
    source.removeAttribute('src');
    source.hidden = true;
    if (!next) return;
    if (next.size > maxBytes || !next.size || !/\.(wav|mp3)$/i.test(next.name)) {
      el.file.value = '';
      status.textContent = '请选择 25 MB 以内的 WAV 或 MP3 文件。';
      return;
    }
    file = next;
    sourceUrl = objectURL(file);
    source.src = sourceUrl;
    source.hidden = false;
    status.textContent = '';
  }
  function render() {
    if (ctx.signal.aborted) return;
    const action = el.action.value;
    const cloud = ctx.config.openai?.available;
    el.action.disabled = !!recorder;
    el.file.disabled = !!recorder;
    el.submitReview.disabled = !!recorder || !cloud;
    el.record.disabled = !cloud || (!!recorder && !recording);
    el.record.textContent = recording ? '停止并使用录音' : '使用麦克风录音';
    el.spoken.disabled = !ctx.can('tts.openai');
    container.querySelector('[data-spoken]').hidden = !ctx.can('tts.openai') || action === 'critique';
    container.querySelector('[data-script]').hidden = action !== 'critique';
    container.querySelector('[data-question]').textContent = action === 'question' ? '问题' : '希望重点关注什么（选填）';
    el.question.placeholder = action === 'question' ? '录音里确认了哪些修改？' : action === 'summary' ? '例如，列出决定与待办' : '例如，第二句的重音和停顿自然吗？';
    el.cancel.hidden = !pending;
    container.querySelector('fieldset').disabled = !!pending;
    for (const button of results.querySelectorAll('button')) button.disabled = !!pending || !!recorder;
  }
  el.file.onchange = () => setFile(el.file.files[0]);
  el.action.onchange = render;
  async function finishRecording() {
    if (!recording) return;
    recording = false;
    const current = recorder;
    render();
    try {
      const blob = await current.finish();
      if (recorder !== current || ctx.signal.aborted) return;
      el.file.value = '';
      setFile(new File([blob], '试音.wav', { type: 'audio/wav' }));
      status.textContent = '已录制，可以试听或提交。';
    } catch (error) { if (recorder === current) status.textContent = error.message; }
    finally { if (recorder === current) recorder = null; render(); }
  }
  function stopRecording(message) {
    recorder?.close();
    recorder = null;
    recording = false;
    if (message) status.textContent = message;
    render();
  }
  el.record.onclick = async () => {
    if (recording) return finishRecording();
    const current = recorder = new MicrophoneRecording(finishRecording, stopRecording, maxBytes);
    render();
    try {
      await current.start();
      if (current !== recorder) return;
      recording = true;
      status.textContent = '录音中…';
    } catch (error) { stopRecording(error.message); }
    render();
  };
  function appendResult(action, settings, data, usedFile) {
    const article = document.createElement('article');
    article.className = 'review-result';
    const heading = document.createElement('h3');
    heading.textContent = titles[action];
    const label = document.createElement('small');
    label.textContent = usedFile.name + (settings.question ? ' · ' + settings.question : '');
    const body = document.createElement('p');
    body.textContent = data.text;
    article.append(heading, label, body);
    if (data.audio) {
      const bytes = Uint8Array.from(atob(data.audio), c => c.charCodeAt(0));
      const url = objectURL(new Blob([bytes], { type: 'audio/wav' }));
      const player = document.createElement('audio');
      player.controls = true;
      player.src = url;
      player.setAttribute('aria-label', titles[action] + ' · AI 生成声音');
      const save = document.createElement('a');
      save.textContent = '下载 AI 生成语音';
      save.download = titles[action] + '.wav';
      save.href = url;
      article.append(player, save);
    }
    if (action === 'critique' && ctx.can('tts.openai')) {
      const demo = document.createElement('button');
      demo.type = 'button';
      demo.className = 'secondary';
      demo.textContent = '按这份点评生成示范';
      demo.onclick = () => run('demo', { ...settings, output: 'audio', feedback: data.text.slice(0, 8000) }, usedFile);
      article.append(demo);
    }
    results.prepend(article);
    container.querySelector('.empty-text').hidden = true;
  }
  async function run(action, settings, usedFile) {
    if (pending || recorder) return;
    if (!usedFile) { status.textContent = '请先选取或录制音频。'; return; }
    if (action === 'question' && !settings.question) { status.textContent = '请输入关于这段录音的问题。'; el.question.focus(); return; }
    if (action === 'critique' && !settings.script) { status.textContent = '请先填写试音原稿。'; el.script.focus(); return; }
    const control = pending = new AbortController();
    const cancel = () => control.abort();
    ctx.signal.addEventListener('abort', cancel, { once: true });
    render();
    status.textContent = action === 'demo' ? '正在生成示范…' : '正在听取录音…';
    try {
      const formData = new FormData();
      formData.set('file', usedFile);
      formData.set('action', action);
      for (const [key, value] of Object.entries(settings)) formData.set(key, value);
      const response = await protectedFetch('/api/studio/review', { method: 'POST', body: formData, signal: control.signal });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || '分析失败，请重试。');
      if (control.signal.aborted) return;
      appendResult(action, settings, data, usedFile);
      if (action === 'question') lastExchange = (settings.question + '\n' + data.text).slice(-4000);
      status.textContent = '已完成。';
    } catch (error) { status.textContent = control.signal.aborted ? '已取消。' : error.message; }
    finally { ctx.signal.removeEventListener('abort', cancel); pending = null; render(); }
  }
  el.cancel.onclick = () => pending?.abort();
  form.onsubmit = event => {
    event.preventDefault();
    const action = el.action.value;
    void run(action, { question: el.question.value.trim(), script: action === 'critique' ? el.script.value.trim() : '',
      context: action === 'question' ? lastExchange : '', output: el.spoken.checked && ctx.can('tts.openai') && action !== 'critique' ? 'audio' : 'text' }, file);
  };
  container.addEventListener('studio-hidden', () => {
    if (recorder) stopRecording('已停止录音。');
    container.querySelectorAll('audio').forEach(player => player.pause());
  });
  ctx.signal.addEventListener('abort', () => {
    stopRecording();
    container.querySelectorAll('audio').forEach(player => player.pause());
    for (const url of urls) URL.revokeObjectURL(url);
    urls.clear();
    results.replaceChildren();
    file = null;
  }, { once: true });
  render();
}
