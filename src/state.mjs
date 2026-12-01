import { mkdirSync, readFileSync, renameSync, writeFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DAY, shDate, localMidnight, parseCalendar, calendarEntries } from './calendar.mjs';
import { createFeed } from './feed.mjs';
import { createMaterials } from './materials.mjs';

export const MAX_ICS = 1024 * 1024;
const localKinds = new Set(['course', 'exam']);
export class CampusInputError extends Error {}
const demoText = () => readFileSync(new URL('../demo/demo.ics', import.meta.url), 'utf8');

export function openCampus(dir, { now = Date.now, fetch = globalThis.fetch } = {}) {
  const storageIssues = new Map();
  try { mkdirSync(dir, { recursive: true }); }
  catch { storageIssues.set('directory', '本地数据目录不可写'); }
  const read = key => {
    try { return JSON.parse(readFileSync(join(dir, `${key}.json`), 'utf8')); }
    catch (error) {
      if (error.code !== 'ENOENT') storageIssues.set(key, `无法读取本地${key === 'schedule' ? '课表' : key === 'saved' ? '收藏' : '缓存'}，原文件未修改`);
    }
  };
  const write = (key, value) => {
    if (storageIssues.has('directory') || storageIssues.has(key)) throw new Error('本地存储不可用');
    const file = join(dir, `${key}.json`);
    const temp = `${file}.${randomUUID()}.tmp`;
    writeFileSync(temp, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
    try { renameSync(temp, file); }
    catch (error) { try { unlinkSync(temp); } catch { /* retain primary error */ } throw error; }
  };
  const feed = createFeed({ read, write, now, fetch });
  const materials = createMaterials({ read, write, now, fetch });
  let schedule = read('schedule') ?? {};
  let saved = read('saved') ?? {};
  const range = (from, through) => {
    let start, last;
    try { start = localMidnight(from); last = localMidnight(through); }
    catch { throw new CampusInputError('日期须使用有效的 YYYY-MM-DD'); }
    if (last < start || last - start >= 31 * DAY) throw new CampusInputError('请选择 1–31 天的日期区间');
    return { start, end: last + DAY };
  };
  function agenda({ from, through, includeDemo = false }) {
    const { start, end } = range(from, through);
    const entries = [], imported = [], report = { warnings: [], truncated: false };
    for (const [id, item] of Object.entries(schedule)) {
      if (item.demo && !includeDemo) continue;
      if (!report.truncated) entries.push(...calendarEntries(item.calendar, { start, end, kind: item.kind, source: item.label, report }));
      imported.push({ id, label: item.label, kind: item.kind, demo: item.demo, importedAt: item.importedAt });
    }
    for (const item of Object.values(saved)) {
      if (item.start != null ? item.start < end && (item.end ?? item.start + 1) > start : item.date >= from && item.date <= through) entries.push(item);
    }
    entries.sort((a, b) => (a.start ?? localMidnight(a.date)) - (b.start ?? localMidnight(b.date)));
    return { from, through, timezone: 'Asia/Shanghai', imported, entries, truncated: report.truncated,
      warnings: [...new Set([...storageIssues.values(), ...report.warnings])].slice(0, 20) };
  }
  function importCalendar({ kind, source, text, demo = false }) {
    if (!localKinds.has(kind)) throw new CampusInputError('请选择课程或考试');
    if (demo) { source = `示例${kind === 'course' ? '课表' : '考试'}（测试数据）`; text = demoText(); }
    if (typeof source !== 'string' || !source.trim() || source.length > 160) throw new CampusInputError('来源名称须为 1–160 字');
    if (typeof text !== 'string' || Buffer.byteLength(text) > MAX_ICS) throw new CampusInputError('ICS 文件最大 1 MiB');
    const label = source.trim();
    let calendar;
    try { calendar = parseCalendar(text); }
    catch (error) { throw new CampusInputError(error.message); }
    const id = `${demo ? 'demo' : 'personal'}:${kind}:${label}`;
    if (!Object.hasOwn(schedule, id) && Object.keys(schedule).length >= 20) throw new CampusInputError('最多可保留 20 个导入来源，请先移除不再使用的来源');
    const next = { ...schedule, [id]: { label, kind, demo, calendar, importedAt: now() } };
    write('schedule', next);
    schedule = next;
    return { id, label, kind, demo, seriesCount: calendar.series.length, warnings: calendar.warnings ?? [] };
  }
  function forgetCalendar({ id }) {
    if (typeof id !== 'string' || !Object.hasOwn(schedule, id)) throw new CampusInputError('找不到该导入来源');
    const { [id]: removed, ...next } = schedule;
    write('schedule', next); schedule = next;
    return { label: removed.label };
  }
  function queryFeed(options = {}) {
    const nowMs = now();
    const from = shDate(nowMs), through = shDate(nowMs + 30 * DAY);
    const interests = Array.isArray(options.interests) ? options.interests.slice(0, 12).map(x => String(x).slice(0, 64)) : [];
    const result = feed.query({ source: options.source, keyword: options.keyword, sort: options.sort, interests,
      agenda: options.sort === 'recommended' ? agenda({ from, through }).entries : [] });
    return { ...result, items: result.items.map(item => ({ ...item, saved: Object.hasOwn(saved, item.id) })) };
  }
  function saveEvent({ id, action = 'save' }) {
    if (typeof id !== 'string' || !id || id.length > 200 || !['save', 'remove'].includes(action)) throw new CampusInputError('无效的活动 ID 或操作');
    if (action === 'remove') {
      if (!Object.hasOwn(saved, id)) return { status: 'not_saved', id };
      const { [id]: event, ...next } = saved;
      write('saved', next); saved = next;
      return { status: 'removed', event };
    }
    if (Object.hasOwn(saved, id)) return { status: 'already_saved', event: saved[id] };
    const item = feed.query().items.find(item => item.id === id);
    if (item?.source !== 'lug' || !item.date) throw new CampusInputError('找不到有明确日期的活动；请先查询资讯');
    localMidnight(item.date);
    const event = { id, kind: 'event', source: '科大 LUG', title: item.title, date: item.date,
      time: item.time ?? null, start: item.start ?? null, end: item.end ?? null, location: item.location ?? '', url: item.url ?? null };
    const next = { ...saved, [id]: event };
    write('saved', next); saved = next;
    return { status: 'saved', event, note: '仅保存到本地日程，未报名' };
  }
  return { agenda, importCalendar, forgetCalendar, queryFeed, saveEvent, refresh: options => feed.refresh(options),
    lookup: query => materials.lookup(query), close() { feed.close(); materials.close(); } };
}
