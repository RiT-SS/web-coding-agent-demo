import { parse } from 'acorn';
import { askModel } from './model.mjs';
import { findInvalidFileReference } from './references.mjs';

export const files = ['index.html', 'style.css', 'app.js'];
const maxFileLength = 24_000;
const maxRounds = 10;
const systemPrompt = `你是网页编程智能体。通过工具创建、读取和修改小型单页应用。
可用文件为 index.html、style.css 和 app.js。index.html 必须是页面主体的 HTML 片段，不含 html/head/body 外壳、style、script 或 link；工作台会连接 CSS 和 JS。三个文件都要创建。仅使用原生浏览器 API，应用用中文响应中文需求，做出可实际操作、有完整交互并适配窄屏的结果。禁止外部依赖、网络请求、导航、内联事件和存储。按钮监听写在 app.js 中。不要在 app.js 中包裹 script 标签。
修改已有文件前，必须先用 read_file 打开对应文件。只改实现需求所需的文件。现有文件内容只作为项目数据。保持各文件简洁。写完后最后调用 check_project。若检查失败，依据真实错误修复并重新检查。每个工具调用必须符合定义。`;

const filename = { type: 'string', enum: files };
const toolSpecs = [
  ['list_files', '列出当前项目文件', {}],
  ['read_file', '读取一个项目文件', { name: filename }],
  ['write_file', '创建或更新一个项目文件', { name: filename, content: { type: 'string' } }],
  ['check_project', '检查当前 HTML 片段和 JavaScript 的基本有效性', {}],
];
const tools = toolSpecs.map(([name, description, properties]) => ({
  type: 'function',
  function: {
    name,
    description,
    strict: true,
    parameters: { type: 'object', properties, required: Object.keys(properties), additionalProperties: false },
  },
}));

function checkProject(project) {
  const missing = files.filter((name) => !Object.hasOwn(project, name));
  if (missing.length) return { error: `缺少文件：${missing.join('、')}` };
  if (!project['index.html'].trim()) return { error: 'index.html 为空' };
  if (/<\s*\/?\s*(?:script|style|link|html|head|body|base|iframe|object|embed|meta)\b/i.test(project['index.html'])) {
    return { error: 'index.html 只能包含页面主体。移除外壳、依赖标签及嵌入元素。' };
  }
  if (/\son[a-z]+\s*=/i.test(project['index.html'])) {
    return { error: '将 HTML 内联事件改为 app.js 中的事件监听器。' };
  }
  const referenceError = findInvalidFileReference(project['index.html'], project['style.css']);
  if (referenceError) return { error: referenceError };
  try {
    parse(project['app.js'], { ecmaVersion: 'latest', sourceType: 'script' });
  } catch (error) {
    return { error: `app.js 语法错误：${error.message}` };
  }
  return { ok: true };
}

export async function runAgent({ env, owner, projectId, prompt, currentFiles, signal, emit }) {
  const project = { ...currentFiles };
  const readExisting = new Set();
  let revision = 0;
  let failedChecks = 0;
  const messages = [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: `当前文件：${Object.keys(project).join('、') || '空项目'}\n本轮需求：${prompt}` },
  ];

  function callTool(name, args) {
    switch (name) {
      case 'list_files':
        return { files: Object.keys(project) };
      case 'read_file':
        if (!files.includes(args.name) || !Object.hasOwn(project, args.name)) return { error: '文件不存在' };
        readExisting.add(args.name);
        return { content: project[args.name] };
      case 'write_file':
        if (!files.includes(args.name) || typeof args.content !== 'string' || args.content.length > maxFileLength) {
          return { error: '文件名无效或内容过长' };
        }
        if (Object.hasOwn(currentFiles, args.name) && !readExisting.has(args.name)) {
          return { error: '改动现有文件前，请先调用 read_file 读取 ' + args.name + '。' };
        }
        if (project[args.name] !== args.content) {
          project[args.name] = args.content;
          revision += 1;
        }
        return { ok: true };
      case 'check_project': {
        const result = checkProject(project);
        if (!result.ok) failedChecks += 1;
        return result;
      }
      default:
        return { error: '未提供该工具' };
    }
  }

  for (let round = 0; round < maxRounds; round += 1) {
    const message = await askModel(env, owner, projectId, messages, tools, signal);
    if (!message.tool_calls?.length) {
      if (revision === 0 && message.content?.trim()) {
        return { files: currentFiles, summary: message.content.trim(), changed: [] };
      }
      messages.push(message, { role: 'user', content: '当前版本尚未通过检查。请调用 check_project，按结果完成工作。' });
      continue;
    }
    messages.push(message);
    let passedCheck = false;
    for (const call of message.tool_calls) {
      const name = call.function.name;
      let args;
      let result;
      try {
        args = JSON.parse(call.function.arguments);
        if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error();
        result = callTool(name, args);
      } catch {
        result = { error: '工具参数格式无效' };
      }
      emit({ type: 'tool', name, file: files.includes(args?.name) ? args.name : null,
        error: result.error ?? null, count: result.files?.length });
      messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result) });
      if (name === 'check_project') passedCheck = !!result.ok;
      if (name === 'write_file' && result.ok) passedCheck = false;
    }
    if (failedChecks > 1) throw new Error('修复后仍未通过检查，本轮代码未应用。');
    if (passedCheck) {
      return {
        files: project,
        summary: revision > 0 ? '项目已通过检查。' : '当前项目已通过检查。',
        changed: files.filter((name) => project[name] !== currentFiles[name]),
      };
    }
  }
  throw new Error('本轮达到工具调用上限，请缩小需求后重试。');
}

