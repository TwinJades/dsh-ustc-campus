import { spawn as nodeSpawn } from 'node:child_process';
import { lstatSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

import { recycleOwned } from './recycle-owned.mjs';
import {
  managedChromiumInstall,
  managedChromiumInstalls,
  managedChromiumLayout,
  managedChromiumLayouts,
  managedChromiumRoot,
  targetChromiumRevision
} from './school-browser-candidates.mjs';

/**
 * Managed Chromium for the isolated school profile.
 *
 * The binary lives under the plugin's own `school-browsers` directory, never
 * in a machine-wide Playwright cache.  Installing is only ever started by an
 * explicit, confirmed request.  A complete target is verified after every
 * download/repair; older owned builds are only recycled after that target is
 * verified, and never while a runtime still reports them in use.
 */

export const SCHOOL_BROWSERS_DIR = 'school-browsers';
export const INSTALL_TIMEOUT_MS = 15 * 60 * 1000;
export const OWNERSHIP_MARKER = '.ustc-campus-owned';

const INSTALL_ARGS = ['install', 'chromium', '--no-shell', '--no-progress', '--no-remove'];

const CLI_MISSING = '未找到随插件安装的浏览器驱动组件，无法下载浏览器。';
const MKDIR_FAILED = '无法创建浏览器安装目录，请检查磁盘权限后重试。';
const TIMEOUT = '浏览器下载超时，请检查网络后重试。';
const SPAWN_FAILED = '无法启动浏览器下载程序，请稍后重试。';
const DOWNLOAD_FAILED = '浏览器下载失败，请检查网络后重试。';
const INCOMPLETE = '浏览器下载未完成，请稍后重试。';
const VERIFY_FAILED = '浏览器下载完成但无法启动，请稍后重试。';
const CANCELLED = '浏览器下载已取消。';
const UNSUPPORTED = '当前平台暂不支持下载专用浏览器。';
const UNSAFE_LINK = '浏览器安装目录包含链接，无法安装或修复。';

const failure = (message) => ({ ok: false, message });

const requireBrowserDriver = createRequire(import.meta.url);

function isFile(path) {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function isRealDirectory(path) {
  try {
    return lstatSync(path).isDirectory();
  } catch {
    return false;
  }
}

function playwrightPackageRoot() {
  return dirname(requireBrowserDriver.resolve('playwright-core/package.json'));
}

/** The CLI of the playwright-core installed with this plugin, never a fetched one. */
export function resolvePlaywrightCli() {
  const cli = join(playwrightPackageRoot(), 'cli.js');
  if (!isFile(cli)) throw new Error('playwright-core cli is missing');
  return cli;
}

/** Child environment for the download: the plugin's own directory, nothing else changed. */
export function installEnvironment(browsersDir, baseEnv = process.env, electron = Boolean(process.versions.electron)) {
  const env = { ...baseEnv, PLAYWRIGHT_BROWSERS_PATH: browsersDir, PLAYWRIGHT_SKIP_BROWSER_GC: '1' };
  // An explicit, confirmed request must not be silently skipped.
  delete env.PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD;
  // Under Electron the host executable only behaves as Node with this set.
  if (electron) env.ELECTRON_RUN_AS_NODE = '1';
  return env;
}

function layoutFor(platform, arch) {
  let layout;
  try {
    layout = managedChromiumLayout({ platform, arch });
  } catch {
    layout = null;
  }
  return Array.isArray(layout) && layout.length ? layout : null;
}

function resolveTarget(browsersDir, { platform, arch, revision }) {
  let resolvedRevision = revision;
  if (resolvedRevision == null) {
    try {
      resolvedRevision = targetChromiumRevision({ platform, arch });
    } catch {
      resolvedRevision = null;
    }
  }
  if (resolvedRevision == null) return null;
  resolvedRevision = String(resolvedRevision);
  if (!/^\d+$/.test(resolvedRevision)) return null;
  const layout = layoutFor(platform, arch);
  if (!layout) return null;
  const root = managedChromiumRoot(browsersDir, resolvedRevision, { platform, arch });
  const state = managedChromiumInstall(browsersDir, resolvedRevision, { platform, arch });
  return {
    browsersDir,
    revision: resolvedRevision,
    layout,
    root,
    executable: state?.executable ?? join(root, ...layout),
    exists: Boolean(state),
    complete: state?.complete === true && Boolean(state.executable)
  };
}

function targetComplete(target) {
  return Boolean(target?.complete && isRealDirectory(target.root) && isFile(target.executable));
}

function targetExists(target) {
  return Boolean(target?.exists);
}

function lstatIf(path) {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
}

function hasOwnershipMarker(root) {
  if (!root) return false;
  const stat = lstatIf(join(root, OWNERSHIP_MARKER));
  return Boolean(stat && !stat.isSymbolicLink() && stat.isFile());
}

function markOwned(root) {
  if (!root || !isRealDirectory(root)) return false;
  const path = join(root, OWNERSHIP_MARKER);
  try {
    writeFileSync(path, 'ustc-campus-managed\n', { flag: 'wx', mode: 0o600 });
    return true;
  } catch (error) {
    if (error?.code !== 'EEXIST') return false;
    return hasOwnershipMarker(root);
  }
}

function hasLinks(browsersDir, target, { platform, arch }) {
  const dirStat = lstatIf(browsersDir);
  if (dirStat?.isSymbolicLink()) return true;
  if (!target?.root) return false;
  const rootStat = lstatIf(target.root);
  if (rootStat?.isSymbolicLink()) return true;
  const marker = lstatIf(join(target.root, 'INSTALLATION_COMPLETE'));
  if (marker?.isSymbolicLink()) return true;
  let layouts = [];
  try {
    layouts = managedChromiumLayouts({ platform, arch });
  } catch {
    layouts = [];
  }
  for (const layout of layouts) {
    let current = target.root;
    for (const part of layout) {
      current = join(current, part);
      const stat = lstatIf(current);
      if (stat?.isSymbolicLink()) return true;
      if (!stat) break;
    }
  }
  return false;
}

function installArgs(force) {
  return force
    ? ['install', 'chromium', '--force', '--no-shell', '--no-progress', '--no-remove']
    : [...INSTALL_ARGS];
}

function runCli(spawn, command, args, options, timeoutMs, signal, cancelGraceMs) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({ code: null, cancelled: true });
      return;
    }
    let child;
    try {
      child = spawn(command, args, options);
    } catch {
      resolve({ code: null, spawnError: true });
      return;
    }
    if (!child) {
      resolve({ code: null, spawnError: true });
      return;
    }
    let settled = false;
    let timer = null;
    let cancelTimer = null;
    let aborted = false;
    const cleanup = () => {
      clearTimeout(timer);
      clearTimeout(cancelTimer);
      signal?.removeEventListener?.('abort', onAbort);
    };
    const finish = (result) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };
    const onAbort = () => {
      if (settled || aborted) return;
      aborted = true;
      clearTimeout(timer);
      try { child.kill(); } catch { /* already gone */ }
      if (settled) return;
      cancelTimer = setTimeout(() => finish({ code: null, cancelled: true }), cancelGraceMs);
    };
    timer = setTimeout(() => {
      try { child.kill(); } catch { /* already gone */ }
      finish({ code: null, timedOut: true });
    }, timeoutMs);
    signal?.addEventListener?.('abort', onAbort, { once: true });
    child.on('error', () => {
      finish(aborted || signal?.aborted ? { code: null, cancelled: true } : { code: null, spawnError: true });
    });
    child.on('close', (code) => {
      finish(aborted || signal?.aborted ? { code: null, cancelled: true } : { code });
    });
    // Drained, never surfaced: the CLI log carries local paths and download URLs.
    child.stdout?.on('data', () => {});
    child.stderr?.on('data', () => {});
    if (signal?.aborted) onAbort();
  });
}

async function verifyInstall(verify, candidate) {
  if (typeof verify !== 'function') return true;
  try {
    return (await verify(candidate)) === true;
  } catch {
    return false;
  }
}

async function recycleOldBuilds(browsersDir, target, { isInUse, recycle, platform, arch, cleanup }) {
  if (cleanup === false || !target || typeof isInUse !== 'function') return null;
  try {
    return await cleanupManagedChromium(browsersDir, {
      keepRevision: target.revision,
      isInUse,
      recycle,
      platform,
      arch
    });
  } catch {
    // Leftover builds are harmless; cleanup must not turn a verified install into a failure.
    return null;
  }
}

/**
 * Recycle older plugin-owned Chromium builds after `keepRevision` has been
 * installed and verified.  Only complete `chromium-<n>` directories directly
 * under the plugin's browser directory are passed to `recycle`; incomplete
 * directories, the kept revision, active builds and anything the recycler
 * declines are left in place.
 */
export async function cleanupManagedChromium(browsersDir, {
  keepRevision,
  isInUse = () => false,
  recycle = recycleOwned,
  platform = process.platform,
  arch = process.arch
} = {}) {
  const outcome = { recycled: [], kept: [] };
  if (typeof browsersDir !== 'string' || !browsersDir || keepRevision == null) return outcome;
  const keep = String(keepRevision);
  const keepTarget = resolveTarget(browsersDir, { platform, arch, revision: keep });
  // Only clean up after a complete, verified plugin-installed target exists.
  if (!keepTarget || !targetComplete(keepTarget) || !hasOwnershipMarker(keepTarget.root)) return outcome;
  let installs;
  try {
    installs = managedChromiumInstalls(browsersDir, { platform, arch });
  } catch {
    return outcome;
  }
  for (const install of installs) {
    const revision = String(install.revision);
    const root = install.root;
    if (revision === keep) {
      outcome.kept.push(root);
      continue;
    }
    if (!install.complete || !install.executable || !isRealDirectory(root) || !hasOwnershipMarker(root)) {
      outcome.kept.push(root);
      continue;
    }
    let active = false;
    try {
      active = Boolean(await isInUse(root, revision));
    } catch {
      active = true;
    }
    if (active) {
      outcome.kept.push(root);
      continue;
    }
    let recycled = false;
    try {
      recycled = (await recycle(root, browsersDir)) === true;
    } catch {
      recycled = false;
    }
    (recycled ? outcome.recycled : outcome.kept).push(root);
  }
  return outcome;
}

// One download per target directory: two profiles never share an outcome.
const installing = new Map();

/**
 * Download or repair the plugin's own Chromium into `browsersDir`.  Explicit
 * installs always target the revision declared by the bundled playwright-core
 * (an older working build never short-circuits them).  An incomplete or
 * unverifiable target is repaired with `--force`.  Resolves to `{ ok: true }`
 * or `{ ok: false, message }` with fixed text, never an upstream log.
 *
 * `verify(candidate)` is supplied by the browser runtime and launches,
 * opens a page in and closes the target with a task-local temporary profile.
 * `signal` cancels only this directory's download; the returned promise only
 * settles once the child has exited (or a short kill grace elapses).
 */
export function installManagedChromium(browsersDir, {
  spawn = nodeSpawn,
  cli = resolvePlaywrightCli,
  executable = null,
  verify = null,
  timeoutMs = INSTALL_TIMEOUT_MS,
  cancelGraceMs = 1000,
  signal = null,
  platform = process.platform,
  arch = process.arch,
  revision = null,
  isInUse = null,
  recycle = recycleOwned,
  cleanup = true
} = {}) {
  if (typeof browsersDir !== 'string' || !browsersDir) return Promise.resolve(failure(MKDIR_FAILED));
  const key = browsersDir;
  const running = installing.get(key);
  if (running) return running;
  const targetOptions = { platform, arch, revision };
  const custom = typeof executable === 'function' ? executable : null;
  const download = (async () => {
    if (signal?.aborted) return failure(CANCELLED);
    let target = custom ? null : resolveTarget(browsersDir, targetOptions);
    if (!custom && !target) return failure(UNSUPPORTED);
    const candidate = (installedPath) => (custom
      ? { browsersDir, revision: target?.revision ?? (revision == null ? null : String(revision)), root: null, executable: installedPath, engine: 'chromium', signal }
      : { browsersDir, revision: target.revision, root: target.root, executable: installedPath, engine: 'chromium', signal });

    let installedPath = null;
    let force = false;
    if (custom) {
      installedPath = custom() || null;
      if (installedPath) {
        const healthy = await verifyInstall(verify, candidate(installedPath));
        if (signal?.aborted) return failure(CANCELLED);
        if (healthy) {
          await recycleOldBuilds(browsersDir, target, { isInUse, recycle, platform, arch, cleanup });
          return { ok: true };
        }
        force = true;
      }
    } else if (targetComplete(target)) {
      const healthy = await verifyInstall(verify, candidate(target.executable));
      if (signal?.aborted) return failure(CANCELLED);
      if (healthy) {
        await recycleOldBuilds(browsersDir, target, { isInUse, recycle, platform, arch, cleanup });
        return { ok: true };
      }
      force = true;
    } else if (targetExists(target)) {
      force = true;
    }

    if (signal?.aborted) return failure(CANCELLED);
    if (hasLinks(browsersDir, target, { platform, arch })) return failure(UNSAFE_LINK);
    let command;
    try {
      command = cli();
    } catch {
      return failure(CLI_MISSING);
    }
    if (typeof command !== 'string' || !command) return failure(CLI_MISSING);
    try {
      mkdirSync(browsersDir, { recursive: true });
    } catch {
      return failure(MKDIR_FAILED);
    }
    const result = await runCli(spawn, process.execPath, [command, ...installArgs(force)], {
      env: installEnvironment(browsersDir),
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    }, timeoutMs, signal, cancelGraceMs);
    if (result.cancelled || signal?.aborted) return failure(CANCELLED);
    if (result.timedOut) return failure(TIMEOUT);
    if (result.spawnError) return failure(SPAWN_FAILED);
    if (result.code !== 0) return failure(DOWNLOAD_FAILED);

    if (custom) {
      installedPath = custom() || null;
      if (!installedPath) return failure(INCOMPLETE);
    } else {
      target = resolveTarget(browsersDir, targetOptions);
      if (!target || !targetComplete(target)) return failure(INCOMPLETE);
      installedPath = target.executable;
    }
    if (signal?.aborted) return failure(CANCELLED);
    const verified = await verifyInstall(verify, candidate(installedPath));
    if (signal?.aborted) return failure(CANCELLED);
    if (!verified) return failure(VERIFY_FAILED);
    if (target) markOwned(target.root);
    await recycleOldBuilds(browsersDir, target, { isInUse, recycle, platform, arch, cleanup });
    return { ok: true };
  })().finally(() => {
    if (installing.get(key) === download) installing.delete(key);
  });
  installing.set(key, download);
  return download;
}
