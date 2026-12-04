import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { zipSync } from 'fflate';
import { PDFDocument } from 'pdf-lib';
import site from '../dist/server/index.js';
import { findInvalidFileReference } from '../worker/references.mjs';
import { checkProjectScript } from '../worker/agent.mjs';

assert.match(findInvalidFileReference('<img src="./missing.png">', ''), /未提供的本地文件.*missing\.png/);
assert.match(findInvalidFileReference('<a href="another.html">打开</a>', ''), /another\.html/);
assert.match(findInvalidFileReference('<div style="background:url(./panel.png)"></div>', ''), /panel\.png/);
assert.match(findInvalidFileReference('<main></main>', '@import "./extra.css";'), /@import/);
assert.equal(findInvalidFileReference('<!-- <img src="x.png"> --><a href="#result">跳转</a>', '.note::before {content:"url(x.png)"}'), null);
assert.equal(findInvalidFileReference('<img src="data:image/png;base64,AA==">', ''), null);
assert.equal(findInvalidFileReference('<img src="asset:wm-123">', '.tile { background: url(asset:wm-123) }'), null);
assert.match(checkProjectScript({ 'index.html': '<canvas></canvas><button id="start">开始</button>',
  'app.js': '/* no game code */ "use strict"; ;' }), /缺少交互逻辑/);
assert.equal(checkProjectScript({ 'index.html': '<!-- <button>ignored</button> --><button popovertarget="menu">菜单</button><div popover id="menu">内容</div>', 'app.js': '' }), null);

const sqlite = new DatabaseSync(':memory:');
sqlite.exec(readFileSync('drizzle/0000_workspace.sql', 'utf8'));
sqlite.prepare('INSERT INTO projects (id, owner, updated_at) VALUES (?, ?, ?)').run('legacy', 'existing-visitor', 1);
sqlite.exec(readFileSync('drizzle/0001_project_deletion.sql', 'utf8'));
sqlite.exec(readFileSync('drizzle/0002_preview_confirmation.sql', 'utf8'));
sqlite.prepare('INSERT INTO model_attempts (id, owner, micros) VALUES (?, ?, ?)').run('legacy-usage', 'existing-visitor', 15);
sqlite.exec(readFileSync('drizzle/0003_project_budget_and_versions.sql', 'utf8'));
sqlite.exec(readFileSync('drizzle/0004_project_images.sql', 'utf8'));
sqlite.exec(readFileSync('drizzle/0005_stopped_builds.sql', 'utf8'));
sqlite.exec(readFileSync('drizzle/0006_project_attachments.sql', 'utf8'));
sqlite.exec(readFileSync('drizzle/0007_model_attempt_times.sql', 'utf8'));
assert.equal(sqlite.prepare('SELECT deleted_at FROM projects WHERE id = ?').get('legacy').deleted_at, null);
assert.deepEqual({ ...sqlite.prepare('SELECT project_id, micros FROM model_attempts WHERE id = ?').get('legacy-usage') },
  { project_id: null, micros: 15 });
const execute = Symbol('execute statement in a transaction');
const DB = { prepare(sql) {
  const query = sqlite.prepare(sql);
  return { bind(...values) {
    return { async first() { return query.get(...values) ?? null; },
      async all() { return { results: query.all(...values) }; },
      async run() { return query.run(...values); }, [execute]: () => query.run(...values) };
  } };
}, async batch(statements) {
  sqlite.exec('BEGIN');
  try {
    const result = statements.map((statement) => statement[execute]());
    sqlite.exec('COMMIT');
    return result;
  } catch (error) {
    sqlite.exec('ROLLBACK');
    throw error;
  }
} };
const env = { DB };
const origin = 'https://workbench.example';
const ctx = { waitUntil(task) { void task; } };
const request = (path, { method = 'GET', cookie, payload, requestOrigin = origin, signal } = {}) => site.fetch(
  new Request(origin + path, {
    method,
    signal,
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
assert.match(markup, />发送<\/button>/);
assert.match(markup, /id="file-mentions"/);
assert.match(markup, /撤销删除/);
assert.match(markup, /恢复此版本/);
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
env.ENFORCE_PROJECT_BUDGET = 'true';
const fixtureFiles = { 'index.html': '<main><h1>示例</h1></main>', 'style.css': 'h1 { color: green; }', 'app.js': 'document.title = "示例";' };
const nativeFetch = globalThis.fetch;
let calls = 0;
const missingCss = 'h1 { background: url("./missing.png"); }';
const invalidHtml = '<img src="./missing-again.png">';
const editedScript = 'document.title = "更新";';
const crashScript = 'throw new Error("无法启动");';
const updatedFiles = { ...fixtureFiles, 'app.js': editedScript };
const discardedOutput = 'TRUNCATED_OUTPUT_'.repeat(1200);
const longScriptStart = 'document.title = "长文件";';
const longScriptParts = Array.from({ length: 2 }, (_, i) => `/* Part ${i + 1}\n${'valid code fixture\n'.repeat(820)} */`);
const longScript = [longScriptStart, ...longScriptParts].join('\n');
const samplePng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aNJkAAAAASUVORK5CYII=';
const imageUrl = 'https://upload.wikimedia.org/wikipedia/commons/a/ab/Test.png';
const imageFixture = {
  'index.html': '<main><img src="asset:wm-123" width="100" height="80" alt="木箱"></main>',
  'style.css': 'img { object-fit: cover; filter: sepia(.2); } main { background-image: url(asset:wm-123); }',
  'app.js': 'const crate = new Image(); crate.src = "asset:wm-123";',
};
let imageSearches = 0;
let imageDownloads = 0;
let blocked;
const encoder = new TextEncoder();
function eventChunk(value) { return encoder.encode('data: ' + JSON.stringify(value) + '\n\n'); }
function complete(delta, reason, usage = { prompt_tokens: 120, completion_tokens: 50 }) {
  return new Response(new ReadableStream({ start(controller) {
    for (const item of delta) controller.enqueue(eventChunk({ choices: [{ delta: item, finish_reason: null }] }));
    controller.enqueue(eventChunk({ choices: [{ delta: {}, finish_reason: reason }] }));
    controller.enqueue(eventChunk({ choices: [], usage }));
    controller.enqueue(encoder.encode('data: [DONE]\n\n'));
    controller.close();
  } }), { headers: { 'Content-Type': 'text/event-stream' } });
}
globalThis.fetch = async (url, options) => {
  if (url instanceof URL && url.hostname === 'commons.wikimedia.org') {
    imageSearches += 1;
    assert.equal(options.redirect, 'manual');
    assert.equal(url.pathname, '/w/api.php');
    assert.equal(url.searchParams.get('gsrsearch'), 'wooden crate filetype:bitmap');
    const entry = (pageid, thumburl, license) => ({ pageid, title: `File:Tile ${pageid}.png`, index: pageid,
      imageinfo: [{ thumburl, thumbwidth: 32, thumbheight: 32, extmetadata: {
        License: { value: license }, Artist: { value: '<b>Artist &amp; Co</b>' }, Restrictions: { value: '' },
      } }] });
    return Response.json({ query: { pages: [entry(123, imageUrl, 'cc-by-4.0'),
      entry(124, 'https://outside.example/Test.png', 'cc0'), entry(125, imageUrl, 'cc-by-nc-4.0')] } });
  }
  if (url instanceof URL && url.href === imageUrl) {
    imageDownloads += 1;
    assert.equal(options.redirect, 'manual');
    return new Response(Buffer.from(samplePng, 'base64'), { headers: { 'Content-Type': 'image/png' } });
  }
  assert.equal(url, 'https://api.openai.com/v1/chat/completions');
  assert.equal(options.redirect, 'manual');
  const input = JSON.parse(options.body);
  assert.equal(input.stream_options.include_usage, true);
  if (env.ENFORCE_PROJECT_BUDGET === 'true') {
    assert.ok(input.max_completion_tokens > 5500 && input.max_completion_tokens < 112_000);
  } else {
    assert.ok(!Object.hasOwn(input, 'max_completion_tokens'));
  }
  const results = input.messages.filter((message) => message.role === 'tool' && !message.tool_call_id.startsWith('mode_'));
  const step = results.length;
  const requestText = (message) => Array.isArray(message.content) ? message.content[0]?.text : message.content;
  const requestMessage = input.messages.findLast((message) => message.role === 'user' && requestText(message)?.startsWith('当前文件：'));
  const prompt = requestText(requestMessage);
  const toolNames = input.tools.map(({ function: tool }) => tool.name);
  const canWrite = toolNames.includes('write_file');
  const routeEdit = () => complete([{ tool_calls: [{ index: 0, id: 'mode_edit', type: 'function',
    function: { name: 'begin_edit', arguments: '{}' } }] }], 'tool_calls', { prompt_tokens: 0, completion_tokens: 0 });
  const reply = (content) => complete([{ content }], 'stop');

  if (prompt.includes('问候聊天测试')) {
    assert.deepEqual(toolNames, ['begin_edit', 'list_files', 'read_file', 'read_attachment']);
    assert.ok(!input.messages.some(({ content }) => content?.includes('的源码数据：')));
    return reply('你好，今天也可以聊聊编程。');
  }
  if (prompt.includes('当前标题问答测试')) {
    assert.equal(canWrite, false);
    assert.ok(input.messages.some(({ role, content }) => role === 'assistant' && content.includes('今天也可以聊聊编程')));
    assert.ok(input.messages.some(({ content }) => content?.startsWith('本轮 @ 指定的 index.html 源码数据：') && content.includes('<h1>报价计算器</h1>')));
    assert.ok(!input.messages.some(({ content }) => /@ 指定的 (?:style\.css|app\.js) 源码数据：/.test(content ?? '')));
    return reply('当前页面标题是报价计算器。');
  }
  if (prompt.includes('本地文件聊天测试')) {
    assert.equal(canWrite, false);
    const parts = requestMessage.content;
    assert.ok(parts.some((part) => part.type === 'image_url' && part.image_url.url === 'data:image/png;base64,' + samplePng));
    assert.ok(parts.some((part) => part.type === 'file' && part.file.file_data.startsWith('data:application/pdf;base64,')));
    assert.ok(parts.some((part) => part.type === 'text' && part.text.includes('Word 需求 & 验收')));
    assert.ok(parts.some((part) => part.type === 'text' && part.text.includes('纯文本规格')));
    return reply('已读取图片、PDF、Word 和文本。');
  }
  if (prompt.includes('重新读取附件测试')) {
    assert.equal(canWrite, false);
    if (step === 0) {
      const historyText = input.messages.find(({ role, content }) => role === 'user' && typeof content === 'string' && content.includes('本地文件聊天测试')).content;
      const match = /截图\.png（(up-[a-f0-9]{32})）/.exec(historyText);
      assert.ok(match);
      return complete([{ tool_calls: [{ index: 0, id: 'read_local', type: 'function',
        function: { name: 'read_attachment', arguments: JSON.stringify({ id: match[1] }) } }] }], 'tool_calls');
    }
    assert.equal(requestMessage.content.find((part) => part.type === 'image_url').image_url.url, 'data:image/png;base64,' + samplePng);
    return reply('重新看过这张截图。');
  }
  if (prompt.includes('查阅源码测试')) {
    assert.equal(canWrite, false);
    if (step === 0) return complete([{ tool_calls: [{ index: 0, id: 'chat_read', type: 'function',
      function: { name: 'read_file', arguments: '{"name":"app.js"}' } }] }], 'tool_calls');
    assert.ok(results.at(-1).content.includes('app.js 的源码数据：'));
    return reply('计算逻辑写在 app.js 中。');
  }
  if (prompt.includes('禁用写入测试')) {
    assert.equal(canWrite, false);
    if (step === 0) return complete([{ tool_calls: [{ index: 0, id: 'unauthorized_write', type: 'function',
      function: { name: 'write_file', arguments: '{"name":"app.js","content":"const unexpected = true;"}' } }] }], 'tool_calls');
    assert.match(JSON.parse(results.at(-1).content).error, /只读工具/);
    return reply('我只分析该项目。');
  }
  if (prompt.includes('预算探测') || (prompt.includes('测试长输入和多轮') && step === 30)) {
    calls += 1;
    return complete([{ content: '已读取。' }], 'stop');
  }
  if (prompt.includes('等待用户停止')) {
    calls += 1;
    return new Response(new ReadableStream({ start(controller) {
      options.signal.addEventListener('abort', () => {
        controller.error(options.signal.reason);
        blocked.aborted();
      }, { once: true });
      controller.enqueue(eventChunk({ choices: [{ delta: { content: '尚未结束' }, finish_reason: null }] }));
      blocked.started();
    } }), { headers: { 'Content-Type': 'text/event-stream' } });
  }
  if (!canWrite && !prompt.includes('测试长输入和多轮')) return routeEdit();
  const name = Object.keys(fixtureFiles)[results.length];
  let action = { name: 'check_project', arguments: '{}' };
  let finishReason = 'tool_calls';
  const read = (name) => ({ name: 'read_file', arguments: JSON.stringify({ name }) });
  const write = (name, content) => ({ name: 'write_file', arguments: JSON.stringify({ name, content }) });
  const edit = (name, mode, earlier, content) => ({ name: 'edit_file', arguments: JSON.stringify({ name, mode, earlier, content }) });
  if (prompt.includes('明确修改测试')) {
    assert.ok(input.messages.some(({ content }) => content?.startsWith('本轮 @ 指定的 index.html 源码数据：')) || step > 0);
    if (step === 0) action = edit('index.html', 'replace', '<h1>报价计算器</h1>', '<h1>项目报价工具</h1>');
  } else if (prompt.includes('测试长输入和多轮')) {
    assert.ok(prompt.length > 100_000);
    action = { name: 'list_files', arguments: '{}' };
  } else if (prompt.includes('测试缺少交互脚本')) {
    if (step === 0) action = write('index.html', '<main><button id="start">开始</button><p id="status">准备就绪</p></main>');
    if (step === 1) action = write('style.css', 'main { padding: 1rem }');
    if (step === 2) action = write('app.js', '');
    if (step === 4) {
      assert.match(JSON.parse(results.at(-1).content).error, /app.js 缺少交互逻辑/);
      action = write('app.js', 'document.getElementById("start").addEventListener("click", () => { document.getElementById("status").textContent = "已开始"; });');
    }
  } else if (prompt.includes('测试在线素材')) {
    if (step === 0) action = { name: 'find_images', arguments: '{"queries":["wooden crate"]}' };
    if (step === 1) {
      assert.deepEqual(JSON.parse(results.at(-1).content).groups[0].images.map(({ id }) => id), ['wm-123']);
      action = { name: 'import_images', arguments: '{"ids":["wm-123"]}' };
    }
    if (step === 2) {
      assert.equal(JSON.parse(results.at(-1).content).images[0].reference, 'asset:wm-123');
      assert.ok(!options.body.includes(samplePng));
    }
    if (step >= 2 && step <= 4) {
      const file = Object.keys(imageFixture)[step - 2];
      action = write(file, imageFixture[file]);
    }
  } else if (prompt.includes('测试截断')) {
    assert.ok(!options.body.includes('TRUNCATED_OUTPUT_'));
    if (step < 2) {
      action = write(name, fixtureFiles[name]);
    } else if (step === 2 || step === 3) {
      action = { name: 'write_file', arguments: '{"name":"app.js","content":"' + discardedOutput };
      finishReason = 'length';
    } else if (step === 4) {
      assert.ok(results.some(({ content }) => content.includes(fixtureFiles['index.html'])));
      assert.match(input.messages.at(-1).content, /分段追加/);
      action = write('app.js', longScriptStart);
    } else if (step === 5 || step === 6) {
      action = edit('app.js', 'append', '', longScriptParts[step - 5]);
    }
  } else if (prompt.includes('不可恢复')) {
    if (step === 0) action = read('index.html');
    if (step === 1 || step === 3) action = write('index.html', invalidHtml);
    if (step >= 5) return Response.json({ error: { code: 'context_length_exceeded' } }, { status: 400 });
  } else if (prompt.includes('修改标题')) {
    if (step === 0 || step === 2) action = edit('app.js', 'replace', '"示例"', '"更新"');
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
  const mid = Math.ceil(action.arguments.length / 2);
  return complete([
    { tool_calls: [{ index: 0, id: 'test_' + calls, type: 'function', function: {
      name: action.name, arguments: action.arguments.slice(0, mid),
    } }] },
    { tool_calls: [{ index: 0, function: { arguments: action.arguments.slice(mid) } }] },
  ], finishReason);
};
try {
  const route = '/api/projects/' + project.id;
  const versionCount = () => sqlite.prepare('SELECT count(*) AS count FROM project_versions WHERE project_id = ?').get(project.id).count;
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
  assert.equal(versionCount(), 1);
  assert.equal(sqlite.prepare('SELECT SUM(micros) AS total FROM model_attempts').get().total, 1905);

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
  assert.match(await failed.text(), /模型服务提示本次内容超出其可处理的范围/);
  assert.deepEqual((await readProject()).files, updatedFiles);
  assert.equal(versionCount(), 2);
  assert.equal(calls, 18);
  const versions = await (await request(route + '/versions', { cookie })).json();
  assert.deepEqual(versions, [{ revision: 2, current: true }, { revision: 1, current: false }]);
  assert.equal((await request(route + '/versions/1')).status, 404);
  assert.deepEqual((await (await request(route + '/versions/1', { cookie })).json()).files, fixtureFiles);
  const restoration = await (await request(route + '/versions/1/restore', { method: 'POST', cookie })).json();
  assert.deepEqual(restoration.files, fixtureFiles);
  assert.deepEqual((await (await request(route + '/versions/2', { cookie })).json()).files, updatedFiles);
  assert.equal(versionCount(), 3);
  assert.deepEqual((await (await request('/api/projects/' + example.id + '/versions', { cookie })).json()),
    [{ revision: 0, current: true }]);

  const owner = cookie.split('=')[1];
  const budgetRoute = route + '/budget';
  assert.equal((await request(budgetRoute)).status, 404);
  assert.deepEqual(await (await request(budgetRoute, { cookie })).json(),
    { usedMicros: 5670, reservedMicros: 0, limitMicros: 500000, apiRemainingMicros: null });
  const legacyUse = sqlite.prepare('INSERT INTO model_attempts (id, owner, micros) VALUES (?, ?, 1)');
  for (let i = 0; i < 85; i += 1) legacyUse.run('outside-project-' + i, owner);
  const projectUse = sqlite.prepare('INSERT INTO model_attempts (id, owner, project_id, micros) VALUES (?, ?, ?, ?)');
  for (let i = 0; i < 25; i += 1) projectUse.run('inside-project-' + i, owner, project.id, 1);
  const probe = async (projectId) => (await request('/api/generate', { method: 'POST', cookie,
    payload: { ...payload, projectId, prompt: '预算探测' } })).text();
  assert.match(await probe(project.id), /已读取/);
  assert.equal(calls, 19);
  projectUse.run('project_limit', owner, project.id, 494000);
  assert.match(await probe(project.id), /本项目的剩余金额不足/);
  assert.match(await probe(example.id), /已读取/);
  assert.equal(calls, 20);
  sqlite.prepare('INSERT INTO model_attempts (id, owner, micros) VALUES (?, ?, ?)').run('reserved_budget', 'other', 1_000_000);
  assert.match(await probe(example.id), /已读取/);
  assert.equal(calls, 21);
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
  assert.equal(calls, 21);
  assert.equal((await request(route + '/restore', { method: 'POST' })).status, 404);
  const recovered = await (await request(route + '/restore', { method: 'POST', cookie })).json();
  assert.deepEqual(recovered.files, fixtureFiles);
  assert.equal(recovered.turns.length, 7);
  assert.equal(versionCount(), 3);

  const generateNew = async (prompt) => {
    const fresh = await (await request('/api/projects', { method: 'POST', cookie })).json();
    const response = await request('/api/generate', {
      method: 'POST', cookie, payload: { ...payload, projectId: fresh.id, prompt },
    });
    return { fresh, events: await eventList(response) };
  };
  const long = await generateNew('测试截断后成功');
  assert.equal(long.events.filter((event) => event.error?.includes('截断')).length, 2);
  const longCandidate = long.events.at(-1);
  assert.equal(longCandidate.type, 'candidate');
  assert.equal(longCandidate.files['app.js'], longScript);
  assert.equal(long.events.filter(({ name, error }) => name === 'edit_file' && !error).length, 2);
  assert.equal((await (await request(`/api/projects/${long.fresh.id}/preview-result`, {
    method: 'POST', cookie, payload: { buildId: longCandidate.buildId, accepted: true },
  })).json()).accepted, true);
  const many = await generateNew('测试长输入和多轮 ' + 'a'.repeat(101_000));
  assert.equal(many.events.filter(({ name }) => name === 'list_files').length, 30);
  assert.equal(many.events.at(-1).type, 'result');

  const visual = await generateNew('测试在线素材');
  const imageCandidate = visual.events.at(-1);
  assert.equal(imageCandidate.type, 'candidate');
  assert.equal(visual.events.find(({ name }) => name === 'import_images').count, 1);
  assert.equal(imageSearches, 1);
  assert.equal(imageDownloads, 1);
  assert.deepEqual(imageCandidate.files, imageFixture);
  assert.deepEqual(imageCandidate.images, [{ id: 'wm-123', title: 'Tile 123.png', author: 'Artist & Co',
    license: 'CC BY 4.0', licenseUrl: 'https://creativecommons.org/licenses/by/4.0/',
    source: 'https://commons.wikimedia.org/?curid=123', dataUrl: 'data:image/png;base64,' + samplePng }]);
  const visualRoute = '/api/projects/' + visual.fresh.id;
  assert.equal((await (await request(visualRoute + '/preview-result', { method: 'POST', cookie,
    payload: { buildId: imageCandidate.buildId, accepted: true } })).json()).accepted, true);
  assert.equal((await request(visualRoute)).status, 404);
  const visualProject = await (await request(visualRoute, { cookie })).json();
  const visualVersion = await (await request(visualRoute + '/versions/' + visualProject.revision, { cookie })).json();
  assert.deepEqual(visualProject.images, imageCandidate.images);
  assert.deepEqual(visualVersion.images, imageCandidate.images);
  assert.equal(imageDownloads, 1);

  const interactive = await generateNew('测试缺少交互脚本');
  assert.match(interactive.events.find(({ name, error }) => name === 'check_project' && error).error, /缺少交互逻辑/);
  const repaired = interactive.events.at(-1);
  assert.equal(repaired.type, 'candidate');
  assert.match(repaired.files['app.js'], /addEventListener\("click"/);
  const oldFiles = { ...repaired.files, 'app.js': '' };
  sqlite.prepare('UPDATE projects SET files = ?, pending_preview = NULL, lock_id = NULL, lock_until = 0 WHERE id = ?')
    .run(JSON.stringify(oldFiles), interactive.fresh.id);
  const legacyGame = await (await request('/api/projects/' + interactive.fresh.id, { cookie })).json();
  assert.match(legacyGame.previewIssue, /app.js 缺少交互逻辑/);
  assert.equal(legacyGame.files['app.js'], '');

  const stopPayload = { ...payload, projectId: example.id, buildId: crypto.randomUUID(), prompt: '等待用户停止' };
  const stopRoute = '/api/projects/' + example.id + '/stop';
  let started;
  let aborted;
  const starting = new Promise((resolve) => { started = resolve; });
  const aborting = new Promise((resolve) => { aborted = resolve; });
  blocked = { started, aborted };
  const baseline = await (await request('/api/projects/' + example.id, { cookie })).json();
  const inFlight = await request('/api/generate', { method: 'POST', cookie, payload: stopPayload });
  await starting;
  const stopping = { method: 'POST', payload: { buildId: stopPayload.buildId } };
  assert.equal((await request(stopRoute, stopping)).status, 404);
  const clock = Date.now();
  assert.deepEqual(await (await request(stopRoute, { ...stopping, cookie })).json(), { stopped: true });
  const stopEvents = await eventList(inFlight);
  await aborting;
  assert.equal(stopEvents.at(-1).type, 'stopped');
  assert.ok(Date.now() - clock < 2500);
  assert.deepEqual(await (await request('/api/projects/' + example.id, { cookie })).json(), baseline);
  const stoppedBudget = await (await request('/api/projects/' + example.id + '/budget', { cookie })).json();
  assert.ok(stoppedBudget.usedMicros < 100_000 && stoppedBudget.reservedMicros > 0);
  assert.match(await probe(example.id), /已读取/);
  const early = { ...stopPayload, buildId: crypto.randomUUID(), prompt: '预算探测' };
  assert.equal((await request(stopRoute, { method: 'POST', cookie, payload: { buildId: early.buildId } })).status, 200);
  const startedBefore = calls;
  assert.equal((await request('/api/generate', { method: 'POST', cookie, payload: early })).status, 409);
  assert.equal(calls, startedBefore);

  const talk = await (await request('/api/projects?example=quote', { method: 'POST', cookie })).json();
  const talkRoute = '/api/projects/' + talk.id;
  const converse = async (prompt) => eventList(await request('/api/generate', { method: 'POST', cookie,
    payload: { ...payload, projectId: talk.id, prompt } }));
  const greeting = await converse('问候聊天测试：你好。');
  assert.equal(greeting.at(-1).mode, 'chat');
  assert.equal(greeting.at(-1).summary, '你好，今天也可以聊聊编程。');
  const qa = await converse('当前标题问答测试：@index.html 和 qa@app.js 只用看所选的标题，别改代码。');
  assert.equal(qa.at(-1).mode, 'chat');
  assert.match(qa.at(-1).summary, /报价计算器/);
  const inspection = await converse('查阅源码测试：这个程序在哪里计算？');
  assert.equal(inspection.at(-1).mode, 'chat');
  assert.ok(inspection.some(({ name, file }) => name === 'read_file' && file === 'app.js'));
  const guarded = await converse('禁用写入测试：先解释，别改代码。');
  assert.equal(guarded.at(-1).mode, 'chat');
  assert.match(guarded.find(({ error }) => error).error, /只读工具/);
  const talked = await (await request(talkRoute, { cookie })).json();
  assert.deepEqual(talked.files, talk.files);
  assert.equal(talked.turns.length, 4);
  assert.ok(talked.turns.every(({ mode }) => mode === 'chat'));
  assert.deepEqual(await (await request(talkRoute + '/versions', { cookie })).json(), [{ revision: 0, current: true }]);
  const changes = await converse('明确修改测试：请实际修改 @index.html，把主标题改成项目报价工具。');
  assert.ok(changes.some(({ type, mode }) => type === 'mode' && mode === 'edit'));
  const chatCandidate = changes.at(-1);
  assert.equal(chatCandidate.type, 'candidate');
  assert.deepEqual(chatCandidate.changed, ['index.html']);
  assert.equal(chatCandidate.files['index.html'], talk.files['index.html'].replace('报价计算器', '项目报价工具'));
  assert.deepEqual((await (await request(talkRoute, { cookie })).json()).files, talk.files);
  assert.equal((await (await request(talkRoute + '/preview-result', { method: 'POST', cookie,
    payload: { buildId: chatCandidate.buildId, accepted: true } })).json()).accepted, true);

  const uploadedProject = await (await request('/api/projects', { method: 'POST', cookie })).json();
  const uploadedRoute = '/api/projects/' + uploadedProject.id;
  const form = new FormData();
  form.set('request', JSON.stringify({ ...payload, projectId: uploadedProject.id, prompt: '本地文件聊天测试，请只查看附件。' }));
  form.append('files', new Blob([Buffer.from(samplePng, 'base64')], { type: 'image/png' }), '截图.png');
  const pdf = await PDFDocument.create();
  pdf.addPage().drawText('Fixture PDF');
  form.append('files', new Blob([await pdf.save()], { type: 'application/pdf' }), '报告.pdf');
  const word = zipSync({ 'word/document.xml': encoder.encode('<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Word 需求 &amp; 验收</w:t></w:r></w:p></w:body></w:document>') });
  form.append('files', new Blob([word]), '需求.docx');
  form.append('files', new Blob(['纯文本规格']), '规格.txt');
  const uploaded = await eventList(await site.fetch(new Request(origin + '/api/generate', {
    method: 'POST', headers: { Cookie: cookie, Origin: origin }, body: form,
  }), env, ctx));
  assert.equal(uploaded.at(-1).summary, '已读取图片、PDF、Word 和文本。');
  const metadata = uploaded.find(({ type }) => type === 'attachments').attachments;
  assert.deepEqual(metadata.map(({ kind }) => kind), ['image', 'pdf', 'word', 'text']);
  const savedAttachments = await (await request(uploadedRoute, { cookie })).json();
  assert.deepEqual(savedAttachments.turns[0].attachments, metadata);
  const imagePath = uploadedRoute + '/attachments/' + metadata[0].id;
  assert.equal((await request(imagePath)).status, 404);
  const downloaded = await request(imagePath, { cookie });
  assert.match(downloaded.headers.get('content-disposition'), /^attachment;/);
  assert.equal(Buffer.from(await downloaded.arrayBuffer()).toString('base64'), samplePng);
  const repeated = await eventList(await request('/api/generate', { method: 'POST', cookie,
    payload: { ...payload, projectId: uploadedProject.id, prompt: '重新读取附件测试：重新打开刚才的截图。' } }));
  assert.equal(repeated.at(-1).summary, '重新看过这张截图。');

  projectUse.run('over_paused_limit', owner, uploadedProject.id, 600_000);
  delete env.ENFORCE_PROJECT_BUDGET;
  const beforeUnlimited = await (await request(uploadedRoute + '/budget', { cookie })).json();
  assert.equal(beforeUnlimited.limitMicros, null);
  assert.ok(beforeUnlimited.usedMicros > 500_000);
  assert.match(await probe(uploadedProject.id), /已读取/);
  const afterUnlimited = await (await request(uploadedRoute + '/budget', { cookie })).json();
  assert.equal(afterUnlimited.usedMicros, beforeUnlimited.usedMicros + 315);
  env.ENFORCE_PROJECT_BUDGET = 'true';
  assert.match(await probe(uploadedProject.id), /本项目的剩余金额不足/);

  delete env.ENFORCE_PROJECT_BUDGET;
  const snapshotAt = Date.now() - 2000;
  env.OPENAI_BALANCE_SNAPSHOT_AT = new Date(snapshotAt).toISOString();
  env.OPENAI_BALANCE_SNAPSHOT_USD = '1.00';
  const datedUse = sqlite.prepare('INSERT INTO model_attempts (id, owner, project_id, micros, recorded_at) VALUES (?, ?, ?, ?, ?)');
  sqlite.prepare('UPDATE model_attempts SET recorded_at = 0').run();
  datedUse.run('pre-balance-snapshot', owner, example.id, 300_000, snapshotAt - 1);
  datedUse.run('other-project-after-snapshot', owner, example.id, 100_000, snapshotAt);
  assert.match(await probe(uploadedProject.id), /已读取/);
  const estimate = await (await request(uploadedRoute + '/budget', { cookie })).json();
  assert.equal(estimate.limitMicros, null);
  assert.equal(estimate.apiRemainingMicros, 899685);
  assert.equal((await (await request('/api/projects/' + example.id + '/budget', { cookie })).json()).apiRemainingMicros, 899685);
  env.OPENAI_BALANCE_SNAPSHOT_USD = '0.10';
  assert.equal((await (await request(uploadedRoute + '/budget', { cookie })).json()).apiRemainingMicros, 0);
} finally {
  globalThis.fetch = nativeFetch;
  sqlite.close();
}
console.log('Verified image, PDF, DOCX and text attachment model parts, project-only download and attachment recall, plus prior chat and coding workflows. No paid calls.');
