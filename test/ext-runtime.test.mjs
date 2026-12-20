import test from 'node:test';
import assert from 'node:assert/strict';

import { apiSatisfies, CAMPUS_API_VERSION, createExtensionRuntime } from '../src/ext-runtime.mjs';
import { extensionResultLink, parseLocalResultLink } from '../src/result-links.mjs';

test('apiSatisfies enforces major compatibility and minimum minor version', () => {
  assert.equal(CAMPUS_API_VERSION, '1.1');
  assert.equal(apiSatisfies('^1', '1.1'), true);
  assert.equal(apiSatisfies('^1.0', '1.1'), true);
  assert.equal(apiSatisfies('1.0', '1.1'), true);
  assert.equal(apiSatisfies('^1.1', '1.1'), true);
  assert.equal(apiSatisfies('^1.1', '1.0'), false);
  assert.equal(apiSatisfies('^1.2', '1.1'), false);
  assert.equal(apiSatisfies('^2', '1.1'), false);
  assert.equal(apiSatisfies('invalid', '1.1'), false);
});

test('createExtensionRuntime rejects reserved ids, incompatible APIs, rolls back failed setups LIFO, and isolates disposer errors', () => {
  const runtime = createExtensionRuntime();

  const reserved = runtime.registerPlugin({ id: 'agenda', name: '冲突插件', api: '^1' }, () => {});
  assert.equal(reserved.ok, false);
  assert.match(reserved.error, /保留/);

  const badApi = runtime.registerPlugin({ id: 'future-plugin', name: '高版本插件', api: '^2' }, () => {});
  assert.equal(badApi.ok, false);
  assert.match(badApi.error, /不兼容/);
  assert.equal(runtime.listPlugins().find(p => p.id === 'future-plugin')?.status, 'failed');

  const rollbackLog = [];
  const broken = runtime.registerPlugin({ id: 'broken-plugin', name: '损坏插件', api: '^1' }, (ctx) => {
    ctx.onDispose(() => rollbackLog.push('first'));
    ctx.contribute('tab', 't1', () => rollbackLog.push('second'));
    throw new Error('boom during init');
  });
  assert.equal(broken.ok, false);
  assert.deepEqual(rollbackLog, ['second', 'first']);
  assert.equal(runtime.listPlugins().find(p => p.id === 'broken-plugin')?.status, 'failed');

  const disposeLog = [];
  const good = runtime.registerPlugin({
    id: 'good-plugin',
    name: '正常插件',
    version: '1.0.0',
    api: '^1',
    repository: 'https://github.com/example/good'
  }, (ctx) => {
    ctx.onDispose(() => disposeLog.push('d1'));
    ctx.onDispose(() => { throw new Error('ignore disposer error'); });
    ctx.contribute('tab', 'good-tab', () => disposeLog.push('d3'));
  });
  assert.equal(good.ok, true);
  assert.equal(runtime.listPlugins().find(p => p.id === 'good-plugin')?.status, 'active');

  const dup = runtime.registerPlugin({ id: 'good-plugin', name: '重复插件', api: '^1' }, () => {});
  assert.equal(dup.ok, false);

  good.dispose();
  assert.deepEqual(disposeLog, ['d3', 'd1']);
  assert.equal(runtime.listPlugins().find(p => p.id === 'good-plugin'), undefined);
});

test('extensionResultLink and parseLocalResultLink support namespaced extension deep links', () => {
  const link = extensionResultLink('dsh-ustc-notifai', 'notice/abc123?tab=detail', '打开通知');
  assert.equal(link.url, 'https://ustc-campus.invalid/ext/dsh-ustc-notifai/notice/abc123?tab=detail');
  assert.deepEqual(parseLocalResultLink(link.url), {
    extPluginId: 'dsh-ustc-notifai',
    extPath: 'notice/abc123',
    extQuery: { tab: 'detail' }
  });
  assert.equal(parseLocalResultLink('https://ustc-campus.invalid/ext/INVALID_ID'), null);
});
