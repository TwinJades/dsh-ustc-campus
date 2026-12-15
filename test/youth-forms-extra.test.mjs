import assert from 'node:assert/strict';
import { createDecipheriv } from 'node:crypto';
import test from 'node:test';

import { createYouthActions } from '../src/youth-actions.mjs';
import { conversationApproval } from '../src/approval.mjs';
import { YOUTH_SERVICE } from '../src/youth.mjs';
import { parseLocalResultLink } from '../src/result-links.mjs';

const ACCESS_TOKEN = 'synthetic-access-token-0123456789abcdef';
const TICKET = 'ST-synthetic-ticket-123456';
const NOW = Date.parse('2026-12-03T10:00:00+08:00');
const ITEM_ID = 'f'.repeat(32);
const SIGNUP_PORTAL = `${YOUTH_SERVICE}myproject/SignUp`;

function reply(url, body, { status = 200, headers = {} } = {}) {
  return {
    status: () => status,
    url: () => url,
    headers: () => headers,
    text: async () => JSON.stringify(body)
  };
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

function activity(overrides = {}) {
  return {
    id: ITEM_ID,
    itemName: '合成活动',
    itemCategory: '0',
    applyStatus: 26,
    examineStatus: 10,
    needSignInfo: '1',
    marathon: 0,
    booleanRegistration: 0,
    peopleNum: 100,
    applyNum: 10,
    applySt: '2026-12-01 10:00:00',
    applyEt: '2026-12-20 14:00:00',
    st: '2026-12-21 14:00:00',
    et: '2026-12-21 16:00:00',
    placeInfo: '东区报告厅',
    businessDeptName: '校团委',
    pid: 'p'.repeat(32),
    ...overrides
  };
}

// Synthetic school context: only the detail, the personal list and the
// registration options are read; every POST is decrypted and counted.
function formHarness({
  detail: detailOverrides = {},
  options = [{ value: 'phone', text: '手机' }],
  optionsProvider = null,
  postHandler = null
} = {}) {
  const detail = activity(detailOverrides);
  const posts = [];
  let optionsCalls = 0;
  const context = {
    request: {
      async get(rawUrl) {
        const url = new URL(rawUrl);
        if (url.hostname === 'passport.ustc.edu.cn') {
          return reply(rawUrl, null, { status: 302, headers: { location: 'https://id.ustc.edu.cn/cas/login?service=example' } });
        }
        if (url.hostname === 'id.ustc.edu.cn') {
          return reply(rawUrl, null, { status: 302, headers: { location: `${YOUTH_SERVICE}?ticket=${encodeURIComponent(TICKET)}` } });
        }
        if (url.pathname.endsWith('/cas/client/checkSsoLogin')) {
          return reply(rawUrl, { success: true, result: { token: ACCESS_TOKEN } });
        }
        if (url.pathname.endsWith('/item/scItem/queryById')) {
          return reply(rawUrl, { success: true, result: { ...detail } });
        }
        if (url.pathname.endsWith('/item/scParticipateItem/list')) {
          return reply(rawUrl, { success: true, result: { records: [], total: 0 } });
        }
        if (url.pathname.endsWith('/item/scItemRegistration/getOptions')) {
          optionsCalls += 1;
          const spec = optionsProvider ? optionsProvider(optionsCalls, detail) : options;
          if (Array.isArray(spec)) return reply(rawUrl, { success: true, result: spec });
          return reply(rawUrl, spec?.body ?? { success: false }, spec?.status ? { status: spec.status } : {});
        }
        assert.fail(`unexpected GET ${rawUrl}`);
      },
      async post(rawUrl, requestOptions) {
        const payload = decryptEnvelope(requestOptions.data.requestParams, ACCESS_TOKEN);
        posts.push({ url: rawUrl, payload });
        const response = postHandler ? postHandler(payload, detail) : null;
        if (response?.throw) throw new Error('synthetic network error');
        if (response?.status) return reply(rawUrl, response.body ?? {}, { status: response.status });
        if (response) {
          if (response.success === true) detail.booleanRegistration = 1;
          return reply(rawUrl, response);
        }
        detail.booleanRegistration = 1;
        return reply(rawUrl, { success: true, message: 'synthetic official reply' });
      }
    }
  };
  const actions = createYouthActions({
    withSchoolContext: async (cb) => cb(context),
    now: () => NOW,
    verifyAttempts: 1,
    verifyDelayMs: 0
  });
  return { actions, posts, detail, optionsCalls: () => optionsCalls };
}

function approvalStub({ answers = ['13900000000'], decision = 'approved', askFields = undefined } = {}) {
  const calls = { fields: [], decisions: [] };
  const approve = async (operation, details) => {
    calls.decisions.push({ operation, details });
    return decision;
  };
  if (askFields !== undefined) approve.askFields = askFields;
  else approve.askFields = async (title, fields) => {
    calls.fields.push({ title, fields: fields.map((field) => ({ ...field })) });
    return answers;
  };
  return { approve, calls };
}

test('missing, malformed or unsupported registration schemas fall back to the official portal without posting', async () => {
  const cases = [
    { name: 'http failure', spec: { status: 500, body: { success: false } } },
    { name: 'rejected query', spec: { body: { success: false, message: 'nope' } } },
    { name: 'non-array result', spec: { body: { success: true, result: { phone: '手机' } } } },
    { name: 'empty options', spec: { body: { success: true, result: [] } } },
    { name: 'too many options', spec: Array.from({ length: 7 }, (_, i) => ({ value: `f${i}`, text: `字段${i}` })) },
    { name: 'duplicate key', spec: [{ value: 'phone', text: '手机' }, { value: 'phone', text: '手机' }] },
    { name: 'unknown key', spec: [{ value: 'nickname', text: '昵称' }] },
    { name: 'college key with wrong label', spec: [{ value: 'college', text: '手机' }] },
    { name: 'classes key with wrong label', spec: [{ value: 'classes', text: '手机' }] },
    { name: 'picUrls not text', spec: [{ value: 'picUrls', text: 123 }] },
    { name: 'picUrls empty item', spec: [{ value: 'picUrls', text: 'group1/M00/AB/CD/a.png,' }] },
    { name: 'picUrls bad origin', spec: [{ value: 'picUrls', text: 'https://example.org/login/group1/M00/AB/CD/a.png' }] },
    { name: 'picUrls http', spec: [{ value: 'picUrls', text: 'http://young.ustc.edu.cn/login/group1/M00/AB/CD/a.png' }] },
    { name: 'picUrls query', spec: [{ value: 'picUrls', text: '/login/group1/M00/AB/CD/a.png?x=1' }] },
    { name: 'picUrls bad extension', spec: [{ value: 'picUrls', text: 'group1/M00/AB/CD/a.svg' }] },
    { name: 'picUrls too many', spec: [{ value: 'picUrls', text: Array.from({ length: 11 }, (_, i) => `group1/M00/AB/CD/a${i}.png`).join(',') }] },
    { name: 'label empty after cleaning', spec: [{ value: 'phone', text: ' \n\t ' }] }
  ];
  for (const { name, spec } of cases) {
    const { actions, posts } = formHarness({
      optionsProvider: () => {
        if (spec && typeof spec === 'object' && !Array.isArray(spec) && ('body' in spec || 'status' in spec)) return spec;
        return Array.isArray(spec) ? spec : { body: spec };
      },
      detail: { needSignInfo: '1' }
    });
    const result = await actions.prepareEnroll({ itemId: ITEM_ID });
    assert.equal(result.state, 'requires_portal_form', name);
    assert.equal(result.requestSent, false, name);
    assert.equal(result.message, '该活动需要填写额外报名信息，请前往青春科大官网手动填写提交。', name);
    assert.equal(result.itemId, ITEM_ID, name);
    assert.deepEqual(parseLocalResultLink(result.review.url), { youthId: ITEM_ID }, name);
    assert.equal(result.portal.url, SIGNUP_PORTAL, name);
    assert.deepEqual(posts, [], name);
  }
});

test('desktop form plans still fall back to the portal because answers are only collected in-chat', async () => {
  const { actions, posts } = formHarness();
  const result = await actions.prepareEnroll({ itemId: ITEM_ID, channel: 'desktop' });
  assert.equal(result.state, 'requires_portal_form');
  assert.equal(result.requestSent, false);
  assert.equal(result.portal.url, SIGNUP_PORTAL);
  assert.deepEqual(posts, []);
});

test('accepted standard keys, images and lengths submit the exact answers and keep them out of the result and official errors', async () => {
  const images = [
    'group1/M00/AB/CD/guide.png',
    'https://young.ustc.edu.cn/login/group2/M01/EF/01/poster.JPG'
  ];
  const options = [
    { value: 'picUrls', text: images.join(',') },
    { value: 'collegeName', text: '院系' },
    { value: 'classesName', text: '班级' },
    { value: 'phone', text: '手机' },
    { value: 'email', text: '电子邮箱' },
    { value: 'remarks', text: '备注' }
  ];
  const remark = '合'.repeat(50);
  const answers = ['物理学院', '1班', '13900000000', 'owner@example.edu.cn', remark];
  const { approve, calls } = approvalStub({ answers });
  const { actions, posts } = formHarness({
    options,
    detail: { pid: 's'.repeat(32), holdStart: undefined }
  });
  const draft = await actions.prepareEnroll({ itemId: ITEM_ID });
  assert.equal(draft.state, 'ready');
  assert.equal(draft.hasForm, true);
  assert.deepEqual(draft.instructionImages, [
    'https://young.ustc.edu.cn/login/group1/M00/AB/CD/guide.png',
    'https://young.ustc.edu.cn/login/group2/M01/EF/01/poster.JPG'
  ]);
  assert.match(draft.message, /campus_submit_youth_action/);
  assert.match(draft.message, /Ask/);
  assert.doesNotMatch(JSON.stringify(draft), /owner@example|13900000000|物理学院/);
  assert.equal(draft.plan.seriesKey, 's'.repeat(32));

  const outcome = await actions.confirm({ planId: draft.planId }, approve, new AbortController().signal);
  assert.equal(outcome.state, 'verified');
  assert.equal(outcome.requestSent, true);
  assert.equal(outcome.accepted, true);
  assert.equal(outcome.verifiedAt, NOW);
  assert.equal(outcome.action, 'enroll');
  assert.equal(outcome.plan.itemId, ITEM_ID);
  assert.equal(outcome.plan.title, '合成活动');
  assert.equal(outcome.plan.holdStart, '2026-12-21 14:00:00');
  assert.equal(outcome.plan.holdEnd, '2026-12-21 16:00:00');
  assert.equal(calls.fields.length, 1);
  assert.deepEqual(calls.fields[0].fields.map((field) => field.key), ['collegeName', 'classesName', 'phone', 'email', 'remarks']);
  assert.deepEqual(posts.map((entry) => entry.payload), [{
    collegeName: '物理学院',
    classesName: '1班',
    phone: '13900000000',
    email: 'owner@example.edu.cn',
    remarks: remark,
    _t: NOW
  }]);
  assert.equal(new URL(posts[0].url).pathname.endsWith(`/enter/${ITEM_ID}`), true);
  assert.match(calls.decisions[0].details, /13900000000/);
  assert.match(calls.decisions[0].details, new RegExp(remark));
  assert.doesNotMatch(JSON.stringify(outcome), /owner@example|13900000000|物理学院|synthetic official reply/);

  const rejected = formHarness({
    options,
    postHandler: () => ({ success: false, message: '手机号 13900000000 或邮箱 owner@example.edu.cn 被拒绝' })
  });
  const rejectedDraft = await rejected.actions.prepareEnroll({ itemId: ITEM_ID });
  const rejectedOutcome = await rejected.actions.confirm({ planId: rejectedDraft.planId }, approvalStub({ answers }).approve, new AbortController().signal);
  assert.equal(rejectedOutcome.state, 'rejected');
  assert.equal(rejectedOutcome.requestSent, true);
  assert.equal(rejectedOutcome.message, '平台未接受本次报名，请核对填写信息。');
  assert.doesNotMatch(JSON.stringify(rejectedOutcome), /13900000000|owner@example/);
});

test('all supported college and class keys are accepted with their official labels', async () => {
  const accepted = [
    ...['college', 'collegeName', 'departmentName'].map((key) => ({ key, label: '院系' })),
    ...['classes', 'classesName', 'className'].map((key) => ({ key, label: '班级' }))
  ];
  for (const { key, label } of accepted) {
    const { actions } = formHarness({ options: [{ value: key, text: label }] });
    const draft = await actions.prepareEnroll({ itemId: ITEM_ID });
    assert.equal(draft.state, 'ready', `${key}:${label}`);
    assert.equal(draft.hasForm, true, `${key}:${label}`);
  }
});

test('answer validation rejects bad phone, email, control characters and overlong values without posting or echoing them', async () => {
  const options = [
    { value: 'phone', text: '手机' },
    { value: 'email', text: '邮箱' },
    { value: 'remarks', text: '备注' },
    { value: 'college', text: '院系' }
  ];
  const baseline = ['13900000000', 'owner@example.edu.cn', '普通备注', '物理学院'];
  const longEmail = `${'a'.repeat(64)}@${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(61)}`;
  assert.equal(longEmail.length, 254);
  const invalid = [
    { name: 'empty phone', index: 0, value: '' },
    { name: 'short phone', index: 0, value: '1390000000' },
    { name: 'long phone', index: 0, value: '139000000001' },
    { name: 'phone prefix', index: 0, value: '23900000000' },
    { name: 'phone spaces', index: 0, value: '139 0000 0000' },
    { name: 'phone control', index: 0, value: '13900000000\n' },
    { name: 'email no dot', index: 1, value: 'owner@example' },
    { name: 'email double at', index: 1, value: 'owner@@example.cn' },
    { name: 'email spaces', index: 1, value: 'owner @example.cn' },
    { name: 'email 255', index: 1, value: `${longEmail}x` },
    { name: 'remarks 51', index: 2, value: '合'.repeat(51) },
    { name: 'remarks control', index: 2, value: '备注\u0007' },
    { name: 'college 255', index: 3, value: '院'.repeat(255) },
    { name: 'college control', index: 3, value: '院系\u001b' }
  ];
  for (const { name, index, value } of invalid) {
    const answers = [...baseline];
    answers[index] = value;
    const { actions, posts } = formHarness({ options });
    const draft = await actions.prepareEnroll({ itemId: ITEM_ID });
    assert.equal(draft.state, 'ready', name);
    const outcome = await actions.confirm({ planId: draft.planId }, approvalStub({ answers }).approve, new AbortController().signal);
    assert.equal(outcome.state, 'invalid', name);
    assert.equal(outcome.requestSent, false, name);
    assert.equal(posts.length, 0, name);
    if (value) assert.doesNotMatch(JSON.stringify(outcome), new RegExp(value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), name);
  }

  // The same plan remains usable after an invalid answer, and the boundary
  // lengths (email 254, remarks 50, college 254) are accepted.
  const { actions, posts } = formHarness({ options });
  const draft = await actions.prepareEnroll({ itemId: ITEM_ID });
  const invalidOutcome = await actions.confirm({ planId: draft.planId }, approvalStub({ answers: ['bad', baseline[1], baseline[2], baseline[3]] }).approve, new AbortController().signal);
  assert.equal(invalidOutcome.state, 'invalid');
  assert.equal(posts.length, 0);
  const boundary = [baseline[0], longEmail, '合'.repeat(50), '院'.repeat(254)];
  const verified = await actions.confirm({ planId: draft.planId }, approvalStub({ answers: boundary }).approve, new AbortController().signal);
  assert.equal(verified.state, 'verified');
  assert.equal(posts.length, 1);
  assert.deepEqual(posts[0].payload, {
    phone: boundary[0],
    email: boundary[1],
    remarks: boundary[2],
    college: boundary[3],
    _t: NOW
  });
});

test('schema changes between preparation and confirmation are rejected before any post', async () => {
  const baseOptions = [
    { value: 'picUrls', text: 'group1/M00/AB/CD/guide.png' },
    { value: 'phone', text: '手机' },
    { value: 'remarks', text: '备注' }
  ];
  const variants = [
    { name: 'label changed', next: [baseOptions[0], baseOptions[1], { value: 'remarks', text: '新备注' }] },
    { name: 'key changed', next: [baseOptions[0], baseOptions[1], { value: 'email', text: '备注' }] },
    { name: 'field removed', next: [baseOptions[0], baseOptions[1]] },
    { name: 'field added', next: [...baseOptions, { value: 'email', text: '邮箱' }] },
    { name: 'image changed', next: [{ value: 'picUrls', text: 'group1/M00/AB/CD/other.png' }, baseOptions[1], baseOptions[2]] },
    { name: 'image removed', next: [baseOptions[1], baseOptions[2]] },
    { name: 'field order changed', next: [baseOptions[0], baseOptions[2], baseOptions[1]] },
    { name: 'query failed', next: { status: 500, body: { success: false } } }
  ];
  for (const { name, next } of variants) {
    const { actions, posts } = formHarness({ options: baseOptions, optionsProvider: (call) => (call === 1 ? baseOptions : next) });
    const draft = await actions.prepareEnroll({ itemId: ITEM_ID });
    assert.equal(draft.state, 'ready', name);
    const outcome = await actions.confirm({ planId: draft.planId }, approvalStub({ answers: ['13900000000', 'x'] }).approve, new AbortController().signal);
    assert.equal(outcome.state, 'state_changed', name);
    assert.equal(outcome.reason, 'state_changed', name);
    assert.equal(outcome.requestSent, false, name);
    assert.deepEqual(posts, [], name);
  }

  for (const [name, mutate] of [
    ['needSignInfo cleared', (harness) => { harness.detail.needSignInfo = '0'; }],
    ['title changed', (harness) => { harness.detail.itemName = '改名活动'; }]
  ]) {
    const harness = formHarness({ options: baseOptions });
    const draft = await harness.actions.prepareEnroll({ itemId: ITEM_ID });
    mutate(harness);
    const outcome = await harness.actions.confirm({ planId: draft.planId }, approvalStub({ answers: ['13900000000', 'x'] }).approve, new AbortController().signal);
    assert.equal(outcome.state, 'state_changed', name);
    assert.deepEqual(harness.posts, [], name);
  }
});

test('declined, skipped, missing-provider and aborted form flows never post and never echo answers', async () => {
  const options = [{ value: 'phone', text: '手机' }, { value: 'remarks', text: '备注' }];
  const secret = 'synthetic-private-answer';

  // No Ask provider on the approval function: fail closed.
  {
    const { actions, posts } = formHarness({ options });
    const draft = await actions.prepareEnroll({ itemId: ITEM_ID });
    const outcome = await actions.confirm({ planId: draft.planId }, async () => 'approved');
    assert.equal(outcome.state, 'cancelled');
    assert.equal(outcome.requestSent, false);
    assert.deepEqual(posts, []);
  }

  // An Ask provider that returns nothing cancels; a truncated answer array is
  // rejected as incomplete. Neither posts.
  for (const [askFields, expectedState] of [
    [async () => null, 'cancelled'],
    [async () => [], 'invalid'],
    [async () => ['13900000000'], 'invalid']
  ]) {
    const { actions, posts } = formHarness({ options });
    const draft = await actions.prepareEnroll({ itemId: ITEM_ID });
    const approve = async () => 'approved';
    approve.askFields = askFields;
    const outcome = await actions.confirm({ planId: draft.planId }, approve, new AbortController().signal);
    assert.equal(outcome.state, expectedState);
    assert.equal(outcome.requestSent, false);
    assert.deepEqual(posts, []);
  }

  // Valid answers followed by a refused or unavailable final confirmation.
  for (const decision of ['cancelled', 'unavailable', 'read_only']) {
    const { approve } = approvalStub({ answers: ['13900000000', secret], decision });
    const { actions, posts } = formHarness({ options });
    const draft = await actions.prepareEnroll({ itemId: ITEM_ID });
    const outcome = await actions.confirm({ planId: draft.planId }, approve, new AbortController().signal);
    assert.equal(outcome.state, decision);
    assert.equal(outcome.requestSent, false);
    assert.deepEqual(posts, []);
    assert.doesNotMatch(JSON.stringify(outcome), new RegExp(secret));
  }

  // A pre-aborted signal makes conversationApproval's askFields skip the Ask
  // prompt and return null; no request is sent.
  {
    const asked = [];
    const approve = conversationApproval({ get(key) {
      if (key === 'userQuestions') return { async ask({ questions }) {
        asked.push(questions);
        return { answers: questions.map(({ id }) => ({ id, selected: [], custom: '13900000000' })) };
      } };
    } }, { agent: { session: { header: {} } } });
    const { actions, posts } = formHarness({ options });
    const draft = await actions.prepareEnroll({ itemId: ITEM_ID });
    const controller = new AbortController();
    controller.abort();
    const outcome = await actions.confirm({ planId: draft.planId }, approve, controller.signal);
    assert.equal(outcome.state, 'cancelled');
    assert.equal(outcome.requestSent, false);
    assert.deepEqual(asked, []);
    assert.deepEqual(posts, []);
  }
});

test('approval askFields trims answers, rejects wrong shapes and skips subagents or missing providers', async () => {
  const calls = [];
  const service = {
    async ask({ questions }) {
      calls.push(questions);
      return {
        answers: questions.map(({ id }, index) => ({
          id,
          selected: index === 1 ? ['extra'] : [],
          custom: index === 0 ? '  13900000000  ' : index === 1 ? 'ignored' : 'value'
        }))
      };
    }
  };
  const approve = conversationApproval({ get(key) { return key === 'userQuestions' ? service : undefined; } },
    { agent: { session: { header: {} } } });
  const fields = [{ key: 'phone', label: '手机' }, { key: 'email', label: '邮箱' }, { key: 'remarks', label: '备注' }];
  const title = '合成活动\n标题';
  const answers = await approve.askFields(title, fields, new AbortController().signal);
  assert.deepEqual(answers, ['13900000000', '', 'value']);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].map((question) => question.id), ['signup_0', 'signup_1', 'signup_2']);
  assert.equal(calls[0][0].header, '二课报名');
  assert.equal(calls[0][0].question, '请填写：手机');
  assert.match(calls[0][0].detail, /合成活动\\n标题/);
  assert.match(calls[0][0].detail, /勿填密码、验证码或密钥/);

  const short = conversationApproval({ get(key) {
    return key === 'userQuestions' ? { async ask() { return { answers: [{ id: 'signup_0', selected: [], custom: 'x' }] }; } } : undefined;
  } }, { agent: { session: { header: {} } } });
  assert.equal(await short.askFields(title, fields, new AbortController().signal), null);

  const throwing = conversationApproval({ get(key) {
    return key === 'userQuestions' ? { async ask() { throw new Error('provider failed'); } } : undefined;
  } }, { agent: { session: { header: {} } } });
  assert.equal(await throwing.askFields(title, fields, new AbortController().signal), null);

  let subagentAsked = false;
  const subagent = conversationApproval({ get(key) {
    return key === 'userQuestions' ? { async ask() { subagentAsked = true; return { answers: [] }; } } : undefined;
  } }, { agent: { session: { header: { origin: 'subagent' } } } });
  assert.equal(await subagent.askFields(title, fields, new AbortController().signal), null);
  assert.equal(subagentAsked, false);

  const noService = conversationApproval({ get() { return undefined; } }, { agent: { session: { header: {} } } });
  assert.equal(await noService.askFields(title, fields, new AbortController().signal), null);

  const controller = new AbortController();
  controller.abort();
  let abortedAsked = false;
  const aborted = conversationApproval({ get(key) {
    return key === 'userQuestions' ? { async ask() { abortedAsked = true; return { answers: [] }; } } : undefined;
  } }, { agent: { session: { header: {} } } });
  assert.equal(await aborted.askFields(title, fields, controller.signal), null);
  assert.equal(abortedAsked, false);
});

test('instruction images are capped at ten, validated against the official path, and absent without a form', async () => {
  const ten = Array.from({ length: 10 }, (_, i) => `group1/M00/AB/CD/guide${i}.png`);
  {
    const { actions, posts } = formHarness({
      options: [
        { value: 'picUrls', text: ten.join(',') },
        { value: 'phone', text: '手机' }
      ]
    });
    const draft = await actions.prepareEnroll({ itemId: ITEM_ID });
    assert.equal(draft.state, 'ready');
    assert.equal(draft.hasForm, true);
    assert.equal(draft.instructionImages.length, 10);
    assert.equal(draft.instructionImages[0], 'https://young.ustc.edu.cn/login/group1/M00/AB/CD/guide0.png');
    assert.match(draft.instructionImages[0], /^https:\/\/young\.ustc\.edu\.cn\/login\/group1\/M00\/AB\/CD\/guide0\.png$/);
    assert.deepEqual(posts, []);
  }
  {
    const { actions } = formHarness({
      options: [{ value: 'phone', text: '手机' }],
      detail: { needSignInfo: '0' }
    });
    const draft = await actions.prepareEnroll({ itemId: ITEM_ID });
    assert.equal(draft.state, 'ready');
    assert.equal('hasForm' in draft, false);
    assert.equal('instructionImages' in draft, false);
  }
  {
    const { actions, posts } = formHarness({
      detail: { needSignInfo: '1', marathon: '1' },
      options: [{ value: 'phone', text: '手机' }]
    });
    const draft = await actions.prepareEnroll({ itemId: ITEM_ID });
    assert.equal(draft.state, 'requires_portal_form');
    assert.equal(draft.message, '该活动需要填写额外报名信息和马拉松参赛资料，请前往青春科大官网手动填写提交。');
    assert.deepEqual(posts, []);
  }
});
