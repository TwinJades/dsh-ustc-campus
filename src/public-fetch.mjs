/**
 * Shared helpers for the public USTC sources (news, LUG events, study
 * materials).  They are deliberately small and dependency free.
 *
 * The helpers only ever talk to callers' explicitly supplied URLs.  Neither
 * module accepts a URL from a user query, so there is no generic proxy here.
 */

export const DEFAULT_TIMEOUT_MS = 15_000;
export const DEFAULT_MAX_BYTES = 3 * 1024 * 1024;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const ALLOWED_TYPES = [
  'text/html',
  'application/xhtml+xml',
  'application/json',
  'text/plain',
  'application/xml',
  'text/xml'
];

export class PublicFetchError extends Error {
  constructor(message, { code = 'FETCH_FAILED', status = null, url = null, cause = null } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'PublicFetchError';
    this.code = code;
    this.status = status;
    this.url = url;
  }
}

/**
 * Turn a value into an absolute http(s) URL, or null.  Rejects credentials,
 * non-web schemes (javascript:, data:, file:), control characters and values
 * that cannot be parsed.  `base` is resolved from the known source root, never
 * from user input.
 */
export function safeHttpUrl(raw, base) {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (!value) return null;
  if (/[\u0000-\u001f\u007f]/.test(value)) return null;
  if (/^(?:javascript|data|vbscript|file|blob):/i.test(value)) return null;

  let url;
  try {
    url = base ? new URL(value, base) : new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;
  return url.href;
}

/**
 * Plain-text sanitisation for titles/locations/messages.  Markup is removed
 * rather than escaped so that a hostile source cannot smuggle a tag into a
 * view that renders titles as HTML.
 */
export function sanitizeText(raw, maxLength = 500) {
  if (typeof raw !== 'string') return '';
  let text = raw
    .replace(/<[^>]*>/g, ' ')
    .replace(/[<>]/g, ' ')
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
    .replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (maxLength > 0 && text.length > maxLength) {
    text = text.slice(0, maxLength);
    // Do not leave a lone high surrogate behind.
    const last = text.charCodeAt(text.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) text = text.slice(0, -1);
    text = text.trim();
  }
  return text;
}

/**
 * Epoch milliseconds for an Asia/Shanghai wall-clock time.  The fixed +08:00
 * offset is correct for the whole period covered by these sources; mainland
 * China has no daylight saving time.
 */
export function shanghaiEpoch(year, month, day, hour = 0, minute = 0, second = 0) {
  const y = Number(year);
  const mo = Number(month);
  const d = Number(day);
  const h = Number(hour);
  const mi = Number(minute);
  const s = Number(second);
  if (![y, mo, d, h, mi, s].every(Number.isInteger)) return null;
  if (y < 1970 || y > 2100 || mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  if (h < 0 || h > 23 || mi < 0 || mi > 59 || s < 0 || s > 59) return null;

  const epoch = Date.UTC(y, mo - 1, d, h, mi, s) - 8 * 60 * 60 * 1000;
  // Guard against Date.UTC normalising 2026-02-31 into March.
  const check = new Date(epoch + 8 * 60 * 60 * 1000);
  if (
    check.getUTCFullYear() !== y ||
    check.getUTCMonth() + 1 !== mo ||
    check.getUTCDate() !== d
  ) {
    return null;
  }
  return epoch;
}

/** True for errors that mean "the network/upstream was unavailable". */
export function isNetworkFailure(error) {
  if (!error) return false;
  const code = String(error.code ?? '');
  if (
    [
      'ENOTFOUND',
      'ECONNREFUSED',
      'ECONNRESET',
      'EAI_AGAIN',
      'ETIMEDOUT',
      'UND_ERR_CONNECT_TIMEOUT',
      'UND_ERR_HEADERS_TIMEOUT',
      'UND_ERR_BODY_TIMEOUT',
      'ABORT_ERR',
      'NETWORK'
    ].includes(code)
  ) {
    return true;
  }
  const message = String(error.message ?? error);
  return /offline|network|fetch failed|failed to fetch|ENOTFOUND|ECONN|EAI_AGAIN|socket|timed? ?out|abort|离线|网络|超时/i.test(
    message
  );
}

/** Human-readable, bounded error text safe to place in UI metadata. */
export function errorText(error, fallback = '未知错误') {
  const text = sanitizeText(String(error?.message ?? error ?? ''), 240);
  return text || fallback;
}

function hostAllowed(host, allowHosts) {
  if (!allowHosts || allowHosts.length === 0) return true;
  const lower = host.toLowerCase();
  return allowHosts.some((allowed) => {
    const value = String(allowed).toLowerCase();
    return lower === value || lower.endsWith(`.${value}`);
  });
}

function combineSignals(timeoutSignal, external) {
  if (!external) return timeoutSignal;
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.any === 'function') {
    return AbortSignal.any([timeoutSignal, external]);
  }
  // Very old runtimes: keep the external signal only.
  return external;
}

async function readBody(response, maxBytes) {
  if (response == null) throw new PublicFetchError('上游没有返回内容', { code: 'EMPTY_RESPONSE' });

  const body = response.body;
  if (body && typeof body.getReader === 'function') {
    const reader = body.getReader();
    const chunks = [];
    let total = 0;
    try {
      for (;;) {
        const step = await reader.read();
        if (step.done) break;
        const value = step.value;
        if (value == null) continue;
        const chunk = Buffer.isBuffer(value)
          ? value
          : typeof value === 'string'
            ? Buffer.from(value, 'utf8')
            : Buffer.from(value);
        total += chunk.length;
        if (total > maxBytes) {
          try {
            await reader.cancel();
          } catch {
            /* ignore */
          }
          throw new PublicFetchError('上游内容超过大小限制', { code: 'TOO_LARGE' });
        }
        chunks.push(chunk);
      }
    } finally {
      try {
        reader.releaseLock?.();
      } catch {
        /* ignore */
      }
    }
    return Buffer.concat(chunks, total).toString('utf8').replace(/^\uFEFF/, '');
  }

  let bytes;
  if (typeof response.arrayBuffer === 'function') {
    const buffer = await response.arrayBuffer();
    bytes = Buffer.from(buffer);
  } else if (typeof response.text === 'function') {
    const text = await response.text();
    bytes = Buffer.from(String(text), 'utf8');
  } else {
    throw new PublicFetchError('上游响应无法读取', { code: 'BAD_RESPONSE' });
  }

  if (bytes.length > maxBytes) {
    throw new PublicFetchError('上游内容超过大小限制', { code: 'TOO_LARGE' });
  }
  return bytes.toString('utf8').replace(/^\uFEFF/, '');
}

/**
 * Fetch a small text/HTML/JSON document with:
 *  - an explicit host allow-list,
 *  - manual redirect following that re-checks every hop,
 *  - a timeout and a byte cap,
 *  - a content-type check that tolerates fixtures without headers.
 *
 * `fetchImpl` is injected in tests; production uses the host's fetch.
 */
export async function fetchText(url, options = {}) {
  const {
    fetch: fetchImpl = globalThis.fetch,
    allowHosts = null,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxBytes = DEFAULT_MAX_BYTES,
    headers = {},
    signal: externalSignal = null
  } = options;

  if (typeof fetchImpl !== 'function') {
    throw new PublicFetchError('当前运行环境没有可用的 fetch', { code: 'NO_FETCH' });
  }

  let current = safeHttpUrl(url);
  if (!current) {
    throw new PublicFetchError('地址不安全或无效', { code: 'BAD_URL', url: String(url) });
  }

  const timeoutSignal =
    typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(timeoutMs)
      : null;
  const signal = timeoutSignal ? combineSignals(timeoutSignal, externalSignal) : externalSignal;

  for (let hop = 0; hop <= 3; hop += 1) {
    const parsed = new URL(current);
    if (!hostAllowed(parsed.hostname, allowHosts)) {
      throw new PublicFetchError('地址不在允许的来源范围内', {
        code: 'HOST_NOT_ALLOWED',
        url: current
      });
    }

    let response;
    try {
      response = await fetchImpl(current, {
        redirect: 'manual',
        signal,
        headers: {
          'user-agent': 'dsh-ustc-campus/0.1 (+public metadata reader)',
          accept: 'text/html,application/json;q=0.9,text/plain;q=0.8',
          ...headers
        }
      });
    } catch (error) {
      if (error?.name === 'AbortError' || error?.name === 'TimeoutError') {
        throw new PublicFetchError('上游请求超时', {
          code: 'TIMEOUT',
          url: current,
          cause: error
        });
      }
      if (error instanceof PublicFetchError) throw error;
      throw new PublicFetchError(`上游请求失败：${errorText(error)}`, {
        code: 'NETWORK',
        url: current,
        cause: error
      });
    }

    if (response == null) {
      throw new PublicFetchError('上游没有响应', { code: 'EMPTY_RESPONSE', url: current });
    }
    if (response.type === 'opaqueredirect') {
      throw new PublicFetchError('无法检查上游重定向目标', {
        code: 'BAD_REDIRECT',
        url: current
      });
    }
    if (typeof response.url === 'string' && response.url) {
      const finalUrl = safeHttpUrl(response.url);
      if (finalUrl && !hostAllowed(new URL(finalUrl).hostname, allowHosts)) {
        throw new PublicFetchError('上游最终响应来自其他站点', {
          code: 'BAD_REDIRECT',
          url: finalUrl
        });
      }
    }

    const status = Number(response.status ?? 200);
    const location = response.headers?.get?.('location') ?? null;
    if (REDIRECT_STATUSES.has(status)) {
      if (!location) {
        throw new PublicFetchError('上游重定向缺少目标', {
          code: 'BAD_REDIRECT',
          url: current
        });
      }
      if (hop === 3) {
        throw new PublicFetchError('上游重定向次数过多', { code: 'TOO_MANY_REDIRECTS', url: current });
      }
      const next = safeHttpUrl(location, current);
      if (!next) {
        throw new PublicFetchError('上游重定向到了不安全的地址', { code: 'BAD_REDIRECT', url: current });
      }
      const nextUrl = new URL(next);
      if (!hostAllowed(nextUrl.hostname, allowHosts)) {
        throw new PublicFetchError('上游重定向到了其他站点', { code: 'BAD_REDIRECT', url: next });
      }
      // Release the redirect response body if the implementation exposes one.
      try {
        await response.body?.cancel?.();
      } catch {
        /* ignore */
      }
      current = next;
      continue;
    }

    if (response.ok === false || status >= 400) {
      throw new PublicFetchError(`上游返回 HTTP ${status}`, {
        code: 'HTTP_ERROR',
        status,
        url: current
      });
    }

    const contentType = String(response.headers?.get?.('content-type') ?? '')
      .split(';')[0]
      .trim()
      .toLowerCase();
    if (contentType && !ALLOWED_TYPES.includes(contentType)) {
      throw new PublicFetchError(`上游返回了不支持的内容类型：${contentType}`, {
        code: 'BAD_CONTENT_TYPE',
        url: current
      });
    }

    const declaredLength = Number(response.headers?.get?.('content-length'));
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      throw new PublicFetchError('上游内容超过大小限制', {
        code: 'TOO_LARGE',
        url: current
      });
    }

    return await readBody(response, maxBytes);
  }

  throw new PublicFetchError('上游重定向次数过多', { code: 'TOO_MANY_REDIRECTS', url: current });
}
