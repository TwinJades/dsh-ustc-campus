import React, { useCallback, useEffect, useRef, useState } from 'react';
import { campusApi } from './api.mjs';
import { ChevronLeftIcon, ChevronRightIcon, CloseIcon, SearchIcon } from './icons.jsx';
import { MdBadge, MdButton, MdDialog, MdIconButton, MdSegmentedButton, MdStatusBanner } from './ui.jsx';

const PAGE_SIZE = 20;
const CREDIT_PAGE_SIZE = 20;
const MAX_PAGE = 50;
const KEYWORD_MAX = 100;

const TABS = Object.freeze([
  { value: 'enrolling', label: '报名中' },
  { value: 'ended', label: '已结束' },
  { value: 'enrolled', label: '我的二课' },
  { value: 'credits', label: '五育学时' }
]);

const MODULES = Object.freeze(['德', '智', '体', '美', '劳']);

/* Official list fields, in display order: [field, pair field or null, label]. */
const LIST_FIELDS = Object.freeze([
  ['holdStart', 'holdEnd', '举办'],
  ['applyStart', 'applyEnd', '报名'],
  ['location', null, '地点'],
  ['organizer', null, '主办'],
  ['module', null, '模块']
]);

const SMALL_TEXT = { fontSize: 'var(--md-sys-typescale-body-small-size)' };
const COLUMN = { display: 'flex', flexDirection: 'column', gap: 10 };
const PLAIN_LIST = { listStyle: 'none', margin: 0, padding: 0 };
const ROW = { ...COLUMN, padding: '10px 12px' };

function positiveInt(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : 0;
}

function timeText(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  const match = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})/.exec(text);
  return match ? `${match[1]} ${match[2]}` : text;
}

function timeWindow(start, end) {
  const from = timeText(start);
  const to = timeText(end);
  if (!from || !to || from === to) return from || to;
  return from.slice(0, 10) === to.slice(0, 10) ? `${from} – ${to.slice(11)}` : `${from} – ${to}`;
}

function quotaText(item) {
  if (item.isSeries) return '各场次为准';
  const unit = item.unit === 'team' ? '队' : '人';
  const parts = [];
  if (item.enrollmentRatio) parts.push(`报名 ${item.enrollmentRatio}${unit}`);
  if (Number.isSafeInteger(item.remainingSlots) && item.remainingSlots >= 0) parts.push(`余 ${item.remainingSlots}${unit}`);
  if (!parts.length && item.unlimited === true) parts.push('不限');
  return parts.join(' · ');
}

function totalPagesOf(total, pageSize) {
  const size = positiveInt(pageSize) || PAGE_SIZE;
  return Math.max(1, Math.min(MAX_PAGE, Math.ceil((total || 1) / size)));
}

/** Latest-wins read: only the request still holding the controller may publish; abort drops stale work. */
function useLatestRead() {
  const [snapshot, setSnapshot] = useState(null);
  const controllerRef = useRef(null);

  const cancel = useCallback(() => {
    controllerRef.current?.abort();
    controllerRef.current = null;
  }, []);

  const run = useCallback((key, request) => {
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    setSnapshot({ key, loading: true });
    request(controller.signal).then(
      value => { if (controllerRef.current === controller) setSnapshot({ key, value }); },
      error => { if (controllerRef.current === controller) setSnapshot({ key, error: error.message }); }
    );
  }, []);

  return { snapshot, run, cancel };
}

function Pager({ label, total, page, totalPages, onPage }) {
  return (
    <nav className="uc-pagination" aria-label={label}>
      <span className="uc-pagination-info uc-muted uc-tabular">共 {total} 条 · 第 {page} / {totalPages} 页</span>
      <div className="uc-pagination-controls">
        <MdButton variant="outlined" size="sm" icon={<ChevronLeftIcon size={15} />} disabled={page <= 1} onClick={() => onPage(page - 1)}>
          上一页
        </MdButton>
        <MdButton variant="outlined" size="sm" disabled={page >= totalPages} onClick={() => onPage(page + 1)}>
          下一页
          <ChevronRightIcon size={15} />
        </MdButton>
      </div>
    </nav>
  );
}

function ActivityRow({ item, onOpen }) {
  const quota = quotaText(item);
  const registered = item.registered === true;
  return (
    <li className="uc-tool-item" style={ROW}>
      <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 10 }}>
        <MdButton
          variant="text"
          style={{ height: 'auto', minHeight: 40, justifyContent: 'flex-start', padding: '8px 12px', textAlign: 'start', whiteSpace: 'normal', lineHeight: 1.4 }}
          onClick={() => onOpen(item)}
        >
          {item.title}
        </MdButton>
        <MdBadge tone={registered ? 'success' : 'neutral'}>
          {registered ? '已报名' : item.statusText || '状态未提供'}
        </MdBadge>
      </div>
      <div className="uc-feed-meta uc-tabular">
        {LIST_FIELDS.map(([start, end, label]) => {
          if (start === 'holdStart' && item.isSeries) return <span key={start}>举办：见各场次</span>;
          const text = end ? timeWindow(item[start], item[end]) : item[start];
          return <span key={start}>{label}：{text || '未提供'}</span>;
        })}
        <span>学时：{item.hours != null ? item.hours : '未提供'}</span>
        <span>名额：{quota || '未提供'}</span>
      </div>
      {item.holdTimeNote && <div className="uc-muted" style={SMALL_TEXT}>{item.holdTimeNote}</div>}
    </li>
  );
}

function ActivityList({ value, onPage, onOpen }) {
  const total = positiveInt(value.total);
  const items = Array.isArray(value.items) ? value.items : [];
  return (
    <div style={COLUMN}>
      <MdStatusBanner tone="info">名额与余量来自青春科大列表缓存，以活动详情和官方校验为准。</MdStatusBanner>
      {items.length > 0 ? (
        <>
          <ul className="uc-feed-list" style={PLAIN_LIST}>
            {items.map(item => <ActivityRow key={item.id} item={item} onOpen={onOpen} />)}
          </ul>
          <Pager label="二课活动分页" total={total} page={value.page} totalPages={totalPagesOf(total, value.pageSize)} onPage={onPage} />
        </>
      ) : (
        <div className="uc-surface-card uc-empty-state">没有符合条件的活动。</div>
      )}
    </div>
  );
}

function Field({ label, value }) {
  return (
    <>
      <dt className="uc-muted">{label}</dt>
      <dd style={{ margin: 0 }}>{value ?? '官方未提供'}</dd>
    </>
  );
}

function CreditSummary({ value }) {
  return (
    <div className="uc-surface-card uc-surface-card--outlined" style={COLUMN}>
      <strong>五育学时汇总</strong>
      <dl className="uc-tabular" style={{ margin: 0, display: 'grid', gridTemplateColumns: 'max-content 1fr', gap: '4px 14px' }}>
        <Field label="总学时" value={value.totalHours ?? null} />
        <Field label="星级评分（满分 5）" value={value.averageRatingOutOf5 ?? null} />
        {MODULES.map(name => (
          <Field
            key={name}
            label={`${name}（学时 · 评分${value.moduleActivities?.[name] != null ? ' · 活动' : ''}）`}
            value={[
              value.moduleHours?.[name] != null ? `${value.moduleHours[name]} 学时` : '学时未提供',
              value.moduleScores?.[name] != null ? `${value.moduleScores[name]} 分` : '评分未提供',
              value.moduleActivities?.[name] != null ? `${value.moduleActivities[name]} 项` : null
            ].filter(Boolean).join(' · ')}
          />
        ))}
      </dl>
      <span className="uc-muted" style={SMALL_TEXT}>学时与评分为青春科大官方汇总值，以官方页面为准。</span>
    </div>
  );
}

function CreditsView({ value, onPage }) {
  const items = Array.isArray(value.creditItems) ? value.creditItems : [];
  const attendance = Array.isArray(value.attendanceRecords) ? value.attendanceRecords : [];
  const attendanceTotal = positiveInt(value.attendanceTotal);
  return (
    <div style={COLUMN}>
      <CreditSummary value={value} />
      <section style={COLUMN} aria-label="学时明细">
        <strong>学时明细</strong>
        {items.length > 0 ? (
          <ul className="uc-feed-list" style={PLAIN_LIST}>
            {items.map((entry, index) => (
              <li key={`${entry.module}-${entry.itemName}-${index}`} className="uc-tool-item uc-tabular" style={{ ...COLUMN, gap: 2 }}>
                <span>{entry.itemName}</span>
                <span className="uc-muted" style={SMALL_TEXT}>
                  {entry.module || '模块未提供'} · {entry.hours != null ? `${entry.hours} 学时` : '学时未提供'}
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <div className="uc-surface-card uc-empty-state">官方未返回学时明细。</div>
        )}
        {value.creditItemsTruncated ? <span className="uc-muted" style={SMALL_TEXT}>明细较多，这里只列出前 100 条。</span> : null}
      </section>
      <section style={COLUMN} aria-label="志愿签到记录">
        <strong>志愿签到记录</strong>
        {value.attendanceState === 'ok' && attendance.length > 0 ? (
          <>
            <ul className="uc-feed-list" style={PLAIN_LIST}>
              {attendance.map((record, index) => (
                <li key={record.id ?? `${record.itemName}-${index}`} className="uc-tool-item uc-tabular" style={{ ...COLUMN, gap: 2 }}>
                  <span>{record.itemName}</span>
                  <span className="uc-muted" style={SMALL_TEXT}>
                    {record.createTime ? `记录于 ${record.createTime} · ` : ''}
                    签到 {record.signInTime || '未提供'} · 签退 {record.signOutTime || '未提供'} · {record.conversionStatus || '状态未提供'}
                  </span>
                </li>
              ))}
            </ul>
            <Pager
              label="志愿签到记录分页"
              total={attendanceTotal}
              page={value.attendancePage}
              totalPages={totalPagesOf(attendanceTotal, value.attendancePageSize)}
              onPage={onPage}
            />
          </>
        ) : (
          <div className="uc-surface-card uc-empty-state">
            {value.attendanceState === 'unavailable' ? '官方未返回可用的签到记录。' : '暂无志愿签到记录。'}
            {value.attendanceNote ? ` ${value.attendanceNote}` : ''}
          </div>
        )}
      </section>
    </div>
  );
}

/** Shows loading, the official failure message with retry, or the readable result for the current key only. */
function ReadState({ snapshot, fallback, onRetry, children }) {
  if (!snapshot || snapshot.loading) return <span className="uc-muted" role="status">正在读取…</span>;
  if (snapshot.error || snapshot.value?.state !== 'ok') {
    return (
      <MdStatusBanner tone="warning" action={<MdButton onClick={onRetry}>重试</MdButton>}>
        {snapshot.error || snapshot.value?.message || fallback}
      </MdStatusBanner>
    );
  }
  return children(snapshot.value);
}

export function YouthActivities({ onOpenDetail, revision }) {
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState('enrolling');
  const [keywordInput, setKeywordInput] = useState('');
  const [keyword, setKeyword] = useState('');
  const [page, setPage] = useState(1);
  const [creditsPage, setCreditsPage] = useState(1);
  const [attempt, setAttempt] = useState(0);

  const listRead = useLatestRead();
  const creditsRead = useLatestRead();
  const { run: runList, cancel: cancelList } = listRead;
  const { run: runCredits, cancel: cancelCredits } = creditsRead;

  const creditsVisible = tab === 'credits';
  const listKey = `${tab}|${keyword}|${page}|${attempt}|${revision}`;
  const creditsKey = `${creditsPage}|${attempt}|${revision}`;

  useEffect(() => {
    if (!open) {
      cancelList();
      cancelCredits();
      return;
    }
    if (creditsVisible) {
      cancelList();
      runCredits(creditsKey, signal => campusApi('youth-credits', { page: creditsPage, pageSize: CREDIT_PAGE_SIZE }, signal));
    } else {
      cancelCredits();
      runList(listKey, signal => campusApi('youth-list', { mode: tab, page, pageSize: PAGE_SIZE, keyword }, signal));
    }
  }, [open, creditsVisible, listKey, creditsKey, creditsPage, page, tab, keyword, runList, runCredits, cancelList, cancelCredits]);

  const close = useCallback(() => setOpen(false), []);
  const retry = useCallback(() => setAttempt(value => value + 1), []);
  const selectTab = useCallback((value) => {
    setTab(value);
    setPage(1);
    setCreditsPage(1);
  }, []);

  function submitKeyword(event) {
    event.preventDefault();
    const next = keywordInput.trim().slice(0, KEYWORD_MAX);
    setKeywordInput(next);
    setKeyword(next);
    setPage(1);
  }

  function clearKeyword() {
    setKeywordInput('');
    setKeyword('');
    setPage(1);
  }

  return (
    <>
      <MdButton onClick={() => setOpen(true)}>二课</MdButton>
      <MdDialog open={open} onClose={close} size="lg" title="第二课堂">
        <div style={{ overflowX: 'auto' }}>
          <MdSegmentedButton options={TABS} value={tab} onChange={selectTab} ariaLabel="二课列表" />
        </div>

        {creditsVisible ? (
          <ReadState
            snapshot={listOr(creditsRead.snapshot, creditsKey)}
            fallback="暂时无法读取二课学时记录，请稍后重试。"
            onRetry={retry}
          >
            {value => <CreditsView value={value} onPage={setCreditsPage} />}
          </ReadState>
        ) : (
          <>
            <form className="uc-search-bar" onSubmit={submitKeyword} role="search">
              <SearchIcon size={17} />
              <input
                type="search"
                aria-label="搜索二课活动"
                placeholder="搜索活动名称…"
                maxLength={KEYWORD_MAX}
                value={keywordInput}
                onChange={(event) => setKeywordInput(event.target.value)}
              />
              {keywordInput ? (
                <MdIconButton label="清除搜索" onClick={clearKeyword} style={{ width: 28, height: 28 }}>
                  <CloseIcon size={15} />
                </MdIconButton>
              ) : null}
              <MdIconButton type="submit" label="搜索二课活动" style={{ width: 32, height: 32 }}>
                <SearchIcon size={17} />
              </MdIconButton>
            </form>
            <ReadState
              snapshot={listOr(listRead.snapshot, listKey)}
              fallback="暂时无法读取青春科大活动列表，请稍后重试。"
              onRetry={retry}
            >
              {value => <ActivityList value={value} onPage={setPage} onOpen={onOpenDetail} />}
            </ReadState>
          </>
        )}
      </MdDialog>
    </>
  );
}

function listOr(snapshot, key) {
  return snapshot?.key === key ? snapshot : null;
}

