import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { safeHttpUrl, sanitizeText, shanghaiEpoch } from './public-fetch.mjs';

const BASE_URL = 'https://api.notifai.top/api';
const REQUEST_TIMEOUT_MS = 12_000;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_CONTENT_BYTES = 200 * 1024;
export const NOTIFAI_CONTENT_TYPES = new Set(['news', 'notice', 'public_notice', 'other']);
const GROUPS = new Set(['校级部门', '二级学院', '其他']);

export function validNoticeId(id) {
  return typeof id === 'string' && id.length <= 120 && id.trim() === id && id.length > 0
    && id !== '.' && id !== '..' && !/[\u0000-\u001f\u007f]/.test(id) && id.isWellFormed();
}

export function sourceKey(raw) {
  return typeof raw === 'string' && /^[a-z0-9_-]{1,72}$/i.test(raw.trim()) ? raw.trim().toLowerCase() : null;
}

export function sourceSlug(name) {
  const slug = name.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  return slug === name.toLowerCase() ? slug : `source-${createHash('sha256').update(name).digest('hex').slice(0, 20)}`;
}

export function sourceGroup(value) {
  return GROUPS.has(value) ? value : '其他';
}

export function upstreamTime(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/i.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function calendarDay(value) {
  const date = typeof value === 'string' && /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  return date && shanghaiEpoch(date[1], date[2], date[3]) !== null ? value : null;
}

export function officialNoticeUrl(raw) {
  const href = safeHttpUrl(raw);
  if (!href || href.length > 1000) return null;
  const { hostname, protocol, port } = new URL(href);
  return (protocol === 'https:' || protocol === 'http:') && !port && /(?:^|\.)(ustc\.edu\.cn|ustclug\.org)$/.test(hostname) ? href : null;
}

function attachmentUrl(raw) {
  const href = safeHttpUrl(raw);
  if (!href || href.length > 2000) return null;
  const host = new URL(href).hostname.replace(/\.$/, '');
  if (!host.includes('.') || isIP(host.replace(/^\[|\]$/g, '')) || /\.(localhost|local|internal|lan|home|arpa)$/.test(host)) return null;
  return href;
}

export function normalizeNotice(raw, sources) {
  if (!validNoticeId(raw?.id)) throw new UpstreamError('NotifAI 返回了无效的通知。');
  const title = sanitizeText(raw.title, 500), source = sanitizeText(raw.source, 150);
  if (!title || !source) throw new UpstreamError('NotifAI 返回了缺少标题或来源的通知。');
  const explicitSource = sourceKey(raw.sourceId);
  const known = (explicitSource && sources.byId.get(explicitSource)) || sources.byName.get(source);
  const categories = new Set();
  if (Array.isArray(raw.categories)) for (const key of raw.categories.slice(0, 40)) {
    if (typeof key === 'string' && /^[a-z0-9_]{1,80}$/.test(key)) categories.add(key);
  }
  const attachments = [];
  if (Array.isArray(raw.attachments)) for (const attachment of raw.attachments.slice(0, 100)) {
    const name = sanitizeText(attachment?.name, 200);
    const url = name && attachmentUrl(attachment.url);
    if (url) attachments.push({ name, url });
  }
  return {
    id: raw.id, title, source,
    sourceId: explicitSource ?? known?.id ?? sourceSlug(source),
    sourceGroup: known?.group ?? sourceGroup(raw.sourceGroup), categories: [...categories],
    contentType: NOTIFAI_CONTENT_TYPES.has(raw.contentType) ? raw.contentType : null,
    publishDate: calendarDay(raw.publishDate), deadline: calendarDay(raw.deadline),
    aiSummary: sanitizeText(raw.aiSummary, 1500), targetAudience: sanitizeText(raw.targetAudience, 500),
    originUrl: officialNoticeUrl(raw.originUrl), attachments,
    firstSeen: upstreamTime(raw.firstSeen), lastCrawl: upstreamTime(raw.lastCrawl)
  };
}

export function noticeContent(raw) {
  if (raw === null) return '';
  if (typeof raw !== 'string') throw new UpstreamError('NotifAI 没有返回通知正文。');
  const text = raw.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, '');
  if (Buffer.byteLength(text) <= MAX_CONTENT_BYTES) return text;
  // Avoid splitting either a UTF-16 surrogate pair or the UTF-8 byte limit.
  let offset = 0, bytes = 0;
  for (const ch of text) {
    bytes += Buffer.byteLength(ch);
    if (bytes > MAX_CONTENT_BYTES) break;
    offset += ch.length;
  }
  return text.slice(0, offset);
}

export class UpstreamError extends Error {
  constructor(message, { status, retryable = false } = {}) {
    super(message);
    this.status = status;
    this.retryable = retryable;
  }
}

async function readJson(response) {
  const reader = response.body?.getReader();
  if (!reader) throw new UpstreamError('NotifAI 没有返回数据。');
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_RESPONSE_BYTES) throw new UpstreamError('NotifAI 返回的数据超过大小限制。');
      chunks.push(value);
    }
  } finally { await reader.cancel().catch(() => {}); }
  try { return JSON.parse(Buffer.concat(chunks, total).toString('utf8')); }
  catch { throw new UpstreamError('NotifAI 返回了无法读取的数据。'); }
}

// The caller owns a single serial queue for sync and detail. This client never
// follows redirects or obtains credentials from the school/browser session.
export function createNotifAiUpstream({
  fetch = globalThis.fetch, baseUrl = process.env.USTC_NOTIFAI_BASE_URL || BASE_URL,
  signal, wait = (ms, signal) => sleep(ms, undefined, { signal })
}) {
  const base = safeHttpUrl(baseUrl);
  const parsed = base && new URL(base);
  const origin = parsed?.protocol === 'https:' && !parsed.search && !parsed.hash ? base.replace(/\/+$/, '') : null;
  let sent = false;
  return async function request(path, params, body) {
    if (!origin) throw new UpstreamError('NotifAI 接口地址必须是有效的 HTTPS 地址。');
    const url = new URL(`${origin}${path}`);
    if (params) url.search = new URLSearchParams(params).toString();
    if (sent) await wait(200, signal);
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
      try {
        sent = true;
        const response = await fetch(url.href, {
          method: body ? 'POST' : 'GET', redirect: 'error', credentials: 'omit', referrerPolicy: 'no-referrer',
          signal: AbortSignal.any([signal, timeout]),
          headers: body ? { accept: 'application/json', 'content-type': 'application/json' } : { accept: 'application/json' },
          ...(body && { body: JSON.stringify(body) })
        });
        if (!response.ok) {
          await response.body?.cancel().catch(() => {});
          throw new UpstreamError(`NotifAI 暂不可用（HTTP ${response.status}）。`, {
            status: response.status, retryable: response.status >= 500 && response.status <= 599
          });
        }
        return await readJson(response);
      } catch (cause) {
        signal.throwIfAborted();
        const error = cause instanceof UpstreamError ? cause : new UpstreamError(
          timeout.aborted ? '连接 NotifAI 超时。' : '暂时无法连接 NotifAI。', { retryable: true }
        );
        if (!error.retryable || attempt >= 2) throw error;
        await wait(attempt === 0 ? 500 : 1500, signal);
      }
    }
  };
}
