import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openCampus } from '../src/state.mjs';

test('explicit future public second-classroom activity projects without enrollment and can be dismissed and restored', t => {
  const dir = mkdtempSync(join(tmpdir(),'campus-public-activity-'));
  const now = Date.parse('2026-12-02T12:00:00+08:00');
  const idea = { id:'library-lecture:/example/',source:'library-lecture',title:'公开合成讲座',url:'https://lib.ustc.edu.cn/example/',date:'2026-12-02',time:'16:00–17:00',location:'测试教室',start:now+4*3600000,end:now+5*3600000,secondClassroom:true };
  writeFileSync(join(dir,'feed.json'),JSON.stringify({version:1,sources:{'library-lecture':{fetchedAt:now,error:null,items:[idea,{...idea,id:'library-lecture:/plain/',title:'非二课',secondClassroom:false}]}}}));
  const campus = openCampus(dir,{now:()=>now,fetch:async()=>{throw new TypeError('offline')}});
  t.after(()=>{campus.close();rmSync(dir,{recursive:true,force:true})});
  const range = {from:'2026-12-02',through:'2026-12-02'};
  const view=()=>campus.agenda(range,{includePublicActivities:true}).entries;
  assert.deepEqual(view().map(x=>x.title),[idea.title]);
  assert.match(view()[0].source,/未核对报名/);
  const id=view()[0].id;
  assert.deepEqual(campus.agenda(range).entries,[]);
  assert.equal(campus.mutateItem({action:'remove',id,date:idea.date}).status,'hidden_imported');
  assert.deepEqual(view(),[]);
  assert.equal(campus.mutateItem({action:'restore',id}).status,'restored');
  assert.equal(view()[0].id,id);
});
