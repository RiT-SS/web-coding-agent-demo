import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import site from '../dist/server/index.js';
import { findInvalidFileReference } from '../worker/references.mjs';

assert.match(findInvalidFileReference('<img src="./missing.png">', ''), /未提供的本地文件.*missing\.png/);
assert.match(findInvalidFileReference('<a href="another.html">打开</a>', ''), /another\.html/);
assert.match(findInvalidFileReference('<div style="background:url(./panel.png)"></div>', ''), /panel\.png/);
assert.match(findInvalidFileReference('<main></main>', '@import "./extra.css";'), /@import/);
assert.equal(findInvalidFileReference('<!-- <img src="x.png"> --><a href="#result">跳转</a>', '.note::before {content:"url(x.png)"}'), null);
assert.equal(findInvalidFileReference('<img src="data:image/png;base64,AA==">', ''), null);

const sqlite = new DatabaseSync(':memory:');
sqlite.exec(readFileSync('drizzle/0000_workspace.sql', 'utf8'));
sqlite.prepare('INSERT INTO projects (id, owner, updated_at) VALUES (?, ?, ?)').run('legacy', 'existing-visitor', 1);
sqlite.exec(readFileSync('drizzle/0001_project_deletion.sql', 'utf8'));
sqlite.exec(readFileSync('drizzle/0002_preview_confirmation.sql', 'utf8'));
assert.equal(sqlite.prepare('SELECT deleted_at FROM projects WHERE id = ?').get('legacy').deleted_at, null);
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
      ...(method !== 'GET' ? { Origin: requestOrigin } : {}),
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
assert.match(markup, /撤销删除/);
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
const missingCss = 'h1 { background: url("./missing.png"); }';
const invalidHtml = '<img src="./missing-again.png">';
const editedScript = 'document.title = "更新";';
const crashScript = 'throw new Error("无法启动");';
const updatedFiles = { ...fixtureFiles, 'app.js': editedScript };
globalThis.fetch = async (url, options) => {
  assert.equal(url, 'https://api.openai.com/v1/chat/completions');
  assert.equal(options.redirect, 'manual');
  const input = JSON.parse(options.body);
  assert.equal(input.max_completion_tokens, 1800);
  const results = input.messages.filter((message) => message.role === 'tool');
  const step = results.length;
  const prompt = input.messages[1].content;
  const name = Object.keys(fixtureFiles)[results.length];
  let action = { name: 'check_project', arguments: '{}' };
  const read = (name) => ({ name: 'read_file', arguments: JSON.stringify({ name }) });
  const write = (name, content) => ({ name: 'write_file', arguments: JSON.stringify({ name, content }) });
  if (prompt.includes('不可恢复')) {
    if (step === 0) action = read('index.html');
    if (step === 1 || step === 3) action = write('index.html', invalidHtml);
  } else if (prompt.includes('修改标题')) {
    if (step === 0 || step === 2) action = write('app.js', editedScript);
    if (step === 1) {
      assert.match(JSON.parse(results.at(-1).content).error, /read_file/);
      action = read('app.js');
    }
  } else if (prompt.includes('预览启动失败')) {
    if (step === 0) action = read('app.js');
    if (step === 1) action = write('app.js', crashScript);
  } else if (name) {
    action = write(name, name === 'style.css' ? missingCss : fixtureFiles[name]);
  } else if (results.length === 4) {
    assert.match(JSON.parse(results.at(-1).content).error, /未提供的本地文件.*missing\.png/);
    action = write('style.css', fixtureFiles['style.css']);
  }
  calls += 1;
  return Response.json({ choices: [{ message: { tool_calls: [{ id: 'test_' + calls, type: 'function', function: action }] } }],
    usage: { prompt_tokens: 120, completion_tokens: 50 } });
};
try {
  const route = '/api/projects/' + project.id;
  const payload = { projectId: project.id, prompt: '做一个网页', previewConfirmation: true };
  const oldClient = await request('/api/generate', { method: 'POST', cookie,
    payload: { ...payload, previewConfirmation: false } });
  assert.equal(oldClient.status, 409);
  assert.equal(calls, 0);
  const readProject = async () => (await request(route, { cookie })).json();
  const confirm = (buildId, accepted, reason, session = cookie) => request(route + '/preview-result', {
    method: 'POST', cookie: session, payload: { buildId, accepted, reason },
  });
  const eventList = async (response) => (await response.text()).trim().split('\n').map(JSON.parse);
  const response = await request('/api/generate', { method: 'POST', cookie, payload });
  const concurrent = await request('/api/generate', { method: 'POST', cookie, payload });
  assert.equal(concurrent.status, 409);
  const events = await eventList(response);
  const first = events.at(-1);
  assert.equal(first.type, 'candidate');
  assert.deepEqual((await readProject()).files, {});
  assert.equal((await confirm(first.buildId, true, undefined, '')).status, 404);
  assert.equal((await (await confirm(first.buildId, true)).json()).accepted, true);
  assert.equal((await (await confirm(first.buildId, true)).json()).accepted, true);
  assert.match(events.find((event) => event.error).error, /missing\.png/);
  assert.equal(calls, 6);
  const reopened = await readProject();
  assert.deepEqual(reopened.files, fixtureFiles);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS count FROM project_versions').get().count, 1);
  assert.equal(sqlite.prepare('SELECT SUM(micros) AS total FROM model_attempts').get().total, 1890);

  const editResponse = await request('/api/generate', { method: 'POST', cookie, payload: { ...payload, prompt: '修改标题' } });
  const edit = (await eventList(editResponse)).at(-1);
  assert.equal(edit.type, 'candidate');
  assert.deepEqual(edit.changes, [{ name: 'app.js', line: 1, before: fixtureFiles['app.js'], after: editedScript }]);
  assert.deepEqual((await readProject()).files, fixtureFiles);
  assert.equal((await (await confirm(edit.buildId, true)).json()).accepted, true);
  assert.deepEqual((await readProject()).turns.at(-1).changes, edit.changes);

  const crashResponse = await request('/api/generate', { method: 'POST', cookie, payload: { ...payload, prompt: '预览启动失败' } });
  const crash = (await eventList(crashResponse)).at(-1);
  assert.equal(crash.type, 'candidate');
  assert.equal(crash.files['app.js'], crashScript);
  const rejected = await (await confirm(crash.buildId, false, 'runtime_error')).json();
  assert.equal(rejected.accepted, false);
  assert.match(rejected.error, /启动时报错/);
  assert.deepEqual((await readProject()).files, updatedFiles);
  assert.equal((await (await confirm(crash.buildId, true)).json()).accepted, false);

  const failed = await request('/api/generate', { method: 'POST', cookie, payload: { ...payload, prompt: '不可恢复' } });
  assert.match(await failed.text(), /本轮构建未能完成/);
  assert.deepEqual((await readProject()).files, updatedFiles);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS count FROM project_versions').get().count, 2);
  sqlite.prepare('INSERT INTO model_attempts (id, owner, micros) VALUES (?, ?, ?)').run('reserved_budget', 'other', 1_000_000);
  const capped = await request('/api/generate', { method: 'POST', cookie, payload });
  assert.match(await capped.text(), /生成额度已用完/);
  assert.equal(calls, 18);
  assert.equal((await request('/api/projects/' + example.id, { cookie })).status, 200);

  assert.equal((await request(route, { method: 'DELETE' })).status, 404);
  assert.equal((await request(route, { method: 'DELETE', cookie, requestOrigin: 'https://other.example' })).status, 403);
  sqlite.prepare('UPDATE projects SET lock_until = ? WHERE id = ?').run(Date.now() + 5000, project.id);
  assert.equal((await request(route, { method: 'DELETE', cookie })).status, 409);
  sqlite.prepare('UPDATE projects SET lock_until = 0 WHERE id = ?').run(project.id);
  assert.equal((await request(route, { method: 'DELETE', cookie })).status, 200);
  assert.equal((await request(route, { method: 'DELETE', cookie })).status, 200);
  assert.equal((await request(route, { cookie })).status, 404);
  const projects = await (await request('/api/projects', { cookie })).json();
  assert.ok(projects.every(({ id }) => id !== project.id));
  assert.equal((await request('/api/generate', { method: 'POST', cookie, payload })).status, 404);
  assert.equal(calls, 18);
  assert.equal((await request(route + '/restore', { method: 'POST' })).status, 404);
  const recovered = await (await request(route + '/restore', { method: 'POST', cookie })).json();
  assert.deepEqual(recovered.files, updatedFiles);
  assert.equal(recovered.turns.length, 5);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS count FROM project_versions').get().count, 2);
} finally {
  globalThis.fetch = nativeFetch;
  sqlite.close();
}
console.log('Verified required reads before edits, persistent change excerpts, preview acceptance and rejection, previous version preservation, visitor isolation, deletion, undo and limits. No paid calls.');
