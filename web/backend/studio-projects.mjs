import { randomUUID } from 'node:crypto';

function fail(status, message) { throw Object.assign(new Error(message), { status }); }

const permissions = { dubbing: ['tts.local', 'tts.openai'], transcript: ['stt.local', 'stt.openai'] };
const string = (value, max) => typeof value === 'string' && value.length <= max;
const identifier = value => string(value, 36) && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);

function checkedVersions(line) {
  if (line.versions === undefined) return;
  if (!Array.isArray(line.versions) || line.versions.length > 9) fail(400, '每句最多保留 9 个历史版本。');
  const tasks = new Set([line.task]);
  return line.versions.map(record => {
    if (!record || !identifier(record.task) || tasks.has(record.task) || !string(record.model, 128) ||
        !string(record.voice, 128) || !string(record.text, 16000) || !record.text.trim() ||
        !string(record.instructions, 4000) || !string(record.spoken, 16000) || !record.spoken.trim() ||
        (record.transcript != null && !string(record.transcript, 32000))) fail(400, '历史录音引用或参数无效。');
    tasks.add(record.task);
    const { task, text, spoken, instructions, voice, model, transcript } = record;
    return { task, text, spoken, instructions, voice, model, transcript };
  });
}

function validate(kind, data) {
  const invalid = () => fail(400, '项目内容无效，请检查稿件和设置。');
  if (!data || data.version !== 1) invalid();
  if (kind === 'dubbing') {
    if (!string(data.script, 500000) || !data.script.trim() || !string(data.model, 128) ||
        !string(data.dictionary, 16000) || !Array.isArray(data.lines) || data.lines.length > 5000) invalid();
    if (data.aligned !== undefined && typeof data.aligned !== 'boolean') invalid();
    const voices = new Map();
    let previous = -1;
    const hasSlots = Boolean(data.lines[0]?.slot);
    if (data.aligned && !hasSlots) invalid();
    for (const line of data.lines) {
      if (!line || !string(line.role, 64) || !string(line.text, 16000) || !string(line.voice, 128) ||
          !string(line.instructions, 4000) || !Number.isInteger(line.pause) || line.pause < 0 || line.pause > 10000 ||
          (line.task != null && !identifier(line.task)) || (line.transcript != null && !string(line.transcript, 32000))) invalid();
      if (voices.has(line.role) && voices.get(line.role) !== line.voice) invalid();
      if (hasSlots !== Boolean(line.slot)) invalid();
      if (hasSlots) {
        const { start, end } = line.slot;
        if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start < previous || start >= end || end > 86400000) invalid();
        previous = start;
      }
      voices.set(line.role, line.voice);
    }
    const { version, script, model, dictionary } = data;
    const lines = data.lines.map(line => {
      const { role, text, voice, instructions, pause, task, transcript, slot } = line;
      return { role, text, voice, instructions, pause, task, transcript, versions: checkedVersions(line),
        ...(slot && { slot: { start: slot.start, end: slot.end } }) };
    });
    return { version, script, model, dictionary, lines, ...(hasSlots && { aligned: Boolean(data.aligned) }) };
  } else {
    if (!string(data.filename, 512) || !Array.isArray(data.rows) || !data.rows.length || data.rows.length > 50000 ||
        typeof data.timed !== 'boolean') invalid();
    let previous = -1;
    for (const row of data.rows) {
      if (!row || !string(row.text, 500000) || !row.text.trim()) invalid();
      if (data.timed && (!string(row.speaker, 128) || !Number.isFinite(row.start) || !Number.isFinite(row.end) ||
          row.start < 0 || Math.round(row.start * 1000) < previous || row.end > 86400 || Math.round(row.start * 1000) >= Math.round(row.end * 1000))) invalid();
      if (data.timed) previous = Math.round(row.start * 1000);
    }
    const { version, filename, timed } = data;
    const rows = data.rows.map(({ text, speaker, start, end }) => timed ? { text, speaker, start, end } : { text });
    return { version, filename, timed, rows };
  }
}

export function createStudioProjects({ db, transaction, readSnapshot, requirePermissions, now }) {
  transaction(() => db.exec(`
    CREATE TABLE IF NOT EXISTS studio_projects (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      kind TEXT NOT NULL, title TEXT NOT NULL, revision INTEGER NOT NULL, updated INTEGER NOT NULL, content TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS projects_by_owner ON studio_projects(owner,kind,updated DESC);
  `));
  function owner(token, kind) {
    const session = requirePermissions(token);
    if (!Object.hasOwn(permissions, kind)) fail(400, '项目类型无效。');
    if (!permissions[kind].some(p => session.permissions.includes(p))) fail(403, '当前账号没有此工作室权限。');
    return session.user.id;
  }
  function find(user, kind, id) {
    const row = db.prepare('SELECT id,title,revision,updated,content FROM studio_projects WHERE owner=? AND kind=? AND id=?').get(user, kind, id);
    if (!row) fail(404, '找不到这个项目，请刷新列表。');
    return row;
  }
  return {
    readProjects(token, kind, id) {
      return readSnapshot(() => {
        const user = owner(token, kind);
        if (!id) return { projects: db.prepare('SELECT id,title,revision,updated FROM studio_projects WHERE owner=? AND kind=? ORDER BY updated DESC,rowid DESC').all(user, kind) };
        const row = find(user, kind, id);
        return { ...row, content: JSON.parse(row.content) };
      });
    },
    writeProject(token, kind, id, input, remove) {
      return transaction(() => {
        const user = owner(token, kind);
        if (id && find(user, kind, id).revision !== input.revision) fail(409, '项目已有更新，请另存副本或重新打开。');
        if (remove) {
          db.prepare('DELETE FROM studio_projects WHERE owner=? AND kind=? AND id=?').run(user, kind, id);
          return { ok: true };
        }
        if (!string(input.title, 100) || !input.title.trim() || /[\p{Cc}]/u.test(input.title)) fail(400, '请填写 1 至 100 个字符的项目名。');
        const data = validate(kind, input.content);
        const title = input.title.trim(), updated = now(), revision = id ? input.revision + 1 : 1;
        const content = JSON.stringify(data);
        if (id) {
          db.prepare('UPDATE studio_projects SET title=?,updated=?,revision=?,content=? WHERE owner=? AND kind=? AND id=?')
            .run(title, updated, revision, content, user, kind, id);
        } else {
          if (db.prepare('SELECT count(*) AS n FROM studio_projects WHERE owner=? AND kind=?').get(user, kind).n >= 100) fail(409, '此类项目已达 100 个，请先清理旧项目。');
          id = randomUUID();
          db.prepare('INSERT INTO studio_projects VALUES (?,?,?,?,?,?,?)').run(id, user, kind, title, revision, updated, content);
        }
        return { id, title, updated, revision };
      });
    },
  };
}
