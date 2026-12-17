import { isIP } from 'node:net';
import { load } from './html.mjs';

import {
  errorText,
  safeHttpUrl,
  sanitizeText,
  shanghaiEpoch
} from './public-fetch.mjs';

const STORE_KEY = 'custom-feeds';
const STORE_VERSION = 1;
const STALE_MS = 6 * 60 * 60 * 1000;
const RETRY_AFTER_FAILURE_MS = 10 * 60 * 1000;
const FETCH_TIMEOUT_MS = 10_000;
const MAX_SUBSCRIPTIONS = 15;
const MAX_ITEMS_PER_SOURCE = 100;
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_REDIRECTS = 4;
const REFRESH_CONCURRENCY = 4;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export class CustomFeedError extends Error {}

function isPrivateOrBlockedHost(hostname) {
  const host = String(hostname ?? '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.lan') ||
    host.endsWith('.home') ||
    host.endsWith('.arpa')
  ) {
    return true;
  }
  if (isIP(host) !== 0) return true;
  return false;
}

/** Validate a user-configured RSS/Atom/JSON subscription URL (HTTPS public host only). */
export function validateCustomFeedUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new CustomFeedError('请提供订阅地址（https:// 开头）。');
  }
  const trimmed = rawUrl.trim();
  if (trimmed.length > 500 || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new CustomFeedError('订阅地址格式无效。');
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new CustomFeedError('订阅地址不是有效的网址。');
  }
  if (parsed.protocol !== 'https:') {
    throw new CustomFeedError('自定义订阅仅支持 https:// 安全连接。');
  }
  if (parsed.username || parsed.password) {
    throw new CustomFeedError('订阅地址不能包含账号或密码。');
  }
  if (isPrivateOrBlockedHost(parsed.hostname)) {
    throw new CustomFeedError('不允许订阅本机或内网地址。');
  }
  return parsed.href;
}

function hashId(value) {
  let hash = 0x811c9dc5;
  const text = String(value);
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

function shanghaiDateFromEpoch(epochMs) {
  if (!Number.isFinite(epochMs)) return null;
  const d = new Date(epochMs + 8 * 60 * 60 * 1000);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  if (y < 1970 || y > 2100) return null;
  return `${y}-${m}-${day}`;
}

function parseDateValue(raw) {
  if (raw == null) return null;
  if (Number.isFinite(raw)) {
    const date = shanghaiDateFromEpoch(raw);
    return date ? { date, epoch: raw } : null;
  }
  const text = sanitizeText(String(raw), 100);
  if (!text) return null;

  const ymd = text.match(/(\d{4})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})\s*日?/);
  if (ymd) {
    const epoch = shanghaiEpoch(Number(ymd[1]), Number(ymd[2]), Number(ymd[3]));
    if (epoch != null) {
      return {
        date: `${ymd[1]}-${String(ymd[2]).padStart(2, '0')}-${String(ymd[3]).padStart(2, '0')}`,
        epoch
      };
    }
  }

  const parsed = Date.parse(text);
  if (Number.isFinite(parsed)) {
    const date = shanghaiDateFromEpoch(parsed);
    if (date) return { date, epoch: parsed };
  }
  return null;
}

function safeItemLink(raw, origin) {
  const href = safeHttpUrl(raw, origin);
  if (!href) return null;
  try {
    const host = new URL(href).hostname;
    if (isPrivateOrBlockedHost(host)) return null;
  } catch {
    return null;
  }
  return href;
}

function resolveIntent(rawIntent, defaultIntent) {
  if (rawIntent === 'activity' || rawIntent === 'notice') return rawIntent;
  if (defaultIntent === 'activity' || defaultIntent === 'notice') return defaultIntent;
  return undefined;
}

/** Parse RSS 2.0, Atom XML, or static JSON feed content into normalized campus feed items. */
export function parseCustomFeedContent(body, subscription, nowMs = Date.now()) {
  const rawText = typeof body === 'string' ? body : JSON.stringify(body ?? '');
  const trimmed = rawText.trim();
  if (!trimmed) throw new Error('订阅返回内容为空');

  const sourceOrigin = new URL(subscription.url).origin;
  const format = subscription.format === 'json' || subscription.format === 'xml'
    ? subscription.format
    : (trimmed.startsWith('{') || trimmed.startsWith('[') ? 'json' : 'xml');

  const items = [];
  const seen = new Set();

  if (format === 'json') {
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new Error('JSON 订阅内容解析失败');
    }
    const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.items) ? parsed.items : null);
    if (!list) throw new Error('JSON 订阅缺少 items 数组');

    for (const entry of list.slice(0, MAX_ITEMS_PER_SOURCE)) {
      if (!entry || typeof entry !== 'object') continue;
      const title = sanitizeText(String(entry.title ?? ''), 500);
      if (!title) continue;
      const url = entry.url ? safeItemLink(String(entry.url), sourceOrigin) : (entry.link ? safeItemLink(String(entry.link), sourceOrigin) : null);
      const start = Number.isFinite(entry.start) ? entry.start : null;
      const end = Number.isFinite(entry.end) && entry.end >= (start ?? 0) ? entry.end : null;
      const dateParsed = parseDateValue(entry.date ?? entry.publishedAt ?? start);
      const date = dateParsed?.date ?? shanghaiDateFromEpoch(nowMs);
      const idBase = sanitizeText(String(entry.id ?? ''), 120) || hashId(`${url ?? ''}|${date ?? ''}|${title}`);
      const id = `${subscription.id}:${idBase}`.slice(0, 200);
      if (seen.has(id)) continue;
      seen.add(id);

      const intent = resolveIntent(entry.intent, subscription.defaultIntent);
      items.push({
        id,
        source: subscription.id,
        category: subscription.category || 'activity',
        ...(intent ? { intent } : {}),
        ...(entry.requiresRegistration === true ? { requiresRegistration: true } : {}),
        title,
        url,
        date,
        time: entry.time ? sanitizeText(String(entry.time), 40) : null,
        location: entry.location ? sanitizeText(String(entry.location), 300) : null,
        start,
        end,
        secondClassroom: entry.secondClassroom === true,
        ...(entry.organizer ? { organizer: sanitizeText(String(entry.organizer), 120) } : {}),
        reason: '',
        past: false
      });
    }
    return items;
  }

  // XML mode (RSS 2.0 <item> or Atom <entry>)
  const $ = load(trimmed, { xmlMode: true });
  const rssItems = $('item').toArray();
  const atomEntries = rssItems.length === 0 ? $('entry').toArray() : [];
  const nodes = rssItems.length > 0 ? rssItems : atomEntries;
  if (nodes.length === 0 && !/<(?:rss|feed|channel)\b/i.test(trimmed)) {
    throw new Error('无法识别的 RSS / Atom 订阅格式');
  }

  for (const node of nodes.slice(0, MAX_ITEMS_PER_SOURCE)) {
    const el = $(node);
    const title = sanitizeText(el.children('title').first().text(), 500);
    if (!title) continue;

    let rawLink = sanitizeText(el.children('link').first().text(), 500);
    if (!rawLink) {
      const linkAttr = el.children('link[rel="alternate"]').first().attr('href')
        || el.children('link[href]').first().attr('href');
      rawLink = linkAttr ? linkAttr.trim() : '';
    }
    const url = rawLink ? safeItemLink(rawLink, sourceOrigin) : null;

    const rawDate = el.children('pubDate, published, updated, dc\\:date, date').first().text();
    const dateParsed = parseDateValue(rawDate);
    const date = dateParsed?.date ?? shanghaiDateFromEpoch(nowMs);

    const guid = sanitizeText(el.children('guid, id').first().text(), 140);
    const key = guid ? hashId(guid) : hashId(`${url ?? ''}|${date ?? ''}|${title}`);
    const id = `${subscription.id}:${key}`.slice(0, 200);
    if (seen.has(id)) continue;
    seen.add(id);

    const intent = resolveIntent(undefined, subscription.defaultIntent);
    items.push({
      id,
      source: subscription.id,
      category: subscription.category || 'activity',
      ...(intent ? { intent } : {}),
      title,
      url,
      date,
      time: null,
      location: null,
      start: null,
      end: null,
      secondClassroom: false,
      reason: '',
      past: false
    });
  }
  return items;
}

async function fetchSafeCustomBody(startUrl, fetchImpl, signal) {
  let currentUrl = validateCustomFeedUrl(startUrl);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const timeoutSignal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
    const combined = signal && typeof AbortSignal.any === 'function'
      ? AbortSignal.any([timeoutSignal, signal])
      : timeoutSignal;

    const response = await fetchImpl(currentUrl, {
      redirect: 'manual',
      signal: combined,
      headers: {
        accept: 'application/rss+xml, application/atom+xml, application/xml, application/json, text/xml;q=0.9, */*;q=0.5',
        'user-agent': 'dsh-ustc-campus/0.2'
      }
    });

    if (REDIRECT_STATUSES.has(response.status)) {
      const loc = response.headers?.get?.('location');
      if (!loc) throw new Error('订阅重定向缺少目标地址');
      currentUrl = validateCustomFeedUrl(new URL(loc, currentUrl).href);
      continue;
    }

    if (!response.ok) {
      throw new Error(`订阅返回状态 ${response.status}`);
    }

    const text = await response.text();
    if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > MAX_BODY_BYTES) {
      throw new Error('订阅内容超过 1 MiB 限制');
    }
    return text;
  }
  throw new Error('订阅重定向次数过多');
}

function emptyStore() {
  return { version: STORE_VERSION, subscriptions: {} };
}

function loadStore(read) {
  const out = emptyStore();
  let raw;
  try {
    raw = read(STORE_KEY);
  } catch {
    return out;
  }
  if (!raw || typeof raw !== 'object' || !raw.subscriptions || typeof raw.subscriptions !== 'object') {
    return out;
  }
  for (const [id, entry] of Object.entries(raw.subscriptions).slice(0, MAX_SUBSCRIPTIONS)) {
    if (!entry || typeof entry !== 'object') continue;
    try {
      const url = validateCustomFeedUrl(entry.url);
      const label = sanitizeText(String(entry.label ?? ''), 80);
      if (!id || !label) continue;
      out.subscriptions[id] = {
        id,
        label,
        url,
        format: ['auto', 'xml', 'json'].includes(entry.format) ? entry.format : 'auto',
        defaultIntent: ['auto', 'activity', 'notice'].includes(entry.defaultIntent) ? entry.defaultIntent : 'auto',
        category: sanitizeText(String(entry.category ?? 'activity'), 32) || 'activity',
        items: Array.isArray(entry.items) ? entry.items.slice(0, MAX_ITEMS_PER_SOURCE) : [],
        fetchedAt: Number.isFinite(entry.fetchedAt) ? entry.fetchedAt : null,
        error: typeof entry.error === 'string' ? sanitizeText(entry.error, 200) : null
      };
    } catch {
      /* drop corrupted invalid entry */
    }
  }
  return out;
}

function memoryStore() {
  const map = new Map();
  return {
    read: (k) => map.get(k),
    write: (k, v) => map.set(k, v)
  };
}

/** Manage user-configured custom RSS / Atom / static JSON feed subscriptions. */
export function createCustomFeeds(options = {}) {
  const fallback = memoryStore();
  const read = typeof options.read === 'function' ? options.read : fallback.read;
  const write = typeof options.write === 'function' ? options.write : fallback.write;
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const now = typeof options.now === 'function' ? options.now : Date.now;

  const store = loadStore(read);
  let revision = 0;
  let refreshing = null;
  let lastAttempt = 0;
  let closed = false;
  let controller = null;

  function persist() {
    revision++;
    try {
      write(STORE_KEY, store);
    } catch {
      /* best effort persistence */
    }
  }

  function list() {
    return Object.values(store.subscriptions).map((sub) => ({
      id: sub.id,
      label: sub.label,
      url: sub.url,
      format: sub.format,
      defaultIntent: sub.defaultIntent,
      category: sub.category,
      itemCount: sub.items.length,
      fetchedAt: sub.fetchedAt,
      error: sub.error
    }));
  }

  function add({ label, url, format = 'auto', defaultIntent = 'auto', category = 'activity' } = {}) {
    const cleanUrl = validateCustomFeedUrl(url);
    const cleanLabel = sanitizeText(String(label ?? ''), 80);
    if (!cleanLabel) throw new CustomFeedError('请提供订阅名称（label）。');
    const cleanFormat = ['auto', 'xml', 'json'].includes(format) ? format : 'auto';
    const cleanIntent = ['auto', 'activity', 'notice'].includes(defaultIntent) ? defaultIntent : 'auto';
    const cleanCat = sanitizeText(String(category ?? 'activity'), 32) || 'activity';

    const duplicate = Object.values(store.subscriptions).find((s) => s.url === cleanUrl);
    if (duplicate) {
      return { status: 'already_exists', subscription: list().find((s) => s.id === duplicate.id) };
    }
    if (Object.keys(store.subscriptions).length >= MAX_SUBSCRIPTIONS) {
      throw new CustomFeedError(`最多只能添加 ${MAX_SUBSCRIPTIONS} 个自定义订阅源。`);
    }

    const id = `custom:${hashId(cleanUrl)}`;
    store.subscriptions[id] = {
      id,
      label: cleanLabel,
      url: cleanUrl,
      format: cleanFormat,
      defaultIntent: cleanIntent,
      category: cleanCat,
      items: [],
      fetchedAt: null,
      error: null
    };
    persist();
    return { status: 'added', subscription: list().find((s) => s.id === id) };
  }

  function remove({ id } = {}) {
    const cleanId = sanitizeText(String(id ?? ''), 100);
    if (!cleanId || !Object.hasOwn(store.subscriptions, cleanId)) {
      throw new CustomFeedError('找不到该自定义订阅源。');
    }
    const removed = store.subscriptions[cleanId];
    delete store.subscriptions[cleanId];
    persist();
    return { status: 'removed', id: cleanId, label: removed.label };
  }

  function getSourceStatuses() {
    return Object.values(store.subscriptions).map((sub) => ({
      id: sub.id,
      label: sub.label,
      category: sub.category,
      fetchedAt: sub.fetchedAt ?? null,
      error: sub.error ?? null
    }));
  }

  function getItems() {
    return Object.values(store.subscriptions).flatMap((sub) => sub.items);
  }

  function getItemById(id) {
    for (const sub of Object.values(store.subscriptions)) {
      const found = sub.items.find((x) => x.id === id);
      if (found) return found;
    }
    return null;
  }

  function getSourceMeta(id) {
    const sub = store.subscriptions[id];
    if (!sub) return null;
    return {
      id: sub.id,
      label: sub.label,
      category: sub.category,
      kind: sub.defaultIntent === 'activity' ? 'event' : 'news'
    };
  }

  async function refresh({ force = false } = {}) {
    const subs = Object.values(store.subscriptions);
    if (closed || subs.length === 0) return { sources: getSourceStatuses() };
    if (refreshing) return refreshing;

    const nowMs = now();
    const staleSubs = force
      ? subs
      : subs.filter((s) => !Number.isFinite(s.fetchedAt) || Boolean(s.error) || nowMs - s.fetchedAt >= STALE_MS);
    if (staleSubs.length === 0) return { sources: getSourceStatuses() };
    if (!force && lastAttempt > 0 && nowMs - lastAttempt < RETRY_AFTER_FAILURE_MS) {
      return { sources: getSourceStatuses() };
    }

    lastAttempt = nowMs;
    controller = new AbortController();
    const signal = controller.signal;

    refreshing = (async () => {
      let nextIdx = 0;
      async function worker() {
        while (nextIdx < staleSubs.length && !closed) {
          const sub = staleSubs[nextIdx];
          nextIdx += 1;
          try {
            const body = await fetchSafeCustomBody(sub.url, fetchImpl, signal);
            const items = parseCustomFeedContent(body, sub, now());
            sub.items = items;
            sub.fetchedAt = now();
            sub.error = null;
          } catch (error) {
            sub.error = errorText(error, '订阅暂时不可用');
          }
        }
      }
      await Promise.all(
        Array.from({ length: Math.min(REFRESH_CONCURRENCY, staleSubs.length) }, () => worker())
      );
      if (!closed) persist();
      return { sources: getSourceStatuses() };
    })().finally(() => {
      refreshing = null;
      controller = null;
    });

    return refreshing;
  }

  function close() {
    closed = true;
    try {
      controller?.abort();
    } catch {
      /* ignore */
    }
    controller = null;
    refreshing = null;
  }

  return {
    list,
    add,
    remove,
    refresh,
    revision: () => revision,
    getItems,
    getSourceStatuses,
    getItemById,
    getSourceMeta,
    close
  };
}
