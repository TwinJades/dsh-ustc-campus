import { createHash, randomUUID } from 'node:crypto';
import { constants, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { openLocalStore } from './local-store.mjs';
import { recycleOwned } from './recycle-owned.mjs';

const PLUGIN_NAME = 'dsh-ustc-campus';
const HISTORY = 'history';
const INDEX = 'index';
const MAX_PREVIOUS = 5;
/** Same package ceiling as the updater: a plugin package is source plus a browser bundle. */
const MAX_TGZ = 20 * 1024 * 1024;
const VERSION = /^(?:\d+\.\d+\.\d+)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const SHA = /^[0-9a-f]{64}$/;
const PACKAGE = new RegExp(`^${PLUGIN_NAME}-(.+)\\.tgz$`);
const APPLIED_STATES = new Set(['updated_hot', 'restart_required', 'replacing']);

const packageName = version => `${PLUGIN_NAME}-${version}.tgz`;
const clean = value => String(value?.message ?? value ?? '未知错误').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);

/** An index value: only the three documented fields, never a path. */
function validEntry(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== 3 || !keys.includes('version') || !keys.includes('sha256') || !keys.includes('installedAt')) return false;
  if (typeof value.version !== 'string' || !VERSION.test(value.version)) return false;
  if (typeof value.sha256 !== 'string' || !SHA.test(value.sha256)) return false;
  return value.installedAt === null || (typeof value.installedAt === 'number' && Number.isFinite(value.installedAt) && value.installedAt >= 0);
}

function validIndex(value, limit) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== 3 || !keys.includes('current') || !keys.includes('previous') || !keys.includes('pending')) return false;
  if (value.current !== null && !validEntry(value.current)) return false;
  if (!Array.isArray(value.previous) || value.previous.length > limit || !value.previous.every(validEntry)) return false;
  if (value.pending !== null) {
    const pending = value.pending;
    if (!pending || typeof pending !== 'object' || Array.isArray(pending)) return false;
    const pendingKeys = Object.keys(pending);
    if (pendingKeys.length !== 2 || !pendingKeys.includes('from') || !pendingKeys.includes('to')) return false;
    if (pending.from !== null && !validEntry(pending.from)) return false;
    if (pending.to !== null && !validEntry(pending.to)) return false;
    if (pending.from === null && pending.to === null) return false;
  }
  const versions = new Set();
  for (const entry of [value.current, ...value.previous].filter(Boolean)) {
    if (versions.has(entry.version)) return false;
    versions.add(entry.version);
  }
  return true;
}

const copyEntry = entry => entry ? { version: entry.version, sha256: entry.sha256, installedAt: entry.installedAt } : null;
const copyPending = pending => pending ? { from: copyEntry(pending.from), to: copyEntry(pending.to) } : null;
const copyIndex = index => ({
  current: copyEntry(index.current),
  previous: index.previous.map(copyEntry),
  pending: copyPending(index.pending)
});
const emptyIndex = () => ({ current: null, previous: [], pending: null });
const failure = (error, historyError = null) => ({ ok: false, error, historyError });
const indexFailure = error => ({ ok: false, error, historyError: error });

function assertVersion(version) {
  if (typeof version !== 'string' || version.length > 64 || !VERSION.test(version)) throw new Error('历史版本号无效');
}

function regularFile(file, label) {
  let stat;
  try { stat = lstatSync(file); }
  catch { throw new Error(`${label}不存在或无法读取`); }
  if (stat.isSymbolicLink()) throw new Error(`${label}不能是符号链接`);
  if (!stat.isFile()) throw new Error(`${label}不是普通文件`);
  if (stat.size <= 0 || stat.size > MAX_TGZ) throw new Error(`${label}大小超出限制`);
  return stat;
}

function sha256File(file) {
  const hash = createHash('sha256');
  hash.update(readFileSync(file));
  return hash.digest('hex');
}

/** Accept either an absolute tgz path or a caller-resolved `file:` spec of the same path. */
function sourcePathOf(source) {
  if (typeof source !== 'string' || !source) return null;
  let path = source;
  if (path.startsWith('file:')) path = path.slice(5).replace(/\\/g, '/');
  if (/^\/+([A-Za-z]):/.test(path)) path = path.replace(/^\/+/, '');
  return path || null;
}

const samePending = (a, b) => {
  if (!a || !b) return a === b;
  const same = (x, y) => (x === null && y === null)
    || (x !== null && y !== null && x.version === y.version && x.sha256 === y.sha256);
  return same(a.from, b.from) && same(a.to, b.to);
};
const entryKey = entry => `${entry.version}:${entry.sha256}`;

function evictedEntries(before, after) {
  const remaining = new Set();
  for (const entry of [after.current, after.pending?.from, after.pending?.to, ...after.previous]) {
    if (entry) remaining.add(entryKey(entry));
  }
  const seen = new Set();
  const evicted = [];
  // Only installed history entries (current/previous) can be evicted; a failed or pending-only
  // candidate was never part of history, so clearing or abandoning it removes nothing.
  for (const entry of [before.current, ...before.previous]) {
    if (!entry) continue;
    const key = entryKey(entry);
    if (remaining.has(key) || seen.has(key)) continue;
    seen.add(key);
    evicted.push(copyEntry(entry));
  }
  return evicted;
}

function referencedShas(index) {
  const shas = new Set();
  for (const entry of [index.current, index.pending?.from, index.pending?.to, ...index.previous]) {
    if (entry?.sha256) shas.add(entry.sha256);
  }
  return shas;
}

/** Normalize a caller-supplied migration backup into {version, file}; never guesses a bare cache file. */
function normalizeMigration(migration, lastUpdate, updatesDir) {
  const fromVersion = lastUpdate?.fromVersion;
  if (migration === true) {
    if (typeof fromVersion !== 'string' || !VERSION.test(fromVersion)) return null;
    return { version: fromVersion, file: join(updatesDir, fromVersion, packageName(fromVersion)) };
  }
  if (typeof migration === 'string') {
    if (!migration) return null;
    return typeof fromVersion === 'string' && VERSION.test(fromVersion) ? { version: fromVersion, file: migration } : null;
  }
  if (migration && typeof migration === 'object' && !Array.isArray(migration)) {
    const item = migration.from && typeof migration.from === 'object' ? migration.from : migration;
    const version = item.version ?? migration.fromVersion ?? fromVersion;
    let file = item.file ?? migration.file ?? migration.path;
    if (!file && typeof version === 'string') file = join(updatesDir, version, packageName(version));
    if (typeof version === 'string' && VERSION.test(version) && typeof file === 'string' && file) return { version, file };
  }
  return null;
}

function effectiveLastUpdate(lastUpdate, version) {
  if (!lastUpdate || typeof lastUpdate !== 'object' || Array.isArray(lastUpdate)) return null;
  const { fromVersion, toVersion, state } = lastUpdate;
  if (typeof fromVersion !== 'string' || !VERSION.test(fromVersion) || fromVersion === version) return null;
  if (toVersion !== version || !APPLIED_STATES.has(state)) return null;
  return fromVersion;
}

export function createUpdateHistory({ updatesDir, inspectTgz, now = Date.now, recycle = recycleOwned, maxHistory = MAX_PREVIOUS } = {}) {
  if (typeof updatesDir !== 'string' || !updatesDir) throw new Error('历史版本目录无效');
  if (typeof inspectTgz !== 'function') throw new Error('缺少安装包校验器');
  const historyDir = join(updatesDir, HISTORY);
  const indexFile = join(historyDir, `${INDEX}.json`);
  const limit = Number.isInteger(maxHistory) && maxHistory >= 0 ? maxHistory : MAX_PREVIOUS;

  function usableRoot() {
    let stat;
    try {
      if (lstatSync(updatesDir).isSymbolicLink()) return 'invalid';
      stat = lstatSync(historyDir);
    }
    catch (error) { return error?.code === 'ENOENT' ? 'missing' : 'invalid'; }
    if (stat.isSymbolicLink() || !stat.isDirectory()) return 'invalid';
    return 'ok';
  }

  function readIndex() {
    const root = usableRoot();
    if (root === 'invalid') return { ok: false, error: '历史版本目录无效，已停用历史回退', corrupt: true };
    const store = openLocalStore(historyDir);
    const exists = existsSync(indexFile);
    try {
      const stat = lstatSync(indexFile);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 16384) return { ok: false, error: '历史版本索引不可用', corrupt: true };
    } catch (error) {
      if (error.code !== 'ENOENT') return { ok: false, error: '无法读取历史版本索引', corrupt: true };
    }
    const raw = store.read(INDEX);
    if (store.storageIssues.has('directory')) return { ok: false, error: '历史版本目录不可写', corrupt: false };
    if (!exists) {
      if (existsSync(indexFile)) return readIndex();
      return { ok: true, missing: true, index: emptyIndex(), store };
    }
    if (raw === undefined || store.storageIssues.has(INDEX) || !validIndex(raw, limit)) {
      return { ok: false, error: '历史版本索引损坏，已停用历史回退', corrupt: true, store };
    }
    return { ok: true, missing: false, index: copyIndex(raw), store };
  }

  function writeIndex(store, index) {
    try { store.write(INDEX, index); return { ok: true }; }
    catch (error) { return { ok: false, error: `无法保存历史版本索引：${clean(error)}` }; }
  }

  /** Copy a verified package into its content-addressed home. Never follows or removes the source file. */
  async function archiveFile({ file, version, sha256 = null, installedAt = null } = {}) {
    assertVersion(version);
    if (typeof file !== 'string' || !file) throw new Error('安装包路径无效');
    regularFile(file, '安装包');
    const inspected = await inspectTgz(file, version);
    if (!inspected || inspected.name !== PLUGIN_NAME || inspected.version !== version || typeof inspected.sha256 !== 'string' || !SHA.test(inspected.sha256)) {
      throw new Error('安装包内容与目标版本不符');
    }
    if (sha256 !== null && inspected.sha256 !== sha256) throw new Error('安装包摘要与预期不符');
    const targetDir = join(historyDir, inspected.sha256);
    const target = join(targetDir, packageName(version));
    if (usableRoot() === 'invalid') throw new Error('历史版本目录无效');
    mkdirSync(targetDir, { recursive: true });
    const dirStat = lstatSync(targetDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) throw new Error('历史版本目录无效');
    if (existsSync(target)) {
      regularFile(target, '历史版本包');
      if (sha256File(target) === inspected.sha256) return { version, sha256: inspected.sha256, installedAt };
    }
    const temp = join(targetDir, `.${PLUGIN_NAME}-${version}.${randomUUID()}.tmp`);
    try {
      copyFileSync(file, temp, constants.COPYFILE_EXCL);
      const tempStat = lstatSync(temp);
      if (tempStat.isSymbolicLink() || !tempStat.isFile() || tempStat.size <= 0 || tempStat.size > MAX_TGZ) throw new Error('历史版本包复制无效');
      if (sha256File(temp) !== inspected.sha256) throw new Error('历史版本包复制后的摘要不符');
      renameSync(temp, target);
    } catch (error) {
      try { unlinkSync(temp); } catch { /* retain primary error */ }
      throw error;
    }
    return { version, sha256: inspected.sha256, installedAt };
  }

  /** Sync proof that an indexed entry names a regular, content-matching file in this history folder. */
  function archivePathSync(entry) {
    if (!entry || !VERSION.test(entry.version) || !SHA.test(entry.sha256)) return null;
    if (usableRoot() !== 'ok') return null;
    const dir = join(historyDir, entry.sha256);
    const file = join(dir, packageName(entry.version));
    let dirStat, fileStat;
    try {
      dirStat = lstatSync(dir);
      fileStat = lstatSync(file);
    } catch { return null; }
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return null;
    if (fileStat.isSymbolicLink() || !fileStat.isFile() || fileStat.size <= 0 || fileStat.size > MAX_TGZ) return null;
    return { dir, file };
  }

  function verifyArchiveSync(entry) {
    const path = archivePathSync(entry);
    if (!path) return null;
    try { if (sha256File(path.file) !== entry.sha256) return null; }
    catch { return null; }
    return path;
  }

  /** Full rollback-grade verification: path containment, regular file, digest, name, version and bundle. */
  async function verifyArchive(entry) {
    const path = verifyArchiveSync(entry);
    if (!path) return null;
    let inspected;
    try { inspected = await inspectTgz(path.file, entry.version); }
    catch { return null; }
    if (!inspected || inspected.name !== PLUGIN_NAME || inspected.version !== entry.version || inspected.sha256 !== entry.sha256) return null;
    return path;
  }

  function promote(index, target, oldCurrent = index.current) {
    const previous = [];
    const seen = new Set();
    const add = entry => {
      if (!entry || entry.version === target.version || seen.has(entry.version)) return;
      seen.add(entry.version);
      previous.push(copyEntry(entry));
    };
    add(oldCurrent);
    for (const entry of index.previous) add(entry);
    return {
      current: copyEntry(target),
      previous: previous.slice(0, limit),
      pending: null
    };
  }

  /** Recycle archive folders that the persisted index no longer references and `keep` does not protect. */
  async function cleanup({ allowedShas, keep = [] } = {}) {
    const keepVersions = new Set();
    const keepShas = new Set();
    for (const item of keep ?? []) {
      if (item && typeof item === 'object') {
        if (typeof item.version === 'string' && VERSION.test(item.version)) keepVersions.add(item.version);
        if (typeof item.sha256 === 'string' && SHA.test(item.sha256)) keepShas.add(item.sha256);
        continue;
      }
      if (typeof item !== 'string' || !item) continue;
      if (VERSION.test(item)) { keepVersions.add(item); continue; }
      const base = item.split(/[\\/]/).pop();
      if (SHA.test(base)) { keepShas.add(base); continue; }
      const match = PACKAGE.exec(base);
      if (match && VERSION.test(match[1])) keepVersions.add(match[1]);
    }
    const removed = [], retained = [];
    let cleanupError = null;
    if (usableRoot() !== 'ok') return { removed, retained, cleanupError: null };
    let names;
    try { names = readdirSync(historyDir); } catch { names = []; }
    for (const name of names) {
      if (!SHA.test(name)) continue;
      if (allowedShas && !allowedShas.has(name)) continue;
      if (keepShas.has(name)) { retained.push(name); continue; }
      const dir = join(historyDir, name);
      let dirStat;
      try { dirStat = lstatSync(dir); } catch { continue; }
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) continue;
      let files;
      try { files = readdirSync(dir); } catch { continue; }
      let foreign = false, inFlight = false;
      const versions = [];
      for (const file of files) {
        if (file.startsWith('.') && file.endsWith('.tmp')) { inFlight = true; continue; }
        const match = PACKAGE.exec(file);
        if (!match || !VERSION.test(match[1])) { foreign = true; continue; }
        try {
          const stat = lstatSync(join(dir, file));
          if (stat.isSymbolicLink() || !stat.isFile()) { foreign = true; continue; }
        } catch { foreign = true; continue; }
        versions.push(match[1]);
      }
      // Anything not created by this history layout, or still being written, is left alone.
      if (foreign || inFlight || versions.some(version => keepVersions.has(version))) { retained.push(name); continue; }
      let recycled = false;
      try { recycled = (await recycle(dir, historyDir)) === true; }
      catch { recycled = false; }
      if (recycled) removed.push(name);
      else {
        retained.push(name);
        cleanupError ??= '无法回收旧历史版本安装包，已保留文件';
      }
    }
    return { removed, retained, cleanupError };
  }

  async function recycleEvicted(before, after, keep = []) {
    const evicted = evictedEntries(before, after);
    const referenced = referencedShas(after);
    const allowed = new Set(evicted.map(entry => entry.sha256).filter(sha => !referenced.has(sha)));
    if (!allowed.size) return { evicted, removed: [], retained: [], cleanupError: null };
    // Protect an archive another instance referenced while this turn ran.
    const fresh = readIndex();
    if (!fresh.ok) return { evicted: [], removed: [], retained: [], cleanupError: fresh.error };
    {
      const refs = referencedShas(fresh.index);
      for (const sha of [...allowed]) if (refs.has(sha)) allowed.delete(sha);
    }
    if (!allowed.size) return { evicted, removed: [], retained: [], cleanupError: null };
    const cleaned = await cleanup({ allowedShas: allowed, keep });
    return { evicted, ...cleaned };
  }

  async function migrationEntry({ version, lastUpdate, migration }) {
    const fromVersion = effectiveLastUpdate(lastUpdate, version);
    if (!fromVersion) return null;
    const candidate = normalizeMigration(migration, lastUpdate, updatesDir);
    if (!candidate || candidate.version !== fromVersion) return null;
    regularFile(candidate.file, '迁移备份');
    const inspected = await inspectTgz(candidate.file, fromVersion);
    if (!inspected || inspected.name !== PLUGIN_NAME || inspected.version !== fromVersion || !SHA.test(inspected.sha256)) return null;
    const entry = await archiveFile({ file: candidate.file, version: fromVersion, sha256: inspected.sha256 });
    return { ...entry, installedAt: null };
  }

  /**
   * Startup observation: initialize a missing index, archive the running package from its verified
   * local file, settle a pending replacement that is now running, or accept an externally installed
   * verifiable file package only when running version and package version agree.
   */
  async function initialize({ version, source = null, lastUpdate = null, migration = null, keep = [] } = {}) {
    assertVersion(version);
    const initial = readIndex();
    if (!initial.ok) return { ...indexFailure(initial.error), current: null, previous: [], evicted: [] };

    let sourceEntry = null;
    const sourcePath = sourcePathOf(source);
    if (sourcePath) {
      try { sourceEntry = await archiveFile({ file: sourcePath, version }); }
      catch { sourceEntry = null; }
    }
    let migrated = null;
    if (initial.missing) {
      try { migrated = await migrationEntry({ version, lastUpdate, migration }); }
      catch { migrated = null; }
    }

    // Re-read after the awaits above: another instance may have changed or created the index.
    const state = readIndex();
    if (!state.ok) return { ...indexFailure(state.error), current: null, previous: [], evicted: [] };
    const before = copyIndex(state.index);
    let index = copyIndex(state.index);
    let changed = false;

    if (state.missing) {
      index = {
        // The installation time of the first package observed on disk is unknown.
        current: sourceEntry ? { ...sourceEntry, installedAt: null } : null,
        previous: migrated ? [migrated] : [],
        pending: null
      };
      changed = true;
    } else {
      if (index.pending) {
        const to = index.pending.to;
        if (to && to.version === version) {
          if (!verifyArchiveSync(to)) {
            return { ...failure('历史版本包校验失败，未结算替换结果'), current: copyEntry(index.current), previous: index.previous.map(copyEntry), evicted: [] };
          }
          index = promote(index, { ...to, installedAt: now() }, index.pending.from ?? index.current);
        } else {
          // The replacement is not what runs now: it failed or was restored, so drop the transaction.
          index = { ...index, pending: null };
        }
        changed = true;
      }
      const current = index.current;
      if (sourceEntry && (!current || current.version !== version || current.sha256 !== sourceEntry.sha256)) {
        // A confirmed local file install: external successful switch, or same version with new bytes.
        // An empty history has no earlier observation to compare, so its install time stays unknown.
        index = promote(index, { ...sourceEntry, installedAt: current ? now() : null }, current);
        changed = true;
      }
    }

    if (!changed) {
      return { ok: true, error: null, historyError: null, current: copyEntry(index.current), previous: index.previous.map(copyEntry), evicted: [], cleanupError: null };
    }
    const written = writeIndex(state.store, index);
    if (!written.ok) return { ...failure(written.error), current: copyEntry(before.current), previous: before.previous.map(copyEntry), evicted: [] };
    const recycled = await recycleEvicted(before, index, keep);
    return {
      ok: true, error: null, historyError: null,
      current: copyEntry(index.current),
      previous: index.previous.map(copyEntry),
      ...recycled
    };
  }

  async function refresh({ version, lastUpdate = null, keep = [] } = {}) {
    // Polling the old Host while its replacement is pending is not evidence of failure.
    const state = readIndex();
    if (!state.ok) return indexFailure(state.error);
    if (state.index.pending?.to?.version !== version) return { ok: true, ...state.index, evicted: [] };
    return settle({ version, applied: true, sha256: state.index.pending.to.sha256, keep });
  }

  /**
   * Record the transaction before the old package is touched. `to.file` brings a staged upgrade
   * package into history; `to` with only a version resolves an existing managed archive (rollback).
   */
  async function begin({ from = null, to = null } = {}) {
    const initial = readIndex();
    if (!initial.ok) return indexFailure(initial.error);
    const fromVersion = typeof from === 'string' ? from : from?.version ?? null;
    if (fromVersion !== null && (typeof fromVersion !== 'string' || fromVersion.length > 64 || !VERSION.test(fromVersion))) {
      return failure('来源版本号无效');
    }
    if (!to || typeof to !== 'object' || Array.isArray(to) || typeof to.version !== 'string' || to.version.length > 64 || !VERSION.test(to.version)) {
      return failure('目标版本号无效');
    }
    let archived = null;
    if (typeof to.file === 'string' && to.file) {
      try { archived = await archiveFile({ file: to.file, version: to.version, sha256: typeof to.sha256 === 'string' ? to.sha256 : null }); }
      catch (error) { return failure(clean(error)); }
    }

    // Re-read after the async archive work; an HMR handoff may have changed the index meanwhile.
    const state = readIndex();
    if (!state.ok) return indexFailure(state.error);
    const index = copyIndex(state.index);

    let fromEntry = null;
    if (fromVersion !== null && index.current?.version === fromVersion) {
      if ((typeof from?.sha256 !== 'string' || from.sha256 === index.current.sha256) && verifyArchiveSync(index.current)) {
        fromEntry = copyEntry(index.current);
      }
    }
    let toEntry = null;
    if (archived) {
      toEntry = { version: archived.version, sha256: archived.sha256, installedAt: null };
      if (typeof to.sha256 === 'string' && to.sha256 !== toEntry.sha256) return failure('安装包摘要与预期不符');
    } else if (typeof to.sha256 === 'string') {
      // Caller archived the package first and passes the managed entry to record.
      const candidate = validEntry({ version: to.version, sha256: to.sha256, installedAt: to.installedAt ?? null });
      if (candidate && verifyArchiveSync({ version: to.version, sha256: to.sha256, installedAt: null })) {
        toEntry = { version: to.version, sha256: to.sha256, installedAt: null };
      }
      if (!toEntry) return failure('目标版本不在受管历史中或安装包不可用');
    } else {
      const existing = [index.current, ...index.previous].filter(Boolean).find(entry => entry.version === to.version);
      if (existing && verifyArchiveSync(existing) && (typeof to.sha256 !== 'string' || to.sha256 === existing.sha256)) {
        toEntry = { version: existing.version, sha256: existing.sha256, installedAt: null };
      }
      if (!toEntry) return failure('目标版本不在受管历史中或安装包不可用');
    }
    const pending = { from: fromEntry, to: toEntry };
    if (index.pending) {
      if (samePending(index.pending, pending)) {
        return { ok: true, error: null, historyError: null, pending: copyPending(index.pending) };
      }
      return failure('已有其他更新事务待结算');
    }
    const next = { ...index, pending };
    const written = writeIndex(state.store, next);
    if (!written.ok) return failure(written.error);
    return { ok: true, error: null, historyError: null, pending: copyPending(pending) };
  }

  async function settle({ version, applied, sha256 = null, keep = [] } = {}) {
    assertVersion(version);
    if (typeof applied !== 'boolean') throw new Error('历史版本结算参数无效');
    if (sha256 !== null && (typeof sha256 !== 'string' || !SHA.test(sha256))) throw new Error('历史版本摘要无效');
    const state = readIndex();
    if (!state.ok) return { ...indexFailure(state.error), promoted: false, evicted: [] };
    const before = copyIndex(state.index);

    if (!applied) {
      if (!before.pending) return { ok: true, error: null, historyError: null, promoted: false, evicted: [], cleanupError: null };
      // A late failure only clears the transaction whose target it names; identity includes the digest.
      const target = before.pending.to;
      const matches = target && target.version === version && (sha256 === null || target.sha256 === sha256);
      if (!matches) return { ok: true, error: null, historyError: null, promoted: false, evicted: [], cleanupError: null, ignored: true };
      const next = { ...before, pending: null };
      const written = writeIndex(state.store, next);
      if (!written.ok) return { ...failure(written.error), promoted: false, evicted: [] };
      return { ok: true, error: null, historyError: null, promoted: false, evicted: [], cleanupError: null };
    }

    if (!before.pending) {
      if (before.current?.version === version) {
        return { ok: true, error: null, historyError: null, promoted: false, evicted: [], cleanupError: null, current: copyEntry(before.current) };
      }
      return { ...failure('没有待结算的历史版本事务'), promoted: false, evicted: [] };
    }
    if (before.pending.to?.version !== version) {
      if (before.current?.version === version) {
        return { ok: true, error: null, historyError: null, promoted: false, evicted: [], cleanupError: null, current: copyEntry(before.current) };
      }
      return { ...failure('待结算的更新目标不符'), promoted: false, evicted: [] };
    }
    const target = before.pending.to;
    if (sha256 && target.sha256 !== sha256) return failure('待结算的安装包摘要不符');
    if (!verifyArchiveSync(target)) return { ...failure('历史版本包校验失败，未记录替换结果'), promoted: false, evicted: [] };
    const next = promote(before, { ...target, installedAt: now() }, before.pending.from ?? before.current);
    const written = writeIndex(state.store, next);
    if (!written.ok) return { ...failure(written.error), promoted: false, evicted: [] };
    const recycled = await recycleEvicted(before, next, keep);
    return {
      ok: true, error: null, historyError: null, promoted: true,
      current: copyEntry(next.current),
      previous: next.previous.map(copyEntry),
      ...recycled
    };
  }

  async function list() {
    const state = readIndex();
    if (!state.ok) return { entries: [], error: state.error };
    return { entries: state.index.previous.map(copyEntry), error: null };
  }

  async function resolve(version) {
    if (typeof version !== 'string' || version.length > 64 || !VERSION.test(version)) return { ok: false, error: '目标版本号无效' };
    const state = readIndex();
    if (!state.ok) return { ok: false, error: state.error };
    const entry = [state.index.current, ...state.index.previous].filter(Boolean).find(item => item.version === version);
    if (!entry) return { ok: false, error: '该版本不在可回退历史中' };
    const verified = await verifyArchive(entry);
    if (!verified) return { ok: false, error: '历史版本安装包校验失败' };
    return { ok: true, path: verified.file, entry: copyEntry(entry) };
  }

  /**
   * Retry recycling only archives a caller names as evicted (typically from settle/initialize).
   * Never scans or removes unrelated hash buckets.
   */
  async function prune({ evicted = [], keep = [] } = {}) {
    const state = readIndex();
    if (!state.ok) return { ...indexFailure(state.error), removed: [], retained: [] };
    const referenced = referencedShas(state.index);
    const allowed = new Set();
    for (const item of evicted ?? []) {
      let sha = null;
      if (typeof item === 'string') {
        const base = item.split(/[\\/]/).pop();
        if (SHA.test(base)) sha = base;
      } else if (item && typeof item === 'object' && typeof item.sha256 === 'string' && SHA.test(item.sha256)) {
        sha = item.sha256;
      }
      if (sha && !referenced.has(sha)) allowed.add(sha);
    }
    if (!allowed.size) return { ok: true, error: null, historyError: null, removed: [], retained: [], cleanupError: null };
    const cleaned = await cleanup({ allowedShas: allowed, keep });
    return { ok: true, error: null, historyError: null, ...cleaned };
  }

  function historyError() {
    return readIndex().error ?? null;
  }

  function protectedVersions() {
    const state = readIndex();
    if (!state.ok) return [];
    const versions = new Set();
    for (const entry of [state.index.current, state.index.pending?.from, state.index.pending?.to, ...state.index.previous]) {
      if (entry) versions.add(entry.version);
    }
    return [...versions];
  }

  function snapshot() {
    const state = readIndex();
    if (!state.ok) return { current: null, previous: [], pending: null, error: state.error, historyError: state.error };
    return { ...copyIndex(state.index), error: null, historyError: null };
  }

  return { initialize, archive: archiveFile, begin, settle, list, resolve, prune, refresh, snapshot, historyError, protectedVersions };
}
