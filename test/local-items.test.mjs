import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { openCampus } from '../src/state.mjs';

const offline = async () => { throw new TypeError('offline'); };
const FIXED = Date.parse('2026-12-01T00:00:00+08:00');
const FRIDAY = { from: '2026-12-04', through: '2026-12-04' };
const TZ = 'Asia/Shanghai';

const ICS = `BEGIN:VCALENDAR
VERSION:2.0
PRODID:-//dsh-ustc-campus//Test Calendar//ZH
CALSCALE:GREGORIAN
BEGIN:VTIMEZONE
TZID:Asia/Shanghai
BEGIN:STANDARD
DTSTART:19700101T000000
TZOFFSETFROM:+0800
TZOFFSETTO:+0800
TZNAME:CST
END:STANDARD
END:VTIMEZONE
BEGIN:VEVENT
UID:personal-course-one@dsh-ustc-campus
DTSTAMP:20261201T000000Z
DTSTART;TZID=Asia/Shanghai:20261204T140000
DTEND;TZID=Asia/Shanghai:20261204T153000
SUMMARY:测试课程
LOCATION:东区 101
CATEGORIES:课程
X-USTC-KIND:course
END:VEVENT
END:VCALENDAR`;

function directory(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-ustc-campus-items-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('personal events persist on the agenda while undated tasks and notes stay unscheduled', t => {
  const dir = directory(t);
  let campus = openCampus(dir, { fetch: offline, now: () => FIXED });
  const draft = { action: 'create', kind: 'event', title: '  组会  ', date: '2026-12-04',
    startTime: '16:00', endTime: '17:00', location: '3A101', notes: '带材料' };
  const created = campus.mutateItem(draft);
  assert.equal(created.status, 'created');
  assert.match(created.item.id, /^per_/);
  assert.equal(created.item.title, '组会');
  const duplicate = campus.mutateItem(draft);
  assert.equal(duplicate.status, 'exists');
  assert.equal(duplicate.item.id, created.item.id);
  campus.mutateItem({ action: 'create', kind: 'task', title: '交作业', notes: '周五前', done: false });
  campus.mutateItem({ action: 'create', kind: 'note', title: '想法' });

  let view = campus.agenda({ from: '2026-12-04', through: '2026-12-10' });
  const entry = view.entries.find(item => item.id === created.item.id);
  assert.equal(entry.title, '组会');
  assert.equal(entry.personal, true);
  assert.equal(entry.source, '本地日程');
  assert.equal(entry.allDay, false);
  assert.equal(entry.time, '16:00–17:00');
  assert.equal(entry.start, Date.parse('2026-12-04T16:00:00+08:00'));
  assert.equal(entry.end, Date.parse('2026-12-04T17:00:00+08:00'));
  assert.deepEqual(view.unscheduled.map(item => item.title).sort(), ['交作业', '想法'].sort());

  campus.close();
  campus = openCampus(dir, { fetch: offline, now: () => FIXED });
  t.after(() => campus.close());
  assert.equal(campus.findItems().items.length, 3);
  view = campus.agenda({ from: '2026-12-04', through: '2026-12-04' });
  assert.equal(view.entries.find(item => item.id === created.item.id).start,
    Date.parse('2026-12-04T16:00:00+08:00'));

  const updated = campus.mutateItem({ action: 'update', id: created.item.id, title: '改期组会', startTime: '18:00', endTime: '19:00' });
  assert.equal(updated.status, 'updated');
  assert.equal(updated.item.title, '改期组会');
  assert.equal(campus.agenda(FRIDAY).entries.find(item => item.id === created.item.id).start,
    Date.parse('2026-12-04T18:00:00+08:00'));

  assert.equal(campus.mutateItem({ action: 'remove', id: created.item.id }).status, 'removed');
  assert.equal(campus.mutateItem({ action: 'remove', id: created.item.id }).status, 'already_removed');
  const hidden = campus.findItems().hidden.find(item => item.id === created.item.id);
  assert.equal(hidden.removed, true);
  assert.equal(hidden.kind, 'event');
  assert.equal(campus.agenda(FRIDAY).entries.some(item => item.id === created.item.id), false);
  assert.equal(campus.mutateItem({ action: 'restore', id: created.item.id }).status, 'restored');
  assert.equal(campus.mutateItem({ action: 'restore', id: created.item.id }).status, 'already_restored');
  assert.equal(campus.agenda(FRIDAY).entries.some(item => item.id === created.item.id), true);
});

test('hiding an imported occurrence writes a stable tombstone without touching the ICS import', t => {
  const dir = directory(t);
  const campus = openCampus(dir, { fetch: offline, now: () => FIXED });
  t.after(() => campus.close());
  campus.importCalendar({ kind: 'course', source: '个人课表', text: ICS });
  const before = campus.agenda(FRIDAY).entries.find(item => item.kind === 'course');
  assert.ok(before);

  assert.throws(() => campus.mutateItem({ action: 'remove', id: before.id }), /日期/);
  assert.throws(() => campus.mutateItem({ action: 'remove', id: before.id, date: '2026-12-05' }), /查不到/);
  assert.throws(() => campus.mutateItem({ action: 'remove', id: 'evt_guessed_id', date: '2026-12-04' }), /查不到/);

  const scheduleFile = join(dir, 'schedule.json');
  const stored = readFileSync(scheduleFile, 'utf8');
  const hidden = campus.mutateItem({ action: 'remove', id: before.id, date: '2026-12-04' });
  assert.equal(hidden.status, 'hidden_imported');
  assert.match(hidden.note, /未修改学校数据或 ICS 文件/);
  assert.equal(readFileSync(scheduleFile, 'utf8'), stored);
  assert.equal(campus.agenda(FRIDAY).entries.length, 0);
  assert.equal(campus.mutateItem({ action: 'remove', id: before.id, date: '2026-12-04' }).status, 'already_hidden');

  // Re-importing the same source keeps the same occurrence id, so the local
  // tombstone still hides the updated occurrence; the new ICS is not edited.
  const result = campus.importCalendar({ kind: 'course', source: '个人课表', text: ICS.replace('东区 101', '西区 202') });
  assert.equal(result.seriesCount, 1);
  assert.equal(campus.agenda(FRIDAY).entries.length, 0);
  const found = campus.findItems({ keyword: '个人课表' });
  assert.equal(found.hidden.length, 1);
  assert.equal(found.hidden[0].id, before.id);
  assert.equal(found.hidden[0].imported, true);

  const school = campus.agenda(FRIDAY, { schoolEntries: [
    { id: before.id, title: '被隐藏的学校条目', date: '2026-12-04', start: Date.parse('2026-12-04T08:00:00+08:00') },
    { id: 'school-visible', title: '公开讲座', date: '2026-12-04', start: Date.parse('2026-12-04T09:00:00+08:00'),
      end: Date.parse('2026-12-04T10:00:00+08:00'), location: '1A101', source: '学校教务', kind: 'course' },
  ] });
  assert.deepEqual(school.entries.map(item => item.id), ['school-visible']);
  assert.equal(school.entries[0].school, true);
  assert.equal(school.entries[0].external, true);

  assert.equal(campus.mutateItem({ action: 'restore', id: before.id }).status, 'restored');
  const restored = campus.agenda(FRIDAY).entries.find(item => item.id === before.id);
  assert.equal(restored.location, '西区 202');
  assert.equal(campus.findItems().hidden.length, 0);
});
test('school entries are sanitised, require a date and stable id, and are never persisted as personal items', t => {
  const dir = directory(t);
  const campus = openCampus(dir, { fetch: offline, now: () => FIXED });
  t.after(() => campus.close());
  const start = Date.parse('2026-12-04T08:00:00+08:00');
  const schoolEntries = [
    { id: 'school-1', title: '<b>高等数学</b>', date: '2026-12-04', start, end: start + 90 * 60_000,
      location: '1A101', source: '学校教务', kind: 'course' },
    { id: 'school-exam', title: '期中考试', date: '2026-12-04', start: Date.parse('2026-12-04T14:00:00+08:00'), kind: 'exam' },
    { id: 'school-2', title: '缺少日期' },
    null,
  ];
  // Client RPC data must not be able to inject school rows.
  assert.deepEqual(campus.agenda({ ...FRIDAY, schoolEntries }).entries, []);
  const view = campus.agenda(FRIDAY, { schoolEntries });
  assert.deepEqual(view.entries.map(item => item.id), ['school-1', 'school-exam']);
  assert.equal(view.entries[0].title, '高等数学');
  assert.equal(view.entries[1].kind, 'exam');
  assert.match(view.warnings.join(), /已忽略/);
  assert.deepEqual(campus.findItems().items, []);
  assert.equal(campus.findItems().warnings.length, 0);
  assert.throws(() => campus.mutateItem({ action: 'remove', id: 'school-1', date: '2026-12-04' }), /查不到/);
  const hidden = campus.mutateItem({ action: 'remove', id: 'school-1', date: '2026-12-04' }, { schoolEntries });
  assert.equal(hidden.status, 'hidden_imported');
  assert.deepEqual(campus.agenda(FRIDAY, { schoolEntries }).entries.map(item => item.id), ['school-exam']);
  assert.deepEqual(campus.findItems().hidden, []);
  const ownerHidden = campus.findItems({}, { includeSchool: true }).hidden;
  assert.equal(ownerHidden.length, 1);
  assert.equal(ownerHidden[0].school, true);
  assert.equal(ownerHidden[0].title, '已隐藏的教务课次');
  assert.equal(ownerHidden[0].location, undefined);
  assert.equal(ownerHidden[0].date, '2026-12-04');
  assert.throws(() => campus.mutateItem({ action: 'update', id: 'school-1', title: '猜改' }), /只能修改本地/);
  assert.throws(() => campus.mutateItem({ action: 'remove', id: 'school-1', date: '2026-12-04' }), /查不到/);
  assert.throws(() => campus.mutateItem({ action: 'restore', id: 'school-1' }), /找不到/);
  assert.equal(campus.mutateItem({ action: 'restore', id: 'school-1' }, { includeSchool: true }).status, 'restored');
  assert.deepEqual(campus.agenda(FRIDAY, { schoolEntries }).entries.map(item => item.id), ['school-1', 'school-exam']);

  const rawSchool = [{ date: '2026-12-04', start: '10:00', end: '11:30', title: '大学物理',
    campus: '东区', building: '1 教', room: '101', source: 'https://jw.ustc.edu.cn/for-std/course-table',
    courseKey: '4c91e9832b6d4792f1983e59' }];
  const rawView = campus.agenda(FRIDAY, { schoolEntries: rawSchool });
  const raw = rawView.entries[0];
  assert.match(raw.id, /^school_[0-9a-f]{16}$/);
  assert.equal(raw.start, Date.parse('2026-12-04T10:00:00+08:00'));
  assert.equal(raw.end, Date.parse('2026-12-04T11:30:00+08:00'));
  assert.equal(raw.location, '东区 1 教 101');
  assert.equal(raw.source, '学校教务');
  assert.equal(raw.courseKey, rawSchool[0].courseKey);
  const twins = campus.agenda(FRIDAY, { schoolEntries: [rawSchool[0], { ...rawSchool[0], courseKey: '8fcae9832b6d4792f1983e59' }] });
  assert.equal(twins.entries.length, 2);
  assert.notEqual(twins.entries[0].id, twins.entries[1].id);
  assert.notEqual(twins.entries[0].courseKey, twins.entries[1].courseKey);
  assert.throws(() => campus.mutateItem({ action: 'remove', id: raw.id, date: '2026-12-04' }), /查不到/);
  assert.equal(campus.mutateItem({ action: 'remove', id: raw.id, date: '2026-12-04' }, { schoolEntries: rawSchool }).status, 'hidden_imported');
  assert.equal(campus.agenda(FRIDAY, { schoolEntries: rawSchool }).entries.length, 0);
  assert.deepEqual(campus.findItems().hidden, []);
  assert.throws(() => campus.mutateItem({ action: 'restore', id: raw.id }), /找不到/);
  assert.equal(campus.mutateItem({ action: 'restore', id: raw.id }, { includeSchool: true }).status, 'restored');
  assert.equal(campus.agenda(FRIDAY, { schoolEntries: rawSchool }).entries.length, 1);
});

test('saveEvent accepts only official activities with a proven start time and never auto-saves publicity', async t => {
  const dir = directory(t);
  const news = '<ul class="info-list"><li><a href="info/1055/1.htm">测试新闻</a><div class="date">2026-12-01</div></li></ul>';
  const lug = '<table><thead><tr><th>日期</th><th>时间</th><th>地点</th><th>内容</th></tr></thead><tbody>'
    + '<tr><td>2026-12-04</td><td>19:00–20:00</td><td>3A101</td><td>定时活动</td></tr>'
    + '<tr><td>2026-12-05</td><td></td><td>3A102</td><td>仅日期活动</td></tr>'
    + '</tbody></table>';
  const campus = openCampus(dir, { now: () => FIXED, fetch: async url => new Response(String(url).includes('lug.') ? lug : news, { headers: { 'content-type': 'text/html' } }) });
  t.after(() => campus.close());
  await campus.refresh();
  const items = campus.queryFeed({ source: 'lug' }).items;
  const timed = items.find(item => item.title === '定时活动');
  const dateOnly = items.find(item => item.title === '仅日期活动');
  assert.ok(timed?.start);
  assert.equal(dateOnly.start, null);

  const saved = campus.saveEvent({ id: timed.id });
  assert.equal(saved.status, 'saved');
  assert.equal(saved.event.start, timed.start);
  assert.match(saved.note, /未报名/);
  assert.equal(campus.saveEvent({ id: timed.id }).status, 'already_saved');
  const savedEntry = campus.agenda(FRIDAY).entries.find(item => item.id === timed.id);
  assert.equal(savedEntry.start, timed.start);
  assert.equal(savedEntry.saved, true);

  const newsItem = campus.queryFeed({ source: 'news' }).items[0];
  assert.throws(() => campus.saveEvent({ id: newsItem.id }), /新闻不是活动/);
  assert.throws(() => campus.saveEvent({ id: dateOnly.id }), /时间明确/);
  assert.equal(campus.saveEvent({ id: timed.id, action: 'remove' }).status, 'removed');
});

test('local item validation rejects unsafe values, guessed edits and removes, and corrupt stores are preserved', t => {
  const dir = directory(t);
  let campus = openCampus(dir, { fetch: offline, now: () => FIXED });
  assert.throws(() => campus.mutateItem({ action: 'create', kind: 'event', title: '无日期' }), /须选择日期/);
  assert.throws(() => campus.mutateItem({ action: 'create', kind: 'event', title: '坏日期', date: '2026-02-30' }), /日期不存在/);
  assert.throws(() => campus.mutateItem({ action: 'create', kind: 'note', title: '' }), /标题不能为空/);
  assert.throws(() => campus.mutateItem({ action: 'create', kind: 'event', title: '坏时间', date: '2026-12-04',
    startTime: '25:00' }), /HH:MM/);
  assert.throws(() => campus.mutateItem({ action: 'create', kind: 'event', title: '倒序', date: '2026-12-04',
    startTime: '17:00', endTime: '16:00' }), /晚于/);
  assert.throws(() => campus.mutateItem({ action: 'create', id: 'per_chosen', kind: 'note', title: '自选 ID' }), /不需要 ID/);
  assert.throws(() => campus.mutateItem({ action: 'update', id: 'per_missing', title: '改' }), /只能修改本地/);

  campus.importCalendar({ kind: 'course', source: '个人课表', text: ICS });
  const imported = campus.agenda(FRIDAY).entries[0];
  assert.throws(() => campus.mutateItem({ action: 'update', id: imported.id, title: '直接改导入' }), /只能修改本地/);

  campus.mutateItem({ action: 'create', kind: 'task', title: '线性代数作业', notes: '第三章' });
  campus.mutateItem({ action: 'create', kind: 'note', title: '选课想法' });
  assert.deepEqual(campus.findItems({ keyword: '代数' }).items.map(item => item.title), ['线性代数作业']);
  assert.throws(() => campus.findItems({ keyword: 42 }), /关键词/);
  campus.close();

  const corrupt = mkdtempSync(join(tmpdir(), 'dsh-ustc-campus-items-corrupt-'));
  t.after(() => rmSync(corrupt, { recursive: true, force: true }));
  const broken = openCampus(corrupt, { fetch: offline, now: () => FIXED });
  writeFileSync(join(corrupt, 'items.json'), '{ incomplete');
  broken.close();
  const reopened = openCampus(corrupt, { fetch: offline, now: () => FIXED });
  t.after(() => reopened.close());
  assert.match(reopened.findItems().warnings.join(), /无法读取本地日程/);
  assert.throws(() => reopened.mutateItem({ action: 'create', kind: 'note', title: '不应写入' }), /存储不可用/);
  assert.equal(readFileSync(join(corrupt, 'items.json'), 'utf8'), '{ incomplete');

  const shaped = directory(t);
  writeFileSync(join(shaped, 'items.json'), JSON.stringify({ version: 2 }));
  const mismatch = openCampus(shaped, { fetch: offline, now: () => FIXED });
  t.after(() => mismatch.close());
  assert.match(mismatch.findItems().warnings.join(), /格式无法读取/);
  assert.throws(() => mismatch.mutateItem({ action: 'create', kind: 'note', title: '不应覆盖' }), /格式无法读取/);
  assert.equal(readFileSync(join(shaped, 'items.json'), 'utf8'), JSON.stringify({ version: 2 }));
});

test('local items support all-day spans, field clearing and a read-only trash list', t => {
  const dir = directory(t);
  const campus = openCampus(dir, { fetch: offline, now: () => FIXED });
  t.after(() => campus.close());
  const created = campus.mutateItem({
    action: 'create', kind: 'event', title: '出差', date: '2026-12-04', endDate: '2026-12-06', allDay: true
  });
  assert.equal(created.status, 'created');
  assert.equal(created.item.allDay, true);
  assert.equal(created.item.endDate, '2026-12-06');
  assert.equal(created.item.startTime, undefined);
  const view = campus.agenda({ from: '2026-12-05', through: '2026-12-05' });
  const entry = view.entries.find((item) => item.id === created.item.id);
  assert.equal(entry.date, '2026-12-04');
  assert.equal(entry.endDate, '2026-12-06');
  assert.equal(entry.allDay, true);
  assert.equal(entry.time, null);

  const updated = campus.mutateItem({
    action: 'update', id: created.item.id, title: '改单日', endDate: '', allDay: null,
    startTime: '09:00', endTime: '10:00'
  });
  assert.equal(updated.status, 'updated');
  assert.equal(updated.item.endDate, undefined);
  assert.equal(updated.item.allDay, undefined);
  assert.equal(updated.item.startTime, '09:00');
  assert.equal(campus.agenda(FRIDAY).entries.find((item) => item.id === created.item.id).time, '09:00–10:00');

  assert.throws(() => campus.mutateItem({ action: 'create', kind: 'event', title: '冲突', date: '2026-12-04', allDay: true, startTime: '09:00' }), /全天/);
  assert.throws(() => campus.mutateItem({ action: 'create', kind: 'event', title: '倒序', date: '2026-12-04', endDate: '2026-12-03' }), /早于/);
  assert.throws(() => campus.mutateItem({ action: 'update', id: created.item.id, endDate: '2026-12-01' }), /早于/);

  assert.equal(campus.mutateItem({ action: 'remove', id: created.item.id }).status, 'removed');
  const trash = campus.trash();
  assert.equal(trash.items.length, 1);
  assert.equal(trash.items[0].id, created.item.id);
  assert.equal(trash.items[0].restorable, true);
  assert.equal(trash.items[0].kind, 'event');
  assert.equal(campus.mutateItem({ action: 'restore', id: created.item.id }).status, 'restored');
  assert.equal(campus.trash().items.length, 0);
});

test('completed local tasks record a real completion time that survives edits and restarts', t => {
  let now = FIXED;
  const dir = directory(t);
  let campus = openCampus(dir, { fetch: offline, now: () => now });
  const created = campus.mutateItem({ action: 'create', kind: 'task', title: '完成我',
    date: '2026-12-04', startTime: '18:00' });
  assert.equal(created.item.completedAt, undefined);
  assert.equal(campus.mutateItem({ action: 'create', kind: 'task', title: '生来完成', done: true }).item.completedAt, FIXED);
  now += 5 * 60_000;
  const done = campus.mutateItem({ action: 'update', id: created.item.id, done: true });
  assert.equal(done.item.completedAt, FIXED + 5 * 60_000);
  const entry = campus.agenda(FRIDAY).entries.find(item => item.id === created.item.id);
  assert.equal(entry.completedAt, FIXED + 5 * 60_000);
  now += 5 * 60_000;
  const renamed = campus.mutateItem({ action: 'update', id: created.item.id, title: '改名但仍已完成' });
  assert.equal(renamed.item.completedAt, FIXED + 5 * 60_000, 'an unrelated edit keeps the completion time');
  campus.close();

  campus = openCampus(dir, { fetch: offline, now: () => now });
  t.after(() => campus.close());
  const reopened = campus.findItems({ keyword: '改名' }).items[0];
  assert.equal(reopened.completedAt, FIXED + 5 * 60_000);
  assert.equal(campus.localTaskBoard().find(item => item.id === created.item.id).completedAt, FIXED + 5 * 60_000);
  const undone = campus.mutateItem({ action: 'update', id: created.item.id, done: false });
  assert.equal(Object.hasOwn(undone.item, 'completedAt'), false);
  assert.equal(campus.findItems({ keyword: '改名' }).items[0].completedAt, undefined);
});
