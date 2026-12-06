import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  assignCourseSlot,
  courseIdentity,
  layoutWeek
} from '../week-layout.mjs';
import {
  campusApi,
  DAY_MS,
  formatWeekRange,
  KIND_LABELS,
  mondayOf,
  shClock,
  shCurrentMinutes,
  shIsoDate,
  subscribeAgendaRefresh,
  utcDateIso
} from './api.mjs';
import {
  ChevronLeftIcon,
  ChevronRightIcon,
  MoreVertIcon,
  NoteIcon,
  PlusIcon,
  RefreshIcon,
  TaskCheckIcon,
  TrashIcon,
  UploadIcon
} from './icons.jsx';
import {
  MdBadge,
  MdButton,
  MdDialog,
  MdIconButton,
  MdMenu,
  MdSegmentedButton,
  MdStatusBanner,
  SafeLink
} from './ui.jsx';

const WEEKDAYS = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];

function formatWhen(item) {
  if (!item) return '';
  if (item.kind === 'assignment') return item.time ? `${item.time} 截止` : '截止时间未知';
  if (item.kind === 'task' && item.date) {
    if (item.allDay) return '当天截止（未指定时间）';
    if (item.start != null && !(item.end > item.start)) return `${shClock(item.start)} 截止`;
    if (item.start == null && item.startTime && !item.endTime) return `${item.startTime} 截止`;
  }
  if (item.allDay) return '全天';
  if (item.start == null) {
    if (item.time) return item.time;
    if (item.startTime) return [item.startTime, item.endTime].filter(Boolean).join('–');
    return '未指定时段';
  }
  const st = shClock(item.start);
  return item.end > item.start ? `${st}–${shClock(item.end)}` : st;
}

function assignmentDueMs(item) {
  const due = Date.parse(item?.dueAt ?? '');
  return Number.isFinite(due) ? due : Infinity;
}

function isAssignmentOverdue(item, nowMs) {
  return assignmentDueMs(item) < nowMs;
}

function orderAssignments(items) {
  return [...items].sort(
    (a, b) => assignmentDueMs(a) - assignmentDueMs(b) || String(a.id).localeCompare(String(b.id))
  );
}

export function AgendaView({
  active,
  accountVersion,
  schoolStatus,
  onOpenSchoolDialog,
  onWatchPending,
  onSchoolStateHint,
  onShowSnackbar,
  focusTarget,
  onFocusHandled
}) {
  const [week, setWeek] = useState(() => mondayOf());
  const [agenda, setAgenda] = useState(null);
  const [loading, setLoading] = useState(false);
  const [manualRefreshing, setManualRefreshing] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [narrowPane, setNarrowPane] = useState('calendar');
  const [nowMinutes, setNowMinutes] = useState(() => shCurrentMinutes());
  const [showCompletedTodos, setShowCompletedTodos] = useState(false);
  const [demoBusy, setDemoBusy] = useState(false);

  // Dialog states
  const [detailTarget, setDetailTarget] = useState(null); // { item, date, removedView? }
  const [confirmRemove, setConfirmRemove] = useState(null); // { item, date }
  const [editorState, setEditorState] = useState(null); // { item?, kind, date, startTime, endTime, title, location, notes, done }
  const [importOpen, setImportOpen] = useState(false);
  const [trashOpen, setTrashOpen] = useState(false);
  const [stackDialog, setStackDialog] = useState(null); // { items, date }

  const seqRef = useRef(0);
  const flightRef = useRef(null);
  const swrPollsRef = useRef(0);
  const courseSlotsRef = useRef({ version: accountVersion, slots: new Map(), taken: new Set() });
  const schoolStateHintRef = useRef(onSchoolStateHint);
  schoolStateHintRef.current = onSchoolStateHint;

  const loadAgenda = useCallback(async (refresh = false, overrideWeek = null, { silent = false, replace = false } = {}) => {
    const targetWeek = overrideWeek ?? week;
    const key = `${accountVersion}:${targetWeek}`;
    if (!replace && flightRef.current?.key === key && (!refresh || flightRef.current.refresh)) {
      return flightRef.current.promise;
    }
    const id = ++seqRef.current;
    if (refresh) setManualRefreshing(true);
    if (!silent) {
      setLoading(true);
      setErrorMsg('');
    }
    const promise = campusApi('agenda', {
      from: utcDateIso(targetWeek),
      through: utcDateIso(targetWeek + 6 * DAY_MS),
      refresh
    }).then((data) => {
      if (id === seqRef.current) {
        setAgenda(data);
        if (data?.accountState === 'pending') onWatchPending?.();
        if (data?.accountState) schoolStateHintRef.current?.(data.accountState);
      }
      return data;
    }).catch((err) => {
      if (id === seqRef.current && !silent) setErrorMsg(err.message);
      return null;
    }).finally(() => {
      if (flightRef.current?.promise === promise) flightRef.current = null;
      if (refresh) setManualRefreshing(false);
      if (id === seqRef.current && !silent) setLoading(false);
    });
    flightRef.current = { key, refresh, promise };
    return promise;
  }, [week, accountVersion, onWatchPending]);
  const currentAgendaLoader = useRef(loadAgenda);
  currentAgendaLoader.current = loadAgenda;

  // The desktop renderer can mount before the plugin's local route is ready.
  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    let timer;
    let remaining = 3;
    const load = async () => {
      if (await loadAgenda(false) || cancelled || remaining-- === 0) return;
      timer = setTimeout(load, 1000);
    };
    void load();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [active, loadAgenda]);

  // Bounded silent SWR re-fetch while background sync is in flight
  useEffect(() => {
    swrPollsRef.current = 0;
  }, [week, accountVersion]);

  useEffect(() => {
    if (!active || !agenda?.stale || !agenda?.syncing) {
      if (!agenda?.syncing) swrPollsRef.current = 0;
      return;
    }
    if (swrPollsRef.current >= 10) return;
    const timer = setTimeout(() => {
      swrPollsRef.current += 1;
      void loadAgenda(false, week, { silent: true });
    }, 1800);
    return () => clearTimeout(timer);
  }, [active, agenda, week, loadAgenda]);

  // 5-min periodic refresh & focus/visibility refresh when visible
  useEffect(() => {
    if (!active) return;
    const onFocusOrVisible = () => {
      if (!document.hidden) void loadAgenda(false);
    };
    window.addEventListener('focus', onFocusOrVisible);
    document.addEventListener('visibilitychange', onFocusOrVisible);
    const timer = setInterval(() => {
      if (!document.hidden) void loadAgenda(false);
    }, 5 * 60_000);
    return () => {
      window.removeEventListener('focus', onFocusOrVisible);
      document.removeEventListener('visibilitychange', onFocusOrVisible);
      clearInterval(timer);
    };
  }, [active, loadAgenda]);

  // Subscribe to external agenda refresh signals (e.g., feed save, in-chat card toggle)
  useEffect(() => subscribeAgendaRefresh(() => {
    void loadAgenda(false);
  }), [loadAgenda]);

  // Update Beijing current-time indicator every 60s
  useEffect(() => {
    const timer = setInterval(() => setNowMinutes(shCurrentMinutes()), 60_000);
    return () => clearInterval(timer);
  }, []);

  // Handle deep-link / in-chat card focusTarget ({ id, date, removed })
  useEffect(() => {
    if (!focusTarget) return;
    let cancelled = false;
    (async () => {
      try {
        let targetDate = focusTarget.date;
        let item = null;
        if (focusTarget.id) {
          if (focusTarget.removed || focusTarget.id.startsWith('per_')) {
            const res = await campusApi('item-find', { id: focusTarget.id });
            item = (focusTarget.removed ? res.hidden : res.items)?.[0] ?? null;
          } else if (targetDate) {
            const res = await campusApi('agenda-local', {
              from: targetDate,
              through: targetDate
            });
            item = res.entries?.find((x) => x.id === focusTarget.id) ?? null;
          }
          if (cancelled) return;
          if (item?.date) targetDate = item.date;
        }
        const nextWeek = targetDate ? mondayOf(targetDate) : week;
        if (targetDate && nextWeek !== week) setWeek(nextWeek);
        await loadAgenda(false, nextWeek);
        if (cancelled) return;
        if (item && focusTarget.removed) {
          setDetailTarget({ item, date: targetDate, removedView: true });
        } else if (item) {
          setDetailTarget({
            item: item.id?.startsWith('per_') ? { ...item, personal: true } : item,
            date: targetDate
          });
        } else if (focusTarget.id) {
          onShowSnackbar?.({
            message: focusTarget.removed ? '此事项已恢复或不存在' : '此本地事项已移除或不存在'
          });
        }
      } catch (err) {
        if (!cancelled) onShowSnackbar?.({ message: err.message });
      } finally {
        if (!cancelled) onFocusHandled?.();
      }
    })();
    return () => { cancelled = true; };
  }, [focusTarget, week, loadAgenda, onShowSnackbar, onFocusHandled]);

  const openEditor = useCallback((item, suggestedDate, suggestedTime, suggestedKind = 'event') => {
    setEditorState({
      item: item ?? null,
      kind: item?.kind ?? suggestedKind,
      title: item?.title ?? '',
      date: item?.date ?? suggestedDate ?? '',
      startTime: item?.startTime ?? (item?.start != null && !item.allDay ? shClock(item.start) : suggestedTime ?? ''),
      endTime: item?.endTime ?? (item?.end > item?.start && !item.allDay ? shClock(item.end) : ''),
      location: item?.location ?? '',
      notes: item?.notes ?? '',
      done: Boolean(item?.done)
    });
  }, []);

  const handleToggleTask = async (taskItem) => {
    const nextDone = !taskItem.done;
    // Optimistic update
    setAgenda((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        unscheduled: (prev.unscheduled ?? []).map((x) => (x.id === taskItem.id ? { ...x, done: nextDone } : x)),
        entries: (prev.entries ?? []).map((x) => (x.id === taskItem.id ? { ...x, done: nextDone } : x))
      };
    });
    try {
      await campusApi('item-mutate', { action: 'update', id: taskItem.id, done: nextDone });
      void loadAgenda(false);
    } catch (err) {
      // Rollback
      setAgenda((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          unscheduled: (prev.unscheduled ?? []).map((x) => (x.id === taskItem.id ? { ...x, done: !nextDone } : x)),
          entries: (prev.entries ?? []).map((x) => (x.id === taskItem.id ? { ...x, done: !nextDone } : x))
        };
      });
      onShowSnackbar?.({ message: err.message });
    }
  };

  const handleToggleAssignment = async (assignment, done) => {
    const nextDone = done ?? !assignment.done;
    setAgenda((prev) => {
      const board = prev?.assignments;
      if (!board) return prev;
      if (nextDone) {
        const open = (board.open ?? []).filter((x) => x.id !== assignment.id);
        const completed = [
          { ...assignment, done: true, doneReason: 'local', completedAt: Date.now() },
          ...(board.completed ?? [])
        ];
        return { ...prev, assignments: { ...board, open, completed } };
      }
      const { done: _done, doneReason: _reason, completedAt: _at, ...openItem } = assignment;
      const completed = (board.completed ?? []).filter((x) => x.id !== assignment.id);
      const open = orderAssignments([openItem, ...(board.open ?? [])]);
      return { ...prev, assignments: { ...board, open, completed } };
    });
    try {
      await campusApi('bb-todo', {
        action: nextDone ? 'complete' : 'uncomplete',
        id: assignment.id
      });
      if (nextDone) {
        onShowSnackbar?.({
          message: `已标记完成「${assignment.title}」`,
          actionLabel: '撤销',
          onAction: () => void handleToggleAssignment(assignment, false)
        });
      }
      void loadAgenda(false);
    } catch (err) {
      onShowSnackbar?.({ message: err.message });
      void loadAgenda(false);
    }
  };
  const toggleDemoAgenda = async () => {
    setDemoBusy(true);
    setErrorMsg('');
    try {
      await campusApi('demo-agenda', { enabled: !demoVisible });
      await currentAgendaLoader.current(false, null, { replace: true });
    } catch (err) {
      setErrorMsg(err.message);
    } finally {
      setDemoBusy(false);
    }
  };

  const demoAvailable = agenda?.demoAvailable && (!schoolStatus || schoolStatus.state === 'signed_out');
  const demoVisible = demoAvailable && agenda.demoActive;
  const entries = useMemo(() => !agenda?.demoActive || demoVisible
    ? agenda?.entries : agenda.entries.filter(item => !item.demo), [agenda?.entries, agenda?.demoActive, demoVisible]);

  const todayIso = shIsoDate(Date.now());
  const currentMonday = mondayOf();
  const weekLayout = useMemo(
    () => layoutWeek(week, entries ?? [], agenda?.assignments?.open ?? []),
    [week, entries, agenda?.assignments?.open]
  );

  // Course identity -> palette slot survives week switches and is cleared when
  // the account changes. Allocation walks identities in a stable order so the
  // colors do not depend on render or upstream ordering.
  const courseSlots = useMemo(() => {
    const cache = courseSlotsRef.current;
    if (cache.version !== accountVersion) {
      cache.version = accountVersion;
      cache.slots = new Map();
      cache.taken = new Set();
    }
    const identities = new Set();
    for (const day of weekLayout.days) {
      for (const block of day.timed) {
        for (const item of block.members ? block.members.map((member) => member.item) : [block.item]) {
          if (item?.kind === 'course') identities.add(courseIdentity(item));
        }
      }
    }
    for (const identity of [...identities].sort()) {
      if (cache.slots.has(identity)) continue;
      const slot = assignCourseSlot(identity, cache.taken);
      cache.slots.set(identity, slot);
      cache.taken.add(slot);
    }
    return cache.slots;
  }, [weekLayout, accountVersion]);

  const courseColor = (item) => (
    item?.kind === 'course' ? courseSlots.get(courseIdentity(item)) : undefined
  );

  const openTasks = useMemo(
    () => [
      ...(entries ?? []).filter((x) => x.kind === 'task'),
      ...(agenda?.unscheduled ?? []).filter((x) => x.kind === 'task')
    ],
    [entries, agenda?.unscheduled]
  );
  const openNotes = useMemo(
    () => (agenda?.unscheduled ?? []).filter((x) => x.kind === 'note'),
    [agenda?.unscheduled]
  );
  const openAssignments = useMemo(
    () => agenda?.assignments?.open ?? [],
    [agenda?.assignments]
  );
  const completedAssignments = useMemo(
    () => agenda?.assignments?.completed ?? [],
    [agenda?.assignments]
  );

  const syncChips = useMemo(() => {
    if (!agenda) return [];
    const chips = [];
    const has = (t) => (agenda.imported ?? []).some((x) => x.kind === t);
    if (!has('course') && !agenda.school) chips.push({ tone: 'neutral', text: '尚未导入课表' });
    if (!demoVisible && !has('exam') && (!agenda.exams || agenda.exams.state === 'not_connected')) {
      chips.push({ tone: 'neutral', text: '尚未导入考试' });
    }
    if (agenda.youth?.state === 'ok') {
      const inWeek = (agenda.entries ?? []).filter((e) => e.id?.startsWith('youth_')).length;
      chips.push({
        tone: 'tertiary',
        text: `本周二课：核对 ${agenda.youth.verifiedCount} 项，显示 ${inWeek} 项${agenda.youth.complete ? '' : '（部分）'}`
      });
    } else if (agenda.youth?.state === 'failure') {
      chips.push({ tone: 'warning', text: '二课同步失败，请稍后刷新' });
    }
    const assignments = agenda.assignments;
    if (assignments?.state === 'ok' || assignments?.state === 'partial') {
      const count = assignments.open?.length ?? 0;
      chips.push({ tone: assignments.complete ? 'secondary' : 'warning',
        text: `本学期 Blackboard 作业待办：${count} 项${assignments.complete ? '' : '（部分）'}` });
    } else if (assignments?.state === 'unavailable' || (assignments?.state === 'not_connected' && agenda.accountState === 'connected' && !agenda.syncing)) {
      chips.push({ tone: 'warning', text: '暂时无法同步本学期 BB 作业，请稍后刷新' });
    }
    const reservations = agenda.reservations;
    if (reservations?.count) {
      const count = agenda.entries.filter(entry => entry.kind === 'reservation').length;
      chips.push({ tone: reservations.complete ? 'tertiary' : 'warning',
        text: `本周图书馆预约：${count} 项${reservations.complete ? '' : '（部分）'}` });
    } else if (reservations && !reservations.complete && !agenda.syncing && agenda.accountState === 'connected') {
      chips.push({ tone: 'warning', text: '图书馆预约未同步完整，请稍后刷新' });
    }
    if (agenda.truncated) {
      chips.push({ tone: 'warning', text: '部分日程未完整展开' });
    }
    return chips;
  }, [agenda, demoVisible]);

  const schoolAlert = useMemo(() => {
    const st = schoolStatus?.state ?? agenda?.accountState;
    if (st === 'pending') {
      const mfa = schoolStatus?.reason === 'mfa';
      return {
        tone: mfa ? 'warning' : 'info',
        text: mfa
          ? '学校账号需要本人验证，请在学校浏览器完成验证。'
          : '正在后台登录学校账号并同步日程…',
        actionLabel: mfa ? '处理验证' : '查看状态'
      };
    }
    if (st === 'expired') {
      return { tone: 'warning', text: agenda?.stale
        ? '正在显示本机缓存。学校登录已失效，重新登录后可刷新日程。'
        : '学校登录已失效，重新登录后可恢复日程同步。', actionLabel: '重新登录' };
    }
    if (st === 'signed_out') {
      return { tone: 'info', text: demoVisible
        ? '正在显示示例课表与待办。登录后换成本人校务日程，本地事项不变。'
        : '登录学校账号后自动同步课表、考试、已报名二课、图书馆预约和 Blackboard 作业待办。', actionLabel: '登录学校账号' };
    }
    return null;
  }, [agenda?.accountState, agenda?.stale, schoolStatus, demoVisible]);

  const hourTicks = useMemo(() => {
    const ticks = [];
    for (let m = weekLayout.start; m < weekLayout.end; m += 60) {
      ticks.push({
        minute: m,
        label: `${String(m / 60).padStart(2, '0')}:00`,
        top: m - weekLayout.start
      });
    }
    return ticks;
  }, [weekLayout.start, weekLayout.end]);

  const timelineHeight = weekLayout.end - weekLayout.start;

  return (
    <div className="uc-page-container">
      {/* Top Action & Week Navigation Toolbar */}
      <div className="uc-agenda-toolbar">
        <div className="uc-agenda-toolbar-group">
          <MdMenu
            align="start"
            label="新建事项"
            trigger={(btnProps) => (
              <MdButton variant="filled" icon={<PlusIcon size={17} />} {...btnProps}>
                新建
              </MdButton>
            )}
            items={[
              {
                key: 'new-event',
                label: '新建活动',
                onSelect: () => openEditor(null, shIsoDate(Date.now()), '09:00', 'event')
              },
              {
                key: 'new-task',
                label: '新建待办',
                onSelect: () => openEditor(null, '', '', 'task')
              },
              {
                key: 'new-note',
                label: '新建便笺',
                onSelect: () => openEditor(null, '', '', 'note')
              }
            ]}
          />

          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
            <MdIconButton label="上一周" onClick={() => setWeek((w) => w - 7 * DAY_MS)}>
              <ChevronLeftIcon size={18} />
            </MdIconButton>
            <MdButton
              variant="outlined"
              size="sm"
              disabled={week === currentMonday}
              onClick={() => setWeek(currentMonday)}
            >
              本周
            </MdButton>
            <MdIconButton label="下一周" onClick={() => setWeek((w) => w + 7 * DAY_MS)}>
              <ChevronRightIcon size={18} />
            </MdIconButton>
          </div>

          <span className="uc-week-range-label uc-tabular">{formatWeekRange(week)}</span>
        </div>

        <div className="uc-agenda-toolbar-group">
          <MdIconButton
            label={(manualRefreshing || agenda?.syncing) ? '正在同步日程…' : '刷新日程'}
            disabled={manualRefreshing}
            onClick={() => void loadAgenda(true)}
          >
            <span
              className={(manualRefreshing || agenda?.syncing) ? 'uc-icon-spin' : undefined}
              style={{ display: 'inline-flex' }}
            >
              <RefreshIcon size={18} />
            </span>
          </MdIconButton>

          <MdMenu
            label="日程更多选项"
            trigger={(btnProps) => (
              <MdIconButton label="更多选项" {...btnProps}>
                <MoreVertIcon size={18} />
              </MdIconButton>
            )}
            items={[
              {
                key: 'import',
                icon: <UploadIcon size={16} />,
                label: '导入 .ics 日历',
                onSelect: () => setImportOpen(true)
              },
              ...(demoAvailable ? [{
                key: 'demo',
                icon: <UploadIcon size={16} />,
                label: demoVisible ? '移除示例课表与待办' : '导入示例课表与待办',
                disabled: demoBusy,
                onSelect: () => void toggleDemoAgenda()
              }] : []),
              {
                key: 'trash',
                icon: <TrashIcon size={16} />,
                label: '已移除事项回收站',
                onSelect: () => setTrashOpen(true)
              },
              { divider: true },
              {
                key: 'youth-portal',
                label: '查看青春科大本人报名',
                href: 'https://young.ustc.edu.cn/login'
              }
            ]}
          />
        </div>
      </div>

      {/* Sync Banners & Status Chips */}
      {errorMsg ? <MdStatusBanner tone="error">{errorMsg}</MdStatusBanner> : null}
      {schoolAlert ? (
        <MdStatusBanner
          tone={schoolAlert.tone}
          action={(
            <MdButton variant="tonal" size="sm" onClick={onOpenSchoolDialog}>
              {schoolAlert.actionLabel}
            </MdButton>
          )}
        >
          {schoolAlert.text}
        </MdStatusBanner>
      ) : null}

      {(agenda || loading) ? (
        <div className="uc-chip-row">
          <MdBadge tone="primary">
            <span className="uc-tabular">
              {agenda ? `${agenda.from} 至 ${agenda.through} · ${entries?.length ?? 0} 项` : '正在加载日程…'}
            </span>
          </MdBadge>
          {syncChips.map((c, i) => (
            <MdBadge key={i} tone={c.tone}>{c.text}</MdBadge>
          ))}
          {(agenda?.warnings ?? []).slice(0, 2).map((w, i) => (
            <MdBadge key={`w-${i}`} tone="warning">{w}</MdBadge>
          ))}
        </div>
      ) : null}

      {/* Narrow Screen Pane Switcher */}
      <div className="uc-mobile-pane-switch">
        <MdSegmentedButton
          ariaLabel="日程子视图"
          value={narrowPane}
          onChange={setNarrowPane}
          options={[
            { value: 'calendar', label: '周历时间轴' },
            { value: 'side', label: `待办 (${openTasks.length + openAssignments.length}) · 便笺 (${openNotes.length})` }
          ]}
        />
      </div>

      {/* Supporting-Pane Dual Column Layout */}
      <div className="uc-agenda-panes">
        {/* Left Main Pane: Weekly Timeline */}
        <section
          aria-label="每周时间轴"
          className={`uc-calendar-shell ${narrowPane !== 'calendar' ? 'uc-pane--hidden-narrow' : ''}`.trim()}
        >
          <div className="uc-week-grid">
            <div className="uc-week-sticky">
              <div className="uc-week-row">
                <div className="uc-week-corner uc-tabular">GMT+8</div>
                {weekLayout.days.map((day, idx) => (
                  <div
                    key={day.date}
                    className="uc-week-day-head"
                    data-today={String(day.date === todayIso)}
                  >
                    <span className="uc-week-day-name">{WEEKDAYS[idx]}</span>
                    <span className="uc-week-day-num uc-tabular">{day.date.slice(-2).replace(/^0/, '')}</span>
                  </div>
                ))}
              </div>
              <div className="uc-week-row uc-allday-row">
                <div className="uc-week-corner">全天</div>
                {weekLayout.days.map((day) => (
                  <div key={`allday-${day.date}`} className="uc-allday-cell">
                    {day.untimed.map((item) => {
                      const itemDate = item.start == null ? item.date : shIsoDate(item.start);
                      return (
                        <button
                          key={item.id}
                          type="button"
                          className="uc-event-block"
                          data-kind={item.kind}
                          data-course-color={courseColor(item)}
                          data-done={item.done ? 'true' : undefined}
                          title={[item.title, item.location].filter(Boolean).join(' · ')}
                          onClick={() => setDetailTarget({ item, date: itemDate })}
                        >
                          <span className="uc-event-title">{item.title}</span>
                          {item.kind === 'task' && !item.done ? <span className="uc-event-meta">当天截止</span> : null}
                        </button>
                      );
                    })}
                  </div>
                ))}
              </div>
            </div>

            <div className="uc-week-row">
              <div className="uc-ruler" style={{ height: timelineHeight }}>
                {hourTicks.map((t) => (
                  <span key={t.minute} className="uc-ruler-tick uc-tabular" style={{ top: t.top }}>
                    {t.label}
                  </span>
                ))}
              </div>

              {weekLayout.days.map((day) => {
                const isToday = day.date === todayIso;
                const showNowLine = isToday && nowMinutes >= weekLayout.start && nowMinutes <= weekLayout.end;
                return (
                  <div
                    key={`track-${day.date}`}
                    className="uc-track"
                    data-today={String(isToday)}
                    style={{ height: timelineHeight }}
                    onClick={(event) => {
                      if (event.target !== event.currentTarget) return;
                      const rect = event.currentTarget.getBoundingClientRect();
                      const offsetY = Math.max(0, event.clientY - rect.top);
                      const minute = Math.min(23 * 60 + 45, Math.floor((weekLayout.start + offsetY) / 15) * 15);
                      const clock = `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;
                      openEditor(null, day.date, clock, 'event');
                    }}
                  >
                    {showNowLine ? (
                      <div className="uc-now-line" style={{ top: nowMinutes - weekLayout.start }} />
                    ) : null}

                    {day.timed.map((block) => {
                      const geometry = {
                        top: block.from - weekLayout.start,
                        insetInlineStart: `${(block.lane / block.lanes) * 100}%`,
                        width: `calc(${100 / block.lanes}% - 3px)`
                      };
                      if (block.members) {
                        const shellHeight = block.through - block.from;
                        const stackStyle = { ...geometry, height: shellHeight };
                        const titles = block.members.map((member) => member.item.title);
                        if (block.compact) {
                          return (
                            <button
                              key={block.stackKey}
                              type="button"
                              className="uc-event-block uc-event-stack"
                              data-kind="course"
                              data-stack="compact"
                              title={`叠课 ${titles.length} 门 · ${titles.join(' / ')}`}
                              aria-label={`叠课 ${titles.length} 门，查看这些课程`}
                              style={stackStyle}
                              onClick={(e) => {
                                e.stopPropagation();
                                setStackDialog({ items: block.members.map((member) => member.item) });
                              }}
                            >
                              <span className="uc-event-title">叠课 {titles.length} 门</span>
                            </button>
                          );
                        }
                        const rowHeight = shellHeight / block.members.length;
                        return (
                          <div key={block.stackKey} className="uc-event-stack" data-stack="list" style={stackStyle}>
                            {block.members.map((member) => {
                              const item = member.item;
                              const clock = [shClock(item.start), item.end > item.start ? shClock(item.end) : null]
                                .filter(Boolean).join('–');
                              const meta = [clock, item.location].filter(Boolean).join(' · ');
                              return (
                                <button
                                  key={`${item.id}-${member.stackIndex}`}
                                  type="button"
                                  className="uc-event-block uc-event-block--stacked"
                                  data-kind="course"
                                  data-done={item.done ? 'true' : undefined}
                                  data-course-color={courseColor(item)}
                                  title={[item.title, meta].filter(Boolean).join(' · ')}
                                  aria-label={[item.title, meta].filter(Boolean).join('，')}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setDetailTarget({
                                      item,
                                      date: item.start == null ? item.date : shIsoDate(item.start)
                                    });
                                  }}
                                >
                                  <span className="uc-event-title">{item.title}</span>
                                  {rowHeight >= 40 && meta ? (
                                    <span className="uc-event-meta uc-tabular">{meta}</span>
                                  ) : null}
                                </button>
                              );
                            })}
                          </div>
                        );
                      }
                      const item = block.item;
                      const itemDate = item.date ?? shIsoDate(item.start);
                      const clock = item.kind === 'assignment' ? item.time : shClock(item.start);
                      const deadline = block.point !== undefined;
                      const itemLabel = deadline ? `${clock} 截止 · ${item.title}` : item.title;
                      return (
                        <button
                          key={`${item.id}-${block.from}`}
                          type="button"
                          className="uc-event-block"
                          data-kind={item.kind}
                          data-done={item.done ? 'true' : undefined}
                          data-course-color={courseColor(item)}
                          data-deadline={deadline || undefined}
                          aria-label={deadline ? [itemLabel, itemDate, item.courseTitle].filter(Boolean).join(' · ') : undefined}
                          title={[itemLabel, deadline ? item.courseTitle : clock, item.location].filter(Boolean).join(' · ')}
                          style={{ ...geometry, height: block.visualEnd - block.from,
                            ...(deadline && { '--uc-deadline-marker': `${block.point - block.from}px` }) }}
                          onClick={(e) => {
                            e.stopPropagation();
                            setDetailTarget({ item, date: itemDate });
                          }}
                        >
                          <span className="uc-event-title">{itemLabel}</span>
                          {!deadline ? <span className="uc-event-meta uc-tabular">
                            {[clock, item.location].filter(Boolean).join(' · ')}
                          </span> : null}
                        </button>
                      );
                    })}
                  </div>
                );
              })}
            </div>
          </div>
        </section>

        {/* Right Supporting Pane: Unscheduled Tasks + Keep Notes */}
        <aside className={`uc-side-stack ${narrowPane !== 'side' ? 'uc-pane--hidden-narrow' : ''}`.trim()}>
          <section className="uc-surface-card" aria-label="待办事项">
            <div className="uc-pane-header">
              <h2>
                <TaskCheckIcon size={18} />
                <span>待办</span>
                {openTasks.length + openAssignments.length ? (
                  <MdBadge tone="secondary">{openTasks.length + openAssignments.length}</MdBadge>
                ) : null}
              </h2>
              <MdIconButton
                label="新建待办"
                onClick={() => openEditor(null, '', '', 'task')}
              >
                <PlusIcon size={17} />
              </MdIconButton>
            </div>
            {(openTasks.length || openAssignments.length) ? (
              <ul className="uc-task-list">
                {openAssignments.map((item) => {
                  const overdue = isAssignmentOverdue(item, Date.now());
                  return (
                    <li key={item.id} className="uc-task-row" data-overdue={overdue ? 'true' : undefined}>
                      <input
                        type="checkbox"
                        className="uc-task-check"
                        checked={false}
                        aria-label={`完成 Blackboard 作业 ${item.title}`}
                        onChange={() => void handleToggleAssignment(item, true)}
                      />
                      <div className="uc-task-body">
                        <button
                          type="button"
                          className="uc-task-title-btn"
                          onClick={() => setDetailTarget({ item, date: item.date })}
                        >
                          {item.title}
                        </button>
                        <div className="uc-muted uc-tabular" style={{ fontSize: 'var(--md-sys-typescale-body-small-size)', marginTop: 2 }}>
                          {[item.courseTitle, `${item.date} ${item.time} 截止`].filter(Boolean).join(' · ')}
                        </div>
                      </div>
                      <MdBadge tone={overdue ? 'error' : 'secondary'}>{overdue ? '已逾期' : '待提交'}</MdBadge>
                    </li>
                  );
                })}
                {openTasks.map((item) => (
                  <li key={item.id} className="uc-task-row">
                    {item.demo ? <MdBadge tone="neutral">示例</MdBadge> : (
                      <input
                        type="checkbox"
                        className="uc-task-check"
                        checked={Boolean(item.done)}
                        aria-label={`完成 ${item.title}`}
                        onChange={() => void handleToggleTask(item)}
                      />
                    )}
                    <div className="uc-task-body">
                      <button
                        type="button"
                        className="uc-task-title-btn"
                        data-done={item.done ? 'true' : undefined}
                        onClick={() => setDetailTarget({ item, date: item.date })}
                      >
                        {item.title}
                      </button>
                      {item.date || item.notes ? (
                        <div className="uc-muted" style={{ fontSize: 'var(--md-sys-typescale-body-small-size)', marginTop: 2 }}>
                          {[item.date && `${item.date} · ${formatWhen(item)}`, item.notes].filter(Boolean).join(' · ')}
                        </div>
                      ) : null}
                    </div>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="uc-muted" style={{ margin: 0, fontSize: 'var(--md-sys-typescale-body-small-size)' }}>
                没有未完成的待办或 Blackboard 作业。
              </p>
            )}
            {completedAssignments.length ? (
              <div style={{ marginTop: 10 }}>
                <MdButton
                  variant="text"
                  size="sm"
                  aria-expanded={showCompletedTodos}
                  onClick={() => setShowCompletedTodos((value) => !value)}
                >
                  {showCompletedTodos ? '收起已完成' : `已完成 (${completedAssignments.length})`}
                </MdButton>
                {showCompletedTodos ? (
                  <ul className="uc-task-list" style={{ marginTop: 6 }}>
                    {completedAssignments.map((item) => {
                      const local = item.doneReason === 'local';
                      return (
                        <li key={item.id} className="uc-task-row">
                          <input
                            type="checkbox"
                            className="uc-task-check"
                            checked
                            disabled={!local}
                            readOnly={!local}
                            aria-label={local ? `取消完成 ${item.title}` : `${item.title} 已在 Blackboard 提交`}
                            onChange={local ? () => void handleToggleAssignment(item, false) : undefined}
                          />
                          <div className="uc-task-body">
                            <button
                              type="button"
                              className="uc-task-title-btn"
                              data-done="true"
                              onClick={() => setDetailTarget({ item, date: item.date })}
                            >
                              {item.title}
                            </button>
                            <div className="uc-muted uc-tabular" style={{ fontSize: 'var(--md-sys-typescale-body-small-size)', marginTop: 2 }}>
                              {[
                                item.courseTitle,
                                local ? `${item.date} ${item.time} 截止` : 'Blackboard 已提交'
                              ].filter(Boolean).join(' · ')}
                            </div>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                ) : null}
              </div>
            ) : null}
          </section>

          <section className="uc-surface-card" aria-label="便笺">
            <div className="uc-pane-header">
              <h2>
                <NoteIcon size={18} />
                <span>便笺</span>
                {openNotes.length ? <MdBadge tone="secondary">{openNotes.length}</MdBadge> : null}
              </h2>
              <MdIconButton
                label="新建便笺"
                onClick={() => openEditor(null, '', '', 'note')}
              >
                <PlusIcon size={17} />
              </MdIconButton>
            </div>
            {openNotes.length ? (
              <div className="uc-notes-grid">
                {openNotes.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    className="uc-keep-note"
                    onClick={() => setDetailTarget({ item, date: item.date })}
                  >
                    <span className="uc-keep-note-title">{item.title}</span>
                    {item.notes ? <span className="uc-keep-note-preview">{item.notes}</span> : null}
                  </button>
                ))}
              </div>
            ) : (
              <p className="uc-muted" style={{ margin: 0, fontSize: 'var(--md-sys-typescale-body-small-size)' }}>
                还没有便笺，点右上角 + 随手记一条。
              </p>
            )}
          </section>
        </aside>
      </div>

      {/* Detail Dialog */}
      <ItemDetailDialog
        target={detailTarget?.item?.demo && !demoVisible ? null : detailTarget}
        onClose={() => setDetailTarget(null)}
        onEdit={(item) => {
          setDetailTarget(null);
          openEditor(item);
        }}
        onRequestRemove={(item, date) => {
          setDetailTarget(null);
          setConfirmRemove({ item, date });
        }}
      />

      {/* Confirm Remove Dialog */}
      <RemoveConfirmDialog
        target={confirmRemove}
        onClose={() => setConfirmRemove(null)}
        onRemoved={() => {
          setConfirmRemove(null);
          void loadAgenda(false);
        }}
      />

      {/* Create / Edit Dialog */}
      <ItemEditorDialog
        state={editorState}
        onClose={() => setEditorState(null)}
        onSaved={() => {
          setEditorState(null);
          void loadAgenda(false);
        }}
      />

      {/* ICS Import & Sources Dialog */}
      <IcsImportDialog
        open={importOpen}
        onClose={() => setImportOpen(false)}
        imported={agenda?.imported ?? []}
        onImported={() => void loadAgenda(false)}
      />

      {/* Trash / Hidden Items Dialog */}
      <TrashDialog
        open={trashOpen}
        onClose={() => setTrashOpen(false)}
        onRestored={() => void loadAgenda(false)}
      />

      <MdDialog
        open={Boolean(stackDialog) && (demoVisible || !stackDialog.items.some(item => item.demo))}
        onClose={() => setStackDialog(null)}
        title={stackDialog ? `同一时段 ${stackDialog.items.length} 门课程` : '叠课'}
      >
        {stackDialog ? (
          <ul className="uc-stack-dialog" role="list">
            {stackDialog.items.map((item) => {
              const when = formatWhen(item);
              return (
                <li key={item.id}>
                  <button
                    type="button"
                    className="uc-event-block"
                    data-kind="course"
                    data-course-color={courseColor(item)}
                    onClick={() => {
                      setStackDialog(null);
                      setDetailTarget({
                        item,
                        date: item.start == null ? item.date : shIsoDate(item.start)
                      });
                    }}
                  >
                    <span className="uc-event-title">{item.title}</span>
                    <span className="uc-event-meta uc-tabular">
                      {[when, item.location].filter(Boolean).join(' · ')}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        ) : null}
      </MdDialog>
    </div>
  );
}

function ItemDetailDialog({ target, onClose, onEdit, onRequestRemove }) {
  const item = target?.item;
  const date = target?.date;
  const removedView = Boolean(target?.removedView);
  const when = formatWhen(item);

  return (
    <MdDialog
      open={Boolean(item)}
      onClose={onClose}
      size="sm"
      title={item?.title ?? '事项详情'}
      footer={item ? (
        removedView ? (
          <MdButton variant="tonal" onClick={onClose}>关闭</MdButton>
        ) : (
          <>
            {item.kind === 'assignment' || item.demo ? null : (
              <MdButton
                variant="text"
                style={{ color: 'var(--md-sys-color-error)', marginInlineEnd: 'auto' }}
                onClick={() => onRequestRemove(item, date)}
              >
                {item.school ? '隐藏这一次' : '移除'}
              </MdButton>
            )}
            {item.personal ? (
              <MdButton variant="outlined" onClick={() => onEdit(item)}>
                编辑
              </MdButton>
            ) : null}
            <MdButton variant="tonal" onClick={onClose}>关闭</MdButton>
          </>
        )
      ) : null}
    >
      {item ? (
        removedView ? (
          <p className="uc-muted" style={{ margin: 0 }}>
            已从本地日历移除。学校或原始导入文件未更改。
          </p>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div className="uc-chip-row">
              <MdBadge tone="primary">{KIND_LABELS[item.kind] ?? '事项'}</MdBadge>
              {item.source ? <MdBadge tone="neutral">{item.source}</MdBadge> : null}
              {item.done ? <MdBadge tone="success">已完成</MdBadge> : null}
            </div>
            {date || when ? (
              <div className="uc-tabular" style={{ fontSize: 'var(--md-sys-typescale-body-medium-size)' }}>
                {[date, when].filter(Boolean).join(' · ')}
              </div>
            ) : null}
            {item.courseTitle ? <div className="uc-muted">课程：{item.courseTitle}</div> : null}
            {item.location ? (
              <div className="uc-muted">地点：{item.location}</div>
            ) : null}
            {item.notes ? (
              <div className="uc-surface-card" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
                {item.notes}
              </div>
            ) : null}
            {item.url ? (
              <div>
                <SafeLink href={item.url}>{item.kind === 'assignment' ? '打开 Blackboard' : '查看来源详情'}</SafeLink>
              </div>
            ) : null}
          </div>
        )
      ) : null}
    </MdDialog>
  );
}

function RemoveConfirmDialog({ target, onClose, onRemoved }) {
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');

  useEffect(() => {
    setErrorMsg('');
  }, [target]);

  const confirm = async () => {
    if (!target?.item) return;
    setBusy(true);
    setErrorMsg('');
    try {
      if (target.item.saved) {
        await campusApi('save', { id: target.item.id, action: 'remove' });
      } else {
        await campusApi('item-mutate', { action: 'remove', id: target.item.id, date: target.date });
      }
      onRemoved?.();
    } catch (err) {
      setErrorMsg(err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <MdDialog
      open={Boolean(target)}
      onClose={onClose}
      size="sm"
      title={target?.item?.personal ? '移除事项' : '从本地日历移除'}
      footer={(
        <>
          <MdButton variant="text" onClick={onClose}>取消</MdButton>
          <MdButton variant="filled" className="uc-btn--danger" disabled={busy} onClick={confirm}>
            确认移除
          </MdButton>
        </>
      )}
    >
      <p style={{ margin: 0 }}>
        确定移除「{target?.item?.title}」？不会修改学校系统或原始导入文件。
      </p>
      {errorMsg ? <MdStatusBanner tone="error">{errorMsg}</MdStatusBanner> : null}
    </MdDialog>
  );
}

function ItemEditorDialog({ state, onClose, onSaved }) {
  const [form, setForm] = useState(() => state ?? {});
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');

  useEffect(() => {
    if (state) {
      setForm(state);
      setErrorMsg('');
    }
  }, [state]);

  const handleSubmit = async (event) => {
    event.preventDefault();
    setBusy(true);
    setErrorMsg('');
    try {
      await campusApi('item-mutate', {
        action: form.item ? 'update' : 'create',
        id: form.item?.id,
        kind: form.kind,
        title: form.title,
        date: form.date,
        startTime: form.startTime,
        endTime: form.endTime,
        location: form.location,
        notes: form.notes,
        done: Boolean(form.done)
      });
      onSaved?.();
    } catch (err) {
      setErrorMsg(err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <MdDialog
      open={Boolean(state)}
      onClose={onClose}
      title={state?.item ? '编辑事项' : '新建事项'}
      footer={(
        <>
          <MdButton variant="text" onClick={onClose}>取消</MdButton>
          <MdButton type="submit" form="uc-item-editor-form" variant="filled" disabled={busy}>
            保存
          </MdButton>
        </>
      )}
    >
      <form id="uc-item-editor-form" onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <div className="uc-field">
          <span className="uc-field-label">类型</span>
          <MdSegmentedButton
            ariaLabel="事项类型"
            value={form.kind ?? 'event'}
            onChange={(kind) => setForm((f) => ({ ...f, kind }))}
            options={[
              { value: 'event', label: '活动' },
              { value: 'task', label: '待办' },
              { value: 'note', label: '便笺' }
            ]}
          />
        </div>

        <label className="uc-field">
          <span className="uc-field-label">标题</span>
          <input
            className="uc-input"
            required
            autoFocus
            value={form.title ?? ''}
            onChange={(e) => setForm((f) => ({ ...f, title: e.target.value }))}
          />
        </label>

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))', gap: 10 }}>
          <label className="uc-field">
            <span className="uc-field-label">日期（待办和便笺可留空）</span>
            <input
              type="date"
              className="uc-input"
              value={form.date ?? ''}
              onChange={(e) => setForm((f) => ({ ...f, date: e.target.value }))}
            />
          </label>
          <label className="uc-field">
            <span className="uc-field-label">{form.kind === 'task' ? '时间（只填此项时为截止）' : '开始时间'}</span>
            <input
              type="time"
              className="uc-input"
              value={form.startTime ?? ''}
              onChange={(e) => setForm((f) => ({ ...f, startTime: e.target.value }))}
            />
          </label>
          <label className="uc-field">
            <span className="uc-field-label">结束时间</span>
            <input
              type="time"
              className="uc-input"
              value={form.endTime ?? ''}
              onChange={(e) => setForm((f) => ({ ...f, endTime: e.target.value }))}
            />
          </label>
        </div>

        <label className="uc-field">
          <span className="uc-field-label">地点</span>
          <input
            className="uc-input"
            value={form.location ?? ''}
            onChange={(e) => setForm((f) => ({ ...f, location: e.target.value }))}
          />
        </label>

        <label className="uc-field">
          <span className="uc-field-label">备注</span>
          <textarea
            className="uc-textarea"
            value={form.notes ?? ''}
            onChange={(e) => setForm((f) => ({ ...f, notes: e.target.value }))}
          />
        </label>

        {form.kind === 'task' || form.done ? (
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={Boolean(form.done)}
              onChange={(e) => setForm((f) => ({ ...f, done: e.target.checked }))}
            />
            <span>已完成</span>
          </label>
        ) : null}

        {errorMsg ? <MdStatusBanner tone="error">{errorMsg}</MdStatusBanner> : null}
      </form>
    </MdDialog>
  );
}

function IcsImportDialog({ open, onClose, imported, onImported }) {
  const [kind, setKind] = useState('course');
  const [sourceName, setSourceName] = useState('');
  const [status, setStatus] = useState('');
  const [statusTone, setStatusTone] = useState('info');
  const [busy, setBusy] = useState(false);
  const [confirmForgetId, setConfirmForgetId] = useState(null);
  const fileRef = useRef(null);

  useEffect(() => {
    if (!open) {
      setStatus('');
      setConfirmForgetId(null);
    }
  }, [open]);

  const handleImport = async (event) => {
    event.preventDefault();
    const selected = fileRef.current?.files?.[0];
    if (!selected) {
      setStatusTone('error');
      setStatus('请先选择一个 .ics 日历文件');
      return;
    }
    if (selected.size > 1024 * 1024) {
      setStatusTone('error');
      setStatus('ICS 文件最大 1 MiB');
      return;
    }
    setBusy(true);
    setStatus('');
    try {
      const text = await selected.text();
      const result = await campusApi('import', {
        kind,
        source: sourceName.trim() || selected.name,
        text
      });
      setStatusTone('success');
      setStatus([`已导入：${result.label}（${result.seriesCount} 组）`, ...(result.warnings ?? [])].join('；'));
      setSourceName('');
      if (fileRef.current) fileRef.current.value = '';
      onImported?.();
    } catch (err) {
      setStatusTone('error');
      setStatus(err.message);
    } finally {
      setBusy(false);
    }
  };

  const handleForget = async (id) => {
    setBusy(true);
    try {
      const result = await campusApi('forget', { id });
      setStatusTone('info');
      setStatus(`已移除导入来源：${result.label}`);
      setConfirmForgetId(null);
      onImported?.();
    } catch (err) {
      setStatusTone('error');
      setStatus(err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <MdDialog
      open={open}
      onClose={onClose}
      title="导入 .ics 日历"
      footer={<MdButton variant="tonal" onClick={onClose}>完成</MdButton>}
    >
      <form onSubmit={handleImport} className="uc-surface-card" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        <strong style={{ fontSize: 'var(--md-sys-typescale-title-small-size)' }}>导入本地 ICS 文件</strong>
        <p className="uc-muted" style={{ margin: 0, fontSize: 'var(--md-sys-typescale-body-small-size)' }}>
          导入的本地 .ics 课程与考试将与官方自动同步课表并存显示，不会覆盖学校数据。
        </p>
        <div style={{ display: 'grid', gridTemplateColumns: '120px minmax(0, 1fr)', gap: 10 }}>
          <label className="uc-field">
            <span className="uc-field-label">类型</span>
            <select className="uc-select" value={kind} onChange={(e) => setKind(e.target.value)}>
              <option value="course">课程</option>
              <option value="exam">考试</option>
            </select>
          </label>
          <label className="uc-field">
            <span className="uc-field-label">来源名称（同名覆盖）</span>
            <input
              className="uc-input"
              maxLength={160}
              placeholder="例如：2026 秋课表"
              value={sourceName}
              onChange={(e) => setSourceName(e.target.value)}
            />
          </label>
        </div>
        <label className="uc-field">
          <span className="uc-field-label">选择 .ics 文件（最大 1 MiB）</span>
          <input ref={fileRef} type="file" accept=".ics,text/calendar" className="uc-input" style={{ padding: 6 }} />
        </label>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, justifyContent: 'flex-end' }}>
          <MdButton type="submit" variant="filled" size="sm" disabled={busy}>
            导入文件
          </MdButton>
        </div>
      </form>

      {status ? <MdStatusBanner tone={statusTone}>{status}</MdStatusBanner> : null}

      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        <strong style={{ fontSize: 'var(--md-sys-typescale-title-small-size)' }}>
          已导入来源（{imported.length}）
        </strong>
        {imported.length ? imported.map((src) => (
          <div key={src.id} className="uc-tool-item">
            <div style={{ minWidth: 0 }}>
              <div style={{ fontWeight: 500 }}>
                {KIND_LABELS[src.kind] ?? src.kind} · {src.label}
              </div>
              {src.truncated ? (
                <div className="uc-muted" style={{ fontSize: 'var(--md-sys-typescale-body-small-size)' }}>
                  未完整展开
                </div>
              ) : null}
            </div>
            {confirmForgetId === src.id ? (
              <MdButton variant="filled" size="sm" className="uc-btn--danger" disabled={busy} onClick={() => handleForget(src.id)}>
                确认移除
              </MdButton>
            ) : (
              <MdButton variant="text" size="sm" onClick={() => setConfirmForgetId(src.id)}>
                移除
              </MdButton>
            )}
          </div>
        )) : (
          <p className="uc-muted" style={{ margin: 0 }}>尚未导入任何本地 ICS 来源。</p>
        )}
      </div>
    </MdDialog>
  );
}

function TrashDialog({ open, onClose, onRestored }) {
  const [hiddenItems, setHiddenItems] = useState([]);
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');

  const loadTrash = useCallback(async () => {
    setLoading(true);
    setErrorMsg('');
    try {
      const res = await campusApi('item-find');
      setHiddenItems(res.hidden ?? []);
    } catch (err) {
      setErrorMsg(err.message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (open) void loadTrash();
  }, [open, loadTrash]);

  const restore = async (id) => {
    try {
      await campusApi('item-mutate', { action: 'restore', id });
      setHiddenItems((prev) => prev.filter((x) => x.id !== id));
      onRestored?.();
    } catch (err) {
      setErrorMsg(err.message);
    }
  };

  return (
    <MdDialog
      open={open}
      onClose={onClose}
      title="已移除事项回收站"
      footer={<MdButton variant="tonal" onClick={onClose}>关闭</MdButton>}
    >
      {errorMsg ? <MdStatusBanner tone="error">{errorMsg}</MdStatusBanner> : null}
      {loading ? <p className="uc-muted">正在加载…</p> : null}
      {!loading && hiddenItems.length === 0 ? (
        <div className="uc-empty-state">
          <TrashIcon size={28} />
          <span>没有已移除或已隐藏的事项</span>
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {hiddenItems.map((item) => (
            <div key={item.id} className="uc-tool-item">
              <div style={{ minWidth: 0 }}>
                <div style={{ fontWeight: 500 }}>{item.title}</div>
                <div className="uc-muted uc-tabular" style={{ fontSize: 'var(--md-sys-typescale-body-small-size)' }}>
                  {[KIND_LABELS[item.kind] ?? item.kind, item.date].filter(Boolean).join(' · ')}
                </div>
              </div>
              <MdButton variant="tonal" size="sm" onClick={() => void restore(item.id)}>
                恢复
              </MdButton>
            </div>
          ))}
        </div>
      )}
    </MdDialog>
  );
}
