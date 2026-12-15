import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  classifyBrowserLaunchError,
  createSchoolBrowserRuntime,
  LaunchError,
  loadPlaywrightDriver
} from '../src/school-browser.mjs';
import { SCHOOL_BROWSERS_DIR } from '../src/school-browser-install.mjs';
import {
  browserCandidates,
  readBrowserChoice,
  saveBrowserChoice
} from '../src/school-browser-candidates.mjs';

const MISSING = () => new Error("Chromium distribution 'chrome' is not found");
const FIREFOX_MISSING = () => new Error(
  "Cannot find Firefox installation for channel 'moz-firefox' at the standard system paths."
);

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-ustc-campus-browser-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fakeContext({ version = '159.0.8154.6', clearCookies = null } = {}) {
  const listeners = new Map();
  let closed = false;
  const context = {
    async newPage() {
      return { isClosed: () => false, close() {} };
    },
    async close() {
      if (closed) return;
      closed = true;
      for (const listener of listeners.get('close') ?? []) listener();
    },
    on(event, listener) {
      if (!listeners.has(event)) listeners.set(event, []);
      listeners.get(event).push(listener);
    },
    browser() {
      return { version: () => version };
    },
    get closed() {
      return closed;
    }
  };
  if (clearCookies) context.clearCookies = async () => clearCookies();
  return context;
}

function fakeBrowser({ version = '159.0', contextFactory = null } = {}) {
  const created = [];
  let closed = false;
  return {
    created,
    async newContext(options) {
      created.push(options);
      return contextFactory ? contextFactory(options) : fakeContext({ version });
    },
    async close() {
      closed = true;
    },
    version() {
      return version;
    },
    get closed() {
      return closed;
    }
  };
}

/** Driver seam: handlers receive a call record and return a context/browser or throw. */
function fakeDriver(handlers = {}) {
  const calls = [];
  const typeFor = (engine) => ({
    async launchPersistentContext(profileDir, options) {
      const call = { kind: 'persistent', engine, profileDir, options };
      calls.push(call);
      const handler = handlers[engine] ?? handlers.all;
      if (!handler) return fakeContext();
      return handler(call, calls);
    },
    async launch(options) {
      const call = { kind: 'ephemeral', engine, options };
      calls.push(call);
      const handler = handlers.ephemeral?.[engine] ?? handlers[engine] ?? handlers.all;
      if (!handler) return fakeBrowser();
      return handler(call, calls);
    }
  });
  const driver = (engine) => typeFor(engine);
  driver.calls = calls;
  return driver;
}

function partitionList(oldDir, firefoxDir, extra = []) {
  return () => [
    { kind: 'chromium', engine: 'chromium', profileDir: oldDir },
    { kind: 'firefox', engine: 'firefox', profileDir: firefoxDir },
    ...extra
  ];
}

function orderedCandidates(full) {
  return ({ preferred }) => {
    if (!preferred) return [...full];
    const hit = full.filter((candidate) => candidate.id === preferred);
    return [...hit, ...full.filter((candidate) => candidate.id !== preferred)];
  };
}

test('a missing driver and launch failures map to fixed reasons', () => {
  assert.equal(classifyBrowserLaunchError(new LaunchError('browser_missing')), 'browser_missing');
  assert.equal(classifyBrowserLaunchError(Object.assign(new Error("Cannot find package 'playwright-core'"), { code: 'ERR_MODULE_NOT_FOUND' })), 'browser_module_failed');
  assert.equal(classifyBrowserLaunchError(new Error('Failed to create a ProcessSingleton for your profile directory.')), 'browser_profile_locked');
  assert.equal(classifyBrowserLaunchError(MISSING()), 'browser_missing');
  assert.equal(classifyBrowserLaunchError(FIREFOX_MISSING()), 'browser_missing');
  assert.equal(classifyBrowserLaunchError(new Error('Firefox is already running, but is not responding.')), 'browser_profile_locked');
  assert.equal(classifyBrowserLaunchError(new Error('WebDriver BiDi protocol version 1 is not supported by this Firefox')), 'browser_launch_failed');
  assert.equal(classifyBrowserLaunchError(new Error('The browser window was closed')), 'window_closed');
  assert.equal(classifyBrowserLaunchError(new Error('Target page, context or browser has been closed')), 'window_closed');
  assert.equal(classifyBrowserLaunchError(new Error('Target page, context or browser has been closed unexpectedly')), 'browser_launch_failed');
  assert.equal(classifyBrowserLaunchError(new Error('Firefox profile is locked by another instance')), 'browser_profile_locked');

  const chromium = loadPlaywrightDriver('chromium');
  const firefox = loadPlaywrightDriver('firefox');
  assert.equal(typeof chromium.launch, 'function');
  assert.equal(typeof chromium.launchPersistentContext, 'function');
  assert.equal(typeof firefox.launch, 'function');
  assert.equal(typeof firefox.launchPersistentContext, 'function');
  assert.throws(
    () => loadPlaywrightDriver('webkit'),
    (error) => error instanceof LaunchError && error.reason === 'browser_module_failed'
  );
});

test('an injected launcher keeps the old call protocol without real candidates', async (t) => {
  const dir = tempDir(t);
  const calls = [];
  const runtime = createSchoolBrowserRuntime({
    dir,
    launcher: async (profileDir, options) => {
      calls.push({ profileDir, options });
      return fakeContext({ version: '159.0.8154.6' });
    }
  });
  const context = await runtime.open({ headless: false, timeout: 777 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].profileDir, join(dir, 'school-browser'));
  assert.equal(calls[0].options.headless, false);
  assert.equal(calls[0].options.timeout, 777);
  assert.ok(calls[0].options.args.includes('--no-first-run'));
  assert.deepEqual(runtime.browserInfo(context), { source: 'chromium', major: 159 });
  assert.deepEqual(await runtime.clearProfiles(), false, 'the cleared test context has no clearCookies');
  assert.equal(existsSync(join(dir, 'school-browser')), true);
  assert.equal(existsSync(join(dir, 'school-browser-firefox')), false);
  await runtime.close();
});

test('the school browser falls back Chrome, Edge, system Chromium, Firefox, then the plugin build', async (t) => {
  const dir = tempDir(t);
  const profile = join(dir, 'school-browser');
  const firefoxProfile = join(dir, 'school-browser-firefox');
  const candidates = [
    { id: 'chrome', engine: 'chromium', channel: 'chrome', profileDir: profile },
    { id: 'msedge', engine: 'chromium', channel: 'msedge', profileDir: profile },
    { id: 'chromium', engine: 'chromium', executablePath: '/usr/bin/chromium', profileDir: profile },
    { id: 'firefox', engine: 'firefox', channel: 'moz-firefox', executablePath: '/usr/bin/firefox', profileDir: firefoxProfile },
    { id: 'managed', engine: 'chromium', executablePath: '/browsers/chromium-1255/chrome-linux64/chrome', profileDir: profile }
  ];
  const drivers = fakeDriver({
    all: (call) => {
      if (call.options.executablePath === '/browsers/chromium-1255/chrome-linux64/chrome') {
        return fakeContext({ version: '159.0.8154.6' });
      }
      if (call.engine === 'firefox') throw new Error('browser exited before a connection could be made');
      throw MISSING();
    }
  });
  const runtime = createSchoolBrowserRuntime({
    dir,
    platform: 'linux',
    arch: 'x64',
    driver: drivers,
    candidates: () => candidates,
    profilePartitions: partitionList(profile, firefoxProfile)
  });
  const context = await runtime.open({ headless: true, timeout: 1234 });
  assert.equal(drivers.calls.length, 5);
  assert.ok(drivers.calls.every((call) => call.kind === 'persistent'));
  assert.deepEqual(drivers.calls.map((call) => call.engine === 'firefox'
    ? call.options.executablePath
    : call.options.channel ?? call.options.executablePath), [
    'chrome', 'msedge', '/usr/bin/chromium', '/usr/bin/firefox', '/browsers/chromium-1255/chrome-linux64/chrome'
  ]);
  for (const call of drivers.calls) {
    assert.equal(call.options.headless, true);
    assert.equal(call.options.timeout, 1234);
    assert.equal(call.options.locale, 'zh-CN');
    assert.equal(call.options.timezoneId, 'Asia/Shanghai');
    assert.deepEqual(call.options.viewport, { width: 1100, height: 780 });
  }
  assert.ok(drivers.calls[0].options.args.includes('--no-first-run'));
  assert.ok(drivers.calls[0].options.args.includes('--disable-session-crashed-bubble'));
  assert.equal(drivers.calls[3].options.args, undefined, 'Firefox never receives Chromium flags');
  assert.equal(drivers.calls[3].options.channel, 'moz-firefox');
  assert.equal(drivers.calls[4].profileDir, profile);
  assert.deepEqual(runtime.browserInfo(context), { source: 'managed', major: 159 });
  await runtime.close();
});

test('Firefox candidates keep moz-firefox channel, executable path and isolated profile', async (t) => {
  const dir = tempDir(t);
  const snapProfile = join(dir, 'snap-hidden');
  const drivers = fakeDriver({
    firefox: () => fakeContext({ version: '159.0' })
  });
  const runtime = createSchoolBrowserRuntime({
    dir,
    platform: 'linux',
    arch: 'x64',
    driver: drivers,
    candidates: () => [{
      id: 'firefox-snap',
      engine: 'firefox',
      channel: 'moz-firefox',
      executablePath: '/snap/bin/firefox',
      profileDir: snapProfile
    }],
    profilePartitions: partitionList(join(dir, 'school-browser'), join(dir, 'school-browser-firefox'), [
      { kind: 'firefox-snap', engine: 'firefox', profileDir: snapProfile }
    ])
  });
  const context = await runtime.open({ headless: false });
  assert.deepEqual(runtime.browserInfo(context), { source: 'firefox-snap', major: 159 });
  assert.equal(existsSync(snapProfile), true, 'only the selected profile directory is created on open');
  assert.equal(existsSync(join(dir, 'school-browser')), false);
  assert.equal(drivers.calls[0].profileDir, snapProfile);
  assert.equal(drivers.calls[0].options.executablePath, '/snap/bin/firefox');
  await runtime.close();
});

test('a Firefox window close is distinct from a launch failure and from a network error', async (t) => {
  const dir = tempDir(t);
  const profile = join(dir, 'school-browser-firefox');
  const drivers = fakeDriver({
    firefox: () => { throw new Error('Target page, context or browser has been closed'); }
  });
  const runtime = createSchoolBrowserRuntime({
    dir,
    platform: 'linux',
    arch: 'x64',
    driver: drivers,
    candidates: () => [{
      id: 'firefox',
      engine: 'firefox',
      executablePath: '/usr/bin/firefox',
      profileDir: profile
    }],
    profilePartitions: partitionList(join(dir, 'school-browser'), profile)
  });
  await assert.rejects(
    runtime.open({ headless: false }),
    (error) => error instanceof LaunchError && error.reason === 'window_closed'
  );
  assert.equal(drivers.calls.length, 1);
  await runtime.close();
});

test('Firefox launch options keep moz-firefox even with an executable path and omit Chromium args', async (t) => {
  const dir = tempDir(t);
  const profile = join(dir, 'school-browser-firefox');
  const drivers = fakeDriver({ firefox: () => fakeContext({ version: '159.0' }) });
  const runtime = createSchoolBrowserRuntime({
    dir,
    platform: 'linux',
    arch: 'x64',
    driver: drivers,
    candidates: () => [{
      id: 'firefox',
      engine: 'firefox',
      executablePath: '/usr/bin/firefox',
      profileDir: profile
    }],
    profilePartitions: partitionList(join(dir, 'school-browser'), profile)
  });
  await runtime.open({ headless: true });
  const [call] = drivers.calls;
  assert.equal(call.options.channel, 'moz-firefox');
  assert.equal(call.options.executablePath, '/usr/bin/firefox');
  assert.equal('args' in call.options, false);
  assert.equal(call.profileDir, profile);
  await runtime.close();
});

test('a locked profile is reported at once and never reopened with another browser', async (t) => {
  for (const [engine, message] of [
    ['chromium', 'ProcessSingleton: profile is already in use'],
    ['firefox', 'Firefox is already running, but is not responding.']
  ]) {
    const dir = tempDir(t);
    const drivers = fakeDriver({
      [engine]: () => { throw new Error(message); }
    });
    const runtime = createSchoolBrowserRuntime({
      dir,
      platform: 'linux',
      arch: 'x64',
      driver: drivers,
      candidates: () => [
        { id: engine === 'firefox' ? 'firefox' : 'chrome', engine, channel: engine === 'firefox' ? 'moz-firefox' : 'chrome', profileDir: join(dir, 'school-browser') },
        { id: 'managed', engine: 'chromium', executablePath: '/browsers/chromium-1255/chrome', profileDir: join(dir, 'school-browser') }
      ],
      profilePartitions: partitionList(join(dir, 'school-browser'), join(dir, 'school-browser-firefox'))
    });
    await assert.rejects(
      runtime.open({}),
      (error) => error instanceof LaunchError && error.reason === 'browser_profile_locked'
    );
    assert.equal(drivers.calls.length, 1, 'a locked profile never falls back to another browser');
    await runtime.close();
  }
});

test('all missing, partially broken and unloadable drivers classify correctly', async (t) => {
  const profiles = tempDir(t);
  for (const [name, candidates, handlers, expected] of [
    ['no candidates', [], {}, 'browser_missing'],
    ['all missing', [
      { id: 'chrome', engine: 'chromium', channel: 'chrome', profileDir: join(profiles, 'school-browser') },
      { id: 'firefox', engine: 'firefox', channel: 'moz-firefox', executablePath: '/usr/bin/firefox', profileDir: join(profiles, 'school-browser-firefox') }
    ], {
      all: (call) => { throw call.engine === 'firefox' ? FIREFOX_MISSING() : MISSING(); }
    }, 'browser_missing'],
    ['partially broken', [
      { id: 'chrome', engine: 'chromium', channel: 'chrome', profileDir: join(profiles, 'school-browser') },
      { id: 'firefox', engine: 'firefox', executablePath: '/usr/bin/firefox', profileDir: join(profiles, 'school-browser-firefox') }
    ], {
      all: (call) => { throw call.engine === 'firefox' ? MISSING() : new Error('browser exited before a connection could be made'); }
    }, 'browser_launch_failed'],
    ['damaged managed build', [
      { id: 'managed', engine: 'chromium', executablePath: '/browsers/chromium-1255/chrome', profileDir: join(profiles, 'school-browser') }
    ], {
      chromium: () => { throw new Error('browser exited before a connection could be made'); }
    }, 'browser_launch_failed'],
    ['BiDi incompatible', [
      { id: 'firefox', engine: 'firefox', executablePath: '/usr/bin/firefox', profileDir: join(profiles, 'school-browser-firefox') }
    ], {
      firefox: () => { throw new Error('WebDriver BiDi protocol version 1 is not supported by this Firefox'); }
    }, 'browser_launch_failed']
  ]) {
    const dir = tempDir(t);
    const runtime = createSchoolBrowserRuntime({
      dir,
      driver: fakeDriver(handlers),
      candidates: () => candidates,
      profilePartitions: partitionList(join(dir, 'school-browser'), join(dir, 'school-browser-firefox'))
    });
    await assert.rejects(runtime.open({}), (error) => {
      return error instanceof LaunchError && error.reason === expected;
    }, name);
    await runtime.close();
  }

  const dir = tempDir(t);
  const runtime = createSchoolBrowserRuntime({
    dir,
    driver: () => { throw new Error('playwright-core was evicted'); },
    candidates: () => [{ id: 'chrome', engine: 'chromium', channel: 'chrome', profileDir: join(dir, 'school-browser') }],
    profilePartitions: partitionList(join(dir, 'school-browser'), join(dir, 'school-browser-firefox'))
  });
  await assert.rejects(
    runtime.open({}),
    (error) => error instanceof LaunchError && error.reason === 'browser_module_failed'
  );
  await runtime.close();
});

test('Blackboard window prefers the same engine, opens a temporary context and isolates it', async (t) => {
  const dir = tempDir(t);
  const profile = join(dir, 'school-browser');
  const firefoxProfile = join(dir, 'school-browser-firefox');
  const browser = fakeBrowser({ version: '159.0' });
  const drivers = fakeDriver({
    firefox: (call) => {
      if (call.kind === 'persistent') return fakeContext({ version: '159.0' });
      return browser;
    },
    chromium: () => { throw new Error('must prefer Firefox engine'); }
  });
  const candidates = [
    { id: 'chrome', engine: 'chromium', channel: 'chrome', profileDir: profile },
    { id: 'firefox', engine: 'firefox', executablePath: '/usr/bin/firefox', profileDir: firefoxProfile }
  ];
  const runtime = createSchoolBrowserRuntime({
    dir,
    platform: 'linux',
    arch: 'x64',
    driver: drivers,
    candidates: orderedCandidates(candidates),
    profilePartitions: partitionList(profile, firefoxProfile)
  });
  saveBrowserChoice(dir, { source: 'firefox' });
  const main = await runtime.open({ headless: true });
  assert.deepEqual(runtime.browserInfo(main), { source: 'firefox', major: 159 });
  const window = await runtime.openBlackboard({ timeout: 4321 });
  assert.equal(window.context !== main, true);
  assert.equal(drivers.calls.filter((call) => call.kind === 'ephemeral').length, 1);
  const ephemeral = drivers.calls.find((call) => call.kind === 'ephemeral');
  assert.equal(ephemeral.engine, 'firefox');
  assert.equal(ephemeral.options.headless, false);
  assert.equal(ephemeral.options.timeout, 4321);
  assert.equal(ephemeral.options.channel, 'moz-firefox');
  assert.equal('args' in ephemeral.options, false);
  assert.deepEqual(browser.created, [{
    locale: 'zh-CN',
    timezoneId: 'Asia/Shanghai',
    serviceWorkers: 'block'
  }]);
  assert.deepEqual(runtime.browserInfo(window.context), { source: 'firefox', major: 159 });
  await window.close();
  assert.equal(browser.closed, true);
  await runtime.close();
});

test('switchMode reopen uses only the previous candidate and rejects unknown contexts', async (t) => {
  const dir = tempDir(t);
  const profile = join(dir, 'school-browser');
  const firefoxProfile = join(dir, 'school-browser-firefox');
  let calls = 0;
  const drivers = fakeDriver({
    all: (call) => {
      calls += 1;
      if (call.profileDir === profile) return fakeContext({ version: '159.0' });
      throw new Error('must not switch to another source');
    }
  });
  const runtime = createSchoolBrowserRuntime({
    dir,
    driver: drivers,
    candidates: () => [
      { id: 'chrome', engine: 'chromium', channel: 'chrome', profileDir: profile },
      { id: 'firefox', engine: 'firefox', executablePath: '/usr/bin/firefox', profileDir: firefoxProfile }
    ],
    profilePartitions: partitionList(profile, firefoxProfile)
  });
  const first = await runtime.open({ headless: false });
  await first.close();
  const second = await runtime.open({ headless: true, previousContext: first });
  assert.equal(calls, 2);
  assert.deepEqual(drivers.calls.map((call) => call.profileDir), [profile, profile]);
  assert.equal(drivers.calls[1].options.headless, true);

  let brokenCalls = 0;
  const broken = createSchoolBrowserRuntime({
    dir,
    driver: fakeDriver({
      all: () => {
        brokenCalls += 1;
        if (brokenCalls === 1) return fakeContext();
        throw new Error('browser exited before a connection could be made');
      }
    }),
    candidates: () => [
      { id: 'chrome', engine: 'chromium', channel: 'chrome', profileDir: profile },
      { id: 'firefox', engine: 'firefox', executablePath: '/usr/bin/firefox', profileDir: firefoxProfile }
    ],
    profilePartitions: partitionList(profile, firefoxProfile)
  });
  const chromeContext = await broken.open({ headless: true });
  await chromeContext.close();
  await assert.rejects(
    broken.open({ headless: false, previousContext: chromeContext }),
    (error) => error instanceof LaunchError && error.reason === 'browser_launch_failed'
  );
  assert.equal(brokenCalls, 2, 'a failed reopen must not fall back to another source');
  await broken.close();

  await assert.rejects(
    runtime.open({ previousContext: {} }),
    (error) => error instanceof LaunchError && error.reason === 'browser_launch_failed'
  );
  await second.close();
  await runtime.close();
});

test('rememberVerified stores only a fixed source and partition, preferring verified Firefox', async (t) => {
  const dir = tempDir(t);
  const profile = join(dir, 'school-browser');
  const firefoxProfile = join(dir, 'school-browser-firefox');
  const seenPreferred = [];
  const firefox = { id: 'firefox', engine: 'firefox', executablePath: '/usr/bin/firefox', profileDir: firefoxProfile };
  const chrome = { id: 'chrome', engine: 'chromium', channel: 'chrome', profileDir: profile };
  const firefoxOnly = createSchoolBrowserRuntime({
    dir,
    driver: fakeDriver({ firefox: () => fakeContext({ version: '159.0' }) }),
    candidates: ({ preferred }) => {
      seenPreferred.push(preferred);
      return [firefox];
    },
    profilePartitions: partitionList(profile, firefoxProfile)
  });
  const context = await firefoxOnly.open({});
  assert.equal(typeof firefoxOnly.browserInfo(context).source, 'string');
  firefoxOnly.rememberVerified(context);
  const choice = readBrowserChoice(dir);
  assert.equal(choice.source, 'firefox');
  assert.deepEqual(choice.partitions, ['firefox']);
  const raw = readFileSync(join(dir, 'browser-choice.json'), 'utf8');
  assert.deepEqual(Object.keys(JSON.parse(raw)).sort(), ['partitions', 'source']);
  assert.equal(raw.includes('/usr/bin/firefox'), false, 'no executable path is persisted');
  assert.equal(raw.includes('school-browser'), false, 'no profile path is persisted');
  await firefoxOnly.close();

  const bothPreferred = [];
  const bothDrivers = fakeDriver({
    all: () => fakeContext({ version: '159.0' })
  });
  const both = createSchoolBrowserRuntime({
    dir,
    driver: bothDrivers,
    candidates: ({ preferred }) => {
      bothPreferred.push(preferred);
      return orderedCandidates([chrome, firefox])({ preferred });
    },
    profilePartitions: partitionList(profile, firefoxProfile)
  });
  const remembered = await both.open({});
  assert.deepEqual(both.browserInfo(remembered), { source: 'firefox', major: 159 });
  assert.deepEqual(bothPreferred, ['firefox']);
  assert.equal(bothDrivers.calls.length, 1);
  assert.equal(bothDrivers.calls[0].profileDir, firefoxProfile, 'a new Chrome does not displace verified Firefox');
  await remembered.close();
  await both.close();

  const seenMissing = [];
  const missing = createSchoolBrowserRuntime({
    dir: tempDir(t),
    driver: fakeDriver({}),
    candidates: ({ preferred }) => { seenMissing.push(preferred); return []; }
  });
  assert.equal(seenMissing.length, 0);
  await assert.rejects(missing.open({}), (error) => error instanceof LaunchError && error.reason === 'browser_missing');
  assert.deepEqual(seenMissing, [null]);
  await missing.close();

  const corruptDir = tempDir(t);
  writeFileSync(join(corruptDir, 'browser-choice.json'), '{not json');
  const corruptSeen = [];
  const corrupt = createSchoolBrowserRuntime({
    dir: corruptDir,
    driver: fakeDriver({ firefox: () => fakeContext({ version: '159.0' }) }),
    candidates: ({ preferred }) => { corruptSeen.push(preferred); return [firefox]; },
    profilePartitions: partitionList(join(corruptDir, 'school-browser'), join(corruptDir, 'school-browser-firefox'))
  });
  const corruptContext = await corrupt.open({});
  assert.equal(corruptSeen.length, 1);
  corrupt.rememberVerified(corruptContext);
  assert.equal(readFileSync(join(corruptDir, 'browser-choice.json'), 'utf8'), '{not json', 'corruption is not clobbered');
  await corrupt.close();
  assert.deepEqual(corruptSeen, [null]);

  const blockedDir = tempDir(t);
  mkdirSync(join(blockedDir, 'browser-choice.json'));
  const blocked = createSchoolBrowserRuntime({
    dir: blockedDir,
    driver: fakeDriver({ firefox: () => fakeContext() }),
    candidates: () => [firefox],
    profilePartitions: partitionList(join(blockedDir, 'school-browser'), join(blockedDir, 'school-browser-firefox'))
  });
  const blockedContext = await blocked.open({});
  assert.equal(blocked.rememberVerified(blockedContext), true, 'write failure never fails login');
  await blocked.close();
});

test('hasProfile checks the chosen partition and falls back to the legacy directory', async (t) => {
  const dir = tempDir(t);
  const profile = join(dir, 'school-browser');
  const firefoxProfile = join(dir, 'school-browser-firefox');
  mkdirSync(profile, { recursive: true });
  const runtime = createSchoolBrowserRuntime({
    dir,
    driver: fakeDriver({}),
    candidates: () => [],
    profilePartitions: partitionList(profile, firefoxProfile)
  });
  assert.equal(runtime.hasProfile(), true);
  mkdirSync(firefoxProfile, { recursive: true });
  saveBrowserChoice(dir, { source: 'firefox' });
  assert.equal(runtime.hasProfile(), true);
  rmSync(firefoxProfile, { recursive: true, force: true });
  assert.equal(runtime.hasProfile(), false, 'a chosen Firefox partition does not fall back to the old Chromium profile');
  await runtime.close();
});

test('clearProfiles clears every existing campus partition and reports partial failure', async (t) => {
  const dir = tempDir(t);
  const profile = join(dir, 'school-browser');
  const firefoxProfile = join(dir, 'school-browser-firefox');
  mkdirSync(profile, { recursive: true });
  mkdirSync(firefoxProfile, { recursive: true });
  const cleared = [];
  const makeContext = (label) => fakeContext({ clearCookies: () => { cleared.push(label); } });
  const candidates = [
    { id: 'chrome', engine: 'chromium', channel: 'chrome', profileDir: profile },
    { id: 'firefox', engine: 'firefox', executablePath: '/usr/bin/firefox', profileDir: firefoxProfile }
  ];
  const drivers = fakeDriver({
    all: (call) => makeContext(call.profileDir)
  });
  const runtime = createSchoolBrowserRuntime({
    dir,
    platform: 'linux',
    arch: 'x64',
    driver: drivers,
    candidates: () => candidates,
    profilePartitions: partitionList(profile, firefoxProfile)
  });
  assert.equal(await runtime.clearProfiles(), true);
  assert.deepEqual(cleared, [profile, firefoxProfile]);
  await runtime.close();

  const failingClears = [];
  const partial = createSchoolBrowserRuntime({
    dir,
    platform: 'linux',
    arch: 'x64',
    driver: fakeDriver({
      all: (call) => {
        if (call.profileDir === firefoxProfile) throw new Error('Firefox is already running');
        return fakeContext({ clearCookies: () => { failingClears.push(call.profileDir); } });
      }
    }),
    candidates: () => candidates,
    profilePartitions: partitionList(profile, firefoxProfile)
  });
  assert.equal(await partial.clearProfiles(), false);
  assert.deepEqual(failingClears, [profile], 'one failed partition must not hide other failures or successes');
  await partial.close();

  const missingEngine = createSchoolBrowserRuntime({
    dir,
    platform: 'linux',
    arch: 'x64',
    driver: fakeDriver({
      all: (call) => fakeContext({ clearCookies: () => { failingClears.push(call.profileDir); } })
    }),
    candidates: () => [candidates[0]],
    profilePartitions: partitionList(profile, firefoxProfile)
  });
  assert.equal(await missingEngine.clearProfiles(), false, 'existing partition without its engine executable fails');
  await missingEngine.close();

  const launcherCalls = [];
  const launcherRuntime = createSchoolBrowserRuntime({
    dir,
    launcher: async (profileDir, options) => {
      launcherCalls.push({ profileDir, headless: options.headless });
      if (profileDir === firefoxProfile) throw new Error('locked');
      return fakeContext({ clearCookies: () => { failingClears.push(profileDir); } });
    },
    profilePartitions: partitionList(profile, firefoxProfile)
  });
  const before = launcherCalls.length;
  assert.equal(await launcherRuntime.clearProfiles(), false);
  assert.equal(launcherCalls.length - before, 2, 'every existing partition is attempted');
  await launcherRuntime.close();

  const emptyDir = tempDir(t);
  const empty = createSchoolBrowserRuntime({
    dir: emptyDir,
    driver: fakeDriver({
      all: () => { throw new Error('must not launch when no profile exists'); }
    }),
    profilePartitions: partitionList(join(emptyDir, 'school-browser'), join(emptyDir, 'school-browser-firefox'))
  });
  assert.equal(await empty.clearProfiles(), true);
  await empty.close();

  // A linked profile directory must never be followed into an everyday browser profile.
  const linkedDir = tempDir(t);
  const dailyBrowser = tempDir(t);
  const linkedProfile = join(linkedDir, 'school-browser');
  symlinkSync(dailyBrowser, linkedProfile, process.platform === 'win32' ? 'junction' : 'dir');
  const linkedRuntime = createSchoolBrowserRuntime({
    dir: linkedDir,
    platform: 'linux',
    arch: 'x64',
    driver: fakeDriver({
      all: () => { throw new Error('linked profile must not be opened'); }
    }),
    candidates: () => [{
      id: 'chrome',
      engine: 'chromium',
      channel: 'chrome',
      profileDir: linkedProfile
    }],
    profilePartitions: partitionList(linkedProfile, join(linkedDir, 'school-browser-firefox'))
  });
  await assert.rejects(
    linkedRuntime.open({}),
    (error) => error instanceof LaunchError && error.reason === 'browser_launch_failed'
  );
  assert.equal(await linkedRuntime.clearProfiles(), false);
  assert.deepEqual(readdirSync(dailyBrowser), [], 'the linked everyday profile is never touched');
  await linkedRuntime.close();

  // A clear whose context cannot be closed is not a successful clear.
  const closeDir = tempDir(t);
  const closeProfile = join(closeDir, 'school-browser');
  const closeFirefox = join(closeDir, 'school-browser-firefox');
  mkdirSync(closeProfile, { recursive: true });
  mkdirSync(closeFirefox, { recursive: true });
  let closeClears = 0;
  const closeFails = createSchoolBrowserRuntime({
    dir: closeDir,
    platform: 'linux',
    arch: 'x64',
    driver: fakeDriver({
      all: (call) => {
        const context = fakeContext({ clearCookies: () => { closeClears += 1; } });
        if (call.profileDir === closeProfile) {
          context.close = async () => { throw new Error('browser process did not exit'); };
        }
        return context;
      }
    }),
    candidates: () => [
      { id: 'chrome', engine: 'chromium', channel: 'chrome', profileDir: closeProfile },
      { id: 'firefox', engine: 'firefox', executablePath: '/usr/bin/firefox', profileDir: closeFirefox }
    ],
    profilePartitions: partitionList(closeProfile, closeFirefox)
  });
  assert.equal(await closeFails.clearProfiles(), false);
  assert.equal(closeClears, 2, 'both partitions are attempted even when one close fails');
  await closeFails.close();

  // Unreadable partitions and linked directories are failures, never silent skips.
  const blockedDir = tempDir(t);
  writeFileSync(join(blockedDir, 'blocked'), 'not a directory');
  const blockedPartitions = () => [
    { kind: 'chromium', engine: 'chromium', profileDir: join(blockedDir, 'blocked', 'profile') }
  ];
  const blockedRuntime = createSchoolBrowserRuntime({
    dir: blockedDir,
    driver: fakeDriver({
      all: () => { throw new Error('unreadable partition must not launch'); }
    }),
    candidates: () => [],
    profilePartitions: blockedPartitions
  });
  assert.equal(await blockedRuntime.clearProfiles(), false);
  await blockedRuntime.close();
});

test('install verifies with a task temp profile, tracks active builds and cancels on close', async (t) => {
  const dir = tempDir(t);
  const profile = join(dir, 'school-browser');
  const firefoxProfile = join(dir, 'school-browser-firefox');
  const tempRoot = tempDir(t);
  const managedRoot = join(dir, 'school-browsers', 'chromium-1255');
  const managedExecutable = join(managedRoot, 'chrome-linux64', 'chrome');
  let verifyProfile = null;
  let openedPage = false;
  let closedVerify = false;
  const verifyContext = {
    async newPage() {
      openedPage = true;
      return { isClosed: () => false };
    },
    async close() {
      closedVerify = true;
    },
    on() {}
  };
  const driver = fakeDriver({
    chromium: (call) => {
      if (call.profileDir === profile) return fakeContext({ version: '159.0.8154.6' });
      verifyProfile = call.profileDir;
      assert.equal(call.options.executablePath, managedExecutable);
      assert.equal(call.options.headless, true);
      assert.ok(call.options.args.includes('--no-first-run'));
      return verifyContext;
    }
  });
  let capturedOptions = null;
  let activeDuringInstall = null;
  const runtime = createSchoolBrowserRuntime({
    dir,
    platform: 'linux',
    arch: 'x64',
    tempRoot,
    driver,
    candidates: () => [{ id: 'managed', engine: 'chromium', executablePath: managedExecutable, profileDir: profile }],
    profilePartitions: partitionList(profile, firefoxProfile),
    installer: async (browsersDir, options) => {
      assert.equal(browsersDir, join(dir, SCHOOL_BROWSERS_DIR));
      capturedOptions = options;
      assert.equal(typeof options.verify, 'function');
      assert.equal(typeof options.isInUse, 'function');
      const ok = await options.verify({
        browsersDir,
        revision: '1255',
        root: managedRoot,
        executable: managedExecutable,
        engine: 'chromium',
        signal: options.signal
      });
      activeDuringInstall = options.isInUse(managedRoot, '1254');
      return ok ? { ok: true } : { ok: false, message: '浏览器下载完成但无法启动，请稍后重试。' };
    }
  });
  const active = await runtime.open({ headless: true });
  assert.equal(capturedOptions, null);
  const result = await runtime.install();
  assert.deepEqual(result, { ok: true });
  assert.equal(verifyProfile !== null, true);
  assert.equal(verifyProfile.startsWith(tempRoot), true, 'verification uses a task-local profile');
  assert.equal(verifyProfile.includes('dsh-ustc-campus-browser-verify-'), true);
  assert.equal(existsSync(verifyProfile), false, 'temporary verification profile is removed');
  assert.equal(openedPage, true);
  assert.equal(closedVerify, true);
  assert.equal(activeDuringInstall, true, 'active managed build is reported in use during cleanup');
  await active.close();
  assert.equal(capturedOptions.isInUse(managedRoot, '1254'), false);
  await runtime.close();

  let installed = 0;
  const gate = Promise.withResolvers();
  const installing = createSchoolBrowserRuntime({
    dir: tempDir(t),
    driver: fakeDriver({}),
    candidates: () => [],
    installer: async () => {
      installed += 1;
      return gate.promise;
    }
  });
  const first = installing.install();
  const second = installing.install();
  assert.equal(first, second, 'one runtime shares its in-flight install');
  gate.resolve({ ok: true });
  assert.deepEqual(await first, { ok: true });
  assert.equal(installed, 1);
  await installing.close();
  assert.deepEqual(await installing.install(), { ok: false, message: '校园会话已关闭。' });

  let aborted = false;
  let abortedPromise = null;
  const cancelling = createSchoolBrowserRuntime({
    dir: tempDir(t),
    driver: fakeDriver({}),
    candidates: () => [],
    installer: (browsersDir, options) => {
      abortedPromise = new Promise((resolve) => {
        options.signal.addEventListener('abort', () => {
          aborted = true;
          resolve({ ok: false, message: '浏览器下载已取消。' });
        }, { once: true });
      });
      return abortedPromise;
    }
  });
  const pending = cancelling.install();
  await Promise.resolve();
  await cancelling.close();
  assert.equal(aborted, true);
  assert.deepEqual(await pending, { ok: false, message: '浏览器下载已取消。' });

  const seamDir = tempDir(t);
  const seamCalls = [];
  const seam = createSchoolBrowserRuntime({
    dir: seamDir,
    driver: fakeDriver({}),
    candidates: () => [],
    browserInstaller: async (browsersDir) => {
      seamCalls.push(browsersDir);
      return { ok: false, message: '浏览器下载失败，请检查网络后重试。' };
    }
  });
  assert.deepEqual(await seam.install(), { ok: false, message: '浏览器下载失败，请检查网络后重试。' });
  assert.deepEqual(seamCalls, [join(seamDir, SCHOOL_BROWSERS_DIR)]);
  await seam.close();
});

test('real discovery keeps a verified Firefox choice over a newly installed Chrome', async (t) => {
  const run = (dir, files, handlers) => {
    const drivers = fakeDriver(handlers);
    const runtime = createSchoolBrowserRuntime({
      dir,
      platform: 'win32',
      arch: 'x64',
      env: { PROGRAMFILES: join(dir, 'program-files') },
      home: dir,
      driver: drivers,
      candidates: (args) => browserCandidates({
        ...args,
        probe: { isFile: (path) => files.has(path) }
      })
    });
    return { runtime, drivers };
  };
  const root = tempDir(t);
  const firefoxExe = join(root, 'program-files', 'Mozilla Firefox', 'firefox.exe');
  const chromeExe = join(root, 'program-files', 'Google', 'Chrome', 'Application', 'chrome.exe');
  const onlyFirefox = new Set([firefoxExe]);
  const first = run(root, onlyFirefox, {
    firefox: () => fakeContext({ version: '159.0' })
  });
  const firefoxContext = await first.runtime.open({});
  assert.deepEqual(first.runtime.browserInfo(firefoxContext), { source: 'firefox', major: 159 });
  first.runtime.rememberVerified(firefoxContext);
  await firefoxContext.close();
  await first.runtime.close();

  const withChrome = new Set([firefoxExe, chromeExe]);
  const second = run(root, withChrome, {
    firefox: () => fakeContext({ version: '159.0' }),
    chromium: () => { throw new Error('new Chrome must not displace verified Firefox'); }
  });
  const remembered = await second.runtime.open({});
  assert.deepEqual(second.runtime.browserInfo(remembered), { source: 'firefox', major: 159 });
  assert.equal(second.drivers.calls.length, 1);
  assert.equal(second.drivers.calls[0].engine, 'firefox');
  await remembered.close();
  await second.runtime.close();

  const corruptRoot = tempDir(t);
  const corruptFirefox = join(corruptRoot, 'program-files', 'Mozilla Firefox', 'firefox.exe');
  const corruptChrome = join(corruptRoot, 'program-files', 'Google', 'Chrome', 'Application', 'chrome.exe');
  mkdirSync(corruptRoot, { recursive: true });
  writeFileSync(join(corruptRoot, 'browser-choice.json'), 'not-json');
  const corrupt = run(corruptRoot, new Set([corruptFirefox, corruptChrome]), {
    chromium: () => fakeContext({ version: '159.0' }),
    firefox: () => fakeContext({ version: '159.0' })
  });
  const corruptContext = await corrupt.runtime.open({});
  assert.equal(corrupt.runtime.browserInfo(corruptContext).source, 'chrome', 'corrupt preference falls back to default order');
  await corruptContext.close();
  await corrupt.runtime.close();
});

test('an inaccessible Snap profile is skipped for the next candidate', async (t) => {
  const dir = tempDir(t);
  const blocking = join(dir, 'snap-parent');
  writeFileSync(blocking, 'file blocking snap profile');
  const snapProfile = join(blocking, 'ustc-campus', 'hash');
  const regularProfile = join(dir, 'school-browser');
  const drivers = fakeDriver({
    chromium: (call) => {
      assert.equal(call.profileDir, regularProfile);
      return fakeContext({ version: '159.0' });
    }
  });
  const runtime = createSchoolBrowserRuntime({
    dir,
    platform: 'linux',
    arch: 'x64',
    driver: drivers,
    candidates: () => [
      { id: 'chromium-snap', engine: 'chromium', executablePath: '/snap/bin/chromium', profileDir: snapProfile },
      { id: 'chrome', engine: 'chromium', channel: 'chrome', profileDir: regularProfile }
    ],
    profilePartitions: partitionList(regularProfile, join(dir, 'school-browser-firefox'))
  });
  const context = await runtime.open({});
  assert.deepEqual(runtime.browserInfo(context), { source: 'chrome', major: 159 });
  assert.equal(drivers.calls.length, 1);
  await runtime.close();
});

test('browserInfo reports unknown contexts safely and canInstall is limited to installable failures', async (t) => {
  const dir = tempDir(t);
  const runtime = createSchoolBrowserRuntime({
    dir,
    platform: 'linux',
    arch: 'x64',
    driver: fakeDriver({}),
    candidates: () => [],
    profilePartitions: partitionList(join(dir, 'school-browser'), join(dir, 'school-browser-firefox'))
  });
  assert.deepEqual(runtime.browserInfo(null), { source: null, major: null });
  assert.deepEqual(runtime.browserInfo({}), { source: null, major: null });
  assert.equal(runtime.canInstall('browser_missing'), true);
  assert.equal(runtime.canInstall('browser_launch_failed'), true);
  assert.equal(runtime.canInstall('browser_profile_locked'), false);
  assert.equal(runtime.canInstall('browser_module_failed'), false);
  assert.equal(runtime.canInstall('auth'), false);
  await runtime.close();

  const unsupported = createSchoolBrowserRuntime({
    dir,
    platform: 'aix',
    arch: 'ppc64',
    driver: fakeDriver({}),
    candidates: () => []
  });
  assert.equal(unsupported.canInstall('browser_missing'), false);
  await unsupported.close();
});
