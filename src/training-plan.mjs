import { load } from 'cheerio';
import { sanitizeText } from './public-fetch.mjs';

export const PERSONAL_PLAN_URL = 'https://jw.ustc.edu.cn/for-std/program';
const ORIGIN = 'https://jw.ustc.edu.cn';
const ROOT = '/for-std/program';
const INFO = /^\/for-std\/program\/info\/\d{1,12}$/;
const MODULE = /^\/for-std\/program\/root-module-json\/\d{1,12}$/;
const LOGIN = /^\/(?:login|ucas-sso\/login|cas\/login)(?:\/|$)/;
const TIMEOUT_MS = 12_000;
const MAX_JSON_BYTES = 20 * 1024 * 1024;
const MAX_HTML_BYTES = 1_000_000;

class PlanError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const incomplete = () => new PlanError('unavailable', '教务未返回可识别的本人培养方案。');
const expired = () => new PlanError('authentication_required', '学号登录已失效。');
const object = value => value != null && typeof value === 'object' && !Array.isArray(value);
const text = (value, max = 200) => sanitizeText(typeof value === 'string' ? value : String(value ?? ''), max);
const codeKey = value => text(value, 64).toLowerCase();
const numeric = value => (typeof value === 'number' && Number.isFinite(value) && value >= 0) ? value : null;

function resolveUrl(value, base) {
  if (!value) throw incomplete();
  let url;
  try { url = new URL(value, base); } catch { throw incomplete(); }
  if (url.protocol !== 'https:' || url.port || url.username || url.password) throw incomplete();
  if (['id.ustc.edu.cn', 'passport.ustc.edu.cn', 'jw.ustc.edu.cn'].includes(url.hostname) && LOGIN.test(url.pathname)) throw expired();
  if (url.origin !== ORIGIN || url.search || url.hash) throw incomplete();
  return url;
}

async function get(context, url, limit, { allowEntryRedirect = false } = {}) {
  const res = await context.request.get(url.href, { timeout: TIMEOUT_MS, maxRedirects: 0, failOnStatusCode: false });
  try {
    if (res.status() === 401) throw expired();
    if (res.status() >= 300 && res.status() < 400) {
      const next = resolveUrl(res.headers().location, url);
      if (!allowEntryRedirect || !INFO.test(next.pathname)) throw incomplete();
      return get(context, next, limit);
    }
    if (res.status() !== 200 || resolveUrl(res.url(), url).href !== url.href) throw incomplete();
    const size = Number(res.headers()['content-length']);
    if (size > limit) throw incomplete();
    const body = await res.text();
    if (Buffer.byteLength(body) > limit) throw incomplete();
    return { url, body };
  } finally { await res.dispose?.(); }
}

async function readAssignedPlan(context) {
  const page = await get(context, new URL(ROOT, ORIGIN), MAX_HTML_BYTES, { allowEntryRedirect: true });
  const $ = load(page.body);
  if (!INFO.test(page.url.pathname)) {
    if ($('input[type=password]').length) throw expired();
    throw incomplete();
  }
  const credits = $('#requiredTotalCredits');
  const year = text(credits.closest('tr').children('td').first().text(), 16);
  const rawCredits = credits.text().trim();
  // The info page embeds the module ID; it is not the ID in the info-page URL.
  let moduleUrl;
  for (const script of $('script:not([src])').toArray()) {
    const match = /\burl\s*:\s*['"](\.\.\/root-module-json\/\d{1,12})['"]/.exec($(script).html());
    if (!match) continue;
    const candidate = resolveUrl(match[1], page.url);
    if (!MODULE.test(candidate.pathname) || (moduleUrl && moduleUrl.href !== candidate.href)) throw incomplete();
    moduleUrl = candidate;
  }
  if (credits.length !== 1 || !moduleUrl) throw incomplete();
  const { body } = await get(context, moduleUrl, MAX_JSON_BYTES);
  let data;
  try { data = JSON.parse(body); } catch { throw incomplete(); }
  if (!Array.isArray(data?.children)) throw incomplete();

  let nodes = 0, rows = 0;
  function parse(node, depth) {
    if (!object(node) || ++nodes > 2000 || depth > 16) throw incomplete();
    const name = text(node.type?.nameZh ?? node.type?.name);
    if (!name) throw incomplete();
    const courses = [];
    for (const item of node.planCourses ?? []) {
      if (++rows > 10000) throw incomplete();
      const code = text(item?.course?.code, 64);
      const name = text(item?.course?.nameZh ?? item?.course?.name);
      if (!code && !name) continue;
      courses.push({ code, name, credits: numeric(item.course.credits), required: item.compulsory === true,
        terms: Array.isArray(item.termTextZhs) ? item.termTextZhs.map(term => text(term, 40)).filter(Boolean).slice(0, 10) : [] });
    }
    const children = (node.children ?? []).map(child => parse(child, depth + 1));
    return { name, requiredCredits: numeric(node.requireInfo?.requiredCredits),
      requiredCourseCount: numeric(node.requireInfo?.requiredCourseNum), note: text(node.remark, 1000),
      requiredSubmoduleCount: numeric(node.requireInfo?.requiredSubModuleNum),
      creditsUpperLimit: numeric(node.limitInfo?.creditsUpperLimit),
      courseUpperLimit: numeric(node.limitInfo?.courseNumUpperLimit),
      external: node.reference === true && courses.length === 0 && children.length === 0, courses, children };
  }
  return { year: /^\d{4}$/.test(year) ? year : null,
    requiredCredits: numeric(data.requireInfo?.requiredCredits)
      ?? (/^\d+(?:\.\d+)?$/.test(rawCredits) ? numeric(Number(rawCredits)) : null),
    modules: data.children.map(node => parse(node, 0)) };
}

function matchCourses(modules, grades, selection) {
  const index = new Map();
  for (const row of grades.grades) {
    const code = codeKey(row?.courseCode);
    if (!code) continue;
    const flags = index.get(code) ?? 0;
    index.set(code, flags | (row.visible === true && row.passed === true ? 4 : row.visible !== true || row.passed !== false ? 2 : 1));
  }
  const current = new Set((selection?.codes ?? []).map(codeKey));
  function match(rows) {
    for (const module of rows) {
      for (const course of module.courses) {
        const code = codeKey(course.code);
        const flags = index.get(code) ?? 0;
        course.match = flags & 4 ? 'matched' : code && current.has(code) ? 'in_progress'
          : !code || (flags & 2) || grades.complete !== true ? 'unknown'
            : flags & 1 ? 'failed' : selection?.complete === true ? 'unmatched' : 'unknown';
      }
      match(module.children);
    }
  }
  match(modules);
}

export function createTrainingPlan({ withSchoolContext, readGrades, readSelectedCourses, currentEpoch }) {
  return {
    async read() {
      const epoch = currentEpoch();
      const changed = () => currentEpoch() !== epoch;
      const disconnected = { state: 'not_connected' };
      let plan;
      try {
        plan = await withSchoolContext(readAssignedPlan);
      } catch (error) {
        if (changed() || ['SCHOOL_NOT_CONNECTED', 'authentication_required'].includes(error?.code)) return disconnected;
        return { state: 'unavailable', message: error instanceof PlanError ? error.message : '暂时无法读取本人培养方案，请稍后重试。' };
      }
      if (changed()) return disconnected;
      const [grades, selection] = await Promise.all([
        Promise.resolve().then(readGrades).catch(() => null),
        Promise.resolve().then(readSelectedCourses).catch(() => null)
      ]);
      if (changed()) return disconnected;
      const comparable = grades?.trainTypeId === 1 && Array.isArray(grades.grades) && grades.detailsOmitted !== true;
      if (comparable) matchCourses(plan.modules, grades, selection);
      return { state: 'ok', ...plan, progress: {
        state: comparable ? 'ok' : 'unavailable', passedCredits: comparable ? numeric(grades.overview?.passedCredits) : null
      } };
    }
  };
}
