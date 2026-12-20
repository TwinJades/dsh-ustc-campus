import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  BUILTIN_PLUGIN_IDS,
  BUILTIN_PLUGINS,
  builtinQuickLinksFor,
  isBuiltinPluginId,
  ownerPluginOfHostOp,
  ownerPluginOfMcpOp,
  ownerPluginOfNativeTool,
  ownerPluginOfSkill
} from '../src/builtin-plugins.mjs';
import { createPluginState } from '../src/plugin-state.mjs';
import { createExtensionHost } from '../src/ext-host.mjs';
import { createAccountData } from '../src/account-data.mjs';
import { createHostHandlers } from '../src/mcp-host.mjs';
import { registerCampusSkills } from '../src/skills.mjs';
import { CampusInputError } from '../src/faults.mjs';

test('BUILTIN_PLUGINS declares all 10 plugins and partitions quick-link ownership', () => {
  assert.equal(BUILTIN_PLUGINS.length, 10);
  assert.ok(isBuiltinPluginId('campus-guides'));
  assert.deepEqual(BUILTIN_PLUGIN_IDS, [
    'agenda',
    'feed',
    'academics',
    'blackboard',
    'youth',
    'library',
    'transit',
    'materials',
    'reviews',
    'campus-guides'
  ]);

  const allLinks = builtinQuickLinksFor([]);
  assert.equal(allLinks.length, 10);
  assert.deepEqual(allLinks.filter(l => l.pluginId === 'academics').map(l => l.id), ['jw']);
  assert.deepEqual(allLinks.filter(l => l.pluginId === 'blackboard').map(l => l.id), ['bb']);
  assert.deepEqual(allLinks.filter(l => l.pluginId === 'youth').map(l => l.id), ['youth']);
  assert.deepEqual(allLinks.filter(l => l.pluginId === 'library').map(l => l.id), ['west-lib', 'hs-lib']);
  assert.deepEqual(allLinks.filter(l => l.pluginId === 'materials').map(l => l.id), ['materials']);
  assert.deepEqual(allLinks.filter(l => l.pluginId === 'reviews').map(l => l.id), ['icourse']);
  assert.deepEqual(allLinks.filter(l => l.pluginId === 'campus-guides').map(l => l.id), ['wdkd', 'xg', 'teach']);

  const withoutMaterials = builtinQuickLinksFor(new Set(['materials']));
  assert.equal(withoutMaterials.length, 9);
  assert.equal(withoutMaterials.some(l => l.id === 'materials'), false);
  assert.ok(withoutMaterials.some(l => l.id === 'icourse'));
  const withoutReviews = builtinQuickLinksFor(new Set(['reviews']));
  assert.equal(withoutReviews.length, 9);
  assert.equal(withoutReviews.some(l => l.id === 'icourse'), false);
  assert.ok(withoutReviews.some(l => l.id === 'materials'));

  const withoutGuides = builtinQuickLinksFor(new Set(['campus-guides']));
  assert.equal(withoutGuides.length, 7);
  assert.ok(!withoutGuides.some(l => l.pluginId === 'campus-guides'));

  assert.equal(ownerPluginOfHostOp('campus-shuttle'), 'transit');
  assert.equal(ownerPluginOfHostOp('school-status'), null);
  assert.equal(ownerPluginOfMcpOp('hs-library-availability'), 'library');
  assert.equal(ownerPluginOfMcpOp('course_reviews'), 'reviews');
  assert.equal(ownerPluginOfNativeTool('campus_submit_youth_work'), 'youth');
  assert.equal(ownerPluginOfSkill('ustc-guidelines'), 'campus-guides');
  assert.equal(ownerPluginOfSkill('ustc-sites'), 'campus-guides');
  assert.equal(ownerPluginOfSkill('ustc-campus-help'), null);
});

test('createPluginState persists toggles atomically, validates ids, and clears on uninstall', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'campus-plugin-state-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const events = [];
  const state = createPluginState({ dir });
  const unsub = state.onChange(snap => events.push(snap));

  assert.deepEqual(state.snapshot(), { disabledBuiltins: [], disabledExternals: [] });
  assert.throws(() => state.setBuiltinEnabled('unknown-id', false), CampusInputError);
  assert.throws(() => state.setExternalEnabled('dsh-ustc-campus', false), CampusInputError);
  assert.throws(() => state.setExternalEnabled('plugins', false), CampusInputError);

  state.setBuiltinEnabled('transit', false);
  state.setExternalEnabled('dsh-ustc-notifai', false);
  assert.equal(state.isBuiltinEnabled('transit'), false);
  assert.equal(state.isExternalEnabled('dsh-ustc-notifai'), false);
  assert.equal(events.length, 2);

  // Reload from disk verifies atomic persistence
  const reloaded = createPluginState({ dir });
  assert.deepEqual(reloaded.snapshot(), {
    disabledBuiltins: ['transit'],
    disabledExternals: ['dsh-ustc-notifai']
  });

  reloaded.clearExternal('dsh-ustc-notifai');
  assert.deepEqual(reloaded.snapshot(), {
    disabledBuiltins: ['transit'],
    disabledExternals: []
  });

  unsub();
});

test('legacy materials-reviews state expands to materials and reviews, preserves other flags, and rewrites disk', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'campus-plugin-migrate-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'plugin-state.json');
  writeFileSync(file, JSON.stringify({
    version: 1,
    disabledBuiltins: ['materials-reviews', 'materials', 'transit', 'materials-reviews', 'unknown-id'],
    disabledExternals: ['dsh-ustc-notifai', 'not a valid id']
  }));

  const state = createPluginState({ dir });
  assert.deepEqual(state.snapshot(), {
    disabledBuiltins: ['materials', 'reviews', 'transit'],
    disabledExternals: ['dsh-ustc-notifai']
  });
  assert.equal(state.isBuiltinEnabled('materials'), false);
  assert.equal(state.isBuiltinEnabled('reviews'), false);
  assert.equal(state.isBuiltinEnabled('feed'), true);

  const migrated = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual(migrated, {
    version: 1,
    disabledBuiltins: ['materials', 'reviews', 'transit'],
    disabledExternals: ['dsh-ustc-notifai']
  });
  assert.deepEqual(readdirSync(dir), ['plugin-state.json']);

  const reloaded = createPluginState({ dir });
  assert.deepEqual(reloaded.snapshot(), state.snapshot());
});

test('state without the legacy pair is not rewritten and leaves both split modules enabled', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'campus-plugin-nolegacy-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'plugin-state.json');
  const original = JSON.stringify({
    version: 1,
    disabledBuiltins: ['transit'],
    disabledExternals: ['dsh-ustc-notifai']
  });
  writeFileSync(file, original);

  const state = createPluginState({ dir });
  assert.deepEqual(state.snapshot(), {
    disabledBuiltins: ['transit'],
    disabledExternals: ['dsh-ustc-notifai']
  });
  assert.equal(state.isBuiltinEnabled('materials'), true);
  assert.equal(state.isBuiltinEnabled('reviews'), true);
  assert.equal(readFileSync(file, 'utf8'), original);
  assert.deepEqual(readdirSync(dir), ['plugin-state.json']);
});

test('legacy migration write failure keeps the original, reports, stays disabled in memory, and retries', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'campus-plugin-migrate-fail-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'plugin-state.json');
  const original = JSON.stringify({
    version: 1,
    disabledBuiltins: ['materials-reviews', 'transit'],
    disabledExternals: ['dsh-ustc-notifai']
  });
  writeFileSync(file, original);

  const errors = [];
  t.mock.method(console, 'error', (...args) => { errors.push(args.join(' ')); });

  const failedWrite = createPluginState({
    dir,
    fsOps: { writeFileSync() { throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); } }
  });
  assert.deepEqual(failedWrite.snapshot(), {
    disabledBuiltins: ['materials', 'reviews', 'transit'],
    disabledExternals: ['dsh-ustc-notifai']
  });
  assert.equal(failedWrite.isBuiltinEnabled('materials'), false);
  assert.equal(failedWrite.isBuiltinEnabled('reviews'), false);
  assert.equal(readFileSync(file, 'utf8'), original);
  assert.ok(errors.some(line => line.includes('迁移写盘失败')));

  const failedRename = createPluginState({
    dir,
    fsOps: { renameSync() { throw Object.assign(new Error('rename denied'), { code: 'EPERM' }); } }
  });
  assert.deepEqual(failedRename.snapshot(), failedWrite.snapshot());
  assert.equal(readFileSync(file, 'utf8'), original);
  assert.deepEqual(readdirSync(dir), ['plugin-state.json'], 'failed migration must not leave temp files');
  assert.equal(errors.filter(line => line.includes('迁移写盘失败')).length, 2);

  const retried = createPluginState({ dir });
  assert.deepEqual(retried.snapshot(), failedWrite.snapshot());
  const migrated = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual(migrated, {
    version: 1,
    disabledBuiltins: ['materials', 'reviews', 'transit'],
    disabledExternals: ['dsh-ustc-notifai']
  });
  assert.deepEqual(readdirSync(dir), ['plugin-state.json']);
});

test('createExtensionHost hides agendaSources and feedSources belonging to disabled external plugins', () => {
  const disabledExternals = new Set();
  const host = createExtensionHost({
    campus: {
      recommender: { rank: x => x, filterVisible: x => x, version: () => 1, recordSearch() {} },
      recommendationContext: () => ({}),
      recordFeedFeedback: () => ({}),
      mutateItem: () => ({}),
      findItems: () => ({ items: [] }),
      localRevision: () => 1,
      onAgendaChange: () => () => {}
    },
    profile: { readFeedProfile: () => ({}), reconcileIdentity: () => ({}) },
    personal: { courseTitles: () => [] },
    school: { status: () => ({ state: 'signed_out' }), sessionVersion: () => 1 },
    account: { currentEpoch: () => 1, read: fn => fn() },
    isExternalEnabled: id => !disabledExternals.has(id)
  });

  const reg = host.registerPlugin(
    { id: 'dsh-ustc-notifai', name: 'NotifAI', api: '1' },
    (api) => {
      api.agendaSources.register({ id: 'notifai-deadlines', label: 'NotifAI 截止', load: async () => ({ entries: [] }) });
      api.feedSources.register({ id: 'notifai-feed', label: 'NotifAI 资讯', load: async () => [] });
    }
  );
  assert.equal(reg.ok, true);
  assert.equal(host.agendaSources.list().length, 1);
  assert.equal(host.feedSources.list().length, 1);

  disabledExternals.add('dsh-ustc-notifai');
  assert.equal(host.agendaSources.list().length, 0);
  assert.equal(host.feedSources.list().length, 0);

  disabledExternals.delete('dsh-ustc-notifai');
  assert.equal(host.agendaSources.list().length, 1);
  assert.equal(host.feedSources.list().length, 1);
  host.close();
});

test('createAccountData skips disabled sources without recording faults', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'campus-account-disabled-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const date = '2026-12-04';
  let bbCalled = 0;
  let youthCalled = 0;
  let examsCalled = 0;
  let timetableCalled = 0;
  const disabled = new Set(['academics', 'blackboard', 'youth', 'library']);

  const school = {
    status: () => ({ state: 'connected' }),
    ownsCachedData: () => true,
    isLive: () => true,
    credentialStatus: async () => ({ enabled: false }),
    semesterAgenda: () => {
      timetableCalled++;
      return { state: 'ok', complete: true, mappedDates: [date], entries: [{ date, title: '高等数学' }] };
    },
    sliceAgenda: (snapshot, { from, through }) => ({
      ...snapshot,
      entries: (snapshot.entries ?? []).filter(r => r.date >= from && r.date <= through)
    })
  };
  const personal = createAccountData({
    dir,
    school,
    youth: { read: async () => { youthCalled++; return { state: 'empty', complete: true, entries: [] }; } },
    bb: { agenda: async () => { bbCalled++; return { state: 'ok', complete: true, term: '2026FA', items: [] }; } },
    libraryBooking: { agenda: async () => ({ state: 'empty', complete: true, entries: [] }) },
    hsLibrary: { agenda: async () => ({ state: 'empty', complete: true, entries: [] }) },
    isPluginEnabled: id => !disabled.has(id),
    createExams: cache => ({
      snapshot: options => {
        examsCalled++;
        return cache.refresh('exams', async () => ({ state: 'empty', complete: true, entries: [] }), options);
      }
    })
  });
  t.after(() => personal.close());

  const res = await personal.agenda({ from: date, through: date, refresh: true });
  assert.equal(timetableCalled, 0);
  assert.equal(examsCalled, 0);
  assert.equal(youthCalled, 0);
  assert.equal(bbCalled, 0);
  assert.equal(res.school.state, 'disabled');
  assert.equal(res.school.complete, true);
  assert.equal(res.exams.state, 'disabled');
  assert.equal(res.youth.state, 'disabled');
  assert.equal(res.assignments.state, 'disabled');
  assert.equal(res.reservations.count, 0);
  assert.equal(res.freshness.school.disabled, true);
  assert.equal(res.freshness.assignments.disabled, true);
  assert.equal(res.fault, undefined);
});

test('mcp-host, native tools, and skills gate disabled built-in plugins cleanly', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'campus-tools-gate-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const disabled = new Set(['transit', 'campus-guides', 'youth']);
  const listeners = new Set();
  const ustcCampus = {
    saveEvent: () => ({ status: 'saved' }),
    isPluginEnabled: id => !disabled.has(id),
    pluginState: () => ({ disabledBuiltins: [...disabled], disabledExternals: [] }),
    onPluginStateChange: fn => { listeners.add(fn); return () => listeners.delete(fn); }
  };

  // MCP host handlers
  const handlers = createHostHandlers({
    ustcCampus,
    ustcTransit: { read: () => ({ state: 'ok' }) },
    ustcGrades: { terms: () => ({ terms: [] }), read: () => ({ grades: [] }) }
  });
  assert.deepEqual(handlers['plugin-state'](), {
    disabledBuiltins: ['transit', 'campus-guides', 'youth'],
    disabledExternals: []
  });
  assert.throws(() => handlers['campus-shuttle']({}), /校园班车时刻.*关闭/);
  assert.deepEqual(handlers['grade-terms']({}), { terms: [] });

  // Live skills registration / disposer via registerCampusSkills
  const registeredSkills = new Map();
  registerCampusSkills({
    skills: {
      register: s => {
        registeredSkills.set(s.name, s);
        return () => registeredSkills.delete(s.name);
      }
    }
  }, ustcCampus);
  assert.equal(registeredSkills.has('ustc-guidelines'), false);
  assert.equal(registeredSkills.has('ustc-sites'), false);
  assert.equal(registeredSkills.has('ustc-campus-help'), true);
  assert.equal(registeredSkills.has('ustc-campus-diagnosis'), true);

  disabled.delete('campus-guides');
  for (const fn of listeners) fn({ disabledBuiltins: [...disabled], disabledExternals: [] });
  assert.equal(registeredSkills.has('ustc-guidelines'), true);
  assert.equal(registeredSkills.has('ustc-sites'), true);
  assert.match(registeredSkills.get('ustc-sites').content, /评课社区 https:\/\/icourse\.club\//);
  assert.match(registeredSkills.get('ustc-sites').content, /也西书架 https:\/\/twinjades\.github\.io\/USTC_Study_Materials_Navigation\//);

  disabled.add('reviews');
  for (const fn of listeners) fn({ disabledBuiltins: [...disabled], disabledExternals: [] });
  assert.equal(registeredSkills.has('ustc-guidelines'), true);
  assert.equal(registeredSkills.has('ustc-sites'), true);
  assert.equal(registeredSkills.get('ustc-sites').content.includes('评课社区'), false);
  assert.match(registeredSkills.get('ustc-sites').content, /也西书架 https:\/\/twinjades\.github\.io\/USTC_Study_Materials_Navigation\//);

  disabled.add('materials');
  for (const fn of listeners) fn({ disabledBuiltins: [...disabled], disabledExternals: [] });
  assert.equal(registeredSkills.has('ustc-sites'), true);
  assert.equal(registeredSkills.get('ustc-sites').content.includes('评课社区'), false);
  assert.equal(registeredSkills.get('ustc-sites').content.includes('也西书架'), false);
  assert.match(registeredSkills.get('ustc-sites').content, /我的科大 https:\/\/wdkd\.feixu\.site\//);

  disabled.delete('reviews');
  disabled.delete('materials');
  for (const fn of listeners) fn({ disabledBuiltins: [...disabled], disabledExternals: [] });
  assert.match(registeredSkills.get('ustc-sites').content, /评课社区/);
  assert.match(registeredSkills.get('ustc-sites').content, /也西书架/);

  disabled.add('campus-guides');
  for (const fn of listeners) fn({ disabledBuiltins: [...disabled], disabledExternals: [] });
  assert.equal(registeredSkills.has('ustc-guidelines'), false);
  assert.equal(registeredSkills.has('ustc-sites'), false);

  // Native tools in child process with stubbed @deepseek-ai/dsh-tools
  const toolsUrl = new URL('../src/tools.mjs', import.meta.url).href;
  const stub = name => `data:text/javascript,${encodeURIComponent(name === 'dsh-tools' ? 'export const defineTool = tool => tool;' : 'export const inject = []; export function apply() {}')}`;
  const hook = join(dir, 'hooks.mjs');
  const child = join(dir, 'child.mjs');
  const outPath = join(dir, 'out.json');
  writeFileSync(hook, `export async function resolve(specifier, context, next) {
    if (specifier === '@deepseek-ai/dsh-tools') return { url: ${JSON.stringify(stub('dsh-tools'))}, shortCircuit: true };
    if (specifier.startsWith('@deepseek-ai/')) return { url: ${JSON.stringify(stub('other'))}, shortCircuit: true };
    return next(specifier, context);
  }`);
  writeFileSync(child, `
    import { register } from 'node:module';
    import { writeFileSync } from 'node:fs';
    import { pathToFileURL } from 'node:url';
    register(pathToFileURL(${JSON.stringify(hook)}));
    const { apply } = await import(${JSON.stringify(toolsUrl)});
    const registered = new Map();
    const childSkills = new Map();
    const disabled = new Set(['campus-guides', 'youth']);
    const scope = {
      tools: { register: t => registered.set(t.name, t) },
      skills: { register: s => { childSkills.set(s.name, s); return () => childSkills.delete(s.name); } }
    };
    apply({
      ustcCampus: {
        saveEvent: () => ({ status: 'saved' }),
        isPluginEnabled: id => !disabled.has(id),
        onPluginStateChange: () => () => {}
      },
      tools: scope.tools,
      inject: (deps, fn) => {
        if (deps.includes('skills') || deps.includes('userQuestions')) fn(scope);
      }
    });
    const youthReply = JSON.parse(await registered.get('campus_submit_youth_action').execute(
      { planId: 'plan-1' },
      { agent: { session: { header: { origin: 'main' } } } }
    ));
    writeFileSync(${JSON.stringify(outPath)}, JSON.stringify({
      youthReply,
      hasGuidelines: childSkills.has('ustc-guidelines'),
      hasHelp: childSkills.has('ustc-campus-help')
    }));
  `);
  execFileSync(process.execPath, [child], { stdio: 'inherit' });
  const out = JSON.parse(readFileSync(outPath, 'utf8'));
  assert.equal(out.youthReply.state, 'disabled');
  assert.match(out.youthReply.message, /青春科大第二课堂.*关闭/);
  assert.equal(out.hasGuidelines, false);
  assert.equal(out.hasHelp, true);
});
