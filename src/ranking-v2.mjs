/**
 * Pure v2 scoring pieces shared by the recommender: NotifAI source tiers,
 * audience / campus / content-type matching, Beijing-calendar deadline
 * urgency and the exact-pruning MMR selector. Everything here is a function
 * of its arguments; no state, no I/O.
 */
import { DAY_MS, beijingDayStart, normalizeCampusZone } from './ranking-profile.mjs';

export const WIDE_SOURCE_PREFIX = 'notifai:';
const COLLEGE_GROUP = '二级学院';
const SCHOOL_GROUP = '校级部门';

/** NotifAI source ids grouped by who they serve. Old 25-column feeds never enter here. */
const TIER_1 = new Set([
  'ustc', 'teach', 'ugs', 'gradschool', 'job', 'stuhome', 'lib', 'young', 'oic', 'ustcnet', 'bwc', 'hospital',
  'finance', 'course', 'labsafety', 'sie', 'ge', 'arts', 'le', 'tj', 'ysjt', 'zsb', 'roombooking', 'xcb'
]);
const TIER_2 = new Set(['lug', 'acm', 'vlab', 'xly', 'museum']);
const TIER_4 = new Set([
  'kid', 'kdfz', 'lt', 'gonghui', 'xuncha', 'jjjc', 'jgb', 'jgdw', 'hr', 'sjc', 'jjc', 'bm', 'ustcholding',
  'ahslyy', '20da', 'aga', 'ef'
]);
const TIER_PRIOR = Object.freeze({ 1: 0.08, 2: 0.06, 3: -0.14, 4: -0.38 });
const TIER_EXPLORE = Object.freeze({ 1: 1, 2: 0.85, 3: 0, 4: 0 });

const OWN_COLLEGE_PRIOR = 0.16;
const UNKNOWN_SCHOOL_PRIOR = 0.04;
const TIER_3_EXEMPT_PRIOR = -0.02;
const TIER_4_UTILITY_PRIOR = -0.19;
const OPEN_EVENT_RE = /讲座|竞赛|大赛|比赛|宣讲会|宣讲|论坛|报告会|沙龙|培训|招募|夏令营|开放日|俱乐部|workshop|hackathon/i;
const UTILITY_RE = /停水|停电|断网|网络维护|停暖/;

function collegeCore(name) {
  return String(name ?? '').replace(/(学院|系|学部|研究院|研究所|学校)$/u, '').replace(/\s+/g, '');
}

/** Does `label` (a source name) name one of the user's own colleges? */
export function isOwnCollege(label, colleges) {
  if (!label || !Array.isArray(colleges) || colleges.length === 0) return false;
  const labelCore = collegeCore(label);
  if (labelCore.length < 2) return false;
  return colleges.some((college) => {
    const core = collegeCore(college);
    if (core.length < 2) return false;
    if (labelCore === core || label.includes(college)) return true;
    // `计算机学院` is the user's `计算机科学与技术学院`; two characters is
    // the shortest shared stem worth trusting (物理, 化学, 数学 ...).
    return core.length >= 2 && labelCore.length >= 2 && (labelCore.includes(core) || core.includes(labelCore));
  });
}

/**
 * Tier 1..4 for one item. Returns 0 for the legacy 25-column feeds and any
 * item that is neither a NotifAI source nor carries a `sourceGroup`.
 */
export function sourceTier(item, effectiveColleges) {
  const source = String(item?.source ?? '');
  const group = item?.sourceGroup;
  if (!source.startsWith(WIDE_SOURCE_PREFIX) && !group) return 0;
  const id = source.startsWith(WIDE_SOURCE_PREFIX) ? source.slice(WIDE_SOURCE_PREFIX.length).toLowerCase() : '';
  if (TIER_1.has(id)) return 1;
  if (TIER_2.has(id)) return 2;
  if (TIER_4.has(id)) return 4;
  if (group === COLLEGE_GROUP) {
    return isOwnCollege(item?.sourceLabel, effectiveColleges) ? 2 : 3;
  }
  if (group === SCHOOL_GROUP) return 1;
  // Unknown ids: the group decides; an unknown "其他" source is treated like a
  // non-matching institute.
  return group ? 3 : 0;
}

/**
 * Prior and exploration multiplier for an item under the 4-tier model.
 * `explicit` is true when the user filtered this source or searched.
 */
export function tierAdjustment({ tier, item, explicit, sourcePositive, interestHit, courseContext, effectiveColleges }) {
  if (!tier) return { prior: 0, explore: 1, tier: 0 };
  let prior = TIER_PRIOR[tier];
  let explore = TIER_EXPLORE[tier];
  if (tier === 2 && item?.sourceGroup === COLLEGE_GROUP && isOwnCollege(item?.sourceLabel, effectiveColleges)) {
    prior = OWN_COLLEGE_PRIOR;
  } else if (tier === 1 && !TIER_1.has(String(item?.source ?? '').slice(WIDE_SOURCE_PREFIX.length).toLowerCase())) {
    prior = UNKNOWN_SCHOOL_PRIOR;
  } else if (tier === 3) {
    // An open lecture or competition that matches what the user studies is
    // worth seeing even when another college hosts it.
    const open = OPEN_EVENT_RE.test(String(item?.title ?? ''));
    if (explicit || sourcePositive >= 1.5) prior = 0;
    else if (open && (courseContext >= 0.3 || interestHit)) prior = TIER_3_EXEMPT_PRIOR;
  } else if (tier === 4) {
    if (explicit || sourcePositive >= 2) prior = 0;
    else if (UTILITY_RE.test(String(item?.title ?? ''))) prior = TIER_4_UTILITY_PRIOR;
  }
  return { prior, explore, tier };
}

const NON_STUDENT_RE = /教职工|教工|在职职工|离退休|退休|幼儿|附中|附属中学|校友|干部|职工|劳务派遣|人事处|工会会员/;
const STUDENT_RE = /学生|师生|本科生|研究生|硕士|博士|同学|在校生|新生/;
const ALL_STUDENTS_RE = /全校|全体|师生|在校生|全体同学/;
const GRADE_RE = /(20\d{2})\s*级/g;
const MASTER_PHD_RE = /研究生|硕士|博士|硕博/;
const UNDERGRAD_RE = /本科/;
const COLLEGE_RE = /[\u4e00-\u9fff]{2,12}学院/;
/** `(非|除|不含)20XX级` names a grade that is left out; only that grade is excluded. */
const GRADE_EXCLUSION_RE = /(?:非|除|不含|不包括)\s*(20\d{2})\s*级/g;
function isGradeExcluded(text, year) {
  for (const match of text.matchAll(GRADE_EXCLUSION_RE)) if (Number(match[1]) === year) return true;
  return false;
}

/**
 * Audience match in [-0.35, +0.18]. Returns 0 when the notice does not say
 * who it is for, so an unknown audience is never punished.
 */
export function audienceScore({ audience, identity, sourceLabel, sourceGroup }) {
  const text = typeof audience === 'string' ? audience : '';
  if (!text.trim()) return 0;
  const hasStudent = STUDENT_RE.test(text);
  let score = 0;
  if (NON_STUDENT_RE.test(text) && !hasStudent) {
    score -= 0.32;
    return Math.max(-0.35, score);
  }
  if (ALL_STUDENTS_RE.test(text)) score += 0.05;
  const graduateOnly = MASTER_PHD_RE.test(text) && !UNDERGRAD_RE.test(text);
  const undergradOnly = UNDERGRAD_RE.test(text) && !MASTER_PHD_RE.test(text);
  if (identity.degreeLevel === 'undergrad') {
    if (graduateOnly) score -= 0.25;
    else if (undergradOnly) score += 0.1;
  } else if (identity.degreeLevel === 'master' || identity.degreeLevel === 'phd') {
    if (undergradOnly) score -= 0.25;
    else if (MASTER_PHD_RE.test(text)) score += 0.1;
  }
  if (identity.gradeYear) {
    const grades = [...text.matchAll(GRADE_RE)].map((m) => Number(m[1]));
    if (grades.length > 0) {
      if (grades.includes(identity.gradeYear)) score += 0.14;
      else score -= 0.2;
    }
    if (isGradeExcluded(text, identity.gradeYear)) score -= 0.2;
  }
  const own = identity.colleges.some((college) => text.includes(college) || text.includes(collegeCore(college)));
  if (own) {
    score += 0.14;
  } else if (identity.colleges.length > 0) {
    const namesOtherCollege = COLLEGE_RE.test(text)
      || (sourceGroup === COLLEGE_GROUP && typeof sourceLabel === 'string' && sourceLabel.length > 1 && text.includes(sourceLabel));
    if (namesOtherCollege) score -= 0.22;
  }
  return Math.max(-0.35, Math.min(0.18, score));
}

/**
 * +0.10 when the notice is limited to the user's only campus, -0.14 when it is
 * limited to the other one. Anything else (unmentioned, both) is 0.
 */
export function campusZoneScore(text, zones) {
  if (!Array.isArray(zones) || zones.length !== 1) return 0;
  const zone = normalizeCampusZone(text);
  if (!zone) return 0;
  return zone === zones[0] ? 0.1 : -0.14;
}

/**
 * Content-type prior. `ageDays` and `interestHit` refine public notices and news.
 */
export function contentTypeScore(contentType, { ageDays, interestHit } = {}) {
  switch (contentType) {
    case 'notice': return 0.06;
    case 'public_notice':
      return ageDays != null && ageDays <= 14 ? 0.02 : -0.08;
    case 'news': return interestHit ? 0 : -0.08;
    case 'other': return -0.1;
    default: return 0;
  }
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

/**
 * Deadline-driven urgency for one item, on the Beijing calendar.
 *
 * - a future deadline within 14 days keeps freshness high and raises urgency
 *   the closer it gets (this is what replaced `rankAdjustment`);
 * - a passed deadline sinks the notice: no urgency, no exploration, a growing
 *   penalty and a label;
 * - no deadline: urgency fades with publication age and old notices lose score
 *   in tiers; an evergreen guide loses half.
 */
export function deadlineProfile({ nowMs, deadlineMs, publishMs, baseUrgency, baseFreshness, evergreen }) {
  const today = beijingDayStart(nowMs);
  const ageDays = publishMs == null ? null : Math.round((today - beijingDayStart(publishMs)) / DAY_MS);
  const profile = {
    urgency: baseUrgency,
    freshness: baseFreshness,
    isExpired: false,
    penalty: 0,
    daysToDeadline: null,
    ageDays,
    deadlineBoost: 0
  };
  if (deadlineMs != null) {
    const d = Math.round((beijingDayStart(deadlineMs) - today) / DAY_MS);
    profile.daysToDeadline = d;
    if (d < 0) {
      profile.isExpired = true;
      profile.freshness = 0;
      profile.urgency = 0;
      // Yesterday, the past week, then progressively worse.
      profile.penalty = d === -1 ? -0.85 : d >= -7 ? -1.15 : -1.35 - Math.min(0.35, (Math.abs(d) - 7) * 0.02);
      return profile;
    }
    if (d <= 14) {
      profile.freshness = Math.max(baseFreshness, 0.75 + 0.25 * Math.exp(-d / 7));
      // The closer the deadline, the higher the urgency.
      profile.deadlineBoost = d <= 3 ? 0.95 - (d / 3) * 0.06
        : d <= 7 ? 0.75 - ((d - 4) / 3) * 0.06
          : 0.45 - ((d - 8) / 6) * 0.12;
      profile.urgency = Math.max(baseUrgency, profile.deadlineBoost);
    }
    return profile;
  }
  // No deadline: urgency fades with a five-day half-life.
  if (ageDays != null) {
    profile.urgency = baseUrgency * Math.pow(0.5, ageDays / 5);
    if (ageDays > 14) {
      let penalty;
      if (ageDays <= 30) penalty = -0.08 * ((ageDays - 14) / 16);
      else if (ageDays <= 60) penalty = -0.08 - 0.22 * ((ageDays - 30) / 30);
      else penalty = -0.3 - 0.35 * Math.min(1, (ageDays - 60) / 120);
      profile.penalty = evergreen ? penalty / 2 : penalty;
    }
  }
  return profile;
}

export const IMPLICIT_GRACE_DAYS = 2;

const RETROSPECTIVE_RE = /印发|起施行|施行|发表|统计|召开了|举办了|举行了|开展了|圆满|顺利召开|顺利举办/;
const ONE_OFF_EVENT_RE = /讲座|宣讲会|停水|维护|停电|断网|网络|招聘会|座谈会|演练|培训会|报告会/;
const MONTH_DAY_RES = [
  /(?:(20\d{2})\s*年\s*)?(\d{1,2})\s*月\s*(\d{1,2})\s*日/g,
  /(?<![\d-])(?:(20\d{2})\s*[-/.]\s*)?(\d{1,2})\s*[-/.]\s*(\d{1,2})\s*(?:日|号)?(?![\d-])/g
];

/**
 * Conservative implicit expiry for notices without a deadline. Requires an
 * explicit month and day in the title, resolves the year against the publish
 * date (December → January is safe), skips retrospective wording, and only
 * fires after a two-day grace period. Returns a penalty (<= 0).
 */
export function implicitExpiryPenalty({ title, publishMs, nowMs }) {
  const text = typeof title === 'string' ? title : '';
  if (!text || publishMs == null) return 0;
  if (RETROSPECTIVE_RE.test(text)) return 0;
  const publishYear = new Date(publishMs + 8 * 3600_000).getUTCFullYear();
  const latest = [];
  for (const re of MONTH_DAY_RES) {
    for (const match of text.matchAll(re)) {
      const month = Number(match[2]);
      const day = Number(match[3]);
      if (month < 1 || month > 12 || day < 1 || day > 31) continue;
      const toMs = (year) => (Date.UTC(year, month - 1, day) - 8 * 3600_000);
      if (match[1]) {
        latest.push(toMs(Number(match[1])));
        continue;
      }
      // No year written: take the one that is closest to the publish date,
      // re-derived from the real calendar rather than a fixed day count.
      const candidates = [publishYear - 1, publishYear, publishYear + 1].map(toMs);
      latest.push(candidates.reduce((best, ms) => (Math.abs(ms - publishMs) < Math.abs(best - publishMs) ? ms : best)));
      if (new Date(Date.UTC(2000, month - 1, day)).getUTCMonth() !== month - 1) latest.pop();
    }
  }
  if (latest.length === 0) return 0;
  const daysOver = Math.round((beijingDayStart(nowMs) - Math.max(...latest)) / DAY_MS) - IMPLICIT_GRACE_DAYS;
  if (daysOver <= 0) return 0;
  const oneOff = ONE_OFF_EVENT_RE.test(text);
  return oneOff ? -0.6 - Math.min(0.25, daysOver * 0.05) : -0.8 - Math.min(0.25, daysOver * 0.05);
}

/**
 * Sliding-window MMR. Candidates must be sorted by `rawScore` descending.
 *
 * For a candidate `c`, `mmr(c) = lambda * c.rawScore - (1 - lambda) * maxSim(c) - streak(c)`
 * and every penalty is non-negative, so `mmr(c) <= lambda * c.rawScore`. Because
 * the remaining list is sorted by `rawScore`, once the best score found so far
 * is `>= lambda * remaining[i].rawScore` no later candidate can win and the scan
 * stops. Three further exact bounds skip candidates without computing every
 * similarity:
 *
 * - `streak(c)` is known before any similarity, so a candidate whose
 *   `lambda * rawScore - streak` is already `<= bestMmr` cannot win.
 * - `maxSim` only grows while the slots are read, so once the score built from
 *   the similarities read so far is `<= bestMmr` the candidate cannot win and
 *   the remaining slots are not compared.
 * - From `maxSim >= 0.72` the recur penalty applies on top of the diversity
 *   penalty, and both are included in that same bound.
 *
 * Every bound is evaluated in the same operation order as the final score, so
 * it is never below the score the unpruned scan would compute for the candidate.
 * A candidate skipped by a bound can therefore never beat the current best, so
 * the winner and the tie-breaking are those of the unpruned scan. Similarities
 * are materialised lazily with a per-slot round stamp, so a candidate skipped this
 * round still gets exactly the value a full scan would have stored when it is
 * read in a later round.
 *
 * `recurPenalty` adds `-0.45 * maxSim` once similarity reaches 0.72, so a
 * near-identical story reposted by another source drops hard. Returns the
 * selected indices in order followed by the untouched remainder.
 */
export function selectMmr(entries, { lambda, window, recurPenalty } = {}) {
  const total = entries.length;
  const remaining = entries.map((_, index) => index);
  const selected = [];
  const limit = Math.min(window, total);
  // Six rolling similarity slots; `stamp` records the round each cell was
  // computed for, so a lazily read cell is never stale.
  // `generation` is the round a slot's cells were computed in. It never
  // changes for an untouched slot, so its similarities are read, not recomputed.
  const slots = Array.from({ length: 6 }, () => ({ scores: new Float64Array(total), stamp: new Uint32Array(total), generation: 0, prev: -1 }));
  const comparisons = { n: 0 };

  const similarity = (slotIndex, candIndex) => {
    const slot = slots[slotIndex];
    if (slot.prev >= 0 && slot.stamp[candIndex] !== slot.generation) {
      slot.scores[candIndex] = jaccard(entries[candIndex].feat.tokenSet, entries[slot.prev].feat.tokenSet);
      slot.stamp[candIndex] = slot.generation;
      comparisons.n += 1;
    }
    return slot.scores[candIndex];
  };

  for (let round = 0; round < limit; round += 1) {
    let bestIdx = 0;
    let bestMmr = -Infinity;
    const prevIndex = selected.length - 1;
    const sourceCounts = new Map();
    for (let i = Math.max(0, selected.length - 6); i < selected.length; i += 1) {
      const id = entries[selected[i]].feat.sourceId;
      sourceCounts.set(id, (sourceCounts.get(id) ?? 0) + 1);
    }
    const latestSlot = prevIndex >= 0 ? prevIndex % 6 : -1;
    if (latestSlot >= 0) {
      const slot = slots[latestSlot];
      slot.prev = selected[prevIndex];
      slot.generation += 1;
    }
    const prevEntry = prevIndex >= 0 ? entries[selected[prevIndex]] : null;

    for (let i = 0; i < remaining.length; i += 1) {
      const candIndex = remaining[i];
      const cand = entries[candIndex];
      // Exact pruning: nothing left can beat the current best.
      if (bestMmr !== -Infinity && lambda * cand.rawScore <= bestMmr) break;
      const isPast = cand.feat.kind === 'event' && cand.item.past;
      let streakPenalty = 0;
      if (!isPast) {
        if (prevIndex >= 0 && prevEntry.feat.sourceId === cand.feat.sourceId) streakPenalty += 0.18;
        const sameSourceCount = sourceCounts.get(cand.feat.sourceId) ?? 0;
        if (sameSourceCount >= 2) streakPenalty += 0.22 * (sameSourceCount - 1);
        const primaryTopic = cand.feat.topics[0];
        if (primaryTopic && prevIndex >= 0 && prevEntry.feat.topics[0] === primaryTopic) streakPenalty += 0.08;
      }
      // Exact pruning: even with `maxSim` 0 the candidate cannot win.
      if (bestMmr !== -Infinity && lambda * cand.rawScore - streakPenalty <= bestMmr) continue;
      let maxSim = 0;
      if (latestSlot >= 0) maxSim = similarity(latestSlot, candIndex);
      for (let s = 0; s < 6; s += 1) {
        if (s === latestSlot || slots[s].prev < 0) continue;
        // Exact pruning: the similarities left can only lower the score. Each
        // bound is evaluated in the same operation order as the final score,
        // so it is never below the score the unpruned scan would compute.
        if (bestMmr !== -Infinity) {
          const bound = lambda * cand.rawScore - (1 - lambda) * maxSim - streakPenalty;
          if (bound <= bestMmr || (recurPenalty && maxSim >= 0.72 && bound - 0.45 * maxSim <= bestMmr)) break;
        }
        const sim = similarity(s, candIndex);
        if (sim > maxSim) maxSim = sim;
      }

      let mmrScore = lambda * cand.rawScore - (1 - lambda) * maxSim - streakPenalty;
      if (recurPenalty && maxSim >= 0.72) mmrScore -= 0.45 * maxSim;
      if (mmrScore > bestMmr) {
        bestMmr = mmrScore;
        bestIdx = i;
      }
    }
    if (bestMmr === -Infinity) break;
    selected.push(remaining.splice(bestIdx, 1)[0]);
  }
  return { selected: selected.concat(remaining), comparisons: comparisons.n };
}

function jaccard(a, b) {
  if (!a || !b || a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  const small = a.size <= b.size ? a : b;
  const large = small === a ? b : a;
  for (const key of small) if (large.has(key)) intersection += 1;
  const union = a.size + b.size - intersection;
  return union > 0 ? intersection / union : 0;
}
