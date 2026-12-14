import { readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';

function unlink(file) {
  try { unlinkSync(file); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

// One owner per file. Writes and invalidation are synchronous so no old-account
// rename can race an unlink. Network readers carry the generation they started in.
export function createSnapshotCache(file, { now = Date.now, limit = 64, retryMs = 60_000 } = {}) {
  const temporary = file && `${file}.tmp`;
  const entries = new Map();
  const pending = new Map();
  const failures = new Map();
  let generation = 0;
  if (file) {
    try { unlink(temporary); } catch { /* retry on write or explicit clear */ }
    try {
      const stored = JSON.parse(readFileSync(file, 'utf8'));
      if (stored.version === 1 && Array.isArray(stored.entries)) {
        for (const [key, entry] of stored.entries.slice(-limit)) {
          if (typeof key === 'string' && Number.isFinite(entry?.at) && entry.value != null) entries.set(key, entry);
        }
      }
    } catch { /* missing or unreadable cache: refill from the source */ }
  }

  function persist() {
    if (!file) return;
    try {
      writeFileSync(temporary, JSON.stringify({ version: 1, entries: [...entries] }), { flag: 'wx', mode: 0o600 });
      renameSync(temporary, file);
    } catch {
      try { unlink(temporary); } catch { /* explicit clear will retry */ }
    }
  }

  function setBounded(map, key, value) {
    map.delete(key);
    if (map.size >= limit) map.delete(map.keys().next().value);
    map.set(key, value);
  }

  function refresh(key, load, { maxAge = 0, force = false, accept = () => true, backoff = () => true, retainError = false } = {}) {
    const running = pending.get(key);
    if (running) return running;
    const cached = entries.get(key);
    const time = now();
    const failed = failures.get(key);
    if (!force && (time - (cached?.at ?? -Infinity) < maxAge || (failed && time - failed.at < retryMs))) {
      if (cached) return Promise.resolve(cached.value);
      // Only opted-in readers keep a sanitized, typed failure, never on disk.
      if (failed.error) return Promise.reject(failed.error);
      return Promise.resolve(undefined);
    }
    const epoch = generation;
    const task = Promise.resolve().then(() => epoch === generation ? load() : undefined).then(value => {
      if (epoch !== generation) return undefined;
      if (accept(value)) {
        setBounded(entries, key, { at: now(), value });
        failures.delete(key);
        persist();
      } else if (backoff(value)) {
        setBounded(failures, key, { at: now() });
      }
      return value;
    }, error => {
      if (epoch !== generation) return undefined;
      if (backoff(error)) setBounded(failures, key, { at: now(), error: retainError ? error : null });
      throw error;
    }).finally(() => {
      if (pending.get(key) === task) pending.delete(key);
    });
    pending.set(key, task);
    return task;
  }

  function cancelPending() {
    generation++;
    pending.clear();
  }
  function clearFailures() {
    failures.clear();
  }
  function clear() {
    cancelPending();
    entries.clear();
    failures.clear();
    if (!file) return;
    try { unlink(file); }
    finally { unlink(temporary); }
  }

  return { get: key => entries.get(key), syncing: key => pending.has(key), refresh, clear, clearFailures, cancelPending,
    due(key, maxAge) {
      const time = now();
      return !pending.has(key) && time - (entries.get(key)?.at ?? -Infinity) >= maxAge
        && time - (failures.get(key)?.at ?? -Infinity) >= retryMs;
    }
  };
}
