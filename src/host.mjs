import { join } from 'node:path';
import { CampusInputError, MAX_ICS, openCampus } from './state.mjs';
import { createSchool } from './school.mjs';

export const inject = ['profileContext'];
export function apply(ctx) {
  const dir = join(ctx.profileContext.dir, 'ustc-campus');
  const campus = openCampus(dir);
  const school = createSchool({ dir });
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
        const value = await dispatch(campus, school, body.op, body.data ?? {});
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
    case 'agenda': return campus.agenda(data);
    case 'import': return campus.importCalendar(data);
    case 'forget': return campus.forgetCalendar(data);
    case 'feed': return campus.queryFeed(data);
    case 'refresh': return campus.refresh({ force: data.force === true }).then(() => campus.queryFeed(data));
    case 'materials': return campus.lookup(data.query);
    case 'save': return campus.saveEvent(data);
    case 'school-status': return school.status();
    case 'school-login': return school.login();
    case 'school-summary': return school.summary();
    default: throw new CampusInputError('未知的校园操作');
  }
}
