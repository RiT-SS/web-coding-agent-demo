import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import site from '../dist/server/index.js';

const sqlite = new DatabaseSync(':memory:');
sqlite.exec(readFileSync('drizzle/0000_workspace.sql', 'utf8'));
const DB = { prepare(sql) {
  const query = sqlite.prepare(sql);
  return { bind(...values) {
    return { async first() { return query.get(...values) ?? null; },
      async all() { return { results: query.all(...values) }; },
      async run() { return query.run(...values); } };
  } };
} };
const env = { DB };
const origin = 'https://workbench.example';
const ctx = { waitUntil(task) { void task; } };
const request = (path, { method = 'GET', cookie, payload, requestOrigin = origin } = {}) => site.fetch(
  new Request(origin + path, {
    method,
    headers: {
      ...(method === 'POST' ? { Origin: requestOrigin } : {}),
      ...(cookie ? { Cookie: cookie } : {}),
      ...(payload ? { 'Content-Type': 'application/json' } : {}),
    },
    body: payload && JSON.stringify(payload),
  }), env, ctx);

const home = await request('/');
assert.equal(home.status, 200);
const markup = await home.text();
assert.match(markup, /Atoms Demo/);
assert.match(markup, /打开计算器示例/);
assert.match(markup, />生成网页<\/button>/);
assert.equal((await (await request('/api/status')).json()).configured, false);
const firstResponse = await request('/api/projects', { method: 'POST' });
const cookie = firstResponse.headers.get('Set-Cookie').split(';')[0];
assert.match(firstResponse.headers.get('Set-Cookie'), /HttpOnly; Secure; SameSite=Strict/);
const project = await firstResponse.json();
assert.equal((await request('/api/projects/' + project.id)).status, 404);
assert.equal((await request('/api/projects', { method: 'POST', cookie, requestOrigin: 'https://other.example' })).status, 403);
const example = await (await request('/api/projects?example=quote', { method: 'POST', cookie })).json();
assert.match(example.files['index.html'], /人均金额/);
assert.equal((await request('/api/generate', { method: 'POST', cookie, payload: { projectId: project.id, prompt: '生成示例' } })).status, 503);

env.OPENAI_API_KEY = 'local-test-key';
const fixtureFiles = { 'index.html': '<main><h1>示例</h1></main>', 'style.css': 'h1 { color: green; }', 'app.js': 'document.title = "示例";' };
const nativeFetch = globalThis.fetch;
let calls = 0;
globalThis.fetch = async (url, options) => {
  assert.equal(url, 'https://api.openai.com/v1/chat/completions');
  const input = JSON.parse(options.body);
  assert.equal(input.max_completion_tokens, 1800);
  const toolCount = input.messages.filter((message) => message.role === 'tool').length;
  const name = Object.keys(fixtureFiles)[toolCount];
  const action = name ? { name: 'write_file', arguments: JSON.stringify({ name, content: fixtureFiles[name] }) }
    : { name: 'check_project', arguments: '{}' };
  calls += 1;
  return Response.json({ choices: [{ message: { tool_calls: [{ id: 'test_' + calls, type: 'function', function: action }] } }],
    usage: { prompt_tokens: 120, completion_tokens: 50 } });
};
try {
  const payload = { projectId: project.id, prompt: '做一个网页' };
  const response = await request('/api/generate', { method: 'POST', cookie, payload });
  const concurrent = await request('/api/generate', { method: 'POST', cookie, payload });
  assert.equal(concurrent.status, 409);
  const events = (await response.text()).trim().split('\n').map(JSON.parse);
  assert.equal(events.at(-1).type, 'result');
  assert.equal(calls, 4);
  const reopened = await (await request('/api/projects/' + project.id, { cookie })).json();
  assert.deepEqual(reopened.files, fixtureFiles);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS count FROM project_versions').get().count, 1);
  assert.equal(sqlite.prepare('SELECT SUM(micros) AS total FROM model_attempts').get().total, 1260);
  sqlite.prepare('INSERT INTO model_attempts (id, owner, micros) VALUES (?, ?, ?)').run('reserved_budget', 'other', 1_000_000);
  const capped = await request('/api/generate', { method: 'POST', cookie, payload });
  assert.match(await capped.text(), /生成额度已用完/);
  assert.equal(calls, 4);
  assert.equal((await request('/api/projects/' + example.id, { cookie })).status, 200);
} finally {
  globalThis.fetch = nativeFetch;
  sqlite.close();
}
console.log('Verified Worker assets, anonymous session isolation, durable version commits, build locking and shared spend guard. No paid calls.');
