import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isBuiltinPluginId } from './builtin-plugins.mjs';
import { CampusInputError } from './faults.mjs';

const STATE_FILE = 'plugin-state.json';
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
export function createPluginState({ dir = null } = {}) {
  const filePath = dir ? join(dir, STATE_FILE) : null;
  const disabledBuiltins = new Set();
  const disabledExternals = new Set();
  const listeners = new Set();

  function load() {
    if (!filePath || !existsSync(filePath)) return;
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
      if (!parsed || typeof parsed !== 'object') return;
      if (Array.isArray(parsed.disabledBuiltins)) {
        for (const id of parsed.disabledBuiltins) {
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
    }
  }

  function persist() {
    if (!filePath) return;
    mkdirSync(dir, { recursive: true });
    const tmp = join(dir, `.${STATE_FILE}.${process.pid}.${randomUUID()}.tmp`);
    const payload = JSON.stringify({
      version: 1,
      disabledBuiltins: sortedArray(disabledBuiltins),
      disabledExternals: sortedArray(disabledExternals)
    });
    writeFileSync(tmp, payload, 'utf8');
    renameSync(tmp, filePath);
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
