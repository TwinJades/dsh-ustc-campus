import React, { useEffect, useId, useRef, useState } from 'react';
import { campusApi, campusUploadYouthWork, shClock } from './api.mjs';
import { MdButton, MdDialog, MdStatusBanner } from './ui.jsx';

const MAX_FILES = 10;
const MAX_TOTAL_BYTES = 300 * 1024 * 1024;
const MAX_NAME_LENGTH = 100;
const WAITING_STATES = new Set(['uncertain', 'busy', 'executing', 'processing', 'pending']);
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

function resultFallbackMessage(result) {
  if (result?.state === 'verified') return '校方已核实提交成功。';
  if (isAmbiguousResult(result)) return '提交结果尚未确认，请先核对状态，不要重复提交。';
  return '作品提交未完成。';
}

function isAmbiguousResult(result) {
  if (!result || result.state === 'verified') return false;
  if (WAITING_STATES.has(result.state)) return true;
  return result.requestSent !== false;
}

export function YouthWorkDialog({ item, onClose, onVerified }) {
  const [attempt, setAttempt] = useState(0);
  const [prepare, setPrepare] = useState({ state: 'idle' });
  const [worksName, setWorksName] = useState('');
  const [files, setFiles] = useState([]);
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
    const session = ++sessionRef.current;
    lockRef.current = false;
    verifiedRef.current = false;
    setWorksName('');
    setFiles([]);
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
      setPrepare({ state: 'blocked', message: '无法识别这项二课作品活动。' });
      return undefined;
    }
    setPrepare({ state: 'loading' });
    const controller = new AbortController();
    campusApi('youth-work-prepare', { itemId }, controller.signal).then(
      data => {
        if (controller.signal.aborted || session !== sessionRef.current) return;
        if (data?.state === 'ready' && typeof data.planId === 'string' && data.planId) {
          setPrepare({ ...data, state: 'ready' });
        } else if (data?.planId && (data.state === 'uncertain' || data.state === 'verified')) {
          setResult(data);
          setPrepare({state:'settled'});
        } else {
          setPrepare({
            state: 'blocked',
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
  }, [item?.id, attempt]);

  useEffect(() => {
    if (reviewing && !result) reviewBackRef.current?.focus?.({ preventScroll: true });
  }, [reviewing, result]);

  useEffect(() => {
    if (result) resultActionRef.current?.focus?.({ preventScroll: true });
  }, [result]);

  const active = Boolean(item);
  const ready = prepare?.state === 'ready' && typeof prepare?.planId === 'string' && Boolean(prepare.planId);
  const allowedExtensions = normalizeExtensions(prepare?.extensions);
  const planTitle = (typeof prepare?.title === 'string' && prepare.title.trim()) || item?.title || '';
  const trimmedName = worksName.trim();
  const totalBytes = files.reduce((sum, file) => sum + (Number.isFinite(file?.size) ? file.size : 0), 0);
  const verified = result?.state === 'verified';
  const ambiguous = Boolean(result) && !verified && isAmbiguousResult(result);
  const definiteFailure = Boolean(result) && !verified && !ambiguous;
  const activePlanId = result?.planId || (ready ? prepare.planId : '');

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

  function startReview() {
    if (busy || lockRef.current || !ready || result) return;
    const error = validateDraft(worksName, files, allowedExtensions);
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
    const error = validateDraft(name, files, allowedExtensions);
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
      for (const file of files) form.append('files', file);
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
      {item?.deadlineLabel || item?.date ? (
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
            <MdButton variant="text" disabled={busy} onClick={close}>关闭</MdButton>
          </>
        );
      } else {
        footer = (
          <>
            <MdButton buttonRef={resultActionRef} variant="text" disabled={busy} onClick={backToEdit}>返回修改</MdButton>
            <MdButton variant="tonal" disabled={busy} onClick={close}>关闭</MdButton>
          </>
        );
      }
    } else if (ready && reviewing) {
      footer = (
        <>
          <MdButton buttonRef={reviewBackRef} variant="text" disabled={busy} onClick={backToEdit}>返回修改</MdButton>
          <MdButton variant="filled" disabled={busy} onClick={() => void submitWork()}>
            {busy ? '正在提交…' : '确认提交作品'}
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
    } else {
      footer = <MdButton variant="tonal" disabled={busy} onClick={close}>关闭</MdButton>;
    }
  }

  const dialogTitle = reviewing && !result ? '确认提交作品' : '提交二课作品';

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
            <MdStatusBanner
              tone="error"
              action={<MdButton size="sm" onClick={() => setAttempt(value => value + 1)}>重试</MdButton>}
            >
              {prepare.message}
            </MdStatusBanner>
          ) : null}
          {prepare?.state === 'blocked' ? (
            <MdStatusBanner tone="info">{prepare.message}</MdStatusBanner>
          ) : null}

          {ready && !result ? (
            reviewing ? (
              <>
                {activityInfo}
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
                <MdStatusBanner tone="warning">{ORIGINALITY_WARNING}</MdStatusBanner>
                {formError ? <MdStatusBanner tone="error">{formError}</MdStatusBanner> : null}
                <p className="uc-muted" style={{ margin: 0 }}>
                  尚未上传。请核对以上内容，点击「确认提交作品」后才会向青春科大提交文件。
                </p>
              </>
            ) : (
              <>
                {activityInfo}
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
                    aria-invalid={formError && formError.includes('作品名称') ? 'true' : undefined}
                    aria-describedby={formError ? formErrorId : undefined}
                    onChange={(event) => {
                      setWorksName(event?.target?.value ?? '');
                      setFormError('');
                    }}
                  />
                </label>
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
                {formError ? <div id={formErrorId}><MdStatusBanner tone="error">{formError}</MdStatusBanner></div> : null}
                <p className="uc-muted" style={{ margin: 0 }}>
                  下一步会先展示核对页；在核对页确认前不会上传文件。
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
                  请先点击「核对状态」查询校方记录；不要重复提交同一作品。
                </p>
              ) : null}
              {definiteFailure ? (
                <p className="uc-muted" style={{ margin: 0 }}>
                  本次提交未被校方接收，可返回修改后重新核对并提交。
                </p>
              ) : null}
              {statusError ? <MdStatusBanner tone="error">{statusError}</MdStatusBanner> : null}
            </>
          ) : null}
        </>
      ) : null}
    </MdDialog>
  );
}
