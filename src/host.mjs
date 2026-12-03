import { join } from 'node:path';
import { CampusInputError, MAX_ICS, openCampus } from './state.mjs';
import { createSchool } from './school.mjs';
import { localMidnight } from './calendar.mjs';
import { createSchoolVault } from './school-vault.mjs';
import { createYouth, YOUTH_SERVICE } from './youth.mjs';
import { shanghaiEpoch } from './public-fetch.mjs';
import { createYouthActions } from './youth-actions.mjs';
import { BbError, createBb } from './bb.mjs';
import { createBbActions, openBbSession } from './bb-actions.mjs';
import { createGrades, GradesError } from './grades.mjs';
import { createLibrarySpaces } from './library-spaces.mjs';
import { createLibraryBooking } from './library-booking.mjs';
import { createHsLibrary } from './hs-library.mjs';
import { createExams, ExamsError } from './exams.mjs';
import { createCampusTransit } from './campus-transit.mjs';
import { approvalFailure, approvalText } from './approval.mjs';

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

async function readBbMaterials(request, type) {
  const parts=await readBoundedBody(request,BB_UPLOAD_LIMIT);
  let form;
  try { form=await new Response(new Blob(parts),{headers:{'content-type':type}}).formData(); }
  catch { throw new CampusInputError('无法解析附件表单'); }
  const files=form.getAll('files');
  if (!files.length || files.length>10 || files.some(file=>typeof file==='string'||file.size===0)
    || files.reduce((sum,file)=>sum+file.size,0)>50*1024*1024) throw new CampusInputError('请选择 1–10 个非空附件，总计最多 50 MiB');
  return {
    id:form.get('id'), comment:form.get('comment')??'', resubmit:form.get('resubmit')==='on', allowLate:form.get('allowLate')==='on',
    files:await Promise.all(files.map(async file=>({filename:file.name,data:Buffer.from(await file.arrayBuffer())})))
  };
}

export const inject = ['profileContext'];
export function apply(ctx) {
  const dir = join(ctx.profileContext.dir, 'ustc-campus');
  const campus = openCampus(dir);
  const school = createSchool({ dir, vault:createSchoolVault(dir) });
  const bb = createBb({dataDir:join(dir,'bb'),withSchoolContext:school.withSchoolContext,connectReadSession:openBbSession});
  const bbActions=createBbActions({bb});
  const youth = createYouth({withSchoolContext:school.withSchoolContext});
  const youthActions = createYouthActions({withSchoolContext:school.withSchoolContext});
  const grades = createGrades({withSchoolContext:school.withSchoolContext});
  const librarySpaces = createLibrarySpaces({withSchoolContext:school.withSchoolContext});
  const libraryBooking = createLibraryBooking({withSchoolContext:school.withSchoolContext,dataDir:dir});
  const hsLibrary = createHsLibrary({withSchoolContext:school.withSchoolContext});
  const exams = createExams({withSchoolContext:school.withSchoolContext});
  const transit = createCampusTransit();
  const libraryApprovals = new Map();
  let accountSignal = new AbortController();
  const youthWeeks = new Map();
  let youthEnrollingCache = { at: 0, items: [], source: null, inFlight: null };
  let cachedSchoolCourseTitles = [];
  let accountEpoch = 0;
  function invalidateAccountData() {
    accountEpoch++;
    accountSignal.abort();
    accountSignal = new AbortController();
    schoolWeeks.clear();
    examWeeks.clear();
    youthWeeks.clear();
    youthEnrollingCache = { at: 0, items: [], source: null, inFlight: null };
    cachedSchoolCourseTitles = [];
    bbActions.clear();
    libraryApprovals.clear();
    hsLibrary.clear();
  }
  function parseHoldDateTime(raw) {
    if (typeof raw !== 'string') return { date: null, time: null, epoch: null };
    const m = raw.trim().match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})(?::(\d{2}))?$/);
    if (!m) return { date: null, time: null, epoch: null };
    const [y, mo, d] = m[1].split('-').map(Number);
    const [h, mi] = m[2].split(':').map(Number);
    const epoch = shanghaiEpoch(y, mo, d, h, mi, m[3] ? Number(m[3]) : 0);
    return { date: m[1], time: m[2], epoch };
  }
  async function getYouthEnrollingFeed(forceRefresh = false) {
    if (school.status().state !== 'connected') {
      return { extraItems: [], extraSources: [] };
    }
    const nowMs = Date.now();
    if (!forceRefresh && youthEnrollingCache.source && nowMs - youthEnrollingCache.at < 5 * 60_000) {
      return { extraItems: youthEnrollingCache.items, extraSources: [youthEnrollingCache.source] };
    }
    if (youthEnrollingCache.inFlight) return youthEnrollingCache.inFlight;
    const epoch = accountEpoch;
    youthEnrollingCache.inFlight = youth.listActivities({ mode: 'enrolling', page: 1, pageSize: 50 })
      .then((res) => {
        if (epoch !== accountEpoch || !res || res.state !== 'ok' || !Array.isArray(res.activities)) {
          return { extraItems: youthEnrollingCache.items, extraSources: youthEnrollingCache.source ? [youthEnrollingCache.source] : [] };
        }
        const items = res.activities.map((act) => {
          const st = parseHoldDateTime(act.holdStart);
          const et = parseHoldDateTime(act.holdEnd);
          const timeStr = st.time ? (et.time ? `${st.time}-${et.time}` : st.time) : null;
          return {
            id: `youth-enrolling:${act.id}`,
            youthItemId: act.id,
            source: 'youth-enrolling',
            category: 'activity',
            intent: 'activity',
            requiresRegistration: true,
            title: act.title,
            url: YOUTH_SERVICE,
            date: st.date,
            time: timeStr,
            location: act.location ?? null,
            start: st.epoch,
            end: et.epoch,
            secondClassroom: true,
            organizer: act.organizer ?? null,
            enrollmentRatio: act.enrollmentRatio ?? null,
            remainingSlots: act.remainingSlots ?? null,
            hours: act.hours ?? null,
            registered: act.registered ?? null,
            reason: '',
            past: false
          };
        });
        const source = {
          id: 'youth-enrolling',
          label: '青春科大 · 报名中二课',
          category: 'activity',
          fetchedAt: Date.now(),
          error: null
        };
        youthEnrollingCache = { at: Date.now(), items, source, inFlight: null };
        return { extraItems: items, extraSources: [source] };
      })
      .catch(() => ({
        extraItems: youthEnrollingCache.items,
        extraSources: youthEnrollingCache.source ? [youthEnrollingCache.source] : []
      }))
      .finally(() => {
        if (youthEnrollingCache) youthEnrollingCache.inFlight = null;
      });
    return youthEnrollingCache.inFlight;
  }
  function youthAgenda(from, through, refresh=false) {
    const key = `${from}/${through}`;
    const cached = youthWeeks.get(key);
    if (cached && (!cached.finished || (!refresh && Date.now() - cached.at < 5 * 60_000))) return cached.request;
    if (youthWeeks.size >= 8) youthWeeks.delete(youthWeeks.keys().next().value);
    const entry = { at: Date.now(), finished:false, request: youth.read({from,through}).then(result => {
      entry.finished = true;
      if (youthWeeks.get(key) === entry && !result.complete) youthWeeks.delete(key);
      return result;
    }) };
    youthWeeks.set(key,entry);
    return entry.request;
  }
  const schoolWeeks = new Map();
  const examWeeks = new Map();
  function examWeek(from, through, refresh) {
    const key=`${from}/${through}`;
    const cached=examWeeks.get(key);
    if(!refresh && cached && Date.now()-cached.at<5*60_000) return cached.request;
    if(examWeeks.size>=8) examWeeks.delete(examWeeks.keys().next().value);
    const request=exams.read({from,through}).catch(error=>{
      if(examWeeks.get(key)?.request===request) examWeeks.delete(key);
      return {state:error?.code==='not_connected'||error?.code==='authentication_required'?'not_connected':'unavailable',complete:false,entries:[]};
    });
    examWeeks.set(key,{at:Date.now(),request});
    return request;
  }
  async function schoolWeek(from, through, refresh = false) {
    const status = school.status();
    if (status.state === 'pending') return {schoolEntries:[],state:'pending',complete:false};
    if (status.state !== 'connected' && !(await school.credentialStatus()).enabled) return {schoolEntries:[],state:status.state,complete:false};
    const key = `${from}/${through}`;
    const cached = schoolWeeks.get(key);
    if(status.state==='connected' && !refresh && cached && Date.now() - cached.at < 5 * 60_000) return cached.request;
    if (schoolWeeks.size >= 8) schoolWeeks.delete(schoolWeeks.keys().next().value);
    const request = school.agenda({from,through}).then(out => {
      if(out.state!=='ok' && schoolWeeks.get(key)?.request === request) schoolWeeks.delete(key);
      if(out.state==='ok' && Array.isArray(out.entries)) {
        const titles = out.entries.map(e => typeof e?.title === 'string' ? e.title.trim() : '').filter(Boolean);
        if (titles.length > 0) cachedSchoolCourseTitles = [...new Set([...cachedSchoolCourseTitles, ...titles])].slice(0, 40);
      }
      const state = school.status().state === 'pending' ? 'pending' : out.state;
      return {schoolEntries:out.entries,state,complete:out.complete};
    });
    schoolWeeks.set(key,{at:Date.now(),request}); return request;
  }
  async function readBooking(read) {
    const epoch=accountEpoch;
    const result=await read();
    if(epoch!==accountEpoch) throw new CampusInputError('学校账号已切换，请重新查询。');
    return result;
  }
  async function prepareBooking(data) {
    const result=await readBooking(()=>libraryBooking.prepare(data));
    if(result.state!=='ready') return result;
    for(const [id,item] of libraryApprovals) if(item.expiry<=Date.now()) libraryApprovals.delete(id);
    const message='等待本人确认，尚未提交。';
    libraryApprovals.set(result.planId,{plan:result.plan,digest:result.digest,expiry:Date.parse(result.plan.expiresAt),busy:false,message});
    return {...result,message};
  }
  async function bookingStatus({planId}) {
    const approval=libraryApprovals.get(planId);
    if(approval?.busy) return {state:'busy',planId,message:'正在处理此预约，请勿重复提交。'};
    const result=await readBooking(()=>libraryBooking.status({planId}));
    if(result.state!=='ready') return result;
    if(!approval || libraryApprovals.get(planId)!==approval || approval.expiry<=Date.now()) {
      return {state:'expired',planId,message:'预约草稿已失效，没有提交。请重新核对时段。'};
    }
    return {...result,message:approval.message};
  }
  const reservations=({date})=>readBooking(()=>libraryBooking.reservations({date}));

  async function confirmBooking({planId},approve,signal) {
    const draft=await bookingStatus({planId});
    if(draft.state!=='ready') return draft;
    const approval=libraryApprovals.get(planId);
    if(!approval || approval.expiry<=Date.now()) return bookingStatus({planId});
    if(approval.busy) return {state:'busy',planId,message:'正在处理此预约，请勿重复提交。'};
    const approvalSignal=AbortSignal.any([signal,accountSignal.signal]);
    const p=approval.plan;
    approval.busy=true;
    try {
      const decision=await approve('library',[
        `场地：西区图书馆 · ${approvalText(p.resource.devName)}`,
        `位置：${approvalText(p.resource.labName||'未提供')}`,
        `时段：${p.begin} 至 ${p.end}（北京时间）`,
        `人数：${p.people}（含本人）`,
        `其他参加者：${p.participants.map(approvalText).join('、')||'无'}`,
        `用途：${approvalText(p.purpose)}`
      ].join('\n'),approvalSignal);
      if(approvalSignal.aborted || libraryApprovals.get(planId)!==approval || approval.expiry<=Date.now()) {
        return {state:'expired',planId,message:'确认已失效，没有提交。'};
      }
      if(decision!=='approved') {
        approval.message=approvalFailure(decision);
        return {state:decision,planId,requestSent:false,message:approval.message};
      }
      try {
        return await libraryBooking.confirm({planId,digest:approval.digest,authorized:true},approvalSignal);
      } finally { libraryApprovals.delete(planId); }
    } finally { approval.busy=false; }
  }

  async function dispatchOwner(op,data) {
    if(op==='agenda-local') return campus.agenda(data);
    if(op==='agenda') {
      const epoch = accountEpoch;
      const local=campus.agenda(data);
      const refresh = data.refresh === true;
      const schoolData=await schoolWeek(data.from,data.through,refresh);
      const secondary = {state:'not_connected',complete:false,entries:[]};
      const [enrollment, examData] = schoolData.state==='ok'
        ? await Promise.all([youthAgenda(data.from,data.through,refresh),examWeek(data.from,data.through,refresh)])
        : [secondary,secondary];
      if (epoch !== accountEpoch) {
        const unavailable={state:'not_connected',complete:false};
        return { ...local,school:{state:school.status().state,complete:false},exams:unavailable,youth:unavailable };
      }
      const schoolEntries=[...schoolData.schoolEntries,...examData.entries,...(enrollment.state==='ok' ? enrollment.entries : [])];
      const merged=schoolEntries.length ? campus.agenda(data,{schoolEntries}) : local;
      return {...merged, school:{state:schoolData.state,complete:schoolData.complete}, exams:{state:examData.state,complete:examData.complete}, youth:{state:enrollment.state,complete:enrollment.complete,verifiedCount:enrollment.entries.length}};
    }
    if(op==='item-mutate' && data.action==='remove' && typeof data.id==='string' && /^(?:school|youth)_/.test(data.id)) {
      const epoch = accountEpoch;
      localMidnight(data.date);
      const rows=await schoolWeek(data.date,data.date);
      const enrollment=data.id.startsWith('youth_') ? await youthAgenda(data.date,data.date) : {entries:[]};
      const examData=rows.state==='ok' && data.id.startsWith('school_') && !rows.schoolEntries.some(row=>row.id===data.id) ? await examWeek(data.date,data.date,false) : {entries:[]};
      if(epoch!==accountEpoch) throw new CampusInputError('学校账号已切换，请重新打开日程');
      return campus.mutateItem(data,{schoolEntries:[...rows.schoolEntries,...examData.entries,...enrollment.entries],includeSchool:true});
    }
    if(op==='item-find') return campus.findItems(data,{includeSchool:true});
    if(op==='item-mutate') return campus.mutateItem(data,{includeSchool:true});
    if(op==='school-logout') { invalidateAccountData(); return school.logout(); }
    if(op==='school-login') {
      if(data.manual===true && school.status().state!=='pending') invalidateAccountData();
      return school.login({manual:data.manual===true});
    }
    if(op==='school-credentials-save') {
      const result = await school.saveCredentials(data);
      if (result.saved) invalidateAccountData();
      return result;
    }
    if(op==='bb-requests') return bbActions.list();
    if(op==='bb-status') return bbActions.status(data.id);
    if(op==='grade-terms') return grades.terms();
    if(op==='grade-read') return grades.read(data);
    if(op==='school-exams') return exams.read(data);
    if(op==='campus-shuttle') return transit.read(data);
    if(op==='library-space-categories') return librarySpaces.categories();
    if(op==='library-space-availability') return librarySpaces.availability(data);
    if(op==='library-booking-prepare') return prepareBooking(data);
    if(op==='library-booking-status') return bookingStatus(data);
    if(op==='library-booking-reservations') return reservations(data);
    if(op==='library-booking-unresolved') return readBooking(libraryBooking.unresolved);
    if(op==='feed') {
      const extra = await getYouthEnrollingFeed(false);
      return campus.queryFeed({ ...data, courseTitles: cachedSchoolCourseTitles, ...extra });
    }
    if(op==='refresh') {
      const [_, extra] = await Promise.all([
        campus.refresh({ force: data.force === true }),
        getYouthEnrollingFeed(data.force === true)
      ]);
      return campus.queryFeed({ ...data, courseTitles: cachedSchoolCourseTitles, ...extra });
    }
    if(op==='feed-feedback') return campus.recordFeedFeedback(data);
    if(op==='feed-profile') return campus.feedProfile();
    if(op==='feed-custom-list') return campus.listCustomFeeds();
    if(op==='feed-custom-add') {
      const added = campus.addCustomFeed(data);
      await campus.refresh({ force: false }).catch(() => {});
      return { ...added, subscriptions: campus.listCustomFeeds() };
    }
    if(op==='feed-custom-remove') return { ...campus.removeCustomFeed(data), subscriptions: campus.listCustomFeeds() };
    return dispatch(campus,school,op,data);
  }
  ctx.provide('ustcCampus', {
    ...campus,
    cachedCourseTitles: () => [...cachedSchoolCourseTitles],
    getExtraFeedData: (force = false) => getYouthEnrollingFeed(force)
  });
  ctx.provide('ustcSchool', school);
  ctx.provide('ustcBb', {listCourses:bb.listCourses,listAssignments:bb.listAssignments,inspectAssignment:bb.inspectAssignment,request:bbActions.request,status:bbActions.status,
    confirm:(data,approve,signal)=>bbActions.confirm(data,approve,AbortSignal.any([signal,accountSignal.signal])),
    submitDirect:(data,signal)=>bbActions.submitDirect(data,signal?AbortSignal.any([signal,accountSignal.signal]):accountSignal.signal)});
  ctx.provide('ustcGrades', grades);
  ctx.provide('ustcLibrarySpaces', librarySpaces);
  ctx.provide('ustcLibraryBooking',{prepare:prepareBooking,status:bookingStatus,reservations,confirm:confirmBooking});
  ctx.provide('ustcHsLibrary', {
    categories: hsLibrary.categories,
    availability: hsLibrary.availability,
    reservations: hsLibrary.reservations,
    prepareBooking: hsLibrary.prepareBooking,
    prepareCancel: hsLibrary.prepareCancel,
    status: hsLibrary.status,
    confirm: (data, approve, signal) => hsLibrary.confirm(data, approve, AbortSignal.any([signal, accountSignal.signal]))
  });
  ctx.provide('ustcYouth', youth);
  ctx.provide('ustcYouthActions', {
    prepareEnroll: youthActions.prepareEnroll,
    prepareCancel: youthActions.prepareCancel,
    status: youthActions.status,
    confirm: (data, approve, signal) => youthActions.confirm(data, approve, AbortSignal.any([signal, accountSignal.signal]))
  });
  ctx.provide('ustcExams', exams);
  ctx.provide('ustcTransit', transit);
  ctx.effect(() => async () => { accountSignal.abort(); campus.close(); await school.close(); });
  ctx.inject(['connection'], scope => scope.connection.fetch.register({
    path: '/api/ustc-campus', methods: ['POST'], requestBody: 'streaming',
    async fetch(request) {
      const headers = { 'cache-control': 'no-store' };
      const type = request.headers.get('content-type') ?? '';
      try {
        if(type.split(';',1)[0].trim().toLowerCase()==='multipart/form-data') {
          const data=await readBbMaterials(request,type);
          return Response.json({value:await bbActions.prepare(data)}, {headers});
        }
        if(type.split(';',1)[0].trim().toLowerCase()!=='application/json') {
          return Response.json({ error: '支持 JSON 请求或 BB 附件表单' }, {status:415,headers});
        }
        const parts=await readBoundedBody(request,MAX_ICS * 6 + 4096);
        let body;
        try { body = JSON.parse(Buffer.concat(parts).toString('utf8')); }
        catch { throw new CampusInputError('无法解析 JSON 请求'); }
        if (!body || typeof body !== 'object' || (body.data != null && typeof body.data !== 'object')) throw new CampusInputError('请求格式无效');
        const value = await dispatchOwner(body.op, body.data ?? {});
        return Response.json({ value }, { headers });
      } catch (error) {
        if (error instanceof CampusInputError || error instanceof BbError || error instanceof GradesError || error instanceof ExamsError) return Response.json({ error: error.message }, { status: 400, headers });
        if (error?.code === 'SCHOOL_NOT_CONNECTED') return Response.json({ error: '请先连接学校账号' }, { status: 409, headers });
        return Response.json({ error: '校园操作失败；请检查本地存储或稍后重试' }, { status: 500, headers });
      }
    },
  }));
}

function dispatch(campus, school, op, data) {
  switch (op) {
    case 'import': return campus.importCalendar(data);
    case 'forget': return campus.forgetCalendar(data);
    case 'feed': return campus.queryFeed(data);
    case 'refresh': return campus.refresh({ force: data.force === true }).then(() => campus.queryFeed(data));
    case 'materials': return campus.lookup(data.query);
    case 'save': return campus.saveEvent(data);
    case 'school-status': return school.status();
    case 'school-summary': return school.summary();
    case 'school-credential-status': return school.credentialStatus();
    case 'school-credentials-forget': return school.forgetCredentials();
    default: throw new CampusInputError('未知的校园操作');
  }
}
