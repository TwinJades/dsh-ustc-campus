import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import { CAMPUS_REPOSITORY_URL, MARKET_REPOSITORY_URL, campusApi, faultOf, safeExternalUrl, shClock, shIsoDate } from './api.mjs';
import { CopyIcon, GitHubIcon, InfoIcon, QQIcon, RefreshIcon } from './icons.jsx';
import { FaultReportButton } from './FaultReportButton.jsx';
import { MdBadge, MdButton, MdDialog, MdIconButton, MdStatusBanner, SafeLink } from './ui.jsx';

const POLL_INTERVAL_MS = 1500;
const POLL_TIMEOUT_MS = 20_000;
const QQ_GROUP_NUMBER = '1139146562';

function isRollbackJob(job) {
  return job?.direction === 'rollback';
}

function formatInstalledAt(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '安装时间未知';
  try {
    return `安装于 ${shIsoDate(ms)} ${shClock(ms)}`;
  } catch {
    return '安装时间未知';
  }
}

function isDisconnectError(err) {
  const msg = String(err?.message ?? '');
  return (
    err?.name === 'TypeError'
    || /Failed to fetch|NetworkError|fetch|HTTP 404|HTTP 502|HTTP 503/i.test(msg)
  );
}

export function PluginInfoDrawer({ onShowSnackbar, onReportFault, tourStep, tourTargetRef }) {
  const drawerId = useId();
  const triggerRef = useRef(null);
  const drawerRef = useRef(null);
  const mountedRef = useRef(true);
  const pollTimerRef = useRef(null);
  const checkId = useRef(0);

  const [info, setInfo] = useState(null);
  const [check, setCheck] = useState(null);
  const [job, setJob] = useState(null);
  const [checking, setChecking] = useState(false);
  const [savingBeta, setSavingBeta] = useState(false);
  const [applying, setApplying] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [errorFault, setErrorFault] = useState(null);
  const [qqOpen, setQqOpen] = useState(false);
  const [rollbackTarget, setRollbackTarget] = useState(null);

  const syncPosition = useCallback(() => {
    const el = drawerRef.current;
    const btn = triggerRef.current;
    if (!el || !btn) return;
    const rect = btn.getBoundingClientRect();
    el.style.setProperty('--uc-info-x', `${Math.round(rect.right)}px`);
    el.style.setProperty('--uc-info-y', `${Math.round(rect.bottom + 6)}px`);
  }, []);

  const touring = tourStep === 2;
  useEffect(() => {
    const panel = drawerRef.current;
    if (!touring || !panel) return;
    syncPosition();
    const owned = !panel.matches(':popover-open');
    if (owned) panel.showPopover();
    panel.scrollTop = 0;
    return () => { if (owned && panel.matches(':popover-open')) panel.hidePopover(); };
  }, [touring, syncPosition]);

  // showModal closes an auto popover. Keep the result and manual path visible.
  const closeRollback = () => {
    setRollbackTarget(null);
    if (!drawerRef.current) return;
    requestAnimationFrame(() => {
      const drawer = drawerRef.current;
      if (drawer?.isConnected && !drawer.matches(':popover-open')) {
        syncPosition();
        drawer.showPopover();
      }
    });
  };

  const stopPolling = useCallback(() => {
    if (pollTimerRef.current) {
      clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    const controller = new AbortController();

    campusApi('plugin-info', {}, controller.signal)
      .then((res) => {
        if (controller.signal.aborted || !mountedRef.current) return;
        setInfo(res);
        if (res?.selfUpdate === false) return;
        if (res?.latestCheck) setCheck(res.latestCheck);
        // A completed hot update only needs a refresh in the window that initiated it.
        if (res?.updateJob && res.updateJob.state !== 'updated_hot') setJob(res.updateJob);
        const id = ++checkId.current;
        return campusApi('plugin-check-update', { force: false }, controller.signal).then((next) => {
          if (!controller.signal.aborted && mountedRef.current && checkId.current === id) setCheck(next);
        });
      })
      .catch(() => { /* ignore silent update check error */ });

    return () => {
      mountedRef.current = false;
      controller.abort();
      stopPolling();
    };
  }, [stopPolling]);

  useEffect(() => {
    const el = drawerRef.current;
    if (!el) return undefined;
    const onToggle = (event) => {
      if (event.newState === 'open') syncPosition();
    };
    const onViewport = () => {
      if (el.matches?.(':popover-open')) syncPosition();
    };
    el.addEventListener?.('toggle', onToggle);
    window.addEventListener?.('resize', onViewport);
    window.addEventListener?.('scroll', onViewport, true);
    return () => {
      el.removeEventListener?.('toggle', onToggle);
      window.removeEventListener?.('resize', onViewport);
      window.removeEventListener?.('scroll', onViewport, true);
    };
  }, [syncPosition]);

  const scheduleHotReload = useCallback((versionLabel, direction = 'update') => {
    setTimeout(() => {
      if (!mountedRef.current) return;
      onShowSnackbar?.({
        message: direction === 'rollback'
          ? `已还原至 v${versionLabel}，正在刷新界面…`
          : `已更新至 v${versionLabel}，正在刷新界面…`
      });
      window.location?.reload?.();
    }, 1000);
  }, [onShowSnackbar]);

  const pollUntilSettled = useCallback((targetVersion, startedAt = Date.now(), direction = 'update') => {
    stopPolling();
    const rollback = direction === 'rollback';
    const tick = async () => {
      if (!mountedRef.current) return;
      try {
        const nextInfo = await campusApi('plugin-info', {});
        if (!mountedRef.current) return;
        setInfo(nextInfo);
        if (nextInfo?.latestCheck) setCheck(nextInfo.latestCheck);
        const rawJob = nextInfo?.updateJob?.toVersion === targetVersion ? nextInfo.updateJob : null;
        const nextJob = rawJob ? { ...rawJob, direction: rawJob.direction ?? direction } : null;
        if (nextJob) setJob(nextJob);

        if (nextJob?.state === 'updated_hot' || (targetVersion && nextInfo?.version === targetVersion)) {
          const settledVersion = targetVersion ?? nextInfo?.version ?? '';
          setApplying(false);
          setJob((prev) => ({
            ...(prev ?? {}),
            direction: rollback ? 'rollback' : (prev?.direction ?? 'update'),
            state: 'updated_hot',
            toVersion: settledVersion || prev?.toVersion || null,
            message: rollback
              ? `已还原至 v${settledVersion}，正在刷新界面…`
              : `已更新至 v${settledVersion}，正在刷新界面…`
          }));
          scheduleHotReload(settledVersion, direction);
          return;
        }
        if (nextJob && nextJob.state !== 'replacing') {
          setApplying(false);
          return;
        }
      } catch {
        /* expected during self-unload / restart window */
      }
      if (Date.now() - startedAt >= POLL_TIMEOUT_MS) {
        setApplying(false);
        setErrorMsg('热替换耗时较长，请稍后刷新界面或重启 DSH 确认版本。');
        setErrorFault({ category: 'update', code: 'hot_reload_timeout', reportable: true });
        return;
      }
      pollTimerRef.current = setTimeout(tick, POLL_INTERVAL_MS);
    };
    pollTimerRef.current = setTimeout(tick, POLL_INTERVAL_MS);
  }, [scheduleHotReload, stopPolling]);

  const handleCheckUpdate = async (betaEnabled) => {
    const id = ++checkId.current;
    const active = () => mountedRef.current && id === checkId.current;
    let savingChannel = betaEnabled !== undefined;
    setChecking(true);
    setErrorMsg('');
    setErrorFault(null);
    try {
      if (savingChannel) {
        setSavingBeta(true);
        const updated = await campusApi('plugin-set-beta', { enabled: betaEnabled });
        if (!active()) return;
        savingChannel = false;
        setInfo(updated);
        setJob(updated.updateJob?.state === 'updated_hot' ? null : updated.updateJob);
        setCheck(null);
        setSavingBeta(false);
      }
      const next = await campusApi('plugin-check-update', { force: true });
      if (active()) setCheck(next);
    } catch (err) {
      if (active()) {
        setErrorMsg(savingChannel
          ? `更新通道切换失败，仍使用${info.betaEnabled ? '尝鲜版' : '稳定版'}。${err.message}`
          : err.message);
        setErrorFault(faultOf(err));
      }
    } finally {
      if (active()) {
        setSavingBeta(false);
        setChecking(false);
      }
    }
  };

  const handleApplyUpdate = async (direction = 'update', explicitTarget = null) => {
    const rollback = direction === 'rollback';
    const targetVersion = rollback ? explicitTarget : check?.latestVersion;
    if (rollback && !targetVersion) return;
    if (rollback) closeRollback();
    setApplying(true);
    setErrorMsg('');
    setErrorFault(null);
    setJob({
      state: 'replacing',
      direction: rollback ? 'rollback' : 'update',
      fromVersion: info?.version ?? check?.currentVersion ?? '',
      toVersion: targetVersion ?? null,
      localTgzPath: null,
      message: rollback
        ? `正在还原至 v${targetVersion}，请勿关闭应用…`
        : '正在下载并替换插件，请勿关闭应用…',
      copyHint: null,
      restartRequired: false
    });
    try {
      const result = await campusApi(
        rollback ? 'plugin-rollback' : 'plugin-apply-update',
        targetVersion ? { targetVersion } : {}
      );
      if (!mountedRef.current) return;
      const nextResult = rollback
        ? { ...result, direction: result?.direction ?? 'rollback' }
        : result;
      setJob(nextResult);
      if (nextResult?.state === 'replacing') {
        pollUntilSettled(targetVersion ?? nextResult.toVersion, Date.now(), rollback ? 'rollback' : 'update');
        return;
      }
      setApplying(false);
      if (nextResult?.state === 'updated_hot') {
        scheduleHotReload(nextResult.toVersion ?? targetVersion ?? '', rollback ? 'rollback' : 'update');
      }
    } catch (err) {
      if (!mountedRef.current) return;
      if (isDisconnectError(err)) {
        pollUntilSettled(targetVersion, Date.now(), rollback ? 'rollback' : 'update');
      } else {
        setApplying(false);
        setJob((prev) => (prev?.state === 'replacing' ? null : prev));
        setErrorMsg(err.message);
        setErrorFault(faultOf(err));
      }
    }
  };

  const handleCopyPath = async (text) => {
    try {
      await navigator.clipboard?.writeText?.(text);
      onShowSnackbar?.({ message: '已复制本地安装包路径' });
    } catch {
      onShowSnackbar?.({ message: '复制失败，请手动选中路径复制' });
    }
  };

  const repoHref = safeExternalUrl(info?.repositoryUrl ?? CAMPUS_REPOSITORY_URL);
  const releaseHref = safeExternalUrl(check?.releaseUrl ?? info?.releasesUrl ?? `${CAMPUS_REPOSITORY_URL}/releases`);
  const versionText = info?.version ?? check?.currentVersion;
  const hasUpdate = Boolean(check?.hasUpdate && check?.latestVersion);
  const checkFault = faultOf(check);
  const jobFault = faultOf(job);
  const showHistory = Boolean(
    info
    && info.selfUpdate !== false
    && (Array.isArray(info.history) || info.historyError)
  );
  const historyEntries = Array.isArray(info?.history)
    ? info.history.filter((entry) => typeof entry?.version === 'string' && entry.version && entry.version !== versionText)
    : [];

  return (
    <div className="uc-info-trigger-wrap">
      <MdIconButton
        buttonRef={triggerRef}
        label="插件信息与更新"
        {...{ popovertarget: drawerId }}
        onClick={syncPosition}
      >
        <InfoIcon />
      </MdIconButton>
      {hasUpdate ? <span className="uc-icon-badge-dot" aria-label="发现新版本" /> : null}

      <div
        id={drawerId}
        ref={drawerRef}
        popover={touring ? 'manual' : 'auto'}
        className="uc-info-drawer"
        role="region"
        aria-label="插件信息与更新"
      >
        <div className="uc-account-row uc-account-row--spread">
          <div>
            <strong>科大校园工作台</strong>
            <div className="uc-muted uc-tabular" style={{ fontSize: 'var(--md-sys-typescale-body-small-size)' }}>
              {versionText ? `当前版本 v${versionText}` : '正在读取版本信息…'}
            </div>
          </div>
          <div className="uc-account-row" ref={tourTargetRef}>
            <MdIconButton label="查看 QQ 群号" aria-haspopup="dialog" onClick={() => setQqOpen(true)}>
              <QQIcon />
            </MdIconButton>
            {repoHref ? (
              <SafeLink
                href={repoHref}
                className="uc-icon-btn"
                showIcon={false}
                aria-label="打开项目 GitHub 仓库（新窗口）"
                title="项目 GitHub 仓库"
              >
                <GitHubIcon />
              </SafeLink>
            ) : null}
          </div>
        </div>

        <div className="uc-account-row uc-account-row--spread" style={{ fontSize: 'var(--md-sys-typescale-body-small-size)' }}>
          <span className="uc-muted">扩展生态与社区插件</span>
          <SafeLink href={MARKET_REPOSITORY_URL} className="uc-link">
            插件市场仓库
          </SafeLink>
        </div>

        {info && info.selfUpdate !== false ? (
          <div className="uc-account-row uc-account-row--spread">
            <span id={`${drawerId}-channel`}>更新通道</span>
            <div className="uc-update-channel" role="radiogroup" aria-labelledby={`${drawerId}-channel`}>
              <label>
                <input type="radio" name={`${drawerId}-channel`} value="beta" checked={info.betaEnabled === true}
                  disabled={applying} aria-disabled={savingBeta} onChange={() => !savingBeta && void handleCheckUpdate(true)} />
                <span>尝鲜版</span>
              </label>
              <label>
                <input type="radio" name={`${drawerId}-channel`} value="stable" checked={!info.betaEnabled}
                  disabled={applying} aria-disabled={savingBeta} onChange={() => !savingBeta && void handleCheckUpdate(false)} />
                <span>稳定版</span>
              </label>
            </div>
          </div>
        ) : null}

        {check && !check.error ? (
          <div style={{ fontSize: 'var(--md-sys-typescale-body-small-size)', display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div className="uc-account-row uc-account-row--spread">
              <span role="status">
                {hasUpdate ? `发现新版本 v${check.latestVersion}`
                  : !check.latestVersion ? '暂无新版本'
                    : check.latestVersion === versionText ? '已是最新版本'
                      : `GitHub 最新发布版 v${check.latestVersion}，当前版本更高`}
              </span>
              {hasUpdate ? <MdBadge tone="warning">可更新</MdBadge> : null}
            </div>
            {hasUpdate && check.tgzAvailable === false ? (
              <MdStatusBanner tone="warning">
                当前 Release 暂未检测到 `.tgz` 安装包，可前往 GitHub Releases 查看。
              </MdStatusBanner>
            ) : null}
          </div>
        ) : null}

        {errorMsg ? (
          <MdStatusBanner
            tone="error"
            action={<FaultReportButton fault={errorFault ?? checkFault ?? jobFault} tool="desktop_updater" onReportFault={onReportFault} />}
          >
            {errorMsg}
          </MdStatusBanner>
        ) : null}

        {!errorMsg && check?.error && checkFault ? (
          <MdStatusBanner
            tone="error"
            action={<FaultReportButton fault={checkFault} tool="desktop_updater" onReportFault={onReportFault} />}
          >
            {check.error}
          </MdStatusBanner>
        ) : null}

        {job ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {job.state === 'replacing' ? (
              <MdStatusBanner tone="info">{job.message || '正在下载并替换插件…'}</MdStatusBanner>
            ) : null}
            {job.state === 'updated_hot' ? (
              <MdStatusBanner tone="success">
                {isRollbackJob(job)
                  ? `已还原至 v${job.toVersion ?? ''}，正在刷新界面…`
                  : `已更新至 v${job.toVersion ?? ''}，正在刷新界面…`}
              </MdStatusBanner>
            ) : null}
            {job.state === 'restart_required' ? (
              <MdStatusBanner tone="success">
                {isRollbackJob(job)
                  ? `旧版 v${job.toVersion ?? ''} 已自动安装完成，重启 DSH 后生效`
                  : `新版 v${job.toVersion ?? ''} 已自动安装完成，重启 DSH 后生效`}
              </MdStatusBanner>
            ) : null}
            {job.state === 'fallback_manual' ? (
              <div className="uc-surface-card" style={{ padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: 6 }}>
                <MdStatusBanner
                  tone="warning"
                  action={<FaultReportButton fault={jobFault} tool="desktop_updater" onReportFault={onReportFault} />}
                >
                  {job.message}
                </MdStatusBanner>
                {job.localTgzPath ? (
                  <>
                    <code style={{ fontSize: 'var(--md-sys-typescale-body-small-size)', overflowWrap: 'anywhere' }}>
                      {job.localTgzPath}
                    </code>
                    <MdButton
                      variant="tonal"
                      size="sm"
                      icon={<CopyIcon size={14} />}
                      onClick={() => void handleCopyPath(job.localTgzPath)}
                    >
                      一键复制路径
                    </MdButton>
                  </>
                ) : null}
                <span className="uc-muted" style={{ fontSize: 'var(--md-sys-typescale-body-small-size)' }}>
                  {isRollbackJob(job)
                    ? '请在 DSH 插件管理页粘贴该 `.tgz` 路径完成回退安装。'
                    : '请在 DSH 插件管理页粘贴该 `.tgz` 路径完成安装。'}
                </span>
              </div>
            ) : null}
            {job.state === 'failed' ? (
              <MdStatusBanner
                tone="error"
                action={<FaultReportButton fault={jobFault} tool="desktop_updater" onReportFault={onReportFault} />}
              >
                {job.message}
              </MdStatusBanner>
            ) : null}
          </div>
        ) : null}

        {showHistory ? (
          <details className="uc-update-history">
            <summary
              className="uc-muted"
              style={{
                cursor: 'pointer',
                fontSize: 'var(--md-sys-typescale-body-small-size)',
                fontWeight: 500
              }}
            >
              历史版本
            </summary>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 8 }}>
              {info.historyError ? (
                <MdStatusBanner tone="warning">
                  {`历史版本不可用：${info.historyError}`}
                </MdStatusBanner>
              ) : historyEntries.length === 0 ? (
                <span className="uc-muted" style={{ fontSize: 'var(--md-sys-typescale-body-small-size)' }}>
                  暂无可回退的历史版本
                </span>
              ) : historyEntries.map((entry, index) => {
                const busy = applying || checking;
                return (
                  <div
                    key={`${entry.version}-${index}`}
                    className="uc-account-row uc-account-row--spread"
                    style={{ gap: 8 }}
                  >
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
                      <div className="uc-account-row" style={{ gap: 6, alignItems: 'center' }}>
                        <span className="uc-tabular">{`v${entry.version}`}</span>
                        {/-/.test(entry.version) ? <MdBadge tone="neutral">Beta</MdBadge> : null}
                      </div>
                      <span
                        className="uc-muted uc-tabular"
                        style={{ fontSize: 'var(--md-sys-typescale-body-small-size)' }}
                      >
                        {formatInstalledAt(entry.installedAt)}
                      </span>
                    </div>
                    <MdButton
                      variant="outlined"
                      size="sm"
                      disabled={busy}
                      aria-label={`回退到 v${entry.version}`}
                      onClick={() => {
                        setErrorMsg('');
                        setErrorFault(null);
                        setRollbackTarget(entry.version);
                      }}
                    >
                      回退
                    </MdButton>
                  </div>
                );
              })}
            </div>
          </details>
        ) : null}

        {info?.selfUpdate === false ? <span className="uc-muted">此版本由宿主统一更新。</span> : info ? (
        <div className="uc-account-row">
          <MdButton
            variant="outlined"
            size="sm"
            disabled={checking || applying}
            icon={<RefreshIcon size={15} className={checking ? 'uc-icon-spin' : ''} />}
            onClick={() => void handleCheckUpdate()}
          >
            {checking ? '检查中…' : '检查更新'}
          </MdButton>

          {hasUpdate && check?.tgzAvailable !== false ? (
            <MdButton
              variant="filled"
              size="sm"
              disabled={applying || checking}
              onClick={() => void handleApplyUpdate()}
            >
              {applying ? '更新中…' : '立即更新'}
            </MdButton>
          ) : null}

          {releaseHref ? (
            <SafeLink href={releaseHref} className="uc-link" style={{ marginInlineStart: 'auto' }}>
              Releases
            </SafeLink>
          ) : null}
        </div>
        ) : null}
      </div>
      <MdDialog
        open={qqOpen}
        onClose={() => setQqOpen(false)}
        title="QQ交流群"
        size="sm"
        footer={<MdButton variant="tonal" autoFocus onClick={() => setQqOpen(false)}>关闭</MdButton>}
      >
        <p className="uc-tabular" style={{ margin: 0 }}>群号：<strong>{QQ_GROUP_NUMBER}</strong></p>
      </MdDialog>
      {rollbackTarget ? (
        <MdDialog
          open
          onClose={() => { if (!applying) closeRollback(); }}
          closedBy={applying ? 'none' : 'any'}
          size="sm"
          title="回退插件版本？"
          footer={(
            <>
              <MdButton
                buttonRef={(button) => button?.setAttribute('autofocus', '')}
                variant="text"
                disabled={applying}
                onClick={closeRollback}
              >
                取消
              </MdButton>
              <MdButton
                variant="filled"
                disabled={applying || checking}
                onClick={() => void handleApplyUpdate('rollback', rollbackTarget)}
              >
                {`回退到 v${rollbackTarget}`}
              </MdButton>
            </>
          )}
        >
          <p className="uc-tabular" style={{ margin: 0 }}>
            当前版本 <strong>{`v${versionText ?? '…'}`}</strong> → 目标版本 <strong>{`v${rollbackTarget}`}</strong>
          </p>
          <p className="uc-muted" style={{ margin: 0 }}>
            仅替换插件，不还原个人数据，旧版可能没有回退入口。
          </p>
        </MdDialog>
      ) : null}
    </div>
  );
}
