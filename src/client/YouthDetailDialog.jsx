import React, { useEffect, useRef, useState } from 'react';
import { campusApi, shClock, shIsoDate } from './api.mjs';
import { ChevronLeftIcon } from './icons.jsx';
import { MdBadge, MdButton, MdDialog, MdStatusBanner, SafeLink } from './ui.jsx';
import { YOUTH_SIGNUP_LINK } from '../result-links.mjs';
import { formatYouthQuota, formatYouthTimeText, formatYouthTimeWindow } from './youth-format.mjs';

const WAITING = new Set(['reported', 'uncertain', 'busy', 'executing', 'processing']);

function quotaText(data) {
  return formatYouthQuota(data, { seriesFallback: '名额见各场次', unlimitedFallback: '名额不限' });
}

function useDetail(itemId) {
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState(null);
  useEffect(() => {
    if (!itemId) return;
    const controller = new AbortController();
    const accept = value => {
      if (!controller.signal.aborted) setResult({ itemId, attempt, ...value });
    };
    campusApi('youth-detail', { itemId }, controller.signal).then(
      data => accept(data?.state === 'ok' ? { data } : { error: data?.message || '暂时无法读取活动详情。' }),
      error => accept({ error: error.message })
    );
    return () => controller.abort();
  }, [itemId, attempt]);
  const current = result?.itemId === itemId && result?.attempt === attempt ? result : null;
  return { ...current, loading: !current, retry: () => setAttempt(value => value + 1) };
}

function SlotList({ children, onSelect, buttonRefs }) {
  return (
    <div className="uc-youth-series-list" aria-label="系列活动场次">
      {children.map(child => (
        <button key={child.id} type="button" className="uc-youth-series-row"
          ref={el => { if (el) buttonRefs.current.set(child.id, el); else buttonRefs.current.delete(child.id); }}
          onClick={() => onSelect(child)}>
          <span className="uc-youth-series-title">{child.title}</span>
          <span className="uc-youth-series-meta uc-muted uc-tabular">{[
            formatYouthTimeWindow(child.holdStart, child.holdEnd) || '举办时间待公布', child.location, quotaText(child)
          ].filter(Boolean).join(' · ')}</span>
        </button>
      ))}
    </div>
  );
}

function nextSlot(children) {
  const now = Date.now();
  const current = `${shIsoDate(now)} ${shClock(now)}`;
  let next = '';
  for (const child of children ?? []) {
    const value = formatYouthTimeText(child.holdStart);
    if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(value) && value >= current && (!next || value < next)) next = value;
  }
  return next;
}

function EventInfo({ data, registered, onSelect, buttonRefs, onRetry }) {
  const quota = quotaText(data);
  const next = data.isSeries ? nextSlot(data.children) : null;
  return (
    <>
      <div className="uc-chip-row">
        {data.module && <MdBadge tone="secondary">{data.module}</MdBadge>}
        {data.statusText && <MdBadge tone="neutral">{data.statusText}</MdBadge>}
        {data.isSeries && <MdBadge tone="tertiary">系列活动</MdBadge>}
        {registered === true && <MdBadge tone="success">已报名</MdBadge>}
        {data.hours != null && <MdBadge tone="secondary">{data.hours} 学时</MdBadge>}
      </div>
      <div className="uc-feed-meta uc-tabular">
        {next && <span>下一场：{next}</span>}
        {!data.isSeries && <span>举办：{formatYouthTimeWindow(data.holdStart, data.holdEnd) || '时间待公布'}</span>}
        {(data.applyStart || data.applyEnd) && <span>报名：{formatYouthTimeWindow(data.applyStart, data.applyEnd)}</span>}
        {!data.isSeries && data.location && <span>地点：{data.location}</span>}
        {data.organizer && <span>组织方：{data.organizer}</span>}
        {data.sponsor && data.sponsor !== data.organizer && <span>主办：{data.sponsor}</span>}
        {data.externalSponsor && <span>校外主办：{data.externalSponsor}</span>}
        {data.coOrganizer && data.coOrganizer !== data.organizer && data.coOrganizer !== data.sponsor && <span>承办：{data.coOrganizer}</span>}
        {data.activityForm ? <span>参与方式：{data.activityForm}</span> : data.participationMode && <span>参与方式：{data.participationMode === 'online' ? '线上' : '线下'}</span>}
        {data.activityLevel && <span>级别：{data.activityLevel}</span>}
        {data.tags && <span>标签：{data.tags}</span>}
        {data.registrationAudience && <span>报名范围：{data.registrationAudience}</span>}
        {quota && <span>{quota}</span>}
      </div>
      {data.imageUrl && <img className="uc-youth-detail-image" src={data.imageUrl} alt={`${data.title}的活动海报`}
        fetchPriority="low" decoding="async" referrerPolicy="no-referrer" />}
      {data.summary && <p className="uc-youth-detail-text">{data.summary}</p>}
      {data.summaryTruncated && <p className="uc-muted">说明较长，剩余内容请到青春科大查看。</p>}
      {data.cancelRuleNote && <p className="uc-youth-detail-text uc-muted">取消规则：{data.cancelRuleNote}</p>}
      {data.checkInNote && <p className="uc-youth-detail-text uc-muted">参与与考勤：{data.checkInNote}</p>}
      {data.isSeries && (data.children?.length
        ? <SlotList children={data.children} onSelect={onSelect} buttonRefs={buttonRefs} />
        : <MdStatusBanner tone="info" action={<MdButton onClick={onRetry}>重试场次</MdButton>}>暂未取得场次。</MdStatusBanner>)}
    </>
  );
}

export function YouthDetailDialog({ openSignup, activity, actionResults, registeredById, onActionResult, onClose, onVerified }) {
  const [child, setChild] = useState(null);
  const [busy, setBusy] = useState(false);
  const actionLock = useRef(false);
  const initialActionUsed = useRef(false);
  const restingFocus = useRef(null);
  const confirmBack = useRef(null);
  const prepareButton = useRef(null);
  const returnToAction = useRef(false);
  const childButtons = useRef(new Map());
  const backButton = useRef(null);
  const parent = useDetail(activity.id);
  const slot = useDetail(child?.id);
  const current = child ? slot : parent;
  const selected = child ?? activity;
  const data = current.data;
  const result = actionResults.get(selected.id);
  const ready = result?.state === 'ready';
  const waiting = WAITING.has(result?.state);
  const didRegister = registeredById.get(selected.id) ?? data?.registered;
  const action = didRegister === true ? 'cancel' : 'enroll';
  const actionText = action === 'cancel' ? '取消报名' : '报名';
  const full = data?.remainingSlots === 0 && data?.unlimited !== true;
  const form = [data?.needSignInfo && '额外报名信息', data?.marathon && '马拉松参赛资料'].filter(Boolean).join('和');
  const ask = action === 'enroll' && data?.needSignInfo && !data.marathon && !data.isSeries && !full && openSignup;
  const block = !data || data.isSeries ? '' : action === 'cancel'
    ? (data.cancelAllowed === false ? (data.cancelRuleNote || '该活动不允许取消报名。') : '')
    : ask ? '报名需额外信息。可在新对话中本人填写，核对后再确认。' : form ? `需要本人填写${form}。请在官网「报名中」按上方活动名称查找，核对场次后提交。`
      : full ? '报名名额已满。' : '';

  useEffect(() => {
    if (child) backButton.current?.focus();
    else if (restingFocus.current) childButtons.current.get(restingFocus.current)?.focus();
  }, [child]);
  useEffect(() => {
    if (ready) confirmBack.current?.focus();
    else if (returnToAction.current) {
      returnToAction.current = false;
      prepareButton.current?.focus();
    }
  }, [ready]);

  useEffect(() => {
    if (!activity.initialAction || !data || initialActionUsed.current) return;
    initialActionUsed.current = true;
    if (activity.initialAction === action && !block && !data.isSeries && !waiting && !ready) {
      void runAction('youth-prepare', { action, itemId: selected.id });
    }
  }, [data]);

  const remember = next => onActionResult(selected.id, next);

  async function runAction(op, input) {
    if (actionLock.current) return;
    actionLock.current = true;
    setBusy(true);
    try {
      const next = await campusApi(op, input);
      remember(next);
      if (next?.state === 'verified' && result?.state !== 'verified') onVerified?.();
    } catch (error) {
      const planId = input.planId;
      remember(planId
        ? { ...result, state: 'uncertain', message: '连接中断，尚不能确定校方是否收到请求。请先核对状态，不要重复提交。' }
        : { state: 'failure', message: error.message });
    } finally {
      actionLock.current = false;
      setBusy(false);
    }
  }

  async function startSignup() {
    if (actionLock.current) return;
    actionLock.current = true;
    setBusy(true);
    try { await openSignup(selected.id); onClose(); }
    catch { remember({state:'failure', message:'未能打开报名对话，请稍后重试或在官网填写。'}); }
    finally { actionLock.current = false; setBusy(false); }
  }

  const goBack = () => {
    if (ready) { returnToAction.current = true; remember(null); }
    else if (child) { restingFocus.current = child.id; setChild(null); }
  };
  const close = () => { if (!actionLock.current) onClose(); };
  return (
    <MdDialog open onClose={close} closedBy={busy ? 'none' : 'closerequest'} size="lg"
      title={ready ? (result.action === 'cancel' ? '确认取消报名' : '确认报名') : data?.title || selected.title || '二课活动详情'}
      footer={
        <>
          {ready ? <>
            <MdButton buttonRef={confirmBack} variant="text" disabled={busy} onClick={goBack}>返回详情</MdButton>
            <MdButton variant="filled" disabled={busy} onClick={() => void runAction('youth-confirm', { planId: result.planId, digest: result.digest })}>
              {busy ? '正在提交…' : result.action === 'cancel' ? '确认取消报名' : '确认报名'}
            </MdButton>
          </> : <>
            {waiting && result.planId ? <MdButton variant="tonal" disabled={busy}
              onClick={() => void runAction('youth-status', { planId: result.planId })}>核对状态</MdButton>
              : ask ? <MdButton variant="filled" disabled={busy} onClick={startSignup}>在 AI 对话中填写报名信息</MdButton>
              : data && !data.isSeries && !block && (
                <MdButton buttonRef={prepareButton} variant="tonal" disabled={busy}
                  onClick={() => void runAction('youth-prepare', { action, itemId: selected.id })}>
                  {busy ? '正在核对…' : didRegister == null ? '核对报名状态' : actionText}
                </MdButton>
              )}
            <MdButton variant="text" disabled={busy} onClick={close}>关闭</MdButton>
          </>}
        </>
      }>
      {ready ? <>
        <strong>{result.plan.title}</strong>
        <div className="uc-feed-meta uc-tabular">{[
          formatYouthTimeWindow(result.plan.holdStart, result.plan.holdEnd), result.plan.location, result.plan.organizer
        ].filter(Boolean).join(' · ')}</div>
        <p className="uc-muted">确认后会向青春科大提交，并核对校方记录。</p>
      </> : <>
        {child && <MdButton buttonRef={backButton} variant="text" size="sm" icon={<ChevronLeftIcon size={16} />} disabled={busy} onClick={goBack}>
          返回系列
        </MdButton>}
        {current.loading && <p className="uc-muted" role="status">正在读取官方活动详情…</p>}
        {current.error && <MdStatusBanner tone="error" action={<MdButton onClick={current.retry}>重试</MdButton>}>{current.error}</MdStatusBanner>}
        {data && <EventInfo data={data} registered={didRegister} onSelect={setChild} buttonRefs={childButtons} onRetry={current.retry} />}
        {block && <p className="uc-muted">{block}</p>}
        {form && !data.isSeries && action === 'enroll' && <SafeLink href={YOUTH_SIGNUP_LINK.url}>{YOUTH_SIGNUP_LINK.label}</SafeLink>}
        {(waiting || result?.message) && <MdStatusBanner tone={waiting ? 'warning' : result.state === 'verified' ? 'success' : 'info'}>
          {result.message || '校方结果待核实，请先核对状态，不要重复提交。'}
        </MdStatusBanner>}
      </>}
    </MdDialog>
  );
}
