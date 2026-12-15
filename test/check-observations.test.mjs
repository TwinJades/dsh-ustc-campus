import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createAccountData } from '../src/account-data.mjs';
import { createExams } from '../src/exams.mjs';
import { createGrades } from '../src/grades.mjs';
import { createSnapshotCache } from '../src/snapshot-cache.mjs';

const WEEK = { from: '2026-12-01', through: '2026-12-07' };
const schedule = {
  state: 'ok', complete: true, semesterName: '2026年秋季学期', warnings: [],
  mappedDates: ['2026-12-01'], entries: [{ date: '2026-12-01', title: 'Test course' }]
};
const emptyAgenda = { state: 'empty', complete: true, entries: [] };

function makeDir(t) {
  const root = mkdtempSync(join(tmpdir(), 'campus-observations-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'ustc-campus');
  mkdirSync(dir);
  return dir;
}

function jsonResponse(url, value, status = 200) {
  return {
    status: () => status,
    url: () => url,
    headers: () => ({ 'content-type': 'application/json; charset=utf-8' }),
    text: async () => JSON.stringify(value),
    dispose: async () => {}
  };
}

function htmlResponse(url, body) {
  return {
    status: () => 200,
    url: () => url,
    headers: () => ({ 'content-type': 'text/html; charset=utf-8' }),
    text: async () => body,
    dispose: async () => {}
  };
}

function redirectResponse(url, location) {
  return {
    status: () => 302,
    url: () => url,
    headers: () => ({ location }),
    text: async () => '',
    dispose: async () => {}
  };
}

function contextFor(handler) {
  return {
    request: {
      async get(url, options) {
        return handler(new URL(url), options);
      }
    }
  };
}

const gradeSemesters = [{ id: 202601, nameZh: '2026 春' }];
const gradeTypes = [{ id: 1, nameZh: '主修' }];
const gradeList = { overview: { passedCredits: 1 }, semesters: [{ id: 202601, scores: [] }] };

function gradeHandler(overrides = {}) {
  return (url) => {
    if (url.pathname === '/for-std/grade/sheet/getSemesters') return overrides.semesters?.(url) ?? jsonResponse(url.href, gradeSemesters);
    if (url.pathname === '/for-std/grade/sheet/getGradeSheetTypes') return overrides.types?.(url) ?? jsonResponse(url.href, gradeTypes);
    if (url.pathname === '/for-std/grade/sheet/getGradeList') return overrides.list?.(url) ?? jsonResponse(url.href, gradeList);
    return jsonResponse(url.href, {}, 404);
  };
}

const examTable = '<table id="exams"><tr><th>课堂号</th><th>考试类型</th><th>课程名称</th><th>日期时间</th><th>考场</th></tr></table>';
const examStudentPath = '/for-std/course-table/semester/202601/print-data/123456';
const examInfoPath = '/for-std/exam-arrange/info/123456';

function examHandler(overrides = {}) {
  return (url) => {
    if (url.pathname === '/for-std/course-table') return overrides.courseTable?.(url) ?? redirectResponse(url.href, examStudentPath);
    if (url.pathname === examStudentPath) return htmlResponse(url.href, '<html>course table</html>');
    if (url.pathname === examInfoPath) return overrides.info?.(url) ?? htmlResponse(url.href, examTable);
    return { ...htmlResponse(url.href, ''), status: () => 404 };
  };
}

function runRange(handler) {
  const calls = [];
  const context = contextFor((url, options) => {
    calls.push({ url: new URL(url), options });
    return handler(new URL(url), options);
  });
  return { calls, context };
}

test('grade observations report only real fetches and ignore cached or stale reads', async () => {
  const { context } = runRange(gradeHandler());
  const observed = [];
  let epoch = 0;
  const grades = createGrades({
    withSchoolContext: callback => callback(context),
    cache: createSnapshotCache(),
    observeCheck: (check, outcome) => observed.push([check, outcome]),
    currentEpoch: () => epoch
  });

  await grades.read({ semesterId: 202601 });
  assert.deepEqual(observed, [['grades', 'pass']]);

  await grades.read({ semesterId: 202601 });
  assert.deepEqual(observed, [['grades', 'pass']], 'a cache hit must not report a fresh source check');

  const failure = createGrades({
    withSchoolContext: callback => callback(contextFor(url => jsonResponse(url.href, {}, 503))),
    observeCheck: (check, outcome) => observed.push([check, outcome])
  });
  await assert.rejects(failure.terms(), { code: 'upstream_error' });
  assert.deepEqual(observed.at(-1), ['grades', 'fail']);

  const beforeLate = observed.length;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let started;
  const startedPromise = new Promise(resolve => { started = resolve; });
  const late = createGrades({
    withSchoolContext: callback => callback(contextFor((url) => {
      started();
      return gate.then(() => gradeHandler()(url));
    })),
    observeCheck: (check, outcome) => observed.push([check, outcome]),
    currentEpoch: () => epoch
  });
  const pending = late.terms();
  await startedPromise;
  epoch++;
  release();
  await pending;
  assert.equal(observed.length, beforeLate, 'a late success must not emit an observation');
});

test('grade and exam observations ignore auth/pending session states and never break reads', async () => {
  const observed = [];
  const grades = createGrades({
    withSchoolContext: callback => callback(contextFor(gradeHandler())),
    observeCheck: () => { throw new Error('observer failure'); }
  });
  const terms = await grades.terms();
  assert.equal(terms.semesters.length, 1);

  const unauthorized = createGrades({
    withSchoolContext: () => {
      const error = new Error('expired');
      error.code = 'SCHOOL_NOT_CONNECTED';
      throw error;
    },
    observeCheck: (...entry) => observed.push(entry)
  });
  await assert.rejects(unauthorized.terms(), { code: 'not_connected' });
  assert.deepEqual(observed, []);

  const pending = createExams({
    withSchoolContext: () => {
      const error = new Error('waiting');
      error.code = 'SCHOOL_MFA_REQUIRED';
      throw error;
    },
    observeCheck: (...entry) => observed.push(entry)
  });
  await assert.rejects(pending.read({ from: '2026-11-01', through: '2026-11-30' }), { code: 'SCHOOL_MFA_REQUIRED' });
  assert.deepEqual(observed, []);
});

test('exam observations report real fetches, failures, cache hits and stale epochs', async () => {
  const { context } = runRange(examHandler());
  const observed = [];
  let epoch = 0;
  const cache = createSnapshotCache(null, { now: () => 1000 });
  const exams = createExams({
    withSchoolContext: callback => callback(context),
    cache,
    observeCheck: (check, outcome) => observed.push([check, outcome]),
    currentEpoch: () => epoch
  });
  const range = { from: '2026-11-01', through: '2026-11-30' };
  await exams.read(range);
  assert.deepEqual(observed, [['exams', 'pass']]);
  await exams.read(range);
  assert.deepEqual(observed, [['exams', 'pass']], 'a cached exam snapshot must not report a fresh fetch');

  const failure = createExams({
    withSchoolContext: callback => callback(contextFor(() => ({ ...htmlResponse('https://jw.ustc.edu.cn/', ''), status: () => 503 }))),
    observeCheck: (check, outcome) => observed.push([check, outcome])
  });
  await assert.rejects(failure.read(range), { code: 'upstream_error' });
  assert.deepEqual(observed.at(-1), ['exams', 'fail']);

  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let started;
  const startedPromise = new Promise(resolve => { started = resolve; });
  const late = createExams({
    withSchoolContext: callback => callback(contextFor((url) => {
      started();
      return gate.then(() => examHandler()(url));
    })),
    observeCheck: (check, outcome) => observed.push([check, outcome]),
    currentEpoch: () => epoch
  });
  const beforeLate = observed.length;
  const pending = late.read(range);
  await startedPromise;
  epoch++;
  release();
  await pending;
  assert.equal(observed.length, beforeLate, 'a late success must not emit an observation');
});

function accountFixture({ timetable = async () => schedule, youth, bb, hsLibrary, libraryBooking } = {}) {
  return {
    school: {
      ownsCachedData: () => true,
      status: () => ({ state: 'connected' }),
      isLive: () => true,
      credentialStatus: async () => ({ enabled: false }),
      feedAccountKey: () => 'account-1',
      semesterAgenda: timetable,
      sliceAgenda: (snapshot, { from, through }) => ({
        ...snapshot,
        entries: (snapshot.entries ?? []).filter(row => row.date >= from && row.date <= through)
      })
    },
    youth: youth ?? { read: async () => emptyAgenda },
    bb: bb ?? { agenda: async () => ({ state: 'ok', complete: true, term: '2026FA', items: [] }) },
    libraryBooking: libraryBooking ?? { agenda: async () => emptyAgenda },
    hsLibrary: hsLibrary ?? { agenda: async () => emptyAgenda }
  };
}

test('account-data observes timetable, youth and supplement sources only on real refreshes', async (t) => {
  const dir = makeDir(t);
  const observed = [];
  const fixture = accountFixture({
    observeCheck: (check, outcome) => observed.push([check, outcome])
  });
  const personal = createAccountData({
    dir,
    ...fixture,
    createExams: () => ({ snapshot: async () => emptyAgenda }),
    observeCheck: (check, outcome) => observed.push([check, outcome])
  });
  t.after(() => personal.close());

  await personal.agenda({ ...WEEK, refresh: true });
  const checks = new Set(observed.map(([check]) => check));
  for (const check of ['timetable', 'youth', 'assignments', 'west', 'hs']) {
    assert.equal(checks.has(check), true, `expected ${check} observation`);
  }
  assert.equal(observed.every(([, outcome]) => outcome === 'pass'), true);

  const before = observed.length;
  await personal.agenda(WEEK);
  assert.equal(observed.length, before, 'serving cached agenda data must not report fresh source checks');
});

test('account-data treats pending and disconnected results as untested and real failures as fail', async (t) => {
  const dir = makeDir(t);
  const observed = [];
  const fixture = accountFixture({
    timetable: async () => ({ state: 'pending', reason: 'auth' }),
    youth: { read: async () => ({ state: 'failure', complete: false, entries: [] }) },
    bb: { agenda: async () => ({ state: 'not_connected', complete: false, entries: [] }) },
    hsLibrary: { agenda: async () => ({ state: 'not_connected', complete: false, entries: [] }) },
    libraryBooking: { agenda: async () => ({ state: 'failure', reason: 'network', complete: false, entries: [] }) }
  });
  const personal = createAccountData({
    dir,
    ...fixture,
    createExams: () => ({ snapshot: async () => emptyAgenda }),
    observeCheck: (check, outcome) => observed.push([check, outcome])
  });
  t.after(() => personal.close());

  await personal.agenda({ ...WEEK, refresh: true });
  const map = new Map(observed);
  assert.equal(map.has('timetable'), false, 'pending login is not a completed check');
  assert.equal(map.get('youth'), 'fail');
  assert.equal(map.has('assignments'), false, 'disconnected session stays untested');
  assert.equal(map.has('hs'), false, 'disconnected session stays untested');
  assert.equal(map.get('west'), 'fail');
});

test('account-data drops late observations after account invalidation or external epoch changes', async (t) => {
  const dir = makeDir(t);
  const observed = [];
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let started;
  const startedPromise = new Promise(resolve => { started = resolve; });
  const fixture = accountFixture({
    timetable: async () => { started(); await gate; return schedule; }
  });
  let externalEpoch = 0;
  const personal = createAccountData({
    dir,
    ...fixture,
    currentEpoch: () => externalEpoch,
    createExams: () => ({ snapshot: async () => emptyAgenda }),
    observeCheck: (check, outcome) => observed.push([check, outcome])
  });
  t.after(() => personal.close());

  const pending = personal.agenda({ ...WEEK, refresh: true });
  await startedPromise;
  externalEpoch++;
  release();
  await pending;
  assert.equal(observed.some(([check]) => check === 'timetable'), false, 'late timetable success must be discarded');

  const dir2 = makeDir(t);
  const observed2 = [];
  let release2;
  const gate2 = new Promise(resolve => { release2 = resolve; });
  let started2;
  const startedPromise2 = new Promise(resolve => { started2 = resolve; });
  const personal2 = createAccountData({
    dir: dir2,
    school: {
      ...accountFixture().school,
      semesterAgenda: async () => { started2(); await gate2; return schedule; }
    },
    youth: { read: async () => emptyAgenda },
    bb: { agenda: async () => ({ state: 'ok', complete: true, term: '2026FA', items: [] }) },
    libraryBooking: { agenda: async () => emptyAgenda },
    hsLibrary: { agenda: async () => emptyAgenda },
    createExams: () => ({ snapshot: async () => emptyAgenda }),
    observeCheck: (check, outcome) => observed2.push([check, outcome])
  });
  t.after(() => personal2.close());
  const pending2 = personal2.agenda({ ...WEEK, refresh: true });
  await startedPromise2;
  personal2.invalidate();
  release2();
  await pending2;
  assert.equal(observed2.some(([check]) => check === 'timetable'), false, 'invalidated owner must not emit a late success');
});
