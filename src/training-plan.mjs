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

const positive = value => (typeof value === 'number' && Number.isFinite(value) && value > 0) ? value : null;

function addCredit(index, code, credits) {
  const values = index.get(code) ?? new Set();
  values.add(credits);
  index.set(code, values);
}

function collectPlanCredits(modules) {
  const index = new Map();
  const visit = rows => {
    for (const module of rows) {
      for (const course of module.courses) {
        const code = codeKey(course.code);
        if (code && course.credits != null) addCredit(index, code, course.credits);
      }
      visit(module.children);
    }
  };
  visit(modules);
  return index;
}

function collectPassedCredits(grades) {
  const index = new Map();
  for (const row of Array.isArray(grades?.grades) ? grades.grades : []) {
    if (row?.visible !== true || row?.passed !== true) continue;
    const code = codeKey(row.courseCode);
    const credits = numeric(row.credits);
    if (code && credits != null) addCredit(index, code, credits);
  }
  return index;
}

// Grades whose result cannot be seen may still hide a pass; an unmet requirement over them is unprovable.
function collectUncertainCodes(grades) {
  const codes = new Set();
  for (const row of Array.isArray(grades?.grades) ? grades.grades : []) {
    const code = codeKey(row?.courseCode);
    if (!code) continue;
    if (row.visible !== true || (row.passed !== true && row.passed !== false)) codes.add(code);
  }
  return codes;
}

// The grade record is authoritative; a conflicting retake credit or a missing credit is never replaced by 0.
function passedCourseCredits(code, planCredits, gradeCredits) {
  const graded = gradeCredits.get(code);
  if (graded?.size === 1) return [...graded][0];
  if (graded && graded.size > 1) return null;
  const planned = planCredits.get(code);
  return planned?.size === 1 ? [...planned][0] : null;
}

function markProgressUnavailable(modules) {
  for (const module of modules) {
    module.progress = { state: 'unavailable', credits: null, courses: null, submodules: null };
    markProgressUnavailable(module.children);
  }
}

function attachProgress(modules, grades) {
  const planCredits = collectPlanCredits(modules);
  const gradeCredits = collectPassedCredits(grades);
  const uncertainGrades = collectUncertainCodes(grades);
  const complete = grades?.complete === true;
  const memo = new Map();

  function summarize(node, excluded) {
    const key = excluded?.size ? [...excluded].sort().join('\u0000') : '';
    const perNode = memo.get(node) ?? new Map();
    memo.set(node, perNode);
    if (perNode.has(key)) return perNode.get(key);

    const own = new Map();
    let listed = node.courses.length > 0;
    let hidden = false;
    for (const course of node.courses) {
      const code = codeKey(course.code);
      if (course.match !== 'matched') {
        if (code && uncertainGrades.has(code)) hidden = true;
        continue;
      }
      if (!code || excluded?.has(code) || own.has(code)) continue;
      own.set(code, passedCourseCredits(code, planCredits, gradeCredits));
    }
    const children = node.children.map(child => summarize(child, excluded));
    const codes = new Map(own);
    for (const child of children) {
      listed = listed || child.listed;
      hidden = hidden || child.hidden;
      for (const [code, credits] of child.codes) if (!codes.has(code)) codes.set(code, credits);
    }
    // Allocate each distinct course to exactly one place: this module's own list or one subgroup.
    let ownCredits = null;
    if (own.size) {
      ownCredits = 0;
      for (const credits of own.values()) {
        if (credits == null) { ownCredits = null; break; }
        ownCredits += credits;
      }
      if (ownCredits != null) ownCredits = Math.round(ownCredits * 100) / 100;
    } else if (complete) ownCredits = 0;
    const ownCourses = own.size ? own.size : complete ? 0 : null;

    const used = new Set(own.keys());
    const counted = new Set(used);
    let credits = ownCredits;
    let courses = ownCourses;
    let restricted = false;
    for (const child of [...children].sort((x, y) => x.codes.size - y.codes.size)) {
      const available = [...child.codes].filter(([code]) => !used.has(code));
      if (available.length < child.codes.size) restricted = true;
      if (child.contribution.courses == null) {
        if (child.codes.size) courses = null;
      } else if (courses != null) {
        let added = 0;
        for (const code of child.codes.keys()) {
          if (added === child.contribution.courses) break;
          if (counted.has(code)) continue;
          counted.add(code);
          added++;
        }
        courses += added;
      }
      if (child.contribution.credits == null) {
        if (child.codes.size) credits = null;
        continue;
      }
      if (credits == null || child.contribution.courses == null) continue;
      available.sort((a, b) => (a[1] === b[1] ? (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0) : a[1] - b[1]));
      let taken = 0;
      let takenCredits = 0;
      for (const [code, value] of available) {
        if (taken >= child.contribution.courses) break;
        if (value == null) { credits = null; break; }
        if (credits != null && takenCredits + value > child.contribution.credits) break;
        taken += 1;
        takenCredits += value;
        used.add(code);
      }
      if (taken < child.contribution.courses) restricted = true;
      if (credits != null) credits = Math.round((credits + takenCredits) * 100) / 100;
    }

    const requiredCredits = positive(node.requiredCredits);
    const requiredCourses = positive(node.requiredCourseCount);
    const requiredSubmodules = positive(node.requiredSubmoduleCount);
    const limitCredits = positive(node.creditsUpperLimit);
    const limitCourses = positive(node.courseUpperLimit);
    const capCredits = requiredCredits || limitCredits ? Math.min(requiredCredits ?? Infinity, limitCredits ?? Infinity) : null;
    const capCourses = requiredCourses || limitCourses ? Math.min(requiredCourses ?? Infinity, limitCourses ?? Infinity) : null;

    const cappedCredits = credits != null && capCredits != null && credits > capCredits;
    if (cappedCredits) credits = capCredits;
    if (credits != null) credits = Math.round(credits * 100) / 100;
    const cappedCourses = courses != null && capCourses != null && courses > capCourses;
    if (cappedCourses) courses = capCourses;

    // Prove subgroups one by one against the evidence already used; pairwise checks cannot bound N groups.
    const independent = (rows, limit) => {
      const excluded = new Set();
      let count = 0;
      for (const row of [...rows].sort((x, y) => x.codes.size - y.codes.size)) {
        if (count >= limit) break;
        const summary = summarize(row.node, excluded);
        if (summary.state !== 'met') continue;
        count += 1;
        for (const code of summary.codes.keys()) excluded.add(code);
      }
      return count;
    };

    const inheritedCappedCredits = children.some(child => child.cappedCredits);
    const inheritedCappedCourses = children.some(child => child.cappedCourses);
    const inheritedRestricted = children.some(child => child.restricted);
    const unproven = (restricted || inheritedRestricted)
      && (cappedCredits || cappedCourses || inheritedCappedCredits || inheritedCappedCourses);

    const metrics = [];
    const requirement = (value, required) => {
      const met = value == null || !listed ? null : value >= required;
      metrics.push({ met: met === false && (hidden || !complete || unproven) ? null : met });
    };
    if (requiredCredits) requirement(credits, requiredCredits);
    if (requiredCourses) requirement(courses, requiredCourses);

    let submodules = null;
    let provenSubmodules = null;
    if (requiredSubmodules) {
      const metChildren = children.filter(child => child.state === 'met');
      const unsure = children.filter(child => child.state === 'unknown' || child.state === 'unavailable').length;
      if (children.length >= requiredSubmodules) {
        provenSubmodules = independent(metChildren, requiredSubmodules);
        submodules = provenSubmodules;
      }
      metrics.push({ met: children.length < requiredSubmodules ? null
        : metChildren.length >= requiredSubmodules ? true
          : metChildren.length + unsure >= requiredSubmodules ? null : false });
    } else {
      // Without a choice quota the requirement-bearing subgroups are separate conditions, not alternatives.
      const blocking = children.filter(child => child.required);
      if (blocking.length) {
        const unmet = blocking.some(child => child.state === 'open');
        const unsure = blocking.some(child => child.state !== 'met' && child.state !== 'open');
        metrics.push({ met: unmet ? false : unsure ? null : true });
      }
    }

    const external = node.external === true && !listed && !codes.size && children.length === 0;
    let state;
    let reason;
    if (external) {
      state = 'unknown';
    } else if (!metrics.length) {
      state = 'none';
    } else if (metrics.some(metric => metric.met === null)) {
      state = 'unknown';
    } else if (metrics.every(metric => metric.met === true)) {
      state = 'met';
    } else {
      state = 'open';
    }
    // A module with no listed courses cannot attribute passed grades to its requirements.
    if (listed) {
      if (!complete && courses === 0) courses = null;
      if (!complete && credits === 0 && !codes.size) credits = null;
    }
    if (!listed) { credits = null; courses = null; }

    if (state === 'met') {
      if (requiredSubmodules && provenSubmodules < requiredSubmodules) {
        state = 'unknown';
        reason = 'shared';
      } else if (!requiredSubmodules) {
        const blocking = children.filter(child => child.required && child.state === 'met');
        if (blocking.length && independent(blocking, blocking.length) < blocking.length) {
          state = 'unknown';
          reason = 'shared';
        }
      }
    }

    const progress = { state, credits, courses, submodules };
    if (reason) progress.reason = reason;
    const summary = { node, codes, listed, hidden, state, credits, courses, submodules,
      contribution: { credits, courses },
      cappedCredits: cappedCredits || inheritedCappedCredits,
      cappedCourses: cappedCourses || inheritedCappedCourses,
      restricted: restricted || inheritedRestricted,
      required: Boolean(requiredCredits || requiredCourses || requiredSubmodules || node.external || children.some(child => child.required)) };
    if (!key) node.progress = progress;
    perNode.set(key, summary);
    return summary;
  }

  for (const module of modules) summarize(module, null);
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
      if (comparable) {
        matchCourses(plan.modules, grades, selection);
        attachProgress(plan.modules, grades);
      } else {
        markProgressUnavailable(plan.modules);
      }
      return { state: 'ok', ...plan, progress: {
        state: comparable ? 'ok' : 'unavailable', passedCredits: comparable ? numeric(grades.overview?.passedCredits) : null
      } };
    }
  };
}
