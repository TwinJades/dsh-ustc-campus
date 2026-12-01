import { load } from 'cheerio';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

/**
 * Isolated USTC academic-system session.
 *
 * The user authenticates manually in a persistent Chrome/Edge profile that is
 * created inside the campus data directory. This module never reads, imports
 * or copies cookies from the everyday browser, a browser profile database or
 * another selection tool; the isolated browser itself stores and scopes them.
 * Only the school's registrable domain (`ustc.edu.cn`, eTLD+1) is accepted for
 * top-level navigation, and `jw.ustc.edu.cn` is the only origin read. Lookalike
 * hosts such as `evilustc.edu.cn` or `jw.ustc.edu.cn.evil.example` are rejected.
 *
 * Read requests are limited to the fixed course-table paths below. No caller
 * supplied URL is ever fetched, and the public summary returns only a derived
 * course count and availability, never timetable rows, internal IDs or logs.
 */

export const SCHOOL_ORIGIN = 'https://jw.ustc.edu.cn';
export const SCHOOL_LOGIN_URL = `${SCHOOL_ORIGIN}/home`;
export const SCHOOL_SOURCE = `${SCHOOL_ORIGIN}/for-std/course-table`;
export const SCHOOL_STATUS_FILE = 'school.json';
export const SCHOOL_PROFILE_DIR = 'school-browser';

const OFFICIAL_DOMAIN = 'ustc.edu.cn';
const JW_HOST = 'jw.ustc.edu.cn';
const READ_CONTEXT_PATH = '/for-std/course-table';
const READ_DATA_PATH = '/for-std/course-table/get-data';
const INFO_PATH = /^\/for-std\/course-table\/info\/(\d+)$/;
const PRINT_PREFIX = /^\/for-std\/course-table\/semester\/(\d+)\/print-data\/(\d+)$/;
const MAX_HTML_CHARS = 2_000_000;
const STATUS_VERSION = 1;
const STATUS_STATES = new Set(['connected', 'signed_out', 'expired', 'unavailable', 'unknown']);
const REASONS = new Set([
  'auth', 'browser', 'closed', 'incomplete', 'incompatible', 'network',
  'origin', 'profile_missing', 'timeout', 'window_closed'
]);

const DEFAULT_LOGIN_TIMEOUT_MS = 10 * 60 * 1000;
const DEFAULT_POLL_INTERVAL_MS = 750;
const DEFAULT_REQUEST_TIMEOUT_MS = 20_000;

class LaunchError extends Error {
  constructor(reason = 'browser') {
    super('browser unavailable');
    this.reason = reason;
  }
}

function officialHost(host) {
  const value = String(host ?? '').toLowerCase();
  return value === OFFICIAL_DOMAIN || value.endsWith(`.${OFFICIAL_DOMAIN}`);
}

function parseUrl(raw) {
  try {
    const url = new URL(String(raw));
    if (url.protocol !== 'https:' || url.port || url.username || url.password) return null;
    return url;
  } catch {
    return null;
  }
}
function isLoginPath(path) {
  return /^\/(?:login|signin|sign-in|home)(?:\/|$)/i.test(path) || /\/login(?:\/|$)/i.test(path);
}

function looksLikeLoginHtml(html) {
  return /<input[^>]+type\s*=\s*["']?password/i.test(html)
    || /<title[^>]*>[^<]*登录/i.test(html)
    || /统一身份认证|统一认证|用户登录|账号登录/i.test(html);
}

function notConnected(priorConnected) {
  return { kind: priorConnected ? 'expired' : 'signed_out' };
}

function sleep(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (typeof timer.unref === 'function') timer.unref();
  });
}

function iso(value) {
  return Number.isFinite(value) ? new Date(value).toISOString() : null;
}

function messageFor(state, reason) {
  switch (state) {
    case 'connected':
      return '已连接教务系统，可读取课表摘要。';
    case 'pending':
      return '请在打开的独立浏览器窗口完成统一身份认证。';
    case 'expired':
      return '教务登录已过期，请重新登录。';
    case 'signed_out':
      return '尚未登录教务系统。点击登录后，请在独立浏览器窗口完成统一身份认证。';
    case 'unavailable':
      switch (reason) {
        case 'browser':
          return '未找到可用的 Chrome 或 Edge 浏览器，无法打开官方登录页。';
        case 'closed':
          return '校园会话已关闭。';
        case 'incompatible':
          return '教务系统页面结构已变化，暂时无法读取课表摘要。';
        case 'network':
          return '暂时无法连接教务系统，请检查网络后重试。';
        case 'origin':
          return '登录跳转到了非官方站点，已停止。';
        default:
          return '教务系统暂时不可用。';
      }
    default:
      return '尚未检查教务登录状态。';
  }
}

function normalizeStored(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const state = STATUS_STATES.has(raw.state) ? raw.state : null;
  if (!state) return null;
  const reason = REASONS.has(raw.reason) ? raw.reason : null;
  const count = Number.isInteger(raw.count) && raw.count >= 0 ? raw.count : null;
  const checkedAt = Number.isFinite(raw.checkedAt) ? raw.checkedAt : null;
  const connectedAt = Number.isFinite(raw.connectedAt) ? raw.connectedAt : null;
  const scheduleAvailable = typeof raw.scheduleAvailable === 'boolean' ? raw.scheduleAvailable : null;
  if (state === 'connected' && count === null) {
    return { state: 'unavailable', count: null, scheduleAvailable: null, checkedAt, connectedAt, reason: 'incomplete' };
  }
  return { state, count: state === 'connected' ? count : null, scheduleAvailable: state === 'connected' ? scheduleAvailable : null, checkedAt, connectedAt, reason };
}

async function defaultLauncher(profileDir, options) {
  let chromium;
  try {
    ({ chromium } = await import('playwright-core'));
  } catch {
    throw new LaunchError('browser');
  }
  if (!chromium || typeof chromium.launchPersistentContext !== 'function') throw new LaunchError('browser');
  let last;
  for (const channel of ['chrome', 'msedge']) {
    try {
      return await chromium.launchPersistentContext(profileDir, { ...options, channel });
    } catch (error) {
      last = error;
    }
  }
  throw new LaunchError('browser');
}

/**
 * @param {object} options
 * @param {string} options.dir campus data directory (profile and status live here)
 * @param {Function} [options.launcher] test seam matching launchPersistentContext
 * @param {Function} [options.now]
 * @param {number} [options.loginTimeoutMs]
 * @param {number} [options.pollIntervalMs]
 * @param {number} [options.requestTimeoutMs]
 */
export function createSchool({
  dir,
  launcher = defaultLauncher,
  now = Date.now,
  loginTimeoutMs = DEFAULT_LOGIN_TIMEOUT_MS,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS
} = {}) {
  if (typeof dir !== 'string' || !dir) throw new TypeError('dir must be a non-empty string');
  if (typeof launcher !== 'function') throw new TypeError('launcher must be a function');

  const profileDir = join(dir, SCHOOL_PROFILE_DIR);
  const statusPath = join(dir, SCHOOL_STATUS_FILE);
  const pollMs = Math.max(1, Math.trunc(pollIntervalMs));
  const requestMs = Math.max(1, Math.trunc(requestTimeoutMs));
  const loginMs = Math.max(1, Math.trunc(loginTimeoutMs));

  mkdirSync(dir, { recursive: true });
  let record = loadRecord();
  let closed = false;
  let activeLogin = null;
  let verifying = null;
  let loginStarting = null;
  let startingContext = null;
  let verifyContext = null;

  function loadRecord() {
    let raw;
    try {
      raw = JSON.parse(readFileSync(statusPath, 'utf8'));
    } catch (error) {
      return error && error.code === 'ENOENT' ? null : { state: 'unknown', count: null, scheduleAvailable: null, checkedAt: null, connectedAt: null, reason: null };
    }
    return normalizeStored(raw);
  }

  function persist() {
    if (!record || closed) return;
    const temporary = `${statusPath}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, JSON.stringify({ version: STATUS_VERSION, ...record }), { mode: 0o600 });
      renameSync(temporary, statusPath);
    } catch {
      try { unlinkSync(temporary); } catch { /* retain the in-memory status */ }
    }
  }

  function view(state, { count = null, scheduleAvailable = null, checkedAt = null, reason = null } = {}) {
    const connected = state === 'connected' && Number.isInteger(count) && count >= 0;
    if (state === 'connected' && !connected) {
      state = 'unavailable';
      reason = 'incomplete';
    }
    return {
      state,
      connected,
      authenticated: connected,
      count: connected ? count : null,
      scheduleAvailable: connected && typeof scheduleAvailable === 'boolean' ? scheduleAvailable : null,
      source: SCHOOL_SOURCE,
      message: messageFor(state, reason),
      checkedAt: iso(checkedAt),
      reason
    };
  }

  function viewRecord() {
    if (closed) return view('unavailable', { reason: 'closed' });
    if (!record) return view('signed_out');
    return view(record.state, {
      count: record.count,
      scheduleAvailable: record.scheduleAvailable,
      checkedAt: record.checkedAt,
      reason: record.reason
    });
  }

  function save({ state, count = null, scheduleAvailable = null, reason = null }) {
    if (closed) return view('unavailable', { reason: 'closed' });
    const timestamp = now();
    record = {
      state,
      count: state === 'connected' ? count : null,
      scheduleAvailable: state === 'connected' ? scheduleAvailable : null,
      checkedAt: timestamp,
      connectedAt: state === 'connected' ? timestamp : record?.connectedAt ?? null,
      reason
    };
    persist();
    return viewRecord();
  }

  function saveConnected(result) {
    if (!Number.isInteger(result.count) || result.count < 0) return save({ state: 'unavailable', reason: 'incompatible' });
    return save({
      state: 'connected',
      count: result.count,
      scheduleAvailable: result.scheduleAvailable === true
    });
  }

  function saveUnavailable(reason) {
    return save({ state: 'unavailable', reason });
  }

  function saveNotConnected(priorConnected, reason = null) {
    return save({ state: priorConnected ? 'expired' : 'signed_out', reason });
  }

  async function launch(headless) {
    mkdirSync(profileDir, { recursive: true, mode: 0o700 });
    let context;
    try {
      context = await launcher(profileDir, {
        headless,
        acceptDownloads: false,
        locale: 'zh-CN',
        timezoneId: 'Asia/Shanghai',
        viewport: { width: 1100, height: 780 },
        args: ['--no-first-run', '--no-default-browser-check']
      });
    } catch (error) {
      throw new LaunchError(error?.reason === 'network' ? 'network' : 'browser');
    }
    if (!context || typeof context.close !== 'function') throw new LaunchError('browser');
    return context;
  }

  async function closeQuietly(context) {
    if (!context) return;
    try { await context.close(); } catch { /* already closed */ }
  }

  async function pickPage(context) {
    let pages = [];
    if (typeof context.pages === 'function') {
      try { pages = context.pages() ?? []; } catch { pages = []; }
    }
    let page = Array.isArray(pages) ? pages.find((candidate) => candidate && !candidate.isClosed?.()) : null;
    if (!page && typeof context.newPage === 'function') page = await context.newPage();
    if (!page) throw new LaunchError('browser');
    return page;
  }

  function responseStatus(response) {
    try {
      return typeof response.status === 'function' ? response.status() : response.status;
    } catch {
      return Number.NaN;
    }
  }

  function responseLocation(response) {
    let headers;
    try {
      headers = typeof response.headers === 'function' ? response.headers() : response.headers;
    } catch {
      return null;
    }
    if (!headers || typeof headers !== 'object') return null;
    return headers.location ?? headers.Location ?? null;
  }

  async function disposeResponse(response) {
    if (typeof response?.dispose !== 'function') return;
    try { await response.dispose(); } catch { /* already disposed */ }
  }

  async function requestRead(context, url, allowedPath) {
    const start = parseUrl(url);
    if (!start || start.hostname !== JW_HOST || !allowedPath(start.pathname)) {
      return { kind: 'incompatible' };
    }
    let current = start;
    for (let hop = 0; hop < 5; hop += 1) {
      let response;
      try {
        response = await context.request.get(current.href, {
          timeout: requestMs,
          maxRedirects: 0,
          failOnStatusCode: false
        });
      } catch {
        return { kind: 'network' };
      }
      if (!response || typeof response.url !== 'function' || typeof response.text !== 'function') {
        return { kind: 'incompatible' };
      }
      const status = responseStatus(response);
      if (status >= 300 && status < 400) {
        const location = responseLocation(response);
        await disposeResponse(response);
        if (!location) return { kind: 'incompatible' };
        let next;
        try {
          next = new URL(location, current);
        } catch {
          return { kind: 'origin' };
        }
        if (next.protocol !== 'https:' || next.port || next.username || next.password) return { kind: 'origin' };
        if (!officialHost(next.hostname)) return { kind: 'origin' };
        if (next.hostname !== JW_HOST) return { kind: 'login' };
        if (!allowedPath(next.pathname)) return isLoginPath(next.pathname) ? { kind: 'login' } : { kind: 'incompatible' };
        current = next;
        continue;
      }
      let responseUrl;
      try {
        responseUrl = response.url();
      } catch {
        await disposeResponse(response);
        return { kind: 'network' };
      }
      const finalUrl = parseUrl(responseUrl);
      if (!finalUrl) {
        await disposeResponse(response);
        return { kind: 'origin' };
      }
      if (!officialHost(finalUrl.hostname)) {
        await disposeResponse(response);
        return { kind: 'origin' };
      }
      if (finalUrl.hostname !== JW_HOST) {
        await disposeResponse(response);
        return { kind: 'login' };
      }
      if (!allowedPath(finalUrl.pathname)) {
        await disposeResponse(response);
        return isLoginPath(finalUrl.pathname) ? { kind: 'login' } : { kind: 'incompatible' };
      }
      if (status !== 200) await disposeResponse(response);
      return { kind: 'response', response, status, url: finalUrl };
    }
    return { kind: 'incompatible' };
  }

  function readFailure(result, priorConnected) {
    switch (result.kind) {
      case 'login':
        return notConnected(priorConnected);
      case 'origin':
        return { kind: 'unavailable', reason: 'origin' };
      case 'network':
        return { kind: 'unavailable', reason: 'network' };
      default:
        return { kind: 'unavailable', reason: 'incompatible' };
    }
  }

  async function inspect(context, { priorConnected = Boolean(record?.connectedAt) } = {}) {
    const source = await requestRead(
      context,
      SCHOOL_SOURCE,
      (path) => path === READ_CONTEXT_PATH || INFO_PATH.test(path)
    );
    if (source.kind !== 'response') return readFailure(source, priorConnected);
    if (source.status === 401 || source.status === 403) return notConnected(priorConnected);
    if (source.status >= 500) return { kind: 'unavailable', reason: 'network' };
    if (source.status !== 200) return { kind: 'unavailable', reason: 'incompatible' };

    let html;
    try {
      html = await source.response.text();
    } catch {
      return { kind: 'unavailable', reason: 'network' };
    }
    if (typeof html !== 'string' || html.length > MAX_HTML_CHARS) {
      return { kind: 'unavailable', reason: 'incompatible' };
    }

    const info = INFO_PATH.exec(source.url.pathname);
    if (!info) {
      return looksLikeLoginHtml(html)
        ? notConnected(priorConnected)
        : { kind: 'unavailable', reason: 'incompatible' };
    }
    const studentId = Number(info[1]);
    if (!Number.isSafeInteger(studentId) || studentId <= 0) {
      return { kind: 'unavailable', reason: 'incompatible' };
    }

    const $ = load(html);
    const select = $('#allSemesters');
    if (!select.length) {
      return looksLikeLoginHtml(html)
        ? notConnected(priorConnected)
        : { kind: 'unavailable', reason: 'incompatible' };
    }
    let currentSemesterId = null;
    select.find('option[value]').each((_, element) => {
      if (currentSemesterId !== null) return;
      const value = $(element).attr('value');
      if (!/^\d+$/.test(String(value ?? ''))) return;
      if ($(element).is('[selected]')) currentSemesterId = Number(value);
    });
    const bizType = /bizTypeId\s*:\s*(\d+)/.exec(html);
    if (currentSemesterId === null || !bizType) {
      return { kind: 'unavailable', reason: 'incompatible' };
    }
    const bizTypeId = Number(bizType[1]);
    if (!Number.isSafeInteger(bizTypeId) || bizTypeId <= 0) {
      return { kind: 'unavailable', reason: 'incompatible' };
    }

    const dataUrl = new URL(READ_DATA_PATH, SCHOOL_ORIGIN);
    dataUrl.searchParams.set('bizTypeId', String(bizTypeId));
    dataUrl.searchParams.set('semesterId', String(currentSemesterId));
    dataUrl.searchParams.set('dataId', String(studentId));

    const dataRead = await requestRead(context, dataUrl.href, (path) => path === READ_DATA_PATH);
    if (dataRead.kind !== 'response') return readFailure(dataRead, priorConnected);
    if (dataRead.status === 401 || dataRead.status === 403) return notConnected(priorConnected);
    if (dataRead.status >= 500) return { kind: 'unavailable', reason: 'network' };
    if (dataRead.status !== 200) return { kind: 'unavailable', reason: 'incompatible' };

    let dataText;
    try {
      dataText = await dataRead.response.text();
    } catch {
      return { kind: 'unavailable', reason: 'network' };
    }
    let data;
    try {
      data = JSON.parse(dataText);
    } catch {
      return { kind: 'unavailable', reason: 'incompatible' };
    }
    if (!data || !Array.isArray(data.lessons)) return { kind: 'unavailable', reason: 'incompatible' };
    const selectedIds = new Set();
    for (const lesson of data.lessons) {
      if (!lesson || typeof lesson !== 'object') return { kind: 'unavailable', reason: 'incompatible' };
      const numericId = typeof lesson.id === 'string' && /^\d+$/.test(lesson.id) ? Number(lesson.id) : lesson.id;
      const key = Number.isInteger(numericId) && numericId > 0
        ? `id:${numericId}`
        : typeof lesson.code === 'string' && lesson.code
          ? `code:${lesson.code}`
          : null;
      if (key === null) return { kind: 'unavailable', reason: 'incompatible' };
      selectedIds.add(key);
    }
    const count = selectedIds.size;

    let scheduleAvailable = false;
    const printUrl = new URL(`${READ_CONTEXT_PATH}/semester/${currentSemesterId}/print-data/${studentId}`, SCHOOL_ORIGIN);
    printUrl.searchParams.set('weekIndex', '');
    const printRead = await requestRead(context, printUrl.href, (path) => PRINT_PREFIX.test(path));
    if (printRead.kind === 'login') return notConnected(priorConnected);
    if (printRead.kind === 'response') {
      if (printRead.status === 401 || printRead.status === 403) return notConnected(priorConnected);
      if (printRead.status === 200) {
        const printPath = PRINT_PREFIX.exec(printRead.url.pathname);
        if (printPath && Number(printPath[1]) === currentSemesterId && Number(printPath[2]) === studentId) {
          try {
            const printed = JSON.parse(await printRead.response.text());
            scheduleAvailable = Array.isArray(printed?.studentTableVm?.activities);
          } catch {
            scheduleAvailable = false;
          }
        }
      }
    }

    return { kind: 'connected', count, scheduleAvailable };
  }

  async function runLogin(session) {
    const deadline = now() + loginMs;
    let last = null;
    let networkFailures = 0;
    try {
      while (!closed && !session.stopped && now() < deadline) {
        if (session.page.isClosed()) {
          last = 'window_closed';
          break;
        }
        let current;
        try { current = parseUrl(session.page.url()); } catch { current = null; }
        if (!current) {
          last = 'incompatible';
          break;
        }
        if (!officialHost(current.hostname)) {
          saveUnavailable('origin');
          return;
        }
        if (current.hostname === JW_HOST) {
          const inspected = await inspect(session.context, { priorConnected: Boolean(record?.connectedAt) });
          if (inspected.kind === 'connected') {
            saveConnected(inspected);
            return;
          }
          if (inspected.kind === 'expired' || inspected.kind === 'signed_out') {
            last = inspected.kind;
            networkFailures = 0;
          } else if (inspected.kind === 'unavailable') {
            last = inspected.reason === 'origin' || inspected.reason === 'incompatible' ? inspected.reason : 'network';
            if (last === 'origin' || last === 'incompatible') {
              saveUnavailable(last);
              return;
            }
            networkFailures += 1;
          }
        }
        await sleep(pollMs);
      }
      if (closed) return;
      if (last === 'window_closed') {
        saveNotConnected(Boolean(record?.connectedAt), 'window_closed');
      } else if (last === 'network' && networkFailures > 0) {
        saveUnavailable('network');
      } else if (last === 'expired' || last === 'signed_out') {
        save({ state: last, reason: 'timeout' });
      } else if (last === 'incompatible' || last === 'origin') {
        saveUnavailable(last);
      } else {
        saveNotConnected(Boolean(record?.connectedAt), 'timeout');
      }
    } catch {
      if (!closed) saveUnavailable('network');
    } finally {
      if (!session.stopped) await closeQuietly(session.context);
      if (activeLogin === session) activeLogin = null;
    }
  }

  async function startLogin() {
    if (closed) return view('unavailable', { reason: 'closed' });
    if (activeLogin) return view('pending', { reason: 'auth' });
    if (verifying) {
      try { await verifying; } catch { /* verification reports its own state */ }
      if (closed) return view('unavailable', { reason: 'closed' });
    }

    let context;
    let page;
    try {
      context = await launch(false);
      startingContext = context;
      if (closed) {
        await closeQuietly(context);
        return view('unavailable', { reason: 'closed' });
      }
      page = await pickPage(context);
      if (closed) {
        await closeQuietly(context);
        return view('unavailable', { reason: 'closed' });
      }
      try {
        await page.goto(SCHOOL_LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: requestMs });
      } catch {
        await closeQuietly(context);
        return saveUnavailable('network');
      }
      const current = parseUrl(page.url());
      if (!current || !officialHost(current.hostname)) {
        await closeQuietly(context);
        return saveUnavailable('origin');
      }
      if (closed) {
        await closeQuietly(context);
        return view('unavailable', { reason: 'closed' });
      }
      const session = { context, page, stopped: false };
      activeLogin = session;
      session.task = runLogin(session).finally(() => {
        if (activeLogin === session) activeLogin = null;
      });
      return view('pending', { reason: 'auth' });
    } catch (error) {
      await closeQuietly(context);
      return saveUnavailable(error?.reason === 'network' ? 'network' : 'browser');
    } finally {
      if (startingContext === context) startingContext = null;
    }
  }

  async function login() {
    if (closed) return view('unavailable', { reason: 'closed' });
    if (activeLogin) return view('pending', { reason: 'auth' });
    if (loginStarting) return loginStarting;
    loginStarting = startLogin().finally(() => {
      loginStarting = null;
    });
    return loginStarting;
  }

  async function summary() {
    if (closed) return view('unavailable', { reason: 'closed' });
    if (activeLogin) return view('pending', { reason: 'auth' });
    if (loginStarting) return view('pending', { reason: 'auth' });
    if (verifying) return verifying;

    verifying = (async () => {
      let context;
      try {
        context = await launch(true);
        verifyContext = context;
        if (closed) return view('unavailable', { reason: 'closed' });
        const result = await inspect(context, { priorConnected: Boolean(record?.connectedAt) });
        if (closed) return view('unavailable', { reason: 'closed' });
        if (result.kind === 'connected') return saveConnected(result);
        if (result.kind === 'expired' || result.kind === 'signed_out') return saveNotConnected(result.kind === 'expired');
        return saveUnavailable(result.reason ?? 'incompatible');
      } catch (error) {
        if (closed) return view('unavailable', { reason: 'closed' });
        return saveUnavailable(error?.reason === 'network' ? 'network' : 'browser');
      } finally {
        if (verifyContext === context) verifyContext = null;
        await closeQuietly(context);
      }
    })().finally(() => { verifying = null; });

    return verifying;
  }

  async function close() {
    if (closed) return;
    closed = true;
    if (activeLogin) activeLogin.stopped = true;
    const contexts = [startingContext, activeLogin?.context, verifyContext].filter(Boolean);
    startingContext = null;
    activeLogin = null;
    verifyContext = null;
    await Promise.allSettled(contexts.map((context) => closeQuietly(context)));
  }

  function status() {
    if (closed) return view('unavailable', { reason: 'closed' });
    if (activeLogin) return view('pending', { reason: 'auth' });
    if (loginStarting) return view('pending', { reason: 'auth' });
    if (record?.state === 'connected' && !existsSync(profileDir)) {
      return view('expired', {
        checkedAt: record.checkedAt,
        reason: 'profile_missing'
      });
    }
    return viewRecord();
  }

  return { status, login, summary, close };
}
