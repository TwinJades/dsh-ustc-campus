/**
 * Capability-gated authenticated request bridge for external plugins.
 *
 * The host keeps `school.mjs`, cookies, credentials, MFA and the raw
 * `withSchoolRequest` context private. Plugins can only send bounded HTTP
 * requests to official HTTPS `*.ustc.edu.cn` hosts through this module and
 * receive a sanitized response (never Set-Cookie or the browser context).
 */

import { CampusInputError } from './faults.mjs';
import { officialHost } from './school-url.mjs';

export const SCHOOL_REQUEST_CAPABILITY = 'school-authenticated-request';

const METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']);
const MAX_URL_LENGTH = 2048;
const MAX_FORM_FIELDS = 64;
const MAX_FORM_KEY_LENGTH = 128;
const MAX_FORM_VALUE_LENGTH = 4096;
const MAX_REQUEST_BYTES = 256 * 1024;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const REQUEST_TIMEOUT_MS = 15_000;

const AUTH_ERROR_CODES = new Set([
  'SCHOOL_NOT_CONNECTED',
  'SCHOOL_LOGIN_PENDING',
  'SCHOOL_MFA_REQUIRED',
  'authentication_required',
  'not_connected'
]);

function isAuthError(error) {
  const code = String(error?.code ?? '');
  return AUTH_ERROR_CODES.has(code) || AUTH_ERROR_CODES.has(code.toLowerCase());
}

function headerValue(headers, name) {
  if (!headers || typeof headers !== 'object') return null;
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target) return typeof value === 'string' ? value : null;
  }
  return null;
}

function normalizeUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) throw new CampusInputError('请求 URL 无效');
  const value = raw.trim();
  if (value.length > MAX_URL_LENGTH || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new CampusInputError('请求 URL 无效');
  }
  let url;
  try { url = new URL(value); } catch { throw new CampusInputError('请求 URL 无效'); }
  if (url.protocol !== 'https:' || url.port || url.username || url.password || url.hash) {
    throw new CampusInputError('请求 URL 无效');
  }
  if (!officialHost(url.hostname)) {
    throw new CampusInputError('仅允许访问校内 HTTPS 地址');
  }
  return url;
}

function normalizeRequest(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new CampusInputError('请求参数无效');
  }
  const url = normalizeUrl(input.url);
  const methodRaw = input.method == null ? 'GET' : input.method;
  if (typeof methodRaw !== 'string' || !METHODS.has(methodRaw.toUpperCase())) {
    throw new CampusInputError('请求方法不支持');
  }
  const method = methodRaw.toUpperCase();
  const hasForm = input.form !== undefined;
  const hasJson = input.json !== undefined;
  if (hasForm && hasJson) throw new CampusInputError('请求体只能选择表单或 JSON 之一');
  if ((method === 'GET' || method === 'HEAD') && (hasForm || hasJson)) {
    throw new CampusInputError('GET/HEAD 请求不能携带请求体');
  }

  let form;
  if (hasForm) {
    const raw = input.form;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new CampusInputError('表单请求体无效');
    }
    const keys = Object.keys(raw);
    if (keys.length > MAX_FORM_FIELDS) throw new CampusInputError('表单字段过多');
    form = {};
    for (const key of keys) {
      if (!key || key.length > MAX_FORM_KEY_LENGTH) throw new CampusInputError('表单字段无效');
      const value = raw[key];
      const type = typeof value;
      if (type !== 'string' && type !== 'number' && type !== 'boolean') {
        throw new CampusInputError('表单字段值无效');
      }
      const text = String(value);
      if (text.length > MAX_FORM_VALUE_LENGTH) throw new CampusInputError('表单字段值过长');
      form[key] = text;
    }
  }

  let json;
  if (hasJson) {
    let serialized;
    try { serialized = JSON.stringify(input.json); } catch { throw new CampusInputError('JSON 请求体无效'); }
    if (serialized === undefined || Buffer.byteLength(serialized) > MAX_REQUEST_BYTES) {
      throw new CampusInputError('JSON 请求体过大或无效');
    }
    json = input.json;
  }

  let accept;
  if (input.accept != null) {
    if (typeof input.accept !== 'string' || !input.accept.trim()
      || input.accept.length > 128 || /[\u0000-\u001f\u007f]/.test(input.accept)) {
      throw new CampusInputError('accept 请求头无效');
    }
    accept = input.accept.trim();
  }

  return { url, method, form, json, accept };
}

function failure(error, status = 0) {
  return { ok: false, status, location: null, contentType: null, body: '', error };
}

async function disposeResponse(response) {
  try { await response?.dispose?.(); } catch { /* ignore cleanup failures */ }
}

async function perform(spec, context) {
  if (!context?.request || typeof context.request.fetch !== 'function') {
    return { state: 'request_unavailable' };
  }
  const headers = {};
  if (spec.accept) headers.accept = spec.accept;
  if (spec.method !== 'GET' && spec.method !== 'HEAD') {
    headers.origin = spec.url.origin;
    headers.referer = `${spec.url.origin}/`;
  }
  const options = {
    method: spec.method,
    timeout: REQUEST_TIMEOUT_MS,
    maxRedirects: 0,
    failOnStatusCode: false,
    headers
  };
  if (spec.form) options.form = spec.form;
  else if (spec.json !== undefined) options.data = spec.json;

  let response;
  try {
    response = await context.request.fetch(spec.url.href, options);
  } catch {
    return { state: 'request_failed' };
  }
  try {
    const status = Number(response?.status?.()) || 0;
    const rawHeaders = response?.headers?.() ?? {};
    const rawLocation = headerValue(rawHeaders, 'location');
    const rawContentType = headerValue(rawHeaders, 'content-type');
    const location = typeof rawLocation === 'string' ? rawLocation.slice(0, MAX_URL_LENGTH) : null;
    const contentType = typeof rawContentType === 'string' ? rawContentType.slice(0, 128) : null;
    const declaredLength = Number(headerValue(rawHeaders, 'content-length'));
    if (Number.isFinite(declaredLength) && declaredLength > MAX_RESPONSE_BYTES) {
      return { state: 'response_too_large', status };
    }
    let body = '';
    if (spec.method !== 'HEAD') {
      try { body = await response.text(); } catch { return { state: 'request_failed' }; }
      if (typeof body !== 'string' || Buffer.byteLength(body) > MAX_RESPONSE_BYTES) {
        return { state: 'response_too_large', status };
      }
    }
    return { state: 'ok', result: { ok: true, status, location, contentType, body } };
  } catch {
    return { state: 'request_failed' };
  } finally {
    await disposeResponse(response);
  }
}

/**
 * createSchoolRequest({ withSchoolRequest })
 *
 * `request(input)` validates a bounded request, runs it inside the school
 * session, and returns `{ ok, status, location, contentType, body, error }`.
 * Invalid inputs throw CampusInputError; upstream failures are fixed labels
 * and never include cookies, credentials or raw errors.
 */
export function createSchoolRequest({ withSchoolRequest } = {}) {
  if (typeof withSchoolRequest !== 'function') {
    throw new TypeError('withSchoolRequest is required');
  }

  async function request(input) {
    const spec = normalizeRequest(input);
    let outcome;
    try {
      outcome = await withSchoolRequest(context => perform(spec, context));
    } catch (error) {
      return failure(isAuthError(error) ? 'not_connected' : 'request_failed');
    }
    if (outcome?.state === 'ok') return outcome.result;
    if (outcome?.state === 'response_too_large') return failure('response_too_large', outcome.status);
    if (outcome?.state === 'request_unavailable') return failure('request_unavailable');
    return failure(outcome?.state === 'not_connected' ? 'not_connected' : 'request_failed');
  }

  return { request };
}
