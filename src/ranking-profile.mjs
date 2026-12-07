/**
 * Beijing-calendar date arithmetic for the recommender. Identity
 * normalization is owned by `campus-identity.mjs` (the single source of
 * truth for the shared `IdentityFields` contract) and re-exported here for
 * callers that already import ranking helpers.
 */
import { normalizeIdentityFields as normalizeBaseIdentityFields } from './campus-identity.mjs';

const PII_LABEL_RE = /@|\d{6,}|身份证|证件号|手机|电话|邮箱|学号|姓名|^P[AB]\d+/i;

/**
 * Shared contract normalizer plus one guard the base leaves to callers: a
 * college or major label that looks like an identifier never survives.
 */
export function normalizeIdentityFields(raw) {
  const fields = normalizeBaseIdentityFields(raw);
  const safe = (value) => (typeof value === 'string' && !PII_LABEL_RE.test(value) ? value : null);
  return { ...fields, colleges: fields.colleges.filter((college) => safe(college) !== null), major: safe(fields.major) };
}
export {
  CAMPUS_ZONES as IDENTITY_ZONES, DEGREE_LEVELS as IDENTITY_DEGREE_LEVELS, FOCUS_STAGES as IDENTITY_FOCUS_STAGES,
  normalizeCampusZone, YOUTH_MODULES
} from './campus-identity.mjs';

const DAY_MS = 24 * 60 * 60 * 1000;
const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000;

export function emptyIdentityFields() {
  return {
    degreeLevel: null,
    gradeYear: null,
    colleges: [],
    major: null,
    hasMinor: false,
    campusZones: [],
    focusStages: [],
    youthGapModules: []
  };
}

/** True when every field is empty; used to drop dead manual overrides. */
export function isIdentityEmpty(fields) {
  return !fields || (fields.degreeLevel === null && fields.gradeYear === null && fields.colleges.length === 0
    && fields.major === null && fields.hasMinor === false && fields.campusZones.length === 0
    && fields.focusStages.length === 0 && fields.youthGapModules.length === 0);
}

/** manual non-empty fields win over auto; `null` manual fields mean "follow auto". */
export function mergeIdentity(auto, manual) {
  const base = auto ?? emptyIdentityFields();
  const out = { ...base, colleges: [...base.colleges], campusZones: [...base.campusZones],
    focusStages: [...base.focusStages], youthGapModules: [...base.youthGapModules] };
  if (!manual) return out;
  if (manual.degreeLevel) out.degreeLevel = manual.degreeLevel;
  if (manual.gradeYear !== null) out.gradeYear = manual.gradeYear;
  if (manual.colleges.length > 0) out.colleges = [...manual.colleges];
  if (manual.major) out.major = manual.major;
  if (manual.hasMinor) out.hasMinor = true;
  if (manual.campusZones.length > 0) out.campusZones = [...manual.campusZones];
  if (manual.focusStages.length > 0) out.focusStages = [...manual.focusStages];
  // The gap is derived from the user's credit ledger; a manual value is only a hint.
  if (manual.youthGapModules.length > 0) out.youthGapModules = [...manual.youthGapModules];
  return out;
}

/** Start of the Beijing calendar day (UTC instant) containing `nowMs`. */
export function beijingDayStart(nowMs) {
  return Math.floor((nowMs + BEIJING_OFFSET_MS) / DAY_MS) * DAY_MS - BEIJING_OFFSET_MS;
}

/** Parse "YYYY-MM-DD" (or a date prefix inside a longer string) as a Beijing midnight instant. */
export function parseBeijingDate(text) {
  if (typeof text !== 'string') return null;
  const match = text.match(/(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (!match) return null;
  const ms = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])) - BEIJING_OFFSET_MS;
  return Number.isFinite(ms) ? ms : null;
}


/** Module labels are stored short (`德`) or long (`德育`); compare by the first character. */
export function sameYouthModule(a, b) {
  return typeof a === 'string' && typeof b === 'string' && a.length > 0 && b.length > 0 && a[0] === b[0];
}

export { DAY_MS, BEIJING_OFFSET_MS };
