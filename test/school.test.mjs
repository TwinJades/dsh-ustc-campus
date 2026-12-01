import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  createSchool,
  SCHOOL_LOGIN_URL,
  SCHOOL_PROFILE_DIR,
  SCHOOL_SOURCE,
  SCHOOL_STATUS_FILE
} from '../src/school.mjs';

const INFO_URL = 'https://jw.ustc.edu.cn/for-std/course-table/info/123456';
const PASSPORT_URL = 'https://passport.ustc.edu.cn/login?service=https%3A%2F%2Fjw.ustc.edu.cn';
const DATA_PREFIX = 'https://jw.ustc.edu.cn/for-std/course-table/get-data?';
const PRINT_PREFIX = 'https://jw.ustc.edu.cn/for-std/course-table/semester/';

const DATA_URL = `${DATA_PREFIX}bizTypeId=7&semesterId=42&dataId=123456`;
const PRINT_URL = `${PRINT_PREFIX}42/print-data/123456?weekIndex=`;

const CONTEXT_HTML = `<!doctype html><html><body>
<select id="allSemesters">
  <option value="42" selected>2026 秋</option>
  <option value="41">2026 春</option>
</select>
<script>window.config = { bizTypeId: 7 };</script>
</body></html>`;

const LESSONS = {
  lessons: [
    { id: 1001, code: 'CS1001', course: { code: 'CS1001', nameZh: '秘密课程甲' } },
    { id: 1001, code: 'CS1001', course: { code: 'CS1001', nameZh: '秘密课程甲' } },
    { id: 1002, code: 'CS1002', course: { code: 'CS1002', nameZh: '秘密课程乙' } }
  ],
  weekIndices: [1, 2]
};
const ACTIVITIES = {
  studentTableVm: {
    activities: [
      { courseName: '秘密课程甲', room: '神秘教室', weekday: 5 },
      { courseName: '秘密课程乙', room: '另一间教室', weekday: 3 }
    ]
  }
};

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, message = 'condition not met', timeout = 2000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() >= deadline) assert.fail(message);
    await sleep(5);
  }
}

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-school-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function response(url, body, status = 200, headers = {}) {
  return {
    status,
    url: () => url,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
    headers: () => headers
  };
}

function redirect(location, status = 302) {
  return response(location, '', status, { location });
}

function fakePage({ start = SCHOOL_LOGIN_URL, gotoUrl = PASSPORT_URL, gotoError = null } = {}) {
  let url = start;
  let closed = false;
  return {
    gotos: [],
    async goto(target) {
      this.gotos.push(target);
      if (gotoError) throw gotoError;
      url = gotoUrl;
    },
    url: () => url,
    isClosed: () => closed,
    advance(next) { url = next; },
    close() { closed = true; },
    get closed() { return closed; }
  };
}

function fakeContext({ page = fakePage(), request = null, closeLog = [] } = {}) {
  let closed = false;
  return {
    page,
    request: request ?? { get: async () => { throw new Error('unexpected request'); } },
    pages: () => [page],
    async close() {
      if (closed) return;
      closed = true;
      closeLog.push('closed');
      page.close();
    },
    get closed() { return closed; }
  };
}

function mockRequest({ contextHtml = CONTEXT_HTML, contextUrl = INFO_URL, data = LESSONS, dataUrl, print = ACTIVITIES, printUrl, fail = null, calls = [] } = {}) {
  return {
    async get(url) {
      calls.push(url);
      if (fail) throw fail;
      if (url === SCHOOL_SOURCE) return response(contextUrl, contextHtml);
      if (url.startsWith(DATA_PREFIX)) return response(dataUrl ?? url, data);
      if (url.startsWith(PRINT_PREFIX)) return response(printUrl ?? url, print);
      throw new Error(`unexpected URL ${url}`);
    }
  };
}
function routedRequest(routes, { calls = [], optionsLog = [] } = {}) {
  return {
    async get(url, options) {
      calls.push(url);
      optionsLog.push(options);
      const route = routes[url];
      if (route === undefined) throw new Error(`unexpected URL ${url}`);
      const value = typeof route === 'function' ? await route(url, options) : route;
      if (value instanceof Error) throw value;
      return value;
    }
  };
}

function writeConnectedStatus(dir, count = 2) {
  writeFileSync(join(dir, SCHOOL_STATUS_FILE), JSON.stringify({
    version: 1, state: 'connected', count, scheduleAvailable: true,
    checkedAt: Date.now(), connectedAt: Date.now(), reason: null
  }));
}

function makeLauncher(plan = {}) {
  const launches = [];
  const contexts = [];
  const launcher = async (profileDir, options) => {
    launches.push({ profileDir, options });
    if (plan.error) throw plan.error;
    const context = plan.context ? plan.context(contexts.length) : fakeContext();
    contexts.push(context);
    return context;
  };
  launcher.launches = launches;
  launcher.contexts = contexts;
  return launcher;
}

function summaryLeakCheck(summary) {
  const text = JSON.stringify(summary);
  for (const secret of ['秘密课程', '神秘教室', '123456', 'CS1001', 'CS1002', '2026 秋', '秘密']) {
    assert.ok(!text.includes(secret), `summary leaked ${secret}`);
  }
  assert.ok(!('lessons' in summary));
  assert.ok(!('activities' in summary));
}

test('fresh status is signed_out and performs no browser or campus request', async (t) => {
  const dir = tempDir(t);
  const launcher = makeLauncher();
  const school = createSchool({ dir, launcher });

  const status = await school.status();
  assert.equal(status.state, 'signed_out');
  assert.equal(status.connected, false);
  assert.equal(status.authenticated, false);
  assert.equal(status.count, null);
  assert.equal(status.source, SCHOOL_SOURCE);
  assert.match(status.message, /尚未登录/);
  assert.equal(launcher.launches.length, 0);
  await school.close();
});

test('login opens the official page and returns pending without waiting for authentication', async (t) => {
  const dir = tempDir(t);
  const page = fakePage();
  const launcher = makeLauncher({ context: () => fakeContext({ page, request: mockRequest() }) });
  const school = createSchool({ dir, launcher, pollIntervalMs: 5, loginTimeoutMs: 200 });

  const pending = await school.login();
  assert.equal(pending.state, 'pending');
  assert.equal(pending.connected, false);
  assert.equal(pending.count, null);
  assert.equal(page.gotos[0], SCHOOL_LOGIN_URL);
  assert.equal(launcher.launches[0].options.headless, false);
  assert.ok(launcher.launches[0].profileDir.startsWith(dir));
  assert.ok(launcher.launches[0].profileDir.includes(SCHOOL_PROFILE_DIR));

  const status = await school.status();
  assert.equal(status.state, 'pending');

  await school.close();
  assert.equal(launcher.contexts[0].closed, true);
  assert.equal((await school.status()).state, 'unavailable');
});

test('login completes in the background and exposes a unique selected count', async (t) => {
  const dir = tempDir(t);
  const calls = [];
  const page = fakePage();
  const launcher = makeLauncher({
    context: () => fakeContext({ page, request: mockRequest({ calls }) })
  });
  const school = createSchool({ dir, launcher, pollIntervalMs: 5, loginTimeoutMs: 1000 });

  assert.equal((await school.login()).state, 'pending');
  page.advance(INFO_URL);

  await waitFor(async () => (await school.status()).state === 'connected', 'login did not connect');
  const status = await school.status();
  assert.equal(status.connected, true);
  assert.equal(status.authenticated, true);
  assert.equal(status.count, 2);
  assert.equal(status.scheduleAvailable, true);
  assert.equal(status.source, SCHOOL_SOURCE);
  assert.equal(Number.isInteger(status.count), true);

  await waitFor(() => launcher.contexts[0].closed, 'login browser was not closed');
  assert.deepEqual(calls, [
    SCHOOL_SOURCE,
    `${DATA_PREFIX}bizTypeId=7&semesterId=42&dataId=123456`,
    `${PRINT_PREFIX}42/print-data/123456?weekIndex=`
  ]);
  summaryLeakCheck(status);
  await school.close();
});

test('summary verifies read-only fixed paths and returns only derived counts', async (t) => {
  const dir = tempDir(t);
  const calls = [];
  const launcher = makeLauncher({
    context: () => fakeContext({ request: mockRequest({ calls }) })
  });
  const school = createSchool({ dir, launcher, requestTimeoutMs: 500 });

  const summary = await school.summary();
  assert.equal(summary.state, 'connected');
  assert.equal(summary.connected, true);
  assert.equal(summary.authenticated, true);
  assert.equal(summary.count, 2);
  assert.equal(summary.scheduleAvailable, true);
  assert.equal(summary.source, SCHOOL_SOURCE);
  assert.equal(launcher.launches.length, 1);
  assert.equal(launcher.launches[0].options.headless, true);
  assert.deepEqual(calls, [
    SCHOOL_SOURCE,
    `${DATA_PREFIX}bizTypeId=7&semesterId=42&dataId=123456`,
    `${PRINT_PREFIX}42/print-data/123456?weekIndex=`
  ]);
  summaryLeakCheck(summary);

  const stored = readFileSync(join(dir, SCHOOL_STATUS_FILE), 'utf8');
  assert.ok(!stored.includes('秘密'));
  assert.ok(!stored.includes('123456'));
  assert.ok(stored.includes('"count":2'));

  const before = launcher.launches.length;
  assert.equal((await school.status()).state, 'connected');
  assert.equal(launcher.launches.length, before, 'status must not launch a browser');
  await school.close();
});

test('summary reports expired when a previous session now lands on the identity provider', async (t) => {
  const dir = tempDir(t);
  writeFileSync(join(dir, SCHOOL_STATUS_FILE), JSON.stringify({
    version: 1, state: 'connected', count: 4, scheduleAvailable: true,
    checkedAt: Date.now(), connectedAt: Date.now(), reason: null
  }));
  const launcher = makeLauncher({
    context: () => fakeContext({
      request: mockRequest({ contextUrl: PASSPORT_URL, contextHtml: '<html>统一身份认证</html>' })
    })
  });
  const school = createSchool({ dir, launcher });

  const summary = await school.summary();
  assert.equal(summary.state, 'expired');
  assert.equal(summary.connected, false);
  assert.equal(summary.authenticated, false);
  assert.equal(summary.count, null);
  assert.match(summary.message, /过期/);
  assert.equal((await school.status()).state, 'expired');
  await school.close();
});

test('summary reports signed_out on a fresh profile with no session', async (t) => {
  const dir = tempDir(t);
  const launcher = makeLauncher({
    context: () => fakeContext({
      request: mockRequest({ contextUrl: PASSPORT_URL, contextHtml: '<html>登录</html>' })
    })
  });
  const school = createSchool({ dir, launcher });

  const summary = await school.summary();
  assert.equal(summary.state, 'signed_out');
  assert.equal(summary.authenticated, false);
  assert.equal(summary.count, null);
  await school.close();
});

test('network failure is distinct from signed out and expired', async (t) => {
  const dir = tempDir(t);
  const launcher = makeLauncher({
    context: () => fakeContext({ request: mockRequest({ fail: new Error('offline') }) })
  });
  const school = createSchool({ dir, launcher });

  const summary = await school.summary();
  assert.equal(summary.state, 'unavailable');
  assert.equal(summary.reason, 'network');
  assert.equal(summary.connected, false);
  assert.equal(summary.count, null);
  assert.match(summary.message, /网络/);
  assert.equal((await school.status()).reason, 'network');
  await school.close();
});

test('unexpected or lookalike redirect targets are rejected before reading', async (t) => {
  const dir = tempDir(t);
  const launcher = makeLauncher({
    context: () => fakeContext({
      request: mockRequest({ contextUrl: 'https://jw.ustc.edu.cn.evil.example/for-std/course-table/info/1' })
    })
  });
  const school = createSchool({ dir, launcher });

  const summary = await school.summary();
  assert.equal(summary.state, 'unavailable');
  assert.equal(summary.reason, 'origin');
  assert.equal(summary.authenticated, false);
  await school.close();
});

test('changed upstream markup becomes unavailable, not a fake empty timetable', async (t) => {
  const dir = tempDir(t);
  const launcher = makeLauncher({
    context: () => fakeContext({
      request: mockRequest({ contextHtml: '<html><body>new layout</body></html>' })
    })
  });
  const school = createSchool({ dir, launcher });

  const summary = await school.summary();
  assert.equal(summary.state, 'unavailable');
  assert.equal(summary.reason, 'incompatible');
  assert.equal(summary.count, null);
  await school.close();
});

test('changed course data becomes unavailable instead of a false count', async (t) => {
  const dir = tempDir(t);
  const launcher = makeLauncher({
    context: () => fakeContext({ request: mockRequest({ data: { lessons: null } }) })
  });
  const school = createSchool({ dir, launcher });

  const summary = await school.summary();
  assert.equal(summary.state, 'unavailable');
  assert.equal(summary.reason, 'incompatible');
  assert.equal(summary.count, null);
  await school.close();
});

test('schedule unavailability does not hide a verified course count', async (t) => {
  const dir = tempDir(t);
  const launcher = makeLauncher({
    context: () => fakeContext({ request: mockRequest({ print: { studentTableVm: {} } }) })
  });
  const school = createSchool({ dir, launcher });

  const summary = await school.summary();
  assert.equal(summary.state, 'connected');
  assert.equal(summary.count, 2);
  assert.equal(summary.scheduleAvailable, false);
  await school.close();
});

test('zero selected courses is a valid connected count', async (t) => {
  const dir = tempDir(t);
  const launcher = makeLauncher({
    context: () => fakeContext({ request: mockRequest({ data: { lessons: [] } }) })
  });
  const school = createSchool({ dir, launcher });

  const summary = await school.summary();
  assert.equal(summary.state, 'connected');
  assert.equal(summary.connected, true);
  assert.equal(summary.count, 0);
  assert.equal(Number.isInteger(summary.count), true);
  await school.close();
});

test('missing browser or launch failure is unavailable with a display message', async (t) => {
  const dir = tempDir(t);
  const launcher = makeLauncher({ error: new Error('no chrome or edge') });
  const school = createSchool({ dir, launcher });

  const result = await school.login();
  assert.equal(result.state, 'unavailable');
  assert.equal(result.reason, 'browser');
  assert.match(result.message, /Chrome 或 Edge/);
  assert.equal(result.count, null);
  assert.equal((await school.status()).state, 'unavailable');
  await school.close();
});

test('login navigation failure is unavailable rather than pending', async (t) => {
  const dir = tempDir(t);
  const page = fakePage({ gotoError: new Error('offline') });
  const launcher = makeLauncher({ context: () => fakeContext({ page, request: mockRequest() }) });
  const school = createSchool({ dir, launcher });

  const result = await school.login();
  assert.equal(result.state, 'unavailable');
  assert.equal(result.reason, 'network');
  assert.equal(launcher.contexts[0].closed, true);
  await school.close();
});

test('login refuses to continue after a non-official redirect', async (t) => {
  const dir = tempDir(t);
  const page = fakePage({ gotoUrl: 'https://evilustc.edu.cn/login' });
  const launcher = makeLauncher({ context: () => fakeContext({ page, request: mockRequest() }) });
  const school = createSchool({ dir, launcher });

  const result = await school.login();
  assert.equal(result.state, 'unavailable');
  assert.equal(result.reason, 'origin');
  assert.equal(launcher.contexts[0].closed, true);
  await school.close();
});

test('login timeout settles as signed_out and releases the isolated browser', async (t) => {
  const dir = tempDir(t);
  const page = fakePage();
  const launcher = makeLauncher({ context: () => fakeContext({ page, request: mockRequest() }) });
  const school = createSchool({ dir, launcher, pollIntervalMs: 5, loginTimeoutMs: 60 });

  assert.equal((await school.login()).state, 'pending');
  await waitFor(async () => {
    const status = await school.status();
    return status.state !== 'pending';
  }, 'login timeout did not settle');
  const status = await school.status();
  assert.equal(status.state, 'signed_out');
  assert.equal(status.reason, 'timeout');
  assert.equal(status.count, null);
  await waitFor(() => launcher.contexts[0].closed, 'timeout browser was not closed');
  await school.close();
});

test('close cancels a pending login and its browser context', async (t) => {
  const dir = tempDir(t);
  const page = fakePage();
  const launcher = makeLauncher({ context: () => fakeContext({ page, request: mockRequest() }) });
  const school = createSchool({ dir, launcher, pollIntervalMs: 5, loginTimeoutMs: 1000 });

  await school.login();
  await school.close();
  assert.equal(launcher.contexts[0].closed, true);
  assert.equal((await school.status()).state, 'unavailable');
  assert.equal((await school.summary()).state, 'unavailable');
  assert.equal((await school.login()).state, 'unavailable');
});

test('status persists across instances and never invokes the launcher', async (t) => {
  const dir = tempDir(t);
  const page = fakePage();
  const launcher = makeLauncher({ context: () => fakeContext({ page, request: mockRequest() }) });
  const school = createSchool({ dir, launcher, pollIntervalMs: 5 });

  await school.login();
  page.advance(INFO_URL);
  await waitFor(async () => (await school.status()).state === 'connected', 'did not connect');
  await school.close();

  const offlineLauncher = makeLauncher({ error: new Error('must not launch') });
  const restored = createSchool({ dir, launcher: offlineLauncher });
  const status = await restored.status();
  assert.equal(status.state, 'connected');
  assert.equal(status.count, 2);
  assert.equal(offlineLauncher.launches.length, 0);
  await restored.close();
});

test('deleting the isolated profile downgrades cached connected status locally', async (t) => {
  const dir = tempDir(t);
  writeFileSync(join(dir, SCHOOL_STATUS_FILE), JSON.stringify({
    version: 1, state: 'connected', count: 3, scheduleAvailable: true,
    checkedAt: Date.now(), connectedAt: Date.now(), reason: null
  }));
  const launcher = makeLauncher();
  const school = createSchool({ dir, launcher });

  const status = await school.status();
  assert.equal(status.state, 'expired');
  assert.equal(status.reason, 'profile_missing');
  assert.equal(status.count, null);
  assert.equal(launcher.launches.length, 0);
  await school.close();
});

test('corrupt local status is unknown rather than a fabricated connection', async (t) => {
  const dir = tempDir(t);
  writeFileSync(join(dir, SCHOOL_STATUS_FILE), '{not json');
  mkdirSync(join(dir, SCHOOL_PROFILE_DIR), { recursive: true });
  const launcher = makeLauncher();
  const school = createSchool({ dir, launcher });

  const status = await school.status();
  assert.equal(status.state, 'unknown');
  assert.equal(status.count, null);
  assert.equal(existsSync(join(dir, SCHOOL_PROFILE_DIR)), true);
  await school.close();
});

test('source redirect to the identity provider expires without requesting it', async (t) => {
  const dir = tempDir(t);
  writeConnectedStatus(dir);
  const calls = [];
  const request = routedRequest({ [SCHOOL_SOURCE]: redirect(PASSPORT_URL) }, { calls });
  const launcher = makeLauncher({ context: () => fakeContext({ request }) });
  const school = createSchool({ dir, launcher });

  const summary = await school.summary();
  assert.equal(summary.state, 'expired');
  assert.equal(summary.authenticated, false);
  assert.equal(summary.count, null);
  assert.deepEqual(calls, [SCHOOL_SOURCE], 'must not follow the identity-provider hop');
  await school.close();
});

test('same-host login redirect is signed_out, not unavailable', async (t) => {
  const dir = tempDir(t);
  const calls = [];
  const request = routedRequest({
    [SCHOOL_SOURCE]: redirect('https://jw.ustc.edu.cn/home')
  }, { calls });
  const launcher = makeLauncher({ context: () => fakeContext({ request }) });
  const school = createSchool({ dir, launcher });

  const summary = await school.summary();
  assert.equal(summary.state, 'signed_out');
  assert.equal(summary.authenticated, false);
  assert.equal(summary.reason, null);
  assert.deepEqual(calls, [SCHOOL_SOURCE]);
  await school.close();
});

test('same-host login page markup is signed_out, not unavailable', async (t) => {
  const dir = tempDir(t);
  const launcher = makeLauncher({
    context: () => fakeContext({
      request: mockRequest({ contextHtml: '<form><input type="password" name="password"></form>' })
    })
  });
  const school = createSchool({ dir, launcher });

  const summary = await school.summary();
  assert.equal(summary.state, 'signed_out');
  assert.equal(summary.authenticated, false);
  assert.equal(summary.reason, null);
  await school.close();
});

test('a redirect from the course-data read to login expires immediately', async (t) => {
  const dir = tempDir(t);
  writeConnectedStatus(dir);
  const calls = [];
  const request = routedRequest({
    [SCHOOL_SOURCE]: response(INFO_URL, CONTEXT_HTML),
    [DATA_URL]: redirect('https://jw.ustc.edu.cn/home')
  }, { calls });
  const launcher = makeLauncher({ context: () => fakeContext({ request }) });
  const school = createSchool({ dir, launcher });

  const summary = await school.summary();
  assert.equal(summary.state, 'expired');
  assert.equal(summary.authenticated, false);
  assert.deepEqual(calls, [SCHOOL_SOURCE, DATA_URL], 'must not read timetable after expiry');
  await school.close();
});

test('redirect chains on fixed jw paths are followed with maxRedirects disabled', async (t) => {
  const dir = tempDir(t);
  const calls = [];
  const optionsLog = [];
  const request = routedRequest({
    [SCHOOL_SOURCE]: redirect(INFO_URL),
    [INFO_URL]: response(INFO_URL, CONTEXT_HTML),
    [DATA_URL]: response(DATA_URL, LESSONS),
    [PRINT_URL]: response(PRINT_URL, ACTIVITIES)
  }, { calls, optionsLog });
  const launcher = makeLauncher({ context: () => fakeContext({ request }) });
  const school = createSchool({ dir, launcher });

  const summary = await school.summary();
  assert.equal(summary.state, 'connected');
  assert.equal(summary.count, 2);
  assert.deepEqual(calls, [SCHOOL_SOURCE, INFO_URL, DATA_URL, PRINT_URL]);
  assert.equal(optionsLog.length, 4);
  assert.ok(optionsLog.every((options) => options.maxRedirects === 0));
  await school.close();
});

test('a non-official intermediate hop is rejected before it is requested', async (t) => {
  const dir = tempDir(t);
  const calls = [];
  const request = routedRequest({
    [SCHOOL_SOURCE]: redirect('https://evilustc.edu.cn/login')
  }, { calls });
  const launcher = makeLauncher({ context: () => fakeContext({ request }) });
  const school = createSchool({ dir, launcher });

  const summary = await school.summary();
  assert.equal(summary.state, 'unavailable');
  assert.equal(summary.reason, 'origin');
  assert.deepEqual(calls, [SCHOOL_SOURCE]);
  await school.close();
});

test('a redirect to another jw path is not read', async (t) => {
  const dir = tempDir(t);
  const calls = [];
  const request = routedRequest({
    [SCHOOL_SOURCE]: redirect('https://jw.ustc.edu.cn/for-std/grade/sheet')
  }, { calls });
  const launcher = makeLauncher({ context: () => fakeContext({ request }) });
  const school = createSchool({ dir, launcher });

  const summary = await school.summary();
  assert.equal(summary.state, 'unavailable');
  assert.equal(summary.reason, 'incompatible');
  assert.deepEqual(calls, [SCHOOL_SOURCE], 'only fixed read paths may be requested');
  await school.close();
});

test('wrapped response objects with status() and method headers are supported', async (t) => {
  const dir = tempDir(t);
  const wrapped = (url, body) => ({
    status: () => 200,
    url: () => url,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
    headers: () => ({})
  });
  const request = routedRequest({
    [SCHOOL_SOURCE]: wrapped(INFO_URL, CONTEXT_HTML),
    [DATA_URL]: wrapped(DATA_URL, LESSONS),
    [PRINT_URL]: wrapped(PRINT_URL, ACTIVITIES)
  });
  const launcher = makeLauncher({ context: () => fakeContext({ request }) });
  const school = createSchool({ dir, launcher });

  const summary = await school.summary();
  assert.equal(summary.state, 'connected');
  assert.equal(summary.count, 2);
  await school.close();
});

test('simultaneous login calls share a single browser initialization', async (t) => {
  const dir = tempDir(t);
  const page = fakePage();
  const launches = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const launcher = async (profileDir, options) => {
    launches.push({ profileDir, options });
    await gate;
    return fakeContext({ page, request: mockRequest() });
  };
  const school = createSchool({ dir, launcher, pollIntervalMs: 5, loginTimeoutMs: 500 });

  const first = school.login();
  const second = school.login();
  assert.equal(launches.length, 1);
  release();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.state, 'pending');
  assert.equal(b.state, 'pending');
  assert.equal(launches.length, 1);
  assert.equal((await school.status()).state, 'pending');
  await school.close();
});

test('the real signed-out 302 to jw /login is reported as signed_out', async (t) => {
  const dir = tempDir(t);
  const calls = [];
  let textReads = 0;
  let disposals = 0;
  const signedOut = {
    status: () => 302,
    url: () => SCHOOL_SOURCE,
    headers: () => ({ location: '/login?refer=https://jw.ustc.edu.cn/for-std/course-table' }),
    text: async () => {
      textReads += 1;
      return 'credential page';
    },
    dispose: async () => {
      disposals += 1;
    }
  };
  const request = routedRequest({ [SCHOOL_SOURCE]: signedOut }, { calls });
  const launcher = makeLauncher({ context: () => fakeContext({ request }) });
  const school = createSchool({ dir, launcher });

  const summary = await school.summary();
  assert.equal(summary.state, 'signed_out');
  assert.equal(summary.authenticated, false);
  assert.equal(summary.reason, null);
  assert.deepEqual(calls, [SCHOOL_SOURCE], 'must not fetch the credential page');
  assert.equal(textReads, 0, 'must not capture the login page body');
  assert.equal(disposals, 1);
  await school.close();
});

test('close disposes the browser context while initial navigation is pending', async (t) => {
  const dir = tempDir(t);
  let gotoStarted = false;
  let releaseGoto;
  const gate = new Promise((resolve) => { releaseGoto = resolve; });
  const page = {
    async goto() {
      gotoStarted = true;
      await gate;
    },
    url: () => PASSPORT_URL,
    isClosed: () => false,
    close() {}
  };
  const context = fakeContext({ page, request: mockRequest() });
  const launcher = makeLauncher({ context: () => context });
  const school = createSchool({ dir, launcher });

  const pending = school.login();
  await waitFor(() => gotoStarted, 'navigation did not start');
  await school.close();
  assert.equal(context.closed, true, 'close must dispose the initializing context');
  releaseGoto();
  const result = await pending;
  assert.equal(result.state, 'unavailable');
  assert.equal(result.reason, 'closed');
});

test('a network failure while reading course data is reported as network', async (t) => {
  const dir = tempDir(t);
  const dataFailure = {
    status: () => 200,
    url: () => DATA_URL,
    headers: () => ({}),
    text: async () => { throw new Error('connection reset'); }
  };
  const request = routedRequest({
    [SCHOOL_SOURCE]: response(INFO_URL, CONTEXT_HTML),
    [DATA_URL]: dataFailure
  });
  const launcher = makeLauncher({ context: () => fakeContext({ request }) });
  const school = createSchool({ dir, launcher });

  const summary = await school.summary();
  assert.equal(summary.state, 'unavailable');
  assert.equal(summary.reason, 'network');
  assert.equal(summary.count, null);
  await school.close();
});
