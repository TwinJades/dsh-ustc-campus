// Feed-only refinements appended after the shared Material 3 stylesheet.
// The search field paints one rounded ring on its container; keyboard focus
// on the clear button keeps an independent ring.
export const feedStyles = `
.uc-workbench .uc-search-bar input:focus,
.uc-workbench .uc-search-bar input:focus-visible,
.uc-card-root .uc-search-bar input:focus,
.uc-card-root .uc-search-bar input:focus-visible {
  outline: none;
}

.uc-workbench .uc-search-bar .uc-icon-btn:focus-visible,
.uc-card-root .uc-search-bar .uc-icon-btn:focus-visible {
  outline: 2px solid var(--md-sys-color-primary);
  outline-offset: -2px;
}

.uc-search-bar:has(.uc-icon-btn:focus-visible) {
  outline: none;
}

.uc-feed-title-btn {
  appearance: none;
  padding: 0;
  margin: 0;
  border: 0;
  background: transparent;
  color: var(--md-sys-color-primary);
  font: inherit;
  font-weight: inherit;
  text-align: start;
  cursor: pointer;
  border-radius: var(--md-sys-shape-corner-extra-small);
  overflow-wrap: anywhere;
}

.uc-feed-title-btn:hover {
  text-decoration: underline;
  text-underline-offset: 3px;
}

.uc-youth-detail-text {
  margin: 0;
  font-size: var(--md-sys-typescale-body-medium-size);
  line-height: 1.55;
  white-space: pre-line;
  overflow-wrap: anywhere;
}

.uc-youth-detail-image {
  align-self: center;
  max-inline-size: 100%;
  max-block-size: 65vh;
  object-fit: contain;
  border-radius: var(--md-sys-shape-corner-medium);
}

.uc-youth-series-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.uc-youth-series-row {
  appearance: none;
  display: flex;
  flex-direction: column;
  gap: 3px;
  width: 100%;
  padding: 10px 12px;
  border: 1px solid var(--md-sys-color-outline-variant);
  border-radius: var(--md-sys-shape-corner-medium);
  background: var(--md-sys-color-surface-container-lowest);
  color: var(--md-sys-color-on-surface);
  font: inherit;
  text-align: start;
  cursor: pointer;
}

.uc-youth-series-row:hover {
  background: var(--md-sys-color-surface-container);
}

.uc-youth-series-title {
  font-weight: 600;
  overflow-wrap: anywhere;
}

.uc-youth-series-meta {
  font-size: var(--md-sys-typescale-body-small-size);
}
`;
