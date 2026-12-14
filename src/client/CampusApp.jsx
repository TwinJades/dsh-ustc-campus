import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createSchoolStatusSync } from './school-status.mjs';
import { ensureCampusStyles } from '../material.mjs';
import {
  getNavOrder,
  readStoredInterests, writeStoredInterests,
  getResolvedTheme,
  getThemePalette,
  getThemePreference,
  saveNavOrder,
  SNACKBAR_DURATION_MS,
  subscribeCampusResult,
  subscribeTheme,
  takePendingCampusResult
} from './api.mjs';
import { AgendaView } from './AgendaView.jsx';
import { AppearanceSettings } from './AppearanceSettings.jsx';
import { BbUploadDialog, LibraryBookingDialog } from './DeepLinkDialogs.jsx';
import { FeedView } from './FeedView.jsx';
import {
  CalendarIcon,
  NewspaperIcon,
  NotifAiIcon,
  ServicesIcon
} from './icons.jsx';
import { NotifAiView } from './NotifAiView.jsx';
import { PluginInfoDrawer } from './PluginInfoDrawer.jsx';
import { AccountStatusPill, SchoolAccountDialog } from './SchoolAccountDialog.jsx';
import { ServicesView } from './ServicesView.jsx';
import { MdSnackbar } from './ui.jsx';
import { WorkbenchNav } from './WorkbenchNav.jsx';

const NAV_ITEMS = {
  agenda: { label: '日程', subtitle: '北京时间 · 周历与待办', icon: CalendarIcon },
  feed: { label: '资讯', subtitle: '25 官方源 · 二课与推荐', icon: NewspaperIcon },
  services: { label: '校务', subtitle: '班车 · 成绩考试 · 直达', icon: ServicesIcon },
  notifai: { label: 'NotifAI', subtitle: '全校公开通知 · 摘要与截止', icon: NotifAiIcon }
};

export function CampusApp({ openFaultDiagnosis }) {
  const [navOrder, setNavOrder] = useState(getNavOrder);
  const [activeTab, setActiveTab] = useState(() => navOrder[0] ?? 'agenda');
  const [visitedTabs, setVisitedTabs] = useState(() => new Set([navOrder[0] ?? 'agenda']));
  const [themePreference, setThemePreference] = useState(() => getThemePreference());
  const [resolvedTheme, setResolvedTheme] = useState(() => getResolvedTheme());
  const [palette, setPalette] = useState(getThemePalette);
  const [schoolStatus, setSchoolStatus] = useState(null);
  const [accountVersion, setAccountVersion] = useState(0);
  const [recoveryVersion, setRecoveryVersion] = useState(0);
  const [youthTarget, setYouthTarget] = useState(null);
  const clearYouthTarget = useCallback(() => setYouthTarget(null), []);
  const [interests,setInterests] = useState(readStoredInterests);
  const updateInterests = useCallback(next => {
    writeStoredInterests(next);
    setInterests(next);
  }, []);
  const [schoolDialogOpen, setSchoolDialogOpen] = useState(false);

  // Deep-link states
  const [focusTarget, setFocusTarget] = useState(null);
  const [bbDialogState, setBbDialogState] = useState({ open: false, bbId: null });
  const [libDialogState, setLibDialogState] = useState({ open: false, planId: null });
  const openingDiagnosisRef = useRef(false);

  // Snackbar & polling refs
  const [snackbar, setSnackbar] = useState(null);
  const snackTimerRef = useRef(null);
  const statusRef = useRef(null);

  useEffect(() => {
    ensureCampusStyles();
    return subscribeTheme(() => {
      setThemePreference(getThemePreference());
      setResolvedTheme(getResolvedTheme());
      setPalette(getThemePalette());
    });
  }, []);

  const selectTab = useCallback((tabId) => {
    setActiveTab(tabId);
    setVisitedTabs((prev) => {
      if (prev.has(tabId)) return prev;
      const next = new Set(prev);
      next.add(tabId);
      return next;
    });
  }, []);

  const openSchoolDialog = useCallback(() => setSchoolDialogOpen(true), []);
  const handleFocusHandled = useCallback(() => setFocusTarget(null), []);

  const dismissSnackbar = useCallback(() => {
    if (snackTimerRef.current) {
      clearTimeout(snackTimerRef.current);
      snackTimerRef.current = null;
    }
    setSnackbar(null);
  }, []);

  const showSnackbar = useCallback((next) => {
    if (snackTimerRef.current) clearTimeout(snackTimerRef.current);
    setSnackbar(next);
    snackTimerRef.current = setTimeout(() => {
      setSnackbar(null);
      snackTimerRef.current = null;
    }, SNACKBAR_DURATION_MS);
  }, []);

  const handleReportFault = useCallback(async (tool, fault) => {
    if (openingDiagnosisRef.current) return;
    openingDiagnosisRef.current = true;
    try {
      await openFaultDiagnosis(tool, fault);
    } catch {
      showSnackbar({ message: '未能启动 AI 诊断。可在主对话里请 AI 排查并向作者反馈。' });
    } finally {
      openingDiagnosisRef.current = false;
    }
  }, [openFaultDiagnosis, showSnackbar]);

  useEffect(() => () => {
    if (snackTimerRef.current) clearTimeout(snackTimerRef.current);
  }, []);

  const resetAccount = useCallback(() => {
    setBbDialogState({ open: false, bbId: null });
    setLibDialogState({ open: false, planId: null });
    setFocusTarget(null);
    setYouthTarget(null);
    dismissSnackbar();
    setAccountVersion(v => v + 1);
  }, [dismissSnackbar]);

  const acceptStatus = useCallback((status, rechecked = false) => {
    const previous = statusRef.current;
    const changed = previous && (previous.accountEpoch !== status.accountEpoch
      || (previous.state !== 'signed_out' && status.state === 'signed_out'));
    const recovered = previous && status.state === 'connected' && (rechecked || previous.state !== 'connected'
      || previous.sessionVersion !== status.sessionVersion
      || (previous.blackboard?.interactive && !status.blackboard?.interactive));
    statusRef.current = status;
    setSchoolStatus(status);
    if (changed) resetAccount();
    else if (recovered) setRecoveryVersion(v => v + 1);
    if (status.state === 'pending' && status.reason === 'mfa' && previous?.reason !== 'mfa') {
      showSnackbar({ message: '学校需要本人验证，请从任务栏打开学校浏览器完成验证。' });
    }
    return changed ? undefined : status.state;
  }, [resetAccount, showSnackbar]);

  const [coordinator] = useState(() => createSchoolStatusSync(acceptStatus));
  const syncSchoolStatus = coordinator.sync;
  const refreshStatus = useCallback(() => {
    // A failed passive status check cannot invalidate the last known owner.
    void syncSchoolStatus().catch(() => {});
  }, [syncSchoolStatus]);
  const receiveStatus = useCallback((status, rechecked = false) => {
    coordinator.cancel();
    acceptStatus(status, rechecked);
  }, [coordinator, acceptStatus]);

  useEffect(() => coordinator.cancel, [coordinator]);
  useEffect(() => {
    void syncSchoolStatus({ resume: activeTab === 'services' && !schoolDialogOpen }).catch(() => {});
  }, [activeTab, schoolDialogOpen, syncSchoolStatus]);
  const watching = !schoolStatus || schoolStatus.state === 'pending' || schoolStatus.blackboard?.interactive;
  useEffect(() => {
    const refreshVisible = () => { if (!document.hidden) refreshStatus(); };
    window.addEventListener('focus', refreshVisible);
    document.addEventListener('visibilitychange', refreshVisible);
    // Only read the local Host status. Detect a background reconnect even if
    // the renderer missed both edges of connected → pending → connected.
    const timer = setInterval(refreshVisible, watching ? 2000 : 15000);
    return () => {
      clearInterval(timer);
      window.removeEventListener('focus', refreshVisible);
      document.removeEventListener('visibilitychange', refreshVisible);
    };
  }, [refreshStatus, watching]);

  const handleOpenResult = useCallback((target) => {
    if (!target) return;
    if (target.schoolLogin) {
      openSchoolDialog();
      return;
    }
    if (target.youthId) {
      selectTab('feed');
      setYouthTarget({ id: target.youthId });
      return;
    }
    if (target.bbId) {
      setBbDialogState({ open: true, bbId: target.bbId });
      return;
    }
    if (target.planId) {
      setLibDialogState({ open: true, planId: target.planId });
      return;
    }
    selectTab('agenda');
    setFocusTarget({ ...target, _nonce: Date.now() });
  }, [openSchoolDialog, selectTab]);

  useEffect(() => {
    const unsub = subscribeCampusResult(handleOpenResult);
    const pending = takePendingCampusResult();
    if (pending) handleOpenResult(pending);
    return unsub;
  }, [handleOpenResult]);

  const handleSchoolStateHint = useCallback((state) => {
    if (state && state !== statusRef.current?.state) refreshStatus();
  }, [refreshStatus]);

  const currentNav = NAV_ITEMS[activeTab] ?? NAV_ITEMS.agenda;

  return (
    <div className="uc-workbench" data-uc-theme={resolvedTheme} data-uc-palette={palette}>
      <WorkbenchNav
        order={navOrder}
        items={NAV_ITEMS}
        active={activeTab}
        onSelect={selectTab}
        onReorder={(order) => setNavOrder(saveNavOrder(order))}
      />

      {/* Main Content Area */}
      <div className="uc-main-column">
        <header className="uc-top-bar">
          <div className="uc-top-bar-title">
            <h1>{currentNav.label}</h1>
            <span className="uc-top-bar-sub">{currentNav.subtitle}</span>
          </div>

          <div className="uc-top-bar-actions">
            <PluginInfoDrawer onShowSnackbar={showSnackbar} onReportFault={handleReportFault} />
            <AppearanceSettings preference={themePreference} palette={palette} />
            <AccountStatusPill
              schoolStatus={schoolStatus}
              onClick={openSchoolDialog}
            />
          </div>
        </header>

        <main key={accountVersion} className="uc-scroll-area">
          {visitedTabs.has('agenda') ? (
            <div className="uc-tab-pane" hidden={activeTab !== 'agenda'}>
              <AgendaView
                active={activeTab === 'agenda'}
                accountVersion={accountVersion}
                schoolStatus={schoolStatus}
                onOpenSchoolDialog={openSchoolDialog}
                recoveryVersion={recoveryVersion}
                onSchoolStateHint={handleSchoolStateHint}
                onShowSnackbar={showSnackbar}
                onReportFault={handleReportFault}
                focusTarget={focusTarget}
                onFocusHandled={handleFocusHandled}
              />
            </div>
          ) : null}

          {visitedTabs.has('feed') ? (
            <div className="uc-tab-pane" hidden={activeTab !== 'feed'}>
              <FeedView
                youthTarget={youthTarget} onYouthTargetHandled={clearYouthTarget}
                interests={interests} onInterestsChange={updateInterests}
                active={activeTab === 'feed'}
                accountVersion={accountVersion}
                onShowSnackbar={showSnackbar}
                onReportFault={handleReportFault}
              />
            </div>
          ) : null}

          {visitedTabs.has('services') ? (
            <div className="uc-tab-pane" hidden={activeTab !== 'services'}>
              <ServicesView
                active={activeTab === 'services'}
                onSyncSchoolStatus={syncSchoolStatus}
                recoveryVersion={recoveryVersion}
                accountVersion={accountVersion}
                schoolStatus={schoolStatus}
                onOpenSchoolDialog={openSchoolDialog}
                onReportFault={handleReportFault}
              />
            </div>
          ) : null}

          {visitedTabs.has('notifai') ? (
            <div className="uc-tab-pane" hidden={activeTab !== 'notifai'}>
              <NotifAiView
                localInterests={interests} onInterestsChange={updateInterests}
                active={activeTab === 'notifai'}
                accountVersion={accountVersion}
                onShowSnackbar={showSnackbar}
                onReportFault={handleReportFault}
              />
            </div>
          ) : null}
        </main>
      </div>

      {/* School Account Dialog */}
      <SchoolAccountDialog
        open={schoolDialogOpen}
        onClose={() => setSchoolDialogOpen(false)}
        schoolStatus={schoolStatus}
        onStatusUpdate={receiveStatus}
      />

      {/* Hidden Deep-Link Compatibility Dialogs */}
      <BbUploadDialog
        key={'bb' + accountVersion + ':' + bbDialogState.bbId}
        open={bbDialogState.open}
        bbId={bbDialogState.bbId}
        onClose={() => setBbDialogState({ open: false, bbId: null })}
        onReportFault={handleReportFault}
      />
      <LibraryBookingDialog
        key={'library' + accountVersion}
        open={libDialogState.open}
        planId={libDialogState.planId}
        onClose={() => setLibDialogState({ open: false, planId: null })}
        onReportFault={handleReportFault}
      />

      {/* Global Snackbar */}
      <MdSnackbar snackbar={snackbar} onDismiss={dismissSnackbar} />
    </div>
  );
}
