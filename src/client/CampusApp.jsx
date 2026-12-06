import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ensureCampusStyles } from '../material.mjs';
import {
  CAMPUS_REPOSITORY_URL,
  campusApi,
  cycleThemePref,
  getResolvedTheme,
  getThemePreference,
  subscribeCampusResult,
  subscribeTheme,
  takePendingCampusResult,
  themeToggleLabel
} from './api.mjs';
import { AgendaView } from './AgendaView.jsx';
import { BbUploadDialog, LibraryBookingDialog } from './DeepLinkDialogs.jsx';
import { FeedView } from './FeedView.jsx';
import {
  CalendarIcon,
  CampusCapIcon,
  GitHubIcon,
  MonitorIcon,
  MoonIcon,
  NewspaperIcon,
  ServicesIcon,
  SunIcon
} from './icons.jsx';
import { AccountStatusPill, SchoolAccountDialog } from './SchoolAccountDialog.jsx';
import { ServicesView } from './ServicesView.jsx';
import { MdIconButton, MdSnackbar } from './ui.jsx';

const NAV_ITEMS = [
  { id: 'agenda', label: '日程', subtitle: '北京时间 · 周历与待办', icon: CalendarIcon },
  { id: 'feed', label: '资讯', subtitle: '25 官方源 · 二课与推荐', icon: NewspaperIcon },
  { id: 'services', label: '校务', subtitle: '班车 · 成绩考试 · 直达', icon: ServicesIcon }
];

export function CampusApp() {
  const [activeTab, setActiveTab] = useState('agenda');
  const [themePreference, setThemePreference] = useState(() => getThemePreference());
  const [resolvedTheme, setResolvedTheme] = useState(() => getResolvedTheme());
  const [schoolStatus, setSchoolStatus] = useState(null);
  const [accountVersion, setAccountVersion] = useState(0);
  const [schoolDialogOpen, setSchoolDialogOpen] = useState(false);

  // Deep-link states
  const [focusTarget, setFocusTarget] = useState(null);
  const [bbDialogState, setBbDialogState] = useState({ open: false, bbId: null });
  const [libDialogState, setLibDialogState] = useState({ open: false, planId: null });

  // Snackbar
  const [snackbar, setSnackbar] = useState(null);
  const snackTimerRef = useRef(null);
  const watchTimerRef = useRef(null);

  useEffect(() => {
    ensureCampusStyles();
    return subscribeTheme(() => {
      setThemePreference(getThemePreference());
      setResolvedTheme(getResolvedTheme());
    });
  }, []);

  const showSnackbar = useCallback((next) => {
    if (snackTimerRef.current) clearTimeout(snackTimerRef.current);
    setSnackbar(next);
    snackTimerRef.current = setTimeout(() => {
      setSnackbar(null);
      snackTimerRef.current = null;
    }, 4500);
  }, []);

  useEffect(() => () => {
    if (snackTimerRef.current) clearTimeout(snackTimerRef.current);
    if (watchTimerRef.current) clearInterval(watchTimerRef.current);
  }, []);

  const stopWatchingPending = useCallback(() => {
    if (watchTimerRef.current) {
      clearInterval(watchTimerRef.current);
      watchTimerRef.current = null;
    }
  }, []);

  const startWatchingPending = useCallback(() => {
    if (watchTimerRef.current) return;
    watchTimerRef.current = setInterval(async () => {
      try {
        const status = await campusApi('school-status');
        setSchoolStatus((prev) => {
          if (status.state === 'pending' && status.reason === 'mfa' && prev?.reason !== 'mfa') {
            showSnackbar({ message: '学校需要本人验证，请从任务栏打开学校浏览器完成验证。' });
          }
          return status;
        });
        if (status.state !== 'pending') {
          stopWatchingPending();
          if (status.state === 'connected') {
            setAccountVersion((v) => v + 1);
          }
        }
      } catch {
        /* retry next tick */
      }
    }, 2000);
  }, [showSnackbar, stopWatchingPending]);

  const syncSchoolStatus = useCallback(async () => {
    try {
      const status = await campusApi('school-status');
      setSchoolStatus(status);
      if (status.state === 'pending') startWatchingPending();
    } catch {
      /* ignore status refresh failure */
    }
  }, [startWatchingPending]);

  useEffect(() => {
    void syncSchoolStatus();
  }, [activeTab, syncSchoolStatus]);

  const handleOpenResult = useCallback((target) => {
    if (!target) return;
    if (target.bbId) {
      setBbDialogState({ open: true, bbId: target.bbId });
      return;
    }
    if (target.planId) {
      setLibDialogState({ open: true, planId: target.planId });
      return;
    }
    setActiveTab('agenda');
    setFocusTarget({ ...target, _nonce: Date.now() });
  }, []);

  useEffect(() => {
    const unsub = subscribeCampusResult(handleOpenResult);
    const pending = takePendingCampusResult();
    if (pending) handleOpenResult(pending);
    return unsub;
  }, [handleOpenResult]);

  const currentNav = NAV_ITEMS.find((n) => n.id === activeTab) ?? NAV_ITEMS[0];

  return (
    <div className="uc-workbench" data-uc-theme={resolvedTheme}>
      {/* Adaptive Navigation Rail (Desktop) / Bottom Bar (Narrow) */}
      <nav className="uc-nav-rail" aria-label="校园工作台导航">
        <div className="uc-brand-mark" aria-hidden="true">
          <CampusCapIcon size={22} />
        </div>
        <div className="uc-nav-items">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const current = item.id === activeTab;
            return (
              <button
                key={item.id}
                type="button"
                className="uc-nav-item"
                aria-current={current ? 'page' : undefined}
                onClick={() => setActiveTab(item.id)}
              >
                <span className="uc-nav-indicator">
                  <Icon size={20} />
                </span>
                <span>{item.label}</span>
              </button>
            );
          })}
        </div>
      </nav>

      {/* Main Content Area */}
      <div className="uc-main-column">
        <header className="uc-top-bar">
          <div className="uc-top-bar-title">
            <h1>{currentNav.label}</h1>
            <span className="uc-top-bar-sub">{currentNav.subtitle}</span>
          </div>

          <div className="uc-top-bar-actions">
            <a className="uc-icon-btn" href={CAMPUS_REPOSITORY_URL} target="_blank" rel="noopener noreferrer"
              aria-label="打开项目 GitHub 仓库（新窗口）" title="项目 GitHub 仓库">
              <GitHubIcon />
            </a>
            <MdIconButton
              label={themeToggleLabel(themePreference, resolvedTheme)}
              onClick={() => cycleThemePref()}
            >
              {themePreference === 'system'
                ? <MonitorIcon size={18} />
                : themePreference === 'dark'
                  ? <MoonIcon size={18} />
                  : <SunIcon size={18} />}
            </MdIconButton>

            <AccountStatusPill
              schoolStatus={schoolStatus}
              onClick={() => setSchoolDialogOpen(true)}
            />
          </div>
        </header>

        <main className="uc-scroll-area">
          {activeTab === 'agenda' ? (
            <AgendaView
              active={activeTab === 'agenda'}
              accountVersion={accountVersion}
              schoolStatus={schoolStatus}
              onOpenSchoolDialog={() => setSchoolDialogOpen(true)}
              onWatchPending={startWatchingPending}
              onSchoolStateHint={(state) => {
                if (state && state !== schoolStatus?.state) void syncSchoolStatus();
              }}
              onShowSnackbar={showSnackbar}
              focusTarget={focusTarget}
              onFocusHandled={() => setFocusTarget(null)}
            />
          ) : null}

          {activeTab === 'feed' ? (
            <FeedView
              active={activeTab === 'feed'}
              accountVersion={accountVersion}
              onShowSnackbar={showSnackbar}
            />
          ) : null}

          {activeTab === 'services' ? (
            <ServicesView
              active={activeTab === 'services'}
              accountVersion={accountVersion}
              schoolStatus={schoolStatus}
              onOpenSchoolDialog={() => setSchoolDialogOpen(true)}
            />
          ) : null}
        </main>
      </div>

      {/* School Account Dialog */}
      <SchoolAccountDialog
        open={schoolDialogOpen}
        onClose={() => setSchoolDialogOpen(false)}
        schoolStatus={schoolStatus}
        onStatusUpdate={(next) => {
          setSchoolStatus(next);
          if (next?.state !== 'pending') stopWatchingPending();
        }}
        onAccountChanged={() => setAccountVersion((v) => v + 1)}
        onWatchPending={startWatchingPending}
      />

      {/* Hidden Deep-Link Compatibility Dialogs */}
      <BbUploadDialog
        open={bbDialogState.open}
        bbId={bbDialogState.bbId}
        onClose={() => setBbDialogState({ open: false, bbId: null })}
      />
      <LibraryBookingDialog
        open={libDialogState.open}
        planId={libDialogState.planId}
        onClose={() => setLibDialogState({ open: false, planId: null })}
      />

      {/* Global Snackbar */}
      <MdSnackbar snackbar={snackbar} onDismiss={() => setSnackbar(null)} />
    </div>
  );
}
