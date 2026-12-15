import { lstatSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

import { recycleOwned } from './recycle-owned.mjs';
import {
  browserCandidates,
  browserPartitionForSource,
  browserProfilePartitions,
  chromiumTarget,
  readBrowserChoice,
  saveBrowserChoice
} from './school-browser-candidates.mjs';
import { installManagedChromium, SCHOOL_BROWSERS_DIR } from './school-browser-install.mjs';

/**
 * School browser runtime and driver.
 *
 * Candidates are discovered by `school-browser-candidates.mjs`; the managed
 * Chromium downloader lives in `school-browser-install.mjs`.  This module owns
 * the Playwright driver loading (through `createRequire`, so HMR can replace
 * it), candidate selection/fallback, context metadata, profile clearing and
 * verified installation.  The school session still owns the single live
 * context and closes it itself.
 */

const LEGACY_PROFILE_DIR = 'school-browser';
const DEFAULT_LAUNCH_TIMEOUT_MS = 20_000;
const DEFAULT_VERIFY_TIMEOUT_MS = 30_000;
const CHROMIUM_ARGS = [
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-session-crashed-bubble',
  '--hide-crash-restore-bubble'
];
const BLACKBOARD_CHROMIUM_ARGS = ['--no-first-run', '--no-default-browser-check'];
const BLACKBOARD_CONTEXT = {
  locale: 'zh-CN',
  timezoneId: 'Asia/Shanghai',
  serviceWorkers: 'block'
};
const STOP_REASONS = new Set([
  'browser_profile_locked',
  'browser_module_failed',
  'window_closed',
  'network',
  'closed'
]);

export class LaunchError extends Error {
  constructor(reason = 'browser_launch_failed') {
    super('browser unavailable');
    this.reason = reason;
  }
}

const BROWSER_MODULE_RE = /ERR_MODULE_NOT_FOUND|cannot find (?:module|package).*playwright|playwright-core.*(?:not found|missing)/i;
const PROFILE_LOCK_RE = /singletonlock|processsingleton|user data directory is already in use|profile appears to be in use|opening in existing browser session|already running|firefox is already running|profile.*(?:is locked|locked|is already in use|already in use|in use)|parent\.lock|another instance.*profile|cannot (?:acquire|obtain).*lock|failed to (?:lock|acquire)[^.]*profile/i;
const BROWSER_MISSING_RE = /ENOENT|executable doesn't exist|executable doesn.t exist|distribution .* is not found|failed to find|no chrome or edge|not installed|cannot find .*(?:chrome|edge|firefox)|cannot find firefox installation|firefox distribution .* is not (?:found|supported)|failed to launch (?:chromium|firefox) because executable doesn't exist/i;
const WINDOW_CLOSED_RE = /window\s+(?:was\s+|has\s+been\s+|is\s+)?closed|(?:browser|firefox|page|context)\s+closed|browser window closed|user closed|firefox (?:has been|was) closed|closed by (?:the )?user|target page, context or browser has been closed(?!\s+unexpectedly)|browser has been closed(?!\s+unexpectedly)|page has been closed(?!\s+unexpectedly)/i;

export function classifyBrowserLaunchError(error) {
  if (error instanceof LaunchError && error.reason) return error.reason;
  const text = `${String(error?.code ?? '')} ${String(error?.message ?? '')}`;
  if (BROWSER_MODULE_RE.test(text)) return 'browser_module_failed';
  if (PROFILE_LOCK_RE.test(text)) return 'browser_profile_locked';
  if (WINDOW_CLOSED_RE.test(text)) return 'window_closed';
  if (BROWSER_MISSING_RE.test(text)) return 'browser_missing';
  return 'browser_launch_failed';
}

const requireBrowserDriver = createRequire(import.meta.url);
const ENGINES = new Set(['chromium', 'firefox']);

/**
 * Load the Playwright browser type for one engine through CommonJS require.
 * ESM dynamic import is deliberately avoided: after a hot replacement evicts
 * the loaded driver it can expose an unfinished dependency.  The caller (or
 * runtime) validates that both launch entry points are present.
 */
export function loadPlaywrightDriver(engine = 'chromium') {
  if (!ENGINES.has(engine)) throw new LaunchError('browser_module_failed');
  let driver;
  try {
    driver = requireBrowserDriver('playwright-core');
  } catch {
    throw new LaunchError('browser_module_failed');
  }
  const type = driver?.[engine];
  if (!type
    || typeof type.launchPersistentContext !== 'function'
    || typeof type.launch !== 'function') {
    throw new LaunchError('browser_module_failed');
  }
  return type;
}

function inspectHomePath(path) {
  try {
    const stat = lstatSync(path);
    return {
      exists: true,
      isDirectory: stat.isDirectory(),
      isSymbolicLink: stat.isSymbolicLink(),
      error: null
    };
  } catch (error) {
    if (error?.code === 'ENOENT') return { exists: false, isDirectory: false, isSymbolicLink: false, error: null };
    return { exists: false, isDirectory: false, isSymbolicLink: false, error: error?.code ?? 'unreadable' };
  }
}

function isDirectory(path) {
  const info = inspectHomePath(path);
  return info.exists && info.isDirectory && !info.isSymbolicLink;
}

function inspectPartitionPath(path) {
  const direct = inspectHomePath(path);
  if (direct.exists || direct.error) return direct;
  // An ENOENT can still hide an unusable ancestor (a file where a directory
  // belongs); only a partition with all-missing/directory ancestors is absent.
  let current = dirname(path);
  for (;;) {
    const info = inspectHomePath(current);
    if (info.error) return info;
    if (info.exists) {
      if (!info.isDirectory || info.isSymbolicLink) {
        return { exists: false, isDirectory: false, isSymbolicLink: info.isSymbolicLink, error: 'unusable-parent' };
      }
      return direct;
    }
    const parent = dirname(current);
    if (parent === current) return direct;
    current = parent;
  }
}

function comparablePath(path) {
  const value = resolve(path);
  return process.platform === 'win32' ? value.toLowerCase() : value;
}

function browserMajor(context) {
  let browser = null;
  try {
    browser = context && typeof context.browser === 'function' ? context.browser() : context;
  } catch {
    browser = null;
  }
  if (!browser) return null;
  let version = null;
  try {
    version = typeof browser.version === 'function' ? browser.version() : browser.version;
  } catch {
    return null;
  }
  if (typeof version !== 'string') return null;
  const match = /^\s*(\d+)/.exec(version);
  return match ? Number(match[1]) : null;
}

function baseLaunchOptions(engine, { headless = true, timeout, viewport = true } = {}) {
  const options = {
    headless: headless !== false,
    timeout: Number.isFinite(timeout) && timeout > 0 ? timeout : DEFAULT_LAUNCH_TIMEOUT_MS,
    locale: 'zh-CN',
    timezoneId: 'Asia/Shanghai'
  };
  if (viewport) options.viewport = { width: 1100, height: 780 };
  if (engine === 'chromium') {
    options.args = [...CHROMIUM_ARGS];
  } else {
    // Playwright 1.65 dispatches Firefox channel moz-firefox through WebDriver BiDi.
    options.channel = 'moz-firefox';
  }
  return options;
}

function blackboardLaunchOptions(engine, timeout) {
  const options = {
    headless: false,
    timeout: Number.isFinite(timeout) && timeout > 0 ? timeout : DEFAULT_LAUNCH_TIMEOUT_MS
  };
  if (engine === 'chromium') {
    options.args = [...BLACKBOARD_CHROMIUM_ARGS];
  } else {
    options.channel = 'moz-firefox';
  }
  return options;
}

function candidateOptions(options, candidate) {
  const next = { ...options };
  if (candidate.engine === 'firefox') {
    // The channel must stay even with an explicit executable path: it selects
    // the system/BiDi Firefox dispatcher, never Playwright's patched Firefox.
    next.channel = 'moz-firefox';
    if (candidate.executablePath) next.executablePath = candidate.executablePath;
  } else if (candidate.executablePath) {
    next.executablePath = candidate.executablePath;
  } else if (candidate.channel) {
    next.channel = candidate.channel;
  }
  return next;
}

function partitionKindForCandidate(candidate) {
  try {
    return browserPartitionForSource(candidate.id) ?? (candidate.engine === 'firefox' ? 'firefox' : 'chromium');
  } catch {
    return candidate.engine === 'firefox' ? 'firefox' : 'chromium';
  }
}

/**
 * Create the per-profile school browser runtime.
 *
 * The runtime holds candidate metadata and a context→candidate WeakMap, never
 * a second live session.  Tests may inject `launcher`, `blackboardLauncher`,
 * `browserInstaller`, `driver`, `candidates`, `profilePartitions`, `installer`
 * and `recycle`; all seams are optional.
 */
export function createSchoolBrowserRuntime({
  dir,
  platform = process.platform,
  arch = process.arch,
  env = process.env,
  home = homedir(),
  launcher = null,
  blackboardLauncher = null,
  browserInstaller = null,
  driver = loadPlaywrightDriver,
  candidates = null,
  profilePartitions = null,
  installer = installManagedChromium,
  recycle = recycleOwned,
  tempRoot = tmpdir(),
  launchTimeoutMs = DEFAULT_LAUNCH_TIMEOUT_MS,
  verifyTimeoutMs = DEFAULT_VERIFY_TIMEOUT_MS
} = {}) {
  if (typeof dir !== 'string' || !dir) throw new TypeError('dir must be a non-empty string');
  if (launcher != null && typeof launcher !== 'function') throw new TypeError('launcher must be a function');
  if (blackboardLauncher != null && typeof blackboardLauncher !== 'function') {
    throw new TypeError('blackboardLauncher must be a function');
  }
  if (candidates != null && typeof candidates !== 'function' && !Array.isArray(candidates)) {
    throw new TypeError('candidates must be a function or array');
  }
  if (profilePartitions != null && typeof profilePartitions !== 'function') {
    throw new TypeError('profilePartitions must be a function');
  }
  if (typeof driver !== 'function') throw new TypeError('driver must be a function');
  if (typeof installer !== 'function') throw new TypeError('installer must be a function');

  const browsersDir = join(dir, SCHOOL_BROWSERS_DIR);
  const syntheticCandidate = {
    id: 'chromium',
    engine: 'chromium',
    profileDir: join(dir, LEGACY_PROFILE_DIR),
    synthetic: true
  };
  const contextCandidates = new WeakMap();
  const activeRecords = new Set();
  const opening = new Set();
  let rememberedChoice = null;
  let lastMainCandidate = null;
  let installRun = null;
  let closed = false;
  let closing = null;

  function readChoice() {
    if (rememberedChoice) return rememberedChoice;
    try {
      const choice = readBrowserChoice(dir);
      if (choice && typeof choice === 'object' && typeof choice.source === 'string' && choice.source) {
        return {
          source: choice.source,
          partitions: Array.isArray(choice.partitions) ? [...choice.partitions] : []
        };
      }
    } catch {
      /* discovery falls back to default order */
    }
    return { source: null, partitions: [] };
  }

  function normalizeCandidate(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const engine = raw.engine === 'firefox' ? 'firefox' : raw.engine === 'chromium' ? 'chromium' : null;
    if (!engine) return null;
    const profileDir = typeof raw.profileDir === 'string' && raw.profileDir
      ? raw.profileDir
      : join(dir, engine === 'firefox' ? `${LEGACY_PROFILE_DIR}-firefox` : LEGACY_PROFILE_DIR);
    const candidate = { ...raw, engine, profileDir };
    if (typeof candidate.id !== 'string' || !candidate.id) candidate.id = engine;
    return candidate;
  }

  function listCandidates(preferred = null) {
    let raw;
    if (Array.isArray(candidates)) raw = candidates;
    else if (typeof candidates === 'function') {
      raw = candidates({ dir, platform, arch, env, home, preferred });
    } else {
      raw = browserCandidates({ dir, platform, arch, env, home, preferred });
    }
    if (!Array.isArray(raw)) return [];
    return raw.map(normalizeCandidate).filter(Boolean);
  }

  function listPartitions() {
    let raw;
    if (typeof profilePartitions === 'function') raw = profilePartitions({ dir, platform, arch, env, home });
    else raw = browserProfilePartitions({ dir, platform, arch, env, home });
    if (!Array.isArray(raw)) return [];
    const seen = new Set();
    const result = [];
    for (const part of raw) {
      if (!part || typeof part.profileDir !== 'string' || !part.profileDir) continue;
      const engine = part.engine === 'firefox' ? 'firefox' : part.engine === 'chromium' ? 'chromium' : null;
      if (!engine) continue;
      const key = comparablePath(part.profileDir);
      if (seen.has(key)) continue;
      seen.add(key);
      result.push({ kind: typeof part.kind === 'string' ? part.kind : null, engine, profileDir: part.profileDir });
    }
    return result;
  }

  function ensureProfileDir(profileDir) {
    const before = inspectHomePath(profileDir);
    if (before.error) return false;
    if (before.exists) return before.isDirectory && !before.isSymbolicLink;
    try {
      mkdirSync(profileDir, { recursive: true, mode: 0o700 });
    } catch {
      return false;
    }
    const after = inspectHomePath(profileDir);
    return after.exists && after.isDirectory && !after.isSymbolicLink;
  }

  function trackContext(context, candidate, { main = false } = {}) {
    contextCandidates.set(context, candidate);
    const record = { ref: new WeakRef(context), candidate };
    activeRecords.add(record);
    if (typeof context.on === 'function') {
      try {
        context.on('close', () => {
          activeRecords.delete(record);
        });
      } catch {
        /* a context without events stays tracked as a weak reference until close() */
      }
    }
    if (main) lastMainCandidate = candidate;
    return record;
  }

  function getDriver(engine, cache) {
    if (cache.has(engine)) return cache.get(engine);
    let type;
    try {
      type = driver(engine);
    } catch (error) {
      if (error instanceof LaunchError && error.reason) throw error;
      throw new LaunchError('browser_module_failed');
    }
    if (!type
      || typeof type.launchPersistentContext !== 'function'
      || typeof type.launch !== 'function') {
      throw new LaunchError('browser_module_failed');
    }
    cache.set(engine, type);
    return type;
  }

  async function launchPersistentCandidate(candidate, { headless, timeout }, drivers) {
    if (!ensureProfileDir(candidate.profileDir)) throw new LaunchError('browser_launch_failed');
    const type = getDriver(candidate.engine, drivers);
    opening.add(candidate);
    let context;
    try {
      const options = candidateOptions(baseLaunchOptions(candidate.engine, { headless, timeout }), candidate);
      context = await type.launchPersistentContext(candidate.profileDir, options);
    } finally {
      opening.delete(candidate);
    }
    if (!context || typeof context.close !== 'function') {
      try { await context?.close?.(); } catch { /* ignore */ }
      throw new LaunchError('browser_launch_failed');
    }
    trackContext(context, candidate, { main: true });
    return context;
  }

  async function launchPersistentWithLauncher(candidate, { headless, timeout }) {
    if (!ensureProfileDir(candidate.profileDir)) throw new LaunchError('browser_launch_failed');
    const options = candidateOptions(baseLaunchOptions(candidate.engine, { headless, timeout }), candidate);
    const context = await launcher(candidate.profileDir, options);
    if (!context || typeof context.close !== 'function') {
      throw new LaunchError('browser_launch_failed');
    }
    trackContext(context, candidate, { main: true });
    return context;
  }

  function attemptsFailure(reasons) {
    if (!reasons.length) return new LaunchError('browser_missing');
    if (reasons.every((reason) => reason === 'browser_missing')) return new LaunchError('browser_missing');
    return new LaunchError('browser_launch_failed');
  }

  async function openCandidates(list, opts) {
    const drivers = new Map();
    const reasons = [];
    const usingLauncher = typeof launcher === 'function';
    for (const candidate of list) {
      try {
        if (usingLauncher) return await launchPersistentWithLauncher(candidate, opts);
        return await launchPersistentCandidate(candidate, opts, drivers);
      } catch (error) {
        const reason = classifyBrowserLaunchError(error);
        if (STOP_REASONS.has(reason)) throw new LaunchError(reason);
        reasons.push(reason);
      }
    }
    throw attemptsFailure(reasons);
  }

  async function open({ headless = true, timeout = launchTimeoutMs, previousContext = null } = {}) {
    if (closed) throw new LaunchError('closed');
    const opts = { headless: headless !== false, timeout: Number.isFinite(timeout) ? timeout : launchTimeoutMs };
    if (previousContext !== null && previousContext !== undefined) {
      const previous = contextCandidates.get(previousContext);
      if (!previous) throw new LaunchError('browser_launch_failed');
      try {
        if (typeof launcher === 'function') return await launchPersistentWithLauncher(previous, opts);
        return await launchPersistentCandidate(previous, opts, new Map());
      } catch (error) {
        const reason = classifyBrowserLaunchError(error);
        throw new LaunchError(STOP_REASONS.has(reason) ? reason : reason === 'browser_missing' ? 'browser_missing' : 'browser_launch_failed');
      }
    }
    if (typeof launcher === 'function' && !candidates) {
      try {
        return await launchPersistentWithLauncher(syntheticCandidate, opts);
      } catch (error) {
        throw new LaunchError(classifyBrowserLaunchError(error));
      }
    }
    const choice = readChoice();
    const list = listCandidates(choice.source);
    if (!list.length) throw new LaunchError('browser_missing');
    return openCandidates(list, opts);
  }

  function blackboardCandidateOrder(list) {
    const preferred = lastMainCandidate?.engine
      ?? list.find((candidate) => candidate.id === readChoice().source)?.engine
      ?? null;
    if (!preferred) return list;
    return [
      ...list.filter((candidate) => candidate.engine === preferred),
      ...list.filter((candidate) => candidate.engine !== preferred)
    ];
  }

  async function launchBlackboardCandidate(candidate, timeout, drivers) {
    const type = getDriver(candidate.engine, drivers);
    opening.add(candidate);
    let browser;
    let context;
    try {
      const options = candidateOptions(blackboardLaunchOptions(candidate.engine, timeout), candidate);
      browser = await type.launch(options);
      if (!browser || typeof browser.newContext !== 'function') throw new LaunchError('browser_launch_failed');
      context = await browser.newContext({ ...BLACKBOARD_CONTEXT });
      if (!context) throw new LaunchError('browser_launch_failed');
    } catch (error) {
      try { await context?.close?.(); } catch { /* ignore */ }
      try { await browser?.close?.(); } catch { /* ignore */ }
      throw error;
    } finally {
      opening.delete(candidate);
    }
    const record = trackContext(context, candidate);
    let closedPromise = null;
    const close = () => {
      if (!closedPromise) {
        closedPromise = (async () => {
          activeRecords.delete(record);
          try { await context.close?.(); } catch { /* already closed */ }
          try { await browser.close?.(); } catch { /* already closed */ }
        })();
      }
      return closedPromise;
    };
    return { context, close };
  }

  async function openBlackboard({ timeout = launchTimeoutMs } = {}) {
    if (closed) throw new LaunchError('closed');
    if (typeof blackboardLauncher === 'function') {
      const value = await blackboardLauncher();
      if (value && typeof value === 'object' && value.context) {
        const candidate = lastMainCandidate ?? syntheticCandidate;
        let record = null;
        if (value.context && typeof value.context === 'object') {
          record = trackContext(value.context, candidate);
        }
        if (typeof value.close === 'function' && !value.syntheticWrapper) {
          const original = value.close.bind(value);
          const close = async () => {
            if (record) activeRecords.delete(record);
            return original();
          };
          return { ...value, close };
        }
      }
      return value;
    }
    const choice = readChoice();
    const list = listCandidates(choice.source);
    if (!list.length) throw new LaunchError('browser_missing');
    const ordered = blackboardCandidateOrder(list);
    const drivers = new Map();
    const reasons = [];
    for (const candidate of ordered) {
      try {
        return await launchBlackboardCandidate(candidate, Number.isFinite(timeout) ? timeout : launchTimeoutMs, drivers);
      } catch (error) {
        const reason = classifyBrowserLaunchError(error);
        if (STOP_REASONS.has(reason)) throw new LaunchError(reason);
        reasons.push(reason);
      }
    }
    throw attemptsFailure(reasons);
  }

  function rememberVerified(context) {
    const candidate = context && typeof context === 'object' ? contextCandidates.get(context) : null;
    if (!candidate) return false;
    const partition = partitionKindForCandidate(candidate);
    const previous = readChoice();
    rememberedChoice = {
      source: candidate.id,
      partitions: Array.from(new Set([...(previous.partitions ?? []), partition]))
    };
    try {
      saveBrowserChoice(dir, { source: candidate.id, partition });
    } catch {
      /* a choice write failure must not turn a verified session into a failure */
    }
    return true;
  }

  function hasProfile() {
    const choice = readChoice();
    if (choice.source) {
      let kind = null;
      try { kind = browserPartitionForSource(choice.source); } catch { kind = null; }
      if (kind) {
        const part = listPartitions().find((entry) => entry.kind === kind);
        if (part) return isDirectory(part.profileDir);
        if (kind === 'chromium') return isDirectory(join(dir, LEGACY_PROFILE_DIR));
        if (kind === 'firefox') return isDirectory(join(dir, `${LEGACY_PROFILE_DIR}-firefox`));
      }
    }
    return isDirectory(join(dir, LEGACY_PROFILE_DIR));
  }

  function canInstall(reason) {
    if (reason !== 'browser_missing' && reason !== 'browser_launch_failed') return false;
    try {
      const target = chromiumTarget({ platform, arch, env });
      return Boolean(target?.supported && target.revision && target.layout);
    } catch {
      return false;
    }
  }

  async function clearPartitionWithLauncher(part) {
    let context = null;
    let cleared = false;
    try {
      const options = candidateOptions(
        baseLaunchOptions(part.engine, { headless: true, timeout: launchTimeoutMs }),
        { id: part.kind ?? part.engine, engine: part.engine, profileDir: part.profileDir }
      );
      context = await launcher(part.profileDir, options);
      if (!context || typeof context.clearCookies !== 'function') {
        if (context && typeof context.close === 'function') {
          try { await context.close(); } catch { /* ignore */ }
        }
        return false;
      }
      await context.clearCookies();
      cleared = true;
    } catch {
      if (context && typeof context.close === 'function') {
        try { await context.close(); } catch { /* ignore */ }
      }
      return false;
    }
    if (!cleared) return false;
    try {
      await context.close();
    } catch {
      return false;
    }
    return true;
  }

  async function clearPartitionProduction(part, choice) {
    let list;
    try {
      list = listCandidates(choice.source).filter((candidate) => {
        return comparablePath(candidate.profileDir) === comparablePath(part.profileDir);
      });
    } catch {
      list = [];
    }
    if (!list.length) return false;
    const drivers = new Map();
    for (const candidate of list) {
      let context = null;
      let launched = false;
      try {
        const type = getDriver(candidate.engine, drivers);
        const options = candidateOptions(
          baseLaunchOptions(candidate.engine, { headless: true, timeout: launchTimeoutMs }),
          candidate
        );
        context = await type.launchPersistentContext(candidate.profileDir, options);
        launched = true;
        if (!context || typeof context.clearCookies !== 'function') {
          if (context && typeof context.close === 'function') {
            try { await context.close(); } catch { /* ignore */ }
          }
          return false;
        }
        await context.clearCookies();
        try {
          await context.close();
        } catch {
          return false;
        }
        context = null;
        return true;
      } catch (error) {
        const reason = classifyBrowserLaunchError(error);
        if (context && typeof context.close === 'function') {
          try { await context.close(); } catch { /* already closed */ }
          context = null;
        }
        if (launched || reason === 'browser_profile_locked' || reason === 'browser_module_failed') return false;
        // Other launch failures may fall through to another binary sharing the partition.
      } finally {
        if (context && typeof context.close === 'function') {
          try { await context.close(); } catch { /* already closed */ }
        }
      }
    }
    return false;
  }

  async function clearProfiles() {
    if (closed) return false;
    let partitions;
    try {
      partitions = listPartitions();
    } catch {
      return false;
    }
    const choice = readChoice();
    let allCleared = true;
    for (const part of partitions) {
      const info = inspectPartitionPath(part.profileDir);
      if (!info.exists) {
        if (info.error) allCleared = false;
        continue;
      }
      if (info.isSymbolicLink || !info.isDirectory) {
        allCleared = false;
        continue;
      }
      const cleared = typeof launcher === 'function'
        ? await clearPartitionWithLauncher(part)
        : await clearPartitionProduction(part, choice);
      if (!cleared) allCleared = false;
    }
    return allCleared;
  }

  function buildInUse(root, revision) {
    if (!root) return false;
    const targetRoot = comparablePath(root);
    const candidatesInUse = [];
    for (const record of [...activeRecords]) {
      const context = record.ref.deref();
      if (!context) {
        activeRecords.delete(record);
        continue;
      }
      candidatesInUse.push(record.candidate);
    }
    for (const candidate of opening) candidatesInUse.push(candidate);
    for (const candidate of candidatesInUse) {
      if (!candidate || candidate.engine !== 'chromium') continue;
      if (typeof candidate.executablePath !== 'string' || !candidate.executablePath) continue;
      const rel = relative(targetRoot, comparablePath(candidate.executablePath));
      if (rel && !rel.startsWith('..') && !isAbsolute(rel)) return true;
    }
    return false;
  }

  async function verifyManagedCandidate(candidate) {
    if (!candidate || typeof candidate.executable !== 'string' || !candidate.executable) return false;
    if (candidate.signal?.aborted) return false;
    let profile;
    try {
      profile = mkdtempSync(join(tempRoot, 'dsh-ustc-campus-browser-verify-'));
    } catch {
      return false;
    }
    let context = null;
    try {
      const type = getDriver('chromium', new Map());
      const options = candidateOptions(
        baseLaunchOptions('chromium', { headless: true, timeout: verifyTimeoutMs }),
        {
          id: 'managed',
          engine: 'chromium',
          executablePath: candidate.executable,
          profileDir: profile
        }
      );
      context = await type.launchPersistentContext(profile, options);
      if (!context || typeof context.close !== 'function') return false;
      if (candidate.signal?.aborted) return false;
      let page = null;
      if (typeof context.newPage === 'function') {
        page = await context.newPage();
      } else if (typeof context.pages === 'function') {
        const pages = context.pages();
        page = Array.isArray(pages) ? pages.find((entry) => entry && (!entry.isClosed || !entry.isClosed())) : null;
      }
      if (!page) return false;
      if (candidate.signal?.aborted) return false;
      await context.close();
      context = null;
      return true;
    } catch {
      return false;
    } finally {
      if (context) {
        try { await context.close(); } catch { /* already closed */ }
      }
      try { rmSync(profile, { recursive: true, force: true }); } catch { /* task temp only */ }
    }
  }

  function install() {
    if (closed) return Promise.resolve({ ok: false, message: '校园会话已关闭。' });
    if (installRun) return installRun.promise;
    const custom = browserInstaller && browserInstaller !== installManagedChromium ? browserInstaller : null;
    const controller = custom ? null : new AbortController();
    let promise;
    const task = async () => {
      if (custom) {
        try {
          const result = await custom(browsersDir);
          if (result && typeof result === 'object' && 'ok' in result) return result;
          return { ok: true };
        } catch {
          return { ok: false, message: '浏览器下载失败，请检查网络后重试。' };
        }
      }
      try {
        const result = await installer(browsersDir, {
          signal: controller.signal,
          platform,
          arch,
          cleanup: true,
          recycle,
          verify: verifyManagedCandidate,
          isInUse: (root, revision) => buildInUse(root, revision)
        });
        if (result?.ok === true) return { ok: true };
        if (result && typeof result.message === 'string') return { ok: false, message: result.message };
        return { ok: false, message: '浏览器下载失败，请检查网络后重试。' };
      } catch {
        return {
          ok: false,
          message: controller.signal.aborted ? '浏览器下载已取消。' : '浏览器下载失败，请检查网络后重试。'
        };
      }
    };
    promise = task().finally(() => {
      if (installRun && installRun.promise === promise) installRun = null;
    });
    installRun = { controller, promise };
    return promise;
  }

  function browserInfo(context) {
    const candidate = context && typeof context === 'object' ? contextCandidates.get(context) : null;
    return {
      source: candidate?.id ?? null,
      major: browserMajor(context)
    };
  }

  function close() {
    if (closing) return closing;
    closed = true;
    const pending = installRun;
    try { pending?.controller?.abort(); } catch { /* already aborted/closed */ }
    closing = (async () => {
      if (pending) {
        try { await pending.promise; } catch { /* install records its own failure */ }
      }
      activeRecords.clear();
    })();
    return closing;
  }

  return {
    browsersDir,
    open,
    openBlackboard,
    rememberVerified,
    hasProfile,
    canInstall,
    clearProfiles,
    install,
    browserInfo,
    close
  };
}
