import { join } from 'node:path';
import { createSnapshotCache } from './snapshot-cache.mjs';
import { localTime, YOUTH_SERVICE } from './youth.mjs';
import { DAY } from './calendar.mjs';

const HOUR = 60 * 60_000;
const RECOVERY_RETRY_MS = 60_000;
const AGES = { timetable: 6 * HOUR, exams: 2 * HOUR, enrolled: HOUR / 2 };
const AGENDA_KEYS = Object.keys(AGES);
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
    secondClassroom: true, organizer: act.organizer, enrollmentRatio: act.enrollmentRatio,
    remainingSlots: act.remainingSlots, hours: act.hours, registered: act.registered
  };
}

export function createAccountData({ dir, school, youth, bb, libraryBooking, hsLibrary, createExams, now = Date.now }) {
  const cache = createSnapshotCache(join(dir, 'school-cache.json'), { now });
  if (!school.ownsCachedData()) cache.clear();
  const exams = createExams(cache);
  let epoch = 0;
  let closed = false;
  let restoring;
  let recoveryFailedAt = -Infinity;
  let titledSnapshot;
  let titles = [];
  const supplementStatus = new Map();
  let lastSchoolState = school.status().state;

  function timetable(force) {
    return cache.refresh('timetable', school.semesterAgenda, {
      maxAge: AGES.timetable, force, accept: usable, backoff: shouldBackoff
    });
  }

  const refreshExams = force => exams.snapshot({ force }).catch(error => ({ ...EMPTY,
    state: ['not_connected', 'authentication_required'].includes(error?.code) ? 'not_connected' : 'unavailable' }));
  const refreshYouth = force => cache.refresh('enrolled', () => youth.read(), {
    maxAge: AGES.enrolled, force, accept: value => usableEnrollment(value, cache.get('enrolled')?.value), backoff: shouldBackoff
  });
  function refreshSupplement(source, force) {
    const { key, load, maxAge } = source;
    return cache.refresh(key, async () => {
      const owner = epoch;
      let snapshot;
      try { snapshot = await load(); }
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
      && (key !== 'assignments' || !cache.get(key)?.value.complete)) });
  }

  const assignmentsSource = bb && { key: 'assignments', load: bb.agenda, maxAge: ASSIGNMENT_AGE };
  const hsSource = hsLibrary && { key: 'library-hs', load: () => hsLibrary.agenda({}), maxAge: RESERVATION_AGE };
  const westSource = window => ({ key: window.key, load: () => libraryBooking.agenda(window), maxAge: RESERVATION_AGE });

  function refreshAfterWrite(key, load) {
    const owner = epoch;
    const pending = cache.syncing(key) && load(false);
    const refresh = () => owner === epoch && !closed && load(true);
    void (pending ? pending.then(refresh, refresh) : refresh()).catch(() => {});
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
      if (status !== 'connected' && status !== 'pending') await school.summary();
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
      if (status === 'connected') refreshAll();
      else if (status !== 'pending' && (restoring || (now() - recoveryFailedAt >= RECOVERY_RETRY_MS
        && (AGENDA_KEYS.some(key => cache.due(key, AGES[key]))
          || supplements.some(({ key, maxAge }) => cache.due(key, maxAge)))))) {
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
      return last ? { ...last, entries: cached.entries } : cached;
    }
    const [schoolData, exam = EMPTY, enrolled = EMPTY] = rows;
    const course = schoolData && school.sliceAgenda(schoolData, { from, through });
    const examRows = exam.entries.filter(entry => inRange(entry, from, through));
    const youthRows = enrolled.entries.filter(entry => inRange(entry, from, through));
    const assignments = supplemental(assignmentsSource);
    const deadlines = assignments.entries.filter(entry => inRange(entry, from, through));
    const bookings = reservationSources.map(supplemental);
    const reservationRows = bookings.flatMap(snapshot => snapshot.entries.filter(entry => inRange(entry, from, through)));
    return {
      school: { state: course?.state ?? school.status().state, complete: course?.complete ?? false },
      exams: { state: usable(exam) ? examRows.length ? 'ok' : 'empty' : exam.state, complete: exam.complete },
      youth: { state: enrolled.state, complete: enrolled.complete, verifiedCount: youthRows.length },
      assignments: { state: deadlines.length ? 'ok' : usable(assignments) ? assignments.complete ? 'empty' : 'partial' : assignments.state,
        complete: assignments.complete },
      reservations: { count: reservationRows.length, complete: bookings.every(snapshot => snapshot.complete) },
      schoolEntries: [...(course?.entries ?? []), ...examRows, ...youthRows, ...deadlines, ...reservationRows],
      stale: current && !force && (hit || syncing),
      syncing: current && syncing,
      cachedAt: school.ownsCachedData() ? cache.get('timetable')?.at ?? null : null
    };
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
    return (school.ownsCachedData() && cache.get('enrolling')?.value) || NO_FEED;
  }

  function refreshFeed(force) {
    if (closed || school.status().state !== 'connected') return;
    return cache.refresh('enrolling', async () => {
      const res = await youth.enrollingFeed();
      if (!usable(res)) return undefined;
      const items = new Map();
      for (const act of res.items) items.set(act.id, toFeed(act));
      return { extraItems: [...items.values()], extraSources: [{
        id: 'youth-enrolling', label: '青春科大 · 报名中二课', category: 'activity', fetchedAt: now(), error: null
      }] };
    }, { maxAge: 5 * 60_000, force, accept: Boolean });
  }

  return { cache, exams, agenda, timetableFor, courseTitles, feed, refreshFeed, refreshReservations,
    refreshEnrollment: () => refreshAfterWrite('enrolled', refreshYouth),
    invalidate() {
      epoch++;
      restoring = undefined;
      recoveryFailedAt = -Infinity;
      lastSchoolState = 'signed_out';
      titledSnapshot = undefined;
      supplementStatus.clear();
      titles = [];
      cache.clear();
    },
    close() {
      closed = true;
      epoch++;
      cache.cancelPending();
    }
  };
}
