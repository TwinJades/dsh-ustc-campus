// Settings-only refinements appended after the shared Material 3 stylesheet.
// The popover remains light-dismissable normally; tour steps switch it to a
// manual popover so the tour controls do not dismiss it.
export const settingsStyles = `
@media (max-width: 600px) {
  .uc-settings[popover="manual"] { max-height: max(148px, calc(100dvh - 296px)); }
}
.uc-settings {
  max-height: min(76vh, 620px);
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-gutter: stable;
}

.uc-settings-group + .uc-settings-group {
  margin-top: 14px;
  padding-top: 14px;
  border-top: 1px solid var(--md-sys-color-outline-variant);
}

.uc-settings-heading {
  margin: 0 0 10px;
  font-size: var(--md-sys-typescale-title-small-size);
  line-height: var(--md-sys-typescale-title-small-lh);
  font-weight: 600;
}

.uc-settings-switches {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.uc-settings-switch-row {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}

.uc-settings-switch-copy {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  flex: 1;
}

.uc-settings-switch-label {
  font-size: var(--md-sys-typescale-body-medium-size);
  line-height: var(--md-sys-typescale-body-medium-lh);
  font-weight: 500;
}

.uc-settings-switch-desc,
.uc-settings-note,
.uc-settings-loading {
  font-size: var(--md-sys-typescale-body-small-size);
  line-height: var(--md-sys-typescale-body-small-lh);
  color: var(--md-sys-color-on-surface-variant);
}

.uc-settings-note {
  margin: 10px 0 0;
}

.uc-settings-loading {
  margin: 0;
}

.uc-settings .uc-banner {
  padding: 8px 10px;
}

.uc-settings .uc-banner + .uc-settings-switches {
  margin-top: 10px;
}

.uc-settings-switch {
  position: relative;
  flex: none;
  inline-size: 52px;
  block-size: 32px;
  margin: 1px 0 0;
  padding: 0;
  border: 2px solid var(--md-sys-color-outline);
  border-radius: var(--md-sys-shape-corner-full);
  background: var(--md-sys-color-surface-container-highest);
  color: var(--md-sys-color-outline);
  cursor: pointer;
  appearance: none;
  -webkit-appearance: none;
  transition:
    background-color var(--md-sys-motion-duration-short3) var(--md-sys-motion-easing-standard),
    border-color var(--md-sys-motion-duration-short3) var(--md-sys-motion-easing-standard),
    color var(--md-sys-motion-duration-short3) var(--md-sys-motion-easing-standard);
}

.uc-settings-switch:hover {
  border-color: var(--md-sys-color-on-surface-variant);
  color: var(--md-sys-color-on-surface-variant);
}

.uc-settings-switch-thumb {
  position: absolute;
  inset-block-start: 50%;
  inset-inline-start: 4px;
  inline-size: 16px;
  block-size: 16px;
  border-radius: var(--md-sys-shape-corner-full);
  background: currentColor;
  translate: 0 -50%;
  transition:
    inset-inline-start var(--md-sys-motion-duration-short3) var(--md-sys-motion-easing-standard),
    inline-size var(--md-sys-motion-duration-short3) var(--md-sys-motion-easing-standard),
    block-size var(--md-sys-motion-duration-short3) var(--md-sys-motion-easing-standard);
}

.uc-settings-switch[aria-checked="true"] {
  border-color: var(--md-sys-color-primary);
  background: var(--md-sys-color-primary);
  color: var(--md-sys-color-on-primary);
}

.uc-settings-switch[aria-checked="true"]:hover {
  border-color: var(--md-sys-color-primary);
  color: var(--md-sys-color-on-primary);
}

.uc-settings-switch[aria-checked="true"] .uc-settings-switch-thumb {
  inset-inline-start: 20px;
  inline-size: 24px;
  block-size: 24px;
}

.uc-settings-switch:focus-visible {
  outline: 2px solid var(--md-sys-color-primary);
  outline-offset: 2px;
}

.uc-settings-switch:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.uc-settings-replay {
  inline-size: 100%;
}

@media (forced-colors: active) {
  .uc-settings-switch {
    forced-color-adjust: none;
    border-color: ButtonText;
    background: ButtonFace;
    color: ButtonText;
  }

  .uc-settings-switch[aria-checked="true"] {
    border-color: Highlight;
    background: Highlight;
    color: HighlightText;
  }
}

@media (prefers-reduced-motion: reduce) {
  .uc-settings-switch,
  .uc-settings-switch-thumb {
    transition: none;
  }
}
`;
