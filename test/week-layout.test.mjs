import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  assignCourseSlot,
  COURSE_COLOR_SLOTS,
  courseIdentity,
  hashCourseIdentity,
  layoutWeek
} from '../src/week-layout.mjs';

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

test('zero-length timed items stay inside their Beijing day', () => {
  const midnight = event('Monday', '2026-11-30', '00:00', '00:00');
  const last = event('Sunday', '2026-12-06', '23:59', '23:59');
  const next = event('Next Monday', '2026-12-07', '00:00', '00:00');
  const result = layoutWeek(week, [last, midnight, next]);
  assert.deepEqual(result.days.flatMap(day => day.timed.map(({ item }) => [day.date, item.title])), [
    ['2026-11-30', 'Monday'], ['2026-12-06', 'Sunday']
  ]);
  assert.deepEqual(result.days[6].timed.map(({ from, visualEnd }) => [from, visualEnd]), [[1439, 1440]]);
  assert.deepEqual(layoutWeek(week + 7 * 86_400_000, [last, next]).days[0].timed.map(({ item }) => item.title),
    ['Next Monday']);
});

const course = (title, date, from, to, extra = {}) => ({ ...event(title, date, from, to), kind: 'course', ...extra });

test('open Blackboard and local deadlines are readable point markers in the selected Beijing week', () => {
  const day = '2026-11-30';
  const due = (id, dueAt, extra) => ({ id, kind: 'assignment', dueAt, ...extra });
  const endOfWeek = due('last', '2026-12-06T23:59:00+08:00');
  const completed = due('complete', `${day}T10:00:00+08:00`, { done: true });
  const overlapping = due('bb', `${day}T02:00:00Z`);
  const local = { ...event('Local', day, '13:15', '13:15'), kind: 'task', id: 'local' };
  const dayOnly = { ...event('Day only', day, '00:00', '00:00'), allDay: true, kind: 'task' };
  const entries = [course('Class', day, '09:45', '11:20'), local, dayOnly, { ...local, id: 'done', done: true }, { ...dayOnly, done: true }];
  const assignments = [endOfWeek, completed, overlapping, due('bad', 'invalid'), due('next', '2026-12-07T00:00:00+08:00')];
  const result = layoutWeek(week, entries, assignments);
  assert.deepEqual(result.days[0].untimed, [dayOnly]);
  assert.deepEqual(result.days[0].timed.map(({ item, point, from, through, lane, lanes }) => [item.id, point, from, through, lane, lanes]), [
    [undefined, undefined, 585, 680, 0, 2], ['bb', 600, 600, 600, 1, 2], ['local', 795, 795, 795, 0, 1]
  ]);
  assert.deepEqual(result.days[6].timed.map(({ item, point, from, visualEnd }) => [item.id, point, from, visualEnd]), [['last', 1439, 1416, 1440]]);
  assert.equal(result.end, 1440);
  const next = layoutWeek(week + 7*86_400_000, entries, assignments);
  assert.deepEqual(next.days[0].timed.map(({ item, point }) => [item.id, point]), [['next', 0]]);
});

test('exact-same-time courses stack in one frame and keep events in a right-hand lane', () => {
  const morning = course('A课程', '2026-11-30', '09:45', '11:20');
  const parallel = course('B课程', '2026-11-30', '09:45', '11:20', { location: '另一间教室' });
  const early = { ...event('早开始的事项', '2026-11-30', '09:30', '10:15'), kind: 'event' };
  const partial = course('C课程', '2026-11-30', '10:00', '11:35');
  const { days } = layoutWeek(week, [partial, early, parallel, morning]);
  const blocks = days[0].timed;
  const stack = blocks.find((block) => block.members);
  assert.ok(stack, 'the two 09:45 courses share a stack unit');
  assert.equal(blocks.filter((block) => block.members).length, 1, 'a stack is one display unit');
  assert.deepEqual([stack.from, stack.through, stack.visualEnd], [585, 680, 680]);
  assert.equal(stack.compact, false);
  assert.deepEqual(stack.members.map((member) => member.item.title), ['A课程', 'B课程']);
  assert.deepEqual(stack.members.map((member) => member.stackIndex), [0, 1]);
  assert.ok(stack.members.every((member) => member.stackCount === 2 && member.stackKey === stack.stackKey));
  assert.ok(stack.members.every((member) => member.lane === stack.lane && member.lanes === stack.lanes));
  // Courses share two lanes; the earlier event is pushed to the right of both.
  assert.deepEqual([stack.lane, stack.lanes], [0, 3]);
  assert.deepEqual(blocks.map(({ lane, lanes }) => [lane, lanes]), [[2, 3], [0, 3], [1, 3]]);
  const partialBlock = blocks.find((block) => block.item?.title === 'C课程');
  assert.equal(partialBlock.lanes, 3);
  assert.equal(partialBlock.lane, 1);
});

test('stacking does not depend on input order and sorts members by title then stable id', () => {
  const first = course('B课程', '2026-11-30', '09:45', '11:20', { id: 'b' });
  const second = course('A课程', '2026-11-30', '09:45', '11:20', { id: 'a' });
  const signature = (entries) => layoutWeek(week, entries).days[0].timed
    .filter((block) => block.members)
    .map((block) => [block.stackKey, block.lane, block.lanes,
      block.members.map((member) => `${member.item.title}:${member.stackIndex}`)]);
  assert.deepEqual(signature([first, second]), signature([second, first]));
  assert.deepEqual(signature([first, second])[0][3], ['A课程:0', 'B课程:1']);
});

test('only positive courses with exactly equal raw start/end stack', () => {
  const short = course('同开始不同结束', '2026-11-30', '10:00', '11:00');
  const long = course('同开始不同结束长', '2026-11-30', '10:00', '11:35');
  const overlap = layoutWeek(week, [short, long]).days[0].timed;
  assert.equal(overlap.some((block) => block.members), false);
  assert.deepEqual(overlap.map(({ lane, lanes }) => [lane, lanes]), [[0, 2], [1, 2]]);

  const allDay = course('全天甲', '2026-11-30', '00:00', '23:59');
  const allDayTwin = course('全天乙', '2026-11-30', '00:00', '23:59');
  const untimed = layoutWeek(week, [{ ...allDay, allDay: true }, { ...allDayTwin, allDay: true }]);
  assert.deepEqual(untimed.days[0].untimed.map((item) => item.title), ['全天甲', '全天乙']);
  assert.equal(untimed.days[0].timed.length, 0);

  const zero = course('零长甲', '2026-11-30', '10:00', '10:00');
  const zeroTwin = course('零长乙', '2026-11-30', '10:00', '10:00');
  const zeroLayout = layoutWeek(week, [zero, zeroTwin]).days[0].timed;
  assert.equal(zeroLayout.some((block) => block.members), false);

  // Same clipped window, different original end: a cross-midnight pair is not
  // one stack even though Monday sees the same 23:30 -> 24:00 slice.
  const crossA = { ...course('跨日甲', '2026-11-30', '23:30', '23:59'), end: time('2026-12-01', '00:10') };
  const crossB = { ...course('跨日乙', '2026-11-30', '23:30', '23:59'), end: time('2026-12-01', '00:20') };
  const cross = layoutWeek(week, [crossA, crossB]).days[0].timed;
  assert.equal(cross.some((block) => block.members), false);
  assert.deepEqual(cross.map(({ from, through }) => [from, through]), [[1410, 1440], [1410, 1440]]);
});

test('adjacent courses do not conflict, and a crowded stack stays inside its real range', () => {
  const early = course('相邻课一', '2026-11-30', '10:00', '11:00');
  const late = course('相邻课二', '2026-11-30', '11:00', '12:00');
  const adjacent = layoutWeek(week, [late, early]).days[0].timed;
  assert.deepEqual(adjacent.map(({ lane, lanes }) => [lane, lanes]), [[0, 1], [0, 1]]);
  const brief = course('十分钟的课', '2026-11-30', '09:50', '10:00');
  const shortAdjacent = layoutWeek(week, [early, brief]).days[0].timed;
  assert.deepEqual(shortAdjacent.map(({ lane, lanes, visualEnd }) => [lane, lanes, visualEnd]), [[0, 1, 600], [0, 1, 660]]);

  const crowded = ['甲', '乙', '丙'].map((title) => course(title, '2026-11-30', '10:00', '10:30'));
  const stacks = layoutWeek(week, crowded).days[0].timed;
  assert.equal(stacks.length, 1);
  assert.equal(stacks[0].compact, true);
  assert.deepEqual([stacks[0].through - stacks[0].from, stacks[0].through, stacks[0].visualEnd], [30, 630, 630]);
  assert.deepEqual(stacks[0].members.map((member) => member.item.title), ['丙', '乙', '甲']);
});

test('same-title occurrences keep their own identity and stack only at the same time', () => {
  const first = course('同名课', '2026-11-30', '10:00', '11:00', { id: 'x' });
  const second = course('同名课', '2026-11-30', '10:00', '11:00', { id: 'y' });
  const third = course('同名课', '2026-12-01', '10:00', '11:00', { id: 'z' });
  const { days } = layoutWeek(week, [first, second, third]);
  const stack = days[0].timed.find((block) => block.members);
  assert.equal(stack.members.length, 2);
  assert.deepEqual(stack.members.map((member) => member.item.id), ['x', 'y']);
  assert.equal(days[1].timed[0].members, undefined);
});

test('course identity normalizes titles but prefers an explicit code', () => {
  assert.equal(courseIdentity({ title: '  Data   STRUCTURES ' }), courseIdentity({ title: 'data structures' }));
  assert.notEqual(courseIdentity({ title: '数据结构', code: 'CS1001' }), courseIdentity({ title: '数据结构' }));
  assert.equal(courseIdentity({ title: '甲', uid: 'occurrence-1' }), courseIdentity({ title: '甲' }));
  const identity = 'title:数据结构';
  const preferred = hashCourseIdentity(identity) % COURSE_COLOR_SLOTS;
  assert.equal(assignCourseSlot(identity, new Set()), preferred);
  assert.equal(assignCourseSlot(identity, new Set([preferred])), (preferred + 1) % COURSE_COLOR_SLOTS);
  const full = new Set(Array.from({ length: COURSE_COLOR_SLOTS }, (_, slot) => slot));
  assert.equal(assignCourseSlot(identity, full), preferred);
  assert.equal(assignCourseSlot(identity, new Set()), assignCourseSlot(identity, new Set()));
});
