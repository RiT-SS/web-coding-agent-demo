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
const previewLeaseMs = 60_000;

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

export async function listVersions(db, owner, id) {
  await getProject(db, owner, id);
  const { results } = await db.prepare(`
    SELECT v.revision FROM project_versions v
    JOIN projects p ON p.id = v.project_id
    WHERE p.id = ? AND p.owner = ? AND p.deleted_at IS NULL
    ORDER BY v.revision DESC
  `).bind(id, owner).all();
  return results.map(({ revision }, index) => ({ revision, current: index === 0 }));
}

export async function getVersion(db, owner, id, revision) {
  const row = await db.prepare(`
    SELECT v.revision, v.files FROM project_versions v
    JOIN projects p ON p.id = v.project_id
    WHERE p.id = ? AND p.owner = ? AND p.deleted_at IS NULL AND v.revision = ?
  `).bind(id, owner, revision).first();
  if (!row) throw new HttpError(404, '找不到这个版本。');
  return { revision: row.revision, files: JSON.parse(row.files) };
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
    UPDATE projects SET deleted_at = coalesce(deleted_at, ?), lock_id = NULL, lock_until = 0, pending_preview = NULL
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

export async function claimProject(db, owner, id, requestId = crypto.randomUUID()) {
  const now = Date.now();
  const row = await db.prepare(`
    UPDATE projects SET lock_id = ?, lock_until = ?, pending_preview = NULL
    WHERE id = ? AND owner = ? AND deleted_at IS NULL AND lock_until <= ?
      AND NOT EXISTS (SELECT 1 FROM stopped_builds WHERE project_id = projects.id AND request_id = ?)
    RETURNING ${projectFields}
  `).bind(requestId, now + leaseMs, id, owner, now, requestId).first();
  if (row) return { ...decode(row), requestId };
  await getProject(db, owner, id);
  const stopped = await db.prepare('SELECT 1 FROM stopped_builds WHERE project_id = ? AND request_id = ?')
    .bind(id, requestId).first();
  if (stopped) throw new HttpError(409, '本轮生成已停止。');
  throw new HttpError(409, '此项目正在构建，请稍后重试。');
}

export async function stopProjectBuild(db, owner, id, requestId) {
  const now = Date.now();
  const row = await db.prepare(`
    INSERT INTO stopped_builds (project_id, request_id, stopped_at)
    SELECT id, ?, ? FROM projects WHERE id = ? AND owner = ? AND deleted_at IS NULL
    ON CONFLICT (project_id, request_id) DO UPDATE SET stopped_at = excluded.stopped_at
    RETURNING request_id
  `).bind(requestId, now, id, owner).first();
  if (!row) throw new HttpError(404, '找不到这个项目。');
  await db.prepare(`
    UPDATE projects SET lock_id = NULL, lock_until = 0, pending_preview = NULL
    WHERE id = ? AND owner = ? AND lock_id = ?
  `).bind(id, owner, requestId).run();
  await db.prepare('DELETE FROM stopped_builds WHERE project_id = ? AND stopped_at < ?')
    .bind(id, now - 86_400_000).run();
}

export async function keepProjectBuild(db, owner, { id, requestId }, renew) {
  const active = `id = ? AND owner = ? AND lock_id = ? AND deleted_at IS NULL
    AND NOT EXISTS (SELECT 1 FROM stopped_builds WHERE project_id = projects.id AND request_id = projects.lock_id)`;
  if (renew) {
    return Boolean(await db.prepare(`UPDATE projects SET lock_until = ? WHERE ${active} RETURNING id`)
      .bind(Date.now() + leaseMs, id, owner, requestId).first());
  }
  return Boolean(await db.prepare(`SELECT id FROM projects WHERE ${active}`).bind(id, owner, requestId).first());
}

export async function recordTurn(db, owner, project, turn, result) {
  const title = project.title === '新项目' ? Array.from(turn.prompt).slice(0, 22).join('') : project.title;
  const turns = [...project.turns, turn].slice(-maxSavedTurns);
  const saved = await db.prepare(`
    UPDATE projects SET title = ?, files = ?, turns = ?, revision = revision + 1,
      updated_at = ?, lock_id = NULL, lock_until = 0, pending_preview = NULL
    WHERE id = ? AND owner = ? AND deleted_at IS NULL AND lock_id = ? AND revision = ?
      AND NOT EXISTS (SELECT 1 FROM stopped_builds WHERE project_id = projects.id AND request_id = projects.lock_id)
    RETURNING title, revision
  `).bind(title, JSON.stringify(result?.files ?? project.files), JSON.stringify(turns), Date.now(),
    project.id, owner, project.requestId, project.revision).first();
  if (!saved) throw new HttpError(409, '项目已被更新，请重新打开后重试。');
  return saved;
}

export async function stagePreview(db, owner, project, turn, result) {
  const staged = await db.prepare(`
    UPDATE projects SET pending_preview = ?, lock_until = ?
    WHERE id = ? AND owner = ? AND deleted_at IS NULL AND lock_id = ? AND revision = ?
      AND NOT EXISTS (SELECT 1 FROM stopped_builds WHERE project_id = projects.id AND request_id = projects.lock_id)
    RETURNING id
  `).bind(JSON.stringify({ turn, result }), Date.now() + previewLeaseMs,
    project.id, owner, project.requestId, project.revision).first();
  if (!staged) throw new HttpError(409, '项目已被更新，请重新打开后重试。');
}

export async function confirmPreview(db, owner, id, buildId, accepted, reason) {
  const row = await db.prepare(`
    SELECT ${projectFields}, lock_id AS requestId, lock_until, pending_preview
    FROM projects WHERE id = ? AND owner = ? AND deleted_at IS NULL
  `).bind(id, owner).first();
  if (!row) throw new HttpError(404, '找不到这个项目。');
  const project = decode(row);
  const prior = project.turns.at(-1);
  if (prior?.previewId === buildId) {
    return { accepted: !prior.error, error: prior.error, title: project.title, revision: project.revision };
  }
  if (project.requestId !== buildId || !row.pending_preview || row.lock_until < Date.now()) {
    throw new HttpError(409, '此次预览已过期，请重新打开项目后重试。');
  }
  const { turn, result } = JSON.parse(row.pending_preview);
  const error = accepted ? undefined : reason === 'runtime_error'
    ? '新版预览启动时报错，当前版本已保留。'
    : '新版预览没有成功启动，当前版本已保留。';
  const finalTurn = accepted
    ? { ...turn, previewId: buildId }
    : { prompt: turn.prompt, events: turn.events, error, previewId: buildId };
  const saved = await recordTurn(db, owner, project, finalTurn, accepted ? result : undefined);
  return { accepted, error, ...saved };
}
