import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import ICAL from 'ical.js';

import {
  DAY,
  CalendarParseError,
  calendarEntries,
  localMidnight,
  parseCalendar,
  shDate,
} from '../src/calendar.mjs';

const fixture = (name) =>
  readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
const demo = readFileSync(new URL('../demo/demo.ics', import.meta.url), 'utf8');

/** Epoch ms for a wall time in Asia/Shanghai (UTC+8, no DST since 1991). */
const sh = (year, month, day, hour = 0, minute = 0) =>
  Date.UTC(year, month - 1, day, hour - 8, minute);

test('DAY is one day in milliseconds', () => {
  assert.equal(DAY, 86_400_000);
});

test('shDate renders Asia/Shanghai dates across the UTC boundary', () => {
  assert.equal(shDate(Date.UTC(2026, 11, 3, 15, 59, 59)), '2026-12-03');
  assert.equal(shDate(Date.UTC(2026, 11, 3, 16, 0, 0)), '2026-12-04');
  assert.match(shDate(), /^\d{4}-\d{2}-\d{2}$/);
  assert.throws(() => shDate('now'), TypeError);
  assert.throws(() => shDate(Number.NaN), TypeError);
});

test('localMidnight only accepts strict dates', () => {
  const epoch = localMidnight('2026-12-04');
  assert.equal(epoch, sh(2026, 12, 4));
  assert.equal(shDate(epoch), '2026-12-04');
  assert.equal(localMidnight('2026-12-04'), localMidnight('2026-12-04'));

  assert.throws(() => localMidnight('2026-12-4'), TypeError);
  assert.throws(() => localMidnight('2026/12/04'), TypeError);
  assert.throws(() => localMidnight('20261204'), TypeError);
  assert.throws(() => localMidnight(20261204), TypeError);
  assert.throws(() => localMidnight('2026-02-30'), RangeError);
  assert.throws(() => localMidnight('2026-13-01'), RangeError);
  assert.throws(() => localMidnight('0099-12-31'), RangeError);
  assert.throws(() => localMidnight('0000-01-01'), RangeError);
  assert.equal(shDate(localMidnight('1000-01-01')), '1000-01-01');
});

test('parseCalendar validates a calendar and stays JSON-serializable', () => {
  const parsed = parseCalendar(fixture('basic.ics'));
  assert.equal(parsed.version, 1);
  assert.equal(parsed.eventCount, 3);
  assert.match(parsed.prodId, /dsh-ustc-campus/);
  assert.equal(parsed.events.length, 3);
  assert.deepEqual(
    parsed.events.map((event) => event.kind),
    ['course', null, null],
  );
  assert.equal(parsed.events[0].title, '线性代数');
  assert.equal(parsed.events[0].allDay, false);
  assert.equal(parsed.events[2].allDay, true);
  assert.deepEqual(JSON.parse(JSON.stringify(parsed)), parsed);

  const restored = JSON.parse(JSON.stringify(parsed));
  assert.deepEqual(restored, parsed);
  assert.equal(
    calendarEntries(restored, {
      start: sh(2026, 12, 3),
      end: sh(2026, 12, 7),
    }).length,
    3,
  );
});

test('parseCalendar accepts a UTF-8 BOM and CRLF-free text', () => {
  const parsed = parseCalendar(`\uFEFF${fixture('basic.ics')}`);
  assert.equal(parsed.eventCount, 3);
});

test('periodic calendarEntries returns sorted, bounded entries', () => {
  const parsed = parseCalendar(fixture('basic.ics'));
  const entries = calendarEntries(parsed, {
    start: sh(2026, 12, 3),
    end: sh(2026, 12, 7),
    source: 'my-import',
  });

  assert.equal(entries.length, 3);
  assert.deepEqual(
    entries.map((entry) => entry.title),
    ['线性代数', 'Final Exam', '校运动会'],
  );
  assert.deepEqual(
    entries.map((entry) => entry.start),
    [sh(2026, 12, 4, 8), Date.UTC(2026, 11, 5, 14), sh(2026, 12, 6)],
  );

  const [course, exam, allDay] = entries;
  assert.equal(course.end, sh(2026, 12, 4, 9, 30));
  assert.equal(course.kind, 'course');
  assert.equal(course.source, 'my-import');
  assert.equal(course.allDay, false);
  assert.equal(course.location, '一教 101');

  assert.equal(exam.kind, null);
  assert.equal(exam.end, Date.UTC(2026, 11, 5, 16));

  assert.equal(allDay.allDay, true);
  assert.equal(allDay.end, sh(2026, 12, 7));
  assert.equal(allDay.kind, null);
});

test('calendarEntries treats end as exclusive and start as inclusive', () => {
  const parsed = parseCalendar(fixture('basic.ics'));
  const courseStart = sh(2026, 12, 4, 8);
  const courseEnd = sh(2026, 12, 4, 9, 30);

  const startingAtEvent = calendarEntries(parsed, {
    start: courseStart,
    end: courseEnd,
  });
  assert.equal(startingAtEvent.some((entry) => entry.title === '线性代数'), true);

  const endingAtEvent = calendarEntries(parsed, {
    start: sh(2026, 12, 4),
    end: courseStart,
  });
  assert.equal(endingAtEvent.some((entry) => entry.title === '线性代数'), false);

  const startingAtEventEnd = calendarEntries(parsed, {
    start: courseEnd,
    end: sh(2026, 12, 5),
  });
  assert.equal(
    startingAtEventEnd.some((entry) => entry.title === '线性代数'),
    false,
  );
});

test('the selected import kind filters explicit conflicts and labels untyped events', () => {
  const parsed = parseCalendar(fixture('basic.ics'));
  const options = { start: sh(2026, 12, 3), end: sh(2026, 12, 7) };

  const importedAsExam = calendarEntries(parsed, { ...options, kind: 'exam' });
  assert.deepEqual(
    importedAsExam.map((entry) => [entry.title, entry.kind]),
    [
      ['Final Exam', 'exam'],
      ['校运动会', 'exam'],
    ],
  );

  const importedAsCourse = calendarEntries(parsed, { ...options, kind: 'course' });
  assert.deepEqual(
    importedAsCourse.map((entry) => [entry.title, entry.kind]),
    [
      ['线性代数', 'course'],
      ['Final Exam', 'course'],
      ['校运动会', 'course'],
    ],
  );

  const all = calendarEntries(parsed, { ...options, kind: 'all' });
  assert.deepEqual(
    all.map((entry) => [entry.title, entry.kind]),
    [
      ['线性代数', 'course'],
      ['Final Exam', null],
      ['校运动会', null],
    ],
  );
  assert.deepEqual(
    all.map((entry) => entry.id),
    calendarEntries(parsed, options).map((entry) => entry.id),
  );

  const demoCourseImport = calendarEntries(parseCalendar(demo), {
    start: sh(2026, 11, 30),
    end: sh(2026, 12, 7),
    kind: 'course',
  });
  assert.deepEqual(demoCourseImport.map((entry) => entry.kind), ['course']);
  assert.equal(
    demoCourseImport.some((entry) => entry.kind !== 'course'),
    false,
  );

  assert.throws(
    () => calendarEntries(parsed, { ...options, kind: 'sport' }),
    TypeError,
  );
});

test('demo calendar shows the first week, then honours the EXDATE', () => {
  const parsed = parseCalendar(demo);
  assert.equal(parsed.eventCount, 2);
  assert.equal(parsed.calendarName, '校园工作台示例课表');

  const firstWeek = calendarEntries(parsed, {
    start: sh(2026, 11, 30),
    end: sh(2026, 12, 7),
    source: 'demo',
  });
  assert.equal(firstWeek.length, 2);
  const weekCourse = firstWeek.find((entry) => entry.kind === 'course');
  const weekExam = firstWeek.find((entry) => entry.kind === 'exam');
  assert.equal(weekCourse.start, sh(2026, 12, 4, 14));
  assert.equal(weekCourse.end, sh(2026, 12, 4, 15, 30));
  assert.equal(weekCourse.source, 'demo');
  assert.equal(weekCourse.allDay, false);
  assert.equal(weekExam.start, sh(2026, 12, 4, 16));
  assert.match(weekExam.title, /考试/);

  const excludedWeek = calendarEntries(parsed, {
    start: sh(2026, 12, 7),
    end: sh(2026, 12, 14),
  });
  assert.equal(excludedWeek.length, 0);

  const thirdWeek = calendarEntries(parsed, {
    start: sh(2026, 12, 14),
    end: sh(2026, 12, 21),
  });
  assert.deepEqual(thirdWeek.map((entry) => entry.start), [sh(2026, 12, 18, 14)]);

  const lastOccurrence = calendarEntries(parsed, {
    start: sh(2026, 12, 21),
    end: sh(2027, 1, 4),
  });
  assert.deepEqual(lastOccurrence.map((entry) => entry.start), [sh(2026, 12, 25, 14)]);
});

test('demo entries have stable ids per source', () => {
  const parsed = parseCalendar(demo);
  const options = { start: sh(2026, 11, 30), end: sh(2026, 12, 7) };
  const first = calendarEntries(parsed, { ...options, source: 'alpha' });
  const second = calendarEntries(parsed, { ...options, source: 'alpha' });
  const other = calendarEntries(parsed, { ...options, source: 'beta' });

  assert.deepEqual(
    first.map((entry) => entry.id),
    second.map((entry) => entry.id),
  );
  assert.notEqual(first[0].id, other[0].id);
  for (const entry of first) assert.match(entry.id, /^evt_[0-9a-f]{16}$/);
});

test('recurrence honours EXDATE, RDATE and a moved RECURRENCE-ID override', () => {
  const parsed = parseCalendar(fixture('recurring.ics'));
  const entries = calendarEntries(parsed, {
    start: sh(2026, 12, 1),
    end: sh(2026, 12, 26),
  });

  assert.deepEqual(
    entries.map((entry) => [entry.start, entry.title]),
    [
      [sh(2026, 12, 4, 14), '数据结构A'],
      [sh(2026, 12, 6, 10), '数据结构A'],
      [sh(2026, 12, 19, 10), '数据结构A 补课'],
      [sh(2026, 12, 25, 14), '数据结构A'],
    ],
  );

  const moved = entries[2];
  assert.equal(moved.end, sh(2026, 12, 19, 11, 30));
  assert.equal(moved.location, '东区 203');
  assert.equal(
    entries.some((entry) => entry.start === sh(2026, 12, 11, 14)),
    false,
  );
  assert.equal(
    entries.some((entry) => entry.start === sh(2026, 12, 18, 14)),
    false,
  );

  const movedOutWindow = calendarEntries(parsed, {
    start: sh(2026, 12, 18),
    end: sh(2026, 12, 19),
  });
  assert.equal(
    movedOutWindow.some((entry) => entry.title === '数据结构A 补课'),
    false,
  );
});

test('recurrence and exceptions survive a JSON persistence round-trip', () => {
  const stored = JSON.parse(
    JSON.stringify(parseCalendar(fixture('recurring.ics'))),
  );
  const entries = calendarEntries(stored, {
    start: sh(2026, 12, 1),
    end: sh(2026, 12, 26),
  });
  assert.deepEqual(
    entries.map((entry) => entry.title),
    ['数据结构A', '数据结构A', '数据结构A 补课', '数据结构A'],
  );
  assert.equal(entries[2].start, sh(2026, 12, 19, 10));
});

test('duplicate UID versions keep only the newest SEQUENCE', () => {
  const parsed = parseCalendar(fixture('versions.ics'));
  assert.equal(parsed.eventCount, 1);
  const entries = calendarEntries(parsed, {
    start: Date.UTC(2026, 11, 4),
    end: Date.UTC(2026, 11, 5),
  });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].title, '新版本课程');
  assert.equal(entries[0].location, '新教室');
  assert.equal(entries[0].start, Date.UTC(2026, 11, 4, 10));
});

test('TZID, floating and fixed-offset times resolve correctly', () => {
  const parsed = parseCalendar(fixture('timezones.ics'));

  const newYork = calendarEntries(parsed, {
    start: Date.UTC(2026, 6, 1),
    end: Date.UTC(2026, 6, 2),
  });
  assert.deepEqual(newYork.map((entry) => entry.start), [
    Date.UTC(2026, 6, 1, 18),
  ]);
  assert.equal(newYork[0].end, Date.UTC(2026, 6, 1, 19, 30));

  const shanghaiWall = calendarEntries(parsed, {
    start: sh(2026, 12, 4),
    end: sh(2026, 12, 5),
  });
  assert.deepEqual(shanghaiWall.map((entry) => entry.start), [
    sh(2026, 12, 4, 14),
  ]);

  const fixedOffset = calendarEntries(parsed, {
    start: sh(2026, 12, 5),
    end: sh(2026, 12, 6),
  });
  assert.deepEqual(fixedOffset.map((entry) => entry.start), [
    sh(2026, 12, 5, 9),
  ]);
});

test('unknown TZID falls back to Asia/Shanghai with a warning', () => {
  const text = `BEGIN:VCALENDAR
VERSION:2.0
PRODID:-//test//EN
BEGIN:VEVENT
UID:unknown-zone
DTSTART;TZID=Mars/Olympus:20261204T140000
DTEND;TZID=Mars/Olympus:20261204T153000
SUMMARY:未知时区课程
END:VEVENT
END:VCALENDAR`;
  const parsed = parseCalendar(text);
  assert.equal(parsed.warnings.length, 1);
  assert.match(parsed.warnings[0], /Mars\/Olympus/);

  const entries = calendarEntries(parsed, {
    start: sh(2026, 12, 4),
    end: sh(2026, 12, 5),
  });
  assert.equal(entries[0].start, sh(2026, 12, 4, 14));
});

test('all-day recurrence expands to local midnight with EXDATE', () => {
  const parsed = parseCalendar(fixture('allday-recurring.ics'));
  const entries = calendarEntries(parsed, {
    start: sh(2026, 12, 7),
    end: sh(2026, 12, 12),
  });

  assert.deepEqual(
    entries.map((entry) => entry.start),
    [sh(2026, 12, 7), sh(2026, 12, 8), sh(2026, 12, 10), sh(2026, 12, 11)],
  );
  for (const entry of entries) {
    assert.equal(entry.allDay, true);
    assert.equal(entry.end - entry.start, DAY);
    assert.equal(entry.title, '晨跑打卡');
  }
});

test('RDATE-only series still include DTSTART', () => {
  const text = `BEGIN:VCALENDAR
VERSION:2.0
PRODID:-//test//EN
BEGIN:VEVENT
UID:rdate-only
DTSTART:20261204T140000Z
DTEND:20261204T150000Z
RDATE:20261206T100000Z
SUMMARY:RDATE 课程
END:VEVENT
END:VCALENDAR`;
  const parsed = parseCalendar(text);
  const entries = calendarEntries(parsed, {
    start: Date.UTC(2026, 11, 1),
    end: Date.UTC(2026, 11, 8),
  });
  assert.deepEqual(
    entries.map((entry) => entry.start),
    [Date.UTC(2026, 11, 4, 14), Date.UTC(2026, 11, 6, 10)],
  );
});

test('old recurring series are found with bounded expansion', () => {
  const text = `BEGIN:VCALENDAR
VERSION:2.0
PRODID:-//test//EN
BEGIN:VEVENT
UID:long-series
DTSTART:20100101T140000Z
DTEND:20100101T150000Z
RRULE:FREQ=WEEKLY;COUNT=1000
SUMMARY:长期课程
END:VEVENT
END:VCALENDAR`;
  const parsed = parseCalendar(text);
  const entries = calendarEntries(parsed, {
    start: Date.UTC(2026, 11, 1),
    end: Date.UTC(2026, 11, 8),
  });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].start, Date.UTC(2026, 11, 4, 14));
});

test('zero-length entries only match a window containing their instant', () => {
  const text = `BEGIN:VCALENDAR
VERSION:2.0
PRODID:-//test//EN
BEGIN:VEVENT
UID:point
DTSTART:20261204T140000Z
SUMMARY:点事件
END:VEVENT
END:VCALENDAR`;
  const parsed = parseCalendar(text);
  const instant = Date.UTC(2026, 11, 4, 14);

  assert.equal(
    calendarEntries(parsed, { start: instant, end: instant + DAY }).length,
    1,
  );
  assert.equal(
    calendarEntries(parsed, { start: instant - DAY, end: instant }).length,
    0,
  );
});

test('calendarEntries does not mutate the parsed calendar', () => {
  const parsed = parseCalendar(fixture('recurring.ics'));
  const snapshot = JSON.stringify(parsed);
  calendarEntries(parsed, {
    start: sh(2026, 12, 1),
    end: sh(2027, 1, 1),
    source: 'mutation-check',
  });
  assert.equal(JSON.stringify(parsed), snapshot);
});

test('invalid calendar text is rejected with CalendarParseError', () => {
  for (const bad of [
    null,
    42,
    '',
    '   ',
    fixture('bad.ics'),
    fixture('empty.ics'),
  ]) {
    assert.throws(
      () => parseCalendar(bad),
      (error) => error instanceof CalendarParseError && error.code === 'CALENDAR_PARSE_FAILED',
    );
  }

  const noStart = `BEGIN:VCALENDAR
VERSION:2.0
PRODID:-//test//EN
BEGIN:VEVENT
UID:no-start
SUMMARY:缺少开始时间
END:VEVENT
END:VCALENDAR`;
  assert.throws(() => parseCalendar(noStart), CalendarParseError);
});

test('events without DTSTART are skipped while valid ones survive', () => {
  const text = `BEGIN:VCALENDAR
VERSION:2.0
PRODID:-//test//EN
BEGIN:VEVENT
UID:no-start
SUMMARY:缺少开始时间
END:VEVENT
BEGIN:VEVENT
UID:ok
DTSTART:20261204T140000Z
DTEND:20261204T150000Z
SUMMARY:正常课程
END:VEVENT
END:VCALENDAR`;
  const parsed = parseCalendar(text);
  assert.equal(parsed.eventCount, 1);
  assert.equal(parsed.warnings.length, 1);
  const entries = calendarEntries(parsed, {
    start: Date.UTC(2026, 11, 4),
    end: Date.UTC(2026, 11, 5),
  });
  assert.deepEqual(entries.map((entry) => entry.title), ['正常课程']);
});

test('events without a UID get a deterministic generated UID', () => {
  const text = `BEGIN:VCALENDAR
VERSION:2.0
PRODID:-//test//EN
BEGIN:VEVENT
DTSTART:20261204T140000Z
DTEND:20261204T150000Z
SUMMARY:无 UID 课程
END:VEVENT
END:VCALENDAR`;
  const first = parseCalendar(text);
  const second = parseCalendar(text);
  assert.match(first.events[0].uid, /^generated-[0-9a-f]{16}$/);
  assert.equal(first.events[0].uid, second.events[0].uid);
});

test('calendar timezones are scoped and do not leak across parses', () => {
  const customZone = (tzid, offset) => `BEGIN:VTIMEZONE
TZID:${tzid}
BEGIN:STANDARD
DTSTART:19700101T000000
TZOFFSETFROM:${offset}
TZOFFSETTO:${offset}
END:STANDARD
END:VTIMEZONE`;
  const calendar = (tzid, offset) => `BEGIN:VCALENDAR
VERSION:2.0
PRODID:-//test//EN
${customZone(tzid, offset)}
BEGIN:VEVENT
UID:leak
DTSTART;TZID=${tzid}:20261204T140000
DTEND;TZID=${tzid}:20261204T150000
SUMMARY:自定义时区
END:VEVENT
END:VCALENDAR`;

  assert.equal(ICAL.TimezoneService.has('Test/Leak'), false);
  const parsed = parseCalendar(calendar('Test/Leak', '+0300'));
  assert.equal(ICAL.TimezoneService.has('Test/Leak'), false);

  const entries = calendarEntries(parsed, {
    start: Date.UTC(2026, 11, 4),
    end: Date.UTC(2026, 11, 5),
  });
  assert.equal(entries[0].start, Date.UTC(2026, 11, 4, 11));
  assert.equal(ICAL.TimezoneService.has('Test/Leak'), false);

  const original = new ICAL.Component(
    ICAL.parse(calendar('Test/Keep', '+0300')),
  ).getFirstSubcomponent('vtimezone');
  ICAL.TimezoneService.register(original);
  try {
    parseCalendar(calendar('Test/Keep', '+0500'));
    assert.equal(ICAL.TimezoneService.has('Test/Keep'), true);
    assert.equal(
      ICAL.TimezoneService.get('Test/Keep').component.toString(),
      original.toString(),
    );
  } finally {
    ICAL.TimezoneService.remove('Test/Keep');
  }
  assert.equal(ICAL.TimezoneService.has('Test/Keep'), false);
});

test('RECURRENCE-ID overrides match by epoch across timezone forms', () => {
  const text = `BEGIN:VCALENDAR
VERSION:2.0
PRODID:-//test//EN
BEGIN:VEVENT
UID:epoch-override
DTSTART;TZID=Asia/Shanghai:20261204T140000
DTEND;TZID=Asia/Shanghai:20261204T153000
RRULE:FREQ=WEEKLY;COUNT=3
SUMMARY:主课
END:VEVENT
BEGIN:VEVENT
UID:epoch-override
RECURRENCE-ID:20261211T060000Z
DTSTART;TZID=Asia/Shanghai:20261212T100000
DTEND;TZID=Asia/Shanghai:20261212T113000
SUMMARY:调课
END:VEVENT
END:VCALENDAR`;
  const parsed = parseCalendar(text);
  const entries = calendarEntries(parsed, {
    start: sh(2026, 12, 1),
    end: sh(2026, 12, 20),
  });
  assert.deepEqual(
    entries.map((entry) => [entry.title, entry.start]),
    [
      ['主课', sh(2026, 12, 4, 14)],
      ['调课', sh(2026, 12, 12, 10)],
      ['主课', sh(2026, 12, 18, 14)],
    ],
  );
});

test('cancelled events and cancelled instances are not displayed', () => {
  const text = `BEGIN:VCALENDAR
VERSION:2.0
PRODID:-//test//EN
BEGIN:VEVENT
UID:cancelled-series
DTSTART;TZID=Asia/Shanghai:20261204T140000
DTEND;TZID=Asia/Shanghai:20261204T153000
RRULE:FREQ=WEEKLY;COUNT=3
SUMMARY:主课
END:VEVENT
BEGIN:VEVENT
UID:cancelled-series
RECURRENCE-ID;TZID=Asia/Shanghai:20261211T140000
STATUS:CANCELLED
SUMMARY:停课
END:VEVENT
BEGIN:VEVENT
UID:cancelled-single
DTSTART;TZID=Asia/Shanghai:20261205T140000
STATUS:CANCELLED
SUMMARY:取消活动
END:VEVENT
END:VCALENDAR`;
  const parsed = parseCalendar(text);
  assert.equal(parsed.eventCount, 1);
  assert.equal(parsed.warnings.some((item) => item.includes('已取消')), true);

  const entries = calendarEntries(parsed, {
    start: sh(2026, 12, 1),
    end: sh(2026, 12, 20),
  });
  assert.deepEqual(
    entries.map((entry) => entry.start),
    [sh(2026, 12, 4, 14), sh(2026, 12, 18, 14)],
  );

  const allCancelled = `BEGIN:VCALENDAR
VERSION:2.0
PRODID:-//test//EN
BEGIN:VEVENT
UID:only-cancelled
DTSTART:20261204T140000Z
STATUS:CANCELLED
SUMMARY:全部取消
END:VEVENT
END:VCALENDAR`;
  assert.throws(() => parseCalendar(allCancelled), CalendarParseError);
});

test('RANGE=THISANDFUTURE is warned and applied only to that instance', () => {
  const text = `BEGIN:VCALENDAR
VERSION:2.0
PRODID:-//test//EN
BEGIN:VEVENT
UID:range-series
DTSTART;TZID=Asia/Shanghai:20261204T140000
DTEND;TZID=Asia/Shanghai:20261204T150000
RRULE:FREQ=WEEKLY;COUNT=3
SUMMARY:主课
END:VEVENT
BEGIN:VEVENT
UID:range-series
RECURRENCE-ID;RANGE=THISANDFUTURE;TZID=Asia/Shanghai:20261211T140000
DTSTART;TZID=Asia/Shanghai:20261212T160000
DTEND;TZID=Asia/Shanghai:20261212T170000
SUMMARY:改时间
END:VEVENT
END:VCALENDAR`;
  const parsed = parseCalendar(text);
  assert.equal(
    parsed.warnings.some((item) => item.includes('THISANDFUTURE')),
    true,
  );

  const entries = calendarEntries(parsed, {
    start: sh(2026, 12, 1),
    end: sh(2026, 12, 20),
  });
  assert.deepEqual(
    entries.map((entry) => [entry.title, entry.start]),
    [
      ['主课', sh(2026, 12, 4, 14)],
      ['改时间', sh(2026, 12, 12, 16)],
      ['主课', sh(2026, 12, 18, 14)],
    ],
  );
});

test('untyped exceptions inherit the master type while explicit ones keep theirs', () => {
  const text = `BEGIN:VCALENDAR
VERSION:2.0
PRODID:-//test//EN
BEGIN:VEVENT
UID:typed-series
DTSTART;TZID=Asia/Shanghai:20261204T140000
DTEND;TZID=Asia/Shanghai:20261204T153000
X-USTC-KIND:course
RRULE:FREQ=WEEKLY;COUNT=3
SUMMARY:主课
END:VEVENT
BEGIN:VEVENT
UID:typed-series
RECURRENCE-ID;TZID=Asia/Shanghai:20261211T140000
DTSTART;TZID=Asia/Shanghai:20261212T100000
DTEND;TZID=Asia/Shanghai:20261212T113000
SUMMARY:补课
END:VEVENT
BEGIN:VEVENT
UID:typed-series
RECURRENCE-ID;TZID=Asia/Shanghai:20261218T140000
DTSTART;TZID=Asia/Shanghai:20261219T100000
DTEND;TZID=Asia/Shanghai:20261219T113000
SUMMARY:随堂考试
X-USTC-KIND:exam
END:VEVENT
END:VCALENDAR`;
  const parsed = parseCalendar(text);
  const options = { start: sh(2026, 12, 1), end: sh(2026, 12, 20) };

  assert.deepEqual(
    calendarEntries(parsed, { ...options, kind: 'all' }).map((entry) => [
      entry.title,
      entry.kind,
    ]),
    [
      ['主课', 'course'],
      ['补课', 'course'],
      ['随堂考试', 'exam'],
    ],
  );
  assert.deepEqual(
    calendarEntries(parsed, { ...options, kind: 'course' }).map((entry) => entry.title),
    ['主课', '补课'],
  );
  assert.deepEqual(
    calendarEntries(parsed, { ...options, kind: 'exam' }).map((entry) => entry.title),
    ['随堂考试'],
  );
});

test('non-recurring events outside the window are skipped without dropping exceptions', () => {
  const text = `BEGIN:VCALENDAR
VERSION:2.0
PRODID:-//test//EN
BEGIN:VEVENT
UID:prefilter-move
DTSTART:20261204T140000Z
DTEND:20261204T150000Z
SUMMARY:原定课程
END:VEVENT
BEGIN:VEVENT
UID:prefilter-move
RECURRENCE-ID:20261204T140000Z
DTSTART:20261220T100000Z
DTEND:20261220T110000Z
SUMMARY:改期课程
END:VEVENT
END:VCALENDAR`;
  const parsed = parseCalendar(text);

  const movedIn = calendarEntries(parsed, {
    start: sh(2026, 12, 20),
    end: sh(2026, 12, 21),
  });
  assert.deepEqual(movedIn.map((entry) => entry.title), ['改期课程']);

  const outside = calendarEntries(parsed, {
    start: sh(2027, 1, 1),
    end: sh(2027, 2, 1),
  });
  assert.deepEqual(outside, []);
});

test('the recurrence budget resets per call instead of being carried by the report', () => {
  const text = `BEGIN:VCALENDAR
VERSION:2.0
PRODID:-//test//EN
BEGIN:VEVENT
UID:long-series
DTSTART:19000101T140000Z
DTEND:19000101T150000Z
RRULE:FREQ=DAILY;COUNT=20000
SUMMARY:长期课程
END:VEVENT
END:VCALENDAR`;
  const parsed = parseCalendar(text);
  const report = { warnings: ['已有警告'], truncated: false };
  const options = {
    start: sh(2026, 12, 1),
    end: sh(2026, 12, 8),
    report,
    maxMs: Infinity,
  };

  assert.deepEqual(calendarEntries(parsed, options), []);
  assert.equal(report.truncated, false);
  assert.deepEqual(calendarEntries(parsed, options), []);
  assert.equal(report.truncated, false);
  assert.deepEqual(report.warnings, ['已有警告']);
});

test('the recurrence count limit is reported per call', () => {
  const text = `BEGIN:VCALENDAR
VERSION:2.0
PRODID:-//test//EN
BEGIN:VEVENT
UID:very-long
DTSTART:19000101T140000Z
DTEND:19000101T150000Z
RRULE:FREQ=DAILY;COUNT=40000
SUMMARY:长期课程
END:VEVENT
END:VCALENDAR`;
  const parsed = parseCalendar(text);
  const report = { warnings: [], truncated: false };
  const entries = calendarEntries(parsed, {
    start: sh(2026, 12, 1),
    end: sh(2026, 12, 8),
    report,
    maxMs: Infinity,
  });

  assert.deepEqual(entries, []);
  assert.equal(report.truncated, true);
  assert.equal(
    report.warnings.some((warning) => warning.includes('上限')),
    true,
  );
});

test('a per-call elapsed budget stops expansion and is reported', () => {
  const text = `BEGIN:VCALENDAR
VERSION:2.0
PRODID:-//test//EN
BEGIN:VEVENT
UID:timed-out
DTSTART:20261201T140000Z
DTEND:20261201T150000Z
RRULE:FREQ=DAILY;COUNT=1000
SUMMARY:长期课程
END:VEVENT
END:VCALENDAR`;
  const parsed = parseCalendar(text);
  const report = { warnings: [], truncated: false };
  let ticks = 0;
  const entries = calendarEntries(parsed, {
    start: sh(2026, 12, 1),
    end: sh(2027, 12, 1),
    report,
    now: () => (ticks += 1) * 100,
    maxMs: 350,
  });

  assert.equal(entries.length, 2);
  assert.equal(report.truncated, true);
  assert.equal(
    report.warnings.some((warning) => warning.includes('时间预算')),
    true,
  );
  assert.throws(
    () => calendarEntries(parsed, { start: 0, end: DAY, now: 42 }),
    TypeError,
  );
});

test('calendarEntries validates its range and reports invalid series', () => {
  const parsed = parseCalendar(fixture('basic.ics'));
  assert.throws(
    () =>
      calendarEntries(parsed, {
        start: Date.UTC(2026, 11, 5),
        end: Date.UTC(2026, 11, 4),
      }),
    RangeError,
  );

  const broken = {
    ...parsed,
    series: [
      {
        uid: 'broken-series',
        master: ['vevent', [['dtstart', {}, 'date-time', 'not-a-time']], []],
        exceptions: [],
      },
    ],
  };
  const report = { warnings: [], truncated: false };
  const entries = calendarEntries(broken, {
    start: sh(2026, 12, 1),
    end: sh(2026, 12, 8),
    report,
  });
  assert.deepEqual(entries, []);
  assert.equal(report.warnings.length > 0, true);
  assert.equal(report.truncated, false);
});
