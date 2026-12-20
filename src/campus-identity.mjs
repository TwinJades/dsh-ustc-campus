/**
 * Pure helpers for the account-owned campus identity used by the recommender.
 *
 * Nothing here performs I/O. Every function takes untrusted upstream text and
 * returns only whitelisted, normalized fields. Names, student numbers, phone
 * numbers, addresses and identifiers never survive a call into this module.
 */
import { load } from './html.mjs';

export const IDENTITY_FIELDS = Object.freeze(['college', 'major', 'gradeYear', 'degreeLevel', 'hasMinor', 'eamsCampus']);
export const CAMPUS_ZONES = Object.freeze(['main', 'gaoxin']);
export const DEGREE_LEVELS = Object.freeze(['undergrad', 'master', 'phd']);
export const FOCUS_STAGES = Object.freeze(['course_credits', 'youth_credits', 'research_competition', 'grad_admission', 'abroad', 'career']);
export const YOUTH_MODULES = Object.freeze(['德', '智', '体', '美', '劳']);

const GAOXIN_RE = /高新|GT-|GX-|先研院|太湖路|信智楼/i;
const MAIN_RE = /东区|东校区|西区|西校区|中区|中校区|南区|南校区|北区|北校区|第[一二三四五]教学楼|一教|二教|三教|四教|五教|电一|电二|电三|电四|力一|力二|物教|化教/;
const DEGREE_PATTERNS = [
  [/博士|doctor|ph\.?d/i, 'phd'],
  [/硕士|master/i, 'master'],
  [/本科|学士|undergrad/i, 'undergrad']
];
const FIELD_LIMIT = 80;
const MAX_HTML = 2_000_000;
const MAX_LEAVES = 20_000;

// Label variants seen across EAMS pages; the first match wins.
const LABELS = Object.freeze({
  college: ['院系', '学院', '所在学院', '所属学院', '院系名称', '所在院系', '管理院系', 'college', 'department'],
  major: ['专业', '专业名称', '专业方向', '主修专业', 'major'],
  gradeYear: ['年级', '所在年级', '入学年份', '入学年', '入学时间', '入学日期', '年级名称', 'grade'],
  degreeLevel: ['学历层次', '学历', '培养层次', '学生类别', '项目', '学习层次', 'educationLevel', 'level'],
  hasMinor: ['培养类型', '修读类型', '学生类别', '主辅修', '是否辅修', 'trainType'],
  eamsCampus: ['校区', '所在校区', '所属校区', 'campus']
});
const MINOR_RE = /辅修|双学位|minor/i;
const normalizeLabel = value => String(value ?? '').replace(/[\s：:]+/g, '').toLowerCase();

const clean = (value, max = FIELD_LIMIT) => typeof value === 'string'
  ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max)
  : '';
const clip = (value, max) => clean(value, max) || null;
/**
 * Map a specific campus or building onto its zone. Neither zone and both
 * zones are ambiguous, so neither implies a resident campus.
 */
export function normalizeCampusZone(text) {
  if (typeof text !== 'string' || !text) return null;
  if (CAMPUS_ZONES.includes(text)) return text;
  const gaoxin = GAOXIN_RE.test(text), main = MAIN_RE.test(text);
  return gaoxin === main ? null : gaoxin ? 'gaoxin' : 'main';
}

export function normalizeDegreeLevel(value) {
  if (typeof value !== 'string') return null;
  for (const [pattern, level] of DEGREE_PATTERNS) if (pattern.test(value)) return level;
  return null;
}

/** Accept a year (`2024`) or a grade label (`2024级`, `2024年入学`). */
export function normalizeGradeYear(value) {
  if (typeof value === 'number' && Number.isInteger(value)) {
    return value >= 1900 && value <= 2100 ? value : null;
  }
  const match = /(19|20)\d{2}/.exec(clean(value, 32));
  const year = match ? Number(match[0]) : NaN;
  return year >= 1900 && year <= 2100 ? year : null;
}

const unique = (values, max, itemMax) => [...new Set(values.map(value => clean(value, itemMax)).filter(Boolean))].slice(0, max);

/** Coerce a stored, manual or EAMS-derived object into the shared `IdentityFields` contract. */
export function normalizeIdentityFields(raw) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const degree = DEGREE_LEVELS.includes(source.degreeLevel) ? source.degreeLevel : normalizeDegreeLevel(source.degreeLevel);
  return {
    degreeLevel: degree,
    gradeYear: normalizeGradeYear(source.gradeYear),
    colleges: unique(Array.isArray(source.colleges) ? source.colleges : [], 12, 60),
    major: clip(source.major, FIELD_LIMIT),
    hasMinor: source.hasMinor === true,
    campusZones: CAMPUS_ZONES.filter(zone => Array.isArray(source.campusZones) && source.campusZones.includes(zone)),
    focusStages: FOCUS_STAGES.filter(stage => Array.isArray(source.focusStages) && source.focusStages.includes(stage)),
    youthGapModules: unique(Array.isArray(source.youthGapModules) ? source.youthGapModules : [], 4, 8)
  };
}

const PII_TEXT_RE = /@|\d{6,}|身份证|证件号|手机|电话|邮箱|学号|姓名|[：:]\s*\S+\s*[：:]\s*\S+/;
const MAX_CAMPUS = 24;
const emptyIdentity = () => ({ college: null, major: null, gradeYear: null, degreeLevel: null, hasMinor: false, eamsCampus: null });
const labelOf = value => {
  const text = clean(value, 40);
  const cut = text.search(/[：:]/);
  return cut < 0 ? { label: text, rest: '' } : { label: text.slice(0, cut), rest: text.slice(cut + 1) };
};
const exactLabel = (name, label) => LABELS[name].some(alias => normalizeLabel(label) === normalizeLabel(alias));
const VALUE_TAGS = new Set(['td', 'dd', 'span', 'p', 'li', 'div', 'b', 'strong', 'i', 'em']);

/**
 * Read the whitelisted fields from a student-info page. Only an exact label in
 * a leaf element followed by its own adjacent value is read: the student's own
 * record carries names, numbers and contacts next to these fields, and none of
 * them is ever selected or returned. Returns null when no whitelisted field is
 * found, which is also what an expired-session login page produces.
 */
export function parseStudentInfoPage(html) {
  if (typeof html !== 'string' || !html || html.length > MAX_HTML) return null;
  let $;
  try { $ = load(html); } catch { return null; }
  if ($('input[type=password], form[action*="login" i]').length) return null;
  const headers = $('th, dt, label, span, b, strong, li, td, p').toArray();
  if (headers.length > MAX_LEAVES) return null;
  const values = new Map();
  const take = (field, raw, tolerant = false) => {
    const text = clip(raw, field === 'eamsCampus' ? MAX_CAMPUS : FIELD_LIMIT);
    // A value that looks like an identifier, a contact detail or several
    // fields glued together is never a whitelisted field.
    if (!text || values.has(field) || (!tolerant && PII_TEXT_RE.test(text))) return;
    values.set(field, text);
  };
  for (const element of headers) {
    const $element = $(element);
    // A leaf has no element children; a wrapper's text would merge several fields.
    if ($element.children().length) continue;
    const { label, rest } = labelOf($element.text());
    if (!label) continue;
    const field = Object.keys(LABELS).find(name => exactLabel(name, label));
    if (!field) continue;
    // "院系：物理学院" inside one leaf, else the directly adjacent value element (or wrapped EAMS5 sibling).
    if (rest) take(field, rest, field === 'hasMinor' || field === 'gradeYear' || field === 'degreeLevel');
    else {
      let next = $element.next();
      if (!next.length) {
        const parent = $element.parent();
        if (parent.length && parent.children().length === 1 && clean(parent.text(), 40) === clean($element.text(), 40)) {
          next = parent.next();
        }
      }
      if (!next.length || !VALUE_TAGS.has(next[0].tagName)) continue;
      take(field, next.text(), field === 'hasMinor' || field === 'gradeYear' || field === 'degreeLevel');
    }
  }
  const campus = values.get('eamsCampus');
  const identity = {
    college: values.get('college') ?? null,
    major: values.get('major') ?? null,
    gradeYear: normalizeGradeYear(values.get('gradeYear')),
    degreeLevel: normalizeDegreeLevel(values.get('degreeLevel')),
    hasMinor: MINOR_RE.test(values.get('hasMinor') ?? ''),
    eamsCampus: campus ? normalizeCampusZone(campus) : null
  };
  return IDENTITY_FIELDS.some(field => identity[field] !== emptyIdentity()[field]) ? identity : null;
}

/**
 * Weighed campus aggregation per plan §3.1(2). `parts` are `{ zone, weight }`
 * rows; a zone is kept when its share of all recognised weight clears the
 * minor-zone threshold, and ordered by weight.
 */
export function aggregateCampusZones(parts) {
  const totals = new Map();
  for (const { zone, weight } of Array.isArray(parts) ? parts : []) {
    if (!CAMPUS_ZONES.includes(zone) || !(weight > 0) || !Number.isFinite(weight)) continue;
    totals.set(zone, (totals.get(zone) ?? 0) + weight);
  }
  const total = [...totals.values()].reduce((sum, value) => sum + value, 0);
  if (!total) return [];
  return [...totals].sort((a, b) => b[1] - a[1]).filter(([, value]) => value / total >= 0.1).map(([zone]) => zone);
}

/**
 * The one or two youth modules the account is furthest behind in: lowest
 * hours first, scores only break a tie. Absent modules are ignored.
 */
export function youthGapModules(moduleHours = {}, moduleScores = {}) {
  const hoursOf = name => moduleHours?.[name] ?? moduleHours?.[`${name}育`];
  const scoreOf = name => moduleScores?.[name] ?? moduleScores?.[`${name}育`];
  const rows = YOUTH_MODULES
    .map(name => ({ name, hours: hoursOf(name), score: scoreOf(name) }))
    .filter(row => typeof row.hours === 'number' && Number.isFinite(row.hours));
  if (!rows.length) return [];
  rows.sort((a, b) => a.hours - b.hours
    || (typeof b.score === 'number' ? typeof a.score === 'number' ? a.score - b.score : 1 : typeof a.score === 'number' ? -1 : 0)
    || YOUTH_MODULES.indexOf(a.name) - YOUTH_MODULES.indexOf(b.name));
  const lowest = rows[0].hours;
  return rows.slice(0, lowest > 0 ? 1 : 2).map(row => `${row.name}育`);
}

const walk = (modules, visit) => { for (const module of Array.isArray(modules) ? modules : []) { visit(module); walk(module.children, visit); } };
const number = value => typeof value === 'number' && Number.isFinite(value) ? value : null;

/**
 * De-identified training-plan summary. Each field stays null when the plan or
 * transcript cannot prove it, so a missing transcript is never read as a gap.
 */
export function normalizePlanSummary(plan) {
  if (!plan || plan.state !== 'ok' || !Array.isArray(plan.modules)) return null;
  let hasFailedCourse = false;
  const pe = [], history = [];
  walk(plan.modules, module => {
    const state = module.progress?.state;
    if (state === 'open' || state === 'met' || state === 'unknown' || state === 'unavailable') {
      if (/体育/.test(module.name ?? '')) pe.push(state);
      if (/四史/.test(`${module.name ?? ''} ${module.note ?? ''}`)) history.push(state);
    }
    if (module.courses?.some(course => course.match === 'failed')) hasFailedCourse = true;
  });
  const isOpen = states => states.includes('open') ? true : states.length && states.every(state => state === 'met') ? false : null;
  const passed = number(plan.progress?.passedCredits), required = number(plan.requiredCredits);
  const free = plan.freeElectives;
  const freeElectiveGap = free?.state === 'ok' && number(free.requiredCredits) != null && number(free.verifiedCredits) != null
    ? Math.max(0, Math.round((free.requiredCredits - free.verifiedCredits) * 100) / 100)
    : null;
  return {
    year: normalizeGradeYear(plan.year),
    graduationProgress: plan.progress?.state === 'ok' && passed != null && required > 0
      ? Math.min(1, Math.round(passed / required * 1000) / 1000) : null,
    fourHistoryOpen: isOpen(history),
    freeElectiveGap,
    peOpen: isOpen(pe),
    hasFailedCourse
  };
}
