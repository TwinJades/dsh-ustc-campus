/**
 * Blackboard (BB) assignment reader and submission gate.
 *
 * Everything here runs inside a Playwright BrowserContext supplied by the
 * owner through `withSchoolContext(callback)`.  This module never creates a
 * browser, never reads cookies or credentials, and never logs page data.  It
 * only visits fixed BB HTTPS paths.
 *
 * The write path follows the contract observed on the school's Blackboard
 * Original assignment form: a prepared, account-local frozen plan; a per
 * assignment write lock; the `submit_requested` state is persisted before the
 * native POST is allowed; the result is confirmed by a fresh read-only history
 * page plus downloaded attachment SHA-256.  A repeated call never POSTs again,
 * and an uncertain outcome must be resolved read-only.
 */

import { createHash, randomBytes } from 'node:crypto';
import {
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync
} from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { makeFault } from './faults.mjs';
import { load } from 'cheerio';
import { mapLimited } from './concurrency.mjs';
import { shanghaiEpoch } from './public-fetch.mjs';

export const BB_ORIGIN = 'https://www.bb.ustc.edu.cn';
export const BB_PORTAL_PATH = '/webapps/portal/execute/tabs/tabAction?tab_tab_group_id=_1_1';
const BB_PHASES = Object.freeze([
  'prepared', 'preflight', 'new_attempt_requested', 'materials_verified', 'submit_requested'
]);

const BB_HOSTS = new Set(['www.bb.ustc.edu.cn', 'bb.ustc.edu.cn']);
const ASSIGNMENT_PATH = '/webapps/assignment/uploadAssignment';
const DOWNLOAD_PATH = '/webapps/assignment/download';
const CONTENT_PATHS = new Set([
  '/webapps/blackboard/content/listContent.jsp',
  '/webapps/blackboard/content/launchLink.jsp'
]);
const READ_PATHS = new Set([
  '/webapps/portal/execute/tabs/tabAction',
  '/webapps/blackboard/execute/launcher',
  '/webapps/blackboard/content/listContent.jsp',
  '/webapps/blackboard/content/launchLink.jsp',
  '/webapps/blackboard/execute/announcement',
  '/webapps/blackboard/execute/courseMain',
  '/webapps/blackboard/execute/modulepage/view',
  '/webapps/blackboard/execute/displayLearningUnit',
  '/webapps/blackboard/execute/content/blankPage'
]);
const ID = /^_?\d+(?:_\d+)?$/;
const MAX_HTML_BYTES = 5 * 1024 * 1024;
const MAX_FILES = 10;
const MAX_FILE_BYTES = 50 * 1024 * 1024;
const MAX_COMMENT_CHARS = 10_000;
const MAX_DESCRIPTION_CHARS = 3_000;
const MAX_TITLE_CHARS = 300;
const MAX_PREPARATION_MS = 24 * 60 * 60 * 1000;
const APPROVAL_LEASE_MS = 120_000; // Longer than the conversation approval timeout.
const REQUEST_TIMEOUT_MS = 12_000;
const REVIEW_TIMEOUT_MS = 8_000;
const HISTORY_TIMEOUT_MS = 30_000;
const AGENDA_SCAN_MS = 18_000;
const MAX_REDIRECTS = 5;
const SENSITIVE_QUERY = ['nonce', 'csrf', 'session', 'password', 'ticket', 'token'];
const PHASE_RANK = new Map(BB_PHASES.map((phase, index) => [phase, index]));
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);

export class BbError extends Error {
  constructor(message, code = 'bb') {
    super(message);
    this.name = 'BbError';
    this.code = code;
  }
}

function requireValue(condition, message, code = 'invalid_input') {
  if (!condition) throw new BbError(message, code);
}

function stoppedBeforeWrite({ phase, plan }) {
  return phase === 'preflight' || (phase === 'materials_verified'
    && plan.resubmit === false && plan.baseline.kind === 'new_form');
}

function boundedInt(value, fallback, min, max, label) {
  if (value === undefined || value === null) return fallback;
  requireValue(Number.isSafeInteger(value) && value >= min && value <= max,
    `${label}必须为${min}–${max}的整数。`);
  return value;
}

function boundedText(value, max, label) {
  requireValue(typeof value === 'string' && value.length <= max, `${label}格式无效。`);
  return value;
}

function sha256(data) {
  return createHash('sha256').update(data).digest('hex');
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function digest(value) {
  return sha256(Buffer.from(canonicalJson(value), 'utf8'));
}

function cleanText(value, max = MAX_TITLE_CHARS) {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

function safeUrl(raw) {
  requireValue(typeof raw === 'string' && raw && !/[\r\n\u0000]/.test(raw), 'BB 页面地址无效。');
  let url;
  try {
    url = new URL(raw, `${BB_ORIGIN}/`);
  } catch {
    throw new BbError('BB 页面地址无效。');
  }
  requireValue(url.protocol === 'https:' && BB_HOSTS.has(url.hostname) && !url.port
    && !url.username && !url.password, '只能访问中科大 BB 平台的 HTTPS 页面。');
  requireValue(!url.hash, 'BB 页面地址不能包含片段。');
  return url;
}

function normalizeLink(raw) {
  const url = safeUrl(raw);
  const kept = [];
  for (const [key, value] of url.searchParams) {
    if (SENSITIVE_QUERY.some((secret) => key.toLowerCase().includes(secret))) continue;
    if (key === 'mode' && value === 'reset') continue;
    if (key === 'url' && !value) continue;
    kept.push([key, value]);
  }
  const result = new URL(url.href);
  result.search = '';
  for (const [key, value] of kept) result.searchParams.append(key, value);
  return result.href;
}

function inCourse(url, courseId) {
  const values = url.searchParams.getAll('course_id');
  return values.length === 1 && values[0] === courseId;
}

function oneQuery(url, key) {
  const values = url.searchParams.getAll(key);
  return values.length === 1 ? values[0] : null;
}

function loginTarget(url) {
  return !BB_HOSTS.has(url.hostname)
    || url.pathname.startsWith('/webapps/login')
    || url.pathname.startsWith('/nginx_auth');
}

function looksLikeLoginHtml(html, url) {
  if (loginTarget(safeUrl(url))) return true;
  return /<input[^>]+type\s*=\s*["']?password/i.test(html)
    || /<form[^>]+id\s*=\s*["']loginForm["']/i.test(html)
    || /统一身份认证|统一认证|用户登录|账号登录/i.test(html);
}

function assertReadablePath(url) {
  if (url.pathname === ASSIGNMENT_PATH) {
    const mode = oneQuery(url, 'mode');
    const action = oneQuery(url, 'action');
    requireValue(mode === 'view' || action === 'newAttempt', '此作业页面不是已验证的只读查看模式。');
    return;
  }
  requireValue(READ_PATHS.has(url.pathname), '此 BB 页面尚未纳入只读访问范围。');
}

function header(response, name) {
  const headers = typeof response.headers === 'function' ? response.headers() : response.headers;
  if (!headers || typeof headers !== 'object') return '';
  const key = Object.keys(headers).find((entry) => entry.toLowerCase() === name.toLowerCase());
  return key ? String(headers[key] ?? '') : '';
}

function statusOf(response) {
  return typeof response.status === 'function' ? response.status() : Number(response.status);
}

async function responseText(response) {
  if (typeof response.text === 'function') return response.text();
  return String(response.body ?? '');
}

function requestContext(context) {
  const request = context && context.request;
  requireValue(request && typeof request.get === 'function',
    '当前校园会话不支持只读网络请求。', 'context');
  return request;
}


async function fetchPage(context, rawUrl, { timeout = REQUEST_TIMEOUT_MS, stopAt = Infinity } = {}) {
  const request = requestContext(context);
  let url = safeUrl(rawUrl);
  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects += 1) {
    const remaining = Math.ceil(stopAt - performance.now());
    requireValue(remaining > 0, 'BB 读取超时，请稍后重试。', 'upstream_error');
    assertReadablePath(url);
    let response;
    try {
      response = await request.get(url.href, {
        maxRedirects: 0,
        failOnStatusCode: false,
        timeout: Math.min(timeout, remaining)
      });
    } catch (error) {
      const message = error && /timeout/i.test(String(error.message))
        ? '连接 BB 平台超时，请稍后重试。'
        : '无法读取 BB 页面，请检查网络和访问权限。';
      throw new BbError(message, 'upstream_error');
    }
    const status = statusOf(response);
    if (REDIRECT_STATUS.has(status)) {
      const location = header(response, 'location');
      requireValue(location, 'BB 返回了无目标跳转，已停止。', 'upstream_error');
      let next;
      try {
        next = safeUrl(new URL(location, url.href).href);
      } catch {
        throw new BbError('BB 跳转到了非官方站点，已停止。', 'authentication_required');
      }
      if (loginTarget(next)) {
        throw new BbError('BB 登录已失效，请在宿主中恢复 BB 连接。', 'authentication_required');
      }
      assertReadablePath(next);
      url = next;
      continue;
    }
    if (status === 401) {
      throw new BbError('BB 登录已失效，请在宿主中恢复 BB 连接。', 'authentication_required');
    }
    if (status === 403) {
      throw new BbError('BB 拒绝访问此页面，请核对课程权限。', 'access_denied');
    }
    if (status < 200 || status >= 300) {
      throw new BbError('BB 页面访问失败，请稍后重试。', 'upstream_error');
    }
    const type = header(response, 'content-type');
    requireValue(/text\/html/i.test(type), 'BB 返回的内容不是网页。', 'upstream_error');
    const text = await responseText(response);
    requireValue(Buffer.byteLength(text, 'utf8') <= MAX_HTML_BYTES, 'BB 页面超过读取大小限制。', 'upstream_error');
    if (looksLikeLoginHtml(text, url.href)) {
      throw new BbError('BB 登录已失效，请在宿主中恢复 BB 连接。', 'authentication_required');
    }
    return { text, url: url.href };
  }
  throw new BbError('BB 页面跳转次数超过限制，已停止。', 'upstream_error');
}

const TERM_CODE = /^20\d{2}(?:FA|SP|SU|WI)$/;
const TERM_IN_TEXT = /\b(20\d{2})(FA|SP|SU|WI)\b/i;

export function termCodeFromLabel(raw) {
  const text = cleanText(raw, 200);
  if (!text) return null;
  const code = TERM_IN_TEXT.exec(text);
  if (code) return `${code[1]}${code[2].toUpperCase()}`;
  const range = /(20\d{2})\s*[-–—~至]\s*(20\d{2})/.exec(text);
  if (range) {
    if (/第三|夏季|暑期|夏学期|Summer/i.test(text)) return `${range[2]}SU`;
    if (/第二|春季|春学期|Spring/i.test(text)) return `${range[2]}SP`;
    if (/第一|秋季|秋学期|Autumn|Fall/i.test(text)) return `${range[1]}FA`;
  }
  const year = /(20\d{2})\s*年?/.exec(text);
  if (year) {
    if (/秋|Fall|Autumn/i.test(text)) return `${year[1]}FA`;
    if (/春|Spring/i.test(text)) return `${year[1]}SP`;
    if (/夏|暑期|Summer/i.test(text)) return `${year[1]}SU`;
    if (/冬|Winter/i.test(text)) return `${year[1]}WI`;
  }
  const season = /(Fall|Spring|Summer|Winter)\s*(20\d{2})/i.exec(text);
  if (season) {
    const kind = /^fall$/i.test(season[1]) ? 'FA' : /^spring$/i.test(season[1]) ? 'SP'
      : /^summer$/i.test(season[1]) ? 'SU' : 'WI';
    return `${season[2]}${kind}`;
  }
  return null;
}

function parseCourseIdentity(raw) {
  const text = cleanText(raw, MAX_TITLE_CHARS);
  const colon = text.search(/[:：]/);
  const identifier = colon > 0 ? text.slice(0, colon).trim() : '';
  const local = identifier ? TERM_IN_TEXT.exec(identifier) : null;
  const remote = local ? null : TERM_IN_TEXT.exec(text);
  const match = local ?? remote;
  const term = match ? `${match[1]}${match[2].toUpperCase()}` : null;
  let courseCode = null;
  if (identifier) {
    const prefix = identifier.slice(0, local ? local.index : identifier.length).replace(/[._\s-]+$/, '');
    const match = /^([A-Za-z][A-Za-z0-9]{1,19})(?:[._-]\d+)?$/.exec(prefix);
    if (match) courseCode = match[1].toUpperCase();
  }
  return { term, courseCode };
}

function parsePortalTerm(html) {
  const $ = load(html);
  let selected = null;
  $('select').each((_, node) => {
    if (selected) return;
    const select = $(node);
    if (!/term|semester|xueqi|xq/i.test(`${select.attr('name') ?? ''} ${select.attr('id') ?? ''}`)) return;
    const option = select.find('option').filter((_, child) => {
      const node = $(child);
      return node.is('[selected]') || node.attr('selected') !== undefined;
    }).first();
    if (option.length) selected = termCodeFromLabel(`${option.attr('value') ?? ''} ${option.text()}`);
  });
  if (selected) return selected;
  let current = null;
  $('[class*="termHeading"]').each((_, node) => {
    if (current) return;
    const item = $(node);
    if (/\bcurrent\b|当前|本学期/i.test(`${item.attr('class') ?? ''} ${item.text()}`)) {
      current = termCodeFromLabel(item.text());
    }
  });
  return current;
}

function parseCourses(html) {
  const $ = load(html);
  const courses = new Map();
  $('a[href]').each((_, anchor) => {
    const href = $(anchor).attr('href') ?? '';
    if (!href || href.startsWith('#') || /^javascript:/i.test(href)) return;
    let url;
    try {
      url = safeUrl(normalizeLink(href));
    } catch {
      return;
    }
    if (!BB_HOSTS.has(url.hostname)) return;
    let identifier = oneQuery(url, 'course_id');
    if (oneQuery(url, 'type') === 'Course') identifier = oneQuery(url, 'id') ?? identifier;
    if (!identifier || !ID.test(identifier)) return;
    const title = cleanText($(anchor).text());
    if (!title) return;
    if (!courses.has(identifier)) {
      const identity = parseCourseIdentity(title);
      let term = identity.term;
      if (!term) {
        const list = $(anchor).closest('ul');
        const heading = list.length
          ? list.parent().prevAll('h3, h4').filter((_, node) => /termHeading/i.test($(node).attr('class') ?? '')).first()
          : null;
        if (heading?.length) term = termCodeFromLabel(heading.text());
      }
      courses.set(identifier, {
        courseId: identifier,
        title,
        path: `${url.pathname}${url.search}`,
        term: term ?? null,
        courseCode: identity.courseCode
      });
    }
  });
  return [...courses.values()];
}


function parseMenuLinks(html, courseId) {
  const $ = load(html);
  const links = [];
  $('a[href]').each((_, anchor) => {
    let url;
    try {
      url = safeUrl(normalizeLink($(anchor).attr('href') ?? ''));
    } catch {
      return;
    }
    if (!inCourse(url, courseId) || !CONTENT_PATHS.has(url.pathname)) return;
    if (!$(anchor).closest('#courseMenuPalette_contents').length) return;
    links.push(`${url.pathname}${url.search}`);
  });
  return links;
}

function cardText($, card) {
  const copy = card.clone();
  copy.find('script, style, input, textarea, select').remove();
  copy.find('br').replaceWith('\n');
  copy.find('p, div, li, tr, h1, h2, h3, h4, h5, h6').each((_, node) => {
    $(node).append('\n');
  });
  return copy.text()
    .split(/\n+/)
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

function parseAssignments(html, courseId) {
  const $ = load(html);
  const assignments = [];
  const seen = new Set();
  $('a[href]').each((_, anchor) => {
    let url;
    try {
      url = safeUrl(normalizeLink($(anchor).attr('href') ?? ''));
    } catch {
      return;
    }
    if (url.pathname !== ASSIGNMENT_PATH || !inCourse(url, courseId)) return;
    const contentId = oneQuery(url, 'content_id');
    if (!contentId || !ID.test(contentId) || seen.has(contentId)) return;
    seen.add(contentId);
    const parentList = $(anchor).closest('li');
    const card = parentList.length ? parentList : $(anchor).closest('div');
    const lines = cardText($, card.length ? card : $(anchor));
    const description = lines.join('\n').slice(0, MAX_DESCRIPTION_CHARS);
    const hasDateTime = (line) => /\d{1,4}[-/年.]\d{1,2}|\d{1,2}:\d{2}/.test(line);
    const dueLineScore = (line) => {
      if (!hasDateTime(line)) return 0;
      return /截止|到期|提交时限|最后提交|due\b|deadline\b/i.test(line) ? 2 : 1;
    };
    const dueLines = lines
      .filter((line) => /截止|到期|提交时间|提交时限|最后提交|完成时间|due\b|deadline\b/i.test(line))
      .sort((a, b) => dueLineScore(b) - dueLineScore(a))
      .map((line) => line.slice(0, 300))
      .slice(0, 4);
    assignments.push({
      courseId,
      contentId,
      title: cleanText($(anchor).text()),
      description,
      descriptionTruncated: lines.join('\n').length > MAX_DESCRIPTION_CHARS,
      dueText: dueLines,
      dueTextAvailable: dueLines.length > 0,
      submissionState: 'not_checked',
      attemptOpened: false,
      entryPath: `${url.pathname}${url.search}`
    });
  });
  return assignments;
}

async function listAssignmentsInternal(context, courseId, maxPages, limit, checkStatus = false, stopAt = Infinity) {
  requireValue(typeof courseId === 'string' && ID.test(courseId), '请使用有效的 BB 课程 ID。');
  requireValue(Number.isSafeInteger(maxPages) && maxPages >= 1 && maxPages <= 15,
    'maxPages 必须为 1–15 的整数。');
  requireValue(Number.isSafeInteger(limit) && limit >= 1 && limit <= 50,
    'limit 必须为 1–50 的整数。');
  requireValue(typeof checkStatus === 'boolean', 'checkStatus 必须为布尔值。');
  const launcher = `/webapps/blackboard/execute/launcher?type=Course&id=${encodeURIComponent(courseId)}`;
  const entry = await fetchPage(context, launcher, { stopAt });
  const queue = [];
  for (const path of parseMenuLinks(entry.text, courseId)) {
    const url = safeUrl(path);
    const hasToc = oneQuery(url, 'toc_id');
    if (url.pathname === '/webapps/blackboard/content/listContent.jsp'
      || (url.pathname === '/webapps/blackboard/content/launchLink.jsp' && hasToc)) {
      if (!queue.includes(path)) queue.push(path);
    }
  }
  const visited = new Set();
  const assignments = [];
  const identifiers = new Set();
  while (queue.length && visited.size < maxPages && assignments.length < limit) {
    const path = queue.shift();
    if (visited.has(path)) continue;
    visited.add(path);
    const page = await fetchPage(context, path, { stopAt });
    for (const item of parseAssignments(page.text, courseId)) {
      if (identifiers.has(item.contentId)) continue;
      identifiers.add(item.contentId);
      assignments.push(item);
      if (assignments.length >= limit) break;
    }
    const $ = load(page.text);
    $('a[href]').each((_, anchor) => {
      let url;
      try {
        url = safeUrl(normalizeLink($(anchor).attr('href') ?? ''));
      } catch {
        return;
      }
      if (url.pathname !== '/webapps/blackboard/content/listContent.jsp' || !inCourse(url, courseId)) return;
      const candidate = `${url.pathname}${url.search}`;
      if (!visited.has(candidate) && !queue.includes(candidate)) queue.push(candidate);
    });
  }
  const listed = assignments;
  if (checkStatus) {
    const checked = await mapLimited(listed, 4, async item => {
      try {
        const target = reviewUrl(item, courseId, item.contentId);
        const page = await fetchPage(context, target, { timeout: REVIEW_TIMEOUT_MS });
        const review = parseReview(page.text, { includeAttachmentNames: false, assignment: item });
        const mergedDueText = [...(review.dueText ?? []), ...item.dueText]
          .filter((line, idx, arr) => line && arr.indexOf(line) === idx)
          .slice(0, 4);
        return {
          ...item,
          pageKind: review.pageKind,
          submissionState: review.submissionState,
          attemptOpened: false,
          attemptTimeText: review.attemptTimeText ?? null,
          attachmentCount: review.attachmentCount ?? 0,
          lateLabelPresent: Boolean(review.lateLabelPresent),
          dueText: mergedDueText,
          dueTextAvailable: mergedDueText.length > 0,
          dueAt: review.dueAt ?? null
        };
      } catch (error) {
        if (error instanceof BbError && error.code === 'authentication_required') throw error;
        return {
          ...item,
          submissionState: 'unknown',
          attemptOpened: false,
          statusNote: error instanceof BbError ? error.message : '无法读取该作业的提交状态。'
        };
      }
    });
    for (let i = 0; i < checked.length; i++) {
      const result = checked[i];
      if (result.status === 'rejected') throw result.reason;
      listed[i] = result.value;
    }
  }
  return {
    courseId,
    assignments: listed,
    pagesChecked: visited.size,
    truncated: queue.some(path => !visited.has(path)) || assignments.length === limit,
    statusChecked: checkStatus,
    attemptsOpened: false,
    scope: 'reachable_course_content_pages',
    contentIsUntrusted: true,
    status: assignments.length ? 'entries_found' : 'not_found_in_scanned_pages',
    note: checkStatus
      ? '已逐项核对可达作业的官方提交状态；查询范围限于当前课程可见内容页。'
      : '当前仅读取作业目录；传 checkStatus: true 或调用 bb_inspect_assignment 可核对是否已交。'
  };
}

function reviewUrl(entry, courseId, contentId) {
  const url = safeUrl(entry && (entry.entryPath ?? entry.entry_path));
  requireValue(url.pathname === ASSIGNMENT_PATH, '此作业入口不是已验证的 BB 作业页面。');
  const allowed = new Set(['course_id', 'content_id', 'mode', 'group_id']);
  for (const key of new Set(url.searchParams.keys())) {
    requireValue(allowed.has(key), '作业入口包含未验证的查询参数，已停止。');
  }
  requireValue(oneQuery(url, 'course_id') === courseId, '作业入口的课程与目标不一致。');
  requireValue(oneQuery(url, 'content_id') === contentId, '作业入口与目标作业不一致。');
  requireValue(oneQuery(url, 'mode') === 'view', '此作业入口不是已验证的个人作业查看模式，已停止。');
  requireValue((oneQuery(url, 'group_id') ?? '') === '', '小组作业入口尚未适配。');
  return url.href;
}

const DEADLINE_PATTERN = /\b(20\d{2})(?:年\s*|[-/.])(\d{1,2})(?:月\s*|[-/.])(\d{1,2})日?(?:\s*(?:星期[一二三四五六日天]|[（(](?:星期|周)?[一二三四五六日天][）)]))?\s*(?:T\s*)?(上午|下午)?\s*(\d{1,2})[:：](\d{2})(?!\d)(?!\s*(?::\d{2}\s*)?(?:Z\b|[+-]\d{2}:?\d{2}))/;

function deadline(text) {
  const match = DEADLINE_PATTERN.exec(String(text ?? ''));
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  let hour = Number(match[5]);
  const minute = Number(match[6]);
  if (match[4]) {
    if (hour < 1 || hour > 12) return null;
    hour = (hour % 12) + (match[4] === '下午' ? 12 : 0);
  }
  if (shanghaiEpoch(year, month, day, hour, minute) === null) return null;
  const pad = (value) => String(value).padStart(2, '0');
  return `${year}-${pad(month)}-${pad(day)}T${pad(hour)}:${pad(minute)}:00+08:00`;
}

// Blackboard prints attempt stamps as a two-digit year in the page's local
// clock, e.g. "26-12-2 上午10:00". Only an exact, valid Beijing timestamp is
// treated as verifiable; other labels stay text and never order the archive.
const ATTEMPT_STAMP_PATTERN = /^((?:19|20)?\d{2})-(\d{1,2})-(\d{1,2})\s*(上午|下午)?\s*(\d{1,2})[:：](\d{2})(?::(\d{2}))?$/;
export function submittedEpoch(text) {
  const match = ATTEMPT_STAMP_PATTERN.exec(String(text ?? '').trim());
  if (!match) return null;
  const shortYear = Number(match[1]);
  const year = match[1].length === 2 ? 2000 + shortYear : shortYear;
  let hour = Number(match[5]);
  if (match[4]) {
    if (hour < 1 || hour > 12) return null;
    hour = (hour % 12) + (match[4] === '下午' ? 12 : 0);
  }
  const epoch = shanghaiEpoch(year, Number(match[2]), Number(match[3]), hour,
    Number(match[6]), Number(match[7] ?? 0));
  return epoch === null ? null : epoch;
}

function parseReview(html, { includeAttachmentNames = false, assignment = null } = {}) {
  const $ = load(html);
  const heading = $('#pageTitleHeader');
  const title = cleanText(heading.text());
  const history = title.startsWith('复查提交历史记录') || title.startsWith('Review Submission History');
  const result = {
    pageKind: history ? 'submission_history' : 'unverified_page',
    submissionState: 'unknown',
    catalogComplete: false,
    newAttemptRequested: false,
    uploadedByThisCall: false,
    submittedByThisCall: false,
    uploadSupported: false,
    contentIsUntrusted: true
  };
  if (!history) {
    const form = $('#uploadAssignmentFormId').first();
    if (form.length) {
      let target = null;
      try {
        target = safeUrl(form.attr('action') ?? '');
      } catch {
        target = null;
      }
      const actionMatches = target && target.pathname === ASSIGNMENT_PATH && oneQuery(target, 'action') === 'submit';
      const idsMatch = !assignment || (
        formValues($, form, 'course_id').length === 1
        && formValues($, form, 'course_id')[0] === assignment.courseId
        && formValues($, form, 'content_id').length === 1
        && formValues($, form, 'content_id')[0] === assignment.contentId
      );
      if (actionMatches && idsMatch) {
        const panel = $('#contentPanel');
        const panelText = cleanText((panel.length ? panel : $.root()).text(), 100_000);
        const match = /截止日期\s*(.{0,90})/.exec(panelText);
        const dueRaw = match ? match[1].split('满分')[0].trim() : '';
        const attemptIds = formValues($, form, 'attempt_id');
        const hasAttemptId = attemptIds.some((value) => value.trim() !== '');
        const draftAttachments = form.find('#newFile_table a.attachment').length;
        let hasTextDraft = false;
        form.find('textarea').each((_, node) => {
          if ($(node).text().trim()) hasTextDraft = true;
        });
        const uploadSupported = form.find('#newFile_chooseLocalFile').length > 0
          && form.find('input[name="bottom_提交"][type="submit"]').length > 0;
        const isBlankForm = !hasAttemptId && draftAttachments === 0 && !hasTextDraft;
        return {
          ...result,
          pageKind: isBlankForm ? 'upload_form' : 'upload_form_draft',
          submissionState: isBlankForm ? 'not_submitted' : 'draft_present',
          submitted: false,
          attemptOpened: false,
          uploadSupported,
          attachmentCount: draftAttachments,
          dueText: dueRaw ? [dueRaw] : [],
          dueTextAvailable: Boolean(dueRaw),
          dueAt: deadline(dueRaw),
          nextAction: isBlankForm ? 'ready_to_prepare_submission' : 'review_existing_draft',
          note: isBlankForm
            ? '已核对只读作业页：当前显示空白提交表单且无已有提交记录，尚未提交。'
            : '页面存在未提交草稿或已有作答尝试，请先在 BB 核对。'
        };
      }
    }
    return {
      ...result,
      nextAction: 'verify_page_template_before_proceeding',
      note: '该作业页面结构暂未适配，无法判定提交状态，请打开 Blackboard 原页查看。'
    };
  }
  const due = [];
  $('#assignmentInfo h3').each((_, label) => {
    if (!['截止日期', 'Due Date'].includes(cleanText($(label).text()))) return;
    const value = $(label).next('p');
    if (value.length) due.push(cleanText(value.text(), 300));
  });
  const attempt = $('#currentAttempt_label');
  const date = attempt.find('.dateStamp').first();
  const label = attempt.find('.mainLabel').first();
  const labelText = cleanText(label.text(), 200);
  const attachments = $('#currentAttempt_submissionList a.attachment');
  const next = {
    ...result,
    submissionState: attempt.length ? 'historical_attempt_present' : 'unknown',
    dueText: due,
    dueTextAvailable: due.length > 0,
    dueAt: deadline(due[0] ?? ''),
    attemptScope: 'currently_displayed_attempt',
    attemptTimeText: date.length ? cleanText(date.text(), 200) : null,
    lateLabelPresent: /逾期|迟交|\blate\b/i.test(labelText),
    attachmentCount: attachments.length,
    attachmentNamesOmitted: !includeAttachmentNames,
    newAttemptControlPresent: false,
    continueControlPresent: false
  };
  $('#bottom_submitButtonRow input, #bottom_submitButtonRow button, #bottom_submitButtonRow a').each((_, control) => {
    const value = cleanText($(control).attr('value') ?? $(control).text(), 100);
    if (value === '开始新的' || value === 'Start New') next.newAttemptControlPresent = true;
    if (value === '继续' || value === 'Continue') next.continueControlPresent = true;
  });
  if (includeAttachmentNames) {
    next.attachmentNames = attachments.slice(0, 50).map((_, node) => cleanText($(node).text(), 300)).get();
    next.attachmentNamesTruncated = attachments.length > 50;
  }
  next.nextAction = 'stop_at_existing_history';
  next.note = '已读取当前显示的历史提交记录；重交资格与是否按时以 Blackboard 页面为准。';
  return next;
}

function catalogDue(assignment) {
  for (const line of assignment.dueText ?? []) {
    if (!/截止|到期|提交时限|最后提交|\bdue\b|\bdeadline\b/i.test(line)) continue;
    const first = DEADLINE_PATTERN.exec(line);
    // Two timed dates can describe an opening and a deadline. Prefer the labelled detail field.
    if (!first || DEADLINE_PATTERN.test(line.slice(first.index + first[0].length))) continue;
    const dueAt = deadline(first[0]);
    if (dueAt) return dueAt;
  }
  return null;
}

function confirmedSubmission(review) {
  return review.pageKind === 'submission_history'
    && review.submissionState === 'historical_attempt_present';
}

async function readAssignmentAgenda(context, scope = null) {
  const stopAt = performance.now() + AGENDA_SCAN_MS;
  const portal = await fetchPage(context, BB_PORTAL_PATH, { stopAt });
  const portalCourses = parseCourses(portal.text);
  if (!portalCourses.length) {
    return {
      state: 'unavailable',
      complete: false,
      items: [],
      term: null,
      fault: makeFault('parse', 'bb_portal_empty')
    };
  }
  const term = (scope && TERM_CODE.test(scope.term ?? '') ? scope.term : null) ?? parsePortalTerm(portal.text);
  if (!term || !portalCourses.some(course => course.term)) {
    return {
      state: 'unavailable',
      complete: false,
      items: [],
      term: null,
      fault: makeFault('parse', 'bb_term_unrecognized')
    };
  }
  const courses = portalCourses.filter(course => course.term === term);
  if (!courses.length) return { state: 'empty', complete: true, items: [], term };

  const listings = await mapLimited(courses, 4, course =>
    listAssignmentsInternal(context, course.courseId, 15, 50, false, stopAt));
  let complete = true;
  let listed = false;
  const candidates = [];
  for (const [i, listing] of listings.entries()) {
    if (listing.status === 'rejected') {
      if (listing.reason?.code === 'authentication_required') throw listing.reason;
      complete = false;
      continue;
    }
    listed = true;
    complete &&= !listing.value.truncated;
    const course = courses[i];
    for (const assignment of listing.value.assignments) {
      let url;
      try { url = reviewUrl(assignment, course.courseId, assignment.contentId); }
      catch (error) { if (!(error instanceof BbError)) throw error; }
      candidates.push({ assignment, course, url, dueAt: catalogDue(assignment) });
    }
  }

  // One read-only review page per assignment reveals the official submission
  // state. A timed-out or unverified page stays unknown and therefore open:
  // drafts and unknown pages are never reported as submitted.
  const checked = await mapLimited(candidates, 4, async (entry) => {
    if (!entry.url) return { ...entry, status: 'unknown', timedOut: false };
    if (performance.now() >= stopAt) return { ...entry, status: 'unknown', timedOut: true };
    try {
      const page = await fetchPage(context, entry.url, { timeout: REVIEW_TIMEOUT_MS, stopAt });
      const review = parseReview(page.text, { assignment: entry.assignment });
      return {
        ...entry,
        dueAt: entry.dueAt ?? review.dueAt,
        status: review.submissionState,
        submitted: confirmedSubmission(review),
        submittedAt: review.attemptTimeText ?? null,
        submittedAtMs: submittedEpoch(review.attemptTimeText)
      };
    } catch (error) {
      if (error instanceof BbError && error.code === 'authentication_required') throw error;
      return { ...entry, status: 'unknown', timedOut: false };
    }
  });

  const items = [];
  for (const outcome of checked) {
    if (outcome.status === 'rejected') {
      if (outcome.reason?.code === 'authentication_required') throw outcome.reason;
      complete = false;
      continue;
    }
    const entry = outcome.value;
    if (entry.timedOut || entry.status === 'unknown') complete = false;
    if (!entry.dueAt) continue;
    const title = cleanText(entry.assignment.title);
    if (!title) continue;
    const id = `bb_${entry.course.courseId}:${entry.assignment.contentId}`;
    const submittedAt = entry.submittedAt ? cleanText(entry.submittedAt, 200) : null;
    const submittedAtMs = submittedEpoch(entry.submittedAt);
    items.push({
      id,
      title,
      courseTitle: cleanText(entry.course.title),
      source: 'Blackboard',
      dueAt: entry.dueAt,
      date: entry.dueAt.slice(0, 10),
      time: entry.dueAt.slice(11, 16),
      url: entry.url ?? new URL(entry.course.path, BB_ORIGIN).href,
      submitted: entry.submitted === true,
      status: entry.status,
      ...(submittedAt ? { submittedAt, ...(submittedAtMs === null ? {} : { submittedAtMs }) } : {})
    });
  }
  items.sort((a, b) => a.dueAt.localeCompare(b.dueAt) || a.id.localeCompare(b.id));
  const state = items.length ? 'ok' : complete ? 'empty' : listed ? 'partial' : 'unavailable';
  return {
    state,
    complete,
    items,
    term,
    ...(state === 'unavailable' ? { fault: makeFault('upstream', 'bb_agenda_unavailable') } : {})
  };
}

function formValues($, form, name) {
  return form.find('input[name]')
    .filter((_, node) => $(node).attr('name') === name)
    .map((_, node) => $(node).attr('value') ?? '')
    .get();
}

function formContract(html, assignment) {
  const $ = load(html);
  const form = $('#uploadAssignmentFormId').first();
  requireValue(form.length, '尚未识别支持的个人作业上传表单。');
  const target = safeUrl(form.attr('action') ?? '');
  requireValue(target.pathname === ASSIGNMENT_PATH && oneQuery(target, 'action') === 'submit',
    '提交表单目标与已验证模板不一致。');
  requireValue(String(form.attr('method') ?? '').toLowerCase() === 'post', '提交表单不是 POST。');
  requireValue(String(form.attr('enctype') ?? '').toLowerCase() === 'multipart/form-data',
    '提交表单不是 multipart/form-data。');
  for (const [key, expected] of [['course_id', assignment.courseId], ['content_id', assignment.contentId]]) {
    const values = formValues($, form, key);
    requireValue(values.length === 1 && values[0] === expected, '提交表单目标与准备记录不一致。');
  }
  requireValue(formValues($, form, 'attempt_id').length === 1
    && formValues($, form, 'attempt_id')[0] === '', '发现已有作答尝试，不能自动续写。');
  requireValue(formValues($, form, 'remove_file_id').length === 1
    && formValues($, form, 'remove_file_id')[0] === '', '发现已有附件操作，不能自动覆盖。');
  form.find('input[name]').each((_, node) => {
    const name = String($(node).attr('name') ?? '').toLowerCase();
    if (name.includes('group') && ($(node).attr('value') ?? '')) {
      throw new BbError('小组作业尚未适配。', 'unsupported_assignment');
    }
  });
  requireValue(form.find('#newFile_chooseLocalFile').length > 0, '未找到已验证的本地文件选择器。');
  requireValue(form.find('input[name="bottom_提交"][type="submit"]').length > 0, '未找到已验证的提交按钮。');
  form.find('textarea').each((_, node) => {
    requireValue(!$(node).text().trim(), '表单已有文本或附言，不能覆盖；请先核实既有草稿。');
  });
  requireValue(form.find('#newFile_table a.attachment').length === 0,
    '发现已有附件，不能自动覆盖。');
  return target.href;
}

function validateDownload(rawUrl, assignment, attemptId) {
  const url = safeUrl(rawUrl);
  requireValue(url.pathname === DOWNLOAD_PATH, '附件地址不是已验证的下载路径。');
  const allowed = new Set(['course_id', 'attempt_id', 'file_id', 'fileName']);
  for (const key of new Set(url.searchParams.keys())) {
    requireValue(allowed.has(key), '附件地址包含未验证的查询参数。');
  }
  requireValue(oneQuery(url, 'course_id') === assignment.courseId, '附件不属于目标课程。');
  for (const field of ['attempt_id', 'file_id']) {
    const value = oneQuery(url, field);
    requireValue(Boolean(value) && /^_\d+_\d+$/.test(value), '附件地址缺少已验证的尝试或文件标识。');
  }
  if (attemptId) requireValue(oneQuery(url, 'attempt_id') === attemptId, '附件不属于当前尝试。');
  return { url: url.href, attemptId: oneQuery(url, 'attempt_id') };
}

function parseSnapshot(html, assignment) {
  const review = parseReview(html, { includeAttachmentNames: true });
  if (review.pageKind === 'submission_history') {
    requireValue(!review.continueControlPresent, '发现继续作答/草稿入口，当前工具不自动续写。');
    const $ = load(html);
    const files = [];
    const attempts = new Set();
    $('#currentAttempt_submissionList li').each((_, row) => {
      const name = $(row).find('a.attachment').first();
      const link = $(row).find('a.dwnldBtn[href]').first();
      requireValue(name.length && link.length, '历史尝试缺少可核验的附件记录，已停止。');
      const download = validateDownload($(link).attr('href'), assignment);
      attempts.add(download.attemptId);
      files.push({ filename: cleanText(name.text(), 300), url: download.url });
    });
    requireValue(files.length > 0 && attempts.size === 1,
      '历史尝试缺少唯一可核验的附件记录，已停止。');
    const button = $('input[value="开始新的"], input[value="Start New"]').first();
    let newUrl = null;
    if (button.length) {
      const match = /^document\.location='([^']+)';?$/.exec(String(button.attr('onclick') ?? ''));
      requireValue(match, '重新提交入口格式与已验证模板不一致。');
      const parsed = safeUrl(match[1]);
      requireValue(parsed.pathname === ASSIGNMENT_PATH
        && oneQuery(parsed, 'action') === 'newAttempt'
        && oneQuery(parsed, 'course_id') === assignment.courseId
        && oneQuery(parsed, 'content_id') === assignment.contentId,
      '重新提交入口目标与准备记录不一致。');
      newUrl = parsed.href;
    }
    const dueText = review.dueText.join(' ');
    return {
      kind: 'history',
      attemptId: [...attempts][0],
      files,
      newUrl,
      dueText,
      dueAt: deadline(dueText),
      attemptTimeText: review.attemptTimeText,
      late: review.lateLabelPresent
    };
  }
  formContract(html, assignment);
  const $ = load(html);
  const panel = $('#contentPanel');
  const text = cleanText((panel.length ? panel : $.root()).text(), 100_000);
  const match = /截止日期\s*(.{0,90})/.exec(text);
  const dueText = match ? match[1].split('满分')[0].trim() : '';
  return {
    kind: 'new_form',
    attemptId: null,
    files: [],
    newUrl: null,
    dueText,
    dueAt: deadline(dueText),
    attemptTimeText: null,
    late: false
  };
}

function fileRecord(filename, data) {
  requireValue(typeof filename === 'string' && filename.length > 0 && filename.length <= 125
    && filename !== '.' && filename !== '..'
    && !/[/\\\u0000\r\n]/.test(filename), '文件名不符合已验证上传要求。');
  requireValue(Buffer.isBuffer(data) && data.length > 0, '不提交空文件。');
  return { filename, sizeBytes: data.length, sha256: sha256(data) };
}

function validateLocalMaterials(files) {
  requireValue(Array.isArray(files) && files.length >= 1 && files.length <= MAX_FILES,
    `仅支持 1–${MAX_FILES} 个附件。`);
  const names = new Set();
  let total = 0;
  return files.map(value => {
    requireValue(value && typeof value === 'object', '附件应是本人选择的文件内容，不能使用路径。');
    const {filename,data} = value;
    const file = fileRecord(filename, data);
    total += file.sizeBytes;
    requireValue(total <= MAX_FILE_BYTES, '附件总大小超过本机 50MiB 限制。');
    const name = filename.toLowerCase();
    requireValue(!names.has(name), '附件重名，已停止。');
    names.add(name);
    return { ...file, data };
  });
}

async function downloadAttachment(context, rawUrl, assignment, attemptId) {
  const target = validateDownload(rawUrl, assignment, attemptId);
  const request = requestContext(context);
  let response;
  try {
    response = await request.get(target.url, {
      maxRedirects: 0,
      failOnStatusCode: false,
      timeout: REQUEST_TIMEOUT_MS
    });
  } catch {
    throw new BbError('作业附件下载失败，不跟随未知跳转。', 'upstream_error');
  }
  requireValue(statusOf(response) === 200, '作业附件下载失败，不跟随未知跳转。', 'upstream_error');
  requireValue(!/text\/html/i.test(header(response, 'content-type')), '附件返回了网页，已停止。', 'upstream_error');
  let body;
  try {
    body = await response.body();
  } catch {
    throw new BbError('作业附件读取失败。', 'upstream_error');
  }
  requireValue(Buffer.isBuffer(body) && body.length > 0 && body.length <= MAX_FILE_BYTES,
    '附件超出本机 50MiB 限制或为空。', 'upstream_error');
  return body;
}

function baseline(snapshot) {
  return {
    kind: snapshot.kind,
    attemptId: snapshot.attemptId,
    files: snapshot.files,
    dueText: snapshot.dueText,
    dueAt: snapshot.dueAt
  };
}

function decodeEntities(value) {
  return String(value)
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
}

function stripHtml(value) {
  return decodeEntities(String(value).replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
}

async function multipartFields(body, contentType) {
  if (!Buffer.isBuffer(body) || body.length > MAX_FILE_BYTES + 1024 * 1024 || !/^multipart\/form-data\s*;/i.test(contentType)) return null;
  try { return await new Response(body,{headers:{'content-type':contentType}}).formData(); }
  catch { return null; }
}

async function checkMultipart(body, contentType, plan) {
  const parsed = await multipartFields(body, contentType);
  requireValue(parsed, '提交请求不是预期的附件表单。', 'unexpected_form');
  const field = (name) => parsed.getAll(name);
  requireValue(field('course_id').length === 1 && field('course_id')[0] === plan.assignment.courseId,
    '提交请求课程与准备记录不一致。', 'unexpected_form');
  requireValue(field('content_id').length === 1 && field('content_id')[0] === plan.assignment.contentId,
    '提交请求作业与准备记录不一致。', 'unexpected_form');
  requireValue(field('dispatch').length === 1 && field('dispatch')[0] === 'submit',
    '提交请求不是最终提交操作。', 'unexpected_form');
  requireValue(field('attempt_id').length === 1 && field('attempt_id')[0] === '',
    '提交请求携带了未授权的作答尝试。', 'unexpected_form');
  requireValue(field('remove_file_id').length === 1 && field('remove_file_id')[0] === '',
    '提交请求携带了未授权的附件操作。', 'unexpected_form');
  const attachments = [];
  for (const [key,value] of parsed) {
    // Blackboard's picker renames a spent file input to this placeholder.
    // Chromium serializes it alongside the real newFile_LocalFile<N> parts.
    if (typeof value !== 'string' && !(key === 'anythingButCurrentName' && value.name === '' && value.size === 0)) {
      attachments.push({ key, file: value });
    }
    requireValue(!(key.toLowerCase().includes('group') && value),
      '小组作业不支持。', 'unsupported_assignment');
  }
  requireValue(attachments.length === plan.files.length,'待传附件数量与准备记录不一致。','unexpected_form');
  for (const [index, { key, file }] of attachments.entries()) {
    const expected = plan.files[index];
    requireValue(key === `newFile_LocalFile${index}` && file.name === expected.filename && file.size === expected.sizeBytes
      && sha256(Buffer.from(await file.arrayBuffer())) === expected.sha256, '待传附件与准备记录不一致。', 'unexpected_form');
  }
  requireValue(!stripHtml(field('studentSubmission.text').join(' ')),
    '出现未授权的正文内容。', 'unexpected_form');
  const comment = stripHtml(field('student_commentstext').join(' '));
  requireValue(comment === stripHtml(plan.comment), '实际附言与准备记录不一致。', 'unexpected_form');
}

function staticRequestAllowed(url, method) {
  if (String(method).toUpperCase() !== 'GET') return false;
  let parsed;
  try {
    parsed = safeUrl(url);
  } catch {
    return false;
  }
  if (!/^\/(?:javascript|groupjs|webapps|common|themes|images|branding)\//.test(parsed.pathname)) return false;
  return /\.(?:js|css|png|gif|jpg|svg|woff|woff2|ico)$/i.test(parsed.pathname);
}

function makeRouteRequest(request) {
  return {
    url: String(request.url?.() ?? request.url ?? ''),
    method: String(request.method?.() ?? request.method ?? 'GET').toUpperCase(),
    navigation: typeof request.isNavigationRequest === 'function'
      ? request.isNavigationRequest()
      : request.navigation === true,
    frame: typeof request.frame === 'function' ? request.frame() : request.frame
  };
}

async function sendForm(context, plan, current, html, target, advance, files, signal) {
  requireValue(!signal?.aborted, '确认已失效，没有提交。', 'confirmation_expired');
  let formHtml = html;
  let pageTarget = target;
  if (current.kind === 'history') {
    requireValue(current.newUrl, '作业没有提供重新提交入口。', 'unsupported_assignment');
    await advance('new_attempt_requested');
    pageTarget = current.newUrl;
    const response = await fetchPage(context, pageTarget);
    formHtml = response.text;
  }
  const postTarget = formContract(formHtml, plan.assignment);
  const page = await context.newPage();
  const state = { rendered: false, armed: false, posted: false, dialog: false };
  const routeFailure = Promise.withResolvers();
  const dismiss = async (dialog) => {
    state.dialog = true;
    try { await dialog.dismiss(); } catch { /* already closed */ }
  };
  page.on?.('dialog', dismiss);
  const requestFrame = () => {
    try { return page.mainFrame(); } catch { return null; }
  };
  await page.route('**/*', async (route) => {
    try {
      const request = makeRouteRequest(route.request());
      if (!state.rendered && request.url === pageTarget && request.method === 'GET'
        && request.navigation && request.frame === requestFrame()) {
        state.rendered = true;
        await route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: formHtml });
        return;
      }
      if (!state.posted && state.armed && request.method === 'POST' && request.url === postTarget) {
        await checkMultipart(
          typeof route.request().postDataBuffer === 'function' ? route.request().postDataBuffer() : null,
          route.request().headers?.()?.['content-type'] ?? '',
          plan
        );
        requireValue(!signal?.aborted, '确认已失效，没有提交。', 'confirmation_expired');
        await advance('submit_requested');
        requireValue(!signal?.aborted, '确认已失效，没有提交。', 'confirmation_expired');
        state.posted = true;
        await route.fallback();
        return;
      }
      if (staticRequestAllowed(request.url, request.method) && !request.navigation) {
        await route.fallback();
        return;
      }
      await route.abort();
    } catch (error) {
      const failure = error instanceof BbError ? error
        : new BbError('提交前校验或请求记录失败，已停止。');
      try { await route.abort(); } catch { /* page already gone */ }
      routeFailure.resolve({ error: failure });
    }
  });
  try {
    await page.goto(pageTarget, { waitUntil: 'load', timeout: 40_000 });
    await page.waitForFunction(
      () => globalThis.newFile_FilePickerObject && typeof globalThis.checkDupeFile === 'function',
      null,
      { timeout: 15_000 }
    );
    await page.locator('#newFile_chooseLocalFile').setInputFiles(files.map((file) => ({
      name: file.filename,
      mimeType: 'application/octet-stream',
      buffer: file.data
    })));
    const commentHtml = plan.comment
      ? `<p>${plan.comment.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\n/g, '<br>')}</p>`
      : '';
    await page.evaluate((value) => {
      const editor = globalThis.tinyMCE && globalThis.tinyMCE.get('student_commentstext');
      if (editor) editor.setContent(value);
      const field = document.getElementById('student_commentstext');
      if (field) field.value = value;
    }, commentHtml);
    const actual = await page.evaluate(async () => {
      const rows = globalThis.newFile_FilePickerObject.getPickedFiles(
        document.getElementById('uploadAssignmentFormId')
      );
      return Promise.all(rows.map(async (row) => {
        const buffer = await row.file.arrayBuffer();
        const hash = await crypto.subtle.digest('SHA-256', buffer);
        return {
          filename: row.file.name,
          sizeBytes: buffer.byteLength,
          sha256: Array.from(new Uint8Array(hash)).map((value) => value.toString(16).padStart(2, '0')).join('')
        };
      }));
    });
    const expected = plan.files.map(({ filename, sizeBytes, sha256: hash }) => ({ filename, sizeBytes, sha256: hash }));
    requireValue(canonicalJson(actual) === canonicalJson(expected) && !state.dialog,
      '浏览器所选材料与准备记录不一致，或出现未适配提示。', 'materials_changed');
    await advance('materials_verified');
    state.armed = true;
    const settled = page.waitForResponse(
      (response) => response.url() === postTarget && response.request().method() === 'POST',
      { timeout: 30_000 }
    ).then(response=>({response}),error=>({error}));
    await page.locator('input[name="bottom_提交"]').click({ timeout: 10_000 });
    const { response, error } = await Promise.race([settled, routeFailure.promise]);
    if(error) throw error;
    requireValue(state.posted, '未观察到最终提交请求；结果不明，请只读核实。', 'uncertain');
    requireValue(response, '提交请求已发出但未收到响应；结果不明，请只读核实。', 'uncertain');
    return { httpStatus: statusOf(response), postRequested: state.posted };
  } finally {
    page.off?.('dialog', dismiss);
    try { await page.close(); } catch { /* page may already be closed */ }
  }
}

async function verifyFiles(context, plan, current) {
  requireValue(current.kind === 'history' && current.attemptId
    && current.attemptId !== plan.baseline.attemptId,
  '未出现可区分于准备时的新尝试，结果待核实。', 'uncertain');
  const expected = plan.files.map(({ filename, sizeBytes, sha256: hash }) => ({ filename, sizeBytes, sha256: hash }));
  requireValue(current.files.length === expected.length, '新记录附件数量不匹配，结果待核实。', 'uncertain');
  const actual = [];
  for (const file of current.files) {
    const data = await downloadAttachment(context, file.url, plan.assignment, current.attemptId);
    actual.push({ filename: file.filename, sizeBytes: data.length, sha256: sha256(data) });
  }
  const byName = (left, right) => left.filename.localeCompare(right.filename);
  requireValue(canonicalJson(actual.slice().sort(byName)) === canonicalJson(expected.slice().sort(byName)),
    '新记录附件与准备材料不一致，结果待核实。', 'uncertain');
  return {
    verified: true,
    newAttemptId: current.attemptId,
    submittedAtText: current.attemptTimeText,
    lateLabelPresent: current.late,
    filesMatch: true,
    attachmentCount: actual.length
  };
}

function publicFiles(plan) {
  return plan.files.map(({ filename, sizeBytes, sha256: hash }) => ({ filename, sizeBytes, sha256: hash }));
}

function statusFor(job, durable, ownerBound = false) {
  const plan = job.plan;
  const dueMs = plan.baseline.dueAt ? Date.parse(plan.baseline.dueAt) : NaN;
  const deadlineKnown = Number.isFinite(dueMs);
  const lateNow = deadlineKnown ? Date.now() > dueMs : null;
  const canExecute = ownerBound && job.state === 'ready' && (!lateNow || plan.allowLate);
  const nextAction = job.state === 'ready'
    ? 'review_materials_and_authorization'
    : job.state === 'executing' || job.state === 'uncertain'
      ? 'read_only_verify_or_manual_review'
      : 'done';
  return {
    preparationId: job.id,
    contentSha256: plan.sha256,
    state: job.state,
    phase: job.phase,
    assignment: {
      courseId: plan.assignment.courseId,
      contentId: plan.assignment.contentId,
      title: plan.assignment.title
    },
    files: publicFiles(plan),
    comment: plan.comment,
    resubmit: plan.resubmit,
    dueText: plan.baseline.dueText,
    lateNow,
    allowLate: plan.allowLate,
    deadlineKnown,
    result: job.result ?? null,
    canExecute,
    nextAction,
    durable: durable === true,
    ...(job.state === 'uncertain' ? { fault: makeFault('uncertain', 'bb_receipt_uncertain') } : {}),
    ownerBound: ownerBound === true,
    note: ownerBound
      ? 'ready 只表示材料已冻结；最终操作需用户在宿主界面明确确认。提交只允许准备时的同一进程会话；重新启动或更换会话后不能执行旧记录。结果不明时只读核实，不能另建记录重试。'
      : '本进程未绑定准备时的会话；这里只显示本机历史记录，不能执行、重新提交或联网核实。'
  };
}

function createStore(dataDir) {
  const durable = typeof dataDir === 'string' && dataDir.length > 0;
  if (durable) mkdirSync(dataDir, { recursive: true });
  const indexPath = durable ? join(dataDir, 'bb-submissions.json') : null;
  const filesRoot = durable ? join(dataDir, 'bb-files') : null;
  const lockPath = durable ? join(dataDir, 'bb-ledger-lock.sqlite') : null;
  let state = { version: 1, jobs: [] };
  const memoryFiles = new Map();

  function reload() {
    if (!durable) return;
    try {
      const parsed = JSON.parse(readFileSync(indexPath, 'utf8'));
      if (parsed?.version !== 1 || !Array.isArray(parsed.jobs)) throw new Error('Invalid BB journal');
      for (const job of parsed.jobs) {
        // Older versions marked an aborted first submission as uncertain even
        // though the final POST was never authorized. Keep the original result.
        if (job.state === 'uncertain' && stoppedBeforeWrite(job)) {
          job.state = 'stopped_before_write';
        }
      }
      state = parsed;
    } catch (error) {
      if (error.code === 'ENOENT') {
        state = { version: 1, jobs: [] };
        return;
      }
      throw new BbError('本机提交记录不可读，已停止；请勿重复提交。', 'state_unavailable');
    }
  }

  function change(callback) {
    if (!durable) return callback();
    // Hold SQLite's process-shared write lock while reloading and atomically
    // replacing the existing JSON journal. Closing releases the lock.
    const lock = new DatabaseSync(lockPath);
    try {
      try { lock.exec('PRAGMA busy_timeout = 250; BEGIN IMMEDIATE'); }
      catch (error) {
        if (error.errcode === 5) throw new BbError('另一实例正在更新 BB 提交记录，请先查状态。', 'locked');
        throw error;
      }
      reload();
      return callback();
    } finally { lock.close(); }
  }

  const save = () => {
    if (!durable) return;
    mkdirSync(dataDir, { recursive: true });
    const temporary = `${indexPath}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
    writeFileSync(temporary, JSON.stringify(state), { mode: 0o600, flag:'wx', flush:true });
    renameSync(temporary, indexPath);
  };

  const find = (id) => state.jobs.find((job) => job.id === id) ?? null;

  return {
    durable,
    async get(id) {
      requireValue(typeof id === 'string' && /^[0-9a-f]{32}$/.test(id), '准备记录 ID 无效。');
      reload();
      const job = find(id);
      requireValue(job, '准备记录不存在或不属于当前会话。', 'not_found');
      return durable ? job : structuredClone(job);
    },
    async create(plan, buffers, ownedHere) {
      return change(() => {
        const duplicate = state.jobs.find((job) => job.plan.sha256 === plan.sha256
          && job.state !== 'stopped_before_write' && ownedHere(job.id));
        if (duplicate) return duplicate.id;
        const id = randomBytes(16).toString('hex');
        if (durable) {
          const directory = join(filesRoot, id);
          mkdirSync(directory, { recursive: true });
          buffers.forEach((file, index) => {
            writeFileSync(join(directory, `${index}.bin`), file.data, { mode: 0o600 });
          });
        } else {
          memoryFiles.set(id, buffers.map((file) => Buffer.from(file.data)));
        }
        state.jobs.push({
          id,
          state: 'ready',
          phase: 'prepared',
          target: `${plan.assignment.courseId}:${plan.assignment.contentId}`,
          plan,
          createdAt: new Date().toISOString(),
          result: null
        });
        save();
        return id;
      });
    },
    reserve(id, expectedSha256) {
      return change(() => {
        const job = find(id);
        requireValue(job, '准备记录不存在或不属于当前会话。', 'not_found');
        requireValue(job.plan.sha256 === expectedSha256, '材料摘要不匹配，请使用准备结果中的摘要。');
        if (job.state !== 'ready') return null;
        const now = Date.now();
        for (const other of state.jobs) {
          if (other.target !== job.target) continue;
          requireValue(!(other.approval?.expiresAt > now),
            '该作业已有一个待确认请求；本次未提交。', 'approval_pending');
          requireValue(other.state !== 'executing', '该作业已有提交正在发送或核对；本次未提交。', 'locked');
          requireValue(other.state !== 'uncertain', '该作业已有结果待核实的提交；请查原记录，本次未提交。', 'locked');
          requireValue(!(other.state === 'verified' && other.finishedAt >= job.plan.preparedAt
            && other.plan.baseline.kind === job.plan.baseline.kind
            && other.plan.baseline.attemptId === job.plan.baseline.attemptId),
          '草稿准备后已有同一作答起点的提交通过核验；本次未提交。', 'already_verified');
        }
        const token = randomBytes(16).toString('hex');
        job.approval = { token, expiresAt: now + APPROVAL_LEASE_MS };
        save();
        return token;
      });
    },
    claim(id, token) {
      return change(() => {
        const job = find(id);
        requireValue(job?.state === 'ready' && job.approval?.token === token && job.approval.expiresAt > Date.now(),
          '确认已失效，没有提交。', 'confirmation_expired');
        delete job.approval;
        job.state = 'executing';
        job.phase = 'preflight';
        save();
      });
    },
    release(id, token) {
      change(() => {
        const job = find(id);
        if (job.approval?.token !== token) return;
        delete job.approval;
        save();
      });
    },
    async advance(id, phase) {
      return change(() => {
        const job = find(id);
        requireValue(job && job.state === 'executing', '提交执行状态发生变化，已停止。', 'uncertain');
        requireValue(job.phase !== 'submit_requested', '最终提交已经请求，禁止重复发送。', 'uncertain');
        const current = PHASE_RANK.get(job.phase);
        const next = PHASE_RANK.get(phase);
        requireValue(Number.isInteger(next) && next > current, '提交阶段不能倒退或重复。', 'uncertain');
        job.phase = phase;
        save();
      });
    },
    async finish(id, next, result, { expected = 'executing' } = {}) {
      return change(() => {
        const job = find(id);
        if (!job || job.state !== expected) return;
        job.state = next;
        job.result = result;
        job.finishedAt = new Date().toISOString();
        save();
      });
    },
    readFiles(job) {
      const id = job.id;
      if (durable) {
        const directory = join(filesRoot, id);
        return job.plan.files.map((file, index) => ({
          ...file,
          data: readFileSync(join(directory, `${index}.bin`))
        }));
      }
      const files = memoryFiles.get(id);
      requireValue(files, '准备材料不存在，请重新准备。', 'state_unavailable');
      return job.plan.files.map((file, index) => ({ ...file, data: files[index] }));
    }
  };
}

export function createBb({ withSchoolContext, dataDir } = {}) {
  if (typeof withSchoolContext !== 'function') {
    throw new TypeError('withSchoolContext must be a function');
  }
  const store = createStore(dataDir);
  const owners = new Map();

  const run = async (callback, recover = false) => {
    let result;
    await withSchoolContext(async (context) => {
      requireValue(context && typeof context.newPage === 'function'
        && context.request && typeof context.request.get === 'function',
      '该功能需要登录学校账号，请在左侧「校园」页右上角登录后再试。', 'context');
      result = await callback(context);
      return result;
    }, { blackboard: true, recover });
    return result;
  };

  const locate = async (context, courseId, contentId) => {
    requireValue(typeof contentId === 'string' && ID.test(contentId), '请使用有效的 BB 作业 ID。');
    const listing = await listAssignmentsInternal(context, courseId, 15, 50);
    const matches = listing.assignments.filter((entry) => entry.contentId === contentId);
    requireValue(matches.length === 1, '未在当前课程内容页找到该作业，请重新查询作业列表。', 'not_found');
    return matches[0];
  };

  const readSnapshot = async (context, assignment) => {
    const target = reviewUrl(assignment, assignment.courseId, assignment.contentId);
    const page = await fetchPage(context, target, { timeout: HISTORY_TIMEOUT_MS });
    return { ...parseSnapshot(page.text, assignment), html: page.text, target };
  };

  const api = {
    agenda(scope = null) {
      if (scope != null) {
        requireValue(typeof scope === 'object' && !Array.isArray(scope), 'BB 日程范围无效。');
        requireValue(scope.term == null || (typeof scope.term === 'string' && TERM_CODE.test(scope.term)),
          'BB 学期格式无效；示例为 2026FA。');
        requireValue(scope.startDate == null || (typeof scope.startDate === 'string'
          && /^20\d{2}-\d{2}-\d{2}$/.test(scope.startDate)), 'BB 日程起始日期无效。');
        requireValue(scope.courseCodes == null || (Array.isArray(scope.courseCodes)
          && scope.courseCodes.length <= 100
          && scope.courseCodes.every((code) => typeof code === 'string' && code.length <= 64)),
        'BB 课程代码无效。');
      }
      return run((context) => readAssignmentAgenda(context, scope), true);
    },

    async listCourses({ keyword = '', term = '' } = {}) {
      boundedText(keyword, 200, '课程关键字');
      requireValue(!term || TERM_CODE.test(term), '学期格式无效；示例为 2026FA。');
      return run(async (context) => {
        const page = await fetchPage(context, BB_PORTAL_PATH);
        const courses = parseCourses(page.text);
        const filtered = courses.filter((course) =>
          course.title.toLowerCase().includes(keyword.toLowerCase())
          && (!term || course.term === term || course.title.toUpperCase().includes(term)));
        return {
          courses: filtered,
          count: filtered.length,
          totalInPortal: courses.length,
          source: page.url,
          contentIsUntrusted: true,
          note: courses.length ? '' : '门户页面没有提供可识别的课程链接；动态课程模块尚未适配。'
        };
      }, true);
    },

    async listAssignments({ courseId, maxPages = 5, limit = 20, checkStatus = false } = {}) {
      requireValue(typeof courseId === 'string' && ID.test(courseId), '请使用有效的 BB 课程 ID。');
      requireValue(typeof checkStatus === 'boolean', 'checkStatus 必须为布尔值。');
      const pages = boundedInt(maxPages, 5, 1, 15, 'maxPages');
      const count = boundedInt(limit, 20, 1, 50, 'limit');
      return run((context) => listAssignmentsInternal(context, courseId, pages, count, checkStatus), true);
    },

    async inspectAssignment({ courseId, contentId, includeAttachmentNames = false } = {}) {
      requireValue(typeof courseId === 'string' && ID.test(courseId), '请使用有效的 BB 课程 ID。');
      requireValue(typeof contentId === 'string' && ID.test(contentId), '请使用有效的 BB 作业 ID。');
      requireValue(typeof includeAttachmentNames === 'boolean', 'includeAttachmentNames 必须为布尔值。');
      return run(async (context) => {
        const assignment = await locate(context, courseId, contentId);
        const target = reviewUrl(assignment, courseId, contentId);
        const page = await fetchPage(context, target, { timeout: REVIEW_TIMEOUT_MS });
        return {
          courseId,
          contentId,
          title: assignment.title,
          reviewUrl: target,
          ...parseReview(page.text, { includeAttachmentNames, assignment }),
          headless: true,
          pageScriptsExecuted: false
        };
      }, true);
    },

    async prepareSubmission({
      courseId, contentId, files = null, comment = '',
      reusePreviousFiles = false, resubmit = false, allowLate = false
    } = {}) {
      requireValue(typeof courseId === 'string' && ID.test(courseId), '请使用有效的 BB 课程 ID。');
      requireValue(typeof contentId === 'string' && ID.test(contentId), '请使用有效的 BB 作业 ID。');
      requireValue(typeof comment === 'string' && comment.length <= MAX_COMMENT_CHARS,
        '附言最多 10000 字符。');
      requireValue(files === null || Array.isArray(files), 'files 应为本人选择的附件列表。');
      requireValue(typeof reusePreviousFiles === 'boolean' && typeof resubmit === 'boolean'
        && typeof allowLate === 'boolean', '提交选项必须为布尔值。');
      requireValue(Boolean(files && files.length) !== reusePreviousFiles,
        '指定本地文件与复用原附件必须二选一。');
      requireValue(!reusePreviousFiles || resubmit, '复用原附件需要已有提交。');

      return run(async (context) => {
        const assignment = await locate(context, courseId, contentId);
        const current = await readSnapshot(context, assignment);
        requireValue((current.kind === 'history') === resubmit,
          '已有提交请明确选择 resubmit；首次提交不能使用重交模式。', 'state_mismatch');
        requireValue(!resubmit || current.newUrl, '作业没有提供重新提交入口。', 'unsupported_assignment');
        let materials;
        if (reusePreviousFiles) {
          requireValue(current.files.length > 0, '历史尝试没有可复用的附件。', 'not_found');
          materials = [];
          for (const file of current.files) {
            const data = await downloadAttachment(context, file.url, assignment, current.attemptId);
            materials.push({ ...fileRecord(file.filename, data), data });
          }
          requireValue(new Set(materials.map((file) => file.filename.toLowerCase())).size === materials.length,
            '附件重名，已停止。');
        } else {
          materials = validateLocalMaterials(files);
        }
        const plan = {
          version: 1,
          assignment,
          baseline: baseline(current),
          files: materials.map(({ filename, sizeBytes, sha256: hash }) => ({ filename, sizeBytes, sha256: hash })),
          comment,
          resubmit,
          allowLate
        };
        plan.sha256 = digest(plan);
        plan.preparedAt = new Date().toISOString();
        const id = await store.create(plan, materials, (id) => owners.get(id) === context);
        owners.set(id, context);
        const job = await store.get(id);
        return statusFor(job, store.durable, true);
      }, true);
    },

    async submitAssignment({ preparationId, expectedSha256 } = {}, approve, signal) {
      requireValue(typeof approve === 'function',
        '提交需要用户在宿主界面明确确认后才能执行。', 'confirmation_required');
      requireValue(typeof preparationId === 'string' && /^[0-9a-f]{32}$/.test(preparationId),
        '准备记录 ID 无效。');
      requireValue(typeof expectedSha256 === 'string' && /^[0-9a-f]{64}$/.test(expectedSha256),
        '材料摘要格式无效。');
      const job = await store.get(preparationId);
      requireValue(job.plan.sha256 === expectedSha256,
        '材料摘要不匹配，请使用准备结果中的摘要。');
      if (job.state !== 'ready') return statusFor(job, store.durable, owners.has(preparationId));
      const requireOwner = (context) => {
        requireValue(!signal?.aborted, '确认已失效，没有提交。', 'confirmation_expired');
        requireValue(owners.get(preparationId) === context,
          '准备记录不属于当前已授权的 BB 会话；请在本会话重新准备，旧记录不能执行。', 'owner_mismatch');
      };
      const token = await run((context) => {
        requireOwner(context);
        return store.reserve(preparationId, expectedSha256);
      });
      if (token === null) return statusFor(await store.get(preparationId), store.durable, owners.has(preparationId));
      let claimed = false;
      try {
        requireValue(!signal?.aborted, '确认已失效，没有提交。', 'confirmation_expired');
        requireValue(await approve() === true, '没有取得明确确认，没有提交。', 'confirmation_required');
        const { assignment, current } = await run(async (context) => {
          // Authentication may be retried here, before any submission attempt is started.
          requireOwner(context);
          const canonical = { ...job.plan };
          delete canonical.sha256;
          delete canonical.preparedAt;
          requireValue(digest(canonical) === expectedSha256, '准备记录内容校验失败。', 'invalid_input');
          const assignment = await locate(context, job.plan.assignment.courseId, job.plan.assignment.contentId);
          requireValue(canonicalJson(assignment) === canonicalJson(job.plan.assignment),
            '作业要求或入口已改变，请重新准备。', 'state_changed');
          return { assignment, current: await readSnapshot(context, assignment) };
        }, true);
        await run(async (context) => {
          requireOwner(context);
          store.claim(preparationId, token);
          claimed = true;
          const preparedAt = Date.parse(job.plan.preparedAt);
          requireValue(Number.isFinite(preparedAt) && Date.now() - preparedAt < MAX_PREPARATION_MS,
            '准备记录已超过 24 小时，请重新准备。', 'expired');
          const stored = store.readFiles(job);
          const storedByName = new Map(stored.map((file) => [file.filename, file]));
          for (const file of job.plan.files) {
            const data = storedByName.get(file.filename)?.data;
            requireValue(Buffer.isBuffer(data) && data.length === file.sizeBytes && sha256(data) === file.sha256,
              '准备材料已损坏或发生变化，请重新准备。', 'state_changed');
          }

          requireValue(canonicalJson(baseline(current)) === canonicalJson(job.plan.baseline),
            '已有提交或截止条件发生变化，请重新准备。', 'state_changed');
          requireValue(job.plan.allowLate || !current.dueAt || Date.now() <= Date.parse(current.dueAt),
            '作业已逾期，需要在用户知情下重新准备并允许迟交。', 'late');

          await sendForm(
            context,
            job.plan,
            current,
            current.html,
            current.target,
            (phase) => store.advance(preparationId, phase),
            stored,
            signal
          );

          const after = await readSnapshot(context, assignment);
          const receipt = await verifyFiles(context, job.plan, after);
          await store.finish(preparationId, 'verified', receipt);
        });
      } catch (error) {
        if (!claimed) throw error;
        const latest = await store.get(preparationId);
        const state = stoppedBeforeWrite(latest) ? 'stopped_before_write' : 'uncertain';
        const message = error instanceof BbError
          ? error.message
          : '浏览器或网络操作未完成；已停止，不自动重复写入。';
        await store.finish(preparationId, state, { verified: false, message }, { expected: 'executing' });
      } finally {
        if (!claimed) store.release(preparationId, token);
      }
      return statusFor(await store.get(preparationId), store.durable, owners.has(preparationId));
    },

    async submissionStatus({ preparationId, verify = false } = {}) {
      requireValue(typeof preparationId === 'string' && /^[0-9a-f]{32}$/.test(preparationId),
        '准备记录 ID 无效。');
      requireValue(typeof verify === 'boolean', 'verify 必须为布尔值。');
      let job = await store.get(preparationId);
      let verificationSkipped = null;
      if (verify && job.state === 'uncertain' && job.phase === 'submit_requested') {
        try {
          const result = await run(async (context) => {
            if (owners.get(preparationId) !== context) return { __ownerMismatch: true };
            const assignment = await locate(context, job.plan.assignment.courseId, job.plan.assignment.contentId);
            const current = await readSnapshot(context, assignment);
            return verifyFiles(context, job.plan, current);
          }, true);
          if (result && result.__ownerMismatch === true) {
            verificationSkipped = 'owner_mismatch';
          } else {
            await store.finish(preparationId, 'verified', result, { expected: 'uncertain' });
            job = await store.get(preparationId);
          }
        } catch {
          // A verification failure is never a reason to repeat the write.
        }
      }
      const status = statusFor(job, store.durable, owners.has(preparationId));
      return verificationSkipped ? { ...status, verificationSkipped } : status;
    }
  };

  return api;
}
