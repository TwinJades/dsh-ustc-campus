// Agenda-only refinements appended after the shared Material 3 stylesheet.
// Pinned markers keep each item's own tonal color and show a single truncated
// title; the real block remains at its timetable position underneath.
export const agendaStyles = `
.uc-pin-layer {
  position: sticky;
  z-index: 3;
  block-size: 0;
  pointer-events: none;
}

.uc-pin-layer--early {
  top: var(--uc-week-head-height, 0px);
}

.uc-pin-layer--late {
  position: absolute;
  inset-inline: 0;
}

.uc-pin-stack {
  position: absolute;
  inset-inline: 2px;
  display: flex;
  flex-direction: column;
  gap: 2px;
  pointer-events: none;
}

.uc-pin-stack--early {
  top: 2px;
}

.uc-pin-stack--late {
  bottom: 2px;
}

.uc-track .uc-pin-chip {
  position: relative;
  inset: auto;
  flex: 0 0 auto;
  inline-size: 100%;
  block-size: 24px;
  min-block-size: 24px;
  padding: 0 5px;
  display: flex;
  flex-direction: row;
  align-items: center;
  pointer-events: auto;
  font-size: var(--md-sys-typescale-label-small-size);
  border-inline-start-width: 3px;
  box-shadow: var(--uc-shadow-sm);
}

.uc-pin-chip > .uc-event-title {
  margin: 0;
  line-height: 1.1;
}

.uc-pin-chip[data-deadline] {
  background: var(--md-sys-color-error-container);
  color: var(--md-sys-color-on-error-container);
  border-inline-start: 3px solid var(--md-sys-color-error);
  justify-content: flex-start;
}

.uc-pin-chip[data-deadline]::before {
  content: none;
}

.uc-pin-chip[data-deadline] > .uc-event-title {
  position: static;
  margin: 0;
  padding: 0;
  border-radius: 0;
  background: transparent;
}

.uc-agenda-deck {
  position: relative;
  isolation: isolate;
  block-size: var(--uc-agenda-height);
  display: grid;
  --uc-agenda-card-reveal: 30px;
  --uc-agenda-card-overlap: 8px;
  grid-template-rows: var(--uc-agenda-card-reveal) minmax(0, 1fr);
}

/* The last card is decorative here: only its left and right edges show. */
.uc-agenda-deck::before {
  content: '';
  position: absolute;
  z-index: -1;
  inset-block-start: 4px;
  inset-inline: 3px;
  block-size: var(--uc-agenda-card-reveal);
  border: 1px solid var(--md-sys-color-outline-variant);
  border-radius: var(--md-sys-shape-corner-medium);
  background: var(--uc-theme-panel);
  pointer-events: none;
}

.uc-agenda-deck-next {
  position: relative;
  margin: 0 13px calc(-1 * var(--uc-agenda-card-overlap));
  border: 1px solid var(--md-sys-color-outline-variant);
  border-radius: var(--md-sys-shape-corner-medium) var(--md-sys-shape-corner-medium) 0 0;
  padding: 0 14px var(--uc-agenda-card-overlap);
  background: var(--uc-theme-raised);
  color: var(--md-sys-color-on-surface-variant);
  font: inherit;
  font-size: var(--md-sys-typescale-label-small-size);
  text-align: start;
  font-weight: 600;
  cursor: pointer;
}

.uc-agenda-deck-next:hover { color: var(--md-sys-color-on-surface); }
.uc-agenda-deck-next:focus-visible { outline-offset: -3px; }

@media (max-width: 1079px) {
  .uc-agenda-deck.uc-pane--hidden-narrow { display: none; }
}

.uc-agenda-deck-front {
  block-size: 100%;
  min-block-size: 0;
  position: relative;
  border: 1px solid var(--md-sys-color-outline-variant);
  display: grid;
  grid-template-rows: auto minmax(0, 1fr);
  padding-inline: 16px;
}

.uc-agenda-deck-switch {
  display: flex;
  align-items: center;
  gap: 8px;
  min-block-size: 36px;
  border: 0;
  border-radius: var(--md-sys-shape-corner-small);
  padding-inline: 4px;
  background: transparent;
  color: inherit;
  font: inherit;
  cursor: pointer;
}

.uc-agenda-deck-switch:hover { background: var(--uc-theme-raised); }

.uc-agenda-deck-body {
  overflow-y: auto;
  overscroll-behavior-y: contain;
  scrollbar-gutter: stable;
  padding: 3px;
}

.uc-agenda-deck-empty {
  margin: 0;
  font-size: var(--md-sys-typescale-body-small-size);
}
.uc-task-row[data-archived="true"] {
  background: transparent;
  border: 1px solid var(--md-sys-color-outline-variant);
}

.uc-task-row[data-archived="true"] .uc-task-title-btn {
  color: var(--md-sys-color-on-surface-variant);
}
`;
