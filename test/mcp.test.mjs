import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { connect as netConnect } from 'node:net';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

import {
  apply,
  buildMcpRegistration,
  inject,
  createCampusPipe,
  createHostHandlers,
  normalizeSchoolStatus
} from '../src/mcp-host.mjs';
import { createBb } from '../src/bb.mjs';
import { createBbActions } from '../src/bb-actions.mjs';
import { createFake } from './fixtures/bb-browser.mjs';
import { parseCalendar } from '../src/calendar.mjs';
import { openCampus } from '../src/state.mjs';
import { createAccountData } from '../src/account-data.mjs';
import { createCampusTransit } from '../src/campus-transit.mjs';
import { createPlanner } from '../src/planning.mjs';
import { GradesError } from '../src/grades.mjs';
import { createExams, EXAM_SOURCE, ExamsError } from '../src/exams.mjs';
import { parseLocalResultLink, youthActivityLink, YOUTH_SIGNUP_LINK } from '../src/result-links.mjs';

const SERVER_SOURCE = 'https://jw.ustc.edu.cn/for-std/course-table';

function tempDir(t, prefix = 'dsh-campus-mcp-test-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function seedPublicData(dir) {
  const now = Date.now();
  writeFileSync(
    join(dir, 'feed.json'),
    JSON.stringify({
      version: 1,
      sources: {
        news: {
          items: [
            {
              id: 'news:/info/1055/123.htm',
              source: 'news',
              title: '测试公开新闻',
              url: 'https://news.ustc.edu.cn/info/1055/123.htm',
              date: '2026-12-01',
              time: null,
              location: null,
              start: null,
              end: null
            }
          ],
          fetchedAt: now,
          error: null
        },
        lug: { items: [], fetchedAt: now, error: null }
      }
    }),
    'utf8'
  );
  writeFileSync(
    join(dir, 'materials.json'),
    JSON.stringify({
      version: 1,
      index: {
        data: {
          courses: [{ code: '001046', name: '数值分析', has_resources: true }]
        },
        fetchedAt: now,
        error: null
      },
      courses: {
        '001046': {
          data: {
            schema_version: 1,
            code: '001046',
            name: '数值分析',
            resources: [
              {
                id: 'resource-1',
                title: '公开资料索引条目',
                type: 'notes',
                locations: [
                  {
                    source_id: 'ustc-mirror',
                    access: 'open',
                    page_url: 'https://twinjades.github.io/USTC_Study_Materials_Navigation/',
                    download_url: 'https://twinjades.github.io/USTC_Study_Materials_Navigation/'
                  }
                ]
              }
            ]
          },
          fetchedAt: now,
          error: null
        }
      }
    }),
    'utf8'
  );
}

function fakeContext(dir, summary, extra = {}) {
  const cleanups = [];
  const registrations = [];
  return {
    cleanups,
    registrations,
    ctx: {
      profileContext: { dir },
      ustcSchool: extra.school ?? { summary },
      ustcCampus: extra.campus,
      ustcBb: extra.bb,
      ustcGrades: extra.grades,
      ustcLibrarySpaces: extra.library,
      ustcLibraryBooking: extra.libraryBooking,
      ustcHsLibrary: extra.hsLibrary,
      ustcYouth: extra.youth,
      ustcYouthActions: extra.youthActions,
      ustcExams: extra.exams,
      ustcTransit: extra.transit,
      effect(fn) {
        const dispose = fn();
        cleanups.push(dispose);
        return dispose;
      },
      mcpManager: {
        register(name, entry) {
          registrations.push({ name, entry });
        }
      }
    }
  };
}

function clientEnv(entry) {
  const base = {
    PATH: process.env.PATH ?? '',
    SystemRoot: process.env.SystemRoot ?? '',
    TEMP: process.env.TEMP ?? tmpdir(),
    TMP: process.env.TMP ?? tmpdir()
  };
  return { ...base, ...entry.env };
}

async function connect(t, entry) {
  const transport = new StdioClientTransport({
    command: entry.command,
    args: entry.args,
    cwd: entry.cwd,
    env: clientEnv(entry),
    stderr: 'pipe'
  });
  const client = new Client({ name: 'campus-mcp-test', version: '0.0.0' });
  await client.connect(transport);
  t.after(async () => {
    try {
      await client.close();
    } catch {
      /* already gone */
    }
  });
  return client;
}

function parseText(result) {
  assert.equal(result.isError, undefined);
  assert.ok(Array.isArray(result.content));
  assert.equal(result.content[0]?.type, 'text');
  return JSON.parse(result.content[0].text);
}

async function registrationFor(t, summary, extra = {}) {
  const profile = tempDir(t);
  const { ctx, registrations, cleanups } = fakeContext(profile, summary, extra);
  await apply(ctx);
  t.after(async () => {
    for (const cleanup of cleanups.reverse()) {
      try {
        await cleanup();
      } catch {
        /* ignore */
      }
    }
  });
  assert.equal(registrations.length, 1);
  const { name, entry } = registrations[0];
  assert.equal(name, 'ustc_campus');
  assert.equal(entry.transport, 'stdio');
  assert.ok(entry.env.CAMPUS_MCP_DATA_DIR);
  return entry;
}

test('school status exposes only fixed safe keys and never timetable fields', async (t) => {
  const entry = await registrationFor(t, async () => ({
    state: 'connected',
    count: 3,
    timetable: [{ title: 'SECRET COURSE', room: 'SECRET ROOM', teacher: 'SECRET TEACHER' }],
    message: 'SECRET UPSTREAM MESSAGE',
    source: 'https://evil.example/',
    token: 'SECRET TOKEN'
  }));

  const client = await connect(t, entry);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((tool) => tool.name).sort(), [
    'calendar_edit',
    'calendar_list',
    'calendar_trash',
    'campus_public_search',
    'course_reviews',
    'school_timetable',
    'school_timetable_status'
  ]);
  const statusTool = tools.find((tool) => tool.name === 'school_timetable_status');
  assert.equal(statusTool.annotations?.readOnlyHint, true);
  assert.deepEqual(statusTool.inputSchema.properties ?? {}, {});

  const result = await client.callTool({ name: 'school_timetable_status', arguments: {} });
  const status = parseText(result);
  assert.deepEqual(Object.keys(status).sort(), ['count', 'message', 'source', 'status']);
  assert.equal(status.status, 'ok');
  assert.equal(status.count, 3);
  assert.equal(status.source, SERVER_SOURCE);
  assert.ok(status.message.length > 0);
  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes('SECRET'), false);
  assert.equal(serialized.includes('evil.example'), false);
});

test('BB MCP 仅交付桌面复查链接，拒绝零上传，断线后重复调用只读核对', async t => {
  const dir = tempDir(t), file = join(dir, 'a.pdf');
  writeFileSync(file, 'synthetic');
  const {context, sim} = createFake();
  const bb = createBb({ withSchoolContext: fn => fn({ request:context.request }), withSchoolPage: fn => fn(context) });
  const actions = createBbActions({bb, dataDir:dir, owner:()=> 'owner-a'});
  const client = await connect(t, await registrationFor(t, null, {bb:actions}));
  const call = async () => parseText(await client.callTool({name:'bb_submit_assignment', arguments:{
    courseId:'_1_1', contentId:'_2_1', filePaths:[file], comment:'private comment'
  }}));
  for (const decision of ['reject','approve']) {
    const result = await call();
    const [draft] = actions.list();
    assert.equal(result.state,'stopped_before_write');
    assert.equal(parseLocalResultLink(result.review.url).bbId,draft.id);
    assert.ok(!JSON.stringify(result).includes(draft.challenge));
    assert.doesNotMatch(JSON.stringify(result),/a\.pdf|private comment/);
    assert.equal(sim.files?.length ?? 0,0);
    assert.equal(sim.posts,0);
    sim.disconnect = true;
    const receipt = await actions.decide({id:draft.id,challenge:draft.challenge,decision});
    assert.equal(receipt.state,decision==='reject'?'stopped_before_write':'uncertain');
  }
  sim.history = false;
  const retry = await call();
  assert.equal(retry.state,'uncertain');
  assert.equal(retry.review.kind,'official_record_page');
  assert.equal(sim.posts,1);
  assert.deepEqual(actions.list(),[]);
});

test('BB MCP 仅回传结果与作业，手选准备单只回传校园页链接', async t => {
  const id = '38e82d1f-9b11-4da8-8a20-36ab17482a8f';
  const calls=[];
  const listCalls=[];
  const inspectCalls=[];
  const submitCalls=[];
  const assignment={courseId:'_1_1',contentId:'_2_1',title:'合成作业',reviewUrl:'https://www.bb.ustc.edu.cn/webapps/assignment/uploadAssignment?course_id=_1_1&content_id=_2_1&mode=view'};
  const entry=await registrationFor(t,async()=>null,{bb:{
    listCourses:async()=>({courses:[{id:'_1_1',title:'合成课程'}]}),
    listAssignments:async args=>{listCalls.push(args);return {courseId:args.courseId,assignments:[{contentId:'_2_1',submissionState:args.checkStatus?'not_submitted':'not_checked'}]};},
    inspectAssignment:async args=>{inspectCalls.push(args);return {courseId:args.courseId,contentId:args.contentId,title:'合成作业',reviewUrl:assignment.reviewUrl,pageKind:'upload_form',submissionState:'not_submitted',submitted:false};},
    request:async args=>{calls.push(args);return {id,assignment,state:'awaiting_materials',message:'尚未提交，请在校园页选择附件。',busy:false,filePaths:['D:/tmp/private.pdf']};},
    submitDirect:async args=>{submitCalls.push(args);return args.comment==='pending'
      ? {state:'reported',message:'已收到受理回执，官方记录尚未复查。',assignment}
      : {state:'submitted',message:'已提交到 Blackboard。',assignment,filePaths:args.filePaths,preparation:{state:'verified',result:{newAttemptId:'_3_1',submittedAtText:'10:00'}}};}
  }});
  const client=await connect(t,entry);
  const names=(await client.listTools()).tools.map(x=>x.name);
  assert(names.includes('bb_request_submission'));
  assert(names.includes('bb_inspect_assignment'));
  assert(names.includes('bb_submit_assignment'));
  assert.equal(names.includes('bb_submission_status'),false);
  const direct=parseText(await client.callTool({name:'bb_submit_assignment',arguments:{courseId:'_1_1',contentId:'_2_1',filePaths:['D:/tmp/lab.pdf']}}));
  assert.deepEqual(direct,{
    state:'submitted',
    message:'已提交到 Blackboard。',
    assignment,
    review:{kind:'official_record_page',label:'在 Blackboard 查看该作业和提交记录',url:assignment.reviewUrl}
  });
  const reported=parseText(await client.callTool({name:'bb_submit_assignment',arguments:{courseId:'_1_1',contentId:'_2_1',filePaths:['D:/tmp/lab.pdf'],comment:'pending'}}));
  assert.equal(reported.state,'reported');
  assert.equal(reported.message,'已收到受理回执，官方记录尚未复查。');
  assert.deepEqual(reported.assignment,assignment);
  assert.deepEqual(reported.review,{kind:'official_record_page',label:'在 Blackboard 查看该作业和提交记录',url:assignment.reviewUrl});
  assert.deepEqual(reported.report?.args,{mode:'automatic',tool:'bb_submit_assignment',kind:'uncertain'});
  assert.match(reported.report.instruction,/已回复受理.*不要重交/);
  assert.deepEqual(submitCalls,[
    {courseId:'_1_1',contentId:'_2_1',filePaths:['D:/tmp/lab.pdf'],comment:'',resubmit:false,allowLate:false},
    {courseId:'_1_1',contentId:'_2_1',filePaths:['D:/tmp/lab.pdf'],comment:'pending',resubmit:false,allowLate:false}
  ]);
  const listed=parseText(await client.callTool({name:'bb_list_assignments',arguments:{courseId:'_1_1',checkStatus:true}}));
  assert.equal(listed.assignments[0].submissionState,'not_submitted');
  assert.deepEqual(listCalls,[{courseId:'_1_1',checkStatus:true}]);
  const inspected=parseText(await client.callTool({name:'bb_inspect_assignment',arguments:{courseId:'_1_1',contentId:'_2_1'}}));
  assert.equal(inspected.submissionState,'not_submitted');
  assert.equal(inspected.review.url,assignment.reviewUrl);
  assert.deepEqual(inspectCalls,[{courseId:'_1_1',contentId:'_2_1',includeAttachmentNames:false}]);
  const reply=parseText(await client.callTool({name:'bb_request_submission',arguments:{courseId:'_1_1',contentId:'_2_1'}}));
  assert.deepEqual(reply,{
    id,
    assignment,
    state:'awaiting_materials',
    message:'尚未提交，请在校园页选择附件。',
    review:{kind:'local',label:'在校园页选择 BB 作业附件',url:`https://ustc-campus.invalid/bb/${id}`}
  });
  assert.deepEqual(calls,[{courseId:'_1_1',contentId:'_2_1'}]);
});

test('school grades default to summary and library occupancy does not imply bookability over stdio', async t => {
  const entry=await registrationFor(t,async()=>null,{
    grades:{terms:async()=>({semesters:[{id:10,name:'合成学期'}]}),read:async({semesterId,includeDetails=false})=>({state:'ok',semesterId,overview:{passedCredits:4},grades:includeDetails?[{courseName:'合成课程'}]:[],detailsOmitted:!includeDetails})},
    library:{categories:async()=>({state:'ok',items:[{kindId:100_000_007,kindName:'合成研讨室'}]}),availability:async({date,kindId})=>({state:'ok',date,kindId,items:[{devName:'合成空间',occupied:[],occupancyKnown:false}]})}
  });
  const client=await connect(t,entry);
  const terms=parseText(await client.callTool({name:'school_grade_terms',arguments:{}}));
  const summary=parseText(await client.callTool({name:'school_grades',arguments:{semesterId:terms.semesters[0].id}}));
  assert.deepEqual(summary,{state:'ok',semesterId:10,overview:{passedCredits:4},grades:[],detailsOmitted:true,
    review:{kind:'official_portal',label:'打开教务成绩单核对',url:'https://jw.ustc.edu.cn/for-std/grade/sheet'}});
  const details=parseText(await client.callTool({name:'school_grades',arguments:{semesterId:10,includeDetails:true}}));
  assert.equal(details.grades[0].courseName,'合成课程');
  const categories=parseText(await client.callTool({name:'library_space_categories',arguments:{}}));
  const resources=parseText(await client.callTool({name:'library_space_availability',arguments:{date:'2026-12-03',kindId:categories.items[0].kindId}}));
  assert.deepEqual(resources.items,[{devName:'合成空间',occupied:[],occupancyKnown:false}]);
  assert.equal((await client.callTool({name:'library_space_availability',arguments:{date:'2026-12-03',kindId:0}})).isError,true);
});

test('venue chat requests only prepare, and report official records separately from authorization', async t=>{
  const planId='04558de0-9fa5-4287-a740-bf780073ee95';
  const date='2026-12-04';
  const input={kindId:1,devId:101,begin:`${date} 14:00`,end:`${date} 15:30`,title:'小组讨论',participants:['private-student']};
  const portal={kind:'official_portal',label:'打开西区图书馆预约系统，查看本人记录',url:'https://ic.lib.ustc.edu.cn/'};
  const plan={date,begin:input.begin,end:input.end,resource:{devName:'合成研讨间'},people:2,participants:input.participants};
  const ready={state:'ready',planId,plan,digest:'private-digest',requestSent:false,message:'等待本人确认，尚未提交。'};
  const calls=[];
  let result=ready;
  const entry=await registrationFor(t,async()=>null,{libraryBooking:{
    prepare:async data=>{calls.push(data);return ready;},
    status:async()=>result,
    reservations:async data=>({state:'ok',date:data.date,items:[result.reservation],review:portal}),
    confirm:async()=>assert.fail('MCP must never confirm')
  }});
  const client=await connect(t,entry);
  const tools=(await client.listTools()).tools.map(x=>x.name);
  assert.deepEqual(tools.filter(name=>/^library_/.test(name)).sort(),['library_booking_status','library_my_reservations','library_request_booking']);
  const request=arguments_=>client.callTool({name:'library_request_booking',arguments:arguments_});
  assert.equal((await request({...input,authorized:true})).isError,true);
  assert.equal(calls.length,0);
  const draft=parseText(await request(input));
  assert.deepEqual(calls,[input]);
  assert.equal(draft.requestSent,false);
  assert.equal(draft.reservation,undefined);
  assert.match(draft.message,/尚未提交/);
  assert.equal(draft.review.url,`https://ustc-campus.invalid/library/${planId}`);
  assert.doesNotMatch(JSON.stringify(draft),/private-digest|private-student/);
  const check=async()=>parseText(await client.callTool({name:'library_booking_status',arguments:{planId}}));
  result={...ready,state:'reported',requestSent:true,accepted:true,review:portal};
  const reported=await check();
  assert.equal(reported.state,'reported');
  assert.equal(reported.reservation,undefined);
  assert.match(reported.message,/已回复受理/);
  assert.match(reported.message,/预约记录/);
  result={...ready,state:'uncertain',requestSent:true,review:portal};
  const uncertain=await check();
  assert.equal(uncertain.reservation,undefined);
  assert.match(uncertain.message,/预约记录/);
  const reservation={id:'official-record-01',status:256};
  result={...result,state:'verified',reservation,message:'已读到本人预约记录；审核状态以校方为准。'};
  const verified=await check();
  assert.deepEqual(verified.reservation,reservation);
  assert.deepEqual(verified.review,portal);
  const records=parseText(await client.callTool({name:'library_my_reservations',arguments:{date}}));
  assert.deepEqual(records.items,[reservation]);
  assert.equal(records.date,date);
});

test('school_exams 读自动：有效会话零确认零校务写并给出来源，过期提示本人登录而非零场', async t => {
  const courseTable = '/for-std/course-table';
  const finalCourseTable = '/for-std/course-table/semester/202601/print-data/9876543';
  const examInfo = '/for-std/exam-arrange/info/9876543';
  const table = `<html><body><table id="exams"><thead><tr>
    <th>课堂号</th><th>考试类型</th><th>课程名称</th><th>日期时间</th><th>考场</th><th>教学楼</th><th>考场所在校区</th><th>考试说明</th>
    </tr></thead><tbody><tr>
    <td>PHYS1004C.05</td><td>期中考试</td><td>合成考试</td><td>2026-09-01 09:00~11:00</td><td>2121</td><td>第二教学楼</td><td>东区</td><td></td>
    </tr></tbody></table></body></html>`;
  const response = (url, { status = 200, body = '', headers = {} } = {}) => ({
    status: () => status, url: () => url, headers: () => headers, text: async () => body, dispose: async () => {}
  });
  let valid = true;
  let writes = 0;
  const gets = [];
  const context = { request: {
    async get(url) {
      const target = new URL(String(url));
      gets.push(target.pathname);
      if (target.pathname === courseTable) {
        return response('https://jw.ustc.edu.cn/for-std/course-table', {
          status: 302, headers: { location: `https://jw.ustc.edu.cn${finalCourseTable}` }
        });
      }
      if (target.pathname === finalCourseTable) {
        return response(`https://jw.ustc.edu.cn${finalCourseTable}`, {
          headers: { 'content-type': 'text/html; charset=utf-8' }, body: '<html><body>course table</body></html>'
        });
      }
      if (target.pathname === examInfo) {
        return response(`https://jw.ustc.edu.cn${examInfo}`, {
          headers: { 'content-type': 'text/html; charset=utf-8' }, body: table
        });
      }
      return response(target.href, { status: 404, body: 'not found' });
    },
    async post() { writes++; throw new Error('exam read must never write'); }
  } };
  const exams = createExams({
    withSchoolContext: async callback => {
      if (!valid) throw Object.assign(new Error('请先登录学校账号'), { code: 'SCHOOL_NOT_CONNECTED' });
      return callback(context);
    }
  });
  const entry = await registrationFor(t, async () => null, { exams });
  const client = await connect(t, entry);
  const tool = (await client.listTools()).tools.find(candidate => candidate.name === 'school_exams');
  assert.equal(tool.annotations?.readOnlyHint, true);
  assert.equal(tool.inputSchema.properties?.confirm, undefined);

  const range = { from: '2026-09-01', through: '2026-09-07' };
  const ok = parseText(await client.callTool({ name: 'school_exams', arguments: range }));
  assert.equal(ok.state, 'ok');
  assert.equal(ok.complete, true);
  assert.equal(ok.source, EXAM_SOURCE);
  assert.deepEqual(ok.entries, [{ title: '合成考试', date: '2026-09-01', startTime: '09:00', endTime: '11:00',
    location: '东区 第二教学楼 2121', examType: '期中考试' }]);
  assert.equal(writes, 0, 'reading exams performs no school write');
  assert.equal(gets.length, 3, 'only the fixed read-only exam requests are made');
  assert.equal(JSON.stringify(ok).includes('9876543'), false);
  assert.equal(JSON.stringify(ok).includes(examInfo), false);
  assert.match(ok.review.url, /jw\.ustc\.edu\.cn\/for-std\/exam-arrange/);

  valid = false;
  const expired = await client.callTool({ name: 'school_exams', arguments: range });
  assert.equal(expired.isError, true);
  assert.match(expired.content[0].text, /登录学校账号/);
  assert.equal(expired.content[0].text.includes('"count":0'), false, 'an expired session is not reported as zero exams');
  assert.equal(expired.content[0].text.includes('"state":"empty"'), false);
  assert.equal(writes, 0);
  assert.equal(gets.length, 3);
});

test('exam and shuttle tools preserve source scope without private fields or a guessed service day', async t => {
  const entry=await registrationFor(t,async()=>null,{
    exams:{read:async ({from,through})=>({state:'ok',from,through,complete:true,entries:[{title:'合成考试',date:from,startTime:'09:00',endTime:'11:00',location:'合成考场',examType:'期末',lessonCode:'private-class',note:'PRIVATE-NOTE'}]})},
    transit:{read:async ({scheduleType})=>scheduleType ? {state:'ok',dayType:scheduleType,departures:[{time:'09:00'}]}:{state:'needs_schedule_type',departures:[],schedules:{workday:{departures:[{time:'09:00'}]},holiday:{departures:[{time:'11:00'}]}}}}
  });
  const client=await connect(t,entry);
  const date='2026-12-03';
  const exams=parseText(await client.callTool({name:'school_exams',arguments:{from:date,through:date}}));
  assert.deepEqual(exams.entries,[{title:'合成考试',date,startTime:'09:00',endTime:'11:00',location:'合成考场',examType:'期末'}]);
  assert.equal((await client.callTool({name:'school_exams',arguments:{from:date,through:'2027-03-01'}})).isError,true);
  const trip={fromCampus:'东区',toCampus:'西区',date};
  const ordinary=parseText(await client.callTool({name:'campus_shuttle',arguments:trip}));
  assert.equal(ordinary.departures,undefined);
  assert.equal(ordinary.schedules.holiday.departures[0].time,'11:00');
  const explicit=parseText(await client.callTool({name:'campus_shuttle',arguments:{...trip,scheduleType:'workday'}}));
  assert.equal(explicit.departures[0].time,'09:00');
  const chineseExplicit=parseText(await client.callTool({name:'campus_shuttle',arguments:{...trip,scheduleType:'工作日'}}));
  assert.equal(chineseExplicit.departures[0].time,'09:00');
  const gaoxin=parseText(await client.callTool({name:'campus_shuttle',arguments:{fromCampus:'中区',toCampus:'高新园区',date,scheduleType:'workday'}}));
  assert.equal(gaoxin.departures[0].time,'09:00');
  const taihu=parseText(await client.callTool({name:'campus_shuttle',arguments:{fromCampus:'东区',toCampus:'太湖路园区',date,scheduleType:'workday'}}));
  assert.equal(taihu.departures[0].time,'09:00');
});

test('MCP keeps the specific form activity link and distinguishes failed ended-list queries', async t => {
  const entry = await registrationFor(t, async () => null, {
    youth: {
      listActivities: async ({ keyword, pageSize }) => ({ state: 'failure', message: '读取已结束活动超时',
        fault: { category: keyword === '千问' && pageSize === 50 ? 'timeout' : 'network', code: 'youth_list_timeout', reportable: true } })
    },
    youthActions: { prepareEnroll: async ({ itemId }) => ({ state: 'requires_portal_form', requestSent: false,
      itemId, title: '活动品牌名', review: youthActivityLink(itemId), portal: YOUTH_SIGNUP_LINK, message: '请本人填写额外报名信息' }) }
  });
  const client = await connect(t, entry);
  const form = parseText(await client.callTool({ name: 'youth_request_enroll', arguments: { itemId: 'slot-01' } }));
  assert.deepEqual(parseLocalResultLink(form.review.url), { youthId: 'slot-01' });
  assert.equal(form.title, '活动品牌名');
  assert.equal(form.requestSent, false);
  assert.match(form.portal.url, /myproject\/SignUp$/);
  const ended = parseText(await client.callTool({ name: 'youth_list_activities', arguments: { mode: 'ended', pageSize: 50, keyword: '千问' } }));
  assert.equal(ended.report.args.kind, 'timeout');
  assert.match(ended.message, /超时/);
  assert.equal(ended.fault, undefined);
});

test('youth MCP tools expose reads and preparation only without direct submit', async t => {
  const planId = '11111111-2222-4333-8444-555555555555';
  const entry = await registrationFor(t, async () => null, {
    youth: {
      listActivities: async ({ mode, keyword }) => ({ state: 'ok', mode, items: [{ id: 'act1', title: keyword || '活动一' }] }),
      getActivityDetail: async ({ itemId }) => ({ state: 'ok', id: itemId, title: '活动一', signInRequired: true }),
      readCredits: async () => ({ state: 'ok', sumScore: 5.5, moduleHours: { 智: 2 }, attendanceRecords: [] })
    },
    youthActions: {
      prepareEnroll: async ({ itemId }) => ({ state: 'ready', planId, action: 'enroll', requestSent: false, plan: { itemId } }),
      prepareCancel: async ({ itemId }) => ({ state: 'ready', planId, action: 'cancel', requestSent: false, plan: { itemId } }),
      status: async () => ({ state: 'verified', planId, action: 'enroll', requestSent: true })
    }
  });
  const client = await connect(t, entry);
  const names = (await client.listTools()).tools.map((x) => x.name);
  for (const expected of ['youth_list_activities', 'youth_activity_detail', 'youth_credits_attendance', 'youth_request_enroll', 'youth_request_cancel', 'youth_action_status']) {
    assert(names.includes(expected), `missing ${expected}`);
  }
  assert(!names.includes('campus_submit_youth_action'), 'DSH-only submit tool must not be exposed via MCP');

  const list = parseText(await client.callTool({ name: 'youth_list_activities', arguments: { mode: 'enrolling', keyword: '宣介' } }));
  assert.equal(list.items[0].title, '宣介');
  assert.match(list.review.url, /young\.ustc\.edu\.cn/);

  const detail = parseText(await client.callTool({ name: 'youth_activity_detail', arguments: { itemId: 'act1' } }));
  assert.equal(detail.signInRequired, true);

  const credits = parseText(await client.callTool({ name: 'youth_credits_attendance', arguments: {} }));
  assert.equal(credits.sumScore, 5.5);

  const enrollDraft = parseText(await client.callTool({ name: 'youth_request_enroll', arguments: { itemId: 'act1' } }));
  assert.equal(enrollDraft.requestSent, false);
  assert.equal(enrollDraft.planId, planId);

  const cancelDraft = parseText(await client.callTool({ name: 'youth_request_cancel', arguments: { itemId: 'act1' } }));
  assert.equal(cancelDraft.action, 'cancel');

  const checked = parseText(await client.callTool({ name: 'youth_action_status', arguments: { planId } }));
  assert.equal(checked.state, 'verified');
});

test('high-tech campus library MCP tools expose reads and preparation only without direct submit', async t => {
  const planId = '22222222-3333-4444-8555-666666666666';
  const entry = await registrationFor(t, async () => null, {
    hsLibrary: {
      categories: async () => ({ state: 'ok', campus: '高新园区图书馆', groups: [{ groupId: 1, name: '学习空间', partitions: [{ partitionId: 38, name: '单人研讨室' }] }] }),
      availability: async ({ groupId, partitionId, date }) => ({ state: 'ok', campus: '高新园区图书馆', groupId, partitionId, date, ruleSummary: '开放时段 07:00–23:00', rooms: [{ resId: 875, name: '510B', availableForSlot: true }] }),
      reservations: async () => ({ state: 'ok', campus: '高新园区图书馆', items: [{ appointmentId: 9001, resourceName: '510B', stateText: '预约成功', cancellable: true }], total: 1 }),
      prepareBooking: async ({ resId, roomCode, date, startTime, endTime }) => ({ state: 'ready', campus: '高新园区图书馆', planId, action: 'book', requestSent: false, plan: { resId, roomCode, date, startTime, endTime } }),
      prepareCancel: async ({ appointmentId }) => ({ state: 'ready', campus: '高新园区图书馆', planId, action: 'cancel', requestSent: false, plan: { appointmentId } }),
      status: async () => ({ state: 'verified', campus: '高新园区图书馆', planId, action: 'book', requestSent: true })
    }
  });
  const client = await connect(t, entry);
  const names = (await client.listTools()).tools.map((x) => x.name);
  for (const expected of ['hs_library_categories', 'hs_library_availability', 'hs_library_my_reservations', 'hs_library_request_booking', 'hs_library_request_cancel', 'hs_library_booking_status']) {
    assert(names.includes(expected), `missing ${expected}`);
  }
  assert(!names.includes('campus_submit_hs_library'), 'DSH-only submit tool must not be exposed via MCP');

  const cats = parseText(await client.callTool({ name: 'hs_library_categories', arguments: {} }));
  assert.equal(cats.groups[0].name, '学习空间');
  assert.match(cats.review.url, /hs\.lib\.ustc\.edu\.cn/);

  const avail = parseText(await client.callTool({ name: 'hs_library_availability', arguments: { groupId: 1, partitionId: 38, date: '2026-12-03', startTime: '14:00', endTime: '16:00' } }));
  assert.equal(avail.rooms[0].name, '510B');

  const mine = parseText(await client.callTool({ name: 'hs_library_my_reservations', arguments: {} }));
  assert.equal(mine.items[0].appointmentId, 9001);

  const bookDraft = parseText(await client.callTool({ name: 'hs_library_request_booking', arguments: { groupId: 1, partitionId: 38, resId: 875, date: '2026-12-03', startTime: '14:00', endTime: '16:00' } }));
  assert.equal(bookDraft.requestSent, false);
  assert.equal(bookDraft.planId, planId);

  const bookByCode = parseText(await client.callTool({ name: 'hs_library_request_booking', arguments: { roomCode: '510B', date: '2026-12-03', startTime: '14:00', endTime: '16:00' } }));
  assert.equal(bookByCode.requestSent, false);
  assert.equal(bookByCode.plan.roomCode, '510B');

  const cancelDraft = parseText(await client.callTool({ name: 'hs_library_request_cancel', arguments: { appointmentId: 9001 } }));
  assert.equal(cancelDraft.action, 'cancel');

  const checked = parseText(await client.callTool({ name: 'hs_library_booking_status', arguments: { planId } }));
  assert.equal(checked.state, 'verified');
});

test('school status degrades to a fixed unavailable/error status without leaking details', async (t) => {
  const broken = await registrationFor(t, async () => {
    throw new Error('upstream SECRET stack detail');
  });
  const brokenClient = await connect(t, broken);
  const errorStatus = parseText(
    await brokenClient.callTool({ name: 'school_timetable_status', arguments: {} })
  );
  assert.equal(errorStatus.status, 'error');
  assert.equal(errorStatus.count, null);
  assert.equal(errorStatus.source, SERVER_SOURCE);
  assert.equal(JSON.stringify(errorStatus).includes('SECRET'), false);

  const offline = await registrationFor(t, async () => ({ status: 'ok', count: 9 }));
  const offlineEntry = { ...offline, env: { ...offline.env } };
  delete offlineEntry.env.CAMPUS_MCP_PIPE;
  const offlineClient = await connect(t, offlineEntry);
  const offlineStatus = parseText(
    await offlineClient.callTool({ name: 'school_timetable_status', arguments: {} })
  );
  assert.equal(offlineStatus.status, 'unavailable');
  assert.equal(offlineStatus.count, null);
});

test('campus_public_search returns verified clickable public links and validates input', async (t) => {
  const dataDir = tempDir(t, 'dsh-campus-mcp-public-');
  seedPublicData(dataDir);
  const registered = await registrationFor(t, async () => ({ status: 'ok', count: 1 }));
  const entry = { ...registered, env: { ...registered.env, CAMPUS_MCP_DATA_DIR: dataDir } };
  const client = await connect(t, entry);
  const { tools } = await client.listTools();
  const searchTool = tools.find((tool) => tool.name === 'campus_public_search');
  assert.ok(searchTool);
  assert.equal(searchTool.annotations?.readOnlyHint, true);
  assert.ok(searchTool.inputSchema.properties.query);
  assert.ok(searchTool.inputSchema.properties.limit);

  const result = await client.callTool({
    name: 'campus_public_search',
    arguments: { keyword: '测试', source: 'news', query: '001046', limit: 5 }
  });
  const payload = parseText(result);
  assert.equal(payload.timezone, 'Asia/Shanghai');
  assert.equal(payload.feed.items.length, 1);
  assert.equal(payload.feed.items[0].url, 'https://news.ustc.edu.cn/info/1055/123.htm');
  assert.equal(payload.feed.items[0].source, 'news');
  assert.equal(payload.materials.status, 'ok');
  assert.equal(payload.materials.resources.length, 1);
  const resource = payload.materials.resources[0];
  assert.match(resource.url, /^https:\/\//);
  assert.match(resource.pageUrl, /^https:\/\//);
  assert.equal(resource.licenseNote, undefined);
  assert.equal(JSON.stringify(payload).includes('schedule'), false);
  assert.equal(JSON.stringify(payload).includes('timetable'), false);

  const queryOnly = parseText(await client.callTool({
    name: 'campus_public_search',
    arguments: { query: '001046' }
  }));
  assert.equal(queryOnly.feed, null);
  assert.equal(queryOnly.materials.resources.length, 1);
  assert.equal(queryOnly.materials.resources[0].licenseNote, undefined);
  assert.match(queryOnly.materials.resources[0].url, /^https:\/\//);

  const invalid = await client.callTool({
    name: 'campus_public_search',
    arguments: { limit: 1000 }
  });
  assert.equal(invalid.isError, true);
});

test('campus_public_search projects cached enrollment fields for youth items', async (t) => {
  const campus = {
    queryFeed: () => ({
      items: [{
        id: 'youth-enrolling:abc123',
        source: 'youth-enrolling',
        category: 'activity',
        intent: 'activity',
        requiresRegistration: true,
        title: '二课活动',
        url: 'https://young.ustc.edu.cn/',
        date: '2026-12-06',
        time: null,
        location: null,
        start: null,
        end: null,
        reason: '二课报名中（已报名 0/130，余 130）',
        past: false,
        enrollment: {
          state: 'cached',
          unit: 'person',
          capacity: 130,
          enrolledCount: 0,
          remainingSlots: 130,
          ratio: '0/130',
          note: '报名人数、人数上限与余量来自列表缓存，可能不是实时数据；报名时以官方校验为准。'
        },
        enrolledCount: 999,
        remainingSlots: 1,
        enrollmentRatio: '999/130'
      }],
      total: 1,
      sources: [{ id: 'youth-enrolling', label: '青春科大 · 报名中二课', category: 'activity', fetchedAt: 1, error: null }]
    })
  };
  const entry = await registrationFor(t, async () => ({ status: 'ok', count: 1 }), { campus });
  const client = await connect(t, entry);
  const payload = parseText(await client.callTool({
    name: 'campus_public_search',
    arguments: { source: 'youth-enrolling' }
  }));
  const [item] = payload.feed.items;
  assert.deepEqual(item.enrollment, {
    state: 'cached',
    unit: 'person',
    capacity: 130,
    enrolledCount: 0,
    remainingSlots: 130,
    ratio: '0/130',
    note: '报名人数、人数上限与余量来自列表缓存，可能不是实时数据；报名时以官方校验为准。'
  });
  assert.equal(item.enrollmentRatio, undefined);
  assert.equal(item.remainingSlots, undefined);
  assert.equal(item.enrolledCount, undefined);
});

test('course_reviews is registered read-only and validates input before any request', async (t) => {
  const entry = await registrationFor(t, async () => ({ status: 'ok', count: 1 }));
  const client = await connect(t, entry);
  const { tools } = await client.listTools();
  const tool = tools.find((candidate) => candidate.name === 'course_reviews');
  assert.ok(tool);
  assert.equal(tool.annotations?.readOnlyHint, true);
  assert.equal(tool.annotations?.openWorldHint, true);
  assert.ok(tool.inputSchema.properties.query);
  assert.ok(tool.inputSchema.properties.teachers);
  assert.ok(tool.inputSchema.properties.courseId);
  assert.equal(tool.inputSchema.properties.source, undefined);

  const missing = await client.callTool({ name: 'course_reviews', arguments: {} });
  assert.equal(missing.isError, true);

  const badLimit = await client.callTool({ name: 'course_reviews', arguments: { query: '数据结构', limit: 50 } });
  assert.equal(badLimit.isError, true);

  const badId = await client.callTool({ name: 'course_reviews', arguments: { courseId: -3 } });
  assert.equal(badId.isError, true);
});

test('campus_public_search and course_reviews honor independent materials and reviews switches', async (t) => {
  const dataDir = tempDir(t, 'dsh-campus-mcp-split-');
  seedPublicData(dataDir);
  const scenarios = [
    { disabled: [], materials: true, reviews: true },
    { disabled: ['materials'], materials: false, reviews: true },
    { disabled: ['reviews'], materials: true, reviews: false },
    { disabled: ['materials', 'reviews'], materials: false, reviews: false }
  ];

  for (const scenario of scenarios) {
    const campus = {
      pluginState: () => ({
        disabledBuiltins: [...scenario.disabled],
        disabledExternals: []
      })
    };
    const registered = await registrationFor(t, async () => ({ status: 'ok', count: 1 }), { campus });
    const entry = { ...registered, env: { ...registered.env, CAMPUS_MCP_DATA_DIR: dataDir } };
    const client = await connect(t, entry);

    const direct = await client.callTool({
      name: 'campus_public_search',
      arguments: { scope: 'materials', query: '001046' }
    });
    if (scenario.materials) {
      const payload = parseText(direct);
      assert.equal(payload.feed, null);
      assert.equal(payload.materials.status, 'ok');
      assert.equal(payload.materials.resources.length, 1);
    } else {
      assert.equal(direct.isError, true);
      assert.match(direct.content[0].text, /也西书架.*关闭/);
    }

    const all = parseText(await client.callTool({
      name: 'campus_public_search',
      arguments: { scope: 'all', keyword: '测试', source: 'news', query: '001046', limit: 5 }
    }));
    assert.equal(all.feed.items.length, 1);
    if (scenario.materials) {
      assert.equal(all.materials.resources.length, 1);
    } else {
      assert.equal(all.materials, null);
      assert.equal(JSON.stringify(all).includes('公开资料索引条目'), false, 'closed materials must not expose cached results');
    }

    const legacyQuery = await client.callTool({
      name: 'campus_public_search',
      arguments: { query: '001046' }
    });
    if (scenario.materials) {
      const payload = parseText(legacyQuery);
      assert.equal(payload.feed, null);
      assert.equal(payload.materials.resources.length, 1);
    } else {
      assert.equal(legacyQuery.isError, true);
      assert.match(legacyQuery.content[0].text, /也西书架.*关闭/);
    }

    const reviews = await client.callTool({ name: 'course_reviews', arguments: {} });
    if (scenario.reviews) {
      assert.equal(reviews.isError, true);
      assert.match(reviews.content[0].text, /请提供课程名\/课程号/);
      assert.equal(reviews.content[0].text.includes('关闭'), false);
    } else {
      assert.equal(reviews.isError, true);
      assert.match(reviews.content[0].text, /评课社区.*关闭/);
    }
  }
});

test('host registration uses a random local pipe, the expected script and safe status transport', async (t) => {
  const profile = tempDir(t);
  let calls = 0;
  const pipe = await createCampusPipe({
    handlers: {
      'school-status': async () => {
        calls += 1;
        return {
          state: 'connected',
          count: 7,
          timetable: [{ title: 'SECRET' }],
          message: 'SECRET'
        };
      }
    }
  });
  t.after(() => pipe.close());

  assert.ok(pipe.address.length > 0);
  assert.ok(pipe.token.length >= 32);
  if (process.platform === 'win32') {
    assert.match(pipe.address, /^\\\\\.\\pipe\\dsh-ustc-campus-/);
  } else {
    assert.equal(pipe.address.startsWith('\\\\'), false);
  }

  const entry = buildMcpRegistration(pipe, join(profile, 'ustc-campus-mcp'));
  assert.equal(entry.transport, 'stdio');
  assert.equal(entry.args.length, 1);
  assert.match(entry.args[0], /[/\\]src[/\\]mcp\.mjs$/);
  assert.equal(entry.env.CAMPUS_MCP_PIPE, pipe.address);
  assert.equal(entry.env.CAMPUS_MCP_IPC_TOKEN, pipe.token);
  assert.equal(entry.env.CAMPUS_MCP_DATA_DIR, join(profile, 'ustc-campus-mcp'));
  assert.notEqual(entry.env.CAMPUS_MCP_DATA_DIR, join(profile, 'ustc-campus'));
  assert.deepEqual(
    Object.keys(entry.env).sort(),
    process.versions.electron && entry.env.ELECTRON_RUN_AS_NODE
      ? ['CAMPUS_MCP_DATA_DIR', 'CAMPUS_MCP_IPC_TOKEN', 'CAMPUS_MCP_PIPE', 'ELECTRON_RUN_AS_NODE']
      : ['CAMPUS_MCP_DATA_DIR', 'CAMPUS_MCP_IPC_TOKEN', 'CAMPUS_MCP_PIPE']
  );
  if (!process.versions.electron) assert.equal(entry.command, process.execPath);

  const client = await connect(t, entry);
  const status = parseText(await client.callTool({ name: 'school_timetable_status', arguments: {} }));
  assert.equal(status.status, 'ok');
  assert.equal(status.count, 7);
  assert.equal(calls, 1);
  assert.equal(JSON.stringify(status).includes('SECRET'), false);
});

test('status pipe rejects a request without its random capability token', async (t) => {
  const pipe = await createCampusPipe({
    handlers: { 'school-status': async () => ({ state: 'connected', count: 99 }) }
  });
  t.after(() => pipe.close());

  const reply = await new Promise((resolve) => {
    const socket = netConnect(pipe.address);
    let data = '';
    socket.setEncoding('utf8');
    socket.on('connect', () => {
      socket.write(`${JSON.stringify({ v: 1, op: 'school-status', token: 'wrong' })}\n`);
    });
    socket.on('data', (chunk) => {
      data += chunk;
      if (data.includes('\n')) {
        socket.destroy();
        resolve(data);
      }
    });
    socket.on('error', () => resolve(data));
  });

  const parsed = JSON.parse(reply.trim());
  assert.equal(parsed.ok, false);
  assert.equal(JSON.stringify(parsed).includes('99'), false);
});

function schoolAgendaFixture() {
  return {
    state: 'ok',
    complete: true,
    warnings: ['custom_dates_not_expanded:1'],
    checkedAt: Date.now(),
    studentId: 'SECRET-STUDENT',
    semesterId: 42,
    entries: [
      {
        date: '2026-12-04',
        week: 12,
        start: '14:00',
        end: '15:30',
        startUnit: 5,
        endUnit: 6,
        title: '数据结构A',
        courseCode: 'CS1001',
        lessonCode: 'CS1001.01',
        teachers: ['张老师', '李老师'],
        credits: 3,
        weeks: [1, 2],
        courseKey: '4c91e9832b6d4792f1983e59',
        room: '101',
        building: '一教',
        campus: '东区',
        source: SERVER_SOURCE,
        internalId: 'SECRET-INTERNAL'
      },
      {
        date: '2026-12-04',
        week: 12,
        start: '16:00',
        end: '17:30',
        startUnit: 7,
        endUnit: 8,
        title: '数据结构A 期中考试',
        room: '201',
        building: '二教',
        campus: '西区',
        source: SERVER_SOURCE
      }
    ]
  };
}

function pipeRequest(pipe, body) {
  return new Promise((resolve) => {
    const socket = netConnect(pipe.address);
    let data = '';
    socket.setEncoding('utf8');
    socket.on('connect', () => {
      socket.write(`${JSON.stringify({ v: 1, token: pipe.token, ...body })}\n`);
    });
    socket.on('data', (chunk) => {
      data += chunk;
      if (!data.includes('\n')) return;
      socket.destroy();
      try {
        resolve(JSON.parse(data.slice(0, data.indexOf('\n'))));
      } catch {
        resolve({ ok: false, error: 'invalid-frame' });
      }
    });
    socket.on('error', () => resolve({ ok: false, error: 'transport' }));
  });
}

test('school_timetable returns bounded, normalized official rows only', async (t) => {
  let calls = 0;
  const entry = await registrationFor(t, null, {
    school: {
      summary: async () => ({ state: 'connected', count: 2 }),
      status: () => ({ state: 'connected', count: 2 }),
      credentialStatus: async () => ({ enabled: true }),
      agenda: async ({ from, through }) => {
        calls += 1;
        assert.equal(from, '2026-11-30');
        assert.equal(through, '2026-12-06');
        return schoolAgendaFixture();
      }
    }
  });
  const client = await connect(t, entry);
  const { tools } = await client.listTools();
  const tool = tools.find((item) => item.name === 'school_timetable');
  assert.ok(tool);
  assert.equal(tool.annotations?.readOnlyHint, true);
  assert.ok(tool.inputSchema.properties.from);
  assert.ok(tool.inputSchema.properties.through);

  const payload = parseText(await client.callTool({
    name: 'school_timetable',
    arguments: { from: '2026-11-30', through: '2026-12-06' }
  }));
  assert.equal(payload.state, 'ok');
  assert.equal(payload.complete, true);
  assert.equal(payload.source, SERVER_SOURCE);
  assert.equal(payload.timezone, 'Asia/Shanghai');
  assert.equal(payload.entries.length, 2);
  assert.equal(payload.total, 2);
  assert.equal(payload.warnings[0], 'custom_dates_not_expanded:1');

  const first = payload.entries[0];
  assert.deepEqual(Object.keys(first).sort(), [
    'allDay',
    'building',
    'campus',
    'courseCode',
    'credits',
    'date',
    'end',
    'endTime',
    'endUnit',
    'kind',
    'lessonCode',
    'location',
    'room',
    'source',
    'start',
    'startTime',
    'startUnit',
    'teacher',
    'teachers',
    'time',
    'title',
    'weeks'
  ]);
  assert.equal(first.title, '数据结构A');
  assert.equal(first.date, '2026-12-04');
  assert.equal(first.startTime, '14:00');
  assert.equal(first.endTime, '15:30');
  assert.equal(first.time, '14:00–15:30');
  assert.equal(first.location, '东区 一教 101');
  assert.equal(first.campus, '东区');
  assert.equal(first.building, '一教');
  assert.equal(first.room, '101');
  assert.equal(first.courseCode, 'CS1001');
  assert.equal(first.lessonCode, 'CS1001.01');
  assert.deepEqual(first.teachers, ['张老师', '李老师']);
  assert.equal(first.teacher, '张老师、李老师');
  assert.equal(first.credits, 3);
  assert.equal(first.startUnit, 5);
  assert.equal(first.endUnit, 6);
  assert.deepEqual(first.weeks, [1, 2]);
  assert.equal(first.kind, 'course');
  assert.equal(first.allDay, false);
  assert.equal(Number.isSafeInteger(first.start), true);
  assert.equal(payload.entries[1].title, '数据结构A 期中考试');
  assert.equal(payload.entries[1].location, '西区 二教 201');

  const serialized = JSON.stringify(payload);
  assert.equal(serialized.includes('SECRET'), false);
  assert.equal(serialized.includes('studentId'), false);
  assert.equal(serialized.includes('semesterId'), false);
  assert.equal(serialized.includes('internalId'), false);
  assert.equal(serialized.includes('courseKey'), false);
  assert.equal(serialized.includes('"id"'), false);

  const tooLong = await client.callTool({
    name: 'school_timetable',
    arguments: { from: '2026-11-01', through: '2026-12-03' }
  });
  assert.equal(tooLong.isError, true);
  const reversed = await client.callTool({
    name: 'school_timetable',
    arguments: { from: '2026-12-06', through: '2026-11-30' }
  });
  assert.equal(reversed.isError, true);
  const impossible = await client.callTool({
    name: 'school_timetable',
    arguments: { from: '2026-02-30', through: '2026-03-02' }
  });
  assert.equal(impossible.isError, true);
  const unsupported = await client.callTool({
    name: 'school_timetable',
    arguments: { from: '2026-11-30', through: '2026-12-06', includeSchool: true }
  });
  assert.equal(unsupported.isError, true);
  assert.equal(calls, 1);
});

test('school_timetable reports an auth state without touching the upstream', async (t) => {
  let agendaCalls = 0;
  const entry = await registrationFor(t, null, {
    school: {
      summary: async () => ({ state: 'signed_out' }),
      status: () => ({ state: 'signed_out' }),
      credentialStatus: async () => ({ enabled: false }),
      agenda: async () => {
        agendaCalls += 1;
        return { state: 'ok', complete: true, entries: [], warnings: [] };
      }
    }
  });
  const client = await connect(t, entry);
  const payload = parseText(await client.callTool({
    name: 'school_timetable',
    arguments: { from: '2026-11-30', through: '2026-12-06' }
  }));
  assert.equal(payload.state, 'signed-out');
  assert.equal(payload.entries.length, 0);
  assert.match(payload.message, /尚未登录/);
  assert.equal(agendaCalls, 0);
});

test('课表读取保留浏览器及 IPC 超时的故障类别', async t => {
  let timeout = false;
  const client = await connect(t, await registrationFor(t, null, { school: {
    status: () => ({ state: 'connected' }),
    agenda: async () => {
      if (timeout) throw Object.assign(new Error('internal connection detail'), { code: 'IPC_TIMEOUT' });
      return { state: 'unavailable', fault: { category: 'browser', code: 'browser_launch_failed', reportable: true } };
    }
  } }));
  for (const kind of ['browser', 'timeout']) {
    timeout = kind === 'timeout';
    const tool = await client.callTool({ name: 'school_timetable', arguments: { from: '2026-11-30', through: '2026-12-06' } });
    const value = parseText(tool);
    assert.equal(value.report?.args?.kind, kind);
    assert.equal(value.fault, undefined);
    assert.doesNotMatch(tool.content[0].text, /internal connection detail/);
  }
});

test('教务结构变化可上报，权限与登录等待不误报', async t => {
  let pending = false;
  const client = await connect(t, await registrationFor(t, null, {
    grades: {
      terms: async () => { throw new GradesError('PRIVATE_UPSTREAM_BODY', 'incompatible'); },
      read: async () => {
        if (pending) throw Object.assign(new Error('请完成验证'), { code: 'SCHOOL_MFA_REQUIRED' });
        throw new GradesError('当前账号无权限', 'access_denied');
      }
    },
    exams: { read: async () => { throw new ExamsError('PRIVATE_UPSTREAM_BODY', 'network'); } }
  }));
  for (const [name, args, kind] of [
    ['school_grade_terms', {}, 'parse'],
    ['school_exams', { from: '2026-12-01', through: '2026-12-01' }, 'network']
  ]) {
    const result = await client.callTool({ name, arguments: args });
    assert.equal(result.isError, true);
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE_UPSTREAM_BODY/);
    assert.equal(JSON.parse(result.content[1].text).report.args.kind, kind);
  }
  for (const isWaiting of [false, true]) {
    pending = isWaiting;
    const result = await client.callTool({ name: 'school_grades', arguments: {} });
    assert.match(result.content[0].text, isWaiting ? /完成验证/ : /无权限/);
    assert.equal(result.content.length, 1);
  }
});

test('Blackboard 路径直交超时结果不明，不能据此判断提交失败', async t => {
  let writes = 0;
  const client = await connect(t, await registrationFor(t, null, { bb: {
    submitDirect: async () => {
      writes++;
      throw Object.assign(new Error('IPC timeout'), { code: 'IPC_TIMEOUT' });
    }
  } }));
  const result = parseText(await client.callTool({ name: 'bb_submit_assignment', arguments: {
    courseId: '_1_1', contentId: '_2_1', filePaths: ['D:/tmp/lab.pdf']
  } }));
  assert.equal(result.state, 'uncertain');
  assert.match(result.message, /结果不明/);
  assert.match(result.message, /不能据此判断/);
  assert.equal(result.report?.args?.kind, 'uncertain');
  assert.equal(new URL(result.review.url).searchParams.get('content_id'), '_2_1');
  assert.equal(writes, 1);
});

test('calendar_list and calendar_edit perform real bounded writes over stdio', async (t) => {
  const profile = tempDir(t);
  const campusDir = join(profile, 'ustc-campus');
  mkdirSync(campusDir, { recursive: true });
  writeFileSync(
    join(campusDir, 'items.json'),
    JSON.stringify({
      version: 1,
      items: {},
      hidden: {
        school_hidden_1: {
          id: 'school_hidden_1',
          imported: true,
          school: true,
          kind: 'course',
          title: '已隐藏的教务课次',
          date: '2026-12-04',
          hiddenAt: Date.now()
        }
      }
    }),
    'utf8'
  );
  writeFileSync(
    join(campusDir, 'schedule.json'),
    JSON.stringify({
      'personal:course:测试导入': {
        label: '测试导入',
        kind: 'course',
        demo: false,
        importedAt: Date.now(),
        calendar: parseCalendar([
          'BEGIN:VCALENDAR',
          'VERSION:2.0',
          'PRODID:-//dsh-ustc-campus-test//EN',
          'BEGIN:VEVENT',
          'UID:test-course-1',
          'DTSTAMP:20261201T000000Z',
          'DTSTART:20261204T060000Z',
          'DTEND:20261204T073000Z',
          'SUMMARY:导入课程',
          'LOCATION:三教301',
          'END:VEVENT',
          'END:VCALENDAR',
          ''
        ].join('\r\n'))
      }
    }),
    'utf8'
  );
  const campus = openCampus(campusDir);
  t.after(() => campus.close());
  const school = {
    summary: async () => ({ state: 'connected', count: 0 }),
    status: () => ({ state: 'connected', count: 0 }),
    agenda: async () => ({ state: 'ok', complete: true, entries: [], warnings: [] })
  };
  const fake = fakeContext(profile, null, { campus, school });
  await apply(fake.ctx);
  t.after(async () => {
    for (const cleanup of fake.cleanups.reverse()) {
      try {
        await cleanup();
      } catch {
        /* ignore */
      }
    }
  });
  const entry = fake.registrations[0].entry;
  const client = await connect(t, entry);

  const initial = parseText(await client.callTool({
    name: 'calendar_list',
    arguments: { from: '2026-12-01', through: '2026-12-07' }
  }));
  assert.equal(initial.state, 'ok');
  assert.equal(initial.entries.length, 1);
  assert.equal(initial.entries[0].title, '导入课程');
  assert.equal(initial.entries[0].kind, 'course');
  assert.equal(initial.entries[0].date, '2026-12-04');
  assert.equal(initial.entries[0].location, '三教301');
  assert.equal(initial.entries[0].source, '测试导入');
  assert.equal(initial.hidden.length, 0);
  assert.equal(JSON.stringify(initial).includes('school_hidden_1'), false);
  assert.equal(JSON.stringify(initial).includes('已隐藏的教务课次'), false);

  const created = parseText(await client.callTool({
    name: 'calendar_edit',
    arguments: {
      action: 'create',
      kind: 'event',
      title: '小组会议',
      date: '2026-12-04',
      startTime: '14:00',
      endTime: '15:00',
      location: '图书馆研讨室',
      notes: '带电脑'
    }
  }));
  assert.equal(created.status, 'created');
  assert.match(created.item.id, /^per_/);
  const id = created.item.id;
  assert.equal(created.review.kind,'local');
  assert.equal(new URL(created.review.url).searchParams.get('id'),id);

  const listed = parseText(await client.callTool({
    name: 'calendar_list',
    arguments: { from: '2026-12-01', through: '2026-12-07', keyword: '图书馆' }
  }));
  assert.equal(listed.entries.length, 1);
  assert.equal(listed.entries[0].id, id);
  assert.equal(listed.entries[0].title, '小组会议');
  assert.equal(listed.entries[0].date, '2026-12-04');
  assert.equal(listed.entries[0].time, '14:00–15:00');
  assert.equal(listed.entries[0].location, '图书馆研讨室');
  assert.equal(listed.entries[0].notes, '带电脑');

  const updated = parseText(await client.callTool({
    name: 'calendar_edit',
    arguments: { action: 'update', id, title: '小组会议（改）', location: '二教' }
  }));
  assert.equal(updated.status, 'updated');
  assert.equal(updated.item.title, '小组会议（改）');

  const removed = parseText(await client.callTool({
    name: 'calendar_edit',
    arguments: { action: 'remove', id }
  }));
  assert.equal(removed.status, 'removed');
  assert.equal(removed.restorable, true);
  assert.equal(removed.item.id, id);
  assert.equal(new URL(removed.review.url).searchParams.get('view'),'removed');

  const afterRemove = parseText(await client.callTool({
    name: 'calendar_list',
    arguments: { from: '2026-12-01', through: '2026-12-07' }
  }));
  assert.equal(afterRemove.entries.length, 1);
  assert.equal(afterRemove.entries[0].title, '导入课程');
  assert.equal(afterRemove.hidden.length, 1);
  assert.equal(afterRemove.hidden[0].id, id);
  assert.equal(JSON.stringify(afterRemove).includes('school_hidden_1'), false);

  const trash = parseText(await client.callTool({ name: 'calendar_trash', arguments: {} }));
  assert.equal(trash.state, 'ok');
  assert.equal(trash.items.length, 1);
  assert.equal(trash.items[0].id, id);
  assert.equal(trash.items[0].restorable, true);

  const restored = parseText(await client.callTool({
    name: 'calendar_edit',
    arguments: { action: 'restore', id }
  }));
  assert.equal(restored.status, 'restored');
  assert.equal(restored.item.title, '小组会议（改）');
  assert.equal(parseText(await client.callTool({ name: 'calendar_trash', arguments: {} })).items.length, 0);

  const allDay = parseText(await client.callTool({
    name: 'calendar_edit',
    arguments: { action: 'update', id, startTime: null, endTime: null, allDay: true, endDate: '2026-12-06' }
  }));
  assert.equal(allDay.status, 'updated');
  assert.equal(allDay.item.allDay, true);
  assert.equal(allDay.item.endDate, '2026-12-06');
  const cleared = parseText(await client.callTool({
    name: 'calendar_edit',
    arguments: { action: 'update', id, allDay: null, endDate: '', startTime: '14:00', endTime: '15:00' }
  }));
  assert.equal(cleared.item.allDay, undefined);
  assert.equal(cleared.item.endDate, undefined);
  assert.equal(cleared.item.startTime, '14:00');

  const importedId = afterRemove.entries[0].id;
  const hiddenImported = parseText(await client.callTool({
    name: 'calendar_edit',
    arguments: { action: 'remove', id: importedId, date: '2026-12-04' }
  }));
  assert.equal(hiddenImported.status, 'hidden_imported');
  assert.equal(hiddenImported.hidden.title, '导入课程');
  assert.match(hiddenImported.note, /只隐藏本地显示/);
  const afterHide = parseText(await client.callTool({
    name: 'calendar_list',
    arguments: { from: '2026-12-01', through: '2026-12-07' }
  }));
  assert.equal(afterHide.entries.length, 1);
  assert.equal(afterHide.entries[0].title, '小组会议（改）');
  assert.equal(afterHide.hidden.length, 1);
  assert.equal(afterHide.hidden[0].id, importedId);
  const restoredImported = parseText(await client.callTool({
    name: 'calendar_edit',
    arguments: { action: 'restore', id: importedId }
  }));
  assert.equal(restoredImported.status, 'restored');
  assert.equal(restoredImported.imported, true);
  const restoredLink=new URL(restoredImported.review.url);
  assert.equal(restoredLink.searchParams.get('id'),importedId);
  assert.equal(restoredLink.searchParams.get('date'),'2026-12-04');
  const afterRestoreImported = parseText(await client.callTool({
    name: 'calendar_list',
    arguments: { from: '2026-12-01', through: '2026-12-07' }
  }));
  assert.equal(afterRestoreImported.entries.length, 2);

  // A fresh MCP child reads the same persisted local calendar.
  await client.close();
  const restarted = await connect(t, entry);
  const persisted = parseText(await restarted.callTool({
    name: 'calendar_list',
    arguments: { from: '2026-12-01', through: '2026-12-07', keyword: '小组会议' }
  }));
  assert.equal(persisted.entries.length, 1);
  assert.equal(persisted.entries[0].id, id);

  // Owner-only school rows cannot be touched through the model tool.
  const restoreSchool = await restarted.callTool({
    name: 'calendar_edit',
    arguments: { action: 'restore', id: 'school_hidden_1' }
  });
  assert.equal(restoreSchool.isError, true);
  const removeSchool = await restarted.callTool({
    name: 'calendar_edit',
    arguments: { action: 'remove', id: 'school_hidden_1', date: '2026-12-04' }
  });
  assert.equal(removeSchool.isError, true);
  const schoolLeak = parseText(await restarted.callTool({
    name: 'calendar_list',
    arguments: { from: '2026-12-01', through: '2026-12-07' }
  }));
  assert.equal(JSON.stringify(schoolLeak).includes('school_hidden_1'), false);

  const unknownField = await restarted.callTool({
    name: 'calendar_edit',
    arguments: { action: 'create', kind: 'event', title: 'x', date: '2026-12-04', includeSchool: true }
  });
  assert.equal(unknownField.isError, true);
  const impossible = await restarted.callTool({
    name: 'calendar_list',
    arguments: { from: '2026-02-30', through: '2026-03-02' }
  });
  assert.equal(impossible.isError, true);
  const overlong = await restarted.callTool({
    name: 'calendar_edit',
    arguments: { action: 'create', kind: 'note', title: 'x'.repeat(201) }
  });
  assert.equal(overlong.isError, true);
});

test('calendar_edit 本地写自动：零确认零校务写，同日可查并按 id 删除，写失败不报成功', async t => {
  const now = () => Date.parse('2026-09-01T08:00:00+08:00');
  const offline = async () => { throw new Error('offline'); };
  const profile = tempDir(t, 'dsh-campus-mcp-local-write-');
  const campusDir = join(profile, 'ustc-campus');
  mkdirSync(campusDir, { recursive: true });
  const campus = openCampus(campusDir, { fetch: offline, now });
  t.after(() => campus.close());
  let schoolCalls = 0;
  const school = {
    summary: async () => { schoolCalls++; return { state: 'connected', count: 0 }; },
    status: () => { schoolCalls++; return { state: 'connected', count: 0 }; },
    agenda: async () => { schoolCalls++; return { state: 'ok', complete: true, entries: [], warnings: [] }; }
  };
  const fake = fakeContext(profile, null, { campus, school });
  await apply(fake.ctx);
  t.after(async () => {
    for (const cleanup of fake.cleanups.reverse()) {
      try { await cleanup(); } catch { /* ignore */ }
    }
  });
  const client = await connect(t, fake.registrations[0].entry);

  const created = parseText(await client.callTool({ name: 'calendar_edit', arguments: {
    action: 'create', kind: 'task', title: '整理笔记', date: '2026-09-01'
  } }));
  assert.equal(created.status, 'created');
  assert.equal(created.item.kind, 'task');
  assert.equal(created.item.title, '整理笔记');
  assert.equal(created.item.date, '2026-09-01');
  assert.equal('requiresConfirmation' in created, false);
  const id = created.item.id;
  assert.match(id, /^per_/);
  assert.equal(new URL(created.review.url).searchParams.get('id'), id);

  const listed = parseText(await client.callTool({ name: 'calendar_list', arguments: { from: '2026-09-01', through: '2026-09-01' } }));
  assert.equal(listed.state, 'ok');
  assert.deepEqual(listed.entries.map(row => [row.id, row.title, row.kind, row.date]), [[id, '整理笔记', 'task', '2026-09-01']]);
  assert.equal(schoolCalls, 0, 'a local write never touches school services');

  const removed = parseText(await client.callTool({ name: 'calendar_edit', arguments: { action: 'remove', id } }));
  assert.equal(removed.status, 'removed');
  assert.equal(removed.restorable, true);
  assert.equal(removed.item.id, id);
  const empty = parseText(await client.callTool({ name: 'calendar_list', arguments: { from: '2026-09-01', through: '2026-09-01' } }));
  assert.equal(empty.entries.length, 0);
  assert.equal(empty.hidden[0].id, id);

  const brokenProfile = tempDir(t, 'dsh-campus-mcp-local-fail-');
  const brokenDir = join(brokenProfile, 'ustc-campus');
  mkdirSync(brokenDir, { recursive: true });
  const original = '{broken items file';
  writeFileSync(join(brokenDir, 'items.json'), original);
  const brokenCampus = openCampus(brokenDir, { fetch: offline, now });
  t.after(() => brokenCampus.close());
  const brokenFake = fakeContext(brokenProfile, null, { campus: brokenCampus, school });
  await apply(brokenFake.ctx);
  t.after(async () => {
    for (const cleanup of brokenFake.cleanups.reverse()) {
      try { await cleanup(); } catch { /* ignore */ }
    }
  });
  const brokenClient = await connect(t, brokenFake.registrations[0].entry);
  const failed = await brokenClient.callTool({ name: 'calendar_edit', arguments: {
    action: 'create', kind: 'task', title: '整理笔记', date: '2026-09-01'
  } });
  assert.equal(failed.isError, true);
  assert.match(failed.content[0].text, /本地日程操作失败/);
  assert.equal(failed.content[0].text.includes('created'), false);
  assert.equal(readFileSync(join(brokenDir, 'items.json'), 'utf8'), original);
  const afterFailure = parseText(await brokenClient.callTool({ name: 'calendar_list', arguments: { from: '2026-09-01', through: '2026-09-01' } }));
  assert.equal(afterFailure.entries.length, 0);
  assert.equal(schoolCalls, 0);
});

test('the pipe only mounts explicitly registered operations', async (t) => {
  const pipe = await createCampusPipe({
    handlers: {
      'school-status': async () => ({ state: 'connected', count: 1 }),
      'future-op': async (args) => ({ echo: args.value })
    }
  });
  t.after(() => pipe.close());

  const future = await pipeRequest(pipe, { op: 'future-op', args: { value: 'mounted' } });
  assert.equal(future.ok, true);
  assert.equal(future.result.echo, 'mounted');

  const unknown = await pipeRequest(pipe, { op: 'calendar-edit', args: {} });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.error, 'bad-request');

  const status = await pipeRequest(pipe, { op: 'school-status' });
  assert.equal(status.ok, true);
  assert.equal(status.result.status, 'ok');
});

test('normalizeSchoolStatus drops unknown text and maps ordinary summaries', () => {
  assert.deepEqual(normalizeSchoolStatus({ status: 'signed-out', count: 2, message: 'SECRET' }), {
    status: 'signed-out',
    count: null,
    source: SERVER_SOURCE,
    message: '教务登录已失效，需要本人重新授权。'
  });
  assert.deepEqual(normalizeSchoolStatus({ configured: false }), {
    status: 'not-configured',
    count: null,
    source: SERVER_SOURCE,
    message: '尚未配置教务课表连接。'
  });
  assert.equal(normalizeSchoolStatus({ state: 'connected', count: 4 }).status, 'ok');
  assert.equal(normalizeSchoolStatus({ state: 'pending' }).status, 'pending');
  assert.equal(normalizeSchoolStatus({ state: 'expired' }).status, 'signed-out');
  assert.equal(normalizeSchoolStatus({ status: 'SECRET', count: -1 }).status, 'unavailable');
  assert.equal(normalizeSchoolStatus({ status: 'SECRET', count: -1 }).count, null);
  assert.equal(normalizeSchoolStatus(null).status, 'unavailable');
});

test('bb_list_courses returns structured not_connected with login review link when unauthenticated', async (t) => {
  const entry = await registrationFor(t, async () => null, {
    bb: {
      listCourses: async () => {
        throw new Error('尚未连接学校会话');
      }
    }
  });
  const client = await connect(t, entry);
  const res = parseText(await client.callTool({ name: 'bb_list_courses', arguments: {} }));
  assert.equal(res.state, 'not_connected');
  assert.match(res.message, /登录学校账号/);
  assert.match(res.review.url, /bb\.ustc\.edu\.cn/);
});

test('BB tools keep scoped authentication separate and offer an issue only for operational failure', async t => {
  let code;
  const entry = await registrationFor(t, async () => null, { bb: { async listCourses() {
    if (!code) throw new Error('private traceback for PB00000001');
    throw Object.assign(new Error('请完成身份验证'), { code });
  } } });
  const client = await connect(t, entry);
  const list = arguments_ => client.callTool({ name: 'bb_list_courses', arguments: arguments_ });
  for (const [reason, state] of [['SCHOOL_LOGIN_PENDING', 'school_login_pending'], ['SCHOOL_MFA_REQUIRED', 'school_mfa_required'],
    ['BB_LOGIN_PENDING', 'bb_login_pending'], ['BB_MFA_REQUIRED', 'bb_mfa_required'], ['BB_SESSION_EXPIRED', 'bb_session_expired']]) {
    code = reason;
    const result = parseText(await list({}));
    assert.equal(result.state, state);
    assert.equal(result.report, undefined);
    assert.equal(result.review?.url, reason.endsWith('_MFA_REQUIRED') ? 'https://ustc-campus.invalid/school' : undefined);
  }
  const invalid = await list({ term: 'wrong' });
  assert.equal(invalid.isError, true);
  assert.doesNotMatch(JSON.stringify(invalid), /campus_report_issue/);
  code = null;
  const failed = await list({ keyword: 'private course title' });
  assert.equal(failed.isError, true);
  assert.deepEqual(JSON.parse(failed.content[1].text).report.args, { mode: 'automatic', tool: 'bb_list_courses', kind: 'internal' });
  assert.doesNotMatch(JSON.stringify(failed), /private|PB00000001/);
});

test('host tools return an explicit error instead of emitting bare null when upstream returns null', async (t) => {
  const entry = await registrationFor(t, async () => null, {
    libraryBooking: {
      reservations: async () => null
    }
  });
  const client = await connect(t, entry);
  const res = await client.callTool({ name: 'library_my_reservations', arguments: { date: '2026-12-04' } });
  assert.equal(res.isError, true);
  assert.doesNotMatch(res.content[0].text, /^null$/);
});

test('feed MCP search is explicit, and topic tuning cannot bypass host verification', async (t) => {
  let feedArgs;
  const tuneCalls = [];
  const sources = [{ id: 'news', label: '新闻网', category: 'campus', fetchedAt: 1, error: null }];
  const availableSources = [...sources, { id: 'lug', label: 'LUG', category: 'tech', fetchedAt: 1, error: null }];
  const campus = {
    queryFeed(args) {
      feedArgs = args;
      return {
        items: [{
          id: 'news:1', source: 'news', category: 'campus', title: '古琴音乐会',
          url: 'https://news.ustc.edu.cn/1', date: '2026-12-05', time: null,
          location: null, start: null, end: null, reason: '校园新闻', past: false
        }],
        sources,
        availableSources
      };
    },
    refresh() { return { sources }; },
    recordFeedFeedback(args) { return { status: 'recorded', action: args.action }; },
    feedProfile() { return { topics: [], topicAdjustments: [] }; },
    tuneFeedTopic(data, options) {
      tuneCalls.push({ data, options });
      if (data.strength === 'heavy' && options?.verifiedInstruction !== true) {
        return { status: 'forbidden', message: '宿主无法核实明确指令。' };
      }
      return {
        status: 'adjusted',
        undoId: '00000000-0000-4000-8000-000000000001',
        adjustment: { topic: data.topic, direction: data.direction, strength: data.strength }
      };
    },
    undoFeedTopicAdjustment() { return { status: 'undone' }; }
  };
  const entry = await registrationFor(t, async () => ({ status: 'ok', count: 1 }), { campus });
  const client = await connect(t, entry);
  const { tools } = await client.listTools();
  const feedback = tools.find((tool) => tool.name === 'campus_feed_feedback');
  assert.ok(feedback);
  assert.equal(feedback.inputSchema.properties.action.enum.includes('set_interests'), false);
  assert.equal(feedback.inputSchema.properties.action.enum.includes('reset'), false);
  assert.equal(feedback.inputSchema.properties.interests, undefined);
  const tune = tools.find((tool) => tool.name === 'campus_tune_feed_topic');
  assert.ok(tune);
  assert.equal(tune.inputSchema.properties.weight, undefined);

  const search = parseText(await client.callTool({
    name: 'campus_public_search',
    arguments: { keyword: '音乐会', source: 'news', limit: 5 }
  }));
  assert.equal(feedArgs.recordSearch, true);
  assert.equal(feedArgs.searchChannel, 'chat');
  assert.equal(feedArgs.keyword, '音乐会');
  assert.deepEqual(search.feed.availableSources.map((item) => item.id), ['news', 'lug']);

  const heavy = parseText(await client.callTool({
    name: 'campus_tune_feed_topic',
    arguments: { topic: 'activity_club', direction: 'more', strength: 'heavy' }
  }));
  assert.equal(heavy.status, 'forbidden');
  assert.equal(tuneCalls.length, 0, 'heavy must be rejected before the state API');

  const light = parseText(await client.callTool({
    name: 'campus_tune_feed_topic',
    arguments: { topic: 'activity_club', direction: 'less', strength: 'light' }
  }));
  assert.equal(light.status, 'adjusted');
  assert.equal(tuneCalls[0].options.verifiedInstruction, false);
  assert.equal(tuneCalls[0].data.source ?? 'chat', 'chat');

  const history = await client.callTool({
    name: 'campus_feed_feedback',
    arguments: { action: 'set_interests', interests: ['古琴'] }
  });
  assert.equal(history.isError, true);

  const handlers = createHostHandlers({ ustcCampus: campus });
  assert.throws(() => handlers['feed-feedback']({ action: 'reset' }), /校园页/);
  const direct = handlers['feed-tune']({ topic: 'activity_club', direction: 'more', strength: 'heavy' });
  assert.equal(direct.status, 'forbidden');
  assert.equal(tuneCalls.length, 1);
  assert.deepEqual(handlers['feed-tune']({ action: 'undo', adjustmentId: '00000000-0000-4000-8000-000000000001' }), { status: 'undone' });
});

test('campus_feed_feedback profile returns the original profile with a redacted effective identity and used source labels', async (t) => {
  const profile = {
    shortTermInterests: [{ term: '选课', weight: 0.5 }],
    pinnedInterests: ['古琴'],
    topics: [{ id: 'academic_course', label: '选课教务与培养', sourceLabels: ['资讯反馈'] }],
    topSources: [{ source: 'notifai:teach', ctr: 0.6 }, { source: 'news', ctr: 0.4 }],
    mutedTopics: [],
    weights: { shortTerm: 0.24 },
    stats: { totalPositive: 2 },
    identity: {
      autoEnabled: true,
      youthGapBoostEnabled: false,
      auto: { major: '数学与应用数学', studentId: 'PB00000001', colleges: ['少年班学院'] },
      manual: { major: '计算机科学与技术', gradeYear: 2024 },
      effective: {
        degreeLevel: 'undergrad', gradeYear: 2024, colleges: ['少年班学院', 'PB00000001 计算机学院', 'xsyxx1@mail.ustc.edu.cn'],
        major: '计算机科学与技术', hasMinor: true, campusZones: ['main', 'east'], focusStages: ['course_credits', 'secret_stage'],
        youthGapModules: ['美', '劳育', '劳动', '劳']
      },
      autoSources: ['教务学籍信息']
    },
    sourceLabels: { 'notifai:teach': 'NotifAI · 教务处', news: '学校新闻', 'notifai:unused': 'NotifAI · 无人引用' },
    accountScopedProfile: { accountKey: 'SECRET-ACCOUNT-KEY', fields: {} },
    futureField: 'SECRET-FUTURE-FIELD'
  };
  const campus = { feedProfile: () => profile, recordFeedFeedback: () => ({ ok: true }), tuneFeedTopic: () => ({ status: 'forbidden' }) };
  const registered = await registrationFor(t, async () => ({ status: 'ok', count: 1 }), { campus });
  const client = await connect(t, registered);
  const { tools } = await client.listTools();
  const names = tools.map((tool) => tool.name).sort();
  assert.deepEqual(names, ['calendar_edit', 'calendar_list', 'calendar_trash', 'campus_custom_feeds',
    'campus_feed_feedback', 'campus_public_search',
    'campus_tune_feed_topic', 'course_reviews', 'school_timetable', 'school_timetable_status']);

  const result = parseText(await client.callTool({ name: 'campus_feed_feedback', arguments: { action: 'profile' } }));
  assert.deepEqual(result.shortTermInterests, profile.shortTermInterests);
  assert.deepEqual(result.pinnedInterests, ['古琴']);
  assert.deepEqual(result.topics, profile.topics);
  assert.deepEqual(result.stats, { totalPositive: 2 });
  assert.deepEqual(result.identity, {
    autoEnabled: true,
    youthGapBoostEnabled: false,
    effective: {
      degreeLevel: 'undergrad', gradeYear: 2024, colleges: ['少年班学院'], major: '计算机科学与技术', hasMinor: true,
      campusZones: ['main'], focusStages: ['course_credits'], youthGapModules: ['美育', '劳育']
    }
  });
  assert.deepEqual(result.sourceLabels, { 'notifai:teach': 'NotifAI · 教务处', news: '学校新闻' });
  const text = JSON.stringify(result);
  for (const secret of ['SECRET', 'PB00000001', 'xsyxx1', 'studentId', 'accountKey', 'autoSources', '"auto"', '"manual"', 'secret_stage']) {
    assert.equal(text.includes(secret), false, `${secret} must not reach the model`);
  }
  assert.deepEqual(Object.keys(result).sort(), [
    'identity', 'mutedTopics', 'pinnedInterests', 'shortTermInterests', 'sourceLabels', 'stats', 'topics', 'topSources', 'weights'
  ].sort(), 'only allow-listed keys are returned');
});

test('the host injects profileContext and core campus services without ustcNotifAi', async () => {
  assert.equal(inject.includes('ustcNotifAi'), false);
  assert.equal(inject.includes('profileContext'), true);
});

test('school_timetable_status and MCP tools emit sanitized report offers strictly on operational/uncertain faults', async (t) => {
  // 1. Reportable browser faults emit report & preserve safe message
  for (const reason of ['browser_profile_locked', 'browser_launch_failed', 'browser_module_failed', 'browser_page_unavailable']) {
    const reg = await registrationFor(t, async () => ({
      state: 'unavailable',
      reason,
      message: `${reason} safe text`,
      fault: { category: 'browser', code: reason, reportable: true }
    }));
    const client = await connect(t, reg);
    const out = parseText(await client.callTool({ name: 'school_timetable_status', arguments: {} }));
    assert.equal(out.status, 'unavailable', reason);
    assert.match(out.message, new RegExp(reason), reason);
    assert.equal(out.fault, undefined, 'raw fault must not leak into MCP output');
    assert.equal(out.report?.args?.kind, 'browser', reason);
    assert.equal(out.report?.args?.tool, 'school_timetable_status', reason);
  }

  // 2. Non-reportable states (browser_missing, signed-out, pending, ok) emit no report
  for (const raw of [
    { state: 'unavailable', reason: 'browser_missing', message: '未找到可用的 Chrome 或 Edge 浏览器' },
    { state: 'signed_out' },
    { state: 'pending' },
    { state: 'connected', count: 5 }
  ]) {
    const reg = await registrationFor(t, async () => raw);
    const client = await connect(t, reg);
    const out = parseText(await client.callTool({ name: 'school_timetable_status', arguments: {} }));
    assert.equal(out.report, undefined, JSON.stringify(raw));
  }

  // 3. IPC timeout in school-status emits report with timeout kind
  {
    const reg = await registrationFor(t, async () => {
      throw Object.assign(new Error('timeout'), { code: 'IPC_TIMEOUT' });
    });
    const client = await connect(t, reg);
    const out = parseText(await client.callTool({ name: 'school_timetable_status', arguments: {} }));
    assert.equal(out.status, 'unavailable');
    assert.equal(out.report?.args?.kind, 'timeout');
    assert.equal(out.report?.args?.tool, 'school_timetable_status');

    const normalized = normalizeSchoolStatus({ status: 'unavailable', fault: { category: 'timeout', code: 'request_timeout', reportable: true } });
    assert.equal(normalized.status, 'unavailable');
    assert.deepEqual(normalized.fault, { category: 'timeout', code: 'request_timeout', reportable: true });
  }

  // 4. Returned uncertain/failure results vs non-reportable business outcomes in addHostTool
  {
    const reg = await registrationFor(t, async () => ({ state: 'connected', count: 1 }), {
      libraryBooking: {
        status: async () => ({
          state: 'uncertain',
          campus: '西区图书馆',
          operation: 'reserve',
          planId: '00000000-0000-4000-8000-000000000001',
          requestSent: true,
          accepted: null,
          requiresUserAction: false,
          untrustedContent: true,
          fault: { category: 'uncertain', code: 'library_receipt_uncertain', reportable: true }
        })
      },
      youthActions: {
        status: async () => ({
          state: 'verified',
          planId: '00000000-0000-4000-8000-000000000002',
          action: 'enroll',
          channel: 'chat',
          digest: 'd',
          requestSent: true,
          accepted: true,
          untrustedContent: true
        })
      },
      transit: {
        read: async () => ({
          state: 'unavailable',
          reason: 'source_unavailable',
          message: '不可用',
          fault: { category: 'upstream', code: 'upstream_error', reportable: true }
        })
      }
    });
    const client = await connect(t, reg);
    const lib = parseText(await client.callTool({ name: 'library_booking_status', arguments: { planId: '00000000-0000-4000-8000-000000000001' } }));
    assert.equal(lib.state, 'uncertain');
    assert.equal(lib.report?.args?.kind, 'uncertain');

    const youth = parseText(await client.callTool({ name: 'youth_action_status', arguments: { planId: '00000000-0000-4000-8000-000000000002' } }));
    assert.equal(youth.state, 'verified');
    assert.equal(youth.report, undefined);

    const shuttle = parseText(await client.callTool({ name: 'campus_shuttle', arguments: { fromCampus: '东区', toCampus: '西区', date: '2026-12-08' } }));
    assert.equal(shuttle.state, 'unavailable');
    assert.equal(shuttle.report?.args?.kind, 'upstream');
  }
});
test('campus_agenda 分源时效：作业源刷新超时保留课表并在恢复后撤警告', async t => {
  const nowStart = Date.parse('2026-09-01T08:00:00+08:00');
  let now = nowStart;
  const profile = tempDir(t, 'dsh-campus-mcp-freshness-');
  const dir = join(profile, 'ustc-campus');
  mkdirSync(dir, { recursive: true });
  const schedule = {
    state: 'ok', complete: true, semesterName: '2026年秋季学期', warnings: [],
    mappedDates: ['2026-09-01', '2026-09-01'],
    selectedCourses: { codes: ['001'], names: ['合成课'], complete: true },
    entries: [{ id: 'course_1', kind: 'course', title: '合成课表', date: '2026-09-01',
      start: Date.parse('2026-09-01T08:00:00+08:00'), end: Date.parse('2026-09-01T09:40:00+08:00'), location: '一教' }]
  };
  const oldAt = nowStart - 2 * 60 * 60_000;
  const oldAssignment = { id: 'bb_1:1', title: '旧作业', courseTitle: '合成课',
    dueAt: '2026-09-01T23:59:00+08:00', date: '2026-09-01', time: '23:59', submitted: false, status: 'not_submitted' };
  const newAssignment = { id: 'bb_1:2', title: '新作业', courseTitle: '合成课',
    dueAt: '2026-09-01T23:59:00+08:00', date: '2026-09-01', time: '23:59', submitted: false, status: 'not_submitted' };
  writeFileSync(join(dir, 'school-cache.json'), JSON.stringify({ version: 1, entries: [
    ['timetable', { at: nowStart - 60_000, value: schedule }],
    ['exams', { at: nowStart - 60_000, value: { state: 'empty', complete: true, entries: [] } }],
    ['enrolled', { at: nowStart - 60_000, value: { state: 'empty', complete: true, entries: [], formsRead: true } }],
    ['assignments-by-term', { at: oldAt, value: { state: 'ok', complete: true, term: '2026FA', items: [oldAssignment] } }]
  ] }));
  let timetableLoads = 0, examLoads = 0, youthLoads = 0, bbLoads = 0;
  let bbAvailable = false;
  const school = {
    status: () => ({ state: 'connected' }), ownsCachedData: () => true, isLive: () => true,
    credentialStatus: async () => ({ enabled: false }),
    semesterAgenda: async () => { timetableLoads++; return schedule; },
    sliceAgenda: (snapshot, { from, through }) => ({
      ...snapshot, entries: (snapshot?.entries ?? []).filter(row => row.date >= from && row.date <= through)
    })
  };
  const personal = createAccountData({ dir, now: () => now, school,
    youth: { read: async () => { youthLoads++; return { state: 'empty', complete: true, entries: [], formsRead: true }; } },
    bb: { agenda: async () => {
      bbLoads++;
      if (!bbAvailable) throw Object.assign(new Error('upstream timeout'), { code: 'timeout' });
      return { state: 'ok', complete: true, term: '2026FA', items: [newAssignment] };
    } },
    libraryBooking: null, hsLibrary: null,
    createExams: cache => ({ snapshot: options => cache.refresh('exams', async () => {
      examLoads++;
      return { state: 'empty', complete: true, entries: [] };
    }, { maxAge: 2 * 60 * 60_000, ...options }) }) });
  t.after(() => personal.close());
  const campus = openCampus(dir);
  t.after(() => campus.close());
  const planner = createPlanner({
    async readAgenda({ from, through, refresh }) {
      const { schoolEntries, ...metadata } = await personal.agenda({ from, through, refresh }, { waitForSources: true });
      const youthTasks = campus.visibleYouthTasks(metadata.youth.tasks);
      return { ...campus.agenda({ from, through }, { schoolEntries, youthTasks: metadata.youth.tasks }), ...metadata,
        youth: { ...metadata.youth, tasks: youthTasks } };
    }
  });
  const entry = await registrationFor(t, async () => null, { campus: { plan: (name, args) => planner(name, args) } });
  const client = await connect(t, entry);

  const first = parseText(await client.callTool({ name: 'campus_agenda', arguments: { from: '2026-09-01', through: '2026-09-01' } }));
  assert.equal(first.state, 'partial');
  assert.equal(first.complete, false);
  assert.match(first.message, /BB 作业未完整核对/);
  assert.deepEqual(first.items.filter(row => row.kind === 'course').map(row => row.title), ['合成课表']);
  assert.equal(first.items.some(row => row.title === '旧作业'), true, 'stale cached assignment rows stay visible with the warning');
  const staleSource = first.sources.find(source => source.name === 'BB 作业');
  assert.equal(staleSource.complete, false);
  assert.equal(staleSource.fetchedAt, oldAt, 'the assignment source keeps its own timestamp');
  assert.equal(first.sources.find(source => source.name === '课表').complete, true);
  assert.equal(JSON.stringify(first).includes('没有作业'), false);
  assert.deepEqual([timetableLoads, examLoads, youthLoads, bbLoads], [0, 0, 0, 1], 'only the due failed source is refreshed');

  now += 61_000;
  bbAvailable = true;
  const second = parseText(await client.callTool({ name: 'campus_agenda', arguments: { from: '2026-09-01', through: '2026-09-01' } }));
  assert.equal(second.state, 'ok');
  assert.equal(second.complete, true);
  assert.equal(second.message, undefined);
  assert.deepEqual(second.items.map(row => row.title), ['合成课表', '新作业']);
  assert.equal(second.sources.find(source => source.name === 'BB 作业').complete, true);
  assert.equal(second.sources.find(source => source.name === 'BB 作业').fetchedAt, now);
  assert.deepEqual([timetableLoads, examLoads, youthLoads, bbLoads], [0, 0, 0, 2], 'recovery refreshes only the failed source');
});

test('campus_agenda 经 stdio 端到端：只读、输入校验、分页与脱敏', async t => {
  const at = (date, clock) => Date.parse(`${date}T${clock}:00+08:00`);
  const entries = [
    { id: 'school_1', kind: 'course', title: '高等数学', date: '2026-12-07', start: at('2026-12-07', '10:00'), end: at('2026-12-07', '11:40'), allDay: false, location: '二教 201', source: '学校教务', teacher: 'PRIVATE-TEACHER', url: 'https://jw.ustc.edu.cn/private' },
    { id: 'local_1', kind: 'task', title: '交报告', date: '2026-12-08', start: at('2026-12-08', '23:59'), end: at('2026-12-08', '23:59'), allDay: false, location: '', source: '本地日程', notes: 'PRIVATE-NOTE' }
  ];
  const open = [{ id: 'bb_1', title: '数值作业', courseTitle: '数值分析', date: '2026-12-08', time: '23:59', status: 'not_submitted', dueAt: '2026-12-08T23:59:00+08:00', url: 'https://www.bb.ustc.edu.cn/private' }];
  const planner = createPlanner({
    readAgenda: async ({ from, through }) => ({
      from,
      through,
      timezone: 'Asia/Shanghai',
      entries,
      unscheduled: [],
      truncated: false,
      warnings: [],
      freshness: { school: { at: 1, stale: false }, exams: { at: 2, stale: false }, youth: { at: 3, stale: false }, reservations: { at: 4, stale: false }, assignments: { at: 5, stale: false } },
      school: { complete: true },
      exams: { complete: true },
      youth: { complete: true },
      reservations: { complete: true },
      assignments: { complete: true, open, completed: [] }
    })
  });
  const entry = await registrationFor(t, async () => null, { campus: { plan: (name, args) => planner(name, args) } });
  const client = await connect(t, entry);

  const { tools } = await client.listTools();
  const names = tools.map((tool) => tool.name);
  const tool = tools.find((candidate) => candidate.name === 'campus_agenda');
  assert.ok(tool, 'campus_agenda');
  assert.equal(tool.annotations?.readOnlyHint, true);
  assert.equal(tool.annotations?.openWorldHint, true);
  assert.ok(tool.description.length > 0);
  for (const name of ['campus_find_free_slots', 'bb_my_assignments', 'school_training_progress']) {
    assert.equal(names.includes(name), false, name);
  }

  const agenda = parseText(await client.callTool({ name: 'campus_agenda', arguments: { from: '2026-12-07', through: '2026-12-08' } }));
  assert.equal(agenda.state, 'ok');
  assert.equal(agenda.complete, true);
  assert.deepEqual(agenda.items.map((row) => row.title), ['高等数学', '交报告', '数值作业']);
  assert.deepEqual(agenda.review, { kind: 'local', label: '打开本地日历', url: 'https://ustc-campus.invalid/result?date=2026-12-07' });
  assert.equal(JSON.stringify(agenda).includes('PRIVATE-TEACHER'), false);
  assert.equal(JSON.stringify(agenda).includes('jw.ustc.edu.cn/private'), false);
  assert.equal(JSON.stringify(agenda).includes('bb.ustc.edu.cn/private'), false);
  assert.equal(agenda.items.find((row) => row.id === 'local_1').notes, 'PRIVATE-NOTE');
  assert.equal(agenda.items[0].id, 'school_1');

  const page1 = parseText(await client.callTool({ name: 'campus_agenda', arguments: { from: '2026-12-07', through: '2026-12-08', limit: 2 } }));
  assert.deepEqual(page1.items.map((row) => row.title), ['高等数学', '交报告']);
  assert.equal(page1.total, 3);
  assert.equal(page1.truncated, true);
  assert.equal(page1.nextOffset, 2);
  const page2 = parseText(await client.callTool({ name: 'campus_agenda', arguments: { from: '2026-12-07', through: '2026-12-08', offset: page1.nextOffset, limit: 2 } }));
  assert.deepEqual(page2.items.map((row) => row.title), ['数值作业']);
  assert.equal(page2.total, 3);
  assert.equal(page2.truncated, false);
  assert.equal(page2.nextOffset, null);

  const tooLong = await client.callTool({ name: 'campus_agenda', arguments: { from: '2026-12-01', through: '2027-01-05' } });
  assert.equal(tooLong.isError, true);
  assert.match(tooLong.content[0].text, /31 天/);
  const missing = await client.callTool({ name: 'campus_agenda', arguments: { from: '2026-12-07' } });
  assert.equal(missing.isError, true);
  const unknownKey = await client.callTool({ name: 'campus_agenda', arguments: { from: '2026-12-07', through: '2026-12-07', includeDemo: true } });
  assert.equal(unknownKey.isError, true);

  const guarded = createHostHandlers({ ustcCampus: { plan: () => assert.fail('越界区间不应到达 planner') } });
  assert.throws(() => guarded.campus_agenda({ from: '2026-12-01', through: '2027-01-05' }), /31/);
});

test('campus_agenda 在来源不完整时经 stdio 明确标注 partial，且不提供故障上报', async t => {
  const planner = createPlanner({
    readAgenda: async ({ from, through }) => ({
      from,
      through,
      timezone: 'Asia/Shanghai',
      entries: [],
      unscheduled: [],
      truncated: false,
      warnings: [],
      freshness: { school: { at: 1, stale: false }, exams: { at: 2, stale: false }, youth: { at: 3, stale: false }, reservations: { at: 4, stale: false }, assignments: { at: 5, stale: false } },
      school: { complete: true },
      exams: { complete: false },
      youth: { complete: true },
      reservations: { complete: true },
      assignments: { complete: false, open: [], completed: [] }
    })
  });
  const entry = await registrationFor(t, async () => null, { campus: { plan: (name, args) => planner(name, args) } });
  const client = await connect(t, entry);

  const agenda = parseText(await client.callTool({ name: 'campus_agenda', arguments: { from: '2026-12-07', through: '2026-12-07' } }));
  assert.equal(agenda.state, 'partial');
  assert.equal(agenda.complete, false);
  assert.match(agenda.message, /考试、BB 作业未完整核对/);
  assert.equal(agenda.report, undefined);
});

test('班车调休字段经 stdio 保留：调休上班、法定节假日与手动覆盖', async t => {
  const page = (dayType) => `<!doctype html>
<html>
  <body>
    <input type="radio" checked name="category" value="校园班车" />
    <input type="radio" checked name="week[]" value="${dayType}" />
    <div id="select_tip_msg">2026年8月30日运行。</div>
    <div class="transit-list"><ul class="mui-table-view">
      <li><button>东区</button><i class="fa fa-caret-right"></i><button>西区</button>
        <div><h5>发车时间：</h5><p>${dayType === '工作日' ? '7:30' : '11:35'}</p></div>
      </li>
    </ul></div>
  </body>
</html>`;
  const transit = createCampusTransit({
    now: () => Date.parse('2026-12-02T12:00:00+08:00'),
    fetch: async (url) => {
      const holiday = new URL(String(url)).searchParams.getAll('week[]').includes('节假日');
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'text/html; charset=utf-8' },
        text: async () => page(holiday ? '节假日' : '工作日')
      };
    }
  });
  const entry = await registrationFor(t, async () => null, { transit: { read: (query) => transit.read(query) } });
  const client = await connect(t, entry);
  const firstTime = (branch) => branch.departures?.[0]?.time ?? branch.routes?.[0]?.departures?.[0]?.time;
  const trip = { fromCampus: '东区', toCampus: '西区', date: '2026-10-10' };

  const both = parseText(await client.callTool({ name: 'campus_shuttle', arguments: trip }));
  assert.equal(both.state, 'needs_schedule_type');
  assert.deepEqual([both.autoScheduleType, both.dayBasis, both.dayBadge], ['workday', 'makeup_workday', '调休班']);
  assert.equal(firstTime(both.schedules.workday), '07:30');
  assert.equal(firstTime(both.schedules.holiday), '11:35');

  const makeup = parseText(await client.callTool({ name: 'campus_shuttle', arguments: { ...trip, scheduleType: 'workday' } }));
  assert.equal(makeup.state, 'ok');
  assert.equal(firstTime(makeup), '07:30');
  assert.deepEqual([makeup.autoScheduleType, makeup.dayBasis, makeup.dayBadge], ['workday', 'makeup_workday', '调休班']);

  const override = parseText(await client.callTool({ name: 'campus_shuttle', arguments: { ...trip, scheduleType: 'holiday' } }));
  assert.equal(override.state, 'ok');
  assert.equal(override.dayType, 'holiday');
  assert.equal(firstTime(override), '11:35');
  assert.deepEqual([override.autoScheduleType, override.dayBasis, override.dayBadge], ['workday', 'manual_override', '节假日']);

  const holiday = parseText(await client.callTool({ name: 'campus_shuttle', arguments: { fromCampus: '东区', toCampus: '西区', date: '2026-10-01' } }));
  assert.equal(holiday.state, 'needs_schedule_type');
  assert.deepEqual([holiday.autoScheduleType, holiday.dayBasis, holiday.dayBadge], ['holiday', 'holiday_calendar', '国庆节']);

  const weekday = parseText(await client.callTool({ name: 'campus_shuttle', arguments: { fromCampus: '东区', toCampus: '西区', date: '2026-12-03' } }));
  assert.deepEqual([weekday.autoScheduleType, weekday.dayBasis, weekday.dayBadge], ['workday', 'weekend_rule', '工作日']);
});

async function waitForNotifications(calls, count, timeout = 3000) {
  const deadline = Date.now() + timeout;
  while (calls.length < count) {
    if (Date.now() > deadline) throw new Error(`expected ${count} feedback notifications, got ${calls.length}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test('west reservation timeout stage survives stdio without forwarding arbitrary fields', async t => {
  const calls = [];
  const client = await connect(t, await registrationFor(t, async()=>null, {
    campus:{observeFault:(tool,fault)=>calls.push({tool,fault})},
    libraryBooking:{reservations:async()=>({state:'failure',fault:{category:'timeout',code:'library_records_timeout',reportable:true,raw:'private'}})}
  }));
  const result = parseText(await client.callTool({name:'library_my_reservations',arguments:{date:'2026-12-04'}}));
  assert.equal(result.report.args.kind,'timeout');
  assert.doesNotMatch(JSON.stringify(result),/private/);
  await waitForNotifications(calls,1);
  assert.deepEqual(calls,[{tool:'library_my_reservations',fault:{category:'timeout',code:'library_records_timeout',reportable:true}}]);
});

test('feedback-fault handler accepts only whitelisted {tool,kind} and forwards sanitized faults', async () => {
  assert.equal(Object.hasOwn(createHostHandlers({ ustcCampus: {} }), 'feedback-fault'), false);
  const calls = [];
  const handlers = createHostHandlers({
    ustcCampus: {
      observeFault(tool, fault) { calls.push({ tool, fault }); }
    }
  });
  assert.equal(typeof handlers['feedback-fault'], 'function');
  assert.deepEqual(handlers['feedback-fault']({ tool: 'school_timetable_status', kind: 'browser' }), { ok: true });
  assert.deepEqual(calls, [{ tool: 'school_timetable_status', fault: { category: 'browser', reportable: true } }]);
  assert.deepEqual(Object.keys(calls[0].fault).sort(), ['category', 'reportable']);

  for (const args of [
    null, [], {}, { tool: 'school_timetable_status' }, { kind: 'browser' },
    { tool: 'school_timetable_status', kind: 'browser', message: 'PRIVATE RAW' },
    { tool: 'school_timetable_status', kind: 'browser', code: 'private_code' },
    { tool: 'campus_report_issue', kind: 'internal' }, { tool: 'campus_fake_tool', kind: 'browser' },
    { tool: 'school_timetable_status', kind: 'arbitrary_private_value' },
    { tool: '__proto__', kind: 'internal' }, { tool: 'constructor', kind: 'internal' },
    { tool: 'school_timetable_status', kind: 'constructor' }
  ]) {
    assert.deepEqual(handlers['feedback-fault'](args), { ok: false });
  }
  assert.equal(calls.length, 1);

  const throwing = createHostHandlers({ ustcCampus: { observeFault() { throw new Error('private raw'); } } });
  assert.deepEqual(throwing['feedback-fault']({ tool: 'campus_shuttle', kind: 'timeout' }), { ok: true });
  const rejecting = createHostHandlers({ ustcCampus: { observeFault: () => Promise.reject(new Error('private raw')) } });
  assert.deepEqual(rejecting['feedback-fault']({ tool: 'campus_shuttle', kind: 'timeout' }), { ok: true });
  await new Promise((resolve) => setTimeout(resolve, 10));
});

test('MCP feedback-fault reports generated offers asynchronously without changing results', async (t) => {
  const calls = [];
  let summaryResult = {
    state: 'unavailable', reason: 'browser_launch_failed', message: 'PRIVATE RAW TEXT',
    fault: { category: 'browser', code: 'browser_launch_failed', reportable: true }
  };
  let mode = 'ok';
  const observeFault = (tool, fault) => {
    calls.push({ tool, fault });
    if (mode === 'throw') throw new Error('observer failed');
    if (mode === 'reject') return Promise.reject(new Error('observer rejected'));
    if (mode === 'hang') return new Promise(() => {});
  };
  const withoutObserver = await registrationFor(t, async () => ({ state: 'connected', count: 1 }));
  assert.equal(withoutObserver.env.CAMPUS_MCP_FEEDBACK, undefined);

  const uncertainId = '00000000-0000-4000-8000-000000000001';
  const timeoutId = '00000000-0000-4000-8000-000000000002';
  const verifiedId = '00000000-0000-4000-8000-000000000003';
  const entry = await registrationFor(t, async () => summaryResult, {
    campus: { observeFault },
    libraryBooking: {
      status: async ({ planId }) => {
        if (planId === timeoutId) throw Object.assign(new Error('timeout'), { code: 'IPC_TIMEOUT' });
        if (planId === uncertainId) {
          return {
            state: 'uncertain', campus: '西区图书馆', operation: 'reserve', planId,
            requestSent: true, accepted: null, requiresUserAction: false, untrustedContent: true,
            fault: { category: 'uncertain', code: 'library_receipt_uncertain', reportable: true }
          };
        }
        return { state: 'verified', planId };
      }
    }
  });
  assert.equal(entry.env.CAMPUS_MCP_FEEDBACK, '1');
  const client = await connect(t, entry);
  const toolNames = (await client.listTools()).tools.map((tool) => tool.name);
  assert.equal(toolNames.includes('feedback-fault'), false, 'no model-facing tool is added');
  assert.equal(toolNames.includes('school_timetable_status'), true);
  assert.equal(toolNames.includes('library_booking_status'), true);

  const status = parseText(await client.callTool({ name: 'school_timetable_status', arguments: {} }));
  assert.equal(status.report?.args?.tool, 'school_timetable_status');
  assert.equal(status.report?.args?.kind, 'browser');
  await waitForNotifications(calls, 1);
  assert.deepEqual(calls[0], { tool: 'school_timetable_status', fault: { category: 'browser', reportable: true } });
  assert.doesNotMatch(JSON.stringify(calls), /PRIVATE|browser_launch_failed|message/);

  const lib = parseText(await client.callTool({ name: 'library_booking_status', arguments: { planId: uncertainId } }));
  assert.equal(lib.report?.args?.kind, 'uncertain');
  await waitForNotifications(calls, 2);
  assert.deepEqual(calls[1], { tool: 'library_booking_status', fault: { category: 'uncertain', reportable: true } });

  const timeoutResult = await client.callTool({ name: 'library_booking_status', arguments: { planId: timeoutId } });
  assert.equal(timeoutResult.isError, true);
  const timeout = JSON.parse(timeoutResult.content.at(-1).text);
  assert.equal(timeout.report?.args?.kind, 'timeout');
  await waitForNotifications(calls, 3);
  assert.deepEqual(calls[2], { tool: 'library_booking_status', fault: { category: 'timeout', reportable: true } });

  summaryResult = { state: 'connected', count: 3 };
  const healthy = parseText(await client.callTool({ name: 'school_timetable_status', arguments: {} }));
  assert.equal(healthy.report, undefined);
  const verified = parseText(await client.callTool({ name: 'library_booking_status', arguments: { planId: verifiedId } }));
  assert.equal(verified.report, undefined);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(calls.length, 3, 'healthy and verified results emit nothing');

  summaryResult = {
    state: 'unavailable', reason: 'browser_launch_failed', message: 'PRIVATE RAW TEXT',
    fault: { category: 'browser', code: 'browser_launch_failed', reportable: true }
  };
  for (const [nextMode, expected] of [['throw', 4], ['reject', 5], ['hang', 6]]) {
    mode = nextMode;
    const started = Date.now();
    const out = parseText(await Promise.race([
      client.callTool({ name: 'school_timetable_status', arguments: {} }),
      new Promise((_, reject) => setTimeout(() => reject(new Error('tool blocked on feedback observer')), 2000))
    ]));
    assert.equal(out.report?.args?.kind, 'browser', nextMode);
    await waitForNotifications(calls, expected);
    assert.ok(Date.now() - started < 2000, nextMode);
  }
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(calls.length, 6, 'observer failures do not retry or recurse');

  mode = 'ok';
  const offlineEntry = { ...entry, env: { ...entry.env } };
  delete offlineEntry.env.CAMPUS_MCP_PIPE;
  delete offlineEntry.env.CAMPUS_MCP_IPC_TOKEN;
  const offlineClient = await connect(t, offlineEntry);
  const offline = parseText(await offlineClient.callTool({ name: 'school_timetable_status', arguments: {} }));
  assert.equal(offline.status, 'unavailable');
  assert.equal(calls.length, 6, 'missing pipe swallows the feedback notification');
});

test('native tools require BB approval once, forward sanitized faults and never observe the report tool', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'campus-tools-observe-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const toolsUrl = new URL('../src/tools.mjs', import.meta.url).href;
  const stub = name => `data:text/javascript,${encodeURIComponent(name === 'dsh-tools' ? 'export const defineTool = tool => tool;' : 'export const inject = []; export function apply() {}')}`;
  const hook = join(dir, 'hooks.mjs'), child = join(dir, 'child.mjs'), outPath = join(dir, 'out.json');
  writeFileSync(hook, `export async function resolve(specifier, context, next) {
    if (specifier === '@deepseek-ai/dsh-tools') return { url: ${JSON.stringify(stub('dsh-tools'))}, shortCircuit: true };
    if (specifier.startsWith('@deepseek-ai/')) return { url: ${JSON.stringify(stub('other'))}, shortCircuit: true };
    return next(specifier, context);
  }`);
  writeFileSync(child, `
    import { register } from 'node:module';
    import { writeFileSync } from 'node:fs';
    register(${JSON.stringify(pathToFileURL(hook).href)});
    const { apply } = await import(${JSON.stringify(toolsUrl)});
    const calls = [];
    let observeMode = 'ok';
    const observeFault = (tool, fault, ...rest) => {
      calls.push({ tool, fault, restCount: rest.length });
      if (observeMode === 'throw') throw new Error('observer failed');
      if (observeMode === 'reject') return Promise.reject(new Error('observer rejected'));
      if (observeMode === 'hang') return new Promise(() => {});
    };
    const registered = new Map(), scopes = [];
    const { createBbActions } = await import(${JSON.stringify(new URL('../src/bb-actions.mjs', import.meta.url).href)});
    const { createBb } = await import(${JSON.stringify(new URL('../src/bb.mjs', import.meta.url).href)});
    const { createFake } = await import(${JSON.stringify(new URL('./fixtures/bb-browser.mjs', import.meta.url).href)});
    const { context, sim } = createFake();
    const actions = createBbActions({bb:createBb({withSchoolContext:cb=>cb(context),withSchoolPage:cb=>cb(context)}),owner:()=> 'owner-a',accountLabel:()=> '账号甲'});
    const questions = [];
    const ctx = {
      ustcBb: { submitDirect:(args,approve,signal)=>actions.submitDirect(args,signal,approve) },
      ustcCampus: {
        observeFault,
        saveEvent: ({ id }) => {
          if (id === 'throw') throw new Error('PRIVATE RAW FAILURE');
          if (id === 'input') throw Object.assign(new Error('bad input'), { name: 'CampusInputError' });
          if (id === 'not-found') return { state: 'not_found', message: 'not found' };
          if (id === 'fault-result') return { state: 'unavailable', message: 'PRIVATE RAW', fault: { category: 'storage', code: 'storage_error', reportable: true } };
          return { state: 'saved', item: { id, title: 'x', date: '2026-12-08' } };
        }
      },
      ustcLibraryBooking: {
        confirm: async ({ planId }) => {
          if (planId === 'uncertain-plan') return { state: 'uncertain', planId, message: '待核实', requestSent: true };
          if (planId === 'throw-plan') throw new Error('PRIVATE SUBMIT FAILURE');
          if (planId === 'auth-plan') throw Object.assign(new Error('login required'), { code: 'SCHOOL_NOT_CONNECTED' });
          if (planId === 'not-found') return { state: 'not_found', planId };
          return { state: 'verified', planId };
        }
      },
      ustcHsLibrary: { confirm: async () => ({ state: 'verified' }) },
      ustcYouthActions: { confirm: async () => ({ state: 'verified' }) },
      tools: { register: tool => registered.set(tool.name, tool) },
      inject(deps, callback) { if (deps.includes('userQuestions')) scopes.push(callback); },
      get(key) { return key === 'userQuestions' ? { async ask({questions:[question]}) {
        questions.push(question);
        return {answers:[{id:question.id,selected:[questions.length===1?'不提交':'确认提交']}]};
      } } : null; }
    };
    apply(ctx);
    for (const cb of scopes) cb({ ...ctx, tools: { register: tool => registered.set(tool.name, tool) } });
    const exec = { agent: { session: { header: { origin: 'main' } } }, signal: new AbortController().signal };
    const saveTool = registered.get('campus_save_event');
    const libTool = registered.get('campus_submit_library_booking');
    const reportTool = registered.get('campus_report_issue');
    const observe = async (fn) => {
      const before = calls.length;
      const out = await Promise.race([
        fn(),
        new Promise((_, reject) => setTimeout(() => reject(new Error('tool blocked on observer')), 2000))
      ]);
      return { out: JSON.parse(out), added: calls.slice(before) };
    };
    const results = {};
    const file = ${JSON.stringify(join(dir,'synthetic.pdf'))};
    writeFileSync(file,'synthetic-submission');
    const submit = async () => JSON.parse(await registered.get('campus_submit_bb_assignment').execute({courseId:'_1_1',contentId:'_2_1',filePaths:file,comment:'合成附言'},exec));
    results.bbReject = [await submit(), sim.posts, sim.files?.length ?? 0];
    results.bbAccept = [await submit(), sim.posts, questions];
    results.saveResult = await observe(() => saveTool.execute({ id: 'fault-result' }, exec));
    results.saveThrow = await observe(() => saveTool.execute({ id: 'throw' }, exec));
    results.saveInput = await observe(() => saveTool.execute({ id: 'input' }, exec));
    results.saveNotFound = await observe(() => saveTool.execute({ id: 'not-found' }, exec));
    results.libUncertain = await observe(() => libTool.execute({ planId: 'uncertain-plan' }, exec));
    results.libThrow = await observe(() => libTool.execute({ planId: 'throw-plan' }, exec));
    results.libAuth = await observe(() => libTool.execute({ planId: 'auth-plan' }, exec));
    results.libNotFound = await observe(() => libTool.execute({ planId: 'not-found' }, exec));
    results.report = await observe(() => reportTool.execute({ mode: 'automatic', tool: 'campus_shuttle', kind: 'timeout' }, { agent: { session: { header: { origin: 'subagent' } } }, signal: exec.signal }));
    observeMode = 'throw';
    results.observeThrow = await observe(() => saveTool.execute({ id: 'fault-result' }, exec));
    observeMode = 'reject';
    results.observeReject = await observe(() => saveTool.execute({ id: 'fault-result' }, exec));
    observeMode = 'hang';
    results.observeHang = await observe(() => saveTool.execute({ id: 'fault-result' }, exec));
    writeFileSync(${JSON.stringify(outPath)}, JSON.stringify({ calls, results }));
  `);
  await new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, ['--no-warnings', child], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    proc.stderr.on('data', chunk => { stderr += chunk; });
    proc.on('error', reject);
    proc.on('exit', code => code === 0 ? resolve() : reject(new Error(stderr)));
  });
  const { calls, results } = JSON.parse(readFileSync(outPath, 'utf8'));

  assert.equal(results.bbReject[0].state, 'stopped_before_write');
  assert.deepEqual(results.bbReject.slice(1), [0,0]);
  assert.equal(results.bbAccept[0].state, 'submitted');
  assert.equal(results.bbAccept[1], 1);
  assert.equal(results.bbAccept[2].length, 2);
  assert.match(results.bbAccept[2][1].detail, /账号甲.*合成作业.*2099.*合成附言.*synthetic.pdf.*首次提交/s);
  assert.doesNotMatch(JSON.stringify(results.bbAccept[0]), /synthetic.pdf|合成附言|账号甲/);
  assert.equal(results.saveResult.added.length, 1);
  assert.deepEqual(results.saveResult.added[0], {
    tool: 'campus_save_event',
    fault: { category: 'storage', code: 'storage_error', reportable: true },
    restCount: 0
  });
  assert.equal(results.saveResult.out.report?.args?.tool, 'campus_save_event');
  assert.equal(results.saveResult.out.fault, undefined);

  assert.equal(results.saveThrow.added.length, 1);
  assert.deepEqual(results.saveThrow.added[0].fault, { category: 'internal', code: 'unexpected_error', reportable: true });
  assert.equal(results.saveThrow.out.state, 'unavailable');
  assert.equal(results.saveThrow.out.report?.args?.kind, 'internal');

  assert.equal(results.saveInput.added.length, 0);
  assert.equal(results.saveInput.out.state, 'invalid');
  assert.equal(results.saveNotFound.added.length, 0);
  assert.equal(results.saveNotFound.out.report, undefined);

  assert.equal(results.libUncertain.added.length, 1);
  assert.equal(results.libUncertain.added[0].tool, 'campus_submit_library_booking');
  assert.deepEqual(results.libUncertain.added[0].fault, { category: 'uncertain', code: 'receipt_uncertain', reportable: true });
  assert.equal(results.libUncertain.out.report?.args?.kind, 'uncertain');

  assert.equal(results.libThrow.added.length, 1);
  assert.deepEqual(results.libThrow.added[0].fault, { category: 'uncertain', code: 'unexpected_error', reportable: true });
  assert.equal(results.libThrow.out.report?.args?.kind, 'uncertain');

  assert.equal(results.libAuth.added.length, 0);
  assert.equal(results.libAuth.out.state, 'incomplete');
  assert.equal(results.libNotFound.added.length, 0);
  assert.equal(results.report.added.length, 0);
  assert.equal(results.report.out.state, 'unavailable');

  for (const key of ['observeThrow', 'observeReject', 'observeHang']) {
    assert.equal(results[key].added.length, 1, key);
    assert.equal(results[key].out.state, 'unavailable', key);
    assert.equal(results[key].out.report?.args?.kind, 'storage', key);
  }
  assert.doesNotMatch(JSON.stringify(calls), /PRIVATE|message/);
  assert.equal(calls.some((call) => call.restCount !== 0), false);
});
