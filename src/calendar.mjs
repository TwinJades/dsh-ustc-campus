import { createHash } from 'node:crypto';
import ICAL from 'ical.js';

/** One day in milliseconds. */
export const DAY = 86_400_000;

const DISPLAY_TZ = 'Asia/Shanghai';
const MAX_CALENDAR_BYTES = 5 * 1024 * 1024;
const MAX_EVENTS = 5000;
const MAX_EVENT_JSON_BYTES = 256 * 1024;
const MAX_OCCURRENCES = 30_000;
const MAX_TEXT = 500;
const MAX_WARNINGS = 50;
const MAX_EXPAND_MS = 1500;


const EXAM_PATTERN =
  /(?:考试|考核|期末|期中|补考|重考|小测|测验|\bexam\b|\bmidterm\b|\bfinal\b|\bquiz\b)/i;

export class CalendarParseError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = 'CalendarParseError';
    this.code = 'CALENDAR_PARSE_FAILED';
  }
}

const dateFormat = new Intl.DateTimeFormat('en-US', {
  timeZone: DISPLAY_TZ,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

const zoneFormatters = new Map();

function partsObject(parts) {
  const out = {};
  for (const part of parts) {
    if (part.type !== 'literal') out[part.type] = part.value;
  }
  return out;
}

/**
 * The Asia/Shanghai calendar date of an instant.
 * @param {number} [ms]
 * @returns {string} YYYY-MM-DD
 */
export function shDate(ms = Date.now()) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) {
    throw new TypeError('shDate(ms) 需要一个有限的毫秒时间戳');
  }
  const p = partsObject(dateFormat.formatToParts(new Date(ms)));
  return `${p.year}-${p.month}-${p.day}`;
}

/**
 * Epoch milliseconds of midnight in the display timezone (Asia/Shanghai),
 * so week columns and all-day events agree with shDate.
 * @param {string} date
 * @returns {number}
 */
export function localMidnight(date) {
  if (typeof date !== 'string') {
    throw new TypeError('localMidnight 只接受 YYYY-MM-DD 字符串');
  }
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!match) {
    throw new TypeError('localMidnight 只接受 YYYY-MM-DD 字符串');
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1000) {
    throw new RangeError(`无效日期：${date}（年份不能早于 1000）`);
  }
  const daysInMonth =
    month >= 1 && month <= 12
      ? new Date(Date.UTC(year, month, 0)).getUTCDate()
      : 0;
  if (day < 1 || day > daysInMonth) {
    throw new RangeError(`无效日期：${date}`);
  }
  return wallToEpoch(year, month, day, 0, 0, 0, DISPLAY_TZ);
}

function zoneFormatter(tzid) {
  let formatter = zoneFormatters.get(tzid);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: tzid,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    zoneFormatters.set(tzid, formatter);
  }
  return formatter;
}

function isIanaZone(tzid) {
  try {
    zoneFormatter(tzid);
    return true;
  } catch {
    zoneFormatters.delete(tzid);
    return false;
  }
}

function zoneOffsetMs(epoch, tzid) {
  const p = partsObject(zoneFormatter(tzid).formatToParts(new Date(epoch)));
  const asUtc = Date.UTC(
    Number(p.year),
    Number(p.month) - 1,
    Number(p.day),
    Number(p.hour),
    Number(p.minute),
    Number(p.second),
  );
  return asUtc - Math.floor(epoch / 1000) * 1000;
}

function wallToEpoch(year, month, day, hour, minute, second, tzid) {
  if (tzid === 'UTC' || tzid === 'Etc/UTC' || tzid === 'GMT') {
    return Date.UTC(year, month - 1, day, hour, minute, second);
  }
  const guess = Date.UTC(year, month - 1, day, hour, minute, second);
  const first = zoneOffsetMs(guess, tzid);
  let epoch = guess - first;
  const secondOffset = zoneOffsetMs(epoch, tzid);
  if (secondOffset !== first) epoch = guess - secondOffset;
  return epoch;
}

const FIXED_OFFSET = /^(?:UTC|GMT)?\s*([+-])(\d{1,2})(?::?(\d{2}))?$/i;
const IANA_IN_PATH =
  /\/((?:Africa|America|Antarctica|Arctic|Asia|Atlantic|Australia|Europe|Indian|Pacific|Etc)\/[A-Za-z0-9_+\-/]+)$/;

function warn(warnings, message) {
  if (warnings.length < MAX_WARNINGS) warnings.push(message);
}

function resolveTzid(raw, warnings, warned) {
  const tzid = raw == null ? '' : String(raw).trim();
  if (!tzid) return { type: 'iana', tzid: DISPLAY_TZ };
  if (/^(?:Z|UTC|GMT|Etc\/UTC)$/i.test(tzid)) return { type: 'utc' };

  let candidate = tzid;
  if (candidate.startsWith('/')) {
    const found = IANA_IN_PATH.exec(candidate);
    if (found) candidate = found[1];
  }
  if (isIanaZone(candidate)) return { type: 'iana', tzid: candidate };

  const fixed = FIXED_OFFSET.exec(tzid);
  if (fixed) {
    let minutes = Number(fixed[2]) * 60 + (fixed[3] ? Number(fixed[3]) : 0);
    if (fixed[1] === '-') minutes = -minutes;
    return { type: 'fixed', offsetMs: minutes * 60_000 };
  }

  if (!warned.has(tzid)) {
    warned.add(tzid);
    warn(warnings, `未知时区 ${tzid}，按 ${DISPLAY_TZ} 处理`);
  }
  return { type: 'iana', tzid: DISPLAY_TZ };
}

function icsTimeToEpoch(time, tzid, warnings, warned) {
  if (!(time instanceof ICAL.Time)) return null;
  if (time.isDate) {
    return wallToEpoch(time.year, time.month, time.day, 0, 0, 0, DISPLAY_TZ);
  }
  const zoneId = time.zone && time.zone.tzid;
  if (zoneId && zoneId !== 'floating') return time.toUnixTime() * 1000;

  const resolved = resolveTzid(tzid, warnings, warned);
  if (resolved.type === 'utc') {
    return Date.UTC(
      time.year,
      time.month - 1,
      time.day,
      time.hour,
      time.minute,
      time.second,
    );
  }
  if (resolved.type === 'fixed') {
    return (
      Date.UTC(
        time.year,
        time.month - 1,
        time.day,
        time.hour,
        time.minute,
        time.second,
      ) - resolved.offsetMs
    );
  }
  return wallToEpoch(
    time.year,
    time.month,
    time.day,
    time.hour,
    time.minute,
    time.second,
    resolved.tzid,
  );
}

function textValue(value) {
  if (value == null) return '';
  const text = Array.isArray(value) ? value.join(', ') : String(value);
  return text.trim().slice(0, MAX_TEXT);
}

function numberValue(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : 0;
}

/**
 * The type that the calendar data itself declares.
 * Summary text is never used: an event without an explicit marker is untyped.
 * @returns {'course'|'exam'|null}
 */
function explicitKind(component) {
  let explicit;
  try {
    explicit = component.getFirstPropertyValue('x-ustc-kind');
  } catch {
    explicit = null;
  }
  if (explicit != null) {
    const value = String(explicit).trim().toLowerCase();
    if (value === 'exam' || value === '考试') return 'exam';
    if (value === 'course' || value === '课程') return 'course';
  }
  let categories = '';
  try {
    categories = component
      .getAllProperties('categories')
      .flatMap((prop) => prop.getValues().map(textValue))
      .join(' ');
  } catch {
    return null;
  }
  if (EXAM_PATTERN.test(categories)) return 'exam';
  if (/课程|\bcourse\b/i.test(categories)) return 'course';
  return null;
}
function isCancelled(component) {
  try {
    const status = textValue(component.getFirstPropertyValue('status')).toUpperCase();
    return status === 'CANCELLED' || status === 'CANCELED';
  } catch {
    return false;
  }
}

function isThisAndFuture(component) {
  try {
    const range = component.getFirstProperty('recurrence-id')?.getParameter('range');
    return (
      typeof range === 'string' && range.trim().toUpperCase() === 'THISANDFUTURE'
    );
  } catch {
    return false;
  }
}


function lastModifiedEpoch(component, warnings, warned) {
  for (const name of ['last-modified', 'dtstamp']) {
    const prop = component.getFirstProperty(name);
    if (!prop) continue;
    const value = prop.getFirstValue();
    const epoch = icsTimeToEpoch(value, prop.getParameter('tzid'), warnings, warned);
    if (epoch != null) return epoch;
  }
  return 0;
}

function synthesizeUid(component, startTime) {
  const basis = [
    startTime.toString(),
    textValue(component.getFirstPropertyValue('summary')),
    textValue(component.getFirstPropertyValue('location')),
    component.toString(),
  ].join('\u0000');
  return `generated-${createHash('sha1').update(basis).digest('hex').slice(0, 16)}`;
}

function versionBeats(a, b) {
  if (a.sequence !== b.sequence) return a.sequence > b.sequence;
  if (a.modified !== b.modified) return a.modified > b.modified;
  return a.order > b.order;
}

function newest(records) {
  let best = null;
  for (const record of records) {
    if (!best || versionBeats(record, best)) best = record;
  }
  return best;
}

function timezoneIdOf(component) {
  const tzid = component.getFirstPropertyValue('tzid');
  return typeof tzid === 'string' ? tzid.trim() : '';
}

function registerTimezonesScoped(components, warnings) {
  const previous = new Map();
  const touched = new Set();
  for (const component of components) {
    let tzid;
    try {
      tzid = timezoneIdOf(component);
    } catch {
      tzid = '';
    }
    if (!tzid) {
      warn(warnings, 'VTIMEZONE 缺少 TZID，已忽略');
      continue;
    }
    if (!previous.has(tzid)) {
      try {
        previous.set(
          tzid,
          ICAL.TimezoneService.has(tzid) ? ICAL.TimezoneService.get(tzid) : null,
        );
      } catch {
        warn(warnings, `时区 ${tzid} 的现有定义无法读取，已忽略该时区`);
        continue;
      }
    }
    try {
      ICAL.TimezoneService.register(component);
      touched.add(tzid);
    } catch {
      warn(warnings, `时区 ${tzid} 无法注册，已忽略`);
    }
  }
  return {
    restore() {
      for (const tzid of touched) {
        try {
          const prior = previous.get(tzid);
          if (prior) ICAL.TimezoneService.register(prior, tzid);
          else ICAL.TimezoneService.remove(tzid);
        } catch {
          // Best-effort restore; a valid Timezone instance should not fail.
        }
      }
    },
  };
}

function readEventRecord(component, index, warnings, warnedTzids) {
  let jcal;
  try {
    jcal = component.toJSON();
  } catch {
    warn(warnings, `第 ${index + 1} 个事件无法读取，已跳过`);
    return null;
  }
  if (Buffer.byteLength(JSON.stringify(jcal), 'utf8') > MAX_EVENT_JSON_BYTES) {
    warn(warnings, `第 ${index + 1} 个事件过大，已跳过`);
    return null;
  }

  let summary;
  let location;
  let uid;
  let recurrenceProp;
  let recurrenceEpoch;
  let cancelled;
  try {
    summary = textValue(component.getFirstPropertyValue('summary')) || '未命名日程';
    location = textValue(component.getFirstPropertyValue('location'));
    uid = textValue(component.getFirstPropertyValue('uid'));
    recurrenceProp = component.getFirstProperty('recurrence-id');
    recurrenceEpoch = recurrenceProp
      ? icsTimeToEpoch(
          recurrenceProp.getFirstValue(),
          recurrenceProp.getParameter('tzid'),
          warnings,
          warnedTzids,
        )
      : null;
    cancelled = isCancelled(component);
  } catch {
    warn(warnings, `第 ${index + 1} 个事件格式无效，已跳过`);
    return null;
  }

  let startProp = null;
  let startTime = null;
  let startEpoch = null;
  try {
    startProp = component.getFirstProperty('dtstart');
    startTime = startProp?.getFirstValue();
  } catch {
    startTime = null;
  }
  if (startTime instanceof ICAL.Time) {
    try {
      startEpoch = icsTimeToEpoch(
        startTime,
        startProp.getParameter('tzid'),
        warnings,
        warnedTzids,
      );
    } catch {
      startEpoch = null;
    }
  }
  if (startEpoch == null) {
    if (!(cancelled && recurrenceProp && recurrenceEpoch != null)) {
      warn(warnings, `第 ${index + 1} 个事件缺少有效 DTSTART，已跳过`);
      return null;
    }
  }

  if (!uid) {
    if (!(startTime instanceof ICAL.Time)) {
      warn(warnings, `第 ${index + 1} 个事件缺少 UID 和 DTSTART，已跳过`);
      return null;
    }
    uid = synthesizeUid(component, startTime);
  }

  if (isThisAndFuture(component)) {
    warn(
      warnings,
      `事件 ${uid} 使用 RANGE=THISANDFUTURE；仅应用该实例，后续实例的批量修改不受支持`,
    );
  }

  try {
    return {
      component,
      jcal,
      uid,
      recurrenceEpoch,
      sequence: numberValue(component.getFirstPropertyValue('sequence')),
      modified: lastModifiedEpoch(component, warnings, warnedTzids),
      order: index,
      summary,
      location,
      kind: explicitKind(component),
      allDay: startTime?.isDate === true,
      recurring:
        startTime instanceof ICAL.Time &&
        (component.hasProperty('rrule') || component.hasProperty('rdate')),
      cancelled,
    };
  } catch {
    warn(warnings, `第 ${index + 1} 个事件格式无效，已跳过`);
    return null;
  }
}


/**
 * Parse and validate an iCalendar document into a JSON-serializable value.
 * Throws CalendarParseError when the document cannot safely replace old data.
 * @param {string} text
 */
export function parseCalendar(text) {
  if (typeof text !== 'string') {
    throw new CalendarParseError('日历内容必须是字符串');
  }
  let source = text;
  if (source.charCodeAt(0) === 0xfeff) source = source.slice(1);
  if (!source.trim()) throw new CalendarParseError('日历内容为空');
  if (Buffer.byteLength(source, 'utf8') > MAX_CALENDAR_BYTES) {
    throw new CalendarParseError('日历文件超过 5 MB 限制');
  }

  let root;
  try {
    root = new ICAL.Component(ICAL.parse(source));
  } catch (error) {
    throw new CalendarParseError(
      `无法解析 iCalendar：${error?.message || error}`,
      { cause: error },
    );
  }
  if (!root || root.name !== 'vcalendar') {
    throw new CalendarParseError('不是有效的 VCALENDAR 日历');
  }

  const warnings = [];
  const warnedTzids = new Set();
  const timezoneComponents = root.getAllSubcomponents('vtimezone');
  const timezoneScope = registerTimezonesScoped(timezoneComponents, warnings);

  try {
    const vevents = root.getAllSubcomponents('vevent');
    if (vevents.length > MAX_EVENTS) {
      throw new CalendarParseError(`事件数量超过 ${MAX_EVENTS} 条限制`);
    }
    if (vevents.length === 0) {
      throw new CalendarParseError('日历中没有事件（VEVENT）');
    }

    const records = [];
    for (let index = 0; index < vevents.length; index += 1) {
      const record = readEventRecord(vevents[index], index, warnings, warnedTzids);
      if (record) records.push(record);
    }
    if (records.length === 0) {
      throw new CalendarParseError('日历中没有可识别的事件');
    }

    const groups = new Map();
    for (const record of records) {
      let group = groups.get(record.uid);
      if (!group) {
        group = { uid: record.uid, masters: [], exceptions: new Map() };
        groups.set(record.uid, group);
      }
      if (record.recurrenceEpoch == null) {
        group.masters.push(record);
      } else {
        const key = String(record.recurrenceEpoch);
        const previous = group.exceptions.get(key);
        if (!previous || versionBeats(record, previous)) {
          group.exceptions.set(key, record);
        }
      }
    }

    const series = [];
    const events = [];
    for (const group of groups.values()) {
      const master = newest(group.masters);
      if (master) {
        if (master.cancelled) {
          warn(warnings, `已跳过已取消的事件：${master.summary}`);
          continue;
        }
        const exceptions = [...group.exceptions.values()].sort(
          (a, b) => a.recurrenceEpoch - b.recurrenceEpoch,
        );
        series.push({
          uid: group.uid,
          master: master.jcal,
          exceptions: exceptions.map((record) => record.jcal),
        });
        events.push({
          uid: master.uid,
          kind: master.kind,
          title: master.summary,
          location: master.location,
          allDay: master.allDay,
          recurring: master.recurring,
        });
        continue;
      }
      // An export may contain only detached instances; treat each as a one-off.
      for (const record of [...group.exceptions.values()].sort(
        (a, b) => a.recurrenceEpoch - b.recurrenceEpoch,
      )) {
        if (record.cancelled) {
          warn(warnings, `已跳过已取消的单独实例：${record.summary}`);
          continue;
        }
        series.push({ uid: group.uid, master: record.jcal, exceptions: [] });
        events.push({
          uid: record.uid,
          kind: record.kind,
          title: record.summary,
          location: record.location,
          allDay: record.allDay,
          recurring: false,
        });
      }
    }

    if (series.length === 0) {
      throw new CalendarParseError('日历中没有可显示的日程（事件均已取消或无效）');
    }

    return {
      version: 1,
      prodId: textValue(root.getFirstPropertyValue('prodid')) || null,
      calendarName: textValue(root.getFirstPropertyValue('x-wr-calname')) || null,
      events,
      series,
      timezones: timezoneComponents.map((tz) => tz.toJSON()),
      warnings,
      eventCount: series.length,
    };
  } finally {
    timezoneScope.restore();
  }
}

function eventEndEpoch(event, startEpoch, warnings, warned) {
  const endProp = event.component.getFirstProperty('dtend');
  if (endProp) {
    const epoch = icsTimeToEpoch(
      endProp.getFirstValue(),
      endProp.getParameter('tzid'),
      warnings,
      warned,
    );
    if (epoch != null) return Math.max(startEpoch, epoch);
  }
  const duration = event.duration;
  if (duration && typeof duration.toSeconds === 'function') {
    const seconds = duration.toSeconds();
    if (Number.isFinite(seconds) && seconds >= 0) {
      return startEpoch + seconds * 1000;
    }
  }
  return event.startDate?.isDate ? startEpoch + DAY : startEpoch;
}

function exceptionEndEpoch(event, startEpoch, masterDuration, warnings, warned) {
  const endProp = event.component.getFirstProperty('dtend');
  if (endProp) {
    const epoch = icsTimeToEpoch(
      endProp.getFirstValue(),
      endProp.getParameter('tzid'),
      warnings,
      warned,
    );
    if (epoch != null) return Math.max(startEpoch, epoch);
  }
  const duration = event.duration;
  if (duration && typeof duration.toSeconds === 'function') {
    const seconds = duration.toSeconds();
    if (seconds > 0) return startEpoch + seconds * 1000;
  }
  return startEpoch + masterDuration;
}

function overlaps(entryStart, entryEnd, windowStart, windowEnd) {
  if (entryStart === entryEnd) {
    return entryStart >= windowStart && entryStart < windowEnd;
  }
  return entryStart < windowEnd && entryEnd > windowStart;
}
function isExcluded(component, time) {
  for (const prop of component.getAllProperties('exdate')) {
    for (const value of prop.getValues()) {
      if (!(value instanceof ICAL.Time)) continue;
      if (value.isDate !== time.isDate) {
        if (
          value.year === time.year &&
          value.month === time.month &&
          value.day === time.day
        ) {
          return true;
        }
      } else if (value.compare(time) === 0) {
        return true;
      }
    }
  }
  return false;
}

function occurrenceId(source, uid, keyEpoch) {
  const digest = createHash('sha1')
    .update(`${source}\u0000${uid}\u0000${keyEpoch}`)
    .digest('hex');
  return `evt_${digest.slice(0, 16)}`;
}

/**
 * Expand a parsed calendar into concrete entries inside [start, end).
 *
 * `kind` is the user's import type. When it is `course` or `exam`, entries
 * whose calendar data explicitly declares the other type are dropped, while
 * untyped entries (and exceptions) take that kind. `all` (or omitting it)
 * keeps both explicit types; untyped entries then keep `kind: null`.
 * Summary text is never inspected.
 *
 * `report` is mutated with warnings and whether count or elapsed expansion
 * limits were hit. `now`/`maxMs` override the clock and elapsed budget.
 * @param {ReturnType<typeof parseCalendar>} parsed
 * @param {{start?: number, end?: number, kind?: 'course'|'exam'|'all'|null, source?: string, report?: {warnings?: string[], truncated?: boolean}, now?: () => number, maxMs?: number}} [options]
 */
export function calendarEntries(parsed, options = {}) {
  if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.series)) {
    throw new TypeError('parseCalendar 返回的日历对象无效');
  }
  const {
    start = -Infinity,
    end = Infinity,
    kind = null,
    source = '',
    report = null,
    now = Date.now,
    maxMs = MAX_EXPAND_MS,
  } = options ?? {};
  if (typeof start !== 'number' || Number.isNaN(start)) {
    throw new TypeError('calendarEntries 的 start 必须是毫秒时间戳');
  }
  if (typeof end !== 'number' || Number.isNaN(end)) {
    throw new TypeError('calendarEntries 的 end 必须是毫秒时间戳');
  }
  if (end < start) {
    throw new RangeError('calendarEntries 的结束时间不能早于开始时间');
  }
  if (kind != null && kind !== 'all' && kind !== 'course' && kind !== 'exam') {
    throw new TypeError('calendarEntries 的 kind 只能是 course、exam 或 all');
  }
  if (typeof now !== 'function') {
    throw new TypeError('calendarEntries 的 now 必须是返回毫秒时间戳的函数');
  }
  const sourceLabel = typeof source === 'string' ? source : String(source ?? '');
  const requestedKind = kind === 'course' || kind === 'exam' ? kind : null;
  const timeBudget = Number.isFinite(maxMs) && maxMs > 0 ? maxMs : Infinity;
  const deadline = now() + timeBudget;
  const timeExceeded = () => timeBudget !== Infinity && now() >= deadline;

  if (report && typeof report === 'object') {
    if (!Array.isArray(report.warnings)) report.warnings = [];
  }
  const warnings = report?.warnings ?? [];
  const note = (message) => warn(warnings, message);
  let truncated = Boolean(report?.truncated);
  let truncationNoted = false;
  const markTruncated = (
    message = `递归展开达到 ${MAX_OCCURRENCES} 次上限，结果可能不完整`,
  ) => {
    truncated = true;
    if (truncationNoted) return;
    truncationNoted = true;
    note(message);
  };
  const markTimedOut = () => markTruncated('展开超过时间预算，结果可能不完整');
  let recurrenceBudget = MAX_OCCURRENCES;
  const warnedTzids = new Set();

  const timezoneComponents = [];
  for (const jcal of parsed.timezones ?? []) {
    try {
      timezoneComponents.push(new ICAL.Component(jcal));
    } catch {
      note('日历包含无法读取的时区定义，已忽略');
    }
  }
  const timezoneScope = registerTimezonesScoped(timezoneComponents, warnings);

  try {
    const entries = [];

    for (const series of parsed.series) {
      if (timeExceeded()) {
        markTimedOut();
        break;
      }
      if (!series || !Array.isArray(series.master)) {
        note('日历包含无效的事件序列，已跳过');
        continue;
      }
      const seriesUid = typeof series.uid === 'string' ? series.uid : '';

      let masterComponent;
      try {
        masterComponent = new ICAL.Component(series.master);
      } catch {
        note(`事件 ${seriesUid} 的主记录无法读取，已跳过`);
        continue;
      }
      if (isCancelled(masterComponent)) {
        note(`已跳过已取消的事件：${seriesUid}`);
        continue;
      }
      let masterKind = null;
      try {
        masterKind = explicitKind(masterComponent);
      } catch {
        masterKind = null;
      }
      const seriesKind = masterKind ?? requestedKind;
      const recurringSeries =
        masterComponent.hasProperty('rrule') ||
        masterComponent.hasProperty('rdate');
      const hasExceptions =
        Array.isArray(series.exceptions) && series.exceptions.length > 0;
      if (
        !hasExceptions &&
        requestedKind &&
        masterKind &&
        masterKind !== requestedKind
      ) {
        continue;
      }

      let master;
      try {
        master = new ICAL.Event(masterComponent);
      } catch {
        note(`事件 ${seriesUid} 的主记录格式无效，已跳过`);
        continue;
      }

      let startProp;
      let startTime;
      try {
        startProp = masterComponent.getFirstProperty('dtstart');
        startTime = startProp?.getFirstValue();
      } catch {
        startTime = null;
      }
      if (!(startTime instanceof ICAL.Time)) {
        note(`事件 ${seriesUid} 缺少有效 DTSTART，已跳过`);
        continue;
      }
      const startTzid = startProp.getParameter('tzid') ?? null;
      let masterStart;
      try {
        masterStart = icsTimeToEpoch(
          startTime,
          startTzid,
          warnings,
          warnedTzids,
        );
      } catch {
        masterStart = null;
      }
      if (masterStart == null) {
        note(`事件 ${seriesUid} 的 DTSTART 无法换算为时间，已跳过`);
        continue;
      }

      let masterEnd;
      try {
        masterEnd = eventEndEpoch(master, masterStart, warnings, warnedTzids);
      } catch {
        masterEnd = masterStart;
        note(`事件 ${seriesUid} 的结束时间无效，按零时长处理`);
      }
      const masterDuration = Math.max(0, masterEnd - masterStart);
      if (
        !recurringSeries &&
        !hasExceptions &&
        !overlaps(masterStart, masterEnd, start, end)
      ) {
        continue;
      }
      let masterTitle = '未命名日程';
      let masterLocation = '';
      try {
        masterTitle = textValue(master.summary) || '未命名日程';
        masterLocation = textValue(master.location);
      } catch {
        note(`事件 ${seriesUid} 的标题或地点无法读取，已使用默认值`);
      }
      const masterAllDay = startTime.isDate;
      const seen = new Set();

      // Match overrides by absolute instant, not by a timezone-formatted key.
      const exceptions = new Map();
      for (const jcal of series.exceptions ?? []) {
        if (timeExceeded()) {
          markTimedOut();
          break;
        }
        let component;
        try {
          component = new ICAL.Component(jcal);
        } catch {
          note(`事件 ${seriesUid} 的一个例外无法读取，已忽略`);
          continue;
        }
        const recurrenceProp = component.getFirstProperty('recurrence-id');
        let recurrenceTime;
        try {
          recurrenceTime = recurrenceProp?.getFirstValue();
        } catch {
          recurrenceTime = null;
        }
        if (!(recurrenceTime instanceof ICAL.Time)) {
          note(`事件 ${seriesUid} 的一个例外缺少 RECURRENCE-ID，已忽略`);
          continue;
        }
        let keyEpoch;
        try {
          keyEpoch = icsTimeToEpoch(
            recurrenceTime,
            recurrenceProp.getParameter('tzid'),
            warnings,
            warnedTzids,
          );
        } catch {
          keyEpoch = null;
        }
        if (keyEpoch == null) {
          note(`事件 ${seriesUid} 的一个例外时间无效，已忽略`);
          continue;
        }
        if (isCancelled(component)) {
          exceptions.set(keyEpoch, { component, event: null, cancelled: true });
          continue;
        }
        let event;
        try {
          event = new ICAL.Event(component);
        } catch {
          note(`事件 ${seriesUid} 的一个例外格式无效，已忽略`);
          continue;
        }
        exceptions.set(keyEpoch, { component, event, cancelled: false });
      }

      const push = (item, actualStart, actualEnd, keyEpoch) => {
        if (seen.has(keyEpoch)) return;
        seen.add(keyEpoch);
        if (!overlaps(actualStart, actualEnd, start, end)) return;
        let title = masterTitle;
        let location = masterLocation;
        let entryKind = seriesKind;
        try {
          title = textValue(item.summary) || masterTitle;
          location = textValue(item.location) || masterLocation;
          entryKind =
            (item.component === masterComponent
              ? masterKind
              : explicitKind(item.component)) ?? seriesKind;
        } catch {
          note(`事件 ${seriesUid} 的一个实例标题无法读取，已使用默认值`);
        }
        if (requestedKind && entryKind !== requestedKind) return;
        entries.push({
          id: occurrenceId(sourceLabel, seriesUid, keyEpoch),
          uid: seriesUid,
          kind: entryKind,
          title,
          location,
          start: actualStart,
          end: actualEnd,
          allDay: Boolean(item.startDate?.isDate ?? masterAllDay),
          source: sourceLabel,
        });
      };

      const pushException = (entry, keyEpoch) => {
        if (seen.has(keyEpoch)) return;
        if (entry.cancelled) {
          seen.add(keyEpoch);
          return;
        }
        const item = entry.event;
        const exceptionStartProp = entry.component.getFirstProperty('dtstart');
        let actualStart;
        try {
          actualStart = icsTimeToEpoch(
            item.startDate,
            exceptionStartProp?.getParameter('tzid') ?? null,
            warnings,
            warnedTzids,
          );
        } catch {
          actualStart = null;
        }
        if (actualStart == null) {
          note(`事件 ${seriesUid} 的一个例外开始时间无效，已忽略`);
          return;
        }
        let actualEnd;
        try {
          actualEnd = exceptionEndEpoch(
            item,
            actualStart,
            masterDuration,
            warnings,
            warnedTzids,
          );
        } catch {
          note(`事件 ${seriesUid} 的一个例外结束时间无效，已忽略`);
          return;
        }
        push(item, actualStart, actualEnd, keyEpoch);
      };

      const pushMasterOccurrence = (
        baseStart,
        actualStart = baseStart,
        actualEnd = actualStart + masterDuration,
      ) => {
        const override = exceptions.get(baseStart);
        if (override) {
          pushException(override, baseStart);
          return;
        }
        push(master, actualStart, actualEnd, baseStart);
      };

      if (
        masterComponent.hasProperty('rdate') &&
        !masterComponent.hasProperty('rrule')
      ) {
        let excluded = false;
        try {
          excluded = isExcluded(masterComponent, startTime);
        } catch {
          note(`事件 ${seriesUid} 的 EXDATE 无法读取，已按未排除处理`);
        }
        if (!excluded) {
          pushMasterOccurrence(masterStart, masterStart, masterEnd);
        }
      }

      if (master.isRecurring()) {
        if (recurrenceBudget <= 0) {
          markTruncated();
        } else {
          let expansion;
          try {
            expansion = new ICAL.RecurExpansion({
              component: masterComponent,
              dtstart: startTime.clone(),
            });
          } catch {
            note(`事件 ${seriesUid} 的重复规则无法展开，已只保留开始时间`);
            expansion = null;
          }

          if (expansion) {
            let occurrence = null;
            let finished = false;
            let beyondWindow = false;
            while (recurrenceBudget > 0) {
              if (timeExceeded()) {
                markTimedOut();
                finished = true;
                break;
              }
              try {
                occurrence = expansion.next();
              } catch {
                note(`事件 ${seriesUid} 的重复规则无法继续展开`);
                markTruncated();
                finished = true;
                break;
              }
              if (!occurrence) {
                finished = true;
                break;
              }
              recurrenceBudget -= 1;
              let baseStart;
              try {
                baseStart = icsTimeToEpoch(
                  occurrence,
                  startTzid,
                  warnings,
                  warnedTzids,
                );
              } catch {
                baseStart = null;
              }
              if (baseStart == null) {
                note(`事件 ${seriesUid} 的一个重复实例时间无效，已跳过`);
                continue;
              }
              if (baseStart >= end) {
                beyondWindow = true;
                break;
              }
              pushMasterOccurrence(baseStart);
            }

            if (!finished && !beyondWindow) {
              let more = null;
              try {
                more = expansion.next();
              } catch {
                more = true;
              }
              if (more) {
                let moreStart = null;
                if (more instanceof ICAL.Time) {
                  try {
                    moreStart = icsTimeToEpoch(
                      more,
                      startTzid,
                      warnings,
                      warnedTzids,
                    );
                  } catch {
                    moreStart = null;
                  }
                }
                if (moreStart == null || moreStart < end) {
                  markTruncated();
                }
              }
            }
          } else {
            push(master, masterStart, masterEnd, masterStart);
          }
        }
      } else {
        pushMasterOccurrence(masterStart, masterStart, masterEnd);
      }

      for (const [keyEpoch, entry] of exceptions) {
        pushException(entry, keyEpoch);
      }
    }

    entries.sort(
      (a, b) =>
        a.start - b.start ||
        a.end - b.end ||
        (a.title < b.title ? -1 : a.title > b.title ? 1 : 0) ||
        (a.uid < b.uid ? -1 : a.uid > b.uid ? 1 : 0),
    );
    return entries;
  } finally {
    timezoneScope.restore();
    if (report && typeof report === 'object') {
      report.truncated = truncated;
    }
  }
}
