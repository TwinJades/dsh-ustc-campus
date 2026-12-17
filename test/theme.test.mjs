import test from 'node:test';
import assert from 'node:assert/strict';

import {
  THEME_STORAGE_KEY, hasCampusPreferences,
  getNavOrder,
  resolveVisibleNavOrder,
  getResolvedTheme,
  getThemePalette,
  getThemePreference,
  saveNavOrder,
  setThemePalette,
  setThemePreference,
  subscribeTheme
} from '../src/client/api.mjs';

function memoryStorage(initial = {}) {
  const values = new Map(Object.entries(initial));
  return {
    values,
    getItem(key) { return values.has(key) ? values.get(key) : null; },
    setItem(key, value) { values.set(key, String(value)); },
    removeItem(key) { values.delete(key); }
  };
}

function osTheme(initial = 'light') {
  let dark = initial === 'dark';
  const listeners = new Set();
  const query = {
    get matches() { return dark; },
    addEventListener(type, fn) { if (type === 'change') listeners.add(fn); },
    removeEventListener(type, fn) { listeners.delete(fn); }
  };
  return {
    query,
    get dark() { return dark; },
    set(value) {
      dark = value === 'dark';
      for (const fn of listeners) fn({ matches: dark });
    },
    listenerCount() { return listeners.size; }
  };
}

function installThemeEnv({ stored = {}, os = 'light', host = null, mediaQueries = true } = {}) {
  const storage = memoryStorage(stored);
  const system = osTheme(os);
  const windowListeners = new Map();
  const fakeWindow = {
    addEventListener(type, fn) { windowListeners.set(type, fn); },
    removeEventListener(type, fn) { if (windowListeners.get(type) === fn) windowListeners.delete(type); }
  };
  if (mediaQueries) fakeWindow.matchMedia = () => system.query;
  const fakeDocument = host
    ? {
        documentElement: { classList: { contains: () => false }, getAttribute: () => host },
        body: { classList: { contains: () => false }, getAttribute: () => null }
      }
    : undefined;

  globalThis.localStorage = storage;
  globalThis.window = fakeWindow;
  if (fakeDocument) globalThis.document = fakeDocument;

  return {
    storage,
    system,
    cleanup() {
      delete globalThis.localStorage;
      delete globalThis.window;
      delete globalThis.document;
    }
  };
}

test('defaults to explicit system mode and resolves the OS preference over a forced host theme', () => {
  const env = installThemeEnv({ os: 'light', host: 'dark' });
  try {
    assert.equal(getThemePreference(), 'system');
    assert.equal(getResolvedTheme(), 'light');

    env.system.set('dark');
    assert.equal(getThemePreference(), 'system');
    assert.equal(getResolvedTheme(), 'dark');
  } finally {
    env.cleanup();
  }
});

test('explicit appearance selections persist independently and update both surfaces', () => {
  const env = installThemeEnv({ os: 'light' });
  const workbench = [];
  const cards = [];
  const workbenchSubscription = subscribeTheme(() => workbench.push([getResolvedTheme(), getThemePalette()]));
  const cardSubscription = subscribeTheme(() => cards.push([getResolvedTheme(), getThemePalette()]));
  try {
    setThemePalette('paper');
    setThemePreference('light');
    assert.equal(env.storage.values.get(THEME_STORAGE_KEY), 'light');
    env.system.set('dark');
    assert.equal(getResolvedTheme(), 'light');
    setThemePreference('system');
    assert.equal(env.storage.values.has(THEME_STORAGE_KEY), false);
    assert.deepEqual(workbench, [['light', 'paper'], ['light', 'paper'], ['light', 'paper'], ['dark', 'paper']]);
    assert.deepEqual(cards, workbench);
    assert.equal(env.system.listenerCount(), 1);
    const stored = Object.fromEntries(env.storage.values);
    env.cleanup();
    const reopened = installThemeEnv({ os: 'dark', stored });
    try {
      assert.equal(getThemePreference(), 'system');
      assert.equal(getResolvedTheme(), 'dark');
      assert.equal(getThemePalette(), 'paper');
    } finally { reopened.cleanup(); }
  } finally {
    workbenchSubscription();
    cardSubscription();
    env.cleanup();
  }
});

test('reopening navigation restores the default page order, preserves uninstalled tab order, and resolves visible tabs', () => {
  const env = installThemeEnv({ stored: { 'ustc-campus.navigation': '["services","notifai","old","services"]' } });
  try {
    assert.deepEqual(getNavOrder(), ['services', 'notifai', 'old', 'agenda', 'feed', 'plugins']);
    assert.deepEqual(resolveVisibleNavOrder(getNavOrder(), ['agenda', 'feed', 'services', 'plugins']), ['services', 'agenda', 'feed', 'plugins']);
    assert.deepEqual(resolveVisibleNavOrder(getNavOrder(), ['agenda', 'feed', 'services', 'plugins', 'notifai']), ['services', 'notifai', 'agenda', 'feed', 'plugins']);
    saveNavOrder(['feed', 'notifai', 'services', 'agenda']);
    const reopened = installThemeEnv({ stored: Object.fromEntries(env.storage.values) });
    try { assert.deepEqual(getNavOrder(), ['feed', 'notifai', 'services', 'agenda', 'plugins']); }
    finally { reopened.cleanup(); }
  } finally { env.cleanup(); }
});

test('old explicit light and dark overrides survive reloads and always beat the OS preference', () => {
  for (const stored of ['light', 'dark']) {
    const env = installThemeEnv({ stored: { [THEME_STORAGE_KEY]: stored }, os: stored === 'dark' ? 'light' : 'dark' });
    try {
      assert.equal(getThemePreference(), stored);
      assert.equal(getResolvedTheme(), stored, `stored ${stored} must be re-read, not replaced by the OS scheme`);
    } finally {
      env.cleanup();
    }
  }
});

test('live OS changes notify subscribers and update system mode while an explicit mode stays pinned', () => {
  const env = installThemeEnv({ os: 'light' });
  let notifications = 0;
  const unsubscribe = subscribeTheme(() => { notifications += 1; });
  try {
    assert.equal(env.system.listenerCount(), 1);
    env.system.set('dark');
    assert.equal(notifications, 1);
    assert.equal(getResolvedTheme(), 'dark');

    env.storage.setItem(THEME_STORAGE_KEY, 'light');
    env.system.set('light');
    assert.equal(notifications, 2);
    env.system.set('dark');
    assert.equal(notifications, 3, 'a live OS change notifies subscribers even when the explicit mode does not move');
    assert.equal(getThemePreference(), 'light');
    assert.equal(getResolvedTheme(), 'light');
  } finally {
    unsubscribe();
    assert.equal(env.system.listenerCount(), 0);
    env.cleanup();
  }
});

test('host attributes are only a fallback when matchMedia is unavailable', () => {
  const env = installThemeEnv({ os: 'light', host: 'dark', mediaQueries: false });
  try {
    assert.equal(getResolvedTheme(), 'dark');
    env.storage.setItem(THEME_STORAGE_KEY, 'light');
    assert.equal(getResolvedTheme(), 'light');
  } finally {
    env.cleanup();
  }
});

test('unknown and missing stored values fall back to system mode', () => {
  const env = installThemeEnv({ stored: { [THEME_STORAGE_KEY]: 'sepia' }, os: 'dark' });
  try {
    assert.equal(getThemePreference(), 'system');
    assert.equal(getResolvedTheme(), 'dark');
  } finally {
    env.cleanup();
  }
});

test('a retired saved palette falls back to the retained default before a new selection', () => {
  for (const palette of ['azure', 'teal', 'violet', 'rose', 'amber']) {
    const env = installThemeEnv({ stored: { 'ustc-campus.palette': palette, [THEME_STORAGE_KEY]: 'dark' } });
    try {
      assert.equal(getThemePalette(), 'cobalt');
      assert.equal(getResolvedTheme(), 'dark');
    } finally { env.cleanup(); }
  }
});

test('tour protects existing local preferences and unavailable storage', () => {
  const env = installThemeEnv({});
  try {
    assert.equal(hasCampusPreferences(), false);
    for (const name of ['theme', 'palette', 'interests', 'navigation']) {
      const key = `ustc-campus.${name}`;
      env.storage.setItem(key, '');
      assert.equal(hasCampusPreferences(), true);
      env.storage.removeItem(key);
    }
    env.storage.getItem = () => { throw new Error('blocked'); };
    assert.equal(hasCampusPreferences(), true);
  } finally { env.cleanup(); }
});
