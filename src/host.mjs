import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { createAutomaticFeedback } from './automatic-feedback.mjs';
import { observeDesktop } from './desktop-feedback.mjs';
import { openOnboarding } from './onboarding.mjs';
import { openCampus } from './state.mjs';
import { MAX_ICS } from './local-agenda.mjs';
import { createAccountLifecycle } from './account-lifecycle.mjs';
import { createFeedProfile } from './feed-profile.mjs';
import { createLibraryApprovals } from './library-approvals.mjs';
import { createSchool } from './school.mjs';
import { localMidnight } from './calendar.mjs';
import { createSchoolVault } from './school-vault.mjs';
import { createYouth, localTime } from './youth.mjs';
import { createAccountData } from './account-data.mjs';
import { submitYouthWorkInChat } from './youth-work-chat.mjs';
import { createYouthWorks } from './youth-works.mjs';
import { createYouthActions } from './youth-actions.mjs';
import { BbError, createBb } from './bb.mjs';
import { createBbActions } from './bb-actions.mjs';
import { BbTodoError } from './bb-todos.mjs';
import { createGrades, GradesError } from './grades.mjs';
import { createLibrarySpaces } from './library-spaces.mjs';
import { createLibraryBooking } from './library-booking.mjs';
import { createHsLibrary } from './hs-library.mjs';
import { createExams, ExamsError } from './exams.mjs';
import { createCampusTransit } from './campus-transit.mjs';
import { createTrainingPlan } from './training-plan.mjs';
import { createPlanner } from './planning.mjs';
import { CAMPUS_API_VERSION, createExtensionRuntime } from './ext-runtime.mjs';
import { createExtensionHost } from './ext-host.mjs';
import { createSchoolRequest } from './school-request.mjs';
import { createPluginMarket } from './plugin-market.mjs';
import { createPluginInstaller } from './plugin-installer.mjs';
import { createPluginState } from './plugin-state.mjs';
import { getBuiltinPlugin, ownerPluginOfHostOp } from './builtin-plugins.mjs';
import { createUpdater, readPackageInfo } from './updater.mjs';
import { CampusInputError, classifyError, makeFault } from './faults.mjs';

const BB_UPLOAD_LIMIT = 51 * 1024 * 1024;

async function readBoundedBody(request, limit) {
  const reader = request.body?.getReader();
  if (!reader) throw new CampusInputError('请求为空');
  const parts = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > limit) throw new CampusInputError('请求太大');
      parts.push(value);
    }
  } finally { await reader.cancel().catch(()=>{}); }
  return parts;
}

async function readMaterials(request, type) {
  const work = request.headers.get('x-campus-upload') === 'youth-work';
  const limit = (work ? 300 : 50) * 1024 * 1024;
  const parts=await readBoundedBody(request, work ? limit + 1024 * 1024 : BB_UPLOAD_LIMIT);
  let form;
  try { form=await new Response(new Blob(parts),{headers:{'content-type':type}}).formData(); }
  catch { throw new CampusInputError('无法解析附件表单'); }
  const files=form.getAll('files');
  const retainExisting = work && form.get('retainExisting') === 'true';
  if (form.has('retainExisting') && (!retainExisting || files.length || form.getAll('retainExisting').length !== 1)) {
    throw new CampusInputError('保留原附件时不能上传新文件');
  }
  if ((!files.length && !retainExisting) || files.length>10 || files.some(file=>typeof file==='string'||file.size===0)
    || files.reduce((sum,file)=>sum+file.size,0)>limit) throw new CampusInputError(`请选择 1–10 个非空附件，总计最多 ${work ? 300 : 50} MiB`);
  if (work) {
    if (form.get('op') !== 'youth-work-submit' || form.get('confirmed') !== 'true') throw new CampusInputError('请核对并确认提交作品');
    return { work: true, channel: 'desktop', retainExisting, planId: form.get('planId'), worksName: form.get('worksName'),
      files: await Promise.all(files.map(async file => ({ filename: file.name, mimeType: file.type, data: Buffer.from(await file.arrayBuffer()) }))) };
  }
  if (form.has('op')) throw new CampusInputError('附件用途不匹配');
  return {
    id:form.get('id'), comment:form.get('comment')??'', resubmit:form.get('resubmit')==='on', allowLate:form.get('allowLate')==='on',
    files:await Promise.all(files.map(async file=>({filename:file.name,data:Buffer.from(await file.arrayBuffer())})))
  };
}

export const inject = ['profileContext'];
export function apply(ctx, config) {
  const dir = join(ctx.profileContext.dir, 'ustc-campus');
  const onboarding = openOnboarding(dir);
  const { setAccountOwner, ...campus } = openCampus(dir);
  const feedback = createAutomaticFeedback({ dir, version: readPackageInfo().version, run: config?.feedbackRun });
  const { observeFault, observeCheck } = feedback;
  const account = createAccountLifecycle({
    clearDrafts() {
      bbActions.clear();
      booking.clear();
      hsLibrary.clear();
      youthActions.clear();
      youthWorks.clear();
      refreshedWorks.clear();
    },
    clearPersonalData() {
      try { setAccountOwner(null); }
      finally {
        profile.clear();
        personal.invalidate();
        extHost._notifyInvalidated();
      }
    }
  });
  const { read: readForAccount, refreshOnVerified } = account;
  const school = createSchool({ dir, observeCheck, vault: createSchoolVault(dir),
    invalidateAccountData: account.invalidate,
    onAccountVerified: (ownerKey) => {
      setAccountOwner(ownerKey);
      if (ownerKey) extHost._notifyVerified();
    } });
  // Session counters are local to this Host. Never expose the school owner key.
  const desktopStatus = status => ({ ...status, accountEpoch: account.currentEpoch(), sessionVersion: school.sessionVersion() });
  setAccountOwner(school.feedAccountKey());
  const schoolRequest = createSchoolRequest({ withSchoolRequest: school.withSchoolRequest });
  const pluginState = createPluginState({ dir });
  const bb = createBb({ withSchoolContext: school.withSchoolRequest, withSchoolPage: school.withSchoolPage });
  const bbActions = createBbActions({ bb, dataDir: dir, owner: () => pluginState.isBuiltinEnabled('blackboard') ? school.feedAccountKey() : null,
    accountLabel: () => `学校账号（本机标识 ${createHash('sha256').update(school.feedAccountKey()).digest('hex').slice(0, 8)}）` });
  const youth = createYouth({withSchoolContext:school.withSchoolRequest});
  const youthWorks = createYouthWorks({ withSchoolContext: school.withSchoolRequest });
  const youthActions = createYouthActions({withSchoolContext:school.withSchoolRequest});
  const libraryBooking = createLibraryBooking({withSchoolContext:school.withSchoolPage,dataDir:dir});
  const hsLibrary = createHsLibrary({withSchoolContext:school.withSchoolRequest});
  const extRuntime = createExtensionRuntime();
  let extHost;
  const personal = createAccountData({ dir, observeCheck, school, youth, bb, libraryBooking, hsLibrary,
    currentEpoch: account.currentEpoch,
    isPluginEnabled: pluginState.isBuiltinEnabled,
    externalAgendaSources: () => extHost?.agendaSources.list() ?? [],
    onYouthRegistrations: campus.syncYouthRegistrationSnapshot,
    createExams: cache => createExams({ observeCheck, currentEpoch: account.currentEpoch, withSchoolContext: school.withSchoolRequest, cache }) });
  const { exams } = personal;
  const pluginMarket = createPluginMarket({ dir, listConnectedPlugins: () => extRuntime.listPlugins() });
  const pluginInstaller = createPluginInstaller({
    ctx,
    dir,
    pluginMarket,
    pluginState,
    listConnectedPlugins: () => extRuntime.listPlugins(),
    enabled: config?.selfUpdate !== false
  });
  const updater = config?.selfUpdate === false ? null : createUpdater({
    ctx,
    dir,
    beforeReplace: () => {
      extHost?._notifyBeforeReplace();
      return school.prepareReplacement();
    }
  });
  const localOps = new Map([
    ['onboarding-get', onboarding.get], ['onboarding-set', onboarding.set],
    ['feedback-preferences', feedback.preferences], ['feedback-set', feedback.setPreference],
    ['ext-plugins', () => ({ apiVersion: CAMPUS_API_VERSION, plugins: extRuntime.listPlugins() })],
    ['plugin-state', () => pluginState.snapshot()],
    ['plugin-toggle', (data) => pluginInstaller.toggle(data)],
    ['plugin-market', async (data) => pluginInstaller.enrichMarket(await pluginMarket.load({ force: data?.force === true }))],
    ['plugin-install', (data) => pluginInstaller.install(data)],
    ['plugin-remove', (data) => pluginInstaller.remove(data)],
    ['plugin-info', updater?.desktopInfo ?? (() => ({ ...readPackageInfo(), selfUpdate: false }))]
  ]);
  if (updater) {
    localOps.set('plugin-set-beta', updater.setBeta);
    localOps.set('plugin-check-update', updater.checkUpdate);
    localOps.set('plugin-apply-update', updater.applyUpdate);
    localOps.set('plugin-rollback', updater.rollback);
  }
  const grades = createGrades({observeCheck, currentEpoch: account.currentEpoch, withSchoolContext:school.withSchoolRequest, cache:personal.cache});
  const librarySpaces = createLibrarySpaces({withSchoolContext:school.withSchoolPage});
  const trainingPlan = createTrainingPlan({
    withSchoolContext: school.withSchoolRequest,
    readGrades: async () => {
      const state = school.status().state;
      if (state !== 'connected' && state !== 'pending' && !school.ownsCachedData()) {
        return { state: 'not_connected' };
      }
      try {
        return await grades.read({ trainTypeId: 1, includeDetails: true });
      } catch (error) {
        if (error?.code === 'not_found') return { state: 'not_applicable' };
        throw error;
      }
    },
    readSelectedCourses: personal.selectedCourses,
    currentEpoch: account.currentEpoch
  });
  const transit = createCampusTransit({ dir });
  const booking = createLibraryApprovals({ libraryBooking, account,
    refresh: date => personal.refreshReservations('west', date) });
  const profile = createFeedProfile({
    campus, school, personal, transit, trainingPlan, account,
    sourceLabels: () => extHost?.profile.allSourceLabels() ?? {},
    externalFeedSources: () => extHost?.feedSources.list() ?? []
  });
  const { reconcileIdentity, refreshIdentity, readFeedProfile, recordFeedFeedback, queryFeed, refreshFeed } = profile;
  extHost = createExtensionHost({
    runtime: extRuntime,
    campus,
    profile,
    personal,
    school,
    account,
    grades,
    exams,
    trainingPlan,
    youth,
    bb,
    transit,
    schoolRequest,
    isExternalEnabled: pluginState.isExternalEnabled
  });

  function verifiedYouth(result) {
    const accountKey = school.feedAccountKey();
    if (accountKey && Number.isFinite(result.verifiedAt)) {
      const { itemId, title, holdStart, holdEnd, seriesKey } = result.plan;
      if (result.action === 'cancel') {
        campus.cancelYouthRegistration({ accountKey, itemId, verifiedAt: result.verifiedAt });
      } else if (result.action === 'enroll') {
        campus.syncYouthRegistrationSnapshot({ accountKey, complete: false, readAt: result.verifiedAt,
          items: [{ itemId, title, start: localTime(holdStart)?.epoch, end: localTime(holdEnd)?.epoch, seriesKey }] });
      }
    }
    personal.refreshEnrollment();
  }

  function prepareYouthAction({ action, itemId }) {
    const prepare = action === 'enroll' ? youthActions.prepareEnroll : action === 'cancel' ? youthActions.prepareCancel : null;
    if (!prepare) throw new CampusInputError('请选择报名或取消报名。');
    return readForAccount(() => prepare({ itemId, channel: 'desktop' }), '学校账号已切换，请重新准备。');
  }

  function confirmYouthAction({ planId, digest }) {
    return readForAccount(() => refreshOnVerified(
      youthActions.confirm({ planId, digest, channel: 'desktop' }, undefined, account.signal), verifiedYouth
    ), '学校账号已切换，无法继续核对此计划。');
  }

  const refreshedWorks = new Set();
  function workResult(result) {
    if (result.state === 'verified' && !refreshedWorks.has(result.planId)) {
      refreshedWorks.add(result.planId);
      if (refreshedWorks.size > 32) refreshedWorks.delete(refreshedWorks.values().next().value);
      personal.refreshEnrollment();
    }
    return result;
  }

  async function submitBb(operation) {
    const result = await readForAccount(() => operation(account.signal));
    if (result.state === 'submitted') personal.refreshAssignments();
    return result;
  }

  function canUseDemo() {
    return !school.ownsCachedData() && school.status().state === 'signed_out';
  }

  function assertBuiltinOpEnabled(op) {
    const ownerId = ownerPluginOfHostOp(op);
    if (ownerId && !pluginState.isBuiltinEnabled(ownerId)) {
      const name = getBuiltinPlugin(ownerId)?.name || ownerId;
      throw new CampusInputError(`内置模块「${name}」已在「插件」页关闭，请先开启后再试。`);
    }
  }

  async function dispatchOwner(op,data) {
    const localOp = localOps.get(op);
    if (localOp) return localOp(data);
    assertBuiltinOpEnabled(op);
    if(op==='agenda-local') return campus.agenda({ ...data, includeDemo: false });
    if(op==='demo-agenda') {
      if (!canUseDemo()) throw new CampusInputError('示例日程只在未登录学校账号时使用。');
      if (typeof data.enabled !== 'boolean') throw new CampusInputError('请选择导入或移除示例日程。');
      return campus.setDemoAgenda(data.enabled);
    }
    if(op==='agenda') {
      campus.validateAgendaRange(data.from, data.through);
      const epoch = account.currentEpoch();
      const { schoolEntries, ...metadata } = await personal.agenda(data);
      if (epoch === account.currentEpoch()) refreshIdentity();
      const accountState = school.status().state;
      const demoAvailable = accountState === 'signed_out' && !school.ownsCachedData();
      const range = { from: data.from, through: data.through, includeDemo: demoAvailable };
      if (epoch !== account.currentEpoch()) {
        const unavailable = { state: 'not_connected', complete: false };
        return { ...campus.agenda(range), localTasks: campus.localTaskBoard(), demoAvailable, accountState, school: { state: accountState, complete: false },
          exams: unavailable, assignments: { ...unavailable, open: [], completed: [] }, reservations: { count: 0, complete: false },
          youth: { ...unavailable, verifiedCount: 0 }, stale: false, syncing: false, cachedAt: null };
      }
      const youthTasks = campus.visibleYouthTasks(metadata.youth.tasks);
      return { ...campus.agenda(range, { schoolEntries, youthTasks: metadata.youth.tasks }), localTasks: campus.localTaskBoard(),
        ...metadata, youth: { ...metadata.youth, tasks: youthTasks }, demoAvailable, accountState };
    }
    if(op==='bb-todo') {
      const epoch = account.currentEpoch();
      const result = personal.mutateAssignment(data);
      if(epoch!==account.currentEpoch()) throw new CampusInputError('学校账号已切换，请重新打开日程');
      return result;
    }
    if(op==='item-mutate' && data.action==='remove' && typeof data.id==='string' && /^(?:school|youth|library)_/.test(data.id)) {
      const epoch = account.currentEpoch();
      localMidnight(data.date);
      const { schoolEntries, youth } = await personal.agenda({ from: data.date, through: data.date });
      if(epoch!==account.currentEpoch()) throw new CampusInputError('学校账号已切换，请重新打开日程');
      return campus.mutateItem(data,{schoolEntries,youthTasks:youth.tasks,includeSchool:true});
    }
    if(op==='item-find') return campus.findItems(data,{includeSchool:true});
    if(op==='item-mutate') return campus.mutateItem(data,{includeSchool:true});
    if (op === 'school-install-browser') {
      if (data.confirm !== true) throw new CampusInputError('请先确认下载专用 Chromium');
      if (school.status().canInstallBrowser !== true) throw new CampusInputError('请先重新核对浏览器状态');
      return school.installBrowser();
    }
    if (op === 'school-status') return desktopStatus(school.status());
    if (op === 'school-summary') {
      const checked = await school.summary();
      return desktopStatus(checked.state === 'expired' ? school.status() : checked);
    }
    if (op === 'school-logout') return desktopStatus(await school.logout());
    if(op==='school-login') {
      const result = await school.login({ manual: data.manual === true });
      refreshIdentity();
      return desktopStatus(result);
    }
    if (op === 'bb-login') return desktopStatus(await school.openBlackboardLogin());
    if(op==='school-credentials-save') return school.saveCredentials(data);
    if (op === 'bb-requests') return bbActions.list().filter(row => row.id === data.id);
    if (op === 'bb-decide') return submitBb(signal => bbActions.decide(data, signal));
    if (op === 'grade-terms') return readForAccount(() => grades.terms({ force: data.force === true }));
    if (op === 'grade-read') return readForAccount(() => grades.read(data));
    if(op==='plan-read') {
      const opened = trainingPlan.read({ planId: data?.planId });
      refreshIdentity(() => opened);
      return opened;
    }
    if (op === 'school-exams') return readForAccount(() => exams.read(data));
    if(op==='campus-shuttle') return transit.read({ ...data, autoResolve: true });
    if(op==='library-space-categories') return librarySpaces.categories();
    if(op==='library-space-availability') return librarySpaces.availability(data);
    if(op==='library-booking-prepare') return booking.prepare(data);
    if(op==='library-booking-status') return booking.status(data);
    if(op==='library-booking-reservations') return booking.reservations(data);
    if(op==='library-booking-unresolved') return readForAccount(libraryBooking.unresolved);
    if(op==='youth-detail') return readForAccount(() => youth.getActivityDetail({ itemId: data.itemId }));
    if(op==='youth-list') {
      const { mode, keyword, page, pageSize } = data;
      return readForAccount(() => youth.listActivities({ mode, keyword, page, pageSize }));
    }
    if(op==='youth-credits') return readForAccount(() => youth.readCredits({ page: data.page, pageSize: data.pageSize }));
    if(op==='youth-work-prepare') return readForAccount(() => youthWorks.prepare({ itemId: data.itemId, mode: data.mode, channel: 'desktop' }));
    if(op==='youth-work-status') return workResult(await readForAccount(() => youthWorks.status({ planId: data.planId })));
    if(op==='youth-prepare') return prepareYouthAction(data);
    if(op==='youth-status') return readForAccount(() => refreshOnVerified(youthActions.status({ planId: data.planId }), verifiedYouth));
    if(op==='youth-confirm') return confirmYouthAction(data);
    if(op==='feed') return queryFeed({ ...data, searchChannel: 'feed' });
    if(op==='refresh') {
      await refreshFeed({ force: data.force === true });
      return queryFeed({ ...data, recordSearch: false });
    }
    if(op==='feed-feedback') return recordFeedFeedback(data);
    if(op==='feed-profile') return readFeedProfile();
    if(op==='feed-profile-identity') return profile.changeIdentity(data);
    if(op==='feed-tune') {
      if (data.action !== 'undo') throw new CampusInputError('请通过对话工具调整单个话题。');
      return campus.undoFeedTopicAdjustment(data);
    }
    if(op==='feed-custom-list') return campus.listCustomFeeds();
    if(op==='feed-custom-add') {
      const added = campus.addCustomFeed(data);
      await campus.refresh({ force: false }).catch(() => {});
      return { ...added, subscriptions: campus.listCustomFeeds() };
    }
    if(op==='feed-custom-remove') return { ...campus.removeCustomFeed(data), subscriptions: campus.listCustomFeeds() };
    return dispatch(campus,school,op,data);
  }
  const plan = createPlanner({
    async readAgenda({from,through,refresh}) {
      campus.validateAgendaRange(from,through);
      const {schoolEntries,...metadata} = await personal.agenda({from,through,refresh},{waitForSources:true});
      const youthTasks = campus.visibleYouthTasks(metadata.youth.tasks);
      return {...campus.agenda({from,through},{schoolEntries, youthTasks: metadata.youth.tasks}), ...metadata,
        youth: { ...metadata.youth, tasks: youthTasks }};
    },
  });
  ctx.provide('ustcCampus', {
    ...campus, observeFault,
    plan:(name,args) => readForAccount(()=>plan(name,args)),
    agenda: data => campus.agenda({ ...data, includeDemo: data?.includeDemo === true && canUseDemo() }),
    queryFeed,
    feedProfile: readFeedProfile,
    refresh: refreshFeed,
    isPluginEnabled: pluginState.isBuiltinEnabled,
    pluginState: pluginState.snapshot,
    onPluginStateChange: pluginState.onChange
  });
  ctx.provide('ustcCampusExt', extHost);
  const { withSchoolPage, withSchoolRequest, ...publicSchool } = school;
  ctx.provide('ustcSchool', { ...publicSchool, async agenda(data) {
    campus.validateAgendaRange(data?.from, data?.through);
    return personal.timetableFor(data);
  } });
  ctx.provide('ustcBb', {listCourses:bb.listCourses,listAssignments:bb.listAssignments,inspectAssignment:bb.inspectAssignment,request:bbActions.request,
    submitDirect: (data, approve, callerSignal) => submitBb(signal => bbActions.submitDirect(data,
      callerSignal ? AbortSignal.any([signal, callerSignal]) : signal, approve)) });
  ctx.provide('ustcGrades', grades);
  ctx.provide('ustcLibrarySpaces', librarySpaces);
  ctx.provide('ustcLibraryBooking', { prepare: booking.prepare, status: booking.status,
    reservations: booking.reservations, confirm: booking.confirm });
  ctx.provide('ustcHsLibrary', {
    categories: hsLibrary.categories,
    availability: hsLibrary.availability,
    reservations: hsLibrary.reservations,
    prepareBooking: hsLibrary.prepareBooking,
    prepareCancel: hsLibrary.prepareCancel,
    status: data => refreshOnVerified(hsLibrary.status(data), () => personal.refreshReservations('hs')),
    confirm: (data, approve, signal) => refreshOnVerified(
      hsLibrary.confirm(data, approve, AbortSignal.any([signal, account.signal])), () => personal.refreshReservations('hs'))
  });
  ctx.provide('ustcYouth', youth);
  ctx.provide('ustcYouthActions', {
    submitWork: (data, approve, signal) => readForAccount(() => submitYouthWorkInChat(
      youthWorks, data, approve, AbortSignal.any([signal, account.signal]))).then(workResult),
    workStatus: data => readForAccount(() => youthWorks.status(data)).then(workResult),
    prepareEnroll: youthActions.prepareEnroll,
    prepareCancel: youthActions.prepareCancel,
    status: data => refreshOnVerified(youthActions.status(data), verifiedYouth),
    confirm: (data, approve, signal) => refreshOnVerified(
      youthActions.confirm(data, approve, AbortSignal.any([signal, account.signal])), verifiedYouth)
  });
  ctx.provide('ustcExams', exams);
  ctx.provide('ustcTransit', transit);
  ctx.effect(() => async () => {
    extHost.close();
    account.close();
    const feedbackClosed = feedback.close();
    personal.close();
    campus.close();
    await Promise.all([school.close(), feedbackClosed]);
  });
  ctx.inject(['connection'], scope => scope.connection.fetch.register({
    path: '/api/ustc-campus', methods: ['POST'], requestBody: 'streaming',
    async fetch(request) {
      const headers = { 'cache-control': 'no-store' };
      const type = request.headers.get('content-type') ?? '';
      const epoch = account.currentEpoch();
      let operation;
      const observe = (value, error) => {
        if (operation && epoch === account.currentEpoch()) observeDesktop(observeFault, operation, value, error);
      };
      try {
        if(type.split(';',1)[0].trim().toLowerCase()==='multipart/form-data') {
          const data=await readMaterials(request,type);
          if (epoch !== account.currentEpoch()) throw new CampusInputError('学校账号已切换，未提交。');
          operation = data.work ? 'youth-work-submit' : 'bb-upload';
          assertBuiltinOpEnabled(operation);
          const value = data.work
            ? workResult(await readForAccount(() => youthWorks.submit(data, account.signal)))
            : await submitBb(signal=>bbActions.upload(data,signal));
          observe(value);
          return Response.json({value}, {headers});
        }
        if(type.split(';',1)[0].trim().toLowerCase()!=='application/json') {
          return Response.json({ error: '支持 JSON 请求或附件表单' }, {status:415,headers});
        }
        const parts=await readBoundedBody(request,MAX_ICS * 6 + 4096);
        let body;
        try { body = JSON.parse(Buffer.concat(parts).toString('utf8')); }
        catch { throw new CampusInputError('无法解析 JSON 请求'); }
        if (!body || typeof body !== 'object' || (body.data != null && typeof body.data !== 'object')) throw new CampusInputError('请求格式无效');
        if (body.op !== 'plugin-check-update' || body.data?.force === true) operation = body.op;
        const value = await dispatchOwner(body.op, body.data ?? {});
        observe(value);
        return Response.json({ value }, { headers });
      } catch (error) {
        if (!(error instanceof BbTodoError)) observe(null, error);
        if (error instanceof GradesError || error instanceof ExamsError) {
          return error.fault
            ? Response.json({ error: error.message, fault: error.fault }, { status: 502, headers })
            : Response.json({ error: error.message, code: error.code }, { status: 400, headers });
        }
        if (error instanceof CampusInputError || error instanceof BbTodoError || (error instanceof BbError && !classifyError(error))) return Response.json({ error: error.message }, { status: 400, headers });
        if (['SCHOOL_NOT_CONNECTED', 'SCHOOL_LOGIN_PENDING', 'SCHOOL_MFA_REQUIRED', 'BB_LOGIN_PENDING', 'BB_MFA_REQUIRED', 'BB_SESSION_EXPIRED'].includes(error?.code)) {
          return Response.json({ error: error.message, code: error.code }, { status: 409, headers });
        }
        return Response.json({
          error: '校园操作失败；请检查本地存储或稍后重试',
          fault: classifyError(error) ?? makeFault('internal', 'host_error')
        }, { status: 500, headers });
      }
    },
  }));
}

function dispatch(campus, school, op, data) {
  switch (op) {
    case 'import': return campus.importCalendar(data);
    case 'forget': return campus.forgetCalendar(data);
    case 'save': return campus.saveEvent(data);
    case 'school-credential-status': return school.credentialStatus();
    case 'school-credentials-forget': return school.forgetCredentials();
    default: throw new CampusInputError('未知的校园操作');
  }
}
