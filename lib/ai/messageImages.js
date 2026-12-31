import fs from 'node:fs';
import path from 'node:path';
import axios from 'axios';

const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
const QQ_CDN_HOST_REGEX = /(?:^|\.)(?:qpic\.cn|qq\.com|qq\.com\.cn|gtimg\.cn)$/i;

function unescapeCq(value = '') {
  return String(value)
    .replace(/&#91;/g, '[')
    .replace(/&#93;/g, ']')
    .replace(/&#44;/g, ',')
    .replace(/&amp;/g, '&');
}

function parseCqParams(paramString = '') {
  const params = {};
  for (const part of String(paramString || '').split(',')) {
    if (!part) continue;
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    params[key] = unescapeCq(part.slice(eq + 1));
  }
  return params;
}

export function extractCqImageSources(text = '') {
  const sources = [];
  const raw = String(text || '');
  if (!raw.includes('[CQ:image')) return sources;
  const regex = /\[CQ:image((?:,[^\]]*)?)\]/gi;
  let match;
  while ((match = regex.exec(raw)) !== null) {
    const params = parseCqParams((match[1] || '').replace(/^,/, ''));
    if (params.url || params.file) sources.push({ url: params.url || '', file: params.file || '' });
  }
  return sources;
}

export function extractCqText(text = '') {
  return String(text || '')
    .replace(/\[CQ:at,[^\]]*\]/gi, match => {
      const params = parseCqParams(match.slice('[CQ:at,'.length, -1));
      return params.qq ? `@${params.qq}` : '';
    })
    .replace(/\[CQ:image[^\]]*\]/gi, '[图片]')
    .replace(/\[CQ:[^\]]*\]/gi, '')
    .trim();
}

function isHttpUrl(value) {
  return /^https?:\/\//i.test(String(value || '').trim());
}

function isDataOrBase64(value) {
  return /^data:image\//i.test(String(value || '').trim()) || /^base64:\/\//i.test(String(value || '').trim());
}

function isLocalPathCandidate(value) {
  const s = String(value || '').trim();
  if (!s) return false;
  return /^file:\/\//i.test(s) || s.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(s) || s.startsWith('./');
}

function pushUnique(list, value) {
  const v = String(value || '').trim();
  if (v && !list.includes(v)) list.push(v);
}

// 单个图片段的候选来源（按优先级排序：结构化 url -> file -> data.url / data.file）
export function getSegmentImageCandidates(segment = {}) {
  const candidates = [];
  if (typeof segment === 'string') {
    for (const item of extractCqImageSources(segment)) {
      pushUnique(candidates, item.url);
      if (isHttpUrl(item.file) || isDataOrBase64(item.file) || isLocalPathCandidate(item.file)) pushUnique(candidates, item.file);
    }
    return candidates;
  }
  if (!segment || typeof segment !== 'object') return candidates;

  const type = String(segment.type || segment.data?.type || '').toLowerCase();
  const data = segment.data && typeof segment.data === 'object' ? segment.data : {};

  if (type === 'image') {
    pushUnique(candidates, segment.url);
    pushUnique(candidates, data.url);
    for (const file of [segment.file, data.file]) {
      if (isHttpUrl(file) || isDataOrBase64(file) || isLocalPathCandidate(file)) pushUnique(candidates, file);
    }
    // file 是纯文件名（如 xxx.image）时虽不直接可作 URL，但部分适配器 getReply 后由下游解析；不放进 http 候选以免误导
    return candidates;
  }

  if (type === 'text') {
    const text = typeof segment.text === 'string' ? segment.text : (typeof data.text === 'string' ? data.text : '');
    for (const item of extractCqImageSources(text)) {
      pushUnique(candidates, item.url);
      if (isHttpUrl(item.file) || isDataOrBase64(item.file) || isLocalPathCandidate(item.file)) pushUnique(candidates, item.file);
    }
  }
  return candidates;
}

function normalizeMessageContainer(input) {
  if (!input) return null;
  if (typeof input === 'string' || Array.isArray(input)) return input;
  if (typeof input === 'object') {
    if (Array.isArray(input.message)) return input.message;
    if (typeof input.message === 'string') return input.message;
    if (Array.isArray(input.content)) return input.content;
    if (typeof input.content === 'string') return input.content;
  }
  return null;
}

// 从一条消息（对象 / message 数组 / CQ 字符串）提取文本与图片候选组
export function parseMessageForTextAndImages(input) {
  const container = normalizeMessageContainer(input);
  const texts = [];
  const imageGroups = [];
  const seenPrimary = new Set();

  const pushGroup = (group) => {
    const candidates = group.map(v => String(v || '').trim()).filter(Boolean);
    if (!candidates.length) return;
    const key = candidates[0];
    if (seenPrimary.has(key)) return;
    seenPrimary.add(key);
    imageGroups.push(candidates);
  };

  const handleSegment = (seg) => {
    if (typeof seg === 'string') {
      const clean = extractCqText(seg);
      if (clean) texts.push(clean);
      for (const item of extractCqImageSources(seg)) {
        pushGroup(getSegmentImageCandidates({ type: 'image', url: item.url, data: { file: item.file } }));
      }
      return;
    }
    if (!seg || typeof seg !== 'object') return;
    const type = String(seg.type || seg.data?.type || '').toLowerCase();
    const data = seg.data && typeof seg.data === 'object' ? seg.data : {};
    if (type === 'text') {
      const t = typeof seg.text === 'string' ? seg.text : (typeof data.text === 'string' ? data.text : '');
      const clean = t.includes('[CQ:') ? extractCqText(t) : t.trim();
      if (clean) texts.push(clean);
      const imgs = getSegmentImageCandidates(seg);
      if (imgs.length) pushGroup(imgs);
      return;
    }
    if (type === 'at') {
      const qq = data.qq ?? seg.qq ?? '';
      if (qq) texts.push(`@${qq}`);
      return;
    }
    if (type === 'image') {
      pushGroup(getSegmentImageCandidates(seg));
      texts.push('[图片]');
      return;
    }
    if (type === 'face') texts.push('[表情]');
  };

  if (typeof container === 'string') {
    handleSegment(container);
  } else if (Array.isArray(container)) {
    container.forEach(handleSegment);
  }
  return { texts, imageGroups };
}

export function collectImageCandidateGroups(input, limit = 9) {
  return parseMessageForTextAndImages(input).imageGroups.slice(0, limit);
}

function mimeFromMagic(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return '';
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  if (buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buffer.subarray(0, 4).toString('ascii') === 'GIF8') return 'image/gif';
  if (buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  if (buffer.subarray(0, 2).toString('ascii') === 'BM') return 'image/bmp';
  return '';
}

function mimeFromExt(filePath = '') {
  const ext = path.extname(String(filePath)).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.gif') return 'image/gif';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.bmp') return 'image/bmp';
  return 'image/jpeg';
}

async function defaultDownloadImage(url) {
  const response = await axios.get(url, {
    responseType: 'arraybuffer',
    timeout: 12000,
    maxContentLength: MAX_IMAGE_BYTES,
    headers: {
      'User-Agent': 'Mozilla/5.0',
      Referer: 'https://im.qq.com/',
    },
  });
  const buffer = Buffer.from(response.data || []);
  const contentType = String(response.headers?.['content-type'] || '').split(';')[0].trim();
  return { buffer, contentType };
}

async function defaultReadLocalFile(source) {
  const filePath = source.replace(/^file:\/\//i, '');
  const stat = await fs.promises.stat(filePath);
  if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_IMAGE_BYTES) return null;
  const buffer = await fs.promises.readFile(filePath);
  return buffer;
}

// 把候选来源转成可用于多模态请求的图片（优先 data:image base64，避免 QQ 防盗链导致上游拉取失败）
export async function materializeImageCandidates(candidates = [], options = {}) {
  const list = (Array.isArray(candidates) ? candidates : [candidates]).map(v => String(v || '').trim()).filter(Boolean);
  const download = options.downloadImage || defaultDownloadImage;
  const readLocal = options.readLocalFile || defaultReadLocalFile;
  const logger = options.logger;

  let fallbackUrl = '';
  for (const source of list) {
    if (isDataOrBase64(source)) {
      if (/^data:image\//i.test(source)) return source;
      return `data:image/jpeg;base64,${source.replace(/^base64:\/\//i, '')}`;
    }
    if (isLocalPathCandidate(source)) {
      try {
        const buffer = await readLocal(source);
        if (buffer && buffer.length > 0) {
          const mime = mimeFromMagic(buffer) || mimeFromExt(source);
          return `data:${mime};base64,${buffer.toString('base64')}`;
        }
      } catch (error) {
        logger?.warn?.(`[crystelf-ai] 读取本地缓存图片失败: ${error.message}`);
      }
      continue;
    }
    if (!isHttpUrl(source)) continue;
    if (!fallbackUrl) fallbackUrl = source;

    let parsedHost = '';
    try { parsedHost = new URL(source).hostname; } catch {}
    const isQqCdn = QQ_CDN_HOST_REGEX.test(parsedHost);
    try {
      const { buffer, contentType } = await download(source);
      if (buffer && buffer.length > 0 && buffer.length <= MAX_IMAGE_BYTES) {
        const magicMime = mimeFromMagic(buffer);
        const mime = /^image\//i.test(contentType) ? contentType : magicMime;
        if (mime || (isQqCdn && buffer.length > 32)) {
          return `data:${mime || 'image/jpeg'};base64,${buffer.toString('base64')}`;
        }
      }
      logger?.warn?.(`[crystelf-ai] 图片下载内容非图片，尝试下一候选来源: ${contentType || 'unknown'}`);
      continue;
    } catch (error) {
      logger?.warn?.(`[crystelf-ai] 图片本地下载失败${list.length > 1 ? '，尝试下一候选' : '，保留原 URL'}: ${error.message}`);
      continue;
    }
  }

  return fallbackUrl || '';
}
