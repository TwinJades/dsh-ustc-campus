import React, { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { ChevronLeftIcon } from './icons.jsx';
import { MdButton } from './ui.jsx';

const TOUR_TOTAL = 4;
const NARROW_WIDTH = 600;
const EDGE_MARGIN = 12;
const TARGET_GAP = 12;
const CARD_WIDTH = 360;
const ESTIMATED_CARD_HEIGHT = 220;

function normalizeStep(step) {
  const value = Number(step);
  return Number.isInteger(value) && value >= 1 && value <= TOUR_TOTAL ? value : 0;
}

function resolveTarget(ref) {
  if (!ref || typeof ref !== 'object' || !('current' in ref)) return null;
  return ref.current ?? null;
}

function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

function readViewport() {
  const docEl = typeof document !== 'undefined' ? document.documentElement : null;
  const width = (typeof window !== 'undefined' && Number(window.innerWidth))
    || (docEl && Number(docEl.clientWidth))
    || 1024;
  const height = (typeof window !== 'undefined' && Number(window.innerHeight))
    || (docEl && Number(docEl.clientHeight))
    || 768;
  return {
    width: Math.max(1, Math.round(Number.isFinite(width) ? width : 1024)),
    height: Math.max(1, Math.round(Number.isFinite(height) ? height : 768))
  };
}

function readTargetRect(target) {
  if (!target || typeof target.getBoundingClientRect !== 'function') return null;
  if (target.isConnected === false) return null;
  let raw;
  try {
    raw = target.getBoundingClientRect();
  } catch {
    return null;
  }
  if (!raw) return null;
  const left = Number(raw.left);
  const top = Number(raw.top);
  const width = Number(raw.width);
  const height = Number(raw.height);
  if (![left, top, width, height].every(Number.isFinite) || width <= 0 || height <= 0) return null;
  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    try {
      const style = window.getComputedStyle(target);
      if (style && (style.display === 'none' || style.visibility === 'hidden')) return null;
    } catch {
      /* ignore style lookup failure */
    }
  }
  const right = Number.isFinite(Number(raw.right)) ? Number(raw.right) : left + width;
  const bottom = Number.isFinite(Number(raw.bottom)) ? Number(raw.bottom) : top + height;
  return { left, top, right, bottom, width, height };
}

function intersectsViewport(rect, viewport) {
  return rect.right > 0 && rect.bottom > 0
    && rect.left < viewport.width && rect.top < viewport.height;
}

function buildFrame(rect, viewport, cardSize) {
  const vw = viewport.width;
  const vh = viewport.height;
  const hole = {
    left: Math.round(clamp(rect.left, 0, vw)),
    top: Math.round(clamp(rect.top, 0, vh)),
    right: Math.round(clamp(rect.right, 0, vw)),
    bottom: Math.round(clamp(rect.bottom, 0, vh))
  };
  hole.width = Math.max(0, hole.right - hole.left);
  hole.height = Math.max(0, hole.bottom - hole.top);
  const frame = { hole, viewport, placement: 'sheet', x: null, y: null };

  if (vw <= NARROW_WIDTH) return frame;

  const width = Math.max(0, Math.min(
    cardSize && cardSize.width > 0 ? cardSize.width : CARD_WIDTH,
    vw - EDGE_MARGIN * 2
  ));
  const height = cardSize && cardSize.height > 0 ? cardSize.height : ESTIMATED_CARD_HEIGHT;
  if (!(width > 0) || !(height > 0)) return frame;

  const maxX = Math.max(EDGE_MARGIN, vw - width - EDGE_MARGIN);
  const maxY = Math.max(EDGE_MARGIN, vh - height - EDGE_MARGIN);
  const centerX = hole.left + hole.width / 2;
  const centerY = hole.top + hole.height / 2;
  const alignedX = clamp(centerX - width / 2, EDGE_MARGIN, maxX);
  const alignedY = clamp(centerY - height / 2, EDGE_MARGIN, maxY);
  const fits = (x, y) => x >= EDGE_MARGIN - 0.5
    && x + width <= vw - EDGE_MARGIN + 0.5
    && y >= EDGE_MARGIN - 0.5
    && y + height <= vh - EDGE_MARGIN + 0.5;

  const candidates = [];
  if (centerY <= vh / 2) {
    candidates.push(['below', alignedX, hole.bottom + TARGET_GAP]);
    candidates.push(['above', alignedX, hole.top - TARGET_GAP - height]);
  } else {
    candidates.push(['above', alignedX, hole.top - TARGET_GAP - height]);
    candidates.push(['below', alignedX, hole.bottom + TARGET_GAP]);
  }
  if (centerX >= vw / 2) {
    candidates.push(['left', hole.left - TARGET_GAP - width, alignedY]);
    candidates.push(['right', hole.right + TARGET_GAP, alignedY]);
  } else {
    candidates.push(['right', hole.right + TARGET_GAP, alignedY]);
    candidates.push(['left', hole.left - TARGET_GAP - width, alignedY]);
  }

  // Prefer the side of a panel so its settings remain visible alongside the card.
  if (hole.top > 60) candidates.push(...candidates.splice(0, 2));
  for (const [placement, x, y] of candidates) {
    if (fits(x, y)) {
      frame.placement = placement;
      frame.x = Math.round(x);
      frame.y = Math.round(y);
      return frame;
    }
  }
  return frame;
}

function sameFrame(a, b) {
  if (!a || !b) return false;
  if (a.placement !== b.placement || a.x !== b.x || a.y !== b.y) return false;
  if (a.viewport.width !== b.viewport.width || a.viewport.height !== b.viewport.height) return false;
  return a.hole.left === b.hole.left && a.hole.top === b.hole.top
    && a.hole.right === b.hole.right && a.hole.bottom === b.hole.bottom
    && a.hole.width === b.hole.width && a.hole.height === b.hole.height;
}

function hasNativeDialog() {
  if (typeof document === 'undefined' || typeof document.querySelector !== 'function') return false;
  try {
    return Boolean(document.querySelector('dialog[open]'));
  } catch {
    return false;
  }
}

function initialLayout(step, targetRef, paused) {
  if (step < 1 || paused || hasNativeDialog()) return null;
  const target = resolveTarget(targetRef);
  const rect = readTargetRect(target);
  if (!rect) return null;
  const viewport = readViewport();
  if (!intersectsViewport(rect, viewport)) return null;
  return buildFrame(rect, viewport, null);
}

function stepCopy(step, connected) {
  if (step === 1) {
    return connected
      ? {
          title: '学号登录',
          body: '学校账号已登录。点击高亮的「学号登录」可以查看账号状态、退出或更换账号；这一步只介绍账号管理。'
        }
      : {
          title: '学号登录',
          body: '右上角的「学号登录」用于连接学校账号，同步课表、成绩和作业。也可以稍后登录；点击高亮按钮只会打开登录面板。'
        };
  }
  if (step === 2) {
    return {
      title: '版本与更新',
      body: '在插件信息面板里可以查看当前版本、切换更新通道并检查更新。顶部的 QQ 按钮可查看交流群号，GitHub 按钮会打开项目仓库。'
    };
  }
  if (step === 3) {
    return {
      title: '外观与配色',
      body: '在设置里选择「跟随系统」「浅色」或「深色」，再从八个色板中挑选喜欢的配色。直接点击即可切换，改动会立即生效。'
    };
  }
  return {
    title: '隐私与反馈',
    body: '「自动报告插件故障」和「参与兼容性反馈」是两个独立开关，默认开启，可随时在设置里分别关闭。'
  };
}

function focusElement(element) {
  if (!element || element.isConnected === false || typeof element.focus !== 'function') return false;
  try {
    element.focus({ preventScroll: true });
    return true;
  } catch {
    try {
      element.focus();
      return true;
    } catch {
      return false;
    }
  }
}

export function CampusTour({ step, targetRef, onStep, connected = false, paused = false }) {
  const activeStep = normalizeStep(step);
  const tourOpen = activeStep > 0;
  const titleId = useId();
  const bodyId = useId();
  const rootRef = useRef(null);
  const cardRef = useRef(null);
  const propsRef = useRef({ step: activeStep, targetRef, paused, onStep, connected });
  propsRef.current = { step: activeStep, targetRef, paused, onStep, connected };

  const [dialogOpen, setDialogOpen] = useState(() => hasNativeDialog());
  const [layout, setLayout] = useState(() => initialLayout(activeStep, targetRef, paused));
  const visible = tourOpen && !paused && !dialogOpen && Boolean(layout);

  const rafRef = useRef(null);
  const roRef = useRef(null);
  const observedNodesRef = useRef([]);
  const returnFocusRef = useRef(null);
  const capturedRef = useRef(false);
  const wasVisibleRef = useRef(false);
  const previousStepRef = useRef(0);

  const cancelScheduled = useCallback(() => {
    const pending = rafRef.current;
    rafRef.current = null;
    if (!pending) return;
    try {
      if (pending.type === 'raf' && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(pending.id);
      } else {
        clearTimeout(pending.id);
      }
    } catch {
      /* ignore cancellation failure */
    }
  }, []);

  const observeNodes = useCallback((nodes) => {
    const observer = roRef.current;
    if (!observer) return;
    const next = [];
    for (const node of nodes) {
      if (!node || next.includes(node)) continue;
      next.push(node);
    }
    const previous = observedNodesRef.current;
    if (previous.length === next.length && previous.every((node, index) => node === next[index])) return;
    for (const node of previous) {
      if (!next.includes(node)) {
        try { observer.unobserve?.(node); } catch { /* ignore */ }
      }
    }
    for (const node of next) {
      if (!previous.includes(node)) {
        try { observer.observe?.(node); } catch { /* ignore */ }
      }
    }
    observedNodesRef.current = next;
  }, []);

  const syncDialog = useCallback(() => {
    const next = hasNativeDialog();
    setDialogOpen((previous) => (previous === next ? previous : next));
  }, []);

  const recalc = useCallback(() => {
    const current = propsRef.current;
    const dialogNow = hasNativeDialog();
    setDialogOpen((previous) => (previous === dialogNow ? previous : dialogNow));

    if (current.step < 1 || current.paused || dialogNow) {
      observeNodes([]);
      setLayout(null);
      return;
    }

    const target = resolveTarget(current.targetRef);
    const viewport = readViewport();
    const rect = readTargetRect(target);
    if (!target || !rect || !intersectsViewport(rect, viewport)) {
      observeNodes(target ? [target] : []);
      setLayout(null);
      return;
    }

    let cardSize = null;
    const card = cardRef.current;
    if (card && typeof card.getBoundingClientRect === 'function') {
      try {
        const measured = card.getBoundingClientRect();
        if (measured && Number.isFinite(measured.width) && Number.isFinite(measured.height)
          && measured.width > 0 && measured.height > 0) {
          cardSize = { width: measured.width, height: measured.height };
        }
      } catch {
        /* ignore card measurement failure */
      }
    }

    const frame = buildFrame(rect, viewport, cardSize);
    const html = typeof document !== 'undefined' ? document.documentElement : null;
    observeNodes([target, card, html].filter(Boolean));
    setLayout((previous) => (sameFrame(previous, frame) ? previous : frame));
  }, [observeNodes]);

  const scheduleRecalc = useCallback(() => {
    if (rafRef.current) return;
    let ran = false;
    const run = () => {
      ran = true;
      rafRef.current = null;
      recalc();
    };
    try {
      if (typeof requestAnimationFrame === 'function') {
        const id = requestAnimationFrame(run);
        if (!ran) rafRef.current = { type: 'raf', id };
      } else {
        const id = setTimeout(run, 0);
        if (!ran) rafRef.current = { type: 'timer', id };
      }
    } catch {
      rafRef.current = null;
    }
  }, [recalc]);

  const go = useCallback((nextStep) => {
    const callback = propsRef.current.onStep;
    if (typeof callback === 'function') callback(nextStep);
  }, []);
  const exit = useCallback(() => go(0), [go]);
  const previous = useCallback(() => {
    const current = propsRef.current.step;
    if (current > 1) go(current - 1);
  }, [go]);
  const next = useCallback(() => {
    const current = propsRef.current.step;
    go(current >= TOUR_TOTAL ? 0 : current + 1);
  }, [go]);

  // Keep the highlighted control interactive: use a non-modal manual popover,
  // never showModal(), and draw only four masks around its actual DOMRect.
  useLayoutEffect(() => {
    if (!visible) return undefined;
    const element = rootRef.current;
    if (!element) return undefined;
    try {
      const alreadyOpen = typeof element.matches === 'function' && element.matches(':popover-open');
      if (!alreadyOpen && typeof element.showPopover === 'function') element.showPopover();
    } catch {
      /* fall back to [data-open] fixed positioning */
    }
    return () => {
      try {
        const isOpen = typeof element.matches === 'function' && element.matches(':popover-open');
        if (isOpen && typeof element.hidePopover === 'function') element.hidePopover();
      } catch {
        /* element is already leaving the top layer */
      }
    };
  }, [visible]);

  // Measure in a layout effect for the current commit; ResizeObserver, capture
  // scroll, resize and toggle all funnel into requestAnimationFrame recalc.
  useLayoutEffect(() => {
    if (!tourOpen) {
      cancelScheduled();
      observeNodes([]);
      setLayout(null);
      return;
    }
    syncDialog();
    recalc();
  });

  useEffect(() => {
    if (!tourOpen) return undefined;
    const doc = typeof document !== 'undefined' ? document : null;
    const win = typeof window !== 'undefined' ? window : null;

    syncDialog();
    scheduleRecalc();

    const onViewportChange = () => scheduleRecalc();
    const onAnyChange = () => {
      syncDialog();
      scheduleRecalc();
    };
    const onKeyDown = (event) => {
      if (!event || (event.key !== 'Escape' && event.key !== 'Esc')) return;
      if (event.defaultPrevented || event.isComposing) return;
      if (propsRef.current.paused || propsRef.current.step < 1) return;
      if (hasNativeDialog()) return;
      event.preventDefault?.();
      event.stopPropagation?.();
      go(0);
    };

    win?.addEventListener?.('resize', onViewportChange);
    win?.addEventListener?.('scroll', onAnyChange, true);
    doc?.addEventListener?.('scroll', onAnyChange, true);
    doc?.addEventListener?.('toggle', onAnyChange, true);
    doc?.addEventListener?.('keydown', onKeyDown, true);

    let mutationObserver = null;
    if (typeof MutationObserver === 'function') {
      const observeRoot = doc?.documentElement || doc?.body;
      if (observeRoot) {
        try {
          mutationObserver = new MutationObserver(onAnyChange);
          mutationObserver.observe(observeRoot, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ['open', 'hidden', 'popover']
          });
        } catch {
          try { mutationObserver?.disconnect?.(); } catch { /* ignore */ }
          mutationObserver = null;
        }
      }
    }

    let resizeObserver = null;
    if (typeof ResizeObserver === 'function') {
      try {
        resizeObserver = new ResizeObserver(onAnyChange);
        roRef.current = resizeObserver;
        observeNodes([resolveTarget(propsRef.current.targetRef), cardRef.current, doc?.documentElement].filter(Boolean));
      } catch {
        resizeObserver = null;
        roRef.current = null;
      }
    }

    return () => {
      win?.removeEventListener?.('resize', onViewportChange);
      win?.removeEventListener?.('scroll', onAnyChange, true);
      doc?.removeEventListener?.('scroll', onAnyChange, true);
      doc?.removeEventListener?.('toggle', onAnyChange, true);
      doc?.removeEventListener?.('keydown', onKeyDown, true);
      cancelScheduled();
      try { mutationObserver?.disconnect?.(); } catch { /* ignore */ }
      if (resizeObserver) {
        for (const node of observedNodesRef.current) {
          try { resizeObserver.unobserve?.(node); } catch { /* ignore */ }
        }
        try { resizeObserver.disconnect?.(); } catch { /* ignore */ }
      }
      observedNodesRef.current = [];
      if (roRef.current === resizeObserver) roRef.current = null;
    };
  }, [tourOpen, cancelScheduled, go, observeNodes, recalc, scheduleRecalc, syncDialog]);

  useEffect(() => {
    const doc = typeof document !== 'undefined' ? document : null;
    if (visible) {
      if (!capturedRef.current) {
        capturedRef.current = true;
        const active = doc?.activeElement;
        const insideTour = Boolean(active && (
          rootRef.current?.contains?.(active)
          || (typeof active.closest === 'function' && active.closest('.uc-tour-root'))
        ));
        returnFocusRef.current = active && active !== doc?.body && !insideTour ? active : null;
      }
      const focusInsideTour = Boolean(doc?.activeElement && rootRef.current?.contains?.(doc.activeElement));
      if (!wasVisibleRef.current || previousStepRef.current !== activeStep || !focusInsideTour) {
        focusElement(cardRef.current);
      }
      wasVisibleRef.current = true;
      previousStepRef.current = activeStep;
      return;
    }

    wasVisibleRef.current = false;
    if (activeStep === 0 && previousStepRef.current > 0) {
      const previousFocus = returnFocusRef.current;
      const fallback = resolveTarget(propsRef.current.targetRef);
      previousStepRef.current = 0;
      capturedRef.current = false;
      returnFocusRef.current = null;
      if (!hasNativeDialog() && !focusElement(previousFocus)) focusElement(fallback);
    } else if (activeStep > 0) {
      previousStepRef.current = activeStep;
    }
  }, [visible, activeStep]);

  useEffect(() => () => {
    if (previousStepRef.current > 0 && !propsRef.current.paused && !hasNativeDialog()) {
      const previousFocus = returnFocusRef.current;
      const fallback = resolveTarget(propsRef.current.targetRef);
      if (!focusElement(previousFocus)) focusElement(fallback);
    }
  }, []);

  if (!visible) return null;

  const isConnected = connected === true || connected?.state === 'connected';
  const copy = stepCopy(activeStep, isConnected);
  const { hole, viewport } = layout;
  const cardStyle = layout.placement === 'sheet'
    ? { maxBlockSize: `${Math.max(120, viewport.height - hole.bottom - 24)}px` }
    : {
        '--uc-tour-card-x': `${layout.x}px`,
        '--uc-tour-card-y': `${layout.y}px`
      };
  const ringStyle = {
    left: `${hole.left}px`,
    top: `${hole.top}px`,
    width: `${hole.width}px`,
    height: `${hole.height}px`
  };
  const maskStyles = {
    top: { left: '0px', top: '0px', width: `${viewport.width}px`, height: `${hole.top}px` },
    bottom: {
      left: '0px',
      top: `${hole.bottom}px`,
      width: `${viewport.width}px`,
      height: `${viewport.height - hole.bottom}px`
    },
    left: {
      left: '0px',
      top: `${hole.top}px`,
      width: `${hole.left}px`,
      height: `${hole.height}px`
    },
    right: {
      left: `${hole.right}px`,
      top: `${hole.top}px`,
      width: `${viewport.width - hole.right}px`,
      height: `${hole.height}px`
    }
  };

  return (
    <div
      ref={rootRef}
      className="uc-tour-root"
      role="dialog"
      aria-modal="false"
      aria-labelledby={titleId}
      aria-describedby={bodyId}
      data-open="true"
      data-step={activeStep}
      {...({ popover: 'manual' })}
    >
      <div className="uc-tour-mask" data-edge="top" aria-hidden="true" style={maskStyles.top} />
      <div className="uc-tour-mask" data-edge="bottom" aria-hidden="true" style={maskStyles.bottom} />
      <div className="uc-tour-mask" data-edge="left" aria-hidden="true" style={maskStyles.left} />
      <div className="uc-tour-mask" data-edge="right" aria-hidden="true" style={maskStyles.right} />
      <div className="uc-tour-target-ring" aria-hidden="true" style={ringStyle} />
      <div
        ref={cardRef}
        className="uc-tour-card"
        data-placement={layout.placement}
        data-step={activeStep}
        tabIndex={-1}
        style={cardStyle}
        aria-labelledby={titleId}
        aria-describedby={bodyId}
      >
        <div className="uc-tour-head">
          <span className="uc-tour-step uc-tabular">{`第 ${activeStep} 步 / 共 ${TOUR_TOTAL} 步`}</span>
          <span className="uc-tour-dots" aria-hidden="true">
            {Array.from({ length: TOUR_TOTAL }, (_, index) => {
              const number = index + 1;
              return (
                <span
                  key={number}
                  className="uc-tour-dot"
                  data-active={number === activeStep ? 'true' : undefined}
                />
              );
            })}
          </span>
        </div>
        <h2 id={titleId} className="uc-tour-title">{copy.title}</h2>
        <p id={bodyId} className="uc-tour-body">{copy.body}</p>
        <div className="uc-tour-actions">
          <MdButton
            variant="text"
            size="sm"
            className="uc-tour-skip"
            onClick={exit}
          >
            跳过引导
          </MdButton>
          {activeStep > 1 ? (
            <MdButton
              variant="text"
              size="sm"
              className="uc-tour-prev"
              icon={<ChevronLeftIcon size={15} />}
              onClick={previous}
            >
              上一步
            </MdButton>
          ) : null}
          {activeStep < TOUR_TOTAL ? (
            <MdButton
              variant="filled"
              size="sm"
              className="uc-tour-next"
              onClick={next}
            >
              下一步
            </MdButton>
          ) : (
            <MdButton
              variant="filled"
              size="sm"
              className="uc-tour-finish"
              onClick={exit}
            >
              完成
            </MdButton>
          )}
        </div>
      </div>
    </div>
  );
}
