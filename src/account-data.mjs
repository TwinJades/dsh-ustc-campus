import { join } from 'node:path';
import { createSnapshotCache } from './snapshot-cache.mjs';
import { enrollmentFromSummary, localTime, YOUTH_SERVICE } from './youth.mjs';
import { DAY } from './calendar.mjs';
import { BbTodoError, createBbTodos } from './bb-todos.mjs';
import { submittedEpoch, termCodeFromLabel } from './bb.mjs';

const HOUR = 60 * 60_000;
const RECOVERY_RETRY_MS = 60_000;
const AGES = { timetable: 6 * HOUR, exams: 2 * HOUR, enrolled: HOUR / 2 };
const AGENDA_KEYS = Object.keys(AGES);
const ASSIGNMENT_CACHE = 'assignments-by-term';
const ASSIGNMENT_AGE = HOUR / 2;
const RESERVATION_AGE = 5 * 60_000;
const EMPTY = { state: 'not_connected', complete: false, entries: [] };
const NO_FEED = { extraItems: [], extraSources: [] };
const usable = result => result?.state === 'ok' || result?.state === 'empty';
const usableEnrollment = (value, previous) => usable(value) && (value.complete || !previous?.complete);
const TRANSIENT_STATES = new Set(['pending', 'not_connected', 'expired', 'signed_out']);
const shouldBackoff = value => !TRANSIENT_STATES.has(value?.state);
const inRange = (entry, from, through) => entry.date >= from && entry.date <= through;

function* westWeeks(from, through) {
  const day = Date.parse(`${from}T00:00:00Z`);
  const first = day - ((new Date(day).getUTCDay() + 6) % 7) * DAY;
  const last = Date.parse(`${through}T00:00:00Z`);
  for (let week = first; week <= last; week += 7 * DAY) {
    const monday = new Date(week).toISOString().slice(0, 10);
    yield { key: `library-west:${monday}`, from: monday, through: new Date(week + 6 * DAY).toISOString().slice(0, 10) };
  }
}

function toFeed(act) {
  const start = localTime(act.holdStart);
  const end = localTime(act.holdEnd);
  const clock = (value, stamp) => stamp ? value.trim().slice(11, 16) : null;
  const startClock = clock(act.holdStart, start);
  const endClock = clock(act.holdEnd, end);
  return {
    id: `youth-enrolling:${act.id}`, youthItemId: act.id, source: 'youth-enrolling',
    category: 'activity', intent: 'activity', requiresRegistration: true,
    title: act.title, url: YOUTH_SERVICE, date: start?.date ?? null,
    time: startClock && endClock ? `${startClock}-${endClock}` : startClock,
    location: act.location, start: start?.epoch ?? null, end: end?.epoch ?? null,
    secondClassroom: true, organizer: act.organizer, enrollment: enrollmentFromSummary(act),
    hours: act.hours, registered: act.registered
  };
}

function withoutUnverifiedZero(enrollment) {
  if (!enrollment || enrollment.series === true || enrollment.enrolledCount !== 0
    || Number.isFinite(enrollment.verifiedAt)) return enrollment;
  const { enrolledCount, remainingSlots, ratio, full, ...rest } = enrollment;
  return { ...rest, state: 'cached', note: '旧缓存中的报名人数 0 未证实；请刷新后再看报名人数与余量。' };
}

function normalizeItemEnrollment(item, enrollment) {
  const scrubbed = withoutUnverifiedZero(enrollment);
  if (scrubbed === enrollment) return { ...item, enrollment: scrubbed };
  const { enrolledCount, enrollmentRatio, remainingSlots, full, ...rest } = item;
  return { ...rest, enrollment: scrubbed };
}

function normalizeCachedEnrollment(item) {
  if (!item || typeof item !== 'object') return item;
  const existing = item.enrollment;
  if (existing && typeof existing === 'object') {
    return existing.state === 'cached'
      ? normalizeItemEnrollment(item, existing)
      : normalizeItemEnrollment(item, enrollmentFromSummary(existing));
  }
  let enrolledCount = null;
  let capacity = null;
  let unlimited = false;
  let series = false;
  const ratio = typeof item.enrollmentRatio === 'string' ? item.enrollmentRatio.trim() : '';
  if (ratio.includes('系列')) series = true;
  else {
    const match = /^(\d+)\/(\d+|不限|未知)$/.exec(ratio);
    if (match) {
      enrolledCount = Number(match[1]);
      if (match[2] === '不限') unlimited = true;
      else if (match[2] !== '未知') capacity = Number(match[2]);
    }
  }
  const remainingSlots = Number.isSafeInteger(item.remainingSlots) && item.remainingSlots >= 0
    ? item.remainingSlots
    : null;
  if (!series && !unlimited && capacity === null && enrolledCount === null && remainingSlots === null) return item;
  return normalizeItemEnrollment(item,
    enrollmentFromSummary({ enrolledCount, capacity, unlimited, isSeries: series, remainingSlots }));
}

const normalizedFeeds = new WeakMap();
function normalizedFeed(value) {
  if (!value || typeof value !== 'object' || !Array.isArray(value.extraItems)) return NO_FEED;
  let normalized = normalizedFeeds.get(value);
  if (!normalized) {
    normalized = { ...value, extraItems: value.extraItems.map(normalizeCachedEnrollment) };
    normalizedFeeds.set(value, normalized);
  }
  return normalized;
}

const BB_ID = /^bb_[A-Za-z0-9_]+:[A-Za-z0-9_]+$/;
const BB_DUE = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}):00\+08:00$/;
const BB_URL = /^https:\/\/(?:www\.)?bb\.ustc\.edu\.cn\//;

function assignmentView(item, extra = {}) {
  if (!item || typeof item !== 'object' || !BB_ID.test(item.id)) return null;
  const title = typeof item.title === 'string' ? item.title.trim().slice(0, 300) : '';
  const due = typeof item.dueAt === 'string' ? BB_DUE.exec(item.dueAt) : null;
  if (!title || !due) return null;
  const url = typeof item.url === 'string' && BB_URL.test(item.url) ? item.url : null;
  const submittedAt = typeof item.submittedAt === 'string' ? item.submittedAt.trim().slice(0, 200) : '';
  const submittedAtMs = Number.isFinite(item.submittedAtMs) ? item.submittedAtMs : undefined;
  return {
    id: item.id,
    kind: 'assignment',
    title,
    courseTitle: typeof item.courseTitle === 'string' ? item.courseTitle.trim().slice(0, 300) : '',
    source: 'Blackboard',
    dueAt: item.dueAt,
    date: due[1],
    time: due[2],
    ...(url ? { url } : {}),
    ...(submittedAt ? { submittedAt } : {}),
    ...(submittedAtMs === undefined ? {} : { submittedAtMs }),
    ...extra
  };
}

/**
 * Split one synced Blackboard snapshot into the right-hand todo lists.
 * Open rows come from the sync; archived records stay visible while a read
 * omits them, but only in their recorded term. Older untagged records are
 * visible only when the current snapshot proves the same assignment exists.
 */
function assignmentBoard(snapshotItems, completedRecords, term, verified = new Set()) {
  const current = new Map();
  for (const item of Array.isArray(snapshotItems) ? snapshotItems : []) {
    if (!item || typeof item !== 'object' || typeof item.id !== 'string') continue;
    const view = assignmentView(item);
    if (view) current.set(item.id, { view, submitted: item.submitted === true });
  }
  const done = new Map();
  for (const record of Array.isArray(completedRecords) ? completedRecords : []) {
    if (record && typeof record.id === 'string') done.set(record.id, record);
  }
  const open = [];
  const completed = [];
  for (const { view, submitted } of current.values()) {
    const record = done.get(view.id);
    if (submitted || verified.has(view.id) || record?.verified) {
      const submittedAt = view.submittedAt || record?.submittedAt;
      const submittedAtMs = view.submittedAtMs ?? record?.submittedAtMs;
      completed.push({ ...view, done: true, doneReason: 'submitted',
        ...(submittedAt ? { submittedAt } : {}),
        ...(Number.isFinite(submittedAtMs) ? { submittedAtMs } : {}) });
    } else if (record) {
      completed.push({ ...view, done: true, doneReason: 'local', completedAt: record.completedAt });
    } else open.push(view);
  }
  for (const record of done.values()) {
    if (!term || record.term !== term || current.has(record.id)) continue;
    const view = assignmentView(record);
    if (view) completed.push({ ...view, done: true, doneReason: record.verified ? 'submitted' : 'local',
      ...(!record.verified ? { completedAt: record.completedAt } : {}) });
  }
  open.sort((a, b) => a.dueAt.localeCompare(b.dueAt) || a.id.localeCompare(b.id));
  const archiveAt = entry => (entry.doneReason === 'submitted' ? entry.submittedAtMs : entry.completedAt) ?? -Infinity;
  completed.sort((a, b) => archiveAt(b) - archiveAt(a) || b.dueAt.localeCompare(a.dueAt) || a.id.localeCompare(b.id));
  return { open, completed };
}

function assignmentState(snapshot, items) {
  if (!usable(snapshot)) return items.length ? 'partial' : (snapshot?.state ?? 'not_connected');
  if (snapshot.complete !== true) return 'partial';
  return items.length ? 'ok' : 'empty';
}

export function createAccountData({ dir, school, youth, bb, libraryBooking, hsLibrary, createExams, onYouthRegistrations, now = Date.now }) {
  const cache = createSnapshotCache(join(dir, 'school-cache.json'), { now });
  if (!school.ownsCachedData()) cache.clear();
  const exams = createExams(cache);
  const todos = createBbTodos(dir ? join(dir, 'bb-todos.json') : null, { now });
  let epoch = 0;
  let closed = false;
  let restoring;
  let recoveryFailedAt = -Infinity;
  let titledSnapshot;
  let titles = [];
  const supplementStatus = new Map();
  const verifiedAssignments = new Set();
  let lastSchoolState = school.status().state;

  function timetable(force) {
    return cache.refresh('timetable', school.semesterAgenda, {
      maxAge: AGES.timetable, force, accept: usable, backoff: shouldBackoff
    });
  }

  const refreshExams = force => exams.snapshot({ force }).catch(error => ({ ...EMPTY,
    state: ['not_connected', 'authentication_required'].includes(error?.code) ? 'not_connected' : 'unavailable' }));
  const refreshYouth = force => cache.refresh('enrolled', async () => {
    const owner = epoch;
    const previousKey = school.feedAccountKey?.();
    const readAt = now();
    const snapshot = await youth.read({ includeRegistrations: Boolean(onYouthRegistrations) });
    if (!snapshot?.registrations) return snapshot;
    const { registrations, registrationComplete, ...agenda } = snapshot;
    const accountKey = school.feedAccountKey?.();
    if (owner === epoch && !closed && accountKey && (!previousKey || previousKey === accountKey) && usable(snapshot)) {
      onYouthRegistrations?.({ accountKey, items: registrations, complete: registrationComplete === true, readAt });
    }
    return agenda;
  }, { maxAge: AGES.enrolled, force, accept: value => usableEnrollment(value, cache.get('enrolled')?.value), backoff: shouldBackoff });
  function refreshSupplement(source, force) {
    const { key, load, maxAge } = source;
    return cache.refresh(key, async () => {
      const owner = epoch;
      let snapshot;
      try { snapshot = await load(force); }
      catch (error) {
        const disconnected = ['SCHOOL_NOT_CONNECTED', 'authentication_required'].includes(error?.code);
        snapshot = { ...EMPTY, state: disconnected ? 'not_connected' : 'unavailable' };
      }
      if (owner === epoch) {
        supplementStatus.delete(key);
        if (supplementStatus.size >= 64) supplementStatus.delete(supplementStatus.keys().next().value);
        supplementStatus.set(key, { state: snapshot.state, complete: snapshot.complete });
      }
      return snapshot;
    }, { maxAge, force, accept: value => value?.complete || ((usable(value) || value?.state === 'partial')
      && (key !== ASSIGNMENT_CACHE || !cache.get(key)?.value.complete || cache.get(key)?.value.term !== value.term)) });
  }

  function assignmentScope(snapshot = cache.get('timetable')?.value) {
    return termCodeFromLabel(snapshot?.semesterName);
  }

  const assignmentsSource = bb && { key: ASSIGNMENT_CACHE, maxAge: ASSIGNMENT_AGE, async load(force) {
    const current = cache.get('timetable');
    const term = assignmentScope(current?.value);
    if (!force && term && now() - current.at < AGES.timetable) return bb.agenda({ term });
    const snapshot = await timetable(force || !term).catch(() => undefined);
    return bb.agenda({ term: assignmentScope(snapshot) });
  } };
  const hsSource = hsLibrary && { key: 'library-hs', load: () => hsLibrary.agenda({}), maxAge: RESERVATION_AGE };
  const westSource = window => ({ key: window.key, load: () => libraryBooking.agenda(window), maxAge: RESERVATION_AGE });

  function refreshAfterWrite(key, load, after) {
    const owner = epoch;
    const pending = cache.syncing(key) && load(false);
    const refresh = () => owner === epoch && !closed && load(true);
    const task = pending ? pending.then(refresh, refresh) : refresh();
    void Promise.resolve(task).then(() => {
      if (owner === epoch && !closed) after?.();
    }).catch(() => {});
  }

  function refreshReservations(campus, date) {
    const source = campus === 'hs' ? hsSource : westSource(westWeeks(date, date).next().value);
    refreshAfterWrite(source.key, force => refreshSupplement(source, force));
  }

  function restoreSession() {
    if (restoring) return restoring;
    const owner = epoch;
    // A timetable promise can settle before sign-in does. Check the live
    // session independently and leave the timetable timestamp alone.
    const task = Promise.resolve().then(async () => {
      if (owner !== epoch || closed) return false;
      const status = school.status().state;
      const live = typeof school.isLive === 'function' ? school.isLive() : status === 'connected';
      if (status !== 'pending' && (status !== 'connected' || !live)) await school.summary();
      return school.status().state === 'connected';
    }).catch(() => false).then(connected => {
      if (owner !== epoch || closed) return false;
      recoveryFailedAt = connected ? -Infinity : now();
      return connected;
    }).finally(() => { if (restoring === task) restoring = undefined; });
    restoring = task;
    return task;
  }

  function refreshDue() {
    if (cache.due('timetable', AGES.timetable)) timetable(false).catch(() => {});
    if (cache.due('exams', AGES.exams)) void refreshExams(false);
    if (cache.due('enrolled', AGES.enrolled)) refreshYouth(false).catch(() => {});
  }

  async function timetableFor(data) {
    const owner = epoch;
    const cached = school.ownsCachedData() && cache.get('timetable')?.value;
    if (cached && school.status().state === 'connected' && cache.due('timetable', AGES.timetable)) timetable(false).catch(() => {});
    const snapshot = cached || await timetable(false);
    return school.sliceAgenda(owner === epoch && snapshot ? snapshot : EMPTY, data);
  }

  async function agenda(data) {
    const from = data.from, through = data.through;
    const owner = epoch;
    const owned = school.ownsCachedData();
    let rows = AGENDA_KEYS.map(key => owned ? cache.get(key)?.value : undefined);
    const hit = rows.some(Boolean);
    const status = school.status().state;
    if (status === 'connected' && lastSchoolState !== 'connected') cache.clearFailures();
    lastSchoolState = status;
    const force = data.refresh === true;
    let syncing = false;
    const reservationSources = [...(hsSource ? [hsSource] : []),
      ...(libraryBooking ? Array.from(westWeeks(from, through), westSource) : [])];
    const supplements = assignmentsSource ? [assignmentsSource, ...reservationSources] : reservationSources;
    const reads = [];
    function syncSupplements() {
      for (const source of supplements) {
        if (force) reads.push(refreshSupplement(source, true));
        else if (source === assignmentsSource && assignmentScope() && cache.get(source.key)?.value?.term
          && cache.get(source.key)?.value.term !== assignmentScope()) void refreshSupplement(source, true);
        else if (cache.due(source.key, source.maxAge)) void refreshSupplement(source, false);
      }
    }
    if (!closed && status !== 'pending' && (force || !hit)) {
      if (status === 'connected' || (force && owned) || (await school.credentialStatus()).enabled) {
        if (owner === epoch) {
          const liveReady = typeof school.isLive === 'function' ? school.isLive() : status === 'connected';
          if (status !== 'connected' || (!hit && !liveReady)) {
            const schoolData = await timetable(force);
            if (owner === epoch && (schoolData?.state === 'ok' || school.status().state === 'connected')) {
              syncSupplements();
              rows = [schoolData, ...await Promise.all([refreshExams(force), refreshYouth(force)])];
            } else rows = [schoolData];
          } else {
            syncSupplements();
            rows = await Promise.all([timetable(force), refreshExams(force), refreshYouth(force)]);
          }
          if (owner === epoch && owned) rows = AGENDA_KEYS.map((key, i) => {
            const previous = cache.get(key)?.value;
            const accept = key === 'enrolled' ? usableEnrollment(rows[i], previous) : usable(rows[i]);
            return accept ? rows[i] : previous ?? rows[i];
          });
        }
      }
    } else if (!closed && hit) {
      const refreshAll = () => {
        refreshDue();
        syncSupplements();
      };
      const dueSome = AGENDA_KEYS.some(key => cache.due(key, AGES[key]))
        || supplements.some(({ key, maxAge }) => cache.due(key, maxAge));
      const liveReady = typeof school.isLive === 'function' ? school.isLive() : status === 'connected';
      const resumeOwned = status === 'connected' && owned && !liveReady && dueSome;
      if (status === 'connected' && !resumeOwned) refreshAll();
      else if (status !== 'pending' && (resumeOwned || restoring
        || (now() - recoveryFailedAt >= RECOVERY_RETRY_MS && dueSome))) {
        void restoreSession().then(connected => {
          if (connected && owner === epoch && !closed && school.status().state === 'connected') {
            if (lastSchoolState !== 'connected') cache.clearFailures();
            lastSchoolState = 'connected';
            refreshAll();
          }
        });
      }
      syncing = Boolean(restoring) || AGENDA_KEYS.some(key => cache.syncing(key));
    }

    if (force) await Promise.all(reads);
    const current = owner === epoch && !closed;
    if (!current) rows = [];
    syncing ||= current && (Boolean(restoring) || supplements.some(source => cache.syncing(source.key)));
    const visible = current && school.ownsCachedData();
    function supplemental(source) {
      if (!visible || !source) return EMPTY;
      const cached = cache.get(source.key)?.value ?? EMPTY;
      const last = supplementStatus.get(source.key);
      return last ? { ...cached, ...last } : cached;
    }
    const [schoolData, exam = EMPTY, enrolled = EMPTY] = rows;
    const course = schoolData && school.sliceAgenda(schoolData, { from, through });
    const examRows = exam.entries.filter(entry => inRange(entry, from, through));
    const youthRows = enrolled.entries.filter(entry => inRange(entry, from, through));
    const cachedAssignments = supplemental(assignmentsSource);
    const currentTerm = assignmentScope(schoolData);
    const assignments = currentTerm && cachedAssignments.term !== currentTerm ? EMPTY : cachedAssignments;
    const assignmentItems = Array.isArray(assignments.items) ? assignments.items : [];
    const assignmentRows = assignmentBoard(assignmentItems, visible ? todos.list() : [],
      currentTerm ?? assignments.term, visible ? verifiedAssignments : new Set());
    const bookings = reservationSources.map(supplemental);
    const reservationRows = bookings.flatMap(snapshot => snapshot.entries.filter(entry => inRange(entry, from, through)));
    return {
      school: { state: course?.state ?? school.status().state, complete: course?.complete ?? false },
      exams: { state: usable(exam) ? examRows.length ? 'ok' : 'empty' : exam.state, complete: exam.complete },
      youth: { state: enrolled.state, complete: enrolled.complete, verifiedCount: youthRows.length },
      assignments: {
        state: assignmentState(assignments, assignmentItems),
        complete: assignments.complete === true,
        term: assignments.term ?? null,
        open: assignmentRows.open,
        completed: assignmentRows.completed
      },
      reservations: { count: reservationRows.length, complete: bookings.every(snapshot => snapshot.complete) },
      schoolEntries: [...(course?.entries ?? []), ...examRows, ...youthRows, ...reservationRows],
      stale: current && !force && (hit || syncing),
      syncing: current && syncing,
      cachedAt: school.ownsCachedData() ? cache.get('timetable')?.at ?? null : null
    };
  }

  async function selectedCourses() {
    if (closed || !school.ownsCachedData()) return null;
    const owner = epoch;
    const cached = cache.get('timetable');
    const result = cached?.value.selectedCourses && now() - cached.at < AGES.timetable
      ? cached.value : await timetable(true);
    return owner === epoch && !closed
      ? result?.selectedCourses ?? cached?.value?.selectedCourses ?? null
      : null;
  }

  function courseTitles() {
    const snapshot = school.ownsCachedData() ? cache.get('timetable')?.value : undefined;
    if (snapshot !== titledSnapshot) {
      titledSnapshot = snapshot;
      titles = snapshot ? [...new Set(snapshot.entries.map(row => row.title).filter(Boolean))].slice(0, 40) : [];
    }
    return titles;
  }

  function feed() {
    const cached = school.ownsCachedData() && cache.get('enrolling')?.value;
    return cached ? normalizedFeed(cached) : NO_FEED;
  }

  function refreshFeed(force) {
    if (closed || school.status().state !== 'connected') return;
    // Opening the feed first must still refresh the recommendation source.
    if (onYouthRegistrations) void refreshYouth(force).catch(() => {});
    return cache.refresh('enrolling', async () => {
      const res = await youth.enrollingFeed();
      if (!usable(res)) return undefined;
      const previous = cache.get('enrolling')?.value;
      const previousItems = new Map((previous?.extraItems ?? []).map(item => [item.youthItemId, item]));
      const items = new Map();
      for (const act of res.items) {
        const item = toFeed(act);
        if (act.countUnverified) {
          const prior = previousItems.get(act.id)?.enrollment;
          if (prior && Number.isSafeInteger(prior.enrolledCount)
            && (prior.enrolledCount > 0 || Number.isFinite(prior.verifiedAt))
            && (prior.unit ? prior.unit === item.enrollment.unit : item.enrollment.unit === 'person')) {
            item.enrollment = {
              ...prior,
              carried: true,
              note: '本次刷新未取得该活动的新计数，沿用上次成功读取的数字。'
            };
          }
        }
        items.set(act.id, item);
      }
      return { extraItems: [...items.values()], extraSources: [{
        id: 'youth-enrolling', label: '青春科大 · 报名中二课', category: 'activity', fetchedAt: now(), error: null
      }] };
    }, { maxAge: 5 * 60_000, force, accept: Boolean });
  }

  function mutateAssignment(data) {
    if (!school.ownsCachedData()) throw new BbTodoError('请先连接学校账号再管理 Blackboard 作业。');
    if (!data || typeof data !== 'object' || typeof data.id !== 'string' || !BB_ID.test(data.id)) {
      throw new BbTodoError('Blackboard 作业 ID 无效');
    }
    if (data.action !== 'complete' && data.action !== 'uncomplete') throw new BbTodoError('操作须为 complete 或 uncomplete');
    const snapshot = cache.get(ASSIGNMENT_CACHE)?.value;
    const item = (Array.isArray(snapshot?.items) ? snapshot.items : []).find((row) => row?.id === data.id);
    if (item?.submitted === true || verifiedAssignments.has(data.id)) {
      throw new BbTodoError('该作业已确认在 Blackboard 提交，不能撤销提交记录');
    }
    if (data.action === 'uncomplete') return todos.uncomplete(data.id);
    if (!item) throw new BbTodoError('该 Blackboard 作业不在当前同步结果中，请刷新后再试');
    return todos.complete({ ...item, term: snapshot.term });
  }

  function markAssignmentSubmitted(courseId, contentId, submittedAtText) {
    if (!school.ownsCachedData()) return { status: 'ignored' };
    const id = `bb_${courseId}:${contentId}`;
    if (!BB_ID.test(id)) throw new BbTodoError('Blackboard 作业 ID 无效');
    const alreadyVerified = verifiedAssignments.has(id);
    verifiedAssignments.add(id);
    const submittedAt = typeof submittedAtText === 'string' && submittedAtText.trim().slice(0, 200);
    const submittedAtMs = submittedAt ? submittedEpoch(submittedAt) : null;
    const completeCached = () => {
      const snapshot = cache.get(ASSIGNMENT_CACHE)?.value;
      const item = (Array.isArray(snapshot?.items) ? snapshot.items : []).find((row) => row?.id === id);
      if (!item || item.submitted === true) return;
      try { todos.complete({ ...item, term: snapshot.term,
        ...(submittedAt ? { submittedAt, submittedAtMs } : {}) }, { verified: true }); }
      catch (error) { if (!(error instanceof BbTodoError)) throw error; }
    };
    // The verified receipt makes the dashboard item done in this session even
    // while the cached snapshot still says "not submitted". A local record
    // keeps it crossed out across restarts until the official state catches up.
    completeCached();
    if (!alreadyVerified) {
      refreshAfterWrite(ASSIGNMENT_CACHE, (force) => refreshSupplement(assignmentsSource, force), completeCached);
    }
    return { status: 'completed', id };
  }

  return { cache, exams, agenda, timetableFor, selectedCourses, courseTitles, feed, refreshFeed, refreshReservations,
    mutateAssignment, markAssignmentSubmitted,
    refreshEnrollment: () => refreshAfterWrite('enrolled', refreshYouth),
    invalidate() {
      epoch++;
      restoring = undefined;
      recoveryFailedAt = -Infinity;
      lastSchoolState = 'signed_out';
      titledSnapshot = undefined;
      supplementStatus.clear();
      verifiedAssignments.clear();
      titles = [];
      todos.clear();
      cache.clear();
    },
    close() {
      closed = true;
      epoch++;
      verifiedAssignments.clear();
      cache.cancelPending();
    }
  };
}
