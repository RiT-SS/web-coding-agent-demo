import { HttpError } from './store.mjs';

const model = 'gpt-5.4-mini';
export const defaultOutputTokens = 3200;
export const retryOutputTokens = 5500;
const maxBodyBytes = 100_000;
const siteMicros = 1_000_000;
const defaultProjectMicros = 200_000;

function cost(input, output) {
  return Math.ceil(input * 0.75 + output * 4.5);
}

function projectLimit(env) {
  if (env.DEMO_PROJECT_BUDGET_USD == null) return defaultProjectMicros;
  const amount = Math.round(Number(env.DEMO_PROJECT_BUDGET_USD) * 1_000_000);
  return Number.isSafeInteger(amount) && amount >= 0 && amount <= siteMicros ? amount : defaultProjectMicros;
}

export async function projectUsage(env, projectId) {
  const row = await env.DB.prepare(`
    SELECT coalesce(sum(micros), 0) AS used,
      coalesce(sum(CASE WHEN input_tokens IS NULL THEN micros ELSE 0 END), 0) AS reserved
    FROM model_attempts WHERE project_id = ?
  `).bind(projectId).first();
  return { usedMicros: row.used, reservedMicros: row.reserved, limitMicros: projectLimit(env) };
}

async function reserve(env, owner, projectId, body, outputTokens) {
  const bytes = new TextEncoder().encode(body).byteLength;
  if (bytes > maxBodyBytes) throw new HttpError(400, '本轮代码上下文过长，请缩小修改范围。');
  const id = crypto.randomUUID();
  const estimate = cost(bytes + 1024, outputTokens);
  const row = await env.DB.prepare(`
    INSERT INTO model_attempts (id, owner, project_id, micros)
    SELECT ?, ?, ?, ?
    WHERE (SELECT coalesce(sum(micros), 0) FROM model_attempts WHERE project_id = ?) + ? <= ?
      AND (SELECT coalesce(sum(micros), 0) FROM model_attempts) + ? <= ?
    RETURNING id
  `).bind(id, owner, projectId, estimate, projectId, estimate, projectLimit(env), estimate, siteMicros).first();
  if (!row) {
    const usage = await projectUsage(env, projectId);
    if (usage.usedMicros + estimate > usage.limitMicros) {
      throw new HttpError(429, '本项目的剩余金额不足以发出下一次模型请求。已保存的版本仍可打开。');
    }
    throw new HttpError(429, '全站的剩余金额不足以发出下一次模型请求。已保存的版本仍可打开。');
  }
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

export async function askModel(env, owner, projectId, messages, tools, signal, outputTokens = defaultOutputTokens) {
  const body = JSON.stringify({
    model, messages, tools, parallel_tool_calls: false, max_completion_tokens: outputTokens,
    reasoning_effort: 'none', store: false,
  });
  let phase = 'reserve';
  let response;
  let reply;
  try {
    const id = await reserve(env, owner, projectId, body, outputTokens);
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
  const choice = reply.choices?.[0];
  if (!choice?.message) throw new HttpError(502, '模型没有返回有效消息。');
  return { message: choice.message, truncated: choice.finish_reason === 'length' };
}
