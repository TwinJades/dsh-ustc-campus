import { createReadStream, createWriteStream, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import { createHash, randomUUID } from 'node:crypto';
import { getBuiltinPlugin, isBuiltinPluginId } from './builtin-plugins.mjs';
import { CampusInputError } from './faults.mjs';

export const MAIN_PLUGIN_ID = 'dsh-ustc-campus';

const ID_RE = /^[a-z0-9][a-z0-9-]{1,47}$/;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SHA256_RE = /^[0-9a-f]{64}$/i;
const RESERVED_IDS = new Set([
  MAIN_PLUGIN_ID,
  'agenda',
  'feed',
  'services',
  'plugins',
  'campus',
  'ustc-campus',
  'core',
  'builtin',
  'system'
]);
const ALLOWED_DOWNLOAD_HOSTS = new Set([
  'github.com',
  'api.github.com',
  'release-assets.githubusercontent.com',
  'objects.githubusercontent.com'
]);

const API_TIMEOUT_MS = 15_000;
const DOWNLOAD_TIMEOUT_MS = 45_000;
const MAX_TGZ_BYTES = 20 * 1024 * 1024;
const MAX_UNPACKED_BYTES = 64 * 1024 * 1024;
const MAX_REDIRECTS = 4;

const TAR_BLOCK = 512;
const PREFIX = 'package/';
const MANIFEST = 'package/package.json';
const MANIFEST_MAX = 16 * 1024;
const PATH_MAX = 1024;
const FILE_TYPES = new Set(['0', '\0']);
const LONG_NAME = 'L';
const PAX_LOCAL = 'x';
const PAX_GLOBAL = 'g';
const PART = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;
const DOS_DEVICES = new Set([
  'con', 'prn', 'aux', 'nul',
  'com1', 'com2', 'com3', 'com4', 'com5', 'com6', 'com7', 'com8', 'com9',
  'lpt1', 'lpt2', 'lpt3', 'lpt4', 'lpt5', 'lpt6', 'lpt7', 'lpt8', 'lpt9'
]);

const clean = text => String(text ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300);

function safeAllowedHttps(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== 'https:' || u.username || u.password) return null;
    return ALLOWED_DOWNLOAD_HOSTS.has(u.hostname.toLowerCase()) ? u.href : null;
  } catch {
    return null;
  }
}

export function isManageableId(id) {
  return typeof id === 'string' && ID_RE.test(id) && !RESERVED_IDS.has(id) && !id.startsWith('@deepseek-ai/');
}

function managerOf(ctx, injected) {
  if (injected !== undefined) {
    return injected && typeof injected.listBundles === 'function'
      && typeof injected.installBundle === 'function'
      && typeof injected.removeBundle === 'function'
      ? injected
      : null;
  }
  let found;
  try {
    found = typeof ctx?.get === 'function' ? ctx.get('pluginManager') : ctx?.pluginManager;
  } catch {
    found = ctx?.pluginManager;
  }
  return found && typeof found.listBundles === 'function'
    && typeof found.installBundle === 'function'
    && typeof found.removeBundle === 'function'
    ? found
    : null;
}

const tarText = (block, start, end) => block.subarray(start, end).toString('utf8').replace(/\0[\s\S]*$/, '');

function tarOctal(block, start, end) {
  const raw = tarText(block, start, end).trim();
  if (!/^[0-7]{1,21}$/.test(raw)) return NaN;
  const value = parseInt(raw, 8);
  return Number.isSafeInteger(value) ? value : NaN;
}

function tarChecksumOk(block) {
  const stored = tarOctal(block, 148, 156);
  if (Number.isNaN(stored)) return false;
  let unsigned = 0;
  let signed = 0;
  for (let i = 0; i < TAR_BLOCK; i++) {
    const byte = i >= 148 && i < 156 ? 0x20 : block[i];
    unsigned += byte;
    signed += byte < 128 ? byte : byte - 256;
  }
  return stored === unsigned || stored === signed;
}

function safeTarPath(path) {
  if (!path.startsWith(PREFIX) || path.length <= PREFIX.length || path.length > PATH_MAX || path.includes('\\')
    || /[\u0000-\u001f\u007f]/.test(path)) return false;
  const parts = path.slice(PREFIX.length).split('/');
  for (const part of parts) {
    if (!PART.test(part) || part.endsWith('.') || DOS_DEVICES.has(part.split('.')[0].toLowerCase())) return false;
  }
  return true;
}

function paxRecords(body) {
  const records = Object.create(null);
  let offset = 0;
  while (offset < body.length) {
    const space = body.indexOf(0x20, offset);
    if (space === -1) throw new Error('安装包 PAX 头无效');
    const length = Number(body.toString('latin1', offset, space));
    const equals = body.indexOf(0x3d, space);
    if (!/^[1-9][0-9]*$/.test(body.toString('latin1', offset, space))
      || length < equals - offset + 3 || length > body.length - offset
      || equals === -1 || equals - offset >= length - 2
      || !(body[offset + length - 1] === 0 || body[offset + length - 1] === 0x0a)) {
      throw new Error('安装包 PAX 头无效');
    }
    records[body.toString('utf8', space + 1, equals)] = body.toString('utf8', equals + 1, offset + length - 1);
    offset += length;
  }
  return records;
}

function readTarHeader(block) {
  if (block.every(byte => byte === 0)) return null;
  const type = String.fromCharCode(block[156]);
  const name = tarText(block, 0, 100);
  const prefix = tarText(block, 345, 500);
  const path = prefix ? `${prefix}/${name}` : name;
  const size = tarOctal(block, 124, 136);
  if (!tarChecksumOk(block)) throw new Error(`安装包 tar 头校验和错误：${clean(name)}`);
  if (Number.isNaN(size) || size > MAX_UNPACKED_BYTES) throw new Error('安装包 tar 结构无效');
  if (type === LONG_NAME || type === PAX_LOCAL || type === PAX_GLOBAL) return { kind: type, size, meta: true };
  const directory = type === '5';
  if (!FILE_TYPES.has(type) && !directory) throw new Error(`安装包含不受支持的条目类型：${clean(path)}`);
  if (directory && size !== 0) throw new Error('安装包 tar 目录结构无效');
  return { path, size, kind: type, meta: false };
}

/**
 * Inspect a downloaded extension `.tgz` without extracting it: verifies tar framing, path safety,
 * total unpacked size, matching `package.json` `name`, and non-null `dsh.bundle` declaration.
 */
export async function inspectExtensionTgz(filePath, expectedId) {
  const { createReadStream } = await import('node:fs');
  return new Promise((ok, fail) => {
    const input = createReadStream(filePath);
    const gunzip = createGunzip();
    let buffer = Buffer.alloc(0);
    let pending = null;
    let manifest = null;
    let unpacked = 0;
    let entries = 0;
    let zeroBlocks = 0;
    let ended = false;
    let paxGlobal = Object.create(null);
    let paxLocal = null;
    let longName = null;
    const names = new Set();

    const stop = error => {
      if (ended) return;
      ended = true;
      input.destroy();
      gunzip.destroy();
      fail(error);
    };

    const settle = () => {
      if (!entries) return stop(new Error('安装包为空'));
      if (pending) return stop(new Error('安装包在条目中途结束'));
      if (zeroBlocks < 2) return stop(new Error('安装包结束标记不完整'));
      if (buffer.some(byte => byte !== 0) || paxLocal || longName !== null) return stop(new Error('安装包尾部存在多余数据'));
      if (!manifest) return stop(new Error('安装包内缺少 package/package.json'));
      if (manifest.name !== expectedId) return stop(new Error(`安装包属于其他插件（${clean(manifest.name)}）`));
      if (!manifest.dsh || typeof manifest.dsh !== 'object' || !manifest.dsh.bundle || typeof manifest.dsh.bundle !== 'object') {
        return stop(new Error('安装包未声明 dsh.bundle 插件配置'));
      }
      ended = true;
      ok({
        name: manifest.name,
        version: typeof manifest.version === 'string' && manifest.version.trim() ? manifest.version.trim() : null
      });
    };

    const drain = () => {
      while (!ended) {
        if (!pending) {
          if (buffer.length < TAR_BLOCK) return;
          const block = buffer.subarray(0, TAR_BLOCK);
          buffer = buffer.subarray(TAR_BLOCK);
          const header = readTarHeader(block);
          if (!header) {
            zeroBlocks++;
            continue;
          }
          if (zeroBlocks) return stop(new Error('安装包结束块之后存在异常条目'));
          if (header.meta) {
            if (header.size > MANIFEST_MAX) return stop(new Error('安装包元数据条目过大'));
            pending = { ...header, chunks: [], padded: Math.ceil(header.size / TAR_BLOCK) * TAR_BLOCK };
            continue;
          }
          let entryPath = paxLocal?.path ?? longName ?? header.path;
          paxLocal = null;
          longName = null;
          if (header.kind === '5') entryPath = entryPath.replace(/\/+$/, '');
          if (!safeTarPath(entryPath)) return stop(new Error(`安装包内含不安全路径：${clean(entryPath)}`));
          if (names.has(entryPath)) return stop(new Error(`安装包内含重复路径：${clean(entryPath)}`));
          names.add(entryPath);
          entries++;
          unpacked += header.size;
          if (unpacked > MAX_UNPACKED_BYTES) return stop(new Error('安装包解压体积超出上限'));
          if (entryPath === MANIFEST && header.kind === '5') return stop(new Error('package.json 不能为目录'));
          if (entryPath === MANIFEST && header.size > MANIFEST_MAX) return stop(new Error('package.json 体积超出上限'));
          pending = {
            ...header,
            path: entryPath,
            padded: Math.ceil(header.size / TAR_BLOCK) * TAR_BLOCK,
            capture: entryPath === MANIFEST,
            chunks: []
          };
          if (pending.padded === 0) {
            if (pending.capture) return stop(new Error('package.json 为空'));
            pending = null;
          }
          continue;
        }
        const need = pending.padded;
        if (buffer.length < need) return;
        const body = buffer.subarray(0, need);
        buffer = buffer.subarray(need);
        const raw = body.subarray(0, pending.size);
        if (pending.meta) {
          if (pending.kind === LONG_NAME) {
            longName = raw.toString('utf8').replace(/\0[\s\S]*$/, '');
          } else {
            const parsed = paxRecords(raw);
            if (pending.kind === PAX_GLOBAL) paxGlobal = { ...paxGlobal, ...parsed };
            else paxLocal = parsed;
          }
          pending = null;
          continue;
        }
        if (pending.capture) {
          try {
            manifest = JSON.parse(raw.toString('utf8'));
          } catch {
            return stop(new Error('安装包内 package.json 无法解析'));
          }
          if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
            return stop(new Error('安装包内 package.json 格式无效'));
          }
        }
        pending = null;
      }
    };

    input.on('error', stop);
    gunzip.on('error', stop);
    gunzip.on('data', chunk => {
      if (ended) return;
      buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
      try {
        drain();
      } catch (err) {
        stop(err);
      }
    });
    gunzip.on('end', () => {
      if (ended) return;
      try {
        drain();
        settle();
      } catch (err) {
        stop(err);
      }
    });
    input.pipe(gunzip);
  });
}

async function fetchJsonWithTimeout(fetchFn, url, timeoutMs = API_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await fetchFn(url, {
      signal: controller.signal,
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'dsh-ustc-campus'
      }
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchTextWithTimeout(fetchFn, url, accept = 'application/atom+xml, application/xml, text/xml', timeoutMs = API_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await fetchFn(url, {
      signal: controller.signal,
      headers: {
        Accept: accept,
        'User-Agent': 'dsh-ustc-campus'
      }
    });
    if (!res.ok) return null;
    return await res.text();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchAllowedWithRedirects(fetchFn, initialUrl, timeoutMs) {
  let url = safeAllowedHttps(initialUrl);
  if (!url) throw new Error('安装包下载地址不受信任');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  const release = () => clearTimeout(timer);
  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const res = await fetchFn(url, {
        signal: controller.signal,
        redirect: 'manual',
        headers: {
          Accept: 'application/octet-stream, */*',
          'User-Agent': 'dsh-ustc-campus'
        }
      });
      if ([301, 302, 303, 307, 308].includes(res.status)) {
        const location = res.headers?.get?.('location') ?? res.headers?.location;
        if (!location) throw new Error('下载重定向缺少目标地址');
        url = safeAllowedHttps(new URL(location, url).href);
        if (!url) throw new Error('下载重定向指向不受信任的地址');
        continue;
      }
      if (!res.ok || !res.body) {
        const err = new Error(`下载安装包失败（HTTP ${res.status}）`);
        err.httpStatus = res.status;
        throw err;
      }
      return { res, release };
    }
    throw new Error('下载重定向次数过多');
  } catch (error) {
    release();
    throw error;
  }
}

function pickReleaseTgzAsset(releases) {
  if (!Array.isArray(releases)) return null;
  const nonDraft = releases.filter(r => r && !r.draft && Array.isArray(r.assets));
  const ordered = [
    ...nonDraft.filter(r => !r.prerelease),
    ...nonDraft.filter(r => r.prerelease)
  ];
  for (const rel of ordered) {
    for (const asset of rel.assets) {
      if (typeof asset?.name === 'string' && asset.name.toLowerCase().endsWith('.tgz')) {
        const url = safeAllowedHttps(asset.browser_download_url);
        if (url) {
          return {
            tag: clean(rel.tag_name || 'release').replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 48) || 'release',
            url,
            fromAtom: false
          };
        }
      }
    }
  }
  return null;
}

const ATOM_TAG_LINK_RE = /<link[^>]+href=["'](https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/releases\/tag\/([^"/?#<]+))["']/gi;

async function resolveReleaseTgzCandidatesViaAtom({ repo, expectedId, fetch }) {
  const xml = await fetchTextWithTimeout(fetch, `https://github.com/${repo}/releases.atom`);
  if (!xml) return [];
  const seenTags = new Set();
  const stable = [];
  const prerelease = [];
  for (const match of xml.matchAll(ATOM_TAG_LINK_RE)) {
    const resolvedRepo = match[2];
    let tag;
    try {
      tag = decodeURIComponent(match[3]).trim();
    } catch {
      tag = match[3].trim();
    }
    if (!REPO_RE.test(resolvedRepo) || !tag || tag.length > 64 || seenTags.has(tag)) continue;
    seenTags.add(tag);
    const assetName = `${expectedId}-${tag.replace(/^v/, '')}.tgz`;
    const url = safeAllowedHttps(
      `https://github.com/${resolvedRepo}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(assetName)}`
    );
    if (!url) continue;
    const candidate = {
      tag: clean(tag).replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 48) || 'release',
      url,
      fromAtom: true
    };
    if (/-[0-9A-Za-z-]+/.test(tag)) prerelease.push(candidate);
    else stable.push(candidate);
  }
  return [...stable, ...prerelease].slice(0, 5);
}

/**
 * Try downloading and verifying the `.tgz` asset from a GitHub repository's releases.
 * Falls back from GitHub Releases API to `releases.atom` (no API rate limit and follows repository transfers).
 * Returns `null` cleanly if no release `.tgz` exists, allowing callers to fall back to `github:<owner>/<repo>`.
 */
export async function downloadVerifiedReleaseTgz({ repo, expectedId, targetDir, fetch = globalThis.fetch }) {
  if (!targetDir || !REPO_RE.test(repo ?? '')) return null;
  const releases = await fetchJsonWithTimeout(fetch, `https://api.github.com/repos/${repo}/releases?per_page=5`);
  const apiAsset = pickReleaseTgzAsset(releases);
  const candidates = apiAsset
    ? [apiAsset]
    : await resolveReleaseTgzCandidatesViaAtom({ repo, expectedId, fetch });
  if (candidates.length === 0) return null;

  mkdirSync(targetDir, { recursive: true });
  for (const candidate of candidates) {
    const tempFile = join(targetDir, `.${expectedId}-${randomUUID()}.tmp.tgz`);
    let downloaded;
    try {
      downloaded = await fetchAllowedWithRedirects(fetch, candidate.url, DOWNLOAD_TIMEOUT_MS);
    } catch (error) {
      if (candidate.fromAtom && error?.httpStatus === 404) continue;
      throw error;
    }

    try {
      let totalBytes = 0;
      const limiter = new Transform({
        transform(chunk, _enc, cb) {
          totalBytes += chunk.length;
          if (totalBytes > MAX_TGZ_BYTES) {
            cb(new Error('安装包体积超出上限'));
            return;
          }
          cb(null, chunk);
        }
      });
      const sourceStream = typeof downloaded.res.body?.getReader === 'function'
        ? Readable.fromWeb(downloaded.res.body)
        : downloaded.res.body;
      await pipeline(sourceStream, limiter, createWriteStream(tempFile));
    } catch (error) {
      try {
        if (existsSync(tempFile)) unlinkSync(tempFile);
      } catch {
        /* ignore cleanup error */
      }
      throw error;
    } finally {
      downloaded.release();
    }

    try {
      const verified = await inspectExtensionTgz(tempFile, expectedId);
      const finalName = `${expectedId}-${verified.version || candidate.tag}.tgz`.replace(/[^A-Za-z0-9._-]/g, '-');
      const finalPath = join(targetDir, finalName);
      renameSync(tempFile, finalPath);
      return { localTgzPath: finalPath, version: verified.version };
    } catch (error) {
      try {
        if (existsSync(tempFile)) unlinkSync(tempFile);
      } catch {
        /* ignore cleanup error */
      }
      throw error;
    }
  }
  return null;
}

async function sha256File(filePath) {
  const hash = createHash('sha256');
  await pipeline(createReadStream(filePath), hash);
  return hash.digest('hex').toLowerCase();
}

/**
 * Download and verify a manifest-pinned `.tgz` release asset against its audited SHA-256
 * (and version when provided). Never falls back to unpinned tags or `github:` sources.
 */
export async function downloadPinnedReleaseTgz({
  tgzUrl,
  expectedSha256,
  expectedId,
  expectedVersion = null,
  targetDir,
  fetch = globalThis.fetch
}) {
  const url = safeAllowedHttps(tgzUrl);
  if (!url) throw new Error('已审核安装包下载地址不受信任');
  if (typeof expectedSha256 !== 'string' || !SHA256_RE.test(expectedSha256.trim())) {
    throw new Error('已审核安装包哈希格式无效');
  }
  const normalizedSha = expectedSha256.trim().toLowerCase();

  let ownedTempDir = null;
  const resolvedDir = targetDir || (ownedTempDir = mkdtempSync(join(tmpdir(), 'campus-pinned-ext-')));
  mkdirSync(resolvedDir, { recursive: true });
  const tempFile = join(resolvedDir, `.${expectedId}-${randomUUID()}.tmp.tgz`);

  const downloaded = await fetchAllowedWithRedirects(fetch, url, DOWNLOAD_TIMEOUT_MS);
  try {
    let totalBytes = 0;
    const limiter = new Transform({
      transform(chunk, _enc, cb) {
        totalBytes += chunk.length;
        if (totalBytes > MAX_TGZ_BYTES) {
          cb(new Error('安装包体积超出上限'));
          return;
        }
        cb(null, chunk);
      }
    });
    const sourceStream = typeof downloaded.res.body?.getReader === 'function'
      ? Readable.fromWeb(downloaded.res.body)
      : downloaded.res.body;
    await pipeline(sourceStream, limiter, createWriteStream(tempFile));
  } catch (error) {
    try {
      if (existsSync(tempFile)) unlinkSync(tempFile);
    } catch {
      /* ignore cleanup error */
    }
    throw error;
  } finally {
    downloaded.release();
  }

  try {
    const actualSha = await sha256File(tempFile);
    if (actualSha !== normalizedSha) {
      throw Object.assign(
        new Error('安全校验失败：安装包 SHA-256 与插件市场已审核记录不符，上游包可能已被篡改，已中止安装。'),
        { tamperDetected: true }
      );
    }
    const verified = await inspectExtensionTgz(tempFile, expectedId);
    if (expectedVersion && verified.version !== expectedVersion) {
      throw Object.assign(
        new Error(`安全校验失败：安装包版本（${verified.version || '未知'}）与已审核版本（${expectedVersion}）不符，已中止安装。`),
        { tamperDetected: true }
      );
    }
    const finalName = `${expectedId}-${verified.version || 'pinned'}.tgz`.replace(/[^A-Za-z0-9._-]/g, '-');
    const finalPath = join(resolvedDir, finalName);
    renameSync(tempFile, finalPath);
    return {
      localTgzPath: finalPath,
      version: verified.version,
      cleanup: ownedTempDir ? () => rmSync(ownedTempDir, { recursive: true, force: true }) : null
    };
  } catch (error) {
    try {
      if (existsSync(tempFile)) unlinkSync(tempFile);
    } catch {
      /* ignore cleanup error */
    }
    if (ownedTempDir) rmSync(ownedTempDir, { recursive: true, force: true });
    throw error;
  }
}

function formatInstallDiagnostic(rawText) {
  const cleaned = clean(rawText);
  if (/ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED|allowBuilds/i.test(cleaned)) {
    return '该插件未提供预构建 Release 安装包（.tgz），且从 Git 源码安装需要运行构建脚本，被 pnpm 安全策略（allowBuilds）拦截。请点击下方「复制安装地址」到 DSH 侧栏「插件 → 添加插件」中授权构建脚本后安装，或等待作者发布 Release .tgz 包。';
  }
  return cleaned || '未知错误';
}

function diagnosticOf(result) {
  return formatInstallDiagnostic(result?.error?.diagnostic ?? result?.error?.code ?? result?.packageResult?.output ?? '未知错误');
}

function indexMarketCatalog(marketData) {
  const byId = new Map();
  const repoSet = new Set();
  for (const list of [marketData?.verified ?? [], marketData?.community ?? [], marketData?.discovered ?? []]) {
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      if (typeof item.id === 'string' && !byId.has(item.id)) byId.set(item.id, item);
      if (typeof item.repo === 'string' && REPO_RE.test(item.repo)) repoSet.add(item.repo.toLowerCase());
    }
  }
  return { byId, repoSet };
}

function isCampusBundle(bundle, { connectedIds, catalogById, catalogRepoSet }) {
  const name = bundle?.name;
  if (!isManageableId(name)) return false;
  if (connectedIds.has(name) || catalogById.has(name)) return true;
  if (typeof bundle?.source === 'string') {
    const lowerSource = bundle.source.toLowerCase();
    for (const slug of catalogRepoSet) {
      if (lowerSource.includes(slug)) return true;
    }
  }
  return false;
}

/**
 * Manage sibling campus extension bundles through DSH's `pluginManager` service while
 * degrading gracefully when the host does not expose plugin management APIs.
 */
export function createPluginInstaller({
  ctx = null,
  dir = null,
  pluginMarket,
  pluginState = null,
  listConnectedPlugins = () => [],
  fetch = globalThis.fetch,
  enabled = true,
  manager
} = {}) {
  let inFlight = null;
  let pendingRestart = false;

  const getManager = () => (enabled ? managerOf(ctx, manager) : null);

  function detectToggleCapability(mgr) {
    if (!mgr) return 'soft';
    if (typeof mgr.setBundleEnabled === 'function') return 'setBundleEnabled';
    if (typeof mgr.enableBundle === 'function' && typeof mgr.disableBundle === 'function') return 'enableDisable';
    return 'soft';
  }

  async function listBundlesSafe(mgr) {
    if (!mgr) return [];
    try {
      const bundles = await mgr.listBundles();
      return Array.isArray(bundles) ? bundles : [];
    } catch {
      return [];
    }
  }

  async function enrichMarket(marketData) {
    const mgr = getManager();
    const canManage = Boolean(mgr);
    const manageDisabledReason = !enabled
      ? '当前集成模式已禁用插件安装管理'
      : mgr
        ? null
        : '当前宿主未开放插件管理器接口';

    const connected = listConnectedPlugins();
    const connectedIds = new Set(connected.map(item => item?.id).filter(Boolean));
    const { byId: catalogById, repoSet: catalogRepoSet } = indexMarketCatalog(marketData);
    const blockedById = new Map(
      (Array.isArray(marketData?.blocked) ? marketData.blocked : [])
        .filter(item => item?.id)
        .map(item => [item.id, item])
    );

    const stateSnapshot = pluginState?.snapshot() ?? { disabledBuiltins: [], disabledExternals: [] };
    const toggleCap = detectToggleCapability(mgr);
    const toggleMode = toggleCap === 'soft' ? 'soft' : 'host';
    const builtin = (Array.isArray(marketData?.builtin) ? marketData.builtin : []).map(item => ({
      ...item,
      enabled: pluginState ? pluginState.isBuiltinEnabled(item.id) : true
    }));

    const bundles = mgr ? await listBundlesSafe(mgr) : [];
    const installed = bundles
      .filter(bundle => isCampusBundle(bundle, { connectedIds, catalogById, catalogRepoSet }) || blockedById.has(bundle?.name))
      .map(bundle => {
        const hostEnabled = bundle.enabled !== false;
        const softEnabled = pluginState ? pluginState.isExternalEnabled(bundle.name) : true;
        return {
          id: bundle.name,
          version: typeof bundle.version === 'string' && bundle.version ? bundle.version : null,
          source: typeof bundle.source === 'string' && bundle.source ? bundle.source : null,
          enabled: hostEnabled && softEnabled,
          hostEnabled,
          softEnabled,
          toggleMode,
          removable: bundle.removable !== false,
          connected: connectedIds.has(bundle.name),
          blockedReason: blockedById.get(bundle.name)?.reason ?? null
        };
      });

    return {
      ...marketData,
      builtin,
      canManage,
      manageDisabledReason,
      toggleMode,
      pluginState: stateSnapshot,
      installed,
      inFlight: inFlight ? { ...inFlight } : null,
      pendingRestart
    };
  }

  async function install(data = {}) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new CampusInputError('安装参数无效');
    }
    if (data.confirmed !== true) {
      throw new CampusInputError('安装插件前需要明确确认');
    }
    if (!isManageableId(data.id)) {
      throw new CampusInputError('插件标识无效或属于受保护组件');
    }
    const mgr = getManager();
    if (!mgr) {
      throw new CampusInputError('当前宿主不支持一键安装插件，请复制仓库地址到宿主插件页安装');
    }
    if (inFlight) {
      throw new CampusInputError(`正在执行插件操作（${inFlight.id}），请稍候`);
    }

    const marketData = await pluginMarket.load({ force: false });
    const blockedEntry = (Array.isArray(marketData?.blocked) ? marketData.blocked : [])
      .find(item => item?.id === data.id);
    if (blockedEntry) {
      throw new CampusInputError(`该插件已被插件市场下架禁用：${blockedEntry.reason}`);
    }
    const { byId } = indexMarketCatalog(marketData);
    const entry = byId.get(data.id);
    if (!entry) {
      throw new CampusInputError('仅支持安装插件市场或 GitHub 发现列表中的校园插件');
    }
    if (typeof data.repo === 'string' && data.repo.trim() && entry.repo
      && data.repo.trim().toLowerCase() !== entry.repo.toLowerCase()) {
      throw new CampusInputError('目标插件仓库与市场目录不匹配');
    }

    const existing = await listBundlesSafe(mgr);
    if (existing.some(b => b?.name === entry.id)) {
      return {
        ok: true,
        state: 'already_installed',
        id: entry.id,
        restartRequired: false,
        message: `「${entry.name}」已安装`
      };
    }

    if ((!entry.tgzUrl || !entry.sha256) && (!entry.repo || !REPO_RE.test(entry.repo))) {
      throw new CampusInputError('该插件缺少可安装的 GitHub 仓库地址');
    }

    inFlight = { op: 'install', id: entry.id };
    let pinnedCleanup = null;
    try {
      let spec = entry.repo ? `github:${entry.repo}` : null;
      let options = { enabled: true };

      if (entry.tgzUrl && entry.sha256) {
        const pinned = await downloadPinnedReleaseTgz({
          tgzUrl: entry.tgzUrl,
          expectedSha256: entry.sha256,
          expectedId: entry.id,
          expectedVersion: entry.version ?? null,
          targetDir: dir ? join(dir, 'ext-packages') : null,
          fetch
        });
        pinnedCleanup = pinned.cleanup;
        spec = pinned.localTgzPath;
        if (pinned.version) {
          options = { enabled: true, expected: { name: entry.id, version: pinned.version } };
        }
      } else if (dir && entry.repo) {
        const downloaded = await downloadVerifiedReleaseTgz({
          repo: entry.repo,
          expectedId: entry.id,
          targetDir: join(dir, 'ext-packages'),
          fetch
        });
        if (downloaded?.localTgzPath) {
          spec = downloaded.localTgzPath;
          if (downloaded.version) {
            options = { enabled: true, expected: { name: entry.id, version: downloaded.version } };
          }
        }
      }

      let result;
      try {
        result = await mgr.installBundle(spec, options);
      } catch (error) {
        return {
          ok: false,
          state: 'failed',
          id: entry.id,
          restartRequired: false,
          fallbackCopyUrl: entry.installUrl || entry.repoUrl,
          message: `安装「${entry.name}」失败：${clean(error?.message || '未知错误')}`
        };
      }

      if (result?.application === 'applied') {
        return {
          ok: true,
          state: 'installed_hot',
          id: entry.id,
          restartRequired: false,
          message: `已安装并启用「${entry.name}」`
        };
      }
      if (result?.application === 'restart-required') {
        pendingRestart = true;
        return {
          ok: true,
          state: 'restart_required',
          id: entry.id,
          restartRequired: true,
          message: `已安装「${entry.name}」，请重启 DSH 生效`
        };
      }
      return {
        ok: false,
        state: 'failed',
        id: entry.id,
        restartRequired: false,
        fallbackCopyUrl: entry.installUrl || entry.repoUrl,
        message: `安装「${entry.name}」失败：${diagnosticOf(result)}`
      };
    } catch (error) {
      return {
        ok: false,
        state: 'failed',
        id: entry.id,
        restartRequired: false,
        fallbackCopyUrl: error?.tamperDetected ? null : (entry.installUrl || entry.repoUrl),
        message: error?.tamperDetected ? clean(error.message) : `安装「${entry.name}」失败：${clean(error?.message || '未知错误')}`
      };
    } finally {
      pinnedCleanup?.();
      inFlight = null;
    }
  }

  async function remove(data = {}) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new CampusInputError('卸载参数无效');
    }
    if (data.confirmed !== true) {
      throw new CampusInputError('卸载插件前需要明确确认');
    }
    if (!isManageableId(data.id)) {
      throw new CampusInputError('不能卸载主工作台或受保护的系统组件');
    }
    const mgr = getManager();
    if (!mgr) {
      throw new CampusInputError('当前宿主不支持一键卸载插件，请在宿主插件页手动卸载');
    }
    if (inFlight) {
      throw new CampusInputError(`正在执行插件操作（${inFlight.id}），请稍候`);
    }

    const marketData = await pluginMarket.load({ force: false });
    const connected = listConnectedPlugins();
    const connectedIds = new Set(connected.map(item => item?.id).filter(Boolean));
    const { byId, repoSet } = indexMarketCatalog(marketData);
    const blockedIds = new Set(
      (Array.isArray(marketData?.blocked) ? marketData.blocked : [])
        .map(item => item?.id)
        .filter(Boolean)
    );

    const bundles = await listBundlesSafe(mgr);
    const bundle = bundles.find(item => item?.name === data.id);
    if (!blockedIds.has(data.id)
      && !isCampusBundle(bundle ?? { name: data.id }, { connectedIds, catalogById: byId, catalogRepoSet: repoSet })) {
      throw new CampusInputError('仅允许卸载校园扩展插件，其他 DSH 插件请在宿主侧栏管理');
    }
    if (!bundle) {
      return {
        ok: true,
        state: 'not_installed',
        id: data.id,
        restartRequired: false,
        message: '该插件当前未安装'
      };
    }
    if (bundle.removable === false) {
      throw new CampusInputError('宿主标记该插件不可移除');
    }

    const displayName = byId.get(data.id)?.name
      || connected.find(item => item?.id === data.id)?.name
      || data.id;

    inFlight = { op: 'remove', id: data.id };
    try {
      let result;
      try {
        result = await mgr.removeBundle(data.id);
      } catch (error) {
        return {
          ok: false,
          state: 'failed',
          id: data.id,
          restartRequired: false,
          message: `卸载「${displayName}」失败：${clean(error?.message || '未知错误')}`
        };
      }

      if (result?.application === 'applied') {
        pluginState?.clearExternal(data.id);
        return {
          ok: true,
          state: 'removed_hot',
          id: data.id,
          restartRequired: false,
          message: `已卸载「${displayName}」`
        };
      }
      if (result?.application === 'restart-required') {
        pluginState?.clearExternal(data.id);
        pendingRestart = true;
        return {
          ok: true,
          state: 'restart_required',
          id: data.id,
          restartRequired: true,
          message: `已卸载「${displayName}」，请重启 DSH 生效`
        };
      }
      return {
        ok: false,
        state: 'failed',
        id: data.id,
        restartRequired: false,
        message: `卸载「${displayName}」失败：${diagnosticOf(result)}`
      };
    } finally {
      inFlight = null;
    }
  }

  async function toggle(data = {}) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new CampusInputError('开关参数无效');
    }
    const kind = data.kind;
    const id = typeof data.id === 'string' ? data.id.trim() : '';
    const nextEnabled = data.enabled;
    if ((kind !== 'builtin' && kind !== 'external') || !id || typeof nextEnabled !== 'boolean') {
      throw new CampusInputError('开关参数无效');
    }
    if (!pluginState) {
      throw new CampusInputError('当前模式未启用插件开关持久化');
    }

    if (kind === 'builtin') {
      const meta = getBuiltinPlugin(id);
      if (!meta) throw new CampusInputError('未知的内置模块');
      const snapshot = pluginState.setBuiltinEnabled(id, nextEnabled);
      return {
        ok: true,
        kind: 'builtin',
        id,
        enabled: nextEnabled,
        mode: 'builtin',
        restartRequired: false,
        pluginState: snapshot,
        message: nextEnabled ? `已开启内置模块「${meta.name}」` : `已关闭内置模块「${meta.name}」`
      };
    }

    if (!isManageableId(id)) {
      throw new CampusInputError('不能停用主工作台或受保护的系统组件');
    }

    const connected = listConnectedPlugins();
    const displayName = connected.find(item => item?.id === id)?.name || id;
    const mgr = getManager();
    const cap = detectToggleCapability(mgr);

    if (cap === 'setBundleEnabled' || cap === 'enableDisable') {
      let result;
      try {
        result = cap === 'setBundleEnabled'
          ? await mgr.setBundleEnabled(id, nextEnabled)
          : await (nextEnabled ? mgr.enableBundle(id) : mgr.disableBundle(id));
      } catch (error) {
        return {
          ok: false,
          kind: 'external',
          id,
          enabled: !nextEnabled,
          mode: 'host',
          restartRequired: false,
          pluginState: pluginState.snapshot(),
          message: `${nextEnabled ? '开启' : '停用'}「${displayName}」失败：${clean(error?.message || '未知错误')}`
        };
      }
      const application = result?.application;
      if (application === 'restart-required') {
        pendingRestart = true;
        const snapshot = pluginState.setExternalEnabled(id, nextEnabled);
        return {
          ok: true,
          kind: 'external',
          id,
          enabled: nextEnabled,
          mode: 'host',
          restartRequired: true,
          pluginState: snapshot,
          message: `${nextEnabled ? '已启用' : '已停用'}「${displayName}」，请重启 DSH 生效`
        };
      }
      if ((!application && result?.ok !== false && !result?.error) || application === 'applied') {
        const snapshot = pluginState.setExternalEnabled(id, nextEnabled);
        return {
          ok: true,
          kind: 'external',
          id,
          enabled: nextEnabled,
          mode: 'host',
          restartRequired: false,
          pluginState: snapshot,
          message: `${nextEnabled ? '已启用' : '已停用'}「${displayName}」`
        };
      }
      return {
        ok: false,
        kind: 'external',
        id,
        enabled: !nextEnabled,
        mode: 'host',
        restartRequired: false,
        pluginState: pluginState.snapshot(),
        message: `${nextEnabled ? '开启' : '停用'}「${displayName}」失败：${diagnosticOf(result)}`
      };
    }

    const snapshot = pluginState.setExternalEnabled(id, nextEnabled);
    return {
      ok: true,
      kind: 'external',
      id,
      enabled: nextEnabled,
      mode: 'soft',
      restartRequired: false,
      pluginState: snapshot,
      message: nextEnabled
        ? `已开启扩展「${displayName}」的工作台接入`
        : `已关闭扩展「${displayName}」的工作台接入（若含独立 AI 工具，可在 DSH 侧栏插件页同步停用）`
    };
  }

  return { enrichMarket, install, remove, toggle };
}
