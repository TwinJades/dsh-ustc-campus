import React, { useCallback, useEffect, useId, useRef } from 'react';
import {
  setThemePalette,
  setThemePreference,
  THEME_PALETTE_LABELS,
  THEME_PREFERENCE_LABELS
} from './api.mjs';
import { CheckIcon, SettingsIcon } from './icons.jsx';
import { MdIconButton, MdSegmentedButton } from './ui.jsx';

const modes = Object.entries(THEME_PREFERENCE_LABELS).map(([value, label]) => ({ value, label }));

export function AppearanceSettings({ preference, palette }) {
  const id = useId();
  const triggerRef = useRef(null);
  const panel = useRef(null);

  const syncPosition = useCallback(() => {
    const el = panel.current;
    const btn = triggerRef.current;
    if (!el || !btn) return;
    const rect = btn.getBoundingClientRect();
    el.style.setProperty('--uc-appearance-x', `${Math.round(rect.right)}px`);
    el.style.setProperty('--uc-appearance-y', `${Math.round(rect.bottom + 6)}px`);
  }, []);

  useEffect(() => {
    const el = panel.current;
    if (!el) return undefined;
    const onToggle = (event) => {
      if (event.newState === 'open') syncPosition();
    };
    const onViewport = () => {
      if (el.matches?.(':popover-open')) syncPosition();
    };
    el.addEventListener('toggle', onToggle);
    window.addEventListener('resize', onViewport);
    window.addEventListener('scroll', onViewport, true);
    return () => {
      el.removeEventListener('toggle', onToggle);
      window.removeEventListener('resize', onViewport);
      window.removeEventListener('scroll', onViewport, true);
    };
  }, [syncPosition]);

  return (
    <>
      <MdIconButton
        buttonRef={triggerRef}
        label="外观设置"
        {...{ popovertarget: id }}
        onClick={syncPosition}
      >
        <SettingsIcon />
      </MdIconButton>
      <div id={id} ref={panel} popover="auto" className="uc-appearance" role="group" aria-label="外观设置">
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
    </>
  );
}
