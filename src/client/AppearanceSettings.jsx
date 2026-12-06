import React, { useId, useRef } from 'react';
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
  const panel = useRef(null);
  return (
    <>
      <MdIconButton label="外观设置" {...{ popovertarget: id }} onClick={event => {
        const trigger = event.currentTarget.getBoundingClientRect();
        panel.current.style.setProperty('--uc-appearance-x', `${trigger.right}px`);
        panel.current.style.setProperty('--uc-appearance-y', `${trigger.bottom + 6}px`);
      }}>
        <SettingsIcon />
      </MdIconButton>
      <div id={id} ref={panel} popover="auto" className="uc-appearance" role="group" aria-label="外观设置">
        <MdSegmentedButton options={modes} value={preference} onChange={setThemePreference} ariaLabel="明暗模式" />
        <div className="uc-appearance-swatches" role="group" aria-label="配色">
          {Object.entries(THEME_PALETTE_LABELS).map(([id, label]) => (
            <button key={id} type="button" className="uc-appearance-swatch" data-swatch={id}
              aria-label={label} aria-pressed={palette === id} onClick={() => setThemePalette(id)}>
              {palette === id ? <CheckIcon size={20} /> : null}
            </button>
          ))}
        </div>
      </div>
    </>
  );
}
