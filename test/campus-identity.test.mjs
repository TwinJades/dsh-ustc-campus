import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  aggregateCampusZones, normalizeCampusZone, normalizeDegreeLevel, normalizeGradeYear, normalizeIdentityFields,
  normalizePlanSummary, parseStudentInfoPage, youthGapModules
} from '../src/campus-identity.mjs';
import { createAccountData } from '../src/account-data.mjs';
import { createSnapshotCache } from '../src/snapshot-cache.mjs';

const HOUR = 60 * 60_000;
const OWNER_A = 'a'.repeat(64);
const OWNER_B = 'b'.repeat(64);
const EMPTY = { state: 'empty', complete: true, entries: [] };
const EMPTY_FIELDS = { degreeLevel: null, gradeYear: null, colleges: [], major: null, hasMinor: false, campusZones: [], focusStages: [], youthGapModules: [] };
const IDENTITY = { college: '计算机科学与技术学院', major: '计算机科学与技术', gradeYear: 2025, degreeLevel: 'undergrad', hasMinor: false, eamsCampus: 'main' };

// Synthetic stand-in for the student's own record page; no real account data.
const STUDENT_PAGE = `<html><body><table class="info-table">
<tr><th>姓名</th><td>张三</td><th>学号</th><td>SA25100001</td></tr>
<tr><th>院系</th><td>计算机科学与技术学院</td><th>专业</th><td>计算机科学与技术</td></tr>
<tr><th>年级</th><td>2025</td><th>学历层次</th><td>本科</td></tr>
<tr><th>培养类型</th><td>主修</td><th>校区</th><td>东区</td></tr>
</table><p>手机号码：13800000000</p><p>电子邮箱：someone@mail.ustc.edu.cn</p></body></html>`;

let clock = Date.parse('2026-12-08T02:00:00Z');
const shDay = offset => new Date(clock + offset * 86400_000 + 8 * HOUR).toISOString().slice(0, 10);
const shStamp = (offsetDays, hours) => Date.parse(`${shDay(offsetDays)}T${String(hours).padStart(2, '0')}:00:00+08:00`);
const fakeSchool = (state, overrides = {}) => ({
  status: () => ({ state: state.connected ? 'connected' : 'signed_out' }),
  ownsCachedData: () => state.connected,
  feedAccountKey: () => (state.connected ? state.owner : null),
  isLive: () => true,
  credentialStatus: async () => ({ enabled: false }),
  semesterAgenda: async () => EMPTY,
  sliceAgenda: (snapshot, { from, through }) => ({ ...snapshot, entries: snapshot.entries.filter(row => row.date >= from && row.date <= through) }),
  readIdentity: async () => {
    state.reads.push('identity');
    const identity = parseStudentInfoPage(state.identity);
    return identity ? { kind: 'connected', identity } : { kind: 'unavailable', reason: 'incompatible' };
  },
  ...overrides
});
const createExams = cache => ({ snapshot: options => cache.refresh('exams', async () => EMPTY, options) });

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'campus-identity-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'ustc-campus');
  mkdirSync(dir);
  const state = { owner: OWNER_A, connected: true, identity: null, credits: null, plan: null, reads: [] };
  const youth = {
    read: async () => EMPTY,
    readCredits: async args => {
      (state.creditPages ??= []).push(args);
      state.reads.push('youth-credits');
      return typeof state.credits === 'function' ? state.credits() : state.credits ?? { state: 'failure' };
    }
  };
  const personal = createAccountData({ dir, school: fakeSchool(state), youth, createExams, now: () => clock,
    readTrainingPlan: async () => { state.reads.push('training-summary'); return state.plan; } });
  t.after(() => personal.close());
  return { dir, state, personal, file: join(dir, 'school-cache.json') };
}

test('parseStudentInfoPage keeps only the six whitelisted fields and drops every personal detail', () => {
  assert.deepEqual(parseStudentInfoPage(STUDENT_PAGE), IDENTITY);
  const stored = JSON.stringify(parseStudentInfoPage(STUDENT_PAGE));
  for (const secret of ['张三', 'SA25100001', '13800000000', 'someone@mail.ustc.edu.cn']) assert.ok(!stored.includes(secret), secret);
});

test('parseStudentInfoPage reads inline and definition layouts and normalizes the campus', () => {
  assert.deepEqual(parseStudentInfoPage('<ul><li>院系：物理学院</li><li>专业：微电子</li><li>学号：SA25100001</li><li>校区：东区</li></ul>'),
    { ...IDENTITY, college: '物理学院', major: '微电子', gradeYear: null, degreeLevel: null });
  assert.deepEqual(parseStudentInfoPage('<div class="info"><p><span>院系：</span><span>物理学院</span></p><p><b>专业</b><i>物理学</i></p>'
    + '<dl><dt>年级</dt><dd>2024级</dd><dt>学历层次</dt><dd>硕士研究生</dd><dt>校区</dt><dd>高新园区</dd><dt>培养类型</dt><dd>辅修</dd></dl></div>'),
  { ...IDENTITY, college: '物理学院', major: '物理学', gradeYear: 2024, degreeLevel: 'master', hasMinor: true, eamsCampus: 'gaoxin' });
  const eams5 = '<ul class="list-group"><li class="list-group-item text-right"><span class="pull-left"><strong>姓名</strong></span><span>张三</span></li>'
    + '<li class="list-group-item text-right"><span class="pull-left"><strong>学号</strong></span><span>PB25000001</span></li>'
    + '<li class="list-group-item text-right"><span class="pull-left"><strong>院系</strong></span><span>少年班学院</span></li></ul>'
    + '<dl><dt>项目</dt><dd>全日制本科</dd><dt>主修专业</dt><dd>物理学</dd><dt>入学时间</dt><dd>2025-09-01</dd><dt>所在校区</dt><dd>高新园区</dd></dl>';
  assert.deepEqual(parseStudentInfoPage(eams5),
    { college: '少年班学院', major: '物理学', gradeYear: 2025, degreeLevel: 'undergrad', hasMinor: false, eamsCampus: 'gaoxin' });
});

test('parseStudentInfoPage refuses login pages, merged fields and identifier-shaped values', () => {
  assert.equal(parseStudentInfoPage('<form action="/login"><input type="password"></form>'), null);
  assert.equal(parseStudentInfoPage('<table><tr><th>院系</th><td>SA25100001</td></tr></table>'), null);
  assert.equal(parseStudentInfoPage('<table><tr><th>专业</th><td>张三 13800000000</td></tr></table>'), null);
  assert.equal(parseStudentInfoPage('<table><tr><th>院系</th><td>物理学院 学号：SA25100001</td></tr></table>'), null);
  assert.equal(parseStudentInfoPage('<div><span>院系 物理学院 专业 物理学</span></div>'), null);
  assert.equal(parseStudentInfoPage('<p>unrelated</p>'), null);
  assert.equal(parseStudentInfoPage(''), null);
  // A rejected value leaves the field empty instead of borrowing a neighbouring cell.
  assert.equal(parseStudentInfoPage('<table><tr><th>院系</th><td>SA25100001</td><th>专业</th><td>物理学</td></tr></table>').college, null);
});

test('normalizers produce the shared identity shape and reject unknown values', () => {
  assert.equal(normalizeCampusZone('东区'), 'main');
  assert.equal(normalizeCampusZone('二教'), 'main');
  assert.equal(normalizeCampusZone('第三教学楼'), 'main');
  assert.equal(normalizeCampusZone('GT-B102'), 'gaoxin');
  assert.equal(normalizeCampusZone('先研院'), 'gaoxin');
  assert.equal(normalizeCampusZone('太湖路园区'), 'gaoxin');
  assert.equal(normalizeCampusZone('未知地点'), null);
  assert.equal(normalizeDegreeLevel('硕士研究生'), 'master');
  assert.equal(normalizeDegreeLevel('博士'), 'phd');
  assert.equal(normalizeDegreeLevel('交换'), null);
  assert.equal(normalizeGradeYear('2024级'), 2024);
  assert.equal(normalizeGradeYear(2023), 2023);
  assert.equal(normalizeGradeYear('abc'), null);
  assert.deepEqual(normalizeIdentityFields({ degreeLevel: '本科', colleges: ['少年班学院', '少年班学院', ''], gradeYear: '2024级',
    campusZones: ['main', 'elsewhere'], focusStages: ['career', 'nope'], hasMinor: 1, studentNumber: 'SA1', name: 'x' }),
  { ...EMPTY_FIELDS, degreeLevel: 'undergrad', gradeYear: 2024, colleges: ['少年班学院'], campusZones: ['main'], focusStages: ['career'] });
  assert.deepEqual(aggregateCampusZones([{ zone: 'main', weight: 5.5 }, { zone: 'gaoxin', weight: 1 }, { zone: 'x', weight: 9 }]), ['main', 'gaoxin']);
  assert.deepEqual(aggregateCampusZones([{ zone: 'main', weight: 9 }, { zone: 'gaoxin', weight: 0.5 }]), ['main']);
  assert.deepEqual(aggregateCampusZones([]), []);
  assert.deepEqual(youthGapModules({ 德: 10, 智: 5, 体: 0, 美: 0.5, 劳: 8 }, { 德: 5, 智: 4 }), ['体育', '美育']);
  assert.deepEqual(youthGapModules({ 德育: 10, 智育: 5, 体育: 8, 美育: 9, 劳育: 7 }, { 智育: 4 }), ['智育']);
  assert.deepEqual(youthGapModules({}, {}), []);
});

test('normalizePlanSummary leaves unprovable fields null and reports only proven gaps', () => {
  const module = (name, requiredCredits, credits, courses = [], state = 'met') => ({ name, requiredCredits, children: [],
    progress: { state, credits }, courses });
  const plan = { state: 'ok', year: '2023', requiredCredits: 160, progress: { state: 'ok', passedCredits: 60 }, modules: [
    module('通修', 60, 60), module('体育', 4, 0, [{ match: 'failed' }], 'open'),
    module('四史任选一门', 2, 0, [], 'open'),
    module('专业选修', 40, null, [], 'unavailable')
  ], freeElectives: { state: 'ok', requiredCredits: 16, verifiedCredits: 12.5 } };
  // Use the official grand total, not a sum of overlapping module requirements.
  assert.deepEqual(normalizePlanSummary(plan), { year: 2023, graduationProgress: 0.375, fourHistoryOpen: true,
    freeElectiveGap: 3.5, peOpen: true, hasFailedCourse: true });
  assert.equal(normalizePlanSummary({ state: 'unavailable' }), null);
  assert.equal(normalizePlanSummary(null), null);
  assert.equal(normalizePlanSummary({ state: 'ok', year: '2023', modules: [], freeElectives: { state: 'partial' } }).freeElectiveGap, null);
});

test('the recommendation profile is bound to the account that read it and never crosses to another account', async t => {
  const { state, personal, file } = setup(t);
  state.identity = STUDENT_PAGE;
  state.credits = { state: 'ok', moduleHours: { 德: 10, 智: 5, 体: 0, 美: 0.5, 劳: 8 }, moduleScores: { 德: 5 },
    creditItems: [{ itemName: '私人活动记录' }], attendanceRecords: [{ name: '张三' }] };
  state.plan = { state: 'ok', year: '2023', modules: [], freeElectives: null };
  const snapshot = await personal.refreshRecommendationProfile();
  assert.deepEqual(snapshot.fields, { ...EMPTY_FIELDS, degreeLevel: 'undergrad', gradeYear: 2025, colleges: ['计算机科学与技术学院'],
    major: '计算机科学与技术', campusZones: ['main'], focusStages: ['youth_credits'], youthGapModules: ['体育', '美育'] });
  assert.deepEqual(snapshot.sources, ['教务学籍信息', '培养方案修读进度', '二课五育学时', '本学期课表']);
  assert.deepEqual(snapshot.academicPressure, { exams7d: 0, openAssignments: 0 });
  assert.equal(snapshot.complete, false);
  assert.equal(personal.recommendationSnapshot(), snapshot);
  assert.match(snapshot.fingerprint, /^[a-f0-9]{32}$/);
  assert.deepEqual(personal.profileStatus(), { identity: 'ok', 'training-summary': 'ok', 'youth-credits': 'ok' });
  const onDisk = readFileSync(file, 'utf8');
  for (const secret of ['张三', 'SA25100001', '13800000000', '私人活动记录', 'someone@mail']) assert.ok(!onDisk.includes(secret), secret);

  // A different signed-in account never sees the previous account's profile.
  state.owner = OWNER_B;
  const switched = personal.recommendationSnapshot();
  assert.deepEqual(switched.fields, EMPTY_FIELDS);
  assert.deepEqual(switched.sources, []);
  assert.deepEqual(switched.schoolEntries, []);
  assert.notEqual(switched.fingerprint, snapshot.fingerprint);
  assert.deepEqual(personal.profileStatus(), { identity: 'unavailable', 'training-summary': 'unavailable', 'youth-credits': 'unavailable' });
  assert.equal(personal.profileValue('identity'), null);

  state.owner = OWNER_A;
  assert.equal(personal.recommendationSnapshot().fields.major, '计算机科学与技术');
});

test('schoolEntries are the trusted upcoming rows of the live owner, deduplicated and in time order', async t => {
  const { dir, state } = setup(t);
  const cache = createSnapshotCache(join(dir, 'school-cache.json'), { now: () => clock });
  await cache.refresh('timetable', () => ({ ...EMPTY, state: 'ok', entries: [
    { title: '算法', date: shDay(1), start: shStamp(1, 14), end: shStamp(1, 15), campus: '东区', building: '二教' },
    { title: '算法', date: shDay(1), start: shStamp(1, 14), end: shStamp(1, 15), campus: '东区', building: '二教' },
    { title: '全天实践', date: shDay(2) },
    { title: '过去的课', date: shDay(-3), start: shStamp(-3, 8), end: shStamp(-3, 9), campus: '西区' },
    { title: '窗口外的课', date: shDay(40), start: shStamp(40, 8), end: shStamp(40, 9), campus: '西区' }
  ] }));
  await cache.refresh('exams', () => ({ ...EMPTY, state: 'ok', entries: [
    { title: '期末考试', date: shDay(3), start: shStamp(3, 9), end: shStamp(3, 11), campus: '东区' },
    { title: '远期考试', date: shDay(40), start: shStamp(40, 9), end: shStamp(40, 11), campus: '东区' }
  ] }));
  await cache.refresh('enrolled', () => ({ ...EMPTY, state: 'ok', entries: [
    { title: '讲座', date: shDay(2), start: shStamp(2, 18), end: shStamp(2, 20), location: '高新园区报告厅' }
  ] }));
  // Official rows that only carry a date and clock times are still usable.
  await cache.refresh('library-hs', () => ({ ...EMPTY, state: 'ok', entries: [
    { title: '高新馆预约', date: shDay(4), startTime: '10:00', endTime: '12:00', source: '高新园区图书馆' }
  ] }));
  const personal = createAccountData({ dir, now: () => clock, school: fakeSchool(state), youth: { read: async () => EMPTY },
    createExams });
  t.after(() => personal.close());
  const snapshot = personal.recommendationSnapshot();
  assert.deepEqual(snapshot.schoolEntries, [
    { kind: 'course', title: '算法', start: shStamp(1, 14), end: shStamp(1, 15), date: shDay(1), location: '东区 二教' },
    { kind: 'course', title: '全天实践', date: shDay(2), start: null, end: null },
    { kind: 'event', title: '讲座', start: shStamp(2, 18), end: shStamp(2, 20), date: shDay(2), location: '高新园区报告厅' },
    { kind: 'exam', title: '期末考试', start: shStamp(3, 9), end: shStamp(3, 11), date: shDay(3), location: '东区' },
    { kind: 'reservation', title: '高新馆预约', start: shStamp(4, 10), end: shStamp(4, 12), date: shDay(4) }
  ]);

  // A west-library booking is stored under its week key with only a date and clock times.
  const monday = new Date(Date.parse(`${shDay(5)}T00:00:00Z`) - ((new Date(Date.parse(`${shDay(5)}T00:00:00Z`)).getUTCDay() + 6) % 7) * 86400_000)
    .toISOString().slice(0, 10);
  const weekCache = createSnapshotCache(join(dir, 'school-cache.json'), { now: () => clock });
  await weekCache.refresh(`library-west:${monday}`, () => ({ ...EMPTY, state: 'ok', entries: [
    { title: '西区馆预约', date: shDay(5), startTime: '19:00', endTime: '21:00', source: '西区图书馆' }
  ] }));
  // The same snapshot in the same minute is reused; a new minute picks up the booking.
  const later = createAccountData({ dir, now: () => clock + 60_000, school: fakeSchool(state), youth: { read: async () => EMPTY }, createExams });
  t.after(() => later.close());
  assert.deepEqual(later.recommendationSnapshot().schoolEntries.at(-1),
    { kind: 'reservation', title: '西区馆预约', start: shStamp(5, 19), end: shStamp(5, 21), date: shDay(5) });

  // An incomplete calendar source means the schedule cannot be called clear.
  const partial = createAccountData({ dir, now: () => clock + 120_000, school: fakeSchool(state), youth: { read: async () => EMPTY },
    createExams: cache => ({ snapshot: options => cache.refresh('exams', async () => ({ state: 'ok', complete: false, entries: [] }), { ...options, force: true }) }) });
  t.after(() => partial.close());
  await partial.cache.refresh('exams', () => ({ state: 'ok', complete: false, entries: [] }), { force: true });
  assert.equal(partial.recommendationSnapshot().complete, false);
  assert.deepEqual(snapshot.academicPressure, { exams7d: 1, openAssignments: 0 });
  assert.equal(snapshot.complete, true);
  // East-campus teaching (0.65) outweighs the high-tech talk (0.10) and booking (0.20).
  assert.deepEqual(snapshot.fields.campusZones, ['main', 'gaoxin']);
  // Timetable overrides conflicting eamsCampus, while empty timetable falls back to eamsCampus & plan year.
  state.identity = '<table><tr><th>院系</th><td>物理学院</td><th>校区</th><td>高新园区</td></tr></table>';
  state.plan = { state: 'ok', year: '2025', modules: [], freeElectives: null };
  await personal.refreshRecommendationProfile({ force: true, readTrainingPlan: async () => state.plan });
  assert.equal(personal.recommendationSnapshot().fields.gradeYear, 2025);
  assert.deepEqual(personal.recommendationSnapshot().fields.campusZones, ['main', 'gaoxin']);
  await cache.refresh('timetable', () => ({ ...EMPTY, state: 'ok', entries: [] }), { force: true });
  const fallback = createAccountData({ dir, now: () => clock + 180_000, school: fakeSchool(state), youth: { read: async () => EMPTY }, createExams });
  t.after(() => fallback.close());
  assert.deepEqual(fallback.recommendationSnapshot().fields.campusZones, ['gaoxin', 'main']);
  // Changing account goes through the host's invalidation, as it does on sign-out.
  state.owner = OWNER_B;
  personal.invalidate();
  assert.deepEqual(personal.recommendationSnapshot().schoolEntries, []);
  assert.deepEqual(personal.recommendationSnapshot().fields.campusZones, []);
});

test('a signed-out account has no profile and invalidate discards everything account-bound', async t => {
  const { state, personal, file } = setup(t);
  state.identity = STUDENT_PAGE;
  await personal.refreshRecommendationProfile();
  assert.equal(personal.profileStatus().identity, 'ok');
  personal.invalidate();
  assert.equal(personal.profileValue('identity'), null);
  assert.deepEqual(personal.recommendationSnapshot().fields, EMPTY_FIELDS);
  assert.ok(!existsSync(file), 'the account cache file is removed on logout');
  state.connected = false;
  state.reads.length = 0;
  await personal.refreshRecommendationProfile({ force: true });
  assert.deepEqual(state.reads, []);
  assert.deepEqual(personal.profileStatus(), { identity: 'not_connected', 'training-summary': 'not_connected', 'youth-credits': 'not_connected' });
});

test('refresh honours the per-source TTL and keeps the previous value when a source fails', async t => {
  const { state, personal } = setup(t);
  state.identity = STUDENT_PAGE;
  state.credits = { state: 'ok', moduleHours: { 德: 10, 智: 5, 体: 8, 美: 9, 劳: 7 }, moduleScores: {} };
  await personal.refreshRecommendationProfile();
  assert.deepEqual(state.creditPages, [{ page: 1, pageSize: 1 }]);
  assert.deepEqual(personal.recommendationSnapshot().fields.youthGapModules, ['智育']);
  await personal.refreshRecommendationProfile();
  assert.equal(state.creditPages.length, 1, 'fresh sources are not read again');
  state.credits = () => { throw new Error('temporary upstream failure'); };
  clock += 7 * HOUR;
  await personal.refreshRecommendationProfile();
  assert.equal(state.creditPages.length, 2, 'the expired source is read again');
  assert.deepEqual(personal.recommendationSnapshot().fields.youthGapModules, ['智育'], 'a failed read keeps the last good value');
  clock += 25 * HOUR;
  state.identity = null;
  await personal.refreshRecommendationProfile();
  assert.equal(personal.recommendationSnapshot().fields.major, '计算机科学与技术', 'an unreadable response does not clear the last verified identity');
});
