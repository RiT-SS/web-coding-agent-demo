import { createServer } from 'node:http';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import site from '../dist/server/index.js';
import { sqliteD1 } from './sqlite-d1.mjs';

const migrations = new URL('../drizzle/', import.meta.url);
const sqlite = new DatabaseSync(':memory:');
for (const name of readdirSync(migrations).filter((name) => name.endsWith('.sql')).sort()) {
  sqlite.exec(readFileSync(new URL(name, migrations), 'utf8'));
}

const env = { DB: sqliteD1(sqlite), OPENAI_API_KEY: 'local-preview-fixture' };
const ctx = { waitUntil(promise) { void promise; } };
const changes = [
  { name: 'read_file', args: { name: 'app.js' } },
  { name: 'edit_file', args: { name: 'app.js', mode: 'append', earlier: '', content: '\nthrow new Error("启动失败演示");\n' } },
  { name: 'check_project', args: {} },
];

// The replay uses the real Worker and sandbox while replacing the model with a fixed response.
globalThis.fetch = async (url, options) => {
  if (url !== 'https://api.openai.com/v1/chat/completions') throw new Error('The replay is offline.');
  const input = JSON.parse(options.body);
  const routing = input.tools.some(({ function: tool }) => tool.name === 'begin_edit');
  const step = input.messages.filter(({ role, tool_call_id: id }) => role === 'tool' && id !== 'mode_replay').length;
  const action = routing ? { name: 'begin_edit', args: {} } : changes[step];
  if (!action) throw new Error('The fixture did not finish the expected tool sequence.');
  return Response.json({
    choices: [{
      finish_reason: 'tool_calls',
      message: { role: 'assistant', tool_calls: [{
        id: routing ? 'mode_replay' : 'failure_replay_' + step,
        type: 'function',
        function: { name: action.name, arguments: JSON.stringify(action.args) },
      }] },
    }],
    usage: { prompt_tokens: 0, completion_tokens: 0 },
  });
};

const server = createServer(async (incoming, outgoing) => {
  try {
    const url = new URL(incoming.url, 'http://' + incoming.headers.host);
    const init = { method: incoming.method, headers: incoming.headers };
    if (incoming.method === 'POST') Object.assign(init, { body: Readable.toWeb(incoming), duplex: 'half' });
    const response = await site.fetch(new Request(url, init), env, ctx);
    outgoing.writeHead(response.status, Object.fromEntries(response.headers));
    if (response.body) await pipeline(Readable.fromWeb(response.body), outgoing);
    else outgoing.end();
  } catch (error) {
    console.error(error);
    if (!outgoing.headersSent) outgoing.writeHead(500);
    outgoing.end();
  }
});

server.listen(Number(process.argv[2] ?? 8080), '127.0.0.1', () => {
  console.log('http://127.0.0.1:' + server.address().port);
  console.log('打开计算器示例，发送「在独立预览中演示脚本启动失败」，再操作原计算器。');
});
