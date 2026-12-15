import { createHash } from 'node:crypto';
import {
  closeSync, lstatSync, openSync, readFileSync, readSync, readdirSync, realpathSync, statSync
} from 'node:fs';
import { createRequire } from 'node:module';
import { homedir, release as osRelease } from 'node:os';
import { dirname, join, posix as posixPath, resolve } from 'node:path';
import { openLocalStore } from './local-store.mjs';

/**
 * Browser discovery for the isolated school session.  Nothing here launches or
 * downloads a browser: it only describes the system and managed sources that
 * exist on this machine, their engine and their dedicated profile directory.
 * The executable paths never leave the Host/plugin boundary.
 */

export const SCHOOL_BROWSERS_DIR = 'school-browsers';
export const SCHOOL_PROFILE_DIR = 'school-browser';
export const SCHOOL_FIREFOX_PROFILE_DIR = 'school-browser-firefox';

export const BROWSER_SOURCES = Object.freeze([
  'chrome', 'msedge', 'chromium', 'firefox', 'firefox-snap', 'chromium-snap', 'managed'
]);

const PARTITION_KINDS = Object.freeze(['chromium', 'firefox', 'chromium-snap', 'firefox-snap']);
const PARTITION_BY_SOURCE = Object.freeze({
  chrome: 'chromium',
  msedge: 'chromium',
  chromium: 'chromium',
  managed: 'chromium',
  firefox: 'firefox',
  'firefox-snap': 'firefox-snap',
  'chromium-snap': 'chromium-snap'
});

const CHROME_FOR_TESTING = ['Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'];

/** Relative executable layouts inside a completed managed Chromium install. */
export const MANAGED_LAYOUTS = Object.freeze({
  win32: {
    x64: Object.freeze([Object.freeze(['chrome-win64', 'chrome.exe'])]),
    arm64: Object.freeze([Object.freeze(['chrome-win64', 'chrome.exe'])])
  },
  darwin: {
    x64: Object.freeze([
      Object.freeze(['chrome-mac-x64', ...CHROME_FOR_TESTING]),
      Object.freeze(['chrome-mac', ...CHROME_FOR_TESTING])
    ]),
    arm64: Object.freeze([Object.freeze(['chrome-mac-arm64', ...CHROME_FOR_TESTING])])
  },
  linux: {
    x64: Object.freeze([
      Object.freeze(['chrome-linux64', 'chrome']),
      Object.freeze(['chrome-linux', 'chrome'])
    ]),
    arm64: Object.freeze([Object.freeze(['chrome-linux-arm64', 'chrome'])])
  }
});

const SNAP_PAYLOAD_LAYOUTS = Object.freeze({
  firefox: Object.freeze([Object.freeze(['usr', 'lib', 'firefox', 'firefox'])]),
  chromium: Object.freeze([
    Object.freeze(['usr', 'lib', 'chromium-browser', 'chrome']),
    Object.freeze(['usr', 'lib', 'chromium', 'chrome']),
    Object.freeze(['usr', 'lib', 'chromium-browser', 'chromium'])
  ])
});

function readHead(path, bytes = 512) {
  let fd;
  try {
    const stat = statSync(path);
    if (!stat.isFile() || stat.size > 64 * 1024) return '';
    fd = openSync(path, 'r');
    const buffer = Buffer.alloc(Math.min(bytes, stat.size));
    const count = readSync(fd, buffer, 0, buffer.length, 0);
    return buffer.subarray(0, count).toString('utf8');
  } catch {
    return '';
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* already closed */ }
    }
  }
}

const DEFAULT_PROBE = {
  isFile(path) {
    try { return statSync(path).isFile(); } catch { return false; }
  },
  isDirectory(path) {
    try { return statSync(path).isDirectory(); } catch { return false; }
  },
  isSymbolicLink(path) {
    try { return lstatSync(path).isSymbolicLink(); } catch { return false; }
  },
  realpath(path) {
    return realpathSync(path);
  },
  readHead,
  readdir(path) {
    return readdirSync(path, { withFileTypes: true });
  }
};

function makeProbe(probe) {
  return probe ? { ...DEFAULT_PROBE, ...probe } : DEFAULT_PROBE;
}

function lstatSafe(path) {
  try { return lstatSync(path); } catch { return null; }
}

function unique(values) {
  return [...new Set(values)];
}

function windowsRoots(env) {
  return [env?.PROGRAMFILES, env?.['PROGRAMFILES(X86)'], env?.LOCALAPPDATA].filter(Boolean);
}

function macRoots(home) {
  return home ? ['/Applications', join(home, 'Applications')] : ['/Applications'];
}

function chromiumSpecs({ platform, env, home }) {
  if (platform === 'win32') {
    const roots = windowsRoots(env);
    return [
      { id: 'chrome', channel: 'chrome', paths: roots.map((root) => join(root, 'Google', 'Chrome', 'Application', 'chrome.exe')) },
      { id: 'msedge', channel: 'msedge', paths: roots.map((root) => join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe')) },
      { id: 'chromium', channel: null, paths: roots.map((root) => join(root, 'Chromium', 'Application', 'chrome.exe')) }
    ];
  }
  if (platform === 'darwin') {
    const roots = macRoots(home);
    return [
      {
        id: 'chrome',
        channel: 'chrome',
        paths: roots.map((root) => join(root, 'Google Chrome.app', 'Contents', 'MacOS', 'Google Chrome'))
      },
      {
        id: 'msedge',
        channel: 'msedge',
        paths: roots.map((root) => join(root, 'Microsoft Edge.app', 'Contents', 'MacOS', 'Microsoft Edge'))
      },
      {
        id: 'chromium',
        channel: null,
        paths: roots.map((root) => join(root, 'Chromium.app', 'Contents', 'MacOS', 'Chromium'))
      }
    ];
  }
  if (platform === 'linux') {
    return [
      {
        id: 'chrome',
        channel: 'chrome',
        paths: ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/opt/google/chrome/chrome']
      },
      {
        id: 'msedge',
        channel: 'msedge',
        paths: ['/usr/bin/microsoft-edge', '/usr/bin/microsoft-edge-stable']
      },
      {
        id: 'chromium',
        channel: null,
        paths: [
          '/usr/bin/chromium',
          '/usr/bin/chromium-browser',
          '/snap/bin/chromium',
          '/usr/lib/chromium/chromium',
          '/usr/lib/chromium-browser/chromium'
        ]
      }
    ];
  }
  return [];
}

function firefoxPaths({ platform, env, home }) {
  if (platform === 'win32') {
    return windowsRoots(env).map((root) => join(root, 'Mozilla Firefox', 'firefox.exe'));
  }
  if (platform === 'darwin') {
    return macRoots(home).map((root) => join(root, 'Firefox.app', 'Contents', 'MacOS', 'firefox'));
  }
  if (platform === 'linux') {
    return ['/usr/bin/firefox', '/opt/firefox/firefox', '/snap/bin/firefox'];
  }
  return [];
}

/** Chromium-family executables that exist on a machine, in preference order. */
export function systemChromiumExecutables({
  platform = process.platform,
  arch = process.arch,
  env = process.env,
  home = homedir(),
  probe
} = {}) {
  const p = makeProbe(probe);
  const paths = [];
  for (const spec of chromiumSpecs({ platform, env, home })) paths.push(...spec.paths);
  return unique(paths.filter((path) => p.isFile(path)));
}

/** Standard non-Snap Firefox executables that exist on a machine. */
export function systemFirefoxExecutables({
  platform = process.platform,
  arch = process.arch,
  env = process.env,
  home = homedir(),
  probe
} = {}) {
  const p = makeProbe(probe);
  return unique(firefoxPaths({ platform, env, home }).filter((path) => p.isFile(path)));
}

/** A Snap wrapper/symlink is a launcher, never the shared `/usr/bin/snap` binary. */
export function isSnapLauncher(path, { app = null, probe } = {}) {
  if (typeof path !== 'string' || !path) return false;
  const p = makeProbe(probe);
  const normalized = path.replace(/\\/g, '/');
  if (normalized === '/usr/bin/snap') return false;
  if (normalized.startsWith('/snap/bin/')) return true;
  if (p.isSymbolicLink(path)) {
    let target = null;
    try { target = p.realpath(path); } catch { target = null; }
    if (target) {
      const resolved = String(target).replace(/\\/g, '/');
      if (resolved === '/usr/bin/snap' || resolved.endsWith('/snap') || resolved.startsWith('/snap/snapd/')) return true;
    }
  }
  if (p.isFile(path)) {
    const head = p.readHead(path, 4096) || '';
    if (head.startsWith('#!')) {
      const compact = head.replace(/\s+/g, ' ');
      if (/(?:^|\s)(?:\/usr\/bin\/)?snap\s+run\b/.test(compact)) return true;
      if (/\bsnap\b/.test(compact) && (app ? compact.includes(app) : /firefox|chromium/i.test(compact))) return true;
    }
  }
  return false;
}

function snapAppInstalled(app, p) {
  const root = `/snap/${app}`;
  const layouts = SNAP_PAYLOAD_LAYOUTS[app] ?? [];
  const current = posixPath.join(root, 'current');
  for (const layout of layouts) {
    if (p.isFile(posixPath.join(current, ...layout))) return true;
  }
  if (p.isDirectory(current)) return true;
  try {
    const entries = p.readdir(root);
    for (const entry of Array.isArray(entries) ? entries : []) {
      const name = typeof entry === 'string' ? entry : entry?.name;
      if (!name || !/^\d+$/.test(name)) continue;
      const revisionRoot = posixPath.join(root, name);
      if (p.isDirectory(revisionRoot)) return true;
      for (const layout of layouts) {
        if (p.isFile(posixPath.join(revisionRoot, ...layout))) return true;
      }
    }
  } catch { /* not installed or unreadable */ }
  return false;
}

/**
 * Locate an installed Snap browser.  The returned executable is the launcher
 * (`/snap/bin/<app>` or a Snap wrapper such as `/usr/bin/firefox`) and is never
 * its realpath: resolving `/snap/bin/firefox` yields `/usr/bin/snap`, which
 * cannot dispatch to Firefox when launched directly.
 */
export function findSnapBrowser({
  app,
  platform = 'linux',
  env = process.env,
  home = homedir(),
  probe
} = {}) {
  if (platform !== 'linux' || (app !== 'firefox' && app !== 'chromium')) return null;
  const p = makeProbe(probe);
  if (!snapAppInstalled(app, p)) return null;
  const launchers = app === 'firefox'
    ? ['/snap/bin/firefox', '/usr/bin/firefox']
    : ['/snap/bin/chromium', '/usr/bin/chromium', '/usr/bin/chromium-browser'];
  for (const path of launchers) {
    if (!p.isFile(path)) continue;
    if (path === `/snap/bin/${app}` || isSnapLauncher(path, { app, probe: p })) {
      return { app, executablePath: path };
    }
  }
  return null;
}

/** Normalized data directory hash used to isolate Snap browser profiles. */
export function snapProfileHash(dir) {
  if (typeof dir !== 'string' || !dir) throw new TypeError('dir must be a non-empty string');
  const normalized = resolve(dir).replace(/\\/g, '/');
  return createHash('sha256').update(normalized).digest('hex');
}

export function snapProfileDir({ dir, home = homedir(), app } = {}) {
  if (app !== 'firefox' && app !== 'chromium') throw new TypeError('app must be firefox or chromium');
  if (typeof home !== 'string' || !home) throw new TypeError('home must be a non-empty string');
  return join(home, 'snap', app, 'common', 'ustc-campus', snapProfileHash(dir));
}

export function browserPartitionForSource(source) {
  return PARTITION_BY_SOURCE[source] ?? null;
}

function addCandidate(byId, seenPaths, candidate, discoveredPaths = [], platform) {
  const fresh = discoveredPaths.filter((path) => !seenPaths.has(pathKey(path, platform)));
  if (discoveredPaths.length && !fresh.length) return;
  for (const path of fresh) seenPaths.add(pathKey(path, platform));
  const list = byId.get(candidate.id);
  if (list) list.push(candidate);
  else byId.set(candidate.id, [candidate]);
}

function pathKey(path, platform) {
  const normalized = resolve(path).replace(/\\/g, '/');
  return platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function sourceCandidates({ dir, platform, arch, env, home, p, firefoxExecutable }) {
  const byId = new Map();
  const seenPaths = new Set();
  const specs = chromiumSpecs({ platform, env, home });
  const chromiumPaths = Object.fromEntries(specs.map((spec) => [spec.id, spec.paths.filter((path) => p.isFile(path))]));

  if (platform === 'linux') {
    for (const key of Object.keys(chromiumPaths)) {
      chromiumPaths[key] = chromiumPaths[key].filter((path) => !isSnapLauncher(path, { app: 'chromium', probe: p }));
    }
  }

  for (const spec of specs) {
    const existing = chromiumPaths[spec.id] ?? [];
    if (spec.channel) {
      if (existing.length) {
        addCandidate(byId, seenPaths, { id: spec.id, engine: 'chromium', channel: spec.channel }, existing, platform);
      }
    } else {
      for (const path of existing) {
        addCandidate(byId, seenPaths, { id: 'chromium', engine: 'chromium', executablePath: path }, [path], platform);
      }
    }
  }

  const snapChromium = platform === 'linux' ? findSnapBrowser({ app: 'chromium', platform, env, home, probe: p }) : null;
  if (snapChromium) {
    addCandidate(byId, seenPaths, {
      id: 'chromium-snap', engine: 'chromium', executablePath: snapChromium.executablePath
    }, [snapChromium.executablePath], platform);
  }

  const existingFirefox = (firefoxExecutable ? [firefoxExecutable] : firefoxPaths({ platform, env, home }))
    .filter((path) => p.isFile(path))
    .filter((path) => !(platform === 'linux' && isSnapLauncher(path, { app: 'firefox', probe: p })));
  for (const path of existingFirefox) {
    addCandidate(byId, seenPaths, {
      id: 'firefox', engine: 'firefox', channel: 'moz-firefox', executablePath: path
    }, [path], platform);
  }

  const snapFirefox = platform === 'linux' ? findSnapBrowser({ app: 'firefox', platform, env, home, probe: p }) : null;
  if (snapFirefox) {
    addCandidate(byId, seenPaths, {
      id: 'firefox-snap', engine: 'firefox', channel: 'moz-firefox', executablePath: snapFirefox.executablePath
    }, [snapFirefox.executablePath], platform);
  }

  const managed = managedChromiumExecutable(join(dir, SCHOOL_BROWSERS_DIR), { platform, arch });
  if (managed) {
    addCandidate(byId, seenPaths, { id: 'managed', engine: 'chromium', executablePath: managed }, [managed], platform);
  }

  return byId;
}

/**
 * Ordered browser candidates for an isolated school session.
 *
 * The candidate list is internal to the Host and Runtime; it never loads an
 * executable path from preferences or the frontend.
 */
export function browserCandidates({
  dir,
  platform = process.platform,
  arch = process.arch,
  env = process.env,
  home = homedir(),
  preferred = null,
  firefoxExecutable = null,
  probe
} = {}) {
  if (typeof dir !== 'string' || !dir) throw new TypeError('dir must be a non-empty string');
  const p = makeProbe(probe);
  const byId = sourceCandidates({ dir, platform, arch, env, home, p, firefoxExecutable });
  const chromiumProfile = join(dir, SCHOOL_PROFILE_DIR);
  const firefoxProfile = join(dir, SCHOOL_FIREFOX_PROFILE_DIR);

  const requested = typeof preferred === 'string'
    ? preferred
    : preferred && typeof preferred === 'object' ? preferred.source : null;
  const preferredSource = BROWSER_SOURCES.includes(requested) ? requested : null;

  let order;
  if (platform === 'linux') {
    const legacy = p.isDirectory(chromiumProfile);
    order = legacy && !preferredSource
      ? ['chrome', 'msedge', 'chromium', 'chromium-snap', 'managed', 'firefox', 'firefox-snap']
      : ['chrome', 'chromium', 'chromium-snap', 'firefox', 'firefox-snap', 'msedge', 'managed'];
  } else {
    const legacy = p.isDirectory(chromiumProfile);
    order = legacy && !preferredSource
      ? ['chrome', 'msedge', 'chromium', 'managed', 'firefox', 'firefox-snap']
      : ['chrome', 'msedge', 'chromium', 'firefox', 'managed'];
  }
  if (preferredSource) {
    order = [preferredSource, ...order.filter((id) => id !== preferredSource)];
  }

  const candidates = [];
  for (const id of order) {
    const entries = byId.get(id);
    if (!entries) continue;
    for (const entry of entries) {
      const profileDir = id === 'chromium-snap'
        ? snapProfileDir({ dir, home, app: 'chromium' })
        : id === 'firefox-snap'
          ? snapProfileDir({ dir, home, app: 'firefox' })
          : entry.engine === 'firefox' ? firefoxProfile : chromiumProfile;
      const candidate = { id: entry.id, engine: entry.engine };
      if (entry.channel) candidate.channel = entry.channel;
      if (entry.executablePath) candidate.executablePath = entry.executablePath;
      candidate.profileDir = profileDir;
      candidates.push(candidate);
    }
  }
  return candidates;
}

export function readBrowserChoice(dir) {
  try {
    const store = openLocalStore(dir);
    const raw = store.read('browser-choice');
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { source: null, partitions: [] };
    const source = typeof raw.source === 'string' && BROWSER_SOURCES.includes(raw.source) ? raw.source : null;
    const partitions = [];
    if (Array.isArray(raw.partitions)) {
      for (const value of raw.partitions) {
        if (typeof value === 'string' && PARTITION_KINDS.includes(value) && !partitions.includes(value)) partitions.push(value);
      }
    }
    return { source, partitions };
  } catch {
    return { source: null, partitions: [] };
  }
}

export function saveBrowserChoice(dir, { source, partition } = {}) {
  try {
    if (!BROWSER_SOURCES.includes(source)) return false;
    if (partition !== undefined && partition !== null && !PARTITION_KINDS.includes(partition)) return false;
    const store = openLocalStore(dir);
    const raw = store.read('browser-choice');
    const partitions = new Set();
    if (raw && typeof raw === 'object' && Array.isArray(raw.partitions)) {
      for (const value of raw.partitions) if (PARTITION_KINDS.includes(value)) partitions.add(value);
    }
    const inferred = browserPartitionForSource(source);
    if (inferred) partitions.add(inferred);
    if (partition !== undefined && partition !== null) partitions.add(partition);
    const ordered = PARTITION_KINDS.filter((kind) => partitions.has(kind));
    store.write('browser-choice', { source, partitions: ordered });
    return true;
  } catch {
    return false;
  }
}

export function browserProfilePartitions({
  dir,
  platform = process.platform,
  arch = process.arch,
  env = process.env,
  home = homedir()
} = {}) {
  if (typeof dir !== 'string' || !dir) throw new TypeError('dir must be a non-empty string');
  const partitions = [
    { kind: 'chromium', engine: 'chromium', profileDir: join(dir, SCHOOL_PROFILE_DIR) },
    { kind: 'firefox', engine: 'firefox', profileDir: join(dir, SCHOOL_FIREFOX_PROFILE_DIR) }
  ];
  if (platform === 'linux') {
    partitions.push(
      { kind: 'chromium-snap', engine: 'chromium', profileDir: snapProfileDir({ dir, home, app: 'chromium' }) },
      { kind: 'firefox-snap', engine: 'firefox', profileDir: snapProfileDir({ dir, home, app: 'firefox' }) }
    );
  }
  return partitions;
}

// Playwright's manifest is read through this plugin's own require resolution;
// never an ESM dynamic import, so an evicted HMR copy cannot expose a half
// initialised dependency.
const requireBrowserPackage = createRequire(import.meta.url);

function readBrowsersManifest() {
  try {
    const root = dirname(requireBrowserPackage.resolve('playwright-core/package.json'));
    return JSON.parse(readFileSync(join(root, 'browsers.json'), 'utf8'));
  } catch {
    return null;
  }
}

function chromiumEntry(manifest) {
  const data = manifest ?? readBrowsersManifest();
  if (!data || typeof data !== 'object') return null;
  const list = Array.isArray(data) ? data : Array.isArray(data.browsers) ? data.browsers : null;
  if (list) return list.find((entry) => entry && entry.name === 'chromium') ?? null;
  if (data.name === 'chromium' || data.revision !== undefined) return data;
  return null;
}

function computeHostPlatformKey({ platform, arch, env }) {
  if (env && typeof env.PLAYWRIGHT_HOST_PLATFORM_OVERRIDE === 'string' && env.PLAYWRIGHT_HOST_PLATFORM_OVERRIDE) {
    return env.PLAYWRIGHT_HOST_PLATFORM_OVERRIDE;
  }
  if (platform === 'win32') return 'win64';
  if (platform === 'darwin') {
    if (process.platform === 'darwin' && arch === process.arch) {
      try {
        const release = osRelease();
        const major = Number(release.split('.')[0]);
        if (Number.isFinite(major) && major > 0) {
          const version = major < 20 ? (major === 19 ? 10.15 : major === 18 ? 10.14 : 10.13)
            : major < 25 ? 11 + (major - 20) : Math.min(major + 1, 26);
          return `mac${version}${arch === 'arm64' ? '-arm64' : ''}`;
        }
      } catch { /* fall through */ }
    }
    return `mac14${arch === 'arm64' ? '-arm64' : ''}`;
  }
  if (platform === 'linux') {
    return `ubuntu24.04${arch === 'arm64' ? '-arm64' : '-x64'}`;
  }
  return null;
}

function overrideKeyMatches(key, platform, arch) {
  if (platform === 'win32') return key === 'win64' || key === platform || key === `win-${arch}` || /^win\d+$/.test(key);
  if (platform === 'darwin') {
    if (!/^mac\d+/.test(key)) return false;
    return arch === 'arm64' ? key.endsWith('-arm64') : !key.endsWith('-arm64');
  }
  if (platform === 'linux') {
    if (arch === 'arm64') return key.endsWith('-arm64');
    if (arch === 'x64') return key.endsWith('-x64') || (!key.endsWith('-arm64') && !key.endsWith('-x64'));
    return key === platform || key === `${platform}-${arch}`;
  }
  return key === platform || key === `${platform}-${arch}`;
}

function resolveRevisionOverride(entry, { platform, arch, env, platformKey }) {
  const overrides = entry?.revisionOverrides;
  if (!overrides || typeof overrides !== 'object') return null;
  const valid = (key) => typeof key === 'string'
    && Object.prototype.hasOwnProperty.call(overrides, key)
    && overrides[key] !== null && overrides[key] !== undefined && String(overrides[key]).trim() !== '';
  if (valid(platformKey)) return platformKey;
  const computed = computeHostPlatformKey({ platform, arch, env });
  if (valid(computed)) return computed;
  const family = Object.keys(overrides).filter(valid)
    .filter((key) => overrideKeyMatches(key, platform, arch))
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  return family[0] ?? null;
}

function resolveChromiumRevision(options) {
  const entry = chromiumEntry(options.manifest);
  if (!entry) return { revision: null, overrideKey: null, entry: null };
  const overrideKey = resolveRevisionOverride(entry, options);
  const raw = overrideKey ? entry.revisionOverrides[overrideKey] : entry.revision;
  const revision = raw === null || raw === undefined || String(raw).trim() === '' ? null : String(raw).trim();
  return { revision, overrideKey, entry };
}

export function targetChromiumRevision({
  platform = process.platform,
  arch = process.arch,
  env = process.env,
  manifest,
  platformKey
} = {}) {
  return resolveChromiumRevision({ platform, arch, env, manifest, platformKey }).revision;
}

export function managedChromiumLayouts({ platform = process.platform, arch = process.arch } = {}) {
  const layouts = MANAGED_LAYOUTS[platform]?.[arch] ?? [];
  return layouts.map((layout) => [...layout]);
}

export function managedChromiumLayout({ platform = process.platform, arch = process.arch } = {}) {
  return managedChromiumLayouts({ platform, arch })[0] ?? null;
}

export function chromiumTarget({
  platform = process.platform,
  arch = process.arch,
  env = process.env,
  manifest,
  platformKey
} = {}) {
  const layouts = managedChromiumLayouts({ platform, arch });
  const { revision } = resolveChromiumRevision({ platform, arch, env, manifest, platformKey });
  const layout = layouts[0] ?? null;
  return { revision, supported: Boolean(revision && layouts.length), layouts, layout };
}

export function managedChromiumRoot(browsersDir, revision, {
  platform = process.platform,
  arch = process.arch,
  env = process.env,
  manifest,
  platformKey
} = {}) {
  if (typeof browsersDir !== 'string' || !browsersDir) return null;
  if (revision === null || revision === undefined) return null;
  const rev = String(revision).trim();
  if (!/^\d+$/.test(rev)) return null;
  const { entry, overrideKey } = resolveChromiumRevision({ platform, arch, env, manifest, platformKey });
  let directory = `chromium-${rev}`;
  if (entry && overrideKey && String(entry.revisionOverrides[overrideKey]) === rev) {
    directory = `chromium_${overrideKey}_special`.replace(/-/g, '_') + `-${rev}`;
  }
  return join(browsersDir, directory);
}

function inspectManagedRoot(root, layouts, rootStat) {
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return { root, executable: null, complete: false };
  }
  let executable = null;
  for (const layout of layouts) {
    const candidate = join(root, ...layout);
    const stat = lstatSafe(candidate);
    if (stat && !stat.isSymbolicLink() && stat.isFile()) {
      executable = candidate;
      break;
    }
  }
  const marker = lstatSafe(join(root, 'INSTALLATION_COMPLETE'));
  const markerRegular = Boolean(marker && !marker.isSymbolicLink() && marker.isFile());
  return { root, executable, complete: Boolean(executable && markerRegular) };
}

export function managedChromiumInstall(browsersDir, revision, {
  platform = process.platform,
  arch = process.arch,
  env = process.env,
  manifest,
  platformKey
} = {}) {
  const layouts = managedChromiumLayouts({ platform, arch });
  if (!layouts.length) return null;
  const root = managedChromiumRoot(browsersDir, revision, { platform, arch, env, manifest, platformKey });
  if (!root) return null;
  const rootStat = lstatSafe(root);
  if (!rootStat) return null;
  return inspectManagedRoot(root, layouts, rootStat);
}

function listManagedRoots(browsersDir, layouts) {
  if (typeof browsersDir !== 'string' || !browsersDir || !layouts.length) return [];
  let entries;
  try {
    entries = readdirSync(browsersDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const installs = [];
  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const match = /^chromium(?:_.+_special)?-(\d+)$/.exec(entry.name);
    if (!match) continue;
    const root = join(browsersDir, entry.name);
    const inspected = inspectManagedRoot(root, layouts, lstatSafe(root));
    installs.push({ revision: match[1], name: entry.name, ...inspected });
  }
  installs.sort((a, b) => Number(b.revision) - Number(a.revision) || a.name.localeCompare(b.name));
  return installs;
}

export function managedChromiumExecutable(browsersDir, {
  platform = process.platform,
  arch = process.arch,
  env = process.env,
  manifest,
  platformKey
} = {}) {
  const layouts = managedChromiumLayouts({ platform, arch });
  const installs = listManagedRoots(browsersDir, layouts);
  const found = installs.find((install) => install.complete && install.executable);
  return found ? found.executable : null;
}

export function managedChromiumInstalls(browsersDir, {
  platform = process.platform,
  arch = process.arch,
  env = process.env,
  manifest,
  platformKey
} = {}) {
  const layouts = managedChromiumLayouts({ platform, arch });
  return listManagedRoots(browsersDir, layouts).map(({ revision, name, root, executable, complete }) => ({
    revision, name, root, executable, complete
  }));
}
