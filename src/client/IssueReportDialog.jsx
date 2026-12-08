import React, { useEffect, useState } from 'react';
import { CAMPUS_REPOSITORY_URL, campusApi } from './api.mjs';
import { MdButton, MdDialog, MdStatusBanner, SafeLink } from './ui.jsx';

const ISSUES_URL = `${CAMPUS_REPOSITORY_URL}/issues`;

export function FaultReportButton({ fault, tool, onReportFault, label = '报告问题' }) {
  if (!fault || fault.reportable !== true || typeof onReportFault !== 'function') return null;
  return (
    <MdButton
      variant="text"
      size="sm"
      onClick={() => onReportFault(tool, fault)}
    >
      {label}
    </MdButton>
  );
}

export function IssueReportDialog({ open, target, onClose, onShowSnackbar }) {
  const [preview, setPreview] = useState(null);
  const [loading, setLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [result, setResult] = useState(null);

  const tool = target?.tool ?? '';
  const kind = target?.fault?.category ?? '';

  useEffect(() => {
    if (!open || !tool || !kind) {
      setPreview(null);
      setLoading(false);
      setSubmitting(false);
      setErrorMsg('');
      setResult(null);
      return undefined;
    }

    const controller = new AbortController();
    setLoading(true);
    setSubmitting(false);
    setErrorMsg('');
    setResult(null);
    setPreview(null);

    campusApi('report-issue-preview', { mode: 'automatic', tool, kind }, controller.signal)
      .then((res) => {
        if (controller.signal.aborted) return;
        if (!res || res.ok === false) {
          setErrorMsg(res?.message || '无法生成问题报告预览。');
          return;
        }
        setPreview(res);
      })
      .catch((err) => {
        if (!controller.signal.aborted) {
          setErrorMsg(err?.message || '无法生成问题报告预览。');
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });

    return () => controller.abort();
  }, [open, tool, kind]);

  const handleSubmit = async () => {
    if (!preview || submitting) return;
    setSubmitting(true);
    setErrorMsg('');
    try {
      const res = await campusApi('report-issue-submit', {
        mode: 'automatic',
        tool,
        kind,
        confirm: true
      });
      setResult(res);
      if (res?.state === 'posted') {
        onShowSnackbar?.({ message: '已发送问题报告到 GitHub' });
      }
    } catch {
      setResult({ state: 'unknown', message: '未收到发送结果。请先到 GitHub Issues 确认是否已经发布，不要重复发送。' });
    } finally {
      setSubmitting(false);
    }
  };

  const settled = Boolean(result);

  return (
    <MdDialog
      open={open}
      onClose={() => { if (!submitting) onClose?.(); }}
      closedBy={submitting ? 'none' : 'any'}
      title="向作者报告此问题"
      size="md"
      footer={settled ? (
        <MdButton variant="tonal" onClick={onClose}>关闭</MdButton>
      ) : (
        <>
          <MdButton variant="text" disabled={submitting} onClick={onClose}>
            取消
          </MdButton>
          <MdButton
            variant="filled"
            disabled={loading || submitting || !preview || Boolean(errorMsg)}
            onClick={() => void handleSubmit()}
          >
            {submitting ? '正在发送…' : '确认发送'}
          </MdButton>
        </>
      )}
    >
      <p className="uc-muted" style={{ margin: 0 }}>
        将公开提交到作者 GitHub 仓库（<code>TwinJades/dsh-ustc-campus</code>）。以下为将要发送的完整内容，仅含工具名、故障类别、插件版本与系统平台，不含学号、账号、网址或本机日志。
      </p>

      {loading ? (
        <div className="uc-tool-progress" aria-label="正在准备问题报告预览">
          <div className="uc-tool-progress-bar" />
        </div>
      ) : null}

      {errorMsg ? <MdStatusBanner tone="error">{errorMsg}</MdStatusBanner> : null}

      {preview && !settled ? (
        <div className="uc-surface-card uc-surface-card--outlined" style={{ padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: 8 }}>
          <strong style={{ fontSize: 'var(--md-sys-typescale-title-small-size)' }}>
            {preview.title}
          </strong>
          <pre style={{
            margin: 0,
            whiteSpace: 'pre-wrap',
            overflowWrap: 'anywhere',
            fontFamily: 'var(--uc-font-mono, monospace)',
            fontSize: 'var(--md-sys-typescale-body-small-size)'
          }}>
            {preview.body}
          </pre>
        </div>
      ) : null}

      {result ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {result.state === 'posted' ? (
            <MdStatusBanner tone="success">
              {result.message || '已公开提交问题报告。'}
            </MdStatusBanner>
          ) : (
            <MdStatusBanner tone={result.state === 'unknown' ? 'info' : 'warning'}>
              {result.message || '未能自动提交，请通过下方链接手动发布。'}
            </MdStatusBanner>
          )}
          {result.url ? (
            <SafeLink href={result.url} className="uc-link">
              查看已发布的 GitHub Issue
            </SafeLink>
          ) : null}
          {result.draft ? (
            <SafeLink href={result.draft} className="uc-link">
              在浏览器打开预填的 GitHub Issue 页面
            </SafeLink>
          ) : null}
          {result.state === 'unknown' ? (
            <SafeLink href={ISSUES_URL} className="uc-link">
              打开项目 GitHub Issues 列表确认
            </SafeLink>
          ) : null}
        </div>
      ) : null}
    </MdDialog>
  );
}
