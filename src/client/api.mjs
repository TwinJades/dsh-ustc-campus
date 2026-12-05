export const DAY_MS = 86_400_000;
export const SHANGHAI_TZ = 'Asia/Shanghai';
export const PANEL_ID = 'ustc-campus';
export const THEME_STORAGE_KEY = 'ustc-campus.theme';
export const INTERESTS_STORAGE_KEY = 'ustc-campus.interests';

export const KIND_LABELS = Object.freeze({
  course: '课程',
  exam: '考试',
  assignment: 'Blackboard 作业',
  event: '活动',
  reservation: '图书馆预约',
  task: '待办',
  note: '便笺'
});

export const FEED_CATEGORY_LABELS = Object.freeze({
  campus: '学校要闻与综合公告',
  academic: '本科教务与考试',
  research: '科研进展与成果',
  student: '学工资助与学生事务',
  activity: '团学文化与第二课堂',
  lecture: '学术讲座与图书馆培训',
  tech: '开源社区与技术活动',
  service: '校园网络、医疗、财务与安保',
  exchange: '国际交流与校际访学',
  college: '学院通知与学部动态'
});

export const CAMPUSES = Object.freeze([
  '东区', '西区', '南区', '北区', '中区', '高新园区', '先研院', '太湖路园区'
]);

const WEEKDAY_SHORT = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

export function shIsoDate(ms = Date.now()) {
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone: SHANGHAI_TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(ms);
}

export function shClock(ms) {
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: SHANGHAI_TZ,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23'
  }).format(ms);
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

export async function campusApi(op, data = {}, signal) {
  const response = await fetch('/api/ustc-campus', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ op, data }),
    signal
  });
  const result = await response.json().catch(() => {
    throw new Error(`校园服务未返回有效结果（HTTP ${response.status}）`);
  });
  if (!response.ok) throw new Error(result?.error ?? `HTTP ${response.status}`);
  return result.value;
}

export async function campusUploadBb(formData, signal) {
  const response = await fetch('/api/ustc-campus', {
    method: 'POST',
    body: formData,
    signal
  });
  const result = await response.json().catch(() => {
    throw new Error(`上传未返回有效结果（HTTP ${response.status}）`);
  });
  if (!response.ok) throw new Error(result?.error ?? `HTTP ${response.status}`);
  return result.value;
}

/* ==========================================================================
   Theme Store (explicit System / Light / Dark preference, shared by all surfaces)
   ========================================================================== */

export const THEME_PREFERENCES = Object.freeze(['system', 'light', 'dark']);
export const THEME_PREFERENCE_LABELS = Object.freeze({
  system: '跟随系统',
  light: '浅色',
  dark: '深色'
});

const themeListeners = new Set();
let sessionThemePreference;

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

export function nextThemePreference(preference = getThemePreference()) {
  const index = THEME_PREFERENCES.indexOf(normalizeThemePreference(preference));
  return THEME_PREFERENCES[(index + 1) % THEME_PREFERENCES.length];
}

export function themeToggleLabel(preference = getThemePreference(), resolved = getResolvedTheme()) {
  const current = preference === 'system'
    ? `${THEME_PREFERENCE_LABELS.system}（当前${resolved === 'dark' ? '深色' : '浅色'}）`
    : THEME_PREFERENCE_LABELS[preference];
  return `主题：${current}，点击切换为${THEME_PREFERENCE_LABELS[nextThemePreference(preference)]}`;
}

function notifyTheme() {
  for (const fn of themeListeners) fn();
}

export function cycleThemePref() {
  const next = nextThemePreference();
  try {
    if (next === 'system') localStorage.removeItem(THEME_STORAGE_KEY);
    else localStorage.setItem(THEME_STORAGE_KEY, next);
    sessionThemePreference = undefined;
  } catch {
    sessionThemePreference = next;
  }
  notifyTheme();
  return next;
}

export function subscribeTheme(fn) {
  themeListeners.add(fn);
  let mq;
  const onChange = () => notifyTheme();
  const onStorage = (e) => {
    if (!e || e.key === THEME_STORAGE_KEY || e.key === null) notifyTheme();
  };
  if (typeof window !== 'undefined') {
    window.addEventListener('storage', onStorage);
    if (typeof window.matchMedia === 'function') {
      mq = window.matchMedia('(prefers-color-scheme: dark)');
      if (typeof mq.addEventListener === 'function') {
        mq.addEventListener('change', onChange);
      } else {
        mq.addListener?.(onChange);
      }
    }
  }
  return () => {
    themeListeners.delete(fn);
    if (typeof window !== 'undefined') {
      window.removeEventListener('storage', onStorage);
      if (typeof mq?.removeEventListener === 'function') {
        mq.removeEventListener('change', onChange);
      } else {
        mq?.removeListener?.(onChange);
      }
    }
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
