import assert from 'node:assert/strict';
import test from 'node:test';

import { createCampusTransit, TRANSIT_SOURCE } from '../src/campus-transit.mjs';

const NOW = Date.UTC(2026, 11, 2, 4, 0, 0); // 2026-12-02 12:00 Asia/Shanghai
const MINUTE = 60 * 1000;
const SCHEDULE_TEXT = '2026年8月30日运行。蓝色#标注的为本趟次有公交车辆运行。';

function route(stops, times) {
  const stopHtml = stops
    .map(
      (stop, index) =>
        `${index > 0 ? '<i class="fa fa-caret-right"></i>' : ''}<button>${stop}</button>`
    )
    .join('');
  const timeHtml = times.map((time) => `<p>${time}</p>`).join('');
  return `<li>${stopHtml}<div><h5>发车时间：</h5>${timeHtml}</div></li>`;
}

function page({
  date = SCHEDULE_TEXT,
  routes = [],
  includeList = true,
  week = null,
  extraCheckedWeek = null
} = {}) {
  const weekInput = (value) =>
    value ? `<input type="radio" checked name="week[]" value="${value}" />` : '';
  return `<!doctype html>
<html>
  <body>
    <input type="radio" checked name="category" value="校园班车" />
    ${weekInput(week)}${weekInput(extraCheckedWeek)}
    <div id="select_tip_msg">${date}</div>
    ${
      includeList
        ? `<div class="transit-list"><ul class="mui-table-view">${routes.join('')}</ul></div>`
        : ''
    }
  </body>
</html>`;
}

// Public timetable data copied from the server-rendered page on 2026-12-02.
const WORKDAY_EAST = page({
  week: '工作日',
  routes: [
    route(
      ['东区', '南区'],
      ['7:30', '08:30', '11:35', '11:45#', '12:10', '14:30', '17:25', '17:45#', '22:30']
    ),
    route(
      ['东区', '北区', '西区'],
      ['7:30', '09:20#', '11:35', '15:30#', '17:30#', '22:10#']
    )
  ]
});

const HOLIDAY_EAST = page({
  week: '节假日',
  routes: [
    route(['东区', '南区'], ['11:45', '17:45', '19:00', '21:35']),
    route(['东区', '北区', '西区'], ['7:30', '11:35', '13:30', '17:30', '18:40', '21:15'])
  ]
});

const EMPTY_EAST = page({ routes: [] });

function response(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get(name) {
        return String(name).toLowerCase() === 'content-type'
          ? 'text/html; charset=utf-8'
          : null;
      }
    },
    text: async () => body
  };
}

function makeFetch(handler) {
  const calls = [];
  const fetchImpl = async (url) => {
    const href = String(url);
    calls.push(href);
    const value = typeof handler === 'function' ? handler(href) : handler;
    if (value instanceof Error) throw value;
    return response(value);
  };
  fetchImpl.calls = calls;
  return fetchImpl;
}

function byDayType(workday = WORKDAY_EAST, holiday = HOLIDAY_EAST) {
  return (href) => {
    const url = new URL(href);
    return url.searchParams.getAll('week[]').includes('节假日') ? holiday : workday;
  };
}

function clock(start = NOW) {
  const value = { current: start };
  return {
    now: () => value.current,
    advance(ms) {
      value.current += ms;
    }
  };
}

test('reads the workday campus shuttle and keeps only routes from the origin', async () => {
  const fetchImpl = makeFetch(byDayType());
  const transit = createCampusTransit({ fetch: fetchImpl, now: () => NOW });

  const out = await transit.read({
    fromCampus: '东区',
    toCampus: '西区',
    date: '2026-12-04', // Friday
    scheduleType: 'workday'
  });

  assert.equal(out.state, 'ok');
  assert.equal(out.dayType, 'workday');
  assert.equal(out.weekday, 5);
  assert.equal(out.weekdayLabel, '星期五');
  assert.equal(out.fromCampus, '东区');
  assert.equal(out.toCampus, '西区');
  assert.equal(out.cached, false);
  assert.equal(out.stale, false);
  assert.equal(out.routes.length, 1);
  assert.deepEqual(out.routes[0].stops, ['东区', '北区', '西区']);
  assert.equal(out.routes[0].destinationIsIntermediate, false);
  assert.deepEqual(
    out.departures.map((departure) => departure.time),
    ['07:30', '09:20', '11:35', '15:30', '17:30', '22:10']
  );
  assert.deepEqual(
    out.departures.map((departure) => departure.publicBus),
    [false, true, false, true, true, true]
  );
  assert.equal(out.departures[0].route, '东区 → 北区 → 西区');

  assert.equal(out.source.id, TRANSIT_SOURCE.id);
  assert.equal(out.source.scheduleDate, '2026-08-30');
  assert.match(out.source.scheduleDateText, /2026年8月30日/);
  assert.equal(out.source.fetchedAt, NOW);
  assert.equal(out.source.fetchedAtIso, '2026-12-02T04:00:00.000Z');
  assert.equal(out.source.timeBasis, 'origin-departure');
  assert.match(out.source.calendarNote, /调休/);
  assert.match(out.source.coverage, /高新园区/);
  assert.equal(out.source.officialIndexUrl, 'https://www.ustc.edu.cn/ggfw/xxcx.htm');
  assert.equal(out.source.dayTypeBasis, 'explicit');
  assert.equal(out.weekdayRuleDayType, 'workday');
  assert.equal(out.weekdayHint.exact, false);
  assert.equal(out.warnings.some((warning) => warning.code === 'calendar_assumption'), false);

  assert.equal(fetchImpl.calls.length, 1);
  const called = new URL(fetchImpl.calls[0]);
  assert.equal(called.host, 'weixine.ustc.edu.cn');
  assert.equal(called.pathname, '/ustcqy/mobile/busTimetable');
  assert.equal(called.searchParams.get('category'), '校园班车');
  assert.deepEqual(called.searchParams.getAll('week[]'), ['工作日']);
  assert.equal(called.searchParams.get('startpoint'), '东区');
  assert.equal(called.searchParams.has('endpoint'), false);
});

test('uses the holiday page, canonicalises campus aliases and filters destinations', async () => {
  const fetchImpl = makeFetch(byDayType());
  const transit = createCampusTransit({ fetch: fetchImpl, now: () => NOW });

  const out = await transit.read({
    fromCampus: '东校区',
    toCampus: '南校区',
    date: '2026-12-06', // Sunday
    scheduleType: '节假日'
  });

  assert.equal(out.state, 'ok');
  assert.equal(out.dayType, 'holiday');
  assert.equal(out.weekday, 0);
  assert.equal(out.weekdayLabel, '星期日');
  assert.equal(out.fromCampus, '东区');
  assert.equal(out.toCampus, '南区');
  assert.equal(out.scheduleTypeBasis, 'explicit');
  assert.equal(out.source.dayTypeBasis, 'explicit');
  assert.equal(out.weekdayRuleDayType, 'holiday');
  assert.equal(out.weekdayHint.dayType, 'holiday');
  assert.equal(
    out.warnings.some((warning) => warning.code === 'explicit_overrides_weekday'),
    false
  );
  // The holiday page currently lists only the trips that still run in term
  // holidays; the weekday-only trips must not leak into this answer.
  assert.deepEqual(
    out.departures.map((departure) => departure.time),
    ['11:45', '17:45', '19:00', '21:35']
  );
  assert.equal(out.routes.length, 1);
  assert.deepEqual(out.routes[0].stops, ['东区', '南区']);

  const called = new URL(fetchImpl.calls[0]);
  assert.deepEqual(called.searchParams.getAll('week[]'), ['节假日']);
  assert.equal(called.searchParams.get('startpoint'), '东区');
});

test('rejects a page returned for a different class than requested', async () => {
  const fetchImpl = makeFetch(
    page({
      week: '工作日',
      routes: [route(['东区', '南区'], ['7:30'])]
    })
  );
  const transit = createCampusTransit({ fetch: fetchImpl, now: () => NOW });

  const out = await transit.read({
    fromCampus: '东区',
    toCampus: '南区',
    date: '2026-12-06',
    scheduleType: 'holiday'
  });

  assert.equal(out.state, 'unavailable');
  assert.equal(out.errorCode, 'BAD_SOURCE');
  assert.deepEqual(out.routes, []);
});

test('tolerates the official holiday page marking both radios checked', async () => {
  const fetchImpl = makeFetch(
    page({
      week: '节假日',
      extraCheckedWeek: '工作日',
      routes: [route(['东区', '南区'], ['11:45'])]
    })
  );
  const transit = createCampusTransit({ fetch: fetchImpl, now: () => NOW });

  const out = await transit.read({
    fromCampus: '东区',
    toCampus: '南区',
    date: '2026-12-06',
    scheduleType: 'holiday'
  });

  assert.equal(out.state, 'ok');
  assert.deepEqual(
    out.departures.map((departure) => departure.time),
    ['11:45']
  );
});

test('without scheduleType, both classes are refused before the schedule date', async () => {
  const fetchImpl = makeFetch(byDayType());
  const transit = createCampusTransit({ fetch: fetchImpl, now: () => NOW });

  const out = await transit.read({
    fromCampus: '东区',
    toCampus: '西区',
    date: '2026-08-29'
  });

  assert.equal(out.state, 'out_of_coverage');
  assert.equal(out.reason, 'before_schedule_date');
  assert.deepEqual(out.routes, []);
  assert.deepEqual(out.departures, []);
  assert.equal(out.schedules.workday.state, 'out_of_coverage');
  assert.equal(out.schedules.holiday.state, 'out_of_coverage');
  assert.equal(out.schedules.workday.departures.length, 0);
  assert.equal(out.schedules.holiday.departures.length, 0);
});

test('without scheduleType returns both classes instead of guessing from weekday', async () => {
  const fetchImpl = makeFetch(byDayType());
  const transit = createCampusTransit({ fetch: fetchImpl, now: () => NOW });

  const out = await transit.read({
    fromCampus: '东区',
    toCampus: '西区',
    date: '2026-12-04' // Friday, but still not exact without an explicit class
  });

  assert.equal(out.state, 'needs_schedule_type');
  assert.equal(out.reason, 'schedule_type_required');
  assert.equal(out.dayType, null);
  assert.equal(out.scheduleTypeBasis, 'unspecified');
  assert.deepEqual(out.routes, []);
  assert.deepEqual(out.departures, []);
  assert.equal(out.source, null);
  assert.deepEqual(out.weekdayHint, {
    dayType: 'workday',
    basis: 'weekday-rule',
    exact: false
  });

  assert.equal(out.schedules.workday.state, 'ok');
  assert.equal(out.schedules.holiday.state, 'ok');
  assert.equal(out.schedules.workday.source.dayTypeBasis, 'class');
  assert.equal(out.schedules.holiday.source.dayTypeBasis, 'class');
  assert.deepEqual(
    out.schedules.workday.departures.map((departure) => departure.time),
    ['07:30', '09:20', '11:35', '15:30', '17:30', '22:10']
  );
  assert.deepEqual(
    out.schedules.holiday.departures.map((departure) => departure.time),
    ['07:30', '11:35', '13:30', '17:30', '18:40', '21:15']
  );
  assert.equal(fetchImpl.calls.length, 2);

  // A weekend is only a hint too: it still asks for an explicit class.
  const weekendFetch = makeFetch(byDayType());
  const weekendTransit = createCampusTransit({ fetch: weekendFetch, now: () => NOW });
  const weekend = await weekendTransit.read({
    fromCampus: '东区',
    toCampus: '南区',
    date: '2026-12-06'
  });
  assert.equal(weekend.state, 'needs_schedule_type');
  assert.equal(weekend.weekdayHint.dayType, 'holiday');
});

test('an explicit class overrides the weekday hint and says so', async () => {
  const fetchImpl = makeFetch(byDayType());
  const transit = createCampusTransit({ fetch: fetchImpl, now: () => NOW });

  // A make-up workday can fall on a Sunday; the caller is authoritative.
  const out = await transit.read({
    fromCampus: '东区',
    toCampus: '西区',
    date: '2026-12-06',
    scheduleType: 'workday'
  });

  assert.equal(out.state, 'ok');
  assert.equal(out.dayType, 'workday');
  assert.equal(out.scheduleTypeBasis, 'explicit');
  assert.equal(out.source.dayTypeBasis, 'explicit');
  assert.equal(out.weekdayRuleDayType, 'holiday');
  assert.ok(
    out.warnings.some((warning) => warning.code === 'explicit_overrides_weekday')
  );
  verifyWorkdayWestbound(out);

  const called = new URL(fetchImpl.calls[0]);
  assert.deepEqual(called.searchParams.getAll('week[]'), ['工作日']);
});

function verifyWorkdayWestbound(out) {
  assert.deepEqual(
    out.departures.map((departure) => departure.time),
    ['07:30', '09:20', '11:35', '15:30', '17:30', '22:10']
  );
}

test('keeps origin departure times when the chosen destination is an intermediate stop', async () => {
  const fetchImpl = makeFetch(byDayType());
  const transit = createCampusTransit({ fetch: fetchImpl, now: () => NOW });

  const out = await transit.read({
    fromCampus: '东区',
    toCampus: '北区',
    date: '2026-12-04',
    scheduleType: 'workday'
  });

  assert.equal(out.state, 'ok');
  assert.equal(out.routes.length, 1);
  assert.deepEqual(out.routes[0].stops, ['东区', '北区', '西区']);
  assert.equal(out.routes[0].destinationIsIntermediate, true);
  assert.equal(out.departures.every((departure) => departure.destinationIsIntermediate), true);
  assert.equal(out.source.timeBasis, 'origin-departure');
  // 北区 is passed after leaving 东区; the page publishes no 北区 time.
  assert.deepEqual(
    out.departures.map((departure) => departure.time),
    ['07:30', '09:20', '11:35', '15:30', '17:30', '22:10']
  );
});

test('reports a valid empty answer when no trip starts at the requested campus', async () => {
  const fetchImpl = makeFetch(EMPTY_EAST);
  const transit = createCampusTransit({ fetch: fetchImpl, now: () => NOW });

  const out = await transit.read({
    fromCampus: '北区',
    toCampus: '西区',
    date: '2026-12-04',
    scheduleType: 'workday'
  });

  assert.equal(out.state, 'empty');
  assert.equal(out.reason, 'no_origin_service');
  assert.deepEqual(out.routes, []);
  assert.deepEqual(out.departures, []);
  assert.match(out.message, /始发站/);
  assert.match(out.message, /不推断中途站/);
  assert.equal(out.source.scheduleDate, '2026-08-30');
  assert.equal(fetchImpl.calls.length, 1);
});

test('a route row with no parseable times is a source failure, not empty', async () => {
  const fetchImpl = makeFetch(
    page({
      routes: [route(['东区', '西区'], ['发车时间待定'])]
    })
  );
  const transit = createCampusTransit({ fetch: fetchImpl, now: () => NOW });

  const out = await transit.read({
    fromCampus: '东区',
    toCampus: '西区',
    date: '2026-12-04',
    scheduleType: 'workday'
  });

  assert.equal(out.state, 'unavailable');
  assert.equal(out.errorCode, 'BAD_SOURCE');
  assert.deepEqual(out.departures, []);
});

test('does not infer a reverse trip from an opposite-direction page', async () => {
  // Simulate a page that still contains eastbound routes even though the
  // caller asked for 西区 as the origin.
  const fetchImpl = makeFetch(WORKDAY_EAST);
  const transit = createCampusTransit({ fetch: fetchImpl, now: () => NOW });

  const out = await transit.read({
    fromCampus: '西区',
    toCampus: '东区',
    date: '2026-12-04',
    scheduleType: 'workday'
  });

  assert.equal(out.state, 'empty');
  assert.equal(out.reason, 'no_origin_service');
  assert.deepEqual(out.routes, []);
  assert.deepEqual(out.departures, []);
});

test('refuses to project the current timetable onto an earlier date', async () => {
  const fetchImpl = makeFetch(byDayType());
  const transit = createCampusTransit({ fetch: fetchImpl, now: () => NOW });

  const out = await transit.read({
    fromCampus: '东区',
    toCampus: '西区',
    date: '2026-08-29',
    scheduleType: 'workday'
  });

  assert.equal(out.state, 'out_of_coverage');
  assert.equal(out.reason, 'before_schedule_date');
  assert.equal(out.date, '2026-08-29');
  assert.equal(out.source.scheduleDate, '2026-08-30');
  assert.deepEqual(out.routes, []);
  assert.deepEqual(out.departures, []);
  assert.match(out.message, /2026-08-30/);
});

test('rejects invalid dates, campuses, schedule types and same-campus queries without fetching', async () => {
  const fetchImpl = makeFetch(WORKDAY_EAST);
  const transit = createCampusTransit({ fetch: fetchImpl, now: () => NOW });

  const badDate = await transit.read({
    fromCampus: '东区',
    toCampus: '西区',
    date: '2026-02-30',
    scheduleType: 'workday'
  });
  assert.equal(badDate.state, 'invalid');
  assert.equal(badDate.reason, 'invalid_date');

  const badCampus = await transit.read({
    fromCampus: '中区',
    toCampus: '西区',
    date: '2026-12-04',
    scheduleType: 'workday'
  });
  assert.equal(badCampus.state, 'invalid');
  assert.equal(badCampus.reason, 'invalid_campus');

  const sameCampus = await transit.read({
    fromCampus: '东校区',
    toCampus: '东区',
    date: '2026-12-04',
    scheduleType: 'workday'
  });
  assert.equal(sameCampus.state, 'invalid');
  assert.equal(sameCampus.reason, 'same_campus');

  const badType = await transit.read({
    fromCampus: '东区',
    toCampus: '西区',
    date: '2026-12-04',
    scheduleType: 'weekend'
  });
  assert.equal(badType.state, 'invalid');
  assert.equal(badType.reason, 'invalid_schedule_type');
  assert.equal(badType.weekdayHint.exact, false);

  assert.equal(fetchImpl.calls.length, 0);
});

test('serves a fresh cache without a second request', async () => {
  const fetchImpl = makeFetch(byDayType());
  const transit = createCampusTransit({ fetch: fetchImpl, now: () => NOW });

  const first = await transit.read({
    fromCampus: '东区',
    toCampus: '西区',
    date: '2026-12-04',
    scheduleType: 'workday'
  });
  const second = await transit.read({
    fromCampus: '东区',
    toCampus: '西区',
    date: '2026-12-04',
    scheduleType: 'workday'
  });

  assert.equal(first.state, 'ok');
  assert.equal(second.state, 'ok');
  assert.equal(second.cached, true);
  assert.equal(second.stale, false);
  assert.equal(second.source.fetchedAt, NOW);
  assert.deepEqual(
    second.departures.map((departure) => departure.time),
    first.departures.map((departure) => departure.time)
  );
  assert.equal(fetchImpl.calls.length, 1);
});

function controllableFetch(handler) {
  const calls = [];
  const state = { mode: 'ok' };
  const fetchImpl = async (url) => {
    calls.push(String(url));
    if (state.mode === 'network') {
      const error = new Error('getaddrinfo ENOTFOUND weixine.ustc.edu.cn');
      error.code = 'ENOTFOUND';
      throw error;
    }
    if (state.mode === 'bad') {
      return response(page({ includeList: false }));
    }
    return response(handler(String(url)));
  };
  fetchImpl.calls = calls;
  fetchImpl.state = state;
  return fetchImpl;
}

test('falls back to the last good page when a refresh fails', async () => {
  const fetchImpl = controllableFetch(byDayType());
  const time = clock();
  const transit = createCampusTransit({ fetch: fetchImpl, now: time.now });

  const first = await transit.read({
    fromCampus: '东区',
    toCampus: '西区',
    date: '2026-12-04',
    scheduleType: 'workday'
  });
  assert.equal(first.state, 'ok');

  time.advance(11 * MINUTE);
  fetchImpl.state.mode = 'network';
  const second = await transit.read({
    fromCampus: '东区',
    toCampus: '西区',
    date: '2026-12-04',
    scheduleType: 'workday'
  });
  assert.equal(second.state, 'ok');
  assert.equal(second.cached, true);
  assert.equal(second.stale, true);
  assert.equal(second.errorCode, 'NETWORK');
  assert.ok(second.warnings.some((warning) => warning.code === 'stale_cache'));
  assert.equal(second.source.fetchedAt, NOW);
  assert.deepEqual(
    second.departures.map((departure) => departure.time),
    first.departures.map((departure) => departure.time)
  );

  // A fresh instance has no cache: the same failure must be unavailable and
  // must never be reported as an empty timetable.
  const uncached = createCampusTransit({
    fetch: async () => {
      const error = new Error('getaddrinfo ENOTFOUND weixine.ustc.edu.cn');
      error.code = 'ENOTFOUND';
      throw error;
    },
    now: time.now
  });
  const unavailable = await uncached.read({
    fromCampus: '东区',
    toCampus: '西区',
    date: '2026-12-04',
    scheduleType: 'workday'
  });
  assert.equal(unavailable.state, 'unavailable');
  assert.equal(unavailable.errorCode, 'NETWORK');
  assert.deepEqual(unavailable.routes, []);
  assert.equal(unavailable.source.fetchedAt, null);
});

test('a changed page does not overwrite the last good timetable', async () => {
  const fetchImpl = controllableFetch(byDayType());
  const time = clock();
  const transit = createCampusTransit({ fetch: fetchImpl, now: time.now });

  const first = await transit.read({
    fromCampus: '东区',
    toCampus: '西区',
    date: '2026-12-04',
    scheduleType: 'workday'
  });
  assert.equal(first.state, 'ok');

  time.advance(11 * MINUTE);
  fetchImpl.state.mode = 'bad';
  const second = await transit.read({
    fromCampus: '东区',
    toCampus: '西区',
    date: '2026-12-04',
    scheduleType: 'workday'
  });
  assert.equal(second.state, 'ok');
  assert.equal(second.cached, true);
  assert.equal(second.stale, true);
  assert.equal(second.errorCode, 'BAD_SOURCE');
  assert.deepEqual(
    second.departures.map((departure) => departure.time),
    first.departures.map((departure) => departure.time)
  );

  const uncached = createCampusTransit({ fetch: fetchImpl, now: time.now });
  const unavailable = await uncached.read({
    fromCampus: '东区',
    toCampus: '西区',
    date: '2026-12-04',
    scheduleType: 'workday'
  });
  assert.equal(unavailable.state, 'unavailable');
  assert.equal(unavailable.errorCode, 'BAD_SOURCE');
});

test('an empty transit list is an empty answer, not a parse failure', async () => {
  const fetchImpl = makeFetch(page({ routes: [] }));
  const transit = createCampusTransit({ fetch: fetchImpl, now: () => NOW });

  const out = await transit.read({
    fromCampus: '北区',
    toCampus: '东区',
    date: '2026-12-04',
    scheduleType: 'workday'
  });

  assert.equal(out.state, 'empty');
  assert.equal(out.reason, 'no_origin_service');
  assert.equal(out.source.scheduleDate, '2026-08-30');
});

test('a page without a parseable schedule date is unavailable, not empty', async () => {
  const fetchImpl = makeFetch(
    page({
      date: '班车时刻表',
      routes: [route(['东区', '西区'], ['7:30'])]
    })
  );
  const transit = createCampusTransit({ fetch: fetchImpl, now: () => NOW });

  const out = await transit.read({
    fromCampus: '东区',
    toCampus: '西区',
    date: '2026-12-04',
    scheduleType: 'workday'
  });

  assert.equal(out.state, 'unavailable');
  assert.equal(out.errorCode, 'BAD_SOURCE');
  assert.deepEqual(out.routes, []);
  assert.match(out.source.url, /busTimetable/);
});

test('the fixed source is the only URL used, even for unexpected query fields', async () => {
  const fetchImpl = makeFetch(byDayType());
  const transit = createCampusTransit({ fetch: fetchImpl, now: () => NOW });

  await transit.read({
    fromCampus: '东区',
    toCampus: '西区',
    date: '2026-12-04',
    scheduleType: 'workday',
    url: 'https://example.com/steal'
  });

  assert.equal(fetchImpl.calls.length, 1);
  const called = new URL(fetchImpl.calls[0]);
  assert.equal(called.origin, 'https://weixine.ustc.edu.cn');
  assert.equal(called.pathname, '/ustcqy/mobile/busTimetable');
});
