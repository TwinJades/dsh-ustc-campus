import assert from 'node:assert/strict';
import { createDecipheriv } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  createYouth,
  deriveCancelPolicy,
  enrollmentFromSummary,
  formatEnrollmentRatio,
  isWorkForm,
  readEnrolled,
  readEnrollment,
  YOUTH_SERVICE,
  youthSubmissionOpen,
  youthWorkTiming
} from '../src/youth.mjs';
import { createSnapshotCache } from '../src/snapshot-cache.mjs';
import { createAccountData } from '../src/account-data.mjs';
import { createYouthActions } from '../src/youth-actions.mjs';
import { conversationApproval } from '../src/approval.mjs';

const DEFAULT_TOKEN = 'kPBNkx0sSO3aIBaKDt9d2GJURVJfzFuP';
const ACCESS_TOKEN = 'synthetic-access-token-0123456789abcdef';
const TICKET = 'ST-synthetic-ticket-123456';
const NOW = 1_700_000_000_000;
const A_ID = 'a'.repeat(32);
const B_ID = 'b'.repeat(32);

function reply(url, { status = 200, body = '', headers = {} } = {}) {
  return {
    status: () => status,
    url: () => url,
    headers: () => headers,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body))
  };
}

function redirect(location, status = 302) {
  return reply('', { status, headers: { location } });
}

function decryptEnvelope(value, token = DEFAULT_TOKEN) {
  const material = token.slice(-32);
  const decipher = createDecipheriv(
    'aes-128-cbc',
    Buffer.from(material.slice(16, 32), 'utf8'),
    Buffer.from(material.slice(0, 16), 'utf8')
  );
  decipher.setAutoPadding(false);
  const raw = Buffer.concat([
    decipher.update(Buffer.from(value, 'base64')),
    decipher.final()
  ]);
  return JSON.parse(raw.toString('utf8').replace(/\0+$/, ''));
}

function envelopeOf(call) {
  const url = new URL(call.url);
  const value = url.searchParams.get('requestParams');
  assert.ok(value, 'every platform request carries requestParams');
  return { url, payload: decryptEnvelope(value, tokenFor(call)) };
}

function tokenFor(call) {
  const url = new URL(call.url);
  if (url.pathname.endsWith('/cas/client/checkSsoLogin')) return DEFAULT_TOKEN;
  const header = call.options?.headers?.['X-Access-Token'];
  assert.equal(header, ACCESS_TOKEN);
  return ACCESS_TOKEN;
}

function contextWith(handler) {
  const calls = [];
  const context = {
    request: {
      async get(url, options = {}) {
        const call = { url, options };
        calls.push(call);
        return handler(call);
      }
    }
  };
  return { context, calls };
}

function connectedHandler({ records = [], total = records.length, onPage = null, details = {}, onDetail = null } = {}) {
  return call => {
    const url = new URL(call.url);
    if (url.hostname === 'passport.ustc.edu.cn') {
      assert.equal(url.searchParams.get('service'), YOUTH_SERVICE);
      return redirect('https://id.ustc.edu.cn/cas/login?service=example');
    }
    if (url.hostname === 'id.ustc.edu.cn') {
      return redirect(`${YOUTH_SERVICE}?ticket=${encodeURIComponent(TICKET)}`);
    }
    if (url.pathname.endsWith('/cas/client/checkSsoLogin')) {
      const { payload } = envelopeOf(call);
      assert.deepEqual(payload, { ticket: TICKET, service: YOUTH_SERVICE, _t: NOW });
      return reply(call.url, {
        body: { success: true, result: { token: ACCESS_TOKEN } }
      });
    }
    if (url.pathname.endsWith('/item/scParticipateItem/list')) {
      const { payload } = envelopeOf(call);
      assert.equal(payload.queryCatelog, 0);
      if (onPage) {
        const custom = onPage(payload, call);
        if (custom) return custom;
      }
      return reply(call.url, {
        body: { success: true, result: { records, total } }
      });
    }
    if (url.pathname.endsWith('/item/scItem/queryById')) {
      const { payload } = envelopeOf(call);
      assert.equal(payload._t, NOW);
      if (onDetail) return onDetail(payload, call);
      return reply(call.url, { body: { success: true, result: details[payload.id] ?? {} } });
    }
    assert.fail(`unexpected request ${call.url}`);
  };
}

test('maps enrolled activities, decrypts the documented envelope and keeps private fields out', async () => {
  const records = [
    {
      id: A_ID,
      itemName: '  古琴  音乐会 ',
      st: '2025-12-21 19:00:00',
      et: '2025-12-21 21:00:00',
      placeInfo: '东区水上报告厅',
      booleanRegistration: 1,
      applyNum: 250,
      tel: 'must-not-leak'
    },
    {
      id: B_ID,
      itemName: '跨年夜跑',
      st: '2025-12-31 23:30:00',
      et: '2026-01-01 01:00:00',
      itemPlaceDTO: {
        places: [
          { placeInfo: '西区操场' },
          { placeInfo: '东区操场' }
        ]
      },
      booleanRegistration: 1
    }
  ];
  const { context, calls } = contextWith(connectedHandler({ records }));

  const output = await readEnrolled({ context, now: () => NOW });

  assert.deepEqual(output, {
    state: 'ok',
    complete: true,
    entries: [
      {
        id: `youth_${A_ID}`,
        title: '古琴 音乐会',
        date: '2025-12-21',
        start: Date.UTC(2025, 11, 21, 11, 0, 0),
        end: Date.UTC(2025, 11, 21, 13, 0, 0),
        location: '东区水上报告厅',
        source: '青春科大 · 第二课堂',
        kind: 'event'
      },
      {
        id: `youth_${B_ID}`,
        title: '跨年夜跑',
        date: '2025-12-31',
        start: Date.UTC(2025, 11, 31, 15, 30, 0),
        end: Date.UTC(2025, 11, 31, 17, 0, 0),
        location: '西区操场 / 东区操场',
        source: '青春科大 · 第二课堂',
        kind: 'event'
      }
    ]
  });

  const serialized = JSON.stringify(output);
  assert.doesNotMatch(serialized, /must-not-leak|250|synthetic-access-token|ST-synthetic/);
  for (const call of calls) {
    assert.equal(call.options.maxRedirects, 0);
    assert.ok(!('X-Access-Token' in (call.options.headers ?? {}))
      || call.options.headers['X-Access-Token'] === ACCESS_TOKEN);
  }
});

test('a connected account with no enrolled activities is empty, not a failure', async () => {
  const { context } = contextWith(connectedHandler({ records: [], total: 0 }));
  const output = await readEnrolled({ context, now: () => NOW });
  assert.deepEqual(output, { state: 'empty', entries: [], complete: true });
});

test('official personal activity rows yield child registration evidence, never drafts or cancelled rows', async () => {
  const parent = 'series_1';
  const records = [
    { id: parent, itemName: '音乐系列', itemCategory: 1 },
    { id: A_ID, pid: parent, itemName: '音乐会 · 下午场', booleanRegistration: 0, st: '2026-12-06 15:00:00' },
    { id: B_ID, pid: parent, itemName: '音乐会 · 晚场', applyStatus_dictText: '报名成功' },
    { id: 'draft', pid: parent, itemName: '开源技术分享', applyStatus_dictText: '待审核' },
    { id: 'cancelled', pid: parent, itemName: '音乐会 · 次日场', applyStatus_dictText: '已取消' }
  ];
  const { context } = contextWith(connectedHandler({ records }));
  const result = await readEnrolled({ context, now: () => NOW, includeRegistrations: true });
  assert.deepEqual(result.registrations.map(row => [row.itemId, row.seriesKey, row.start]), [
    [A_ID, parent, Date.parse('2026-12-06T15:00:00+08:00')], [B_ID, parent, undefined]
  ]);
  assert.equal(result.registrationComplete, false, 'uncertain records must not clear prior evidence');
  const { context: empty } = contextWith(connectedHandler());
  const cleared = await readEnrolled({ context: empty, now: () => NOW, includeRegistrations: true });
  assert.deepEqual([cleared.registrations, cleared.registrationComplete], [[], true]);
});

test('an unauthenticated school context is reported as not connected without touching the portal API', async () => {
  const { context, calls } = contextWith(call => {
    const url = new URL(call.url);
    if (url.hostname === 'passport.ustc.edu.cn') {
      return redirect('https://id.ustc.edu.cn/cas/login?service=example');
    }
    if (url.hostname === 'id.ustc.edu.cn') {
      return reply(call.url, { body: '<html>统一身份认证登录</html>' });
    }
    assert.fail(`unexpected request ${call.url}`);
  });

  const output = await readEnrolled({ context, now: () => NOW });
  assert.deepEqual(output, { state: 'not_connected', entries: [], complete: false });
  assert.equal(calls.length, 2);
  assert.ok(calls.every(call => call.options.maxRedirects === 0));
});

test('network and unexpected-origin failures never produce rows', async () => {
  const throwing = contextWith(() => {
    throw new Error('offline');
  });
  assert.deepEqual(
    await readEnrolled({ context: throwing.context, now: () => NOW }),
    { state: 'failure', entries: [], complete: false }
  );

  const offsite = contextWith(() => redirect('https://evil.example/login'));
  assert.deepEqual(
    await readEnrolled({ context: offsite.context, now: () => NOW }),
    { state: 'failure', entries: [], complete: false }
  );
});

test('portal rejection and expired-token messages are distinguished', async () => {
  const rejected = contextWith(connectedHandler({
    onPage: (_payload, call) => reply(call.url, {
      body: { success: false, message: '系统繁忙' }
    })
  }));
  assert.deepEqual(
    await readEnrolled({ context: rejected.context, now: () => NOW }),
    { state: 'failure', entries: [], complete: false }
  );

  const expired = contextWith(connectedHandler({
    onPage: (_payload, call) => reply(call.url, {
      body: { success: false, message: 'token invalid' }
    })
  }));
  assert.deepEqual(
    await readEnrolled({ context: expired.context, now: () => NOW }),
    { state: 'not_connected', entries: [], complete: false }
  );
});

test('an HTML login page and malformed JSON are not the same failure', async () => {
  const loginHtml = contextWith(connectedHandler({
    onPage: (_payload, call) => reply(call.url, {
      body: '<!doctype html><html><title>统一身份认证登录</title></html>'
    })
  }));
  assert.deepEqual(
    await readEnrolled({ context: loginHtml.context, now: () => NOW }),
    { state: 'not_connected', entries: [], complete: false }
  );

  const malformed = contextWith(connectedHandler({
    onPage: (_payload, call) => reply(call.url, { body: '{"success":' })
  }));
  assert.deepEqual(
    await readEnrolled({ context: malformed.context, now: () => NOW }),
    { state: 'failure', entries: [], complete: false }
  );
});

test('pagination is bounded by maxPages and reports incomplete data', async () => {
  const rows = ['1', '2', '3', '4', '5'].map(value => ({
    id: value.repeat(32),
    itemName: `活动 ${value}`,
    st: '2025-12-21 19:00:00',
    et: '2025-12-21 20:00:00',
    booleanRegistration: 1
  }));
  let listCalls = 0;
  const { context } = contextWith(connectedHandler({
    total: 5,
    onPage: (payload, call) => {
      listCalls += 1;
      const start = (payload.pageNo - 1) * payload.pageSize;
      return reply(call.url, {
        body: {
          success: true,
          result: { records: rows.slice(start, start + payload.pageSize), total: 5 }
        }
      });
    }
  }));

  const output = await readEnrolled({
    context,
    now: () => NOW,
    pageSize: 2,
    maxPages: 2
  });
  assert.equal(output.state, 'ok');
  assert.equal(output.complete, false);
  assert.equal(output.entries.length, 4);
  assert.equal(listCalls, 2);
});

test('pagination completes and de-duplicates a repeated row', async () => {
  const records = ['1', '2', '3'].map(value => ({
    id: value.repeat(32),
    itemName: `活动 ${value}`,
    st: '2025-12-21 19:00:00',
    et: '2025-12-21 20:00:00',
    booleanRegistration: 1
  }));
  let listCalls = 0;
  const complete = contextWith(connectedHandler({
    total: 3,
    onPage: (payload, call) => {
      listCalls += 1;
      const recordsForPage = payload.pageNo === 1 ? records.slice(0, 2) : [records[2]];
      return reply(call.url, {
        body: { success: true, result: { records: recordsForPage, total: 3 } }
      });
    }
  }));

  const output = await readEnrolled({
    context: complete.context,
    now: () => NOW,
    pageSize: 2
  });
  assert.equal(output.state, 'ok');
  assert.equal(output.complete, true);
  assert.deepEqual(output.entries.map(row => row.id), records.map(row => `youth_${row.id}`));
  assert.equal(listCalls, 2);

  const duplicate = contextWith(connectedHandler({
    total: 3,
    onPage: (payload, call) => reply(call.url, {
      body: {
        success: true,
        result: {
          records: payload.pageNo === 1 ? records.slice(0, 2) : [records[1]],
          total: 3
        }
      }
    })
  }));
  const duplicateOutput = await readEnrolled({
    context: duplicate.context,
    now: () => NOW,
    pageSize: 2
  });
  assert.equal(duplicateOutput.state, 'ok');
  assert.equal(duplicateOutput.complete, false);
  assert.equal(duplicateOutput.entries.length, 2);
});

test('overlaps and a changing total never skip the final advertised activity page', async () => {
  const rows = ['a','b','c','d','e'].map(id=>({id,itemName:`活动 ${id}`,st:'2025-12-21 19:00:00',et:'2025-12-21 20:00:00',booleanRegistration:1}));
  const pages = [[rows[0],rows[1]],[rows[1],rows[2]],[rows[3],rows[4]]];
  const {context,calls} = contextWith(connectedHandler({onPage:({pageNo},call)=>reply(call.url,{
    body:{success:true,result:{records:pages[pageNo-1],total:pageNo===1?3:6}}
  })}));
  const output = await readEnrolled({context,now:()=>NOW,pageSize:2});
  assert.equal(output.complete,false);
  assert.deepEqual(output.entries.map(({id})=>id),rows.map(({id})=>`youth_${id}`));
  assert.equal(calls.filter(call=>call.url.includes('/scParticipateItem/list')).length,3);
});

test('undated, malformed and explicitly cancelled records do not enter the calendar', async () => {
  const records = [
    {
      id: A_ID,
      itemName: '有效活动',
      st: '2025-12-21 19:00:00',
      et: '2025-12-21 20:00:00',
      booleanRegistration: 1
    },
    {
      id: B_ID,
      itemName: '没有结束时间',
      st: '2025-12-21 19:00:00',
      booleanRegistration: 1
    },
    {
      id: 'c'.repeat(32),
      st: '2025-12-21 19:00:00',
      et: '2025-12-21 20:00:00'
    },
    {
      id: 'd'.repeat(32),
      itemName: '已取消活动',
      st: '2025-12-21 19:00:00',
      et: '2025-12-21 20:00:00',
      booleanRegistration: 1, applyStatus_dictText: '已取消报名'
    },
    {
      id: 'e'.repeat(32),
      itemName: '带时区偏移',
      st: '2025-12-21T19:00:00Z',
      et: '2025-12-21T20:00:00Z',
      booleanRegistration: 1
    }
  ];
  const { context } = contextWith(connectedHandler({ records }));
  const output = await readEnrolled({ context, now: () => NOW });

  assert.equal(output.state, 'ok');
  assert.equal(output.complete, true);
  assert.deepEqual(output.entries.map(row => row.title), ['有效活动']);
});

test('the personal list is authoritative even when its registration flag is missing or zero', async () => {
  const row = { id: A_ID, itemName: '本人合成活动', form: 0, st: '2025-12-21 19:00:00', et: '2025-12-21 20:00:00' };
  const { context, calls } = contextWith(connectedHandler({ records: [row, { ...row, id: B_ID, booleanRegistration: '0' }] }));
  const out = await readEnrolled({ context, now: () => NOW });
  assert.equal(out.complete, true);
  assert.deepEqual(out.entries.map(entry => entry.id).sort(), [`youth_${A_ID}`, `youth_${B_ID}`].sort());
  assert.equal(calls.filter(call => call.url.includes('/queryById')).length, 0);
});

test('a list row without a project form is classified from detail instead of its duration', async () => {
  const work = { id: A_ID, itemName: '长期作品征集', form: 1, workStatus: 0,
    st: '2026-12-15 12:00:00', et: '2026-12-28 23:59:00', attaEndTime: '2026-12-22 17:00:00' };
  const live = { id: B_ID, itemName: '现场实践', form: 0, st: '2026-12-21 09:00:00', et: '2026-12-26 18:00:00' };
  const { context, calls } = contextWith(connectedHandler({
    records: [
      { id: A_ID, itemName: work.itemName, st: work.st, et: work.et },
      { id: B_ID, itemName: live.itemName, st: live.st, et: live.et }
    ],
    details: { [A_ID]: work, [B_ID]: live }
  }));
  const out = await readEnrolled({ context, now: () => NOW });
  assert.equal(out.complete, true);
  assert.deepEqual(calls.filter(call => call.url.includes('/queryById')).map(call => envelopeOf(call).payload.id).sort(), [A_ID, B_ID].sort());
  const task = out.entries.find(entry => entry.id === `youth_${A_ID}`);
  assert.equal(task.kind, 'task');
  assert.equal(task.youthWork, true);
  assert.equal(task.deadlineLabel, '作品截止');
  assert.equal(task.start, Date.parse('2026-12-22T17:00:00+08:00'));
  const event = out.entries.find(entry => entry.id === `youth_${B_ID}`);
  assert.equal(event.kind, 'event');
  assert.equal(event.end, Date.parse('2026-12-26T18:00:00+08:00'));
});

test('a missing form stays a normal event when its detail cannot confirm work submission', async () => {
  const row = { id: A_ID, itemName: '现场活动', st: '2026-12-21 09:00:00', et: '2026-12-21 11:00:00' };
  const { context, calls } = contextWith(connectedHandler({ records: [row] }));
  const out = await readEnrolled({ context, now: () => NOW });
  assert.equal(out.complete, true);
  assert.equal(calls.filter(call => call.url.includes('/queryById')).length, 1);
  assert.deepEqual(out.entries.map(entry => [entry.id, entry.kind]), [[`youth_${A_ID}`, 'event']]);
});

test('only the personal activity list overrides a zero registration flag', async () => {
  const row = { id: A_ID, itemName: '活动', st: '2025-12-21 19:00:00', et: '2025-12-21 20:00:00', booleanRegistration: 0 };
  const { context } = contextWith(connectedHandler({ records: [row] }));
  const youth = createYouth({ withSchoolContext: cb => cb(context), now: () => NOW });
  assert.equal((await youth.listActivities({ mode: 'enrolled' })).items[0].registered, true);
  const { youth: publicYouth } = fullYouthHarness({ publicRows: [row] });
  assert.equal((await publicYouth.listActivities({ mode: 'enrolling' })).items[0].registered, false);
});

test('only relevant undated activities get a detail lookup; ended and series parents are skipped', async () => {
  const date = '2025-12-21';
  const row = {id:A_ID,itemName:'本人活动',form:0,st:`${date} 19:00:00`,et:`${date} 20:00:00`};
  const old = { ...row, id: B_ID, itemStatus_dictText: '已结束', st: undefined, et: undefined };
  const series = { ...row, id: 'parent', itemCategory: 1, st: undefined, et: undefined };
  const other = { ...row, id: 'other', examineStatus: -3 };
  const {context,calls} = contextWith(connectedHandler({records:[old, { ...row, et: undefined }, series, other],details:{[A_ID]:row}}));
  const output = await readEnrolled({context,now:()=>NOW,from:date,through:date});
  assert.equal(output.complete,true);
  assert.deepEqual(output.entries.map(entry=>entry.id),[`youth_${A_ID}`]);
  assert.deepEqual(calls.filter(call=>call.url.includes('/queryById')).map(call=>envelopeOf(call).payload.id),[A_ID]);

  const disjoint=contextWith(connectedHandler({records:[old]}));
  assert.deepEqual(await readEnrolled({context:disjoint.context,now:()=>NOW,from:date,through:date}),{state:'ok',entries:[],complete:true});
  assert.ok(!disjoint.calls.some(call=>call.url.includes('/queryById')));
});

test('missing event times are recovered in waves of four without failing the entire list', { timeout: 2500 }, async () => {
  const records = Array.from({ length: 6 }, (_, i) => ({ id: `missing_${i}`, itemName: `活动 ${i}` }));
  const gate = Promise.withResolvers();
  const entered = Promise.withResolvers();
  let requests = 0;
  const { context } = contextWith(connectedHandler({ records, async onDetail({ id }, call) {
    if (++requests === 4) entered.resolve();
    await gate.promise;
    return reply(call.url, { body: { success: true, result: id.endsWith('5') ? { id } : {
      id, st: '2025-12-21 19:00:00', et: '2025-12-21 20:00:00'
    } } });
  } }));
  const result = readEnrolled({ context, now: () => NOW });
  await entered.promise;
  assert.equal(requests, 4);
  gate.resolve();
  const out = await result;
  assert.deepEqual(out.entries.map(row => row.id), records.slice(0, 5).map(row => `youth_${row.id}`));
  assert.equal(out.complete, true);
});

test('an ended work row without a form is still recognized through detail and kept as submitted', async () => {
  const work = { id: A_ID, itemName: '往年作品征集', form: 1, workStatus: 1,
    st: '2025-12-01 12:00:00', et: '2025-12-20 23:59:00', attaEndTime: '2025-12-10 17:00:00' };
  const { context } = contextWith(connectedHandler({
    records: [{ id: A_ID, itemName: work.itemName, itemStatus_dictText: '已结束', st: work.st, et: work.et }],
    details: { [A_ID]: work }
  }));
  const out = await readEnrolled({ context, now: () => NOW });
  const task = out.entries.find(entry => entry.id === `youth_${A_ID}`);
  assert.equal(task.kind, 'task');
  assert.equal(task.deadlineLabel, '作品截止');
  assert.equal(task.done, true);
  assert.equal(task.doneReason, 'submitted');
});

test('an empty form value uses form_dictText without bypassing the work classification', async () => {
  const row = { id: A_ID, itemName: '作品征集', form: '  ', form_dictText: '提交作品', workStatus: 0,
    st: '2026-12-15 12:00:00', et: '2026-12-28 23:59:00', attaEndTime: '2026-12-22 17:00:00' };
  const { context, calls } = contextWith(connectedHandler({ records: [row], details: { [A_ID]: row } }));
  const out = await readEnrolled({ context, now: () => NOW });
  assert.equal(calls.filter(call => call.url.includes('/queryById')).length, 0);
  const task = out.entries.find(entry => entry.id === `youth_${A_ID}`);
  assert.equal(task.kind, 'task');
  assert.equal(task.start, Date.parse('2026-12-22T17:00:00+08:00'));
});

test('exposes work timing, form classification and tri-state submission flags', () => {
  const record = {
    id: A_ID, form: 1,
    attaEndTime: '2026-12-22 17:00:00',
    et: '2026-12-28 23:59:00',
    endTime: '2026-12-29 10:00:00'
  };
  assert.equal(isWorkForm(record), true);
  assert.equal(isWorkForm({ form: '1' }), true);
  assert.equal(isWorkForm({ form: true }), true);
  assert.equal(isWorkForm({ form: 0 }), false);
  assert.equal(isWorkForm({ form: '  ', form_dictText: '提交作品' }), true);
  assert.equal(isWorkForm({ form_dictText: '现场参与' }), false);
  const timing = youthWorkTiming(record);
  assert.deepEqual(timing.cutoff, { date: '2026-12-22', epoch: Date.parse('2026-12-22T17:00:00+08:00') });
  assert.deepEqual(timing.end, { date: '2026-12-28', epoch: Date.parse('2026-12-28T23:59:00+08:00') });
  assert.deepEqual(youthWorkTiming({ attaEndTime: 'not-a-time', endTime: '2026-12-28T23:59' }).cutoff, null);
  assert.deepEqual(youthWorkTiming({ attaEndTime: 'not-a-time', endTime: '2026-12-28T23:59' }).end,
    { date: '2026-12-28', epoch: Date.parse('2026-12-28T23:59:00+08:00') });
  assert.equal(youthWorkTiming({ et: '2026-12-27 10:00', endTime: '2026-12-28 10:00' }).end.epoch,
    Date.parse('2026-12-27T10:00:00+08:00'));
  assert.deepEqual(youthWorkTiming({ applyEt: '2026-12-10 23:59:00' }), { cutoff: null, end: null });
  assert.deepEqual(youthWorkTiming(null), { cutoff: null, end: null });
  assert.deepEqual(youthWorkTiming([]), { cutoff: null, end: null });
  for (const [value, expected] of [
    [true, true], [1, true], ['1', true], [' true ', true],
    [false, false], [0, false], ['0', false], ['false', false],
    [null, null], [undefined, null], ['', null], ['  ', null], [2, null], ['2', null], ['yes', null], [{}, null]
  ]) {
    assert.equal(youthSubmissionOpen({ canSubmitWork: value }), expected, `canSubmitWork=${String(value)}`);
  }
  assert.equal(youthSubmissionOpen(null), null);
});

test('work rows expose cutoff and list submission flag without using the signup deadline', async () => {
  const base = { itemName: '冬日作品', form: 1, workStatus: 0, canSubmitWork: true,
    st: '2026-12-15 12:00:00', et: '2026-12-28 23:59:00', applyEt: '2026-12-10 23:59:00' };
  const records = [
    { ...base, id: A_ID, attaEndTime: '2026-12-22 17:00:00' },
    { ...base, id: B_ID, attaEndTime: 'not-a-date', canSubmitWork: 0 },
    { ...base, id: 'early_end', et: '2026-12-24 10:00:00', attaEndTime: '2026-12-25 10:00:00' },
    { ...base, id: 'unknown_flag', attaEndTime: '2026-12-26 10:00:00', canSubmitWork: '2' },
    { ...base, id: 'submitted', workStatus: 1, canSubmitWork: 1, attaEndTime: '2026-12-23 10:00:00' }
  ];
  const { context, calls } = contextWith(connectedHandler({ records }));
  const out = await readEnrolled({ context, now: () => NOW });
  assert.equal(out.complete, true);
  assert.deepEqual(calls.filter(call => call.url.includes('/queryById')).map(call => envelopeOf(call).payload.id), [B_ID]);
  const task = out.entries.find(entry => entry.id === `youth_${A_ID}`);
  const cutoff = Date.parse('2026-12-22T17:00:00+08:00');
  assert.equal(task.deadlineLabel, '作品截止');
  assert.equal(task.workCutoff, cutoff);
  assert.equal(task.date, '2026-12-22');
  assert.equal(task.start, cutoff);
  assert.equal(task.submissionOpen, true);
  assert.equal(task.done, false);
  const fallback = out.entries.find(entry => entry.id === `youth_${B_ID}`);
  assert.equal(fallback.deadlineLabel, '活动结束');
  assert.equal(fallback.workCutoff, null);
  assert.equal(fallback.date, '2026-12-28');
  assert.equal(fallback.start, Date.parse('2026-12-28T23:59:00+08:00'));
  assert.equal(fallback.submissionOpen, false);
  const early = out.entries.find(entry => entry.id === 'youth_early_end');
  assert.equal(early.deadlineLabel, '作品截止');
  assert.equal(early.start, Date.parse('2026-12-25T10:00:00+08:00'));
  assert.equal(early.date, '2026-12-25');
  assert.equal(early.workCutoff, Date.parse('2026-12-25T10:00:00+08:00'));
  assert.equal(out.entries.find(entry => entry.id === 'youth_unknown_flag').submissionOpen, null);
  const submitted = out.entries.find(entry => entry.id === 'youth_submitted');
  assert.equal(submitted.done, true);
  assert.equal(submitted.doneReason, 'submitted');
  assert.equal(submitted.workCutoff, Date.parse('2026-12-23T10:00:00+08:00'));
  assert.equal(submitted.submissionOpen, true);
});

test('full sync supplements work cutoffs while protecting personal list flags from detail', async () => {
  const base = { itemName: '作品征集', form: 1, st: '2026-12-15 12:00:00', et: '2026-12-28 23:59:00' };
  const listed = { ...base, id: A_ID, workStatus: 0, canSubmitWork: 0 };
  const unlisted = { ...base, id: B_ID };
  const details = {
    [A_ID]: { ...base, id: A_ID, workStatus: 1, canSubmitWork: 1, attaEndTime: '2026-12-22 17:00:00' },
    [B_ID]: { ...base, id: B_ID, workStatus: 1, canSubmitWork: 1, attaEndTime: '2026-12-23 10:00:00' }
  };
  const { context, calls } = contextWith(connectedHandler({ records: [listed, unlisted], details }));
  const out = await readEnrolled({ context, now: () => NOW });
  assert.equal(out.complete, true);
  assert.deepEqual(calls.filter(call => call.url.includes('/queryById')).map(call => envelopeOf(call).payload.id).sort(), [A_ID, B_ID].sort());
  const first = out.entries.find(entry => entry.id === `youth_${A_ID}`);
  assert.equal(first.workCutoff, Date.parse('2026-12-22T17:00:00+08:00'));
  assert.equal(first.start, Date.parse('2026-12-22T17:00:00+08:00'));
  assert.equal(first.deadlineLabel, '作品截止');
  assert.equal(first.done, false, 'detail must not overwrite listed workStatus=0');
  assert.equal(first.submissionOpen, false, 'detail must not overwrite listed canSubmitWork=0');
  const second = out.entries.find(entry => entry.id === `youth_${B_ID}`);
  assert.equal(second.workCutoff, Date.parse('2026-12-23T10:00:00+08:00'));
  assert.equal(second.submissionOpen, null, 'submissionOpen comes only from the personal list');
});

test('missing or mismatched work detail keeps the list timing and skips unsubmitted-only checks for submitted works', async () => {
  const row = { id: A_ID, itemName: '缺截止', form: 1, workStatus: 0, canSubmitWork: 1,
    st: '2026-12-15 12:00:00', et: '2026-12-28 23:59:00' };
  const submitted = { ...row, id: B_ID, itemName: '已交作品', workStatus: 1 };
  const { context } = contextWith(connectedHandler({
    records: [row, submitted],
    onDetail: (_payload, call) => reply(call.url, { status: 500, body: 'offline' })
  }));
  const out = await readEnrolled({ context, now: () => NOW });
  const task = out.entries.find(entry => entry.id === `youth_${A_ID}`);
  assert.equal(task.deadlineLabel, '活动结束');
  assert.equal(task.workCutoff, null);
  assert.equal(task.date, '2026-12-28');
  assert.equal(task.start, Date.parse('2026-12-28T23:59:00+08:00'));
  assert.equal(task.submissionOpen, true);
  const done = out.entries.find(entry => entry.id === `youth_${B_ID}`);
  assert.equal(done.done, true);
  assert.equal(done.doneReason, 'submitted');
  assert.equal(done.deadlineLabel, '活动结束');
  assert.equal(done.workCutoff, null);

  const mismatch = contextWith(connectedHandler({
    records: [row],
    onDetail: (payload, call) => reply(call.url, { body: { success: true, result: { ...row, id: B_ID, attaEndTime: '2026-12-22 17:00:00' } } })
  }));
  const mismatched = await readEnrolled({ context: mismatch.context, now: () => NOW });
  assert.equal(mismatched.entries.find(entry => entry.id === `youth_${A_ID}`).workCutoff, null);
  assert.equal(mismatched.entries.find(entry => entry.id === `youth_${A_ID}`).deadlineLabel, '活动结束');
});

test('ended unsubmitted work cutoff checks are prioritized and capped, keeping list values for the rest', async () => {
  const records = [];
  for (let index = 0; index < 24; index += 1) {
    records.push({
      id: `future_${index}`, itemName: `未到期 ${index}`, form: 1, workStatus: 0, canSubmitWork: 0,
      st: '2026-12-15 12:00:00', et: '2026-12-28 23:59:00'
    });
  }
  records.push({
    id: 'ended_at_now', itemName: '刚到结束时间', form: 1, workStatus: 0, canSubmitWork: 0,
    st: '2023-11-14 12:00:00', et: '2023-11-15 06:13:20'
  });
  records.push({
    id: 'ended_before', itemName: '此前已结束', form: 1, workStatus: 0, canSubmitWork: 0,
    st: '2023-11-13 12:00:00', et: '2023-11-15 06:13:19'
  });
  const details = Object.fromEntries(records.map(record => [record.id, {
    id: record.id, attaEndTime: '2026-12-22 17:00:00'
  }]));
  const { context, calls } = contextWith(connectedHandler({ records, details }));
  const out = await readEnrolled({ context, now: () => NOW });
  const queried = calls.filter(call => call.url.includes('/queryById')).map(call => envelopeOf(call).payload.id);
  assert.equal(queried.length, 24);
  assert.ok(queried.includes('ended_at_now'));
  assert.ok(queried.includes('ended_before'));
  assert.deepEqual(queried.filter(id => id.startsWith('future_')).sort(),
    records.slice(0, 22).map(record => record.id).sort());
  assert.equal(out.entries.length, 26);
  const capped = out.entries.find(entry => entry.id === 'youth_future_23');
  assert.equal(capped.deadlineLabel, '活动结束');
  assert.equal(capped.workCutoff, null);
  assert.equal(capped.date, '2026-12-28');
  assert.equal(capped.start, Date.parse('2026-12-28T23:59:00+08:00'));
  assert.equal(capped.submissionOpen, false);
  assert.equal(out.entries.find(entry => entry.id === 'youth_ended_at_now').deadlineLabel, '作品截止');
  assert.equal(out.entries.find(entry => entry.id === 'youth_ended_before').deadlineLabel, '作品截止');
});

test('a work row whose listed end is in another week uses the detail cutoff for the displayed week', async () => {
  const row = { id: A_ID, itemName: '跨周征集', form: 1, workStatus: 0,
    st: '2026-12-15 12:00:00', et: '2026-12-28 23:59:00' };
  const detail = { ...row, attaEndTime: '2026-12-22 17:00:00' };
  const { context, calls } = contextWith(connectedHandler({ records: [row], details: { [A_ID]: detail } }));
  const out = await readEnrolled({ context, now: () => NOW, from: '2026-12-21', through: '2026-12-27' });
  assert.ok(calls.some(call => call.url.includes('/queryById')));
  assert.deepEqual(out.entries.map(entry => [entry.id, entry.kind, entry.date]), [[`youth_${A_ID}`, 'task', '2026-12-22']]);
});

test('does not treat a mismatched detail or contradictory total as proof', async () => {
  const row = { id:A_ID, itemName:'未核实活动' };
  const mismatched = contextWith(connectedHandler({ records: [row], details: { [A_ID]: { ...row, id: B_ID, st: '2025-12-21 19:00:00', et: '2025-12-21 20:00:00' } } }));
  assert.deepEqual(await readEnrolled({ context: mismatched.context, now: () => NOW }), { state: 'ok', entries: [], complete: true });
  for(const inputs of [{records:[row],total:0}]) {
    const {context}=contextWith(connectedHandler(inputs));
    assert.deepEqual(await readEnrolled({context,now:()=>NOW}),{state:'failure',entries:[],complete:false});
  }
});

test('an upstream total that looks like an all-school dump is refused before reading rows', async () => {
  let listCalls = 0;
  const { context } = contextWith(connectedHandler({
    onPage: (_payload, call) => {
      listCalls += 1;
      return reply(call.url, {
        body: {
          success: true,
          result: {
            records: [{ id: A_ID, itemName: '活动', st: '2025-12-21 19:00:00', et: '2025-12-21 20:00:00', booleanRegistration: 1 }],
            total: 11
          }
        }
      });
    }
  }));

  const output = await readEnrolled({
    context,
    now: () => NOW,
    maxTotal: 10
  });
  assert.deepEqual(output, { state: 'failure', entries: [], complete: false });
  assert.equal(listCalls, 1);
});

test('a late page failure keeps already-read rows but marks them incomplete', async () => {
  const records = ['1', '2'].map(value => ({
    id: value.repeat(32),
    itemName: `活动 ${value}`,
    st: '2025-12-21 19:00:00',
    et: '2025-12-21 20:00:00',
    booleanRegistration: 1
  }));
  let listCalls = 0;
  const { context } = contextWith(connectedHandler({
    total: 4,
    onPage: (payload, call) => {
      listCalls += 1;
      if (payload.pageNo === 2) throw new Error('page two offline');
      return reply(call.url, {
        body: { success: true, result: { records, total: 4 } }
      });
    }
  }));

  const output = await readEnrolled({
    context,
    now: () => NOW,
    pageSize: 2
  });
  assert.equal(output.state, 'ok');
  assert.equal(output.complete, false);
  assert.equal(output.entries.length, 2);
  assert.equal(listCalls, 2);
});

test('malformed contexts are not connected and never throw', async () => {
  for (const context of [null, undefined, {}, { request: {} }]) {
    assert.deepEqual(
      await readEnrolled({ context, now: () => NOW }),
      { state: 'not_connected', entries: [], complete: false }
    );
  }
});

test('the school-owned context is acquired per read and never closed', async () => {
  assert.throws(() => createYouth({}), TypeError);

  let closed = false;
  const { context } = contextWith(connectedHandler({ records: [], total: 0 }));
  context.close = async () => { closed = true; };
  const youth = createYouth({ acquireContext: async () => context, now: () => NOW });

  assert.deepEqual(await youth.read(), { state: 'empty', entries: [], complete: true });
  assert.equal(closed, false);

  const missing = createYouth({ acquireContext: async () => null });
  assert.deepEqual(await missing.read(), { state: 'not_connected', entries: [], complete: false });

  const signedOut = createYouth({
    acquireContext: async () => {
      const error = new Error('signed out');
      error.code = 'not_connected';
      throw error;
    }
  });
  assert.deepEqual(await signedOut.read(), { state: 'not_connected', entries: [], complete: false });

  const broken = createYouth({
    acquireContext: async () => {
      throw new Error('browser unavailable');
    }
  });
  assert.deepEqual(await broken.read(), { state: 'failure', entries: [], complete: false });
});

test('the scoped school accessor runs the read inside the verified session', async () => {
  const { context } = contextWith(connectedHandler({ records: [], total: 0 }));
  const request = context.request.get;
  let inScope = false;
  let requestsInsideScope = 0;
  context.request.get = async (...args) => {
    if (inScope) requestsInsideScope += 1;
    return request(...args);
  };

  const youth = createYouth({
    withSchoolContext: async callback => {
      inScope = true;
      try {
        return await callback(context);
      } finally {
        inScope = false;
      }
    },
    now: () => NOW
  });

  assert.equal(inScope, false);
  assert.deepEqual(await youth.read(), { state: 'empty', entries: [], complete: true });
  assert.equal(inScope, false);
  assert.equal(requestsInsideScope, 4, 'CAS redirects plus token exchange and list');
});

test('a scoped accessor that discards the callback value still returns the read result', async () => {
  const { context } = contextWith(connectedHandler({ records: [], total: 0 }));
  const discarded = createYouth({
    withSchoolContext: async callback => {
      await callback(context);
    },
    now: () => NOW
  });
  assert.deepEqual(await discarded.read(), {
    state: 'empty',
    entries: [],
    complete: true
  });

  const invalid = createYouth({
    withSchoolContext: async () => ({ unexpected: true })
  });
  assert.deepEqual(await invalid.read(), {
    state: 'failure',
    entries: [],
    complete: false
  });
});

test('school accessor errors distinguish an anonymous session from malformed access', async () => {
  const signedOut = createYouth({
    withSchoolContext: async () => {
      const error = new Error('school session missing');
      error.code = 'SCHOOL_NOT_CONNECTED';
      throw error;
    }
  });
  assert.deepEqual(await signedOut.read(), {
    state: 'not_connected',
    entries: [],
    complete: false
  });

  const malformed = createYouth({
    withSchoolContext: async () => {
      throw new Error('unexpected integration failure');
    }
  });
  assert.deepEqual(await malformed.read(), {
    state: 'failure',
    entries: [],
    complete: false
  });

  const noContext = createYouth({ withSchoolContext: async callback => callback(null) });
  assert.deepEqual(await noContext.read(), {
    state: 'not_connected',
    entries: [],
    complete: false
  });
});

test('a ticket exchange rejection is not mistaken for a data failure', async () => {
  const { context, calls } = contextWith(call => {
    const url = new URL(call.url);
    if (url.hostname === 'passport.ustc.edu.cn') {
      return redirect('https://id.ustc.edu.cn/cas/login?service=example');
    }
    if (url.hostname === 'id.ustc.edu.cn') {
      return redirect(`${YOUTH_SERVICE}?ticket=${encodeURIComponent(TICKET)}`);
    }
    if (url.pathname.endsWith('/cas/client/checkSsoLogin')) {
      return reply(call.url, {
        body: { success: false, message: 'ticket 已失效' }
      });
    }
    assert.fail(`unexpected request ${call.url}`);
  });

  assert.deepEqual(
    await readEnrolled({ context, now: () => NOW }),
    { state: 'not_connected', entries: [], complete: false }
  );
  assert.equal(calls.length, 3);
});

function fullYouthHarness({ nowMs = Date.parse('2026-12-03T10:00:00+08:00'), verifyLag = 0, volunteerTotal = 1, publicRows } = {}) {
  const posts = [];
  const state = {
    enrolled: new Set([B_ID]),
    verifyPolls: 0,
    items: {
      [A_ID]: {
        id: A_ID,
        itemName: '大学生研究计划宣介会',
        moduleName: '智',
        businessDeptName: '教务处',
        applySt: '2026-12-02 10:00:00',
        applyEt: '2026-12-06 14:00:00',
        st: '2026-12-06 15:00:00',
        et: '2026-12-06 16:30:00',
        placeInfo: '东校区 5101',
        validHour: 1.5,
        peopleNum: 130,
        applyNum: 50,
        applyStatus: 26,
        examineStatus: 10,
        cancelSign: '1',
        signInfo: 0,
        needSignInfo: '0',
        marathon: 0,
        itemCategory: '0',
        form: '0',
        signInType: 0,
        signOutType: 1,
        formName: '现场参与',
        itemLevelName: '校级',
        lableNames: '报告讲座',
        sponsorNames: '教务处',
        organizerNames: '数学科学学院',
        applyRange: 0,
        pic: 'group1/M00/AB/CD/synthetic-poster.jpg',
        conceive: `<p><strong>宣介会详情</strong> &ldquo;现场&rdquo;<br />需要签到&nbsp;签退</p><p>${'活动说明'.repeat(160)}末尾</p><script>内部脚本</script><style>隐藏样式</style><div hidden>隐藏内容</div><img alt="宣传图" src="https://example.invalid/promo">`,
        tel: '13800000000'
      },
      unlimited_item: {
        id: 'unlimited_item',
        itemName: '不限人数活动',
        moduleName: '美',
        businessDeptName: '校团委',
        applySt: '2026-12-01 10:00:00',
        pic: 'https://example.invalid/login/group1/M00/AB/CD/other.jpg',
        applyEt: '2026-12-06 14:00:00',
        peopleNum: 0,
        applyNum: 12,
        applyStatus: 26,
        needSignInfo: '0',
        marathon: 0,
        itemCategory: '0'
      },
      [B_ID]: {
        id: B_ID,
        itemName: '已报名讲座',
        moduleName: '德',
        businessDeptName: '校团委',
        applySt: '2026-12-01 10:00:00',
        applyEt: '2026-12-06 14:00:00',
        st: '2026-12-06 19:00:00',
        et: '2026-12-06 20:30:00',
        placeInfo: '西区学活',
        validHour: 1,
        peopleNum: 100,
        applyNum: 80,
        applyStatus: 26,
        examineStatus: 10,
        cancelSign: '1',
        signInfo: 0,
        needSignInfo: '0',
        marathon: 0,
        itemCategory: '0',
        form: '0',
        signInType: 0,
        signOutType: 0
      },
      extra_form: {
        id: 'extra_form',
        itemName: '需填表活动',
        applySt: '2026-12-01 10:00:00',
        applyEt: '2026-12-06 14:00:00',
        peopleNum: 100,
        applyNum: 10,
        applyStatus: 26,
        needSignInfo: '1',
        marathon: 0,
        itemCategory: '0'
      },
      full_item: {
        id: 'full_item',
        itemName: '已满活动',
        applySt: '2026-12-01 10:00:00',
        applyEt: '2026-12-06 14:00:00',
        peopleNum: 10,
        applyNum: 10,
        applyStatus: 26,
        needSignInfo: '0',
        marathon: 0,
        itemCategory: '0'
      },
      zero_item: {
        id: 'zero_item',
        itemName: '尚无人报名活动',
        applySt: '2026-12-01 10:00:00',
        applyEt: '2026-12-06 14:00:00',
        peopleNum: 130,
        applyNum: 0,
        applyStatus: 26,
        needSignInfo: '0',
        marathon: 0,
        itemCategory: '0'
      },
      zero_list_item: {
        id: 'zero_list_item',
        itemName: '列表占位零活动',
        applySt: '2026-12-01 10:00:00',
        applyEt: '2026-12-06 14:00:00',
        st: '2026-12-06 09:00:00',
        et: '2026-12-06 10:00:00',
        peopleNum: 130,
        applyNum: 64,
        listApplyNum: 0,
        applyStatus: 26,
        needSignInfo: '0',
        marathon: 0,
        itemCategory: '0'
      },
      detail_missing: {
        id: 'detail_missing',
        itemName: '详情读取失败活动',
        applySt: '2026-12-01 10:00:00',
        applyEt: '2026-12-06 14:00:00',
        peopleNum: 80,
        applyNum: 10,
        listApplyNum: 0,
        detailFails: true,
        applyStatus: 26,
        needSignInfo: '0',
        marathon: 0,
        itemCategory: '0'
      },
      team_item: {
        id: 'team_item',
        itemName: '团队报名活动',
        applySt: '2026-12-01 10:00:00',
        applyEt: '2026-12-06 14:00:00',
        st: '2026-12-06 11:00:00',
        et: '2026-12-06 12:00:00',
        applyWay: '1',
        applyTeamNum: 3,
        teamNum: 10,
        peopleNum: 0,
        applyNum: 0,
        applyStatus: 26,
        needSignInfo: '0',
        marathon: 0,
        itemCategory: '0'
      },
      team_full: {
        id: 'team_full',
        itemName: '团队名额已满活动',
        applySt: '2026-12-01 10:00:00',
        applyEt: '2026-12-06 14:00:00',
        applyWay: '1',
        applyTeamNum: 10,
        teamNum: 10,
        peopleNum: 0,
        applyNum: 0,
        applyStatus: 26,
        needSignInfo: '0',
        marathon: 0,
        itemCategory: '0'
      },
      no_cancel: {
        id: 'no_cancel',
        itemName: '不可取消活动',
        applyStatus: 26,
        signInfo: 1,
        cancelSign: '0',
        examineStatus: 10,
        itemCategory: '0'
      },
      series_parent: {
        id: 'series_parent',
        itemName: '系列讲座',
        itemCategory: '1',
        applyStatus: 26
      }
    }
  };
  state.enrolled.add('no_cancel');

  const context = {
    request: {
      async get(rawUrl, options = {}) {
        const url = new URL(rawUrl);
        if (url.hostname === 'passport.ustc.edu.cn') {
          return redirect('https://id.ustc.edu.cn/cas/login?service=example');
        }
        if (url.hostname === 'id.ustc.edu.cn') {
          return redirect(`${YOUTH_SERVICE}?ticket=${encodeURIComponent(TICKET)}`);
        }
        if (url.pathname.endsWith('/cas/client/checkSsoLogin')) {
          return reply(rawUrl, { body: { success: true, result: { token: ACCESS_TOKEN } } });
        }
        const payload = decryptEnvelope(url.searchParams.get('requestParams'), ACCESS_TOKEN);
        if (url.pathname.endsWith('/mobile/item/enrolmentList')) {
          const recs = (publicRows ?? [state.items[A_ID], state.items.extra_form, state.items.unlimited_item,
            state.items.zero_list_item, state.items.detail_missing, state.items.team_item, state.items.series_parent])
            .filter((r) => !payload.itemName || r.itemName.includes(payload.itemName))
            .map((r) => ({ id: r.id, itemName: r.itemName, applySt: r.applySt, applyEt: r.applyEt, businessDeptName: r.businessDeptName,
              peopleNum: r.peopleNum, applyNum: r.listApplyNum ?? r.applyNum, applyWay: r.applyWay,
              applyTeamNum: r.applyTeamNum, teamNum: r.teamNum, teamSize: r.teamSize, itemCategory: r.itemCategory,
              booleanRegistration: r.booleanRegistration, tel: 'PRIVATE' }));
          const start = (payload.pageNo - 1) * payload.pageSize;
          return reply(rawUrl, { body: { success: true, result: { records: recs.slice(start, start + payload.pageSize), total: recs.length } } });
        }
        if (url.pathname.endsWith('/item/scParticipateItem/list')) {
          state.verifyPolls += 1;
          assert.equal(payload.pageNo, 1);
          if (verifyLag > 0) assert.ok(payload.itemName, 'fallback uses the activity title');
          const recs = [...state.enrolled].map((id) => ({
            ...state.items[id],
            booleanRegistration: 1
          }));
          return reply(rawUrl, { body: { success: true, result: { records: recs, total: recs.length } } });
        }
        if (url.pathname.endsWith('/item/scItem/queryById')) {
          const item = state.items[payload.id];
          if (!item || item.detailFails) return reply(rawUrl, { body: { success: false, message: '未找到' } });
          const settled = verifyLag > 0 ? state.verifyPolls > verifyLag : true;
          const reg = settled && state.enrolled.has(item.id) ? 1 : 0;
          return reply(rawUrl, { body: { success: true, result: { ...item, booleanRegistration: reg } } });
        }
        if (url.pathname.endsWith('/item/scItem/selectSignChirdItem')) {
          return reply(rawUrl, { body: { success: true, result: [state.items[A_ID]] } });
        }
        if (url.pathname.endsWith('/paramdesign/scMyInfo/info')) {
          return reply(rawUrl, { body: { success: true, result: { id: 'uid-999', username: 'PRIVATE_NO', phone: '13811112222' } } });
        }
        if (url.pathname.endsWith('/score/scScoreReport/getModuleScoreAndHours')) {
          assert.equal(payload.userId, 'uid-999');
          return reply(rawUrl, {
            body: {
              success: true,
              result: {
                sumScore: 6.5,
                hours: { d: 1.5, z: 2, t: 1, m: 1, l: 1 },
                score: { d: 1, z: 1.5, t: 1, m: 1, l: 1 },
                activity: { d: 1, z: 2, t: 1, m: 1, l: 1 }
              }
            }
          });
        }
        if (url.pathname.endsWith('/score/scScoreReport/userScoreHours')) {
          return reply(rawUrl, {
            body: {
              success: true,
              result: [{ itemMap: { d: [{ itemName: '德育实践', hours: 1.5 }], z: [{ itemName: '宣介会', hours: 2 }], t: [], m: [], l: [] } }]
            }
          });
        }
        if (url.pathname.endsWith('/scVolunteerService/scVolunteerService/list')) {
          return reply(rawUrl, {
            body: {
              success: true,
              result: {
                total: volunteerTotal,
                records: [{ id: 'vol1', itemName: '校园导览', signInTime: '2026-11-10 08:55', signOutTime: '2026-11-10 11:30', createTime: '2026-11-10', dataType: 1, userCode: 'PRIVATE_CODE', userName: 'PRIVATE_NAME' }]
              }
            }
          });
        }
        assert.fail(`unexpected GET ${rawUrl}`);
      },
      async post(rawUrl, options = {}) {
        const url = new URL(rawUrl);
        const bodyObj = typeof options.data === 'string' ? JSON.parse(options.data) : options.data;
        const payload = decryptEnvelope(bodyObj.requestParams, ACCESS_TOKEN);
        posts.push({ path: url.pathname, payload });
        if (url.pathname.endsWith(`/item/scItemRegistration/enter/${A_ID}`)) {
          state.verifyPolls = 0;
          if (verifyLag === 0) state.enrolled.add(A_ID);
          return reply(rawUrl, { body: { success: true, message: '报名成功,请等待系统处理' } });
        }
        if (url.pathname.endsWith(`/item/scItemRegistration/cancellRegistration/${B_ID}`)) {
          state.enrolled.delete(B_ID);
          return reply(rawUrl, { body: { success: true, message: '取消成功' } });
        }
        return reply(rawUrl, { body: { success: false, message: '未知操作' } });
      }
    }
  };

  const youth = createYouth({ withSchoolContext: async (cb) => cb(context), now: () => nowMs });
  const actions = createYouthActions({
    withSchoolContext: async (cb) => cb(context),
    now: () => nowMs,
    verifyAttempts: 3,
    verifyDelayMs: 0
  });
  return { youth, actions, state, posts };
}

function cancelPolicyHarness({ detail = {}, rows = [] } = {}) {
  const posts = [];
  let listCalls = 0;
  const state = {
    detail: {
      id: B_ID,
      itemName: '合成可取消活动',
      itemCategory: '0',
      applyStatus: 26,
      examineStatus: 10,
      signInfo: 0,
      cancelSign: '0',
      needSignInfo: '0',
      marathon: 0,
      st: '2026-12-06 19:00:00',
      et: '2026-12-06 20:30:00',
      ...detail
    },
    rows
  };
  const context = {
    request: {
      async get(rawUrl) {
        const url = new URL(rawUrl);
        if (url.hostname === 'passport.ustc.edu.cn') return redirect('https://id.ustc.edu.cn/cas/login?service=example');
        if (url.hostname === 'id.ustc.edu.cn') return redirect(`${YOUTH_SERVICE}?ticket=${encodeURIComponent(TICKET)}`);
        if (url.pathname.endsWith('/cas/client/checkSsoLogin')) {
          return reply(rawUrl, { body: { success: true, result: { token: ACCESS_TOKEN } } });
        }
        if (url.pathname.endsWith('/item/scItem/queryById')) {
          return reply(rawUrl, { body: { success: true, result: { ...state.detail } } });
        }
        if (url.pathname.endsWith('/item/scParticipateItem/list')) {
          listCalls += 1;
          return reply(rawUrl, { body: { success: true, result: { records: state.rows, total: state.rows.length } } });
        }
        assert.fail(`unexpected GET ${rawUrl}`);
      },
      async post(rawUrl, options = {}) {
        const url = new URL(rawUrl);
        const bodyObj = typeof options.data === 'string' ? JSON.parse(options.data) : options.data;
        const payload = decryptEnvelope(bodyObj.requestParams, ACCESS_TOKEN);
        posts.push({ path: url.pathname, payload });
        if (url.pathname.endsWith(`/item/scItemRegistration/cancellRegistration/${B_ID}`)) {
          state.detail.booleanRegistration = 0;
          state.rows = state.rows.filter(row => (row.id ?? row.itemId) !== B_ID);
          return reply(rawUrl, { body: { success: true, message: '取消成功' } });
        }
        return reply(rawUrl, { body: { success: false, message: '未知操作' } });
      }
    }
  };
  const youth = createYouth({ withSchoolContext: async (cb) => cb(context), now: () => NOW });
  const actions = createYouthActions({
    withSchoolContext: async (cb) => cb(context),
    now: () => NOW,
    verifyAttempts: 2,
    verifyDelayMs: 0
  });
  return { youth, actions, state, posts, listCalls: () => listCalls };
}

test('the feed reader incorporates public activities beyond the first upstream page', async () => {
  const publicRows = Array.from({ length: 123 }, (_, i) => ({ id: `event${i}`, itemName: `公开活动 ${i}` }));
  const { youth } = fullYouthHarness({ publicRows });
  const out = await youth.enrollingFeed();
  assert.deepEqual(out.items.map(row => row.id), publicRows.map(row => row.id));
});

test('quota summaries report cached counts without inventing absent values', () => {
  const capped = enrollmentFromSummary({ capacity: 130, enrolledCount: 0, remainingSlots: 130 });
  assert.deepEqual(capped, {
    state: 'cached',
    unit: 'person',
    capacity: 130,
    enrolledCount: 0,
    remainingSlots: 130,
    ratio: '0/130',
    note: '报名人数、人数上限与余量来自列表缓存，可能不是实时数据；报名时以官方校验为准。'
  });

  assert.deepEqual(readEnrollment({ applyNum: 64, peopleNum: 130 }), {
    unit: 'person', enrolledCount: 64, capacity: 130, unlimited: false, remainingSlots: 66
  });
  assert.deepEqual(readEnrollment({
    applyWay: '1', applyTeamNum: 3, teamNum: 10, applyNum: 64, peopleNum: 130
  }), {
    unit: 'team', enrolledCount: 3, capacity: 10, unlimited: false, remainingSlots: 7
  });
  assert.deepEqual(readEnrollment({ applyWay: '1', teamNum: 10 }), {
    unit: 'team', enrolledCount: null, capacity: 10, unlimited: false, remainingSlots: null
  });
  assert.deepEqual(readEnrollment({
    applyWay: null, teamNum: 10, applyTeamNum: 3, peopleNum: 0, applyNum: 0
  }), {
    unit: 'team', enrolledCount: 3, capacity: 10, unlimited: false, remainingSlots: 7
  });
  const full = enrollmentFromSummary({ capacity: 130, enrolledCount: 130 });
  assert.equal(full.remainingSlots, 0);
  assert.equal(full.full, true);
  assert.equal(full.ratio, '130/130');

  const overCapacity = enrollmentFromSummary({ capacity: 130, enrolledCount: 140, remainingSlots: 0 });
  assert.equal(overCapacity.remainingSlots, 0);
  assert.equal(overCapacity.full, true);
  assert.equal(overCapacity.ratio, '140/130');

  const team = enrollmentFromSummary({ unit: 'team', capacity: 10, enrolledCount: 3 });
  assert.equal(team.unit, 'team');
  assert.equal(team.ratio, '3/10');
  assert.equal(team.remainingSlots, 7);
  assert.equal('full' in team, false);
  assert.match(team.note, /队数.*团队名额/);

  const missingCount = enrollmentFromSummary({ capacity: 130 });
  assert.equal(missingCount.state, 'cached');
  assert.equal(missingCount.capacity, 130);
  assert.equal('enrolledCount' in missingCount, false);
  assert.equal('remainingSlots' in missingCount, false);
  assert.equal('ratio' in missingCount, false);

  const missingCapacity = enrollmentFromSummary({ enrolledCount: 12 });
  assert.equal(missingCapacity.enrolledCount, 12);
  assert.equal('capacity' in missingCapacity, false);
  assert.equal('remainingSlots' in missingCapacity, false);

  const unlimitedSummary = enrollmentFromSummary({ unlimited: true, enrolledCount: 12 });
  assert.equal(unlimitedSummary.state, 'cached');
  assert.equal(unlimitedSummary.unlimited, true);
  assert.equal(unlimitedSummary.enrolledCount, 12);
  assert.equal(unlimitedSummary.ratio, '12/不限');
  assert.equal('capacity' in unlimitedSummary, false);
  assert.equal('remainingSlots' in unlimitedSummary, false);

  const seriesSummary = enrollmentFromSummary({ isSeries: true });
  assert.equal(seriesSummary.state, 'cached');
  assert.equal(seriesSummary.series, true);
  assert.equal('enrolledCount' in seriesSummary, false);
  assert.equal('capacity' in seriesSummary, false);
});

test('enrollingFeed enriches list zeros with detail counts and keeps real list counts when detail fails', async () => {
  const { youth } = fullYouthHarness();
  const feed = await youth.enrollingFeed();
  assert.equal(feed.state, 'ok');

  const zero = feed.items.find((item) => item.id === 'zero_list_item');
  assert.equal(zero.enrolledCount, 64);
  assert.equal(zero.capacity, 130);
  assert.equal(zero.remainingSlots, 66);
  assert.equal(zero.enrollmentRatio, '64/130');
  assert.equal(zero.verifiedAt, Date.parse('2026-12-03T10:00:00+08:00'));

  const missing = feed.items.find((item) => item.id === 'detail_missing');
  assert.equal(missing.enrolledCount, 0);
  assert.equal(missing.capacity, 80);
  assert.equal(missing.remainingSlots, 80);
  assert.equal(missing.enrollmentRatio, '0/80');
  assert.equal('countUnverified' in missing, false);

  const team = feed.items.find((item) => item.id === 'team_item');
  assert.equal(team.unit, 'team');
  assert.equal(team.enrolledCount, 3);
  assert.equal(team.capacity, 10);
  assert.equal(team.remainingSlots, 7);
  assert.equal(team.enrollmentRatio, '3/10');

  const series = feed.items.find((item) => item.id === 'series_parent');
  assert.equal(series.isSeries, true);
  assert.equal(series.enrolledCount, null);
  assert.equal(series.enrollmentRatio, null);
  assert.equal('verifiedAt' in series, false);
});

test('the feed exposes cached youth counts and preserves the last successful snapshot on failure', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-ustc-youth-feed-'));
  let now = NOW;
  let live = {
    state: 'ok',
    items: [
      { id: 'zero', title: '零报名活动', capacity: 130, unlimited: false, isSeries: false,
        enrolledCount: 0, remainingSlots: 130, enrollmentRatio: '0/130', verifiedAt: NOW,
        holdStart: '2026-12-06 15:00:00', holdEnd: '2026-12-06 16:30:00' },
      { id: 'missing', title: '缺少报名人数', capacity: 80, unlimited: false, isSeries: false,
        enrolledCount: null, remainingSlots: null, enrollmentRatio: null,
        holdStart: '2026-12-06 15:00:00', holdEnd: '2026-12-06 16:30:00' }
    ]
  };
  const account = createAccountData({
    dir,
    school: { ownsCachedData: () => true, status: () => ({ state: 'connected' }) },
    youth: { enrollingFeed: async () => live },
    now: () => now,
    createExams: () => ({ snapshot: async () => ({}) })
  });
  t.after(() => {
    account.close();
    rmSync(dir, { recursive: true, force: true });
  });

  await account.refreshFeed(true);
  const first = account.feed();
  const zero = first.extraItems.find((item) => item.id === 'youth-enrolling:zero');
  assert.equal(zero.enrollment.state, 'cached');
  assert.deepEqual(
    [zero.enrollment.enrolledCount, zero.enrollment.capacity, zero.enrollment.remainingSlots, zero.enrollment.ratio],
    [0, 130, 130, '0/130']
  );
  assert.equal(first.extraItems.find((item) => item.id === 'youth-enrolling:missing').enrollment.enrolledCount, undefined);
  assert.equal(first.extraItems.find((item) => item.id === 'youth-enrolling:missing').enrollment.remainingSlots, undefined);
  assert.equal(first.extraSources[0].fetchedAt, NOW);

  now += 60_000;
  live = { state: 'failure', items: [] };
  await account.refreshFeed(true);
  const stale = account.feed();
  assert.equal(stale.extraSources[0].fetchedAt, NOW);
  assert.deepEqual(stale.extraItems.map((item) => item.id), first.extraItems.map((item) => item.id));
});

test('a failed per-activity count refresh keeps the last verified number and time', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-ustc-youth-item-carry-'));
  let now = NOW;
  let live = {
    state: 'ok',
    items: [{
      id: 'carry', title: '计数延续活动', unit: 'person', capacity: 130, unlimited: false, isSeries: false,
      enrolledCount: 64, remainingSlots: 66, enrollmentRatio: '64/130', verifiedAt: NOW,
      holdStart: '2026-12-06 15:00:00', holdEnd: '2026-12-06 16:30:00'
    }]
  };
  const account = createAccountData({
    dir,
    school: { ownsCachedData: () => true, status: () => ({ state: 'connected' }) },
    youth: { enrollingFeed: async () => live },
    now: () => now,
    createExams: () => ({ snapshot: async () => ({}) })
  });
  t.after(() => {
    account.close();
    rmSync(dir, { recursive: true, force: true });
  });

  await account.refreshFeed(true);
  const first = account.feed().extraItems[0];
  assert.equal(first.enrollment.enrolledCount, 64);
  assert.equal(first.enrollment.verifiedAt, NOW);

  now += 60_000;
  live = {
    state: 'ok',
    items: [{
      id: 'carry', title: '计数延续活动', unit: 'person', capacity: 130, unlimited: false, isSeries: false,
      enrolledCount: null, remainingSlots: null, enrollmentRatio: null, countUnverified: true,
      holdStart: '2026-12-06 15:00:00', holdEnd: '2026-12-06 16:30:00'
    }]
  };
  await account.refreshFeed(true);
  const carried = account.feed();
  const item = carried.extraItems[0];
  assert.equal(item.enrollment.enrolledCount, 64);
  assert.equal(item.enrollment.remainingSlots, 66);
  assert.equal(item.enrollment.verifiedAt, NOW);
  assert.equal(item.enrollment.carried, true);
  assert.match(item.enrollment.note, /沿用上次成功读取/);
  assert.equal(carried.extraSources[0].fetchedAt, now);
});

test('an unverified old zero is not carried forward as a count', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-ustc-youth-item-zero-'));
  let now = NOW;
  let live = {
    state: 'ok',
    items: [{
      id: 'bad-zero', title: '旧占位零活动', unit: 'person', capacity: 50, unlimited: false, isSeries: false,
      enrolledCount: 0, remainingSlots: 50, enrollmentRatio: '0/50',
      holdStart: '2026-12-06 15:00:00', holdEnd: '2026-12-06 16:30:00'
    }]
  };
  const account = createAccountData({
    dir,
    school: { ownsCachedData: () => true, status: () => ({ state: 'connected' }) },
    youth: { enrollingFeed: async () => live },
    now: () => now,
    createExams: () => ({ snapshot: async () => ({}) })
  });
  t.after(() => {
    account.close();
    rmSync(dir, { recursive: true, force: true });
  });

  await account.refreshFeed(true);
  now += 60_000;
  live = {
    state: 'ok',
    items: [{
      id: 'bad-zero', title: '旧占位零活动', unit: 'person', capacity: 50, unlimited: false, isSeries: false,
      enrolledCount: null, remainingSlots: null, enrollmentRatio: null, countUnverified: true,
      holdStart: '2026-12-06 15:00:00', holdEnd: '2026-12-06 16:30:00'
    }]
  };
  await account.refreshFeed(true);
  const enrollment = account.feed().extraItems[0].enrollment;
  assert.equal('enrolledCount' in enrollment, false);
  assert.equal('remainingSlots' in enrollment, false);
  assert.equal(enrollment.capacity, 50);
});

test('an old cached youth feed gains safe cached counts without changing its items', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-ustc-youth-legacy-'));
  const file = join(dir, 'school-cache.json');
  const cache = createSnapshotCache(file, { now: () => NOW });
  await cache.refresh('enrolling', () => ({
    extraItems: [
      { id: 'youth-enrolling:legacy', source: 'youth-enrolling', title: '旧缓存活动',
        enrollmentRatio: '50/130', remainingSlots: 80 },
      { id: 'youth-enrolling:legacy-unlimited', source: 'youth-enrolling', title: '旧缓存不限',
        enrollmentRatio: '12/不限', remainingSlots: null },
      { id: 'youth-enrolling:legacy-missing', source: 'youth-enrolling', title: '旧缓存无人数' },
      { id: 'youth-enrolling:legacy-zero', source: 'youth-enrolling', title: '旧缓存占位零',
        enrollmentRatio: '0/130', remainingSlots: 130 }
    ],
    extraSources: [{ id: 'youth-enrolling', label: '青春科大 · 报名中二课', fetchedAt: NOW, error: null }]
  }));
  const account = createAccountData({
    dir,
    school: { ownsCachedData: () => true, status: () => ({ state: 'connected' }) },
    youth: { enrollingFeed: async () => ({ state: 'empty', items: [] }) },
    now: () => NOW,
    createExams: () => ({ snapshot: async () => ({}) })
  });
  t.after(() => {
    account.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const items = account.feed().extraItems;
  const legacy = items.find((item) => item.id === 'youth-enrolling:legacy');
  assert.deepEqual(
    [legacy.enrollment.enrolledCount, legacy.enrollment.capacity, legacy.enrollment.remainingSlots,
      legacy.enrollment.ratio],
    [50, 130, 80, '50/130']
  );
  const unlimited = items.find((item) => item.id === 'youth-enrolling:legacy-unlimited');
  assert.equal(unlimited.enrollment.unlimited, true);
  assert.equal(unlimited.enrollment.enrolledCount, 12);
  assert.equal(unlimited.enrollment.ratio, '12/不限');
  assert.equal('enrollment' in items.find((item) => item.id === 'youth-enrolling:legacy-missing'), false);
  const legacyZero = items.find((item) => item.id === 'youth-enrolling:legacy-zero');
  assert.equal(legacyZero.enrollment.capacity, 130);
  assert.equal(legacyZero.enrollment.enrolledCount, 0);
  assert.equal(legacyZero.enrollment.remainingSlots, 130);
  assert.equal(legacyZero.enrollment.ratio, '0/130');
});


test('youth enrolled rows expose cancel rules/deadlines and detail extracts media without erasing zero counts', async () => {
  const { youth, state } = fullYouthHarness();
  state.items[A_ID].cancelEt = '2026-12-05 12:00:00';
  state.enrolled.add(A_ID);
  const listed = await youth.listActivities({ mode: 'enrolled' });
  const allowed = listed.items.find((item) => item.id === A_ID);
  assert.equal(allowed.cancelSign, '1');
  assert.equal(allowed.activityAllowsCancel, true);
  assert.equal(allowed.userCanCancel, true);
  assert.equal(allowed.cancelAllowed, true);
  assert.equal(allowed.cancelDeadline, '2026-12-05 12:00:00');
  assert.equal(allowed.cancelDeadlineEpoch, Date.parse('2026-12-05T12:00:00+08:00'));
  assert.equal(allowed.countsSource, 'list');
  const blocked = listed.items.find((item) => item.id === 'no_cancel');
  assert.equal(blocked.activityAllowsCancel, false);
  assert.equal(blocked.cancelAllowed, false);
  assert.match(blocked.cancelRuleNote, /不可取消报名/);

  state.items[A_ID].pic = '/login/group1/M00/AB/CD/poster.png';
  state.items[A_ID].conceive = '<p>活动说明</p><img src="/login/group1/M00/AB/CD/poster.png">'
    + '<img src="/uploads/2026/a.png"><img src="https://evil.example/a.png">'
    + '<a href="https://young.ustc.edu.cn/files/notice.pdf">通知 PDF</a>'
    + '<a href="https://example.org/join?x=1">报名入口</a>'
    + '<a href="javascript:alert(1)">bad</a>';
  const detail = await youth.getActivityDetail({ itemId: A_ID });
  assert.equal(detail.activityAllowsCancel, true);
  assert.equal(detail.userCanCancel, true);
  assert.equal(detail.cancelAllowed, true);
  assert.equal(detail.cancelDeadline, '2026-12-05 12:00:00');
  assert.equal(detail.imageUrl, 'https://young.ustc.edu.cn/login/group1/M00/AB/CD/poster.png');
  assert.deepEqual(detail.images, [
    'https://young.ustc.edu.cn/login/group1/M00/AB/CD/poster.png',
    'https://young.ustc.edu.cn/uploads/2026/a.png'
  ]);
  assert.deepEqual(detail.attachments, [
    { label: '通知 PDF', url: 'https://young.ustc.edu.cn/files/notice.pdf' },
    { label: '报名入口', url: 'https://example.org/join?x=1' }
  ]);

  state.items[A_ID].applyNum = 0;
  state.items[A_ID].peopleNum = 30;
  const zeroDetail = await youth.getActivityDetail({ itemId: A_ID });
  assert.equal(zeroDetail.enrolledCount, 0);
  assert.equal(zeroDetail.remainingSlots, 30);
  assert.equal(zeroDetail.enrollmentRatio, '0/30');
  assert.equal(zeroDetail.countsSource, 'detail');

  const NOW_2026 = Date.parse('2026-12-03T10:00:00+08:00');
  const expired = deriveCancelPolicy({ signInfo: 0, cancelEt: '2026-12-02 12:00:00' }, { now: NOW_2026 });
  assert.equal(expired.cancelAllowed, false);
  assert.match(expired.cancelRuleNote, /已过取消截止时间/);
  const rowBlocked = deriveCancelPolicy(
    { signInfo: 0, cancelSign: '1', cancelEt: '2026-12-05 12:00:00' },
    { enrolledRow: { cancelSign: '0', cancelEt: '2026-12-05 12:00:00' }, enrolledRowSource: 'enrolled-list', now: NOW_2026 }
  );
  assert.equal(rowBlocked.cancelAllowed, false);
  assert.match(rowBlocked.cancelRuleNote, /当前不可取消报名.*截止/);
});

function endedList(handler) {
  const auth = connectedHandler();
  const { context, calls } = contextWith(call => new URL(call.url).pathname.endsWith('/mobile/item/endList') ? handler(call) : auth(call));
  return { youth: createYouth({ now: () => NOW, withSchoolContext: fn => fn(context) }), calls };
}

test('ended lists preserve keyword and page size independently, including a 50-row result', async () => {
  for (const keyword of ['', '千问']) for (const pageSize of [20, 50]) {
    const { youth, calls } = endedList(call => reply(call.url, { body: { success: true, result: {
      total: 3250, records: Array.from({ length: pageSize }, (_, i) => ({ id: `act_${i}`, itemName: `千问讲座 ${i}`, needSignInfo: true }))
    } } }));
    const result = await youth.listActivities({ mode: 'ended', keyword, pageSize });
    assert.equal(result.state, 'ok');
    assert.equal(result.total, 3250);
    assert.equal(result.items.at(-1).title, `千问讲座 ${pageSize-1}`);
    assert.equal(result.items[0].needSignInfo, true);
    const { payload } = envelopeOf(calls.at(-1));
    assert.equal(payload.pageSize, pageSize);
    assert.equal(payload.itemName, keyword || undefined);
  }
});

test('youth list errors are specific and sanitized, including cold authentication', async () => {
  const cases = [
    [() => { throw new DOMException('PRIVATE', 'TimeoutError'); }, 'timeout', 'timeout'],
    [() => { throw new Error('PRIVATE'); }, 'network', 'network'],
    [() => reply('', { status: 503 }), 'http_5xx', 'upstream'],
    [() => reply('', { status: 422 }), 'http_4xx', 'upstream'],
    [() => reply('', { body: '{PRIVATE' }), 'parse', 'parse'],
    [() => reply('', { body: { success: true, result: { records: 'PRIVATE' } } }), 'parse', 'parse'],
    [() => reply('', { body: { success: false, message: 'PRIVATE' } }), 'rejected', 'upstream'],
    [() => reply('', { status: 401 }), null, null]
  ];
  for (const [handler, reason, category] of cases) {
    const { youth } = endedList(handler);
    const result = await youth.listActivities({ mode: 'ended', keyword: '千问', pageSize: 50 });
    assert.equal(result.state, reason ? 'failure' : 'not_connected');
    assert.equal(result.reason ?? null, reason);
    assert.equal(result.fault?.category ?? null, category);
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE|千问|https:|synthetic-access-token/);
  }
  const { context } = contextWith(() => reply('', { status: 502 }));
  const response = await createYouth({ withSchoolContext: fn => fn(context) }).listActivities({ mode: 'ended' });
  assert.match(response.message, /5xx/);
  assert.equal(response.fault.category, 'upstream');
});

test('youth lists activities, fetches detail with check-in/cancel info, and reads credits without leaking private IDs', async () => {
  const { youth } = fullYouthHarness();
  const list = await youth.listActivities({ mode: 'enrolling', keyword: '宣介' });
  assert.equal(list.state, 'ok');
  assert.match(list.note, /enrolledCount \/ remainingSlots.*上游缓存.*实时校验/);
  assert.equal(list.items.length, 1);
  assert.equal(list.items[0].id, A_ID);
  assert.equal(list.items[0].enrollmentRatio, '50/130');
  assert.equal(list.items[0].remainingSlots, 80);
  assert.equal(list.items[0].unlimited, false);
  assert.match(list.items[0].holdTimeNote, /查看详情/);
  assert.doesNotMatch(JSON.stringify(list), /PRIVATE/);

  assert.equal(formatEnrollmentRatio(12, 0), '12/不限');
  assert.equal(formatEnrollmentRatio(null, 100), null);

  const allEnrolling = await youth.listActivities({ mode: 'enrolling' });
  const unlimited = allEnrolling.items.find((x) => x.id === 'unlimited_item');
  assert.ok(unlimited);
  assert.equal(unlimited.capacity, null);
  assert.equal(unlimited.unlimited, true);
  assert.equal(unlimited.enrollmentRatio, '12/不限');
  assert.equal(unlimited.remainingSlots, null);

  const zeroList = allEnrolling.items.find((x) => x.id === 'zero_list_item');
  assert.equal(zeroList.enrolledCount, 0, 'an explicit list zero is kept');
  assert.equal(zeroList.remainingSlots, 130);
  assert.equal(zeroList.enrollmentRatio, '0/130');
  assert.equal(zeroList.capacity, 130);
  assert.equal(zeroList.countsSource, 'list');

  const team = allEnrolling.items.find((x) => x.id === 'team_item');
  assert.equal(team.unit, 'team');
  assert.equal(team.enrolledCount, 3);
  assert.equal(team.capacity, 10);
  assert.equal(team.remainingSlots, 7);
  assert.equal(team.enrollmentRatio, '3/10');

  const seriesList = allEnrolling.items.find((x) => x.id === 'series_parent');
  assert.equal(seriesList.isSeries, true);
  assert.equal(seriesList.enrolledCount, null);
  assert.equal(seriesList.enrollmentRatio, null);

  const detail = await youth.getActivityDetail({ itemId: A_ID });
  assert.equal(detail.state, 'ok');
  assert.equal(detail.holdStart, '2026-12-06 15:00:00');
  assert.equal(detail.enrollmentRatio, '50/130');
  assert.equal(detail.remainingSlots, 80);
  assert.equal(detail.activityAllowsCancel, true);
  assert.equal(detail.userCanCancel, false);
  assert.equal(detail.cancelAllowed, false);
  assert.match(detail.cancelRuleNote, /活动规则允许取消/);
  assert.equal(detail.signInRequired, true);
  assert.equal(detail.signOutRequired, false);
  assert.match(detail.checkInNote, /签到/);
  assert.equal(detail.summary, `宣介会详情 “现场”\n需要签到 签退\n${'活动说明'.repeat(160)}末尾`);
  assert.equal(detail.imageUrl, 'https://young.ustc.edu.cn/login/group1/M00/AB/CD/synthetic-poster.jpg');
  assert.equal((await youth.getActivityDetail({ itemId: 'unlimited_item' })).imageUrl, null);
  assert.equal(detail.activityForm, '现场参与');
  assert.equal(detail.activityLevel, '校级');
  assert.equal(detail.tags, '报告讲座');
  assert.equal(detail.sponsor, '教务处');
  assert.equal(detail.coOrganizer, '数学科学学院');
  assert.equal(detail.registrationAudience, '全校师生');
  assert.doesNotMatch(JSON.stringify(detail), /13800000000/);

  const teamDetail = await youth.getActivityDetail({ itemId: 'team_item' });
  assert.equal(teamDetail.unit, 'team');
  assert.equal(teamDetail.enrollmentRatio, '3/10');
  assert.equal(teamDetail.remainingSlots, 7);

  const series = await youth.getActivityDetail({ itemId: 'series_parent' });
  assert.equal(series.isSeries, true);
  assert.equal(series.enrollmentRatio, null);
  assert.equal(series.children.length, 1);

  assert.equal(deriveCancelPolicy({ signInfo: 0, cancelSign: '0', examineStatus: 10 }).cancelAllowed, true);
  assert.equal(deriveCancelPolicy({ signInfo: 1, examineStatus: 10 }).cancelAllowed, false);
  assert.equal(deriveCancelPolicy({ signInfo: 0, examineStatus: 10 }, { enrolledRow: { cancelSign: '0' } }).cancelAllowed, false);
  assert.equal(deriveCancelPolicy({ signInfo: 0, examineStatus: 10 }, {
    enrolledRow: { cancelSign: '0' },
    enrolledRowSource: 'detail'
  }).cancelAllowed, true);

  const credits = await youth.readCredits();
  assert.equal(credits.state, 'ok');
  assert.equal(credits.sumScore, 6.5);
  assert.equal(credits.averageRatingOutOf5, 6.5);
  assert.equal(credits.totalHours, 6.5);
  assert.match(credits.ratingNote, /满分 5 分/);
  assert.equal(credits.moduleActivities['智'], 2);
  assert.equal(credits.moduleHours['智'], 2);
  assert.equal(credits.creditItems.length, 2);
  assert.equal(credits.attendanceRecords[0].conversionStatus, '已转化');
  assert.doesNotMatch(JSON.stringify(credits), /PRIVATE_|13811112222|uid-999/);
});

test('youth enroll & cancel enforce fail-closed checks, in-chat approval, single POST, and readback verification', async () => {
  const { actions, posts, state } = fullYouthHarness();

  assert.equal((await actions.prepareEnroll({ itemId: 'extra_form' })).state, 'requires_portal_form');
  assert.equal((await actions.prepareEnroll({ itemId: 'full_item' })).state, 'full');
  assert.equal((await actions.prepareEnroll({ itemId: B_ID })).state, 'already_enrolled');
  assert.equal((await actions.prepareEnroll({ itemId: 'series_parent' })).state, 'series_parent');
  assert.equal((await actions.prepareEnroll({ itemId: 'team_full' })).state, 'full');

  const teamPlan = await actions.prepareEnroll({ itemId: 'team_item' });
  assert.equal(teamPlan.state, 'ready');
  assert.equal(teamPlan.plan.unit, 'team');
  assert.equal(teamPlan.plan.enrollmentRatio, '3/10');
  const teamCancelled = await actions.confirm({ planId: teamPlan.planId }, async (op, detail) => {
    assert.equal(op, 'youth_enroll');
    assert.match(detail, /报名队数：3\/10/);
    return 'cancelled';
  });
  assert.equal(teamCancelled.state, 'cancelled');
  assert.equal((await actions.prepareCancel({ itemId: 'no_cancel' })).state, 'not_cancellable');
  assert.equal((await actions.prepareCancel({ itemId: A_ID })).state, 'not_enrolled');

  const enrollPlan = await actions.prepareEnroll({ itemId: A_ID });
  assert.equal(enrollPlan.state, 'ready');
  assert.equal(enrollPlan.plan.enrollmentRatio, '50/130');
  assert.equal(enrollPlan.requestSent, false);

  const cancelled = await actions.confirm({ planId: enrollPlan.planId }, async () => 'cancelled');
  assert.equal(cancelled.state, 'cancelled');
  assert.equal(posts.length, 0);

  const enrolled = await actions.confirm({ planId: enrollPlan.planId }, async (op, detail) => {
    assert.equal(op, 'youth_enroll');
    assert.match(detail, /大学生研究计划宣介会/);
    assert.match(detail, /报名人数：50\/130/);
    return 'approved';
  });
  assert.equal(enrolled.state, 'verified');
  assert.equal(enrolled.requestSent, true);
  assert.equal(posts.length, 1);

  // Repeat confirm on verified plan does not re-POST
  const repeat = await actions.confirm({ planId: enrollPlan.planId }, async () => assert.fail('must not re-prompt'));
  assert.equal(repeat.state, 'verified');
  assert.equal(posts.length, 1);

  const cancelPlan = await actions.prepareCancel({ itemId: B_ID });
  assert.equal(cancelPlan.state, 'ready');
  const uncancelled = await actions.confirm({ planId: cancelPlan.planId }, async (op) => {
    assert.equal(op, 'youth_cancel');
    return 'approved';
  });
  assert.equal(uncancelled.state, 'verified');
  assert.equal(posts.length, 2);
  assert.equal(state.verifyPolls, 2, 'cancel prepare and final preflight read the authoritative enrolled row');
});

test('cancel policy reads the enrolled-list row and aligns detail, prepare, and final preflight', async () => {
  const allowedRow = { id: B_ID, itemName: '合成可取消活动', cancelSign: '1', booleanRegistration: 1 };

  const detailZero = cancelPolicyHarness({
    detail: { booleanRegistration: 1, cancelSign: '0' },
    rows: [{ ...allowedRow }]
  });
  assert.equal((await detailZero.youth.getActivityDetail({ itemId: B_ID })).cancelAllowed, true);
  const allowedPlan = await detailZero.actions.prepareCancel({ itemId: B_ID });
  assert.equal(allowedPlan.state, 'ready');
  let approvals = 0;
  const allowed = await detailZero.actions.confirm({ planId: allowedPlan.planId }, async (op, details) => {
    approvals += 1;
    assert.equal(op, 'youth_cancel');
    assert.match(details, /合成可取消活动/);
    return 'approved';
  });
  assert.equal(allowed.state, 'verified');
  assert.equal(approvals, 1, 'the owner confirms once');
  assert.equal(detailZero.posts.length, 1);

  const nullStatus = cancelPolicyHarness({
    detail: { booleanRegistration: null, cancelSign: '1' },
    rows: [{ ...allowedRow, cancelSign: '0', booleanRegistration: null }]
  });
  assert.equal((await nullStatus.youth.getActivityDetail({ itemId: B_ID })).cancelAllowed, false);
  const nullPlan = await nullStatus.actions.prepareCancel({ itemId: B_ID });
  assert.equal(nullPlan.state, 'not_cancellable');
  assert.match(nullPlan.message, /当前不可取消/);
  assert.equal(nullStatus.posts.length, 0);

  const ownBlocked = cancelPolicyHarness({
    detail: { booleanRegistration: 1, cancelSign: '1' },
    rows: [{ ...allowedRow, cancelSign: '0' }]
  });
  assert.equal((await ownBlocked.youth.getActivityDetail({ itemId: B_ID })).cancelAllowed, false);
  assert.equal((await ownBlocked.actions.prepareCancel({ itemId: B_ID })).state, 'not_cancellable');

  const changed = cancelPolicyHarness({
    detail: { booleanRegistration: 1, cancelSign: '0' },
    rows: [{ ...allowedRow }]
  });
  const changedPlan = await changed.actions.prepareCancel({ itemId: B_ID });
  assert.equal(changedPlan.state, 'ready');
  changed.state.rows[0].cancelSign = '0';
  let confirmations = 0;
  const blockedAtConfirm = await changed.actions.confirm({ planId: changedPlan.planId }, async () => {
    confirmations += 1;
    return 'approved';
  });
  assert.equal(blockedAtConfirm.state, 'state_changed');
  assert.equal(blockedAtConfirm.reason, 'not_cancellable');
  assert.equal(blockedAtConfirm.requestSent, false);
  assert.equal(confirmations, 1);
  assert.equal(changed.posts.length, 0);

  for (const block of [{ signInfo: 1, message: /设置为不可取消报名/ }, { examineStatus: -3, message: /已终止/ }]) {
    const { message, ...fields } = block;
    const explicit = cancelPolicyHarness({
      detail: { booleanRegistration: 1, cancelSign: '1', ...fields },
      rows: [{ ...allowedRow }]
    });
    const explicitDetail = await explicit.youth.getActivityDetail({ itemId: B_ID });
    assert.equal(explicitDetail.cancelAllowed, false);
    assert.match(explicitDetail.cancelRuleNote, message);
    const explicitPlan = await explicit.actions.prepareCancel({ itemId: B_ID });
    assert.equal(explicitPlan.state, 'not_cancellable');
    assert.match(explicitPlan.message, message);
    assert.equal(explicit.listCalls(), 0);
  }
});

test('youth async queue leaves state reported without re-POSTing and recovers via read-only status()', async () => {
  const { actions, state, posts } = fullYouthHarness({ verifyLag: 10 });
  const plan = await actions.prepareEnroll({ itemId: A_ID });
  const pending = await actions.confirm({ planId: plan.planId }, async () => 'approved');
  assert.equal(pending.state, 'reported');
  assert.equal(pending.accepted, true);
  assert.equal(pending.requestSent, true);
  assert.equal(state.verifyPolls, 2, 'verification issues at most two first-page checks');
  assert.equal(posts.length, 1);

  state.enrolled.add(A_ID);
  state.verifyPolls = 99;
  const settled = await actions.status({ planId: plan.planId });
  assert.equal(settled.state, 'verified');
  assert.equal(posts.length, 1, 'status recovery must be strictly read-only');
});

test('readCredits ignores all-school volunteer dump totals above 1000', async () => {
  const { youth } = fullYouthHarness({ volunteerTotal: 123705 });
  const credits = await youth.readCredits();
  assert.equal(credits.state, 'ok');
  assert.equal(credits.attendanceState, 'unavailable');
  assert.equal(credits.attendanceTotal, 0);
  assert.deepEqual(credits.attendanceRecords, []);
  assert.match(credits.attendanceNote, /全站/);
});

test('the same view-only chat can read and then approve a specific youth action, but only explicit acceptance submits', async () => {
  const { actions, youth, posts } = fullYouthHarness();
  const agent = { session: { header: {} } };
  let decision = '不提交';
  const approve = conversationApproval({ get(key) {
    if (key === 'sandboxPolicy') return { resolve: () => ({ mode: 'read-only' }) };
    if (key === 'userQuestions') return { async ask({ agent: requestingAgent, questions: [question] }) {
      assert.equal(requestingAgent, agent);
      if (question.id === 'youth_enroll') assert.match(question.detail, /大学生研究计划宣介会/);
      else assert.equal(question.id, 'youth_cancel');
      assert.equal(question.intent.kind, 'approval');
      return { answers: [{ id: question.id, selected: [decision] }] };
    } };
  } }, { agent });

  assert.equal((await youth.getActivityDetail({ itemId: A_ID })).state, 'ok');
  const signal = new AbortController().signal;
  const draft = await actions.prepareEnroll({ itemId: A_ID });
  assert.equal((await actions.confirm({ planId: draft.planId }, approve, signal)).state, 'cancelled');
  assert.equal(posts.length, 0);
  decision = '确认提交';
  assert.equal((await actions.confirm({ planId: draft.planId }, approve, signal)).state, 'verified');
  const cancel = await actions.prepareCancel({ itemId: B_ID });
  assert.equal((await actions.confirm({ planId: cancel.planId }, approve, signal)).state, 'verified');
  assert.equal(posts.length, 2);
});

test('desktop youth plans are channel-bound, digest-gated, and deduplicate while unsettled', async () => {
  const { actions, posts, state } = fullYouthHarness({ verifyLag: 10 });

  const [plan, simultaneous] = await Promise.all([
    actions.prepareEnroll({ itemId: A_ID, channel: 'desktop' }),
    actions.prepareEnroll({ itemId: A_ID, channel: 'desktop' })
  ]);
  assert.equal(simultaneous.planId, plan.planId);
  assert.equal(plan.state, 'ready');
  assert.equal(plan.channel, 'desktop');
  assert.match(plan.digest, /^[0-9a-f]{64}$/);

  // A conversation draft of the same action is a separate plan and neither
  // channel can confirm the other's plan.
  const chatPlan = await actions.prepareEnroll({ itemId: A_ID });
  assert.equal(chatPlan.channel, 'chat');
  assert.notEqual(chatPlan.planId, plan.planId);
  assert.equal((await actions.confirm({ planId: plan.planId, digest: plan.digest })).state, 'channel_mismatch');
  assert.equal((await actions.confirm({ planId: chatPlan.planId, digest: plan.digest, channel: 'desktop' })).state, 'channel_mismatch');
  assert.equal((await actions.prepareEnroll({ itemId: A_ID, channel: 'sms' })).state, 'invalid');

  // Without the digest of the rendered plan the desktop route cannot submit.
  const wrongDigest = await actions.confirm({ planId: plan.planId, channel: 'desktop' });
  assert.equal(wrongDigest.state, 'authorization_required');
  assert.equal(wrongDigest.requestSent, false);
  assert.equal(posts.length, 0);

  // Re-preparing while the first plan is still unsettled returns that plan.
  const again = await actions.prepareEnroll({ itemId: A_ID, channel: 'desktop' });
  assert.equal(again.planId, plan.planId);
  assert.equal(posts.length, 0);

  const pending = await actions.confirm({ planId: plan.planId, digest: plan.digest, channel: 'desktop' });
  assert.equal(pending.state, 'reported');
  assert.equal(pending.accepted, true);
  assert.equal(pending.requestSent, true);
  assert.equal(posts.length, 1);

  // A reported plan stays resumable by planId and never re-POSTs.
  const afterUncertain = await actions.prepareEnroll({ itemId: A_ID, channel: 'desktop' });
  assert.equal(afterUncertain.planId, plan.planId);
  assert.equal(afterUncertain.state, 'reported');
  let asked = false;
  const blocked = await actions.confirm({ planId: chatPlan.planId }, async () => { asked = true; return 'approved'; });
  assert.equal(blocked.state, 'state_changed');
  assert.equal(asked, false);
  assert.equal((await actions.confirm({ planId: plan.planId, digest: plan.digest, channel: 'desktop' })).state, 'reported');
  assert.equal(posts.length, 1);

  state.enrolled.add(A_ID);
  state.verifyPolls = 99;
  const settled = await actions.status({ planId: plan.planId });
  assert.equal(settled.state, 'verified');
  assert.equal(settled.channel, 'desktop');
  assert.equal(posts.length, 1);
});

test('official submission form becomes one deadline across weeks; attendance remains timed regardless of duration', async () => {
  const work = {id:A_ID,itemName:'冬日征集',form:'1',workStatus:'0',st:'2026-12-15 12:00:00',et:'2026-12-28 23:59:00',attaEndTime:'2026-12-22 17:00:00'};
  const records=[work,{...work,id:B_ID,form:0,itemName:'现场实践'},
    {...work,id:'submitted',workStatus:1}, {...work,id:'ended',form:1,attaEndTime:null},
    {...work,id:'cancel',examineStatus:-3}];
  const {context}=contextWith(connectedHandler({records}));
  const {entries}=await readEnrolled({context,now:()=>NOW});
  const task=entries.find(x=>x.id===`youth_${A_ID}`);
  assert.equal(task.kind,'task');assert.equal(task.deadlineLabel,'作品截止');assert.equal(task.end,undefined);
  assert.equal(task.start,Date.parse('2026-12-22T17:00:00+08:00'));
  const live=entries.find(x=>x.id===`youth_${B_ID}`);
  assert.equal(live.kind,'event');assert.equal(live.end,Date.parse('2026-12-28T23:59:00+08:00'));
  assert.equal(entries.find(x=>x.id==='youth_ended').deadlineLabel,'活动结束');
  assert.equal(entries.length,4);
  const {layoutWeek}=await import('../src/week-layout.mjs');
  const due=(await readEnrolled({context,now:()=>NOW,from:'2026-12-21',through:'2026-12-27'})).entries;
  assert.equal(due.length,2);
  const previous=layoutWeek(Date.parse('2026-12-14'),due);
  assert.equal(previous.days.flatMap(day=>day.timed).length,0);
  const current=layoutWeek(Date.parse('2026-12-21'),due);
  assert.deepEqual(current.days.flatMap(day=>day.timed).map(block=>[block.item.id,block.point]),[[task.id,1020]]);
});

test('signup Ask keeps form answers private, verifies the schema, and posts only after explicit approval', async () => {
  for (const mode of ['submit','decline','skip','invalid','changed','aborted','unsupported','marathon','imageOnly']) {
    const detail = {id:A_ID,itemName:'合成活动',applyStatus:26,needSignInfo:'1',marathon:mode==='marathon',booleanRegistration:0};
    const posts = [], questions = [];
    const controller = new AbortController();
    let reads = 0;
    const image = 'group1/M00/AB/CD/guide.png';
    const auth = connectedHandler({details:{[A_ID]:detail}});
    const { context } = contextWith(call => {
      if (!call.url.includes('/getOptions?')) return auth(call);
      assert.equal(envelopeOf(call).payload.itemId,A_ID);
      reads++;
      const fields = [{value:'picUrls',text:image}];
      if(mode!=='imageOnly') fields.push({value:mode==='unsupported'?'unknown':'phone',text:'手机',text_value:'prefill-secret'},
        {value:'remarks',text:mode==='changed' && reads>1?'新问题':'偏好'});
      return reply(call.url,{body:{success:true,result:fields}});
    });
    context.request.post = async (url, options) => {
      assert.equal(new URL(url).pathname.endsWith(`/enter/${A_ID}`),true);
      posts.push(decryptEnvelope(options.data.requestParams,ACCESS_TOKEN));
      detail.booleanRegistration=1;
      return reply(url,{body:{success:true,message:'private reply'}});
    };
    const actions=createYouthActions({withSchoolContext:fn=>fn(context),now:()=>NOW});
    const draft=await actions.prepareEnroll({itemId:A_ID});
    if (['unsupported','marathon'].includes(mode)) {
      assert.equal(draft.state,'requires_portal_form');assert.equal(posts.length,0);continue;
    }
    assert.equal(draft.state,'ready');
    assert.deepEqual(draft.instructionImages,['https://young.ustc.edu.cn/login/'+image]);
    assert.doesNotMatch(JSON.stringify(draft),/prefill-secret/);
    const approve=conversationApproval({get(key){if(key==='userQuestions')return {ask:async ({questions:batch})=>{
      questions.push(batch);
      if(batch[0].intent) return {answers:[{id:'youth_enroll',selected:[mode==='decline'?'不提交':'确认提交']}]};
      if(mode==='aborted')controller.abort();
      return {answers:batch.map(({id},i)=>({id,selected:[],custom:i?mode==='skip'?'':'synthetic-choice':mode==='invalid'?'bad':'13900000000'}))};
    }}}},{agent:{session:{header:{}}}});
    const outcome=await actions.confirm({planId:draft.planId},approve,controller.signal);
    assert.doesNotMatch(JSON.stringify(outcome),/prefill-secret|13900000000|synthetic-choice|private reply/);
    if(mode==='submit'||mode==='imageOnly') {
      assert.equal(outcome.state,'verified');
      assert.deepEqual(posts,[mode==='submit'?{phone:'13900000000',remarks:'synthetic-choice',_t:NOW}:{_t:NOW}]);
      if(mode==='submit')assert.match(questions.at(-1)[0].detail,/13900000000.*\n.*synthetic-choice/);
    } else assert.equal(posts.length,0,mode);
  }
});
