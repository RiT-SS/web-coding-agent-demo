import { assets } from 'site:assets';
import example from './example.json';
import { runAgent } from './agent.mjs';
import { claimProject, createProject, deleteProject, getProject, HttpError, listProjects, recordTurn, restoreProject } from './store.mjs';

const maxPromptLength = 2500;
const maxRequestBytes = 12_000;
const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const encoder = new TextEncoder();

function json(data, status = 200) {
  return Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } });
}

function readOwner(request) {
  const value = request.headers.get('cookie')?.match(/(?:^|;\s*)coding_session=([^;]+)/)?.[1];
  return idPattern.test(value ?? '') ? value : null;
}

async function readPrompt(request) {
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
  let data;
  try {
    data = JSON.parse(text + decoder.decode());
  } catch {
    throw new HttpError(400, '请求内容无法读取。');
  }
  const prompt = typeof data?.prompt === 'string' ? data.prompt.trim() : '';
  if (!prompt || prompt.length > maxPromptLength || !idPattern.test(data?.projectId ?? '')) {
    throw new HttpError(400, '请选择项目并提供 1–2500 字的需求。');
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
          const result = await runAgent({ env, owner, prompt, currentFiles: project.files,
            signal: AbortSignal.timeout(112_000), emit });
          const saved = await recordTurn(env.DB, owner, project, { prompt, events, summary: result.summary, changed: result.changed }, result);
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

async function routes(request, env, ctx, url, owner) {
  const { method } = request;
  const path = url.pathname;
  if (method === 'GET' && assets[path]) {
    const asset = assets[path];
    return new Response(asset.content, { headers: { 'Content-Type': asset.type, 'X-Content-Type-Options': 'nosniff' } });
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
  const match = /^\/api\/projects\/([^/]+)(\/restore)?$/.exec(path);
  if (match && idPattern.test(match[1])) {
    const [, id, restore] = match;
    if (!restore && method === 'GET') return json(await getProject(env.DB, owner, id));
    if (!restore && method === 'DELETE') {
      await deleteProject(env.DB, owner, id);
      return json({ deleted: true });
    }
    if (restore && method === 'POST') return json(await restoreProject(env.DB, owner, id));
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
