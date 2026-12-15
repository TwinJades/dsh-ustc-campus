// Four-step CampusTour overlay. Selectors are scoped to .uc-tour-root, which is
// rendered as a manual popover in the top layer by CampusTour.jsx. All colors,
// shapes and motion values use the shared Material 3 tokens from material.mjs.
export const tourStyles = `
.uc-tour-root,
.uc-tour-root * {
  box-sizing: border-box;
}

.uc-tour-root {
  position: fixed;
  inset: 0;
  inline-size: 100vw;
  block-size: 100vh;
  max-inline-size: none;
  max-block-size: none;
  margin: 0;
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--md-sys-color-on-surface);
  font-family: var(--md-ref-typeface-plain);
  font-size: var(--md-sys-typescale-body-medium-size);
  line-height: var(--md-sys-typescale-body-medium-lh);
  overflow: hidden;
  pointer-events: none;
  z-index: 100;
}

.uc-tour-root[popover]:not(:popover-open):not(.\\:popover-open):not([data-open="true"]) {
  display: none;
}

.uc-tour-root[popover]:is(:popover-open, .\\:popover-open),
.uc-tour-root[data-open="true"] {
  display: block;
}

.uc-tour-mask {
  position: absolute;
  z-index: 0;
  margin: 0;
  padding: 0;
  border: 0;
  background: var(--md-sys-color-scrim);
  pointer-events: auto;
  -webkit-user-select: none;
  user-select: none;
}

.uc-tour-target-ring {
  position: absolute;
  z-index: 1;
  pointer-events: none;
  border-radius: var(--md-sys-shape-corner-medium);
  box-shadow:
    0 0 0 2px var(--uc-theme-action),
    0 0 0 6px color-mix(in srgb, var(--uc-theme-action) 20%, transparent);
}

.uc-tour-card {
  position: absolute;
  z-index: 2;
  left: var(--uc-tour-card-x, 12px);
  top: var(--uc-tour-card-y, 12px);
  inline-size: min(360px, calc(100vw - 24px));
  max-block-size: min(68vh, calc(100vh - 24px));
  max-block-size: min(68dvh, calc(100dvh - 24px));
  overflow-y: auto;
  overscroll-behavior: contain;
  margin: 0;
  padding: 16px;
  border: 1px solid var(--md-sys-color-outline-variant);
  border-radius: var(--md-sys-shape-corner-large);
  background: var(--uc-theme-raised);
  color: var(--md-sys-color-on-surface);
  box-shadow: var(--uc-shadow-lg);
  display: flex;
  flex-direction: column;
  gap: 10px;
  pointer-events: auto;
}

.uc-tour-card[data-placement="sheet"] {
  left: 50%;
  right: auto;
  top: auto;
  bottom: max(12px, env(safe-area-inset-bottom));
  transform: translateX(-50%);
  inline-size: min(360px, calc(100vw - 24px));
  max-block-size: min(56vh, calc(100vh - 24px));
  max-block-size: min(56dvh, calc(100dvh - 24px));
}

@media (max-width: 600px) {
  .uc-tour-card {
    left: 50%;
    right: auto;
    top: auto;
    bottom: max(12px, env(safe-area-inset-bottom));
    transform: translateX(-50%);
    inline-size: min(360px, calc(100vw - 24px));
    max-block-size: min(56vh, calc(100vh - 24px));
    max-block-size: min(56dvh, calc(100dvh - 24px));
  }
}

.uc-tour-card:focus {
  outline: none;
}

.uc-tour-card:focus-visible {
  outline: 2px solid var(--uc-theme-action);
  outline-offset: 2px;
}

.uc-tour-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.uc-tour-step {
  font-size: var(--md-sys-typescale-label-medium-size);
  line-height: var(--md-sys-typescale-label-medium-lh);
  font-weight: 600;
  color: var(--md-sys-color-primary);
}

.uc-tour-dots {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex: none;
}

.uc-tour-dot {
  inline-size: 6px;
  block-size: 6px;
  border-radius: var(--md-sys-shape-corner-full);
  background: var(--md-sys-color-outline-variant);
}

.uc-tour-dot[data-active="true"] {
  inline-size: 18px;
  background: var(--md-sys-color-primary);
}

.uc-tour-title {
  margin: 0;
  font-family: var(--md-ref-typeface-brand);
  font-size: var(--md-sys-typescale-title-large-size);
  line-height: var(--md-sys-typescale-title-large-lh);
  font-weight: 600;
}

.uc-tour-body {
  margin: 0;
  font-size: var(--md-sys-typescale-body-medium-size);
  line-height: 1.55;
  color: var(--md-sys-color-on-surface-variant);
  overflow-wrap: anywhere;
}

.uc-tour-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin-block-start: 2px;
}

.uc-tour-actions .uc-tour-skip {
  margin-inline-end: auto;
}

@media (prefers-reduced-motion: no-preference) {
  .uc-tour-card {
    animation: uc-tour-card-in var(--md-sys-motion-duration-short4) var(--md-sys-motion-easing-emphasized-decelerate);
  }

  .uc-tour-dot {
    transition:
      inline-size var(--md-sys-motion-duration-short3) var(--md-sys-motion-easing-standard),
      background-color var(--md-sys-motion-duration-short3) var(--md-sys-motion-easing-standard);
  }
}

@keyframes uc-tour-card-in {
  from { opacity: 0; }
  to { opacity: 1; }
}

@media (prefers-reduced-motion: reduce) {
  .uc-tour-card {
    animation: none;
  }

  .uc-tour-dot {
    transition: none;
  }
}

@media (forced-colors: active) {
  .uc-tour-target-ring {
    box-shadow: none;
    outline: 3px solid Highlight;
  }

  .uc-tour-card {
    border-color: CanvasText;
  }
}
`;
