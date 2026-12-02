import { test } from 'node:test';
import assert from 'node:assert/strict';
import { layoutWeek } from '../src/week-layout.mjs';

const week = Date.parse('2026-11-30');
const time = (date, value) => Date.parse(`${date}T${value}:00+08:00`);
const event = (title, date, from, to) => ({title,start:time(date,from),end:time(date,to)});

test('timed events align to Beijing hours, with concurrent events in separate lanes',()=>{
  const a = event('上午课','2026-11-30','09:45','11:20');
  const b = event('并行活动','2026-11-30','10:00','10:30');
  const c = event('晚间活动','2026-11-30','19:30','21:55');
  const {days} = layoutWeek(week,[c,b,a]);
  assert.deepEqual(days[0].timed.map(x=>[x.item.title,x.from,x.through,x.lane,x.lanes]),[
    [a.title,585,680,0,2],[b.title,600,630,1,2],[c.title,1170,1315,0,1],
  ]);
  assert.equal(days[1].timed.length,0);
});

test('all-day and unknown-time items are not assigned invented times; midnight events span both days',()=>{
  const allDay={...event('全天','2026-11-30','00:00','23:59'),allDay:true};
  const unknown={title:'待公布',date:'2026-12-01',start:null};
  const crossing={title:'跨日',start:time('2026-11-30','23:30'),end:time('2026-12-01','00:30')};
  const {start,end,days}=layoutWeek(week,[allDay,unknown,crossing]);
  assert.deepEqual(days[0].untimed,[allDay]);assert.deepEqual(days[1].untimed,[unknown]);
  assert.deepEqual([start,end],[0,1440]);
  assert.deepEqual(days.slice(0,2).map(d=>d.timed.map(x=>[x.from,x.through])),[[[1410,1440]],[[0,30]]]);
});
