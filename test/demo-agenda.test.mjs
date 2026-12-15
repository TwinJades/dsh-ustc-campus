import assert from 'node:assert/strict';
import { isExpiredYouthWork } from '../src/campus-contract.mjs';

test('only pending youth works expire at a known deadline or a confirmed closed end', () => {
  const now = Date.parse('2026-12-15T12:00:00+08:00');
  const work = { youthWork: true, start: now - 60_000, deadlineLabel: '活动结束' };
  for (const minutes of [-1, 0, 1]) {
    const workCutoff = now + minutes * 60_000;
    assert.equal(isExpiredYouthWork({ ...work, workCutoff, submissionOpen: true }, now), minutes <= 0);
    assert.equal(isExpiredYouthWork({ ...work, workCutoff, done: true }, now), false);
    assert.equal(isExpiredYouthWork({ ...work, start: workCutoff, deadlineLabel: '作品截止' }, now), minutes <= 0);
  }
  for (const submissionOpen of [false, true, null, undefined]) {
    assert.equal(isExpiredYouthWork({ ...work, workCutoff: null, submissionOpen }, now), submissionOpen === false);
  }
  for (const kind of ['assignment', 'task', 'event']) {
    assert.equal(isExpiredYouthWork({ kind, start: now - 1, workCutoff: now }, now), false);
  }
});
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { apply } from '../src/host.mjs';
import { parseCalendar } from '../src/calendar.mjs';
import { layoutWeek } from '../src/week-layout.mjs';
import { createSnapshotCache } from '../src/snapshot-cache.mjs';

const ics = readFileSync(new URL('./fixtures/demo.ics', import.meta.url), 'utf8');
const current = { from: '2026-11-30', through: '2026-12-06' };
const next = { from: '2026-12-07', through: '2026-12-13' };

function host(root) {
  let route, close, campus;
  apply({ profileContext: { dir: root }, effect(callback) { close = callback(); },
    provide(name, value) { if (name === 'ustcCampus') campus = value; },
    inject(_name, callback) { callback({ connection: { fetch: { register(r) { route = r; } } } }); } }, { feedbackRun: async () => ({ code: 'ENOENT' }) });
  return { campus, close, async post(op, data, status = 200) {
    const response = await route.fetch(new Request('http://localhost/api/ustc-campus', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ op, data })
    }));
    const body = await response.json();
    assert.equal(response.status, status, body.error);
    return body.value;
  } };
}

test('signed-out demo repeats across weeks, draws real DDL markers and leaves local items intact on removal', async t => {
  const root = mkdtempSync(join(tmpdir(), 'campus-demo-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const first = host(root);
  assert.deepEqual((await first.post('agenda', current)).entries, []);
  await first.post('import', { kind: 'course', source: 'My imported calendar', text: ics });
  await first.post('item-mutate', { action: 'create', kind: 'task', title: 'My local task' });
  await first.post('demo-agenda', { enabled: true });
  const today = await first.post('agenda', current);
  assert.equal(today.demoActive, true);
  assert.equal(today.imported.length, 1);
  assert.equal(today.entries.filter(item => item.demo).length, 6);
  assert.ok(today.entries.some(item => item.source === 'My imported calendar'));
  assert.deepEqual(today.unscheduled.map(item => item.title), ['My local task']);
  const layout = layoutWeek(Date.parse(current.from), today.entries);
  assert.equal(layout.days[0].timed[0].members.length, 2);
  assert.ok(layout.days[3].timed.some(block => block.item.demo && block.point === 17 * 60 + 30));
  assert.ok(first.campus.agenda({ ...current, includeDemo: true }).entries.some(item => item.demo));
  assert.ok(!first.campus.agenda(current).entries.some(item => item.demo));
  await first.close();

  const reopened = host(root);
  t.after(reopened.close);
  const shifted = await reopened.post('agenda', next);
  assert.equal(shifted.demoActive, true);
  assert.deepEqual(shifted.entries.filter(item => item.demo && item.kind === 'task').map(item => item.date), ['2026-12-10', '2026-12-12']);
  await reopened.post('demo-agenda', { enabled: false });
  const removed = await reopened.post('agenda', current);
  assert.ok(!removed.entries.some(item => item.demo));
  assert.deepEqual(removed.unscheduled.map(item => item.title), ['My local task']);
  assert.ok(removed.entries.some(item => item.source === 'My imported calendar'));
});

test('removing an imported legacy demo survives reopening and preserves regular imports', async t => {
  const root = mkdtempSync(join(tmpdir(), 'campus-demo-legacy-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'ustc-campus');
  mkdirSync(dir);
  const scheduleFile = join(dir, 'schedule.json');
  const importedAt = Date.parse('2026-12-04T12:00:00+08:00');
  const calendar = JSON.parse(JSON.stringify(parseCalendar(ics)));
  const personal = { 'personal:course:My ICS': { label: 'My ICS', kind: 'course', demo: false, calendar, importedAt } };
  writeFileSync(scheduleFile, JSON.stringify({ ...personal, 'demo:course:旧示例': {
    label: '旧示例', kind: 'course', demo: true, calendar, importedAt
  } }));

  const migrated = host(root);
  try {
    assert.ok((await migrated.post('agenda', current)).entries.some(item => item.demo));
    assert.deepEqual(JSON.parse(readFileSync(scheduleFile, 'utf8')), personal);
  } finally { await migrated.close(); }

  const removing = host(root);
  try {
    assert.equal((await removing.post('agenda', current)).demoActive, true);
    await removing.post('demo-agenda', { enabled: false });
  } finally { await removing.close(); }

  const restarted = host(root);
  t.after(restarted.close);
  const agenda = await restarted.post('agenda', current);
  assert.equal(agenda.demoActive, false);
  assert.deepEqual(agenda.entries.map(item => item.source), ['My ICS']);
  assert.deepEqual(agenda.imported.map(item => item.label), ['My ICS']);
});

test('an explicit disabled marker wins over legacy demo entries still on disk', async t => {
  const root = mkdtempSync(join(tmpdir(), 'campus-demo-disabled-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'ustc-campus');
  mkdirSync(dir);
  const file = join(dir, 'schedule.json');
  writeFileSync(file, JSON.stringify({ 'demo:course:旧示例': { demo: true, importedAt: 1 } }));
  writeFileSync(join(dir, 'demo-agenda.json'), '{"importedAt":null}');
  const restarted = host(root);
  t.after(restarted.close);
  const agenda = await restarted.post('agenda', current);
  assert.equal(agenda.demoActive, false);
  assert.deepEqual(agenda.entries, []);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), {});
});

test('owned profile reads official cached course and BB deadlines, never demo or leaked demo mutations', async t => {
  const root = mkdtempSync(join(tmpdir(), 'campus-demo-owner-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const signedOut = host(root);
  await signedOut.post('demo-agenda', { enabled: true });
  await signedOut.post('item-mutate', { action: 'create', kind: 'task', title: 'My task stays' });
  await signedOut.close();
  const dir = join(root, 'ustc-campus');
  // Simulate the current profile immediately after successful school sign-in.
  mkdirSync(join(dir, 'school-browser'));
  writeFileSync(join(dir, 'school.json'), JSON.stringify({ version: 1, state: 'expired', count: null,
    reason: 'auth', checkedAt: Date.now(), connectedAt: Date.now(), credentialPause: true }));
  const cache = createSnapshotCache(join(dir, 'school-cache.json'));
  const snapshot = { state: 'ok', complete: true, warnings: [] };
  await cache.refresh('timetable', () => ({ ...snapshot, semesterName: '2026年秋季学期', mappedDates: ['2026-12-04'],
    entries: [{ date: '2026-12-04', title: 'Real course' }] }));
  for (const key of ['exams', 'enrolled', 'library-hs', 'library-west:2026-11-30']) {
    await cache.refresh(key, () => ({ ...snapshot, entries: [] }));
  }
  await cache.refresh('assignments-by-term', () => ({ ...snapshot, term: '2026FA', items: [
    { id: 'bb_1:2', title: 'Real deadline', date: '2026-12-04', time: '17:30', dueAt: '2026-12-04T17:30:00+08:00' }
  ] }));
  const owned = host(root);
  t.after(owned.close);
  const result = await owned.post('agenda', { ...current, includeDemo: true });
  assert.equal(result.demoAvailable, false);
  assert.deepEqual(result.entries.map(item => item.title), ['Real course']);
  assert.deepEqual(result.assignments.open.map(item => item.title), ['Real deadline']);
  assert.deepEqual(result.unscheduled.map(item => item.title), ['My task stays']);
  await owned.post('demo-agenda', { enabled: true }, 400);
  assert.deepEqual(owned.campus.agenda({ ...current, includeDemo: true }).entries, []);
});
