/**
 * Read-only reader for the public official course catalog.
 *
 * The catalog is the only source that states whether a course is one of the
 * four histories or an ordinary graduate course.  Callers pass course codes
 * only: no account identifier, cookie, token or query text leaves the plugin.
 * The endpoint is fixed and the request is capped, so a large transcript can
 * never turn this into an open proxy or a fan-out of queries.
 *
 * Sources: 教字〔2024〕19号 (the 四史 requirement, no course codes),
 * 2024–2026 本科学习指南 (free-elective scope), and
 * https://catalog.ustc.edu.cn/api/teach/course/infos (classification).
 */
import { sanitizeText } from './public-fetch.mjs';

export const CATALOG_ORIGIN = 'https://catalog.ustc.edu.cn';
export const CATALOG_INFO_URL = `${CATALOG_ORIGIN}/api/teach/course/infos`;

const MAX_CODES = 200;
const TIMEOUT_MS = 8_000;
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const CODE = /^[A-Za-z0-9]{2,20}$/;
const UNDERGRADUATE_CATEGORIES = new Set(['本科计划内课程', '核心通识']);
const GRADUATE_CATEGORIES = new Set(['研究生课程', '专业硕士']);
const JOINT_CATEGORY = '本研贯通';

export class CatalogError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CatalogError';
  }
}

export const codeKey = value => typeof value === 'string' ? value.trim().toLowerCase() : '';

/**
 * Official courses that the catalog classifies as 四史.  Kept as exact codes,
 * never as a name match: a retired or renamed course must not silently become
 * a different requirement.  Live catalog data is preferred; this list is only
 * a fallback for the 2024/2025 cohort when the public catalog is transiently
 * unavailable.
 */
export const FOUR_HISTORY_COURSES = Object.freeze([
  Object.freeze({ code: 'HS1585M', name: '新青年·习党史', credits: 1 }),
  Object.freeze({ code: 'MARX1501M', name: '社会主义发展史', credits: 1 }),
  Object.freeze({ code: 'MARX1502M', name: '新中国史', credits: 1 }),
  Object.freeze({ code: 'MARX1503', name: '改革开放史', credits: 1 })
]);
export const FOUR_HISTORY_CODES = Object.freeze(FOUR_HISTORY_COURSES.map(course => course.code));

/**
 * USTC numbers a joint undergraduate/graduate course in the fifth level
 * (教字〔2021〕13号).  Only the modern department-prefixed code shape is
 * recognised; old six-digit codes stay unclassified rather than guessed.
 */
export function isJointCourseCode(code) {
  const match = /^[A-Za-z]{2,}(\d{5})[A-Za-z]?$/.exec(typeof code === 'string' ? code.trim() : '');
  return Boolean(match && match[1][0] === '5');
}

export function catalogKind(entry) {
  const category = sanitizeText(entry?.category, 40);
  const code = sanitizeText(entry?.code, 20);
  if (category === JOINT_CATEGORY || isJointCourseCode(code)) return 'joint';
  if (UNDERGRADUATE_CATEGORIES.has(category)) return 'undergraduate';
  if (GRADUATE_CATEGORIES.has(category)) return 'graduate';
  return 'unknown';
}

function readCredits(value) {
  const number = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

function normalize(entry, requested) {
  if (entry == null || typeof entry !== 'object' || Array.isArray(entry)) return null;
  const code = sanitizeText(entry.code, 20);
  if (!code || !requested.has(codeKey(code))) return null;
  const name = sanitizeText(
    typeof entry.name === 'string' ? entry.name : entry.name?.cn ?? entry.name?.zh ?? entry.name?.en,
    160
  );
  return {
    code,
    name,
    credits: readCredits(entry.credit),
    category: sanitizeText(entry.courseCategory, 40),
    classify: sanitizeText(entry.courseClassify, 40),
    valid: entry.valid !== false
  };
}

/**
 * Fetch exact catalog records for at most 200 distinct codes in one request.
 * A missing, malformed or oversized response is an error, not an empty result:
 * the caller must distinguish "catalog says no" from "catalog could not answer".
 */
export async function readCourseCatalog(codes, {
  fetchImpl = globalThis.fetch,
  timeoutMs = TIMEOUT_MS,
  url = CATALOG_INFO_URL
} = {}) {
  const requested = new Set();
  const ordered = [];
  for (const value of Array.isArray(codes) ? codes : []) {
    const code = sanitizeText(value, 20);
    const key = codeKey(code);
    if (!CODE.test(code) || requested.has(key)) continue;
    requested.add(key);
    ordered.push(code);
    if (ordered.length === MAX_CODES) break;
  }
  if (!ordered.length) return new Map();
  if (url !== CATALOG_INFO_URL) throw new CatalogError('课程目录地址已变化。');
  if (typeof fetchImpl !== 'function') throw new CatalogError('当前运行环境无法读取课程目录。');

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1, timeoutMs));
  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        'user-agent': 'Mozilla/5.0 (compatible; dsh-ustc-campus)',
        referer: `${CATALOG_ORIGIN}/query`
      },
      body: JSON.stringify({ codes: ordered }),
      redirect: 'error',
      signal: controller.signal
    });
    if (!res || res.ok !== true) throw new CatalogError('课程目录暂时不可用。');
    const size = Number(res.headers?.get?.('content-length'));
    if (Number.isFinite(size) && size > MAX_BODY_BYTES) throw new CatalogError('课程目录响应过大。');
    const body = await res.text();
    if (Buffer.byteLength(body) > MAX_BODY_BYTES) throw new CatalogError('课程目录响应过大。');
    let data;
    try { data = JSON.parse(body); } catch { throw new CatalogError('课程目录响应无法识别。'); }
    if (!Array.isArray(data)) throw new CatalogError('课程目录响应结构已变化。');
    const index = new Map();
    for (const item of data) {
      const entry = normalize(item, requested);
      if (entry) index.set(codeKey(entry.code), entry);
    }
    return index;
  } catch (error) {
    if (error instanceof CatalogError) throw error;
    throw new CatalogError('课程目录暂时不可用。');
  } finally {
    clearTimeout(timer);
  }
}

/** The official four-history candidates present in already-fetched catalog data. */
export function fourHistoryCandidates(index) {
  const rows = [];
  for (const code of FOUR_HISTORY_CODES) {
    const entry = index?.get?.(codeKey(code));
    if (entry && entry.classify === '四史' && catalogKind(entry) !== 'graduate') rows.push(entry);
  }
  return rows;
}

/** Fallback used only for the 2024/2025 cohort when the catalog cannot answer. */
export function frozenFourHistoryCandidates() {
  return FOUR_HISTORY_COURSES.map(course => ({ ...course, category: '', classify: '四史', valid: true }));
}
