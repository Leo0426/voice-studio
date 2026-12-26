import { protectedFetch } from './session.js';

export function confirmStudio(container, message, action) {
  const dialog = document.createElement('dialog');
  dialog.className = 'studio-confirm card';
  dialog.innerHTML = '<form method="dialog"><p></p><div class="actions"><button class="secondary" value="cancel" autofocus>取消</button><button class="primary" value="ok"></button></div></form>';
  dialog.querySelector('p').textContent = message;
  dialog.querySelector('[value=ok]').textContent = action;
  container.append(dialog);
  return new Promise(resolve => {
    dialog.onclose = () => { dialog.remove(); resolve(dialog.returnValue === 'ok'); };
    dialog.showModal();
  });
}

export function mountProjects(container, kind, { signal, capture, restore, clear, saved, removed }) {
  const path = '/api/studio/projects/' + kind;
  const panel = document.createElement('div');
  panel.className = 'project-panel';
  panel.innerHTML = `<div class="project-tools">
    <label>项目名称<input maxlength="100" placeholder="未命名项目"></label>
    <button class="secondary" data-action="save">保存项目</button>
    <button class="secondary" data-action="copy" hidden>另存副本</button>
    <button class="text-button" data-action="new">新建</button>
    <label>我的项目<select></select></label>
    <button class="secondary" data-action="open">打开</button>
    <button class="secondary" data-action="cancel-open" hidden>取消打开</button>
    <button class="text-button" data-action="delete">删除所选</button>
    <button class="text-button" data-action="reload">刷新</button>
    </div><p class="hint" role="status"></p>`;
  const editor = container.firstElementChild;
  container.prepend(panel);
  const title = panel.querySelector('input'), list = panel.querySelector('select'), status = panel.querySelector('p');
  const button = action => panel.querySelector('[data-action="' + action + '"]');
  let current, opening, projects = [], busy = false, locked = false, dirty = false;
  const cancelOpen = button('cancel-open');
  const stopOpening = () => opening?.abort();
  cancelOpen.onclick = stopOpening;
  signal.addEventListener('abort', stopOpening, { once: true });
  function say(message, error = false) {
    status.textContent = message;
    status.classList.toggle('error', error);
  }
  function update() {
    panel.querySelectorAll('button,input,select').forEach(el => { el.disabled = busy || locked; });
    cancelOpen.hidden = cancelOpen.disabled = !opening;
    button('copy').hidden = !current;
    if (!list.value) button('open').disabled = button('delete').disabled = true;
  }
  function render(id) {
    list.replaceChildren(new Option(projects.length ? '选择已保存的项目' : '暂无项目', ''));
    for (const item of projects) list.add(new Option(item.title + ' · ' + new Date(item.updated).toLocaleString(), item.id));
    list.value = id || '';
    update();
  }
  function changed() {
    if (busy) return;
    dirty = true;
    say('有未保存的更改');
  }
  function reset(item = null) {
    current = item; dirty = false; title.value = item?.title || ''; list.value = item?.id || ''; say(''); update();
  }
  title.oninput = changed;
  list.onchange = update;
  window.addEventListener('beforeunload', event => {
    if (dirty) { event.preventDefault(); event.returnValue = true; }
  }, { signal });
  async function request(id, method = 'GET', input) {
    const requestSignal = opening?.signal ?? signal;
    const res = await protectedFetch(path + (id ? '/' + id : ''), {
      method, signal: requestSignal, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
    });
    const data = await res.json();
    if (!res.ok) throw Object.assign(new Error(data.error || '项目操作失败。'), { status: res.status });
    requestSignal.throwIfAborted();
    return data;
  }
  async function exclusive(work) {
    if (locked || busy) throw new Error('请先完成当前项目操作。');
    busy = true; editor.inert = true; update();
    try { return await work(); }
    finally { busy = false; editor.inert = false; update(); }
  }
  async function run(work) {
    try { await exclusive(work); }
    catch (error) { if (!signal.aborted) say(error.message, true); }
  }
  async function write(content, name, existing) {
    const item = await request(existing?.id, 'POST', {
      title: name.replace(/[\p{Cc}]/gu, ' ').slice(0, 100), revision: existing?.revision, content,
    });
    projects = [item, ...projects.filter(entry => entry.id !== item.id)];
    return item;
  }
  function saveCopies(work) {
    return exclusive(async () => {
      initial = false;
      let selected = list.value;
      try {
        return await work(async (content, name, active) => {
          const preferred = active && title.value.trim() !== current?.title ? title.value.trim() : '';
          const base = preferred || name;
          let next = base, n = 1;
          while (projects.some(item => item.title === next)) {
            const suffix = ' (' + ++n + ')';
            next = base.slice(0, 100 - suffix.length) + suffix;
          }
          const item = await write(content, next);
          if (active) {
            reset(item); selected = item.id;
            say('已从批量转写另存为个人项目。');
          }
          return item;
        });
      } finally { if (!signal.aborted) render(selected); }
    });
  }
  const canReplace = () => !dirty || confirmStudio(container, '当前修改尚未保存，继续将丢弃这些修改。', '丢弃修改');
  for (const action of ['save', 'copy']) button(action).onclick = () => run(async () => {
    const content = capture();
    const existing = action === 'save' ? current : null;
    const name = title.value.trim() || content.filename || content.script?.trim().split('\n')[0].slice(0, 30) || '未命名项目';
    say('正在保存…');
    current = await write(content, name, existing);
    saved?.(current);
    title.value = current.title; dirty = false; render(current.id);
    say('已保存到个人账号 · ' + new Date(current.updated).toLocaleTimeString());
  });
  button('open').onclick = () => run(async () => {
    if (!await canReplace() || signal.aborted) return;
    opening = new AbortController();
    update(); say('正在读取项目…');
    try {
      const { content, ...item } = await request(list.value);
      const note = await restore(content, {
        signal: opening.signal,
        progress: (n, total) => say('正在读取项目录音 ' + n + ' / ' + total),
      });
      current = item; title.value = item.title; dirty = false;
      projects = projects.map(p => p.id === item.id ? item : p);
      render(item.id);
      say(note || '已打开项目。');
    } catch (error) {
      if (!opening.signal.aborted) throw error;
      say('已取消打开，当前稿件保持不变。');
    } finally { opening = undefined; }
  });
  button('new').onclick = () => run(async () => {
    if (await canReplace()) { clear(); reset(); }
  });
  button('delete').onclick = () => run(async () => {
    const item = projects.find(p => p.id === list.value);
    if (!await confirmStudio(container, '删除项目「' + item.title + '」？个人任务历史将保留。', '删除项目')) return;
    await request(item.id, 'DELETE', { revision: item.revision });
    projects = projects.filter(p => p.id !== item.id);
    removed?.(item.id);
    if (item.id === current?.id) { current = null; dirty = true; }
    render(current?.id); say('已删除保存的项目，当前编辑内容仍在页面中。');
  });
  button('reload').onclick = () => run(async () => {
    projects = (await request()).projects;
    render(current?.id); say(dirty ? '有未保存的更改' : '列表已更新。');
  });
  render();
  let initial = true;
  request().then(data => { if (initial) { projects = data.projects; render(current?.id); } })
    .catch(() => { if (initial && !signal.aborted) say('未能读取项目，请刷新列表。', true); });
  panel.addEventListener('click', event => { if (event.target.closest('button')) initial = false; }, true);
  return { changed, reset, saveCopies, lock(value) { locked = value; update(); }, get busy() { return busy; }, get dirty() { return dirty; } };
}
