import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { BUILTIN_PLUGINS, createPluginMarket } from '../src/plugin-market.mjs';

test('plugin market loads registry, deduplicates GitHub topic discovery, and falls back to disk cache when offline', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'campus-market-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  let mode = 'tagged';
  let currentNow = 1_767_000_000_000;
  const fetchMock = async (url) => {
    if (mode === 'offline') throw new Error('ENETUNREACH');
    if (url.endsWith('/registry.json')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          version: 1,
          verified: [{
            id: 'dsh-ustc-notifai',
            name: 'NotifAI 公开通知',
            summary: '全校公开通知',
            repo: 'TwinJades/dsh-ustc-notifai',
            tier: 'verified'
          }],
          community: [{
            id: 'dorm-helper',
            name: '宿舍助手',
            summary: '社区插件',
            repo: 'someone/dorm-helper',
            tier: 'community'
          }]
        })
      };
    }
    if (url.endsWith('/tagged.json')) {
      if (mode === 'search') return { ok: false, status: 404 };
      return {
        ok: true,
        status: 200,
        json: async () => ({
          version: 1,
          generated: new Date(currentNow - 60_000).toISOString(),
          plugins: [
            { repo: 'TwinJades/dsh-ustc-notifai', name: 'NotifAI', summary: 'duplicate should drop' },
            { repo: 'TwinJades/dsh-ustc-campus', name: 'Main repo', summary: 'main repo should drop' },
            { repo: 'ustc/topic-plugin', name: 'Topic Plugin', summary: 'From tagged.json', stars: 9 }
          ]
        })
      };
    }
    if (url.includes('api.github.com/search/repositories')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          items: [
            {
              name: 'search-plugin',
              full_name: 'ustc/search-plugin',
              html_url: 'https://github.com/ustc/search-plugin',
              description: 'Discovered via GitHub Search',
              stargazers_count: 5,
              owner: { login: 'ustc' }
            }
          ]
        })
      };
    }
    return { ok: false, status: 404 };
  };

  const market = createPluginMarket({
    dir,
    fetch: fetchMock,
    now: () => currentNow,
    listConnectedPlugins: () => [{ id: 'dsh-ustc-notifai', name: 'NotifAI', status: 'active' }]
  });

  const first = await market.load();
  assert.equal(first.stale, false);
  assert.equal(first.builtin.length, BUILTIN_PLUGINS.length);
  assert.equal(first.builtin.length, 9);
  assert.equal(first.builtin.some(item => item.id === 'campus-guides'), false);
  assert.ok(first.builtin.some(item => item.id === 'materials'));
  assert.ok(first.builtin.some(item => item.id === 'reviews'));
  assert.equal(first.connected.length, 1);
  assert.equal(first.verified.length, 1);
  assert.equal(first.community.length, 1);
  assert.deepEqual(first.discovered.map(d => d.repo), ['ustc/topic-plugin']);

  // Fallback to GitHub search when tagged.json fails
  mode = 'search';
  const searched = await market.load({ force: true });
  assert.deepEqual(searched.discovered.map(d => d.repo), ['ustc/search-plugin']);
  assert.equal(searched.discovered[0].stars, 5);

  // Offline fallback returns persisted snapshot without throwing
  mode = 'offline';
  currentNow += 20 * 60_000;
  const offline = await market.load({ force: true });
  assert.equal(offline.stale, true);
  assert.ok(offline.warning);
  assert.equal(offline.verified.length, 1);
});

test('plugin market deduplicates across tiers by both id and repo, even after repo transfer', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'campus-market-dedupe-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const fetchMock = async (url) => {
    if (url.endsWith('/registry.json')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          version: 1,
          verified: [{ id: 'dsh-ustc-notifai', name: 'NotifAI 官方版', repo: 'TwinJades/dsh-ustc-notifai', tier: 'verified' }],
          community: [
            { id: 'dsh-ustc-notifai', name: 'Duplicate ID in community', repo: 'someone/notifai-mirror', tier: 'community' },
            { id: 'custom-dorm', name: '宿舍助手', repo: 'someone/dorm-helper', tier: 'community' }
          ]
        })
      };
    }
    if (url.endsWith('/tagged.json')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          version: 1,
          generated: new Date(1_767_000_000_000).toISOString(),
          plugins: [
            { id: 'dsh-ustc-notifai', repo: 'Enthusjast/dsh-ustc-notifai', name: 'Transferred NotifAI' },
            { id: 'dorm-alias', repo: 'someone/dorm-helper', name: 'Same repo different id' },
            { id: 'fresh-plugin', repo: 'ustc/fresh-plugin', name: 'Fresh Plugin' },
            { id: 'fresh-plugin', repo: 'ustc/fresh-plugin-fork', name: 'Duplicate tagged id' }
          ]
        })
      };
    }
    return { ok: false, status: 404 };
  };

  const market = createPluginMarket({ dir, fetch: fetchMock, now: () => 1_767_000_000_000 });
  const result = await market.load({ force: true });
  assert.deepEqual(result.verified.map(p => p.id), ['dsh-ustc-notifai']);
  assert.deepEqual(result.community.map(p => p.id), ['custom-dorm']);
  assert.deepEqual(result.discovered.map(p => p.id), ['fresh-plugin']);
});

test('plugin market normalizes tgzUrl/sha256 pinning and excludes blocked plugins across all lists', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'campus-market-blocked-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const validSha = 'a'.repeat(64);
  const fetchMock = async (url) => {
    if (url.endsWith('/registry.json')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          version: 1,
          verified: [{
            id: 'dsh-ustc-notifai',
            name: 'NotifAI',
            repo: 'Enthusjast/dsh-ustc-notifai',
            version: '1.0.0-beta.1',
            tgzUrl: 'https://github.com/Enthusjast/dsh-ustc-notifai/releases/download/v1.0.0-beta.1/dsh-ustc-notifai-1.0.0-beta.1.tgz',
            sha256: validSha.toUpperCase(),
            tier: 'verified'
          }],
          community: [{ id: 'bad-ext', name: 'Bad Ext', repo: 'evil/bad-ext', tier: 'community' }],
          blocked: [{ id: 'bad-ext', reason: 'Post-review credential theft' }]
        })
      };
    }
    if (url.endsWith('/tagged.json')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          version: 1,
          generated: new Date(1_767_000_000_000).toISOString(),
          plugins: [{ id: 'bad-ext', repo: 'evil/bad-ext-mirror', name: 'Bad Mirror' }]
        })
      };
    }
    return { ok: false, status: 404 };
  };

  const market = createPluginMarket({ dir, fetch: fetchMock, now: () => 1_767_000_000_000 });
  const result = await market.load({ force: true });
  assert.equal(result.verified[0].sha256, validSha);
  assert.equal(result.verified[0].version, '1.0.0-beta.1');
  assert.deepEqual(result.community, []);
  assert.deepEqual(result.discovered, []);
  assert.deepEqual(result.blocked, [{ id: 'bad-ext', reason: 'Post-review credential theft', blockedAt: undefined }]);
});
