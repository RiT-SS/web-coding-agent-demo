import { attachmentId, readAttachments, uploadedImageCredit, uploadedImageCredits } from './attachments.mjs';

const commons = 'https://commons.wikimedia.org';
const uploads = new Set(['upload.wikimedia.org', 'thumb.wikimedia.org']);
const userAgent = 'AtomsWorkbenchDemo/1.0 (https://github.com/RiT-SS/web-coding-agent-demo)';
const maxImageBytes = 120 * 1024;
const maxProjectImages = 24;
const imageReference = /asset:((?:wm-[1-9][0-9]{0,14}|up-[a-f0-9]{32}))(?![\w-])/g;
const licenses = {
  pd: ['公有领域', ''],
  'pdm': ['公有领域', 'https://creativecommons.org/publicdomain/mark/1.0/'],
  cc0: ['CC0 1.0', 'https://creativecommons.org/publicdomain/zero/1.0/'],
  'cc-by-4.0': ['CC BY 4.0', 'https://creativecommons.org/licenses/by/4.0/'],
  'cc-by-3.0': ['CC BY 3.0', 'https://creativecommons.org/licenses/by/3.0/'],
  'cc-by-2.0': ['CC BY 2.0', 'https://creativecommons.org/licenses/by/2.0/'],
};

function plainText(value = '') {
  return String(value).replace(/<[^>]*>/g, '').replace(/&amp;/g, '&').replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'").replace(/&#160;|&nbsp;/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 180);
}

function imageUrl(value) {
  if (!value || !URL.canParse(value)) return null;
  const url = new URL(value);
  if (url.protocol !== 'https:' || !uploads.has(url.hostname) || url.port || url.username || url.password ||
      !/^\/wikipedia\/commons\/(?:thumb\/)?[\da-f]\/[\da-f]{2}\//.test(url.pathname)) return null;
  url.search = '';
  url.hash = '';
  return url;
}

function readHit(page) {
  const info = page.imageinfo?.[0];
  const meta = info?.extmetadata;
  const code = meta?.License?.value;
  if (!Object.hasOwn(licenses, code) || plainText(meta.Restrictions?.value)) return null;
  const author = plainText(meta.Attribution?.value) || plainText(meta.Artist?.value);
  if (code.startsWith('cc-by-') && !author) return null;
  const url = imageUrl(info.thumburl ?? info.url);
  const width = info.thumbwidth ?? info.width;
  const height = info.thumbheight ?? info.height;
  if (!url || !Number.isSafeInteger(page.pageid) || page.pageid < 1 ||
      ![width, height].every((size) => Number.isInteger(size) && size > 0 && size <= 1024)) return null;
  const [license, licenseUrl] = licenses[code];
  return { url, width, height, credit: {
    id: 'wm-' + page.pageid, title: plainText(page.title?.replace(/^File:/, '')), author, license, licenseUrl,
    source: commons + '/?curid=' + page.pageid,
  } };
}

async function fetchBounded(url, limit, signal) {
  const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
    headers: { 'Api-User-Agent': userAgent, 'User-Agent': userAgent } });
  const length = Number(response.headers.get('Content-Length'));
  if (!response.ok || length > limit || !response.body) {
    await response.body?.cancel();
    throw new Error('素材源没有返回可用内容 (HTTP ' + response.status + ')');
  }
  const bytes = new Uint8Array(limit);
  let size = 0;
  for await (const chunk of response.body) {
    if (size + chunk.length > limit) throw new Error('素材超出大小限制');
    bytes.set(chunk, size);
    size += chunk.length;
  }
  return bytes.subarray(0, size);
}

export async function searchImages(query, signal) {
  const params = new URLSearchParams({ action: 'query', generator: 'search', gsrnamespace: '6', gsrlimit: '16',
    gsrsearch: query + ' filetype:bitmap', prop: 'imageinfo', iiprop: 'url|size|mime|extmetadata', iiurlwidth: '250',
    iiextmetadatafilter: 'License|Artist|Attribution|Restrictions', format: 'json', formatversion: '2' });
  const bytes = await fetchBounded(new URL('/w/api.php?' + params, commons), 160 * 1024, signal);
  const reply = JSON.parse(new TextDecoder().decode(bytes));
  if (reply.error) throw new Error('图片搜索失败');
  return (reply.query?.pages ?? []).sort((a, b) => a.index - b.index).map(readHit).filter(Boolean).slice(0, 4);
}

function imageMime(bytes) {
  if (bytes.length < 16) return null;
  if ([137, 80, 78, 71, 13, 10, 26, 10].every((byte, i) => bytes[i] === byte)) return 'image/png';
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'image/jpeg';
  if (String.fromCharCode(...bytes.subarray(0, 4)) === 'RIFF' &&
      String.fromCharCode(...bytes.subarray(8, 12)) === 'WEBP') return 'image/webp';
  return null;
}

async function downloadImage(url, signal) {
  const bytes = await fetchBounded(url, maxImageBytes, signal);
  const mime = imageMime(bytes);
  if (!mime) throw new Error('素材格式不受支持');
  // Use segments divisible by three so only the final segment adds Base64 padding.
  let base64 = '';
  for (let i = 0; i < bytes.length; i += 12_288) {
    base64 += btoa(String.fromCharCode(...bytes.subarray(i, i + 12_288)));
  }
  return 'data:' + mime + ';base64,' + base64;
}

export async function importImage(db, projectId, hit, signal) {
  const { credit, url } = hit;
  const existing = await db.prepare('SELECT credit FROM project_images WHERE project_id = ? AND id = ?')
    .bind(projectId, credit.id).first();
  if (existing) return JSON.parse(existing.credit);
  const dataUrl = await downloadImage(url, signal);
  const saved = await db.prepare(`
    INSERT INTO project_images (project_id, id, credit, data_url)
    SELECT ?, ?, ?, ? WHERE (SELECT count(*) FROM project_images WHERE project_id = ?) < ?
    ON CONFLICT (project_id, id) DO NOTHING RETURNING id
  `).bind(projectId, credit.id, JSON.stringify(credit), dataUrl, projectId, maxProjectImages).first();
  if (!saved) {
    const prior = await db.prepare('SELECT credit FROM project_images WHERE project_id = ? AND id = ?')
      .bind(projectId, credit.id).first();
    if (prior) return JSON.parse(prior.credit);
    throw new Error('项目图片数量已达上限');
  }
  return credit;
}

export function referencedImageIds(files) {
  return [...new Set(Object.values(files).flatMap((source) => Array.from(source.matchAll(imageReference), (match) => match[1])))];
}

export async function imageCredits(db, projectId, files) {
  const ids = referencedImageIds(files);
  if (!ids.length) return [];
  const external = ids.filter((id) => id.startsWith('wm-'));
  const local = await uploadedImageCredits(db, projectId, ids.filter((id) => attachmentId.test(id)));
  if (!external.length) return local;
  const { results } = await db.prepare(`
    SELECT credit FROM project_images WHERE project_id = ? AND id IN (${external.map(() => '?').join(',')})
  `).bind(projectId, ...external).all();
  return [...local, ...results.map(({ credit }) => JSON.parse(credit))];
}

export async function withImages(db, projectId, result) {
  const ids = referencedImageIds(result.files);
  if (!ids.length) return result;
  const external = ids.filter((id) => id.startsWith('wm-'));
  const local = await readAttachments(db, projectId, ids.filter((id) => attachmentId.test(id)));
  const images = local.filter(({ metadata }) => metadata.kind === 'image').map(({ metadata, data }) => ({
    ...uploadedImageCredit(metadata), dataUrl: `data:${metadata.mime};base64,${data}`,
  }));
  if (external.length) {
    const { results } = await db.prepare(`
      SELECT credit, data_url AS dataUrl FROM project_images WHERE project_id = ? AND id IN (${external.map(() => '?').join(',')})
    `).bind(projectId, ...external).all();
    images.push(...results.map(({ credit, dataUrl }) => ({ ...JSON.parse(credit), dataUrl })));
  }
  return { ...result, images };
}
