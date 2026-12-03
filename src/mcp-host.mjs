/**
 * Host-side bridge between the Desktop host and the stdio MCP server.
 *
 * It registers one MCP child with the host's MCP manager and exposes a random
 * local named pipe to that child.  The pipe is an explicit operation registry:
 * every request names one known operation and carries a random capability
 * token.  There is no generic proxy.  The current operations are:
 *
 *   school-status    fixed-shape login/availability summary (no timetable)
 *   school-timetable bounded official timetable rows for exact dates
 *   calendar-list    bounded local agenda / local items
 *   calendar-edit    create, update, remove or restore a local item
 *
 * Future authorized operations (Blackboard assignments, venue booking, ...)
 * must be added to `createHostHandlers` one by one, with their own validation
 * and their own output whitelist.  Never forward arbitrary operations.
 *
 * No TCP port is opened.  No student id, session token, credential or raw
 * upstream error text is ever sent over the pipe or to the model.
 */

import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { DAY, localMidnight, shDate } from './calendar.mjs';
import { sanitizeText } from './public-fetch.mjs';
import { CampusInputError } from './state.mjs';
import { BbError } from './bb.mjs';
import { GradesError } from './grades.mjs';
import { ExamsError } from './exams.mjs';
import { libraryPlanLink } from './result-links.mjs';

const SOURCE_URL = 'https://jw.ustc.edu.cn/for-std/course-table';
const IPC_MAX_REQUEST_BYTES = 16 * 1024;
const IPC_TIMEOUT_MS = 70_000;
const SUMMARY_TIMEOUT_MS = 45_000;
const UPLOAD_TIMEOUT_MS = 60_000;
const MAX_COUNT = 1_000_000;
const RANGE_LIMIT_DAYS = 31;
const MAX_TIMETABLE_ENTRIES = 1_000;
const MAX_LIST_ENTRIES = 400;
const MAX_UNSCHEDULED = 200;
const MAX_HIDDEN = 100;
const MAX_LIST_NOTES = 500;
const MAX_WARNINGS = 12;
const TIMETABLE_WARNING_RE = /^(?:date_mapping_missing|week_date_mapping_missing|custom_dates_not_expanded|activity_shape_unverified|no_mapped_dates_in_range)(?::\d+)?$/;
const MAX_EPOCH = 4_102_444_800_000; // 2100-01-01T00:00:00Z
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const ITEM_KINDS = new Set(['course', 'exam', 'event', 'task', 'note']);
const EDIT_ACTIONS = new Set(['create', 'update', 'remove', 'restore']);
const EDIT_KEYS = [
  'action',
  'id',
  'kind',
  'title',
  'date',
  'startTime',
  'endTime',
  'location',
  'notes',
  'done'
];

const STATUS_MESSAGES = Object.freeze({
  ok: '教务课表状态可用；本工具只报告状态，不返回课表内容。',
  pending: '请在打开的独立浏览器窗口完成统一身份认证。',
  'not-configured': '尚未配置教务课表连接。',
  'signed-out': '教务登录已失效，需要本人重新授权。',
  unavailable: '暂时无法读取教务课表状态。',
  error: '教务课表状态读取失败。'
});

const STATUS_ALIASES = new Map([
  ['ok', 'ok'],
  ['ready', 'ok'],
  ['connected', 'ok'],
  ['signed-in', 'ok'],
  ['signed_in', 'ok'],
  ['logged-in', 'ok'],
  ['logged_in', 'ok'],
  ['active', 'ok'],
  ['pending', 'pending'],
  ['verifying', 'pending'],
  ['not-configured', 'not-configured'],
  ['not_configured', 'not-configured'],
  ['unconfigured', 'not-configured'],
  ['missing', 'not-configured'],
  ['signed-out', 'signed-out'],
  ['signed_out', 'signed-out'],
  ['logged-out', 'signed-out'],
  ['logged_out', 'signed-out'],
  ['unauthenticated', 'signed-out'],
  ['expired', 'signed-out'],
  ['unauthorized', 'signed-out'],
  ['unavailable', 'unavailable'],
  ['unknown', 'unavailable'],
  ['offline', 'unavailable'],
  ['network-error', 'unavailable'],
  ['network_error', 'unavailable'],
  ['error', 'error'],
  ['failed', 'error'],
  ['invalid', 'error']
]);

const TIMETABLE_STATES = new Map([
  ['ok', 'ok'],
  ['connected', 'ok'],
  ['pending', 'pending'],
  ['signed-out', 'signed-out'],
  ['signed_out', 'signed-out'],
  ['expired', 'signed-out'],
  ['not-configured', 'not-configured'],
  ['not_configured', 'not-configured'],
  ['unavailable', 'unavailable'],
  ['unknown', 'unavailable'],
  ['closed', 'unavailable'],
  ['error', 'error'],
  ['failed', 'error']
]);

const PLUGIN_ROOT = dirname(fileURLToPath(import.meta.url));
const SERVER_SCRIPT = join(PLUGIN_ROOT, 'mcp.mjs');

/** A validation failure whose short Chinese message is safe to relay. */
function publicError(message) {
  const error = new Error(message);
  error.publicMessage = message;
  return error;
}

/**
 * Reduce any school summary to the four safe keys the model may see.  Course
 * titles, teachers, rooms, credentials and upstream error text are discarded.
 */
export function normalizeSchoolStatus(raw) {
  let status = null;
  if (raw && typeof raw === 'object') {
    const named = typeof raw.state === 'string'
      ? raw.state.trim().toLowerCase()
      : typeof raw.status === 'string'
        ? raw.status.trim().toLowerCase()
        : '';
    status = STATUS_ALIASES.get(named) ?? null;
    if (!status) {
      if (raw.configured === false || raw.hasAccount === false) status = 'not-configured';
      else if (raw.authenticated === false || raw.signedIn === false || raw.loggedIn === false) status = 'signed-out';
      else if (raw.connected === false || raw.available === false) status = 'unavailable';
      else status = 'unavailable';
    }
  } else {
    status = 'unavailable';
  }

  const candidate = raw && typeof raw === 'object'
    ? raw.count ?? raw.courseCount ?? raw.coursesCount ?? raw.classCount
    : null;
  const count = status === 'ok' && Number.isSafeInteger(candidate) && candidate >= 0 && candidate <= MAX_COUNT
    ? candidate
    : null;

  return { status, count, source: SOURCE_URL, message: STATUS_MESSAGES[status] };
}

function tokenMatches(expected, actual) {
  if (typeof expected !== 'string' || typeof actual !== 'string' || !expected) return false;
  const left = Buffer.from(expected, 'utf8');
  const right = Buffer.from(actual, 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = publicError('请求超时，请稍后重试。');
      error.code = 'IPC_TIMEOUT';
      reject(error);
    }, ms);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function exactDate(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!DATE_RE.test(text)) return null;
  try {
    localMidnight(text);
    return text;
  } catch {
    return null;
  }
}

function boundedRange(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw publicError('日期区间格式无效');
  }
  const from = exactDate(raw.from);
  const through = exactDate(raw.through);
  if (!from || !through) throw publicError('日期须为有效的 YYYY-MM-DD');
  const start = localMidnight(from);
  const end = localMidnight(through);
  if (end < start) throw publicError('结束日期不能早于开始日期');
  if (end - start >= RANGE_LIMIT_DAYS * DAY) throw publicError('请选择不超过 31 天的日期区间');
  return { from, through };
}

function clockText(raw) {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  return TIME_RE.test(text) ? text : null;
}

function epochValue(raw) {
  return Number.isSafeInteger(raw) && raw >= 0 && raw <= MAX_EPOCH ? raw : null;
}

function minutesOf(clock) {
  const [hour, minute] = clock.split(':').map(Number);
  return hour * 60 + minute;
}

function warningList(raw, accept = null) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const warnings = [];
  for (const value of raw) {
    const text = sanitizeText(value, 160);
    if (!text || seen.has(text) || (accept && !accept(text))) continue;
    seen.add(text);
    warnings.push(text);
    if (warnings.length >= MAX_WARNINGS) break;
  }
  return warnings;
}

function knownKind(raw) {
  return typeof raw === 'string' && ITEM_KINDS.has(raw) ? raw : 'event';
}

function sourceText(raw, fallback = '本地') {
  const text = sanitizeText(raw, 160);
  if (text && !/^https?:\/\//i.test(text)) return text;
  return fallback;
}

/** Whitelist one official timetable row. Internal ids and units are dropped. */
function timetableEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const title = sanitizeText(raw.title, 200);
  const date = exactDate(raw.date);
  if (!title || !date) return null;

  const startTime = clockText(raw.startTime ?? (typeof raw.start === 'string' ? raw.start : null));
  const endTime = clockText(raw.endTime ?? (typeof raw.end === 'string' ? raw.end : null));
  let start = Number.isFinite(raw.start) ? epochValue(raw.start) : null;
  let end = Number.isFinite(raw.end) ? epochValue(raw.end) : null;
  const midnight = localMidnight(date);
  if (start == null && startTime) start = midnight + minutesOf(startTime) * 60_000;
  if (end == null && endTime) end = midnight + minutesOf(endTime) * 60_000;
  if (start != null && end != null && end < start) end = start;

  const composite = [raw.campus, raw.building, raw.room]
    .map((value) => sanitizeText(value, 120))
    .filter(Boolean)
    .join(' ');
  const location = sanitizeText(raw.location, 200) || sanitizeText(composite, 200);
  const allDay = raw.allDay === true || startTime == null;
  const time = startTime ? (endTime ? `${startTime}–${endTime}` : startTime) : null;

  return {
    title,
    date,
    startTime,
    endTime,
    time,
    start,
    end,
    allDay,
    location,
    kind: raw.kind === 'exam' ? 'exam' : 'course',
    source: '学校教务'
  };
}

/** Normalize the official agenda view before it crosses the pipe. */
export function normalizeSchoolTimetable(raw, from, through) {
  const range = { from, through };
  const state = TIMETABLE_STATES.get(
    raw && typeof raw === 'object' ? String(raw.state ?? '').trim().toLowerCase() : ''
  ) ?? 'unavailable';
  const base = {
    state,
    ...range,
    timezone: 'Asia/Shanghai',
    source: SOURCE_URL,
    complete: false,
    entries: [],
    truncated: false,
    warnings: []
  };
  if (state !== 'ok' || !raw || typeof raw !== 'object') return base;

  const source = Array.isArray(raw.entries) ? raw.entries : [];
  const entries = [];
  for (const item of source.slice(0, MAX_TIMETABLE_ENTRIES)) {
    const entry = timetableEntry(item);
    if (entry) entries.push(entry);
  }
  entries.sort((a, b) => {
    if (a.date !== b.date) return a.date < b.date ? -1 : 1;
    return (a.start ?? 0) - (b.start ?? 0);
  });
  return {
    ...base,
    complete: raw.complete === true,
    entries,
    truncated: raw.truncated === true || source.length > entries.length,
    warnings: warningList(raw.warnings, (text) => TIMETABLE_WARNING_RE.test(text))
  };
}

function emptyTimetable(from, through, state) {
  return normalizeSchoolTimetable({ state }, from, through);
}

function calendarEntry(raw, from, through) {
  if (!raw || typeof raw !== 'object' || raw.school === true) return null;
  const id = sanitizeText(raw.id, 200);
  if (!id) return null;
  const start = epochValue(raw.start);
  const end = epochValue(raw.end) ?? start;
  const date = exactDate(raw.date) ?? (start != null ? shDate(start) : null);
  if (!date || date < from || date > through) return null;
  const time = sanitizeText(raw.time, 24) || null;
  const entry = {
    id,
    kind: knownKind(raw.kind),
    title: sanitizeText(raw.title, 200),
    date,
    start,
    end,
    time,
    allDay: raw.allDay === true,
    location: sanitizeText(raw.location, 200),
    notes: sanitizeText(raw.notes, MAX_LIST_NOTES),
    source: sourceText(raw.source, '本地日程')
  };
  if (typeof raw.done === 'boolean') entry.done = raw.done;
  if (raw.personal === true) entry.personal = true;
  if (raw.saved === true) entry.saved = true;
  return entry;
}

function itemSummary(raw, notesLimit = 2_000) {
  if (!raw || typeof raw !== 'object') return null;
  const id = sanitizeText(raw.id, 200);
  const title = sanitizeText(raw.title, 200);
  if (!id || !title) return null;
  const item = {
    id,
    kind: knownKind(raw.kind),
    title,
    date: exactDate(raw.date),
    startTime: clockText(raw.startTime),
    endTime: clockText(raw.endTime),
    location: sanitizeText(raw.location, 200),
    notes: sanitizeText(raw.notes, notesLimit),
    done: raw.done === true,
    source: sourceText(raw.source, '本地日程')
  };
  return item;
}

function hiddenSummary(raw) {
  if (!raw || typeof raw !== 'object' || raw.school === true) return null;
  const id = sanitizeText(raw.id, 200);
  if (!id) return null;
  const start = epochValue(raw.start);
  return {
    id,
    kind: knownKind(raw.kind),
    title: sanitizeText(raw.title, 200),
    date: exactDate(raw.date),
    start,
    end: epochValue(raw.end) ?? start,
    allDay: raw.allDay === true,
    hiddenAt: epochValue(raw.hiddenAt),
    restorable: true
  };
}

function importedSummary(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = sanitizeText(raw.id, 200);
  if (!id) return null;
  return {
    id,
    label: sanitizeText(raw.label, 160),
    kind: raw.kind === 'exam' ? 'exam' : 'course',
    demo: raw.demo === true,
    truncated: raw.truncated === true,
    warnings: warningList(raw.warnings)
  };
}

function unavailableCalendar(raw) {
  const range = {
    from: exactDate(raw?.from) ?? null,
    through: exactDate(raw?.through) ?? null
  };
  return {
    state: 'unavailable',
    ...range,
    timezone: 'Asia/Shanghai',
    entries: [],
    unscheduled: [],
    hidden: [],
    imported: [],
    truncated: false,
    warnings: []
  };
}

function calendarList(campus, raw) {
  const { from, through } = boundedRange(raw);
  const keyword = typeof raw.keyword === 'string' ? raw.keyword.trim().slice(0, 120) : '';
  const agenda = campus.agenda({ from, through, includeDemo: raw.includeDemo === true });
  const found = campus.findItems({ keyword });
  const needle = keyword.toLowerCase();
  const matches = (item) => {
    if (!needle) return true;
    return `${item.title ?? ''} ${item.location ?? ''} ${item.notes ?? ''} ${item.date ?? ''} ${item.source ?? ''}`
      .toLowerCase()
      .includes(needle);
  };

  const sourceEntries = Array.isArray(agenda.entries) ? agenda.entries : [];
  const entries = [];
  for (const item of sourceEntries) {
    if (item?.school === true || !matches(item)) continue;
    const entry = calendarEntry(item, from, through);
    if (entry) entries.push(entry);
    if (entries.length >= MAX_LIST_ENTRIES) break;
  }

  const unscheduled = [];
  for (const item of Array.isArray(found.items) ? found.items : []) {
    if (item?.date || item?.kind === 'event') continue;
    const summary = itemSummary(item, MAX_LIST_NOTES);
    if (summary) unscheduled.push(summary);
    if (unscheduled.length >= MAX_UNSCHEDULED) break;
  }

  const hidden = [];
  for (const item of Array.isArray(found.hidden) ? found.hidden : []) {
    if (item?.school === true) continue;
    const summary = hiddenSummary(item);
    if (summary) hidden.push(summary);
    if (hidden.length >= MAX_HIDDEN) break;
  }

  const imported = (Array.isArray(agenda.imported) ? agenda.imported : [])
    .slice(0, 20)
    .map(importedSummary)
    .filter(Boolean);

  const warnings = warningList([...(agenda.warnings ?? []), ...(found.warnings ?? [])]);
  return {
    state: 'ok',
    from,
    through,
    timezone: 'Asia/Shanghai',
    entries,
    unscheduled,
    hidden,
    imported,
    truncated:
      agenda.truncated === true ||
      sourceEntries.filter((item) => item?.school !== true && matches(item)).length > entries.length,
    warnings
  };
}

function calendarEdit(campus, raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw publicError('日程操作格式无效');
  }
  if (!EDIT_ACTIONS.has(raw.action)) {
    throw publicError('操作须为 create、update、remove 或 restore');
  }
  // Copy only the known local item fields. School rows are never passed in:
  // `mutateItem` is called without a trusted school-row source, so this tool
  // cannot hide or restore owner-only school timetable rows.
  const data = {};
  for (const key of EDIT_KEYS) {
    if (raw[key] !== undefined) data[key] = raw[key];
  }

  let result;
  try {
    result = campus.mutateItem(data);
  } catch (error) {
    if (error instanceof CampusInputError || error?.name === 'CampusInputError') {
      throw publicError(error.message);
    }
    throw publicError('本地日程操作失败，未做任何修改');
  }
  if (!result || typeof result !== 'object') throw publicError('本地日程操作未返回结果');

  const output = { status: sanitizeText(result.status, 40) || 'ok' };
  if (result.id !== undefined) output.id = sanitizeText(result.id, 200);
  const date = exactDate(result.date);
  if (date) output.date = date;
  const item = itemSummary(result.item);
  if (item) output.item = item;
  const hidden = hiddenSummary(result.hidden);
  if (hidden) output.hidden = hidden;
  if (result.restorable === true) output.restorable = true;
  if (result.imported === true) output.imported = true;
  const note = sanitizeText(result.note, 200);
  if (note) output.note = note;
  return output;
}

async function schoolTimetable(ctx, raw) {
  const { from, through } = boundedRange(raw);
  const school = ctx?.ustcSchool;
  if (!school || typeof school.agenda !== 'function') {
    return emptyTimetable(from, through, 'not-configured');
  }

  let state = null;
  try {
    state = typeof school.status === 'function' ? school.status()?.state : null;
  } catch {
    state = null;
  }
  if (state === 'pending') return emptyTimetable(from, through, 'pending');
  if (state && state !== 'connected') {
    let enabled = false;
    try {
      enabled = (await school.credentialStatus?.())?.enabled === true;
    } catch {
      enabled = false;
    }
    if (!enabled) {
      const mapped = ['expired', 'signed_out', 'signed-out'].includes(state) ? 'signed-out' : 'unavailable';
      return emptyTimetable(from, through, mapped);
    }
  }

  try {
    return normalizeSchoolTimetable(await school.agenda({ from, through }), from, through);
  } catch {
    return emptyTimetable(from, through, 'error');
  }
}

function unavailableEdit() {
  throw publicError('本地日历暂时不可用');
}

/**
 * The explicit operation registry exposed to the MCP child.  Add future
 * authorized operations here only, each with bounded input and a known-field
 * output. There is deliberately no catch-all operation.
 */
const bbStatusMessages = {
  awaiting_materials: '请先选择这份作业的附件；尚未提交。',
  ready: '附件已准备，请在原对话确认后提交。',
  processing: '正在处理本次提交，请稍候。',
  executing: '正在提交并核对官方记录，请稍候。',
  verified: '已提交并在 Blackboard 记录中核实成功。',
  stopped_before_write: '已取消本次提交。',
  uncertain: '提交状态暂未核实，请查看 Blackboard 官方记录或用 bb_submission_status 复查。'
};
export function bbFeedback({ id, assignment, preparation: p, busy }) {
  const state = busy ? 'processing' : p?.state ?? 'awaiting_materials';
  return { id, assignment, state, message: bbStatusMessages[state], preparation: p ? {
    state: p.state,
    receipt: p.state === 'verified' ? {
      attemptId: p.result.newAttemptId,
      submittedAt: p.result.submittedAtText,
      attachmentCount: p.result.attachmentCount
    } : null
  } : null };
}
export function libraryFeedback(result) {
  const { plan, digest: _digest, ...output } = result;
  if(plan) {
    const {participants: _participants, ...summary}=plan;
    output.plan=summary;
  }
  if(result.state==='ready') output.review=libraryPlanLink(result.planId);
  if(result.state==='uncertain') output.message='预约状态暂未核实，请先查询本人预约记录。';
  return output;
}

const LOGIN_REQUIRED_MSG = '该功能需要登录学校账号，请在左侧「校园」页右上角登录后再试。';
function isBbAuthError(error) {
  if (!error) return false;
  const code = String(error.code ?? '').toLowerCase();
  return code === 'context' || code === 'authentication_required' || code === 'not_connected' || code === 'school_not_connected'
    || /未提供.*会话|尚未连接.*会话|未连接.*会话|请先登录|登录已失效/.test(String(error.message ?? ''));
}
async function wrapBbCall(fn) {
  try {
    return await fn();
  } catch (error) {
    if (isBbAuthError(error)) {
      return { state: 'not_connected', message: LOGIN_REQUIRED_MSG };
    }
    throw error;
  }
}

export function createHostHandlers(ctx) {
  const handlers = {
    'school-status': () => (
      typeof ctx?.ustcSchool?.summary === 'function' ? ctx.ustcSchool.summary() : null
    ),
    'school-timetable': (args) => schoolTimetable(ctx, args)
  };
  handlers['calendar-list'] = (args) => (
    ctx?.ustcCampus ? calendarList(ctx.ustcCampus, args) : unavailableCalendar(args)
  );
  handlers['calendar-edit'] = (args) => (
    ctx?.ustcCampus ? calendarEdit(ctx.ustcCampus, args) : unavailableEdit()
  );
  if (ctx?.ustcBb) {
    const bb=ctx.ustcBb;
    handlers['bb-courses']=({keyword='',term=''})=>wrapBbCall(()=>bb.listCourses({keyword,term}));
    handlers['bb-assignments']=({courseId,checkStatus=false})=>wrapBbCall(()=>bb.listAssignments({courseId,checkStatus:checkStatus===true}));
    if(typeof bb.inspectAssignment==='function') {
      handlers['bb-inspect']=({courseId,contentId,includeAttachmentNames=false})=>wrapBbCall(()=>bb.inspectAssignment({courseId,contentId,includeAttachmentNames:includeAttachmentNames===true}));
    }
    handlers['bb-request']=async ({courseId,contentId})=>{
      const res=await wrapBbCall(async()=>bbFeedback(await bb.request({courseId,contentId})));
      return res;
    };
    if(typeof bb.submitDirect==='function') {
      handlers['bb-submit']=async ({courseId,contentId,filePaths,comment='',resubmit=false,allowLate=false})=>
        wrapBbCall(async()=>bbFeedback(await bb.submitDirect({courseId,contentId,filePaths,comment,resubmit,allowLate})));
    }
    handlers['bb-status']=async ({id})=>wrapBbCall(async()=>bbFeedback(await bb.status(id)));
  }
  if (ctx?.ustcGrades) {
    handlers['grade-terms'] = () => ctx.ustcGrades.terms();
    handlers['grade-read'] = async ({semesterId,trainTypeId,keyword,includeDetails}) => {
      const result = await ctx.ustcGrades.read({semesterId,trainTypeId,keyword,includeDetails});
      if (result.grades.length <= 100) return result;
      return { ...result, grades:result.grades.slice(0,100), complete:false };
    };
  }
  if (ctx?.ustcLibrarySpaces) {
    handlers['library-space-categories'] = () => ctx.ustcLibrarySpaces.categories();
    handlers['library-space-availability'] = ({date,kindId,page,limit}) => ctx.ustcLibrarySpaces.availability({date,kindId,page,limit});
  }
  if(ctx?.ustcLibraryBooking) {
    const booking=ctx.ustcLibraryBooking;
    handlers['library-booking-prepare']=async data=>libraryFeedback(await booking.prepare(data));
    handlers['library-booking-status']=async ({planId})=>libraryFeedback(await booking.status({planId}));
    handlers['library-booking-reservations']=({date})=>booking.reservations({date});
  }
  if(ctx?.ustcHsLibrary) {
    const hl=ctx.ustcHsLibrary;
    handlers['hs-library-categories']=()=>hl.categories();
    handlers['hs-library-availability']=({groupId,partitionId,date,startTime,endTime})=>hl.availability({groupId,partitionId,date,startTime,endTime});
    handlers['hs-library-reservations']=({page=1,pageSize=10})=>hl.reservations({page,pageSize});
    handlers['hs-library-booking-prepare']=(data)=>hl.prepareBooking(data);
    handlers['hs-library-cancel-prepare']=({appointmentId,date,roomCode})=>hl.prepareCancel({appointmentId,date,roomCode});
    handlers['hs-library-booking-status']=({planId})=>hl.status({planId});
  }
  if(ctx?.ustcYouth) {
    const y=ctx.ustcYouth;
    handlers['youth-activities']=({mode='enrolling',keyword='',page=1,pageSize=20})=>y.listActivities({mode,keyword,page,pageSize});
    handlers['youth-detail']=({itemId})=>y.getActivityDetail({itemId});
    handlers['youth-credits']=({page=1,pageSize=20})=>y.readCredits({page,pageSize});
  }
  if(ctx?.ustcYouthActions) {
    const ya=ctx.ustcYouthActions;
    handlers['youth-enroll-prepare']=({itemId})=>ya.prepareEnroll({itemId});
    handlers['youth-cancel-prepare']=({itemId})=>ya.prepareCancel({itemId});
    handlers['youth-action-status']=({planId})=>ya.status({planId});
  }
  if (ctx?.ustcExams) {
    handlers['school-exams'] = async args => {
      const {from,through} = boundedRange(args);
      const result = await ctx.ustcExams.read({from,through});
      const entries=result.entries.slice(0,100).map(({title,date,startTime,endTime,location,examType})=>({title,date,startTime,endTime,location,examType}));
      return {...result,entries,complete:result.complete&&entries.length===result.entries.length};
    };
  }
  if (ctx?.ustcTransit) handlers['campus-shuttle'] = ({fromCampus,toCampus,date,scheduleType}) => ctx.ustcTransit.read({fromCampus,toCampus,date,scheduleType});
  if (ctx?.ustcCampus && typeof ctx.ustcCampus.queryFeed === 'function') {
    handlers['feed-query'] = async (args = {}) => {
      const courseTitles = typeof ctx.ustcCampus.cachedCourseTitles === 'function' ? ctx.ustcCampus.cachedCourseTitles() : [];
      const extra = typeof ctx.ustcCampus.getExtraFeedData === 'function'
        ? await ctx.ustcCampus.getExtraFeedData(false)
        : { extraItems: [], extraSources: [] };
      const queryArgs = {
        source: args.source,
        category: args.category,
        intent: args.intent,
        keyword: args.keyword,
        sort: args.sort,
        interests: args.interests,
        courseTitles,
        ...extra
      };
      let feed = ctx.ustcCampus.queryFeed(queryArgs);
      if (feed.sources.length > 0 && feed.sources.every((entry) => entry.fetchedAt == null)) {
        await ctx.ustcCampus.refresh();
        const refreshedExtra = typeof ctx.ustcCampus.getExtraFeedData === 'function'
          ? await ctx.ustcCampus.getExtraFeedData(true)
          : extra;
        feed = ctx.ustcCampus.queryFeed({ ...queryArgs, ...refreshedExtra });
      }
      const limit = Math.min(30, Math.max(1, Math.trunc(Number(args.limit) || 10)));
      const offset = Math.min(feed.items.length, Math.max(0, Math.trunc(Number(args.offset) || 0)));
      const items = feed.items.slice(offset, offset + limit);
      return {
        items,
        total: feed.items.length,
        offset,
        nextOffset: offset + items.length < feed.items.length ? offset + items.length : null,
        truncated: offset + items.length < feed.items.length,
        sources: feed.sources
      };
    };
  }
  if (ctx?.ustcCampus && typeof ctx.ustcCampus.recordFeedFeedback === 'function') {
    handlers['feed-feedback'] = (args = {}) => ctx.ustcCampus.recordFeedFeedback(args);
  }
  if (ctx?.ustcCampus && typeof ctx.ustcCampus.feedProfile === 'function') {
    handlers['feed-profile'] = () => ctx.ustcCampus.feedProfile();
  }
  if (ctx?.ustcCampus && typeof ctx.ustcCampus.listCustomFeeds === 'function') {
    handlers['feed-custom-list'] = () => ctx.ustcCampus.listCustomFeeds();
    handlers['feed-custom-add'] = async (args = {}) => {
      const added = ctx.ustcCampus.addCustomFeed(args);
      await ctx.ustcCampus.refresh?.({ force: false }).catch(() => {});
      return { ...added, subscriptions: ctx.ustcCampus.listCustomFeeds() };
    };
    handlers['feed-custom-remove'] = (args = {}) => ({
      ...ctx.ustcCampus.removeCustomFeed(args),
      subscriptions: ctx.ustcCampus.listCustomFeeds()
    });
  }
  return handlers;
}

/**
 * Start the private operation pipe.  Windows uses a random named pipe; other
 * platforms use a socket in a freshly created 0700 temporary directory.
 * The address itself is the capability; a random token adds a second check.
 * Each connection carries exactly one request and one reply.
 */
export async function createCampusPipe({ handlers } = {}) {
  if (!handlers || typeof handlers !== 'object' || Array.isArray(handlers)) {
    throw new TypeError('handlers must be an object');
  }
  const table = new Map();
  for (const [op, handler] of Object.entries(handlers)) {
    if (typeof handler !== 'function') throw new TypeError(`handler for ${op} must be a function`);
    table.set(op, handler);
  }
  if (table.size === 0) throw new TypeError('at least one handler is required');

  const token = randomBytes(32).toString('hex');
  let socketDir = null;
  let address;
  if (process.platform === 'win32') {
    address = `\\\\.\\pipe\\dsh-ustc-campus-${process.pid}-${randomUUID()}`;
  } else {
    socketDir = mkdtempSync(join(tmpdir(), 'dsh-ustc-campus-'));
    chmodSync(socketDir, 0o700);
    address = join(socketDir, 'status.sock');
  }

  const sockets = new Set();
  let closed = false;

  const server = createServer({ allowHalfOpen: false }, (socket) => {
    sockets.add(socket);
    socket.setEncoding('utf8');
    let buffer = '';
    let handled = false;
    let processing = false;

    const drop = () => {
      sockets.delete(socket);
      socket.destroy();
    };
    const timer = setTimeout(drop, IPC_TIMEOUT_MS);
    timer.unref?.();

    const reply = (payload) => {
      if (handled || socket.destroyed) return;
      handled = true;
      clearTimeout(timer);
      let frame;
      try {
        frame = `${JSON.stringify(payload)}\n`;
      } catch {
        frame = `${JSON.stringify({ v: 1, ok: false, error: 'failed' })}\n`;
      }
      try {
        socket.end(frame);
      } catch {
        drop();
      }
    };

    socket.on('error', drop);
    socket.on('close', () => {
      clearTimeout(timer);
      sockets.delete(socket);
    });
    socket.on('data', async (chunk) => {
      if (handled || processing) return;
      buffer += chunk;
      if (Buffer.byteLength(buffer) > IPC_MAX_REQUEST_BYTES) {
        reply({ v: 1, ok: false, error: 'too-large' });
        return;
      }
      const newline = buffer.indexOf('\n');
      if (newline < 0) return;

      let request;
      try {
        request = JSON.parse(buffer.slice(0, newline));
      } catch {
        request = null;
      }
      if (!request || request.v !== 1 || typeof request.op !== 'string' || !table.has(request.op)) {
        reply({ v: 1, ok: false, error: 'bad-request' });
        return;
      }
      if (!tokenMatches(token, request.token)) {
        reply({ v: 1, ok: false, error: 'forbidden' });
        return;
      }
      const args = request.args ?? {};
      if (!args || typeof args !== 'object' || Array.isArray(args)) {
        reply({ v: 1, ok: false, error: 'bad-request' });
        return;
      }
      processing = true;

      let value;
      try {
        const opTimeout = request.op === 'bb-submit' ? UPLOAD_TIMEOUT_MS : SUMMARY_TIMEOUT_MS;
        value = await withTimeout(
          Promise.resolve().then(() => table.get(request.op)({ ...args })),
          opTimeout
        );
      } catch (error) {
        if (request.op === 'school-status') {
          reply({ v: 1, ok: true, result: normalizeSchoolStatus({ status: error?.code === 'IPC_TIMEOUT' ? 'unavailable' : 'error' }) });
          return;
        }
        const message = error instanceof BbError || error instanceof GradesError || error instanceof ExamsError ? error.message
          : error?.code === 'SCHOOL_NOT_CONNECTED' ? '请先登录学校账号。' : error?.publicMessage;
        if (typeof message === 'string' && message.trim() && message.length <= 300) {
          reply({ v: 1, ok: false, error: 'invalid', message: sanitizeText(message, 300) });
        } else {
          reply({ v: 1, ok: false, error: 'failed' });
        }
        return;
      }
      if (closed) return;
      const result = request.op === 'school-status'
        ? normalizeSchoolStatus(value === undefined ? { status: 'unavailable' } : value)
        : value ?? null;
      reply({ v: 1, ok: true, result });
    });
  });

  try {
    await new Promise((resolve, reject) => {
      const onError = (error) => {
        server.off('listening', onListening);
        reject(error);
      };
      const onListening = () => {
        server.off('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(address);
    });
  } catch (error) {
    if (socketDir) {
      try {
        rmSync(socketDir, { recursive: true, force: true });
      } catch {
        /* ignore cleanup failure */
      }
    }
    throw error;
  }

  return {
    address,
    token,
    async close() {
      if (closed) return;
      closed = true;
      for (const socket of sockets) {
        try {
          socket.destroy();
        } catch {
          /* ignore */
        }
      }
      sockets.clear();
      await new Promise((resolve) => server.close(() => resolve()));
      if (socketDir) {
        try {
          rmSync(socketDir, { recursive: true, force: true });
        } catch {
          /* the OS may already have removed it */
        }
      }
    }
  };
}

/**
 * Backward-compatible single-operation pipe used by the first status RPC.
 * New callers should use `createCampusPipe` with explicit handlers.
 */
export async function createSchoolStatusPipe({ summary } = {}) {
  if (typeof summary !== 'function') throw new TypeError('summary must be a function');
  return createCampusPipe({ handlers: { 'school-status': summary } });
}

/**
 * Pick a plain Node executable for the child.  Desktop may run the Host in
 * Electron: if its bundled Node is present, use that and avoid depending on
 * the ELECTRON_RUN_AS_NODE fuse; otherwise fall back to Electron-as-Node.
 */
function nodeRuntime() {
  if (process.versions.electron) {
    const resources = process.resourcesPath;
    if (typeof resources === 'string' && resources) {
      const bundled = join(
        resources,
        'runtime',
        'primary-runtime',
        'dependencies',
        'node',
        'bin',
        process.platform === 'win32' ? 'node.exe' : 'node'
      );
      if (existsSync(bundled)) return { command: bundled, env: {} };
    }
    return { command: process.execPath, env: { ELECTRON_RUN_AS_NODE: '1' } };
  }
  return { command: process.execPath, env: {} };
}

/** Build the MCP manager entry that starts this package's stdio server. */
export function buildMcpRegistration(pipe, dataDir) {
  const runtime = nodeRuntime();
  const env = {
    ...runtime.env,
    CAMPUS_MCP_PIPE: pipe.address,
    CAMPUS_MCP_IPC_TOKEN: pipe.token,
    CAMPUS_MCP_DATA_DIR: dataDir
  };

  return {
    transport: 'stdio',
    command: runtime.command,
    args: [SERVER_SCRIPT],
    env,
    cwd: PLUGIN_ROOT
  };
}

export const name = 'dsh-ustc-campus-mcp';
export const inject = ['mcpManager', 'ustcSchool', 'ustcCampus', 'ustcBb', 'ustcGrades', 'ustcLibrarySpaces', 'ustcLibraryBooking', 'ustcHsLibrary', 'ustcYouth', 'ustcYouthActions', 'ustcExams', 'ustcTransit', 'profileContext'];

export async function apply(ctx) {
  const dataDir = join(ctx.profileContext.dir, 'ustc-campus-mcp');
  mkdirSync(dataDir, { recursive: true });

  const handlers=createHostHandlers(ctx);
  const pipe = await createCampusPipe({ handlers });
  ctx.effect(() => () => pipe.close());

  try {
    const registration=buildMcpRegistration(pipe,dataDir);
    if(handlers['bb-courses']) registration.env.CAMPUS_MCP_BB='1';
    if(handlers['grade-read']) registration.env.CAMPUS_MCP_GRADES='1';
    if(handlers['library-space-availability']) registration.env.CAMPUS_MCP_LIBRARY='1';
    if(handlers['library-booking-prepare']) registration.env.CAMPUS_MCP_LIBRARY_BOOKING='1';
    if(handlers['hs-library-categories']) registration.env.CAMPUS_MCP_HS_LIBRARY='1';
    if(handlers['youth-activities']) registration.env.CAMPUS_MCP_YOUTH='1';
    if(handlers['youth-enroll-prepare']) registration.env.CAMPUS_MCP_YOUTH_ACTIONS='1';
    if(handlers['school-exams']) registration.env.CAMPUS_MCP_EXAMS='1';
    if(handlers['campus-shuttle']) registration.env.CAMPUS_MCP_TRANSIT='1';
    if(handlers['feed-feedback']) registration.env.CAMPUS_MCP_FEED_FEEDBACK='1';
    ctx.mcpManager.register('ustc_campus', registration);
  } catch (error) {
    await pipe.close();
    throw error;
  }
}
