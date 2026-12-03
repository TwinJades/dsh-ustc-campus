import assert from 'node:assert/strict';
import { createDecipheriv } from 'node:crypto';
import test from 'node:test';

import {
  createYouth,
  readEnrolled,
  YOUTH_SERVICE
} from '../src/youth.mjs';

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

function connectedHandler({ records = [], total = records.length, onPage = null, details = {} } = {}) {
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

test('rows with missing or ambiguous times, titles or registration are dropped', async () => {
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
      itemName: '未报名',
      st: '2025-12-21 19:00:00',
      et: '2025-12-21 20:00:00',
      booleanRegistration: 0, applyStatusName:'已报名', registrationStatus:1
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
  assert.equal(output.complete, false);
  assert.deepEqual(output.entries.map(row => row.title), ['有效活动']);
});

test('a populated participation response never counts rows without affirmative enrollment', async () => {
  const row={id:A_ID,itemName:'未确认的合成活动',st:'2025-12-21 19:00:00',et:'2025-12-21 20:00:00'};
  const {context}=contextWith(connectedHandler({records:[row,{...row,id:B_ID,booleanRegistration:0}]}));
  assert.deepEqual(await readEnrolled({context,now:()=>NOW}), {state:'failure',entries:[],complete:false});
});

test('verifies only relevant ambiguous activities against their own official detail', async () => {
  const date = '2025-12-21';
  const row = {id:A_ID,itemName:'本人活动',st:`${date} 19:00:00`,et:`${date} 20:00:00`};
  const old = {...row,id:B_ID,st:'2025-12-01 19:00:00',et:'2025-12-01 20:00:00'};
  const other = {...row,id:'other',booleanRegistration:0};
  const {context,calls}=contextWith(connectedHandler({records:[old,row,other],details:{[A_ID]:{id:A_ID,booleanRegistration:1}}}));
  const output = await readEnrolled({context,now:()=>NOW,from:date,through:date});
  assert.equal(output.complete,true);
  assert.deepEqual(output.entries.map(entry=>entry.id),[`youth_${A_ID}`]);
  assert.deepEqual(calls.filter(call=>call.url.includes('/queryById')).map(call=>envelopeOf(call).payload.id),[A_ID]);

  const disjoint=contextWith(connectedHandler({records:[old]}));
  assert.deepEqual(await readEnrolled({context:disjoint.context,now:()=>NOW,from:date,through:date}),{state:'ok',entries:[],complete:true});
  assert.ok(!disjoint.calls.some(call=>call.url.includes('/queryById')));
});

test('does not treat a mismatched detail or contradictory total as proof', async () => {
  const row={id:A_ID,itemName:'未核实活动',st:'2025-12-21 19:00:00',et:'2025-12-21 20:00:00'};
  for(const inputs of [{records:[row],details:{[A_ID]:{id:B_ID,booleanRegistration:1}}},{records:[row],total:0}]) {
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
