/**
 * Metadata shared by the Host bridge, the stdio MCP server and the browser
 * client.  This module must stay dependency-free: the client bundle imports
 * it directly.
 */

export const SERVER_NAME = 'dsh-ustc-campus-mcp';

// Reminder lifetime only. The school authorizes writes independently.
export function youthWorkExpiry(item) {
  if (!item?.youthWork || item.done) return null;
  if (Number.isFinite(item.workCutoff)) return item.workCutoff;
  if (!Number.isFinite(item.start)) return null;
  if (item.deadlineLabel === '作品截止' && !Object.hasOwn(item, 'workCutoff')) return item.start;
  return item.deadlineLabel === '活动结束' && item.submissionOpen === false ? item.start : null;
}

export function isExpiredYouthWork(item, nowMs) {
  const expiry = youthWorkExpiry(item);
  return expiry !== null && nowMs >= expiry;
}

// Read-only West library calls (reservations and the agenda source) share one
// deadline for session establishment plus personal-record reads.  It stays
// below the IPC operation timeout so a slow stage reports its own timeout
// instead of the pipe dropping the request.
export const LIBRARY_READ_BUDGET_MS = 40_000;
const LIBRARY_OPERATION_TIMEOUT_MS = 45_000;

// West may need the full CAS redirect chain before the first API read.
export function campusOperationTimeout(op, args) {
  if (op === 'bb-submit') return 60_000;
  if (op === 'campus_agenda' || op.startsWith('library-') || (op === 'bb-assignments' && args?.checkStatus === true)) return LIBRARY_OPERATION_TIMEOUT_MS;
  return 25_000;
}

export const SOURCE_URL = 'https://jw.ustc.edu.cn/for-std/course-table';

export const MAX_COUNT = 1_000_000;
export const RANGE_LIMIT_DAYS = 31;
export const MAX_TIMETABLE_ENTRIES = 1_000;
export const MAX_LIST_ENTRIES = 400;
export const MAX_UNSCHEDULED = 200;
export const MAX_HIDDEN = 100;
export const MAX_LIST_NOTES = 500;
export const MAX_WARNINGS = 12;
export const TIMETABLE_WARNING_RE = /^(?:date_mapping_missing|week_date_mapping_missing|custom_dates_not_expanded|activity_shape_unverified|no_mapped_dates_in_range)(?::\d+)?$/;
export const MAX_EPOCH = 4_102_444_800_000; // 2100-01-01T00:00:00Z
export const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
export const ITEM_KINDS = new Set(['course', 'exam', 'event', 'task', 'note']);

export const CAMPUSES = Object.freeze([
  '东区', '西区', '南区', '北区', '中区', '高新园区', '先研院', '太湖路园区'
]);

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

export const FEED_CATEGORIES = Object.freeze(Object.keys(FEED_CATEGORY_LABELS));
