import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as settle } from 'node:timers/promises';
import test from 'node:test';
import { apply } from '../src/host.mjs';
import { createAccountData } from '../src/account-data.mjs';
import { createAccountLifecycle } from '../src/account-lifecycle.mjs';
import { createLibraryApprovals } from '../src/library-approvals.mjs';
import { createSnapshotCache } from '../src/snapshot-cache.mjs';
import { createSchool, SCHOOL_STATUS_FILE } from '../src/school.mjs';

const first = '2026-12-04';
const next = '2026-12-11';
const week = date => ({ from: date, through: date });
const schedule = { state: 'ok', complete: true, semesterName: '2026年秋季学期', warnings: [], mappedDates: [first, next],
  entries: [{ date: first, title: 'First course' }, { date: next, title: 'Next course' }] };
const empty = { state: 'empty', complete: true, entries: [] };

test('assignment rows pass draft, not-submitted and unknown states to the agenda', async t => {
  const { dir } = setup(t);
  const school = {
    status: () => ({ state: 'connected' }), ownsCachedData: () => true, isLive: () => true,
    credentialStatus: async () => ({ enabled: false }),
    semesterAgenda: () => schedule,
    sliceAgenda: (snapshot, { from, through }) => ({
      ...snapshot, entries: snapshot.entries.filter(row => row.date >= from && row.date <= through)
    })
  };
  const items = [
    { id: 'bb_1:1', title: 'Draft', courseTitle: 'Course A', dueAt: `${first}T09:00:00+08:00`,
      date: first, time: '09:00', submitted: false, status: 'draft_present' },
    { id: 'bb_1:2', title: 'Not submitted', courseTitle: 'Course A', dueAt: `${first}T10:00:00+08:00`,
      date: first, time: '10:00', submitted: false, status: 'not_submitted' },
    { id: 'bb_1:3', title: 'Historical attempt', courseTitle: 'Course A', dueAt: `${first}T11:00:00+08:00`,
      date: first, time: '11:00', submitted: true, status: 'historical_attempt_present' },
    { id: 'bb_1:4', title: 'Unrecognised state', courseTitle: 'Course A', dueAt: `${first}T12:00:00+08:00`,
      date: first, time: '12:00', submitted: false, status: 'not_checked' },
    { id: 'bb_1:5', title: 'Missing state', courseTitle: 'Course A', dueAt: `${first}T13:00:00+08:00`,
      date: first, time: '13:00', submitted: false }
  ];
  const personal = createAccountData({ dir, school, youth: { read: async () => empty },
    bb: { agenda: async () => ({ state: 'ok', complete: true, term: '2026FA', items }) },
    createExams: cache => ({ snapshot: options => cache.refresh('exams', async () => empty, options) }) });
  t.after(() => personal.close());

  const view = await personal.agenda({ ...week(first), refresh: true });
  const status = new Map([...view.assignments.open, ...view.assignments.completed].map(row => [row.id, row.status]));
  assert.deepEqual([status.get('bb_1:1'), status.get('bb_1:2'), status.get('bb_1:3')],
    ['draft_present', 'not_submitted', 'historical_attempt_present']);
  assert.deepEqual([status.get('bb_1:4'), status.get('bb_1:5')], ['unknown', 'unknown']);
});


function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'campus-cache-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'ustc-campus');
  mkdirSync(dir);
  writeFileSync(join(dir, SCHOOL_STATUS_FILE), JSON.stringify({ version: 1, state: 'connected', count: 2,
    checkedAt: Date.now(), connectedAt: Date.now(), scheduleAvailable: true }));
  return { root, dir, file: join(dir, 'school-cache.json') };
}

function host(root, config) {
  let route, close;
  const services = {};
  apply({ profileContext: { dir: root }, provide(name, value) { services[name] = value; },
    effect(callback) { close = callback(); },
    inject(_name, callback) { callback({ connection: { fetch: { register(value) { route = value; } } } }); } }, { feedbackRun: async () => ({ code: 'ENOENT' }), ...config });
  return { close, services, route, async post(op, data, status = 200) {
    const response = await route.fetch(new Request('http://localhost/api/ustc-campus', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ op, data })
    }));
    assert.equal(response.status, status);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const body = await response.json();
    return status === 200 ? body.value : body.error;
  } };
}

test('only confirmed youth edits may send a retain-only multipart request', async t => {
  const {route,close} = host(setup(t).root);
  t.after(close);
  async function request({ header=true, retain=true, confirmed=true, file=false, op='youth-work-submit' } = {}) {
    const form = new FormData();
    form.set('op',op);
    form.set('confirmed',String(confirmed));
    if (retain) form.set('retainExisting','true');
    if (file) form.set('files',new Blob(['x']),'test.pdf');
    form.set('planId','11111111-1111-4111-8111-111111111111');
    return route.fetch(new Request('http://localhost/api/ustc-campus',{method:'POST',body:form,
      headers:header ? {'x-campus-upload':'youth-work'} : {}}));
  }
  for (const input of [{header:false},{retain:false},{confirmed:false},{file:true},{op:'bb-upload'}]) {
    assert.equal((await request(input)).status,400);
  }
  assert.equal((await (await request()).json()).value.state,'not_found');
});
test('managed installations retain package info but do not expose updater operations', async t => {
  const { root } = setup(t);
  const { post, close } = host(root, { selfUpdate: false });
  t.after(close);
  assert.match(await post('school-install-browser', { confirm: 'true' }, 400), /确认下载/);
  assert.match(await post('school-install-browser', { confirm: true }, 400), /重新核对/);
  const info = await post('plugin-info', {});
  assert.equal(info.selfUpdate, false);
  assert.equal(existsSync(join(root, 'ustc-campus', 'updates', 'history')), false);
  assert.equal(info.name, 'dsh-ustc-campus');
  for (const op of ['plugin-set-beta', 'plugin-check-update', 'plugin-apply-update', 'plugin-rollback']) {
    assert.match(await post(op, { selfUpdate: true }, 400), /未知的校园操作/);
  }
});

test('onboarding is initialized before cache creation, resumes, and never resets on upgrade', async t => {
  const root = mkdtempSync(join(tmpdir(), 'campus-onboarding-'));
  t.after(() => rmSync(root, {recursive:true,force:true}));
  const first = host(root);
  assert.deepEqual(await first.post('onboarding-get', {}), {step:1,started:false});
  await first.close();
  const second = host(root);
  assert.deepEqual(await second.post('onboarding-get', {}), {step:1,started:false});
  for (const step of [-1,5,1.2,'2',null]) await second.post('onboarding-set',{step},400);
  await second.post('onboarding-set',{step:1,other:1},400);
  await second.post('onboarding-set',{step:3});
  await second.close();
  const third = host(root, {selfUpdate:false});
  assert.deepEqual(await third.post('onboarding-get',{}),{step:3,started:true});
  await third.post('onboarding-set',{step:0});
  await third.close();
  const fourth = host(root);
  t.after(fourth.close);
  assert.equal((await fourth.post('onboarding-get',{})).step,0);
  const old = setup(t);
  const oldHost = host(old.root);
  assert.equal((await oldHost.post('onboarding-get',{})).step,0);
  await oldHost.close();
  writeFileSync(join(old.dir,'onboarding.json'),'{');
  const recovered = host(old.root);
  t.after(recovered.close);
  assert.equal((await recovered.post('onboarding-get',{})).step,0);
  assert.deepEqual(await recovered.post('onboarding-set',{step:1}), {step:1,started:true});
});

test('desktop preferences are independent of the updater and not exposed on the chat service', async t => {
  const { root } = setup(t);
  const sent = [];
  const { post, close, services } = host(root, { selfUpdate: false, feedbackRun: async (...args) => { sent.push(args); return {code:'ENOENT'}; } });
  t.after(close);
  const initial = await post('feedback-preferences', {});
  assert.equal(initial.compatibility && initial.autoFaults, true);
  assert.equal(services.ustcCampus.setPreference, undefined);
  await post('feedback-preferences', {key:'autoFaults'}, 400);
  for (const data of [{key:'other',enabled:true},{key:'autoFaults',enabled:1},{key:'autoFaults',enabled:false,body:'x'}]) await post('feedback-set', data, 400);
  const off = await post('feedback-set', {key:'autoFaults',enabled:false});
  assert.equal(off.autoFaults, false);
  assert.equal(off.compatibility, true);
  await services.ustcCampus.observeFault('school_exams', {category:'network',reportable:true});
  assert.deepEqual(sent, []);
});

test('browser downloads require exact consent and a currently repairable failure', async t => {
  for (const reason of ['browser_missing', 'browser_launch_failed', 'browser_profile_locked', 'browser_module_failed', 'network']) {
    const { root, dir } = setup(t);
    writeFileSync(join(dir, SCHOOL_STATUS_FILE), JSON.stringify({version: 1, state: 'unavailable', reason, checkedAt: Date.now()}));
    const { post, close, services } = host(root, { selfUpdate: false });
    try {
      const status = await post('school-status', {});
      assert.equal(status.canInstallBrowser, ['browser_missing', 'browser_launch_failed'].includes(reason));
      for (const confirm of [1, 'true', false]) await post('school-install-browser', { confirm }, 400);
      if (!status.canInstallBrowser) await post('school-install-browser', { confirm: true }, 400);
      assert.equal(services.ustcSchool.withSchoolRequest, undefined);
      assert.equal(services.ustcSchool.withSchoolPage, undefined);
    } finally { await close(); }
  }
});

test('Beta preference survives a desktop restart but stays local to its profile', async t => {
  const { root } = setup(t);
  const otherRoot = setup(t).root;
  const first = host(root);
  try {
    await first.post('plugin-set-beta', { enabled: 'false' }, 400);
    assert.equal((await first.post('plugin-set-beta', { enabled: true })).betaEnabled, true);
  } finally { await first.close(); }
  const reopened = host(root);
  const other = host(otherRoot);
  t.after(reopened.close);
  t.after(other.close);
  assert.equal((await reopened.post('plugin-info', {})).betaEnabled, true);
  assert.equal((await other.post('plugin-info', {})).betaEnabled, false);
  assert.equal((await reopened.post('plugin-set-beta', { enabled: false })).betaEnabled, false);
});

test('ustcCampusExt bridges external plugins, profile labels, localAgenda, agendaSources, and account invalidation without leaking school secrets', async t => {
  const { root, dir, file } = setup(t);
  const ownerA = 'a'.repeat(64), ownerB = 'b'.repeat(64);
  const role = accountKey => ({ version: 1, state: 'expired', count: 0, checkedAt: Date.now(),
    connectedAt: Date.now(), scheduleAvailable: true, accountKey });
  const seedIdentity = () => createSnapshotCache(file).refresh('identity', () => ({ accountKey: ownerA, readAt: Date.now(),
    value: { college: '数学科学学院', major: '数学与应用数学', gradeYear: 2025, degreeLevel: 'undergrad' } }));
  writeFileSync(join(dir, SCHOOL_STATUS_FILE), JSON.stringify(role(ownerA)));
  await seedIdentity();

  const opened = host(root);
  try {
    const { post, services } = opened;
    const ext = services.ustcCampusExt;
    assert.ok(ext, 'Host must provide ustcCampusExt');
    assert.equal(ext.apiVersion, '1.1');
    assert.equal(ext.schoolData.withSchoolRequest, undefined, 'sensitive school request must not be exposed');
    assert.equal(ext.schoolData.withSchoolPage, undefined, 'sensitive school page must not be exposed');
    assert.equal(ext.account.withSchoolRequest, undefined);

    let invalidated = 0;
    const reg = ext.registerPlugin({
      id: 'ext-sample',
      name: '示例外部插件',
      version: '1.0.0',
      api: '^1',
      repository: 'https://github.com/TwinJades/dsh-ustc-campus-plugins'
    }, (pCtx) => {
      pCtx.onDispose(ext.profile.registerSourceLabels('ext-sample', () => ({ 'notifai:teach': 'NotifAI · 教务处' })));
      pCtx.onDispose(ext.account.onInvalidated(() => { invalidated += 1; }));
      pCtx.onDispose(ext.agendaSources.register({
        id: 'ext-ddl',
        label: '外部实验截止',
        requiresSchoolAccount: false,
        load: () => ({
          entries: [{ id: 'ext_entry_1', title: '外部实验日程', kind: 'event', date: first, startTime: '14:00', endTime: '15:00' }],
          tasks: [{ id: 'ext_task_1', title: '外部实验报告', kind: 'task', date: first }],
          complete: true
        })
      }));
      pCtx.onDispose(ext.feedSources.register({
        id: 'ext-feed',
        label: '外部社团资讯',
        category: 'campus',
        kind: 'notice',
        load: () => [{ id: 'ext-feed:1', title: '社团纳新测试通知', url: 'https://ustc.edu.cn/', date: first }]
      }));
    });
    assert.equal(reg.ok, true);

    assert.equal((await post('ext-plugins', {})).plugins.some(p => p.id === 'ext-sample' && p.status === 'active'), true);
    const profile = await post('feed-profile-identity', { manual: { focusStages: ['research_competition'] } });
    assert.equal(profile.profile.sourceLabels['notifai:teach'], 'NotifAI · 教务处');
    assert.equal(profile.profile.identity.effective.major, '数学与应用数学');

    const created = ext.localAgenda.mutateItem({ action: 'create', kind: 'task', title: '扩展创建待办', date: first });
    assert.equal(created.status, 'created');
    assert.ok(ext.localAgenda.findTodo(created.item.id));

    const agenda = await post('agenda', week(first));
    assert.ok(agenda.entries.some(e => e.title === '外部实验日程'), 'external agenda source entry must appear in agenda');
    assert.equal(agenda.externalFreshness['ext-ddl'].complete, true);

    await post('refresh', { force: true });
    const feedRes = await post('feed', { source: 'ext-feed' });
    assert.ok(feedRes.items.some(i => i.title === '社团纳新测试通知'), 'external feed source must appear in feed');

    await createSnapshotCache(file).refresh('timetable', () => schedule);
    assert.equal((await post('school-logout', {})).state, 'signed_out');
    assert.equal(existsSync(file), false);
    assert.ok(invalidated >= 1, 'account invalidation hook must fire on logout');
    assert.ok(ext.localAgenda.findTodo(created.item.id), 'local agenda todo survives logout');

    reg.dispose();
    assert.equal((await post('ext-plugins', {})).plugins.length, 0);
  } finally { await opened.close(); }

  writeFileSync(join(dir, SCHOOL_STATUS_FILE), JSON.stringify(role(ownerB)));
  const switched = host(root);
  try {
    const profile = (await switched.post('feed-profile', {})).identity;
    assert.deepEqual(profile.manual.focusStages, ['research_competition']);
    assert.equal(profile.effective.major, null, 'never use another account\'s persisted identity');
  } finally { await switched.close(); }
});

test('youth works remain on the task board outside the displayed week without taking a calendar lane', async t => {
  const {root,file}=setup(t);
  const cache=createSnapshotCache(file);
  const due=Date.parse('2099-01-02T12:00:00+08:00');
  const work={id:'youth_submission',title:'征文',kind:'task',youthWork:true,deadlineLabel:'作品截止',date:'2099-01-02',start:due,workCutoff:due,submissionOpen:true};
  const live={...work,id:'youth_live',title:'开放作品',date:'2099-01-03',start:Date.parse('2099-01-03T12:00:00+08:00'),workCutoff:Date.parse('2099-01-03T12:00:00+08:00')};
  const expired={...work,id:'youth_expired',title:'过期作品',date:'2099-01-02',start:due,workCutoff:Date.parse('2020-01-02T12:00:00+08:00'),submissionOpen:true};
  await cache.refresh('enrolled',()=>({...empty,formsRead:true,state:'ok',entries:[work,live,expired]}));
  await cache.refresh('timetable',()=>schedule);
  await cache.refresh('exams',()=>empty);
  const {post,close}=host(root);
  t.after(close);
  const board=await post('agenda',week(first));
  assert.deepEqual(board.youth.tasks,[work,live]);
  assert.deepEqual(board.entries.map(x=>x.title),['First course']);
  const hidden=await post('item-mutate',{action:'remove',id:work.id,date:work.date});
  assert.equal(hidden.status,'hidden_imported');
  assert.deepEqual((await post('agenda',week(first))).youth.tasks,[live]);
});

test('expired youth works stay in cached metadata for saved favorite dedupe while hidden from the task list', async t => {
  const { root, dir, file } = setup(t);
  const cache = createSnapshotCache(file);
  const at = Date.parse('2099-01-02T12:00:00+08:00');
  const work = { id: 'youth_open', title: '未来作品', kind: 'task', youthWork: true, deadlineLabel: '作品截止',
    date: '2099-01-02', start: at, workCutoff: at, submissionOpen: true };
  const expired = { ...work, id: 'youth_expired', title: '过期作品',
    start: Date.parse('2020-01-02T12:00:00+08:00'), workCutoff: Date.parse('2020-01-02T12:00:00+08:00') };
  const saved = {};
  for (const entry of [work, expired]) {
    const key = `youth-enrolling:${entry.id.slice('youth_'.length)}`;
    saved[key] = { id: key, kind: 'event', source: '青春科大 · 第二课堂', activitySource: 'youth-enrolling',
      title: `收藏 ${entry.title}`, date: entry.date, start: at, end: at + 3_600_000 };
  }
  writeFileSync(join(dir, 'saved.json'), JSON.stringify(saved));
  await cache.refresh('enrolled', () => ({ ...empty, formsRead: true, state: 'ok', entries: [work, expired] }));
  await cache.refresh('timetable', () => schedule);
  await cache.refresh('exams', () => empty);
  const { post, close } = host(root);
  t.after(close);
  const board = await post('agenda', { from: '2099-01-02', through: '2099-01-02' });
  assert.deepEqual(board.youth.tasks, [work]);
  assert.deepEqual(board.entries, [], 'saved duplicates are deduped from the full work list, not the filtered task list');
  const persisted = createSnapshotCache(file);
  assert.deepEqual(persisted.get('enrolled').value.entries, [work, expired]);
});

test('an old enrollment snapshot is re-read and excluded from recommendations until fresh', async t => {
  const {dir}=setup(t);
  const cache=createSnapshotCache(join(dir,'school-cache.json'));
  const oldWork={id:'youth_old',title:'旧作品',kind:'event',date:first,start:Date.parse(`${first}T12:00:00+08:00`),end:Date.parse(`${first}T13:00:00+08:00`)};
  await cache.refresh('enrolled',()=>({...empty,state:'ok',complete:true,entries:[oldWork]}));
  let reads=0;
  const school={status:()=>({state:'connected'}),ownsCachedData:()=>true,isLive:()=>false,feedAccountKey:()=> 'acct',
    credentialStatus:async()=>({enabled:false}),semesterAgenda:()=>schedule,
    sliceAgenda:(snapshot,{from,through})=>({...snapshot,entries:snapshot.entries.filter(row=>row.date>=from&&row.date<=through)})};
  const personal=createAccountData({dir,school,
    youth:{read:async()=>{reads++;return {...empty,state:'ok',complete:true,formsRead:true,entries:[]};}},
    bb:null,libraryBooking:null,hsLibrary:null,
    createExams:cache=>({snapshot:()=>cache.refresh('exams',async()=>empty)})});
  t.after(()=>personal.close());
  const before=personal.recommendationSnapshot();
  assert.equal(before.complete,false);
  assert.deepEqual(before.schoolEntries,[]);
  await personal.agenda({...week(first),refresh:true});
  assert.ok(reads>=1);
  const snapshot=personal.cache.get('enrolled')?.value;
  assert.equal(snapshot.formsRead,true);
  assert.deepEqual(personal.recommendationSnapshot().schoolEntries,[]);
});

test('legacy youth work snapshots refresh only enrollments, cool down failures and keep cached rows', async t => {
  const { dir, file } = setup(t);
  let now = Date.parse('2026-12-15T12:00:00+08:00');
  const legacyWork = { id: 'youth_legacy', title: '旧作品', kind: 'task', youthWork: true,
    deadlineLabel: '作品截止', date: '2099-01-02', start: Date.parse('2099-01-02T12:00:00+08:00'), done: false };
  const freshWork = { ...legacyWork, id: 'youth_fresh', title: '新作品',
    workCutoff: Date.parse('2099-01-02T12:00:00+08:00'), submissionOpen: true };
  const seed = createSnapshotCache(file, { now: () => now });
  await seed.refresh('timetable', () => schedule);
  await seed.refresh('exams', () => ({ ...empty, state: 'ok', entries: [{ id: 'exam_1', date: first, title: 'Exam', kind: 'exam' }] }));
  await seed.refresh('enrolled', () => ({ ...empty, state: 'ok', complete: true, formsRead: true, entries: [legacyWork] }));
  let youthReads = 0, timetableReads = 0, examReads = 0, fail = true;
  const school = {
    status: () => ({ state: 'connected' }), ownsCachedData: () => true, isLive: () => true,
    credentialStatus: async () => ({ enabled: false }),
    semesterAgenda: () => { timetableReads++; return schedule; },
    sliceAgenda: (snapshot, { from, through }) => ({
      ...snapshot, entries: snapshot.entries.filter(row => row.date >= from && row.date <= through)
    })
  };
  const personal = createAccountData({ dir, now: () => now, school,
    youth: { read: async () => {
      youthReads++;
      if (fail) throw Object.assign(new Error('temporary'), { code: 'UPSTREAM_UNAVAILABLE' });
      return { ...empty, state: 'ok', complete: true, formsRead: true, entries: [freshWork] };
    } },
    bb: null, libraryBooking: null, hsLibrary: null,
    createExams: cache => ({ snapshot: options => {
      examReads++;
      return cache.refresh('exams', () => empty, options);
    } }) });
  t.after(() => personal.close());
  const timetableAt = personal.cache.get('timetable').at;
  const examsAt = personal.cache.get('exams').at;

  const cached = await personal.agenda(week(first));
  assert.deepEqual(cached.youth.tasks, [legacyWork]);
  assert.deepEqual(cached.schoolEntries.map(row => row.title), ['First course', 'Exam']);
  await settle();
  assert.equal(youthReads, 1);
  assert.equal(timetableReads, 0, 'only the enrollment snapshot is invalidated');
  assert.equal(examReads, 0);
  assert.equal(personal.cache.get('timetable').at, timetableAt);
  assert.equal(personal.cache.get('exams').at, examsAt);

  await personal.agenda(week(first));
  await settle();
  assert.equal(youthReads, 1, 'a failed legacy re-read cools down before retrying');

  now += 60_000;
  fail = false;
  await personal.agenda(week(first));
  await settle();
  assert.equal(youthReads, 2);
  const refreshed = personal.cache.get('enrolled').value;
  assert.deepEqual(refreshed.entries, [freshWork]);
  assert.equal(refreshed.entries[0].workCutoff, freshWork.workCutoff);
  assert.equal(refreshed.entries[0].submissionOpen, true);
  assert.equal(personal.cache.get('timetable').at, timetableAt);
  assert.equal(personal.cache.get('exams').at, examsAt);
  assert.deepEqual((await personal.agenda(week(first))).youth.tasks, [freshWork]);
  await settle();
  assert.equal(youthReads, 2, 'a refreshed work snapshot is not re-read again');
});

test('owner restart slices school snapshots and logout removes the signed-in feed and disk data', async t => {
  const { root, file } = setup(t);
  const cache = createSnapshotCache(file);
  await cache.refresh('timetable', () => schedule);
  await cache.refresh('exams', () => ({ ...empty, state: 'ok', entries: [{ date: next, title: 'Exam', kind: 'exam' }] }));
  await cache.refresh('enrolled', () => ({ ...empty, state: 'ok', entries: [{ date: next, title: 'Enrolled activity', kind: 'event' }] }));
  await cache.refresh('assignments-by-term', () => ({ state: 'ok', complete: true, term: '2026FA', items: [
    { id: 'bb_1:1', title: 'Different week', date: first, time: '12:00',
      dueAt: `${first}T12:00:00+08:00`, courseTitle: 'Demo', url: 'https://www.bb.ustc.edu.cn/' },
    { id: 'bb_1:2', title: 'Deadline', date: next, time: '00:01',
      dueAt: `${next}T00:01:00+08:00`, courseTitle: 'Demo course', url: 'https://www.bb.ustc.edu.cn/' }
  ] }));
  await cache.refresh('library-west:2026-12-07', () => ({ ...empty, state: 'ok', entries: [
    { id: 'library_west_1', date: next, startTime: '18:00', endTime: '19:00', title: 'Study room', kind: 'reservation',
      url: 'https://ic.lib.ustc.edu.cn/' }
  ] }));
  await cache.refresh('library-hs', () => empty);
  const extraItems = Array.from({ length: 21 }, (_, i) => ({ id: `youth-enrolling:${i}`, source: 'youth-enrolling',
    intent: 'activity', title: `Public activity ${i}`, registered: true }));
  await cache.refresh('enrolling', () => ({ extraItems, extraSources: [{ id: 'youth-enrolling', fetchedAt: Date.now() }] }));
  await cache.refresh('grade-terms', () => ({ semesters: [{ id: 10, name: 'Previous account' }] }));
  writeFileSync(`${file}.tmp`, 'interrupted write');
  const { post, close } = host(root);
  t.after(close);
  const out = await post('agenda', week(next));
  assert.deepEqual(out.entries.map(row => row.title), ['Next course', 'Exam', 'Enrolled activity', 'Study room']);
  assert.deepEqual(out.entries.slice(-1).map(row => [row.kind, row.url]), [
    ['reservation', 'https://ic.lib.ustc.edu.cn/']
  ]);
  assert.deepEqual(out.assignments.open.map(row => row.id), ['bb_1:1', 'bb_1:2']);
  assert.deepEqual(out.assignments.open.map(row => row.dueAt), [
    `${first}T12:00:00+08:00`, `${next}T00:01:00+08:00`
  ]);
  assert.equal(out.assignments.state, 'ok');
  assert.equal(out.assignments.complete, true);
  assert.equal((await post('bb-todo', { action: 'complete', id: 'bb_1:2' })).status, 'completed');
  const afterComplete = await post('agenda', week(next));
  assert.deepEqual(afterComplete.assignments.open.map(row => row.id), ['bb_1:1']);
  assert.deepEqual(afterComplete.assignments.completed.map(row => [row.id, row.doneReason]), [
    ['bb_1:2', 'local']
  ]);
  assert.equal(out.reservations.count, 1);
  assert.equal((await post('agenda-local', week(next))).entries.length, 0, 'account snapshots are owner-layout only');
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
  const signedOut = await post('agenda', week(next));
  assert.deepEqual(signedOut.entries, []);
  assert.deepEqual(signedOut.assignments.open, []);
  assert.deepEqual(signedOut.assignments.completed, []);
});

test('Blackboard todos complete locally across restart and deadline changes, and clear with the account', async t => {
  const { dir } = setup(t);
  const todoFile = join(dir, 'bb-todos.json');
  const school = {
    status: () => ({ state: 'connected' }), ownsCachedData: () => true, isLive: () => true,
    credentialStatus: async () => ({ enabled: false }),
    semesterAgenda: () => schedule,
    sliceAgenda: (snapshot, { from, through }) => ({
      ...snapshot, entries: snapshot.entries.filter(row => row.date >= from && row.date <= through)
    })
  };
  const base = [
    { id: 'bb_1:4', title: 'Submitted without time', courseTitle: 'Course A', dueAt: `${first}T08:00:00+08:00`,
      date: first, time: '08:00', submitted: true },
    { id: 'bb_1:1', title: 'Submitted', courseTitle: 'Course A', dueAt: `${first}T09:00:00+08:00`,
      date: first, time: '09:00', submitted: true, status: 'historical_attempt_present', url: 'https://www.bb.ustc.edu.cn/',
      submittedAt: '26-12-3 上午10:00', submittedAtMs: Date.parse('2026-12-03T10:00:00+08:00') },
    { id: 'bb_1:2', title: 'Draft', courseTitle: 'Course A', dueAt: `${first}T10:00:00+08:00`,
      date: first, time: '10:00', submitted: false, status: 'draft_present', url: 'https://www.bb.ustc.edu.cn/' },
    { id: 'bb_1:3', title: 'Unknown', courseTitle: 'Course A', dueAt: `${next}T10:00:00+08:00`,
      date: next, time: '10:00', submitted: false, status: 'unknown', url: 'https://www.bb.ustc.edu.cn/' }
  ];
  let items = base;
  const options = { dir, school, youth: { read: async () => empty },
    bb: { agenda: async () => ({ state: 'ok', complete: true, term: '2026FA', items }) },
    createExams: cache => ({ snapshot: snapshotOptions => cache.refresh('exams', async () => empty, snapshotOptions) }) };
  let personal = createAccountData(options);
  t.after(() => personal?.close());

  let view = await personal.agenda({ ...week(first), refresh: true });
  assert.deepEqual(view.assignments.open.map(row => row.id), ['bb_1:2', 'bb_1:3']);
  assert.deepEqual(view.assignments.completed.map(row => [row.id, row.doneReason]), [
    ['bb_1:1', 'submitted'], ['bb_1:4', 'submitted']
  ]);
  assert.equal(view.assignments.completed[0].submittedAtMs, Date.parse('2026-12-03T10:00:00+08:00'));
  assert.throws(() => personal.mutateAssignment({ action: 'uncomplete', id: 'bb_1:1' }), /不能撤销/);
  assert.equal(personal.mutateAssignment({ action: 'complete', id: 'bb_1:2' }).status, 'completed');
  view = await personal.agenda(week(first));
  assert.deepEqual(view.assignments.open.map(row => row.id), ['bb_1:3']);
  assert.deepEqual(view.assignments.completed.map(row => [row.id, row.doneReason]), [
    ['bb_1:2', 'local'], ['bb_1:1', 'submitted'], ['bb_1:4', 'submitted']
  ]);

  items = base.map(item => item.id === 'bb_1:2' ? { ...item, dueAt: `${next}T11:00:00+08:00`, date: next, time: '11:00' } : item);
  view = await personal.agenda({ ...week(first), refresh: true });
  const moved = view.assignments.completed.find(row => row.id === 'bb_1:2');
  assert.equal(moved.dueAt, `${next}T11:00:00+08:00`);
  assert.equal(view.assignments.open.some(row => row.id === 'bb_1:2'), false);
  assert.equal(existsSync(todoFile), true);

  personal.close();
  personal = createAccountData(options);
  view = await personal.agenda(week(next));
  assert.equal(view.assignments.completed.some(row => row.id === 'bb_1:2' && row.doneReason === 'local'), true);
  assert.equal(personal.mutateAssignment({ action: 'complete', id: 'bb_1:3' }).status, 'completed');
  assert.equal(personal.mutateAssignment({ action: 'uncomplete', id: 'bb_1:3' }).status, 'uncompleted');

  personal.invalidate();
  view = await personal.agenda(week(next));
  assert.equal(view.assignments.completed.some(row => row.doneReason === 'local'), false);
  assert.equal(existsSync(todoFile), false);
});

test('作业同步故障保留课表、提示上报且成功后清除提示', async t => {
  const { dir } = setup(t);
  const failure = { category: 'upstream', code: 'bb_agenda_unavailable', reportable: true };
  let available = false;
  const personal = createAccountData({ dir,
    school: {
      status: () => ({ state: 'connected' }), ownsCachedData: () => true, isLive: () => true,
      semesterAgenda: async () => schedule,
      sliceAgenda: snapshot => ({ ...snapshot, entries: snapshot.entries.slice(0, 1) })
    },
    youth: { read: async () => empty },
    bb: { agenda: async () => available
      ? { state: 'empty', complete: true, term: '2026FA', entries: [] }
      : { state: 'unavailable', complete: false, entries: [], fault: failure } },
    createExams: () => ({ snapshot: async () => empty })
  });
  t.after(() => personal.close());
  const firstSync = await personal.agenda({ ...week(first), refresh: true });
  assert.deepEqual(firstSync.schoolEntries.map(row => row.title), ['First course']);
  assert.equal(firstSync.assignments.complete, false);
  assert.deepEqual(firstSync.fault, failure);
  available = true;
  const secondSync = await personal.agenda({ ...week(first), refresh: true });
  assert.equal(secondSync.assignments.complete, true);
  assert.equal(secondSync.fault, undefined);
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
    school: { ...school, isLive: () => true, semesterAgenda: () => load('timetable') }, youth: { read: () => load('enrolled') },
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

test('switching owner cancels late reads and drafts; the new owner sees only its snapshot and old planId writes nothing', async t => {
  const { dir, file } = setup(t);
  const now = Date.parse('2026-09-01T08:00:00+08:00');
  let owner = 'account-a';
  const aGate = Promise.withResolvers();
  const bGate = Promise.withResolvers();
  const aStarted = Promise.withResolvers();
  const draftStarted = Promise.withResolvers();
  const draftGate = Promise.withResolvers();
  const loads = { a: 0, b: 0 };
  const scheduleFor = title => ({
    state: 'ok', complete: true, semesterName: '2026年秋季学期', warnings: [],
    mappedDates: ['2026-09-01', '2026-09-01'],
    entries: [{ id: 'course_1', kind: 'course', title, date: '2026-09-01',
      start: Date.parse('2026-09-01T08:00:00+08:00'), end: Date.parse('2026-09-01T09:40:00+08:00') }]
  });
  const school = {
    status: () => ({ state: 'connected' }), ownsCachedData: () => true, isLive: () => true,
    feedAccountKey: () => owner, credentialStatus: async () => ({ enabled: false }),
    semesterAgenda: () => {
      if (owner === 'account-a') {
        loads.a++;
        aStarted.resolve();
        return aGate.promise.then(() => scheduleFor('甲课'));
      }
      loads.b++;
      return bGate.promise.then(() => scheduleFor('乙课'));
    },
    sliceAgenda: (snapshot, { from, through }) => ({
      ...snapshot, entries: (snapshot?.entries ?? []).filter(row => row.date >= from && row.date <= through)
    })
  };
  const personal = createAccountData({ dir, now: () => now, school,
    youth: { read: async () => ({ state: 'empty', complete: true, entries: [] }) },
    bb: null, libraryBooking: null, hsLibrary: null,
    createExams: cache => ({ snapshot: options => cache.refresh('exams', async () => ({ state: 'empty', complete: true, entries: [] }), options) }) });
  t.after(() => personal.close());

  const planId = '11111111-1111-4111-8111-111111111111';
  let writes = 0;
  let prompted = 0;
  const prepared = [];
  const libraryBooking = {
    async prepare(data) {
      draftStarted.resolve();
      await draftGate.promise;
      const plan = {
        resource: { kindId: 1, devId: 1, devName: '合成研讨间', labName: '西区', minUser: 1, maxUser: 4 },
        begin: data.begin, end: data.end, date: data.begin.slice(0, 10), timeZone: 'Asia/Shanghai',
        purpose: data.title, participants: [], people: 1,
        preparedAt: new Date(now).toISOString(), expiresAt: new Date(now + 15 * 60_000).toISOString(), requiresConfirmation: true
      };
      prepared.push(plan);
      return { state: 'ready', campus: '西区图书馆', operation: 'reserve', planId,
        digest: 'a'.repeat(64), plan, requestSent: false, accepted: null, requiresUserAction: false, untrustedContent: true };
    },
    async status({ planId: id }) {
      if (id !== planId || !prepared.length) return { state: 'invalid', campus: '西区图书馆', planId: id, reason: 'plan_not_found' };
      return { state: 'ready', campus: '西区图书馆', operation: 'reserve', planId: id,
        digest: 'a'.repeat(64), plan: prepared[0], requestSent: false, accepted: null, untrustedContent: true };
    },
    async confirm() { writes++; throw new Error('stale plan must never write'); }
  };
  const account = createAccountLifecycle({
    clearDrafts() { approvals.clear(); },
    clearPersonalData() { personal.invalidate(); }
  });
  const approvals = createLibraryApprovals({ libraryBooking, account, refresh: () => { writes++; } });

  const agendaA = personal.agenda({ from: '2026-09-01', through: '2026-09-01' });
  const prepareA = approvals.prepare({ kindId: 1, devId: 1, begin: '2026-09-01 14:00', end: '2026-09-01 15:00', title: '讨论' });
  await Promise.all([aStarted.promise, draftStarted.promise]);
  let lateSignal;
  const lateReadGate = Promise.withResolvers();
  const lateRead = account.read(async signal => {
    lateSignal = signal;
    await lateReadGate.promise;
    return 'late-owner-a';
  });

  owner = 'account-b';
  account.invalidate();
  assert.equal(lateSignal.aborted, true, 'switching cancels the old owner operation signal');
  lateReadGate.resolve();
  await assert.rejects(lateRead, /账号已切换/);
  aGate.resolve();
  draftGate.resolve();
  const oldAgenda = await agendaA;
  assert.deepEqual(oldAgenda.schoolEntries, [], 'late owner-a timetable is fenced out');
  await assert.rejects(prepareA, /账号已切换/);
  assert.equal((await approvals.status({ planId })).state, 'expired', 'late owner-a draft was cleared');

  const agendaB = personal.agenda({ from: '2026-09-01', through: '2026-09-01' });
  bGate.resolve();
  const viewB = await agendaB;
  assert.deepEqual(viewB.schoolEntries.map(row => row.title), ['乙课']);
  const stored = readFileSync(file, 'utf8');
  assert.match(stored, /乙课/);
  assert.doesNotMatch(stored, /甲课/, 'owner-a snapshot must not survive the switch');
  assert.equal(loads.a, 1);
  assert.equal(loads.b, 1);

  const oldConfirm = await approvals.confirm({ planId }, async () => { prompted++; return 'approved'; }, new AbortController().signal);
  assert.equal(oldConfirm.state, 'expired');
  assert.equal(prompted, 0, 'an old plan cannot open a new confirmation');
  assert.equal(writes, 0, 'old planId must cause zero school writes');

  const againB = await personal.agenda({ from: '2026-09-01', through: '2026-09-01' });
  assert.deepEqual(againB.schoolEntries.map(row => row.title), ['乙课']);
  assert.equal(loads.b, 1, 'the current owner reads only its own cached snapshot');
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

test('opening the agenda starts automatic supplement sync and a verified change refetches a warm snapshot', async t => {
  const { dir, file } = setup(t);
  let state = 'connected';
  let approved = true;
  const bbGate = Promise.withResolvers();
  const school = { ownsCachedData: () => state === 'connected', status: () => ({ state }), isLive: () => true,
    semesterAgenda: () => schedule, sliceAgenda(snapshot, { from, through }) {
      return { ...snapshot, entries: snapshot.entries.filter(row => row.date >= from && row.date <= through) };
    }, credentialStatus: async () => ({ enabled: false }) };
  const personal = createAccountData({ dir, school, youth: { read: () => empty },
    bb: { agenda: () => bbGate.promise },
    createExams: cache => ({ snapshot: options => cache.refresh('exams', () => empty, options) }),
    hsLibrary: { agenda: () => approved ? { ...empty, state: 'ok', entries: [{ date: next, kind: 'reservation', title: 'Confirmed' }] } : empty },
    libraryBooking: { agenda: () => empty } });
  t.after(() => { bbGate.resolve(empty); personal.close(); });

  const firstView = await personal.agenda(week(next));
  assert.equal(firstView.syncing, true);
  assert.ok(firstView.schoolEntries.some(row => row.title === 'Next course'), 'slow BB never blocks the week');
  await settle();
  assert.equal((await personal.agenda(week(next))).reservations.count, 1);
  approved = false;
  personal.refreshReservations('hs');
  await settle();
  assert.equal((await personal.agenda(week(next))).reservations.count, 0);

  state = 'signed_out';
  personal.invalidate();
  bbGate.resolve({ ...empty, items: [{ id: 'bb_9:1', title: 'Former account deadline', dueAt: `${next}T08:00:00+08:00` }] });
  await settle();
  const afterSwitch = await personal.agenda(week(next));
  assert.deepEqual(afterSwitch.schoolEntries, []);
  assert.deepEqual(afterSwitch.assignments.open, []);
  assert.equal(existsSync(file), false);
});

test('stale Blackboard and library snapshots restore an expired session with fresh teaching snapshots', async t => {
  const { dir, file } = setup(t);
  let now = Date.now();
  const initial = createSnapshotCache(file, { now: () => now });
  for (const key of ['assignments-by-term', 'library-hs', 'library-west:2026-12-07']) await initial.refresh(key, () => empty);
  now += 31 * 60_000;
  for (const key of ['timetable', 'exams', 'enrolled']) await initial.refresh(key, () => key === 'timetable' ? schedule : empty);
  const reconnect = Promise.withResolvers();
  let state = 'expired';
  let recoveries = 0;
  const school = {
    status: () => ({ state }), ownsCachedData: () => true,
    async summary() { recoveries++; await reconnect.promise; state = 'connected'; },
    sliceAgenda: (snapshot, range) => ({ ...snapshot, entries: snapshot.entries.filter(row => row.date === range.from) }),
    semesterAgenda: () => { assert.fail('the warm timetable does not need a reload'); }
  };
  const seen = [];
  const load = (kind, title) => {
    assert.equal(state, 'connected');
    seen.push(title);
    return { ...empty, state: 'ok', entries: [{ kind, title, date: next }] };
  };
  const personal = createAccountData({ dir, now: () => now, school,
    youth: { read: () => assert.fail('the warm enrollments do not need a reload') },
    createExams: () => ({ snapshot: () => assert.fail('the warm exams do not need a reload') }),
    bb: { agenda: () => {
      assert.equal(state, 'connected');
      seen.push('BB deadline');
      return { ...empty, state: 'ok', complete: true, term: '2026FA', items: [
        { id: 'bb_9:2', title: 'BB deadline', date: next, time: '09:00',
          dueAt: `${next}T09:00:00+08:00`, courseTitle: 'Demo course', url: 'https://www.bb.ustc.edu.cn/' }
      ] };
    } },
    libraryBooking: { agenda: () => load('reservation', 'West room') },
    hsLibrary: { agenda: () => load('reservation', 'High-tech room') } });
  t.after(() => { personal.close(); reconnect.resolve(); });

  const results = await Promise.all([personal.agenda(week(next)), personal.agenda(week(next))]);
  assert.ok(results.every(result => result.syncing && result.schoolEntries[0].title === 'Next course'));
  assert.equal(recoveries, 1);
  assert.deepEqual(seen, []);
  reconnect.resolve();
  await settle();
  assert.deepEqual(seen.sort(), ['BB deadline', 'High-tech room', 'West room']);
  const restored = await personal.agenda(week(next));
  assert.equal(restored.syncing, false);
  assert.deepEqual(restored.schoolEntries.map(({ title }) => title), ['Next course', 'High-tech room', 'West room']);
  assert.deepEqual(restored.assignments.open.map(({ title }) => title), ['BB deadline']);
});

test('BB local completions survive missing snapshot rows, but never appear in another term', async t => {
  const { dir } = setup(t);
  const school = {
    status: () => ({ state: 'connected' }), ownsCachedData: () => true, isLive: () => true,
    credentialStatus: async () => ({ enabled: false }),
    semesterAgenda: () => ({ ...schedule, semesterName, selectedCourses:{codes:['001007'],names:['Course A'],complete:true} }),
    sliceAgenda: (snapshot, { from, through }) => ({
      ...snapshot, entries: snapshot.entries.filter(row => row.date >= from && row.date <= through)
    })
  };
  const base = [
    { id: 'bb_1:1', title: 'Current submitted', courseTitle: 'Course A', dueAt: `${first}T09:00:00+08:00`,
      date: first, time: '09:00', submitted: true, status: 'historical_attempt_present', url: 'https://www.bb.ustc.edu.cn/' },
    { id: 'bb_1:2', title: 'Current local', courseTitle: 'Course A', dueAt: `${first}T10:00:00+08:00`,
      date: first, time: '10:00', submitted: false, status: 'not_submitted', url: 'https://www.bb.ustc.edu.cn/' }
  ];
  let items = base;
  let semesterName = schedule.semesterName;
  let scope;
  const personal = createAccountData({ dir, school, youth: { read: async () => empty },
    bb: { agenda: async value => { scope = value; return { state: 'ok', complete: true, term: scope.term, items }; } },
    createExams: cache => ({ snapshot: snapshotOptions => cache.refresh('exams', async () => empty, snapshotOptions) }) });
  t.after(() => personal.close());

  let view = await personal.agenda({ ...week(first), refresh: true });
  assert.equal(scope.term,'2026FA');
  assert.deepEqual(scope.courseCodes,['001007']);
  assert.deepEqual(scope.courseNames,['Course A']);
  assert.deepEqual(view.assignments.open.map(row => row.id), ['bb_1:2']);
  assert.equal(personal.mutateAssignment({ action: 'complete', id: 'bb_1:2' }).status, 'completed');
  view = await personal.agenda(week(first));
  assert.deepEqual(view.assignments.completed.map(row => row.id).sort(), ['bb_1:1', 'bb_1:2']);

  items = [base[0]];
  view = await personal.agenda({ ...week(first), refresh: true });
  assert.deepEqual(view.assignments.completed.map(row => row.id), ['bb_1:2', 'bb_1:1']);
  assert.equal(view.assignments.open.length, 0);

  semesterName = '2027年春季学期';
  items = [];
  view = await personal.agenda({ ...week(first), refresh: true });
  assert.deepEqual(view.assignments.completed, []);
});

test('after a BB submission the normal course sync updates only officially submitted tasks', async t => {
  const { dir } = setup(t);
  const todoFile = join(dir, 'bb-todos.json');
  const school = {
    status: () => ({ state: 'connected' }), ownsCachedData: () => true, isLive: () => true,
    credentialStatus: async () => ({ enabled: false }),
    semesterAgenda: () => schedule,
    sliceAgenda: (snapshot, { from, through }) => ({
      ...snapshot, entries: snapshot.entries.filter(row => row.date >= from && row.date <= through)
    })
  };
  let items = [
    { id: 'bb_1:2', title: 'Verified later', courseTitle: 'Course A', dueAt: `${first}T10:00:00+08:00`,
      date: first, time: '10:00', submitted: false, status: 'not_submitted', url: 'https://www.bb.ustc.edu.cn/' },
    { id: 'bb_1:3', title: 'Unknown page', courseTitle: 'Course A', dueAt: `${first}T11:00:00+08:00`,
      date: first, time: '11:00', submitted: false, status: 'unknown', url: 'https://www.bb.ustc.edu.cn/' },
    { id: 'bb_1:4', title: 'Draft page', courseTitle: 'Course A', dueAt: `${first}T12:00:00+08:00`,
      date: first, time: '12:00', submitted: false, status: 'draft_present', url: 'https://www.bb.ustc.edu.cn/' }
  ];
  const options = { dir, school, youth: { read: async () => empty },
    bb: { agenda: async () => ({ state: 'ok', complete: true, term: '2026FA', items }) },
    createExams: cache => ({ snapshot: snapshotOptions => cache.refresh('exams', async () => empty, snapshotOptions) }) };
  let personal = createAccountData(options);
  t.after(() => { personal?.close(); });

  let view = await personal.agenda({ ...week(first), refresh: true });
  assert.deepEqual(view.assignments.open.map(row => row.id), ['bb_1:2', 'bb_1:3', 'bb_1:4']);
  items = [{ ...items[0], submitted: true, status:'historical_attempt_present' },items[1],items[2]];
  personal.refreshAssignments();
  await settle();
  view = await personal.agenda(week(first));
  assert.deepEqual(view.assignments.open.map(row => row.id), ['bb_1:3', 'bb_1:4']);
  assert.deepEqual(view.assignments.completed.map(row => [row.id, row.doneReason]), [['bb_1:2', 'submitted']]);
});

test('a warm owner restart serves cached rows without opening a session check', async t => {
  const { dir, file } = setup(t);
  const now = Date.now();
  const seed = createSnapshotCache(file, { now: () => now });
  await seed.refresh('timetable', () => schedule);
  await seed.refresh('exams', () => empty);
  await seed.refresh('enrolled', () => empty);
  let summaries = 0;
  let agendaReads = 0;
  const school = {
    status: () => ({ state: 'connected' }), ownsCachedData: () => true, isLive: () => false,
    async summary() { summaries++; return { state: 'connected' }; },
    semesterAgenda: () => { agendaReads++; return schedule; },
    sliceAgenda: (snapshot, { from, through }) => ({
      ...snapshot, entries: snapshot.entries.filter(row => row.date >= from && row.date <= through)
    })
  };
  const personal = createAccountData({ dir, now: () => now, school,
    youth: { read: () => empty },
    createExams: cache => ({ snapshot: options => cache.refresh('exams', () => empty, options) }) });
  t.after(() => personal.close());

  const out = await personal.agenda(week(next));
  assert.deepEqual(out.schoolEntries.map(row => row.title), ['Next course']);
  assert.equal(out.syncing, false);
  assert.equal(summaries, 0, 'fresh cached data does not force a cold-start check');
  assert.equal(agendaReads, 0);
});

test('a stale owner restart resumes the saved profile once and refreshes without blocking cached rows', async t => {
  const { dir, file } = setup(t);
  let now = Date.now();
  const seed = createSnapshotCache(file, { now: () => now });
  await seed.refresh('timetable', () => schedule);
  await seed.refresh('exams', () => empty);
  await seed.refresh('enrolled', () => empty);
  now += 7 * 60 * 60_000;
  let live = false;
  let summaries = 0;
  let agendaReads = 0;
  const school = {
    status: () => ({ state: 'connected' }), ownsCachedData: () => true, isLive: () => live,
    async summary() { summaries++; live = true; return { state: 'connected' }; },
    semesterAgenda: () => { agendaReads++; return schedule; },
    sliceAgenda: (snapshot, { from, through }) => ({
      ...snapshot, entries: snapshot.entries.filter(row => row.date >= from && row.date <= through)
    })
  };
  const personal = createAccountData({ dir, now: () => now, school,
    youth: { read: () => empty },
    createExams: cache => ({ snapshot: options => cache.refresh('exams', () => empty, options) }) });
  t.after(() => personal.close());

  const out = await personal.agenda(week(next));
  assert.deepEqual(out.schoolEntries.map(row => row.title), ['Next course']);
  assert.equal(out.syncing, true);
  assert.equal(summaries, 1, 'the saved profile is verified once');
  assert.equal(agendaReads, 0, 'the response never waits for that verification');
  await settle();
  assert.equal(agendaReads, 1, 'the resumed live session refreshes the stale timetable');
  const second = await personal.agenda(week(next));
  assert.equal(summaries, 1);
  assert.equal(second.syncing, false);
});

test('a supplements-only cold start keeps cached Blackboard items without a timetable snapshot', async t => {
  const { dir, file } = setup(t);
  const seed = createSnapshotCache(file);
  await seed.refresh('assignments-by-term', () => ({
    state: 'ok', complete: true, term: '2026FA', items: [{
      id: 'bb_1:1', title: 'Cached deadline', date: first, time: '12:00',
      dueAt: `${first}T12:00:00+08:00`, courseTitle: 'Demo', url: 'https://www.bb.ustc.edu.cn/'
    }]
  }));
  const school = {
    status: () => ({ state: 'connected' }), ownsCachedData: () => true, isLive: () => true,
    async summary() { return { state: 'connected' }; },
    semesterAgenda: () => ({ state: 'pending', reason: 'auto' }),
    sliceAgenda: snapshot => snapshot
  };
  const personal = createAccountData({ dir, school, youth: { read: () => empty },
    bb: { agenda: () => ({ state: 'pending', reason: 'auto' }) },
    createExams: cache => ({ snapshot: () => cache.refresh('exams', () => empty) }) });
  t.after(() => personal.close());

  const out = await personal.agenda(week(first));
  assert.equal(out.assignments.term, '2026FA');
  assert.equal(out.assignments.state, 'ok');
  assert.deepEqual(out.assignments.open.map(row => row.title), ['Cached deadline']);
});

test('selected courses fall back to the owned disk snapshot when a cold-start refresh cannot authenticate', async t => {
  const { dir, file } = setup(t);
  let now = Date.now();
  const seed = createSnapshotCache(file, { now: () => now });
  await seed.refresh('timetable', () => ({ ...schedule, selectedCourses: [{ id: 'c1', title: 'Cached course' }] }));
  now += 7 * 60 * 60_000;
  const school = {
    status: () => ({ state: 'expired' }), ownsCachedData: () => true, isLive: () => false,
    semesterAgenda: () => ({ state: 'expired' }),
    sliceAgenda: snapshot => snapshot
  };
  const personal = createAccountData({ dir, now: () => now, school, youth: { read: () => empty },
    createExams: cache => ({ snapshot: options => cache.refresh('exams', () => empty, options) }) });
  t.after(() => personal.close());

  assert.deepEqual(await personal.selectedCourses(), [{ id: 'c1', title: 'Cached course' }]);
});
