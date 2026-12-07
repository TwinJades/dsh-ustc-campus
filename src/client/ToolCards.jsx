import React, { Component, useEffect, useMemo, useRef, useState } from 'react';
import { ensureCampusStyles } from '../material.mjs';
import { parseLocalResultLink } from '../result-links.mjs';
import {
  campusApi,
  dispatchCampusResult,
  getThemePalette,
  getResolvedTheme,
  KIND_LABELS,
  shClock,
  shCurrentMinutes,
  shIsoDate,
  subscribeTheme,
  triggerAgendaRefresh,
  weekdayZh
} from './api.mjs';
import {
  BusIcon,
  CalendarIcon,
  CheckIcon,
  ChevronDownIcon,
  ExternalLinkIcon,
  InfoIcon,
  NoteIcon,
  TaskCheckIcon
} from './icons.jsx';
import { MdBadge, MdButton, MdSegmentedButton, MdStatusBanner, SafeLink } from './ui.jsx';

function extractTextFromBlock(block) {
  if (block == null) return '';
  if (typeof block === 'string') return block;
  if (typeof block !== 'object') return '';
  if (typeof block.result === 'string') return block.result;
  if (typeof block.text === 'string') return block.text;
  if (typeof block.output === 'string') return block.output;
  if (Array.isArray(block.content)) {
    return block.content
      .map((part) => (typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : ''))
      .filter(Boolean)
      .join('\n');
  }
  if (block.result && typeof block.result === 'object') {
    if (Array.isArray(block.result.content)) {
      return block.result.content
        .map((part) => (typeof part?.text === 'string' ? part.text : ''))
        .filter(Boolean)
        .join('\n');
    }
    return JSON.stringify(block.result, null, 2);
  }
  return '';
}

function tryParseJson(text) {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

export function parseToolCallProps(props) {
  const phase = props?.phase ?? 'result';
  const toolName = props?.toolName ?? '';
  const block = props?.block ?? {};
  let args = block?.args ?? props?.args ?? null;
  if (typeof args === 'string') {
    args = tryParseJson(args) ?? args;
  }

  const rawText = extractTextFromBlock(block) || extractTextFromBlock(props);
  let data = null;
  if (block?.result && typeof block.result === 'object' && !Array.isArray(block.result.content)) {
    data = block.result;
  } else {
    data = tryParseJson(rawText);
  }

  const isError = Boolean(block?.isError || props?.isError || block?.error);
  const errorText = typeof block?.error === 'string'
    ? block.error
    : typeof block?.error?.message === 'string'
      ? block.error.message
      : isError && rawText && !data
        ? rawText
        : '';

  return {
    phase,
    toolName,
    args,
    rawText,
    data,
    isError,
    errorText
  };
}

class ToolCardBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { hasError: false };
  }

  static getDerivedStateFromError() {
    return { hasError: true };
  }

  render() {
    if (this.state.hasError) {
      ensureCampusStyles();
      return (
        <div className="uc-card-root" data-uc-theme={getResolvedTheme()} data-uc-palette={getThemePalette()}>
          <div className="uc-tool-card">
            <div className="uc-tool-sub">卡片渲染失败，请查看原始工具输出。</div>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

function CardShell({ icon, title, subtitle, badge, action, loading = false, rawPayload, children }) {
  const [expanded, setExpanded] = useState(false);
  const [resolvedTheme, setResolvedTheme] = useState(() => getResolvedTheme());
  const [palette, setPalette] = useState(getThemePalette);

  useEffect(() => {
    ensureCampusStyles();
    return subscribeTheme(() => {
      setResolvedTheme(getResolvedTheme());
      setPalette(getThemePalette());
    });
  }, []);

  const rawDisplay = useMemo(() => {
    if (!expanded) return '';
    if (typeof rawPayload?.rawText === 'string' && rawPayload.rawText.trim()) return rawPayload.rawText;
    if (rawPayload?.data) return JSON.stringify(rawPayload.data, null, 2);
    if (rawPayload?.args) return JSON.stringify(rawPayload.args, null, 2);
    return '暂无原始输出';
  }, [expanded, rawPayload]);

  return (
    <div className="uc-card-root" data-uc-theme={resolvedTheme} data-uc-palette={palette}>
      <div className="uc-tool-card">
        <div className="uc-tool-card-header">
          <div className="uc-tool-card-title-row">
            <div className="uc-tool-icon-box">{icon}</div>
            <div style={{ minWidth: 0 }}>
              <h4 className="uc-tool-title">{title}</h4>
              {subtitle ? <div className="uc-tool-sub">{subtitle}</div> : null}
            </div>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flex: 'none' }}>
            {badge}
            {action}
          </div>
        </div>

        {loading ? (
          <div className="uc-tool-progress" role="progressbar" aria-label="执行中">
            <div className="uc-tool-progress-bar" />
          </div>
        ) : null}

        {children}

        <button
          type="button"
          className="uc-tool-raw-toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
        >
          <ChevronDownIcon size={14} />
          <span>{expanded ? '收起原始详情' : '展开查看原始详情'}</span>
        </button>

        {expanded ? <pre className="uc-tool-raw-pre">{rawDisplay}</pre> : null}
      </div>
    </div>
  );
}

function ReviewButton({ review }) {
  if (!review?.url) return null;
  const local = parseLocalResultLink(review.url);
  if (local) {
    return (
      <MdButton variant="tonal" size="sm" onClick={() => dispatchCampusResult(local)}>
        {review.label ?? '在校园页查看'}
      </MdButton>
    );
  }
  return (
    <SafeLink href={review.url} className="uc-btn uc-btn--tonal uc-btn--sm">
      {review.label ?? '查看官方记录'}
    </SafeLink>
  );
}

/* ==========================================================================
   1. Calendar / Todo / Note Card (Gemini Keep Style)
   ========================================================================== */

const EDIT_STATUS_META = {
  created: { label: '已创建', tone: 'success' },
  exists: { label: '已存在', tone: 'neutral' },
  updated: { label: '已更新', tone: 'primary' },
  saved: { label: '已收藏', tone: 'success' },
  already_saved: { label: '已收藏', tone: 'neutral' },
  removed: { label: '已移除', tone: 'warning' },
  already_removed: { label: '已移除', tone: 'neutral' },
  hidden_imported: { label: '已隐藏', tone: 'warning' },
  already_hidden: { label: '已隐藏', tone: 'neutral' },
  restored: { label: '已恢复', tone: 'success' },
  already_restored: { label: '已恢复', tone: 'neutral' }
};

function TaskCardRow({ item, disabled = false, onToggle }) {
  return (
    <div className="uc-tool-item">
      <label style={{ display: 'flex', alignItems: 'flex-start', gap: 8, cursor: disabled ? 'wait' : 'pointer', flex: 1, minWidth: 0 }}>
        <input
          type="checkbox"
          className="uc-task-check"
          disabled={disabled}
          checked={Boolean(item.done)}
          onChange={() => onToggle(item)}
        />
        <div style={{ minWidth: 0 }}>
          <div
            style={{
              fontWeight: 500,
              textDecoration: item.done ? 'line-through' : 'none',
              opacity: item.done ? 0.65 : 1
            }}
          >
            {item.title}
          </div>
          {item.notes ? <div className="uc-tool-sub">{item.notes}</div> : null}
        </div>
      </label>
      <MdBadge tone={item.done ? 'success' : 'secondary'}>{item.done ? '已完成' : '待办'}</MdBadge>
    </div>
  );
}

export function CalendarToolCard(props) {
  const parsed = parseToolCallProps(props);
  const { phase, toolName, data, rawText, isError, errorText } = parsed;
  const isList = toolName.endsWith('calendar_list');
  const isLoading = phase === 'preparing' || phase === 'start';

  const [doneOverrides, setDoneOverrides] = useState({});
  const [toggleError, setToggleError] = useState('');
  const [pendingIds, setPendingIds] = useState(() => new Set());
  const pendingLockRef = useRef(new Set());

  const handleToggleDone = async (item) => {
    if (!item?.id || pendingLockRef.current.has(item.id)) return;
    pendingLockRef.current.add(item.id);
    setPendingIds(new Set(pendingLockRef.current));
    const current = Object.hasOwn(doneOverrides, item.id) ? doneOverrides[item.id] : Boolean(item.done);
    const next = !current;
    setToggleError('');
    setDoneOverrides((prev) => ({ ...prev, [item.id]: next }));
    try {
      await campusApi('item-mutate', { action: 'update', id: item.id, done: next });
      triggerAgendaRefresh();
    } catch (err) {
      setDoneOverrides((prev) => ({ ...prev, [item.id]: current }));
      setToggleError(err.message);
    } finally {
      pendingLockRef.current.delete(item.id);
      setPendingIds(new Set(pendingLockRef.current));
    }
  };

  if (isLoading && !data) {
    return (
      <CardShell
        icon={<CalendarIcon size={18} />}
        title={isList ? '正在查询本地日程…' : '正在更新本地日程…'}
        loading
        rawPayload={parsed}
      />
    );
  }

  if (isError || !data || typeof data !== 'object') {
    return (
      <CardShell
        icon={<CalendarIcon size={18} />}
        title="日程操作"
        badge={<MdBadge tone={isError ? 'error' : 'neutral'}>{isError ? '异常' : '摘要'}</MdBadge>}
        rawPayload={parsed}
      >
        <div className="uc-tool-sub">{errorText || rawText || '未返回结构化日程数据'}</div>
      </CardShell>
    );
  }

  if (isList) {
    const entries = Array.isArray(data.entries) ? data.entries : [];
    const unscheduled = Array.isArray(data.unscheduled) ? data.unscheduled : [];
    const hiddenCount = Math.max(0, entries.length - 5) + Math.max(0, unscheduled.length - 4);
    const openLink = parseLocalResultLink(data.review?.url) ?? (data.from ? { date: data.from } : {});
    return (
      <CardShell
        icon={<CalendarIcon size={18} />}
        title="本地日程与待办"
        subtitle={data.from && data.through ? `${data.from} 至 ${data.through}` : undefined}
        badge={<MdBadge tone="primary" className="uc-tabular">{entries.length + unscheduled.length} 项</MdBadge>}
        action={(
          <MdButton variant="text" size="sm" onClick={() => dispatchCampusResult(openLink)}>
            在校园页打开
          </MdButton>
        )}
        rawPayload={parsed}
      >
        {toggleError ? <MdStatusBanner tone="error">{toggleError}</MdStatusBanner> : null}
        {entries.length === 0 && unscheduled.length === 0 ? (
          <div className="uc-tool-sub">该区间暂无本地日程、待办或便笺。</div>
        ) : (
          <div className="uc-tool-list">
            {entries.slice(0, 5).map((item) => {
              const effDone = Object.hasOwn(doneOverrides, item.id) ? doneOverrides[item.id] : item.done;
              if (item.kind === 'task') {
                return <TaskCardRow key={item.id} item={{ ...item, done: effDone }} disabled={pendingIds.has(item.id)} onToggle={handleToggleDone} />;
              }
              return (
                <div key={item.id} className="uc-tool-item">
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontWeight: 500 }}>{item.title}</div>
                    <div className="uc-tool-sub uc-tabular">
                      {[item.date, item.allDay ? '全天' : item.time, item.location].filter(Boolean).join(' · ')}
                    </div>
                  </div>
                  <MdBadge tone="secondary">{KIND_LABELS[item.kind] ?? '事项'}</MdBadge>
                </div>
              );
            })}
            {unscheduled.slice(0, 4).map((item) => {
              const effDone = Object.hasOwn(doneOverrides, item.id) ? doneOverrides[item.id] : item.done;
              if (item.kind === 'task') {
                return <TaskCardRow key={item.id} item={{ ...item, done: effDone }} disabled={pendingIds.has(item.id)} onToggle={handleToggleDone} />;
              }
              return (
                <div key={item.id} className="uc-tool-item">
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontWeight: 500 }}>{item.title}</div>
                    {item.notes ? <div className="uc-tool-sub">{item.notes}</div> : null}
                  </div>
                  <MdBadge tone="neutral">{KIND_LABELS[item.kind] ?? '便笺'}</MdBadge>
                </div>
              );
            })}
            {hiddenCount > 0 ? (
              <div className="uc-tool-sub uc-tabular">还有 {hiddenCount} 项未显示</div>
            ) : null}
          </div>
        )}
      </CardShell>
    );
  }

  // calendar_edit or campus_save_event
  const item = data.item ?? data.hidden ?? data.event ?? null;
  const statusMeta = EDIT_STATUS_META[data.status] ?? { label: data.status ?? '已处理', tone: 'neutral' };
  const kind = item?.kind ?? 'event';
  const kindIcon = kind === 'task'
    ? <TaskCheckIcon size={18} />
    : kind === 'note'
      ? <NoteIcon size={18} />
      : <CalendarIcon size={18} />;

  const removed = ['removed', 'already_removed', 'hidden_imported', 'already_hidden'].includes(data.status);
  const effDone = item?.id && Object.hasOwn(doneOverrides, item.id) ? doneOverrides[item.id] : Boolean(item?.done);
  const timeText = item?.allDay
    ? '全天'
    : item?.time
      ? item.time
      : item?.startTime
        ? [item.startTime, item.endTime].filter(Boolean).join('–')
        : item?.start != null
          ? `${shClock(item.start)}${item.end > item.start ? `–${shClock(item.end)}` : ''}`
          : null;

  const openTarget = parseLocalResultLink(data.review?.url)
    ?? (item ? { id: item.id, date: item.date, removed } : {});

  return (
    <CardShell
      icon={kindIcon}
      title={item?.title ?? '本地日程'}
      subtitle={[KIND_LABELS[kind] ?? '事项', item?.source].filter(Boolean).join(' · ')}
      badge={<MdBadge tone={statusMeta.tone}>{statusMeta.label}</MdBadge>}
      action={(
        <MdButton variant="text" size="sm" onClick={() => dispatchCampusResult(openTarget)}>
          查看详情
        </MdButton>
      )}
      rawPayload={parsed}
    >
      {toggleError ? <MdStatusBanner tone="error">{toggleError}</MdStatusBanner> : null}

      {kind === 'task' && item?.id && !removed ? (
        <TaskCardRow item={{ ...item, done: effDone }} disabled={pendingIds.has(item.id)} onToggle={handleToggleDone} />
      ) : (
        <div className="uc-tool-sub uc-tabular" style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
          {(item?.date || timeText) ? <div>时间：{[item?.date, timeText].filter(Boolean).join(' ')}</div> : null}
          {item?.location ? <div>地点：{item.location}</div> : null}
          {item?.notes ? <div>备注：{item.notes}</div> : null}
          {data.note ? <div>{data.note}</div> : null}
        </div>
      )}
    </CardShell>
  );
}

/* ==========================================================================
   2. Timetable & Exams Card
   ========================================================================== */

export function ScheduleToolCard(props) {
  const parsed = parseToolCallProps(props);
  const { phase, toolName, data, rawText, isError, errorText } = parsed;
  const isExam = toolName.endsWith('school_exams');
  const isLoading = phase === 'preparing' || phase === 'start';
  const [showAll, setShowAll] = useState(false);

  const entries = Array.isArray(data?.entries) ? data.entries : [];
  const visibleEntries = showAll ? entries : entries.slice(0, 6);

  const grouped = useMemo(() => {
    const map = new Map();
    for (const item of visibleEntries) {
      const key = item.date ?? '未定日期';
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(item);
    }
    return [...map.entries()];
  }, [visibleEntries]);

  if (isLoading && !data) {
    return (
      <CardShell
        icon={<CalendarIcon size={18} />}
        title={isExam ? '正在查询教务考试安排…' : '正在查询教务课表…'}
        loading
        rawPayload={parsed}
      />
    );
  }

  if (isError || !data || typeof data !== 'object') {
    return (
      <CardShell
        icon={<CalendarIcon size={18} />}
        title={isExam ? '考试安排' : '教务课表'}
        badge={<MdBadge tone={isError ? 'error' : 'neutral'}>{isError ? '异常' : '摘要'}</MdBadge>}
        rawPayload={parsed}
      >
        <div className="uc-tool-sub">{errorText || rawText || '未返回课表或考试数据'}</div>
      </CardShell>
    );
  }

  const stateOk = data.state === 'ok' || (isExam && data.state === 'empty');

  return (
    <CardShell
      icon={<CalendarIcon size={18} />}
      title={isExam ? '考试安排' : '教务课表'}
      subtitle={data.from && data.through ? `${data.from} 至 ${data.through}` : undefined}
      badge={(
        <MdBadge tone={stateOk ? 'primary' : 'warning'} className="uc-tabular">
          {stateOk ? `${entries.length} 项` : (data.state ?? '待处理')}
        </MdBadge>
      )}
      action={<ReviewButton review={data.review ?? (typeof data.source === 'string' ? { label: '核对', url: data.source } : null)} />}
      rawPayload={parsed}
    >
      {data.message && !stateOk ? <MdStatusBanner tone="warning">{data.message}</MdStatusBanner> : null}

      {entries.length === 0 ? (
        <div className="uc-tool-sub">
          {data.message || (isExam ? '该日期区间内暂无已公布时间的考试安排。' : '该日期区间内暂无课程安排。')}
        </div>
      ) : (
        <div className="uc-tool-list">
          {grouped.map(([date, list]) => (
            <div key={date} style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <div className="uc-tabular" style={{ fontSize: 'var(--md-sys-typescale-label-medium-size)', fontWeight: 600, color: 'var(--md-sys-color-primary)' }}>
                {date} {weekdayZh(date)}
              </div>
              {list.map((item, idx) => (
                <div key={`${date}-${idx}`} className="uc-tool-item">
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div style={{ fontWeight: 500 }}>{item.title}</div>
                    <div className="uc-tool-sub uc-tabular">
                      {[
                        item.time || (item.startTime ? [item.startTime, item.endTime].filter(Boolean).join('–') : null),
                        item.location,
                        item.examType
                      ].filter(Boolean).join(' · ')}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          ))}
          {entries.length > 6 ? (
            <div>
              <MdButton variant="text" size="sm" onClick={() => setShowAll((v) => !v)}>
                {showAll ? '收起' : `查看全部 ${entries.length} 项`}
              </MdButton>
            </div>
          ) : null}
        </div>
      )}
    </CardShell>
  );
}

/* ==========================================================================
   3. Campus Shuttle Card
   ========================================================================== */

export function ShuttleToolCard(props) {
  const parsed = parseToolCallProps(props);
  const { phase, data, rawText, isError, errorText } = parsed;
  const isLoading = phase === 'preparing' || phase === 'start';
  const [selectedType, setSelectedType] = useState('workday');

  useEffect(() => {
    if (data?.weekdayRuleDayType === 'holiday' || data?.weekdayRuleDayType === 'workday') {
      setSelectedType(data.weekdayRuleDayType);
    }
  }, [data?.weekdayRuleDayType]);

  if (isLoading && !data) {
    return (
      <CardShell icon={<BusIcon size={18} />} title="正在查询校园班车时刻…" loading rawPayload={parsed} />
    );
  }

  if (isError || !data || typeof data !== 'object') {
    return (
      <CardShell
        icon={<BusIcon size={18} />}
        title="校园班车"
        badge={<MdBadge tone={isError ? 'error' : 'neutral'}>{isError ? '异常' : '摘要'}</MdBadge>}
        rawPayload={parsed}
      >
        <div className="uc-tool-sub">{errorText || rawText || '未返回班车数据'}</div>
      </CardShell>
    );
  }

  const branch = data.schedules ? (data.schedules[selectedType] ?? data.schedules.workday ?? data.schedules.holiday) : data;
  const routes = Array.isArray(branch?.routes) ? branch.routes : [];
  const isToday = data.date === shIsoDate();
  const nowMin = shCurrentMinutes();
  const nextTime = isToday
    ? routes
      .flatMap((r) => r.departures ?? [])
      .map((d) => {
        const m = /^(\d{1,2}):(\d{2})$/.exec(String(d?.time ?? '').trim());
        return m ? { time: d.time, minutes: Number(m[1]) * 60 + Number(m[2]) } : null;
      })
      .filter((entry) => entry && entry.minutes >= nowMin)
      .sort((a, b) => a.minutes - b.minutes)[0]?.time ?? null
    : null;

  const dayLabel = branch?.dayType === 'holiday' ? '节假日' : branch?.dayType === 'workday' ? '工作日' : '';
  const directionTitle = data.fromCampus && data.toCampus ? `${data.fromCampus} → ${data.toCampus}` : '校园班车';

  return (
    <CardShell
      icon={<BusIcon size={18} />}
      title={directionTitle}
      subtitle={[data.date, data.weekdayLabel, dayLabel].filter(Boolean).join(' · ')}
      badge={nextTime ? <MdBadge tone="primary" className="uc-tabular">下一班 {nextTime}</MdBadge> : null}
      action={<ReviewButton review={data.review} />}
      rawPayload={parsed}
    >
      {data.schedules ? (
        <div style={{ display: 'flex', justifyContent: 'flex-start' }}>
          <MdSegmentedButton
            ariaLabel="切换班车运行类型"
            value={selectedType}
            onChange={setSelectedType}
            options={[
              { value: 'workday', label: '工作日' },
              { value: 'holiday', label: '节假日' }
            ]}
          />
        </div>
      ) : null}

      {data.transferNotice ? <MdStatusBanner tone="info">{data.transferNotice}</MdStatusBanner> : null}

      {branch?.state !== 'ok' ? (
        <div className="uc-tool-sub">{branch?.message ?? data.message ?? '暂无匹配班次'}</div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {routes.map((r, idx) => (
            <div key={idx} className="uc-tool-item" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 6 }}>
              <div style={{ fontWeight: 600, fontSize: 'var(--md-sys-typescale-label-large-size)' }}>
                {(r.stops ?? []).join(' → ') || r.route}
              </div>
              <div className="uc-time-pills">
                {(r.departures ?? []).slice(0, 18).map((d, di) => (
                  <span
                    key={`${d.time}-${di}`}
                    className={`uc-time-pill uc-tabular ${nextTime === d.time ? 'uc-time-pill--next' : ''}`.trim()}
                    title={d.note}
                  >
                    {d.time}
                  </span>
                ))}
                {(r.departures ?? []).length > 18 ? (
                  <span className="uc-tool-sub">等 {r.departures.length} 班</span>
                ) : null}
              </div>
            </div>
          ))}
        </div>
      )}
    </CardShell>
  );
}

/* ==========================================================================
   4. Campus Write Action Receipt Card
   ========================================================================== */

const RECEIPT_STATE_META = {
  verified: { label: '已核验', tone: 'success' },
  uncertain: { label: '待核实', tone: 'warning' },
  processing: { label: '处理中', tone: 'primary' },
  executing: { label: '提交中', tone: 'primary' },
  ready: { label: '待确认', tone: 'primary' },
  awaiting_materials: { label: '待选附件', tone: 'warning' },
  stopped_before_write: { label: '未提交', tone: 'neutral' },
  cancelled: { label: '已取消', tone: 'neutral' },
  rejected: { label: '未通过', tone: 'error' },
  denied: { label: '已拒绝', tone: 'neutral' },
  expired: { label: '已过期', tone: 'warning' },
  state_changed: { label: '状态已变更', tone: 'warning' },
  not_connected: { label: '未登录', tone: 'warning' },
  unavailable: { label: '暂不可用', tone: 'error' },
  incomplete: { label: '未完成', tone: 'error' },
  failure: { label: '失败', tone: 'error' }
};

const RECEIPT_TITLES = {
  campus_submit_bb: 'Blackboard 作业提交回执',
  mcp__ustc_campus__bb_submit_assignment: 'Blackboard 作业提交回执',
  mcp__ustc_campus__bb_submission_status: 'Blackboard 作业提交回执',
  campus_submit_library_booking: '西区图书馆预约回执',
  campus_submit_hs_library: '高新园区图书馆预约回执',
  campus_submit_youth_action: '第二课堂报名/取消回执'
};

export function ReceiptToolCard(props) {
  const parsed = parseToolCallProps(props);
  const { phase, toolName, data, rawText, isError, errorText } = parsed;
  const isLoading = phase === 'preparing' || phase === 'start';
  const isBb = toolName === 'campus_submit_bb' || toolName === 'mcp__ustc_campus__bb_submit_assignment'
    || toolName === 'mcp__ustc_campus__bb_submission_status';
  const syncedPlan = !isError && !isLoading && data?.state === 'verified'
    ? isBb ? data.id : (toolName === 'campus_submit_youth_action' || toolName === 'campus_submit_library_booking' || toolName === 'campus_submit_hs_library')
      ? data.plan?.planId ?? data.planId : null
    : null;
  useEffect(() => {
    if (syncedPlan) triggerAgendaRefresh();
  }, [syncedPlan]);

  if (isLoading && !data) {
    return (
      <CardShell
        icon={<CheckIcon size={18} />}
        title={RECEIPT_TITLES[toolName] ?? '正在提交并核对官方回执…'}
        loading
        rawPayload={parsed}
      />
    );
  }

  if (isError || !data || typeof data !== 'object') {
    return (
      <CardShell
        icon={<InfoIcon size={18} />}
        title={RECEIPT_TITLES[toolName] ?? '校务操作回执'}
        badge={<MdBadge tone="error">失败</MdBadge>}
        rawPayload={parsed}
      >
        <div className="uc-tool-sub">{errorText || rawText || '未返回有效回执'}</div>
      </CardShell>
    );
  }

  const stMeta = RECEIPT_STATE_META[data.state] ?? { label: data.state ?? '已返回', tone: 'neutral' };
  const details = [];

  if (isBb) {
    if (data.assignment?.title) details.push(`作业：${data.assignment.title}`);
    if (data.preparation?.receipt?.attemptId) details.push(`官方提交编号：${data.preparation.receipt.attemptId}`);
    if (data.preparation?.receipt?.attachmentCount != null) details.push(`附件数：${data.preparation.receipt.attachmentCount}`);
    if (data.preparation?.receipt?.submittedAt) details.push(`提交时间：${data.preparation.receipt.submittedAt}`);
  } else if (toolName === 'campus_submit_library_booking') {
    if (data.plan?.resource?.devName) details.push(`空间：${data.plan.resource.devName}`);
    if (data.plan?.begin && data.plan?.end) details.push(`时段：${data.plan.begin} – ${data.plan.end}`);
    if (data.reservation?.id) details.push(`官方记录编号：${data.reservation.id}`);
  } else if (toolName === 'campus_submit_hs_library') {
    const room = data.plan?.roomCode ?? data.plan?.resourceName ?? data.reservation?.resourceName;
    if (room) details.push(`空间：${room}`);
    if (data.plan?.date) details.push(`时段：${data.plan.date} ${[data.plan.startTime, data.plan.endTime].filter(Boolean).join('–')}`);
    if (data.reservation?.appointmentId) details.push(`官方记录编号：${data.reservation.appointmentId}`);
  } else if (toolName === 'campus_submit_youth_action') {
    if (data.plan?.title) details.push(`活动：${data.plan.title}`);
    if (data.plan?.action) details.push(`操作：${data.plan.action === 'enroll' ? '报名二课' : '取消报名'}`);
    if (data.plan?.holdStart) details.push(`时间：${data.plan.holdStart}`);
    if (data.plan?.enrollmentRatio) details.push(`${data.plan?.unit === 'team' ? '队数' : '人数'}：${data.plan.enrollmentRatio}`);
  }

  return (
    <CardShell
      icon={<CheckIcon size={18} />}
      title={RECEIPT_TITLES[toolName] ?? '校务操作回执'}
      badge={<MdBadge tone={stMeta.tone}>{stMeta.label}</MdBadge>}
      action={<ReviewButton review={data.review} />}
      rawPayload={parsed}
    >
      {data.message ? (
        <MdStatusBanner tone={stMeta.tone === 'error' ? 'error' : stMeta.tone === 'success' ? 'success' : stMeta.tone === 'warning' ? 'warning' : 'info'}>
          {data.message}
        </MdStatusBanner>
      ) : null}

      {details.length ? (
        <div className="uc-tool-sub uc-tabular" style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
          {details.map((line, idx) => <div key={idx}>{line}</div>)}
        </div>
      ) : null}
    </CardShell>
  );
}

export function withToolCardBoundary(CardComponent) {
  return function WrappedToolCard(props) {
    return (
      <ToolCardBoundary>
        <CardComponent {...props} />
      </ToolCardBoundary>
    );
  };
}
