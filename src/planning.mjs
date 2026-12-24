import { z } from 'zod';
import { DAY, localMidnight, shDate } from './calendar.mjs';
import { agendaDiagnostic } from './faults.mjs';

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const range = { from: date, through: date, refresh: z.boolean().optional() };
const page = { offset: z.number().int().min(0).max(100000).optional(), limit: z.number().int().min(1).max(50).optional() };
const keyword = z.string().trim().min(1).max(80);
export const queries = {
  campus_agenda: ['综合日程首选：课表、考试、已报名二课、预约、本地事项和作业截止（含已交状态，可用 includeSubmitted 筛选）。\n查今天、本周等综合安排时优先用此工具，不要分别查各来源。',
    { ...range, ...page, keyword:keyword.optional(), includeUnscheduled:z.boolean().optional(),
      includeSubmitted:z.boolean().optional() }]
};

const schemas = Object.fromEntries(Object.entries(queries).map(([name,[,fields]]) => [name,z.strictObject(fields)]));
const time = stamp => new Date(stamp + 8 * 3600000).toISOString().slice(11,16);
const matches = (text, query) => !query || text.toLowerCase().includes(query.toLowerCase());
function paginate(rows, { offset = 0, limit = 25 }) {
  const next = offset + limit;
  return { items:rows.slice(offset,next), total:rows.length, offset, truncated:next < rows.length, nextOffset:next < rows.length ? next : null };
}

function display(entry) {
  const { id, title, kind, source, location, date, start, end, allDay, endDate: rawEndDate,
    notes, description, courseId, contentId, courseCode,
    activityId, activitySource, sessionId, submittedAt } = entry;
  const timed = !allDay && Number.isFinite(start);
  const endDate = rawEndDate ?? (timed && end > start ? shDate(end) : undefined);
  return {
    ...(typeof id === 'string' && id && { id }),
    title,
    kind,
    source,
    date: date ?? null,
    location: location || undefined,
    ...(endDate && { endDate }),
    ...(timed && { startTime: time(start), ...(end > start && { endTime: time(end) }) }),
    ...(kind === 'task' && { status: timed && !(end > start) ? '截止' : '待完成' }),
    ...(typeof notes === 'string' && notes && { notes }),
    ...(typeof description === 'string' && description && { description }),
    ...(typeof courseId === 'string' && courseId && { courseId }),
    ...(typeof contentId === 'string' && contentId && { contentId }),
    ...(typeof courseCode === 'string' && courseCode && { courseCode }),
    ...(typeof activityId === 'string' && activityId && { activityId }),
    ...(typeof activitySource === 'string' && activitySource && { activitySource }),
    ...(typeof sessionId === 'string' && sessionId && { sessionId }),
    ...(typeof submittedAt === 'string' && submittedAt && { submittedAt })
  };
}
function assignment(row) {
  const { id, title, courseTitle, date, time, status, doneReason,
    notes, description, courseId, contentId, courseCode, submittedAt,
    attachmentCount, lateLabelPresent } = row;
  return {
    ...(typeof id === 'string' && id && { id }),
    title,
    courseTitle,
    date,
    startTime: time,
    kind: 'assignment',
    source: 'Blackboard',
    status: doneReason === 'submitted' || status === 'submitted' ? '校方已提交'
      : doneReason === 'local' ? '本地完成，未核实提交'
        : status === 'draft_present' ? '已有草稿' : status === 'not_submitted' ? '待提交' : '提交待核对',
    ...(typeof notes === 'string' && notes && { notes }),
    ...(typeof description === 'string' && description && { description }),
    ...(typeof courseId === 'string' && courseId && { courseId }),
    ...(typeof contentId === 'string' && contentId && { contentId }),
    ...(typeof courseCode === 'string' && courseCode && { courseCode }),
    ...(typeof submittedAt === 'string' && submittedAt && { submittedAt }),
    ...(Number.isSafeInteger(attachmentCount) && attachmentCount >= 0 && { attachmentCount }),
    ...(typeof lateLabelPresent === 'boolean' && { lateLabelPresent })
  };
}
function summary(agenda, keys) {
  const localIncomplete = Boolean(agenda.truncated || agenda.warnings?.length);
  const incomplete = keys.filter(key => !agenda[key]?.complete || agenda.freshness?.[key]?.stale);
  if (localIncomplete) incomplete.push('local');
  const names = { school:'课表', exams:'考试', youth:'已报名二课', reservations:'预约', assignments:'BB 作业', local:'本地日历' };
  const extSources = Object.entries(agenda.externalFreshness ?? {});
  const extIncomplete = extSources.filter(([, meta]) => !meta?.complete || meta?.stale).map(([, meta]) => meta?.label).filter(Boolean);
  const incompleteLabels = [...incomplete.map(k => names[k]), ...extIncomplete];
  return { state:incompleteLabels.length ? 'partial' : 'ok', complete:!incompleteLabels.length,
    from:agenda.from, through:agenda.through, timezone:'Asia/Shanghai',
    sources:[...keys.map(key => ({ name:names[key], complete:!incomplete.includes(key), fetchedAt:agenda.freshness?.[key]?.at ?? null })),
      ...extSources.map(([, meta]) => ({ name: meta.label, complete: Boolean(meta.complete && !meta.stale), fetchedAt: meta.at ?? null })),
      { name:names.local, complete:!localIncomplete, fetchedAt:null }],
    ...(agenda.faults?.length && {syncIssues:agenda.faults.map(agendaDiagnostic)}),
    ...(incompleteLabels.length && {message:`${incompleteLabels.join('、')}未完整核对，结果仅供参考。`}) };
}

export function blocksTime(entry) {
  return !entry.done && entry.kind !== 'assignment' && entry.kind !== 'note'
    && !(entry.kind === 'task' && (entry.allDay || !(entry.end > entry.start)));
}

export function createPlanner({ readAgenda }) {
  return async function query(name, args) {
    const parsed = schemas[name].safeParse(args);
    if (!parsed.success) return {state:'invalid', message:'请检查查询日期、时间和数量。'};
    const opts = parsed.data;
    try {
      const length = localMidnight(opts.through) - localMidnight(opts.from);
      if (length < 0 || length >= 31*DAY) return {state:'invalid', message:'请选择 1–31 天的日期区间。'};
    } catch { return {state:'invalid',message:'请使用有效的公历日期。'}; }
    const agenda = await readAgenda(opts);
    const rows = agenda.entries.filter(e => !e.done && !e.demo && e.kind !== 'note').map(display);
    for (const work of agenda.youth?.tasks ?? []) {
      if (!work.done && work.date >= opts.from && work.date <= opts.through) rows.push({ ...display(work), status: work.deadlineLabel });
    }
    for (const extTask of agenda.extTasks ?? []) {
      if (!extTask.done && extTask.date >= opts.from && extTask.date <= opts.through) rows.push(display(extTask));
    }
    const includeSubmitted = opts.includeSubmitted !== false;
    const assignmentRows = [
      ...agenda.assignments.open,
      ...(includeSubmitted
        ? (agenda.assignments.completed ?? []).filter(row => row.doneReason === 'submitted' || row.status === 'submitted')
        : [])
    ];
    for (const task of assignmentRows) {
      if (task.date >= opts.from && task.date <= opts.through) rows.push(assignment(task));
    }
    rows.sort((a,b) => a.date.localeCompare(b.date) || (a.startTime ?? '').localeCompare(b.startTime ?? ''));
    if (opts.includeUnscheduled) rows.push(...agenda.unscheduled.filter(e=>e.kind==='task' && !e.done).map(display));
    return { ...summary(agenda,['school','exams','youth','reservations','assignments']),
      ...paginate(rows.filter(r=>matches(`${r.title} ${r.location ?? ''} ${r.courseTitle ?? ''}`,opts.keyword)),opts) };
  };
}
