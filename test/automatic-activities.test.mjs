import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openCampus } from '../src/state.mjs';

test('public second-classroom activity stays out of personal agenda until explicitly saved', t => {
  const dir = mkdtempSync(join(tmpdir(),'campus-public-activity-'));
  const now = Date.parse('2026-12-02T12:00:00+08:00');
  const idea = { id:'library-lecture:/example/',source:'library-lecture',title:'公开合成讲座',url:'https://lib.ustc.edu.cn/example/',date:'2026-12-02',time:'16:00–17:00',location:'测试教室',start:now+4*3600000,end:now+5*3600000,secondClassroom:true };
  writeFileSync(join(dir,'feed.json'),JSON.stringify({version:1,sources:{'library-lecture':{fetchedAt:now,error:null,items:[idea,{...idea,id:'library-lecture:/plain/',title:'非二课',secondClassroom:false}]}}}));
  const campus = openCampus(dir,{now:()=>now,fetch:async()=>{throw new TypeError('offline')}});
  t.after(()=>{campus.close();rmSync(dir,{recursive:true,force:true})});
  const range = {from:'2026-12-02',through:'2026-12-02'};
  const view=()=>campus.agenda(range).entries;
  assert.deepEqual(view(),[]);
  assert.equal(campus.queryFeed({source:'library-lecture'}).items.find(x=>x.id===idea.id)?.secondClassroom,true);
  const result=campus.saveEvent({id:idea.id});
  assert.equal(result.status,'saved');
  assert.match(result.note,/未报名/);
  assert.deepEqual(view().map(x=>x.title),[idea.title]);
});

test('a saved Youth activity and its confirmed enrollment appear only once, at the confirmed time', t => {
  const dir = mkdtempSync(join(tmpdir(), 'campus-enrollment-dedup-'));
  const date = '2026-12-02';
  const start = Date.parse(`${date}T16:00:00+08:00`);
  const campus = openCampus(dir);
  t.after(() => { campus.close(); rmSync(dir, { recursive: true, force: true }); });
  const saved = { id: 'youth-enrolling:design', source: 'youth-enrolling', title: '合成活动', date, start, end: start + 3_600_000, intent: 'activity' };
  campus.queryFeed({ extraItems: [saved] });
  campus.saveEvent({ id: saved.id });
  const official = { ...saved, id: 'youth_design', kind: 'event', start: start + 3_600_000, end: start + 7_200_000 };
  const range = { from: date, through: date };
  assert.deepEqual(campus.agenda(range, { schoolEntries: [official] }).entries.map(row => [row.id, row.start]), [[official.id, official.start]]);
  assert.deepEqual(campus.agenda(range).entries.map(row => row.id), [saved.id]);
});
