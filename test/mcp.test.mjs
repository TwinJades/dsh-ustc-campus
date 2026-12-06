import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { connect as netConnect } from 'node:net';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

import {
  apply,
  buildMcpRegistration,
  createCampusPipe,
  createHostHandlers,
  normalizeSchoolStatus
} from '../src/mcp-host.mjs';
import { parseCalendar } from '../src/calendar.mjs';
import { openCampus } from '../src/state.mjs';
import { createBbActions } from '../src/bb-actions.mjs';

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

test('BB MCP supports inspecting, direct file-path submission, and optional owner review request', async t => {
  const id = '38e82d1f-9b11-4da8-8a20-36ab17482a8f';
  const calls=[];
  const listCalls=[];
  const inspectCalls=[];
  const submitCalls=[];
  let status='uncertain';
  const assignment={title:'合成作业',reviewUrl:'https://www.bb.ustc.edu.cn/webapps/assignment/uploadAssignment?course_id=_1_1&content_id=_2_1&mode=view'};
  const entry=await registrationFor(t,async()=>null,{bb:{
    listCourses:async()=>({courses:[{id:'_1_1',title:'合成课程'}]}),
    listAssignments:async args=>{listCalls.push(args);return {courseId:args.courseId,assignments:[{contentId:'_2_1',submissionState:args.checkStatus?'not_submitted':'not_checked'}]};},
    inspectAssignment:async args=>{inspectCalls.push(args);return {courseId:args.courseId,contentId:args.contentId,title:'合成作业',reviewUrl:assignment.reviewUrl,pageKind:'upload_form',submissionState:'not_submitted',submitted:false};},
    request:async args=>{calls.push(args);return {id,assignment,preparation:calls.length===1?null:{state:status}};},
    submitDirect:async args=>{submitCalls.push(args);return {id,assignment,preparation:{state:'verified',result:{newAttemptId:'_3_1',submittedAtText:'10:00',attachmentCount:args.filePaths.length}}};},
    status:async()=>({id,assignment,preparation:{state:status,comment:'PRIVATE-COMMENT',files:[{filename:'private-name.pdf'}],result:status==='verified'?{newAttemptId:'_3_1',submittedAtText:'10:00',attachmentCount:1}:{message:'待传附件数量与准备记录不一致。'}}}),
  }});
  const client=await connect(t,entry);
  const names=(await client.listTools()).tools.map(x=>x.name);
  assert(names.includes('bb_request_submission'));
  assert(names.includes('bb_inspect_assignment'));
  assert(names.includes('bb_submit_assignment'));
  const direct=parseText(await client.callTool({name:'bb_submit_assignment',arguments:{courseId:'_1_1',contentId:'_2_1',filePaths:['D:/tmp/lab.pdf']}}));
  assert.equal(direct.state,'verified');
  assert.equal(direct.preparation.receipt.attachmentCount,1);
  assert.equal(direct.review.url,assignment.reviewUrl);
  assert.deepEqual(submitCalls,[{courseId:'_1_1',contentId:'_2_1',filePaths:['D:/tmp/lab.pdf'],comment:'',resubmit:false,allowLate:false}]);
  const listed=parseText(await client.callTool({name:'bb_list_assignments',arguments:{courseId:'_1_1',checkStatus:true}}));
  assert.equal(listed.assignments[0].submissionState,'not_submitted');
  assert.deepEqual(listCalls,[{courseId:'_1_1',checkStatus:true}]);
  const inspected=parseText(await client.callTool({name:'bb_inspect_assignment',arguments:{courseId:'_1_1',contentId:'_2_1'}}));
  assert.equal(inspected.submissionState,'not_submitted');
  assert.equal(inspected.review.url,assignment.reviewUrl);
  assert.deepEqual(inspectCalls,[{courseId:'_1_1',contentId:'_2_1',includeAttachmentNames:false}]);
  const reply=parseText(await client.callTool({name:'bb_request_submission',arguments:{courseId:'_1_1',contentId:'_2_1'}}));
  assert.equal(reply.id,id);assert.equal(reply.preparation,null);
  assert.equal(reply.state,'awaiting_materials');
  assert.match(reply.message,/尚未提交/);
  assert.equal(reply.review.url,`https://ustc-campus.invalid/bb/${id}`);
  assert.deepEqual(calls,[{courseId:'_1_1',contentId:'_2_1'}]);
  const repeated=parseText(await client.callTool({name:'bb_request_submission',arguments:{courseId:'_1_1',contentId:'_2_1'}}));
  assert.equal(repeated.state,'uncertain');
  assert.match(repeated.message,/bb_submission_status/);
  assert.equal(repeated.preparation.receipt,null);
  const uncertain=parseText(await client.callTool({name:'bb_submission_status',arguments:{id}}));
  assert.equal(uncertain.state,'uncertain');
  assert.equal(uncertain.preparation.receipt,null);
  assert.equal(uncertain.review.url,assignment.reviewUrl);
  status='stopped_before_write';
  const stopped=parseText(await client.callTool({name:'bb_submission_status',arguments:{id}}));
  assert.equal(stopped.state,'stopped_before_write');
  assert.match(stopped.message,/提交请求未发出。 待传附件数量与准备记录不一致。/);
  status='verified';
  const receipt=parseText(await client.callTool({name:'bb_submission_status',arguments:{id}}));
  assert.deepEqual(receipt.preparation,{state:'verified',receipt:{attemptId:'_3_1',submittedAt:'10:00',attachmentCount:1}});
  assert.equal(receipt.state,'verified');
  assert.match(receipt.message,/核实成功/);
  assert.equal(receipt.review.kind,'official_record_page');
  assert.equal(receipt.review.url,assignment.reviewUrl);
  assert.doesNotMatch(JSON.stringify(receipt),/PRIVATE-COMMENT|private-name/);
});

test('BB MCP missing submission status is a structured not_found result', async t => {
  const id = '00000000-0000-0000-0000-000000000000';
  const bb = createBbActions({ bb: {} });
  const entry = await registrationFor(t, async () => null, { bb });
  const client = await connect(t, entry);
  const result = await client.callTool({ name: 'bb_submission_status', arguments: { id } });
  assert.notEqual(result.isError, true);
  const out = parseText(result);
  assert.deepEqual({ state: out.state, id: out.id, message: out.message }, await bb.status(id));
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
    'date',
    'end',
    'endTime',
    'kind',
    'location',
    'source',
    'start',
    'startTime',
    'time',
    'title'
  ]);
  assert.equal(first.title, '数据结构A');
  assert.equal(first.date, '2026-12-04');
  assert.equal(first.startTime, '14:00');
  assert.equal(first.endTime, '15:30');
  assert.equal(first.time, '14:00–15:30');
  assert.equal(first.location, '东区 一教 101');
  assert.equal(first.kind, 'course');
  assert.equal(first.allDay, false);
  assert.equal(Number.isSafeInteger(first.start), true);
  assert.equal(payload.entries[1].title, '数据结构A 期中考试');
  assert.equal(payload.entries[1].location, '西区 二教 201');

  const serialized = JSON.stringify(payload);
  assert.equal(serialized.includes('SECRET'), false);
  assert.equal(serialized.includes('studentId'), false);
  assert.equal(serialized.includes('semesterId'), false);
  assert.equal(serialized.includes('startUnit'), false);
  assert.equal(serialized.includes('internalId'), false);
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

  const restored = parseText(await client.callTool({
    name: 'calendar_edit',
    arguments: { action: 'restore', id }
  }));
  assert.equal(restored.status, 'restored');
  assert.equal(restored.item.title, '小组会议（改）');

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
