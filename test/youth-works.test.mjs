import assert from 'node:assert/strict';
import { createDecipheriv } from 'node:crypto';
import test from 'node:test';

import { createYouthWorks } from '../src/youth-works.mjs';
import { YOUTH_SERVICE } from '../src/youth.mjs';

const NOW = Date.parse('2026-12-15T10:00:00+08:00');
const DEFAULT_TOKEN = 'kPBNkx0sSO3aIBaKDt9d2GJURVJfzFuP';
const TICKET = 'ST-synthetic-ticket-123456';
const ITEM_ID = 'w'.repeat(32);
const ACCESS_TOKEN = 'synthetic-access-token-0123456789abcdef';
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PRIVATE = 'PRIVATE_VALUE_MUST_NOT_LEAK';

function workRecord(overrides = {}) {
  return {
    id: ITEM_ID,
    itemName: '校园摄影作品',
    form: 1,
    attaEndTime: '2026-12-16 12:00:00',
    canSubmitWork: 1,
    workStatus: 0,
    examineStatus: 10,
    attaType: 'pdf, docx',
    tel: PRIVATE,
    idCard: PRIVATE,
    ...overrides
  };
}

function files(...names) {
  const source = names.length > 0 ? names : ['作品.pdf', '说明.DOCX'];
  return Object.freeze(source.map((filename, index) => Object.freeze({
    filename,
    data: Buffer.from(`synthetic-${index}-${filename}`),
    mimeType: index === 0 ? 'application/pdf' : 'application/octet-stream'
  })));
}

function deferred() {
  let resolve;
  const promise = new Promise(resolvePromise => { resolve = resolvePromise; });
  return { promise, resolve };
}

function harness({
  records = [workRecord()],
  pages = null,
  sessionResult = { kind: 'token', token: ACCESS_TOKEN },
  uploadResults = null,
  postResult = { kind: 'ok', value: null },
  worksResults = null,
  context = { name: 'owner-1' },
  nextContext = null,
  verifyAttempts = 1,
  verifyDelayMs = 0,
  pageSize = 100,
  maxPages = 20,
  maxTotal = 2000,
  listHook = null,
  uploadHook = null,
  postHook = null,
  queryHook = null,
  sessionHook = null
} = {}) {
  const state = {
    records: [...records],
    now: NOW, original: [], detail: { id: ITEM_ID },
    pages,
    sessionResult,
    uploadResults,
    postResult,
    worksResults,
    saved: null,
    context,
    nextContext,
    listCalls: [],
    workQueries: [],
    uploads: [],
    posts: [],
    sessions: [],
    listHook,
    uploadHook,
    postHook,
    queryHook,
    sessionHook,
    verifyAttempts,
    verifyDelayMs
  };
  let contextCalls = 0;

  const wire = {
    async obtainSession(ctx, opts) {
      state.sessions.push({ ctx, opts });
      if (state.sessionHook) {
        const hook = await state.sessionHook(ctx, opts, state);
        if (hook !== undefined) return hook;
      }
      return state.sessionResult;
    },
    async query(ctx, token, operation, payload, opts) {
      if (operation === 'item/scParticipateItem/list') {
        const call = { ctx, token, operation, payload, opts };
        state.listCalls.push(call);
        if (state.listHook) {
          const hook = await state.listHook(call, state, state.listCalls.length);
          if (hook !== undefined) return hook;
        }
        const list = state.pages ?? state.records;
        const start = (payload.pageNo - 1) * payload.pageSize;
        const slice = list.slice(start, start + payload.pageSize);
        return { kind: 'ok', value: { records: slice, total: list.length } };
      }
      if (operation === 'item/scItem/queryById') return { kind: 'ok', value: state.detail };
      if (operation === `item/scItemWorks/queryByItemId/${ITEM_ID}`) {
        if (!state.posts.length) return { kind: 'ok', value: state.original };
        state.workQueries.push({ ctx, token, operation, payload, opts });
        if (state.queryHook) {
          const hook = await state.queryHook({ ctx, token, operation, payload, opts }, state, state.workQueries.length);
          if (hook !== undefined) return hook;
        }
        if (state.worksResults !== null) return { kind: 'ok', value: state.worksResults };
        if (state.saved) {
          return {
            kind: 'ok',
            value: [{
              itemId: state.saved.itemId,
              worksName: state.saved.worksName,
              scItemWorks: state.saved.scItemWorks
            }]
          };
        }
        return { kind: 'ok', value: [] };
      }
      assert.fail(`unexpected youthQuery operation ${operation}`);
    },
    async post(ctx, token, operation, payload, opts) {
      state.posts.push({ ctx, token, operation, payload, opts });
      if (state.postHook) {
        const hook = await state.postHook({ ctx, token, operation, payload, opts }, state, state.posts.length);
        if (hook !== undefined) return hook;
      }
      if (state.postResult?.kind === 'ok') state.saved = payload;
      return state.postResult;
    },
    async upload(ctx, token, itemId, file, opts) {
      const call = { ctx, token, itemId, file, opts };
      state.uploads.push(call);
      if (state.uploadHook) {
        const hook = await state.uploadHook(call, state, state.uploads.length);
        if (hook !== undefined) return hook;
      }
      if (Array.isArray(state.uploadResults)) {
        return state.uploadResults[state.uploads.length - 1] ?? { kind: 'ok', value: `/upload/${state.uploads.length}.pdf` };
      }
      return { kind: 'ok', value: `/upload/${state.uploads.length}.pdf` };
    }
  };

  const works = createYouthWorks({
    withSchoolContext: async (callback) => {
      contextCalls += 1;
      const current = state.nextContext && contextCalls > 1 ? state.nextContext : state.context;
      return callback(current);
    },
    now: () => state.now,
    pageSize,
    maxPages,
    maxTotal,
    verifyAttempts: state.verifyAttempts,
    verifyDelayMs: state.verifyDelayMs,
    youthQuery: wire.query,
    youthPost: wire.post,
    youthUpload: wire.upload,
    obtainYouthSession: wire.obtainSession
  });

  return { works, state };
}

function assertNoPrivate(result) {
  const text = JSON.stringify(result);
  assert.equal(text.includes(ACCESS_TOKEN), false, 'access token must not leak');
  assert.equal(text.includes(PRIVATE), false, 'private upstream fields must not leak');
  assert.equal(text.includes('/upload/'), false, 'uploaded URLs stay internal');
  assert.equal(text.includes('synthetic-0-'), false, 'file bytes must not leak');
}

function decryptEnvelope(value, token = ACCESS_TOKEN) {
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

function apiReply(url, body, { status = 200, headers = {} } = {}) {
  return {
    status: () => status,
    url: () => url,
    headers: () => headers,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body))
  };
}

test('default youth wire functions receive the documented list, add and array readback contract', async () => {
  const calls = { list: [], query: [], add: [], upload: [] };
  let saved = null;
  let uploadToken = '';
  const context = {
    request: {
      async get(rawUrl) {
        const url = new URL(rawUrl);
        if (url.hostname === 'passport.ustc.edu.cn') {
          assert.equal(url.searchParams.get('service'), YOUTH_SERVICE);
          return apiReply(rawUrl, '', {
            status: 302,
            headers: { location: 'https://id.ustc.edu.cn/cas/login?service=example' }
          });
        }
        if (url.hostname === 'id.ustc.edu.cn') {
          return apiReply(rawUrl, '', {
            status: 302,
            headers: { location: `${YOUTH_SERVICE}?ticket=${encodeURIComponent(TICKET)}` }
          });
        }
        const requestToken = url.pathname.endsWith('/cas/client/checkSsoLogin')
          ? DEFAULT_TOKEN
          : urlSearchToken(url, rawUrl);
        const payload = decryptEnvelope(url.searchParams.get('requestParams'), requestToken);
        if (url.pathname.endsWith('/cas/client/checkSsoLogin')) {
          assert.deepEqual(payload, { ticket: TICKET, service: YOUTH_SERVICE, _t: NOW });
          return apiReply(rawUrl, { success: true, result: { token: ACCESS_TOKEN } });
        }
        if (url.pathname.endsWith('/item/scParticipateItem/list')) {
          assert.equal(payload.queryCatelog, 0);
          assert.equal(payload._t, NOW);
          calls.list.push(payload);
          return apiReply(rawUrl, {
            success: true,
            result: { records: [workRecord({ tel: PRIVATE })], total: 1 }
          });
        }
        if (url.pathname.endsWith(`/item/scItemWorks/queryByItemId/${ITEM_ID}`)) {
          assert.deepEqual(payload, { _t: NOW });
          calls.query.push(payload);
          return apiReply(rawUrl, {
            success: true,
            result: saved ? [{
              itemId: saved.itemId,
              worksName: saved.worksName,
              scItemWorks: saved.scItemWorks
            }] : []
          });
        }
        assert.fail(`unexpected GET ${rawUrl}`);
      },
      async post(rawUrl, options = {}) {
        const url = new URL(rawUrl);
        if (url.pathname.endsWith('/item/scItemWorks/uploadItemWork')) {
          uploadToken = options.headers['X-Access-Token'];
          assert.equal(url.searchParams.get('itemId'), ITEM_ID);
          assert.equal(options.maxRedirects, 0);
          assert.equal(options.maxRetries, 0);
          const file = options.multipart.file;
          assert.ok(file.buffer.length > 0);
          calls.upload.push(file.name);
          return apiReply(rawUrl, {success:true,result:[`/upload/${calls.upload.length}/${file.name}`]});
        }
        assert.equal(url.pathname.endsWith('/item/scItemWorks/add'), true);
        assert.equal(options.headers['X-Access-Token'], ACCESS_TOKEN);
        const rawBody = typeof options.data === 'string' ? JSON.parse(options.data) : options.data;
        const payload = decryptEnvelope(rawBody.requestParams, ACCESS_TOKEN);
        assert.equal(payload._t, NOW);
        calls.add.push(payload);
        saved = payload;
        return apiReply(rawUrl, { success: true, message: 'ok' });
      }
    }
  };

  function urlSearchToken(url) {
    assert.equal(url.searchParams.get('requestParams') ? true : false, true);
    return ACCESS_TOKEN;
  }

  const works = createYouthWorks({
    withSchoolContext: async callback => callback(context),
    now: () => NOW,

  });

  const plan = await works.prepare({ itemId: ITEM_ID });
  assert.equal(plan.state, 'ready');
  assert.equal(plan.title, '校园摄影作品');
  assert.deepEqual(plan.extensions, ['pdf', 'docx']);
  assert.equal(calls.list.every(payload => payload.queryCatelog === 0), true);

  const result = await works.submit({ planId: plan.planId, worksName: '期末 作品', files: files('作品.pdf', '说明.DOCX') });
  assert.equal(result.state, 'verified');
  assert.equal(result.requestSent, true);
  assert.equal(uploadToken, ACCESS_TOKEN);
  assert.deepEqual(calls.upload, ['作品.pdf', '说明.DOCX']);
  assert.deepEqual(calls.add, [{
    itemId: ITEM_ID,
    worksName: '期末 作品',
    scItemWorks: [
      { attaName: '作品.pdf', urls: '/upload/1/作品.pdf', itemId: ITEM_ID, sort: 0 },
      { attaName: '说明.DOCX', urls: '/upload/2/说明.DOCX', itemId: ITEM_ID, sort: 1 }
    ],
    _t: NOW
  }]);
  assert.equal(calls.query.length, 4);
  assertNoPrivate(result);
});

test('prepare scans a bounded own list and returns the frozen work plan', async () => {
  const records = [
    ...Array.from({ length: 100 }, (_, index) => workRecord({ id: `x${index}`, itemName: `其他项目 ${index}` })),
    workRecord({ itemName: '  校园  摄影作品\u0007 ' })
  ];
  const { works, state } = harness({ records, pageSize: 100 });

  const plan = await works.prepare({ itemId: ITEM_ID });

  assert.equal(plan.state, 'ready');
  assert.match(plan.planId, UUID_PATTERN);
  assert.equal(plan.itemId, ITEM_ID);
  assert.equal(plan.title, '校园 摄影作品');
  assert.deepEqual(plan.extensions, ['pdf', 'docx']);
  assert.equal(plan.requestSent, false);
  assert.equal(plan.accepted, null);
  assert.equal(plan.untrustedContent, true);
  assert.equal(state.listCalls.length, 2);
  assert.deepEqual(state.listCalls.map(call => call.payload.queryCatelog), [0, 0]);
  assert.deepEqual(state.listCalls.map(call => call.payload.pageNo), [1, 2]);
  assert.equal(state.uploads.length, 0);
  assert.equal(state.posts.length, 0);
  assert.equal(state.workQueries.length, 0);
  assertNoPrivate(plan);

  const again = await works.prepare({ itemId: ITEM_ID });
  assert.notEqual(again.planId, plan.planId);
  assert.equal(again.state, 'ready');
  assert.equal((await works.submit({planId:plan.planId, worksName:'旧草稿', files:files()})).state, 'not_found');
});

test('prepare rejects unknown channels and ineligible or submitted records without a plan', async () => {
  const chat = harness();
  const refused = await chat.works.prepare({ itemId: ITEM_ID, channel: 'other' });
  assert.equal(refused.state, 'channel_mismatch');
  assert.equal(refused.requestSent, false);
  assert.equal(chat.state.sessions.length, 0);

  const cases = [
    [{ workStatus: 1 }, 'already_submitted'],
    [{ workStatus: '1' }, 'already_submitted'],
    [{ workStatus: 2 }, 'not_eligible'],
    [{ workStatus: undefined }, 'not_eligible'],
    [{ form: 0 }, 'not_eligible'],
    [{ canSubmitWork: 0 }, 'not_eligible'],
    [{ canSubmitWork: '0' }, 'not_eligible'],
    [{ examineStatus: -3 }, 'not_eligible'],
    [{ examineStatus: '-3' }, 'not_eligible'],
    [{ attaType: '' }, 'not_eligible'],
    [{ attaType: ', ,' }, 'not_eligible'],
    [{ attaType: '../exe' }, 'not_eligible'],
    [{ itemName: '   ' }, 'failure']
  ];
  for (const [overrides, expected] of cases) {
    const { works, state } = harness({ records: [workRecord(overrides)] });
    const result = await works.prepare({ itemId: ITEM_ID });
    assert.equal(result.state, expected, JSON.stringify(overrides));
    assert.equal(result.requestSent, false);
    assert.equal(state.uploads.length, 0);
    assert.equal(state.posts.length, 0);
    assertNoPrivate(result);
    if (overrides.workStatus === 1 || overrides.workStatus === '1') {
      assert.equal(result.reason, 'work_submitted');
    }
  }

  const missing = harness({ records: [workRecord({ id: 'other' })] });
  const notFound = await missing.works.prepare({ itemId: ITEM_ID });
  assert.equal(notFound.state, 'not_found');
  assert.equal(notFound.requestSent, false);

  const invalid = await harness().works.prepare({ itemId: '../bad' });
  assert.equal(invalid.state, 'invalid');
  assert.equal(invalid.requestSent, false);
});

const oldFile = { itemId: ITEM_ID, worksName: '原作', attaName: '旧.pdf', urls: '/upload/old' };

test('observed boolean permission, normalized flags and precise empty readback gate creation', async () => {
  for (const workStatus of [0, ' 0 ', null, '', 2, false]) {
    const {works,state} = harness({records:[workRecord({ form:'1', canSubmitWork:true, workStatus, attaEndTime:null })]});
    const plan = await works.prepare({itemId:ITEM_ID});
    assert.equal(plan.state, [0,' 0 '].includes(workStatus) ? 'ready' : 'not_eligible');
    assert.equal(state.posts.length,0);
  }
  for (const rows of [null, {}, [oldFile], [null], [{...oldFile,itemId:'wrong'}], [oldFile,{...oldFile,worksName:'其他'}]]) {
    const {works,state} = harness();
    state.original = rows;
    assert.equal((await works.prepare({itemId:ITEM_ID})).state, rows?.[0] === oldFile && rows.length === 1 ? 'already_submitted' : 'not_eligible');
    assert.equal(state.uploads.length,0);
  }
});

test('view has no plan, edit retains or replaces the complete set and requires the same channel', async () => {
  for (const retainExisting of [true,false]) {
    const {works,state} = harness({records:[workRecord({workStatus:' 1 '})]});
    state.original = [oldFile,{...oldFile,attaName:'附件.pdf',urls:'/upload/second'}];
    const args = {itemId:ITEM_ID,channel:'chat'};
    const view = await works.prepare({...args, mode:'view'});
    assert.deepEqual(view.existing,{worksName:'原作',filenames:['旧.pdf','附件.pdf']});
    assert.equal(view.canEdit,true);
    assert.equal(view.planId,undefined);
    assertNoPrivate(view);
    const plan = await works.prepare({...args,mode:'edit'});
    const input = {planId:plan.planId,worksName:'新作',retainExisting,files:retainExisting?[]:files('新.pdf')};
    assert.equal((await works.submit(input)).state,'channel_mismatch');
    input.channel='chat';
    assert.equal((await works.submit({...input,worksName:'原作',retainExisting:true,files:[]})).state,'invalid');
    assert.equal(state.uploads.length,0);
    assert.equal(state.posts.length,0);
    assert.equal((await works.submit(input)).state,'verified');
    assert.equal(state.posts.length,1);
    assert.deepEqual(state.saved.scItemWorks.map(f=>f.urls),retainExisting?['/upload/old','/upload/second']:['/upload/1.pdf']);
    const next = await works.prepare({...args,mode:'edit'});
    assert.equal(next.state,'ready');
    assert.notEqual(next.planId,plan.planId);
  }
});

test('changed originals, deadlines during upload, and extra readback files stop unsafe success', async () => {
  const a=harness({records:[workRecord({workStatus:1})]});
  a.state.original=[oldFile];
  const plan=await a.works.prepare({itemId:ITEM_ID,mode:'edit'});
  a.state.original=[{...oldFile,urls:'/upload/changed'}];
  assert.equal((await a.works.submit({planId:plan.planId,worksName:'新',files:[]} ,undefined)).state,'invalid');
  assert.equal((await a.works.submit({planId:plan.planId,worksName:'新',files:[],retainExisting:true})).reason,'original_changed');
  assert.equal(a.state.posts.length,0);
  const b=harness({uploadHook:(_,s)=>{s.now=NOW+60000;}});
  b.state.records[0].attaEndTime='2026-12-15 10:01:00';
  const draft=await b.works.prepare({itemId:ITEM_ID});
  assert.equal((await b.works.submit({planId:draft.planId,worksName:'新',files:files()})).reason,'deadline');
  assert.equal(b.state.uploads.length,1);
  assert.equal(b.state.posts.length,0);
  const c=harness({worksResults:[{...oldFile,urls:'/upload/1.pdf'},oldFile]});
  const single=await c.works.prepare({itemId:ITEM_ID});
  const unconfirmed=await c.works.submit({planId:single.planId,worksName:'原作',files:files('旧.pdf')});
  assert.equal(unconfirmed.state,'reported');
  assert.equal(unconfirmed.accepted,true);
  const reused=await c.works.prepare({itemId:ITEM_ID,mode:'edit',channel:'chat'});
  assert.equal(reused.planId,single.planId);
  assert.equal(reused.state,'reported');
  assert.equal(c.state.posts.length,1);
});
test('prepare fails closed on incomplete, excessive or failed scans and disconnected sessions', async () => {
  const tooManyPages = harness({
    records: [workRecord({ id: 'a' }), workRecord({ id: 'b' }), workRecord({ id: ITEM_ID })],
    pageSize: 1,
    maxPages: 2
  });
  assert.equal((await tooManyPages.works.prepare({ itemId: ITEM_ID })).state, 'failure');
  assert.equal(tooManyPages.state.listCalls.length, 2);
  assert.equal(tooManyPages.state.listCalls.every(call => call.payload.queryCatelog === 0), true);

  const tooLarge = harness({
    records: Array.from({ length: 3 }, (_, index) => workRecord({ id: `z${index}` })),
    maxTotal: 2
  });
  assert.equal((await tooLarge.works.prepare({ itemId: ITEM_ID })).state, 'failure');

  const malformed = harness({
    listHook: () => ({ kind: 'ok', value: { records: [], total: 'not-a-number' } })
  });
  assert.equal((await malformed.works.prepare({ itemId: ITEM_ID })).state, 'failure');

  const shortPage = harness({
    pages: [workRecord({ id: 'a' }), workRecord({ id: 'b' })],
    listHook: (call) => {
      if (call.payload.pageNo === 1) return { kind: 'ok', value: { records: [], total: 2 } };
      return undefined;
    }
  });
  assert.equal((await shortPage.works.prepare({ itemId: ITEM_ID })).state, 'failure');

  const disconnected = harness({ sessionResult: { kind: 'not_connected' } });
  assert.equal((await disconnected.works.prepare({ itemId: ITEM_ID })).state, 'not_connected');

  const sessionError = harness({ sessionHook: () => ({ kind: 'failure' }) });
  assert.equal((await sessionError.works.prepare({ itemId: ITEM_ID })).state, 'failure');

  const listError = harness({ listHook: () => ({ kind: 'not_connected' }) });
  assert.equal((await listError.works.prepare({ itemId: ITEM_ID })).state, 'not_connected');

  const thrown = harness({ listHook: () => { throw new Error('socket'); } });
  assert.equal((await thrown.works.prepare({ itemId: ITEM_ID })).state, 'failure');
});

test('submit validates title and frozen in-memory files before any write and keeps the plan usable', async () => {
  const { works, state } = harness();
  const plan = await works.prepare({ itemId: ITEM_ID });
  assert.equal(plan.state, 'ready');
  const before = state.listCalls.length;

  const invalidTitles = ['', '   ', 'a'.repeat(101), '\n\t', null];
  for (const worksName of invalidTitles) {
    const result = await works.submit({ planId: plan.planId, worksName, files: files() });
    assert.equal(result.state, 'invalid');
    assert.equal(result.requestSent, false);
  }

  const tooMany = Array.from({ length: 11 }, (_, index) => Object.freeze({
    filename: `f${index}.pdf`, data: Buffer.from('x'), mimeType: 'application/pdf'
  }));
  const invalidFileCases = [
    [],
    undefined,
    tooMany,
    files('bad.exe'),
    files('../escape.pdf'),
    files('sub/dir.pdf'),
    files('bad\nname.pdf'),
    files('no-extension'),
    files('same.pdf', 'SAME.PDF'),
    Object.freeze([Object.freeze({ filename: 'text.pdf', data: 'not-buffer', mimeType: 'application/pdf' })]),
    Object.freeze([Object.freeze({ filename: 'a.pdf', data: Buffer.from('x'), mimeType: 'application/pdf' }),
      Object.freeze({ filename: 'b.pdf', data: Buffer.from('y'), mimeType: 'application/pdf' }),
      Object.freeze({ filename: 'c.exe', data: Buffer.from('z'), mimeType: 'application/octet-stream' })])
  ];
  for (const input of invalidFileCases) {
    const result = await works.submit({ planId: plan.planId, worksName: '作品标题', files: input });
    assert.equal(result.state, 'invalid');
    assert.equal(result.requestSent, false);
  }
  assert.equal(state.uploads.length, 0);
  assert.equal(state.posts.length, 0);
  assert.equal(state.listCalls.length, before, 'validation must not re-read or write upstream');

  const success = await works.submit({
    planId: plan.planId,
    worksName: '  我的  作品  ',
    files: files()
  });
  assert.equal(success.state, 'verified');
  assert.equal(state.uploads.length, 2);
  assert.equal(state.posts.length, 1);
  assert.equal(state.posts[0].payload.worksName, '我的  作品');
});

test('submit re-reads the owner list, uploads sequentially and verifies the saved names, title and URLs', async () => {
  const inputFiles = files('作品.pdf', '说明.DOCX');
  const { works, state } = harness({
    uploadHook: async ({ file }, _state, count) => {
      state.uploads.at(-1).startedInOrder = count;
      await Promise.resolve();
      return { kind: 'ok', value: `/upload/${count}/${encodeURIComponent(file.filename)}` };
    }
  });
  const plan = await works.prepare({ itemId: ITEM_ID });
  const beforeSubmitLists = state.listCalls.length;

  const result = await works.submit({ planId: plan.planId, worksName: '  作品  标题 ', files: inputFiles });

  assert.equal(result.state, 'verified');
  assert.equal(result.planId, plan.planId);
  assert.equal(result.accepted, true);
  assert.equal(result.requestSent, true);
  assert.equal(result.verifiedAt, NOW);
  assert.equal(result.untrustedContent, true);
  assertNoPrivate(result);

  // One preflight scan plus one scan immediately before the final write.
  assert.equal(state.listCalls.length, beforeSubmitLists + 2);
  assert.equal(state.listCalls.every(call => call.payload.queryCatelog === 0), true);

  assert.deepEqual(state.uploads.map(call => call.file.filename), ['作品.pdf', '说明.DOCX']);
  assert.deepEqual(state.uploads.map(call => call.file.data), inputFiles.map(file => file.data));
  assert.equal(state.uploads.every(call => call.token === ACCESS_TOKEN), true);
  assert.equal(state.uploads.every(call => call.itemId === ITEM_ID), true);
  assert.equal(state.uploads.every(call => typeof call.opts.now === 'function'), true);
  assert.equal(state.uploads.every(call => call.file === inputFiles[state.uploads.indexOf(call)]), true);

  assert.equal(state.posts.length, 1);
  const post = state.posts[0];
  assert.equal(post.token, ACCESS_TOKEN);
  assert.equal(post.operation, 'item/scItemWorks/add');
  assert.deepEqual(post.payload, {
    itemId: ITEM_ID,
    worksName: '作品  标题',
    scItemWorks: [
      { attaName: '作品.pdf', urls: '/upload/1/%E4%BD%9C%E5%93%81.pdf', itemId: ITEM_ID, sort: 0 },
      { attaName: '说明.DOCX', urls: '/upload/2/%E8%AF%B4%E6%98%8E.DOCX', itemId: ITEM_ID, sort: 1 }
    ]
  });
  assert.equal(typeof post.opts.now, 'function');

  assert.equal(state.workQueries.length, 1);
  const readback = state.workQueries[0];
  assert.equal(readback.operation, `item/scItemWorks/queryByItemId/${ITEM_ID}`);
  assert.deepEqual(readback.payload, {});
  assert.equal(readback.opts.allowArray, true);
  assert.equal(readback.token, ACCESS_TOKEN);

  const repeat = await works.submit({ planId: plan.planId, worksName: '另一个标题', files: inputFiles });
  assert.equal(repeat.state, 'verified');
  assert.equal(state.uploads.length, 2, 'a settled plan never writes again');
  assert.equal(state.posts.length, 1);

  const again = await works.prepare({ itemId: ITEM_ID });
  assert.equal(again.state, 'already_submitted');
  assert.equal(again.planId, undefined);
});

test('submit refuses changes to status, permissions, format, title or owner context before any write', async () => {
  const mutations = [
    ['work submitted', { workStatus: 1 }, 'state_changed', 'work_submitted'],
    ['exam terminated', { examineStatus: -3 }, 'state_changed', 'terminated'],
    ['submission closed', { canSubmitWork: 0 }, 'state_changed', 'cannot_submit_work'],
    ['format changed', { attaType: 'pdf' }, 'state_changed', 'format_changed'],
    ['title changed', { itemName: '新标题' }, 'state_changed', 'title_changed'],
    ['record removed', null, 'state_changed', 'not_in_own_list']
  ];
  for (const [label, mutation, expectedState, expectedReason] of mutations) {
    const { works, state } = harness();
    const plan = await works.prepare({ itemId: ITEM_ID });
    if (mutation === null) state.records = [];
    else state.records = [workRecord(mutation)];
    const result = await works.submit({ planId: plan.planId, worksName: '标题', files: files() });
    assert.equal(result.state, expectedState, label);
    assert.equal(result.reason, expectedReason, label);
    assert.equal(result.requestSent, false, label);
    assert.equal(state.uploads.length, 0, label);
    assert.equal(state.posts.length, 0, label);
  }

  const contextHarness = harness({ nextContext: { name: 'owner-2' } });
  const plan = await contextHarness.works.prepare({ itemId: ITEM_ID });
  const switched = await contextHarness.works.submit({ planId: plan.planId, worksName: '标题', files: files() });
  assert.equal(switched.state, 'state_changed');
  assert.equal(switched.reason, 'context_changed');
  assert.equal(switched.requestSent, false);
  assert.equal(contextHarness.state.uploads.length, 0);
  assert.equal(contextHarness.state.posts.length, 0);

  // A change observed after the uploads but before the final write still
  // prevents the add call from overwriting the concurrent submission.
  const concurrent = harness({
    uploadHook: async (_call, current) => {
      current.records = [workRecord({ workStatus: 1 })];
      return { kind: 'ok', value: `/upload/${current.uploads.length}.pdf` };
    }
  });
  const prepared = await concurrent.works.prepare({ itemId: ITEM_ID });
  const raced = await concurrent.works.submit({ planId: prepared.planId, worksName: '标题', files: files('a.pdf') });
  assert.equal(raced.state, 'state_changed');
  assert.equal(raced.reason, 'work_submitted');
  assert.equal(raced.requestSent, true);
  assert.equal(concurrent.state.posts.length, 0);
  assert.equal(concurrent.state.workQueries.length, 0);
});

test('upload failures stop the sequence and uncertain upload outcomes never retry or post', async () => {
  for (const [uploadResult, expectedReason] of [[{ kind: 'rejected', message: 'no' }, 'upload_rejected'], [{ kind: 'failure' }, 'upload_failed']]) {
    const rejectedHarness = harness({ uploadResults: [uploadResult] });
    const rejectedPlan = await rejectedHarness.works.prepare({ itemId: ITEM_ID });
    const rejected = await rejectedHarness.works.submit({
      planId: rejectedPlan.planId, worksName: '标题', files: files()
    });
    assert.equal(rejected.state, 'failed');
    assert.equal(rejected.requestSent, true);
    assert.equal(rejected.reason, expectedReason);
    assert.equal(rejectedHarness.state.uploads.length, 1);
    assert.equal(rejectedHarness.state.posts.length, 0);
    assert.equal((await rejectedHarness.works.status({ planId: rejectedPlan.planId })).state, 'failed');
  }

  for (const result of [{ kind: 'uncertain' }, { kind: 'not_connected' }, { kind: 'mystery' }, null]) {
    const { works, state } = harness({
      uploadResults: result === null ? undefined : [result],
      uploadHook: result === null ? () => { throw new Error('socket'); } : null
    });
    const plan = await works.prepare({ itemId: ITEM_ID });
    const submitted = await works.submit({ planId: plan.planId, worksName: '标题', files: files() });
    assert.equal(submitted.state, 'uncertain', JSON.stringify(result));
    assert.equal(submitted.requestSent, true);
    assert.equal(state.uploads.length, 1);
    assert.equal(state.posts.length, 0);
    assert.equal(state.workQueries.length, 0);

    const retried = await works.status({ planId: plan.planId });
    assert.equal(retried.state, 'uncertain');
    assert.equal(state.uploads.length, 1);
    assert.equal(state.posts.length, 0);
    const repeated = await works.submit({ planId: plan.planId, worksName: '标题', files: files() });
    assert.equal(repeated.state, 'uncertain');
    assert.equal(state.uploads.length, 1);
    assert.equal(state.posts.length, 0);
  }

  const second = harness({
    uploadResults: [{ kind: 'ok', value: '/upload/1.pdf' }, { kind: 'rejected' }]
  });
  const secondPlan = await second.works.prepare({ itemId: ITEM_ID });
  const secondResult = await second.works.submit({
    planId: secondPlan.planId, worksName: '标题', files: files()
  });
  assert.equal(secondResult.state, 'failed');
  assert.equal(second.state.uploads.length, 2);
  assert.equal(second.state.posts.length, 0);

  for (const safe of ['https://evil.example/a.pdf', '//evil.example/a.pdf', 'javascript:alert(1)', 'C:\\a.pdf']) {
    const { works, state } = harness({ uploadResults: [{ kind: 'ok', value: safe }] });
    const plan = await works.prepare({ itemId: ITEM_ID });
    const result = await works.submit({ planId: plan.planId, worksName: '标题', files: files('a.pdf') });
    assert.equal(result.state, 'failed');
    assert.equal(result.reason, 'invalid_upload_url');
    assert.equal(state.posts.length, 0);
  }
});

test('post rejection fails definitively while uncertain post outcomes stay read-only until status verifies', async () => {
  const rejectedHarness = harness({ postResult: { kind: 'rejected', message: 'no' } });
  const rejectedPlan = await rejectedHarness.works.prepare({ itemId: ITEM_ID });
  const rejected = await rejectedHarness.works.submit({
    planId: rejectedPlan.planId, worksName: '标题', files: files()
  });
  assert.equal(rejected.state, 'failed');
  assert.equal(rejected.accepted, false);
  assert.equal(rejected.requestSent, true);
  assert.equal(rejectedHarness.state.posts.length, 1);
  assert.equal(rejectedHarness.state.workQueries.length, 0);
  assert.equal((await rejectedHarness.works.status({ planId: rejectedPlan.planId })).state, 'failed');
  assert.equal(rejectedHarness.state.posts.length, 1);

  for (const postResult of [{ kind: 'uncertain' }, { kind: 'failure' }, { kind: 'not_connected' }, null]) {
    const { works, state } = harness({
      postResult: postResult ?? undefined,
      postHook: postResult === null ? () => { throw new Error('timeout'); } : null
    });
    const plan = await works.prepare({ itemId: ITEM_ID });
    const submitted = await works.submit({ planId: plan.planId, worksName: '标题', files: files() });
    assert.equal(submitted.state, 'uncertain', JSON.stringify(postResult));
    assert.equal(submitted.requestSent, true);
    assert.equal(state.uploads.length, 2);
    assert.equal(state.posts.length, 1);

    const firstStatus = await works.status({ planId: plan.planId });
    assert.equal(firstStatus.state, 'uncertain');
    assert.equal(state.uploads.length, 2);
    assert.equal(state.posts.length, 1);

    const repeated = await works.submit({ planId: plan.planId, worksName: '标题', files: files() });
    assert.equal(repeated.state, 'uncertain');
    assert.equal(state.posts.length, 1);

    state.worksResults = [{
      itemId: ITEM_ID,
      worksName: '标题',
      scItemWorks: [{
        attaName: '作品.pdf',
        urls: '/upload/1.pdf',
        itemId: ITEM_ID,
        sort: 0
      }, {
        attaName: '说明.DOCX',
        urls: '/upload/2.pdf',
        itemId: ITEM_ID,
        sort: 1
      }]
    }];
    const verified = await works.status({ planId: plan.planId });
    assert.equal(verified.state, 'verified');
    assert.equal(verified.accepted, true);
    assert.equal(verified.verifiedAt, NOW);
    assert.equal(state.uploads.length, 2);
    assert.equal(state.posts.length, 1);
  }
});

test('portal numbering follows upload sort, not readback order, including multi-dot names', async () => {
  const { works, state } = harness({
    records: [workRecord({ attaType: 'zip,pdf' })],
    worksResults: [
      { itemId: ITEM_ID, worksName: '作品', attaName: '说明1.pdf', sort: 1, urls: '/upload/2.pdf' },
      { itemId: ITEM_ID, worksName: '作品', attaName: '照片.v20.zip', sort: 0, urls: '/upload/1.pdf' }
    ]
  });
  const plan = await works.prepare({ itemId: ITEM_ID });
  const result = await works.submit({ planId: plan.planId, worksName: '作品', files: files('照片.v2.zip', '说明.pdf') });
  assert.equal(result.state, 'verified');
  assert.deepEqual(state.posts[0].payload.scItemWorks.map(x => x.attaName), ['照片.v2.zip', '说明.pdf']);
  assertNoPrivate(result);
});

test('pending view reads fresh records, only unlocks on a match and never writes again', async () => {
  const { works, state } = harness({ worksResults: [] });
  const args = { itemId: ITEM_ID, channel: 'chat' };
  const plan = await works.prepare(args);
  const result = await works.submit({ planId: plan.planId, channel: 'chat', worksName: '作品', files: files('稿件.pdf') });
  assert.equal(result.state, 'reported');
  assert.equal(result.accepted, true);
  const read = () => works.prepare({ ...args, mode: 'view' });
  assert.equal((await read()).state, 'reported');
  state.records = [workRecord({ workStatus: 1 })];
  const row = { itemId: ITEM_ID, worksName: '作品', attaName: '稿件0.pdf', sort: 0, urls: '/upload/1.pdf' };
  for (const change of [{ sort: 1 }, { sort: undefined }, { sort: -1 }, { attaName: '稿件1.pdf' }, { urls: '/upload/other.pdf' }, { worksName: '其他' }]) {
    state.worksResults = [{ ...row, ...change }];
    const pending = await read();
    assert.equal(pending.state, 'reported');
    assert.equal(pending.existing.filenames[0], state.worksResults[0].attaName);
    assert.equal((await works.prepare({ ...args, mode: 'edit' })).state, 'reported');
    assertNoPrivate(pending);
  }
  state.worksResults = [row];
  state.nextContext = {};
  assert.equal((await read()).state, 'not_connected');
  state.nextContext = null;
  const verified = await read();
  assert.equal(verified.state, 'verified');
  assert.equal(verified.planId, plan.planId);
  assert.deepEqual(verified.existing.filenames, ['稿件0.pdf']);
  assertNoPrivate(verified);
  assert.equal((await works.status(plan)).state, 'verified');
  assert.equal((await read()).state, 'view');
  assert.equal((await works.prepare(args)).state, 'already_submitted');
  assert.equal(state.uploads.length, 1);
  assert.equal(state.posts.length, 1);
});

test('status accepts numbered attachments but does not relax edit snapshot checks', async () => {
  const { works, state } = harness({ worksResults: [] });
  const plan = await works.prepare({ itemId: ITEM_ID });
  await works.submit({ planId: plan.planId, worksName: '作品', files: files('附件.pdf') });
  state.worksResults = [{ itemId: ITEM_ID, worksName: '作品', attaName: '附件0.pdf', sort: 0, urls: '/upload/1.pdf' }];
  assert.equal((await works.status(plan)).state, 'verified');
  state.records = [workRecord({ workStatus: 1 })];
  const edit = await works.prepare({ itemId: ITEM_ID, mode: 'edit' });
  state.worksResults[0].attaName = '附件00.pdf';
  const changed = await works.submit({ planId: edit.planId, worksName: '新作品', files: [], retainExisting: true });
  assert.equal(changed.reason, 'original_changed');
  assert.equal(state.posts.length, 1);
});

test('readback verification requires matching title, names and URLs and retries only the read', async () => {
  const expected = {
    itemId: ITEM_ID,
    worksName: '我的作品',
    scItemWorks: [
      { attaName: '作品.pdf', urls: '/upload/1.pdf', itemId: ITEM_ID, sort: 0 },
      { attaName: '说明.DOCX', urls: '/upload/2.pdf', itemId: ITEM_ID, sort: 1 }
    ]
  };
  const mismatches = [
    { ...expected, worksName: '别的作品' },
    { ...expected, scItemWorks: [{ ...expected.scItemWorks[0], attaName: '作品.pdf', urls: '/upload/other.pdf' }, expected.scItemWorks[1]] },
    { ...expected, scItemWorks: [expected.scItemWorks[0]] },
    { ...expected, itemId: 'other' },
    { ...expected, scItemWorks: [{ ...expected.scItemWorks[0], itemId: 'other' }, expected.scItemWorks[1]] }
  ];
  for (const mismatch of mismatches) {
    const { works, state } = harness({ worksResults: [mismatch] });
    const plan = await works.prepare({ itemId: ITEM_ID });
    const result = await works.submit({ planId: plan.planId, worksName: '我的作品', files: files() });
    assert.equal(result.state, 'reported');
    assert.equal(result.accepted, true);
    assert.equal(result.requestSent, true);
    assert.equal(state.posts.length, 1);
    assert.equal(state.workQueries.length, 1);
  }

  let call = 0;
  const retried = harness({
    verifyAttempts: 2,
    queryHook: (query, current) => {
      call += 1;
      if (call === 1) return { kind: 'ok', value: [{ ...expected, worksName: '尚未出现' }] };
      return { kind: 'ok', value: [expected] };
    }
  });
  const plan = await retried.works.prepare({ itemId: ITEM_ID });
  const verified = await retried.works.submit({ planId: plan.planId, worksName: '我的作品', files: files() });
  assert.equal(verified.state, 'verified');
  assert.equal(retried.state.workQueries.length, 2);
  assert.equal(retried.state.posts.length, 1);
  assert.equal(retried.state.uploads.length, 2);

  const disconnectedRead = harness({ queryHook: () => ({ kind: 'not_connected' }) });
  const readPlan = await disconnectedRead.works.prepare({ itemId: ITEM_ID });
  const readResult = await disconnectedRead.works.submit({
    planId: readPlan.planId, worksName: '我的作品', files: files()
  });
  assert.equal(readResult.state, 'reported');
  assert.equal(readResult.accepted, true);
  assert.equal(disconnectedRead.state.workQueries.length, 1);
});

test('status stays read-only and refuses to verify an uncertain plan under another owner or account epoch', async () => {
  const { works, state } = harness({
    verifyAttempts: 1,
    postResult: { kind: 'uncertain' }
  });
  const plan = await works.prepare({ itemId: ITEM_ID });
  const submitted = await works.submit({ planId: plan.planId, worksName: '我的作品', files: files() });
  assert.equal(submitted.state, 'uncertain');
  state.nextContext = { name: 'owner-2' };

  const statusUnderOtherOwner = await works.status({ planId: plan.planId });
  assert.equal(statusUnderOtherOwner.state, 'uncertain');
  assert.equal(state.workQueries.length, 0);
  assert.equal(state.uploads.length, 2);
  assert.equal(state.posts.length, 1);

  works.clear();
  assert.equal((await works.status({ planId: plan.planId })).state, 'not_found');
  assert.equal((await works.submit({ planId: plan.planId, worksName: '我的作品', files: files() })).state, 'not_found');
  assert.equal(state.uploads.length, 2);
  assert.equal(state.posts.length, 1);

  assert.equal((await works.status({ planId: 'bad' })).state, 'invalid');
  assert.equal((await works.status({ planId: '00000000-0000-0000-0000-000000000000' })).state, 'not_found');
});

test('signal cancellation before or during writes stops further writes and keeps an unwritten plan usable', async () => {
  const pre = harness();
  const plan = await pre.works.prepare({ itemId: ITEM_ID });
  const aborted = new AbortController();
  aborted.abort();
  const cancelled = await pre.works.submit({ planId: plan.planId, worksName: '标题', files: files() }, aborted.signal);
  assert.equal(cancelled.state, 'cancelled');
  assert.equal(cancelled.requestSent, false);
  assert.equal(pre.state.uploads.length, 0);
  assert.equal(pre.state.posts.length, 0);
  assert.equal((await pre.works.status({ planId: plan.planId })).state, 'ready');

  const live = new AbortController();
  const succeeded = await pre.works.submit({ planId: plan.planId, worksName: '标题', files: files() }, live.signal);
  assert.equal(succeeded.state, 'verified');
  assert.equal(pre.state.uploads.length, 2);
  assert.equal(pre.state.posts.length, 1);

  const duringUpload = harness({
    uploadHook: async (_call, current, count) => {
      if (count === 1) controller.abort();
      return { kind: 'ok', value: `/upload/${count}.pdf` };
    }
  });
  const controller = new AbortController();
  const uploadPlan = await duringUpload.works.prepare({ itemId: ITEM_ID });
  const uploadCancelled = await duringUpload.works.submit({
    planId: uploadPlan.planId, worksName: '标题', files: files()
  }, controller.signal);
  assert.equal(uploadCancelled.state, 'cancelled');
  assert.equal(uploadCancelled.requestSent, true);
  assert.equal(duringUpload.state.uploads.length, 1);
  assert.equal(duringUpload.state.posts.length, 0);
  const repeat = await duringUpload.works.submit({
    planId: uploadPlan.planId, worksName: '标题', files: files()
  });
  assert.equal(repeat.state, 'cancelled');
  assert.equal(duringUpload.state.posts.length, 0);

  const duringPost = harness({
    postHook: () => {
      postController.abort();
      return { kind: 'ok', value: null };
    }
  });
  const postController = new AbortController();
  const postPlan = await duringPost.works.prepare({ itemId: ITEM_ID });
  const postCancelled = await duringPost.works.submit({
    planId: postPlan.planId, worksName: '标题', files: files()
  }, postController.signal);
  assert.equal(postCancelled.state, 'reported');
  assert.equal(postCancelled.accepted, true);
  assert.equal(postCancelled.requestSent, true);
  assert.equal(duringPost.state.posts.length, 1);
  assert.equal(duringPost.state.uploads.length, 2);
});

test('clear and epoch changes during prepare or submit prevent stale writes', async () => {
  let inProgress;
  const duringPrepare = harness({
    listHook: () => {
      inProgress?.clear();
      return undefined;
    }
  });
  inProgress = duringPrepare.works;
  const dropped = await duringPrepare.works.prepare({ itemId: ITEM_ID });
  assert.equal(dropped.state, 'not_connected');
  assert.equal(dropped.requestSent, false);

  const fresh = harness();
  const prepPlan = await fresh.works.prepare({ itemId: ITEM_ID });
  fresh.works.clear();
  const gone = await fresh.works.submit({ planId: prepPlan.planId, worksName: '标题', files: files() });
  assert.equal(gone.state, 'not_found');
  assert.equal(gone.requestSent, false);

  let inFlight;
  const duringPreflight = harness({
    listHook: (_call, current, count) => {
      if (count === 2) inFlight?.clear();
      return undefined;
    }
  });
  inFlight = duringPreflight.works;
  const preflightPlan = await duringPreflight.works.prepare({ itemId: ITEM_ID });
  const expired = await duringPreflight.works.submit({
    planId: preflightPlan.planId, worksName: '标题', files: files()
  });
  assert.equal(expired.state, 'expired');
  assert.equal(expired.requestSent, false);
  assert.equal(duringPreflight.state.uploads.length, 0);
  assert.equal(duringPreflight.state.posts.length, 0);

  let duringUpload;
  const uploadClear = harness({
    uploadHook: async (_call, current, count) => {
      if (count === 1) duringUpload?.clear();
      return { kind: 'ok', value: `/upload/${count}.pdf` };
    }
  });
  duringUpload = uploadClear.works;
  const uploadPlan = await uploadClear.works.prepare({ itemId: ITEM_ID });
  const cancelled = await uploadClear.works.submit({
    planId: uploadPlan.planId, worksName: '标题', files: files()
  });
  assert.equal(cancelled.state, 'expired');
  assert.equal(cancelled.requestSent, true);
  assert.equal(uploadClear.state.uploads.length, 1);
  assert.equal(uploadClear.state.posts.length, 0);

  let duringPost;
  const postClear = harness({
    postHook: (_call, current) => {
      duringPost?.clear();
      return { kind: 'ok', value: null };
    }
  });
  duringPost = postClear.works;
  const postPlan = await postClear.works.prepare({ itemId: ITEM_ID });
  const postUncertain = await postClear.works.submit({
    planId: postPlan.planId, worksName: '标题', files: files()
  });
  assert.equal(postUncertain.state, 'reported');
  assert.equal(postUncertain.accepted, true);
  assert.equal(postUncertain.requestSent, true);
  assert.equal(postClear.state.posts.length, 1);
  assert.equal(postClear.state.workQueries.length, 0);
});

test('concurrent submit is exclusive, plans expire without writes, and status rejects invalid input', async () => {
  const gate = deferred();
  const concurrent = harness({
    listHook: async (_call, current, count) => {
      if (count === 2) await gate.promise;
      return undefined;
    }
  });
  const plan = await concurrent.works.prepare({ itemId: ITEM_ID });
  const first = concurrent.works.submit({ planId: plan.planId, worksName: '标题', files: files() });
  await Promise.resolve();
  await Promise.resolve();
  const second = await concurrent.works.submit({ planId: plan.planId, worksName: '标题', files: files() });
  assert.equal(second.state, 'busy');
  assert.equal(second.requestSent, false);
  gate.resolve();
  const settled = await first;
  assert.equal(settled.state, 'verified');
  assert.equal(concurrent.state.uploads.length, 2);
  assert.equal(concurrent.state.posts.length, 1);

  let nowValue = NOW;
  const expires = harness();
  const expiring = createYouthWorks({
    withSchoolContext: async callback => callback(expires.state.context),
    now: () => nowValue,
    verifyAttempts: 1,
    verifyDelayMs: 0,
    youthQuery: async (...args) => {
      if (args[2] === 'item/scParticipateItem/list') {
        return { kind: 'ok', value: { records: [workRecord()], total: 1 } };
      }
      return { kind: 'ok', value: [] };
    },
    youthPost: async () => ({ kind: 'ok', value: null }),
    youthUpload: async () => ({ kind: 'ok', value: '/upload/1.pdf' }),
    obtainYouthSession: async () => ({ kind: 'token', token: ACCESS_TOKEN })
  });
  const expiringPlan = await expiring.prepare({ itemId: ITEM_ID });
  nowValue = NOW + 16 * 60_000;
  const expired = await expiring.submit({ planId: expiringPlan.planId, worksName: '标题', files: files() });
  assert.equal(expired.state, 'expired');
  assert.equal(expired.requestSent, false);
  assert.equal((await expiring.status({ planId: expiringPlan.planId })).state, 'expired');
  const renewed = await expiring.prepare({ itemId: ITEM_ID });
  assert.equal(renewed.state, 'ready');
  assert.notEqual(renewed.planId, expiringPlan.planId);

  assert.equal((await expires.works.submit({ planId: 'bad', worksName: '标题', files: files() })).state, 'invalid');
  assert.equal((await expires.works.prepare({ itemId: '' })).state, 'invalid');
  assert.equal((await expires.works.status({ planId: 'bad' })).state, 'invalid');
});
