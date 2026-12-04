export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const projectFields = 'id, title, files, turns, revision';
const maxProjects = 10;
const maxSavedTurns = 20;
const leaseMs = 180_000;

function decode(row) {
  return row && { ...row, files: JSON.parse(row.files), turns: JSON.parse(row.turns) };
}

export async function listProjects(db, owner) {
  const { results } = await db.prepare(
    'SELECT id, title, revision FROM projects WHERE owner = ? AND deleted_at IS NULL ORDER BY updated_at DESC, rowid DESC',
  ).bind(owner).all();
  return results;
}

export async function getProject(db, owner, id) {
  const project = await db.prepare(
    `SELECT ${projectFields} FROM projects WHERE owner = ? AND id = ? AND deleted_at IS NULL`,
  ).bind(owner, id).first();
  if (!project) throw new HttpError(404, '找不到这个项目。');
  return decode(project);
}

export async function createProject(db, owner, example) {
  const id = crypto.randomUUID();
  const row = await db.prepare(`
    INSERT INTO projects (id, owner, title, files, updated_at)
    SELECT ?, ?, ?, ?, ? WHERE (SELECT count(*) FROM projects WHERE owner = ? AND deleted_at IS NULL) < ?
    RETURNING ${projectFields}
  `).bind(id, owner, example ? '报价计算器示例' : '新项目',
    JSON.stringify(example ?? {}), Date.now(), owner, maxProjects).first();
  if (!row) throw new HttpError(429, '此浏览器最多可保存 10 个项目，请打开已有项目。');
  return decode(row);
}

export async function deleteProject(db, owner, id) {
  const now = Date.now();
  const deleted = await db.prepare(`
    UPDATE projects SET deleted_at = coalesce(deleted_at, ?), lock_id = NULL, lock_until = 0
    WHERE id = ? AND owner = ? AND lock_until <= ?
    RETURNING id
  `).bind(now, id, owner, now).first();
  if (deleted) return;
  await getProject(db, owner, id);
  throw new HttpError(409, '此项目正在生成，请等本轮结束再删除。');
}

export async function restoreProject(db, owner, id) {
  const project = await db.prepare(`
    UPDATE projects SET deleted_at = NULL, updated_at = ?
    WHERE id = ? AND owner = ? AND (
      deleted_at IS NULL OR (SELECT count(*) FROM projects WHERE owner = ? AND deleted_at IS NULL) < ?
    )
    RETURNING ${projectFields}
  `).bind(Date.now(), id, owner, owner, maxProjects).first();
  if (project) return decode(project);
  const deleted = await db.prepare('SELECT id FROM projects WHERE id = ? AND owner = ?').bind(id, owner).first();
  if (!deleted) throw new HttpError(404, '找不到这个项目。');
  throw new HttpError(429, '项目已满，请先删除一个项目再撤销。');
}

export async function claimProject(db, owner, id) {
  const requestId = crypto.randomUUID();
  const now = Date.now();
  const row = await db.prepare(`
    UPDATE projects SET lock_id = ?, lock_until = ?
    WHERE id = ? AND owner = ? AND deleted_at IS NULL AND lock_until <= ?
    RETURNING ${projectFields}
  `).bind(requestId, now + leaseMs, id, owner, now).first();
  if (row) return { ...decode(row), requestId };
  await getProject(db, owner, id);
  throw new HttpError(409, '此项目正在构建，请稍后重试。');
}

export async function recordTurn(db, owner, project, turn, result) {
  const title = project.title === '新项目' ? Array.from(turn.prompt).slice(0, 22).join('') : project.title;
  const turns = [...project.turns, turn].slice(-maxSavedTurns);
  const saved = await db.prepare(`
    UPDATE projects SET title = ?, files = ?, turns = ?, revision = revision + 1,
      updated_at = ?, lock_id = NULL, lock_until = 0
    WHERE id = ? AND owner = ? AND deleted_at IS NULL AND lock_id = ? AND revision = ?
    RETURNING title, revision
  `).bind(title, JSON.stringify(result?.files ?? project.files), JSON.stringify(turns), Date.now(),
    project.id, owner, project.requestId, project.revision).first();
  if (!saved) throw new HttpError(409, '项目已被更新，请重新打开后重试。');
  return saved;
}
