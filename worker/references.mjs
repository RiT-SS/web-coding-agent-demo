const projectFiles = new Set(['index.html', 'style.css', 'app.js']);
const referenceAttributes = new Set(['src', 'href', 'xlink:href', 'poster', 'background', 'action', 'formaction']);
const tags = /<!--[\s\S]*?(?:-->|$)|<[a-z][\w:-]*(?:[^"'<>]|"[^"]*"|'[^']*')*>/gi;
const attributes = /\s+([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;

function describeReference(value, where, allowImage) {
  const target = value.trim();
  if (!target || target.startsWith('#') || (allowImage &&
      (/^data:image\//i.test(target) || /^asset:(?:wm-[1-9][0-9]{0,14}|up-[a-f0-9]{32})$/.test(target)))) return null;
  const shown = '「' + target.slice(0, 120) + '」';
  if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(target)) {
    return where + ' 不支持此外部或独立资源 ' + shown + '。请改为页内内容或内嵌图片。';
  }
  if (projectFiles.has(target.replace(/^\.\//, ''))) {
    return where + ' 引用了 ' + shown + '。工作台已自动加载项目文件，请移除直接引用。';
  }
  return where + ' 引用了未提供的本地文件 ' + shown + '。请移除引用或将图片内嵌。';
}

function checkCss(css, where) {
  const tokens = /\/\*[\s\S]*?(?:\*\/|$)|@import\b|url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*?))\s*\)|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'/gi;
  for (const token of css.matchAll(tokens)) {
    if (/^@import/i.test(token[0])) return where + ' 包含 @import。请直接写入当前项目的样式。';
    const value = token[1] ?? token[2] ?? token[3];
    if (value !== undefined) {
      const error = describeReference(value, where, true);
      if (error) return error;
    }
  }
  return null;
}

export function findInvalidFileReference(html, css) {
  for (const [tag] of html.matchAll(tags)) {
    if (tag.startsWith('<!--')) continue;
    for (const [, attr, quoted, single, bare] of tag.matchAll(attributes)) {
      const name = attr.toLowerCase();
      const value = quoted ?? single ?? bare ?? '';
      const where = 'index.html 中的 ' + name;
      let error;
      if (name === 'style') error = checkCss(value, where);
      if (name === 'srcset' && value.trim()) error = where + ' 暂不支持，请使用 src 引用项目素材。';
      if (referenceAttributes.has(name)) {
        error = describeReference(value, where, ['src', 'poster', 'background'].includes(name));
      }
      if (error) return error;
    }
  }
  return checkCss(css, 'style.css');
}

export function needsInteractionScript(html) {
  for (const [tag] of html.matchAll(tags)) {
    if (/^<canvas(?:\s|\/?>)/i.test(tag)) return true;
    if (!/^<button(?:\s|\/?>)/i.test(tag)) continue;
    const args = new Map(Array.from(tag.matchAll(attributes), ([, name, double, single, bare]) =>
      [name.toLowerCase(), double ?? single ?? bare ?? '']));
    if (!args.has('disabled') && !args.has('popovertarget') && !args.has('commandfor') && args.get('type')?.toLowerCase() !== 'reset') return true;
  }
  return false;
}
