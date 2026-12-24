import { load } from './html.mjs';
import { sanitizeText } from './public-fetch.mjs';
import { extractProgramId, looksLikeLoginHtml } from './eams-entry.mjs';
import {
  FOUR_HISTORY_CODES, catalogKind, fourHistoryCandidates, frozenFourHistoryCandidates, readCourseCatalog
} from './course-catalog.mjs';
import { classifyError, makeFault } from './faults.mjs';

export const PERSONAL_PLAN_URL = 'https://jw.ustc.edu.cn/for-std/program';
const ORIGIN = 'https://jw.ustc.edu.cn';
const ROOT = '/for-std/program';
const INFO = /^\/for-std\/program\/info\/\d{1,12}$/;
const MODULE = /^\/for-std\/program\/root-module-json\/\d{1,12}$/;
const PLAN_ID = /^[A-Za-z0-9._-]{1,64}$/;
const PLAN_INFO_PREFIX = '/for-std/program/info/';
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
    const actual = res.url();
    if (res.status() !== 200 || (actual !== url.href && resolveUrl(actual, url).href !== url.href)) throw incomplete();
    const size = Number(res.headers()['content-length']);
    if (size > limit) throw incomplete();
    const body = await res.text();
    if (Buffer.byteLength(body) > limit) throw incomplete();
    return { url, body };
  } finally { await res.dispose?.(); }
}

async function readAssignedPlan(context, planId = null) {
  let entryUrl = new URL(ROOT, ORIGIN);
  if (planId) {
    if (/^[1-9]\d{0,11}$/.test(planId)) {
      entryUrl = new URL(`${PLAN_INFO_PREFIX}${planId}`, ORIGIN);
    } else {
      entryUrl.searchParams.set('planId', planId);
    }
  }
  const page = await get(context, entryUrl, MAX_HTML_BYTES, { allowEntryRedirect: true });
  const $ = load(page.body);
  if (looksLikeLoginHtml($)) throw expired();
  const infoMatch = /^\/for-std\/program\/info\/(\d{1,12})$/.exec(page.url.pathname);
  if ((!infoMatch && page.url.pathname !== ROOT) || (!infoMatch && page.url.search && planId === null)) {
    throw incomplete();
  }
  const credits = $('#requiredTotalCredits');
  const year = text(credits.closest('tr').children('td').first().text(), 16);
  const rawCredits = credits.text().trim();
  // New entry pages expose `var programId = <id>`; older info pages embed a
  // relative `../root-module-json/<id>` URL instead.
  let moduleUrl;
  const programId = extractProgramId($);
  if (programId.conflict) throw incomplete();
  if (programId.id) {
    const candidate = resolveUrl(`${ROOT}/root-module-json/${programId.id}`, ORIGIN);
    if (!MODULE.test(candidate.pathname)) throw incomplete();
    moduleUrl = candidate;
  } else {
    for (const script of $('script:not([src])').toArray()) {
      const match = /\burl\s*:\s*['"](\.\.\/root-module-json\/\d{1,12})['"]/.exec($(script).html());
      if (!match) continue;
      const candidate = resolveUrl(match[1], page.url);
      if (!MODULE.test(candidate.pathname) || (moduleUrl && moduleUrl.href !== candidate.href)) throw incomplete();
      moduleUrl = candidate;
    }
  }
  if (credits.length !== 1 || !moduleUrl) throw incomplete();
  const moduleIdMatch = /root-module-json\/(\d{1,12})$/.exec(moduleUrl.pathname);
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
      const rawTerms = item.termTextZhs ?? item.termTextZh ?? item.termNames ?? item.term;
      const terms = (Array.isArray(rawTerms) ? rawTerms : typeof rawTerms === 'string' ? rawTerms.split(/[,，、;；]/) : [])
        .map(term => text(term, 40)).filter(Boolean).slice(0, 20);
      const compulsory = item.compulsory ?? item.course?.compulsory ?? item.required ?? item.course?.required;
      courses.push({ code, name, credits: numeric(item.course?.credits ?? item.credits), required: compulsory === true,
        terms, termTextZhs: terms });
    }
    const children = (node.children ?? []).map(child => parse(child, depth + 1));
    const requiredSubmoduleCount = numeric(node.requireInfo?.requiredSubModuleNum)
      ?? numeric(node.requireInfo?.requiredSubmoduleNum);
    const note = text(node.remark ?? node.note, 1000);
    return { name, requiredCredits: numeric(node.requireInfo?.requiredCredits),
      ...(numeric(node.requireInfo?.requiredCourseNum) !== null && { requiredCourseCount: numeric(node.requireInfo.requiredCourseNum) }),
      ...(note && { note }),
      ...(requiredSubmoduleCount !== null && { requiredSubmoduleCount }),
      ...(numeric(node.limitInfo?.creditsUpperLimit) !== null && { creditsUpperLimit: numeric(node.limitInfo.creditsUpperLimit) }),
      ...(numeric(node.limitInfo?.courseNumUpperLimit) !== null && { courseUpperLimit: numeric(node.limitInfo.courseNumUpperLimit) }),
      ...(node.external === true || (node.reference === true && courses.length === 0 && children.length === 0) ? { external: true } : {}),
      courses, children };
  }
  return { id: infoMatch?.[1] ?? moduleIdMatch?.[1] ?? null,
    year: /^\d{4}$/.test(year) ? year : null,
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

const freeElectiveFloor = year => {
  const value = Number(year);
  if (!Number.isInteger(value)) return null;
  // 2024 本科学习指南 p.006: 16; 2025/2026 guides: 13.
  if (value === 2024) return 16;
  if (value === 2025 || value === 2026) return 13;
  return null;
};

function splitCoursePools(modules) {
  for (const module of modules) {
    if (module.courses.length > 0) {
      module.requiredCourses = module.courses.filter(course => course.required === true);
      module.electiveCourses = module.courses.filter(course => course.required !== true);
    }
    splitCoursePools(module.children);
  }
}

function hasAnyCourses(module) {
  return module.courses.length > 0 || module.children.some(hasAnyCourses);
}

function hasFourHistoryModule(modules) {
  return modules.some(module => /四史/.test(module.name) || /四史/.test(module.note)
    || hasFourHistoryModule(module.children));
}

// 教字〔2024〕19号 (effective 2024级) requires at least one of the four
// histories.  The official 2024/2025 execution plans state that requirement but
// list no candidates; a plan that already names its choices is left untouched.
function fourHistoryNeedsCandidates(module) {
  if (module.external || hasAnyCourses(module)) return false;
  if (!/四史/.test(module.name) && !/四史/.test(module.note)) return false;
  return Boolean(positive(module.requiredCredits) || positive(module.requiredCourseCount)
    || positive(module.requiredSubmoduleCount));
}

function collectFourHistoryModules(modules, rows = []) {
  for (const module of modules) {
    if (fourHistoryNeedsCandidates(module)) rows.push(module);
    collectFourHistoryModules(module.children, rows);
  }
  return rows;
}

function supplementFourHistory(modules, year, catalog) {
  const cohort = Number(year);
  if (!(cohort >= 2024)) return false;
  const targets = collectFourHistoryModules(modules);
  if (!targets.length) return false;
  // Live catalog first.  The frozen exact-code list is only a transient
  // fallback for the official 2024/2025 plans, which state the requirement
  // without listing candidates.
  const live = catalog ? fourHistoryCandidates(catalog) : [];
  const frozen = cohort === 2024 || cohort === 2025 ? frozenFourHistoryCandidates() : [];
  const candidates = live.length ? live : catalog ? [] : frozen;
  if (!candidates.length) return false;
  for (const module of targets) {
    const present = new Set(module.courses.map(course => codeKey(course.code)));
    for (const candidate of candidates) {
      const key = codeKey(candidate.code);
      if (!key || present.has(key)) continue;
      present.add(key);
      module.courses.push({ code: candidate.code, name: candidate.name,
        credits: numeric(candidate.credits), required: false, terms: [], official: true });
    }
    module.officialCandidates = live.length ? 'catalog' : 'frozen';
  }
  return true;
}

function collectRequirementCodes(modules, inherited = false, codes = new Set()) {
  for (const module of modules) {
    const required = inherited || Boolean(positive(module.requiredCredits)
      || positive(module.requiredCourseCount) || positive(module.requiredSubmoduleCount));
    if (required) {
      for (const course of module.courses) {
        const key = codeKey(course.code);
        if (key) codes.add(key);
      }
    }
    collectRequirementCodes(module.children, required, codes);
  }
  return codes;
}

function collectMatchedCodes(module, codes = []) {
  for (const course of module.courses) {
    const key = codeKey(course.code);
    if (key && course.match === 'matched' && !codes.includes(key)) codes.push(key);
  }
  for (const child of module.children) collectMatchedCodes(child, codes);
  return codes;
}

function hasRequirement(module) {
  return Boolean(positive(module.requiredCredits) || positive(module.requiredCourseCount)
    || positive(module.requiredSubmoduleCount));
}

function collectRequirementRoots(modules, rows = []) {
  for (const module of modules) {
    if (hasRequirement(module)) rows.push(module);
    else collectRequirementRoots(module.children, rows);
  }
  return rows;
}

function hasRequirementDescendant(module) {
  return module.children.some(child => hasRequirement(child) || hasRequirementDescendant(child));
}

function collectRequirementLeaves(module, rows = []) {
  if (hasRequirement(module) && !hasRequirementDescendant(module)) {
    rows.push(module);
    return rows;
  }
  for (const child of module.children) collectRequirementLeaves(child, rows);
  return rows;
}

function requirementTreeMet(module) {
  if (hasRequirement(module) && module.progress?.state !== 'met') return false;
  return module.children.every(requirementTreeMet);
}

// A course attributed to a requirement-bearing module is never offered as a
// free elective, even while that requirement is still open.  A top-level
// requirement tree contributes surplus only when every requirement inside it
// is met; leaf surplus is then the part not consumed by the leaf's own rule.
// Shared codes are allocated once, and a met tree still contributes its known
// surplus while another tree stays uncertain.
function moduleExcess(modules, creditsByCode) {
  const allocated = new Set();
  let excess = 0;
  let settled = true;
  for (const root of collectRequirementRoots(modules)) {
    const rootCodes = collectMatchedCodes(root);
    if (!requirementTreeMet(root)) {
      for (const key of rootCodes) allocated.add(key);
      settled = false;
      continue;
    }
    for (const leaf of collectRequirementLeaves(root)) {
      let raw = 0;
      let rawKnown = true;
      for (const key of collectMatchedCodes(leaf)) {
        if (allocated.has(key)) continue;
        allocated.add(key);
        const credits = creditsByCode.get(key);
        if (credits == null) rawKnown = false;
        else raw += credits;
      }
      const used = leaf.progress?.credits;
      if (rawKnown && used != null) excess += Math.max(0, raw - used);
      else settled = false;
    }
    // Root-level or optional-child credits are intentionally not claimed:
    // without a leaf rule they cannot be proven unconsumed.
    for (const key of rootCodes) allocated.add(key);
  }
  return { credits: Math.round(excess * 100) / 100, settled };
}

function planFreeElectiveRequirement(modules) {
  for (const module of modules) {
    if (/自由选修/.test(module.name) && positive(module.requiredCredits)) return positive(module.requiredCredits);
    const child = planFreeElectiveRequirement(module.children);
    if (child != null) return child;
  }
  return null;
}

function unavailableFreeElectives() {
  return { state: 'unavailable', verifiedCredits: null, unlistedCredits: null,
    excessCredits: null, requiredCredits: null, pendingCount: 0, courses: [], message: null };
}

// Allocate every explicit requirement first, then count what is left.  Plan
// courses are official undergraduate courses; a course outside the plan needs a
// positive catalog classification before any credit is claimed.
function attachFreeElectives({ modules, grades, catalog, year }) {
  const complete = grades?.complete === true;
  const listed = collectRequirementCodes(modules);
  const fourHistory = hasFourHistoryModule(modules);
  const planCredits = collectPlanCredits(modules);
  const gradeCredits = collectPassedCredits(grades);
  const creditsByCode = new Map();
  for (const key of new Set([...planCredits.keys(), ...gradeCredits.keys()])) {
    const credits = passedCourseCredits(key, planCredits, gradeCredits);
    if (credits != null) creditsByCode.set(key, credits);
  }
  const allocation = moduleExcess(modules, creditsByCode);
  const excess = allocation.credits;
  const settled = allocation.settled;
  const rows = new Map();

  for (const row of Array.isArray(grades?.grades) ? grades.grades : []) {
    const code = text(row?.courseCode, 64);
    const key = codeKey(code);
    if (!key) continue;
    let item = rows.get(key);
    if (!item) {
      item = { code, name: text(row?.courseName, 160), credits: null, creditUnknown: false,
        creditConflict: false, visible: false, passed: false, hidden: false };
      rows.set(key, item);
    }
    if (!item.name) item.name = text(row?.courseName, 160);
    if (row?.visible !== true) { item.hidden = true; continue; }
    item.visible = true;
    if (row?.passed !== true) continue;
    item.passed = true;
    const credits = numeric(row.credits);
    if (credits == null) { if (item.credits == null) item.creditUnknown = true; continue; }
    if (item.credits == null) { item.credits = credits; item.creditUnknown = false; }
    else if (item.credits !== credits) item.creditConflict = true;
  }

  const courses = [];
  let unlisted = 0;
  let pending = 0;
  let catalogMissing = false;
  for (const [key, row] of rows) {
    if (!row.passed) {
      if (row.hidden) { pending += 1; courses.push({ code: row.code, name: row.name, credits: null,
        status: 'pending', reason: '成绩未公开' }); }
      continue;
    }
    if (!row.visible) {
      pending += 1;
      courses.push({ code: row.code, name: row.name, credits: null, status: 'pending', reason: '成绩未公开' });
      continue;
    }
    if (row.creditUnknown || row.creditConflict) {
      pending += 1;
      courses.push({ code: row.code, name: row.name, credits: null, status: 'pending',
        reason: row.creditConflict ? '成绩单学分不一致' : '学分未知' });
      continue;
    }
    if (listed.has(key)) continue;
    const entry = catalog?.get(key);
    if (!catalog) {
      catalogMissing = true;
      pending += 1;
      courses.push({ code: row.code, name: row.name, credits: row.credits, status: 'pending',
        reason: '课程目录暂不可用' });
      continue;
    }
    if (!entry) {
      pending += 1;
      courses.push({ code: row.code, name: row.name, credits: row.credits, status: 'pending',
        reason: '课程目录未查到' });
      continue;
    }
    const kind = catalogKind(entry);
    if (kind === 'graduate') {
      courses.push({ code: row.code, name: row.name || entry.name, credits: row.credits,
        status: 'excluded', reason: '研究生课程，不计入本科毕业学分' });
      continue;
    }
    if (kind === 'unknown') {
      pending += 1;
      courses.push({ code: row.code, name: row.name || entry.name, credits: row.credits,
        status: 'pending', reason: '课程属性待核对' });
      continue;
    }
    if (fourHistory && entry.classify === '四史') {
      pending += 1;
      courses.push({ code: row.code, name: row.name || entry.name, credits: row.credits,
        status: 'pending', reason: '四史课程，需按本人方案核对' });
      continue;
    }
    unlisted = Math.round((unlisted + row.credits) * 100) / 100;
    courses.push({ code: row.code, name: row.name || entry.name, credits: row.credits,
      status: 'eligible', reason: null });
  }

  let verified = null;
  if (excess != null) verified = Math.round((unlisted + excess) * 100) / 100;
  else if (unlisted > 0) verified = unlisted;

  let state;
  if (verified == null) state = 'unknown';
  else if (!complete || pending > 0 || excess == null || !settled) state = 'partial';
  else state = 'ok';

  const message = catalogMissing
    ? '课程目录暂不可用，成绩单中未列入方案的课程暂不认定。'
    : !complete ? '成绩单未完整返回，以下已核实学分可能不是最终结果。'
      : pending > 0 ? '部分课程缺少官方属性或学分，未计入已核实学分。'
        : !settled ? '仍有培养模块未完成，模块超出部分尚未认定。' : null;

  const requiredCredits = planFreeElectiveRequirement(modules) ?? freeElectiveFloor(year);
  courses.sort((a, b) => (a.status === b.status ? (a.code < b.code ? -1 : a.code > b.code ? 1 : 0)
    : a.status.localeCompare(b.status)));
  return { state, verifiedCredits: verified, unlistedCredits: unlisted, excessCredits: excess,
    requiredCredits, pendingCount: pending, courses, message };
}

export function createTrainingPlan({ withSchoolContext, readGrades, readSelectedCourses, currentEpoch,
  readCourseCatalog: readCatalog = readCourseCatalog }) {
  return {
    async read(input = {}) {
      const requestedPlanId = input?.planId === undefined || input?.planId === null
        ? null : typeof input.planId === 'string' ? input.planId.trim() : '';
      if (input?.planId !== undefined && input?.planId !== null && (!requestedPlanId || !PLAN_ID.test(requestedPlanId))) {
        return { state: 'unavailable', message: '培养方案 ID 无效。' };
      }
      const epoch = currentEpoch();
      const changed = () => currentEpoch() !== epoch;
      const disconnected = { state: 'not_connected' };
      let plan;
      try {
        plan = await withSchoolContext(context => readAssignedPlan(context, requestedPlanId));
      } catch (error) {
        if (changed() || ['SCHOOL_NOT_CONNECTED', 'authentication_required'].includes(error?.code)) return disconnected;
        if (['SCHOOL_MFA_REQUIRED', 'SCHOOL_LOGIN_PENDING'].includes(error?.code)) return { state: 'pending' };
        return {
          state: 'unavailable',
          message: error instanceof PlanError ? error.message : '暂时无法读取本人培养方案，请稍后重试。',
          fault: error instanceof PlanError ? makeFault('upstream', 'training_plan_unavailable') : classifyError(error, 'upstream')
        };
      }
      if (changed()) return disconnected;
      const [grades, selection] = await Promise.all([
        Promise.resolve().then(readGrades).catch(() => null),
        Promise.resolve().then(readSelectedCourses).catch(() => null)
      ]);
      if (changed()) return disconnected;
      const comparable = grades?.trainTypeId === 1 && Array.isArray(grades.grades) && grades.detailsOmitted !== true;
      let catalog = null;
      let freeElectives = unavailableFreeElectives();
      const hiddenGradeCount = comparable
        ? grades.grades.filter(row => row?.visible === false).length : 0;
      if (comparable) {
        const planCodes = collectRequirementCodes(plan.modules);
        const codes = new Set();
        if (Number(plan.year) >= 2024 && collectFourHistoryModules(plan.modules).length) {
          for (const code of FOUR_HISTORY_CODES) codes.add(code);
        }
        for (const row of grades.grades) {
          if (row?.visible !== true || row?.passed !== true) continue;
          const key = codeKey(row.courseCode);
          if (key && !planCodes.has(key)) codes.add(row.courseCode);
        }
        if (codes.size) {
          try { catalog = await readCatalog([...codes]); } catch { catalog = null; }
        }
        if (changed()) return disconnected;
        supplementFourHistory(plan.modules, plan.year, catalog);
        matchCourses(plan.modules, grades, selection);
        attachProgress(plan.modules, grades);
        splitCoursePools(plan.modules);
        freeElectives = attachFreeElectives({ modules: plan.modules, grades, catalog, year: plan.year });
      } else {
        markProgressUnavailable(plan.modules);
      }
      return { state: 'ok', ...plan, freeElectives,
        ...(hiddenGradeCount > 0 && { hiddenGradeCount }),
        progress: {
          state: comparable ? 'ok' : 'unavailable', passedCredits: comparable ? numeric(grades.overview?.passedCredits) : null
        } };
    }
  };
}
