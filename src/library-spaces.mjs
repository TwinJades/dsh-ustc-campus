/**
 * Read-only client for the West Campus library study-space platform.
 *
 * The platform entry is https://ic.lib.ustc.edu.cn/ (Information Commons).
 * Its unauthenticated API replies with `{"code":300,...}` — checked live on
 * 2026-12-02 for `/ic-web/roomMenu`, `/ic-web/reserve` and
 * `/ic-web/auth/userInfo`.  The site's own configuration uses CAS single
 * sign-on, so an already verified school browser context is reused here; this
 * module never submits a password, verification code or MFA step.  Navigation
 * is fixed to the official entry, and only the three documented read
 * endpoints are requested.  No reservation write exists in this slice.
 *
 * The upstream contract (CPZIOO4/ustc-school-mcp at 6c4268da, spaces/client.py
 * and campus/session.py) supplies one campus and one reservation system:
 * west-campus IC.  Middle-campus and high-tech-zone spaces use different
 * systems and must not reuse these kind IDs.
 *
 * Availability is a snapshot.  `resvInfo` is the only occupancy list supplied
 * by this endpoint; when it is absent, `occupancyKnown` is false and no field
 * claims the room is free.  An empty occupied list also cannot prove that all
 * booking rules are satisfied, so raw `openState`, `devStatus`, `onlyView` and
 * `rules` are returned without guessing enum meanings.  Other reservation
 * holders' names, IDs and contact details are never copied out.
 *
 * Readiness: the authenticated wire shapes are pinned from the upstream
 * contract and exercised with fixtures; only the unauthenticated live
 * responses were checked in this slice.  The host's `withSchoolContext`
 * supplies the verified school identity; this module cannot compare the
 * platform's own account value, so it accepts a code-0 `userInfo` object.
 */

const ORIGIN = 'https://ic.lib.ustc.edu.cn';
const HOST = 'ic.lib.ustc.edu.cn';
const ENTRY_URL = `${ORIGIN}/`;
const USER_INFO_PATH = '/ic-web/auth/userInfo';
const CATEGORIES_PATH = '/ic-web/roomMenu';
const AVAILABILITY_PATH = '/ic-web/reserve';
const CAMPUS = '西区图书馆';
const TIME_ZONE = 'Asia/Shanghai';

const IDENTITY_HOSTS = new Set(['id.ustc.edu.cn', 'passport.ustc.edu.cn']);
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;
const MAX_PAGE = 100;
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 20_000;
const SESSION_TIMEOUT_MS = 8_000;
const MAX_PAGE_ROWS = 500;
const MAX_OCCUPIED_INTERVALS = 200;
const SESSION_POLL_MS = 250;
const LOGIN_SETTLE_POLLS = 3;

const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const CONTROL_PATTERN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g;
const RULE_KEYS = [
  'minResvTime',
  'maxResvTime',
  'earliestResvTime',
  'latestResvTime',
  'cancelTime',
  'timeInterval'
];

const MESSAGES = Object.freeze({
  categoriesEmpty: '当前平台没有返回可展示的学习空间分类。',
  availabilityEmpty: '当前日期和分类下没有可展示的空间。',
  notConnected: '该功能需要登录学校账号，请在左侧「校园」页右上角登录后再试。',
  failure: '暂时无法读取西区图书馆，请稍后重试。',
  invalidArguments: '请提供有效的 YYYY-MM-DD 日期、分类 kindId、页码和每页数量。',
  unknownKind: '未找到该空间分类，请先查询西区图书馆空间分类。',
  occupancy: '当前为实时占用情况，可结合开放时段与预约规则判断能否预约。'
});

function resultForCategories(state, items = [], complete = false, reason = null, message = null) {
  const result = {
    state,
    campus: CAMPUS,
    items,
    complete,
    untrustedContent: true
  };
  if (reason) result.reason = reason;
  if (message) result.message = message;
  return result;
}

function resultForAvailability(state, fields = {}) {
  const result = {
    state,
    campus: CAMPUS,
    date: fields.date ?? null,
    kindId: fields.kindId ?? null,
    page: fields.page ?? null,
    limit: fields.limit ?? null,
    items: fields.items ?? [],
    total: fields.total ?? null,
    nextPage: fields.nextPage ?? null,
    timeZone: TIME_ZONE,
    occupancyNote: MESSAGES.occupancy,
    complete: fields.complete === true,
    untrustedContent: true
  };
  if (fields.reason) result.reason = fields.reason;
  if (fields.message) result.message = fields.message;
  return result;
}

function isResult(value) {
  return Boolean(value)
    && typeof value === 'object'
    && typeof value.state === 'string'
    && Array.isArray(value.items);
}

function isNotConnected(error) {
  const code = typeof error?.code === 'string' ? error.code.toLowerCase() : '';
  const reason = typeof error?.reason === 'string' ? error.reason.toLowerCase() : '';
  return error?.notConnected === true
    || code === 'school_not_connected'
    || code === 'school-not-connected'
    || code === 'not_connected'
    || code === 'not-connected'
    || code === 'authentication_required'
    || code === 'authentication-required'
    || reason === 'not_connected'
    || reason === 'not-connected';
}

function cleanText(value, maxLength) {
  if (typeof value !== 'string') return '';
  const text = value
    .replace(/<[^>]*>/g, ' ')
    .replace(CONTROL_PATTERN, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (text.length <= maxLength) return text;
  let cut = text.slice(0, maxLength);
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  return cut.trim();
}

function scalar(value, maxLength = 80) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const text = cleanText(value, maxLength);
    return text || null;
  }
  return null;
}

function times(value) {
  if (Array.isArray(value)) {
    const mapped = value.slice(0, 32).map((entry) => {
      if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
        const openStartTime = cleanText(entry.openStartTime, 20);
        const openEndTime = cleanText(entry.openEndTime, 20);
        if (!openStartTime && !openEndTime) return null;
        return {
          openStartTime: openStartTime || null,
          openEndTime: openEndTime || null
        };
      }
      return scalar(entry, 80);
    }).filter((entry) => entry !== null);
    return mapped.length === 0 && value.length > 0 ? null : mapped;
  }
  return scalar(value, 200);
}

function positiveInteger(value, max) {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 1 && value <= max ? value : null;
  }
  if (typeof value === 'string') {
    const text = value.trim();
    if (!/^[1-9]\d{0,15}$/.test(text)) return null;
    const number = Number(text);
    return Number.isSafeInteger(number) && number <= max ? number : null;
  }
  return null;
}

function nonNegativeInteger(value, max) {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0 && value <= max ? value : null;
  }
  if (typeof value === 'string') {
    const text = value.trim();
    if (!/^\d{1,15}$/.test(text)) return null;
    const number = Number(text);
    return Number.isSafeInteger(number) && number <= max ? number : null;
  }
  return null;
}

function normalizeDate(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  const match = DATE_PATTERN.exec(text);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1900 || year > 2200) return null;
  const stamp = Date.UTC(year, month - 1, day);
  const date = new Date(stamp);
  if (date.getUTCFullYear() !== year
    || date.getUTCMonth() !== month - 1
    || date.getUTCDate() !== day) {
    return null;
  }
  return { date: text, compact: `${match[1]}${match[2]}${match[3]}` };
}

function normalizeAvailabilityArgs(args) {
  const value = args && typeof args === 'object' ? args : {};
  const date = normalizeDate(value.date);
  const kindId = positiveInteger(value.kindId, Number.MAX_SAFE_INTEGER);
  const page = value.page === undefined ? 1 : positiveInteger(value.page, MAX_PAGE);
  const limit = value.limit === undefined ? DEFAULT_LIMIT : positiveInteger(value.limit, MAX_LIMIT);
  return {
    ok: Boolean(date) && kindId !== null && page !== null && limit !== null,
    date,
    kindId,
    page,
    limit
  };
}

async function dispose(response) {
  if (!response || typeof response.dispose !== 'function') return;
  try {
    await response.dispose();
  } catch {
    /* already disposed or unsupported */
  }
}

function statusOf(response) {
  try {
    return Number(typeof response.status === 'function' ? response.status() : response.status);
  } catch {
    return 0;
  }
}

function currentUrl(page) {
  try {
    const value = typeof page.url === 'function' ? page.url() : page.url;
    return value ? new URL(value) : null;
  } catch {
    return null;
  }
}

function officialUrl(path) {
  const url = new URL(path, ORIGIN);
  if (url.protocol !== 'https:' || url.hostname !== HOST || url.port || url.username || url.password) {
    throw new Error('library spaces URL left the official origin');
  }
  return url.href;
}

function looksLikeLogin(text) {
  return typeof text === 'string'
    && /^\s*</.test(text)
    && /统一身份|登录|login|cas|passport/i.test(text);
}

function parseEnvelope(text) {
  let raw = text;
  if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    return looksLikeLogin(raw) ? { kind: 'not_connected' } : { kind: 'failure' };
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { kind: 'failure' };
  const rawCode = body.code;
  const code = typeof rawCode === 'number'
    ? rawCode
    : (typeof rawCode === 'string' && /^\d+$/.test(rawCode) ? Number(rawCode) : Number.NaN);
  if (code === 300 || code === 401 || code === 403) return { kind: 'not_connected' };
  if (code !== 0) return { kind: 'failure' };
  if (!Object.prototype.hasOwnProperty.call(body, 'data')) return { kind: 'failure' };
  return { kind: 'ok', envelope: body };
}

async function getEnvelope(context, url, timeout = REQUEST_TIMEOUT_MS) {
  const request = context?.request;
  if (!request || typeof request.get !== 'function') return { kind: 'not_connected' };
  let response;
  try {
    response = await request.get(url, {
      timeout,
      maxRedirects: 0,
      failOnStatusCode: false,
      headers: { accept: 'application/json' }
    });
  } catch {
    return { kind: 'failure' };
  }
  try {
    const status = statusOf(response);
    if (status === 401 || status === 403) return { kind: 'not_connected' };
    if (status >= 300 && status < 400) return { kind: 'not_connected' };
    if (status !== 200) return { kind: 'failure' };
    let text;
    try {
      text = await response.text();
    } catch {
      return { kind: 'failure' };
    }
    if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > MAX_BODY_BYTES) {
      return { kind: 'failure' };
    }
    return parseEnvelope(text);
  } finally {
    await dispose(response);
  }
}

async function closePage(page) {
  if (!page || typeof page.close !== 'function') return;
  try {
    await page.close();
  } catch {
    /* already closed */
  }
}

function navigationMethod(request) {
  try {
    return typeof request.method === 'function' ? request.method() : request.method;
  } catch {
    return '';
  }
}

async function installNavigationGuard(page) {
  if (!page || typeof page.route !== 'function') return;
  await page.route('**/*', (route) => {
    const request = route.request;
    let navigation = false;
    try {
      navigation = typeof request?.isNavigationRequest === 'function'
        && request.isNavigationRequest();
    } catch {
      navigation = false;
    }
    if (!navigation) return route.continue();
    let target;
    try {
      target = new URL(request.url());
    } catch {
      return route.abort();
    }
    const allowed = target.hostname === HOST || IDENTITY_HOSTS.has(target.hostname);
    if (!allowed || target.port || target.username || target.password) return route.abort();
    if (target.protocol === 'http:' && navigationMethod(request) === 'GET') {
      const upgraded = new URL(target.href);
      upgraded.protocol = 'https:';
      return route.fulfill({ status: 307, headers: { location: upgraded.href } });
    }
    if (target.protocol !== 'https:') return route.abort();
    return route.continue();
  });
}

function checkPageSite(page) {
  const finalUrl = currentUrl(page);
  if (!finalUrl
    || finalUrl.protocol !== 'https:'
    || finalUrl.port
    || finalUrl.username
    || finalUrl.password) {
    return { kind: 'failure' };
  }
  if (IDENTITY_HOSTS.has(finalUrl.hostname)) return { kind: 'not_connected' };
  if (finalUrl.hostname !== HOST) return { kind: 'failure' };
  return { kind: 'ok' };
}

async function navigateToEntry(page, timeout) {
  if (!page || typeof page.goto !== 'function') return { kind: 'failure' };
  let response;
  try {
    response = await page.goto(ENTRY_URL, {
      waitUntil: 'commit',
      timeout
    });
  } catch {
    const failedUrl = currentUrl(page);
    if (failedUrl && IDENTITY_HOSTS.has(failedUrl.hostname)) return { kind: 'not_connected' };
    return { kind: 'failure' };
  }
  const status = response ? statusOf(response) : 200;
  if (status === 401 || status === 403) return { kind: 'not_connected' };
  if (status >= 300 && status < 400) {
    return typeof page.waitForTimeout === 'function' ? { kind: 'ok' } : { kind: 'not_connected' };
  }
  if (status !== 200) return { kind: 'failure' };
  const site = checkPageSite(page);
  if (site.kind === 'not_connected' && typeof page.waitForTimeout === 'function') {
    return { kind: 'ok' };
  }
  return site;
}
async function readUserInfo(context, timeout) {
  const info = await getEnvelope(context, officialUrl(USER_INFO_PATH), timeout);
  if (info.kind !== 'ok') return info;
  const data = info.envelope.data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) return { kind: 'failure' };
  return { kind: 'ok' };
}

async function verifySession(context, page, deadline) {
  let lastUrl;
  let settled = 0;
  let info = { kind: 'not_connected' };
  while (Date.now() < deadline) {
    const url = page && currentUrl(page);
    if (url && IDENTITY_HOSTS.has(url.hostname)) {
      if (typeof page.waitForTimeout !== 'function') return info;
      if (typeof page.locator === 'function') {
        try {
          if (await page.locator('input[type="password"]').count() > 0) return info;
        } catch { /* redirect may replace the document */ }
      }
      settled = url.href === lastUrl ? settled + 1 : 1;
      lastUrl = url.href;
      if (settled >= LOGIN_SETTLE_POLLS) return info;
    } else {
      if (page && checkPageSite(page).kind !== 'ok') return { kind: 'failure' };
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      info = await readUserInfo(context, Math.min(2_000, remaining));
      if (info.kind !== 'not_connected' || typeof page?.waitForTimeout !== 'function') return info;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    try { await page.waitForTimeout(Math.min(SESSION_POLL_MS, remaining)); }
    catch { break; }
  }
  return info;
}

const inFlightSessions = new WeakMap();

async function openSession(context) {
  if (!context?.request || typeof context.request.get !== 'function') {
    return { kind: 'not_connected' };
  }
  const active = inFlightSessions.get(context);
  if (active) return active;

  const run = (async () => {
    const deadline = Date.now() + SESSION_TIMEOUT_MS;
    if (typeof context.newPage !== 'function') return verifySession(context, null, deadline);
    let page;
    try {
      page = await context.newPage();
    } catch {
      return { kind: 'failure' };
    }
    try {
      await installNavigationGuard(page);
      const remaining = deadline - Date.now();
      if (remaining <= 0) return { kind: 'failure' };
      const navigation = await navigateToEntry(page, Math.min(3_000, remaining));
      if (navigation.kind !== 'ok') return navigation;
      return await verifySession(context, page, deadline);
    } finally {
      await closePage(page);
    }
  })();

  inFlightSessions.set(context, run);
  try {
    return await run;
  } finally {
    if (inFlightSessions.get(context) === run) inFlightSessions.delete(context);
  }
}

function mapCategory(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const kindId = positiveInteger(value.kindId, Number.MAX_SAFE_INTEGER);
  const kindName = cleanText(value.kindName, 120);
  if (kindId === null || !kindName) return null;
  return {
    kindId,
    kindName,
    resvMemo: cleanText(value.resvMemo, 500)
  };
}

function mapOccupied(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const startTime = cleanText(value.startTime, 40);
  const endTime = cleanText(value.endTime, 40);
  const resvBeginTime = cleanText(value.resvBeginTime, 40);
  const resvEndTime = cleanText(value.resvEndTime, 40);
  if (!startTime && !endTime && !resvBeginTime && !resvEndTime) return null;
  return {
    startTime: startTime || null,
    endTime: endTime || null,
    resvBeginTime: resvBeginTime || null,
    resvEndTime: resvEndTime || null
  };
}

function mapRules(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const rules = {};
  for (const key of RULE_KEYS) rules[key] = scalar(value[key], 40);
  return rules;
}

function summarizeSpaceRules({ openStart, openEnd, openTimes, openState, rules }) {
  const notes = [];
  if (
    openState === 0
    || (openStart === '00:00' && openEnd === '00:00' && (!openTimes || openTimes.length === 0))
  ) {
    notes.push('当天开放时段为空或 openState 为 0，可能未开放预约，请以官方页面为准');
  }
  if (rules) {
    if (typeof rules.minResvTime === 'number' || typeof rules.maxResvTime === 'number') {
      const min = typeof rules.minResvTime === 'number' ? rules.minResvTime : null;
      const max = typeof rules.maxResvTime === 'number' ? rules.maxResvTime : null;
      if (min !== null && max !== null) notes.push(`单次预约时长 ${min}–${max} 分钟`);
      else if (min !== null) notes.push(`单次至少预约 ${min} 分钟`);
      else if (max !== null) notes.push(`单次最多预约 ${max} 分钟`);
    }
    if (typeof rules.earliestResvTime === 'number' && rules.earliestResvTime > 0) {
      const hours = Number((rules.earliestResvTime / 60).toFixed(1));
      notes.push(`最多可提前 ${rules.earliestResvTime} 分钟（约 ${hours} 小时）预约`);
    }
    if (typeof rules.latestResvTime === 'number' && rules.latestResvTime > 0) {
      notes.push(`最晚须在开始前 ${rules.latestResvTime} 分钟预约`);
    }
    if (typeof rules.timeInterval === 'number' && rules.timeInterval > 0) {
      notes.push(`起止时间粒度 ${rules.timeInterval} 分钟`);
    }
  }
  return notes;
}

function mapSpace(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const devId = positiveInteger(value.devId, Number.MAX_SAFE_INTEGER);
  const devName = cleanText(value.devName, 160);
  if (devId === null || !devName) return null;
  const resvInfo = Array.isArray(value.resvInfo) ? value.resvInfo : null;
  const rawReservations = resvInfo === null
    ? null
    : resvInfo.slice(0, MAX_OCCUPIED_INTERVALS);
  const occupied = rawReservations === null
    ? []
    : rawReservations.map(mapOccupied).filter((entry) => entry !== null);
  const openStart = cleanText(value.openStart, 40) || null;
  const openEnd = cleanText(value.openEnd, 40) || null;
  const openTimes = times(value.openTimes);
  const openState = scalar(value.openState, 40);
  const rules = mapRules(value.resvRule);
  return {
    devId,
    devName,
    kindId: positiveInteger(value.kindId, Number.MAX_SAFE_INTEGER),
    kindName: cleanText(value.kindName, 120),
    labName: cleanText(value.labName, 120),
    minUser: nonNegativeInteger(value.minUser, 100_000),
    maxUser: nonNegativeInteger(value.maxUser, 100_000),
    openStart,
    openEnd,
    openTimes,
    openState,
    devStatus: scalar(value.devStatus, 40),
    onlyView: scalar(value.onlyView, 40),
    occupancyKnown: rawReservations !== null && occupied.length === resvInfo.length,
    occupied,
    rules,
    ruleSummary: summarizeSpaceRules({ openStart, openEnd, openTimes, openState, rules })
  };
}

function categoriesFailure(kind) {
  return kind === 'not_connected'
    ? resultForCategories('not_connected', [], false, null, MESSAGES.notConnected)
    : resultForCategories('failure', [], false, null, MESSAGES.failure);
}

function availabilityFailure(kind, query) {
  const fields = {
    date: query.date ? query.date.date : null,
    kindId: query.kindId,
    page: query.page,
    limit: query.limit
  };
  if (kind === 'not_connected') {
    return resultForAvailability('not_connected', {
      ...fields,
      message: MESSAGES.notConnected
    });
  }
  return resultForAvailability('failure', {
    ...fields,
    message: MESSAGES.failure
  });
}

function invalidAvailability(query, reason, message) {
  return resultForAvailability('invalid', {
    date: query.date ? query.date.date : null,
    kindId: query.kindId,
    page: query.page,
    limit: query.limit,
    reason,
    message
  });
}

async function categoriesInContext(context) {
  const session = await openSession(context);
  if (session.kind !== 'ok') return categoriesFailure(session.kind);
  const menu = await getEnvelope(context, officialUrl(CATEGORIES_PATH));
  if (menu.kind !== 'ok') return categoriesFailure(menu.kind);
  const data = menu.envelope.data;
  if (!Array.isArray(data)) return categoriesFailure('failure');
  if (data.length === 0) {
    return resultForCategories('empty', [], true, null, MESSAGES.categoriesEmpty);
  }
  const items = [];
  for (const entry of data) {
    const item = mapCategory(entry);
    if (item) items.push(item);
  }
  if (items.length === 0) {
    return resultForCategories('failure', [], false, 'unreadable_rows', MESSAGES.failure);
  }
  return resultForCategories('ok', items, items.length === data.length);
}

function knowKindIds(data) {
  const known = new Set();
  for (const entry of data) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const kindId = positiveInteger(entry.kindId, Number.MAX_SAFE_INTEGER);
    if (kindId !== null) known.add(kindId);
  }
  return known;
}

function availabilityUrl(query) {
  const url = new URL(AVAILABILITY_PATH, ORIGIN);
  url.searchParams.set('sysKind', '1');
  url.searchParams.set('resvDates', query.date.compact);
  url.searchParams.set('page', String(query.page));
  url.searchParams.set('pageSize', String(query.limit));
  url.searchParams.set('kindIds', String(query.kindId));
  url.searchParams.set('labId', '');
  return url.href;
}

// `complete` covers row mapping on this page only.  It is not a claim that
// every room supplied an occupancy list; `occupancyKnown` is per item.

function mapAvailability(envelope, query) {
  const rows = envelope.data;
  if (!Array.isArray(rows)) return availabilityFailure('failure', query);
  const items = [];
  let complete = true;
  for (const row of rows.slice(0, MAX_PAGE_ROWS)) {
    const item = mapSpace(row);
    if (item) items.push(item);
    else complete = false;
  }
  if (rows.length > MAX_PAGE_ROWS) complete = false;
  const total = nonNegativeInteger(envelope.count, Number.MAX_SAFE_INTEGER);
  if (rows.length === 0) {
    if (total !== null && total > 0) {
      return resultForAvailability('failure', {
        date: query.date.date,
        kindId: query.kindId,
        page: query.page,
        limit: query.limit,
        reason: 'inconsistent_count',
        message: MESSAGES.failure
      });
    }
    return resultForAvailability('empty', {
      date: query.date.date,
      kindId: query.kindId,
      page: query.page,
      limit: query.limit,
      items: [],
      total,
      nextPage: null,
      complete: true,
      message: MESSAGES.availabilityEmpty
    });
  }
  if (items.length === 0) {
    return resultForAvailability('failure', {
      date: query.date.date,
      kindId: query.kindId,
      page: query.page,
      limit: query.limit,
      reason: 'unreadable_rows',
      message: MESSAGES.failure
    });
  }
  const nextPage = total !== null
    && query.page < MAX_PAGE
    && query.page * query.limit < total
    ? query.page + 1
    : null;
  return resultForAvailability('ok', {
    date: query.date.date,
    kindId: query.kindId,
    page: query.page,
    limit: query.limit,
    items,
    total,
    nextPage,
    complete
  });
}

async function availabilityInContext(context, query) {
  const session = await openSession(context);
  if (session.kind !== 'ok') return availabilityFailure(session.kind, query);
  const menu = await getEnvelope(context, officialUrl(CATEGORIES_PATH));
  if (menu.kind !== 'ok') return availabilityFailure(menu.kind, query);
  const categories = menu.envelope.data;
  if (!Array.isArray(categories) || categories.length === 0) return availabilityFailure('failure', query);
  if (!knowKindIds(categories).has(query.kindId)) {
    return invalidAvailability(query, 'unknown_kind', MESSAGES.unknownKind);
  }
  const reserve = await getEnvelope(context, availabilityUrl(query));
  if (reserve.kind !== 'ok') return availabilityFailure(reserve.kind, query);
  return mapAvailability(reserve.envelope, query);
}

export function createLibrarySpaces({ withSchoolContext } = {}) {
  if (typeof withSchoolContext !== 'function') {
    throw new TypeError('withSchoolContext must be a function');
  }

  async function scoped(operation, fallback) {
    let captured = null;
    try {
      const returned = await withSchoolContext(async (context) => {
        captured = await operation(context);
        return captured;
      }, { refreshCas: false });
      if (isResult(returned)) return returned;
      if (isResult(captured)) return captured;
      return fallback('failure');
    } catch (error) {
      return fallback(isNotConnected(error) ? 'not_connected' : 'failure');
    }
  }

  return Object.freeze({
    async categories() {
      return scoped(
        categoriesInContext,
        (state) => categoriesFailure(state)
      );
    },

    async availability(args) {
      const query = normalizeAvailabilityArgs(args);
      if (!query.ok) {
        return invalidAvailability(query, 'arguments', MESSAGES.invalidArguments);
      }
      return scoped(
        (context) => availabilityInContext(context, query),
        (state) => availabilityFailure(state, query)
      );
    }
  });
}

export { officialUrl, getEnvelope, openSession, statusOf, cleanText, scalar, positiveInteger, nonNegativeInteger, isNotConnected };
