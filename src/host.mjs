import { join } from 'node:path';
import { CampusInputError, MAX_ICS, openCampus } from './state.mjs';
import { createSchool } from './school.mjs';
import { localMidnight } from './calendar.mjs';
import { createSchoolVault } from './school-vault.mjs';

export const inject = ['profileContext'];
export function apply(ctx) {
  const dir = join(ctx.profileContext.dir, 'ustc-campus');
  const campus = openCampus(dir);
  const school = createSchool({ dir, vault:createSchoolVault(dir) });
  const schoolWeeks = new Map();
  async function schoolWeek(from, through, refresh = false) {
    if (school.status().state !== 'connected' && !(await school.credentialStatus()).enabled) return null;
    const key = `${from}/${through}`;
    const cached = schoolWeeks.get(key);
    if (!refresh && cached && Date.now() - cached.at < 5 * 60_000) return cached.request;
    if (schoolWeeks.size >= 8) schoolWeeks.delete(schoolWeeks.keys().next().value);
    const request = school.agenda({from,through}).then(out => {
      const schoolEntries = out.entries;
      if(out.state!=='ok') schoolWeeks.delete(key);
      return {schoolEntries,state:out.state,complete:out.complete};
    });
    schoolWeeks.set(key,{at:Date.now(),request}); return request;
  }
  async function dispatchOwner(op,data) {
    if(op==='agenda') {
      const local=campus.agenda(data,{includePublicActivities:true});
      const schoolData=await schoolWeek(data.from,data.through,data.refreshSchool===true);
      if(!schoolData) return local;
      const merged=campus.agenda(data,{...schoolData,includePublicActivities:true});
      return {...merged,school:{state:schoolData.state,complete:schoolData.complete}};
    }
    if(op==='item-mutate' && data.action==='remove' && typeof data.id==='string' && data.id.startsWith('school_')) {
      localMidnight(data.date);
      const rows=await schoolWeek(data.date,data.date);
      return campus.mutateItem(data,{...rows,includeSchool:true});
    }
    if(op==='item-find') return campus.findItems(data,{includeSchool:true});
    if(op==='item-mutate') return campus.mutateItem(data,{includeSchool:true});
    if(op==='school-logout') { schoolWeeks.clear(); return school.logout(); }
    return dispatch(campus,school,op,data);
  }
  ctx.provide('ustcCampus', campus);
  ctx.provide('ustcSchool', school);
  ctx.effect(() => async () => { campus.close(); await school.close(); });
  ctx.inject(['connection'], scope => scope.connection.fetch.register({
    path: '/api/ustc-campus', methods: ['POST'], requestBody: 'streaming',
    async fetch(request) {
      const headers = { 'cache-control': 'no-store' };
      if (request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
        return Response.json({ error: '需要 JSON 请求' }, { status: 415, headers });
      }
      try {
        const reader = request.body?.getReader();
        if (!reader) throw new CampusInputError('请求为空');
        const parts = []; let bytes = 0;
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            bytes += value.byteLength;
            if (bytes > MAX_ICS * 6 + 4096) throw new CampusInputError('请求太大');
            parts.push(value);
          }
        } finally { await reader.cancel(); }
        let body;
        try { body = JSON.parse(Buffer.concat(parts).toString('utf8')); }
        catch { throw new CampusInputError('无法解析 JSON 请求'); }
        if (!body || typeof body !== 'object' || (body.data != null && typeof body.data !== 'object')) throw new CampusInputError('请求格式无效');
        const value = await dispatchOwner(body.op, body.data ?? {});
        return Response.json({ value }, { headers });
      } catch (error) {
        if (error instanceof CampusInputError) return Response.json({ error: error.message }, { status: 400, headers });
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
    case 'school-login': return school.login({manual:data.manual===true});
    case 'school-summary': return school.summary();
    case 'school-credential-status': return school.credentialStatus();
    case 'school-credentials-save': return school.saveCredentials(data);
    case 'school-credentials-forget': return school.forgetCredentials();
    default: throw new CampusInputError('未知的校园操作');
  }
}
