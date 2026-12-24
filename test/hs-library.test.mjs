import assert from 'node:assert/strict';
import test from 'node:test';

import { createHsLibrary } from '../src/hs-library.mjs';

const NOW = Date.parse('2026-12-03T10:00:00+08:00');
const SELF_ID = 'PB24000001';
const FRIEND_ID = 'PB24000002';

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

function createHarness({ loggedInInitially = false, postMode = 'ok', verifyLag = 0, userAccount = SELF_ID } = {}) {
  const posts = [];
  const state = {
    authenticated: loggedInInitially,
    userAccount,
    verifyPolls: 0,
    history: [
      {
        appointmentId: 9001,
        dateName: '2026-12-04',
        startTime: '09:00',
        endTime: '11:00',
        partionName: '单人研讨室',
        resourceName: '510B',
        appointmentState: 3
      },
      {
        appointmentId: 9002,
        dateName: '2026-12-01',
        startTime: '09:00',
        endTime: '11:00',
        partionName: '单人研讨室',
        resourceName: '511B',
        appointmentState: 7
      }
    ],
    rooms38: [
      {
        resID: 875,
        resName: '510B',
        resNameShow: '510B',
        buildName: '单人研讨室',
        partitionID: 38,
        specifications: '单人',
        peopleNumber: 1,
        CanUse: 1,
        appointmentPower: 1,
        used: 2,
        isteam: null,
        mapID: null,
        administratorsID: '[{"userId":"06738","userName":"STAFF_SECRET_NAME"}]',
        reservationDateModel: [{ startTime: '2026-12-03 18:00:00', endTime: '2026-12-03 21:00:00' }]
      },
      {
        resID: 876,
        resName: '511B',
        resNameShow: '511B',
        buildName: '单人研讨室',
        partitionID: 38,
        specifications: '单人',
        peopleNumber: 1,
        CanUse: 1,
        appointmentPower: 1,
        used: 3,
        isteam: null,
        mapID: null,
        reservationDateModel: []
      }
    ],
    rooms39: [
      {
        resID: 879,
        resName: '501A',
        resNameShow: '501A',
        buildName: '小型研讨室',
        partitionID: 39,
        specifications: '小',
        peopleNumber: 2,
        CanUse: 1,
        appointmentPower: 1,
        used: 2,
        isteam: null,
        mapID: null,
        reservationDateModel: []
      }
    ],
    roomsSeat: [
      {
        resID: 950,
        resName: 'GT-A 404',
        resNameShow: 'GT-A 404 团队',
        buildName: '寰宇光影空间',
        partitionID: 56,
        CanUse: 1,
        appointmentPower: 1,
        used: 2,
        isteam: 2,
        mapID: 36,
        reservationDateModel: []
      }
    ]
  };

  const context = {
    request: {
      async get(rawUrl) {
        const url = new URL(rawUrl);
        if (url.hostname === 'passport.ustc.edu.cn') {
          assert.equal(url.searchParams.get('renew'), null, 'CAS login must not force renew=true');
          return redirect('http://hs.lib.ustc.edu.cn/account/Login?ticket=ST-hs-123');
        }
        if (url.hostname === 'hs.lib.ustc.edu.cn' && url.pathname === '/account/Login') {
          state.authenticated = true;
          return redirect('https://hs.lib.ustc.edu.cn/appointment/comAppointment');
        }
        if (url.hostname === 'hs.lib.ustc.edu.cn' && url.pathname === '/appointment/comAppointment') {
          return reply(rawUrl, { body: '<html>SPA</html>' });
        }
        if (url.pathname === '/desktopAppointment/getUserAccount') {
          if (!state.authenticated) {
            return reply(rawUrl, { body: { message: false, content: '用户没有登陆' } });
          }
          return reply(rawUrl, {
            body: { message: true, content: { userName: 'PRIVATE_NAME', userPicture: null, userAccount: state.userAccount } }
          });
        }
        if (!state.authenticated) {
          return reply(rawUrl, { body: { message: false, content: '用户没有登陆' } });
        }
        if (url.pathname === '/basemanage/selAppointPartiresGroup') {
          return reply(rawUrl, {
            body: {
              message: true,
              content: [
                { id: 1, resgroupName: '学习空间' },
                { id: 7, resgroupName: '寰宇光影空间<br/>GT-A 404' }
              ]
            }
          });
        }
        if (url.pathname === '/desktopAppointment/getAppointmentPartion') {
          const gid = url.searchParams.get('resgroupId');
          const content = gid === '1'
            ? [
              { PartionID: 38, PartionName: '单人研讨室', MapID: -1, SpaceIntroduction: '可容纳1人' },
              { PartionID: 39, PartionName: '小型研讨室', MapID: -1, SpaceIntroduction: '可容纳4人' }
            ]
            : [{ PartionID: 56, PartionName: '寰宇光影空间', MapID: 36, SpaceIntroduction: '' }];
          return reply(rawUrl, { body: { message: true, content } });
        }
        if (url.pathname === '/desktopAppointment/getAppointmentDateNew') {
          const pid = Number(url.searchParams.get('PartionID'));
          const leastOrders = pid === 39 ? 1 : pid === 56 ? 5 : 0;
          return reply(rawUrl, {
            body: {
              message: true,
              content: {
                AppointmentDateList: [
                  { dateName: '2026-12-03' },
                  { dateName: '2026-12-04' },
                  { dateName: '2026-12-05' }
                ],
                startTime: '07:00',
                endTime: '23:00',
                BookingPeriod: 4,
                AppointDaysCount: 2,
                orderTime: 10,
                leastOrders,
                earlySign: 5,
                lateSign: 30,
                needAudit: 0,
                canAppointNum: 10,
                SpaceIntroduction: pid === 38 ? '可容纳1人' : '可容纳多人'
              }
            }
          });
        }
        if (url.pathname === '/desktopAppointment/getAppointmentSpaces') {
          const pid = Number(url.searchParams.get('PartionID'));
          if (pid === 38) return reply(rawUrl, { body: { message: true, content: { ResInfoModelLis: state.rooms38, leastOrders: 0 } } });
          if (pid === 39) return reply(rawUrl, { body: { message: true, content: { ResInfoModelLis: state.rooms39, leastOrders: 1 } } });
          return reply(rawUrl, { body: { message: true, content: { ResInfoModelLis: state.roomsSeat, leastOrders: 5, mapUrl: '../../map.png' } } });
        }
        if (url.pathname === '/basemanage/searchUserFromAllUserLists') {
          const key = url.searchParams.get('searchKey');
          const content = key === FRIEND_ID ? [{ userId: FRIEND_ID, userName: 'PARTNER_PRIVATE_NAME' }] : [];
          return reply(rawUrl, { body: { message: true, content: { content, total: content.length } } });
        }
        if (url.pathname === '/desktopAppointment/getAppointmentHistory') {
          state.verifyPolls += 1;
          return reply(rawUrl, {
            body: { message: true, content: { userRecordsList: state.history, total: state.history.length } }
          });
        }
        assert.fail(`unexpected GET ${rawUrl}`);
      },
      async post(rawUrl, options = {}) {
        const url = new URL(rawUrl);
        assert.match(String(options.headers?.['content-type'] ?? ''), /application\/x-www-form-urlencoded/);
        const params = new URLSearchParams(options.data);
        const form = Object.fromEntries(params.entries());
        posts.push({ path: url.pathname, form });
        if (postMode === 'network_error') {
          throw new Error('socket hang up');
        }
        if (url.pathname === '/desktopAppointment/affirmAppointment') {
          if (postMode === 'rejected') {
            return reply(rawUrl, { body: { message: true, content: [{ appointmentState: false, appointmentHint: '该时段与已有预约冲突' }] } });
          }
          if (verifyLag === 0) {
            state.history.unshift({
              appointmentId: 9010,
              dateName: form.dateName,
              startTime: form.startTime,
              endTime: form.endTime,
              partionName: form.PartionID === '39' ? '小型研讨室' : '单人研讨室',
              resourceName: form.resourceId === '879' ? '501A' : '510B',
              appointmentState: 3
            });
          }
          return reply(rawUrl, {
            body: {
              message: true,
              content: [{
                appointmentState: true,
                appointmentHint: '预约成功',
                dateName: form.dateName,
                startTime: form.startTime,
                endTime: form.endTime,
                earlySignTime: '13:55',
                lateSignTime: '14:30',
                partitionName: '单人研讨室',
                resourceName: form.resourceId === '879' ? '501A' : '510B'
              }]
            }
          });
        }
        if (url.pathname === '/desktopAppointment/appointmentCancelAppointment') {
          const target = state.history.find((h) => String(h.appointmentId) === form.appointmentId);
          if (target) target.appointmentState = 5;
          return reply(rawUrl, { body: { message: true, content: '取消成功' } });
        }
        assert.fail(`unexpected POST ${rawUrl}`);
      }
    }
  };

  const hs = createHsLibrary({
    withSchoolContext: async (cb) => cb(context),
    now: () => NOW,
    verifyAttempts: 2,
    verifyDelayMs: 0
  });
  return { hs, state, posts };
}

test('hs-library completes silent CAS SSO, cleans group names, and strips private fields & staff lists', async () => {
  const { hs } = createHarness({ loggedInInitially: false });
  const cats = await hs.categories();
  assert.equal(cats.state, 'ok');
  assert.equal(cats.groups[1].name, '寰宇光影空间 GT-A 404');

  const avail = await hs.availability({ groupId: 1, partitionId: 38, date: '2026-12-03' });
  assert.equal(avail.state, 'ok');
  assert.equal(avail.slotChecked, false);
  assert.equal(avail.queriedSlot, null);
  assert.match(avail.rules.ruleSummary, /开放时段 07:00–23:00/);
  assert.equal(avail.rooms[0].availableForSlot, null);
  assert.match(avail.rooms[0].statusText, /全天占用/);

  const availExplicit = await hs.availability({ groupId: 1, partitionId: 38, date: '2026-12-03', startTime: '14:00', endTime: '15:00' });
  assert.equal(availExplicit.slotChecked, true);
  assert.equal(availExplicit.queriedSlot.startTime, '14:00');
  assert.equal(availExplicit.rooms[0].availableForSlot, true);
  assert.equal(availExplicit.rooms[1].availableForSlot, false);
  assert.doesNotMatch(JSON.stringify(availExplicit), /STAFF_SECRET_NAME|06738|PRIVATE_NAME|PB24000001/);

  const hist = await hs.reservations();
  assert.equal(hist.state, 'ok');
  assert.equal(hist.items[0].stateText, '预约成功');
  assert.equal(hist.items[0].cancellable, true);
  assert.equal(hist.items[1].stateText, '已结束');
  assert.equal(hist.items[1].cancellable, false);
});

test('high-tech agenda excludes pending and cancelled bookings and refreshes after a cancellation', async () => {
  const { hs, state, posts } = createHarness({ loggedInInitially: true });
  state.history.push({ ...state.history[0], appointmentId: 9003, appointmentState: 12 });
  state.history.push({ ...state.history[0], appointmentId: 9004, appointmentState: 5 });
  const range = { from: '2026-12-04', through: '2026-12-04' };
  const synced = await hs.agenda(range);
  assert.deepEqual(synced.entries.map(({ id, startTime, endTime }) => [id, startTime, endTime]), [['library_hs_9001', '09:00', '11:00']]);
  state.history[0].appointmentState = 5;
  assert.deepEqual((await hs.agenda(range)).entries, []);
  assert.equal(posts.length, 0);
});

test('hs-library handles unauthenticated CAS form and third-party redirects without touching APIs', async () => {
  const unauthContext = {
    request: {
      async get(rawUrl) {
        const url = new URL(rawUrl);
        if (url.pathname === '/desktopAppointment/getUserAccount') {
          return reply(rawUrl, { body: { message: false, content: '用户没有登陆' } });
        }
        if (url.hostname === 'passport.ustc.edu.cn') {
          return reply(rawUrl, { body: '<html>统一身份认证登录</html>' });
        }
        assert.fail(`unexpected ${rawUrl}`);
      }
    }
  };
  const hsUnauth = createHsLibrary({ withSchoolContext: async (cb) => cb(unauthContext) });
  assert.equal((await hsUnauth.categories()).state, 'not_connected');

  const evilContext = {
    request: {
      async get(rawUrl) {
        const url = new URL(rawUrl);
        if (url.pathname === '/desktopAppointment/getUserAccount') {
          return reply(rawUrl, { body: { message: false, content: '用户没有登陆' } });
        }
        return redirect('https://evil.example/steal');
      }
    }
  };
  const hsEvil = createHsLibrary({ withSchoolContext: async (cb) => cb(evilContext) });
  assert.equal((await hsEvil.categories()).state, 'failure');
});

test('hs-library booking enforces rules, partner check, duplicate prevention, approval, form POST, and readback', async () => {
  const { hs, state, posts } = createHarness({ loggedInInitially: true });

  // Team/seat-map partition fails closed
  const teamBlocked = await hs.prepareBooking({
    groupId: 7,
    partitionId: 56,
    resId: 950,
    date: '2026-12-03',
    startTime: '14:00',
    endTime: '16:00'
  });
  assert.equal(teamBlocked.state, 'requires_portal_form');

  // Out-of-range date and >4h duration blocked
  assert.equal((await hs.prepareBooking({ groupId: 1, partitionId: 38, resId: 875, date: '2026-12-10', startTime: '14:00', endTime: '15:00' })).state, 'not_bookable');
  assert.equal((await hs.prepareBooking({ groupId: 1, partitionId: 38, resId: 875, date: '2026-12-03', startTime: '08:00', endTime: '14:00' })).state, 'not_bookable');

  // Occupied room blocked
  assert.equal((await hs.prepareBooking({ groupId: 1, partitionId: 38, resId: 876, date: '2026-12-03', startTime: '14:00', endTime: '15:00' })).state, 'not_bookable');

  // Duplicate active booking blocked
  assert.equal((await hs.prepareBooking({ groupId: 1, partitionId: 38, resId: 875, date: '2026-12-04', startTime: '09:00', endTime: '11:00' })).state, 'already_exists');

  // Small group room requiring 1 friend rejects missing or unknown friend
  assert.equal((await hs.prepareBooking({ groupId: 1, partitionId: 39, resId: 879, date: '2026-12-03', startTime: '14:00', endTime: '16:00', participants: [] })).state, 'invalid');
  assert.equal((await hs.prepareBooking({ groupId: 1, partitionId: 39, resId: 879, date: '2026-12-03', startTime: '14:00', endTime: '16:00', participants: ['UNKNOWN999'] })).state, 'invalid');

  // Valid group booking prepares & submits once with otherAppointees
  const plan = await hs.prepareBooking({
    groupId: 1,
    partitionId: 39,
    resId: 879,
    date: '2026-12-03',
    startTime: '14:00',
    endTime: '16:00',
    theme: '组会讨论',
    participants: [FRIEND_ID]
  });
  assert.equal(plan.state, 'ready');
  assert.equal(plan.requestSent, false);
  assert.doesNotMatch(JSON.stringify(plan), /PARTNER_PRIVATE_NAME|PB24000001/);

  const cancelled = await hs.confirm({ planId: plan.planId }, async () => 'cancelled');
  assert.equal(cancelled.state, 'cancelled');
  assert.equal(posts.length, 0);

  const verified = await hs.confirm({ planId: plan.planId }, async (op, details) => {
    assert.equal(op, 'hs_library_book');
    assert.match(details, /501A/);
    assert.match(details, /同伴 1 人/);
    return 'approved';
  });
  assert.equal(verified.state, 'verified');
  assert.equal(verified.reservation.appointmentId, 9010);
  assert.equal(verified.reservation.earlySignTime, '13:55');
  assert.equal(posts.length, 1);
  assert.equal(posts[0].form.userId, SELF_ID);
  assert.equal(posts[0].form.otherAppointees, FRIEND_ID);

  // Repeat confirm never re-POSTs
  assert.equal((await hs.confirm({ planId: plan.planId }, async () => assert.fail('must not re-prompt'))).state, 'verified');
  assert.equal(posts.length, 1);

  // Cancel non-cancellable fails closed
  assert.equal((await hs.prepareCancel({ appointmentId: 9002 })).state, 'not_cancellable');

  // Cancel active 9001 succeeds & verifies
  const cancelPlan = await hs.prepareCancel({ appointmentId: 9001 });
  assert.equal(cancelPlan.state, 'ready');
  const cancelDone = await hs.confirm({ planId: cancelPlan.planId }, async (op, details) => {
    assert.equal(op, 'hs_library_cancel');
    assert.match(details, /9001/);
    return 'approved';
  });
  assert.equal(cancelDone.state, 'verified');
  assert.equal(state.history.find((h) => h.appointmentId === 9001).appointmentState, 5);
  assert.equal(posts.length, 2);
});

test('hs-library records rejected responses and recovers uncertain submissions read-only via status()', async () => {
  const rejectedHarness = createHarness({ loggedInInitially: true, postMode: 'rejected' });
  const rPlan = await rejectedHarness.hs.prepareBooking({
    groupId: 1,
    partitionId: 38,
    resId: 875,
    date: '2026-12-03',
    startTime: '14:00',
    endTime: '16:00'
  });
  const rej = await rejectedHarness.hs.confirm({ planId: rPlan.planId }, async () => 'approved');
  assert.equal(rej.state, 'rejected');
  assert.match(rej.message, /冲突/);

  const netHarness = createHarness({ loggedInInitially: true, postMode: 'network_error' });
  const uPlan = await netHarness.hs.prepareBooking({
    groupId: 1,
    partitionId: 38,
    resId: 875,
    date: '2026-12-03',
    startTime: '14:00',
    endTime: '16:00'
  });
  const uncertain = await netHarness.hs.confirm({ planId: uPlan.planId }, async () => 'approved');
  assert.equal(uncertain.state, 'uncertain');
  assert.equal(uncertain.requestSent, true);
  assert.equal(netHarness.posts.length, 1);

  // Simulate delayed server commit visible on history readback
  netHarness.state.history.unshift({
    appointmentId: 9020,
    dateName: '2026-12-03',
    startTime: '14:00',
    endTime: '16:00',
    partionName: '单人研讨室',
    resourceName: '510B',
    appointmentState: 3
  });
  const recovered = await netHarness.hs.status({ planId: uPlan.planId });
  assert.equal(recovered.state, 'verified');
  assert.equal(recovered.reservation.appointmentId, 9020);
  assert.equal(netHarness.posts.length, 1, 'status recovery must be strictly read-only');
});

test('hs-library reports an accepted POST before readback confirms it and recovers via status', async () => {
  const harness = createHarness({ loggedInInitially: true, verifyLag: 10 });
  const plan = await harness.hs.prepareBooking({
    groupId: 1,
    partitionId: 38,
    resId: 875,
    date: '2026-12-03',
    startTime: '14:00',
    endTime: '16:00'
  });
  const pending = await harness.hs.confirm({ planId: plan.planId }, async () => 'approved');
  assert.equal(pending.state, 'reported');
  assert.equal(pending.accepted, true);
  assert.equal(pending.requestSent, true);
  assert.match(pending.message, /受理|复查/);
  assert.equal(harness.posts.length, 1);

  const before = await harness.hs.status({ planId: plan.planId });
  assert.equal(before.state, 'reported');
  assert.equal(before.accepted, true);
  assert.equal(harness.posts.length, 1);

  harness.state.history.unshift({
    appointmentId: 9030,
    dateName: '2026-12-03',
    startTime: '14:00',
    endTime: '16:00',
    partionName: '单人研讨室',
    resourceName: '510B',
    appointmentState: 3
  });
  const verified = await harness.hs.status({ planId: plan.planId });
  assert.equal(verified.state, 'verified');
  assert.equal(verified.accepted, true);
  assert.equal(verified.reservation.appointmentId, 9030);
  assert.equal(harness.posts.length, 1, 'status recovery must be strictly read-only');
});

test('hs-library supports booking directly by roomCode and cancelling by date + roomCode', async () => {
  const { hs, posts } = createHarness({ loggedInInitially: true });

  const plan = await hs.prepareBooking({
    roomCode: '510B',
    date: '2026-12-03',
    startTime: '14:00',
    endTime: '16:00'
  });
  assert.equal(plan.state, 'ready');
  assert.equal(plan.plan.roomCode, '510B');
  assert.equal(plan.plan.validMinutes, 15);
  assert.equal(typeof plan.plan.expiresAt, 'string');

  const done = await hs.confirm({ planId: plan.planId }, async () => 'approved');
  assert.equal(done.state, 'verified');
  assert.equal(posts.length, 1);

  const cancelByRoom = await hs.prepareCancel({ date: '2026-12-04', roomCode: '510B' });
  assert.equal(cancelByRoom.state, 'ready');
  assert.equal(cancelByRoom.plan.appointmentId, 9001);
});
