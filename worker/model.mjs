import { HttpError } from './store.mjs';

const model = 'gpt-5.4-mini';
const projectMicros = 500_000;
const inputMicros = 0.75;
const outputMicros = 4.5;
const encoder = new TextEncoder();

function cost(input, output) {
  return Math.ceil(input * inputMicros + output * outputMicros);
}

function projectLimit(env) {
  return env.ENFORCE_PROJECT_BUDGET === 'true' ? projectMicros : null;
}

export async function projectUsage(env, projectId) {
  const row = await env.DB.prepare(`
    SELECT coalesce(sum(micros), 0) AS used,
      coalesce(sum(CASE WHEN input_tokens IS NULL THEN micros ELSE 0 END), 0) AS reserved
    FROM model_attempts WHERE project_id = ?
  `).bind(projectId).first();
  return { usedMicros: row.used, reservedMicros: row.reserved, limitMicros: projectLimit(env) };
}

export async function estimatedApiBalance(env) {
  const amount = env.OPENAI_BALANCE_SNAPSHOT_USD ?? '';
  const snapshotAt = Date.parse(env.OPENAI_BALANCE_SNAPSHOT_AT);
  const snapshotMicros = Math.round(Number(amount) * 1_000_000);
  if (!/^\d+(?:\.\d{1,6})?$/.test(amount) || !Number.isSafeInteger(snapshotMicros)
    || !Number.isFinite(snapshotAt) || snapshotAt <= 0 || snapshotAt > Date.now()) return null;
  const row = await env.DB.prepare(`
    SELECT coalesce(sum(micros), 0) AS used
    FROM model_attempts WHERE recorded_at >= ? AND project_id IS NOT NULL
  `).bind(snapshotAt).first();
  return Math.max(0, snapshotMicros - row.used);
}

async function reserve(env, owner, projectId, requestId, inputEstimate) {
  const limit = projectLimit(env);
  const error = '本项目的剩余金额不足以发出下一次模型请求。已保存的版本仍可打开。';
  let outputTokens = null;
  if (limit !== null) {
    const { usedMicros } = await projectUsage(env, projectId);
    outputTokens = Math.floor((limit - usedMicros - cost(inputEstimate, 0)) / outputMicros);
    if (outputTokens < 1) throw new HttpError(429, error);
  }
  const id = crypto.randomUUID();
  const reserved = cost(inputEstimate, outputTokens ?? 0);
  const row = await env.DB.prepare(`
    INSERT INTO model_attempts (id, owner, project_id, micros, request_id, pending, recorded_at)
    SELECT ?, ?, ?, ?, ?, 1, ?
    WHERE (? IS NULL OR (SELECT coalesce(sum(micros), 0) FROM model_attempts WHERE project_id = ?) + ? <= ?)
      AND EXISTS (SELECT 1 FROM projects WHERE id = ? AND owner = ? AND lock_id = ? AND deleted_at IS NULL)
      AND NOT EXISTS (SELECT 1 FROM stopped_builds WHERE project_id = ? AND request_id = ?)
    RETURNING id
  `).bind(id, owner, projectId, reserved, requestId, Date.now(), limit, projectId, reserved, limit,
    projectId, owner, requestId, projectId, requestId).first();
  if (!row) {
    if (limit !== null) throw new HttpError(429, error);
    throw new HttpError(409, '本轮生成已结束，请重新发送。');
  }
  return { id, outputTokens };
}

async function readCompletion(response, updates, signal) {
  if (!response.headers.get('Content-Type')?.includes('text/event-stream')) {
    const reply = await response.json();
    updates.usage = reply.usage;
    return reply.choices?.[0];
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const calls = [];
  let content = '';
  let reason = null;
  let pending = '';
  let finished = false;

  function addText(value) {
    if (typeof value !== 'string') return '';
    updates.outputBytes += encoder.encode(value).byteLength;
    return value;
  }

  function handle(line) {
    if (!line.startsWith('data:')) return;
    const data = line.slice(5).trim();
    if (data === '[DONE]') { finished = true; return; }
    const chunk = JSON.parse(data);
    if (chunk.error) throw new HttpError(502, '模型响应提前中断。');
    if (chunk.usage) updates.usage = chunk.usage;
    const choice = chunk.choices?.[0];
    if (!choice) return;
    reason = choice.finish_reason || reason;
    content += addText(choice.delta?.content ?? choice.delta?.refusal);
    for (const delta of choice.delta?.tool_calls ?? []) {
      const call = calls[delta.index] ??= { type: 'function', function: { name: '', arguments: '' } };
      if (delta.id) call.id = delta.id;
      call.function.name += addText(delta.function?.name);
      call.function.arguments += addText(delta.function?.arguments);
    }
  }

  const interrupt = () => { void reader.cancel(signal.reason).catch(() => {}); };
  signal.addEventListener('abort', interrupt, { once: true });
  try {
    while (!finished) {
      signal.throwIfAborted();
      const chunk = await reader.read();
      signal.throwIfAborted();
      if (chunk.done) break;
      const lines = (pending + decoder.decode(chunk.value, { stream: true })).split('\n');
      pending = lines.pop();
      for (const line of lines) handle(line);
    }
    if (!finished && pending) handle(pending + decoder.decode());
    if (!reason) throw new HttpError(502, '模型响应提前中断。');
    return { finish_reason: reason, message: { content, ...(calls.length ? { tool_calls: calls } : {}) } };
  } finally {
    signal.removeEventListener('abort', interrupt);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function settle(db, reservation, updates, inputEstimate) {
  const input = updates.usage?.prompt_tokens;
  const output = updates.usage?.completion_tokens;
  if (Number.isSafeInteger(input) && input >= 0 && Number.isSafeInteger(output) && output >= 0) {
    await db.prepare('UPDATE model_attempts SET micros = ?, input_tokens = ?, output_tokens = ?, pending = 0 WHERE id = ?')
      .bind(cost(input, output), input, output, reservation.id).run();
  } else if (!updates.dispatched || updates.rejected) {
    await db.prepare('DELETE FROM model_attempts WHERE id = ?').bind(reservation.id).run();
  } else {
    const outputEstimate = Math.min(reservation.outputTokens ?? Infinity, updates.outputBytes);
    await db.prepare('UPDATE model_attempts SET micros = ?, pending = 0 WHERE id = ?')
      .bind(cost(inputEstimate, outputEstimate), reservation.id).run();
  }
}

export async function askModel(env, owner, projectId, requestId, messages, tools, signal, attachmentTokens = 0) {
  signal.throwIfAborted();
  const payload = {
    model, messages, tools, parallel_tool_calls: false, stream: true, stream_options: { include_usage: true },
    reasoning_effort: 'none', service_tier: 'default', store: false,
  };
  // Images and PDFs are billed for decoded content, not their Base64 transport.
  const textMessages = messages.map((message) => Array.isArray(message.content)
    ? { ...message, content: message.content.filter(({ type }) => type === 'text') } : message);
  const inputEstimate = encoder.encode(JSON.stringify({ ...payload, messages: textMessages })).byteLength + 1024 + attachmentTokens;
  const reservation = await reserve(env, owner, projectId, requestId, inputEstimate);
  if (reservation.outputTokens !== null) payload.max_completion_tokens = reservation.outputTokens;
  const updates = { dispatched: false, rejected: false, outputBytes: 0, usage: null };
  try {
    signal.throwIfAborted();
    updates.dispatched = true;
    const response = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + env.OPENAI_API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload), signal, redirect: 'manual',
    });
    if (!response.ok) {
      updates.rejected = response.status >= 400 && response.status < 500;
      const reply = await response.json().catch(() => ({}));
      updates.usage = reply.usage;
      console.warn('Model API rejected the request', response.status, reply.error?.code);
      if (reply.error?.code === 'context_length_exceeded') throw new HttpError(502, '模型服务提示本次内容超出其可处理的范围。');
      throw new HttpError(502, response.status === 429 ? '模型服务暂时限流或额度不足。' : '模型服务请求失败。');
    }
    const choice = await readCompletion(response, updates, signal);
    signal.throwIfAborted();
    if (!choice?.message) throw new HttpError(502, '模型没有返回有效消息。');
    return { message: choice.message, truncated: choice.finish_reason === 'length' };
  } finally {
    await settle(env.DB, reservation, updates, inputEstimate);
  }
}
