/**
 * Read-only campus shuttle timetable for the public USTC bus service.
 *
 * Source (fixed, first-party):
 *   https://weixine.ustc.edu.cn/ustcqy/mobile/busTimetable
 *   category=校园班车, one of week[]=工作日 / week[]=节假日, startpoint=<campus>
 *
 * The page is linked from the university's public information page
 * (https://www.ustc.edu.cn/ggfw/xxcx.htm, "校园班车运行时刻表"), and the
 * 2026-08-30 revision is announced at
 * https://www.ustc.edu.cn/info/1029/25470.htm.  The announcement itself is an
 * image; this module only reads the machine-readable page above.
 *
 * Verified coverage on 2026-12-02:
 *   - category "校园班车" only.  "高新园区", "太湖路园区" and "国金院" are
 *     separate timetables and are deliberately not mixed in.
 *   - Six directed routes: 东区→西区, 西区→东区, 东区→南区, 南区→东区,
 *     南区→西区, 西区→南区.  The page returns every route that starts at the
 *     selected startpoint; the destination filter is applied here.
 *   - Campuses: 东区, 西区, 南区.  北区 is only listed as an intermediate
 *     stop on the 东区→西区 and 南区→西区 directions; westbound pages do not
 *     list it.  It therefore never originates a trip here.
 *   - The page publishes a single schedule date (currently 2026-08-30) and
 *     two independent classes: 工作日 and 节假日.  It does not publish a
 *     statutory holiday calendar, so a calendar date alone cannot select one
 *     class.  The caller must pass `scheduleType`; without it the module
 *     fetches both classes, returns `state:'needs_schedule_type'`, and never
 *     presents a weekday guess as the exact timetable.
 *
 * The module never writes anything and never accepts a user-supplied URL.
 * It keeps a bounded per-process cache of the last good page per
 * (day type, origin), which is what makes offline reads honest: the result
 * says that it is cached and when it was fetched.
 */

import { load } from 'cheerio';

import { errorText, fetchText, sanitizeText } from './public-fetch.mjs';

export const TRANSIT_SOURCE = Object.freeze({
  id: 'ustc-campus-shuttle',
  label: '中国科学技术大学班车查询（校园班车）',
  baseUrl: 'https://weixine.ustc.edu.cn/ustcqy/mobile/busTimetable',
  host: 'weixine.ustc.edu.cn',
  category: '校园班车',
  officialIndexUrl: 'https://www.ustc.edu.cn/ggfw/xxcx.htm',
  campuses: Object.freeze(['东区', '西区', '南区', '北区']),
  dayTypes: Object.freeze(['workday', 'holiday']),
  timeBasis: 'origin-departure',
  coverage:
    '仅校园班车（东区/西区/南区；北区只在东区→西区、南区→西区方向作为中途站）；不含高新园区、太湖路园区、国金院；只公布始发站发车时间，不推断中途站到发时刻',
  calendarNote:
    '官方页面只区分工作日与节假日，不提供按日期生效的法定节假日、调休、学期或寒暑假日历；weekdayHint 只是按星期给出的提示，不作为最终选择',
  verifiedOn: '2026-12-02'
});

const SOURCE_HOSTS = [TRANSIT_SOURCE.host];
const FRESH_MS = 10 * 60 * 1000;
const FETCH_TIMEOUT_MS = 15_000;
const MAX_BYTES = 512 * 1024;
const MAX_CACHE_ENTRIES = 16;
const MAX_ROUTES = 24;
const MAX_STOPS = 8;
const MAX_DEPARTURES_PER_ROUTE = 200;
const MAX_TOTAL_DEPARTURES = 400;
const MAX_SCHEDULE_TEXT = 300;

const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const SCHEDULE_DATE_PATTERN =
  /(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日\s*运行/;
const TIME_PATTERN = /^(\d{1,2}):(\d{2})(?:\s*(#))?$/;

const WEEKDAY_LABELS = Object.freeze([
  '星期日',
  '星期一',
  '星期二',
  '星期三',
  '星期四',
  '星期五',
  '星期六'
]);

const CAMPUS_ALIASES = new Map([
  ['东区', '东区'],
  ['东校区', '东区'],
  ['西区', '西区'],
  ['西校区', '西区'],
  ['南区', '南区'],
  ['南校区', '南区'],
  ['北区', '北区'],
  ['北校区', '北区']
]);

class SourceShapeError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SourceShapeError';
    this.code = 'BAD_SOURCE';
  }
}

function nowValue(now) {
  try {
    const value = Number(now());
    if (Number.isFinite(value)) return value;
  } catch {
    /* fall through to the system clock */
  }
  return Date.now();
}

function isoFromEpoch(epoch) {
  return Number.isFinite(epoch) ? new Date(epoch).toISOString() : null;
}

function normalizeCampus(value) {
  if (typeof value !== 'string') return null;
  return CAMPUS_ALIASES.get(value.trim()) ?? null;
}

function calendarDate(value) {
  if (typeof value !== 'string' || !DATE_PATTERN.test(value)) return null;
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  const epoch = Date.UTC(year, month - 1, day);
  const check = new Date(epoch);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() + 1 !== month ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  const weekday = check.getUTCDay();
  return {
    date: value,
    weekday,
    weekdayLabel: WEEKDAY_LABELS[weekday],
    weekdayRuleDayType: weekday === 0 || weekday === 6 ? 'holiday' : 'workday'
  };
}

/** `undefined` means the caller supplied an unrecognised value; null means absent. */
function scheduleTypeFrom(value) {
  if (value == null || value === '') return null;
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  if (text === 'workday' || text === '工作日') return 'workday';
  if (text === 'holiday' || text === '节假日') return 'holiday';
  return undefined;
}

function sourceUrl(dayType, fromCampus) {
  const url = new URL(TRANSIT_SOURCE.baseUrl);
  url.searchParams.set('category', TRANSIT_SOURCE.category);
  url.searchParams.append('week[]', dayType === 'holiday' ? '节假日' : '工作日');
  url.searchParams.set('startpoint', fromCampus);
  return url.href;
}

function normaliseTime(raw) {
  const text = sanitizeText(raw, 40).replace(/\s+/g, '');
  const match = TIME_PATTERN.exec(text);
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return null;
  return {
    time: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
    minutes: hour * 60 + minute,
    publicBus: match[3] === '#'
  };
}

/**
 * Parse one server-rendered timetable page.  A page with an empty
 * `.transit-list` is a valid "no route" answer; a page missing the identity
 * markers or the schedule date is treated as an upstream shape change so the
 * caller can keep the previous good cache instead of reporting false empties.
 */
function parsePage(html, dayType) {
  if (typeof html !== 'string' || html.trim() === '') {
    throw new SourceShapeError('官方时刻表返回了空页面');
  }
  const $ = load(html);
  if ($('input[name="category"][value="校园班车"]').length === 0) {
    throw new SourceShapeError('官方时刻表页面缺少「校园班车」分类标记');
  }
  const expectedDayType = dayType === 'holiday' ? '节假日' : '工作日';
  const otherDayType = expectedDayType === '节假日' ? '工作日' : '节假日';
  const marker = (label) =>
    $('input[name="week[]"][type="radio"]')
      .filter((_, element) => $(element).attr('value') === label)
      .first();
  const isChecked = (selection) =>
    selection.length > 0 && selection.attr('checked') !== undefined;
  const requestedChecked = isChecked(marker(expectedDayType));
  const otherChecked = isChecked(marker(otherDayType));
  // The official holiday page currently marks both radios as checked.  Only
  // reject an unambiguous wrong class; never infer from absence of a marker.
  if (!requestedChecked && otherChecked) {
    throw new SourceShapeError('官方时刻表页面返回了未请求的日期类型');
  }
  const list = $('.transit-list').first();
  if (list.length === 0) {
    throw new SourceShapeError('官方时刻表页面缺少时刻表内容');
  }

  const scheduleText = sanitizeText($('#select_tip_msg').text(), MAX_SCHEDULE_TEXT);
  const scheduleMatch = SCHEDULE_DATE_PATTERN.exec(scheduleText);
  if (!scheduleMatch) {
    throw new SourceShapeError('官方时刻表页面未给出可解析的运行日期');
  }
  const month = String(Number(scheduleMatch[2])).padStart(2, '0');
  const day = String(Number(scheduleMatch[3])).padStart(2, '0');
  const scheduleDate = `${scheduleMatch[1]}-${month}-${day}`;
  if (!calendarDate(scheduleDate)) {
    throw new SourceShapeError('官方时刻表页面给出了无效的运行日期');
  }

  const routes = [];
  const seenRoutes = new Set();
  const issues = [];
  let rawRows = 0;
  let droppedRows = 0;
  let truncated = false;

  list.find('li').each((_, element) => {
    if (routes.length >= MAX_ROUTES) {
      truncated = true;
      return false;
    }
    rawRows += 1;
    const $row = $(element);
    const stops = $row
      .find('button')
      .map((__, button) => sanitizeText($(button).text(), 40))
      .get()
      .filter(Boolean)
      .slice(0, MAX_STOPS);
    if ($row.find('button').length > MAX_STOPS || stops.length < 2) {
      droppedRows += 1;
      return;
    }

    const departures = [];
    $row.find('p').each((__, paragraph) => {
      if (departures.length >= MAX_DEPARTURES_PER_ROUTE) {
        truncated = true;
        return false;
      }
      const value = normaliseTime($(paragraph).text());
      if (value) departures.push(value);
      return;
    });
    if (departures.length === 0) {
      droppedRows += 1;
      return;
    }
    departures.sort((left, right) => left.minutes - right.minutes);
    const times = departures.map((departure) => departure.time).join(',');
    const key = `${stops.join('>')}|${times}`;
    if (seenRoutes.has(key)) return;
    seenRoutes.add(key);
    routes.push({ stops, departures });
    return;
  });

  if (rawRows > 0 && routes.length === 0) {
    throw new SourceShapeError('官方时刻表页面有班次标记，但没有可解析的班次');
  }
  if (droppedRows > 0) {
    issues.push(`有 ${droppedRows} 条班次因缺少站点或时间被忽略`);
  }
  if (truncated) {
    issues.push('班次数量超过单次读取上限，已截断');
  }

  return {
    scheduleDate,
    scheduleText: scheduleText || null,
    routes,
    issues
  };
}

function emptySource(url, dayType, basis = 'class') {
  return {
    id: TRANSIT_SOURCE.id,
    label: TRANSIT_SOURCE.label,
    url,
    category: TRANSIT_SOURCE.category,
    dayType,
    scheduleDate: null,
    scheduleDateText: null,
    fetchedAt: null,
    fetchedAtIso: null,
    dayTypeBasis: basis,
    timeBasis: TRANSIT_SOURCE.timeBasis,
    officialIndexUrl: TRANSIT_SOURCE.officialIndexUrl,
    verifiedOn: TRANSIT_SOURCE.verifiedOn,
    coverage: TRANSIT_SOURCE.coverage,
    calendarNote: TRANSIT_SOURCE.calendarNote
  };
}

function sourceFromEntry(entry, basis = 'class') {
  return {
    id: TRANSIT_SOURCE.id,
    label: TRANSIT_SOURCE.label,
    url: entry.url,
    category: TRANSIT_SOURCE.category,
    dayType: entry.dayType,
    scheduleDate: entry.scheduleDate,
    scheduleDateText: entry.scheduleText,
    fetchedAt: entry.fetchedAt,
    fetchedAtIso: isoFromEpoch(entry.fetchedAt),
    dayTypeBasis: basis,
    timeBasis: TRANSIT_SOURCE.timeBasis,
    officialIndexUrl: TRANSIT_SOURCE.officialIndexUrl,
    verifiedOn: TRANSIT_SOURCE.verifiedOn,
    coverage: TRANSIT_SOURCE.coverage,
    calendarNote: TRANSIT_SOURCE.calendarNote
  };
}

function result(fields) {
  return {
    state: 'unavailable',
    date: null,
    weekday: null,
    weekdayLabel: null,
    dayType: null,
    weekdayRuleDayType: null,
    weekdayHint: null,
    scheduleTypeBasis: null,
    fromCampus: null,
    toCampus: null,
    routes: [],
    departures: [],
    source: null,
    cached: false,
    stale: false,
    reason: null,
    errorCode: null,
    error: null,
    message: null,
    warnings: [],
    schedules: null,
    ...fields
  };
}

function invalid(reason, message, extra = {}) {
  return result({ state: 'invalid', reason, message, ...extra });
}

function selectRoutes(routes, fromCampus, toCampus) {
  const selected = [];
  for (const route of routes) {
    if (route.stops[0] !== fromCampus) continue;
    const toIndex = route.stops.indexOf(toCampus, 1);
    if (toIndex <= 0) continue;
    selected.push({
      id: route.stops.join('-'),
      stops: route.stops.slice(),
      destinationIsIntermediate: toIndex < route.stops.length - 1,
      departures: route.departures.map((departure) => ({ ...departure }))
    });
  }
  return selected;
}

function flattenDepartures(routes) {
  const departures = [];
  let truncated = false;
  for (const route of routes) {
    for (const departure of route.departures) {
      if (departures.length >= MAX_TOTAL_DEPARTURES) {
        truncated = true;
        break;
      }
      departures.push({
        time: departure.time,
        minutes: departure.minutes,
        publicBus: departure.publicBus,
        route: route.stops.join(' → '),
        stops: route.stops.slice(),
        destinationIsIntermediate: route.destinationIsIntermediate
      });
    }
    if (truncated) break;
  }
  departures.sort((left, right) => left.minutes - right.minutes);
  return departures;
}

/**
 * createCampusTransit({ fetch, now })
 *
 * `fetch` and `now` are injectable for tests.  The returned `read` takes
 * `{ fromCampus, toCampus, date, scheduleType }`:
 *
 *   - `date` is a Shanghai calendar date in `YYYY-MM-DD` form.
 *   - campuses are `东区`/`西区`/`南区`/`北区` (the `*校区` spellings are
 *     accepted as aliases).
 *   - `scheduleType` is `workday`/`工作日` or `holiday`/`节假日`.  It is
 *     required for an exact timetable: the official page has no dated
 *     holiday calendar, so a weekday alone is not treated as proof.
 *
 * Without `scheduleType` the result is `state:'needs_schedule_type'` with
 * both `schedules.workday` and `schedules.holiday`; the top-level
 * `routes`/`departures` stay empty.  `weekdayHint` is explicitly marked
 * non-exact.  With `scheduleType`, only that page is read and the result is
 * `ok`, `empty`, `invalid`, `unavailable` or `out_of_coverage`.
 *
 * Every call makes at most one bounded public request per requested class and
 * origin and keeps that page for ten minutes.  If a later refresh fails, the
 * last good page is returned with `cached:true`, `stale:true` and an
 * explanation.  With no good page the result is `state:'unavailable'`; the
 * module does not invent an empty timetable for a failed read.
 */
export function createCampusTransit(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const fetchImpl = typeof opts.fetch === 'function' ? opts.fetch : globalThis.fetch;
  const now = typeof opts.now === 'function' ? opts.now : Date.now;
  const cache = new Map();
  const inflight = new Map();

  function remember(key, entry) {
    if (cache.size >= MAX_CACHE_ENTRIES && !cache.has(key)) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(key, entry);
  }

  async function fetchSchedule(url, dayType) {
    const html = await fetchText(url, {
      fetch: fetchImpl,
      allowHosts: SOURCE_HOSTS,
      timeoutMs: FETCH_TIMEOUT_MS,
      maxBytes: MAX_BYTES
    });
    const parsed = parsePage(html, dayType);
    return {
      url,
      dayType,
      scheduleDate: parsed.scheduleDate,
      scheduleText: parsed.scheduleText,
      routes: parsed.routes,
      issues: parsed.issues,
      fetchedAt: nowValue(now)
    };
  }

  async function load(url, dayType, key) {
    const cached = cache.get(key);
    if (cached && nowValue(now) - cached.fetchedAt < FRESH_MS) {
      return { entry: cached, cached: true, stale: false, error: null };
    }
    const pending = inflight.get(key);
    if (pending) return pending;

    const request = fetchSchedule(url, dayType)
      .then((entry) => {
        remember(key, entry);
        return { entry, cached: false, stale: false, error: null };
      })
      .catch((error) => {
        if (cached) {
          return { entry: cached, cached: true, stale: true, error };
        }
        throw error;
      })
      .finally(() => {
        inflight.delete(key);
      });
    inflight.set(key, request);
    return request;
  }

  function buildSchedule({
    entry,
    cached,
    stale,
    error,
    parsedDate,
    fromCampus,
    toCampus,
    explicit
  }) {
    const { date, weekday, weekdayLabel, weekdayRuleDayType } = parsedDate;
    const basis = explicit ? 'explicit' : 'class';
    const warnings = [];
    for (const issue of entry.issues) {
      warnings.push({ code: 'partial_parse', message: issue });
    }
    if (stale) {
      warnings.push({
        code: 'stale_cache',
        message: `无法刷新官方时刻表，显示 ${isoFromEpoch(entry.fetchedAt)} 读取的缓存：${errorText(error)}`
      });
    }
    if (explicit && entry.dayType !== weekdayRuleDayType) {
      warnings.push({
        code: 'explicit_overrides_weekday',
        message: `指定 ${entry.dayType} 与按星期给出的 ${weekdayRuleDayType} 提示不同，已按指定类型返回`
      });
    }

    const base = {
      date,
      weekday,
      weekdayLabel,
      dayType: entry.dayType,
      weekdayRuleDayType,
      weekdayHint: {
        dayType: weekdayRuleDayType,
        basis: 'weekday-rule',
        exact: false
      },
      scheduleTypeBasis: basis,
      fromCampus,
      toCampus,
      source: sourceFromEntry(entry, basis),
      cached,
      stale,
      errorCode: stale ? (error?.code ?? 'REFRESH_FAILED') : null,
      error: stale ? errorText(error) : null,
      warnings
    };

    if (date < entry.scheduleDate) {
      return result({
        ...base,
        state: 'out_of_coverage',
        reason: 'before_schedule_date',
        message: `官方时刻表标注 ${entry.scheduleDate} 运行，不能据此断言更早的 ${date}`
      });
    }

    const selected = selectRoutes(entry.routes, fromCampus, toCampus);
    if (selected.length === 0) {
      const originRoutes = entry.routes.filter((route) => route.stops[0] === fromCampus);
      const reason = originRoutes.length === 0 ? 'no_origin_service' : 'no_route';
      return result({
        ...base,
        state: 'empty',
        reason,
        message:
          reason === 'no_origin_service'
            ? `官方时刻表没有以「${fromCampus}」为始发站的班次；本模块不推断中途站发车时间`
            : `官方时刻表中没有从「${fromCampus}」到「${toCampus}」的班次`
      });
    }

    return result({
      ...base,
      state: 'ok',
      routes: selected,
      departures: flattenDepartures(selected)
    });
  }

  async function read(query = {}) {
    const parsedDate = calendarDate(query?.date);
    if (!parsedDate) {
      return invalid('invalid_date', '日期必须是有效的 YYYY-MM-DD 公历日期');
    }
    const { date, weekday, weekdayLabel, weekdayRuleDayType } = parsedDate;
    const weekdayHint = {
      dayType: weekdayRuleDayType,
      basis: 'weekday-rule',
      exact: false
    };
    const fromCampus = normalizeCampus(query?.fromCampus);
    const toCampus = normalizeCampus(query?.toCampus);
    if (!fromCampus || !toCampus) {
      return invalid(
        'invalid_campus',
        '校区必须是东区、西区、南区或北区（也接受对应的“校区”写法）',
        {
          date,
          weekday,
          weekdayLabel,
          weekdayRuleDayType,
          weekdayHint,
          fromCampus,
          toCampus
        }
      );
    }
    if (fromCampus === toCampus) {
      return invalid('same_campus', '起点和终点不能是同一校区', {
        date,
        weekday,
        weekdayLabel,
        weekdayRuleDayType,
        weekdayHint,
        fromCampus,
        toCampus
      });
    }
    const requested = scheduleTypeFrom(query?.scheduleType ?? query?.dayType);
    if (requested === undefined) {
      return invalid(
        'invalid_schedule_type',
        'scheduleType 必须是 workday/工作日 或 holiday/节假日',
        {
          date,
          weekday,
          weekdayLabel,
          weekdayRuleDayType,
          weekdayHint,
          fromCampus,
          toCampus
        }
      );
    }

    if (requested) {
      const url = sourceUrl(requested, fromCampus);
      const key = `${requested}|${fromCampus}`;
      let loaded;
      try {
        loaded = await load(url, requested, key);
      } catch (error) {
        return result({
          state: 'unavailable',
          date,
          weekday,
          weekdayLabel,
          dayType: requested,
          weekdayRuleDayType,
          weekdayHint,
          scheduleTypeBasis: 'explicit',
          fromCampus,
          toCampus,
          source: emptySource(url, requested, 'explicit'),
          reason: 'source_unavailable',
          errorCode: error?.code ?? 'UNKNOWN',
          error: errorText(error),
          message: '官方班车时刻表暂时不可用，且没有可用的上次成功缓存'
        });
      }
      return buildSchedule({
        ...loaded,
        parsedDate,
        fromCampus,
        toCampus,
        explicit: true
      });
    }

    const dayTypes = ['workday', 'holiday'];
    const entries = await Promise.all(
      dayTypes.map(async (dayType) => {
        const url = sourceUrl(dayType, fromCampus);
        const key = `${dayType}|${fromCampus}`;
        try {
          const loaded = await load(url, dayType, key);
          return { dayType, url, loaded };
        } catch (error) {
          return { dayType, url, error };
        }
      })
    );

    const schedules = {};
    let lastError = null;
    for (const item of entries) {
      if (item.error) {
        lastError = item.error;
        schedules[item.dayType] = result({
          state: 'unavailable',
          date,
          weekday,
          weekdayLabel,
          dayType: item.dayType,
          weekdayRuleDayType,
          weekdayHint,
          scheduleTypeBasis: 'class',
          fromCampus,
          toCampus,
          source: emptySource(item.url, item.dayType, 'class'),
          reason: 'source_unavailable',
          errorCode: item.error?.code ?? 'UNKNOWN',
          error: errorText(item.error),
          message: `官方${item.dayType === 'workday' ? '工作日' : '节假日'}时刻表暂时不可用`
        });
      } else {
        schedules[item.dayType] = buildSchedule({
          ...item.loaded,
          parsedDate,
          fromCampus,
          toCampus,
          explicit: false
        });
      }
    }

    const states = dayTypes.map((dayType) => schedules[dayType].state);
    const common = {
      date,
      weekday,
      weekdayLabel,
      weekdayRuleDayType,
      weekdayHint,
      scheduleTypeBasis: 'unspecified',
      fromCampus,
      toCampus,
      schedules
    };

    if (states.every((state) => state === 'unavailable')) {
      return result({
        ...common,
        state: 'unavailable',
        reason: 'source_unavailable',
        errorCode: lastError?.code ?? 'SOURCE_UNAVAILABLE',
        error: lastError ? errorText(lastError) : null,
        message: '官方工作日和节假日时刻表均不可用，且没有可用的上次成功缓存'
      });
    }

    if (states.every((state) => state === 'out_of_coverage')) {
      const dates = [
        ...new Set(
          dayTypes
            .map((dayType) => schedules[dayType].source?.scheduleDate)
            .filter(Boolean)
        )
      ];
      return result({
        ...common,
        state: 'out_of_coverage',
        reason: 'before_schedule_date',
        message: `官方时刻表标注 ${dates.join(' / ') || '较晚日期'} 运行，不能据此断言更早的 ${date}`
      });
    }

    return result({
      ...common,
      state: 'needs_schedule_type',
      reason: 'schedule_type_required',
      message:
        '官方页面只提供工作日与节假日两套时刻表，且没有按日期生效的节假日/调休日历；请指定 scheduleType（workday/工作日 或 holiday/节假日），下面同时给出两类候选',
      warnings: [
        {
          code: 'schedule_type_required',
          message: '星期只能作为提示，不能确定法定节假日、调休、学期或寒暑假安排'
        }
      ]
    });
  }

  return { read };
}
