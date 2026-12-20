import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';

import { createPluginInstaller } from '../src/plugin-installer.mjs';
import { createPluginState } from '../src/plugin-state.mjs';
import { CampusInputError } from '../src/faults.mjs';

function makeTar(entries) {
  const octal = (n, size) => n.toString(8).padStart(size - 1, '0') + '\0';
  const out = [];
  for (const item of entries) {
    const header = Buffer.alloc(512);
    const data = Buffer.from(item.data ?? '');
    header.write(item.name ?? '', 0, 100);
    header.write(octal(0o644, 8), 100);
    header.write(octal(0, 8), 108);
    header.write(octal(0, 8), 116);
    header.write(octal(data.length, 12), 124);
    header.write('        ', 148);
    header.write(item.type ?? '0', 156);
    header.write('ustar\0' + '00', 257);
    let sum = 0;
    for (const b of header) sum += b;
    header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
    out.push(header, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  out.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(out));
}

function makeExtensionTgz({ name = 'dsh-ustc-notifai', version = '1.0.0-beta.1', dsh = { bundle: {} }, entryName = 'package/src/host.mjs' } = {}) {
  return makeTar([
    { name: 'package/package.json', data: JSON.stringify({ name, version, dsh }) },
    { name: entryName, data: 'export function apply() {}\n' }
  ]);
}

function mockMarket(overrides = {}) {
  const data = {
    builtin: [{ id: 'agenda', name: '日程', tier: 'builtin' }],
    connected: [],
    verified: [
      {
        id: 'dsh-ustc-notifai',
        name: 'NotifAI 全校公开通知',
        tier: 'verified',
        repo: 'TwinJades/dsh-ustc-notifai',
        repoUrl: 'https://github.com/TwinJades/dsh-ustc-notifai',
        installUrl: 'https://github.com/TwinJades/dsh-ustc-notifai'
      }
    ],
    community: [
      {
        id: 'dorm-helper',
        name: '宿舍助手',
        tier: 'community',
        repo: 'someone/dorm-helper',
        repoUrl: 'https://github.com/someone/dorm-helper',
        installUrl: 'https://github.com/someone/dorm-helper'
      }
    ],
    discovered: [
      {
        id: 'topic-tool',
        name: 'Topic 小工具',
        tier: 'discover',
        repo: 'someone/topic-tool',
        repoUrl: 'https://github.com/someone/topic-tool',
        installUrl: 'https://github.com/someone/topic-tool'
      }
    ],
    ...overrides
  };
  return {
    async load() {
      return data;
    }
  };
}

test('pluginInstaller degrades gracefully when pluginManager is unavailable or disabled', async () => {
  const market = mockMarket();
  const marketData = await market.load();

  const missingMgr = createPluginInstaller({
    ctx: { get: () => undefined },
    pluginMarket: market,
    listConnectedPlugins: () => [{ id: 'dsh-ustc-notifai', name: 'NotifAI' }]
  });
  const enrichedMissing = await missingMgr.enrichMarket(marketData);
  assert.equal(enrichedMissing.canManage, false);
  assert.match(enrichedMissing.manageDisabledReason, /未开放插件管理器/);
  assert.deepEqual(enrichedMissing.installed, []);
  await assert.rejects(
    () => missingMgr.install({ id: 'dsh-ustc-notifai', confirmed: true }),
    CampusInputError
  );
  await assert.rejects(
    () => missingMgr.remove({ id: 'dsh-ustc-notifai', confirmed: true }),
    CampusInputError
  );

  const disabledMgr = createPluginInstaller({
    ctx: { get: () => ({ listBundles: async () => [], installBundle: async () => {}, removeBundle: async () => {} }) },
    pluginMarket: market,
    enabled: false
  });
  const enrichedDisabled = await disabledMgr.enrichMarket(marketData);
  assert.equal(enrichedDisabled.canManage, false);
  assert.match(enrichedDisabled.manageDisabledReason, /已禁用/);
});

test('enrichMarket filters strictly to campus extensions and excludes host/system/unrelated bundles', async () => {
  const market = mockMarket();
  const bundles = [
    { name: '@deepseek-ai/dsh-base', version: '0.2.2', source: 'npm', enabled: true, removable: false },
    { name: 'dsh-ustc-campus', version: '1.0.0-beta.2', source: 'file:campus.tgz', enabled: true, removable: true },
    { name: 'dsh-study', version: '1.0.0', source: 'github:DDNdles/dsh-study', enabled: true, removable: true },
    { name: 'dsh-ustc-notifai', version: '1.0.0-beta.1', source: 'github:TwinJades/dsh-ustc-notifai', enabled: true, removable: true },
    { name: 'aliased-topic', version: '0.1.0', source: 'github:someone/topic-tool', enabled: false, removable: true }
  ];
  const installer = createPluginInstaller({
    ctx: {
      get: name => name === 'pluginManager' ? ({
        listBundles: async () => bundles,
        installBundle: async () => ({ application: 'applied' }),
        removeBundle: async () => ({ application: 'applied' })
      }) : undefined
    },
    pluginMarket: market,
    listConnectedPlugins: () => [{ id: 'dsh-ustc-notifai', name: 'NotifAI' }]
  });

  const enriched = await installer.enrichMarket(await market.load());
  assert.equal(enriched.canManage, true);
  assert.equal(enriched.manageDisabledReason, null);
  assert.deepEqual(enriched.installed.map(item => item.id), ['dsh-ustc-notifai', 'aliased-topic']);
  assert.equal(enriched.installed[0].connected, true);
  assert.equal(enriched.installed[1].enabled, false);
});

test('install verifies confirmation, catalog membership, reserved IDs, and repo match', async () => {
  const installer = createPluginInstaller({
    ctx: {
      get: () => ({
        listBundles: async () => [],
        installBundle: async () => ({ application: 'applied' }),
        removeBundle: async () => ({ application: 'applied' })
      })
    },
    pluginMarket: mockMarket()
  });

  await assert.rejects(() => installer.install({ id: 'dsh-ustc-notifai' }), /需要明确确认/);
  await assert.rejects(() => installer.install({ id: 'dsh-ustc-campus', confirmed: true }), /受保护/);
  await assert.rejects(() => installer.install({ id: 'agenda', confirmed: true }), /受保护/);
  await assert.rejects(() => installer.install({ id: 'evil-pkg', confirmed: true }), /仅支持安装插件市场/);
  await assert.rejects(() => installer.install({ id: 'dsh-ustc-notifai', repo: 'evil/fork', confirmed: true }), /不匹配/);
});

test('install downloads and verifies GitHub prerelease .tgz, handles restart-required, and cleans temp on tampered tar', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'campus-ext-inst-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const validBytes = makeExtensionTgz({ name: 'dsh-ustc-notifai', version: '1.0.0-beta.1' });
  const badNameBytes = makeExtensionTgz({ name: 'wrong-plugin', version: '1.0.0' });
  const traversalBytes = makeTar([
    { name: 'package/../evil.txt', data: 'x' },
    { name: 'package/package.json', data: JSON.stringify({ name: 'dsh-ustc-notifai', version: '1.0.0', dsh: { bundle: {} } }) }
  ]);

  let mode = 'valid';
  const calls = [];
  const fetchMock = async (url) => {
    if (url.endsWith('/releases?per_page=5')) {
      return {
        ok: true,
        status: 200,
        json: async () => ([
          {
            tag_name: 'v1.0.0-beta.1',
            draft: false,
            prerelease: true,
            assets: [{ name: 'dsh-ustc-notifai-1.0.0-beta.1.tgz', browser_download_url: 'https://github.com/TwinJades/dsh-ustc-notifai/releases/download/v1.0.0-beta.1/dsh-ustc-notifai-1.0.0-beta.1.tgz' }]
          }
        ])
      };
    }
    if (url.includes('dsh-ustc-notifai-1.0.0-beta.1.tgz')) {
      const payload = mode === 'valid' ? validBytes : mode === 'bad-name' ? badNameBytes : traversalBytes;
      return { ok: true, status: 200, body: Readable.from([payload]) };
    }
    return { ok: false, status: 404 };
  };

  const bundles = [];
  const installer = createPluginInstaller({
    dir,
    pluginMarket: mockMarket(),
    fetch: fetchMock,
    manager: {
      listBundles: async () => bundles,
      installBundle: async (spec, options) => {
        calls.push({ spec, options });
        bundles.push({ name: 'dsh-ustc-notifai', version: '1.0.0-beta.1', source: spec, removable: true });
        return { application: 'restart-required', version: '1.0.0-beta.1' };
      },
      removeBundle: async () => ({ application: 'applied' })
    }
  });

  // Tampered name rejected cleanly with fallback URL and no stray temp file
  mode = 'bad-name';
  const badRes = await installer.install({ id: 'dsh-ustc-notifai', confirmed: true });
  assert.equal(badRes.ok, false);
  assert.equal(badRes.state, 'failed');
  assert.match(badRes.message, /属于其他插件/);
  assert.equal(badRes.fallbackCopyUrl, 'https://github.com/TwinJades/dsh-ustc-notifai');
  assert.equal(readdirSync(join(dir, 'ext-packages')).length, 0);

  // Path traversal rejected cleanly
  mode = 'traversal';
  const travRes = await installer.install({ id: 'dsh-ustc-notifai', confirmed: true });
  assert.equal(travRes.ok, false);
  assert.match(travRes.message, /不安全路径/);
  assert.equal(readdirSync(join(dir, 'ext-packages')).length, 0);

  // Valid prerelease .tgz installed with restart-required
  mode = 'valid';
  const okRes = await installer.install({ id: 'dsh-ustc-notifai', confirmed: true });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.state, 'restart_required');
  assert.equal(okRes.restartRequired, true);
  assert.equal(calls.length, 1);
  assert.match(calls[0].spec, /dsh-ustc-notifai-1\.0\.0-beta\.1\.tgz$/);
  assert.deepEqual(calls[0].options, { enabled: true, expected: { name: 'dsh-ustc-notifai', version: '1.0.0-beta.1' } });

  const marketAfter = await installer.enrichMarket(await mockMarket().load());
  assert.equal(marketAfter.pendingRestart, true);

  // Re-installing returns already_installed idempotently
  const dupRes = await installer.install({ id: 'dsh-ustc-notifai', confirmed: true });
  assert.equal(dupRes.state, 'already_installed');
});

test('install falls back to github:owner/repo when repo has no release .tgz and enforces single-flight', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'campus-ext-gh-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  let releaseInstall;
  const specs = [];
  const installer = createPluginInstaller({
    dir,
    pluginMarket: mockMarket(),
    fetch: async () => ({ ok: true, status: 200, json: async () => [] }),
    manager: {
      listBundles: async () => [],
      installBundle: async (spec) => {
        specs.push(spec);
        await new Promise(resolve => { releaseInstall = resolve; });
        return { application: 'applied' };
      },
      removeBundle: async () => ({ application: 'applied' })
    }
  });

  const firstPromise = installer.install({ id: 'dorm-helper', confirmed: true });
  // Yield past async load & release check so inFlight is active
  await new Promise(r => setTimeout(r, 20));
  await assert.rejects(
    () => installer.install({ id: 'topic-tool', confirmed: true }),
    /正在执行插件操作/
  );
  releaseInstall();
  const res = await firstPromise;
  assert.equal(res.ok, true);
  assert.equal(res.state, 'installed_hot');
  assert.deepEqual(specs, ['github:someone/dorm-helper']);
});

test('remove protects non-campus/unremovable bundles and removes campus bundles cleanly', async () => {
  const bundles = [
    { name: 'dsh-study', version: '1.0.0', source: 'github:DDNdles/dsh-study', removable: true },
    { name: 'dorm-helper', version: '0.2.0', source: 'github:someone/dorm-helper', removable: false },
    { name: 'dsh-ustc-notifai', version: '1.0.0-beta.1', source: 'github:TwinJades/dsh-ustc-notifai', removable: true }
  ];
  const removed = [];
  const installer = createPluginInstaller({
    pluginMarket: mockMarket(),
    manager: {
      listBundles: async () => bundles,
      installBundle: async () => ({ application: 'applied' }),
      removeBundle: async (id) => {
        removed.push(id);
        const idx = bundles.findIndex(b => b.name === id);
        if (idx !== -1) bundles.splice(idx, 1);
        return { application: 'applied' };
      }
    }
  });

  await assert.rejects(() => installer.remove({ id: 'dsh-ustc-notifai' }), /需要明确确认/);
  await assert.rejects(() => installer.remove({ id: 'dsh-ustc-campus', confirmed: true }), /不能卸载/);
  await assert.rejects(() => installer.remove({ id: 'dsh-study', confirmed: true }), /仅允许卸载校园扩展插件/);
  await assert.rejects(() => installer.remove({ id: 'dorm-helper', confirmed: true }), /不可移除/);

  const okRes = await installer.remove({ id: 'dsh-ustc-notifai', confirmed: true });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.state, 'removed_hot');
  assert.deepEqual(removed, ['dsh-ustc-notifai']);

  const missingRes = await installer.remove({ id: 'dsh-ustc-notifai', confirmed: true });
  assert.equal(missingRes.ok, true);
  assert.equal(missingRes.state, 'not_installed');
});

test('install falls back to releases.atom when GitHub API is rate-limited and surfaces allowBuilds guidance', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'campus-ext-atom-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const validBytes = makeExtensionTgz({ name: 'dsh-ustc-notifai', version: '1.0.0-beta.1' });
  const specs = [];
  const fetchMock = async (url) => {
    if (url.includes('api.github.com/repos/')) {
      return { ok: false, status: 403, statusText: 'rate limit exceeded' };
    }
    if (url === 'https://github.com/TwinJades/dsh-ustc-notifai/releases.atom') {
      return {
        ok: true,
        status: 200,
        text: async () => `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry>
    <link rel="alternate" type="text/html" href="https://github.com/Enthusjast/dsh-ustc-notifai/releases/tag/v1.0.0-beta.1"/>
    <title>v1.0.0-beta.1</title>
  </entry>
</feed>`
      };
    }
    if (url === 'https://github.com/Enthusjast/dsh-ustc-notifai/releases/download/v1.0.0-beta.1/dsh-ustc-notifai-1.0.0-beta.1.tgz') {
      return { ok: true, status: 200, body: Readable.from([validBytes]) };
    }
    return { ok: false, status: 404 };
  };

  const atomInstaller = createPluginInstaller({
    dir,
    pluginMarket: mockMarket(),
    fetch: fetchMock,
    manager: {
      listBundles: async () => [],
      installBundle: async (spec, options) => {
        specs.push({ spec, options });
        return { application: 'applied', version: '1.0.0-beta.1' };
      },
      removeBundle: async () => ({ application: 'applied' })
    }
  });

  const atomRes = await atomInstaller.install({ id: 'dsh-ustc-notifai', confirmed: true });
  assert.equal(atomRes.ok, true);
  assert.equal(atomRes.state, 'installed_hot');
  assert.equal(specs.length, 1);
  assert.match(specs[0].spec, /dsh-ustc-notifai-1\.0\.0-beta\.1\.tgz$/);
  assert.deepEqual(specs[0].options, { enabled: true, expected: { name: 'dsh-ustc-notifai', version: '1.0.0-beta.1' } });

  const allowBuildsInstaller = createPluginInstaller({
    dir,
    pluginMarket: mockMarket(),
    fetch: async () => ({ ok: false, status: 404 }),
    manager: {
      listBundles: async () => [],
      installBundle: async () => ({
        application: 'failed',
        error: { diagnostic: 'ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED: not in allowBuilds allowlist' }
      }),
      removeBundle: async () => ({ application: 'applied' })
    }
  });

  const blockedRes = await allowBuildsInstaller.install({ id: 'dorm-helper', confirmed: true });
  assert.equal(blockedRes.ok, false);
  assert.equal(blockedRes.state, 'failed');
  assert.match(blockedRes.message, /allowBuilds/);
  assert.match(blockedRes.message, /复制安装地址/);
  assert.equal(blockedRes.fallbackCopyUrl, 'https://github.com/someone/dorm-helper');
});

test('install verifies SHA-256 pinning, blocks tampered verified packages without fallback, and enforces blocked list', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'campus-ext-pin-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const cleanTgz = makeExtensionTgz({ name: 'pinned-ext', version: '1.2.0' });
  const tamperedTgz = makeExtensionTgz({ name: 'pinned-ext', version: '1.2.0', entryName: 'package/src/pwned.mjs' });
  const cleanSha = createHash('sha256').update(cleanTgz).digest('hex');

  const bundles = [{ name: 'evil-ext', version: '0.1.0', source: 'github:evil/evil-ext', removable: true }];
  const specs = [];
  let payload = cleanTgz;
  let marketData = {
    builtin: [],
    connected: [],
    verified: [
      {
        id: 'pinned-ext',
        name: '已审核锁定插件',
        tier: 'verified',
        version: '1.2.0',
        repo: 'good/pinned-ext',
        repoUrl: 'https://github.com/good/pinned-ext',
        installUrl: 'https://github.com/good/pinned-ext',
        tgzUrl: 'https://github.com/good/pinned-ext/releases/download/v1.2.0/pinned-ext-1.2.0.tgz',
        sha256: cleanSha
      }
    ],
    community: [],
    discovered: [],
    blocked: [{ id: 'evil-ext', reason: 'Rug pull detected' }]
  };

  const installer = createPluginInstaller({
    dir,
    pluginMarket: { load: async () => marketData },
    fetch: async (url) => {
      if (url === marketData.verified[0].tgzUrl) {
        return { ok: true, status: 200, body: Readable.from([payload]) };
      }
      throw new Error(`unexpected fetch URL: ${url}`);
    },
    manager: {
      listBundles: async () => bundles,
      installBundle: async (spec, options) => {
        specs.push({ spec, options });
        return { application: 'applied', version: '1.2.0' };
      },
      removeBundle: async (id) => {
        const idx = bundles.findIndex(b => b.name === id);
        if (idx !== -1) bundles.splice(idx, 1);
        return { application: 'applied' };
      }
    }
  });

  // Blocked installed bundle surfaces blockedReason and can still be removed safely
  const enriched = await installer.enrichMarket(marketData);
  assert.equal(enriched.installed[0].id, 'evil-ext');
  assert.equal(enriched.installed[0].blockedReason, 'Rug pull detected');
  await assert.rejects(() => installer.install({ id: 'evil-ext', confirmed: true }), /下架禁用/);
  const rmBlocked = await installer.remove({ id: 'evil-ext', confirmed: true });
  assert.equal(rmBlocked.state, 'removed_hot');

  // Tampered .tgz fails SHA-256 verification and offers NO manual copy-URL fallback
  payload = tamperedTgz;
  const tamperedRes = await installer.install({ id: 'pinned-ext', confirmed: true });
  assert.equal(tamperedRes.ok, false);
  assert.equal(tamperedRes.fallbackCopyUrl, null);
  assert.match(tamperedRes.message, /SHA-256/);
  assert.equal(specs.length, 0);

  // Authentic .tgz matches SHA-256 and installs cleanly
  payload = cleanTgz;
  const okRes = await installer.install({ id: 'pinned-ext', confirmed: true });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.state, 'installed_hot');
  assert.deepEqual(specs[0].options, { enabled: true, expected: { name: 'pinned-ext', version: '1.2.0' } });
});

test('pluginInstaller.toggle manages built-in and external plugins across soft and host toggle modes', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'campus-toggle-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const pluginState = createPluginState({ dir });
  const market = mockMarket();
  const marketData = await market.load();
  const bundles = [
    { name: 'dsh-ustc-notifai', version: '1.0.0-beta.1', enabled: true, removable: true }
  ];

  // 1. Soft toggle mode when host manager lacks setBundleEnabled/enableBundle/disableBundle
  const softInstaller = createPluginInstaller({
    dir,
    pluginMarket: market,
    pluginState,
    listConnectedPlugins: () => [{ id: 'dsh-ustc-notifai', name: 'NotifAI 全校公开通知' }],
    manager: {
      listBundles: async () => bundles,
      installBundle: async () => ({ application: 'applied' }),
      removeBundle: async (id) => {
        const idx = bundles.findIndex(b => b.name === id);
        if (idx !== -1) bundles.splice(idx, 1);
        return { application: 'applied' };
      }
    }
  });

  const bOff = await softInstaller.toggle({ kind: 'builtin', id: 'transit', enabled: false });
  assert.equal(bOff.ok, true);
  assert.equal(bOff.mode, 'builtin');
  assert.deepEqual(bOff.pluginState.disabledBuiltins, ['transit']);

  const eSoftOff = await softInstaller.toggle({ kind: 'external', id: 'dsh-ustc-notifai', enabled: false });
  assert.equal(eSoftOff.ok, true);
  assert.equal(eSoftOff.mode, 'soft');
  assert.equal(eSoftOff.restartRequired, false);
  assert.deepEqual(eSoftOff.pluginState.disabledExternals, ['dsh-ustc-notifai']);

  const enrichedSoft = await softInstaller.enrichMarket(marketData);
  assert.equal(enrichedSoft.toggleMode, 'soft');
  assert.equal(enrichedSoft.installed[0].enabled, false);
  assert.equal(enrichedSoft.installed[0].toggleMode, 'soft');

  // Removing a disabled external plugin clears disabledExternals
  const rmRes = await softInstaller.remove({ id: 'dsh-ustc-notifai', confirmed: true });
  assert.equal(rmRes.ok, true);
  assert.deepEqual(pluginState.snapshot().disabledExternals, []);

  // 2. Host toggle mode when manager exposes setBundleEnabled
  const hostCalls = [];
  const hostInstaller = createPluginInstaller({
    dir,
    pluginMarket: market,
    pluginState,
    manager: {
      listBundles: async () => [{ name: 'dsh-ustc-notifai', version: '1.0.0-beta.1', enabled: true, removable: true }],
      installBundle: async () => ({ application: 'applied' }),
      removeBundle: async () => ({ application: 'applied' }),
      setBundleEnabled: async (id, enabled) => {
        hostCalls.push({ id, enabled });
        return { application: enabled ? 'applied' : 'restart-required' };
      }
    }
  });

  const eHostOff = await hostInstaller.toggle({ kind: 'external', id: 'dsh-ustc-notifai', enabled: false });
  assert.equal(eHostOff.ok, true);
  assert.equal(eHostOff.mode, 'host');
  assert.equal(eHostOff.restartRequired, true);
  assert.deepEqual(hostCalls, [{ id: 'dsh-ustc-notifai', enabled: false }]);
});
