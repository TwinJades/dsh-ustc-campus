import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

const VERSION = 1;
const ID_RE = /^bb_[A-Za-z0-9_]+:[A-Za-z0-9_]+$/;
const DUE_RE = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}):00\+08:00$/;
const URL_RE = /^https:\/\/(?:www\.)?bb\.ustc\.edu\.cn\//;
const TERM_RE = /^\d{4}(?:SP|SU|FA|WI)$/;
const MAX_TEXT = 300;

export class BbTodoError extends Error {
  constructor(message) {
    super(message);
    this.name = 'BbTodoError';
  }
}

const isObject = (value) => value != null && typeof value === 'object' && !Array.isArray(value);
const text = (value, max = MAX_TEXT) => typeof value === 'string'
  ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max)
  : '';

function recordOf(item, completedAt) {
  const id = typeof item?.id === 'string' ? item.id : '';
  if (!ID_RE.test(id)) throw new BbTodoError('Blackboard 作业 ID 无效');
  const dueAt = typeof item.dueAt === 'string' ? item.dueAt : '';
  const due = DUE_RE.exec(dueAt);
  if (!due) throw new BbTodoError('Blackboard 作业没有可用的北京时间截止时间');
  const url = typeof item.url === 'string' && URL_RE.test(item.url) ? item.url : null;
  const submittedAt = typeof item.submittedAt === 'string' ? text(item.submittedAt, 200) : '';
  return {
    id,
    title: text(item.title) || '未命名 Blackboard 作业',
    courseTitle: text(item.courseTitle),
    source: 'Blackboard',
    dueAt,
    date: due[1],
    time: due[2],
    ...(url ? { url } : {}),
    ...(TERM_RE.test(item.term ?? '') ? { term: item.term } : {}),
    ...(item.verified === true && { verified: true }),
    ...(submittedAt ? {
      submittedAt,
      ...(Number.isFinite(item.submittedAtMs) ? { submittedAtMs: item.submittedAtMs } : {})
    } : {}),
    completedAt
  };
}

function recordFromStored(value) {
  if (!isObject(value) || typeof value.id !== 'string' || !ID_RE.test(value.id)) return null;
  if (typeof value.dueAt !== 'string' || !DUE_RE.test(value.dueAt)) return null;
  if (!Number.isFinite(value.completedAt)) return null;
  const url = typeof value.url === 'string' && URL_RE.test(value.url) ? value.url : null;
  const submittedAt = typeof value.submittedAt === 'string' ? text(value.submittedAt, 200) : '';
  return {
    id: value.id,
    title: text(value.title) || '未命名 Blackboard 作业',
    courseTitle: text(value.courseTitle),
    source: 'Blackboard',
    dueAt: value.dueAt,
    date: value.dueAt.slice(0, 10),
    time: value.dueAt.slice(11, 16),
    ...(url ? { url } : {}),
    ...(TERM_RE.test(value.term ?? '') ? { term: value.term } : {}),
    ...(value.verified === true && { verified: true }),
    ...(submittedAt ? {
      submittedAt,
      ...(Number.isFinite(value.submittedAtMs) ? { submittedAtMs: value.submittedAtMs } : {})
    } : {}),
    completedAt: value.completedAt
  };
}

/**
 * Locally completed Blackboard assignment todos. The file is account-local:
 * callers delete it whenever the signed-in school account changes or logs out.
 * Nothing here talks to Blackboard; records only mirror the synced snapshot.
 */
export function createBbTodos(file, { now = Date.now } = {}) {
  let issue = null;
  const empty = () => ({ version: VERSION, items: {} });
  const load = () => {
    if (!file) return empty();
    let raw;
    try { raw = JSON.parse(readFileSync(file, 'utf8')); }
    catch (error) {
      if (error?.code === 'ENOENT') return empty();
      issue = '本地 Blackboard 待办记录无法读取，原文件未修改';
      return empty();
    }
    if (!isObject(raw) || raw.version !== VERSION || !isObject(raw.items)) {
      issue = '本地 Blackboard 待办记录格式无法读取，原文件未修改';
      return empty();
    }
    const items = {};
    for (const value of Object.values(raw.items)) {
      const record = recordFromStored(value);
      if (record) items[record.id] = record;
    }
    return { version: VERSION, items };
  };
  let store = load();

  const guard = () => {
    if (issue) throw new BbTodoError(issue);
  };
  const persist = (next) => {
    guard();
    if (file) {
      mkdirSync(dirname(file), { recursive: true });
      const temporary = `${file}.tmp`;
      try { unlinkSync(temporary); } catch { /* a stale temporary write can be replaced */ }
      writeFileSync(temporary, JSON.stringify(next), { flag: 'wx', mode: 0o600 });
      try { renameSync(temporary, file); }
      catch (error) {
        try { unlinkSync(temporary); } catch { /* retain the primary error */ }
        throw error;
      }
    }
    store = next;
  };

  function list() {
    return Object.values(store.items).map((item) => ({ ...item }));
  }

  function complete(item, { verified = false } = {}) {
    const previous = store.items[item?.id];
    if (previous?.verified && (!verified || (previous.term === item.term &&
      (!item.submittedAt || (previous.submittedAt === item.submittedAt && previous.submittedAtMs === item.submittedAtMs))))) {
      return { status: 'completed', item: { ...previous } };
    }
    const merged = { ...item, term: item.term ?? previous?.term, verified };
    if (!merged.submittedAt && previous?.submittedAt) merged.submittedAt = previous.submittedAt;
    if (!Number.isFinite(merged.submittedAtMs) && Number.isFinite(previous?.submittedAtMs)) {
      merged.submittedAtMs = previous.submittedAtMs;
    }
    const record = recordOf(merged, previous?.completedAt ?? now());
    persist({ ...store, items: { ...store.items, [record.id]: record } });
    return { status: 'completed', item: { ...record } };
  }

  function uncomplete(id) {
    if (typeof id !== 'string' || !ID_RE.test(id)) throw new BbTodoError('Blackboard 作业 ID 无效');
    if (!store.items[id]) return { status: 'not_completed', id };
    if (store.items[id].verified) throw new BbTodoError('该作业已确认在 Blackboard 提交，不能撤销提交记录');
    const { [id]: _removed, ...items } = store.items;
    persist({ ...store, items });
    return { status: 'uncompleted', id };
  }

  function clear() {
    store = empty();
    issue = null;
    if (!file) return;
    try { unlinkSync(file); }
    catch {
      try { writeFileSync(file, JSON.stringify(empty()), { mode: 0o600 }); } catch { /* no writable store */ }
    }
    try { unlinkSync(`${file}.tmp`); } catch { /* best effort */ }
  }

  return { list, complete, uncomplete, clear };
}
