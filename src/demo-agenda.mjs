import { DAY } from './calendar.mjs';

export const DEMO_SOURCE = '示例课表与待办';
const MINUTE = 60_000;
const BEIJING_OFFSET = 8 * 60 * MINUTE;
const EXAMPLES = [
  [0, 'course', '数据结构（示例）', 9 * 60, 10 * 60 + 35, '东区教学楼 101'],
  [0, 'course', '算法导论（示例）', 9 * 60, 10 * 60 + 35, '东区教学楼 203'],
  [2, 'course', '大学物理（示例）', 14 * 60, 15 * 60 + 35, '西区教学楼 302'],
  [3, 'task', '提交实验报告（示例）', 17 * 60 + 30, 17 * 60 + 30],
  [4, 'exam', '数据结构测验（示例）', 14 * 60, 15 * 60, '东区教学楼 205'],
  [5, 'task', '整理本周课堂笔记（示例）', 16 * 60, 16 * 60],
];

// Generate by displayed Beijing week, not by import date. No school data or local task IDs enter the examples.
export function demoEntries(from, until) {
  const weekday = (new Date(from + BEIJING_OFFSET).getUTCDay() + 6) % 7;
  const entries = [];
  for (let monday = from - weekday * DAY; monday < until; monday += 7 * DAY) {
    for (const [day, kind, title, begin, finish, location] of EXAMPLES) {
      const midnight = monday + day * DAY;
      if (midnight < from || midnight >= until) continue;
      const date = new Date(midnight + BEIJING_OFFSET).toISOString().slice(0, 10);
      entries.push({ id: `demo:${date}:${begin}:${title}`, date, kind, title, source: DEMO_SOURCE,
        demo: true, start: midnight + begin * MINUTE, end: midnight + finish * MINUTE, ...(location && { location }) });
    }
  }
  return entries;
}
