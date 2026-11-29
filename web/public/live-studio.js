import { protectedFetch } from './session.js';

const languages = { en: '英语', zh: '中文', ja: '日语', ko: '韩语', fr: '法语', de: '德语', es: '西班牙语', pt: '葡萄牙语',
  it: '意大利语', ru: '俄语', hi: '印地语', id: '印度尼西亚语', vi: '越南语' };
const modes = { captions: '实时字幕', translation: '同声传译', rehearsal: '角色对练' };

async function post(path, body, signal) {
  const response = await protectedFetch('/api/studio/live/' + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal,
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || '请求未完成，请重试。');
  return result;
}

function waitForIce(peer, signal) {
  if (peer.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve, reject) => {
    function finish(error) {
      clearTimeout(timer);
      peer.removeEventListener('icegatheringstatechange', change);
      signal.removeEventListener('abort', cancel);
      if (error) reject(error); else resolve();
    }
    function change() { if (peer.iceGatheringState === 'complete') finish(); }
    function cancel() { finish(signal.reason); }
    const timer = setTimeout(() => finish(new Error('网络协商超时，请检查网络后重新连接。')), 10_000);
    peer.addEventListener('icegatheringstatechange', change);
    signal.addEventListener('abort', cancel, { once: true });
    if (signal.aborted) cancel(); else change();
  });
}

// Realtime transcription completion events may arrive in a different order from microphone turns.
export function captionRows() {
  const rows = new Map();
  function update(event) {
    const id = event.item_id;
    if (!id) return;
    const row = rows.get(id) || { text: '', done: false, previous: undefined };
    if (event.type === 'input_audio_buffer.committed') row.previous = event.previous_item_id ?? null;
    else if (event.type.endsWith('.completed')) { row.text = event.transcript ?? ''; row.done = true; }
    else if (!row.done) row.text += event.delta ?? '';
    rows.set(id, row);
  }
  function value() {
    const ordered = [], seen = new Set();
    function append(id) {
      if (seen.has(id) || !rows.has(id)) return;
      seen.add(id);
      const row = rows.get(id);
      append(row.previous);
      if (row.text) ordered.push(row.text);
    }
    for (const id of rows.keys()) append(id);
    return ordered.join('\n');
  }
  return { update, value };
}

export function liveToolRunner(ctx, signal, send) {
  const seen = new Set();
  return async event => {
    const item = event.event?.item;
    if (event.type !== 'response.event' || event.event?.type !== 'response.output_item.done' ||
        item?.type !== 'function_call' || !item.call_id || seen.has(item.call_id)) return;
    seen.add(item.call_id);
    let output;
    try {
      const args = JSON.parse(item.arguments);
      if (!Number.isSafeInteger(args?.line) || args.line < 1) throw new Error('请选择有效的台词序号。');
      if (item.name === 'redub_line') {
        if (typeof args.instructions !== 'string' || !args.instructions.trim() || args.instructions.length > 1000) throw new Error('重配指导无效。');
        await ctx.redubLine({ line: args.line, instructions: args.instructions, signal });
      } else if (item.name === 'play_line') {
        await ctx.playLine({ line: args.line, signal });
      } else throw new Error('这项编辑操作不可用。');
      output = { ok: true, line: args.line };
    } catch (error) {
      output = { ok: false, error: error.message };
    }
    if (signal.aborted) return;
    send({ type: 'response.item.create', item: { type: 'function_call_output', call_id: item.call_id, output: JSON.stringify(output) } });
    send({ type: 'response.create' });
  };
}

// gpt-live-transcribe uses manual commits. Detect a pause locally without recording a second copy.
function startTurnDetection(run) {
  const context = run.context;
  const analyser = context.createAnalyser();
  analyser.fftSize = 2048;
  const samples = new Float32Array(analyser.fftSize);
  const source = context.createMediaStreamSource(run.stream);
  source.connect(analyser);
  let lastSpeech = 0, started = 0;
  run.turnTimer = setInterval(() => {
    if (run.stopping) return;
    analyser.getFloatTimeDomainData(samples);
    let power = 0;
    for (const value of samples) power += value * value;
    const now = performance.now();
    if (Math.sqrt(power / samples.length) > 0.012) {
      if (!started) started = now;
      lastSpeech = now;
      run.hasSpeech = true;
    }
    if (run.hasSpeech && (now - lastSpeech > 750 || now - started > 20_000)) {
      run.commit();
      started = 0;
    }
  }, 100);
}

function displayCaption(node, text, append) {
  const following = node.scrollHeight - node.scrollTop - node.clientHeight < 40;
  if (append) node.append(document.createTextNode(text));
  else node.textContent = text;
  if (following) node.scrollTop = node.scrollHeight;
}

export function transcriptDownload(mode, source, target) {
  if (mode === 'translation') return '原文\n' + source + '\n\n译文\n' + target + '\n';
  if (mode === 'rehearsal') return '我的台词\n' + source + '\n\n对练搭档\n' + target + '\n';
  return source + '\n';
}

export function mountLive(container, ctx = {}) {
  container.classList.add('live-studio');
  container.innerHTML = `
    <section class="live-controls">
      <div class="live-field"><label for="live-mode">工作模式</label><select id="live-mode"></select></div>
      <div class="live-field" data-part="delay"><label for="live-delay">出字延迟</label><select id="live-delay">
        <option value="minimal">最快</option><option value="low" selected>快</option><option value="medium">均衡</option>
        <option value="high">较稳</option><option value="xhigh">最稳</option></select></div>
      <div class="live-field" data-part="terms"><label for="live-terms">专有名词提示</label>
        <input id="live-terms" placeholder="人名、地名、产品名，用逗号分隔"></div>
      <div class="live-field" data-part="codes"><label for="live-codes">预期输入语言</label>
        <input id="live-codes" placeholder="自动识别，或填写 zh, en"></div>
      <div class="live-field" data-part="language" hidden><label for="live-language">翻译为</label><select id="live-language"></select></div>
      <div class="live-field" data-part="voice" hidden><label for="live-voice">对练音色</label><select id="live-voice"></select></div>
      <div class="live-field live-wide" data-part="custom-voice" hidden><label for="live-voice-id">已有的 Live 音色 ID</label>
        <input id="live-voice-id" maxlength="126" placeholder="voice_…"></div>
      <div class="live-field live-wide" data-part="scene" hidden><label for="live-scene">角色和情境</label>
        <textarea id="live-scene" rows="2" maxlength="1500" placeholder="例如，你是播客主持人，和我排练一段关于城市声音的访谈。"></textarea></div>
      <div class="live-actions live-wide"><button type="button" class="live-start">开启麦克风</button>
        <button type="button" class="live-stop" disabled>结束</button><span class="live-status" role="status"></span></div>
      <p class="live-hint live-wide">开启后，麦克风音频将发送至 OpenAI。对练及同传的播放声音由 AI 生成。</p>
      <audio class="live-output live-wide" controls autoplay hidden></audio>
      <div class="live-captions live-wide"><div><h3 data-part="source-label">字幕</h3><pre data-part="source"></pre><textarea data-part="source-edit" aria-label="编辑原文或字幕" rows="5" hidden></textarea></div>
        <div data-part="target-box" hidden><h3 data-part="target-label"></h3><pre data-part="target"></pre><textarea data-part="target-edit" aria-label="编辑译文或对练台词" rows="5" hidden></textarea></div></div>
      <div data-part="transcript-actions" class="live-actions live-wide" hidden><button type="button" data-part="download">下载文字稿</button><span class="live-hint">可在上方直接修改文字。</span></div>
    </section>
    <section class="live-designer" hidden><h3>设计角色音色</h3><p class="live-hint">用文字描述成年角色的声音。创建后的音色可在 GPT-Live 对练中复用。</p>
      <form><label>角色名称<input name="name" maxlength="256" required placeholder="例如，午夜电台主持人"></label>
        <label>音色描述<textarea name="prompt" rows="3" maxlength="2000" required placeholder="低音区、温暖略带沙哑，说普通话，节奏舒缓。"></textarea></label>
        <button type="submit">创建角色音色</button><span class="live-design-status" role="status"></span></form>
      <ul class="live-voices"></ul></section>`;
  const el = selector => container.querySelector(selector);
  const part = key => el('[data-part="' + key + '"]');
  const mode = el('#live-mode'), voice = el('#live-voice'), scene = el('#live-scene'), language = el('#live-language');
  const audio = el('.live-output'), start = el('.live-start'), stop = el('.live-stop'), status = el('.live-status');
  const delay = el('#live-delay'), terms = el('#live-terms'), codes = el('#live-codes');
  const voiceId = el('#live-voice-id');
  const controls = [mode, voice, voiceId, scene, language, delay, terms, codes, start];
  const available = Boolean(ctx.config?.openai?.available);
  start.disabled = !available;
  const stt = ctx.can('stt.openai'), tts = ctx.can('tts.openai');
  const options = stt && tts ? Object.keys(modes) : stt ? ['captions'] : [];
  for (const id of options) mode.add(new Option(modes[id], id));
  for (const [id, label] of Object.entries(languages)) language.add(new Option(label, id));
  el('.live-controls').hidden = !options.length;
  let voices = [...(ctx.config?.openai?.designedVoices || [])];
  function renderVoices(selected) {
    voice.replaceChildren(new Option('Marin', 'marin'));
    const list = el('.live-voices');
    list.replaceChildren();
    for (const v of voices) {
      voice.add(new Option(v.name, v.id));
      const item = document.createElement('li'), id = document.createElement('code');
      id.textContent = v.id;
      item.append(document.createTextNode(v.name + ' '), id);
      list.append(item);
    }
    voice.add(new Option('使用已有音色 ID…', 'custom'));
    if (selected) voice.value = selected;
    part('custom-voice').hidden = mode.value !== 'rehearsal' || voice.value !== 'custom';
  }
  renderVoices();
  function editTranscript(enable) {
    const editing = enable && Boolean(part('source').textContent || part('target').textContent);
    for (const name of ['source', 'target']) {
      const preview = part(name), editor = part(name + '-edit');
      if (editing) editor.value = preview.textContent;
      preview.hidden = editing;
      editor.hidden = !editing;
    }
    part('transcript-actions').hidden = !editing;
  }
  part('download').onclick = () => {
    const content = transcriptDownload(mode.value, part('source-edit').value, part('target-edit').value);
    const url = URL.createObjectURL(new Blob([content], { type: 'text/plain;charset=utf-8' }));
    const link = document.createElement('a'); link.href = url; link.download = modes[mode.value] + '.txt';
    container.append(link); link.click(); link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  function renderMode(clear) {
    const isTranslation = mode.value === 'translation', isRehearsal = mode.value === 'rehearsal';
    for (const field of ['delay', 'terms', 'codes']) part(field).hidden = mode.value !== 'captions';
    part('language').hidden = !isTranslation;
    part('scene').hidden = part('voice').hidden = !isRehearsal;
    part('custom-voice').hidden = !isRehearsal || voice.value !== 'custom';
    part('target-box').hidden = mode.value === 'captions';
    part('source-label').textContent = isTranslation ? '原文' : isRehearsal ? '我的台词' : '字幕';
    part('target-label').textContent = isTranslation ? '译文' : '对练搭档';
    if (clear) {
      part('source').textContent = part('target').textContent = '';
      editTranscript(false); status.textContent = '';
    }
  }
  mode.addEventListener('change', () => renderMode(true));
  voice.addEventListener('change', () => renderMode(false));
  renderMode(false);
  let current;
  const designer = el('.live-designer');
  designer.hidden = !ctx.can('voices.manage');
  let creating;
  designer.querySelector('button').disabled = !available;
  designer.querySelector('form').addEventListener('submit', async event => {
    event.preventDefault();
    if (creating || !available) return;
    const form = event.currentTarget, button = form.querySelector('button'), message = el('.live-design-status');
    const controller = new AbortController();
    creating = controller; button.disabled = true; message.textContent = '正在创建…';
    try {
      const data = new FormData(form);
      const v = await post('voices', { name: data.get('name'), prompt: data.get('prompt') }, controller.signal);
      controller.signal.throwIfAborted();
      voices = [...voices.filter(existing => existing.id !== v.id), v];
      renderVoices(v.id);
      message.textContent = '角色已创建，可用于对练。';
    } catch (error) { if (!controller.signal.aborted) message.textContent = error.message; }
    finally { creating = undefined; button.disabled = !available; }
  });

  function reset(run, message) {
    if (current !== run) return;
    current = undefined;
    run.ctrl.abort();
    clearTimeout(run.timer); clearTimeout(run.drainTimer); clearInterval(run.turnTimer);
    run.stream?.getTracks().forEach(track => track.stop());
    if (run.context) void run.context.close().catch(() => {});
    run.channel?.close(); run.peer?.close();
    audio.pause(); audio.srcObject = null; audio.hidden = true;
    controls.forEach(control => { control.disabled = false; });
    start.disabled = !available;
    if (!ctx.signal?.aborted) editTranscript(true);
    stop.disabled = true;
    status.textContent = message;
  }

  function end() {
    const run = current;
    if (!run || run.stopping) return;
    if (!run.ready) { reset(run, '连接已取消。'); return; }
    run.stopping = true; stop.disabled = true;
    run.stream.getAudioTracks().forEach(track => { track.enabled = false; });
    status.textContent = '正在结束…';
    if (run.mode === 'captions') {
      run.commit();
      if (!run.pending) { reset(run, '已结束。'); return; }
    } else if (run.mode === 'rehearsal') {
      run.send({ type: 'session.close' });
    } else {
      // Translation's WebRTC transport has no explicit flush event. Allow queued output to drain.
      run.armDrain = () => {
        clearTimeout(run.drainTimer);
        run.drainTimer = setTimeout(() => reset(run, '已结束。'), 4000);
      };
      run.armDrain();
      run.timer = setTimeout(() => reset(run, '已结束。'), 15_000);
      return;
    }
    run.timer = setTimeout(() => reset(run, '已断开，未收到最后一段的完成确认。'), 12_000);
  }
  stop.addEventListener('click', end);
  async function begin() {
    if (current || !available) return;
    if (!window.RTCPeerConnection || !navigator.mediaDevices?.getUserMedia) {
      status.textContent = '当前环境无法使用 WebRTC 麦克风，请通过 HTTPS 或 localhost 在浏览器中打开。'; return;
    }
    if (mode.value === 'rehearsal' && voice.value === 'custom' && !/^voice_[A-Za-z0-9_-]{1,120}$/.test(voiceId.value.trim())) {
      status.textContent = '请填写有效的 Live 音色 ID。'; voiceId.focus(); return;
    }
    const run = { ctrl: new AbortController(), mode: mode.value, rows: captionRows(), pending: 0, hasSpeech: false };
    current = run;
    controls.forEach(control => { control.disabled = true; });
    stop.disabled = false;
    part('source').textContent = part('target').textContent = '';
    editTranscript(false);
    status.textContent = '等待麦克风授权…';
    try {
      if (run.mode === 'captions') {
        run.context = new AudioContext();
        await run.context.resume();
      }
      const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 } });
      if (current !== run) { stream.getTracks().forEach(track => track.stop()); return; }
      run.stream = stream;
      status.textContent = '连接 OpenAI…';
      const peer = run.peer = new RTCPeerConnection();
      const track = stream.getAudioTracks()[0];
      track.addEventListener('ended', () => reset(run, '麦克风已断开。'), { once: true });
      peer.addTrack(track, stream);
      peer.addEventListener('track', event => {
        if (current !== run || run.mode === 'captions') return;
        audio.hidden = false; audio.srcObject = new MediaStream([event.track]);
        void audio.play().catch(() => { if (current === run) status.textContent = '点击播放器收听声音。'; });
      });
      peer.addEventListener('connectionstatechange', () => {
        if (peer.connectionState === 'failed') reset(run, '实时连接已断开，请重新开始。');
      });
      const channel = run.channel = peer.createDataChannel('oai-events');
      run.send = value => { if (channel.readyState === 'open') channel.send(JSON.stringify(value)); };
      run.commit = () => {
        if (!run.hasSpeech) return;
        run.hasSpeech = false;
        run.pending++;
        run.send({ type: 'input_audio_buffer.commit' });
      };
      const finishTool = liveToolRunner(ctx, run.ctrl.signal, run.send);
      function ready() {
        if (run.ready || current !== run) return;
        run.ready = true; clearTimeout(run.timer);
        status.textContent = '麦克风已开启';
        if (run.mode === 'captions') startTurnDetection(run);
      }
      channel.onopen = () => { if (run.mode !== 'rehearsal') ready(); };
      channel.onclose = () => reset(run, run.stopping ? '已结束。' : '实时会话已断开。');
      channel.onmessage = ({ data }) => {
        if (current !== run) return;
        let event;
        try { event = JSON.parse(data); } catch { return; }
        switch (event.type) {
          case 'session.started': ready(); break;
          case 'error':
          case 'conversation.item.input_audio_transcription.failed':
            reset(run, '实时服务返回错误：' + (event.error?.message || event.error?.code || '请重新连接。')); break;
          case 'session.closed': reset(run, '已结束。'); break;
          case 'input_audio_buffer.committed':
          case 'conversation.item.input_audio_transcription.delta':
          case 'conversation.item.input_audio_transcription.completed':
            run.rows.update(event);
            displayCaption(part('source'), run.rows.value(), false);
            if (event.type.endsWith('.completed')) {
              run.pending = Math.max(0, run.pending - 1);
              if (run.stopping && !run.pending) reset(run, '已结束。');
            }
            break;
          case 'session.input_transcript.delta': displayCaption(part('source'), event.delta || '', true); break;
          case 'session.output_transcript.delta':
            displayCaption(part('target'), event.delta || '', true);
            run.armDrain?.();
            break;
          case 'response.event': void finishTool(event).catch(() => reset(run, '编辑指令未能完成。')); break;
        }
      };
      await peer.setLocalDescription(await peer.createOffer());
      await waitForIce(peer, run.ctrl.signal);
      const options = { mode: run.mode, sdp: peer.localDescription.sdp };
      if (run.mode === 'captions') {
        const entries = text => [...new Set(text.split(/[,，、;；\r\n]+/).map(v => v.trim()).filter(Boolean))];
        options.delay = delay.value;
        options.keywords = entries(terms.value);
        options.languages = entries(codes.value.toLowerCase());
      } else if (run.mode === 'translation') options.language = language.value;
      else {
        options.scene = scene.value; options.voice = voice.value === 'custom' ? voiceId.value.trim() : voice.value;
        options.voicePrompt = voices.find(v => v.id === voice.value)?.prompt;
      }
      const result = await post('session', options, run.ctrl.signal);
      run.ctrl.signal.throwIfAborted();
      run.timer = setTimeout(() => reset(run, '实时连接未就绪，请检查网络后重试。'), 20_000);
      await peer.setRemoteDescription({ type: 'answer', sdp: result.sdp });
    } catch (error) {
      if (current === run) reset(run, error.name === 'NotAllowedError' ? '麦克风未获授权，请在浏览器中允许访问。' : error.message);
    }
  }
  start.addEventListener('click', begin);
  function leave() {
    if (current) {
      if (current.mode === 'rehearsal' && current.channel?.readyState === 'open') current.send({ type: 'session.close' });
      reset(current, '会话已结束。');
    }
    creating?.abort();
  }
  container.addEventListener('studio-hidden', leave);
  window.addEventListener('pagehide', leave, { signal: ctx.signal });
  ctx.signal?.addEventListener('abort', leave, { once: true });
  return leave;
}
