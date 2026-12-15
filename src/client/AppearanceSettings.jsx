import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import {
  campusApi,
  setThemePalette,
  setThemePreference,
  THEME_PALETTE_LABELS,
  THEME_PREFERENCE_LABELS
} from './api.mjs';
import { CheckIcon, SettingsIcon } from './icons.jsx';
import { MdButton, MdIconButton, MdSegmentedButton, MdStatusBanner } from './ui.jsx';

const modes = Object.entries(THEME_PREFERENCE_LABELS).map(([value, label]) => ({ value, label }));

const FEEDBACK_SWITCHES = [
  {
    key: 'autoFaults',
    label: '自动报告插件故障',
    description: '通过 gh 向公开仓库自动提交符合条件的故障报告。'
  },
  {
    key: 'compatibility',
    label: '参与兼容性反馈',
    description: '通过 gh 在兼容性专帖反馈系统、浏览器和功能运行情况。'
  }
];
const FEEDBACK_NOTE = '自动报告正文不含学校账号、密码、个人文件或校园业务内容。';
const LOAD_ERROR_TEXT = '无法读取反馈设置，请稍后重试。';
const SAVE_ERROR_TEXT = '无法保存反馈设置，请稍后重试。';
const INVALID_ERROR_TEXT = '反馈设置返回格式异常，请稍后重试。';

function parsePreferences(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (typeof value.autoFaults !== 'boolean' || typeof value.compatibility !== 'boolean') return null;
  return {
    autoFaults: value.autoFaults,
    compatibility: value.compatibility,
    error: typeof value.error === 'string' && value.error.trim() ? value.error.trim() : ''
  };
}

function isPopoverOpen(el) {
  try {
    return Boolean(el?.matches?.(':popover-open'));
  } catch {
    return false;
  }
}

export function AppearanceSettings({ preference, palette, tourStep = 0, tourTargetRef, onReplayTour }) {
  const id = useId();
  const triggerRef = useRef(null);
  const panel = useRef(null);
  const wasTourOpenRef = useRef(false);
  const mountedRef = useRef(true);
  const didLoadRef = useRef(false);
  const loadSeqRef = useRef(0);
  const prefsRef = useRef(null);
  const committedRef = useRef(null);
  const queueRef = useRef([]);
  const runningRef = useRef(false);
  const lastFailedRef = useRef(null);

  const [prefs, setPrefs] = useState(null);
  const [errorMsg, setErrorMsg] = useState('');

  const tourManual = tourStep === 3 || tourStep === 4;

  const syncPosition = useCallback(() => {
    const el = panel.current;
    const btn = triggerRef.current;
    if (!el || !btn) return;
    const rect = btn.getBoundingClientRect();
    el.style.setProperty('--uc-appearance-x', `${Math.round(rect.right)}px`);
    el.style.setProperty('--uc-appearance-y', `${Math.round(rect.bottom + 6)}px`);
  }, []);

  const syncDisplayed = useCallback((base) => {
    const next = {
      autoFaults: base?.autoFaults ?? false,
      compatibility: base?.compatibility ?? false
    };
    for (const queued of queueRef.current) next[queued.key] = queued.enabled;
    prefsRef.current = next;
    setPrefs(next);
  }, []);

  const loadPreferences = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    setErrorMsg('');
    lastFailedRef.current = null;
    try {
      const value = await campusApi('feedback-preferences');
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      const parsed = parsePreferences(value);
      if (!parsed) {
        setErrorMsg(INVALID_ERROR_TEXT);
        return;
      }
      const next = { autoFaults: parsed.autoFaults, compatibility: parsed.compatibility };
      committedRef.current = next;
      prefsRef.current = next;
      setPrefs(next);
      setErrorMsg(parsed.error);
    } catch (err) {
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      setErrorMsg(err?.message || LOAD_ERROR_TEXT);
    }
  }, []);

  const processQueue = useCallback(async () => {
    if (runningRef.current) return;
    runningRef.current = true;
    try {
      while (queueRef.current.length) {
        const op = queueRef.current.shift();
        try {
          const value = await campusApi('feedback-set', { key: op.key, enabled: op.enabled });
          if (!mountedRef.current) {
            queueRef.current = [];
            return;
          }
          const parsed = parsePreferences(value);
          if (!parsed) throw new Error(INVALID_ERROR_TEXT);
          if (parsed.error) {
            setErrorMsg(parsed.error);
            lastFailedRef.current = { key: op.key, enabled: op.enabled };
            syncDisplayed(committedRef.current);
            continue;
          }
          const committed = { autoFaults: parsed.autoFaults, compatibility: parsed.compatibility };
          committedRef.current = committed;
          syncDisplayed(committed);
        } catch (err) {
          if (!mountedRef.current) {
            queueRef.current = [];
            return;
          }
          setErrorMsg(err?.message || SAVE_ERROR_TEXT);
          lastFailedRef.current = { key: op.key, enabled: op.enabled };
          syncDisplayed(committedRef.current);
        }
      }
    } finally {
      runningRef.current = false;
    }
  }, [syncDisplayed]);

  const enqueueSave = useCallback((key, enabled) => {
    const current = prefsRef.current;
    if (!current) return;
    const next = { ...current, [key]: enabled };
    prefsRef.current = next;
    setPrefs(next);
    setErrorMsg('');
    lastFailedRef.current = null;
    queueRef.current.push({ key, enabled });
    if (!runningRef.current) void processQueue();
  }, [processQueue]);

  const handleToggle = useCallback((key) => {
    const current = prefsRef.current;
    if (!current || typeof current[key] !== 'boolean') return;
    enqueueSave(key, !current[key]);
  }, [enqueueSave]);

  const handleRetry = useCallback(() => {
    const failed = lastFailedRef.current;
    if (failed) {
      const current = prefsRef.current;
      if (!current || typeof current[failed.key] !== 'boolean') return;
      if (current[failed.key] === failed.enabled) {
        lastFailedRef.current = null;
        void loadPreferences();
        return;
      }
      lastFailedRef.current = null;
      enqueueSave(failed.key, failed.enabled);
      return;
    }
    void loadPreferences();
  }, [enqueueSave, loadPreferences]);

  const closePanel = useCallback(() => {
    const el = panel.current;
    if (!el) return;
    try {
      if (isPopoverOpen(el)) el.hidePopover?.();
    } catch {
      /* ignore if already closed or detached */
    }
    wasTourOpenRef.current = false;
  }, []);

  const handleReplayTour = useCallback(() => {
    closePanel();
    onReplayTour?.();
  }, [closePanel, onReplayTour]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      queueRef.current = [];
    };
  }, []);

  useEffect(() => {
    if (didLoadRef.current) return;
    didLoadRef.current = true;
    void loadPreferences();
  }, [loadPreferences]);

  useEffect(() => {
    const el = panel.current;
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

  useEffect(() => {
    const el = panel.current;
    if (tourManual) {
      if (!el) return;
      if (!isPopoverOpen(el)) {
        try {
          el.showPopover?.();
          wasTourOpenRef.current = true;
        } catch {
          /* ignore when the native popover is unavailable */
        }
      }
      syncPosition();
      tourTargetRef?.current?.scrollIntoView({ block: 'nearest' });
      return;
    }
    if (wasTourOpenRef.current) {
      if (el) {
        try {
          if (isPopoverOpen(el)) el.hidePopover?.();
        } catch {
          /* ignore if already closed or detached */
        }
      }
      wasTourOpenRef.current = false;
    }
  }, [tourManual, tourStep, syncPosition]);

  return (
    <>
      <MdIconButton
        buttonRef={triggerRef}
        label="设置"
        {...{ popovertarget: id }}
        onClick={syncPosition}
      >
        <SettingsIcon />
      </MdIconButton>
      <div
        id={id}
        ref={panel}
        popover={tourManual ? 'manual' : 'auto'}
        className="uc-appearance uc-settings"
        role="group"
        aria-label="设置"
      >
        <div
          className="uc-settings-group uc-settings-appearance"
          role="group"
          aria-label="外观"
          ref={tourStep === 3 ? tourTargetRef : undefined}
        >
          <h2 className="uc-settings-heading">外观</h2>
          <MdSegmentedButton options={modes} value={preference} onChange={setThemePreference} ariaLabel="明暗模式" />
          <div className="uc-appearance-swatches" role="group" aria-label="配色">
            {Object.entries(THEME_PALETTE_LABELS).map(([swatchId, label]) => (
              <button
                key={swatchId}
                type="button"
                className="uc-appearance-swatch"
                data-swatch={swatchId}
                title={label}
                aria-label={label}
                aria-pressed={palette === swatchId}
                onClick={() => setThemePalette(swatchId)}
              >
                {palette === swatchId ? <CheckIcon size={20} /> : null}
              </button>
            ))}
          </div>
        </div>

        <div
          className="uc-settings-group uc-settings-privacy"
          role="group"
          aria-label="隐私与反馈"
          ref={tourStep === 4 ? tourTargetRef : undefined}
        >
          <h2 className="uc-settings-heading">隐私与反馈</h2>
          {errorMsg ? (
            <MdStatusBanner
              tone="error"
              action={(
                <MdButton variant="text" size="sm" onClick={handleRetry}>
                  重试
                </MdButton>
              )}
            >
              {errorMsg}
            </MdStatusBanner>
          ) : null}
          {prefs ? (
            <>
              <div className="uc-settings-switches">
                {FEEDBACK_SWITCHES.map((item) => {
                  const descId = `${id}-${item.key}-desc`;
                  return (
                    <div className="uc-settings-switch-row" key={item.key}>
                      <div className="uc-settings-switch-copy">
                        <span className="uc-settings-switch-label">{item.label}</span>
                        <span className="uc-settings-switch-desc" id={descId}>{item.description}</span>
                      </div>
                      <button
                        type="button"
                        role="switch"
                        className="uc-settings-switch"
                        aria-label={item.label}
                        aria-describedby={descId}
                        aria-checked={prefs[item.key]}
                        onClick={() => handleToggle(item.key)}
                      >
                        <span className="uc-settings-switch-thumb" aria-hidden="true" />
                      </button>
                    </div>
                  );
                })}
              </div>
              <p className="uc-settings-note">{FEEDBACK_NOTE}</p>
            </>
          ) : errorMsg ? null : (
            <p className="uc-settings-loading" role="status">正在读取反馈设置…</p>
          )}
        </div>

        <div className="uc-settings-group uc-settings-tour">
          <MdButton
            variant="outlined"
            size="sm"
            className="uc-settings-replay"
            onClick={handleReplayTour}
          >
            重新查看新手引导
          </MdButton>
        </div>
      </div>
    </>
  );
}
