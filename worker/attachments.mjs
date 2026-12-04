import { unzipSync } from 'fflate';
import { imageSize } from 'image-size';
import { PDFDocument } from 'pdf-lib';
import { HttpError } from './store.mjs';

const mib = 1024 * 1024;
export const maxUploadBytes = 12 * mib;
const maxFileBytes = 8 * mib;
const textExtensions = /\.(?:txt|text|md|markdown|csv|tsv|json|xml|html?|css|[cm]?js|log)$/i;
const rasterTypes = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp' };
export const attachmentId = /^up-[a-f0-9]{32}$/;

function base64(bytes) {
  let result = '';
  for (let offset = 0; offset < bytes.length; offset += 12_288) {
    result += btoa(String.fromCharCode(...bytes.subarray(offset, offset + 12_288)));
  }
  return result;
}

function decodeBase64(data) {
  return Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
}

function readText(bytes) {
  const unicode = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8';
  let text;
  try { text = new TextDecoder(unicode, { fatal: true }).decode(bytes); }
  catch { text = new TextDecoder('gb18030', { fatal: true }).decode(bytes); }
  if (text.includes('\0')) throw new Error('不是有效的文本文件');
  return text;
}

function xmlText(text) {
  const entities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
  return text.replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (entity, name) => {
    if (Object.hasOwn(entities, name)) return entities[name];
    const code = name.startsWith('#x') ? Number.parseInt(name.slice(2), 16) : Number(name.slice(1));
    return code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity;
  });
}

function readWord(bytes) {
  const document = unzipSync(bytes, { filter: (file) => file.name === 'word/document.xml' && file.originalSize <= maxFileBytes });
  if (!document['word/document.xml']) throw new Error('找不到 Word 正文');
  const xml = readText(document['word/document.xml']);
  const parts = [];
  const tokens = /<(?:[\w.-]+:)?t(?:\s[^>]*)?>([^<]*)<\/(?:[\w.-]+:)?t\s*>|<\/(?:[\w.-]+:)?p\s*>|<(?:[\w.-]+:)?(?:tab|br)(?:\s[^>]*)?\/?>/g;
  for (const [tag, text] of xml.matchAll(tokens)) {
    parts.push(text !== undefined ? xmlText(text) : /(?:[:<])tab(?:\s|\/?>)/.test(tag) ? '\t' : '\n');
  }
  return parts.join('').trim();
}

async function classify(name, bytes) {
  if (/\.pdf$/i.test(name)) {
    const pdf = await PDFDocument.load(bytes, { updateMetadata: false });
    return { kind: 'pdf', mime: 'application/pdf', pages: pdf.getPageCount() };
  }
  if (/\.docx$/i.test(name)) {
    return { kind: 'word', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', text: readWord(bytes) };
  }
  if (textExtensions.test(name)) return { kind: 'text', mime: 'text/plain', text: readText(bytes) };
  const image = imageSize(bytes);
  const mime = rasterTypes[image.type];
  if (!mime || image.width > 2048 || image.height > 2048 || bytes.length > 2 * mib) {
    throw new Error('图片需要转换为有效的 PNG、JPEG 或 WebP');
  }
  return { kind: 'image', mime, width: image.width, height: image.height };
}

function safeName(value) {
  return value.normalize('NFC').replace(/[\u0000-\u001f\u007f/\\]/g, '_').slice(-180) || '未命名附件';
}

export function attachmentParts({ metadata, data, text }) {
  const { id, name, kind, mime, width, height, pages, size } = metadata;
  const title = { type: 'text', text: `以下是用户附上的文件数据「${name}」，编号 ${id}。` };
  if (kind === 'image') {
    title.text += `如用户要求将此图用于页面，可引用 asset:${id}。`;
    return { parts: [title, { type: 'image_url', image_url: { url: `data:${mime};base64,${data}`, detail: 'high' } }],
      estimatedTokens: Math.ceil(width / 32) * Math.ceil(height / 32) * 2 };
  }
  if (kind === 'pdf') {
    return { parts: [title, { type: 'file', file: { filename: name, file_data: `data:${mime};base64,${data}` } }],
      estimatedTokens: pages * 6500 + Math.ceil(size / 16) };
  }
  return { parts: [title, { type: 'text', text: text || '(文件没有可提取的文字)' }], estimatedTokens: 0 };
}

export async function storeAttachments(db, projectId, files, signal) {
  if (!files.length) return [];
  const total = files.reduce((size, file) => size + file.size, 0);
  if (files.length > 5 || total > maxUploadBytes || files.some((file) => !file.size || file.size > maxFileBytes)) {
    throw new HttpError(413, '每轮最多 5 个附件，单个不超过 8 MB，合计不超过 12 MB。');
  }
  const existing = await db.prepare('SELECT coalesce(sum(size), 0) AS size FROM project_attachments WHERE project_id = ?')
    .bind(projectId).first();
  if (existing.size + total > 64 * mib) throw new HttpError(413, '此项目已达到 64 MB 的附件存储容量。');
  const attachments = [];
  const statements = [];
  for (const file of files) {
    signal.throwIfAborted();
    const name = safeName(file.name);
    const bytes = new Uint8Array(await file.arrayBuffer());
    let result;
    try { result = await classify(name, bytes); }
    catch { throw new HttpError(422, `无法读取「${name}」。请使用 PNG、JPEG、WebP、PDF、DOCX 或常用文本文件。`); }
    const { text, ...type } = result;
    const id = 'up-' + crypto.randomUUID().replaceAll('-', '');
    const metadata = { ...type, id, name, size: bytes.length };
    const data = base64(bytes);
    attachments.push({ metadata, data, text });
    statements.push(db.prepare('INSERT INTO project_attachments (project_id, id, metadata, size) VALUES (?, ?, ?, ?)')
      .bind(projectId, id, JSON.stringify(metadata), bytes.length));
    const chunkSize = 600_000;
    for (let start = 0; start < data.length; start += chunkSize) {
      statements.push(db.prepare('INSERT INTO project_attachment_parts (project_id, attachment_id, part, data) VALUES (?, ?, ?, ?)')
        .bind(projectId, id, start / chunkSize, data.slice(start, start + chunkSize)));
    }
  }
  signal.throwIfAborted();
  await db.batch(statements);
  return attachments;
}

export async function readAttachments(db, projectId, ids) {
  if (!ids.length) return [];
  const files = [];
  // D1 bounds the number of placeholders per query.
  for (let start = 0; start < ids.length; start += 80) {
    const group = ids.slice(start, start + 80);
    const { results } = await db.prepare(`
      SELECT a.id, a.metadata, p.data FROM project_attachments a
      JOIN project_attachment_parts p ON p.project_id = a.project_id AND p.attachment_id = a.id
      WHERE a.project_id = ? AND a.id IN (${group.map(() => '?').join(',')}) ORDER BY a.id, p.part
    `).bind(projectId, ...group).all();
    const byId = new Map();
    for (const part of results) {
      if (!byId.has(part.id)) byId.set(part.id, { metadata: JSON.parse(part.metadata), chunks: [] });
      byId.get(part.id).chunks.push(part.data);
    }
    for (const { metadata, chunks } of byId.values()) files.push({ metadata, data: chunks.join('') });
  }
  return files;
}

export async function openAttachment(db, projectId, id) {
  const [attachment] = await readAttachments(db, projectId, [id]);
  if (!attachment) throw new HttpError(404, '找不到这个附件。');
  return attachment;
}

export async function uploadedImageCredits(db, projectId, ids) {
  if (!ids.length) return [];
  const credits = [];
  for (let start = 0; start < ids.length; start += 80) {
    const group = ids.slice(start, start + 80);
    const { results } = await db.prepare(`SELECT metadata FROM project_attachments WHERE project_id = ?
      AND id IN (${group.map(() => '?').join(',')})`).bind(projectId, ...group).all();
    for (const row of results) {
      const file = JSON.parse(row.metadata);
      if (file.kind === 'image') credits.push(uploadedImageCredit(file));
    }
  }
  return credits;
}

export function uploadedImageCredit({ id, name }) {
  return { id, title: name, author: '', source: '', license: '本地附件', licenseUrl: '' };
}

export function prepareSavedAttachment(attachment) {
  const kind = attachment.metadata.kind;
  if (kind === 'word' || kind === 'text') {
    const bytes = decodeBase64(attachment.data);
    attachment.text = kind === 'word' ? readWord(bytes) : readText(bytes);
  }
  return attachment;
}

export function downloadAttachment({ metadata, data }) {
  const filename = encodeURIComponent(metadata.name).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16));
  return new Response(decodeBase64(data), { headers: {
    'Content-Type': 'application/octet-stream', 'Content-Disposition': "attachment; filename*=UTF-8''" + filename,
    'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
  } });
}
