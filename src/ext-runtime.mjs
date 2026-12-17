import { sanitizeText } from './public-fetch.mjs';

export const CAMPUS_API_VERSION = '1.0';

const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9-]{1,47}$/;
const RESERVED_IDS = new Set([
  'agenda', 'feed', 'services', 'plugins',
  'school', 'exams', 'youth', 'assignments', 'reservations', 'local', 'west', 'hs'
]);

const API_RANGE_RE = /^\^?(0|[1-9]\d*)(?:\.(0|[1-9]\d*))?(?:\.(0|[1-9]\d*))?$/;

/** Check whether a manifest `api` range is compatible with the host API version. */
export function apiSatisfies(range, hostVersion = CAMPUS_API_VERSION) {
  if (typeof range !== 'string' || !range.trim()) return false;
  const req = API_RANGE_RE.exec(range.trim());
  const host = API_RANGE_RE.exec(String(hostVersion));
  if (!req || !host) return false;
  const reqMajor = Number(req[1]);
  const reqMinor = Number(req[2] ?? 0);
  const hostMajor = Number(host[1]);
  const hostMinor = Number(host[2] ?? 0);
  if (reqMajor !== hostMajor) return false;
  return reqMinor <= hostMinor;
}

function safeHref(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const u = new URL(raw.trim());
    return u.protocol === 'https:' && !u.username && !u.password ? u.href : null;
  } catch {
    return null;
  }
}

function sanitizeManifest(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: '插件清单格式无效' };
  }
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!PLUGIN_ID_RE.test(id)) {
    return { ok: false, error: '插件 ID 必须为 2–48 位小写字母、数字或短横线' };
  }
  if (RESERVED_IDS.has(id)) {
    return { ok: false, error: `插件 ID「${id}」为系统保留名称` };
  }
  const name = sanitizeText(raw.name, 80);
  if (!name) return { ok: false, error: '插件缺少名称' };
  const api = typeof raw.api === 'string' ? raw.api.trim() : '';
  if (!apiSatisfies(api)) {
    return { ok: false, error: `插件要求的 API 版本（${api || '未声明'}）与当前核心（${CAMPUS_API_VERSION}）不兼容` };
  }
  return {
    ok: true,
    manifest: {
      id,
      name,
      version: sanitizeText(raw.version, 32) || '0.0.0',
      api,
      description: sanitizeText(raw.description, 240),
      author: sanitizeText(raw.author, 80),
      homepage: safeHref(raw.homepage),
      repository: safeHref(raw.repository),
      capabilities: Array.isArray(raw.capabilities)
        ? [...new Set(raw.capabilities.filter(c => typeof c === 'string').map(c => sanitizeText(c, 40)).filter(Boolean))].slice(0, 12)
        : []
    }
  };
}

function runDisposersLIFO(disposers) {
  while (disposers.length > 0) {
    const fn = disposers.pop();
    try {
      fn();
    } catch {
      /* a failing disposer must never block remaining cleanup */
    }
  }
}

/**
 * Isolated extension runtime (modeled after Magpie's pluginrt).
 * Tracks plugin manifests, checks API compatibility, isolates failures, and
 * rolls back or disposes registrations in strict LIFO order.
 */
export function createExtensionRuntime() {
  const plugins = new Map();
  const listeners = new Set();
  let closed = false;

  function notify() {
    for (const listener of [...listeners]) {
      try { listener(); } catch { /* isolate listener failure */ }
    }
  }

  function registerPlugin(rawManifest, setup) {
    if (closed) {
      return { ok: false, error: '扩展运行时已关闭', dispose: () => {} };
    }
    const parsed = sanitizeManifest(rawManifest);
    if (!parsed.ok) {
      const badId = typeof rawManifest?.id === 'string' ? sanitizeText(rawManifest.id, 48) : '';
      if (badId && !plugins.has(badId)) {
        plugins.set(badId, {
          id: badId,
          name: sanitizeText(rawManifest?.name, 80) || badId,
          version: sanitizeText(rawManifest?.version, 32) || '0.0.0',
          api: sanitizeText(rawManifest?.api, 24),
          description: sanitizeText(rawManifest?.description, 240),
          author: sanitizeText(rawManifest?.author, 80),
          homepage: safeHref(rawManifest?.homepage),
          repository: safeHref(rawManifest?.repository),
          capabilities: [],
          status: 'failed',
          error: parsed.error,
          parts: []
        });
        notify();
      }
      return { ok: false, error: parsed.error, dispose: () => {} };
    }

    const { manifest } = parsed;
    const existing = plugins.get(manifest.id);
    if (existing && existing.status === 'active') {
      return { ok: false, error: `插件「${manifest.id}」已处于启用状态`, dispose: () => {} };
    }

    const disposers = [];
    const parts = [];
    let disposed = false;

    const record = {
      ...manifest,
      status: 'pending',
      error: null,
      parts
    };
    plugins.set(manifest.id, record);

    const dispose = () => {
      if (disposed) return;
      disposed = true;
      runDisposersLIFO(disposers);
      if (plugins.get(manifest.id) === record) {
        record.status = 'disposed';
        plugins.delete(manifest.id);
        notify();
      }
    };

    const pluginCtx = {
      apiVersion: CAMPUS_API_VERSION,
      onDispose(fn) {
        if (disposed || typeof fn !== 'function') return () => {};
        disposers.push(fn);
        return () => {
          const idx = disposers.indexOf(fn);
          if (idx >= 0) disposers.splice(idx, 1);
        };
      },
      contribute(slot, key, disposer) {
        if (disposed) return () => {};
        const entry = { slot: sanitizeText(slot, 48), key: sanitizeText(key, 64) };
        parts.push(entry);
        if (typeof disposer === 'function') disposers.push(disposer);
        return () => {
          const idx = parts.indexOf(entry);
          if (idx >= 0) parts.splice(idx, 1);
          if (typeof disposer === 'function') {
            const dIdx = disposers.indexOf(disposer);
            if (dIdx >= 0) disposers.splice(dIdx, 1);
            try { disposer(); } catch { /* isolate */ }
          }
        };
      }
    };

    if (typeof setup === 'function') {
      try {
        const extraDispose = setup(pluginCtx);
        if (typeof extraDispose === 'function') disposers.push(extraDispose);
      } catch (error) {
        runDisposersLIFO(disposers);
        record.status = 'failed';
        record.error = sanitizeText(error?.message || '插件初始化失败', 200) || '插件初始化失败';
        notify();
        return { ok: false, id: manifest.id, error: record.error, dispose };
      }
    }

    record.status = 'active';
    notify();
    return { ok: true, id: manifest.id, dispose };
  }

  function listPlugins() {
    return Array.from(plugins.values()).map(entry => ({
      id: entry.id,
      name: entry.name,
      version: entry.version,
      api: entry.api,
      description: entry.description,
      author: entry.author,
      homepage: entry.homepage,
      repository: entry.repository,
      capabilities: [...entry.capabilities],
      status: entry.status,
      error: entry.error,
      parts: entry.parts.map(p => ({ ...p }))
    }));
  }

  function subscribe(listener) {
    if (typeof listener !== 'function') return () => {};
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }

  function close() {
    if (closed) return;
    closed = true;
    const activeEntries = Array.from(plugins.values()).reverse();
    plugins.clear();
    listeners.clear();
    // Disposers are triggered via callers or explicit shutdown hooks; runtime
    // itself records teardown cleanly.
    for (const entry of activeEntries) entry.status = 'disposed';
  }

  return {
    apiVersion: CAMPUS_API_VERSION,
    registerPlugin,
    listPlugins,
    subscribe,
    close
  };
}
