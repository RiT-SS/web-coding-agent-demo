import { HttpError } from './store.mjs';

const model = 'gpt-5.4-mini';
const maxOutputTokens = 1800;
const maxBodyBytes = 30_000;
const siteMicros = 1_000_000;
const maxSiteCalls = 80;
const visitorCalls = 20;

function cost(input, output) {
  return Math.ceil(input * 0.75 + output * 4.5);
}

async function reserve(db, owner, body) {
  const bytes = new TextEncoder().encode(body).byteLength;
  if (bytes > maxBodyBytes) throw new HttpError(400, '本轮代码上下文过长，请缩小修改范围。');
  const id = crypto.randomUUID();
  const estimate = cost(bytes + 1024, maxOutputTokens);
  const row = await db.prepare(`
    INSERT INTO model_attempts (id, owner, micros)
    SELECT ?, ?, ?
    WHERE (SELECT count(*) FROM model_attempts) < ?
      AND (SELECT count(*) FROM model_attempts WHERE owner = ?) < ?
      AND (SELECT coalesce(sum(micros), 0) FROM model_attempts) + ? <= ?
    RETURNING id
  `).bind(id, owner, estimate, maxSiteCalls, owner, visitorCalls, estimate, siteMicros).first();
  if (!row) throw new HttpError(429, '生成额度已用完。已有项目和计算器示例仍可打开。');
  return id;
}

async function settle(db, id, usage) {
  const input = usage?.prompt_tokens;
  const output = usage?.completion_tokens;
  if (Number.isSafeInteger(input) && input >= 0 && Number.isSafeInteger(output) && output >= 0) {
    await db.prepare('UPDATE model_attempts SET micros = ?, input_tokens = ?, output_tokens = ? WHERE id = ?')
      .bind(cost(input, output), input, output, id).run();
  }
}

export async function askModel(env, owner, messages, tools, signal) {
  const body = JSON.stringify({
    model, messages, tools, parallel_tool_calls: false, max_completion_tokens: maxOutputTokens,
    reasoning_effort: 'none', store: false,
  });
  let phase = 'reserve';
  let response;
  let reply;
  try {
    const id = await reserve(env.DB, owner, body);
    phase = 'request';
    response = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + env.OPENAI_API_KEY, 'Content-Type': 'application/json' },
      body, signal, redirect: 'manual',
    });
    reply = await response.json().catch(() => ({}));
    phase = 'settle';
    await settle(env.DB, id, reply.usage);
  } catch (error) {
    if (!(error instanceof HttpError)) {
      const detail = String(error?.message ?? '').replaceAll(env.OPENAI_API_KEY, '[redacted]').slice(0, 240);
      console.error('Model request failed', phase, error?.name, detail);
    }
    throw error;
  }
  if (!response.ok) {
    console.warn('Model API rejected the request', response.status);
    // Keep failed requests reserved unless the API reports actual usage.
    throw new HttpError(502, response.status === 429 ? '模型服务暂时限流或额度不足。' : '模型服务请求失败。');
  }
  const message = reply.choices?.[0]?.message;
  if (!message) throw new HttpError(502, '模型没有返回有效消息。');
  return { role: 'assistant', content: message.content ?? null, ...(message.tool_calls ? { tool_calls: message.tool_calls } : {}) };
}
