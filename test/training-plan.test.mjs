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
function make({entry = shape(302,PERSONAL_PLAN_URL,'',{location:info}), html = page, root=tree,
  grades=async()=>sheet, selection=async()=>({codes:['001002'],complete:true}), epoch=()=>0}={}) {
  const requested=[];
  const request = {get:async (url,options)=>{
    requested.push(url);
    assert.equal(options.maxRedirects,0);
    if(url===PERSONAL_PLAN_URL)return typeof entry==='function'?entry():entry;
    if(url===info)return shape(200,url,html);
    assert.equal(url,modules);
    return shape(200,url,root);
  }};
  const service=createTrainingPlan({withSchoolContext:operation=>operation({request}),readGrades:grades,readSelectedCourses:selection,currentEpoch:epoch});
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
  assert.equal(outage.modules[0].children[0].courses[0].match,undefined);
});
