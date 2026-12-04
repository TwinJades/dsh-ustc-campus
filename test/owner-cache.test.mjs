import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as settle } from 'node:timers/promises';
import test from 'node:test';
import { apply } from '../src/host.mjs';
import { createAccountData } from '../src/account-data.mjs';
import { createSnapshotCache } from '../src/snapshot-cache.mjs';
import { createSchool, SCHOOL_STATUS_FILE } from '../src/school.mjs';

const first = '2026-12-04';
const next = '2026-12-11';
const week = date => ({ from: date, through: date });
const schedule = { state: 'ok', complete: true, warnings: [], mappedDates: [first, next],
  entries: [{ date: first, title: 'First course' }, { date: next, title: 'Next course' }] };
const empty = { state: 'empty', complete: true, entries: [] };

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'campus-cache-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'ustc-campus');
  mkdirSync(dir);
  writeFileSync(join(dir, SCHOOL_STATUS_FILE), JSON.stringify({ version: 1, state: 'connected', count: 2,
    checkedAt: Date.now(), connectedAt: Date.now(), scheduleAvailable: true }));
  return { root, dir, file: join(dir, 'school-cache.json') };
}

function host(root) {
  let route, close;
  const services = {};
  apply({ profileContext: { dir: root }, provide(name, value) { services[name] = value; },
    effect(callback) { close = callback(); },
    inject(_name, callback) { callback({ connection: { fetch: { register(value) { route = value; } } } }); } });
  return { close, services, async post(op, data) {
    const response = await route.fetch(new Request('http://localhost/api/ustc-campus', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ op, data })
    }));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    return (await response.json()).value;
  } };
}

test('owner restart slices all three snapshots and logout removes signed-in feed and disk data', async t => {
  const { root, file } = setup(t);
  const cache = createSnapshotCache(file);
  await cache.refresh('timetable', () => schedule);
  await cache.refresh('exams', () => ({ ...empty, state: 'ok', entries: [{ date: next, title: 'Exam', kind: 'exam' }] }));
  await cache.refresh('enrolled', () => ({ ...empty, state: 'ok', entries: [{ date: next, title: 'Enrolled activity', kind: 'event' }] }));
  const extraItems = Array.from({ length: 21 }, (_, i) => ({ id: `youth-enrolling:${i}`, source: 'youth-enrolling',
    intent: 'activity', title: `Public activity ${i}`, registered: true }));
  await cache.refresh('enrolling', () => ({ extraItems, extraSources: [{ id: 'youth-enrolling', fetchedAt: Date.now() }] }));
  await cache.refresh('grade-terms', () => ({ semesters: [{ id: 10, name: 'Previous account' }] }));
  writeFileSync(`${file}.tmp`, 'interrupted write');
  const { post, close } = host(root);
  t.after(close);
  const out = await post('agenda', week(next));
  assert.deepEqual(out.entries.map(row => row.title), ['Next course', 'Exam', 'Enrolled activity']);
  assert.equal(out.stale, true);
  assert.equal(out.syncing, false);
  assert.ok(Number.isFinite(out.cachedAt));
  assert.equal(out.youth.verifiedCount, 1);
  const feed = await post('feed', { source: 'youth-enrolling', page: 99, pageSize: 20 });
  assert.deepEqual([feed.total, feed.page, feed.totalPages, feed.hasMore, feed.items.length], [21, 2, 2, false, 1]);
  assert.equal(feed.items[0].registered, true);
  assert.equal((await post('grade-terms', {})).semesters[0].id, 10);
  assert.equal((await post('school-logout', {})).state, 'signed_out');
  assert.equal(existsSync(file), false);
  assert.equal(existsSync(`${file}.tmp`), false);
  assert.equal((await post('feed', { source: 'youth-enrolling', page: 1 })).total, 0);
  assert.deepEqual((await post('agenda', week(next))).entries, []);
});

test('stale slices return during coalesced network reads; manual refresh joins; logout fences all completions', { timeout: 4000 }, async t => {
  const { dir, file } = setup(t);
  let now = Date.now();
  const seed = createSnapshotCache(file, { now: () => now });
  await seed.refresh('timetable', () => schedule);
  await seed.refresh('exams', () => empty);
  await seed.refresh('enrolled', () => empty);
  now += 7 * 60 * 60_000;
  // A real school status/logout controller, with network fixture operations.
  mkdirSync(join(dir, 'school-browser'));
  const school = createSchool({ dir, invalidateAccountData: () => personal.invalidate(), launcher: async () => ({
    close() {}, clearCookies() {}
  }) });
  t.after(() => school.close());
  const gate = Promise.withResolvers();
  const started = [];
  const load = key => { started.push(key); return gate.promise.then(() => key === 'timetable' ? schedule : empty); };
  const personal = createAccountData({ dir, now: () => now,
    school: { ...school, semesterAgenda: () => load('timetable') }, youth: { read: () => load('enrolled') },
    createExams: cache => ({ snapshot: options => cache.refresh('exams', () => load('exams'), options) }) });
  try {
    const old = await personal.agenda(week(first));
    const other = await personal.agenda(week(next));
    assert.equal(old.syncing, true);
    assert.deepEqual(other.schoolEntries.map(row => row.title), ['Next course']);
    assert.deepEqual(started, ['timetable', 'exams', 'enrolled']);
    let resolved = false;
    const manual = personal.agenda({ ...week(next), refresh: true }).then(result => { resolved = true; return result; });
    await Promise.resolve();
    assert.equal(resolved, false);
    await school.logout();
    assert.equal(existsSync(file), false);
    gate.resolve();
    assert.deepEqual((await manual).schoolEntries, []);
    assert.equal(existsSync(file), false);
  } finally { gate.resolve(); }
});

test('fresh timetable does not block recovery of stale exams and activities while its old refresh is pending', async t => {
  const { dir } = setup(t);
  let now = Date.now();
  let status = 'expired';
  let attempts = 0, examReads = 0, youthReads = 0;
  const oldTimetable = Promise.withResolvers();
  const enrolled = { ...empty, state: 'ok', entries: [{ date: next, title: 'Newly synced activity' }] };
  const school = { ...createSchool({ dir }), status: () => ({ state: status }),
    async summary() {
      if (++attempts === 1) throw new Error('transient upstream failure');
      status = 'connected';
    },
    semesterAgenda: () => oldTimetable.promise };
  const personal = createAccountData({ dir, now: () => now, school,
    youth: { read() { youthReads++; return enrolled; } },
    createExams: cache => ({ snapshot: options => cache.refresh('exams', () => { examReads++; return empty; }, options) }) });
  t.after(async () => { personal.close(); oldTimetable.resolve(); await school.close(); });
  await personal.cache.refresh('exams', () => empty);
  await personal.cache.refresh('enrolled', () => empty);
  now += 3 * 60 * 60_000;
  const timetableAt = now;
  await personal.cache.refresh('timetable', () => schedule);
  const pending = personal.cache.refresh('timetable', school.semesterAgenda, { force: true, accept: value => value?.state === 'ok' });

  const firstRead = await personal.agenda(week(next));
  assert.deepEqual(firstRead.schoolEntries.map(row => row.title), ['Next course']);
  assert.equal(firstRead.syncing, true);
  await settle();
  assert.deepEqual([attempts, examReads, youthReads], [1, 0, 0]);
  await personal.agenda(week(next));
  await settle();
  assert.equal(attempts, 1, 'a failed recovery must cool down before retrying');

  now += 60_000;
  const retry = await personal.agenda(week(next));
  assert.equal(retry.syncing, true);
  assert.equal(retry.youth.verifiedCount, 0, 'the query does not wait for recovery');
  await settle();
  assert.deepEqual([attempts, examReads, youthReads], [2, 1, 1]);
  const result = await personal.agenda(week(next));
  assert.deepEqual(result.schoolEntries.map(row => row.title), ['Next course', 'Newly synced activity']);
  assert.equal(result.cachedAt, timetableAt);
  assert.equal(personal.cache.syncing('timetable'), true, 'secondary feeds recovered independently');
  oldTimetable.resolve({ state: 'expired' });
  await pending;
  assert.equal((await personal.agenda(week(next))).syncing, false);
});

test('invalidating the owner during session recovery blocks follow-on reads and disk writes', async t => {
  const { dir, file } = setup(t);
  let now = Date.now();
  let status = 'expired';
  let reads = 0;
  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  const school = { ...createSchool({ dir }), status: () => ({ state: status }),
    async summary() { started.resolve(); await gate.promise; status = 'connected'; },
    semesterAgenda() { reads++; return schedule; } };
  const personal = createAccountData({ dir, now: () => now, school,
    youth: { read() { reads++; return empty; } },
    createExams: cache => ({ snapshot: options => cache.refresh('exams', () => { reads++; return empty; }, options) }) });
  t.after(async () => { personal.close(); gate.resolve(); await school.close(); });
  await personal.cache.refresh('timetable', () => schedule);
  await personal.cache.refresh('enrolled', () => empty);
  now += 31 * 60_000;
  assert.equal((await personal.agenda(week(next))).syncing, true);
  await started.promise;
  personal.invalidate();
  gate.resolve();
  await settle();
  assert.equal(reads, 0);
  assert.equal(existsSync(file), false);
});

test('a feed HTTP query does not call fetch even with an empty feed cache', async t => {
  const { root } = setup(t);
  let fetchCalls = 0;
  t.mock.method(globalThis, 'fetch', async () => { fetchCalls++; throw new Error('no network for feed'); });
  const { post, close } = host(root);
  t.after(close);
  const out = await post('feed', { page: 99, pageSize: 500 });
  assert.deepEqual([out.total, out.page, out.pageSize, out.totalPages, out.hasMore], [0, 1, 100, 0, false]);
  assert.equal(fetchCalls, 0);
});

test('transient pending or expired agenda responses do not poison the 60s failure cache after reconnect', async t => {
  const { dir, file } = setup(t);
  let now = Date.now();
  let status = 'expired';
  let calls = 0;
  const school = {
    ...createSchool({ dir }),
    status: () => ({ state: status }),
    isLive: () => status === 'connected',
    ownsCachedData: () => true,
    credentialStatus: async () => ({ saved: true, available: true, enabled: true, requiresLogout: false }),
    semesterAgenda: () => {
      calls++;
      return status === 'connected' ? { ...schedule, state: 'ok' } : { state: 'pending', reason: 'auto' };
    }
  };
  const personal = createAccountData({
    dir,
    now: () => now,
    school,
    youth: { read: async () => empty },
    createExams: cache => ({ snapshot: options => cache.refresh('exams', async () => empty, options) })
  });
  t.after(async () => { personal.close(); await school.close(); });

  const firstAttempt = await personal.agenda(week(first));
  assert.deepEqual(firstAttempt.schoolEntries, []);
  assert.equal(firstAttempt.school.state, 'pending');
  assert.equal(calls, 1);

  now += 5_000;
  status = 'connected';
  const afterReconnect = await personal.agenda(week(first));
  assert.equal(calls, 2);
  assert.equal(afterReconnect.school.state, 'ok');
  assert.deepEqual(afterReconnect.schoolEntries.map(row => row.title), ['First course']);
  assert.equal(existsSync(file), true);
});
