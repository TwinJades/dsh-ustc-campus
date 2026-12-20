import React from 'react';
import { safeExternalUrl } from './api.mjs';

export const UI_REGISTRY_SYMBOL = Symbol.for('dsh-ustc-campus.ui.v1');
const BUILTIN_TAB_IDS = new Set(['agenda', 'feed', 'services', 'plugins']);
const SAFE_ID_RE = /^[a-z0-9][a-z0-9-]{1,47}$/;

function createUiRegistry() {
  const tabs = new Map();
  const serviceCards = new Map();
  const quickLinks = new Map();
  const deepLinks = new Map();
  const listeners = new Set();

  let snapshot = buildSnapshot();

  function buildSnapshot() {
    const sortByOrder = (a, b) => (a.order - b.order) || a.id.localeCompare(b.id);
    return {
      tabs: Array.from(tabs.values()).sort(sortByOrder),
      serviceCards: Array.from(serviceCards.values()).sort(sortByOrder),
      quickLinks: Array.from(quickLinks.values()).sort(sortByOrder)
    };
  }

  function notify() {
    snapshot = buildSnapshot();
    for (const listener of [...listeners]) {
      try { listener(); } catch { /* isolate UI listener failure */ }
    }
  }

  function registerTab(spec) {
    if (!spec || typeof spec !== 'object') return () => {};
    const id = typeof spec.id === 'string' ? spec.id.trim() : '';
    if (!SAFE_ID_RE.test(id) || BUILTIN_TAB_IDS.has(id)) return () => {};
    if (typeof spec.label !== 'string' || !spec.label.trim() || typeof spec.Component !== 'function') return () => {};
    const entry = {
      id,
      pluginId: typeof spec.pluginId === 'string' ? spec.pluginId.trim() : id,
      label: spec.label.trim().slice(0, 24),
      subtitle: typeof spec.subtitle === 'string' ? spec.subtitle.trim().slice(0, 60) : '',
      icon: typeof spec.icon === 'function' ? spec.icon : null,
      order: Number.isFinite(spec.order) ? spec.order : 100,
      Component: spec.Component
    };
    tabs.set(id, entry);
    notify();
    return () => {
      if (tabs.get(id) === entry) {
        tabs.delete(id);
        notify();
      }
    };
  }

  function registerServiceCard(spec) {
    if (!spec || typeof spec !== 'object') return () => {};
    const id = typeof spec.id === 'string' ? spec.id.trim() : '';
    if (!SAFE_ID_RE.test(id) || typeof spec.Component !== 'function') return () => {};
    const entry = {
      id,
      pluginId: typeof spec.pluginId === 'string' ? spec.pluginId.trim() : id,
      title: typeof spec.title === 'string' ? spec.title.trim().slice(0, 40) : id,
      area: spec.area === 'aside' ? 'aside' : 'main',
      order: Number.isFinite(spec.order) ? spec.order : 100,
      Component: spec.Component
    };
    serviceCards.set(id, entry);
    notify();
    return () => {
      if (serviceCards.get(id) === entry) {
        serviceCards.delete(id);
        notify();
      }
    };
  }

  function registerQuickLink(spec) {
    if (!spec || typeof spec !== 'object') return () => {};
    const id = typeof spec.id === 'string' ? spec.id.trim() : '';
    const url = safeExternalUrl(spec.url);
    if (!SAFE_ID_RE.test(id) || !url || typeof spec.title !== 'string' || !spec.title.trim()) return () => {};
    const entry = {
      id,
      pluginId: typeof spec.pluginId === 'string' ? spec.pluginId.trim() : id,
      title: spec.title.trim().slice(0, 24),
      url,
      mark: typeof spec.mark === 'string' && spec.mark.startsWith('data:image/') ? spec.mark : null,
      icon: typeof spec.icon === 'function' ? spec.icon : null,
      order: Number.isFinite(spec.order) ? spec.order : 100
    };
    quickLinks.set(id, entry);
    notify();
    return () => {
      if (quickLinks.get(id) === entry) {
        quickLinks.delete(id);
        notify();
      }
    };
  }

  function registerDeepLink(pluginId, handler) {
    const id = typeof pluginId === 'string' ? pluginId.trim() : '';
    if (!SAFE_ID_RE.test(id) || typeof handler !== 'function') return () => {};
    deepLinks.set(id, handler);
    return () => {
      if (deepLinks.get(id) === handler) deepLinks.delete(id);
    };
  }

  function dispatchDeepLink(pluginId, subpath = '', query = {}) {
    const handler = deepLinks.get(pluginId);
    if (typeof handler !== 'function') return false;
    try {
      handler({ subpath, query });
      return true;
    } catch {
      return false;
    }
  }

  return {
    apiVersion: '1.0',
    registerTab,
    registerServiceCard,
    registerQuickLink,
    registerDeepLink,
    dispatchDeepLink,
    getSnapshot: () => snapshot,
    subscribe(listener) {
      if (typeof listener !== 'function') return () => {};
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    }
  };
}

export function getCampusUiRegistry() {
  if (!globalThis[UI_REGISTRY_SYMBOL]) {
    globalThis[UI_REGISTRY_SYMBOL] = createUiRegistry();
  }
  return globalThis[UI_REGISTRY_SYMBOL];
}

export class PluginErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { error: null, retryCount: 0 };
  }

  static getDerivedStateFromError(error) {
    return { error };
  }

  render() {
    if (this.state.error) {
      const label = this.props.pluginName || '扩展插件';
      return React.createElement(
        'div',
        { className: 'uc-ext-error-card', role: 'alert' },
        React.createElement(
          'div',
          { className: 'uc-ext-error-head' },
          React.createElement('strong', null, `${label} 页面渲染异常`),
          React.createElement('span', { className: 'uc-badge uc-badge--error' }, '已隔离')
        ),
        React.createElement(
          'p',
          { className: 'uc-muted', style: { margin: 0 } },
          '该扩展出现前端异常，已安全隔离，不影响校园工作台其他功能。'
        ),
        React.createElement(
          'div',
          null,
          React.createElement(
            'button',
            {
              type: 'button',
              className: 'uc-btn uc-btn--tonal uc-btn--sm',
              onClick: () => this.setState((prev) => ({ error: null, retryCount: prev.retryCount + 1 }))
            },
            '重试渲染'
          )
        )
      );
    }
    return React.createElement(React.Fragment, { key: this.state.retryCount }, this.props.children);
  }
}
