import React, { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { createSchoolStatusSync } from './school-status.mjs';
import { ensureCampusStyles } from '../material.mjs';
import {
  campusApi, DAY_MS, hasCampusPreferences, getNavOrder,
  readStoredInterests, writeStoredInterests,
  resolveVisibleNavOrder,
  getResolvedTheme,
  getThemePalette,
  getThemePreference,
  safeExternalUrl,
  saveNavOrder,
  shClock,
  shIsoDate,
  SNACKBAR_DURATION_MS,
  subscribeAgendaRefresh,
  subscribeCampusResult,
  subscribeTheme,
  takePendingCampusResult,
  triggerAgendaRefresh
} from './api.mjs';
import { CampusTour } from './CampusTour.jsx';
import { AgendaView } from './AgendaView.jsx';
import { AppearanceSettings } from './AppearanceSettings.jsx';
import { BbUploadDialog, LibraryBookingDialog } from './DeepLinkDialogs.jsx';
import { getCampusUiRegistry, PluginErrorBoundary } from './ext-ui.mjs';
import { builtinQuickLinksFor } from '../builtin-plugins.mjs';
import { FeedProfileDialog } from './FeedProfileDialog.jsx';
import { FeedView } from './FeedView.jsx';
import {
  CalendarIcon,
  NewspaperIcon,
  PluginsIcon,
  ServicesIcon
} from './icons.jsx';
import { PluginInfoDrawer } from './PluginInfoDrawer.jsx';
import { PluginsView } from './PluginsView.jsx';
import { AccountStatusPill, SchoolAccountDialog } from './SchoolAccountDialog.jsx';
import { ServicesView } from './ServicesView.jsx';
import {
  MdBadge,
  MdButton,
  MdChip,
  MdDialog,
  MdIconButton,
  MdSegmentedButton,
  MdSnackbar,
  MdStatusBanner,
  MdSwitch,
  SafeLink
} from './ui.jsx';
import { WorkbenchNav } from './WorkbenchNav.jsx';

const BUILTIN_NAV_ITEMS = {
  agenda: { label: '日程', subtitle: '北京时间 · 周历与待办', icon: CalendarIcon },
  feed: { label: '资讯', subtitle: '25 官方源 · 二课与推荐', icon: NewspaperIcon },
  services: { label: '校务', subtitle: '班车 · 成绩考试 · 直达', icon: ServicesIcon },
  plugins: { label: '插件', subtitle: '扩展中心 · 市场与发现', icon: PluginsIcon }
};

export function CampusApp({ openFaultDiagnosis, openSignup }) {
  const registry = useMemo(() => getCampusUiRegistry(), []);
  const uiSnapshot = useSyncExternalStore(registry.subscribe, registry.getSnapshot, registry.getSnapshot);
  const [pluginState, setPluginState] = useState({ disabledBuiltins: [], disabledExternals: [] });

  useEffect(() => {
    let active = true;
    void campusApi('plugin-state').then((state) => {
      if (active && state && typeof state === 'object') {
        setPluginState({
          disabledBuiltins: Array.isArray(state.disabledBuiltins) ? state.disabledBuiltins : [],
          disabledExternals: Array.isArray(state.disabledExternals) ? state.disabledExternals : []
        });
      }
    }).catch(() => {});
    return () => { active = false; };
  }, []);

  const disabledBuiltins = useMemo(() => new Set(pluginState.disabledBuiltins), [pluginState.disabledBuiltins]);
  const disabledExternals = useMemo(() => new Set(pluginState.disabledExternals), [pluginState.disabledExternals]);
  const enabledUiTabs = useMemo(
    () => uiSnapshot.tabs.filter(tab => !disabledExternals.has(tab.pluginId || tab.id)),
    [uiSnapshot.tabs, disabledExternals]
  );
  const enabledServiceCards = useMemo(
    () => uiSnapshot.serviceCards.filter(card => !disabledExternals.has(card.pluginId || card.id)),
    [uiSnapshot.serviceCards, disabledExternals]
  );
  const enabledQuickLinks = useMemo(
    () => uiSnapshot.quickLinks.filter(link => !disabledExternals.has(link.pluginId || link.id)),
    [uiSnapshot.quickLinks, disabledExternals]
  );
  const hasServicesContent = useMemo(() => (
    !disabledBuiltins.has('transit')
    || !disabledBuiltins.has('academics')
    || builtinQuickLinksFor(disabledBuiltins).length > 0
    || enabledServiceCards.length > 0
    || enabledQuickLinks.length > 0
  ), [disabledBuiltins, enabledServiceCards.length, enabledQuickLinks.length]);

  const navItems = useMemo(() => {
    const items = {};
    if (!disabledBuiltins.has('agenda')) items.agenda = BUILTIN_NAV_ITEMS.agenda;
    if (!disabledBuiltins.has('feed')) items.feed = BUILTIN_NAV_ITEMS.feed;
    if (hasServicesContent) items.services = BUILTIN_NAV_ITEMS.services;
    items.plugins = BUILTIN_NAV_ITEMS.plugins;
    for (const tab of enabledUiTabs) {
      if (!items[tab.id]) {
        items[tab.id] = {
          label: tab.label,
          subtitle: tab.subtitle || '第三方校园扩展',
          icon: tab.icon || PluginsIcon,
          pluginId: tab.pluginId,
          Component: tab.Component
        };
      }
    }
    return items;
  }, [disabledBuiltins, hasServicesContent, enabledUiTabs]);

  const [savedNavOrder, setSavedNavOrder] = useState(getNavOrder);
  const navOrder = useMemo(
    () => resolveVisibleNavOrder(savedNavOrder, Object.keys(navItems)),
    [savedNavOrder, navItems]
  );
  const [activeTab, setActiveTab] = useState(() => navOrder[0] ?? 'plugins');
  const [visitedTabs, setVisitedTabs] = useState(() => new Set([navOrder[0] ?? 'plugins']));
  const effectiveActiveTab = navItems[activeTab] ? activeTab : (navOrder[0] ?? 'plugins');
  useEffect(() => {
    if (effectiveActiveTab !== activeTab) {
      setActiveTab(effectiveActiveTab);
      setVisitedTabs((prev) => {
        if (prev.has(effectiveActiveTab)) return prev;
        const next = new Set(prev);
        next.add(effectiveActiveTab);
        return next;
      });
    }
  }, [effectiveActiveTab, activeTab]);
  const [profileDialogOpen, setProfileDialogOpen] = useState(false);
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

  const [tourStep, setTourStep] = useState(0);
  const accountTarget = useRef(null), linksTarget = useRef(null), settingsTarget = useRef(null);
  const openedByTour = useRef(false), deepLink = useRef(false);
  const writes = useRef(Promise.resolve());
  const saveStep = useCallback(step => {
    const request = writes.current.then(() => campusApi('onboarding-set', { step }));
    writes.current = request.catch(() => {});
    return request;
  }, []);
  const moveTour = useCallback(step => {
    setTourStep(step);
    void saveStep(step).catch(() => {});
  }, [saveStep]);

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
    deepLink.current = true;
    if (target.schoolLogin) {
      openSchoolDialog();
      return;
    }
    if (target.extPluginId) {
      const matchedTab = enabledUiTabs.find(t => t.pluginId === target.extPluginId || t.id === target.extPluginId);
      if (matchedTab) selectTab(matchedTab.id);
      registry.dispatchDeepLink(target.extPluginId, target.extPath ?? '', target.extQuery ?? {});
      return;
    }
    if (target.youthId) {
      if (!disabledBuiltins.has('feed')) selectTab('feed');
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
    if (!disabledBuiltins.has('agenda')) selectTab('agenda');
    setFocusTarget({ ...target, _nonce: Date.now() });
  }, [openSchoolDialog, registry, selectTab, enabledUiTabs, disabledBuiltins]);

  useEffect(() => {
    const unsub = subscribeCampusResult(handleOpenResult);
    const pending = takePendingCampusResult();
    if (pending) handleOpenResult(pending);
    return unsub;
  }, [handleOpenResult]);

  useEffect(() => {
    if (deepLink.current) return;
    let disposed = false;
    const initialQueue = writes.current;
    void campusApi('onboarding-get').then(async record => {
      if (disposed || deepLink.current || initialQueue !== writes.current || !Number.isInteger(record?.step)
        || record.step < 1 || record.step > 4 || typeof record.started !== 'boolean') return;
      if (!record.started) {
        const step = hasCampusPreferences() ? 0 : 1;
        await saveStep(step);
        if (disposed || deepLink.current || !step) return;
      }
      setTourStep(record.step);
    }).catch(() => {});
    return () => { disposed = true; };
  }, [saveStep]);

  const tourPaused = schoolDialogOpen || bbDialogState.open || libDialogState.open || profileDialogOpen || Boolean(focusTarget || youthTarget);
  const handleSchoolStateHint = useCallback((state) => {
    if (state && state !== statusRef.current?.state) refreshStatus();
  }, [refreshStatus]);

  const openProfileDialog = useCallback(() => setProfileDialogOpen(true), []);
  const extensionKit = useMemo(() => ({
    MdBadge,
    MdButton,
    MdChip,
    MdDialog,
    MdIconButton,
    MdSegmentedButton,
    MdStatusBanner,
    MdSwitch,
    SafeLink
  }), []);
  const extensionCampus = useMemo(() => ({
    openProfileDialog,
    showSnackbar,
    interests,
    onInterestsChange: updateInterests,
    triggerAgendaRefresh,
    subscribeAgendaRefresh,
    theme: resolvedTheme,
    palette,
    accountVersion,
    selectTab,
    dateUtils: { DAY_MS, shIsoDate, shClock, safeExternalUrl }
  }), [openProfileDialog, showSnackbar, interests, updateInterests, resolvedTheme, palette, accountVersion, selectTab]);

  const handleReorder = useCallback((visibleOrder) => {
    const visibleSet = new Set(visibleOrder);
    const preserved = savedNavOrder.filter(id => !visibleSet.has(id));
    setSavedNavOrder(saveNavOrder([...visibleOrder, ...preserved]));
  }, [savedNavOrder]);

  const currentNav = navItems[effectiveActiveTab] ?? navItems.plugins ?? BUILTIN_NAV_ITEMS.plugins;

  return (
    <div className="uc-workbench" data-uc-theme={resolvedTheme} data-uc-palette={palette}>
      <WorkbenchNav
        order={navOrder}
        items={navItems}
        active={effectiveActiveTab}
        onSelect={selectTab}
        onReorder={handleReorder}
      />

      {/* Main Content Area */}
      <div className="uc-main-column">
        <header className="uc-top-bar">
          <div className="uc-top-bar-title">
            <h1>{currentNav.label}</h1>
            <span className="uc-top-bar-sub">{currentNav.subtitle}</span>
          </div>

          <div className="uc-top-bar-actions">
            <PluginInfoDrawer tourStep={tourStep} tourTargetRef={linksTarget} onShowSnackbar={showSnackbar} onReportFault={handleReportFault} />
            <AppearanceSettings tourStep={tourStep} tourTargetRef={settingsTarget} onReplayTour={() => moveTour(1)} preference={themePreference} palette={palette} />
            <AccountStatusPill
              buttonRef={accountTarget}
              schoolStatus={schoolStatus}
              onClick={() => { openedByTour.current = tourStep === 1; openSchoolDialog(); }}
            />
          </div>
        </header>

        <main key={accountVersion} className="uc-scroll-area">
          {!disabledBuiltins.has('agenda') && visitedTabs.has('agenda') ? (
            <div className="uc-tab-pane" hidden={effectiveActiveTab !== 'agenda'}>
              <AgendaView
                active={effectiveActiveTab === 'agenda'}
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

          {!disabledBuiltins.has('feed') && visitedTabs.has('feed') ? (
            <div className="uc-tab-pane" hidden={effectiveActiveTab !== 'feed'}>
              <FeedView openSignup={openSignup}
                youthTarget={youthTarget} onYouthTargetHandled={clearYouthTarget}
                interests={interests} onInterestsChange={updateInterests}
                active={effectiveActiveTab === 'feed'}
                accountVersion={accountVersion}
                onShowSnackbar={showSnackbar}
                onReportFault={handleReportFault}
              />
            </div>
          ) : null}

          {hasServicesContent && visitedTabs.has('services') ? (
            <div className="uc-tab-pane" hidden={effectiveActiveTab !== 'services'}>
              <ServicesView
                active={effectiveActiveTab === 'services'}
                onSyncSchoolStatus={syncSchoolStatus}
                recoveryVersion={recoveryVersion}
                accountVersion={accountVersion}
                schoolStatus={schoolStatus}
                onOpenSchoolDialog={openSchoolDialog}
                onReportFault={handleReportFault}
                kit={extensionKit}
                campus={extensionCampus}
                disabledBuiltins={disabledBuiltins}
                disabledExternals={disabledExternals}
              />
            </div>
          ) : null}

          {visitedTabs.has('plugins') ? (
            <div className="uc-tab-pane" hidden={effectiveActiveTab !== 'plugins'}>
              <PluginsView
                active={effectiveActiveTab === 'plugins'}
                pluginState={pluginState}
                onPluginStateChange={setPluginState}
                onSelectTab={selectTab}
                onShowSnackbar={showSnackbar}
              />
            </div>
          ) : null}

          {enabledUiTabs.map((tab) => (
            visitedTabs.has(tab.id) ? (
              <div key={tab.id} className="uc-tab-pane" hidden={effectiveActiveTab !== tab.id}>
                <PluginErrorBoundary pluginName={tab.label}>
                  <tab.Component
                    active={effectiveActiveTab === tab.id}
                    accountVersion={accountVersion}
                    recoveryVersion={recoveryVersion}
                    schoolStatus={schoolStatus}
                    kit={extensionKit}
                    campus={extensionCampus}
                    onShowSnackbar={showSnackbar}
                    onOpenProfileDialog={openProfileDialog}
                    onSelectTab={selectTab}
                  />
                </PluginErrorBoundary>
              </div>
            ) : null
          ))}
        </main>
      </div>

      {/* School Account Dialog */}
      <SchoolAccountDialog
        open={schoolDialogOpen}
        onClose={() => {
          setSchoolDialogOpen(false);
          if (openedByTour.current && tourStep === 1) moveTour(2);
          openedByTour.current = false;
        }}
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

      <CampusTour step={tourStep} onStep={moveTour} paused={tourPaused} connected={schoolStatus?.state === 'connected'}
        targetRef={tourStep === 2 ? linksTarget : tourStep >= 3 ? settingsTarget : accountTarget} />

      <FeedProfileDialog
        open={profileDialogOpen}
        onClose={() => setProfileDialogOpen(false)}
        interests={interests}
        onInterestsChange={updateInterests}
        onProfileChanged={() => {}}
      />

      {/* Global Snackbar */}
      <MdSnackbar snackbar={snackbar} onDismiss={dismissSnackbar} />
    </div>
  );
}
