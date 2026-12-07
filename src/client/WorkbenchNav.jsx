import React, { useId, useLayoutEffect, useRef, useState } from 'react';
import { CampusCapIcon } from './icons.jsx';

export function WorkbenchNav({ order, items, active, onSelect, onReorder }) {
  const list = useRef(null);
  const drag = useRef(null);
  const draggedPointer = useRef(null);
  const refocus = useRef(null);
  const hintId = useId();
  const [preview, setPreview] = useState(null);
  const [announcement, setAnnouncement] = useState('');
  const [compact, setCompact] = useState(false);

  React.useEffect?.(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined;
    const mq = window.matchMedia('(max-width: 767px)');
    const sync = () => setCompact(mq.matches);
    sync();
    if (mq.addEventListener) mq.addEventListener('change', sync);
    else mq.addListener?.(sync);
    return () => {
      if (mq.removeEventListener) mq.removeEventListener('change', sync);
      else mq.removeListener?.(sync);
    };
  }, []);

  useLayoutEffect(() => {
    if (!refocus.current) return;
    refocus.current.focus({ preventScroll: true });
    refocus.current = null;
  }, [order]);

  function row() {
    if (!list.current || typeof getComputedStyle !== 'function') return compact;
    return getComputedStyle(list.current).flexDirection === 'row';
  }

  function move(id, to) {
    const item = items[id];
    const from = order.indexOf(id);
    if (!item || to === from || to < 0 || to >= order.length) return;
    const next = order.filter(value => value !== id);
    next.splice(to, 0, id);
    onReorder(next);
    setAnnouncement(`${item.label}已移到第 ${to + 1} 位。`);
  }

  function pointerStart(event, id) {
    if (drag.current || event.button !== 0 || !event.isPrimary) return;
    draggedPointer.current = null;
    const horizontal = row();
    const coordinate = horizontal ? event.clientX : event.clientY;
    const centers = Array.from(list.current?.children ?? [], button => {
      const rect = button.getBoundingClientRect();
      return horizontal ? rect.x + rect.width / 2 : rect.y + rect.height / 2;
    });
    const from = order.indexOf(id);
    drag.current = { id, pointer: event.pointerId, coordinate, horizontal, from, to: from, centers };
    event.currentTarget.setPointerCapture?.(event.pointerId);
  }

  function pointerMove(event) {
    const current = drag.current;
    if (!current || current.pointer !== event.pointerId || current.canceled) return;
    const delta = (current.horizontal ? event.clientX : event.clientY) - current.coordinate;
    if (!current.moved && Math.abs(delta) < 6) return;
    current.moved = true;
    const position = current.centers[current.from] + delta;
    let to = current.from;
    while (to > 0 && position < current.centers[to - 1]) to--;
    while (to + 1 < order.length && position > current.centers[to + 1]) to++;
    current.to = to;
    setPreview({ from: current.from, to });
  }

  function pointerEnd(event, commit = false) {
    const current = drag.current;
    if (!current || event.pointerId !== current.pointer) return;
    drag.current = null;
    setPreview(null);
    if (!current.moved && !current.canceled) return;
    // A release under pointer capture can still dispatch a click on the button;
    // reset on the next tick so a canceled release outside the button never swallows the next normal click.
    const pointerId = current.pointer;
    draggedPointer.current = pointerId;
    if (typeof setTimeout === 'function') {
      setTimeout(() => {
        if (draggedPointer.current === pointerId) draggedPointer.current = null;
      }, 0);
    }
    if (commit && !current.canceled) {
      if (current.to !== current.from && document.activeElement === event.currentTarget) refocus.current = event.currentTarget;
      move(current.id, current.to);
    }
  }

  function onKeyDown(event, id) {
    if (event.key === 'Escape' && drag.current) {
      if (drag.current.canceled) return;
      // Keep capture until release, so the canceled gesture can't click a button underneath it.
      drag.current.canceled = true;
      setPreview(null);
      setAnnouncement('已取消导航重排。');
      event.preventDefault();
      return;
    }
    if (drag.current || !event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const horizontal = row();
    const direction = event.key === (horizontal ? 'ArrowLeft' : 'ArrowUp') ? -1
      : event.key === (horizontal ? 'ArrowRight' : 'ArrowDown') ? 1 : 0;
    if (!direction) return;
    event.preventDefault();
    const next = order.indexOf(id) + direction;
    if (next < 0 || next >= order.length) return;
    refocus.current = event.currentTarget;
    move(id, next);
  }

  const shortcutHint = compact ? 'Alt + 左右方向键' : 'Alt + 上下方向键';
  const ariaShortcuts = compact ? 'Alt+ArrowLeft Alt+ArrowRight' : 'Alt+ArrowUp Alt+ArrowDown';

  return (
    <nav className="uc-nav-rail" aria-label="校园工作台导航">
      <div className="uc-brand-mark" aria-hidden="true"><CampusCapIcon size={22} /></div>
      <span id={hintId} className="uc-a11y-only">可拖动排序，或按 {shortcutHint} 移动；第一项为默认页。</span>
      <div ref={list} className="uc-nav-items">
        {order.map((id, index) => {
          const item = items[id];
          if (!item) return null;
          const { label, icon: Icon } = item;
          const drop = preview?.to === index && index !== preview.from;
          return (
            <button key={id} type="button" className="uc-nav-item"
              aria-current={id === active ? 'page' : undefined}
              aria-describedby={hintId}
              aria-keyshortcuts={ariaShortcuts}
              title={`${label} · 拖动或按 ${shortcutHint} 排序`}
              data-dragging={preview?.from === index || undefined}
              data-drop={drop ? (index < preview.from ? 'before' : 'after') : undefined}
              onPointerDown={event => pointerStart(event, id)}
              onPointerMove={pointerMove}
              onPointerUp={event => pointerEnd(event, true)}
              onPointerCancel={event => pointerEnd(event)}
              onLostPointerCapture={event => pointerEnd(event)}
              onKeyDown={event => onKeyDown(event, id)}
              onClick={event => {
                if (drag.current) return;
                const pointer = event.nativeEvent.pointerId;
                if (event.detail !== 0 && draggedPointer.current !== null
                  && (pointer == null || pointer === draggedPointer.current)) {
                  draggedPointer.current = null;
                  return;
                }
                onSelect(id);
              }}
            >
              <span className="uc-nav-indicator"><Icon size={20} /></span>
              <span>{label}</span>
            </button>
          );
        })}
      </div>
      <span role="status" className="uc-a11y-only">{announcement}</span>
    </nav>
  );
}
