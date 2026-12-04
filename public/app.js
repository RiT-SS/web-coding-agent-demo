const elements = Object.fromEntries([
  'timeline', 'intro', 'model-status', 'compose', 'prompt', 'submit', 'new-project',
  'show-preview', 'show-code', 'preview', 'preview-empty', 'preview-error', 'editor',
  'file-list', 'file-source', 'build-status', 'project-list', 'open-example',
  'delete-project', 'delete-dialog', 'delete-description', 'project-feedback', 'project-feedback-text', 'undo-delete',
].map((id) => [id, document.getElementById(id)]));

const fileNames = ['index.html', 'style.css', 'app.js'];
const toolLabels = { list_files: '列出文件', read_file: '读取文件', write_file: '写入文件', check_project: '检查项目' };
let files = {};
let activeFile = fileNames[0];
let frame;
let previewToken;
let building = false;
let lastPreviewFailed = false;
let activeProjectId = null;
let modelConfigured = false;
let trace;
let undoProjectId = null;

function addMessage(text, kind = '') {
  elements.intro.hidden = true;
  const message = document.createElement('p');
  message.className = 'message ' + kind;
  message.textContent = text;
  elements.timeline.append(message);
  elements.timeline.scrollTop = elements.timeline.scrollHeight;
}

function showView(view) {
  const preview = view === 'preview';
  elements.preview.hidden = !preview;
  elements.editor.hidden = preview;
  elements['show-preview'].setAttribute('aria-pressed', String(preview));
  elements['show-code'].setAttribute('aria-pressed', String(!preview));
}

function renderCode() {
  elements['file-list'].replaceChildren(...fileNames.filter((name) => Object.hasOwn(files, name)).map((name) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = name;
    if (activeFile === name) button.setAttribute('aria-current', 'true');
    button.addEventListener('click', () => {
      activeFile = name;
      renderCode();
      elements['file-list'].querySelector('[aria-current]')?.focus();
    });
    return button;
  }));
  elements['file-source'].textContent = files[activeFile] ?? '生成网页后可查看源码。';
}

function renderPreview() {
  frame?.remove();
  frame = undefined;
  lastPreviewFailed = false;
  const empty = !Object.hasOwn(files, 'index.html');
  elements['preview-empty'].hidden = !empty;
  elements['preview-error'].hidden = true;
  elements['preview-error'].textContent = '';
  if (empty) return;
  previewToken = crypto.randomUUID();
  const nonce = crypto.randomUUID();
  const payload = JSON.stringify({ files, token: previewToken }).replaceAll('<', '\\u003c');
  const bootstrap = [
    'const project = ' + payload + ';',
    'const report = (kind, message) => parent.postMessage({preview: project.token, kind, message}, "*");',
    'addEventListener("error", (event) => report("error", event.message || "预览脚本出错"));',
    'addEventListener("unhandledrejection", (event) => report("error", String(event.reason)));',
    'const style = document.createElement("style");',
    'style.textContent = project.files["style.css"];',
    'document.head.append(style);',
    'document.body.innerHTML = project.files["index.html"];',
    'const script = document.createElement("script");',
    'script.nonce = document.currentScript.nonce;',
    'script.textContent = project.files["app.js"];',
    'document.body.append(script);',
    'report("ready", "");',
  ].join('\n');
  const policy = "default-src 'none'; script-src 'nonce-" + nonce + "'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'";
  frame = document.createElement('iframe');
  frame.title = '生成应用预览';
  frame.setAttribute('sandbox', 'allow-scripts');
  frame.referrerPolicy = 'no-referrer';
  frame.srcdoc = '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<meta http-equiv="Content-Security-Policy" content="' + policy + '"></head><body>' +
    '<script nonce="' + nonce + '">' + bootstrap + '</script></body></html>';
  elements.preview.append(frame);
}

window.addEventListener('message', (event) => {
  if (!frame || event.source !== frame.contentWindow || event.origin !== 'null' || event.data?.preview !== previewToken) return;
  if (event.data.kind === 'error') {
    lastPreviewFailed = true;
    elements['preview-error'].textContent = '预览运行错误 · ' + String(event.data.message).slice(0, 260);
    elements['preview-error'].hidden = false;
    if (!building) elements['build-status'].textContent = '预览有错误';
  } else if (event.data.kind === 'ready' && !lastPreviewFailed && !building) {
    elements['build-status'].textContent = '预览就绪';
  }
});

function addTraceLine(text) {
  if (!trace) {
    const disclosure = document.createElement('details');
    disclosure.className = 'build-trace';
    const label = document.createElement('summary');
    label.textContent = '查看生成过程';
    trace = document.createElement('ul');
    disclosure.append(label, trace);
    elements.timeline.append(disclosure);
  }
  const line = document.createElement('li');
  line.textContent = text;
  trace.append(line);
}

function addToolEvent(event) {
  const detail = event.file ? ' · ' + event.file : '';
  const outcome = event.error ? ' · ' + event.error : event.name === 'check_project' ? ' · 通过' : '';
  addTraceLine((toolLabels[event.name] || '调用工具') + detail + outcome);
}

function addOutcome(summary, changed, hadPreview) {
  if (!changed.length) {
    addMessage(summary);
    return;
  }
  addTraceLine('变更文件 · ' + changed.join('、'));
  addMessage(hadPreview ? '已更新，试试预览里的新版本。' : '网页已生成，可以直接试用预览。');
}

function reportEvent(event) {
  if (event.type === 'tool') {
    addToolEvent(event);
    return false;
  }
  if (event.title) elements['project-list'].selectedOptions[0].textContent = event.title;
  if (event.type === 'error') throw new Error(event.error);
  if (event.type !== 'result') return false;
  const hadPreview = Boolean(frame);
  if (event.changed.length) {
    files = event.files;
    renderCode();
    renderPreview();
    showView('preview');
  }
  addOutcome(event.summary, event.changed, hadPreview);
  return true;
}

async function consumeBuild(response) {
  if (!response.ok) {
    const payload = await response.json().catch(() => ({}));
    throw new Error(payload.error || '构建请求失败。');
  }
  let buffer = '';
  let completed = false;
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    buffer += chunk;
    const lines = buffer.split('\n');
    buffer = lines.pop();
    for (const line of lines) {
      if (line.trim()) completed = reportEvent(JSON.parse(line)) || completed;
    }
  }
  if (buffer.trim()) completed = reportEvent(JSON.parse(buffer)) || completed;
  if (!completed) throw new Error('构建连接提前结束，请重试。');
}

function setBusy(busy) {
  building = busy;
  elements.submit.textContent = frame ? '继续修改' : '生成网页';
  elements.prompt.placeholder = frame ? '例如，加一个按人数分摊的选项…' : '例如，做一个能按人数分摊的费用计算器…';
  elements.submit.disabled = busy || !modelConfigured;
  elements['new-project'].disabled = busy;
  elements['open-example'].disabled = busy;
  elements['project-list'].disabled = busy || !elements['project-list'].options.length;
  elements['delete-project'].disabled = busy || !activeProjectId;
  elements['undo-delete'].disabled = busy;
}

async function requestProject(path = '', method = 'GET') {
  const response = await fetch('/api/projects' + path, { method });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || '项目暂时无法打开。');
  return data;
}

function showProject(project) {
  activeProjectId = project?.id ?? null;
  if (project && !Array.from(elements['project-list'].options).some(({ value }) => value === project.id)) {
    elements['project-list'].prepend(new Option(project.title, project.id));
  }
  elements['project-list'].value = activeProjectId ?? '';
  history.replaceState(null, '', activeProjectId ? '#' + activeProjectId : location.pathname + location.search);
  files = project?.files ?? {};
  const turns = project?.turns ?? [];
  activeFile = fileNames[0];
  elements.timeline.replaceChildren(elements.intro);
  elements.intro.hidden = false;
  elements.prompt.value = '';
  trace = undefined;
  let hadPreview = false;
  if (Object.keys(files).length && !turns.length) {
    addMessage('试试调整计算器的原价、折扣或人数。');
  }
  for (const turn of turns) {
    trace = undefined;
    addMessage(turn.prompt, 'user');
    turn.events.forEach(addToolEvent);
    if (turn.error) addMessage(turn.error, 'error');
    else {
      addOutcome(turn.summary, turn.changed, hadPreview);
      hadPreview ||= Boolean(turn.changed.length);
    }
  }
  elements['build-status'].textContent = Object.keys(files).length ? '已保存' : '';
  renderPreview();
  renderCode();
  showView('preview');
}

async function selectProject(path, method) {
  setBusy(true);
  try {
    showProject(await requestProject(path, method));
  } catch (error) {
    addMessage(error.message, 'error');
    elements['project-list'].value = activeProjectId ?? '';
  } finally {
    setBusy(false);
  }
}

async function initializeProjects() {
  setBusy(true);
  try {
    const projects = await requestProject();
    elements['project-list'].replaceChildren(...projects.map(({ id, title }) => new Option(title, id)));
    const requested = projects.find(({ id }) => '#' + id === location.hash) ?? projects[0];
    showProject(requested ? await requestProject('/' + requested.id) : null);
  } catch (error) {
    addMessage(error.message, 'error');
  } finally {
    setBusy(false);
  }
}

function showProjectFeedback(message, deletedId = null) {
  undoProjectId = deletedId;
  elements['project-feedback-text'].textContent = message;
  elements['undo-delete'].hidden = !deletedId;
  elements['project-feedback'].hidden = false;
}

async function deleteActiveProject() {
  const id = activeProjectId;
  if (building || !id) return;
  setBusy(true);
  try {
    await requestProject('/' + id, 'DELETE');
    elements['project-list'].selectedOptions[0]?.remove();
    showProject(null);
    showProjectFeedback('项目已删除。', id);
    const next = elements['project-list'].options[0]?.value;
    if (next) showProject(await requestProject('/' + next));
  } catch (error) {
    showProjectFeedback(error.message, undoProjectId);
  } finally {
    setBusy(false);
  }
}

async function undoDelete() {
  if (building || !undoProjectId) return;
  setBusy(true);
  try {
    showProject(await requestProject('/' + undoProjectId + '/restore', 'POST'));
    showProjectFeedback('项目已恢复。');
  } catch (error) {
    showProjectFeedback(error.message, undoProjectId);
  } finally {
    setBusy(false);
  }
}

elements.compose.addEventListener('submit', async (event) => {
  event.preventDefault();
  const prompt = elements.prompt.value.trim();
  if (building || !prompt || !modelConfigured) return;
  setBusy(true);
  let failed = false;
  try {
    if (!activeProjectId) showProject(await requestProject('', 'POST'));
    elements.prompt.value = '';
    trace = undefined;
    elements['build-status'].textContent = frame ? '正在修改网页…' : '正在生成网页…';
    addMessage(prompt, 'user');
    const response = await fetch('/api/generate', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt, projectId: activeProjectId }),
    });
    await consumeBuild(response);
  } catch (error) {
    failed = true;
    addMessage(error.message, 'error');
    if (!elements.prompt.value) elements.prompt.value = prompt;
  } finally {
    elements['build-status'].textContent = failed ? '本轮未完成' :
      lastPreviewFailed ? '预览有错误' : frame ? '预览就绪' : '';
    setBusy(false);
    elements.prompt.focus();
  }
});

elements.prompt.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.isComposing) {
    event.preventDefault();
    elements.compose.requestSubmit();
  }
});
elements.intro.querySelectorAll('[data-prompt]').forEach((button) => {
  button.addEventListener('click', () => {
    elements.prompt.value = button.dataset.prompt;
    elements.prompt.focus();
  });
});
elements['show-preview'].addEventListener('click', () => showView('preview'));
elements['show-code'].addEventListener('click', () => showView('code'));
elements['new-project'].addEventListener('click', () => void selectProject('', 'POST'));
elements['open-example'].addEventListener('click', () => void selectProject('?example=quote', 'POST'));
elements['delete-project'].addEventListener('click', () => {
  const title = elements['project-list'].selectedOptions[0]?.textContent;
  if (!title) return;
  elements['delete-description'].textContent = '「' + title + '」将从项目列表移除。你可以在当前页面撤销。';
  const dialog = elements['delete-dialog'];
  dialog.returnValue = '';
  dialog.showModal();
});
elements['delete-dialog'].addEventListener('close', () => {
  if (elements['delete-dialog'].returnValue === 'delete') void deleteActiveProject();
});
elements['undo-delete'].addEventListener('click', () => void undoDelete());
elements['project-list'].addEventListener('change', () => {
  void selectProject('/' + elements['project-list'].value, 'GET');
});

void initializeProjects();
fetch('/api/status').then((response) => response.json()).then(({ configured }) => {
  modelConfigured = configured;
  elements.submit.disabled = building || !configured;
  elements['model-status'].textContent = configured ? '' : '在线生成暂不可用';
}).catch(() => {
  elements['model-status'].textContent = '服务未连接';
});
