/**
 * Owner-only reader for the second-classroom activities the signed-in student
 * has actually enrolled in.
 *
 * It talks to the official Youth platform through a dedicated Playwright
 * browser context supplied by the caller (normally the school module's own
 * authenticated context).  No ordinary browser profile is opened, no cookie
 * or credential is copied, and no password, verification code or MFA step is
 * ever handled here.  The existing CAS session is used only to obtain a
 * short-lived ticket and access token; neither ever leaves this module.
 *
 * The wire contract is public:
 *   - `https://young.ustc.edu.cn/login/sc-wisdom-group-learning/` is the
 *     registered CAS service used by the platform's own login page;
 *   - `cas/client/checkSsoLogin` exchanges a CAS ticket over GET;
 *   - `item/scParticipateItem/list?queryCatelog=0` is the signed-in user's
 *     «已参与项目» list; membership comes from that list, not its rows' flags;
 *   - `item/scItem/queryById` can supply missing event times.
 * The names and envelope were cross-checked against pyustc v1.2.1 and the
 * platform's own browser bundle; no upstream source is copied here.
 *
 * The request envelope (AES-128-CBC, zero padding, base64) mirrors the
 * platform's own browser application.  Only row IDs, titles, Shanghai
 * wall-clock times, locations and a fixed source label are returned.
 *
 * The returned object has exactly three fields: `{ state, entries, complete }`.
 * `state` is one of `ok`, `empty`, `not_connected` or `failure`.  A row is
 * returned only when its upstream ID, title and both times are present and
 * unambiguous; work submissions instead use one cutoff or project-end point.
 */

import { createCipheriv } from 'node:crypto';
import { load } from './html.mjs';
import { shanghaiEpoch } from './public-fetch.mjs';
import { mapLimited } from './concurrency.mjs';
import { makeFault, timedOut } from './faults.mjs';

export const YOUTH_ORIGIN = 'https://young.ustc.edu.cn';
export const YOUTH_SERVICE = `${YOUTH_ORIGIN}/login/sc-wisdom-group-learning/`;
export const YOUTH_ENROLLED_URL = `${YOUTH_ORIGIN}/login/sc-wisdom-group-learning/myproject/HaveSign`;

const API_BASE = `${YOUTH_ORIGIN}/login/wisdom-group-learning-bg/`;
const CAS_ENTRY_URL = 'https://passport.ustc.edu.cn/login';
const CAS_HOSTS = new Set(['passport.ustc.edu.cn', 'id.ustc.edu.cn']);
const YOUTH_HOST = 'young.ustc.edu.cn';
const MAX_TOOL_IMAGES = 50;
const MAX_ATTACHMENTS = 100;
const YOUTH_IMAGE_EXTENSION = '(?:[jJ][pP][eE]?[gG]|[pP][nN][gG]|[wW][eE][bB][pP]|[gG][iI][fF]|[aA][vV][iI][fF])';
const YOUTH_IMAGE_PART = '(?:[A-Za-z0-9_-]|%(?!0[0-9A-Fa-f]|2[EeFf]|23|25|3[Ff]|5[Cc])[0-9A-Fa-f]{2})+';
const YOUTH_IMAGE_SEGMENTS = `(?:${YOUTH_IMAGE_PART}/)*${YOUTH_IMAGE_PART}(?:\\.${YOUTH_IMAGE_PART})*\\.${YOUTH_IMAGE_EXTENSION}`;
const YOUTH_IMAGE_PATH = new RegExp(`^/(?:(?:login/)?group\\d+/M\\d{2}/${YOUTH_IMAGE_SEGMENTS}|(?:login/)?(?:uploads?|ueditor|files|images?|pics?|static|assets|media|profile)/${YOUTH_IMAGE_SEGMENTS}|login/(?:sc-wisdom-group-learning|ustc-h5-product)/${YOUTH_IMAGE_SEGMENTS})$`);
const CANCEL_DEADLINE_KEYS = ['cancelEt', 'cancelEndTime', 'cancelEndDate', 'cancelDeadline', 'cancelLimitTime'];
const DEFAULT_TOKEN = 'kPBNkx0sSO3aIBaKDt9d2GJURVJfzFuP';
const MAX_REDIRECT_HOPS = 8;
const MAX_BODY_CHARS = 2_000_000;
const MAX_RESPONSE_ROWS = 5_000;
const DEFAULT_PAGE_SIZE = 100;
const DEFAULT_MAX_PAGES = 20;
const MAX_DETAIL_CHECKS = 24;
const DETAIL_TIMEOUT_MS = 2_000;
const MAX_DESCRIPTION_CHARS = 16_000;
const DEFAULT_MAX_TOTAL = 2_000;
const DEFAULT_TIMEOUT_MS = 20_000;
const MAX_TICKET_CHARS = 512;
const MAX_TOKEN_CHARS = 4_096;
const MAX_ID_CHARS = 128;
const TICKET_PATTERN = /^ST-[A-Za-z0-9._-]{6,500}$/;
export const YOUTH_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const ID_PATTERN = YOUTH_ID_PATTERN;
const LOCAL_TIME_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/;
const CONTROL_PATTERN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

function result(state, entries = [], complete = false) {
  const ok = state === 'ok';
  return {
    state,
    entries: ok ? entries : [],
    complete: ok ? complete === true : state === 'empty'
  };
}

function isReadResult(value) {
  return Boolean(value)
    && typeof value === 'object'
    && (value.state === 'ok'
      || value.state === 'empty'
      || value.state === 'not_connected'
      || value.state === 'failure')
    && Array.isArray(value.entries)
    && typeof value.complete === 'boolean';
}

function clockValue(now) {
  try {
    const value = Number(now());
    if (Number.isSafeInteger(value) && value > 0) return value;
  } catch {
    /* fall through to the wall clock */
  }
  return Date.now();
}

function boundedInteger(value, fallback, min, max) {
  const number = Number(value);
  if (!Number.isSafeInteger(number)) return fallback;
  return Math.min(max, Math.max(min, number));
}

function cleanText(value, max) {
  if (typeof value !== 'string') return '';
  const text = value
    .replace(CONTROL_PATTERN, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (text.length <= max) return text;
  let cut = text.slice(0, max);
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  return cut.trim();
}

function extractHtmlMedia(value) {
  const $ = load(value, {}, false);
  $('script, style, template, noscript, iframe, object, svg, [hidden]').remove();
  const images = [];
  const seenImages = new Set();
  const attachments = [];
  const seenLinks = new Set();
  $('img[src]').each((_, node) => {
    const url = activityImageUrl($(node).attr('src'));
    if (!url || seenImages.has(url) || images.length >= MAX_TOOL_IMAGES) return;
    seenImages.add(url);
    images.push(url);
  });
  $('a[href]').each((_, node) => {
    const url = attachmentUrl($(node).attr('href'));
    if (!url || seenLinks.has(url) || attachments.length >= MAX_ATTACHMENTS) return;
    const image = $(node).find('img[alt]').first();
    const label = cleanText($(node).text(), 200)
      || cleanText($(node).attr('title'), 200)
      || cleanText(image.attr('alt'), 200)
      || url;
    seenLinks.add(url);
    attachments.push({ label, url });
  });
  $('br').replaceWith('\n');
  $('p, div, section, article, h1, h2, h3, h4, h5, h6, blockquote, li, tr').before('\n').after('\n');
  $('td, th').after(' ');
  const text = $.root().text().split(/\r?\n/).map(line => cleanText(line, MAX_BODY_CHARS)).filter(Boolean).join('\n');
  return { text, images, attachments };
}

function activityDescription(raw) {
  let summary = null;
  let truncated = false;
  const images = [];
  const seenImages = new Set();
  const attachments = [];
  const seenLinks = new Set();
  for (const value of [raw.conceive, raw.itemIntro, raw.remark]) {
    if (typeof value !== 'string' || !value.trim()) continue;
    const parsed = extractHtmlMedia(value);
    if (summary === null && parsed.text) {
      if (parsed.text.length > MAX_DESCRIPTION_CHARS) {
        summary = parsed.text.slice(0, MAX_DESCRIPTION_CHARS).replace(/[\uD800-\uDBFF]$/, '');
        truncated = true;
      } else summary = parsed.text;
    }
    for (const url of parsed.images) {
      if (seenImages.has(url) || images.length >= MAX_TOOL_IMAGES) continue;
      seenImages.add(url);
      images.push(url);
    }
    for (const item of parsed.attachments) {
      if (seenLinks.has(item.url) || attachments.length >= MAX_ATTACHMENTS) continue;
      seenLinks.add(item.url);
      attachments.push(item);
    }
  }
  return { summary, ...(truncated ? { summaryTruncated: true } : {}), images, attachments };
}

export function activityImageUrl(value) {
  if (typeof value !== 'string' || value.length > 1024 || CONTROL_PATTERN.test(value) || !value.trim()) return null;
  try {
    const url = new URL(value.trim(), `${YOUTH_ORIGIN}/login/`);
    if (url.protocol === 'https:' && url.origin === YOUTH_ORIGIN && !url.port
      && !url.username && !url.password && !url.search && !url.hash && YOUTH_IMAGE_PATH.test(url.pathname)) {
      return url.href;
    }
  } catch { /* Missing or invalid image reference. */ }
  return null;
}

function attachmentUrl(value) {
  if (typeof value !== 'string' || value.length > 2048 || CONTROL_PATTERN.test(value) || !value.trim()) return null;
  const raw = value.trim();
  if (raw.startsWith('#')) return null;
  try {
    const url = new URL(raw, `${YOUTH_ORIGIN}/`);
    if (url.protocol !== 'https:' || !url.hostname || url.port || url.username || url.password) return null;
    return url.href;
  } catch { return null; }
}

function isSetFlag(value) {
  return value === true || value === 1 || value === '1';
}

function cleanId(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return '';
  const id = String(value).trim();
  if (!ID_PATTERN.test(id) || id.length > MAX_ID_CHARS) return '';
  return id;
}

function responseStatus(response) {
  try {
    return Number(typeof response.status === 'function' ? response.status() : response.status);
  } catch {
    return 0;
  }
}

function responseUrl(response, fallback) {
  try {
    const raw = typeof response.url === 'function' ? response.url() : response.url;
    return raw ? new URL(raw, fallback) : new URL(fallback);
  } catch {
    return null;
  }
}

function responseHeaders(response) {
  try {
    const headers = typeof response.headers === 'function' ? response.headers() : response.headers;
    return headers && typeof headers === 'object' ? headers : {};
  } catch {
    return {};
  }
}

function redirectLocation(response) {
  const headers = responseHeaders(response);
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === 'location' && typeof value === 'string' && value) return value;
  }
  return null;
}

async function disposeResponse(response) {
  if (typeof response?.dispose !== 'function') return;
  try {
    await response.dispose();
  } catch {
    /* already disposed */
  }
}

async function responseText(response) {
  try {
    const value = await response.text();
    if (typeof value !== 'string' || value.length > MAX_BODY_CHARS) return null;
    return value;
  } catch {
    return null;
  }
}
function looksLikeLoginPage(text) {
  return typeof text === 'string'
    && /^\s*</.test(text)
    && /统一身份认证|登录|login|CAS/i.test(text);
}

function officialHttpsUrl(raw, base) {
  let url;
  try {
    url = new URL(raw, base);
  } catch {
    return null;
  }
  if (
    url.protocol !== 'https:'
    || url.port
    || url.username
    || url.password
    || (url.hostname !== YOUTH_HOST && !CAS_HOSTS.has(url.hostname))
  ) {
    return null;
  }
  return url;
}

/**
 * AES-128-CBC + zero padding, matching the platform's browser bundle.
 * The key is the last-but-one 16 characters of the access token and the IV
 * is the 16 characters before it.  The public default token protects the
 * ticket exchange, which happens before an access token exists.
 */
function encryptEnvelope(payload, token) {
  const material = typeof token === 'string' && token.length >= 32
    ? token.slice(-32)
    : DEFAULT_TOKEN;
  const key = Buffer.from(material.slice(16, 32), 'utf8');
  const iv = Buffer.from(material.slice(0, 16), 'utf8');
  const plain = Buffer.from(JSON.stringify(payload), 'utf8');
  const length = Math.ceil(plain.length / 16) * 16;
  const padded = Buffer.alloc(length);
  plain.copy(padded);
  const cipher = createCipheriv('aes-128-cbc', key, iv);
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(padded), cipher.final()]).toString('base64');
}

function tokenValue(value) {
  if (typeof value !== 'string' || value.length < 32 || value.length > MAX_TOKEN_CHARS) return '';
  return /^[\x21-\x7e]+$/.test(value) ? value : '';
}

function readFailure(error) {
  return { kind: 'failure', reason: timedOut(error) ? 'timeout' : 'network' };
}

function httpFailure(status) {
  return { kind: 'failure', reason: status >= 500 ? 'http_5xx' : status >= 400 ? 'http_4xx' : 'upstream' };
}

const activityFailures = {
  timeout: ['timeout', '青春科大读取超时，请稍后重试。'],
  network: ['network', '无法连接青春科大，请检查网络后重试。'],
  http_5xx: ['upstream', '青春科大服务暂时异常（HTTP 5xx），请稍后重试。'],
  http_4xx: ['upstream', '青春科大拒绝了查询请求（HTTP 4xx），请核对查询条件。'],
  parse: ['parse', '无法解析青春科大返回的活动列表或会话数据。'],
  rejected: ['upstream', '青春科大未接受本次查询，请核对查询条件或稍后重试。'],
  upstream: ['upstream', '青春科大暂未返回有效结果，请稍后重试。']
};

function listFailure(mode, { kind, reason = 'upstream' }) {
  const base = { mode, items: [], untrustedContent: true };
  if (kind === 'not_connected') return { ...base, state: kind, message: '青春科大会话未连接，请从右上角核对学校账号。' };
  const [category, message] = activityFailures[reason];
  return { ...base, state: 'failure', reason, message, fault: makeFault(category, 'youth_activities_' + reason) };
}

async function casTicket(context, options) {
  let current = new URL(CAS_ENTRY_URL);
  current.searchParams.set('service', YOUTH_SERVICE);

  for (let hop = 0; hop < MAX_REDIRECT_HOPS; hop += 1) {
    let response;
    try {
      response = await context.request.get(current.href, {
        timeout: options.timeout,
        maxRedirects: 0,
        failOnStatusCode: false
      });
    } catch (error) {
      return readFailure(error);
    }

    const status = responseStatus(response);
    if (status === 401 || status === 403) {
      await disposeResponse(response);
      return { kind: 'not_connected' };
    }

    if (status >= 400) {
      await disposeResponse(response);
      return httpFailure(status);
    }
    if (status >= 300 && status < 400) {
      const location = redirectLocation(response);
      await disposeResponse(response);
      if (!location) return { kind: 'failure' };
      const next = officialHttpsUrl(location, current);
      if (!next) return { kind: 'failure' };

      if (next.hostname === YOUTH_HOST) {
        const ticket = next.searchParams.get('ticket');
        if (ticket && TICKET_PATTERN.test(ticket) && ticket.length <= MAX_TICKET_CHARS) {
          return { kind: 'ticket', ticket };
        }
        return { kind: 'not_connected' };
      }
      if (!CAS_HOSTS.has(next.hostname)) return { kind: 'failure' };
      current = next;
      continue;
    }

    const finalUrl = responseUrl(response, current.href);
    await disposeResponse(response);
    if (!finalUrl) return { kind: 'failure' };
    if (finalUrl.hostname === YOUTH_HOST) {
      const ticket = finalUrl.searchParams.get('ticket');
      if (ticket && TICKET_PATTERN.test(ticket) && ticket.length <= MAX_TICKET_CHARS) {
        return { kind: 'ticket', ticket };
      }
      return { kind: 'not_connected' };
    }
    if (CAS_HOSTS.has(finalUrl.hostname)) {
      // A login form, an MFA challenge or an error page: stop rather than
      // trying to satisfy any additional authentication factor.
      return { kind: 'not_connected' };
    }
    return { kind: 'failure' };
  }

  return { kind: 'failure' };
}

async function exchangeTicket(context, ticket, options) {
  const timestamp = clockValue(options.now);
  const params = new URLSearchParams();
  params.set('_t', String(timestamp));
  params.set('requestParams', encryptEnvelope({
    ticket,
    service: YOUTH_SERVICE,
    _t: timestamp
  }));

  let response;
  try {
    response = await context.request.get(`${API_BASE}cas/client/checkSsoLogin?${params}`, {
      timeout: options.timeout,
      maxRedirects: 0,
      failOnStatusCode: false,
      headers: { accept: 'application/json' }
    });
  } catch (error) {
    return readFailure(error);
  }

  const status = responseStatus(response);
  if (status === 401 || status === 403) {
    await disposeResponse(response);
    return { kind: 'not_connected' };
  }
  if (status >= 300 && status < 400) {
    await disposeResponse(response);
    return { kind: 'not_connected' };
  }
  if (status !== 200) {
    await disposeResponse(response);
    return httpFailure(status);
  }

  const text = await responseText(response);
  await disposeResponse(response);
  if (text === null) return { kind: 'failure', reason: 'parse' };

  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return looksLikeLoginPage(text)
      ? { kind: 'not_connected' }
      : { kind: 'failure', reason: 'parse' };
  }
  if (!body || typeof body !== 'object' || body.success !== true) {
    const message = typeof body?.message === 'string' ? body.message : '';
    return /ticket|sso|login|登录|票据/i.test(message)
      ? { kind: 'not_connected' }
      : { kind: 'failure', reason: body?.success === false ? 'rejected' : 'parse' };
  }

  const token = tokenValue(body?.result?.token);
  if (!token) return { kind: 'failure', reason: 'parse' };
  const userId = cleanId(body?.result?.userInfo?.id ?? body?.result?.userInfo?.userId ?? '');
  return { kind: 'token', token, userId };
}

export async function obtainYouthSession(context, options = {}) {
  const opts = {
    now: typeof options.now === 'function' ? options.now : Date.now,
    timeout: boundedInteger(options.requestTimeoutMs ?? options.timeout, DEFAULT_TIMEOUT_MS, 1_000, 120_000)
  };
  if (!context || !context.request || typeof context.request.get !== 'function') {
    return { kind: 'not_connected' };
  }
  let ticket;
  try {
    ticket = await casTicket(context, opts);
  } catch (error) {
    return readFailure(error);
  }
  if (ticket.kind !== 'ticket') return ticket;

  try {
    return await exchangeTicket(context, ticket.ticket, opts);
  } catch (error) {
    return readFailure(error);
  }
}

async function obtainToken(context, options) {
  return obtainYouthSession(context, options);
}

export async function youthQuery(context, token, operation, payload, options = {}) {
  const timestamp = clockValue(options.now);
  const timeout = boundedInteger(options.timeout ?? options.requestTimeoutMs, DEFAULT_TIMEOUT_MS, 1_000, 120_000);
  const params = new URLSearchParams();
  params.set('_t', String(timestamp));
  params.set('requestParams', encryptEnvelope({ ...payload, _t: timestamp }, token));

  let response;
  try {
    response = await context.request.get(`${API_BASE}${operation}?${params}`, {
      timeout,
      maxRedirects: 0,
      failOnStatusCode: false,
      headers: {
        accept: 'application/json',
        'X-Access-Token': token
      }
    });
  } catch (error) {
    return readFailure(error);
  }

  const status = responseStatus(response);
  if (status === 401 || status === 403) {
    await disposeResponse(response);
    return { kind: 'not_connected' };
  }
  if (status >= 300 && status < 400) {
    await disposeResponse(response);
    return { kind: 'not_connected' };
  }
  if (status !== 200) {
    await disposeResponse(response);
    return httpFailure(status);
  }

  const text = await responseText(response);
  await disposeResponse(response);
  if (text === null) return { kind: 'failure', reason: 'parse' };

  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return looksLikeLoginPage(text)
      ? { kind: 'not_connected' }
      : { kind: 'failure', reason: 'parse' };
  }
  if (!body || typeof body !== 'object' || body.success !== true) {
    const message = typeof body?.message === 'string' ? body.message : '';
    return /token|login|登录/i.test(message)
      ? { kind: 'not_connected' }
      : { kind: 'failure', reason: body?.success === false ? 'rejected' : 'parse' };
  }

  const value = body.result;
  if (options.allowArray && Array.isArray(value)) {
    return { kind: 'ok', value };
  }
  return value && typeof value === 'object' && !Array.isArray(value)
    ? { kind: 'ok', value } : { kind: 'failure', reason: 'parse' };
}

// The portal uploads each attachment as multipart, then binds the returned paths
// to the named work in a separate encrypted request. Neither write is retried.
export async function youthUpload(context, token, itemId, file, options = {}) {
  if (options.signal?.aborted || !YOUTH_ID_PATTERN.test(itemId)) return { kind: 'invalid' };
  const url = `${API_BASE}item/scItemWorks/uploadItemWork?itemId=${encodeURIComponent(itemId)}`;
  let response;
  try {
    response = await context.request.post(url, {
      multipart: { file: { name: file.filename, buffer: file.data, mimeType: file.mimeType || 'application/octet-stream' } },
      timeout: 120_000, maxRedirects: 0, maxRetries: 0, failOnStatusCode: false,
      headers: { accept: 'application/json', 'X-Access-Token': token }
    });
    if (responseStatus(response) !== 200) return { kind: 'uncertain' };
    const body = JSON.parse(await responseText(response));
    if (body?.success === false) return { kind: 'rejected' };
    if (body?.success === true && Array.isArray(body.result) && body.result.length === 1 && typeof body.result[0] === 'string') {
      return { kind: 'ok', value: body.result[0] };
    }
  } catch { /* An interrupted upload may still have reached the school. */ }
  finally { if (response) await disposeResponse(response); }
  return { kind: 'uncertain' };
}

export async function youthPost(context, token, operation, payload = {}, options = {}) {
  if (!context || !context.request || typeof context.request.post !== 'function') {
    return { kind: 'failure', reason: 'no_post' };
  }
  const timestamp = clockValue(options.now);
  const timeout = boundedInteger(options.timeout ?? options.requestTimeoutMs, DEFAULT_TIMEOUT_MS, 1_000, 120_000);
  const params = new URLSearchParams();
  params.set('_t', String(timestamp));
  params.set('requestParams', encryptEnvelope({ _t: timestamp }, token));

  let response;
  try {
    response = await context.request.post(`${API_BASE}${operation}?${params}`, {
      data: { requestParams: encryptEnvelope({ ...payload, _t: timestamp }, token) },
      timeout,
      maxRedirects: 0,
      failOnStatusCode: false,
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        'X-Access-Token': token
      }
    });
  } catch {
    return { kind: 'uncertain' };
  }

  const status = responseStatus(response);
  if (status === 401 || status === 403 || (status >= 300 && status < 400)) {
    await disposeResponse(response);
    return { kind: 'not_connected' };
  }
  if (status !== 200) {
    await disposeResponse(response);
    return { kind: 'uncertain' };
  }

  const text = await responseText(response);
  await disposeResponse(response);
  if (text === null) return { kind: 'uncertain' };

  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return looksLikeLoginPage(text)
      ? { kind: 'not_connected' }
      : { kind: 'uncertain' };
  }
  if (!body || typeof body !== 'object') return { kind: 'uncertain' };
  const message = cleanText(body.message ?? '', 240);
  if (body.success === true) {
    return { kind: 'ok', value: body.result ?? null, message };
  }
  if (/token|login|登录/i.test(message)) {
    return { kind: 'not_connected', message };
  }
  return { kind: 'rejected', message: message || '二课平台未接受本次操作。' };
}

async function listPage(context, token, pageNo, pageSize, options) {
  const response = await youthQuery(context, token, 'item/scParticipateItem/list', {
    queryCatelog: 0, pageNo, pageSize
  }, options);
  if (response.kind !== 'ok') return response;
  const { records, total: rawTotal } = response.value;
  const total = typeof rawTotal === 'string' && /^\d+$/.test(rawTotal) ? Number(rawTotal) : rawTotal;
  if (!Array.isArray(records) || records.length > MAX_RESPONSE_ROWS) {
    return { kind: 'failure' };
  }
  if (!Number.isSafeInteger(total) || total < 0) return { kind: 'failure' };
  return { kind: 'page', records, total };
}

function localTime(value) {
  if (typeof value !== 'string') return null;
  const match = LOCAL_TIME_PATTERN.exec(value.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] == null ? 0 : Number(match[6]);
  const epoch = shanghaiEpoch(year, month, day, hour, minute, second);
  if (epoch === null) return null;
  return { date: `${match[1]}-${match[2]}-${match[3]}`, epoch };
}

function locationOf(record) {
  const direct = cleanText(record.placeInfo, 300);
  if (direct) return direct;

  const place = record.itemPlaceDTO;
  if (!place || typeof place !== 'object' || Array.isArray(place)) return '';
  const places = Array.isArray(place.places)
    ? place.places
      .map(item => cleanText(item?.placeInfo, 300))
      .filter(Boolean)
      .join(' / ')
    : '';
  if (places) return places;
  return cleanText(place.name, 300) || cleanText(place.address, 300);
}

function registration(record) {
  switch (record?.booleanRegistration) {
    case 1: case '1': return true;
    case 0: case '0': return false;
    default: return null;
  }
}

/**
 * Find the signed-in owner's row in the official enrolled-activity list.
 *
 * The personal list row is the authoritative source for per-enrollment fields
 * such as `cancelSign`; the activity detail row's `cancelSign` does not
 * describe the signed-in user's enrollment state.
 */
export async function findYouthEnrollmentRow(context, token, itemId, title, opts) {
  const res = await youthQuery(context, token, 'item/scParticipateItem/list', {
    queryCatelog: 0, pageNo: 1, pageSize: 100, ...(title ? { itemName: title } : {})
  }, opts);
  if (res.kind !== 'ok') return res;
  if (!Array.isArray(res.value.records)) return { kind: 'failure' };
  const record = res.value.records.find(row => cleanId(row?.id ?? row?.itemId) === itemId);
  return { kind: 'ok', record: record ?? null };
}

function activeParticipation(record) {
  return String(record.examineStatus) !== '-3'
    && ![record.itemStatus_dictText, record.applyStatus_dictText].some(label => /已取消|取消报名|已终止/.test(label ?? ''));
}

function confirmedRegistration(record, itemId) {
  const title = cleanText(record.itemName ?? record.title, 200);
  const status = `${record.applyStatus_dictText ?? ''} ${record.itemStatus_dictText ?? ''}`;
  if (!title || /待审核|待审批|待确认|待填写|未完成报名|草稿|暂存|未报名|未通过|报名失败|驳回|拒绝/.test(status)) return null;
  const parent = cleanId(record.pid);
  const module = cleanText(record.moduleName ?? record.module_dictText, 80);
  const organizer = cleanText(record.businessDeptName ?? record.bussinessDeptName ?? record.businessDeptId_dictText, 120);
  const location = locationOf(record);
  return {
    itemId, title,
    ...(module ? { module } : {}),
    ...(organizer ? { organizer } : {}),
    ...(location ? { location } : {}),
    start: localTime(record.st ?? record.startTime)?.epoch,
    end: localTime(record.et ?? record.endTime)?.epoch,
    ...(parent && parent !== '0' && parent !== itemId ? { seriesKey: parent } : {})
  };
}

function formCode(record) {
  const value = record?.form;
  if (value === true) return '1';
  if (value === false) return '0';
  return value == null ? '' : String(value).trim();
}

function hasFormField(record) {
  if (formCode(record) !== '') return true;
  return typeof record?.form_dictText === 'string' && record.form_dictText.trim() !== '';
}

export function isWorkForm(record) {
  return formCode(record) === '1'
    || (formCode(record) === '' && typeof record?.form_dictText === 'string' && record.form_dictText.trim() === '提交作品');
}

/** Parse the work-project cutoff and activity end from one upstream row. */
export function youthWorkTiming(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return { cutoff: null, end: null };
  return {
    cutoff: localTime(record.attaEndTime),
    end: localTime(record.et ?? record.endTime)
  };
}

/**
 * The official list's `canSubmitWork` flag, normalised to true/false/null.
 * Missing or unfamiliar values stay unknown instead of becoming false.
 */
export function youthSubmissionOpen(record) {
  const value = record?.canSubmitWork;
  if (value === true || value === 1) return true;
  if (value === false || value === 0) return false;
  if (typeof value === 'string') {
    const trimmed = value.trim().toLowerCase();
    if (trimmed === '1' || trimmed === 'true') return true;
    if (trimmed === '0' || trimmed === 'false') return false;
  }
  return null;
}

function mergeWorkDetail(listRecord, detail) {
  const merged = { ...listRecord, ...detail };
  // The personal list owns these flags; a detail row must not overwrite them.
  if (Object.hasOwn(listRecord, 'workStatus')) merged.workStatus = listRecord.workStatus;
  if (Object.hasOwn(listRecord, 'canSubmitWork')) merged.canSubmitWork = listRecord.canSubmitWork;
  else delete merged.canSubmitWork;
  return merged;
}

function enrolledRow(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return null;

  const id = cleanId(record.id ?? record.itemId);
  const title = cleanText(record.itemName ?? record.title, 200);
  if (!id || !title) return null;

  if (String(record.itemCategory) === '1' || !activeParticipation(record)) return null;

  const start = localTime(record.st ?? record.startTime);
  const timing = youthWorkTiming(record);
  // HaveSign distinguishes project form from itemCategory (series vs individual).
  if (isWorkForm(record)) {
    const due = timing.cutoff ?? timing.end;
    if (!due) return null;
    const submitted = String(record.workStatus) === '1';
    return {
      id: `youth_${id}`, title, kind: 'task', source: '青春科大 · 二课作品',
      date: due.date, start: due.epoch, youthWork: true,
      deadlineLabel: timing.cutoff ? '作品截止' : '活动结束',
      workCutoff: timing.cutoff ? timing.cutoff.epoch : null,
      submissionOpen: youthSubmissionOpen(record),
      done: submitted, ...(submitted && { doneReason: 'submitted' }),
      url: YOUTH_ENROLLED_URL
    };
  }
  if (!start || !timing.end || timing.end.epoch < start.epoch) return null;

  return {
    id: `youth_${id}`,
    title,
    date: start.date,
    start: start.epoch,
    end: timing.end.epoch,
    location: locationOf(record),
    source: '青春科大 · 第二课堂',
    kind: 'event'
  };
}

function explicitlyEnded(record, now) {
  const end = localTime(record.et ?? record.endTime);
  return (end && end.epoch < now) || /已结束|已终止|已取消|已完结/.test(record.itemStatus_dictText ?? record.applyStatus_dictText ?? '')
    || String(record.examineStatus) === '-3';
}

function sortRows(rows) {
  return rows.sort((left, right) => (
    left.start - right.start
    || left.title.localeCompare(right.title)
    || left.id.localeCompare(right.id)
  ));
}

/**
 * Read the signed-in owner's enrolled second-classroom activities.
 *
 * `context` must be a Playwright BrowserContext (or a compatible test seam)
 * that is already authenticated to the school CAS through the caller's own
 * dedicated browser profile.  This function never closes the context and
 * never accepts a token, cookie or username from its caller.
 *
 * @param {object} options
 * @param {Function} [options.now] clock seam returning epoch milliseconds
 * @param {number} [options.requestTimeoutMs]
 * @param {number} [options.pageSize] 1..100, default 100
 * @param {number} [options.maxPages] 1..100, default 20
 * @param {number} [options.maxTotal] safety cap for upstream `total`
 * @param {string} [options.from] inclusive Shanghai date of the first requested day
 * @param {string} [options.through] inclusive Shanghai date of the last requested day
 * @returns {Promise<{state:'ok'|'empty'|'not_connected'|'failure',entries:object[],complete:boolean}>}
 */
export async function readEnrolled({
  context,
  now = Date.now,
  requestTimeoutMs = DEFAULT_TIMEOUT_MS,
  pageSize = DEFAULT_PAGE_SIZE,
  maxPages = DEFAULT_MAX_PAGES,
  maxTotal = DEFAULT_MAX_TOTAL,
  from,
  through,
  includeRegistrations = false
} = {}) {
  const options = {
    now: typeof now === 'function' ? now : Date.now,
    timeout: boundedInteger(requestTimeoutMs, DEFAULT_TIMEOUT_MS, 1_000, 120_000),
    pageSize: boundedInteger(pageSize, DEFAULT_PAGE_SIZE, 1, 100),
    maxPages: boundedInteger(maxPages, DEFAULT_MAX_PAGES, 1, 100),
    maxTotal: boundedInteger(maxTotal, DEFAULT_MAX_TOTAL, 1, 10_000)
  };

  if (!context || !context.request || typeof context.request.get !== 'function') {
    return result('not_connected');
  }

  let token = '';
  try {
    const auth = await obtainToken(context, options);
    if (auth.kind !== 'token') {
      return result(auth.kind === 'not_connected' ? 'not_connected' : 'failure');
    }
    token = auth.token;
  } catch {
    return result('failure');
  }

  const detailOptions = { ...options, timeout: Math.min(options.timeout, DETAIL_TIMEOUT_MS) };
  const entries = [];
  const registrations = includeRegistrations ? [] : null;
  let registrationComplete = true;
  const seen = new Set();
  let total = null;
  let lastPage = 1;
  let complete = true;
  let page = 1;
  const missingTimes = [];
  const missingForms = [];
  const missingCutoffs = [];
  const nowMs = clockValue(options.now);
  const collect = row => {
    if (row && (!from || row.date >= from) && (!through || row.date <= through)) entries.push(row);
  };

  while (page <= options.maxPages) {
    let pageResult;
    try {
      pageResult = await listPage(context, token, page, options.pageSize, options);
    } catch {
      pageResult = { kind: 'failure' };
    }

    if (pageResult.kind !== 'page') {
      if (total === null) return result(pageResult.kind === 'not_connected' ? 'not_connected' : 'failure');
      complete = false;
      break;
    }

    if (total === null) {
      total = pageResult.total;
    } else if (pageResult.total !== total) {
      complete = false;
    }
    if (pageResult.total > options.maxTotal) return result('failure');
    lastPage = Math.max(lastPage, Math.ceil(pageResult.total / options.pageSize));
    if (pageResult.records.length !== Math.min(options.pageSize, Math.max(0, pageResult.total - (page - 1) * options.pageSize))) complete = false;

    for (const record of pageResult.records) {
      const id = cleanId(record?.id ?? record?.itemId);
      if (!id || seen.has(id)) { complete = false; continue; }
      seen.add(id);
      if (String(record.itemCategory) === '1' || !activeParticipation(record)) continue;
      if (registrations) {
        const evidence = confirmedRegistration(record, id);
        if (evidence) registrations.push(evidence);
        else registrationComplete = false;
      }
      const start = localTime(record.st ?? record.startTime);
      const timing = youthWorkTiming(record);
      const fallback = enrolledRow(record);
      const needsForm = !hasFormField(record) && missingForms.length < MAX_DETAIL_CHECKS;
      const submitted = String(record.workStatus) === '1';
      if (needsForm) {
        missingForms.push({ id, record, fallback });
      } else if (isWorkForm(record) && !submitted && !timing.cutoff) {
        // Unsubmitted work projects with no usable cutoff always need detail,
        // regardless of whether the request carries a date range.
        missingCutoffs.push({
          id, record, fallback,
          prioritized: timing.end != null && timing.end.epoch <= nowMs
        });
      } else if (fallback) {
        collect(fallback);
      } else if ((!start || ((!from || start.date >= from) && (!through || start.date <= through)))
        && missingTimes.length < MAX_DETAIL_CHECKS && !explicitlyEnded(record, nowMs)
        && (!start || !localTime(record.et ?? record.endTime))) missingTimes.push({ id, record, fallback });
    }

    if (page >= lastPage) break;
    if (page >= options.maxPages) {
      complete = false;
      break;
    }
    page += 1;
  }

  const rankedCutoffs = missingCutoffs
    .map((candidate, order) => ({ ...candidate, order }))
    .sort((left, right) => Number(right.prioritized) - Number(left.prioritized) || left.order - right.order);
  const selectedCutoffs = rankedCutoffs.slice(0, MAX_DETAIL_CHECKS);
  for (const candidate of rankedCutoffs.slice(MAX_DETAIL_CHECKS)) {
    if (candidate.fallback) collect(candidate.fallback);
  }
  const details = await mapLimited([...selectedCutoffs, ...missingForms, ...missingTimes], 4, async ({ id, record, fallback }) => {
    const detail = await youthQuery(context, token, 'item/scItem/queryById', { id }, detailOptions);
    if (detail.kind === 'ok' && cleanId(detail.value.id ?? detail.value.itemId) === id) {
      const row = enrolledRow(mergeWorkDetail(record, detail.value));
      if (row) return row;
    }
    return fallback ?? null;
  });
  for (const detail of details) if (detail.status === 'fulfilled') collect(detail.value);
  complete &&= seen.size === total;
  if (total === 0 && !complete) return result('failure');
  const snapshot = total === 0 ? result('empty') : result('ok', sortRows(entries), complete);
  return registrations ? { ...snapshot, registrations, registrationComplete: complete && registrationComplete && !from && !through } : snapshot;
}

function notConnectedError(error) {
  const code = typeof error?.code === 'string' ? error.code.toLowerCase() : '';
  const reason = typeof error?.reason === 'string' ? error.reason.toLowerCase() : '';
  return error?.notConnected === true
    || code === 'school_not_connected'
    || code === 'school-not-connected'
    || code === 'not_connected'
    || code === 'not-connected'
    || reason === 'not_connected'
    || reason === 'not-connected';
}

export { cleanText, cleanId, intOrNull, localTime, locationOf, registration, notConnectedError };

function numberOrNull(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && /^-?\d+(?:\.\d+)?$/.test(value.trim())) {
    const parsed = Number(value.trim());
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function intOrNull(value) {
  const num = numberOrNull(value);
  return num !== null && Number.isSafeInteger(num) ? num : null;
}

export function readEnrollment(record) {
  if (!record || typeof record !== 'object') return null;
  const explicitTeam = String(record.applyWay) === '1';
  const teamCapacity = intOrNull(record.teamNum);
  const teamApplied = intOrNull(record.applyTeamNum);
  const personCapacity = intOrNull(record.peopleNum);
  const personApplied = intOrNull(record.applyNum);
  const team = explicitTeam || (record.applyWay == null
    && ((teamCapacity ?? 0) > 0 || (teamApplied ?? 0) > 0)
    && (personCapacity ?? 0) === 0 && (personApplied ?? 0) === 0);
  const unit = team ? 'team' : 'person';
  const rawCapacity = intOrNull(team ? record.teamNum : record.peopleNum);
  const unlimited = rawCapacity === 0;
  const capacity = rawCapacity !== null && rawCapacity > 0 ? rawCapacity : null;
  const rawEnrolled = intOrNull(team ? record.applyTeamNum : record.applyNum);
  const enrolledCount = rawEnrolled !== null && rawEnrolled >= 0 ? rawEnrolled : null;
  const remainingSlots = enrolledCount !== null && capacity !== null
    ? Math.max(0, capacity - enrolledCount)
    : null;
  return { unit, enrolledCount, capacity, unlimited, remainingSlots };
}

export function formatEnrollmentRatio(enrolledCount, capacity) {
  if (enrolledCount === null) return null;
  if (capacity !== null && capacity > 0) return `${enrolledCount}/${capacity}`;
  if (capacity === 0) return `${enrolledCount}/不限`;
  return `${enrolledCount}/未知`;
}

/**
 * Describe the enrollment counts the student-visible list row reports.
 *
 * The 报名中 card in the official student page renders `applyNum/peopleNum`
 * for personal projects and `applyTeamNum/teamNum` for team projects, and no
 * count for a series parent.  These are upstream-cached values, so they are
 * presented as cached and never as live; an absent field stays absent instead
 * of becoming zero, while an explicit upstream zero is kept.
 */
export function enrollmentFromSummary(summary) {
  const unit = summary?.unit === 'team' ? 'team' : 'person';
  const team = unit === 'team';
  const rawCapacity = intOrNull(summary?.capacity);
  const unlimited = summary?.unlimited === true || rawCapacity === 0;
  const capacity = unlimited || rawCapacity === null || rawCapacity < 0 ? null : rawCapacity;
  const rawEnrolled = intOrNull(summary?.enrolledCount);
  const enrolledCount = rawEnrolled !== null && rawEnrolled >= 0 ? rawEnrolled : null;
  const rawRemaining = intOrNull(summary?.remainingSlots);
  let remainingSlots = null;
  if (enrolledCount !== null && capacity !== null) {
    remainingSlots = Math.max(0, capacity - enrolledCount);
  } else if (rawRemaining !== null && rawRemaining >= 0) {
    remainingSlots = rawRemaining;
  }
  if (capacity !== null && remainingSlots !== null && remainingSlots > capacity) remainingSlots = null;
  const enrollment = { state: 'cached', unit };
  if (summary?.isSeries === true) enrollment.series = true;
  if (unlimited) enrollment.unlimited = true;
  if (capacity !== null) enrollment.capacity = capacity;
  if (enrolledCount !== null) enrollment.enrolledCount = enrolledCount;
  if (remainingSlots !== null) enrollment.remainingSlots = remainingSlots;
  const ratio = enrolledCount === null || (!unlimited && capacity === null)
    ? null
    : formatEnrollmentRatio(enrolledCount, unlimited ? 0 : capacity);
  if (ratio !== null) enrollment.ratio = ratio;
  if (Number.isFinite(summary?.verifiedAt)) enrollment.verifiedAt = summary.verifiedAt;
  if (capacity !== null && capacity > 0 && remainingSlots === 0) enrollment.full = true;
  const counted = team ? '队数' : '人数';
  const limit = team ? '团队名额' : '人数上限';
  const source = Number.isFinite(summary?.verifiedAt) ? '活动详情' : '列表缓存';
  if (summary?.isSeries === true && enrolledCount === null && capacity === null) {
    enrollment.note = '系列项目：名额与余量以各子场次为准（列表缓存）。';
    return enrollment;
  }
  enrollment.note = unlimited
    ? `名额不限；已报名${counted}来自${source}，可能不是实时数据。`
    : enrolledCount === null && capacity === null
      ? `未提供报名${counted}或${limit}。`
      : enrolledCount === null
        ? `${limit}来自${source}；未提供报名${counted}，余量未知。`
        : capacity === null
          ? `已报名${counted}来自${source}；未提供${limit}，可能不是实时数据。`
          : `报名${counted}、${limit}与余量来自${source}，可能不是实时数据；报名时以官方校验为准。`;
  return enrollment;
}

function cancelDeadlineOf(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    return { cancelDeadline: null, cancelDeadlineEpoch: null };
  }
  for (const key of CANCEL_DEADLINE_KEYS) {
    const value = record[key];
    if (typeof value === 'string' && value.trim()) {
      const parsed = localTime(value);
      return { cancelDeadline: cleanText(value, 32) || null, cancelDeadlineEpoch: parsed?.epoch ?? null };
    }
    if (typeof value === 'number' && Number.isFinite(value)) {
      const epoch = value < 10_000_000_000 ? value * 1000 : value;
      const date = new Date(epoch);
      if (date.getUTCFullYear() < 2000 || date.getUTCFullYear() > 2100) continue;
      return { cancelDeadline: date.toISOString(), cancelDeadlineEpoch: epoch };
    }
  }
  return { cancelDeadline: null, cancelDeadlineEpoch: null };
}

export function deriveCancelPolicy(record, {
  enrolledRow = null, enrolledRowSource = null, now = undefined
} = {}) {
  if (!record || typeof record !== 'object') {
    return { cancelAllowed: false, cancelRuleNote: '活动信息不完整，暂无法确定是否可取消报名' };
  }
  if (String(record.examineStatus) === '-3') {
    return { cancelAllowed: false, cancelRuleNote: '该项目已终止，不可取消报名' };
  }
  if (Number(record.signInfo) === 1) {
    return { cancelAllowed: false, cancelRuleNote: '该项目设置为不可取消报名' };
  }
  const rowDeadline = enrolledRow && enrolledRowSource !== 'detail'
    ? cancelDeadlineOf(enrolledRow) : { cancelDeadline: null, cancelDeadlineEpoch: null };
  const deadline = rowDeadline.cancelDeadlineEpoch !== null ? rowDeadline : cancelDeadlineOf(record);
  const deadlineLabel = deadline.cancelDeadline ? `（截止 ${deadline.cancelDeadline}）` : '';
  if (now !== undefined && deadline.cancelDeadlineEpoch !== null && now >= deadline.cancelDeadlineEpoch) {
    return { cancelAllowed: false, cancelRuleNote: `已过取消截止时间${deadlineLabel}，不可取消报名` };
  }
  // Only the personal enrolled-list row carries the enrollment's cancelSign.
  // A detail row passed with a detail source must never block cancellation.
  if (enrolledRow && enrolledRowSource !== 'detail' && String(enrolledRow.cancelSign) === '0') {
    return {
      cancelAllowed: false,
      cancelRuleNote: deadline.cancelDeadline
        ? `当前不可取消报名${deadlineLabel}`
        : '当前不可取消报名（可能已过可取消时间）'
    };
  }
  return { cancelAllowed: true, cancelRuleNote: '可取消报名' };
}

function deriveCheckInInfo(record) {
  const isOnline = String(record?.form) === '1';
  const signInRequired = record?.signInType !== undefined && record?.signInType !== null
    ? !isOnline && Number(record.signInType) === 0
    : null;
  const signOutRequired = record?.signOutType !== undefined && record?.signOutType !== null
    ? !isOnline && Number(record.signOutType) === 0
    : null;
  const checkInNote = isOnline
    ? '该项目为线上参与/提交形式；请注意官方提示“线上参加项目不能获取第二课堂学时”，具体以活动说明为准。'
    : (signInRequired || signOutRequired)
      ? `需要现场${signInRequired && signOutRequired ? '签到与签退' : signInRequired ? '签到' : '签退'}；请本人前往活动现场并在青春科大官方「已参与项目」页面完成。`
      : '请按活动说明参加并在青春科大官方页面核对考勤与学时状态。';
  return {
    participationMode: isOnline ? 'online' : String(record?.form) === '0' ? 'offline' : null,
    signInRequired,
    signOutRequired,
    checkInNote
  };
}

function mapActivitySummary(record, ownParticipation = false, trustedCounts = false, nowMs = undefined) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return null;
  const id = cleanId(record.id ?? record.itemId);
  const title = cleanText(record.itemName ?? record.title, 200);
  if (!id || !title) return null;
  const holdStart = cleanText(record.st ?? record.startTime, 32) || null;
  const holdEnd = cleanText(record.et ?? record.endTime, 32) || null;
  const isSeries = String(record.itemCategory) === '1';
  const quota = readEnrollment(record);
  const rawCapacity = quota.unlimited ? 0 : quota.capacity;
  const deadline = cancelDeadlineOf(record);
  const activityPolicy = deriveCancelPolicy(record, { now: nowMs });
  const ownPolicy = ownParticipation
    ? deriveCancelPolicy(record, { enrolledRow: record, enrolledRowSource: 'enrolled-list', now: nowMs })
    : null;
  return {
    id,
    title,
    module: cleanText(record.moduleName ?? record.module_dictText, 80) || null,
    organizer: cleanText(record.businessDeptName ?? record.bussinessDeptName ?? record.businessDeptId_dictText, 120) || null,
    statusText: cleanText(record.itemStatus_dictText ?? record.applyStatus_dictText, 40) || null,
    applyStart: cleanText(record.applySt, 32) || null,
    applyEnd: cleanText(record.applyEt, 32) || null,
    holdStart,
    holdEnd,
    ...(holdStart ? {} : { holdTimeNote: '列表未含举办时间，查看详情可获取具体时间与地点。' }),
    location: locationOf(record) || null,
    hours: numberOrNull(record.validHour ?? record.serviceHour),
    unit: quota.unit,
    capacity: quota.capacity,
    unlimited: quota.unlimited,
    enrolledCount: quota.enrolledCount,
    enrollmentRatio: formatEnrollmentRatio(quota.enrolledCount, rawCapacity),
    remainingSlots: quota.remainingSlots,
    countsSource: trustedCounts ? 'detail' : 'list',
    registered: ownParticipation ? activeParticipation(record) : registration(record),
    isSeries,
    marathon: Number(record.marathon) === 1,
    needSignInfo: isSetFlag(record.needSignInfo),
    imageUrl: activityImageUrl(record.pic),
    cancelSign: record.cancelSign === undefined || record.cancelSign === null ? null : String(record.cancelSign),
    cancelDeadline: deadline.cancelDeadline,
    cancelDeadlineEpoch: deadline.cancelDeadlineEpoch,
    activityAllowsCancel: activityPolicy.cancelAllowed,
    ...(ownPolicy ? {
      cancelAllowed: ownPolicy.cancelAllowed,
      userCanCancel: ownPolicy.cancelAllowed,
      cancelRuleNote: ownPolicy.cancelRuleNote
    } : {})
  };
}

const ACTIVITY_ENDPOINTS = Object.freeze({
  enrolling: 'mobile/item/enrolmentList',
  ended: 'mobile/item/endList',
  enrolled: 'item/scParticipateItem/list'
});

const MODULE_LABELS = Object.freeze({
  d: '德',
  z: '智',
  t: '体',
  m: '美',
  l: '劳'
});

export async function listYouthActivities({
  context,
  now = Date.now,
  requestTimeoutMs = DEFAULT_TIMEOUT_MS,
  mode = 'enrolling',
  keyword = '',
  page = 1,
  pageSize = 20
} = {}) {
  const normalizedMode = typeof mode === 'string' && Object.hasOwn(ACTIVITY_ENDPOINTS, mode) ? mode : null;
  if (!normalizedMode) {
    return { state: 'invalid', message: 'mode 必须是 enrolling、ended 或 enrolled。', items: [], untrustedContent: true };
  }
  const kw = cleanText(keyword, 100);
  const pageNo = boundedInteger(page, 1, 1, 50);
  const size = boundedInteger(pageSize, 20, 1, 50);
  const opts = { now, timeout: boundedInteger(requestTimeoutMs, DEFAULT_TIMEOUT_MS, 1_000, 120_000) };

  const session = await obtainYouthSession(context, opts);
  return listActivityPage(context, session, normalizedMode, kw, pageNo, size, opts);
}

async function listActivityPage(context, session, normalizedMode, kw, pageNo, size, opts) {
  if (session.kind !== 'token') return listFailure(normalizedMode, session);

  const payload = {
    pageNo,
    pageSize: size,
    ...(normalizedMode === 'enrolled' ? { queryCatelog: 0 } : {}),
    ...(kw ? { itemName: kw } : {})
  };
  const res = await youthQuery(context, session.token, ACTIVITY_ENDPOINTS[normalizedMode], payload, opts);
  if (res.kind !== 'ok') return listFailure(normalizedMode, res);
  const records = Array.isArray(res.value.records) ? res.value.records : null;
  const total = intOrNull(res.value.total);
  if (!records || records.length > MAX_RESPONSE_ROWS) return listFailure(normalizedMode, { reason: 'parse' });
  const ownParticipation = normalizedMode === 'enrolled';
  const nowMs = clockValue(opts.now);
  const items = records.map(record => mapActivitySummary(record, ownParticipation, false, nowMs)).filter(Boolean).slice(0, size);
  return {
    state: items.length > 0 ? 'ok' : 'empty',
    mode: normalizedMode,
    page: pageNo,
    pageSize: size,
    total: total ?? items.length,
    items,
    note: 'applyStart/applyEnd 为报名起止时间；举办时间缺失时请看详情。公开列表的 enrolledCount / remainingSlots 为上游缓存（接口返回 0 也如实展示），余量以详情或报名草稿的实时校验为准。',
    untrustedContent: true
  };
}

async function readOptionImages(context, token, itemId, opts) {
  const res = await youthQuery(context, token, 'item/scItemRegistration/getOptions', { itemId }, opts);
  if (res.kind !== 'ok' || !Array.isArray(res.value) || res.value.length > 6) return [];
  const images = [];
  const seen = new Set();
  for (const entry of res.value) {
    if (!entry || typeof entry !== 'object' || entry.value !== 'picUrls' || typeof entry.text !== 'string') continue;
    for (const part of entry.text.split(',')) {
      const url = activityImageUrl(part.trim());
      if (!url || seen.has(url) || images.length >= 10) continue;
      seen.add(url);
      images.push(url);
    }
  }
  return images;
}

export async function getYouthActivityDetail({
  context,
  now = Date.now,
  requestTimeoutMs = DEFAULT_TIMEOUT_MS,
  itemId
} = {}) {
  const id = cleanId(itemId);
  if (!id) {
    return { state: 'invalid', message: '请提供有效的二课活动 ID。', untrustedContent: true };
  }
  const opts = { now, timeout: boundedInteger(requestTimeoutMs, DEFAULT_TIMEOUT_MS, 1_000, 120_000) };
  const session = await obtainYouthSession(context, opts);
  if (session.kind !== 'token') {
    const isNotConn = session.kind === 'not_connected';
    return {
      state: isNotConn ? 'not_connected' : 'failure',
      itemId: id,
      message: isNotConn ? '该功能需要登录学校账号，请在左侧「校园」页右上角登录后再试。' : '暂时无法读取活动详情，请稍后重试。',
      ...(isNotConn ? {} : { fault: makeFault('upstream', 'youth_detail_session_failed') }),
      untrustedContent: true
    };
  }
  const res = await youthQuery(context, session.token, 'item/scItem/queryById', { id }, opts);
  if (res.kind !== 'ok') {
    const isNotConn = res.kind === 'not_connected';
    return {
      state: isNotConn ? 'not_connected' : 'failure',
      itemId: id,
      message: isNotConn ? '该功能需要登录学校账号，请在左侧「校园」页右上角登录后再试。' : '暂时无法读取活动详情，请稍后重试。',
      ...(isNotConn ? {} : { fault: makeFault('upstream', 'youth_detail_failed') }),
      untrustedContent: true
    };
  }
  const raw = res.value;
  const nowMs = clockValue(opts.now);
  const base = mapActivitySummary({ ...raw, id: raw.id ?? id }, false, true, nowMs);
  if (!base) {
    return {
      state: 'failure',
      itemId: id,
      message: '暂时无法读取活动详情，请稍后重试。',
      fault: makeFault('parse', 'youth_detail_invalid'),
      untrustedContent: true
    };
  }
  let children = [];
  if (base.isSeries) {
    const childRes = await youthQuery(
      context,
      session.token,
      'item/scItem/selectSignChirdItem',
      { id },
      { ...opts, allowArray: true }
    );
    if (childRes.kind === 'ok' && Array.isArray(childRes.value)) {
      children = childRes.value.map(record => mapActivitySummary(record, false, true, nowMs)).filter(Boolean).slice(0, 50);
    }
  }
  const activityPolicy = deriveCancelPolicy(raw, { now: nowMs });
  const activityAllowsCancel = activityPolicy.cancelAllowed;
  const activityDeadline = cancelDeadlineOf(raw);
  let cancelDeadline = activityDeadline;
  let userCanCancel = activityAllowsCancel ? null : false;
  let cancelPolicy = { cancelAllowed: false, cancelRuleNote: activityPolicy.cancelRuleNote };
  if (activityAllowsCancel) {
    const reg = registration(raw);
    if (reg === false) {
      userCanCancel = false;
      cancelPolicy = { cancelAllowed: false, cancelRuleNote: '活动规则允许取消报名，但本人未报名该活动。' };
    } else {
      let lookupFailed = false;
      let enrolledRow = null;
      const own = await findYouthEnrollmentRow(context, session.token, id, cleanText(raw.itemName ?? raw.title, 100), opts);
      if (own.kind === 'ok') {
        if (own.record && activeParticipation(own.record) && registration(own.record) !== false) enrolledRow = own.record;
        else lookupFailed = true;
      } else lookupFailed = true;
      if (enrolledRow) {
        const rowDeadline = cancelDeadlineOf(enrolledRow);
        if (rowDeadline.cancelDeadlineEpoch !== null) cancelDeadline = rowDeadline;
        cancelPolicy = deriveCancelPolicy(raw, { enrolledRow, enrolledRowSource: 'enrolled-list', now: nowMs });
        userCanCancel = cancelPolicy.cancelAllowed;
      } else if (lookupFailed) {
        cancelPolicy = {
          cancelAllowed: false,
          cancelRuleNote: '暂时无法核实本人报名记录，尚未确认是否可取消；请以青春科大官网为准。'
        };
      }
    }
  }
  const checkIn = deriveCheckInInfo(raw);
  const description = activityDescription(raw);
  const guideImages = isSetFlag(raw.needSignInfo) ? await readOptionImages(context, session.token, id, opts) : [];
  const coverImage = activityImageUrl(raw.pic);
  const mergedImages = [];
  const seenImages = new Set();
  for (const url of [coverImage, ...description.images, ...guideImages]) {
    if (!url || seenImages.has(url)) continue;
    seenImages.add(url);
    mergedImages.push(url);
  }
  return {
    state: 'ok',
    ...base,
    summary: description.summary,
    ...(description.summaryTruncated ? { summaryTruncated: true } : {}),
    imageUrl: mergedImages[0] ?? null,
    images: mergedImages,
    attachments: description.attachments,
    ...cancelPolicy,
    activityAllowsCancel,
    userCanCancel,
    cancelDeadline: cancelDeadline.cancelDeadline,
    cancelDeadlineEpoch: cancelDeadline.cancelDeadlineEpoch,
    ...checkIn,
    activityForm: cleanText(raw.formName, 80) || null,
    activityLevel: cleanText(raw.itemLevelName, 80) || null,
    tags: cleanText(raw.lableNames, 300) || null,
    sponsor: cleanText(raw.sponsorNames, 200) || null,
    externalSponsor: cleanText(raw.ewSponsor, 200) || null,
    coOrganizer: cleanText(raw.organizerNames, 200) || null,
    registrationAudience: ({ '0': '全校师生', '1': '指定范围', '2': '组织方内部' })[String(raw.applyRange)] ?? null,
    ...(base.isSeries ? { children } : {}),
    untrustedContent: true
  };
}

export async function readYouthCredits({
  context,
  now = Date.now,
  requestTimeoutMs = DEFAULT_TIMEOUT_MS,
  page = 1,
  pageSize = 20
} = {}) {
  const pageNo = boundedInteger(page, 1, 1, 50);
  const size = boundedInteger(pageSize, 20, 1, 50);
  const opts = { now, timeout: boundedInteger(requestTimeoutMs, DEFAULT_TIMEOUT_MS, 1_000, 120_000) };
  const session = await obtainYouthSession(context, opts);
  if (session.kind !== 'token') {
    const isNotConn = session.kind === 'not_connected';
    return {
      state: isNotConn ? 'not_connected' : 'failure',
      message: isNotConn ? '该功能需要登录学校账号，请在左侧「校园」页右上角登录后再试。' : '暂时无法读取二课学时记录，请稍后重试。',
      ...(isNotConn ? {} : { fault: makeFault('upstream', 'youth_credits_session_failed') }),
      untrustedContent: true
    };
  }

  let userId = session.userId;
  if (!userId) {
    const infoRes = await youthQuery(context, session.token, 'paramdesign/scMyInfo/info', {}, opts);
    if (infoRes.kind === 'not_connected') {
      return { state: 'not_connected', message: '该功能需要登录学校账号，请在左侧「校园」页右上角登录后再试。', untrustedContent: true };
    }
    if (infoRes.kind === 'ok') {
      userId = cleanId(infoRes.value.id ?? infoRes.value.userId ?? '');
    }
  }
  if (!userId) {
    return {
      state: 'failure',
      message: '无法确定当前账号的二课用户标识。',
      fault: makeFault('upstream', 'youth_user_missing'),
      untrustedContent: true
    };
  }

  const summaryRes = await youthQuery(
    context,
    session.token,
    'score/scScoreReport/getModuleScoreAndHours',
    { userId },
    opts
  );
  if (summaryRes.kind !== 'ok') {
    const isNotConn = summaryRes.kind === 'not_connected';
    return {
      state: isNotConn ? 'not_connected' : 'failure',
      message: isNotConn ? '该功能需要登录学校账号，请在左侧「校园」页右上角登录后再试。' : '暂时无法读取二课学时记录，请稍后重试。',
      ...(isNotConn ? {} : { fault: makeFault('upstream', 'youth_credits_failed') }),
      untrustedContent: true
    };
  }

  const moduleHours = {};
  for (const [k, label] of Object.entries(MODULE_LABELS)) {
    const val = numberOrNull(summaryRes.value.hours?.[k] ?? summaryRes.value.hours?.[label]);
    if (val !== null) moduleHours[label] = val;
  }
  const moduleScores = {};
  for (const [k, label] of Object.entries(MODULE_LABELS)) {
    const val = numberOrNull(summaryRes.value.score?.[k] ?? summaryRes.value.score?.[label]);
    if (val !== null) moduleScores[label] = val;
  }
  const moduleActivities = {};
  for (const [k, label] of Object.entries(MODULE_LABELS)) {
    const val = intOrNull(summaryRes.value.activity?.[k] ?? summaryRes.value.activity?.[label]);
    if (val !== null) moduleActivities[label] = val;
  }

  const hoursRes = await youthQuery(
    context,
    session.token,
    'score/scScoreReport/userScoreHours',
    { userId },
    { ...opts, allowArray: true }
  );
  const creditItems = [];
  if (hoursRes.kind === 'ok' && Array.isArray(hoursRes.value) && hoursRes.value[0]?.itemMap) {
    const itemMap = hoursRes.value[0].itemMap;
    for (const [k, label] of Object.entries(MODULE_LABELS)) {
      const list = Array.isArray(itemMap[k]) ? itemMap[k] : [];
      for (const entry of list) {
        const itemName = cleanText(entry?.itemName, 200);
        const hours = numberOrNull(entry?.hours);
        if (itemName) creditItems.push({ module: label, itemName, hours });
      }
    }
  }

  const attendanceRes = await youthQuery(
    context,
    session.token,
    'scVolunteerService/scVolunteerService/list',
    { pageNo, pageSize: size, userId },
    opts
  );
  const statusDict = { '0': '待处理', '1': '已转化', '2': '入学前' };
  let attendance = [];
  let attendanceState = 'unavailable';
  let attendanceTotal = 0;
  let attendanceNote = null;
  if (attendanceRes.kind === 'ok' && Array.isArray(attendanceRes.value.records)) {
    const rawTotal = intOrNull(attendanceRes.value.total) ?? attendanceRes.value.records.length;
    if (rawTotal > 1000) {
      attendanceState = 'unavailable';
      attendanceTotal = 0;
      attendance = [];
      attendanceNote = '志愿签到接口返回全站记录，已忽略非本人数据。';
    } else {
      attendanceTotal = rawTotal;
      attendance = attendanceRes.value.records.slice(0, size).map((rec) => {
        const itemName = cleanText(rec?.itemName, 200);
        if (!itemName) return null;
        const dt = rec?.dataType == null ? '' : String(rec.dataType);
        return {
          id: cleanId(rec?.id) || null,
          itemName,
          signInTime: cleanText(rec?.signInTime, 32) || null,
          signOutTime: cleanText(rec?.signOutTime, 32) || null,
          createTime: cleanText(rec?.createTime, 32) || null,
          conversionStatus: statusDict[dt] ?? (cleanText(dt, 20) || null)
        };
      }).filter(Boolean);
      attendanceState = attendance.length > 0 ? 'ok' : 'empty';
    }
  }

  const totalHours = Math.round(Object.values(moduleHours).reduce((sum, val) => sum + val, 0) * 100) / 100;
  const averageRating = numberOrNull(summaryRes.value.sumScore);
  return {
    state: 'ok',
    totalHours,
    averageRatingOutOf5: averageRating,
    sumScore: averageRating,
    ratingNote: 'sumScore / averageRatingOutOf5 为五育星级评分均值（满分 5 分），总学时见 totalHours，各模块学时与评分见 moduleHours / moduleScores。',
    moduleHours,
    moduleScores,
    ...(Object.keys(moduleActivities).length > 0 ? { moduleActivities } : {}),
    creditItems: creditItems.slice(0, 100),
    creditItemsTruncated: creditItems.length > 100,
    attendanceState,
    attendancePage: pageNo,
    attendancePageSize: size,
    attendanceTotal,
    attendanceRecords: attendance,
    ...(attendanceNote ? { attendanceNote } : {}),
    officialPortalUrl: YOUTH_ENROLLED_URL,
    untrustedContent: true
  };
}

/**
 * Bind the reader to the school module's authenticated browser context.
 *
 * Prefer `withSchoolContext`: the school module runs the callback only after
 * a verified live school sign-in and owns the context's lifetime, so the read
 * happens inside that scope.  This reader opens no pages, and a future reader
 * that does must close them before the callback resolves.  An accessor that
 * reports `SCHOOL_NOT_CONNECTED` (or another not-connected code) maps to
 * `not_connected`; any other accessor error maps to `failure`.
 *
 * `acquireContext` remains available for callers that already have a stable,
 * authenticated context they keep open themselves.
 */
export function createYouth({ withSchoolContext, acquireContext, ...options } = {}) {
  if (typeof withSchoolContext !== 'function' && typeof acquireContext !== 'function') {
    throw new TypeError('withSchoolContext or acquireContext must be a function');
  }

  async function runScoped(fn, fallback) {
    if (typeof withSchoolContext === 'function') {
      let captured = null;
      try {
        const returned = await withSchoolContext(async (context) => {
          captured = context ? await fn(context) : fallback('not_connected');
          return captured;
        });
        if (returned && typeof returned === 'object' && typeof returned.state === 'string') return returned;
        if (captured && typeof captured === 'object' && typeof captured.state === 'string') return captured;
        return fallback('failure');
      } catch (error) {
        return fallback(notConnectedError(error) ? 'not_connected' : 'failure', error);
      }
    }
    let context;
    try {
      context = await acquireContext();
    } catch (error) {
      return fallback(notConnectedError(error) ? 'not_connected' : 'failure', error);
    }
    if (!context) return fallback('not_connected');
    return fn(context);
  }

  async function enrichEnrolling(context, token, items, opts) {
    const clock = typeof options.now === 'function' ? options.now : Date.now;
    const targetIds = new Set();
    const targets = [];
    for (const item of items) {
      if (item.isSeries || (Number.isSafeInteger(item.enrolledCount) && item.enrolledCount > 0)) continue;
      if (targetIds.has(item.id)) continue;
      targetIds.add(item.id);
      targets.push(item);
    }
    if (targets.length === 0) return items;
    const detailOpts = { ...opts, timeout: Math.min(opts.timeout ?? DEFAULT_TIMEOUT_MS, DETAIL_TIMEOUT_MS) };
    const updates = new Map();
    await mapLimited(targets, 4, async (item) => {
      const res = await youthQuery(context, token, 'item/scItem/queryById', { id: item.id }, detailOpts);
      if (res.kind !== 'ok' || cleanId(res.value?.id ?? res.value?.itemId) !== item.id) return;
      const quota = readEnrollment(res.value);
      if (item.unit === 'team' && quota.unit !== 'team') return;
      if (quota.enrolledCount === null) return;
      updates.set(item.id, {
        ...item,
        unit: quota.unit,
        capacity: quota.capacity,
        unlimited: quota.unlimited,
        enrolledCount: quota.enrolledCount,
        remainingSlots: quota.remainingSlots,
        enrollmentRatio: formatEnrollmentRatio(quota.enrolledCount, quota.unlimited ? 0 : quota.capacity),
        verifiedAt: clock()
      });
    });
    return items.map(item => updates.get(item.id) ?? item);
  }

  async function enrollmentPages(context) {
    const opts = { now: options.now ?? Date.now, timeout: options.requestTimeoutMs ?? DEFAULT_TIMEOUT_MS };
    const session = await obtainYouthSession(context, opts);
    const size = 50;
    const read = page => listActivityPage(context, session, 'enrolling', '', page, size, opts);
    const first = await read(1);
    if (first.state !== 'ok') return first;
    let merged = first;
    if (first.total > size) {
      const pages = Array.from({ length: Math.min(50, Math.ceil(first.total / size)) - 1 }, (_, i) => i + 2);
      const results = await mapLimited(pages, 4, read);
      if (results.some(r => r.status !== 'fulfilled' || !['ok', 'empty'].includes(r.value.state))) return result('failure');
      merged = { ...first, items: first.items.concat(...results.map(r => r.value.items)) };
    }
    if (session.kind !== 'token') return merged;
    return { ...merged, items: await enrichEnrolling(context, session.token, merged.items, opts) };
  }

  return Object.freeze({
    read({ from, through, includeRegistrations = false } = {}) {
      return runScoped(
        (context) => readEnrolled({ context, ...options, from, through, includeRegistrations }),
        (state) => result(state)
      );
    },
    enrollingFeed() {
      return runScoped(enrollmentPages, state => result(state));
    },
    listActivities(args = {}) {
      return runScoped(
        (context) => listYouthActivities({ context, ...options, ...args }),
        (kind, error) => listFailure(args.mode ?? 'enrolling', { kind, reason: timedOut(error) ? 'timeout' : 'upstream' })
      );
    },
    getActivityDetail(args = {}) {
      return runScoped(
        (context) => getYouthActivityDetail({ context, ...options, ...args }),
        (state) => ({
          state,
          message: state === 'not_connected'
            ? '该功能需要登录学校账号，请在左侧「校园」页右上角登录后再试。'
            : '暂时无法读取活动详情，请稍后重试。',
          untrustedContent: true
        })
      );
    },
    readCredits(args = {}) {
      return runScoped(
        (context) => readYouthCredits({ context, ...options, ...args }),
        (state) => ({
          state,
          message: state === 'not_connected'
            ? '该功能需要登录学校账号，请在左侧「校园」页右上角登录后再试。'
            : '暂时无法读取二课学时记录，请稍后重试。',
          untrustedContent: true
        })
      );
    }
  });
}
