import assert from 'node:assert/strict';
import test from 'node:test';
import { createTrainingPlan, PERSONAL_PLAN_URL } from '../src/training-plan.mjs';

const info = `${PERSONAL_PLAN_URL}/info/123`;
const modules = `${PERSONAL_PLAN_URL}/root-module-json/456`;
const page = `<table><tr><td>2026</td><td id="requiredTotalCredits"></td></tr></table>
<script>const request = {url: '../root-module-json/456'}</script>`;
const lesson = (code, flags = {}) => ({ compulsory: true, termTextZhs: ['2027春'], course: {code,nameZh:`课程 ${code}`,credits:3}, ...flags });
const row = (code, passed, visible = true) => ({ courseCode:code, passed, visible });
const tree = {requireInfo:{requiredCredits:164.5},children:[{type:{nameZh:'通修'},children:[{type:{nameZh:'数学'},requireInfo:{requiredCredits:6},
  planCourses:['001001','001002','001003','001004','001005'].map(code=>lesson(code))}]}]};
const sheet = {state:'ok',trainTypeId:1,complete:true,overview:{passedCredits:11},grades:[
  row('001001',true),row('001001',false),row('001002',false),row('001003',false),row('001004',true,false)
]};
const shape = (status, url, value, headers={}) => ({status:()=>status,url:()=>url,headers:()=>headers,text:async()=>typeof value==='string'?value:JSON.stringify(value)});
function make({entry = shape(302,PERSONAL_PLAN_URL,'',{location:info}), html = page, root=tree, moduleUrl = modules,
  grades=async()=>sheet, selection=async()=>({codes:['001002'],complete:true}), epoch=()=>0,
  catalog=async()=>new Map()}={}) {
  const requested=[];
  const request = {get:async (url,options)=>{
    requested.push(url);
    assert.equal(options.maxRedirects,0);
    if(url===PERSONAL_PLAN_URL)return typeof entry==='function'?entry():entry;
    if(url===info)return shape(200,url,html);
    if(url===moduleUrl)return shape(200,url,root);
    assert.fail(`unexpected URL ${url}`);
  }};
  const service=createTrainingPlan({withSchoolContext:operation=>operation({request}),readGrades:grades,
    readSelectedCourses:selection,currentEpoch:epoch,readCourseCatalog:catalog});
  return {read:service.read,requested};
}

test('uses only the signed-in assignment and discovers its distinct module ID without user input',async()=>{
  const request=make();
  const result=await request.read({id:333,destination:'https://other.example/'});
  assert.deepEqual(request.requested,[PERSONAL_PLAN_URL,info,modules]);
  assert.equal(result.year,'2026');
  assert.equal(result.requiredCredits,164.5);
  assert.deepEqual(result.progress,{state:'ok',passedCredits:11});
  assert.deepEqual(result.modules[0].children[0].courses.map(x=>[x.code,x.match,x.terms[0]]),[
    ['001001','matched','2027春'],['001002','in_progress','2027春'],['001003','failed','2027春'],
    ['001004','unknown','2027春'],['001005','unmatched','2027春']
  ]);
  assert.doesNotMatch(JSON.stringify(result), /root-module-json|program\/info/);
});

test('direct 200 program entry resolves programId from inline script without a redirect', async () => {
  const directPage = `<table><tr><td>2026</td><td id="requiredTotalCredits"></td></tr></table>
<script>
// 换账号登录检测（旧接口 302→/ucas-sso/login→401）
var programId = 789;
window.__PROGRAM_ROOT_MODULE_BASE__ = '/for-std/program/root-module-json/';
</script>`;
  const moduleUrl = `${PERSONAL_PLAN_URL}/root-module-json/789`;
  const request = make({ entry: shape(200, PERSONAL_PLAN_URL, directPage), moduleUrl });
  const result = await request.read();

  assert.deepEqual(request.requested, [PERSONAL_PLAN_URL, moduleUrl]);
  assert.equal(result.state, 'ok');
  assert.equal(result.id, '789');
  assert.equal(result.year, '2026');
  assert.equal(result.requiredCredits, 164.5);
  assert.equal(result.modules[0].children[0].courses.length, 5);
  assert.doesNotMatch(JSON.stringify(result), /root-module-json|program\/info/);
});

test('planId selects a specific plan, hidden grades are counted and elective pools keep termTextZhs', async () => {
  const root = { children: [{
    type: { nameZh: '课程组' }, remark: '父模块',
    requireInfo: { requiredCredits: 2, requiredCourseNum: 1 },
    limitInfo: { creditsUpperLimit: 4, courseNumUpperLimit: 3 },
    planCourses: [
      { compulsory: true, termTextZhs: ['2027春'], course: { code: 'A1', nameZh: '必修课', credits: 2 } },
      { compulsory: false, termTextZhs: ['2027秋', '2028春'], course: { code: 'E1', nameZh: '选修课', credits: 1 } }
    ]
  }] };
  const grades = async () => ({
    state: 'ok', trainTypeId: 1, complete: true, overview: { passedCredits: 2 },
    grades: [row('A1', true, true), row('H1', true, false)]
  });
  const request = make({ root, grades });
  const plan = await request.read({ planId: '123' });
  assert.deepEqual(request.requested, [info, modules]);
  assert.equal(plan.id, '123');
  assert.equal(plan.hiddenGradeCount, 1);
  const [module] = plan.modules;
  assert.equal(module.requiredCredits, 2);
  assert.equal(module.requiredCourseCount, 1);
  assert.equal(module.creditsUpperLimit, 4);
  assert.equal(module.courseUpperLimit, 3);
  assert.equal(module.note, '父模块');
  assert.deepEqual(module.requiredCourses.map((course) => course.code), ['A1']);
  assert.deepEqual(module.electiveCourses.map((course) => course.code), ['E1']);
  assert.deepEqual(module.electiveCourses[0].termTextZhs, ['2027秋', '2028春']);
  assert.deepEqual(module.requiredCourses[0].termTextZhs, ['2027春']);

  const invalid = make();
  const rejected = await invalid.read({ planId: 'bad id' });
  assert.equal(rejected.state, 'unavailable');
  assert.match(rejected.message, /planId|ID/);
  assert.deepEqual(invalid.requested, []);
});

test('official sports and elective subgroups keep their requirements, limits and order separate from the choices', async () => {
  const root = { children: [{ type: { nameZh: '通修课程' }, requireInfo: { requiredSubModuleNum: 2 }, children: [
    { type: { nameZh: '体育通修' }, requireInfo: { requiredCredits: 4, requiredCourseNum: 4 }, children: [
      { type: { nameZh: '必修' }, remark: '基础体育', requireInfo: { requiredCredits: 1, requiredCourseNum: 1 }, planCourses: [lesson('PE00001')] },
      { type: { nameZh: '选修' }, remark: '体育选项', requireInfo: { requiredCredits: 3, requiredCourseNum: 3 },
        limitInfo: { creditsUpperLimit: 4, courseNumUpperLimit: 5 }, planCourses: [1, 2, 3, 4, 5, 6].map(id => lesson(`PE${id}`, { compulsory: false })) }
    ] },
    { type: { nameZh: '英语通修' }, reference: true }
  ] }] };
  const plan = await make({ root }).read();
  const [general] = plan.modules;
  const [sports, english] = general.children;
  const [base, options] = sports.children;
  assert.equal(general.requiredSubmoduleCount, 2);
  assert.deepEqual([sports.name, sports.requiredCredits, sports.requiredCourseCount], ['体育通修', 4, 4]);
  assert.deepEqual([base.note, base.requiredCredits, base.requiredCourseCount], ['基础体育', 1, 1]);
  assert.deepEqual([options.note, options.requiredCredits, options.requiredCourseCount, options.creditsUpperLimit, options.courseUpperLimit], ['体育选项', 3, 3, 4, 5]);
  assert.ok(options.courses.length > options.requiredCourseCount && options.courses.every(course => !course.required));
  assert.equal(english.external, true);
});

test('missing current enrollment and hidden or incomplete grades do not claim records are absent',async()=>{
  const noSchedule=await make({selection:async()=>{throw new Error('offline')}}).read();
  const incomplete=await make({grades:async()=>({...sheet,complete:false})}).read();
  assert.equal(noSchedule.modules[0].children[0].courses.at(-1).match,'unknown');
  assert.deepEqual(incomplete.modules[0].children[0].courses.map(x=>x.match),['matched','in_progress','unknown','unknown','unknown']);
});

test('an active login or MFA does not become an unavailable plan or an additional login prompt', async () => {
  for (const code of ['SCHOOL_LOGIN_PENDING', 'SCHOOL_MFA_REQUIRED']) {
    const plan = createTrainingPlan({ currentEpoch: () => 1, withSchoolContext: async () => { throw Object.assign(new Error(), { code }); } });
    assert.equal((await plan.read()).state, 'pending');
  }
});

test('a signed-out or expired session requests login without selecting a public plan',async()=>{
  for(const entry of [shape(302,PERSONAL_PLAN_URL,'',{location:'https://id.ustc.edu.cn/cas/login?service=test'}),
    shape(200,PERSONAL_PLAN_URL,'<input type=password>')]) {
    const {read,requested}=make({entry});
    assert.deepEqual(await read(),{state:'not_connected'});
    assert.deepEqual(requested,[PERSONAL_PLAN_URL]);
  }
});

test('rejects non-official or alternate routes and ambiguous module IDs',async()=>{
  for(const where of ['https://other.example/for-std/program/info/123','/for-std/program-search','/for-std/program/info/123?sid=99']) {
    const {read,requested}=make({entry:shape(302,PERSONAL_PLAN_URL,'',{location:where})});
    assert.equal((await read()).state,'unavailable');
    assert.deepEqual(requested,[PERSONAL_PLAN_URL]);
  }
  const {read,requested}=make({html:page+`<script>({url:'../root-module-json/555'})</script>`});
  assert.equal((await read()).state,'unavailable');
  assert.deepEqual(requested,[PERSONAL_PLAN_URL,info]);
});

test('drops the entire result across an account change; a grade outage preserves only the official plan',async()=>{
  let epoch=0;
  const changed=make({epoch:()=>epoch,grades:async()=>{epoch++;return sheet}});
  assert.deepEqual(await changed.read(),{state:'not_connected'});
  const outage=await make({grades:async()=>{throw new Error('offline')}}).read();
  assert.equal(outage.state,'ok');
  assert.deepEqual(outage.progress,{state:'unavailable',passedCredits:null});
  assert.deepEqual(outage.modules[0].progress, { state: 'unavailable', credits: null, courses: null, submodules: null });
});

const courseLesson = (code, credits = 1, flags = {}) => ({ compulsory: true, termTextZhs: ['2027春'], course: { code, nameZh: `课程 ${code}`, credits }, ...flags });
const creditRow = (code, passed, credits = 1, visible = true) => ({ courseCode: code, passed, visible, credits });
const gradesOf = (rows, complete = true) => async () => ({ state: 'ok', trainTypeId: 1, complete, overview: { passedCredits: 0 }, grades: rows });
const planRoot = (...modules) => ({ children: modules });
const optional = flags => ({ compulsory: false, ...flags });

test('each module reports the confirmed courses, credits and submodules its own requirement needs', async () => {
  const sports = { type: { nameZh: '体育通修' }, requireInfo: { requiredCredits: 4, requiredCourseNum: 4 }, children: [
    { type: { nameZh: '基础' }, requireInfo: { requiredCredits: 1, requiredCourseNum: 1 }, planCourses: [courseLesson('PE00001', 1)] },
    { type: { nameZh: '选项' }, requireInfo: { requiredCredits: 3, requiredCourseNum: 3 }, limitInfo: { creditsUpperLimit: 4, courseNumUpperLimit: 5 },
      planCourses: ['PE1', 'PE2', 'PE3', 'PE4', 'PE5'].map(code => courseLesson(code, 1, optional())) }
  ] };
  let plan = await make({ root: planRoot(sports),
    grades: gradesOf(['PE00001', 'PE1', 'PE2'].map(code => creditRow(code, true))),
    selection: async () => ({ codes: ['PE3'], complete: true }) }).read();
  const [foundation, options] = plan.modules[0].children;
  assert.deepEqual(foundation.progress, { state: 'met', credits: 1, courses: 1, submodules: null });
  assert.deepEqual(options.progress, { state: 'open', credits: 2, courses: 2, submodules: null });
  assert.deepEqual(plan.modules[0].progress, { state: 'open', credits: 3, courses: 3, submodules: null });

  plan = await make({ root: planRoot(sports), grades: gradesOf(['PE00001', 'PE1', 'PE2', 'PE3'].map(code => creditRow(code, true))),
    selection: async () => ({ codes: [], complete: true }) }).read();
  assert.deepEqual(plan.modules[0].progress, { state: 'met', credits: 4, courses: 4, submodules: null });

  plan = await make({ root: planRoot(sports), grades: gradesOf(['PE1', 'PE2', 'PE3', 'PE4'].map(code => creditRow(code, true))),
    selection: async () => ({ codes: [], complete: true }) }).read();
  assert.deepEqual(plan.modules[0].children[1].progress, { state: 'met', credits: 3, courses: 3, submodules: null });
  assert.deepEqual(plan.modules[0].progress, { state: 'open', credits: 3, courses: 3, submodules: null });
});

test('retakes and shared codes count once; conflicting credits stay unverified', async () => {
  const math = { type: { nameZh: '数学' }, requireInfo: { requiredCredits: 6, requiredCourseNum: 2 },
    planCourses: [courseLesson('M1', 3), courseLesson('M2', 3)] };
  let plan = await make({ root: planRoot(math), grades: gradesOf([
    creditRow('M1', true, 3), creditRow('M1', true, 3), creditRow('M2', true, 3)
  ]), selection: async () => ({ codes: [], complete: true }) }).read();
  assert.deepEqual(plan.modules[0].progress, { state: 'met', credits: 6, courses: 2, submodules: null });

  plan = await make({ root: planRoot(math), grades: gradesOf([
    creditRow('M1', true, 3), creditRow('M1', true, 4), creditRow('M2', true, 3)
  ]), selection: async () => ({ codes: [], complete: true }) }).read();
  assert.equal(plan.modules[0].progress.credits, null);
  assert.equal(plan.modules[0].progress.courses, 2);
  assert.equal(plan.modules[0].progress.state, 'unknown');
  const parent = { type: { nameZh: '理科' }, requireInfo: { requiredCourseNum: 2 }, children: [math] };
  plan = await make({ root: planRoot(parent), grades: gradesOf([
    creditRow('M1', true, 3), creditRow('M1', true, 4), creditRow('M2', true, 3)
  ]), selection: async () => ({ codes: [], complete: true }) }).read();
  assert.deepEqual(plan.modules[0].progress, { state: 'unknown', credits: null, courses: 2, submodules: null });

  const shared = { type: { nameZh: '跨组' }, children: [
    { type: { nameZh: '甲组' }, requireInfo: { requiredCredits: 3, requiredCourseNum: 1 }, planCourses: [courseLesson('S1', 3)] },
    { type: { nameZh: '乙组' }, requireInfo: { requiredCredits: 3, requiredCourseNum: 1 }, planCourses: [courseLesson('S1', 3)] }
  ] };
  plan = await make({ root: planRoot(shared), grades: gradesOf([creditRow('S1', true, 3)]),
    selection: async () => ({ codes: [], complete: true }) }).read();
  assert.deepEqual(plan.modules[0].children.map(module => module.progress.state), ['met', 'met']);
  assert.deepEqual(plan.modules[0].progress, { state: 'unknown', credits: 3, courses: 1, submodules: null, reason: 'shared' });
});

test('a choice quota is met by one satisfied subgroup, and an under-listed quota is not claimed complete', async () => {
  const group = { type: { nameZh: '任选' }, requireInfo: { requiredSubModuleNum: 1 }, children: [
    { type: { nameZh: '甲' }, requireInfo: { requiredCourseNum: 1 }, planCourses: [courseLesson('A1', 1)] },
    { type: { nameZh: '乙' }, requireInfo: { requiredCourseNum: 1 }, planCourses: [courseLesson('B1', 1)] },
    { type: { nameZh: '丙' }, requireInfo: { requiredCourseNum: 1 }, planCourses: [courseLesson('C1', 1)] }
  ] };
  let plan = await make({ root: planRoot(group), grades: gradesOf([creditRow('B1', true)]),
    selection: async () => ({ codes: [], complete: true }) }).read();
  assert.deepEqual(plan.modules[0].children.map(module => module.progress.state), ['open', 'met', 'open']);
  assert.deepEqual(plan.modules[0].progress, { state: 'met', credits: 1, courses: 1, submodules: 1 });

  const under = { type: { nameZh: '子模块不足' }, requireInfo: { requiredSubModuleNum: 3 }, children: [
    { type: { nameZh: '甲' }, requireInfo: { requiredCourseNum: 1 }, planCourses: [courseLesson('A1', 1)] },
    { type: { nameZh: '乙' }, requireInfo: { requiredCourseNum: 1 }, planCourses: [courseLesson('B1', 1)] }
  ] };
  plan = await make({ root: planRoot(under), grades: gradesOf([creditRow('A1', true), creditRow('B1', true)]),
    selection: async () => ({ codes: [], complete: true }) }).read();
  assert.equal(plan.modules[0].progress.state, 'unknown');
  assert.equal(plan.modules[0].progress.submodules, null);
  assert.equal(plan.modules[0].progress.courses, 2);

  const choose = { type: { nameZh: '择一' }, requireInfo: { requiredSubModuleNum: 1 }, children: [
    { type: { nameZh: '甲' }, requireInfo: { requiredCourseNum: 1 }, planCourses: [courseLesson('S1', 1)] },
    { type: { nameZh: '乙' }, requireInfo: { requiredCourseNum: 1 }, planCourses: [courseLesson('S1', 1)] }
  ] };
  plan = await make({ root: planRoot(choose), grades: gradesOf([creditRow('S1', true)]),
    selection: async () => ({ codes: [], complete: true }) }).read();
  assert.deepEqual(plan.modules[0].children.map(module => module.progress.state), ['met', 'met']);
  assert.deepEqual(plan.modules[0].progress, { state: 'met', credits: 1, courses: 1, submodules: 1 });
});

test('hidden, incomplete, non-attributable and in-progress evidence never reads as completed', async () => {
  const hidden = { type: { nameZh: '隐藏' }, requireInfo: { requiredCourseNum: 1 }, planCourses: [courseLesson('H1', 1)] };
  let plan = await make({ root: planRoot(hidden), grades: gradesOf([creditRow('H1', true, 1, false)]),
    selection: async () => ({ codes: [], complete: true }) }).read();
  assert.equal(plan.modules[0].progress.state, 'unknown');
  assert.equal(plan.modules[0].progress.courses, 0);

  plan = await make({ root: planRoot(hidden), grades: gradesOf([], false),
    selection: async () => ({ codes: [], complete: false }) }).read();
  assert.equal(plan.modules[0].progress.state, 'unknown');
  assert.equal(plan.modules[0].progress.credits, null);

  const free = { type: { nameZh: '自由选修' }, requireInfo: { requiredCredits: 2 } };
  plan = await make({ root: planRoot(free), grades: gradesOf([]), selection: async () => ({ codes: [], complete: true }) }).read();
  assert.deepEqual(plan.modules[0].progress, { state: 'unknown', credits: null, courses: null, submodules: null });

  const external = { type: { nameZh: '外引' }, reference: true };
  plan = await make({ root: planRoot({ type: { nameZh: '含外引' }, children: [external] }), grades: gradesOf([]),
    selection: async () => ({ codes: [], complete: true }) }).read();
  assert.equal(plan.modules[0].children[0].progress.state, 'unknown');
  assert.equal(plan.modules[0].progress.state, 'unknown');

  const empty = { type: { nameZh: '空组' } };
  plan = await make({ root: planRoot(empty), grades: gradesOf([]),
    selection: async () => ({ codes: [], complete: true }) }).read();
  assert.deepEqual(plan.modules[0].progress, { state: 'none', credits: null, courses: null, submodules: null });

  const known = { type: { nameZh: '无下限' }, planCourses: [courseLesson('K1', 2)] };
  plan = await make({ root: planRoot(known), grades: gradesOf([creditRow('K1', true, 2)]),
    selection: async () => ({ codes: [], complete: true }) }).read();
  assert.deepEqual(plan.modules[0].progress, { state: 'none', credits: 2, courses: 1, submodules: null });

  const ongoing = { type: { nameZh: '在修' }, requireInfo: { requiredCourseNum: 1 }, planCourses: [courseLesson('P1', 1)] };
  plan = await make({ root: planRoot(ongoing), grades: gradesOf([]),
    selection: async () => ({ codes: ['P1'], complete: true }) }).read();
  assert.deepEqual(plan.modules[0].progress, { state: 'open', credits: 0, courses: 0, submodules: null });
  assert.equal(plan.modules[0].courses[0].match, 'in_progress');
});

test('a capped subgroup cannot fill its parent beyond its own requirement or upper limit', async () => {
  const parent = { type: { nameZh: '上限父' }, requireInfo: { requiredCredits: 10, requiredCourseNum: 10 }, children: [
    { type: { nameZh: '上限子' }, limitInfo: { creditsUpperLimit: 3, courseNumUpperLimit: 3 },
      planCourses: ['A1', 'A2', 'A3', 'A4', 'A5', 'A6', 'A7', 'A8'].map(code => courseLesson(code, 1)) },
    { type: { nameZh: '普通子' }, planCourses: ['B1', 'B2'].map(code => courseLesson(code, 1)) }
  ] };
  const plan = await make({ root: planRoot(parent), grades: gradesOf(
    ['A1', 'A2', 'A3', 'A4', 'A5', 'A6', 'A7', 'A8', 'B1', 'B2'].map(code => creditRow(code, true))
  ), selection: async () => ({ codes: [], complete: true }) }).read();
  assert.deepEqual(plan.modules[0].children[0].progress, { state: 'none', credits: 3, courses: 3, submodules: null });
  assert.deepEqual(plan.modules[0].progress, { state: 'open', credits: 5, courses: 5, submodules: null });
});

test('capped subgroups that share a course still prove the parent when a disjoint allocation exists', async () => {
  const parent = { type: { nameZh: '重叠父' }, requireInfo: { requiredCredits: 6, requiredCourseNum: 6 }, children: [
    { type: { nameZh: '甲' }, limitInfo: { creditsUpperLimit: 3, courseNumUpperLimit: 3 },
      planCourses: ['X1', 'X2', 'X3', 'SHARED'].map(code => courseLesson(code, 1)) },
    { type: { nameZh: '乙' }, limitInfo: { creditsUpperLimit: 3, courseNumUpperLimit: 3 },
      planCourses: ['SHARED', 'Y1', 'Y2'].map(code => courseLesson(code, 1)) }
  ] };
  const plan = await make({ root: planRoot(parent), grades: gradesOf(
    ['X1', 'X2', 'X3', 'SHARED', 'Y1', 'Y2'].map(code => creditRow(code, true))
  ), selection: async () => ({ codes: [], complete: true }) }).read();
  assert.deepEqual(plan.modules[0].progress, { state: 'met', credits: 6, courses: 6, submodules: null });
});

test('cap plus a shared course without a proven disjoint allocation is unknown, not complete', async () => {
  const parent = { type: { nameZh: '未证父' }, requireInfo: { requiredCredits: 4, requiredCourseNum: 4 }, children: [
    { type: { nameZh: '甲' }, limitInfo: { creditsUpperLimit: 2, courseNumUpperLimit: 2 },
      planCourses: ['S', 'T', 'U'].map(code => courseLesson(code, 1)) },
    { type: { nameZh: '乙' }, limitInfo: { creditsUpperLimit: 2, courseNumUpperLimit: 2 }, planCourses: [courseLesson('S', 1)] }
  ] };
  const plan = await make({ root: planRoot(parent), grades: gradesOf(
    ['S', 'T', 'U'].map(code => creditRow(code, true))
  ), selection: async () => ({ codes: [], complete: true }) }).read();
  assert.deepEqual(plan.modules[0].progress, { state: 'unknown', credits: 3, courses: 3, submodules: null });
});

test('several required subgroups cannot share proof evidence to reach the quota', async () => {
  const parent = { type: { nameZh: '重叠要求' }, requireInfo: { requiredSubModuleNum: 4 }, children: [
    { type: { nameZh: '甲乙' }, requireInfo: { requiredCourseNum: 1 }, planCourses: ['X', 'Y'].map(code => courseLesson(code, 1)) },
    { type: { nameZh: '甲丙' }, requireInfo: { requiredCourseNum: 1 }, planCourses: ['X', 'Z'].map(code => courseLesson(code, 1)) },
    { type: { nameZh: '乙丙' }, requireInfo: { requiredCourseNum: 1 }, planCourses: ['Y', 'Z'].map(code => courseLesson(code, 1)) },
    { type: { nameZh: '甲乙丙' }, requireInfo: { requiredCourseNum: 1 }, planCourses: ['X', 'Y', 'Z'].map(code => courseLesson(code, 1)) }
  ] };
  const plan = await make({ root: planRoot(parent), grades: gradesOf(
    ['X', 'Y', 'Z'].map(code => creditRow(code, true))
  ), selection: async () => ({ codes: [], complete: true }) }).read();
  assert.deepEqual(plan.modules[0].children.map(module => module.progress.state), ['met', 'met', 'met', 'met']);
  assert.deepEqual(plan.modules[0].progress, { state: 'unknown', credits: 3, courses: 3, submodules: 2, reason: 'shared' });
});

const fourHistoryPage = page.replace('2026', '2025');
const fourHistoryModule = { type: { nameZh: '四史一课' }, remark: '选择性必修课', requireInfo: { requiredCredits: 1 } };
const catalogEntry = (code, category, classify = '', credits = 1) => ({
  code, name: `课程 ${code}`, credits, category, classify, valid: true
});

test('a 2025 four-history requirement without candidates is filled from the official catalog by exact code', async () => {
  const calls = [];
  const catalog = new Map([['marx1503', catalogEntry('MARX1503', '核心通识', '四史')]]);
  const plan = await make({ html: fourHistoryPage, root: planRoot(fourHistoryModule),
    grades: gradesOf([creditRow('MARX1503', true, 1)]),
    catalog: async codes => { calls.push(codes); return catalog; } }).read();
  assert.equal(calls.length, 1);
  assert.deepEqual([...calls[0]].sort(), ['HS1585M', 'MARX1501M', 'MARX1502M', 'MARX1503']);
  assert.equal(plan.modules[0].officialCandidates, 'catalog');
  assert.deepEqual(plan.modules[0].courses.map(course => course.code), ['MARX1503']);
  assert.deepEqual(plan.modules[0].progress, { state: 'met', credits: 1, courses: 1, submodules: null });
  assert.equal(plan.freeElectives.verifiedCredits, 0);
});

test('a graduate course named like a four-history course is never promoted by name', async () => {
  const catalog = new Map([['marx1503', catalogEntry('MARX1503', '研究生课程', '四史')]]);
  const plan = await make({ html: fourHistoryPage, root: planRoot(fourHistoryModule),
    grades: gradesOf([creditRow('MARX1503', true, 1)]), catalog: async () => catalog }).read();
  assert.deepEqual(plan.modules[0].courses, []);
  assert.deepEqual(plan.modules[0].progress, { state: 'unknown', credits: null, courses: null, submodules: null });
  assert.deepEqual(plan.freeElectives.courses.map(course => [course.code, course.status]), [['MARX1503', 'excluded']]);
  assert.equal(plan.freeElectives.verifiedCredits, 0);
  assert.equal(plan.freeElectives.state, 'partial');
});

test('the frozen four-history list is only a transient fallback, not a live-catalog override', async () => {
  const fallback = await make({ html: fourHistoryPage, root: planRoot(fourHistoryModule),
    grades: gradesOf([creditRow('MARX1503', true, 1)]),
    catalog: async () => { throw new Error('offline'); } }).read();
  assert.equal(fallback.modules[0].officialCandidates, 'frozen');
  assert.deepEqual(fallback.modules[0].courses.map(course => course.code).sort(),
    ['HS1585M', 'MARX1501M', 'MARX1502M', 'MARX1503']);
  assert.deepEqual(fallback.modules[0].progress, { state: 'met', credits: 1, courses: 1, submodules: null });
  const liveEmpty = await make({ html: fourHistoryPage, root: planRoot(fourHistoryModule),
    grades: gradesOf([creditRow('MARX1503', true, 1)]), catalog: async () => new Map() }).read();
  assert.deepEqual(liveEmpty.modules[0].courses, []);
  assert.equal(liveEmpty.modules[0].progress.state, 'unknown');
  const laterCohort = await make({ root: planRoot(fourHistoryModule),
    grades: gradesOf([creditRow('MARX1503', true, 1)]),
    catalog: async () => { throw new Error('offline'); } }).read();
  assert.deepEqual(laterCohort.modules[0].courses, []);
  assert.equal(laterCohort.modules[0].progress.state, 'unknown');
});

test('the 2026 plan keeps its own political elective candidates and is not duplicated', async () => {
  let calls = 0;
  const module = { type: { nameZh: '思政选修' }, requireInfo: { requiredCredits: 2, requiredCourseNum: 1 },
    planCourses: ['MARX1504', 'MARX1505', 'MARX1506'].map(code => courseLesson(code, 2, optional())) };
  const plan = await make({ root: planRoot(module), grades: gradesOf([creditRow('MARX1505', true, 2)]),
    catalog: async () => { calls += 1; return new Map(); } }).read();
  assert.equal(calls, 0);
  assert.deepEqual(plan.modules[0].courses.map(course => course.code), ['MARX1504', 'MARX1505', 'MARX1506']);
  assert.deepEqual(plan.modules[0].progress, { state: 'met', credits: 2, courses: 1, submodules: null });
  assert.equal(plan.freeElectives.verifiedCredits, 0);
});

test('free electives count only positively classified undergraduate and joint courses after explicit modules', async () => {
  const catalog = new Map([
    ['c', catalogEntry('C', '本科计划内课程', '', 3)],
    ['cs50001', catalogEntry('CS50001', '研究生课程', '', 3)],
    ['e', catalogEntry('E', '研究生课程', '', 3)],
    ['f', catalogEntry('F', '素能拓展课程', '', 1)]
  ]);
  const root = planRoot(
    { type: { nameZh: '通修' }, requireInfo: { requiredCredits: 2 }, planCourses: [courseLesson('A', 2)] },
    { type: { nameZh: '专业选修' }, requireInfo: { requiredCredits: 2 }, planCourses: [courseLesson('B', 3)] },
    { type: { nameZh: '自由选修课' }, remark: '见本科学习指南', requireInfo: { requiredCredits: 0 } }
  );
  const plan = await make({ root, grades: gradesOf([
    creditRow('A', true, 2), creditRow('B', true, 3), creditRow('C', true, 3),
    creditRow('CS50001', true, 3), creditRow('E', true, 3), creditRow('F', true, 1), creditRow('G', true, 1)
  ]), catalog: async () => catalog }).read();
  const free = plan.freeElectives;
  assert.equal(free.requiredCredits, 13);
  assert.equal(free.verifiedCredits, 7);
  assert.equal(free.unlistedCredits, 6);
  assert.equal(free.excessCredits, 1);
  assert.equal(free.pendingCount, 2);
  assert.equal(free.state, 'partial');
  assert.deepEqual(free.courses.filter(course => course.status === 'eligible').map(course => course.code), ['C', 'CS50001']);
  assert.deepEqual(free.courses.filter(course => course.status === 'excluded').map(course => course.code), ['E']);
  assert.deepEqual(free.courses.filter(course => course.status === 'pending').map(course => course.code), ['F', 'G']);
});

test('a complete plan needs no catalog call for free electives that are fully assigned', async () => {
  let calls = 0;
  const plan = await make({ root: planRoot(
    { type: { nameZh: '通修' }, requireInfo: { requiredCredits: 2 }, planCourses: [courseLesson('A', 2)] }
  ), grades: gradesOf([creditRow('A', true, 2)]),
  catalog: async () => { calls += 1; throw new Error('must not be called'); } }).read();
  assert.equal(calls, 0);
  assert.deepEqual(plan.freeElectives, {
    state: 'ok', verifiedCredits: 0, unlistedCredits: 0, excessCredits: 0,
    requiredCredits: 13, pendingCount: 0, courses: [], message: null
  });
});

test('an unavailable catalog leaves unlisted courses pending instead of claiming zero', async () => {
  const plan = await make({ root: planRoot(
    { type: { nameZh: '通修' }, requireInfo: { requiredCredits: 2 }, planCourses: [courseLesson('A', 2)] }
  ), grades: gradesOf([creditRow('A', true, 2), creditRow('C', true, 3)]),
  catalog: async () => { throw new Error('offline'); } }).read();
  assert.equal(plan.freeElectives.verifiedCredits, 0);
  assert.equal(plan.freeElectives.state, 'partial');
  assert.equal(plan.freeElectives.pendingCount, 1);
  assert.match(plan.freeElectives.message, /课程目录/);
  assert.deepEqual(plan.freeElectives.courses.map(course => [course.code, course.status]), [['C', 'pending']]);
});

test('the free elective floor follows the cohort guide', async () => {
  const plan = await make({ html: page.replace('2026', '2024'), root: planRoot(
    { type: { nameZh: '自由选修课' }, requireInfo: { requiredCredits: 0 } }
  ), grades: gradesOf([]) }).read();
  assert.equal(plan.freeElectives.requiredCredits, 16);
  assert.equal(plan.freeElectives.state, 'ok');
});

test('a course still attributed to an open requirement is not offered as free elective credit', async () => {
  const catalog = new Map([['out', catalogEntry('OUT', '本科计划内课程', '', 3)]]);
  const module = { type: { nameZh: '专业选修' }, requireInfo: { requiredCredits: 2, requiredCourseNum: 3 },
    planCourses: ['A', 'B', 'C'].map(code => courseLesson(code, 2)) };
  const plan = await make({ root: planRoot(module), grades: gradesOf([
    creditRow('A', true, 2), creditRow('B', true, 2), creditRow('OUT', true, 3)
  ]), catalog: async () => catalog }).read();
  assert.equal(plan.modules[0].progress.state, 'open');
  assert.equal(plan.freeElectives.excessCredits, 0);
  assert.equal(plan.freeElectives.unlistedCredits, 3);
  assert.equal(plan.freeElectives.verifiedCredits, 3);
});

test('a shared course is allocated once instead of reducing the free elective total twice', async () => {
  const catalog = new Map([['out', catalogEntry('OUT', '本科计划内课程', '', 3)]]);
  const root = planRoot(
    { type: { nameZh: '甲' }, requireInfo: { requiredCredits: 2 }, planCourses: [courseLesson('X', 2)] },
    { type: { nameZh: '乙' }, requireInfo: { requiredCredits: 2 }, planCourses: [courseLesson('X', 2)] }
  );
  const plan = await make({ root, grades: gradesOf([creditRow('X', true, 2), creditRow('OUT', true, 3)]),
    catalog: async () => catalog }).read();
  assert.deepEqual(plan.modules.map(module => module.progress.state), ['met', 'met']);
  assert.equal(plan.freeElectives.excessCredits, 0);
  assert.equal(plan.freeElectives.verifiedCredits, 3);
});

test('a course listed only in a no-requirement module is looked up instead of silently pending', async () => {
  const calls = [];
  const catalog = new Map([['free1', catalogEntry('FREE1', '本科计划内课程', '', 2)]]);
  const plan = await make({ root: planRoot(
    { type: { nameZh: '自由选修课' }, requireInfo: { requiredCredits: 0 }, planCourses: [courseLesson('FREE1', 2)] }
  ), grades: gradesOf([creditRow('FREE1', true, 2)]),
  catalog: async codes => { calls.push(codes); return catalog; } }).read();
  assert.deepEqual(calls, [['FREE1']]);
  assert.equal(plan.freeElectives.verifiedCredits, 2);
  assert.deepEqual(plan.freeElectives.courses.map(course => [course.code, course.status]), [['FREE1', 'eligible']]);
});
