import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

import {
  BROWSER_SOURCES,
  browserCandidates,
  browserPartitionForSource,
  browserProfilePartitions,
  chromiumTarget,
  findSnapBrowser,
  isSnapLauncher,
  managedChromiumExecutable,
  managedChromiumInstall,
  managedChromiumInstalls,
  managedChromiumLayout,
  managedChromiumLayouts,
  managedChromiumRoot,
  readBrowserChoice,
  saveBrowserChoice,
  SCHOOL_FIREFOX_PROFILE_DIR,
  SCHOOL_PROFILE_DIR,
  snapProfileDir,
  snapProfileHash,
  systemChromiumExecutables,
  systemFirefoxExecutables,
  targetChromiumRevision
} from '../src/school-browser-candidates.mjs';

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-ustc-campus-candidates-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Filesystem seam for deterministic cross-platform discovery tests. */
function fakeProbe({ files = [], dirs = [], links = {}, contents = {}, realpaths = {}, readdirs = {} } = {}) {
  const fileSet = new Set(files);
  const dirSet = new Set(dirs);
  const linkMap = new Map(Object.entries(links));
  const contentMap = new Map(Object.entries(contents));
  const realpathMap = new Map(Object.entries(realpaths));
  const readdirMap = new Map(Object.entries(readdirs));
  const targetExists = (path) => {
    if (fileSet.has(path) || dirSet.has(path)) return true;
    const target = linkMap.get(path);
    return target ? targetExists(target) : false;
  };
  const follow = (path) => {
    let current = path;
    const seen = new Set();
    while (linkMap.has(current) && !seen.has(current)) {
      seen.add(current);
      current = linkMap.get(current);
    }
    return current;
  };
  return {
    isFile(path) {
      return fileSet.has(path) || (linkMap.has(path) && targetExists(path));
    },
    isDirectory(path) {
      return dirSet.has(path);
    },
    isSymbolicLink(path) {
      return linkMap.has(path);
    },
    realpath(path) {
      if (realpathMap.has(path)) return realpathMap.get(path);
      return follow(path);
    },
    readHead(path) {
      return contentMap.get(path) ?? '';
    },
    readdir(path) {
      if (readdirMap.has(path)) return readdirMap.get(path);
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    }
  };
}

function installManaged(browsersDir, revision, { platform = 'linux', arch = 'x64', complete = true, layoutIndex = 0 } = {}) {
  const layout = managedChromiumLayouts({ platform, arch })[layoutIndex];
  assert.ok(layout, `no layout for ${platform}/${arch}`);
  const root = join(browsersDir, `chromium-${revision}`);
  const executable = join(root, ...layout);
  mkdirSync(join(executable, '..'), { recursive: true });
  writeFileSync(executable, '');
  if (complete) writeFileSync(join(root, 'INSTALLATION_COMPLETE'), '');
  return { root, executable };
}

test('managed Chromium layouts cover three platforms, all architectures and legacy names', () => {
  assert.deepEqual(managedChromiumLayout({ platform: 'win32', arch: 'x64' }), ['chrome-win64', 'chrome.exe']);
  assert.deepEqual(managedChromiumLayout({ platform: 'win32', arch: 'arm64' }), ['chrome-win64', 'chrome.exe']);

  assert.deepEqual(
    managedChromiumLayouts({ platform: 'darwin', arch: 'arm64' }).map((layout) => layout[0]),
    ['chrome-mac-arm64']
  );
  assert.ok(managedChromiumLayout({ platform: 'darwin', arch: 'arm64' }).includes('Google Chrome for Testing.app'));
  assert.deepEqual(
    managedChromiumLayouts({ platform: 'darwin', arch: 'x64' }).map((layout) => layout[0]),
    ['chrome-mac-x64', 'chrome-mac']
  );

  assert.deepEqual(
    managedChromiumLayouts({ platform: 'linux', arch: 'x64' }).map((layout) => layout.join('/')),
    ['chrome-linux64/chrome', 'chrome-linux/chrome']
  );
  assert.deepEqual(managedChromiumLayout({ platform: 'linux', arch: 'arm64' }), ['chrome-linux-arm64', 'chrome']);

  assert.equal(managedChromiumLayout({ platform: 'aix', arch: 'x64' }), null);
  assert.deepEqual(managedChromiumLayouts({ platform: 'aix', arch: 'x64' }), []);
});

test('target Chromium revision follows playwright-core browsers.json and platform overrides', (t) => {
  assert.equal(targetChromiumRevision({ platform: 'win32', arch: 'x64' }), '1255');
  assert.equal(targetChromiumRevision({ platform: 'darwin', arch: 'arm64' }), '1255');
  assert.equal(targetChromiumRevision({ platform: 'linux', arch: 'x64' }), '1255');

  const target = chromiumTarget({ platform: 'darwin', arch: 'arm64' });
  assert.equal(target.revision, '1255');
  assert.equal(target.supported, true);
  assert.equal(target.layout[0], 'chrome-mac-arm64');
  assert.deepEqual(target.layouts, managedChromiumLayouts({ platform: 'darwin', arch: 'arm64' }));

  const unsupported = chromiumTarget({ platform: 'aix', arch: 'x64' });
  assert.equal(unsupported.supported, false);
  assert.equal(unsupported.layout, null);
  assert.deepEqual(unsupported.layouts, []);

  const manifest = {
    browsers: [{
      name: 'chromium',
      revision: '1300',
      revisionOverrides: {
        'mac14-arm64': '2251',
        'mac15-arm64': '2252',
        win64: '1301'
      }
    }]
  };
  assert.equal(
    targetChromiumRevision({ platform: 'darwin', arch: 'arm64', manifest, platformKey: 'mac14-arm64' }),
    '2251'
  );
  assert.equal(targetChromiumRevision({ platform: 'win32', arch: 'x64', manifest }), '1301');
  const fallbackManifest = {
    browsers: [{ name: 'chromium', revision: '1300', revisionOverrides: { 'mac15-arm64': '2252' } }]
  };
  assert.equal(
    targetChromiumRevision({ platform: 'darwin', arch: 'arm64', manifest: fallbackManifest }),
    '2252',
    'fallback matches an override key for the requested platform and architecture'
  );

  assert.equal(
    managedChromiumRoot('/browsers', '2251', {
      platform: 'darwin', arch: 'arm64', manifest, platformKey: 'mac14-arm64'
    }),
    join('/browsers', 'chromium_mac14_arm64_special-2251')
  );
  assert.equal(managedChromiumRoot('/browsers', '1255', { platform: 'linux', arch: 'x64' }), join('/browsers', 'chromium-1255'));
  assert.equal(managedChromiumRoot('/browsers', null), null);
  assert.equal(managedChromiumRoot('/browsers', 'not-a-revision'), null);

  const browsers = tempDir(t);
  const specialRoot = join(browsers, 'chromium_mac14_arm64_special-2251');
  const layout = managedChromiumLayout({ platform: 'darwin', arch: 'arm64' });
  mkdirSync(join(specialRoot, ...layout.slice(0, -1)), { recursive: true });
  writeFileSync(join(specialRoot, ...layout), '');
  writeFileSync(join(specialRoot, 'INSTALLATION_COMPLETE'), '');
  const install = managedChromiumInstall(browsers, '2251', {
    platform: 'darwin', arch: 'arm64', manifest, platformKey: 'mac14-arm64'
  });
  assert.equal(install.root, specialRoot);
  assert.equal(install.executable, join(specialRoot, ...layout));
  assert.equal(install.complete, true);
  assert.equal(managedChromiumExecutable(browsers, { platform: 'darwin', arch: 'arm64' }), join(specialRoot, ...layout));
});

test('managed Chromium install checks complete marker, exact revision, layouts and damaged roots', (t) => {
  const browsers = tempDir(t);
  assert.equal(managedChromiumInstall(browsers, '1255', { platform: 'linux', arch: 'x64' }), null);
  assert.equal(managedChromiumInstall(browsers, '1255', { platform: 'aix', arch: 'x64' }), null);
  assert.equal(managedChromiumInstall(browsers, null, { platform: 'linux', arch: 'x64' }), null);

  const legacy = installManaged(browsers, '1254', { platform: 'linux', arch: 'x64', layoutIndex: 1 });
  const newest = installManaged(browsers, '1255', { platform: 'linux', arch: 'x64' });
  const missingMarker = installManaged(browsers, '1256', { platform: 'linux', arch: 'x64', complete: false });
  const missingExecutableRoot = join(browsers, 'chromium-1257');
  mkdirSync(missingExecutableRoot, { recursive: true });
  writeFileSync(join(missingExecutableRoot, 'INSTALLATION_COMPLETE'), '');
  writeFileSync(join(browsers, 'chromium-1258'), 'not a directory');

  assert.deepEqual(managedChromiumInstall(browsers, '1254', { platform: 'linux', arch: 'x64' }), {
    root: legacy.root, executable: legacy.executable, complete: true
  });
  assert.deepEqual(managedChromiumInstall(browsers, '1255', { platform: 'linux', arch: 'x64' }), {
    root: newest.root, executable: newest.executable, complete: true
  });
  assert.deepEqual(managedChromiumInstall(browsers, '1256', { platform: 'linux', arch: 'x64' }), {
    root: missingMarker.root, executable: missingMarker.executable, complete: false
  });
  assert.deepEqual(managedChromiumInstall(browsers, '1257', { platform: 'linux', arch: 'x64' }), {
    root: missingExecutableRoot, executable: null, complete: false
  });
  assert.deepEqual(managedChromiumInstall(browsers, '1258', { platform: 'linux', arch: 'x64' }), {
    root: join(browsers, 'chromium-1258'), executable: null, complete: false
  });

  assert.equal(managedChromiumExecutable(browsers, { platform: 'linux', arch: 'x64' }), newest.executable);
  assert.equal(managedChromiumExecutable(browsers, { platform: 'linux', arch: 'arm64' }), null);
  assert.equal(managedChromiumExecutable(browsers, { platform: 'aix', arch: 'x64' }), null);
  assert.equal(managedChromiumExecutable(join(browsers, 'absent')), null);

  const installs = managedChromiumInstalls(browsers, { platform: 'linux', arch: 'x64' });
  assert.deepEqual(installs.map((entry) => entry.revision), ['1257', '1256', '1255', '1254']);
  assert.deepEqual(installs.map((entry) => entry.complete), [false, false, true, true]);

  const target = join(browsers, 'junction-target');
  const targetLayout = managedChromiumLayout({ platform: 'linux', arch: 'x64' });
  mkdirSync(join(target, ...targetLayout.slice(0, -1)), { recursive: true });
  writeFileSync(join(target, ...targetLayout), '');
  writeFileSync(join(target, 'INSTALLATION_COMPLETE'), '');
  const linked = join(browsers, 'chromium-1260');
  symlinkSync(target, linked, process.platform === 'win32' ? 'junction' : 'dir');
  const linkedInstall = managedChromiumInstall(browsers, '1260', { platform: 'linux', arch: 'x64' });
  assert.deepEqual(linkedInstall, { root: linked, executable: null, complete: false });
  assert.equal(managedChromiumExecutable(browsers, { platform: 'linux', arch: 'x64' }), newest.executable);
});

test('system discovery lists fixed paths on Windows, macOS and Linux', () => {
  const winEnv = { PROGRAMFILES: 'C:\\P', 'PROGRAMFILES(X86)': 'C:\\P86', LOCALAPPDATA: 'C:\\L' };
  const winRoots = [winEnv.PROGRAMFILES, winEnv['PROGRAMFILES(X86)'], winEnv.LOCALAPPDATA];
  const winChrome = winRoots.map((root) => join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'));
  const winEdge = winRoots.map((root) => join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
  const winChromium = winRoots.map((root) => join(root, 'Chromium', 'Application', 'chrome.exe'));
  const winFirefox = winRoots.map((root) => join(root, 'Mozilla Firefox', 'firefox.exe'));
  const winProbe = fakeProbe({ files: [...winChrome, ...winEdge, ...winChromium, ...winFirefox] });
  assert.deepEqual(
    systemChromiumExecutables({ platform: 'win32', env: winEnv, probe: winProbe }),
    [...winChrome, ...winEdge, ...winChromium]
  );
  assert.deepEqual(
    systemFirefoxExecutables({ platform: 'win32', env: winEnv, probe: winProbe }),
    winFirefox
  );
  assert.deepEqual(
    systemChromiumExecutables({ platform: 'win32', env: { PROGRAMFILES: winRoots[0], 'PROGRAMFILES(X86)': winRoots[0] }, probe: winProbe }),
    [winChrome[0], winEdge[0], winChromium[0]],
    'the same path is listed once'
  );

  const home = 'C:\\Users\\synthetic';
  const macRoots = ['/Applications', join(home, 'Applications')];
  const macChrome = macRoots.map((root) => join(root, 'Google Chrome.app', 'Contents', 'MacOS', 'Google Chrome'));
  const macEdge = macRoots.map((root) => join(root, 'Microsoft Edge.app', 'Contents', 'MacOS', 'Microsoft Edge'));
  const macChromium = macRoots.map((root) => join(root, 'Chromium.app', 'Contents', 'MacOS', 'Chromium'));
  const macFirefox = macRoots.map((root) => join(root, 'Firefox.app', 'Contents', 'MacOS', 'firefox'));
  const macProbe = fakeProbe({ files: [...macChrome, ...macEdge, ...macChromium, ...macFirefox] });
  assert.deepEqual(
    systemChromiumExecutables({ platform: 'darwin', home, probe: macProbe }),
    [...macChrome, ...macEdge, ...macChromium]
  );
  assert.deepEqual(systemFirefoxExecutables({ platform: 'darwin', home, probe: macProbe }), macFirefox);

  const linuxChromium = [
    '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/opt/google/chrome/chrome',
    '/usr/bin/microsoft-edge', '/usr/bin/microsoft-edge-stable',
    '/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium',
    '/usr/lib/chromium/chromium', '/usr/lib/chromium-browser/chromium'
  ];
  const linuxFirefox = ['/usr/bin/firefox', '/opt/firefox/firefox', '/snap/bin/firefox'];
  const linuxProbe = fakeProbe({ files: [...linuxChromium, ...linuxFirefox] });
  assert.deepEqual(
    systemChromiumExecutables({ platform: 'linux', env: {}, home: '/home/synthetic', probe: linuxProbe }),
    linuxChromium
  );
  assert.deepEqual(
    systemFirefoxExecutables({ platform: 'linux', env: {}, home: '/home/synthetic', probe: linuxProbe }),
    linuxFirefox
  );
  assert.deepEqual(systemChromiumExecutables({ platform: 'aix', probe: linuxProbe }), []);
  assert.deepEqual(systemFirefoxExecutables({ platform: 'aix', probe: linuxProbe }), []);
});

test('browserCandidates orders installed sources, keeps channels and attaches dedicated profiles', (t) => {
  const dir = tempDir(t);
  const home = join(dir, 'home');
  const winEnv = { PROGRAMFILES: 'C:\\P' };
  const winFiles = [
    join('C:\\P', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    join('C:\\P', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    join('C:\\P', 'Chromium', 'Application', 'chrome.exe'),
    join('C:\\P', 'Mozilla Firefox', 'firefox.exe')
  ];
  const winCandidates = browserCandidates({
    dir, platform: 'win32', arch: 'x64', env: winEnv, home, probe: fakeProbe({ files: winFiles })
  });
  assert.deepEqual(winCandidates.map((entry) => entry.id), ['chrome', 'msedge', 'chromium', 'firefox']);
  assert.deepEqual(winCandidates[0], {
    id: 'chrome', engine: 'chromium', channel: 'chrome', profileDir: join(dir, SCHOOL_PROFILE_DIR)
  });
  assert.deepEqual(winCandidates[1], {
    id: 'msedge', engine: 'chromium', channel: 'msedge', profileDir: join(dir, SCHOOL_PROFILE_DIR)
  });
  assert.deepEqual(winCandidates[2], {
    id: 'chromium', engine: 'chromium', executablePath: winFiles[2], profileDir: join(dir, SCHOOL_PROFILE_DIR)
  });
  assert.deepEqual(winCandidates[3], {
    id: 'firefox',
    engine: 'firefox',
    channel: 'moz-firefox',
    executablePath: winFiles[3],
    profileDir: join(dir, SCHOOL_FIREFOX_PROFILE_DIR)
  });

  const browsersDir = join(dir, 'school-browsers');
  installManaged(browsersDir, '1255', { platform: 'linux', arch: 'x64' });
  const linuxFiles = [
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/snap/bin/chromium',
    '/usr/bin/firefox',
    '/snap/bin/firefox',
    '/usr/bin/microsoft-edge',
    '/usr/bin/snap'
  ];
  const linuxLinkTargets = {
    '/snap/bin/chromium': '/usr/bin/snap',
    '/snap/bin/firefox': '/usr/bin/snap'
  };
  const linuxDirs = ['/snap/chromium/current', '/snap/firefox/current'];
  const linuxCandidates = browserCandidates({
    dir,
    platform: 'linux',
    arch: 'x64',
    env: {},
    home,
    probe: fakeProbe({ files: linuxFiles, links: linuxLinkTargets, dirs: linuxDirs })
  });
  assert.deepEqual(
    linuxCandidates.map((entry) => entry.id),
    ['chrome', 'chromium', 'chromium-snap', 'firefox', 'firefox-snap', 'msedge', 'managed']
  );
  assert.deepEqual(linuxCandidates.find((entry) => entry.id === 'chromium-snap'), {
    id: 'chromium-snap',
    engine: 'chromium',
    executablePath: '/snap/bin/chromium',
    profileDir: snapProfileDir({ dir, home, app: 'chromium' })
  });
  assert.deepEqual(linuxCandidates.find((entry) => entry.id === 'firefox-snap'), {
    id: 'firefox-snap',
    engine: 'firefox',
    channel: 'moz-firefox',
    executablePath: '/snap/bin/firefox',
    profileDir: snapProfileDir({ dir, home, app: 'firefox' })
  });
  assert.deepEqual(linuxCandidates.find((entry) => entry.id === 'managed'), {
    id: 'managed',
    engine: 'chromium',
    executablePath: join(browsersDir, 'chromium-1255', 'chrome-linux64', 'chrome'),
    profileDir: join(dir, SCHOOL_PROFILE_DIR)
  });

  const empty = browserCandidates({
    dir, platform: 'win32', arch: 'x64', env: winEnv, home, probe: fakeProbe()
  });
  assert.deepEqual(empty, []);
  assert.deepEqual(BROWSER_SOURCES, [
    'chrome', 'msedge', 'chromium', 'firefox', 'firefox-snap', 'chromium-snap', 'managed'
  ]);
});

test('candidate preference keeps verified Firefox ahead of new Chrome while legacy profiles keep Chromium first', (t) => {
  const dir = tempDir(t);
  const home = join(dir, 'home');
  const winEnv = { PROGRAMFILES: 'C:\\P' };
  const chrome = join('C:\\P', 'Google', 'Chrome', 'Application', 'chrome.exe');
  const firefox = join('C:\\P', 'Mozilla Firefox', 'firefox.exe');
  const probe = fakeProbe({ files: [chrome, firefox] });

  assert.deepEqual(
    browserCandidates({ dir, platform: 'win32', arch: 'x64', env: winEnv, home, probe }).map((entry) => entry.id),
    ['chrome', 'firefox']
  );
  assert.deepEqual(
    browserCandidates({
      dir, platform: 'win32', arch: 'x64', env: winEnv, home, probe, preferred: 'firefox'
    }).map((entry) => entry.id),
    ['firefox', 'chrome']
  );
  assert.deepEqual(
    browserCandidates({
      dir, platform: 'win32', arch: 'x64', env: winEnv, home, probe, preferred: { source: 'firefox' }
    }).map((entry) => entry.id),
    ['firefox', 'chrome']
  );
  assert.deepEqual(
    browserCandidates({
      dir, platform: 'win32', arch: 'x64', env: winEnv, home, probe, preferred: 'corrupt'
    }).map((entry) => entry.id),
    ['chrome', 'firefox']
  );

  const browsersDir = join(dir, 'school-browsers');
  installManaged(browsersDir, '1255', { platform: 'win32', arch: 'x64' });
  const firefoxOnly = fakeProbe({ files: [firefox] });
  assert.deepEqual(
    browserCandidates({ dir, platform: 'win32', arch: 'x64', env: winEnv, home, probe: firefoxOnly }).map((entry) => entry.id),
    ['firefox', 'managed']
  );
  mkdirSync(join(dir, SCHOOL_PROFILE_DIR), { recursive: true });
  const legacyProbe = fakeProbe({ files: [firefox], dirs: [join(dir, SCHOOL_PROFILE_DIR)] });
  assert.deepEqual(
    browserCandidates({ dir, platform: 'win32', arch: 'x64', env: winEnv, home, probe: legacyProbe }).map((entry) => entry.id),
    ['managed', 'firefox'],
    'an existing Chromium profile keeps the legacy Chromium-first order'
  );
  assert.deepEqual(
    browserCandidates({
      dir, platform: 'win32', arch: 'x64', env: winEnv, home, probe: legacyProbe, preferred: 'firefox'
    }).map((entry) => entry.id),
    ['firefox', 'managed']
  );
});

test('Snap discovery uses launchers, isolated hidden profile dirs and never resolves snap to snap command', (t) => {
  const dir = tempDir(t);
  const home = join(dir, 'home');
  const probe = fakeProbe({
    files: ['/usr/bin/snap'],
    links: { '/snap/bin/firefox': '/usr/bin/snap', '/snap/bin/chromium': '/usr/bin/snap' },
    dirs: ['/snap/firefox/current', '/snap/chromium/current']
  });
  assert.deepEqual(
    findSnapBrowser({ app: 'firefox', platform: 'linux', home, probe }),
    { app: 'firefox', executablePath: '/snap/bin/firefox' }
  );
  assert.deepEqual(
    findSnapBrowser({ app: 'chromium', platform: 'linux', home, probe }),
    { app: 'chromium', executablePath: '/snap/bin/chromium' }
  );
  assert.equal(findSnapBrowser({ app: 'firefox', platform: 'darwin', home, probe }), null);
  assert.equal(findSnapBrowser({ app: 'webkit', platform: 'linux', home, probe }), null);
  assert.equal(isSnapLauncher('/snap/bin/firefox', { app: 'firefox', probe }), true);
  assert.equal(isSnapLauncher('/usr/bin/snap', { probe }), false);

  const wrapperProbe = fakeProbe({
    files: ['/usr/bin/firefox', '/usr/bin/snap'],
    contents: { '/usr/bin/firefox': '#!/bin/sh\nexec /usr/bin/snap run firefox "$@"\n' },
    dirs: ['/snap/firefox/current']
  });
  assert.equal(isSnapLauncher('/usr/bin/firefox', { app: 'firefox', probe: wrapperProbe }), true);
  assert.deepEqual(
    findSnapBrowser({ app: 'firefox', platform: 'linux', home, probe: wrapperProbe }),
    { app: 'firefox', executablePath: '/usr/bin/firefox' }
  );
  const wrapperCandidates = browserCandidates({
    dir, platform: 'linux', arch: 'x64', env: {}, home, probe: wrapperProbe
  });
  assert.deepEqual(wrapperCandidates, [{
    id: 'firefox-snap',
    engine: 'firefox',
    channel: 'moz-firefox',
    executablePath: '/usr/bin/firefox',
    profileDir: snapProfileDir({ dir, home, app: 'firefox' })
  }]);

  const regularProbe = fakeProbe({ files: ['/usr/bin/firefox'] });
  assert.deepEqual(
    browserCandidates({ dir, platform: 'linux', arch: 'x64', env: {}, home, probe: regularProbe }).map((entry) => entry.id),
    ['firefox'],
    'a normal Firefox binary is not treated as Snap'
  );
  const brokenWrapper = fakeProbe({
    files: ['/usr/bin/firefox', '/usr/bin/snap'],
    contents: { '/usr/bin/firefox': '#!/bin/sh\nexec /usr/bin/snap run firefox "$@"\n' }
  });
  assert.equal(findSnapBrowser({ app: 'firefox', platform: 'linux', home, probe: brokenWrapper }), null);
  assert.deepEqual(
    browserCandidates({ dir, platform: 'linux', arch: 'x64', env: {}, home, probe: brokenWrapper }),
    [],
    'a Snap wrapper without an actual Snap installation is not a usable candidate'
  );

  const normalized = resolve(dir).replace(/\\/g, '/');
  const expectedHash = createHash('sha256').update(normalized).digest('hex');
  assert.equal(snapProfileHash(dir), expectedHash);
  assert.equal(snapProfileHash(join(dir, 'sub', '..')), expectedHash);
  assert.equal(
    snapProfileHash(join(dir, 'other')),
    createHash('sha256').update(resolve(join(dir, 'other')).replace(/\\/g, '/')).digest('hex')
  );
  assert.notEqual(snapProfileHash(join(dir, 'other')), expectedHash);
  assert.equal(
    snapProfileDir({ dir, home, app: 'firefox' }),
    join(home, 'snap', 'firefox', 'common', 'ustc-campus', expectedHash)
  );
  assert.equal(
    snapProfileDir({ dir, home, app: 'chromium' }),
    join(home, 'snap', 'chromium', 'common', 'ustc-campus', expectedHash)
  );
  assert.throws(() => snapProfileDir({ dir, home, app: 'webkit' }), TypeError);
});

test('browserProfilePartitions lists every dedicated campus partition and no daily browser profile', (t) => {
  const dir = tempDir(t);
  const home = join(dir, 'home');
  assert.deepEqual(browserProfilePartitions({ dir, platform: 'win32', arch: 'x64', home }), [
    { kind: 'chromium', engine: 'chromium', profileDir: join(dir, SCHOOL_PROFILE_DIR) },
    { kind: 'firefox', engine: 'firefox', profileDir: join(dir, SCHOOL_FIREFOX_PROFILE_DIR) }
  ]);
  assert.deepEqual(browserProfilePartitions({ dir, platform: 'darwin', arch: 'arm64', home }).map((entry) => entry.kind), ['chromium', 'firefox']);
  const linux = browserProfilePartitions({ dir, platform: 'linux', arch: 'x64', home });
  assert.deepEqual(linux.map((entry) => entry.kind), ['chromium', 'firefox', 'chromium-snap', 'firefox-snap']);
  assert.deepEqual(linux.map((entry) => entry.engine), ['chromium', 'firefox', 'chromium', 'firefox']);
  assert.equal(linux[0].profileDir, join(dir, SCHOOL_PROFILE_DIR));
  assert.equal(linux[1].profileDir, join(dir, SCHOOL_FIREFOX_PROFILE_DIR));
  assert.equal(linux[2].profileDir, snapProfileDir({ dir, home, app: 'chromium' }));
  assert.equal(linux[3].profileDir, snapProfileDir({ dir, home, app: 'firefox' }));
  assert.ok(linux.every((entry) => entry.profileDir.startsWith(dir)));
});

test('browser choice persistence stores fixed source IDs and partitions and never throws on storage errors', (t) => {
  const dir = tempDir(t);
  assert.deepEqual(readBrowserChoice(dir), { source: null, partitions: [] });
  assert.equal(browserPartitionForSource('chrome'), 'chromium');
  assert.equal(browserPartitionForSource('msedge'), 'chromium');
  assert.equal(browserPartitionForSource('chromium'), 'chromium');
  assert.equal(browserPartitionForSource('managed'), 'chromium');
  assert.equal(browserPartitionForSource('firefox'), 'firefox');
  assert.equal(browserPartitionForSource('firefox-snap'), 'firefox-snap');
  assert.equal(browserPartitionForSource('chromium-snap'), 'chromium-snap');
  assert.equal(browserPartitionForSource('bogus'), null);

  assert.equal(saveBrowserChoice(dir, { source: 'firefox' }), true);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'browser-choice.json'), 'utf8')), {
    source: 'firefox', partitions: ['firefox']
  });
  assert.deepEqual(readBrowserChoice(dir), { source: 'firefox', partitions: ['firefox'] });

  assert.equal(saveBrowserChoice(dir, { source: 'chrome' }), true);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'browser-choice.json'), 'utf8')), {
    source: 'chrome', partitions: ['chromium', 'firefox']
  });
  assert.equal(saveBrowserChoice(dir, { source: 'managed', partition: 'chromium-snap' }), true);
  assert.deepEqual(readBrowserChoice(dir), {
    source: 'managed', partitions: ['chromium', 'firefox', 'chromium-snap']
  });

  const before = readFileSync(join(dir, 'browser-choice.json'), 'utf8');
  assert.equal(saveBrowserChoice(dir, { source: 'bogus' }), false);
  assert.equal(saveBrowserChoice(dir, { source: 'chrome', partition: 'bogus' }), false);
  assert.equal(readFileSync(join(dir, 'browser-choice.json'), 'utf8'), before);

  writeFileSync(join(dir, 'browser-choice.json'), JSON.stringify({ source: 'invalid', partitions: ['firefox', 'firefox', 'bad'] }));
  assert.deepEqual(readBrowserChoice(dir), { source: null, partitions: ['firefox'] });

  writeFileSync(join(dir, 'browser-choice.json'), '{not json');
  assert.deepEqual(readBrowserChoice(dir), { source: null, partitions: [] });
  assert.equal(saveBrowserChoice(dir, { source: 'chrome' }), false, 'corrupt data is never clobbered');
  assert.equal(readFileSync(join(dir, 'browser-choice.json'), 'utf8'), '{not json');

  const blocked = join(dir, 'not-a-directory');
  writeFileSync(blocked, '');
  assert.deepEqual(readBrowserChoice(blocked), { source: null, partitions: [] });
  const blockedDir = join(blocked, 'nested');
  assert.equal(saveBrowserChoice(blockedDir, { source: 'chrome' }), false);
  assert.doesNotThrow(() => readBrowserChoice(blockedDir));
});
