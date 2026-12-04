import { assets } from 'site:assets';
import example from './example.json';
import { checkProjectScript, runAgent } from './agent.mjs';
import { describeChanges } from './changes.mjs';
import { withImages } from './images.mjs';
import { projectUsage } from './model.mjs';
import {
  claimProject, confirmPreview, createProject, deleteProject, getProject, getVersion, HttpError, listProjects, listVersions,
  recordTurn, restoreProject, stagePreview,
} from './store.mjs';

const maxPromptLength = 2500;
const maxRequestBytes = 12_000;
const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const encoder = new TextEncoder();

function json(data, status = 200) {
  return Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } });
}

async function savedPreview(db, id, project) {
  const preview = await withImages(db, id, project);
  const previewIssue = project.files['index.html'] ? checkProjectScript(project.files) : null;
  return previewIssue ? { ...preview, previewIssue } : preview;
}

function readOwner(request) {
  const value = request.headers.get('cookie')?.match(/(?:^|;\s*)coding_session=([^;]+)/)?.[1];
  return idPattern.test(value ?? '') ? value : null;
}

async function readJson(request) {
  if (request.headers.get('content-type')?.split(';')[0] !== 'application/json') {
    throw new HttpError(415, '需要 JSON 请求。');
  }
  const decoder = new TextDecoder();
  let text = '';
  let bytes = 0;
  for await (const chunk of request.body ?? []) {
    bytes += chunk.byteLength;
    if (bytes > maxRequestBytes) throw new HttpError(413, '请求内容过长。');
    text += decoder.decode(chunk, { stream: true });
  }
  try {
    return JSON.parse(text + decoder.decode());
  } catch {
    throw new HttpError(400, '请求内容无法读取。');
  }
}

async function readPrompt(request) {
  const data = await readJson(request);
  const prompt = typeof data?.prompt === 'string' ? data.prompt.trim() : '';
  if (!prompt || prompt.length > maxPromptLength || !idPattern.test(data?.projectId ?? '')) {
    throw new HttpError(400, '请选择项目并提供 1–2500 字的需求。');
  }
  if (data.previewConfirmation !== true) {
    throw new HttpError(409, '工作台已更新，请刷新页面后继续修改。');
  }
  return { prompt, projectId: data.projectId };
}

function streamBuild(env, ctx, owner, prompt, project) {
  const output = new ReadableStream({
    start(controller) {
      const events = [];
      function emit(event) {
        if (event.type === 'tool') events.push(event);
        try { controller.enqueue(encoder.encode(JSON.stringify(event) + '\n')); } catch { /* visitor navigated away */ }
      }
      ctx.waitUntil((async () => {
        try {
          const result = await runAgent({ env, owner, projectId: project.id, prompt, currentFiles: project.files,
            signal: AbortSignal.timeout(112_000), emit });
          const turn = { prompt, events, summary: result.summary, changed: result.changed };
          if (result.changed.length) {
            turn.changes = describeChanges(project.files, result.files, result.changed);
            const preview = await withImages(env.DB, project.id, result);
            await stagePreview(env.DB, owner, project, turn, result);
            emit({ type: 'candidate', buildId: project.requestId, changes: turn.changes, ...preview });
            return;
          }
          const saved = await recordTurn(env.DB, owner, project, turn, result);
          emit({ type: 'result', ...result, ...saved });
        } catch (error) {
          const message = error.name === 'TimeoutError' ? '本轮构建超时。' :
            error instanceof HttpError ? error.message : '本轮构建未能完成，已保留上一版代码。';
          let saved;
          try {
            saved = await recordTurn(env.DB, owner, project, { prompt, events, error: message });
          } catch { /* a stale lease may no longer update this project */ }
          emit({ type: 'error', error: message, ...saved });
        } finally {
          try { controller.close(); } catch { /* visitor navigated away */ }
        }
      })());
    },
  });
  return new Response(output, { headers: { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store' } });
}

async function restoreVersion(db, owner, id, revision) {
  const version = await getVersion(db, owner, id, revision);
  const project = await claimProject(db, owner, id);
  const changed = Object.keys(version.files).filter((name) => project.files[name] !== version.files[name]);
  await recordTurn(db, owner, project, {
    prompt: '恢复版本 ' + revision, events: [], summary: '已恢复选中的版本。', changed,
    changes: describeChanges(project.files, version.files, changed),
  }, version);
  return getProject(db, owner, id);
}

async function routes(request, env, ctx, url, owner) {
  const { method } = request;
  const path = url.pathname;
  if (method === 'GET' && assets[path]) {
    const asset = assets[path];
    return new Response(asset.content, { headers: { 'Content-Type': asset.type,
      'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-cache' } });
  }
  if (method === 'GET' && path === '/api/status') return json({ configured: Boolean(env.OPENAI_API_KEY) });
  if (!path.startsWith('/api/')) return json({ error: '页面不存在。' }, 404);
  if (!env.DB) throw new HttpError(503, '项目存储暂不可用。');
  if ((method === 'POST' || method === 'DELETE') && (request.headers.get('origin') !== url.origin ||
      request.headers.get('sec-fetch-site') === 'cross-site')) {
    throw new HttpError(403, '请求必须从同一网站发起。');
  }
  if (path === '/api/projects') {
    if (method === 'GET') return json(await listProjects(env.DB, owner));
    if (method === 'POST') return json(await createProject(env.DB, owner,
      url.searchParams.get('example') === 'quote' ? example : null), 201);
  }
  const match = /^\/api\/projects\/([^/]+)(?:\/(.*))?$/.exec(path);
  if (match && idPattern.test(match[1])) {
    const [, id, action] = match;
    if (!action && method === 'GET') return json(await savedPreview(env.DB, id, await getProject(env.DB, owner, id)));
    if (!action && method === 'DELETE') {
      await deleteProject(env.DB, owner, id);
      return json({ deleted: true });
    }
    if (action === 'restore' && method === 'POST') return json(await savedPreview(env.DB, id, await restoreProject(env.DB, owner, id)));
    if (action === 'budget' && method === 'GET') {
      await getProject(env.DB, owner, id);
      return json(await projectUsage(env, id));
    }
    if (action === 'versions' && method === 'GET') return json(await listVersions(env.DB, owner, id));
    const version = /^versions\/(\d{1,9})(\/restore)?$/.exec(action ?? '');
    if (version && !version[2] && method === 'GET') {
      return json(await savedPreview(env.DB, id, await getVersion(env.DB, owner, id, Number(version[1]))));
    }
    if (version?.[2] && method === 'POST') {
      return json(await savedPreview(env.DB, id, await restoreVersion(env.DB, owner, id, Number(version[1]))));
    }
    if (action === 'preview-result' && method === 'POST') {
      const data = await readJson(request);
      if (!idPattern.test(data?.buildId ?? '') || typeof data?.accepted !== 'boolean') {
        throw new HttpError(400, '预览确认无效。');
      }
      return json(await confirmPreview(env.DB, owner, id, data.buildId, data.accepted, data.reason));
    }
  }
  if (method === 'POST' && path === '/api/generate') {
    if (!env.OPENAI_API_KEY) throw new HttpError(503, '在线生成暂不可用，可以先打开预置示例。');
    const { prompt, projectId } = await readPrompt(request);
    const project = await claimProject(env.DB, owner, projectId);
    return streamBuild(env, ctx, owner, prompt, project);
  }
  return json({ error: '页面不存在。' }, 404);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const existing = readOwner(request);
    const owner = existing ?? crypto.randomUUID();
    try {
      const response = await routes(request, env, ctx, url, owner);
      if (!existing && url.pathname === '/api/projects') {
        response.headers.append('Set-Cookie',
          `coding_session=${owner}; Path=/; Max-Age=2592000; HttpOnly; Secure; SameSite=Strict`);
      }
      return response;
    } catch (error) {
      if (error instanceof HttpError) return json({ error: error.message }, error.status);
      console.error('Site request failed:', error.name);
      return json({ error: '工作台暂不可用，请稍后重试。' }, 500);
    }
  },
};
