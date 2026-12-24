/**
 * Read-only official grade-sheet, credit and GPA reader.
 *
 * All network access happens through the dedicated school BrowserContext the
 * owner supplies via `withSchoolContext`.  This module never creates a
 * browser, never reads cookies or credentials, and never accepts a password,
 * session, student number or any identifier other than a discovered term,
 * train type and course keyword.
 *
 * Upstream contract (cross-checked against CPZIOO4/ustc-school-mcp@6c4268d):
 *   GET /for-std/grade/sheet/getSemesters       -> [{ id, nameZh }]
 *   GET /for-std/grade/sheet/getGradeSheetTypes -> [{ id, nameZh? }]
 *   GET /for-std/grade/sheet/getGradeList?trainTypeId=<id>&semesterIds=<ids>
 *       -> { overview, semesters: [{ id, scores: [...] }] }
 *
 * Visibility follows the official grade-sheet page: a row is visible unless
 * `canSee === false`; `gradeIsShow`/`show` are not used to hide a displayed
 * score.  A hidden row keeps only course metadata and never exposes its score,
 * grade point or pass state.  No URL, cookie, token or student identifier is
 * returned to callers.
 */

import { classifyError } from './faults.mjs';

export const GRADE_ORIGIN = 'https://jw.ustc.edu.cn';

const GRADE_HOST = 'jw.ustc.edu.cn';
const SEMESTERS_PATH = '/for-std/grade/sheet/getSemesters';
const TYPES_PATH = '/for-std/grade/sheet/getGradeSheetTypes';
const LIST_PATH = '/for-std/grade/sheet/getGradeList';
const READ_PATHS = new Set([SEMESTERS_PATH, TYPES_PATH, LIST_PATH]);
const LOGIN_HOSTS = new Set(['passport.ustc.edu.cn', 'id.ustc.edu.cn']);
const LOGIN_PATH = /^\/(?:login|ucas-sso\/login)(?:\/|$)/;
const MAX_REDIRECTS = 5;
const REQUEST_TIMEOUT_MS = 20_000;
const MAX_BODY_BYTES = 5 * 1024 * 1024;
const MAX_TERMS = 500;
const MAX_ID = 10_000_000;
const MAX_KEYWORD_CHARS = 200;
const MAX_SEMESTER_IDS_CHARS = 1_000;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/g;
const CONTROL_CHAR = /[\u0000-\u001f\u007f]/;

export class GradesError extends Error {
  constructor(message, code = 'grades') {
    super(message);
    this.name = 'GradesError';
    this.code = code;
    this.fault = classifyError({ code }, 'upstream');
  }
}

function fail(message, code = 'invalid_input') {
  throw new GradesError(message, code);
}

function requireValue(condition, message, code = 'invalid_input') {
  if (!condition) fail(message, code);
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function validId(value) {
  return typeof value === 'number'
    && Number.isInteger(value)
    && value >= 0
    && value <= MAX_ID;
}

function readId(value, label) {
  requireValue(validId(value), `${label} 必须为 0–${MAX_ID} 的整数。`);
  return value;
}

function cleanText(value, maxLength = 200) {
  if (typeof value === 'number' && Number.isFinite(value)) value = String(value);
  if (typeof value !== 'string') return '';
  const cleaned = value.replace(CONTROL_CHARS, ' ').replace(/\s+/g, ' ').trim();
  return cleaned.length > maxLength ? cleaned.slice(0, maxLength) : cleaned;
}

function firstText(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value;
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  }
  return '';
}

function numberOrNull(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!/^-?\d+(?:\.\d+)?$/.test(text)) return null;
  const number = Number(text);
  return Number.isFinite(number) ? number : null;
}

function scoreOrNull(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : null;
  if (typeof value !== 'string') return null;
  return cleanText(value, 64) || null;
}

function personText(...values) {
  for (const value of values) {
    if (Array.isArray(value)) {
      const parts = value.map((item) => {
        if (isPlainObject(item)) {
          return cleanText(firstText(item.nameZh, item.name, item.teacherName, item.label), 100);
        }
        return typeof item === 'number' && Number.isFinite(item) ? String(item) : cleanText(item, 100);
      }).filter(Boolean);
      if (parts.length > 0) return parts.join('、').slice(0, 200);
      continue;
    }
    const text = cleanText(firstText(value), 200);
    if (text) return text;
  }
  return '';
}

function normalizeScoreDetails(value) {
  if (value === undefined || value === null) return null;
  let items;
  if (Array.isArray(value)) {
    items = value;
  } else if (isPlainObject(value)) {
    let nested = null;
    for (const key of ['items', 'list', 'rows', 'details', 'components', 'scores', 'parts']) {
      if (Array.isArray(value[key])) { nested = value[key]; break; }
    }
    if (nested !== null) {
      items = nested;
    } else {
      const entries = Object.entries(value);
      if (entries.length > 0 && entries.every(([, entry]) => typeof entry === 'number'
        || typeof entry === 'string' || isPlainObject(entry))) {
        items = entries.map(([key, entry]) => (isPlainObject(entry) ? { name: key, ...entry } : { name: key, score: entry }));
      } else {
        items = [value];
      }
    }
  } else {
    const scalar = scoreOrNull(value);
    return scalar ? [{ score: scalar }] : null;
  }
  const out = [];
  for (const item of items.slice(0, 100)) {
    if (typeof item === 'string' || typeof item === 'number') {
      const score = scoreOrNull(item);
      if (score) out.push({ score });
      continue;
    }
    if (!isPlainObject(item)) continue;
    const entry = {};
    const name = cleanText(firstText(item.name, item.label, item.title, item.itemName,
      item.component, item.part, item.type, item.category, item.examType), 100);
    if (name) entry.name = name;
    const score = cleanText(firstText(item.score, item.scoreCh, item.value, item.grade,
      item.mark, item.result, item.level, item.scoreText), 100);
    if (score) entry.score = score;
    const weight = numberOrNull(item.weight ?? item.ratio ?? item.percent ?? item.proportion);
    if (weight !== null) entry.weight = weight;
    const max = numberOrNull(item.max ?? item.maxScore ?? item.fullScore ?? item.total);
    if (max !== null) entry.max = max;
    const note = cleanText(firstText(item.note, item.remark), 200);
    if (note) entry.note = note;
    if (Object.keys(entry).length > 0) out.push(entry);
  }
  return out.length > 0 ? out : null;
}

function summarizeGradeRows(rows) {
  let credits = 0;
  let attemptedCredits = 0;
  let weighted = 0;
  let gpaCredits = 0;
  let gpaCourseCount = 0;
  let hiddenCount = 0;
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    if (row.visible !== true) { hiddenCount += 1; continue; }
    if (typeof row.credits === 'number' && row.credits > 0) {
      attemptedCredits += row.credits;
      if (row.passed === true) credits += row.credits;
      if (typeof row.gradePoint === 'number' && Number.isFinite(row.gradePoint)) {
        weighted += row.credits * row.gradePoint;
        gpaCredits += row.credits;
        gpaCourseCount += 1;
      }
    }
  }
  const round = (value, digits) => Math.round(value * 10 ** digits) / 10 ** digits;
  return {
    courseCount: rows.length,
    visibleCount: rows.length - hiddenCount,
    hiddenCount,
    credits: round(credits, 2),
    attemptedCredits: round(attemptedCredits, 2),
    gpa: gpaCredits > 0 ? round(weighted / gpaCredits, 3) : null,
    gpaCredits: round(gpaCredits, 2),
    gpaCourseCount
  };
}

function parseNamedIds(value, label) {
  requireValue(Array.isArray(value), `${label}结构已变化。`, 'incompatible');
  requireValue(value.length <= MAX_TERMS, `${label}数量超出读取范围。`, 'too_large');
  const rows = [];
  const seen = new Set();
  for (const item of value) {
    if (!isPlainObject(item) || !validId(item.id) || seen.has(item.id)) continue;
    seen.add(item.id);
    rows.push({
      id: item.id,
      name: cleanText(firstText(
        item.nameZh, item.nameCh, item.nameEn, item.name, item.title, item.typeName
      ), 200)
    });
  }
  requireValue(value.length === 0 || rows.length > 0, `${label}结构已变化。`, 'incompatible');
  return rows;
}

function emptyOverview() {
  return {
    passedCredits: null,
    gpa: null,
    weightedScore: null,
    notPassedCredits: null,
    arithmeticScore: null
  };
}

function parseOverview(value) {
  const source = isPlainObject(value) ? value : {};
  return {
    passedCredits: numberOrNull(source.passedCredits),
    gpa: numberOrNull(source.gpa),
    weightedScore: numberOrNull(source.weightedScore),
    notPassedCredits: numberOrNull(source.notPassedCredits),
    arithmeticScore: numberOrNull(source.arithmeticScore)
  };
}

function parseGradeRows(data, allowedSemesterIds) {
  requireValue(isPlainObject(data), '成绩接口结构已变化。', 'incompatible');
  requireValue(Array.isArray(data.semesters), '成绩学期列表结构已变化。', 'incompatible');

  const rows = [];
  let totalInScope = 0;
  let skipped = 0;

  for (const semester of data.semesters) {
    if (!isPlainObject(semester) || !validId(semester.id) || !Array.isArray(semester.scores)) {
      skipped += 1;
      continue;
    }
    const semesterId = semester.id;
    const semesterName = cleanText(firstText(
      semester.nameZh, semester.nameCh, semester.nameEn, semester.name, semester.semesterCh
    ), 200);
    if (!allowedSemesterIds.has(semesterId)) continue;
    for (const score of semester.scores) {
      if (!isPlainObject(score)) {
        skipped += 1;
        continue;
      }
      const courseName = cleanText(firstText(
        score.courseNameCh, score.courseNameEn, score.courseName
      ), 200);
      const courseCode = cleanText(score.courseCode, 64);
      if (!courseName && !courseCode) {
        skipped += 1;
        continue;
      }
      totalInScope += 1;

      const visible = score.canSee !== false;
      const teacher = personText(score.teacherName, score.teacher, score.instructor,
        score.lecturer, score.teacherNames, score.instructors);
      const examType = cleanText(firstText(score.examType, score.examTypeName,
        score.assessment, score.examKind), 100);
      const courseType = cleanText(firstText(score.courseType, score.courseTypeName,
        score.courseNature, score.property, score.courseProperty), 100);
      const category = cleanText(firstText(score.category, score.moduleName,
        score.courseCategory), 100) || courseType;
      const row = {
        semesterId,
        semesterName: cleanText(score.semesterCh, 200) || semesterName,
        courseName,
        courseCode,
        classCode: cleanText(score.lessonCode, 64),
        credits: numberOrNull(score.credits),
        hours: numberOrNull(score.total),
        ...(teacher && { teacher }),
        ...(examType && { examType }),
        ...(courseType && { courseType }),
        ...(category && { category }),
        visible
      };
      if (visible) {
        row.score = scoreOrNull(score.scoreCh);
        row.gradePoint = numberOrNull(score.gp);
        row.passed = typeof score.passed === 'boolean' ? score.passed : null;
        const details = normalizeScoreDetails(
          score.details ?? score.scoreDetails ?? score.gradeDetails
            ?? score.scoreDetail ?? score.subScores ?? score.scoreItems ?? score.components
        );
        if (details !== null) row.details = details;
      }
      rows.push(row);
    }
  }

  return { rows, totalInScope, skipped };
}

function statusOf(response) {
  try {
    return typeof response.status === 'function' ? response.status() : Number(response.status);
  } catch {
    return Number.NaN;
  }
}

function headerOf(response, name) {
  let headers;
  try {
    headers = typeof response.headers === 'function' ? response.headers() : response.headers;
  } catch {
    return '';
  }
  if (!isPlainObject(headers)) return '';
  const key = Object.keys(headers).find((entry) => entry.toLowerCase() === name.toLowerCase());
  return key ? String(headers[key] ?? '') : '';
}

function responseUrlOf(response, fallback) {
  try {
    const raw = typeof response.url === 'function' ? response.url() : response.url;
    return raw ? new URL(raw, fallback) : null;
  } catch {
    return null;
  }
}

async function dispose(response) {
  if (typeof response?.dispose !== 'function') return;
  try {
    await response.dispose();
  } catch {
    // The response is already gone.
  }
}

function looksLikeLogin(text) {
  return /(?:type\s*=\s*["']?password|ucas-sso\/login|passport\.ustc\.edu\.cn\/login|统一身份认证登录)/i
    .test(text);
}

function redirectTarget(current, location) {
  let next;
  try {
    next = new URL(location, current);
  } catch {
    fail('教务系统返回了无效跳转。', 'incompatible');
  }
  if (next.protocol !== 'https:' || next.port || next.username || next.password) {
    fail('教务系统跳转到了非官方页面。', 'incompatible');
  }
  if (LOGIN_HOSTS.has(next.hostname)) return { login: true };
  if (next.hostname !== GRADE_HOST) {
    fail('教务系统跳转到了非官方页面。', 'incompatible');
  }
  if (LOGIN_PATH.test(next.pathname)) return { login: true };
  if (next.pathname !== current.pathname || !READ_PATHS.has(next.pathname)) {
    fail('教务系统跳转到了非预期页面。', 'incompatible');
  }
  return { login: false, url: next };
}

async function requestJson(context, path, params = {}) {
  requireValue(READ_PATHS.has(path), '请求了不受支持的成绩页面。', 'incompatible');
  let current = new URL(path, GRADE_ORIGIN);
  for (const [key, value] of Object.entries(params)) {
    current.searchParams.set(key, String(value));
  }

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    let response;
    try {
      response = await context.request.get(current.href, {
        timeout: REQUEST_TIMEOUT_MS,
        maxRetries: 1, // Playwright retries only a connection reset on this read-only GET.
        maxRedirects: 0,
        failOnStatusCode: false,
        headers: { accept: 'application/json' }
      });
    } catch {
      fail('无法连接教务成绩页面，请检查网络后重试。', 'network');
    }

    try {
      requireValue(response && typeof response.text === 'function',
        '当前学校会话不支持只读成绩请求。', 'incompatible');
      const status = statusOf(response);
      if (status >= 300 && status < 400) {
        const location = headerOf(response, 'location');
        requireValue(Boolean(location), '教务系统返回了无目标跳转。', 'incompatible');
        const target = redirectTarget(current, location);
        if (target.login) fail('教务登录已失效，请恢复学校连接。', 'authentication_required');
        current = target.url;
        continue;
      }
      if (status === 401) fail('教务登录已失效，请恢复学校连接。', 'authentication_required');
      if (status === 403) fail('当前账号没有访问此成绩单的权限。', 'access_denied');
      if (status !== 200) fail('教务成绩接口暂时不可用，请稍后重试。', 'upstream_error');

      const finalUrl = responseUrlOf(response, current.href);
      if (!finalUrl
        || finalUrl.protocol !== 'https:'
        || finalUrl.hostname !== GRADE_HOST
        || finalUrl.port
        || finalUrl.username
        || finalUrl.password) {
        fail('教务成绩接口返回了非官方页面。', 'incompatible');
      }
      if (LOGIN_PATH.test(finalUrl.pathname)) {
        fail('教务登录已失效，请恢复学校连接。', 'authentication_required');
      }
      if (finalUrl.pathname !== path) {
        fail('教务成绩接口返回了非预期页面。', 'incompatible');
      }

      const declaredLength = Number(headerOf(response, 'content-length'));
      if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) {
        fail('教务成绩内容超过读取大小限制。', 'too_large');
      }

      let bodyText;
      try {
        bodyText = await response.text();
      } catch {
        fail('教务成绩内容读取失败，请稍后重试。', 'upstream_error');
      }
      if (typeof bodyText !== 'string') bodyText = String(bodyText ?? '');
      if (Buffer.byteLength(bodyText, 'utf8') > MAX_BODY_BYTES) {
        fail('教务成绩内容超过读取大小限制。', 'too_large');
      }

      const contentType = headerOf(response, 'content-type');
      if (!/json/i.test(contentType) && !/html/i.test(contentType)) {
        fail('教务成绩接口返回的内容不是成绩 JSON。', 'incompatible');
      }

      let body;
      try {
        body = JSON.parse(bodyText);
      } catch {
        if (looksLikeLogin(bodyText)) {
          fail('教务登录已失效，请恢复学校连接。', 'authentication_required');
        }
        fail('教务成绩接口未返回有效 JSON，可能需要重新登录。', 'incompatible');
      }
      return body;
    } finally {
      await dispose(response);
    }
  }

  fail('教务成绩接口跳转次数超过限制。', 'incompatible');
}

async function discover(context) {
  const semesters = parseNamedIds(
    await requestJson(context, SEMESTERS_PATH),
    '成绩学期'
  );
  const types = parseNamedIds(
    await requestJson(context, TYPES_PATH),
    '修读类型'
  );
  const defaultTrainTypeId = types.some((type) => type.id === 1)
    ? 1
    : (types[0]?.id ?? null);
  return { semesters, types, defaultTrainTypeId };
}

function selectSemesters(semesters, semesterId) {
  if (semesterId == null || semesterId === 0) return semesters;
  const selected = semesters.filter((semester) => semester.id === semesterId);
  requireValue(selected.length === 1,
    '成绩学期不在当前账号的教务成绩单列表中。', 'not_found');
  return selected;
}

function emptyRead(type, selected, keyword, includeDetails) {
  const overview = emptyOverview();
  return {
    state: 'empty',
    trainTypeId: type.id,
    trainType: type.name,
    semesters: selected.map(({ id, name }) => ({ id, name })),
    overview,
    overallOverview: overview,
    filteredSummary: summarizeGradeRows([]),
    overviewScope: '所请求学期的完整成绩；关键词只筛选课程行。',
    keyword,
    count: 0,
    totalInScope: 0,
    detailsOmitted: !includeDetails,
    grades: [],
    complete: true,
    contentIsUntrusted: true
  };
}

export function createGrades({ withSchoolContext, cache, observeCheck = null, currentEpoch = null } = {}) {
  if (typeof withSchoolContext !== 'function') {
    throw new TypeError('withSchoolContext must be a function');
  }
  const observer = typeof observeCheck === 'function' ? observeCheck : null;
  const epochNow = typeof currentEpoch === 'function' ? currentEpoch : null;

  function currentEpochValue() {
    if (!epochNow) return undefined;
    try { return epochNow(); } catch { return Number.NaN; }
  }

  function observationFor(error) {
    if (!(error instanceof GradesError)) return null;
    return ['not_connected', 'authentication_required', 'context', 'invalid_input', 'not_found'].includes(error.code)
      ? null : 'fail';
  }

  async function run(operation) {
    const startedEpoch = currentEpochValue();
    const observe = outcome => {
      if (!observer || !outcome || currentEpochValue() !== startedEpoch) return;
      try {
        const result = observer('grades', outcome);
        if (result && typeof result.catch === 'function') result.catch(() => {});
      } catch {
        // Feedback observation must never change a read.
      }
    };
    let value;
    try {
      await withSchoolContext(async (context) => {
        requireValue(context
          && context.request
          && typeof context.request.get === 'function',
        '未提供已授权的学校浏览器会话。', 'context');
        value = await operation(context);
      });
    } catch (error) {
      if (error?.code === 'SCHOOL_LOGIN_PENDING' || error?.code === 'SCHOOL_MFA_REQUIRED') throw error;
      let mapped = error;
      if (!(error instanceof GradesError)) {
        const code = String(error?.code ?? error?.reason ?? '').toLowerCase();
        if (error?.notConnected === true
          || code === 'school_not_connected'
          || code === 'school-not-connected'
          || code === 'not_connected'
          || code === 'not-connected') {
          mapped = new GradesError('该功能需要登录学校账号，请在左侧「校园」页右上角登录后再试。', 'not_connected');
        } else if (code === 'authentication_required'
          || code === 'school_authentication_required'
          || code === 'auth_required') {
          mapped = new GradesError('教务登录已失效，请恢复学校连接。', 'authentication_required');
        } else if (code === 'access_denied' || code === 'forbidden') {
          mapped = new GradesError('当前账号没有访问成绩单的权限。', 'access_denied');
        } else {
          mapped = new GradesError('暂时无法读取教务成绩，请稍后重试。', 'unavailable');
        }
      }
      const outcome = observationFor(mapped);
      if (outcome) observe(outcome);
      throw mapped;
    }
    if (value === undefined) {
      observe('fail');
      throw new GradesError('学校会话没有返回成绩。', 'unavailable');
    }
    observe('pass');
    return value;
  }

  async function cached(key, load, force = false) {
    const maxAge = 2 * 60 * 60_000;
    const backoff = error => !['not_connected', 'authentication_required', 'SCHOOL_NOT_CONNECTED', 'SCHOOL_LOGIN_PENDING', 'SCHOOL_MFA_REQUIRED'].includes(error?.code);
    const snapshot = cache?.get(key);
    if (snapshot && !force) {
      if (cache.due(key, maxAge)) cache.refresh(key, load, { maxAge, backoff }).catch(() => {});
      return snapshot.value;
    }
    const result = await (cache ? cache.refresh(key, load, { maxAge, backoff, force, retainError: true }) : load());
    if (!result) fail('暂时无法读取成绩，请稍后重试。', 'unavailable');
    return result;
  }

  function terms({ force = false } = {}) {
    return cached('grade-terms', () => run(async (context) => {
      const { semesters, types, defaultTrainTypeId } = await discover(context);
      return {
        semesters,
        types,
        defaultTrainTypeId,
        contentIsUntrusted: true
      };
    }), force === true);
  }

  async function read(input = {}) {
    requireValue(isPlainObject(input), '成绩读取参数必须为对象。');
    const semesterId = input.semesterId == null
      ? null
      : readId(input.semesterId, 'semesterId');
    const trainTypeId = input.trainTypeId == null
      ? null
      : readId(input.trainTypeId, 'trainTypeId');
    const includeDetails = input.includeDetails === undefined
      ? false
      : input.includeDetails;
    requireValue(typeof includeDetails === 'boolean', 'includeDetails 必须为布尔值。');
    const rawKeyword = input.keyword == null ? '' : input.keyword;
    requireValue(typeof rawKeyword === 'string', '课程关键词必须为字符串。');
    requireValue(rawKeyword.length <= MAX_KEYWORD_CHARS, '课程关键词过长。');
    requireValue(!CONTROL_CHAR.test(rawKeyword), '课程关键词包含无效字符。');
    const keyword = cleanText(rawKeyword, MAX_KEYWORD_CHARS);

    const key = `grades:${JSON.stringify([semesterId, trainTypeId])}`;
    const result = await cached(key, () => run(async (context) => {
      const { semesters, types, defaultTrainTypeId } = await discover(context);

      const type = trainTypeId == null
        ? types.find((entry) => entry.id === defaultTrainTypeId)
        : types.find((entry) => entry.id === trainTypeId);
      if (!type) {
        if (trainTypeId != null) {
          fail('修读类型不在当前账号可查询的成绩单类型中。', 'not_found');
        }
        fail('当前账号没有可查询的成绩单类型。', 'access_denied');
      }

      const selected = selectSemesters(semesters, semesterId);
      if (selected.length === 0) return emptyRead(type, selected, '', true);

      const selectedIds = selected.map((semester) => semester.id);
      const semesterIds = selectedIds.join(',');
      requireValue(semesterIds.length <= MAX_SEMESTER_IDS_CHARS,
        '成绩学期数量超出读取范围。', 'too_large');

      const data = await requestJson(context, LIST_PATH, {
        trainTypeId: type.id,
        semesterIds
      });
      const { rows, totalInScope, skipped } = parseGradeRows(data, new Set(selectedIds));
      const overview = parseOverview(data.overview);
      return {
        state: rows.length > 0 ? 'ok' : 'empty',
        trainTypeId: type.id,
        trainType: type.name,
        semesters: selected.map(({ id, name }) => ({ id, name })),
        overview,
        overallOverview: overview,
        filteredSummary: summarizeGradeRows(rows),
        overviewScope: '所请求学期的完整成绩；关键词只筛选课程行。',
        keyword: '',
        count: rows.length,
        totalInScope,
        detailsOmitted: false,
        grades: rows,
        complete: skipped === 0,
        contentIsUntrusted: true
      };
    }), input.force === true);
    const needle = keyword.toLowerCase();
    const rows = needle ? result.grades.filter(row => {
      const haystack = [row.courseName, row.courseCode, row.classCode, row.teacher ?? '',
        row.category ?? '', row.courseType ?? '', row.examType ?? ''].join(' ').toLowerCase();
      return haystack.includes(needle);
    }) : result.grades;
    const overview = result.overview ?? emptyOverview();
    return { ...result, keyword, state: rows.length ? 'ok' : 'empty', count: rows.length,
      overview, overallOverview: result.overallOverview ?? overview,
      filteredSummary: summarizeGradeRows(rows),
      detailsOmitted: !includeDetails, grades: includeDetails ? rows : [] };
  }

  return Object.freeze({ terms, read });
}
