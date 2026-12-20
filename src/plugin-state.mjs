import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isBuiltinPluginId } from './builtin-plugins.mjs';
import { CampusInputError } from './faults.mjs';

const STATE_FILE = 'plugin-state.json';
const LEGACY_BUILTIN_SPLIT = Object.freeze({
  'materials-reviews': Object.freeze(['materials', 'reviews'])
});
const SAFE_EXTERNAL_ID_RE = /^[a-z0-9][a-z0-9-]{1,47}$/;
const PROTECTED_EXTERNAL_IDS = new Set([
  'dsh-ustc-campus',
  'plugins',
  'services',
  'core',
  'builtin',
  'system',
  'campus',
  'ustc-campus'
]);

function isValidExternalId(id) {
  return typeof id === 'string'
    && SAFE_EXTERNAL_ID_RE.test(id)
    && !isBuiltinPluginId(id)
    && !PROTECTED_EXTERNAL_IDS.has(id)
    && !id.startsWith('@deepseek-ai/');
}

function sortedArray(set) {
  return Array.from(set).sort();
}

/**
 * Persistent atomic state store for built-in and external plugin enable/disable switches.
 */
export function createPluginState({ dir = null, fsOps = null } = {}) {
  const filePath = dir ? join(dir, STATE_FILE) : null;
  const disabledBuiltins = new Set();
  const disabledExternals = new Set();
  const listeners = new Set();
  const exists = fsOps?.existsSync ?? existsSync;
  const makeDir = fsOps?.mkdirSync ?? mkdirSync;
  const readText = fsOps?.readFileSync ?? readFileSync;
  const writeText = fsOps?.writeFileSync ?? writeFileSync;
  const rename = fsOps?.renameSync ?? renameSync;
  const unlink = fsOps?.unlinkSync ?? unlinkSync;

  function load() {
    if (!filePath || !exists(filePath)) return;
    let expandedLegacy = false;
    try {
      const parsed = JSON.parse(readText(filePath, 'utf8'));
      if (!parsed || typeof parsed !== 'object') return;
      if (Array.isArray(parsed.disabledBuiltins)) {
        for (const id of parsed.disabledBuiltins) {
          if (typeof id !== 'string') continue;
          if (id === 'campus-guides') {
            disabledExternals.add('dsh-ustc-campus-guides');
            expandedLegacy = true;
            continue;
          }
          if (Object.hasOwn(LEGACY_BUILTIN_SPLIT, id)) {
            expandedLegacy = true;
            for (const expanded of LEGACY_BUILTIN_SPLIT[id]) {
              if (isBuiltinPluginId(expanded)) disabledBuiltins.add(expanded);
            }
            continue;
          }
          if (isBuiltinPluginId(id)) disabledBuiltins.add(id);
        }
      }
      if (Array.isArray(parsed.disabledExternals)) {
        for (const id of parsed.disabledExternals) {
          if (isValidExternalId(id)) disabledExternals.add(id);
        }
      }
    } catch {
      /* corrupt state degrades safely to all enabled */
      return;
    }
    if (!expandedLegacy) return;
    try {
      persist();
    } catch (error) {
      // Keep the original file and the migrated in-memory flags; the next
      // open retries the same idempotent write after the storage issue clears.
      console.error(`内置模块开关状态迁移写盘失败：${error?.message ?? '未知错误'}`);
    }
  }

  function persist() {
    if (!filePath) return;
    makeDir(dir, { recursive: true });
    const tmp = join(dir, `.${STATE_FILE}.${process.pid}.${randomUUID()}.tmp`);
    const payload = JSON.stringify({
      version: 1,
      disabledBuiltins: sortedArray(disabledBuiltins),
      disabledExternals: sortedArray(disabledExternals)
    });
    try {
      writeText(tmp, payload, 'utf8');
      rename(tmp, filePath);
    } catch (error) {
      try {
        unlink(tmp);
      } catch {
        /* the original file and primary write failure are kept */
      }
      throw error;
    }
  }

  function snapshot() {
    return {
      disabledBuiltins: sortedArray(disabledBuiltins),
      disabledExternals: sortedArray(disabledExternals)
    };
  }

  function notify() {
    const snap = snapshot();
    for (const listener of [...listeners]) {
      try {
        listener(snap);
      } catch {
        /* isolate listener failures */
      }
    }
    return snap;
  }

  load();

  return {
    snapshot,
    isBuiltinEnabled(id) {
      return typeof id === 'string' ? !disabledBuiltins.has(id) : true;
    },
    isExternalEnabled(id) {
      return typeof id === 'string' ? !disabledExternals.has(id) : true;
    },
    isEnabled(id) {
      if (typeof id !== 'string') return true;
      return isBuiltinPluginId(id) ? !disabledBuiltins.has(id) : !disabledExternals.has(id);
    },
    setBuiltinEnabled(id, enabled) {
      if (!isBuiltinPluginId(id)) {
        throw new CampusInputError('未知的内置模块');
      }
      if (typeof enabled !== 'boolean') {
        throw new CampusInputError('请指定开启或关闭状态');
      }
      const changed = enabled ? disabledBuiltins.delete(id) : (!disabledBuiltins.has(id) && Boolean(disabledBuiltins.add(id)));
      if (changed) persist();
      return changed ? notify() : snapshot();
    },
    setExternalEnabled(id, enabled) {
      if (!isValidExternalId(id)) {
        throw new CampusInputError('不能停用主工作台或受保护的系统组件');
      }
      if (typeof enabled !== 'boolean') {
        throw new CampusInputError('请指定开启或关闭状态');
      }
      const changed = enabled ? disabledExternals.delete(id) : (!disabledExternals.has(id) && Boolean(disabledExternals.add(id)));
      if (changed) persist();
      return changed ? notify() : snapshot();
    },
    clearExternal(id) {
      if (typeof id !== 'string') return snapshot();
      if (disabledExternals.delete(id)) {
        persist();
        return notify();
      }
      return snapshot();
    },
    onChange(listener) {
      if (typeof listener !== 'function') return () => {};
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    }
  };
}
