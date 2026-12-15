import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  cleanupManagedChromium,
  installEnvironment,
  installManagedChromium,
  OWNERSHIP_MARKER,
  resolvePlaywrightCli
} from '../src/school-browser-install.mjs';
import {
  managedChromiumLayout,
  targetChromiumRevision
} from '../src/school-browser-candidates.mjs';

const REVISION = String(targetChromiumRevision());
const LAYOUT = managedChromiumLayout();

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-ustc-campus-browser-install-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function browsersDir(t) {
  return join(tempDir(t), 'school-browsers');
}

function installDir(browsers, revision, { complete = true, executable = true, owned = false } = {}) {
  const root = join(browsers, `chromium-${revision}`);
  mkdirSync(join(root, ...LAYOUT.slice(0, -1)), { recursive: true });
  if (executable) writeFileSync(join(root, ...LAYOUT), '');
  if (complete) writeFileSync(join(root, 'INSTALLATION_COMPLETE'), '');
  if (owned) writeFileSync(join(root, OWNERSHIP_MARKER), 'test-owned\n');
  return { root, executable: join(root, ...LAYOUT), marker: join(root, OWNERSHIP_MARKER) };
}

function fakeChild({ code = 0, error = null, hang = false, output = '', killCloses = false } = {}) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.killed = false;
  child.kill = () => {
    child.killed = true;
    if (killCloses) queueMicrotask(() => child.emit('close', null, 'SIGTERM'));
  };
  if (!hang) {
    queueMicrotask(() => {
      child.stdout.emit('data', output);
      if (error) child.emit('error', error);
      else if (!killCloses) child.emit('close', code);
    });
  }
  return child;
}

function spawnInstalling(calls, browsers, revision, options = {}) {
  return (command, args, childOptions) => {
    calls.push({ command, args, childOptions });
    installDir(browsers, revision);
    return fakeChild(options);
  };
}

test('the download only ever runs the CLI of the installed playwright-core', () => {
  const cli = resolvePlaywrightCli();
  assert.ok(existsSync(cli));
  assert.match(cli.replace(/\\/g, '/'), /node_modules\/playwright-core\/cli\.js$/);
});

test('the download environment targets the plugin directory and never skips itself', () => {
  const base = { PATH: '/usr/bin', PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: '1', PLAYWRIGHT_BROWSERS_PATH: '/machine-wide' };
  const plain = installEnvironment('/plugin/school-browsers', base, false);
  assert.equal(plain.PLAYWRIGHT_BROWSERS_PATH, '/plugin/school-browsers');
  assert.equal(plain.PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD, undefined);
  assert.equal(plain.ELECTRON_RUN_AS_NODE, undefined);
  assert.equal(plain.PATH, '/usr/bin');
  assert.equal(base.PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD, '1', 'the host environment is not mutated');
  assert.equal(installEnvironment('/plugin/school-browsers', base, true).ELECTRON_RUN_AS_NODE, '1');
});

test('an explicit install targets the bundled revision and shares one download per directory', async (t) => {
  const browsers = browsersDir(t);
  const calls = [];
  const verifyCalls = [];
  const options = {
    spawn: spawnInstalling(calls, browsers, REVISION, { output: 'https://cdn.example/private?token=secret\n' }),
    cli: () => '/plugin/node_modules/playwright-core/cli.js',
    verify: async (candidate) => { verifyCalls.push(candidate); return true; }
  };

  const first = installManagedChromium(browsers, options);
  const second = installManagedChromium(browsers, options);
  assert.equal(first, second, 'a concurrent request shares the one download');
  assert.deepEqual(await first, { ok: true });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, process.execPath);
  assert.deepEqual(calls[0].args, [
    '/plugin/node_modules/playwright-core/cli.js', 'install', 'chromium', '--no-shell', '--no-progress', '--no-remove'
  ]);
  assert.equal(calls[0].childOptions.shell, false);
  assert.equal(calls[0].childOptions.windowsHide, true);
  assert.equal(calls[0].childOptions.env.PLAYWRIGHT_BROWSERS_PATH, browsers);
  assert.equal(existsSync(join(browsers, `chromium-${REVISION}`, 'INSTALLATION_COMPLETE')), true);
  assert.equal(existsSync(join(browsers, `chromium-${REVISION}`, OWNERSHIP_MARKER)), true);
  assert.deepEqual(verifyCalls, [{
    browsersDir: browsers,
    revision: REVISION,
    root: join(browsers, `chromium-${REVISION}`),
    executable: join(browsers, `chromium-${REVISION}`, ...LAYOUT),
    engine: 'chromium',
    signal: null
  }]);

  const again = await installManagedChromium(browsers, {
    spawn: () => { throw new Error('must not download again'); },
    cli: () => { throw new Error('must not be needed'); },
    verify: async (candidate) => { verifyCalls.push(candidate); return true; }
  });
  assert.deepEqual(again, { ok: true });
  assert.equal(calls.length, 1, 'a verified target is not downloaded again');
  assert.equal(verifyCalls.length, 2, 'an existing target is still verified before being reused');
});

test('an older working build never short-circuits an explicit install of the target revision', async (t) => {
  const browsers = browsersDir(t);
  const old = installDir(browsers, Number(REVISION) - 1);
  const calls = [];
  const verify = [];
  const result = await installManagedChromium(browsers, {
    spawn: spawnInstalling(calls, browsers, REVISION),
    cli: () => '/plugin/cli.js',
    verify: async (candidate) => { verify.push(candidate); return true; }
  });
  assert.deepEqual(result, { ok: true });
  assert.equal(calls.length, 1);
  assert.ok(!calls[0].args.includes('--force'), 'a fresh target does not need --force');
  assert.ok(existsSync(old.executable), 'the older working build stays until the new one is verified');
  assert.equal(existsSync(join(browsers, `chromium-${REVISION}`, OWNERSHIP_MARKER)), true);
  assert.equal(verify.length, 1);
  assert.equal(verify[0].revision, REVISION);
  assert.equal(verify[0].executable, join(browsers, `chromium-${REVISION}`, ...LAYOUT));
});

test('a partial target is repaired with --force', async (t) => {
  const browsers = browsersDir(t);
  const root = join(browsers, `chromium-${REVISION}`);
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, 'partial-file'), '');
  const calls = [];
  const result = await installManagedChromium(browsers, {
    spawn: spawnInstalling(calls, browsers, REVISION),
    cli: () => '/plugin/cli.js',
    verify: async () => true
  });
  assert.deepEqual(result, { ok: true });
  assert.equal(calls.length, 1);
  assert.ok(calls[0].args.includes('--force'));
  assert.ok(calls[0].args.includes('--no-remove'));
  assert.equal(existsSync(join(browsers, `chromium-${REVISION}`, OWNERSHIP_MARKER)), true);
});

test('a damaged target fails verification, is repaired with --force, and a failed repair keeps retry available', async (t) => {
  const browsers = browsersDir(t);
  const old = installDir(browsers, Number(REVISION) - 1, { owned: true });
  const target = installDir(browsers, REVISION);
  let verifies = 0;
  const calls = [];
  const recycled = [];
  const result = await installManagedChromium(browsers, {
    spawn: spawnInstalling(calls, browsers, REVISION),
    cli: () => '/plugin/cli.js',
    verify: async () => { verifies += 1; return false; },
    isInUse: () => false,
    recycle: async (path) => { recycled.push(path); return true; }
  });
  assert.equal(result.ok, false);
  assert.match(result.message, /无法启动/);
  assert.deepEqual(Object.keys(result), ['ok', 'message']);
  assert.equal(verifies, 2, 'the damaged target is verified, repaired once, then verified again');
  assert.ok(calls[0].args.includes('--force'));
  assert.ok(existsSync(old.executable), 'failed verification never recycles the older build');
  assert.ok(existsSync(target.executable), 'the failed target remains for the next repair');
  assert.equal(existsSync(target.marker), false, 'a failed verification never marks the target as owned');
  assert.deepEqual(recycled, []);

  let repaired = false;
  const retry = await installManagedChromium(browsers, {
    spawn: (command, args) => {
      calls.push({ command, args });
      repaired = true;
      return fakeChild({ code: 0 });
    },
    cli: () => '/plugin/cli.js',
    verify: async () => repaired,
    isInUse: () => false,
    recycle: async (path) => { recycled.push(path); return true; }
  });
  assert.deepEqual(retry, { ok: true });
  assert.ok(calls[1].args.includes('--force'), 'a retry against the unverifiable target repairs it');
  assert.equal(existsSync(target.marker), true, 'a verified repair marks the target as owned');
  assert.deepEqual(recycled, [old.root], 'only a verified repair recycles the superseded build');
});

test('cleanup recycles only complete owned builds, skips active ones, and keeps failures', async (t) => {
  const browsers = browsersDir(t);
  const oldComplete = installDir(browsers, 1250, { owned: true });
  const oldActive = installDir(browsers, 1251, { owned: true });
  const oldIncomplete = installDir(browsers, 1252, { complete: false });
  const oldDeclined = installDir(browsers, 1253, { owned: true });
  const oldUnowned = installDir(browsers, 1249);
  const target = installDir(browsers, REVISION, { owned: true });
  const unrelated = join(browsers, 'unrelated-dir');
  mkdirSync(unrelated);
  writeFileSync(join(browsers, 'chromium-9999'), 'not a directory');

  const recycled = [];
  const checked = [];
  const outcome = await cleanupManagedChromium(browsers, {
    keepRevision: REVISION,
    isInUse: (root, revision) => {
      checked.push([root, revision]);
      return revision === '1251';
    },
    recycle: async (path, root) => {
      recycled.push({ path, root });
      if (path === oldDeclined.root) return false;
      rmSync(path, { recursive: true, force: true });
      return true;
    }
  });

  assert.deepEqual(outcome.recycled, [oldComplete.root]);
  assert.ok(outcome.kept.includes(oldActive.root));
  assert.ok(outcome.kept.includes(oldIncomplete.root));
  assert.ok(outcome.kept.includes(oldDeclined.root));
  assert.ok(outcome.kept.includes(oldUnowned.root), 'a complete build without the ownership marker is never recycled');
  assert.ok(outcome.kept.includes(target.root));
  assert.deepEqual(recycled.map((entry) => entry.path).sort(), [oldComplete.root, oldDeclined.root].sort());
  assert.ok(recycled.every((entry) => entry.root === browsers));
  assert.ok(checked.some(([root, revision]) => root === oldActive.root && revision === '1251'));
  assert.ok(existsSync(oldActive.root));
  assert.ok(existsSync(oldIncomplete.root));
  assert.ok(existsSync(oldDeclined.root));
  assert.ok(existsSync(oldUnowned.root));
  assert.ok(existsSync(target.executable));
});

test('cleanup refuses to act without a complete kept target or when the recycler is unavailable', async (t) => {
  const browsers = browsersDir(t);
  const old = installDir(browsers, 1250, { owned: true });
  let calls = 0;
  const result = await cleanupManagedChromium(browsers, {
    keepRevision: 1251,
    recycle: async () => { calls += 1; return true; }
  });
  assert.deepEqual(result, { recycled: [], kept: [] });
  assert.equal(calls, 0);
  assert.ok(existsSync(old.root));

  installDir(browsers, 1251, { complete: false });
  const incomplete = await cleanupManagedChromium(browsers, {
    keepRevision: 1251,
    recycle: async () => { calls += 1; return true; }
  });
  assert.deepEqual(incomplete, { recycled: [], kept: [] });
  assert.equal(calls, 0);
});

test('successful install recycles superseded builds only after validation passes', async (t) => {
  const browsers = browsersDir(t);
  const old = installDir(browsers, 1250, { owned: true });
  const calls = [];
  const recycled = [];
  const result = await installManagedChromium(browsers, {
    spawn: spawnInstalling(calls, browsers, REVISION),
    cli: () => '/plugin/cli.js',
    verify: async () => true,
    isInUse: (root, revision) => {
      assert.equal(revision, '1250');
      return false;
    },
    recycle: async (path, root) => {
      recycled.push({ path, root });
      rmSync(path, { recursive: true, force: true });
      return true;
    }
  });
  assert.deepEqual(result, { ok: true });
  assert.deepEqual(recycled, [{ path: old.root, root: browsers }]);
  assert.equal(existsSync(old.root), false);
  assert.ok(existsSync(join(browsers, `chromium-${REVISION}`, 'INSTALLATION_COMPLETE')));
  assert.equal(existsSync(join(browsers, `chromium-${REVISION}`, OWNERSHIP_MARKER)), true);
});

test('a failed install reports fixed text and never the download log', async (t) => {
  const secret = 'https://cdn.example/private-path?token=abc';
  const cases = [
    [{ code: 1, output: secret }, /下载失败/],
    [{ error: new Error(secret) }, /无法启动/],
    [{ hang: true }, /超时/],
    [{ code: 0, output: secret }, /未完成/]
  ];
  for (const [childOptions, expected] of cases) {
    const browsers = browsersDir(t);
    const child = fakeChild(childOptions);
    const result = await installManagedChromium(browsers, {
      spawn: () => child,
      cli: () => '/plugin/cli.js',
      timeoutMs: childOptions.hang ? 20 : 1_000
    });
    assert.deepEqual(Object.keys(result), ['ok', 'message']);
    assert.equal(result.ok, false);
    assert.match(result.message, expected);
    assert.doesNotMatch(result.message, /cdn\.example|token=abc/);
    assert.equal(child.killed, childOptions.hang === true);
  }
});

test('install failures before the download starts need no network and no process', async (t) => {
  const dir = tempDir(t);
  let spawned = 0;
  const noSpawn = () => { spawned += 1; return fakeChild(); };

  const noCli = await installManagedChromium(join(dir, 'school-browsers'), {
    spawn: noSpawn,
    cli: () => { throw new Error('missing cli'); }
  });
  assert.equal(noCli.ok, false);
  assert.match(noCli.message, /浏览器驱动组件/);

  writeFileSync(join(dir, 'blocker'), '');
  const blocked = await installManagedChromium(join(dir, 'blocker', 'school-browsers'), {
    spawn: noSpawn,
    cli: () => '/plugin/cli.js'
  });
  assert.equal(blocked.ok, false);
  assert.match(blocked.message, /安装目录/);

  const supported = await installManagedChromium(join(dir, 'school-browsers'), {
    spawn: noSpawn,
    cli: () => { throw new Error('must not be needed'); },
    platform: 'aix',
    arch: 'x64'
  });
  assert.equal(supported.ok, false);
  assert.match(supported.message, /不支持/);
  assert.equal(spawned, 0);
});

test('an existing complete target returns without spawning when no validator is supplied', async (t) => {
  const browsers = browsersDir(t);
  installDir(browsers, REVISION);
  let spawned = 0;
  const result = await installManagedChromium(browsers, {
    spawn: () => { spawned += 1; return fakeChild(); },
    cli: () => { throw new Error('must not be needed'); }
  });
  assert.deepEqual(result, { ok: true });
  assert.equal(spawned, 0);
});

test('aborting before the child starts cancels without spawning or leaking output', async (t) => {
  const browsers = browsersDir(t);
  const controller = new AbortController();
  controller.abort();
  let spawned = 0;
  const result = await installManagedChromium(browsers, {
    spawn: () => { spawned += 1; return fakeChild(); },
    cli: () => '/plugin/cli.js',
    signal: controller.signal
  });
  assert.deepEqual(result, { ok: false, message: '浏览器下载已取消。' });
  assert.equal(spawned, 0);
});

test('aborting one profile download waits for its child and leaves another profile untouched', async (t) => {
  const dir = tempDir(t);
  const a = join(dir, 'a', 'school-browsers');
  const b = join(dir, 'b', 'school-browsers');
  const controller = new AbortController();
  const childA = fakeChild({ hang: true, killCloses: false });
  const childB = fakeChild({ hang: true, killCloses: false });
  const started = [];
  let verifies = 0;
  let recycled = 0;

  const installA = (signal, spawn) => installManagedChromium(a, {
    spawn: (command, args, options) => {
      started.push({ browsers: a, command, args, options });
      return spawn();
    },
    cli: () => '/plugin/cli.js',
    signal,
    verify: async () => { verifies += 1; return true; },
    isInUse: () => false,
    recycle: async () => { recycled += 1; return true; }
  });

  const pendingA = installA(controller.signal, () => childA);
  let settled = false;
  const settledA = pendingA.then((result) => { settled = true; return result; });
  const pendingB = installManagedChromium(b, {
    spawn: (command, args, options) => {
      started.push({ browsers: b, command, args, options });
      return childB;
    },
    cli: () => '/plugin/cli.js',
    verify: async () => true
  });

  assert.equal(started.length, 2);
  controller.abort();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(childA.killed, true);
  assert.equal(settled, false, 'cancellation waits for the child to exit');
  assert.equal(childB.killed, false, 'another profile download is not cancelled');
  assert.equal(recycled, 0);
  assert.equal(verifies, 0);

  childA.emit('close', null, 'SIGTERM');
  assert.deepEqual(await settledA, { ok: false, message: '浏览器下载已取消。' });
  assert.equal(verifies, 0);

  installDir(b, REVISION);
  childB.emit('close', 0);
  assert.deepEqual(await pendingB, { ok: true });

  let retried = 0;
  const retry = installA(null, () => {
    retried += 1;
    const child = fakeChild({ code: 0 });
    installDir(a, REVISION);
    return child;
  });
  assert.deepEqual(await retry, { ok: true });
  assert.equal(retried, 1, 'a cancelled download clears the per-directory slot');
});

test('aborting while validation is pending resolves cancelled and never recycles', async (t) => {
  const browsers = browsersDir(t);
  const controller = new AbortController();
  let releaseVerify;
  let recycleCalls = 0;
  const calls = [];
  const pending = installManagedChromium(browsers, {
    spawn: spawnInstalling(calls, browsers, REVISION),
    cli: () => '/plugin/cli.js',
    signal: controller.signal,
    verify: () => new Promise((resolve) => { releaseVerify = resolve; }),
    isInUse: () => false,
    recycle: async () => { recycleCalls += 1; return true; }
  });
  while (!releaseVerify) await Promise.resolve();
  controller.abort();
  releaseVerify(true);
  assert.deepEqual(await pending, { ok: false, message: '浏览器下载已取消。' });
  assert.equal(recycleCalls, 0);
  assert.equal(existsSync(join(browsers, `chromium-${REVISION}`, OWNERSHIP_MARKER)), false);
});

test('each profile directory gets its own download and never shares an outcome', async (t) => {
  const dir = tempDir(t);
  const started = [];
  const children = [];
  const install = (browsers) => installManagedChromium(browsers, {
    spawn: () => {
      started.push(browsers);
      const child = fakeChild({ hang: true });
      children.push(child);
      return child;
    },
    cli: () => '/plugin/cli.js',
    timeoutMs: 10_000
  });

  const first = install(join(dir, 'a', 'school-browsers'));
  const second = install(join(dir, 'b', 'school-browsers'));
  assert.notEqual(first, second);
  assert.deepEqual(started, [join(dir, 'a', 'school-browsers'), join(dir, 'b', 'school-browsers')]);

  children[0].emit('close', 1);
  children[1].emit('close', 0);
  assert.equal((await first).ok, false);
  assert.equal((await second).ok, false, 'an incomplete download is never reported as installed');

  const retry = install(join(dir, 'a', 'school-browsers'));
  assert.equal(started.length, 3, 'a finished download does not block the next request');
  children[2].emit('close', 1);
  assert.equal((await retry).ok, false);
});

test('validation exceptions become fixed failure text', async (t) => {
  const browsers = browsersDir(t);
  const calls = [];
  const result = await installManagedChromium(browsers, {
    spawn: spawnInstalling(calls, browsers, REVISION),
    cli: () => '/plugin/cli.js',
    verify: async () => { throw new Error('secret path C:\\Users\\private'); }
  });
  assert.equal(result.ok, false);
  assert.match(result.message, /无法启动/);
  assert.doesNotMatch(result.message, /secret path|Users/);
});


test('cleanup never recycles a complete build without the plugin ownership marker', async (t) => {
  const browsers = browsersDir(t);
  const keep = installDir(browsers, REVISION, { owned: true });
  const owned = installDir(browsers, 1250, { owned: true });
  const unowned = installDir(browsers, 1251);
  const recycled = [];
  const outcome = await cleanupManagedChromium(browsers, {
    keepRevision: REVISION,
    isInUse: () => false,
    recycle: async (path) => {
      recycled.push(path);
      rmSync(path, { recursive: true, force: true });
      return true;
    }
  });
  assert.deepEqual(outcome.recycled, [owned.root]);
  assert.deepEqual(recycled, [owned.root]);
  assert.ok(outcome.kept.includes(unowned.root));
  assert.ok(outcome.kept.includes(keep.root));
  assert.ok(existsSync(unowned.root));
});

test('root and target links are refused before repair can run --force', async (t) => {
  const dir = tempDir(t);

  const externalParent = join(dir, 'external');
  const external = installDir(externalParent, REVISION);
  const browsers = join(dir, 'a', 'school-browsers');
  mkdirSync(browsers, { recursive: true });
  symlinkSync(external.root, join(browsers, `chromium-${REVISION}`), 'junction');
  let cliA = 0;
  let spawnA = 0;
  const linkedRoot = await installManagedChromium(browsers, {
    cli: () => { cliA += 1; return '/plugin/cli.js'; },
    spawn: () => { spawnA += 1; return fakeChild(); },
    verify: async () => true
  });
  assert.equal(linkedRoot.ok, false);
  assert.match(linkedRoot.message, /链接/);
  assert.equal(cliA, 0);
  assert.equal(spawnA, 0);
  assert.ok(existsSync(external.executable), 'linked repair target outside the managed root is untouched');

  const browsers2 = join(dir, 'b', 'school-browsers');
  const root = join(browsers2, `chromium-${REVISION}`);
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, 'INSTALLATION_COMPLETE'), '');
  const externalLayoutParent = join(dir, 'external-layout');
  const externalLayout = installDir(externalLayoutParent, REVISION);
  symlinkSync(join(externalLayout.root, LAYOUT[0]), join(root, LAYOUT[0]), 'junction');
  let cliB = 0;
  let spawnB = 0;
  const linkedTarget = await installManagedChromium(browsers2, {
    cli: () => { cliB += 1; return '/plugin/cli.js'; },
    spawn: () => { spawnB += 1; return fakeChild(); },
    verify: async () => false
  });
  assert.equal(linkedTarget.ok, false);
  assert.match(linkedTarget.message, /链接/);
  assert.equal(cliB, 0);
  assert.equal(spawnB, 0);
  assert.ok(existsSync(externalLayout.executable));
});
