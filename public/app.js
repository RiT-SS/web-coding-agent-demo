const elements = Object.fromEntries([
  'timeline', 'intro', 'model-status', 'compose', 'prompt', 'file-mentions', 'submit', 'new-project',
  'show-preview', 'show-code', 'preview', 'preview-empty', 'preview-error', 'editor',
  'file-list', 'file-source', 'build-status', 'fit-preview', 'project-list', 'open-example',
  'delete-project', 'delete-dialog', 'delete-description', 'project-feedback', 'project-feedback-text', 'undo-delete',
  'project-budget', 'show-versions', 'versions', 'version-list', 'version-status', 'version-preview', 'restore-version',
].map((id) => [id, document.getElementById(id)]));

const fileNames = ['index.html', 'style.css', 'app.js'];
const toolLabels = { list_files: '列出文件', read_file: '读取文件', write_file: '写入文件', edit_file: '局部编辑', check_project: '检查项目',
  find_images: '搜索图片', import_images: '导入图片', chat_reply: '对话回复' };
let files = {};
let activeFile = fileNames[0];
let frame;
let imageCredits;
let previewToken;
let fitPreviewMode = 'auto';
let previewFit = { scale: 1, fits: true };
let pendingPreview;
let building = false;
let activeBuild;
let lastPreviewFailed = false;
let activeProjectId = null;
let modelConfigured = false;
let trace;
let undoProjectId = null;
let budgetRequest = 0;
let versionRequest = 0;
let versionChoices = [];
let loadedVersion = null;
let mentionMenu = null;

function closeFileMentions() {
  mentionMenu = null;
  elements['file-mentions'].hidden = true;
  elements.prompt.removeAttribute('aria-activedescendant');
}

function focusFileMention(index) {
  mentionMenu.index = index;
  const rows = elements['file-mentions'].querySelectorAll('[role="option"]');
  rows.forEach((row, position) => row.setAttribute('aria-selected', String(position === index)));
  elements.prompt.setAttribute('aria-activedescendant', rows[index].id);
}

function insertFileMention(index) {
  const { start, end, options } = mentionMenu;
  const separator = /^\s/.test(elements.prompt.value.slice(end)) ? '' : ' ';
  elements.prompt.setRangeText('@' + options[index] + separator, start, end, 'end');
  closeFileMentions();
  elements.prompt.focus();
}

function updateFileMentions() {
  const field = elements.prompt;
  const caret = field.selectionStart;
  const text = field.value.slice(0, caret).match(/(?:^|[^\w.@＠+-])([@＠][\w.-]*)$/)?.[1];
  if (building || !text || field.selectionEnd !== caret) return closeFileMentions();
  const query = text.slice(1).toLowerCase();
  const choices = fileNames.filter((name) => Object.hasOwn(files, name));
  const options = choices.filter((name) => name.startsWith(query));
  const end = caret + field.value.slice(caret).match(/^[\w.-]*/)[0].length;
  mentionMenu = { start: caret - text.length, end, options, index: 0 };
  const menu = elements['file-mentions'];
  menu.replaceChildren();
  menu.hidden = false;
  if (!options.length) {
    const hint = document.createElement('li');
    hint.setAttribute('role', 'presentation');
    hint.className = 'muted';
    hint.textContent = choices.length ? '没有匹配的文件' : '项目还没有文件';
    menu.append(hint);
    field.removeAttribute('aria-activedescendant');
    return;
  }
  for (const [index, name] of options.entries()) {
    const row = document.createElement('li');
    row.id = 'file-mention-' + index;
    row.setAttribute('role', 'option');
    row.textContent = name;
    row.addEventListener('pointerdown', (event) => event.preventDefault());
    row.addEventListener('click', () => { if (mentionMenu) insertFileMention(index); });
    menu.append(row);
  }
  focusFileMention(0);
}

function addMessage(text, kind = '') {
  elements.intro.hidden = true;
  const message = document.createElement('p');
  message.className = 'message ' + kind;
  message.textContent = text;
  elements.timeline.append(message);
  elements.timeline.scrollTop = elements.timeline.scrollHeight;
}

function showView(view) {
  for (const [name, panel] of [['preview', 'preview'], ['code', 'editor'], ['versions', 'versions']]) {
    const selected = view === name;
    elements[panel].hidden = !selected;
    elements['show-' + name].setAttribute('aria-pressed', String(selected));
  }
  elements['fit-preview'].hidden = view !== 'preview' || !frame;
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

function makeImageCredits(images) {
  if (!images.length) return null;
  const details = document.createElement('details');
  details.className = 'image-credits';
  const label = document.createElement('summary');
  label.textContent = `素材来源（${images.length}）`;
  const list = document.createElement('ul');
  function link(text, href) {
    const anchor = document.createElement('a');
    anchor.textContent = text;
    anchor.href = href;
    anchor.target = '_blank';
    anchor.rel = 'noopener noreferrer';
    return anchor;
  }
  for (const { title, source, author, license, licenseUrl } of images) {
    const item = document.createElement('li');
    item.append(link(title || 'Wikimedia Commons 图片', source), author ? ` · ${author} · ` : ' · ',
      licenseUrl ? link(license, licenseUrl) : license, ' · 缩略图，可按页面样式裁切或调整显示');
    list.append(item);
  }
  details.append(label, list);
  return details;
}

function showFitAction() {
  const action = elements['fit-preview'];
  const canRestore = fitPreviewMode === 'fit' || previewFit.scale < 1;
  action.textContent = canRestore ? '原始尺寸' : '适应窗口';
  action.toggleAttribute('data-fitted', canRestore);
  const percent = Math.round(previewFit.scale * 100);
  action.title = canRestore
    ? (previewFit.fits ? `当前预览 ${percent}%，点击恢复原始尺寸` : '画面仍需滚动，点击恢复原始尺寸')
    : '将整个页面缩放到预览区';
}

function sendFitMode() {
  frame?.contentWindow.postMessage({ preview: previewToken, fitMode: fitPreviewMode }, '*');
}

function fitSandboxToViewport(token, mode) {
  const root = document.documentElement;
  const layout = document.createElement('style');
  document.head.append(layout);
  let scheduled = false;
  let previous = '';

  function report(scale, fits) {
    const fingerprint = `${mode}:${scale}:${fits}`;
    if (fingerprint === previous) return;
    previous = fingerprint;
    parent.postMessage({ preview: token, kind: 'fit', mode, scale, fits }, '*');
  }

  function fits() {
    return root.scrollWidth <= innerWidth && root.scrollHeight <= innerHeight;
  }

  function adapt() {
    scheduled = false;
    layout.textContent = '';
    if (!innerWidth || !innerHeight) return;
    if (mode === 'original' || fits() || !CSS.supports('zoom', '0.8')) {
      report(1, fits());
      return;
    }

    const minimumZoom = mode === 'auto' ? 0.55 : 0.01;
    let zoom = 1;
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const ratio = Math.min((innerWidth - 2) / root.scrollWidth, (innerHeight - 2) / root.scrollHeight);
      const target = Math.max(minimumZoom, zoom * ratio);
      if (zoom - target < 0.001) break;
      zoom = target;
      layout.textContent = `html { zoom: ${zoom} !important; }`;
      if (fits()) {
        report(zoom, true);
        return;
      }
    }
    if (mode === 'fit' && zoom < 1) {
      report(zoom, false);
      return;
    }
    layout.textContent = '';
    report(1, false);
  }

  function scheduleFit() {
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(adapt);
  }

  addEventListener('message', (event) => {
    if (event.source !== parent || event.data?.preview !== token || !['auto', 'fit', 'original'].includes(event.data.fitMode)) return;
    mode = event.data.fitMode;
    previous = '';
    scheduleFit();
  });
  addEventListener('resize', scheduleFit);
  document.addEventListener('load', scheduleFit, true);
  const observer = new ResizeObserver(scheduleFit);
  observer.observe(document.body);
  adapt();
}

function makePreview(projectFiles, images = []) {
  const token = crypto.randomUUID();
  const nonce = crypto.randomUUID();
  const imageData = Object.fromEntries(images.map(({ id, dataUrl }) => [id, dataUrl]));
  const payload = JSON.stringify({ files: projectFiles, images: imageData, token, fitMode: fitPreviewMode }).replaceAll('<', '\\u003c');
  const bootstrap = [
    'const project = ' + payload + ';',
    'const source = (name) => project.files[name].replace(/asset:(wm-[1-9][0-9]{0,14})(?![\\w-])/g, (ref, id) => project.images[id] || ref);',
    'const report = (kind, message) => parent.postMessage({preview: project.token, kind, message}, "*");',
    'addEventListener("error", (event) => report("error", event.message || "预览脚本出错"));',
    'addEventListener("unhandledrejection", (event) => report("error", String(event.reason)));',
    'const style = document.createElement("style");',
    'style.textContent = source("style.css");',
    'document.head.append(style);',
    'document.body.innerHTML = source("index.html");',
    'const script = document.createElement("script");',
    'script.nonce = document.currentScript.nonce;',
    'script.textContent = source("app.js");',
    'document.body.append(script);',
    `(${fitSandboxToViewport.toString()})(project.token, project.fitMode);`,
    'report("ready", "");',
  ].join('\n');
  const policy = "default-src 'none'; script-src 'nonce-" + nonce + "'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'";
  const element = document.createElement('iframe');
  element.title = '生成应用预览';
  element.setAttribute('sandbox', 'allow-scripts');
  element.referrerPolicy = 'no-referrer';
  element.srcdoc = '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<meta http-equiv="Content-Security-Policy" content="' + policy + '">' +
    '<style>html{overscroll-behavior:contain}body{margin:0}</style></head><body>' +
    '<script nonce="' + nonce + '">' + bootstrap + '</script></body></html>';
  return { element, token, credits: makeImageCredits(images) };
}

function showPreview(next, issue) {
  frame?.remove();
  imageCredits?.remove();
  frame = next?.element;
  imageCredits = next?.credits;
  previewToken = next?.token;
  previewFit = { scale: 1, fits: true };
  showFitAction();
  lastPreviewFailed = Boolean(issue);
  elements['preview-empty'].hidden = Boolean(frame);
  elements['fit-preview'].hidden = !frame || elements.preview.hidden;
  elements['preview-error'].hidden = !issue;
  elements['preview-error'].textContent = issue ?? '';
  if (issue) elements['build-status'].textContent = '预览待修复';
  if (frame) {
    frame.classList.remove('preview-candidate');
    frame.removeAttribute('aria-hidden');
    if (!frame.isConnected) elements.preview.append(frame);
    sendFitMode();
    if (imageCredits) elements.preview.append(imageCredits);
  }
}

function waitForPreview(next) {
  next.element.classList.add('preview-candidate');
  next.element.setAttribute('aria-hidden', 'true');
  return new Promise((resolve) => {
    let grace;
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      clearTimeout(grace);
      resolve(error);
    };
    const deadline = setTimeout(() => finish('timeout'), 8000);
    pendingPreview = {
      ...next,
      finish,
      ready() { if (!settled) grace ??= setTimeout(() => finish(null), 350); },
    };
    elements.preview.append(next.element);
  });
}

window.addEventListener('message', (event) => {
  if (event.origin !== 'null') return;
  if (pendingPreview && event.source === pendingPreview.element.contentWindow && event.data?.preview === pendingPreview.token) {
    if (event.data.kind === 'error') pendingPreview.finish('runtime_error');
    if (event.data.kind === 'ready') pendingPreview.ready();
    return;
  }
  if (!frame || event.source !== frame.contentWindow || event.data?.preview !== previewToken) return;
  if (event.data.kind === 'fit' && event.data.mode === fitPreviewMode && Number.isFinite(event.data.scale)) {
    previewFit = { scale: event.data.scale, fits: event.data.fits };
    showFitAction();
  } else if (event.data.kind === 'error') {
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
  const imageTool = event.name === 'find_images' || event.name === 'import_images';
  const detail = event.file ? ' · ' + event.file : imageTool && Number.isInteger(event.count) ? ' · ' + event.count + ' 张' : '';
  const outcome = event.error ? ' · ' + event.error : event.name === 'check_project' ? ' · 通过' : '';
  addTraceLine((toolLabels[event.name] || '调用工具') + detail + outcome);
}

function addChanges(changes) {
  if (!changes?.length) return;
  const details = document.createElement('details');
  details.className = 'change-details';
  const label = document.createElement('summary');
  label.textContent = '查看本轮改动';
  details.append(label);
  for (const change of changes) {
    const heading = document.createElement('h3');
    heading.textContent = change.name + ' · 第 ' + change.line + ' 行起';
    const pair = document.createElement('div');
    pair.className = 'change-pair';
    for (const [title, content] of [['修改前', change.before], ['修改后', change.after]]) {
      const column = document.createElement('div');
      const caption = document.createElement('p');
      caption.textContent = title;
      const code = document.createElement('pre');
      code.textContent = content || '（无）';
      column.append(caption, code);
      pair.append(column);
    }
    details.append(heading, pair);
  }
  elements.timeline.append(details);
}

function addOutcome(summary, changed, hadPreview, changes) {
  if (!changed.length) {
    addMessage(summary);
    return;
  }
  addTraceLine('变更文件 · ' + changed.join('、'));
  addMessage(hadPreview ? '已更新，试试预览里的新版本。' : '网页已生成，可以直接试用预览。');
  addChanges(changes);
}

async function applyCandidate(event, build) {
  const hadPreview = Boolean(frame);
  const candidate = makePreview(event.files, event.images);
  try {
    elements['build-status'].textContent = '正在检查新版预览…';
    showView('preview');
    const reason = await waitForPreview(candidate);
    const signal = build.controller.signal;
    signal.throwIfAborted();
    build.confirming = true;
    const result = await requestProject('/' + build.projectId + '/preview-result', 'POST', {
      buildId: event.buildId, accepted: !reason, reason,
    }, signal);
    signal.throwIfAborted();
    build.confirming = false;
    elements['project-list'].selectedOptions[0].textContent = result.title;
    if (!result.accepted) throw new Error(result.error);
    files = event.files;
    showPreview(candidate);
    renderCode();
    addOutcome(event.summary, event.changed, hadPreview, event.changes);
  } finally {
    pendingPreview = undefined;
    if (frame !== candidate.element) candidate.element.remove();
  }
}

async function reportEvent(event, build) {
  build.controller.signal.throwIfAborted();
  if (event.type === 'mode' && event.mode === 'edit') {
    elements['build-status'].textContent = frame ? '正在修改网页…' : '正在生成网页…';
    return false;
  }
  if (event.type === 'tool') {
    addToolEvent(event);
    return false;
  }
  if (event.title) elements['project-list'].selectedOptions[0].textContent = event.title;
  if (event.type === 'stopped') {
    build.controller.abort();
    build.controller.signal.throwIfAborted();
  }
  if (event.type === 'error') throw new Error(event.error);
  if (event.type === 'candidate') {
    await applyCandidate(event, build);
    return true;
  }
  if (event.type !== 'result') return false;
  addOutcome(event.summary, event.changed, Boolean(frame));
  return true;
}

async function consumeBuild(response, build) {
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
      if (line.trim()) completed = await reportEvent(JSON.parse(line), build) || completed;
    }
  }
  if (buffer.trim()) completed = await reportEvent(JSON.parse(buffer), build) || completed;
  if (!completed) throw new Error('构建连接提前结束，请重试。');
}

function updateSubmitAction() {
  const button = elements.submit;
  const stopping = activeBuild?.controller.signal.aborted;
  button.type = activeBuild ? 'button' : 'submit';
  button.textContent = activeBuild ? (stopping ? '正在停止…' : '停止生成') : '发送';
  button.classList.toggle('stop-action', Boolean(activeBuild));
  button.disabled = activeBuild ? stopping : building || !modelConfigured;
}

function setBusy(busy) {
  building = busy;
  updateSubmitAction();
  if (busy) closeFileMentions();
  elements.prompt.placeholder = frame ? '提问或描述修改，输入 @ 可选择项目文件…' : '问个问题，或描述你想做的网页…';
  elements['new-project'].disabled = busy;
  elements['open-example'].disabled = busy;
  elements['project-list'].disabled = busy || !elements['project-list'].options.length;
  elements['delete-project'].disabled = busy || !activeProjectId;
  elements['undo-delete'].disabled = busy;
  elements['show-versions'].disabled = busy || !activeProjectId;
  elements['version-list'].disabled = busy || !versionChoices.length;
  elements['restore-version'].disabled = busy || !loadedVersion || loadedVersion.current;
}

async function requestProject(path = '', method = 'GET', body, signal) {
  const response = await fetch('/api/projects' + path, {
    method, signal,
    ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || '项目暂时无法打开。');
  return data;
}

function usd(micros) {
  return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD',
    minimumFractionDigits: 2, maximumFractionDigits: 4 }).format(micros / 1_000_000);
}

async function refreshBudget() {
  const id = activeProjectId;
  const request = ++budgetRequest;
  const meter = elements['project-budget'];
  meter.hidden = !id;
  if (!id) return;
  try {
    const data = await requestProject('/' + id + '/budget');
    if (request !== budgetRequest) return;
    const reserved = data.reservedMicros ? '，含预留或估算 ' + usd(data.reservedMicros) : '';
    meter.textContent = '项目额度 ' + usd(data.usedMicros) + ' / ' + usd(data.limitMicros) + reserved;
  } catch {
    if (request === budgetRequest) meter.textContent = '项目额度暂不可读';
  }
}

async function loadVersion() {
  const id = activeProjectId;
  const revision = Number(elements['version-list'].value);
  const version = versionChoices.find((item) => item.revision === revision);
  if (!version) return;
  const request = ++versionRequest;
  loadedVersion = null;
  elements['restore-version'].disabled = true;
  elements['version-preview'].replaceChildren();
  elements['version-status'].textContent = '正在打开版本…';
  try {
    const saved = await requestProject('/' + id + '/versions/' + revision);
    if (request !== versionRequest) return;
    const preview = makePreview(saved.files, saved.images);
    preview.element.title = '历史版本预览';
    elements['version-preview'].append(preview.element);
    if (preview.credits) elements['version-preview'].append(preview.credits);
    loadedVersion = version;
    elements['version-status'].textContent = saved.previewIssue ?? (version.current ? '这是当前保存的版本。' : '这是历史预览，可以恢复为当前版本。');
    elements['restore-version'].disabled = building || version.current;
  } catch (error) {
    if (request === versionRequest) elements['version-status'].textContent = error.message;
  }
}

async function showVersions() {
  if (!activeProjectId || building) return;
  const request = ++versionRequest;
  const list = elements['version-list'];
  versionChoices = [];
  loadedVersion = null;
  list.replaceChildren();
  list.disabled = true;
  elements['restore-version'].disabled = true;
  elements['version-preview'].replaceChildren();
  elements['version-status'].textContent = '正在读取已保存的版本…';
  showView('versions');
  try {
    const versions = await requestProject('/' + activeProjectId + '/versions');
    if (request !== versionRequest) return;
    versionChoices = versions;
    if (!versions.length) {
      elements['version-status'].textContent = '生成第一个可用的网页后，版本会保存在这里。';
      return;
    }
    list.replaceChildren(...versions.map(({ revision, current }) =>
      new Option((revision === 0 ? '初始版本' : '版本 ' + revision) + (current ? ' · 当前' : ''), revision)));
    list.disabled = building;
    await loadVersion();
  } catch (error) {
    if (request === versionRequest) elements['version-status'].textContent = error.message;
  }
}

async function restoreSelectedVersion() {
  if (building || !activeProjectId || !loadedVersion || loadedVersion.current) return;
  setBusy(true);
  elements['version-status'].textContent = '正在恢复版本…';
  try {
    const restored = await requestProject('/' + activeProjectId + '/versions/' + loadedVersion.revision + '/restore', 'POST');
    showProject(restored);
    showProjectFeedback('已恢复历史版本。');
  } catch (error) {
    elements['version-status'].textContent = error.message;
  } finally {
    setBusy(false);
  }
}

function showProject(project) {
  versionRequest += 1;
  versionChoices = [];
  loadedVersion = null;
  elements['version-preview'].replaceChildren();
  elements['project-budget'].textContent = '';
  if (activeProjectId !== (project?.id ?? null)) fitPreviewMode = 'auto';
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
      addOutcome(turn.summary, turn.changed, hadPreview, turn.changes);
      hadPreview ||= Boolean(turn.changed.length);
    }
  }
  elements['build-status'].textContent = Object.keys(files).length ? '已保存' : '';
  showPreview(files['index.html'] ? makePreview(files, project?.images) : null, project?.previewIssue);
  renderCode();
  showView('preview');
  void refreshBudget();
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
  const build = { id: crypto.randomUUID(), controller: new AbortController() };
  activeBuild = build;
  setBusy(true);
  let failed = false;
  let stopped = false;
  try {
    if (!activeProjectId) showProject(await requestProject('', 'POST'));
    const signal = build.controller.signal;
    signal.throwIfAborted();
    build.projectId = activeProjectId;
    elements.prompt.value = '';
    trace = undefined;
    elements['build-status'].textContent = '正在回复…';
    addMessage(prompt, 'user');
    const response = await fetch('/api/generate', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, signal,
      body: JSON.stringify({ prompt, projectId: build.projectId, buildId: build.id, previewConfirmation: true }),
    });
    await consumeBuild(response, build);
  } catch (error) {
    stopped = build.controller.signal.aborted;
    if (stopped) {
      try {
        await build.stopRequest;
        if (build.confirming) showProject(await requestProject('/' + build.projectId));
        addMessage('已停止生成。');
      } catch {
        addMessage('连接已断开，暂时无法确认服务器的停止状态。', 'error');
      }
    } else {
      failed = true;
      addMessage(error.message, 'error');
    }
    if (!elements.prompt.value) elements.prompt.value = prompt;
  } finally {
    activeBuild = null;
    elements['build-status'].textContent = stopped ? '已停止生成' : failed ? '本轮未完成' :
      lastPreviewFailed ? '预览有错误' : frame ? '预览就绪' : '';
    setBusy(false);
    elements.prompt.focus();
    void refreshBudget();
  }
});

elements.submit.addEventListener('click', () => {
  const build = activeBuild;
  if (!build || build.controller.signal.aborted) return;
  if (build.projectId) {
    build.stopRequest = requestProject('/' + build.projectId + '/stop', 'POST', { buildId: build.id }, AbortSignal.timeout(10_000));
    void build.stopRequest.catch(() => {});
  }
  build.controller.abort();
  pendingPreview?.finish('stopped');
  updateSubmitAction();
  elements['build-status'].textContent = '正在停止生成…';
});

elements.prompt.addEventListener('keydown', (event) => {
  if (event.isComposing) return;
  if (mentionMenu && event.key === 'Escape') {
    event.preventDefault();
    closeFileMentions();
    return;
  }
  if (mentionMenu?.options.length && !event.ctrlKey && !event.metaKey) {
    const { index, options } = mentionMenu;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      focusFileMention((index + (event.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length);
      return;
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      insertFileMention(index);
      return;
    }
  }
  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.isComposing) {
    event.preventDefault();
    elements.compose.requestSubmit();
  }
});
elements.prompt.addEventListener('input', updateFileMentions);
elements.prompt.addEventListener('click', updateFileMentions);
elements.prompt.addEventListener('blur', closeFileMentions);
elements.prompt.addEventListener('keyup', (event) => {
  if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) updateFileMentions();
});
elements.intro.querySelectorAll('[data-prompt]').forEach((button) => {
  button.addEventListener('click', () => {
    elements.prompt.value = button.dataset.prompt;
    closeFileMentions();
    elements.prompt.focus();
  });
});
elements['show-preview'].addEventListener('click', () => showView('preview'));
elements['fit-preview'].addEventListener('click', () => {
  if (!frame) return;
  fitPreviewMode = fitPreviewMode === 'fit' || previewFit.scale < 1 ? 'original' : 'fit';
  previewFit = { scale: 1, fits: false };
  showFitAction();
  sendFitMode();
});
elements['show-code'].addEventListener('click', () => showView('code'));
elements['show-versions'].addEventListener('click', () => void showVersions());
elements['version-list'].addEventListener('change', () => void loadVersion());
elements['restore-version'].addEventListener('click', () => void restoreSelectedVersion());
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
  updateSubmitAction();
  elements['model-status'].textContent = configured ? '' : '在线服务暂不可用';
}).catch(() => {
  elements['model-status'].textContent = '服务未连接';
});
