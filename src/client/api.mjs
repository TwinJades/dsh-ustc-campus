export { CAMPUSES, FEED_CATEGORY_LABELS, SOURCE_URL } from '../campus-contract.mjs';

export const DAY_MS = 86_400_000;
export const SNACKBAR_DURATION_MS = 4500;
export const SHANGHAI_TZ = 'Asia/Shanghai';
export const PANEL_ID = 'ustc-campus';
export const THEME_STORAGE_KEY = 'ustc-campus.theme';
const PALETTE_STORAGE_KEY = 'ustc-campus.palette';
const NAV_STORAGE_KEY = 'ustc-campus.navigation';
export const DEFAULT_NAV_ORDER = Object.freeze(['agenda', 'feed', 'services', 'plugins']);
export const MARKET_REPOSITORY_URL = 'https://github.com/TwinJades/dsh-ustc-campus-plugins';
const NAV_ID_RE = /^[a-z0-9][a-z0-9-]{1,47}$/;
let sessionNavOrder;

function normalizeNavOrder(order) {
  if (!Array.isArray(order)) return DEFAULT_NAV_ORDER;
  const valid = [...new Set(order.filter(id => typeof id === 'string' && NAV_ID_RE.test(id)))];
  return [...valid, ...DEFAULT_NAV_ORDER.filter(id => !valid.includes(id))];
}

export function resolveVisibleNavOrder(savedOrder, visibleIds = DEFAULT_NAV_ORDER) {
  const visible = Array.isArray(visibleIds) ? visibleIds : DEFAULT_NAV_ORDER;
  const visibleSet = new Set(visible);
  const ordered = normalizeNavOrder(savedOrder).filter(id => visibleSet.has(id));
  for (const id of visible) {
    if (!ordered.includes(id)) ordered.push(id);
  }
  return ordered;
}

export function getNavOrder() {
  if (sessionNavOrder !== undefined) return sessionNavOrder;
  try {
    return normalizeNavOrder(JSON.parse(localStorage.getItem(NAV_STORAGE_KEY)));
  } catch {
    return DEFAULT_NAV_ORDER;
  }
}

export function saveNavOrder(order) {
  const next = normalizeNavOrder(order);
  try {
    localStorage.setItem(NAV_STORAGE_KEY, JSON.stringify(next));
    sessionNavOrder = undefined;
  } catch {
    sessionNavOrder = next;
  }
  return next;
}
export const INTERESTS_STORAGE_KEY = 'ustc-campus.interests';

export function hasCampusPreferences() {
  try {
    return [THEME_STORAGE_KEY, PALETTE_STORAGE_KEY, NAV_STORAGE_KEY, INTERESTS_STORAGE_KEY]
      .some(key => localStorage.getItem(key) !== null);
  } catch { return true; }
}

/**
 * Read saved interest tags from localStorage, accepting both JSON arrays and
 * legacy comma-delimited strings so FeedView and NotifAiView stay compatible.
 */
export function readStoredInterests() {
  try {
    const raw = localStorage.getItem(INTERESTS_STORAGE_KEY);
    if (!raw) return [];
    if (raw.trimStart().startsWith('[')) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return parsed.map((x) => (typeof x === 'string' ? x.trim() : '')).filter(Boolean);
      }
    }
    return raw.split(/[,，、]+/).map((s) => s.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

/** Persist interest tags as a normalized JSON array shared by FeedView and NotifAiView. */
export function writeStoredInterests(list) {
  try {
    const next = Array.isArray(list)
      ? list.map((x) => (typeof x === 'string' ? x.trim() : '')).filter(Boolean)
      : [];
    localStorage.setItem(INTERESTS_STORAGE_KEY, JSON.stringify(next));
  } catch {
    /* storage unavailable */
  }
}

export const KIND_LABELS = Object.freeze({
  course: '课程',
  exam: '考试',
  assignment: 'Blackboard 作业',
  event: '活动',
  reservation: '图书馆预约',
  task: '待办',
  note: '便笺'
});

export const CAMPUS_REPOSITORY_URL = 'https://github.com/TwinJades/dsh-ustc-campus';

const WEEKDAY_SHORT = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

const SH_DATE_FORMAT = new Intl.DateTimeFormat('sv-SE', {
  timeZone: SHANGHAI_TZ,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit'
});

const SH_CLOCK_FORMAT = new Intl.DateTimeFormat('zh-CN', {
  timeZone: SHANGHAI_TZ,
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23'
});

export function shIsoDate(ms = Date.now()) {
  return SH_DATE_FORMAT.format(ms);
}

export function shClock(ms) {
  return SH_CLOCK_FORMAT.format(ms);
}

export function shCurrentMinutes(ms = Date.now()) {
  const clock = shClock(ms);
  const [h, m] = clock.split(':').map(Number);
  return (Number.isFinite(h) && Number.isFinite(m)) ? h * 60 + m : 0;
}

export function utcDateIso(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

export function mondayOf(dateInput) {
  const iso = typeof dateInput === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(dateInput)
    ? dateInput
    : shIsoDate(Date.now());
  const dayMs = Date.parse(`${iso}T00:00:00Z`);
  return dayMs - ((new Date(dayMs).getUTCDay() + 6) % 7) * DAY_MS;
}

export function addDaysIso(iso, deltaDays) {
  const ms = Date.parse(`${iso}T00:00:00Z`);
  if (!Number.isFinite(ms)) return iso;
  return utcDateIso(ms + deltaDays * DAY_MS);
}

export function weekdayZh(iso) {
  const ms = Date.parse(`${iso}T00:00:00Z`);
  if (!Number.isFinite(ms)) return '';
  return WEEKDAY_SHORT[new Date(ms).getUTCDay()];
}

export function isWeekendIso(iso) {
  const ms = Date.parse(`${iso}T00:00:00Z`);
  if (!Number.isFinite(ms)) return false;
  const d = new Date(ms).getUTCDay();
  return d === 0 || d === 6;
}

export function formatWeekRange(mondayMs) {
  const start = new Date(mondayMs);
  const end = new Date(mondayMs + 6 * DAY_MS);
  const sy = start.getUTCFullYear();
  const sm = start.getUTCMonth() + 1;
  const sd = start.getUTCDate();
  const ey = end.getUTCFullYear();
  const em = end.getUTCMonth() + 1;
  const ed = end.getUTCDate();
  if (sy === ey && sm === em) return `${sy} 年 ${sm} 月 ${sd}–${ed} 日`;
  if (sy === ey) return `${sy} 年 ${sm} 月 ${sd} 日 – ${em} 月 ${ed} 日`;
  return `${sy}/${sm}/${sd} – ${ey}/${em}/${ed}`;
}

export function safeExternalUrl(raw) {
  if (typeof raw !== 'string' || !raw) return null;
  try {
    const url = new URL(raw);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return null;
    return url.href;
  } catch {
    return null;
  }
}

export function faultOf(value) {
  const f = value?.fault;
  return f && typeof f === 'object' && f.reportable === true && typeof f.category === 'string' ? f : null;
}

async function requestCampusJson(init, emptyLabel, shapeLabel) {
  let response;
  try {
    response = await fetch('/api/ustc-campus', init);
  } catch (err) {
    if (err && typeof err === 'object' && err.name !== 'AbortError' && !err.fault) {
      err.fault = { category: 'network', code: 'network_error', reportable: true };
    }
    throw err;
  }
  const result = await response.json().catch(() => {
    const err = new Error(`${emptyLabel}（HTTP ${response.status}）`);
    if (response.status >= 500) {
      err.fault = { category: 'parse', code: 'invalid_json', reportable: true };
    }
    throw err;
  });
  if (!result || typeof result !== 'object') {
    const err = new Error(`${shapeLabel}（HTTP ${response.status}）`);
    if (response.status >= 500) {
      err.fault = { category: 'parse', code: 'invalid_payload', reportable: true };
    }
    throw err;
  }
  if (!response.ok) {
    const err = new Error(result.error ?? `HTTP ${response.status}`);
    if (typeof result.code === 'string') err.code = result.code;
    const f = faultOf(result);
    if (f) {
      err.fault = f;
    } else if (response.status >= 500) {
      err.fault = { category: 'internal', code: 'http_5xx', reportable: true };
    }
    throw err;
  }
  return result.value;
}

export async function campusApi(op, data = {}, signal) {
  return requestCampusJson(
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ op, data }),
      signal
    },
    '校园服务未返回有效结果',
    '校园服务返回格式异常'
  );
}

export async function campusUploadBb(formData, signal) {
  return requestCampusJson(
    {
      method: 'POST',
      body: formData,
      signal
    },
    '上传未返回有效结果',
    '上传返回格式异常'
  );
}

export async function campusUploadYouthWork(formData, signal) {
  return requestCampusJson(
    {
      method: 'POST',
      headers: { 'x-campus-upload': 'youth-work' },
      body: formData,
      signal
    },
    '上传未返回有效结果',
    '上传返回格式异常'
  );
}

/* ==========================================================================
   Theme Store (explicit System / Light / Dark preference, shared by all surfaces)
   ========================================================================== */

export const THEME_PREFERENCE_LABELS = Object.freeze({
  system: '跟随系统',
  light: '浅色',
  dark: '深色'
});

export const THEME_PALETTE_LABELS = Object.freeze({
  cobalt: '钴蓝',
  paper: '宣纸',
  celadon: '青瓷',
  forest: '森林绿',
  matcha: '抹茶',
  clay: '陶土',
  ink: '松烟',
  slate: '石板灰'
});

const themeListeners = new Set();
let sessionThemePreference;
let sessionThemePalette;

function normalizeThemePreference(value) {
  return value === 'light' || value === 'dark' ? value : 'system';
}

function readSystemTheme() {
  // In system mode the OS preference wins even when the host pins its own theme.
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }
  // Fallback only where media queries are unavailable.
  if (typeof document !== 'undefined') {
    const html = document.documentElement;
    const body = document.body;
    const htmlTheme = html?.getAttribute('data-theme');
    const bodyTheme = body?.getAttribute('data-theme');
    if (html?.classList?.contains('dark') || body?.classList?.contains('dark') || htmlTheme === 'dark' || bodyTheme === 'dark') {
      return 'dark';
    }
    if (html?.classList?.contains('light') || body?.classList?.contains('light') || htmlTheme === 'light' || bodyTheme === 'light') {
      return 'light';
    }
  }
  return 'light';
}

export function getThemePreference() {
  if (sessionThemePreference !== undefined) return sessionThemePreference;
  try {
    return normalizeThemePreference(localStorage.getItem(THEME_STORAGE_KEY));
  } catch {
    return 'system';
  }
}

export function getResolvedTheme() {
  const preference = getThemePreference();
  return preference === 'system' ? readSystemTheme() : preference;
}

function normalizePalette(value) {
  return typeof value === 'string' && Object.hasOwn(THEME_PALETTE_LABELS, value) ? value : 'cobalt';
}

export function getThemePalette() {
  if (sessionThemePalette !== undefined) return sessionThemePalette;
  try {
    return normalizePalette(localStorage.getItem(PALETTE_STORAGE_KEY));
  } catch {
    return 'cobalt';
  }
}

export function setThemePalette(value) {
  const next = normalizePalette(value);
  try {
    localStorage.setItem(PALETTE_STORAGE_KEY, next);
    sessionThemePalette = undefined;
  } catch {
    sessionThemePalette = next;
  }
  notifyTheme();
}

function notifyTheme() {
  for (const fn of themeListeners) fn();
}

export function setThemePreference(value) {
  const next = normalizeThemePreference(value);
  try {
    if (next === 'system') localStorage.removeItem(THEME_STORAGE_KEY);
    else localStorage.setItem(THEME_STORAGE_KEY, next);
    sessionThemePreference = undefined;
  } catch {
    sessionThemePreference = next;
  }
  notifyTheme();
}

export function subscribeTheme(fn) {
  if (themeListeners.size === 0) startThemeObservers();
  themeListeners.add(fn);
  return () => {
    themeListeners.delete(fn);
    if (themeListeners.size === 0) stopThemeObservers?.();
  };
}

let stopThemeObservers;

function startThemeObservers() {
  if (typeof window === 'undefined') return;
  const target = window;
  const onStorage = (event) => {
    if (event.key === THEME_STORAGE_KEY || event.key === PALETTE_STORAGE_KEY || event.key === null) notifyTheme();
  };
  const media = target.matchMedia?.('(prefers-color-scheme: dark)');
  target.addEventListener('storage', onStorage);
  if (media?.addEventListener) media.addEventListener('change', notifyTheme);
  else media?.addListener?.(notifyTheme);
  stopThemeObservers = () => {
    target.removeEventListener('storage', onStorage);
    if (media?.removeEventListener) media.removeEventListener('change', notifyTheme);
    else media?.removeListener?.(notifyTheme);
    stopThemeObservers = undefined;
  };
}

/* ==========================================================================
   Cross-Surface Navigation & Agenda Refresh Bus
   ========================================================================== */

let pendingResult = null;
let resultListener = null;
let panelSelector = null;
const agendaListeners = new Set();

export function registerPanelSelector(fn) {
  panelSelector = typeof fn === 'function' ? fn : null;
}

export function selectCampusPanel() {
  panelSelector?.(PANEL_ID);
}

export function dispatchCampusResult(target) {
  if (!target) return;
  selectCampusPanel();
  if (resultListener) {
    resultListener(target);
  } else {
    pendingResult = target;
  }
}

export function subscribeCampusResult(fn) {
  resultListener = fn;
  return () => {
    if (resultListener === fn) resultListener = null;
  };
}

export function takePendingCampusResult() {
  const next = pendingResult;
  pendingResult = null;
  return next;
}

export function clearPendingCampusResult() {
  pendingResult = null;
}

export function subscribeAgendaRefresh(fn) {
  agendaListeners.add(fn);
  return () => agendaListeners.delete(fn);
}

export function triggerAgendaRefresh() {
  for (const fn of agendaListeners) fn();
}
