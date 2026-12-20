import React, { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { safeExternalUrl } from './api.mjs';
import { CheckIcon, CloseIcon, ExternalLinkIcon, InfoIcon } from './icons.jsx';

export function MdButton({
  variant = 'tonal',
  size = 'md',
  type = 'button',
  icon = null,
  children,
  className = '',
  buttonRef,
  ...props
}) {
  const classes = [
    'uc-btn',
    `uc-btn--${variant}`,
    size === 'sm' ? 'uc-btn--sm' : '',
    className
  ].filter(Boolean).join(' ');
  return (
    <button ref={buttonRef} type={type} className={classes} {...props}>
      {icon}
      {children}
    </button>
  );
}

export function MdIconButton({
  variant = 'standard',
  type = 'button',
  label,
  children,
  className = '',
  buttonRef,
  ...props
}) {
  const classes = [
    'uc-icon-btn',
    variant !== 'standard' ? `uc-icon-btn--${variant}` : '',
    className
  ].filter(Boolean).join(' ');
  return (
    <button
      ref={buttonRef}
      type={type}
      className={classes}
      aria-label={label}
      title={props.title ?? label}
      {...props}
    >
      {children}
    </button>
  );
}

export function MdSegmentedButton({ options, value, onChange, ariaLabel }) {
  return (
    <div className="uc-segmented" role="group" aria-label={ariaLabel}>
      {options.map((opt) => {
        const active = opt.value === value;
        return (
          <button
            key={opt.value}
            type="button"
            className="uc-segmented-btn"
            aria-pressed={active}
            onClick={() => onChange(opt.value)}
          >
            {active ? <CheckIcon size={15} /> : opt.icon ?? null}
            <span>{opt.label}</span>
          </button>
        );
      })}
    </div>
  );
}

export function MdChip({ selected = false, onClick, children, className = '', ...props }) {
  return (
    <button
      type="button"
      className={`uc-chip ${selected ? 'uc-chip--selected' : ''} ${className}`.trim()}
      aria-pressed={selected}
      onClick={onClick}
      {...props}
    >
      {selected ? <CheckIcon size={14} /> : null}
      {children}
    </button>
  );
}

export function MdBadge({ tone = 'neutral', children, className = '' }) {
  return (
    <span className={`uc-badge uc-badge--${tone} ${className}`.trim()}>
      {children}
    </span>
  );
}

export function MdSwitch({
  checked = false,
  disabled = false,
  label,
  onChange,
  className = '',
  ...props
}) {
  return (
    <label className={`uc-switch ${disabled ? 'uc-switch--disabled' : ''} ${className}`.trim()}>
      <input
        type="checkbox"
        role="switch"
        {...({ switch: '' })}
        className="uc-switch-input"
        checked={Boolean(checked)}
        disabled={Boolean(disabled)}
        aria-label={label}
        onChange={(e) => onChange?.(e.target.checked, e)}
        {...props}
      />
      <span className="uc-switch-track" aria-hidden="true">
        <span className="uc-switch-thumb" />
      </span>
    </label>
  );
}

export function MdStatusBanner({ tone = 'info', icon = null, action = null, children }) {
  return (
    <div className={`uc-banner uc-banner--${tone}`} role={tone === 'error' ? 'alert' : 'status'}>
      <div className="uc-banner-body">
        {icon ?? <InfoIcon size={16} />}
        <span>{children}</span>
      </div>
      {action}
    </div>
  );
}

export function SafeLink({ href, children, className = 'uc-link', showIcon = true, onClick, ...props }) {
  const safe = safeExternalUrl(href);
  if (!safe) return <span className={className} {...props}>{children}</span>;
  return (
    <a
      href={safe}
      target="_blank"
      rel="noopener noreferrer"
      className={className}
      onClick={onClick}
      {...props}
    >
      <span>{children}</span>
      {showIcon ? <ExternalLinkIcon size={14} /> : null}
    </a>
  );
}

export function MdDialog({
  open,
  onClose,
  title,
  size = 'md',
  closedBy = 'any',
  footer = null,
  children
}) {
  const dialogRef = useRef(null);
  const titleId = useId();
  const pressedOutsideRef = useRef(false);
  const programmaticCloseRef = useRef(false);
  const [rendered, setRendered] = useState(Boolean(open));

  useEffect(() => {
    if (open) {
      setRendered(true);
      return undefined;
    }
    if (!rendered) return undefined;
    const timer = setTimeout(() => setRendered(false), 220);
    return () => clearTimeout(timer);
  }, [open, rendered]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return undefined;
    if (open) {
      if (!dialog.open) {
        const hasOtherOpen = typeof document !== 'undefined'
          && Array.from(document.querySelectorAll?.('dialog.uc-dialog[open]') ?? []).some((el) => el !== dialog);
        if (hasOtherOpen) dialog.setAttribute?.('data-stacked', 'true');
        else dialog.removeAttribute?.('data-stacked');
        try {
          dialog.showModal?.();
        } catch {
          /* ignore if already open or detached */
        }
      }
      const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (fn) => setTimeout(fn, 0);
      const handle = raf(() => {
        const target = dialog.querySelector?.('.uc-dialog-body [autofocus], .uc-dialog-footer [autofocus]')
          ?? dialog.querySelector?.('.uc-dialog-body input:not([disabled]), .uc-dialog-body select:not([disabled]), .uc-dialog-body textarea:not([disabled])');
        if (target && typeof target.focus === 'function') {
          target.focus({ preventScroll: true });
        }
      });
      return () => {
        if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(handle);
        else clearTimeout(handle);
      };
    }
    if (dialog.open) {
      programmaticCloseRef.current = true;
      dialog.close?.();
    }
    dialog.removeAttribute?.('data-stacked');
    return undefined;
  }, [open]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return undefined;
    const handleClose = () => {
      dialog.returnValue = '';
      dialog.removeAttribute?.('data-stacked');
      if (programmaticCloseRef.current) {
        programmaticCloseRef.current = false;
        return;
      }
      onClose?.();
    };
    const handleCancel = (event) => {
      if (closedBy === 'none') {
        event.preventDefault();
      }
    };
    dialog.addEventListener?.('close', handleClose);
    dialog.addEventListener?.('cancel', handleCancel);

    // Fallback light-dismiss for browsers without native dialog closedby="any"
    const needsLightDismissFallback =
      closedBy === 'any' && typeof HTMLDialogElement !== 'undefined' && !('closedBy' in HTMLDialogElement.prototype);
    const isOutside = (e) => {
      const r = dialog.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    const onPointerDown = (e) => {
      pressedOutsideRef.current = isOutside(e);
    };
    const onPointerUp = (e) => {
      if (pressedOutsideRef.current && isOutside(e) && dialog.open) {
        dialog.close();
      }
      pressedOutsideRef.current = false;
    };
    if (needsLightDismissFallback) {
      dialog.addEventListener?.('pointerdown', onPointerDown);
      dialog.addEventListener?.('pointerup', onPointerUp);
    }

    return () => {
      dialog.removeEventListener?.('close', handleClose);
      dialog.removeEventListener?.('cancel', handleCancel);
      if (needsLightDismissFallback) {
        dialog.removeEventListener?.('pointerdown', onPointerDown);
        dialog.removeEventListener?.('pointerup', onPointerUp);
      }
    };
  }, [onClose, closedBy]);

  return (
    <dialog
      ref={dialogRef}
      className={`uc-dialog ${size !== 'md' ? `uc-dialog--${size}` : ''}`.trim()}
      aria-labelledby={titleId}
      {...({ closedby: closedBy })}
    >
      <div className="uc-dialog-header">
        <h2 id={titleId} className="uc-dialog-title">{title}</h2>
        {closedBy !== 'none' ? (
          <MdIconButton label="关闭" onClick={() => onClose?.()}>
            <CloseIcon size={18} />
          </MdIconButton>
        ) : null}
      </div>
      <div className="uc-dialog-body">
        {rendered ? children : null}
      </div>
      {rendered && footer ? <div className="uc-dialog-footer">{footer}</div> : null}
    </dialog>
  );
}

export function MdMenu({
  trigger,
  align = 'end',
  items,
  label
}) {
  const [open, setOpen] = useState(false);
  const [flipBlock, setFlipBlock] = useState(false);
  const [flipInline, setFlipInline] = useState(false);
  const anchorRef = useRef(null);
  const menuRef = useRef(null);
  const triggerId = useId();
  const menuId = useId();

  const restoreTriggerFocus = useCallback(() => {
    const btn = anchorRef.current?.querySelector?.('button');
    btn?.focus?.();
  }, []);

  useEffect(() => {
    if (!open) {
      setFlipBlock(false);
      setFlipInline(false);
      return undefined;
    }
    const onPointerDown = (e) => {
      if (anchorRef.current && !anchorRef.current.contains(e.target)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setOpen(false);
        restoreTriggerFocus();
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open, restoreTriggerFocus]);

  useLayoutEffect(() => {
    if (!open || !menuRef.current) return;
    const menuEl = menuRef.current;
    const firstItem = menuEl.querySelector?.('button:not(:disabled), a[href]');
    firstItem?.focus?.({ preventScroll: true });
    if (typeof window !== 'undefined' && typeof menuEl.getBoundingClientRect === 'function') {
      const rect = menuEl.getBoundingClientRect();
      if (rect.bottom > window.innerHeight - 8) setFlipBlock(true);
      if (align === 'end' && rect.left < 8) setFlipInline(true);
      else if (align === 'start' && rect.right > window.innerWidth - 8) setFlipInline(true);
    }
  }, [open, align]);

  const handleMenuKeyDown = (e) => {
    if (e.key === 'Tab') {
      e.preventDefault();
      setOpen(false);
      restoreTriggerFocus();
      return;
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
    const buttons = Array.from(menuRef.current?.querySelectorAll('button:not(:disabled), a[href]') ?? []);
    if (!buttons.length) return;
    e.preventDefault();
    const idx = buttons.indexOf(document.activeElement);
    let next = 0;
    if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = buttons.length - 1;
    else if (e.key === 'ArrowDown') next = idx < 0 ? 0 : (idx + 1) % buttons.length;
    else if (e.key === 'ArrowUp') next = idx <= 0 ? buttons.length - 1 : idx - 1;
    buttons[next]?.focus();
  };

  const resolvedStart = align === 'start' ? !flipInline : flipInline;

  return (
    <div className="uc-menu-anchor" ref={anchorRef}>
      {trigger({
        id: triggerId,
        'aria-haspopup': 'menu',
        'aria-expanded': open,
        'aria-controls': open ? menuId : undefined,
        onClick: () => setOpen((v) => !v),
        onKeyDown: (e) => {
          if (e.key === 'ArrowDown' && !open) {
            e.preventDefault();
            setOpen(true);
          }
        }
      })}
      {open ? (
        <div
          id={menuId}
          ref={menuRef}
          role="menu"
          aria-labelledby={triggerId || undefined}
          aria-label={!triggerId ? label : undefined}
          className={[
            'uc-menu-surface',
            resolvedStart ? 'uc-menu-surface--start' : '',
            flipBlock ? 'uc-menu-surface--top' : ''
          ].filter(Boolean).join(' ')}
          onKeyDown={handleMenuKeyDown}
        >
          {items.map((item, idx) => {
            if (item.divider) return <div key={`div-${idx}`} className="uc-menu-divider" role="separator" />;
            if (item.href) {
              const safe = safeExternalUrl(item.href);
              if (!safe) return null;
              return (
                <a
                  key={item.key ?? item.label}
                  href={safe}
                  target="_blank"
                  rel="noopener noreferrer"
                  role="menuitem"
                  className="uc-menu-item"
                  onClick={() => setOpen(false)}
                >
                  {item.icon ?? null}
                  <span style={{ flex: 1 }}>{item.label}</span>
                  <ExternalLinkIcon size={14} />
                </a>
              );
            }
            const isCheckbox = item.checked !== undefined;
            return (
              <button
                key={item.key ?? item.label}
                type="button"
                role={isCheckbox ? 'menuitemcheckbox' : 'menuitem'}
                aria-checked={isCheckbox ? Boolean(item.checked) : undefined}
                disabled={item.disabled}
                className="uc-menu-item"
                onClick={() => {
                  setOpen(false);
                  item.onSelect?.();
                }}
              >
                {isCheckbox ? (
                  <span style={{ width: 16, display: 'inline-grid', placeItems: 'center' }}>
                    {item.checked ? <CheckIcon size={15} /> : null}
                  </span>
                ) : (item.icon ?? null)}
                <span style={{ flex: 1 }}>{item.label}</span>
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

export function MdSnackbar({ snackbar, onDismiss }) {
  const hostRef = useRef(null);

  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    if (snackbar) {
      el.setAttribute?.('data-open', 'true');
      try {
        if (!el.matches?.(':popover-open')) el.showPopover?.();
      } catch {
        /* fallback uses fixed positioning & data-open */
      }
    } else {
      el.removeAttribute?.('data-open');
      try {
        if (el.matches?.(':popover-open')) el.hidePopover?.();
      } catch {
        /* ignore */
      }
    }
  }, [snackbar]);

  return (
    <div
      ref={hostRef}
      className="uc-snackbar-host"
      role="status"
      aria-live="polite"
      {...({ popover: 'manual' })}
    >
      {snackbar ? (
        <div className="uc-snackbar">
          <span>{snackbar.message}</span>
          {snackbar.actionLabel ? (
            <button
              type="button"
              className="uc-snackbar-action"
              onClick={() => {
                snackbar.onAction?.();
                onDismiss?.();
              }}
            >
              {snackbar.actionLabel}
            </button>
          ) : null}
          <MdIconButton
            label="关闭提示"
            onClick={onDismiss}
            style={{ color: 'inherit', width: 28, height: 28 }}
          >
            <CloseIcon size={15} />
          </MdIconButton>
        </div>
      ) : null}
    </div>
  );
}
