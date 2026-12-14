import assert from 'node:assert/strict';
import test from 'node:test';

import { createYouthActions } from '../src/youth-actions.mjs';
import { YOUTH_SERVICE } from '../src/youth.mjs';
import { parseLocalResultLink, youthActivityLink } from '../src/result-links.mjs';

const ACCESS_TOKEN = 'synthetic-access-token-0123456789abcdef';
const TICKET = 'ST-synthetic-ticket-123456';
const NOW = Date.parse('2026-12-03T10:00:00+08:00');
const ITEM_ID = 'f'.repeat(32);
const SIGN_INFO_MESSAGE = '该活动需要填写额外报名信息，请前往青春科大官网手动填写提交。';
const MARATHON_MESSAGE = '该活动需要填写马拉松参赛资料，请前往青春科大官网手动填写提交。';
const BOTH_MESSAGE = '该活动需要填写额外报名信息和马拉松参赛资料，请前往青春科大官网手动填写提交。';

function reply(url, body, { status = 200, headers = {} } = {}) {
  return {
    status: () => status,
    url: () => url,
    headers: () => headers,
    text: async () => JSON.stringify(body)
  };
}

function activity(overrides = {}) {
  return {
    id: ITEM_ID,
    itemName: '活动标题',
    itemCategory: '0',
    applyStatus: 26,
    examineStatus: 10,
    needSignInfo: '0',
    marathon: 0,
    peopleNum: 100,
    applyNum: 10,
    applySt: '2026-12-01 10:00:00',
    applyEt: '2026-12-20 14:00:00',
    ...overrides
  };
}

// The only upstream reads are the detail and the owner's enrolled list; any
// POST would mean the action tried to enroll on the owner's behalf.
function harness(detail) {
  const posts = [];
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
          return reply(rawUrl, { success: true, result: detail });
        }
        if (url.pathname.endsWith('/item/scParticipateItem/list')) {
          return reply(rawUrl, { success: true, result: { records: [], total: 0 } });
        }
        assert.fail(`unexpected GET ${rawUrl}`);
      },
      async post(rawUrl) {
        posts.push(rawUrl);
        return reply(rawUrl, { success: true, message: '报名成功,请等待系统处理' });
      }
    }
  };
  const actions = createYouthActions({
    withSchoolContext: async (cb) => cb(context),
    now: () => NOW,
    verifyAttempts: 1,
    verifyDelayMs: 0
  });
  return { actions, posts };
}

test('an activity needing extra enrollment information is refused with the item id, its title and no request', async () => {
  const { actions, posts } = harness(activity({ itemName: '  蜗壳\n文化节  ', needSignInfo: '1' }));

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const result = await actions.prepareEnroll({ itemId: ITEM_ID });
    assert.equal(result.state, 'requires_portal_form');
    assert.equal(result.requestSent, false);
    assert.equal(result.itemId, ITEM_ID);
    assert.equal(result.title, '蜗壳 文化节');
    assert.deepEqual(parseLocalResultLink(result.review.url), { youthId: ITEM_ID });
    assert.equal(result.portal.url, `${YOUTH_SERVICE}myproject/SignUp`);
    assert.equal(result.message, SIGN_INFO_MESSAGE);
    assert.equal(result.untrustedContent, true);
  }
  assert.deepEqual(posts, []);
});

test('the portal-form gate accepts true, 1 and "1" for either upstream flag and names what must be filled in', async () => {
  for (const flag of [true, 1, '1']) {
    const signInfo = harness(activity({ needSignInfo: flag }));
    const signInfoResult = await signInfo.actions.prepareEnroll({ itemId: ITEM_ID });
    assert.equal(signInfoResult.state, 'requires_portal_form');
    assert.equal(signInfoResult.message, SIGN_INFO_MESSAGE);
    assert.equal(signInfoResult.requestSent, false);
    assert.equal(signInfoResult.itemId, ITEM_ID);
    assert.equal(signInfoResult.title, '活动标题');
    assert.deepEqual(signInfo.posts, []);

    const marathon = harness(activity({ marathon: flag }));
    const marathonResult = await marathon.actions.prepareEnroll({ itemId: ITEM_ID });
    assert.equal(marathonResult.state, 'requires_portal_form');
    assert.equal(marathonResult.message, MARATHON_MESSAGE);
    assert.equal(marathonResult.requestSent, false);
    assert.equal(marathonResult.itemId, ITEM_ID);
    assert.equal(marathonResult.title, '活动标题');
    assert.deepEqual(marathon.posts, []);
  }

  const both = harness(activity({ needSignInfo: true, marathon: '1' }));
  assert.equal((await both.actions.prepareEnroll({ itemId: ITEM_ID })).message, BOTH_MESSAGE);
  assert.deepEqual(both.posts, []);
});

test('flags that are not set leave the ordinary eligibility checks in charge', async () => {
  for (const flag of [0, '0', false, null, undefined, 2]) {
    const { actions, posts } = harness(activity({ needSignInfo: flag, marathon: flag, applyStatus: 28 }));
    const result = await actions.prepareEnroll({ itemId: ITEM_ID });
    assert.equal(result.state, 'not_eligible');
    assert.equal(result.requestSent, false);
    assert.equal(result.itemId, ITEM_ID);
    assert.deepEqual(posts, []);
  }
});

test('activity links only identify a single activity and cannot encode actions', () => {
  for (const id of ['../school', 'a?confirm=1', 'a/b', '', 'x'.repeat(129)]) assert.equal(youthActivityLink(id), null);
  for (const url of ['https://ustc-campus.invalid/youth/a?confirm=1', 'https://ustc-campus.invalid/youth/a#cancel',
    'https://example.com/youth/abc', 'https://ustc-campus.invalid/youth/a%2fb']) assert.equal(parseLocalResultLink(url), null);
});

test('the blocked title is the cleaned upstream title and is omitted when upstream has none', async () => {
  const long = '讲'.repeat(250);
  const titled = harness(activity({ itemName: `恶意\u0007标题\r\n${long}`, needSignInfo: true }));
  const result = await titled.actions.prepareEnroll({ itemId: ITEM_ID });
  assert.equal(result.state, 'requires_portal_form');
  assert.ok(result.title.startsWith('恶意 标题 讲'));
  assert.ok(result.title.length <= 200);
  assert.equal(result.message, SIGN_INFO_MESSAGE);

  const untitled = harness(activity({ itemName: '   ', needSignInfo: true }));
  const bare = await untitled.actions.prepareEnroll({ itemId: ITEM_ID });
  assert.equal(bare.state, 'requires_portal_form');
  assert.equal('title' in bare, false);
  assert.equal(bare.message, SIGN_INFO_MESSAGE);
  assert.deepEqual(untitled.posts, []);
});
