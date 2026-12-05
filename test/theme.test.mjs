import test from 'node:test';
import assert from 'node:assert/strict';

import {
  THEME_STORAGE_KEY,
  cycleThemePref,
  getResolvedTheme,
  getThemePreference,
  nextThemePreference,
  subscribeTheme,
  themeToggleLabel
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
    const label = themeToggleLabel();
    assert.match(label, /^主题：跟随系统（当前浅色），点击切换为浅色$/);

    env.system.set('dark');
    assert.equal(getThemePreference(), 'system');
    assert.equal(getResolvedTheme(), 'dark');
    assert.match(themeToggleLabel(), /当前深色.*切换为浅色/);
  } finally {
    env.cleanup();
  }
});

test('one control cycles system, light, dark in a fixed order and persists an explicit choice equal to the OS scheme', () => {
  const env = installThemeEnv({ os: 'light' });
  try {
    assert.equal(nextThemePreference('system'), 'light');
    assert.equal(nextThemePreference('light'), 'dark');
    assert.equal(nextThemePreference('dark'), 'system');

    assert.equal(cycleThemePref(), 'light');
    assert.equal(env.storage.values.get(THEME_STORAGE_KEY), 'light');
    assert.equal(getThemePreference(), 'light', 'explicit light is kept even though the OS is also light');
    assert.equal(getResolvedTheme(), 'light');
    assert.equal(themeToggleLabel(), '主题：浅色，点击切换为深色');

    assert.equal(cycleThemePref(), 'dark');
    assert.equal(env.storage.values.get(THEME_STORAGE_KEY), 'dark');
    assert.equal(getThemePreference(), 'dark');
    assert.equal(themeToggleLabel(), '主题：深色，点击切换为跟随系统');

    assert.equal(cycleThemePref(), 'system');
    assert.equal(env.storage.values.has(THEME_STORAGE_KEY), false);
    assert.equal(getThemePreference(), 'system');
    assert.equal(getResolvedTheme(), 'light');
  } finally {
    env.cleanup();
  }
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
