import React, { useEffect, useId, useRef, useState } from 'react';
import { campusApi, campusUploadYouthWork, shClock, shIsoDate } from './api.mjs';
import { MdButton, MdDialog, MdStatusBanner, SafeLink } from './ui.jsx';

const MAX_FILES = 10;
const MAX_TOTAL_BYTES = 300 * 1024 * 1024;
const MAX_NAME_LENGTH = 100;
const WAITING_STATES = new Set(['reported', 'uncertain', 'busy', 'executing', 'processing', 'pending']);
const ORIGINALITY_WARNING = '请确认该作品由本人原创完成，未抄袭他人，也未重复使用或重复提交此前已提交过的作品；因原创性或作品复用产生的问题由本人负责。';

function itemIdOf(item) {
  if (!item || typeof item.id !== 'string') return '';
  return item.id.startsWith('youth_') ? item.id.slice('youth_'.length) : item.id;
}

function normalizeExtensions(value) {
  if (!Array.isArray(value)) return [];
  return [...new Set(
    value
      .map(entry => String(entry ?? '').trim().replace(/^\.+/, '').toLowerCase())
      .filter(Boolean)
  )];
}

function extensionOf(name) {
  const text = String(name ?? '');
  const index = text.lastIndexOf('.');
  return index > 0 && index < text.length - 1 ? text.slice(index + 1).toLowerCase() : '';
}

function formatSize(bytes) {
  const size = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KiB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MiB`;
}

function validateDraft(worksName, files, allowedExtensions) {
  const name = String(worksName ?? '').trim();
  if (name.length < 1 || name.length > MAX_NAME_LENGTH) {
    return '请填写 1–100 个字符的作品名称。';
  }
  const list = Array.from(files ?? []);
  if (list.length < 1 || list.length > MAX_FILES) {
    return `请选择 1–${MAX_FILES} 个作品文件。`;
  }
  const seen = new Set();
  for (const file of list) {
    const key = String(file?.name ?? '').toLowerCase();
    if (!key) return '作品文件名无效。';
    if (seen.has(key)) return `作品文件名不能重复：${file?.name ?? ''}`;
    seen.add(key);
  }
  const total = list.reduce((sum, file) => sum + (Number.isFinite(file?.size) ? file.size : 0), 0);
  if (total > MAX_TOTAL_BYTES) {
    return '作品文件总计不能超过 300 MiB。';
  }
  for (const file of list) {
    if (!file.size) return '不能上传空文件。';
    const ext = extensionOf(file?.name);
    if (allowedExtensions.length) {
      if (!ext || !allowedExtensions.includes(ext)) {
        return `仅支持 ${allowedExtensions.join('、')} 格式：${file?.name ?? ''}`;
      }
    } else if (!ext) {
      return `无法识别文件格式：${file?.name ?? ''}`;
    }
  }
  return null;
}

function validateForm(worksName, files, allowedExtensions, edit, existing, retainExisting) {
  if (!edit) return validateDraft(worksName, files, allowedExtensions);
  const name = String(worksName ?? '').trim();
  if (name.length < 1 || name.length > MAX_NAME_LENGTH) {
    return '请填写 1–100 个字符的作品名称。';
  }
  if (!retainExisting) return validateDraft(worksName, files, allowedExtensions);
  const existingName = String(existing?.worksName ?? '').trim();
  if (!existingName) return '原作品信息不完整，请重新核对。';
  if (name === existingName) {
    return '作品没有改动，请修改作品名称或选择替换全部附件。';
  }
  const filenames = Array.isArray(existing?.filenames)
    ? existing.filenames.filter(entry => typeof entry === 'string' && entry.trim())
    : [];
  if (filenames.length < 1) return '未找到原作品附件，无法保留，请选择替换全部附件。';
  if (filenames.length > MAX_FILES) return '原作品附件数量超出限制，请选择替换全部附件。';
  if (allowedExtensions.length) {
    for (const filename of filenames) {
      const ext = extensionOf(filename);
      if (!ext || !allowedExtensions.includes(ext)) {
        return `原附件格式不符合当前要求，请选择替换全部附件：${filename}`;
      }
    }
  }
  return null;
}

function resultFallbackMessage(result) {
  if (result?.state === 'verified') return '校方已核实提交成功。';
  if (result?.state === 'already_submitted') return '该项目已有作品，请先查看作品，再明确选择修改。';
  if (result?.state === 'reported') return '校方已回复受理，尚未在官方作品记录中复查，请先核对状态，不要重复提交。';
  if (isAmbiguousResult(result)) return '提交结果尚未确认，请先核对状态，不要重复提交。';
  return '作品提交未完成。';
}

function isAmbiguousResult(result) {
  if (!result || result.state === 'verified') return false;
  if (WAITING_STATES.has(result.state)) return true;
  return result.requestSent !== false;
}

function focusSafely(ref) {
  const node = ref?.current;
  if (!node || typeof node.focus !== 'function') return;
  try {
    node.focus({ preventScroll: true });
  } catch {
    /* focus can fail if the button was unmounted between render and effect */
  }
}

export function YouthWorkDialog({ item, mode = 'create', onClose, onVerified }) {
  const initialMode = mode === 'view' ? 'view' : 'create';
  const targetKey = `${item?.id ?? ''}|${initialMode}`;
  const [attempt, setAttempt] = useState(0);
  const [modeState, setModeState] = useState(() => ({ targetKey, mode: initialMode }));
  const requestMode = modeState.targetKey === targetKey ? modeState.mode : initialMode;
  const [prepare, setPrepare] = useState({ state: 'idle' });
  const [worksName, setWorksName] = useState('');
  const [files, setFiles] = useState([]);
  const [replaceFiles, setReplaceFiles] = useState(false);
  const [reviewing, setReviewing] = useState(false);
  const [formError, setFormError] = useState('');
  const [result, setResult] = useState(null);
  const [statusError, setStatusError] = useState('');
  const [busy, setBusy] = useState(false);
  const sessionRef = useRef(0);
  const lockRef = useRef(false);
  const verifiedRef = useRef(false);
  const reviewBackRef = useRef(null);
  const resultActionRef = useRef(null);
  const nameId = useId();
  const filesId = useId();
  const formErrorId = useId();

  useEffect(() => {
    setModeState(previous => (
      previous.targetKey === targetKey && previous.mode === initialMode
        ? previous
        : { targetKey, mode: initialMode }
    ));
  }, [targetKey, initialMode]);

  useEffect(() => {
    const session = ++sessionRef.current;
    lockRef.current = false;
    verifiedRef.current = false;
    setWorksName('');
    setFiles([]);
    setReplaceFiles(false);
    setReviewing(false);
    setFormError('');
    setResult(null);
    setStatusError('');
    setBusy(false);
    if (!item) {
      setPrepare({ state: 'idle' });
      return undefined;
    }
    const itemId = itemIdOf(item);
    if (!itemId) {
      setPrepare({
        state: 'blocked',
        blockedState: 'invalid',
        message: '无法识别这项二课作品活动。'
      });
      return undefined;
    }
    setPrepare({ state: 'loading' });
    const controller = new AbortController();
    campusApi('youth-work-prepare', { itemId, mode: requestMode }, controller.signal).then(
      data => {
        if (controller.signal.aborted || session !== sessionRef.current) return;
        if (data?.state === 'ready' && typeof data.planId === 'string' && data.planId) {
          if (data.mode === 'edit') {
            setWorksName(typeof data.existing?.worksName === 'string' ? data.existing.worksName : '');
          }
          setPrepare({ ...data, state: 'ready' });
        } else if (data?.state === 'view') {
          setPrepare({ ...data, state: 'view' });
        } else if (data?.planId && (data.state === 'verified' || WAITING_STATES.has(data.state))) {
          setResult(data);
          setPrepare({ state: 'settled' });
        } else {
          setPrepare({
            state: 'blocked',
            blockedState: typeof data?.state === 'string' ? data.state : 'blocked',
            reason: typeof data?.reason === 'string' ? data.reason : '',
            message: typeof data?.message === 'string' && data.message.trim()
              ? data.message
              : '暂时无法准备作品提交。'
          });
        }
      },
      error => {
        if (controller.signal.aborted || session !== sessionRef.current) return;
        setPrepare({
          state: 'error',
          message: typeof error?.message === 'string' && error.message
            ? error.message
            : '暂时无法准备作品提交。'
        });
      }
    );
    return () => controller.abort();
  }, [item?.id, initialMode, requestMode, attempt]);

  useEffect(() => {
    if (reviewing && !result) focusSafely(reviewBackRef);
  }, [reviewing, result]);

  useEffect(() => {
    if (result) focusSafely(resultActionRef);
  }, [result]);

  const active = Boolean(item);
  const isView = prepare?.state === 'view';
  const ready = prepare?.state === 'ready' && typeof prepare?.planId === 'string' && Boolean(prepare.planId);
  const isEdit = ready && prepare?.mode === 'edit';
  const allowedExtensions = normalizeExtensions(prepare?.extensions);
  const planTitle = (typeof prepare?.title === 'string' && prepare.title.trim()) || item?.title || '';
  const existing = prepare?.existing && typeof prepare.existing === 'object' ? prepare.existing : {};
  const existingFilenames = Array.isArray(existing.filenames)
    ? existing.filenames.filter(name => typeof name === 'string' && name)
    : [];
  const trimmedName = worksName.trim();
  const totalBytes = files.reduce((sum, file) => sum + (Number.isFinite(file?.size) ? file.size : 0), 0);
  const verified = result?.state === 'verified';
  const ambiguous = Boolean(result) && !verified && isAmbiguousResult(result);
  const definiteFailure = Boolean(result) && !verified && !ambiguous;
  const activePlanId = result?.planId || (ready ? prepare.planId : '');
  const canResubmit = definiteFailure && result?.state === 'failed' && ready;
  const cutoff = Number.isFinite(prepare?.workCutoff) ? prepare.workCutoff : null;
  const officialLink = item?.url
    ? <SafeLink href={item.url}>前往青春科大查看作品</SafeLink>
    : null;

  function switchMode(nextMode) {
    if (busy || lockRef.current) return;
    setResult(null);
    setStatusError('');
    setFormError('');
    setReviewing(false);
    setFiles([]);
    setWorksName('');
    setReplaceFiles(false);
    setPrepare({ state: 'loading' });
    setModeState({ targetKey, mode: nextMode });
  }

  function recheck() {
    if (busy || lockRef.current) return;
    setResult(null);
    setStatusError('');
    setFormError('');
    setReviewing(false);
    setPrepare({ state: 'loading' });
    setAttempt(value => value + 1);
  }

  function acceptResult(next, fallbackPlanId, session) {
    if (session !== sessionRef.current) return;
    let entry;
    if (next && typeof next === 'object') {
      entry = { ...next };
    } else {
      entry = { state: 'failed', message: '校方未返回有效结果。', requestSent: true };
    }
    if (typeof entry.state !== 'string' || !entry.state) entry.state = 'failed';
    if (!entry.planId && fallbackPlanId) entry.planId = fallbackPlanId;
    if (entry.state === 'verified' && !verifiedRef.current) {
      verifiedRef.current = true;
      onVerified?.();
    }
    setResult(entry);
  }

  function close() {
    if (busy || lockRef.current) return;
    onClose?.();
  }

  function draftError() {
    const retain = isEdit && !replaceFiles;
    return validateForm(worksName, files, allowedExtensions, isEdit, existing, retain);
  }

  function startReview() {
    if (busy || lockRef.current || !ready || result) return;
    const error = draftError();
    if (error) {
      setFormError(error);
      return;
    }
    setFormError('');
    setReviewing(true);
  }

  function backToEdit() {
    if (busy || lockRef.current) return;
    setResult(null);
    setStatusError('');
    setFormError('');
    setReviewing(false);
  }

  async function submitWork() {
    if (busy || lockRef.current || result || !ready) return;
    const name = worksName.trim();
    const retain = isEdit && !replaceFiles;
    const error = validateForm(worksName, files, allowedExtensions, isEdit, existing, retain);
    if (error) {
      setFormError(error);
      setReviewing(false);
      return;
    }
    const session = sessionRef.current;
    const planId = prepare.planId;
    lockRef.current = true;
    setBusy(true);
    setStatusError('');
    try {
      const form = new FormData();
      form.append('op', 'youth-work-submit');
      form.append('confirmed', 'true');
      form.append('planId', planId);
      form.append('worksName', name);
      if (retain) {
        form.append('retainExisting', 'true');
      } else {
        for (const file of files) form.append('files', file);
      }
      const next = await campusUploadYouthWork(form);
      acceptResult(next, planId, session);
    } catch (err) {
      if (session === sessionRef.current) {
        const detail = typeof err?.message === 'string' && err.message ? `${err.message} ` : '';
        setResult({
          state: 'uncertain',
          planId,
          requestSent: true,
          message: `${detail}提交结果尚未确认，请先核对状态，不要重复提交。`
        });
      }
    } finally {
      if (session === sessionRef.current) {
        lockRef.current = false;
        setBusy(false);
      }
    }
  }

  async function checkStatus() {
    if (busy || lockRef.current || !activePlanId) return;
    const session = sessionRef.current;
    const planId = activePlanId;
    lockRef.current = true;
    setBusy(true);
    setStatusError('');
    try {
      const next = await campusApi('youth-work-status', { planId });
      acceptResult(next, planId, session);
    } catch (err) {
      if (session === sessionRef.current) {
        setStatusError(typeof err?.message === 'string' && err.message
          ? err.message
          : '暂时无法核对提交状态。');
      }
    } finally {
      if (session === sessionRef.current) {
        lockRef.current = false;
        setBusy(false);
      }
    }
  }

  const activityInfo = (
    <div className="uc-feed-meta uc-tabular">
      <span>活动：{planTitle}</span>
      {cutoff !== null ? (
        <span>作品截止：{shIsoDate(cutoff)} {shClock(cutoff)}</span>
      ) : item?.deadlineLabel || item?.date ? (
        <span>{[item?.deadlineLabel, item?.date, Number.isFinite(item?.start) && shClock(item.start)].filter(Boolean).join(' ')}</span>
      ) : null}
    </div>
  );

  const fileList = files.length ? (
    <ul role="list" style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 6 }}>
      {files.map((file, index) => (
        <li key={`${file?.name ?? 'file'}-${index}`} style={{ display: 'flex', justifyContent: 'space-between', gap: 12 }}>
          <span style={{ overflowWrap: 'anywhere' }}>{file?.name}</span>
          <span className="uc-muted uc-tabular">{formatSize(file?.size)}</span>
        </li>
      ))}
    </ul>
  ) : null;

  const existingFileList = existingFilenames.length ? (
    <ul role="list" style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 6 }}>
      {existingFilenames.map((name, index) => (
        <li key={`${name}-${index}`} style={{ overflowWrap: 'anywhere' }}>{name}</li>
      ))}
    </ul>
  ) : null;

  let footer = null;
  if (active) {
    if (result) {
      if (verified) {
        footer = <MdButton buttonRef={resultActionRef} variant="tonal" disabled={busy} onClick={close}>关闭</MdButton>;
      } else if (ambiguous) {
        footer = (
          <>
            {activePlanId ? (
              <MdButton buttonRef={resultActionRef} variant="tonal" disabled={busy} onClick={() => void checkStatus()}>
                {busy ? '正在核对…' : '核对状态'}
              </MdButton>
            ) : null}
            <MdButton buttonRef={activePlanId ? undefined : resultActionRef} variant="text" disabled={busy} onClick={close}>关闭</MdButton>
          </>
        );
      } else if (canResubmit) {
        footer = (
          <>
            <MdButton buttonRef={resultActionRef} variant="text" disabled={busy} onClick={backToEdit}>返回修改</MdButton>
            <MdButton variant="tonal" disabled={busy} onClick={close}>关闭</MdButton>
          </>
        );
      } else {
        footer = (
          <>
            <MdButton buttonRef={resultActionRef} variant="tonal" disabled={busy} onClick={recheck}>重新核对</MdButton>
            <MdButton variant="text" disabled={busy} onClick={close}>关闭</MdButton>
          </>
        );
      }
    } else if (isView) {
      footer = (
        <>
          <MdButton variant="text" disabled={busy} onClick={close}>关闭</MdButton>
          {prepare.canEdit ? (
            <MdButton variant="filled" disabled={busy} onClick={() => switchMode('edit')}>修改作品</MdButton>
          ) : null}
        </>
      );
    } else if (ready && reviewing) {
      footer = (
        <>
          <MdButton buttonRef={reviewBackRef} variant="text" disabled={busy} onClick={backToEdit}>返回修改</MdButton>
          <MdButton variant="filled" disabled={busy} onClick={() => void submitWork()}>
            {busy ? '正在提交…' : isEdit ? '确认覆盖并重新提交' : '确认提交作品'}
          </MdButton>
        </>
      );
    } else if (ready) {
      footer = (
        <>
          <MdButton variant="text" disabled={busy} onClick={close}>取消</MdButton>
          <MdButton variant="filled" disabled={busy} onClick={startReview}>核对提交内容</MdButton>
        </>
      );
    } else if (prepare?.state === 'blocked' || prepare?.state === 'error') {
      footer = (
        <>
          {prepare?.blockedState === 'already_submitted' ? (
            <MdButton variant="tonal" disabled={busy} onClick={() => switchMode('view')}>查看作品</MdButton>
          ) : null}
          {prepare?.state === 'blocked' ? (
            <MdButton variant="text" disabled={busy} onClick={recheck}>重新核对</MdButton>
          ) : null}
          <MdButton variant="tonal" disabled={busy} onClick={close}>关闭</MdButton>
        </>
      );
    } else {
      footer = <MdButton variant="tonal" disabled={busy} onClick={close}>关闭</MdButton>;
    }
  }

  let dialogTitle = '提交二课作品';
  if (isView && !result) {
    dialogTitle = '查看二课作品';
  } else if (result) {
    dialogTitle = isEdit ? '修改二课作品' : '提交二课作品';
  } else if (ready && reviewing) {
    dialogTitle = isEdit ? '确认覆盖并重新提交' : '确认提交作品';
  } else if (isEdit) {
    dialogTitle = '修改二课作品';
  }

  return (
    <MdDialog
      open={active}
      onClose={close}
      closedBy={busy ? 'none' : 'closerequest'}
      size="lg"
      title={dialogTitle}
      footer={footer}
    >
      {active ? (
        <>
          {prepare?.state === 'loading' || prepare?.state === 'idle' ? (
            <p className="uc-muted" role="status">正在核对活动与提交要求…</p>
          ) : null}
          {prepare?.state === 'error' ? (
            <>
              <MdStatusBanner
                tone="error"
                action={<MdButton size="sm" disabled={busy} onClick={recheck}>重试</MdButton>}
              >
                {prepare.message}
              </MdStatusBanner>
              {officialLink}
            </>
          ) : null}
          {prepare?.state === 'blocked' ? (
            <>
              <MdStatusBanner tone="info">{prepare.message}</MdStatusBanner>
              <p className="uc-muted" style={{ margin: 0 }}>
                可重新核对学校记录，或前往青春科大官网查看作品。
              </p>
              {officialLink}
            </>
          ) : null}

          {isView && !result ? (
            <>
              {activityInfo}
              <div className="uc-surface-card uc-surface-card--outlined" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                <div>
                  <span className="uc-muted">已提交作品：</span>
                  <strong>{existing.worksName || '未返回作品名称'}</strong>
                </div>
                <div className="uc-muted uc-tabular">
                  附件（{existingFilenames.length} 个）：
                </div>
                {existingFileList ?? <p className="uc-muted" style={{ margin: 0 }}>未返回附件名称。</p>}
              </div>
              <p className="uc-muted" style={{ margin: 0 }}>
                {prepare.canEdit
                  ? '学校当前仍允许修改此作品。点击「修改作品」后可调整名称或替换全部附件，提交前会再次核对确认。'
                  : '学校当前不允许修改此作品，仅可查看。'}
              </p>
            </>
          ) : null}

          {ready && !result ? (
            reviewing ? (
              <>
                {activityInfo}
                {isEdit ? (
                  <div className="uc-surface-card uc-surface-card--outlined" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    <div className="uc-muted">原作品</div>
                    <div>
                      <span className="uc-muted">原作品名称：</span>
                      <strong>{existing.worksName}</strong>
                    </div>
                    <div className="uc-muted uc-tabular">原附件（{existingFilenames.length} 个）：</div>
                    {existingFileList}
                    <div className="uc-muted" style={{ marginTop: 4 }}>提交后内容</div>
                    <div>
                      <span className="uc-muted">新作品名称：</span>
                      <strong>{trimmedName}</strong>
                    </div>
                    <div>
                      <span className="uc-muted">附件方式：</span>
                      <strong>{replaceFiles ? '替换全部原附件' : '保留全部原附件（不重新上传）'}</strong>
                    </div>
                    {replaceFiles ? (
                      <>
                        <div className="uc-muted uc-tabular">
                          新附件（{files.length} 个，共 {formatSize(totalBytes)}）：
                        </div>
                        {fileList}
                      </>
                    ) : (
                      <>
                        <div className="uc-muted uc-tabular">
                          保留的原附件（{existingFilenames.length} 个）：
                        </div>
                        {existingFileList}
                      </>
                    )}
                  </div>
                ) : (
                  <div className="uc-surface-card uc-surface-card--outlined" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    <div>
                      <span className="uc-muted">作品名称：</span>
                      <strong>{trimmedName}</strong>
                    </div>
                    <div className="uc-muted uc-tabular">
                      文件（{files.length} 个，共 {formatSize(totalBytes)}）：
                    </div>
                    {fileList}
                  </div>
                )}
                <MdStatusBanner tone="warning">{ORIGINALITY_WARNING}</MdStatusBanner>
                {formError ? <MdStatusBanner tone="error">{formError}</MdStatusBanner> : null}
                <p className="uc-muted" style={{ margin: 0 }}>
                  {isEdit
                    ? '尚未提交。请核对以上内容，点击「确认覆盖并重新提交」后才会覆盖青春科大已有作品。'
                    : '尚未上传。请核对以上内容，点击「确认提交作品」后才会向青春科大提交文件。'}
                </p>
              </>
            ) : (
              <>
                {activityInfo}
                {isEdit ? (
                  <div className="uc-surface-card uc-surface-card--outlined" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    <div className="uc-muted">原作品（将作为覆盖核对依据）</div>
                    <div>
                      <span className="uc-muted">原作品名称：</span>
                      <strong>{existing.worksName}</strong>
                    </div>
                    <div className="uc-muted uc-tabular">原附件（{existingFilenames.length} 个）：</div>
                    {existingFileList ?? <p className="uc-muted" style={{ margin: 0 }}>未返回原附件名称。</p>}
                  </div>
                ) : null}
                <label className="uc-field" htmlFor={nameId}>
                  <span className="uc-field-label">作品名称（1–100 字）</span>
                  <input
                    id={nameId}
                    name="worksName"
                    type="text"
                    className="uc-input"
                    value={worksName}
                    maxLength={MAX_NAME_LENGTH}
                    required
                    disabled={busy}
                    autoComplete="off"
                    aria-invalid={formError && (formError.includes('作品名称') || formError.includes('作品没有改动')) ? 'true' : undefined}
                    aria-describedby={formError ? formErrorId : undefined}
                    onChange={(event) => {
                      setWorksName(event?.target?.value ?? '');
                      setFormError('');
                    }}
                  />
                </label>
                {isEdit ? (
                  <>
                    <fieldset style={{ border: 0, margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 8 }}>
                      <legend className="uc-field-label" style={{ padding: 0 }}>
                        附件处理（原附件 {existingFilenames.length} 个）
                      </legend>
                      <label style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                        <input
                          type="radio"
                          name={`${nameId}-attachments`}
                          value="retain"
                          checked={!replaceFiles}
                          disabled={busy}
                          onChange={() => {
                            setReplaceFiles(false);
                            setFiles([]);
                            setFormError('');
                          }}
                        />
                        <span>保留原附件（不重新上传）</span>
                      </label>
                      <label style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                        <input
                          type="radio"
                          name={`${nameId}-attachments`}
                          value="replace"
                          checked={replaceFiles}
                          disabled={busy}
                          onChange={() => {
                            setReplaceFiles(true);
                            setFormError('');
                          }}
                        />
                        <span>替换全部附件（上传完整的新文件清单）</span>
                      </label>
                    </fieldset>
                    {replaceFiles ? (
                      <>
                        <label className="uc-field" htmlFor={filesId}>
                          <span className="uc-field-label">
                            新作品文件（1–{MAX_FILES} 个，总计最多 300 MiB
                            {allowedExtensions.length ? `；支持 ${allowedExtensions.map(ext => `.${ext}`).join('、')}` : ''}
                            ）
                          </span>
                          <input
                            id={filesId}
                            name="files"
                            type="file"
                            className="uc-input"
                            style={{ padding: 6 }}
                            multiple
                            required
                            accept={allowedExtensions.length ? allowedExtensions.map(ext => `.${ext}`).join(',') : undefined}
                            disabled={busy}
                            aria-invalid={formError && formError.includes('文件') ? 'true' : undefined}
                            aria-describedby={formError ? formErrorId : undefined}
                            onChange={(event) => {
                              setFiles(Array.from(event?.target?.files ?? []));
                              setFormError('');
                            }}
                          />
                        </label>
                        {fileList ?? <p className="uc-muted" style={{ margin: 0 }}>尚未选择新文件。</p>}
                        <p className="uc-muted" style={{ margin: 0 }}>
                          提交后将用上面的新文件替换全部原附件。
                        </p>
                      </>
                    ) : (
                      <p className="uc-muted" style={{ margin: 0 }}>
                        将保留全部原附件，无需重新选择文件；请至少修改作品名称。
                      </p>
                    )}
                  </>
                ) : (
                  <>
                    <label className="uc-field" htmlFor={filesId}>
                      <span className="uc-field-label">
                        作品文件（1–{MAX_FILES} 个，总计最多 300 MiB
                        {allowedExtensions.length ? `；支持 ${allowedExtensions.map(ext => `.${ext}`).join('、')}` : ''}
                        ）
                      </span>
                      <input
                        id={filesId}
                        name="files"
                        type="file"
                        className="uc-input"
                        style={{ padding: 6 }}
                        multiple
                        required
                        accept={allowedExtensions.length ? allowedExtensions.map(ext => `.${ext}`).join(',') : undefined}
                        disabled={busy}
                        aria-invalid={formError && formError.includes('文件') ? 'true' : undefined}
                        aria-describedby={formError ? formErrorId : undefined}
                        onChange={(event) => {
                          setFiles(Array.from(event?.target?.files ?? []));
                          setFormError('');
                        }}
                      />
                    </label>
                    {fileList ?? <p className="uc-muted" style={{ margin: 0 }}>尚未选择文件。</p>}
                  </>
                )}
                {formError ? <div id={formErrorId}><MdStatusBanner tone="error">{formError}</MdStatusBanner></div> : null}
                <p className="uc-muted" style={{ margin: 0 }}>
                  {isEdit
                    ? '下一步会先展示原作品、新内容与附件处理方式；确认前不会提交或覆盖。'
                    : '下一步会先展示核对页；在核对页确认前不会上传文件。'}
                </p>
              </>
            )
          ) : null}

          {result ? (
            <>
              <div className="uc-feed-meta uc-tabular">
                <span>活动：{planTitle}</span>
              </div>
              <MdStatusBanner tone={verified ? 'success' : definiteFailure ? 'error' : 'warning'}>
                {result.message || resultFallbackMessage(result)}
              </MdStatusBanner>
              {ambiguous ? (
                <p className="uc-muted" style={{ margin: 0 }}>
                  {activePlanId
                    ? '请先点击「核对状态」查询校方记录；不要重复提交同一作品。'
                    : '请前往青春科大官网核对作品记录；不要重复提交同一作品。'}
                </p>
              ) : null}
              {definiteFailure ? (
                <p className="uc-muted" style={{ margin: 0 }}>
                  {canResubmit
                    ? '本次提交未被校方接收，可返回修改后重新核对并提交。'
                    : '本次提交未完成，请重新核对学校记录或前往官网查看。'}
                </p>
              ) : null}
              {definiteFailure && officialLink ? <div>{officialLink}</div> : null}
              {statusError ? <MdStatusBanner tone="error">{statusError}</MdStatusBanner> : null}
            </>
          ) : null}
        </>
      ) : null}
    </MdDialog>
  );
}
