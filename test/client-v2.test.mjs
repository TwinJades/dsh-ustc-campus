import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { build } from 'esbuild';

import { material } from '../src/material.mjs';
import {
  formatWeekRange,
  INTERESTS_STORAGE_KEY,
  isWeekendIso,
  mondayOf,
  readStoredInterests,
  safeExternalUrl,
  shIsoDate,
  writeStoredInterests
} from '../src/client/api.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

test('package.json declares dsh-client-ui-tool in dsh.client.inject', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  const inject = pkg?.dsh?.client?.inject ?? [];
  assert.ok(inject.includes('@deepseek-ai/dsh-client-ui-layout'));
  assert.ok(inject.includes('@deepseek-ai/dsh-client-ui-sidebar'));
  assert.ok(inject.includes('@deepseek-ai/dsh-client-ui-tool'));
});

test('src/client files contain zero hardcoded hex/rgb/hsl colors and material.mjs scopes colors to tokens', () => {
  const clientDir = join(ROOT, 'src', 'client');
  const files = readdirSync(clientDir).filter((f) => f.endsWith('.mjs') || f.endsWith('.jsx'));
  assert.ok(files.length >= 7);
  for (const file of files) {
    const src = readFileSync(join(clientDir, file), 'utf8');
    assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(src), false, `${file} must not hardcode hex colors`);
    assert.equal(/\brgba?\s*\(/.test(src), false, `${file} must not hardcode rgb/rgba colors`);
    assert.equal(/\bhsla?\s*\(/.test(src), false, `${file} must not hardcode hsl/hsla colors`);
  }

  const resetMarker = material.indexOf('Reset & Utilities');
  assert.ok(resetMarker > 0);
  const componentCss = material.slice(resetMarker);
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(componentCss), false, 'component CSS must use --md-sys-color-* tokens');
  assert.equal(/\brgba?\s*\(/.test(componentCss), false, 'component CSS must not hardcode rgb/rgba');
  assert.ok(material.includes('dialog.uc-dialog:modal'), 'dialog modal scroll containment must exist');
  assert.ok(material.includes('overscroll-behavior: contain'), 'overscroll-behavior: contain must exist');
  assert.ok(material.includes('@starting-style'), 'top-layer @starting-style animation must exist');
  assert.ok(material.includes('transition-behavior: allow-discrete'), 'allow-discrete must exist');
});

test('lib/client.js bundles cleanly with react external only and registers all expected slots', () => {
  const bundle = readFileSync(join(ROOT, 'lib', 'client.js'), 'utf8');
  assert.equal(bundle.includes('react/jsx-runtime'), false, 'must not depend on react/jsx-runtime');
  assert.equal(bundle.includes('react/jsx-dev-runtime'), false, 'must not depend on react/jsx-dev-runtime');

  const requiredModules = new Set();
  const mockReact = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    Fragment: Symbol('Fragment'),
    Component: class Component { constructor(p) { this.props = p; } },
    useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
    useEffect: () => {},
    useMemo: (fn) => fn(),
    useCallback: (fn) => fn,
    useRef: (init) => ({ current: init }),
    useId: () => ':r0:',
    useSyncExternalStore: (_sub, getSnapshot) => getSnapshot()
  };

  let loadedModule = null;
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(entry) {
          loadedModule = entry;
        }
      },
      addEventListener() {},
      removeEventListener() {}
    },
    document: {
      addEventListener() {},
      removeEventListener() {},
      head: null
    },
    URL,
    Element: class Element {},
    console
  };
  vm.runInNewContext(bundle, sandbox);
  assert.equal(loadedModule?.id, 'dsh-ustc-campus');

  const exports = loadedModule.factory((id) => {
    requiredModules.add(id);
    if (id === 'react') return mockReact;
    throw new Error(`Unexpected external require: ${id}`);
  });
  assert.deepEqual([...requiredModules], ['react']);
  assert.deepEqual(Array.from(exports.inject), ['slots', 'layout', 'sessions', 'uiWorkspace']);

  const registered = [];
  const effects = [];
  const ctx = {
    layout: { selectPanel() {} },
    effect(fn) {
      effects.push(fn);
    },
    slots: {
      inject(_slotName, factory) {
        factory();
      },
      register(meta, component) {
        registered.push({ meta, component });
      }
    }
  };
  exports.apply(ctx);

  const mainSlot = registered.find((r) => r.meta.name === 'main');
  assert.equal(mainSlot?.meta.key, 'ustc-campus');
  assert.equal(typeof mainSlot?.component, 'function');

  const sidebarSlot = registered.find((r) => r.meta.name === 'sidebar.panellist');
  assert.equal(sidebarSlot?.meta.id, 'ustc-campus');
  assert.equal(sidebarSlot?.meta.order, 25);
  assert.equal(sidebarSlot?.meta.label(), '校园');

  const toolViews = registered.filter((r) => r.meta.name === 'tool.call.toolview').map((r) => r.meta.key);
  const expectedTools = [
    'mcp__ustc_campus__calendar_edit',
    'mcp__ustc_campus__calendar_list',
    'campus_save_event',
    'mcp__ustc_campus__school_timetable',
    'mcp__ustc_campus__school_exams',
    'mcp__ustc_campus__campus_shuttle',
    'mcp__ustc_campus__campus_agenda',
    'mcp__ustc_campus__bb_submit_assignment',
    'mcp__ustc_campus__bb_request_submission',
    'campus_submit_bb_assignment',
    'campus_submit_library_booking',
    'campus_submit_hs_library',
    'mcp__ustc_campus__youth_request_enroll',
    'campus_submit_youth_work',
    'campus_submit_youth_action'
  ];
  assert.deepEqual(toolViews, expectedTools);
});

test('navigation does not activate from a drag or its canceled release; independent Enter and Space still activate', async () => {
  const { outputFiles: [out] } = await build({ entryPoints: [join(ROOT, 'src/client/WorkbenchNav.jsx')],
    write: false, bundle: true, format: 'cjs', external: ['react'] });
  const mod = { exports: {} };
  const buttons = Array.from({ length: 3 }, (_, i) => ({
    getBoundingClientRect: () => ({ y: i * 50, height: 40 }), setPointerCapture() {}
  }));
  const react = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useRef: init => ({ current: init }), useId: () => 'hint', useLayoutEffect() {},
    useState: init => [init, () => {}]
  };
  vm.runInNewContext(`(function(module, require) {${out.text}})`, { document: {},
    getComputedStyle: () => ({ flexDirection: 'column' }) })(mod, () => react);
  const order = ['agenda', 'feed', 'services'];
  const selections = [], moves = [];
  const vnode = mod.exports.WorkbenchNav({ order, active: 'agenda',
    items: Object.fromEntries(order.map(id => [id, { label: id, icon() {} }])),
    onSelect: id => selections.push(id), onReorder: order => moves.push([...order]) });
  const list = vnode.children[2];
  list.props.ref.current = { children: buttons };
  const handlers = list.children[0][1].props;
  const event = { pointerId: 1, isPrimary: true, button: 0, clientY: 70, currentTarget: buttons[1] };
  const click = (detail, pointerId) => handlers.onClick({ detail, nativeEvent: { pointerId } });
  const start = () => {
    handlers.onPointerDown(event);
    handlers.onPointerMove({ ...event, clientY: 132 });
  };

  start();
  click(0, -1); // Enter while the pointer is still dragging.
  handlers.onPointerUp(event);
  click(1, 1);
  assert.deepEqual(moves, [['agenda', 'services', 'feed']]);
  assert.deepEqual(selections, []);
  click(0, -1); // A fresh Enter after release is deliberate activation.

  start();
  handlers.onKeyDown({ key: 'Escape', preventDefault() {} });
  handlers.onPointerUp(event);
  click(1, 1);
  assert.deepEqual(moves, [['agenda', 'services', 'feed']]);
  assert.deepEqual(selections, ['feed']);
  click(0, -1); // Space after cancellation still activates.
  handlers.onPointerDown(event);
  handlers.onPointerUp(event);
  click(1, 1);
  assert.deepEqual(selections, ['feed', 'feed', 'feed']);
});

test('parseToolCallProps defensively handles preparing, start, MCP content arrays, and malformed JSON', async () => {
  const { outputFiles: [out] } = await build({
    entryPoints: [join(ROOT, 'src', 'client', 'ToolCards.jsx')],
    write: false,
    bundle: true,
    platform: 'browser',
    format: 'cjs',
    target: 'chrome130',
    external: ['react'],
    jsx: 'transform',
    jsxFactory: 'React.createElement',
    jsxFragment: 'React.Fragment'
  });

  const mod = { exports: {} };
  const mockReact = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    Fragment: Symbol('Fragment'),
    Component: class Component {}
  };
  vm.runInNewContext(
    `(function(module, exports, require){${out.text}})`,
    { URL, console }
  )(mod, mod.exports, () => mockReact);

  const { parseToolCallProps } = mod.exports;

  const prep = parseToolCallProps({
    callId: 'c1',
    toolName: 'mcp__ustc_campus__campus_shuttle',
    phase: 'preparing',
    block: { args: '{"fromCampus":"东区"}' }
  });
  assert.equal(prep.phase, 'preparing');
  assert.deepEqual({ ...prep.args }, { fromCampus: '东区' });
  assert.equal(prep.data, null);

  const mcpRes = parseToolCallProps({
    callId: 'c2',
    toolName: 'mcp__ustc_campus__school_timetable',
    phase: 'result',
    block: {
      content: [{ type: 'text', text: JSON.stringify({ state: 'ok', entries: [{ title: '数学分析', date: '2026-12-04' }] }) }]
    }
  });
  assert.equal(mcpRes.data?.state, 'ok');
  assert.equal(mcpRes.data?.entries?.length, 1);

  const badJson = parseToolCallProps({
    callId: 'c3',
    toolName: 'campus_submit_library_booking',
    phase: 'result',
    block: { result: '{broken json' }
  });
  assert.equal(badJson.data, null);
  assert.equal(badJson.rawText, '{broken json');
  assert.equal(badJson.isError, false);

  const errRes = parseToolCallProps({
    callId: 'c4',
    toolName: 'campus_submit_youth_action',
    phase: 'result',
    block: { isError: true, content: [{ type: 'text', text: '网络超时' }] }
  });
  assert.equal(errRes.isError, true);
  assert.equal(errRes.errorText, '网络超时');
});

test('date & url helpers format Asia/Shanghai dates and sanitize external URLs', () => {
  assert.equal(shIsoDate(Date.UTC(2026, 11, 4, 17, 30)), '2026-12-05'); // +8h crosses midnight
  assert.equal(mondayOf('2026-12-04'), Date.parse('2026-11-30T00:00:00Z'));
  assert.equal(isWeekendIso('2026-12-05'), true);
  assert.equal(isWeekendIso('2026-12-04'), false);
  assert.equal(formatWeekRange(Date.parse('2026-11-30T00:00:00Z')), '2026 年 11 月 30 日 – 12 月 6 日');
  assert.equal(safeExternalUrl('https://jw.ustc.edu.cn/for-std/course-table'), 'https://jw.ustc.edu.cn/for-std/course-table');
  assert.equal(safeExternalUrl('javascript:alert(1)'), null);
  assert.equal(safeExternalUrl('https://user:pass@example.com/'), null);

  const mem = new Map();
  const prevStorage = globalThis.localStorage;
  globalThis.localStorage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => { mem.set(k, String(v)); }
  };
  try {
    mem.set(INTERESTS_STORAGE_KEY, 'Linux，人工智能、物理');
    assert.deepEqual(readStoredInterests(), ['Linux', '人工智能', '物理']);
    writeStoredInterests(['大模型', ' 量子 ']);
    assert.equal(mem.get(INTERESTS_STORAGE_KEY), JSON.stringify(['大模型', '量子']));
    assert.deepEqual(readStoredInterests(), ['大模型', '量子']);
  } finally {
    if (prevStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prevStorage;
  }
});

function createHookRunner() {
  let hooks = {};
  let cursor = 0;
  let effects = [];
  const react = {
    Fragment: 'Fragment',
    Component: class Component { constructor(p) { this.props = p; } },
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat() }),
    jsx: (type, props) => ({ type, props: props ?? {}, children: [].concat(props?.children ?? []) }),
    jsxs: (type, props) => ({ type, props: props ?? {}, children: [].concat(props?.children ?? []) }),
    useState: (init) => {
      const i = cursor++;
      if (!(i in hooks)) hooks[i] = { value: typeof init === 'function' ? init() : init };
      const cell = hooks[i];
      return [cell.value, (next) => { cell.value = typeof next === 'function' ? next(cell.value) : next; }];
    },
    useEffect: (fn) => { effects.push(fn); return () => {}; },
    useLayoutEffect: (fn) => { effects.push(fn); return () => {}; },
    useMemo: (fn) => fn(),
    useCallback: (fn) => fn,
    useRef: (init) => {
      const i = cursor++;
      if (!(i in hooks)) hooks[i] = { current: init };
      return hooks[i];
    },
    useId: () => 'id',
    useSyncExternalStore: (_sub, getSnapshot) => getSnapshot()
  };
  const find = (node, predicate, found = []) => {
    if (Array.isArray(node)) { node.forEach((c) => find(c, predicate, found)); return found; }
    if (!node || typeof node !== 'object') return found;
    if (predicate(node)) found.push(node);
    find(node.children, predicate, found);
    find(node.props?.footer, predicate, found);
    find(node.props?.action, predicate, found);
    find(node.props?.badge, predicate, found);
    return found;
  };
  const textOf = (node) => {
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (Array.isArray(node)) return node.map(textOf).join('');
    if (!node || typeof node !== 'object') return '';
    return [
      textOf(node.children),
      textOf(node.props?.footer),
      textOf(node.props?.action),
      textOf(node.props?.badge),
      typeof node.props?.content === 'string' ? node.props.content : ''
    ].join('');
  };
  return {
    react,
    mount: (Comp, props) => { hooks = {}; cursor = 0; effects = []; return Comp(props); },
    render: (Comp, props) => { cursor = 0; effects = []; return Comp(props); },
    flushEffects: async () => {
      const queue = effects.splice(0);
      for (const fn of queue) await fn();
    },
    find,
    textOf,
    settle: () => new Promise((resolve) => setTimeout(resolve, 0))
  };
}

async function bundleClientModule(entryRel, extraExport = '') {
  const full = join(ROOT, entryRel);
  const contents = extraExport ? `${readFileSync(full, 'utf8')}\n${extraExport}` : readFileSync(full, 'utf8');
  const { outputFiles: [out] } = await build({
    stdin: { contents, loader: 'jsx', resolveDir: dirname(full) },
    loader: { '.png': 'dataurl' },
    write: false,
    bundle: true,
    format: 'cjs',
    external: ['react'],
    jsx: 'automatic',
    logLevel: 'silent'
  });
  return out.text;
}

function runBundled(code, react, globals = {}) {
  const mod = { exports: {} };
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    AbortController,
    AbortSignal,
    URL,
    Element: class Element {},
    window: globals.window ?? {},
    document: globals.document ?? {},
    ...globals
  };
  vm.runInNewContext(`(function(module, exports, require) {${code}})`, sandbox)(
    mod,
    mod.exports,
    (id) => {
      if (id === 'react' || id === 'react/jsx-runtime') return react;
      throw new Error(`Unexpected require: ${id}`);
    }
  );
  return mod.exports;
}

test('material.mjs overrides MD3 primary tokens across all 8 palettes and removes dead classes', () => {
  for (const id of ['cobalt', 'paper', 'celadon', 'forest', 'matcha', 'clay', 'ink', 'slate']) {
    const start = material.indexOf(`[data-uc-palette="${id}"]`);
    assert.ok(start >= 0, `palette ${id} rule must exist`);
    const slice = material.slice(start, start + 1400);
    assert.ok(slice.includes('--md-sys-color-primary:'), `${id} must override --md-sys-color-primary`);
    assert.ok(slice.includes('--md-sys-color-primary-container:'), `${id} must override --md-sys-color-primary-container`);
    assert.ok(slice.includes('--md-sys-color-secondary-container:'), `${id} must override --md-sys-color-secondary-container`);
  }
  assert.ok(material.includes('.uc-snackbar-host[popover]'), 'snackbar popover top-layer styles must exist');
  assert.ok(material.includes('::-webkit-search-cancel-button'), 'native search cancel button must be hidden');
  assert.ok(material.includes('overflow-y: auto'), 'nav rail must allow vertical scroll');
  assert.ok(material.includes('data-stacked="true"'), 'stacked modal dialogs must suppress double backdrop');
  for (const dead of ['.uc-btn--danger-tonal', '.uc-icon-btn--filled', '.uc-surface-card--elevated', '.uc-divider']) {
    assert.equal(material.includes(dead), false, `dead CSS class ${dead} must be removed`);
  }
});

function expandTree(node, maxDepth = 4) {
  if (maxDepth <= 0 || node == null || typeof node !== 'object') return node;
  if (Array.isArray(node)) return node.map((child) => expandTree(child, maxDepth));
  if (typeof node.type === 'function' && !node.type.prototype?.render) {
    return expandTree(node.type(node.props ?? {}), maxDepth - 1);
  }
  return {
    ...node,
    children: expandTree(node.children, maxDepth),
    props: node.props ? {
      ...node.props,
      ...(node.props.action ? { action: expandTree(node.props.action, maxDepth) } : {}),
      ...(node.props.footer ? { footer: expandTree(node.props.footer, maxDepth) } : {}),
      ...(node.props.badge ? { badge: expandTree(node.props.badge, maxDepth) } : {})
    } : node.props
  };
}

test('PluginsView renders connected, verified, community, discovered, and builtin sections and handles search filtering', async () => {
  const runner = createHookRunner();
  const code = await bundleClientModule('src/client/PluginsView.jsx');
  const fetch = async (_url, init) => {
    const { op } = JSON.parse(init.body);
    assert.equal(op, 'plugin-market');
    return {
      ok: true,
      status: 200,
      json: async () => ({
        value: {
          canManage: false,
          builtin: [{ id: 'agenda', name: '日程与本地待办', summary: '周历与待办', category: '日程', tab: 'agenda', tier: 'builtin' }],
          connected: [],
          installed: [],
          verified: [{ id: 'dsh-ustc-notifai', name: 'NotifAI 公开通知', summary: '全校 137 个通知源', tier: 'verified', category: '资讯', repo: 'TwinJades/dsh-ustc-notifai', repoUrl: 'https://github.com/TwinJades/dsh-ustc-notifai', installUrl: 'https://github.com/TwinJades/dsh-ustc-notifai', tab: 'notifai' }],
          community: [{ id: 'demo-comm', name: '社区插件示例', summary: '社区自荐测试', tier: 'community', repoUrl: 'https://github.com/example/demo', installUrl: 'https://github.com/example/demo' }],
          discovered: [{ id: 'demo-disc', name: 'GitHub Topic 示例', summary: 'Topic 发现测试', tier: 'discover', stars: 12, repoUrl: 'https://github.com/example/disc', installUrl: 'https://github.com/example/disc' }],
          marketUrl: 'https://github.com/TwinJades/dsh-ustc-campus-plugins',
          topic: 'dsh-ustc-campus-plugin'
        }
      })
    };
  };
  const { PluginsView } = runBundled(code, runner.react, { fetch });
  let tree = runner.mount(PluginsView, { active: true, onSelectTab() {}, onShowSnackbar() {} });
  await runner.flushEffects();
  await runner.settle();
  tree = expandTree(runner.render(PluginsView, { active: true, onSelectTab() {}, onShowSnackbar() {} }));
  const text = runner.textOf(tree);
  assert.ok(text.includes('NotifAI 公开通知'));
  assert.ok(text.includes('作者已审核'));
  assert.ok(text.includes('社区自荐 · 未审核'));
  assert.ok(text.includes('GitHub 发现'));
  assert.ok(text.includes('内置模块'));
  assert.ok(text.includes('★ 12'));
  assert.ok(text.includes('复制安装地址'));
  assert.ok(text.includes('复制 AI 安装指令'));
});

test('PluginsView supports confirmed direct install and uninstall when canManage is true', async () => {
  const runner = createHookRunner();
  const code = await bundleClientModule('src/client/PluginsView.jsx');
  const ops = [];
  const snackbars = [];
  let installed = [
    { id: 'demo-comm', version: '0.1.0', enabled: true, removable: true, connected: false },
    { id: 'blocked-demo', version: '0.2.0', enabled: true, removable: true, connected: false, blockedReason: '安全下架测试' }
  ];
  let pendingRestart = false;

  const fetch = async (_url, init) => {
    const { op, data } = JSON.parse(init.body);
    ops.push({ op, data });
    if (op === 'plugin-market') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          value: {
            canManage: true,
            pendingRestart,
            builtin: [{ id: 'agenda', name: '日程', summary: '周历', category: '日程', tab: 'agenda', tier: 'builtin' }],
            connected: [],
            installed,
            verified: [{ id: 'dsh-ustc-notifai', name: 'NotifAI 公开通知', summary: '全校通知', tier: 'verified', category: '资讯', version: '1.0.0-beta.1', sha256: 'a'.repeat(64), repo: 'TwinJades/dsh-ustc-notifai', repoUrl: 'https://github.com/TwinJades/dsh-ustc-notifai', installUrl: 'https://github.com/TwinJades/dsh-ustc-notifai', tab: 'notifai' }],
            community: [{ id: 'demo-comm', name: '社区插件示例', summary: '已安装未启用', tier: 'community', repo: 'example/demo-comm', repoUrl: 'https://github.com/example/demo-comm', installUrl: 'https://github.com/example/demo-comm' }],
            discovered: [],
            blocked: [{ id: 'blocked-demo', reason: '安全下架测试' }],
            marketUrl: 'https://github.com/TwinJades/dsh-ustc-campus-plugins',
            topic: 'dsh-ustc-campus-plugin'
          }
        })
      };
    }
    if (op === 'plugin-install') {
      installed = [...installed, { id: data.id, version: '1.0.0-beta.1', enabled: true, removable: true, connected: false }];
      pendingRestart = true;
      return { ok: true, status: 200, json: async () => ({ value: { ok: true, state: 'restart_required', id: data.id, restartRequired: true, message: '已安装，请重启生效' } }) };
    }
    if (op === 'plugin-remove') {
      installed = installed.filter(i => i.id !== data.id);
      return { ok: true, status: 200, json: async () => ({ value: { ok: true, state: 'removed_hot', id: data.id, restartRequired: false, message: '已卸载插件' } }) };
    }
    return { ok: false, status: 400, json: async () => ({}) };
  };

  const props = { active: true, onSelectTab() {}, onShowSnackbar: s => snackbars.push(s) };
  const { PluginsView } = runBundled(code, runner.react, { fetch });
  runner.mount(PluginsView, props);
  await runner.flushEffects();
  await runner.settle();

  let rawTree = runner.render(PluginsView, props);
  let tree = expandTree(rawTree);
  const fullText = runner.textOf(tree);
  assert.ok(fullText.includes('安全警示：已安装插件「blocked-demo」已被插件市场下架'));
  assert.ok(fullText.includes('已安全下架 · 建议卸载'));
  // Already-installed plugin appears once (in installed section) and is deduplicated from community section in 'all' view
  assert.equal(runner.find(tree, n => n.type === 'h3' && runner.textOf(n) === '社区插件示例').length, 1);
  // Switching to 'market' filter keeps showing it in its tier section with uninstall action
  const marketFilterBtn = runner.find(tree, n => n.props?.onClick && runner.textOf(n) === '插件市场')[0];
  marketFilterBtn.props.onClick();
  let marketTree = expandTree(runner.render(PluginsView, props));
  assert.equal(runner.find(marketTree, n => n.type === 'h3' && runner.textOf(n) === '社区插件示例').length, 1);
  assert.ok(runner.find(marketTree, n => n.props?.onClick && runner.textOf(n) === '卸载').length >= 1);
  const allFilterBtn = runner.find(marketTree, n => n.props?.onClick && runner.textOf(n) === '全部')[0];
  allFilterBtn.props.onClick();
  tree = expandTree(runner.render(PluginsView, props));
  const installBtn = runner.find(tree, n => n.props?.onClick && runner.textOf(n) === '安装')[0];
  assert.ok(installBtn);
  installBtn.props.onClick();

  rawTree = runner.render(PluginsView, props);
  const installDialog = runner.find(rawTree, n => n.type?.name === 'MdDialog')[0];
  assert.equal(installDialog.props.open, true);
  assert.equal(installDialog.props.title, '安装「NotifAI 公开通知」');
  assert.ok(runner.textOf(installDialog.props.children).includes('SHA-256'));
  const confirmInstallBtn = runner.find(installDialog.props.footer, n => n.props?.onClick && runner.textOf(n) === '确认安装')[0];
  assert.ok(confirmInstallBtn);
  await confirmInstallBtn.props.onClick();
  await runner.flushEffects();
  await runner.settle();

  assert.deepEqual(ops.find(x => x.op === 'plugin-install')?.data, {
    id: 'dsh-ustc-notifai',
    repo: 'TwinJades/dsh-ustc-notifai',
    confirmed: true
  });
  assert.equal(snackbars.at(-1)?.message, '已安装，请重启生效');

  rawTree = runner.render(PluginsView, props);
  tree = expandTree(rawTree);
  assert.ok(runner.textOf(tree).includes('请重启 DSH 使其生效'));
  const removeBtn = runner.find(tree, n => n.props?.onClick && runner.textOf(n) === '卸载')[0];
  assert.ok(removeBtn);
  removeBtn.props.onClick();

  rawTree = runner.render(PluginsView, props);
  const removeDialog = runner.find(rawTree, n => n.type?.name === 'MdDialog')[0];
  assert.equal(removeDialog.props.open, true);
  assert.equal(removeDialog.props.title, '卸载「社区插件示例」');
  const confirmRemoveBtn = runner.find(removeDialog.props.footer, n => n.props?.onClick && runner.textOf(n) === '确认卸载')[0];
  assert.ok(confirmRemoveBtn);
  await confirmRemoveBtn.props.onClick();
  await runner.flushEffects();
  await runner.settle();

  assert.deepEqual(ops.find(x => x.op === 'plugin-remove')?.data, { id: 'demo-comm', confirmed: true });
  assert.equal(snackbars.at(-1)?.message, '已卸载插件');
});

test('ServicesView mounts injected extension serviceCards and quickLinks with PluginErrorBoundary isolation', async () => {
  const runner = createHookRunner();
  const sharedGlobal = {};
  const extCode = await bundleClientModule('src/client/ext-ui.mjs');
  const { getCampusUiRegistry } = runBundled(extCode, runner.react, { globalThis: sharedGlobal });
  const reg = getCampusUiRegistry();
  const disposeCard = reg.registerServiceCard({
    id: 'ext-card-1',
    pluginId: 'ext-demo',
    title: '外部校务卡',
    Component: () => runner.react.createElement('section', {}, '扩展校务内容')
  });
  const disposeLink = reg.registerQuickLink({
    id: 'ext-link-1',
    pluginId: 'ext-demo',
    title: '扩展站点',
    url: 'https://ustc.edu.cn/'
  });
  try {
    const code = await bundleClientModule('src/client/ServicesView.jsx');
    const { ServicesView } = runBundled(code, runner.react, {
      globalThis: sharedGlobal,
      fetch: async () => ({ ok: true, status: 200, json: async () => ({ value: {} }) })
    });
    const tree = expandTree(runner.mount(ServicesView, { active: false, accountVersion: 0, recoveryVersion: 0, schoolStatus: { state: 'signed_out' } }), 3);
    const links = runner.find(tree, n => n.type === 'a' && n.props?.href === 'https://ustc.edu.cn/');
    assert.equal(links.length, 1);
    const cards = runner.find(tree, n => n.props?.pluginName === '外部校务卡');
    assert.equal(cards.length, 1);
  } finally {
    disposeCard();
    disposeLink();
  }
});

test('资讯首屏渲染，自定义订阅只对运行故障提供报告入口', async () => {
  const pageRunner = createHookRunner();
  const dialogRunner = createHookRunner();
  const reports = [];
  let status = 200;
  const fetch = async () => ({ ok: status === 200, status, json: async () => status === 200
    ? { value: [] }
    : { error: status === 400 ? '订阅地址无效' : '无法读取订阅',
      ...(status === 500 ? { fault: { category: 'storage', reportable: true } } : {}) } });
  const code = await bundleClientModule('src/client/FeedView.jsx');
  const { FeedView } = runBundled(code, pageRunner.react, { fetch });
  const pageProps = { active: true, accountVersion: 0, onReportFault: (tool, fault) => reports.push([tool, fault.category]) };
  const page = pageRunner.mount(FeedView, pageProps);
  const findDialog = tree => pageRunner.find(tree, node => node.type?.name === 'CustomFeedsDialog')[0];
  const closed = findDialog(page);
  const { FeedView: DialogParent } = runBundled(code, dialogRunner.react, { fetch });
  const Dialog = findDialog(dialogRunner.mount(DialogParent, pageProps)).type;
  assert.match(dialogRunner.textOf(dialogRunner.mount(Dialog, closed.props)), /已订阅源/);
  pageRunner.find(page, node => node.props?.onClick && pageRunner.textOf(node) === '自定义订阅')[0].props.onClick();
  const openProps = findDialog(pageRunner.render(FeedView, pageProps)).props;

  const buttonRunner = createHookRunner();
  for (const nextStatus of [400, 500, 200]) {
    status = nextStatus;
    assert.equal(openProps.open, true);
    dialogRunner.mount(Dialog, openProps);
    await dialogRunner.flushEffects();
    await dialogRunner.settle();
    const tree = dialogRunner.render(Dialog, openProps);
    const marker = dialogRunner.find(tree, node => node.type?.name === 'FaultReportButton')[0];
    const button = marker && buttonRunner.mount(marker.type, marker.props);
    if (nextStatus === 500) {
      assert.match(dialogRunner.textOf(tree), /无法读取订阅/);
      assert.equal(buttonRunner.textOf(button), '报告问题');
      button.props.onClick();
    } else {
      assert.equal(button == null, true);
      if (nextStatus === 400) assert.match(dialogRunner.textOf(tree), /订阅地址无效/);
    }
  }
  assert.deepEqual(reports, [['desktop_feed', 'storage']]);
});

test('FeedProfileDialog displays read-only auto campus identity without manual selectors, toggles focusStages, shows Chinese sourceLabels, and requires confirmation before reset', async () => {
  const runner = createHookRunner();
  const code = await bundleClientModule('src/client/FeedView.jsx', 'export { FeedProfileDialog };');
  const calls = [];
  let autoEnabled = true;
  const fetch = async (_url, init) => {
    const { op, data } = JSON.parse(init.body);
    calls.push({ op, data });
    if (op === 'feed-profile-identity' && typeof data.autoEnabled === 'boolean') autoEnabled = data.autoEnabled;
    if (op === 'feed-feedback' && data.action === 'reset' && data.confirm === true) autoEnabled = false;
    const profile = {
      pinnedInterests: [],
      mutedSources: ['notifai:teach'],
      sourceLabels: { 'notifai:teach': 'NotifAI · 教务处' },
      identity: {
        autoEnabled,
        youthGapBoostEnabled: true,
        auto: autoEnabled ? { degreeLevel: 'undergrad', gradeYear: 2024, colleges: ['少年班学院'], major: null, hasMinor: false, campusZones: ['gaoxin'], focusStages: [], youthGapModules: ['美育'] } : null,
        manual: { degreeLevel: null, gradeYear: null, colleges: [], major: null, hasMinor: false, campusZones: [], focusStages: [] },
        effective: { degreeLevel: 'undergrad', gradeYear: 2024, colleges: ['少年班学院'], major: null, hasMinor: false, campusZones: ['gaoxin'], focusStages: [], youthGapModules: ['美育'] },
        autoSources: ['教务学籍信息']
      }
    };
    return { ok: true, status: 200, json: async () => ({ value: op === 'feed-profile' ? profile : { profile } }) };
  };
  const { FeedProfileDialog } = runBundled(code, runner.react, { fetch });
  const base = { open: true, localInterests: [], onClose() {}, onProfileChanged() {}, onShowSnackbar() {} };

  let tree = runner.mount(FeedProfileDialog, base);
  await runner.flushEffects();
  await runner.settle();
  tree = runner.render(FeedProfileDialog, base);
  const renderedText = runner.textOf(tree);
  assert.ok(renderedText.includes('NotifAI · 教务处'), 'muted source must show Chinese label');
  assert.equal(renderedText.includes('notifai:teach'), false, 'raw notifai:teach slug must not be exposed');
  assert.ok(renderedText.includes('本科生'), 'read-only degreeLevel must render');
  assert.ok(renderedText.includes('2024 级'), 'read-only gradeYear must render');
  assert.ok(renderedText.includes('少年班学院'), 'read-only college must render');
  assert.ok(renderedText.includes('高新园区'), 'read-only campus zone must render');
  assert.equal(runner.find(tree, (n) => n.type === 'select').length, 0, 'no manual select inputs for campus identity');
  assert.equal(runner.find(tree, (n) => n.props?.onClick && runner.textOf(n) === '高新园区').length, 0, 'no manual campus zone toggle button');
  assert.equal(runner.find(tree, (n) => runner.textOf(n) === '恢复自动识别').length, 0);

  // Focus stage click sends strict manual payload with focusStages only
  const stageChip = runner.find(tree, (n) => n.props?.onClick && runner.textOf(n) === '科研与竞赛')[0];
  stageChip.props.onClick();
  await runner.settle();
  const idCall = calls.find((c) => c.op === 'feed-profile-identity');
  assert.deepEqual(idCall.data.manual, { focusStages: ['research_competition'] });
  assert.equal(Object.hasOwn(idCall.data.manual, 'youthGapModules'), false);
  assert.equal(Object.hasOwn(idCall.data.manual, 'campusZones'), false);

  // Reset confirmation flow
  runner.find(tree, (n) => n.props?.onClick && runner.textOf(n) === '清除画像')[0].props.onClick();
  assert.equal(calls.filter((c) => c.op === 'feed-feedback').length, 0, 'opening confirmation sends no RPC');
  tree = runner.render(FeedProfileDialog, base);
  runner.find(tree, (n) => n.props?.onClick && runner.textOf(n) === '取消')[0].props.onClick();
  assert.equal(calls.filter((c) => c.op === 'feed-feedback').length, 0, 'cancel sends no RPC');

  runner.find(tree, (n) => n.props?.onClick && runner.textOf(n) === '清除画像')[0].props.onClick();
  tree = runner.render(FeedProfileDialog, base);
  runner.find(tree, (n) => n.props?.onClick && runner.textOf(n) === '清除')[0].props.onClick();
  await runner.settle();
  assert.deepEqual(calls.filter((c) => c.op === 'feed-feedback'), [{ op: 'feed-feedback', data: { action: 'reset', confirm: true } }]);

  tree = runner.render(FeedProfileDialog, base);
  assert.equal(runner.find(tree, (n) => runner.textOf(n) === '恢复自动识别').length, 1);
  runner.find(tree, (n) => n.props?.onClick && runner.textOf(n) === '恢复自动识别')[0].props.onClick();
  await runner.settle();
  assert.deepEqual(calls.at(-1), { op: 'feed-profile-identity', data: { autoEnabled: true } });
});

test('PluginInfoDrawer handles silent check badge, replacing disconnect polling, updated_hot reload, and fallback_manual', async () => {
  const runner = createHookRunner();
  const code = await bundleClientModule('src/client/PluginInfoDrawer.jsx');
  let reloaded = 0;
  let infoPolls = 0;
  const calls = [];
  const fetch = async (_url, init) => {
    const { op, data } = JSON.parse(init.body);
    calls.push({ op, data });
    if (op === 'plugin-info') {
      infoPolls++;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          value: {
            name: 'dsh-ustc-campus',
            version: infoPolls >= 2 ? '0.3.9' : '0.3.8',
            repositoryUrl: 'https://github.com/TwinJades/dsh-ustc-campus',
            releasesUrl: 'https://github.com/TwinJades/dsh-ustc-campus/releases',
            canSelfUpdate: true,
            updateJob: infoPolls >= 2 ? { state: 'updated_hot', toVersion: '0.3.9' } : null
          }
        })
      };
    }
    if (op === 'plugin-check-update') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          value: {
            currentVersion: '0.3.8',
            latestVersion: '0.3.9',
            hasUpdate: true,
            tgzAvailable: true,
            releaseUrl: 'https://github.com/TwinJades/dsh-ustc-campus/releases/tag/v0.3.9'
          }
        })
      };
    }
    if (op === 'plugin-apply-update') {
      const err = new TypeError('Failed to fetch');
      throw err;
    }
    return { ok: true, status: 200, json: async () => ({ value: {} }) };
  };

  let scheduledReload = null;
  const customSetTimeout = (fn, ms) => {
    if (ms === 1000) {
      scheduledReload = fn;
      return 1;
    }
    return setTimeout(fn, 0);
  };

  const { PluginInfoDrawer } = runBundled(code, runner.react, {
    fetch,
    setTimeout: customSetTimeout,
    window: {
      location: { reload: () => { reloaded++; } },
      addEventListener() {},
      removeEventListener() {}
    }
  });

  let tree = runner.mount(PluginInfoDrawer, { onShowSnackbar() {} });
  await runner.flushEffects();
  await runner.settle();
  assert.ok(calls.some((c) => c.op === 'plugin-info' && Object.keys(c.data).length === 0), 'plugin-info must pass empty {}');
  assert.ok(calls.some((c) => c.op === 'plugin-check-update' && c.data.force === false));

  tree = runner.render(PluginInfoDrawer, { onShowSnackbar() {} });
  assert.equal(runner.find(tree, (n) => n.props?.className === 'uc-icon-badge-dot').length, 1, 'update badge dot must show');

  const applyBtn = runner.find(tree, (n) => n.props?.onClick && runner.textOf(n) === '立即更新')[0];
  await applyBtn.props.onClick();
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(infoPolls >= 2, 'disconnect during apply must poll plugin-info until updated_hot');
  scheduledReload?.();
  assert.equal(reloaded, 1, 'updated_hot must trigger window.location.reload()');
});

test('PluginInfoDrawer renders restart_required, fallback_manual copy path, and tgzAvailable false', async () => {
  const runner = createHookRunner();
  const code = await bundleClientModule('src/client/PluginInfoDrawer.jsx');
  let mode = 'restart_required';
  const copied = [];
  const fetch = async (_url, init) => {
    const { op } = JSON.parse(init.body);
    if (op === 'plugin-info') {
      return { ok: true, status: 200, json: async () => ({ value: { name: 'dsh-ustc-campus', version: '0.3.8', repositoryUrl: 'https://github.com/TwinJades/dsh-ustc-campus', releasesUrl: 'https://github.com/TwinJades/dsh-ustc-campus/releases', canSelfUpdate: true } }) };
    }
    if (op === 'plugin-check-update') {
      return { ok: true, status: 200, json: async () => ({ value: { currentVersion: '0.3.8', latestVersion: '0.3.9', hasUpdate: true, tgzAvailable: mode !== 'no_tgz', releaseUrl: 'https://github.com/TwinJades/dsh-ustc-campus/releases/tag/v0.3.9' } }) };
    }
    if (op === 'plugin-apply-update') {
      if (mode === 'restart_required') {
        return { ok: true, status: 200, json: async () => ({ value: { state: 'restart_required', toVersion: '0.3.9', restartRequired: true, message: '请重启' } }) };
      }
      return { ok: true, status: 200, json: async () => ({ value: { state: 'fallback_manual', toVersion: '0.3.9', localTgzPath: 'C:\\tmp\\dsh-ustc-campus-0.3.9.tgz', message: '请手动安装' } }) };
    }
    return { ok: true, status: 200, json: async () => ({ value: {} }) };
  };
  const { PluginInfoDrawer } = runBundled(code, runner.react, {
    fetch,
    navigator: { clipboard: { writeText: async (text) => { copied.push(text); } } }
  });

  // 1. restart_required
  let tree = runner.mount(PluginInfoDrawer, { onShowSnackbar() {} });
  await runner.flushEffects();
  await runner.settle();
  tree = runner.render(PluginInfoDrawer, { onShowSnackbar() {} });
  runner.find(tree, (n) => n.props?.onClick && runner.textOf(n) === '立即更新')[0].props.onClick();
  await runner.settle();
  tree = runner.render(PluginInfoDrawer, { onShowSnackbar() {} });
  assert.ok(runner.textOf(tree).includes('新版 v0.3.9 已自动安装完成，重启 DSH 后生效'));

  // 2. fallback_manual with copy path
  mode = 'fallback_manual';
  tree = runner.mount(PluginInfoDrawer, { onShowSnackbar() {} });
  await runner.flushEffects();
  await runner.settle();
  tree = runner.render(PluginInfoDrawer, { onShowSnackbar() {} });
  runner.find(tree, (n) => n.props?.onClick && runner.textOf(n) === '立即更新')[0].props.onClick();
  await runner.settle();
  tree = runner.render(PluginInfoDrawer, { onShowSnackbar() {} });
  assert.ok(runner.textOf(tree).includes('C:\\tmp\\dsh-ustc-campus-0.3.9.tgz'));
  await runner.find(tree, (n) => n.props?.onClick && runner.textOf(n) === '一键复制路径')[0].props.onClick();
  assert.deepEqual(copied, ['C:\\tmp\\dsh-ustc-campus-0.3.9.tgz']);

  // 3. tgzAvailable === false hides apply button and warns
  mode = 'no_tgz';
  tree = runner.mount(PluginInfoDrawer, { onShowSnackbar() {} });
  await runner.flushEffects();
  await runner.settle();
  tree = runner.render(PluginInfoDrawer, { onShowSnackbar() {} });
  assert.equal(runner.find(tree, (n) => n.props?.onClick && runner.textOf(n) === '立即更新').length, 0);
  assert.ok(runner.textOf(tree).includes('暂未检测到'));
});

test('the desktop shares verification, defers MFA to the account UI, and rejects old account responses', async () => {
  const code = await bundleClientModule('src/client/CampusApp.jsx', 'export { readAcademic } from "./school-status.mjs";');
  const runner = createHookRunner();
  let status = { state: 'connected', accountEpoch: 1, sessionVersion: 1 };
  let summary = status;
  let summaries = 0;
  let failure = 'authentication_required';
  const attempts = new Map();
  const ticks = [];
  const { CampusApp, readAcademic } = runBundled(code, runner.react, {
    localStorage: { getItem: () => null },
    document: { head: null, addEventListener() {}, removeEventListener() {} },
    window: { addEventListener() {}, removeEventListener() {} },
    setInterval: fn => { ticks.push(fn); return 1; }, clearInterval() {},
    setTimeout: () => 1, clearTimeout() {},
    fetch: async (_, init) => {
      const { op } = JSON.parse(init.body);
      const ok = value => ({ ok: true, json: async () => ({ value }) });
      if (op === 'school-status') return ok(status);
      if (op === 'school-summary') { summaries++; return ok(await summary); }
      attempts.set(op, (attempts.get(op) ?? 0) + 1);
      if (!failure) return ok({ state: 'ok', entries: [{ title: '新考试' }] });
      return { ok: false, status: 409, json: async () => ({ code: failure, error: '学校会话不可用' }) };
    }
  });
  const tree = runner.mount(CampusApp, {});
  runner.find(tree, n => n.props?.onSelect && n.props.items)[0].props.onSelect('services');
  runner.render(CampusApp, {});
  await runner.flushEffects();
  await runner.settle();
  const props = () => runner.find(runner.render(CampusApp, {}), n => n.props?.onSyncSchoolStatus)[0].props;
  const read = op => readAcademic(op, {}, new AbortController().signal, props().onSyncSchoolStatus);
  const initial = props();
  status = { ...status, state: 'expired' };
  const gate = Promise.withResolvers();
  summary = gate.promise;
  const exam = read('school-exams'), grades = read('grade-terms');
  await runner.settle();
  assert.equal(summaries, 1);
  status = { ...status, state: 'connected' };
  failure = null;
  gate.resolve(status);
  assert.equal((await exam).entries[0].title, '新考试');
  assert.equal((await grades).state, 'ok');
  assert.equal(attempts.get('school-exams'), 2);
  assert.equal(attempts.get('grade-terms'), 2);

  failure = 'SCHOOL_MFA_REQUIRED';
  status = { ...status, state: 'pending', reason: 'mfa' };
  assert.equal(await read('school-exams'), null);
  assert.equal(props().schoolStatus.reason, 'mfa');
  assert.equal(summaries, 1, 'pending verification must not start a second login');
  status = { state: 'connected', accountEpoch: 1, sessionVersion: 2 };
  ticks[0](); await runner.settle();
  assert.equal(props().schoolStatus.state, 'connected');
  assert.equal(props().recoveryVersion, initial.recoveryVersion + 1);
  status = { ...status, sessionVersion: 3 };
  ticks[0](); await runner.settle();
  assert.equal(props().recoveryVersion, initial.recoveryVersion + 2, 'a missed pending phase still refreshes the data');
  ticks[0](); await runner.settle();
  assert.equal(props().recoveryVersion, initial.recoveryVersion + 2, 'ordinary checks do not reload business data');

  failure = 'not_connected';
  const delayed = Promise.withResolvers();
  summary = delayed.promise;
  const stale = read('school-exams');
  await runner.settle();
  const account = runner.find(runner.render(CampusApp, {}), n => n.props?.onStatusUpdate)[0];
  account.props.onStatusUpdate({ state: 'signed_out', accountEpoch: 2, sessionVersion: 3 });
  delayed.resolve(status);
  assert.equal(await stale, null);
  assert.equal(props().schoolStatus.state, 'signed_out');
  assert.ok(props().accountVersion > initial.accountVersion);
  assert.equal(attempts.get('school-exams'), 4, 'an old request cannot retry on another account');
});

test('an exam read retried after verification keeps its original account UI and stops on persistent failure', async () => {
  const code = await bundleClientModule('src/client/ServicesView.jsx', 'export { ExamsSection };');
  const runner = createHookRunner();
  let count = 0;
  const { ExamsSection } = runBundled(code, runner.react, { fetch: async () => {
    count++;
    return { ok: false, status: 400, json: async () => ({ error: '旧错误', code: 'authentication_required' }) };
  } });
  const props = { active: true, accountVersion: 1, schoolStatus: { state: 'connected' }, onSyncSchoolStatus: async () => 'connected' };
  runner.mount(ExamsSection, props);
  await runner.flushEffects();
  await runner.settle();
  const text = runner.textOf(runner.render(ExamsSection, props));
  assert.equal(count, 2);
  assert.match(text, /刷新重试/);
  assert.doesNotMatch(text, /登录学校账号/);
});

test('settings never show unsaved defaults and revert a failed switch independently', async () => {
  const r = createHookRunner();
  const { AppearanceSettings } = runBundled(await bundleClientModule('src/client/AppearanceSettings.jsx'), r.react, {
    fetch: async (_,init) => {
      const {op,data} = JSON.parse(init.body);
      const value = {autoFaults:true,compatibility: data.key !== 'compatibility', error: op === 'feedback-set' && data.key === 'autoFaults' ? '未能保存' : null};
      return {ok:true, json:async()=>({value})};
    }
  });
  const render = () => r.render(AppearanceSettings,{});
  const switches = () => r.find(render(), n=>n.props?.role==='switch');
  r.mount(AppearanceSettings,{});
  await r.flushEffects(); await r.settle();
  assert.equal(switches().length,2);
  switches()[0].props.onClick();
  await r.settle();
  assert.equal(switches()[0].props['aria-checked'],true);
  assert.match(r.textOf(render()),/未能保存/);
  switches()[1].props.onClick();
  await r.settle();
  assert.deepEqual(switches().map(n=>n.props['aria-checked']),[true,false]);
});

test('tour resumes through toolbar steps, pauses for account dialog, skips and replays without changing feedback', async () => {
  const code = await bundleClientModule('src/client/CampusApp.jsx');
  for (const old of [false,true]) {
    const r = createHookRunner(), steps = [], writes = [];
    const { CampusApp } = runBundled(code, r.react, {
      fetch: async (_,init) => {
        const {op,data} = JSON.parse(init.body);
        if (op === 'onboarding-set') steps.push(data.step);
        if (op === 'feedback-set') writes.push(data);
        const value = op === 'onboarding-get' ? {step:1,started:false} : {state:'signed_out'};
        return {ok:true,json:async()=>({value})};
      },
      localStorage:{getItem:()=>old?'dark':null},window:{addEventListener(){}},document:{head:null,addEventListener(){}},setInterval:()=>0
    });
    r.mount(CampusApp, {});
    await r.flushEffects(); await r.settle();
    const props = name => r.find(r.render(CampusApp, {}), n => n.type?.name === name)[0].props;
    const tour = () => props('CampusTour');
    assert.equal(tour().step, old?0:1);
    if (old) props('AppearanceSettings').onReplayTour();
    props('AccountStatusPill').onClick();
    assert.equal(tour().paused,true);
    props('SchoolAccountDialog').onClose();
    assert.equal(tour().step,2);
    assert.equal(tour().targetRef,props('PluginInfoDrawer').tourTargetRef);
    tour().onStep(3); tour().onStep(4);
    assert.equal(tour().targetRef,props('AppearanceSettings').tourTargetRef);
    tour().onStep(0);
    await r.settle();
    assert.deepEqual(steps, old?[0,1,2,3,4,0]:[1,2,3,4,0]);
    assert.deepEqual(writes,[]);
  }
});

test('CampusApp keeps visited tabs mounted with hidden, supports plugins & dynamic extension tabs, and preserves blackboard & schoolLogin hooks', async () => {
  const runner = createHookRunner();
  const extCode = await bundleClientModule('src/client/ext-ui.mjs');
  const { getCampusUiRegistry } = runBundled(extCode, runner.react, { globalThis });
  const reg = getCampusUiRegistry();
  const disposeTab = reg.registerTab({
    id: 'ext-tab',
    pluginId: 'ext-demo',
    label: '扩展页签',
    subtitle: '外部测试页',
    Component: () => runner.react.createElement('div', {}, '动态扩展页签内容')
  });
  const code = await bundleClientModule('src/client/CampusApp.jsx');
  const fetch = async (_url, init) => {
    const { op } = JSON.parse(init.body);
    if (op === 'school-status') {
      return { ok: true, status: 200, json: async () => ({ value: { state: 'connected', blackboard: { state: 'mfa', interactive: true, message: '需验证' } } }) };
    }
    return { ok: true, status: 200, json: async () => ({ value: {} }) };
  };
  const intervals = [];
  let disposed = false;
  const { CampusApp } = runBundled(code, runner.react, {
    globalThis,
    fetch,
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    window: { addEventListener() {}, removeEventListener() {} },
    document: { head: null, addEventListener() {}, removeEventListener() {} },
    setInterval: (fn, ms) => {
      if (disposed) return 0;
      const h = setInterval(fn, ms);
      intervals.push(h);
      return h;
    }
  });

  try {
    let tree = runner.mount(CampusApp, {});
    const nav = runner.find(tree, (n) => n.props?.items && n.props?.onSelect)[0];
    assert.ok(nav.props.items.plugins, 'NAV_ITEMS must include plugins');
    assert.equal(nav.props.items.plugins.label, '插件');
    assert.equal(nav.props.items['ext-tab'].label, '扩展页签');

    // Switch to plugins, then ext-tab: visited panes stay mounted with hidden toggling
    nav.props.onSelect('plugins');
    tree = runner.render(CampusApp, {});
    let panes = runner.find(tree, (n) => n.props?.className === 'uc-tab-pane');
    assert.equal(panes.length, 2);
    assert.equal(panes[0].props.hidden, true);
    assert.equal(panes[1].props.hidden, false);

    // blackboard.interactive starts watch interval after syncSchoolStatus resolves
    await runner.flushEffects();
    await runner.settle();
    assert.ok(intervals.length >= 1, 'blackboard.interactive must start pending watch interval');
    const current = runner.render(CampusApp, {});
    const account = runner.find(current, n => n.props?.onStatusUpdate)[0];
    assert.equal(account.props.schoolStatus.blackboard.interactive, true);
  } finally {
    disposeTab();
    disposed = true;
    for (const h of intervals) clearInterval(h);
  }
});

test('ui primitives (MdSnackbar, MdDialog, MdMenu) & existing views satisfy audit contracts', async () => {
  const runner = createHookRunner();
  const uiCode = await bundleClientModule('src/client/ui.jsx');
  const { MdSnackbar, MdDialog, MdMenu, MdStatusBanner } = runBundled(uiCode, runner.react);

  const errBanner = MdStatusBanner({ tone: 'error', children: '失败' });
  assert.equal(errBanner.props.role, 'alert');

  const emptySnack = MdSnackbar({ snackbar: null, onDismiss() {} });
  assert.equal(emptySnack.props.popover, 'manual');
  assert.equal(emptySnack.props['aria-live'], 'polite');

  let closeCount = 0;
  const lockedDialog = MdDialog({ open: true, closedBy: 'none', title: '确认', onClose: () => { closeCount++; }, children: 'hi' });
  assert.equal(runner.find(lockedDialog, (n) => n.props?.label === '关闭').length, 0, 'closedBy="none" must hide close X');
  assert.equal(closeCount, 0);

  const menuTree = runner.mount(MdMenu, {
    trigger: (p) => runner.react.jsx('button', p),
    items: [{ key: 'c1', label: '选项', checked: true }]
  });
  menuTree.children[0].props.onClick();
  const openMenu = runner.render(MdMenu, {
    trigger: (p) => runner.react.jsx('button', p),
    items: [{ key: 'c1', label: '选项', checked: true }]
  });
  const menuEl = runner.find(openMenu, (n) => n.props?.role === 'menu')[0];
  assert.equal(menuEl.props['aria-label'], undefined, 'aria-labelledby must not conflict with aria-label');
  const cbItem = runner.find(openMenu, (n) => n.props?.role === 'menuitemcheckbox')[0];
  assert.equal(cbItem.props['aria-checked'], true);

  // §4.5 static invariants
  const deepSrc = readFileSync(join(ROOT, 'src/client/DeepLinkDialogs.jsx'), 'utf8');
  assert.equal(deepSrc.includes('查询该日本人的官方预约'), false);
  assert.ok(deepSrc.includes('查询当日我的官方预约'));
  const schoolSrc = readFileSync(join(ROOT, 'src/client/SchoolAccountDialog.jsx'), 'utf8');
  assert.ok(schoolSrc.includes('SOURCE_URL'));
  assert.equal(schoolSrc.includes('https://jw.ustc.edu.cn/for-std/course-table'), false);

  // ShuttleToolCard multi-route chronological sort
  const tcCode = await bundleClientModule('src/client/ToolCards.jsx');
  const { ShuttleToolCard } = runBundled(tcCode, runner.react, {
    Date: class extends Date { static now() { return Date.UTC(2026,0,4,1); } }
  });
  const card = runner.mount(ShuttleToolCard, {
    phase: 'result', toolName:'mcp__ustc_campus__campus_shuttle',
    block: {result:{date:'2026-01-04',autoScheduleType:'workday',weekdayRuleDayType:'holiday',dayBadge:'调休班',
      schedules:{workday:{state:'ok',routes:[
        {stops:['东区','高新'],departures:[{time:'09:40'}]},
        {stops:['东区','中区','高新'],departures:[{time:'09:10'}]}
      ]},holiday:{state:'ok',routes:[{stops:['东区','高新'],departures:[{time:'09:05'}]}]}}
    }}
  });
  assert.match(runner.textOf(card),/下一班 09:10/);
  assert.match(card.props.subtitle,/调休班/);
});

test('plugin info opens a dismissible QQ group number panel before the GitHub link', async () => {
  const runner = createHookRunner();
  const code = await bundleClientModule('src/client/PluginInfoDrawer.jsx');
  const { PluginInfoDrawer } = runBundled(code, runner.react);
  let tree = runner.mount(PluginInfoDrawer, {});
  const links = runner.find(tree, n => n.props?.label === '查看 QQ 群号' || n.props?.title === '项目 GitHub 仓库');
  assert.equal(links[0]?.props.label, '查看 QQ 群号');
  assert.equal(links[1]?.props.title, '项目 GitHub 仓库');
  links[0].props.onClick();
  tree = runner.render(PluginInfoDrawer, {});
  const dialog = runner.find(tree, n => n.props?.title === 'QQ交流群')[0];
  assert.equal(dialog.props.open, true);
  assert.equal(runner.textOf(dialog.children), '群号：1139146562');
  dialog.props.onClose();
  tree = runner.render(PluginInfoDrawer, {});
  assert.equal(runner.find(tree, n => n.props?.title === 'QQ交流群')[0].props.open, false);
});

test('missing browser requires explicit download; failed downloads can be retried without credentials', async () => {
  const r = createHookRunner();
  const installs = [];
  const { SchoolAccountDialog } = runBundled(await bundleClientModule('src/client/SchoolAccountDialog.jsx'), r.react, {
    fetch: async (_, init) => {
      const { op, data } = JSON.parse(init.body);
      if (op === 'school-install-browser') installs.push(data);
      const value = op === 'school-credential-status' ? { available: false }
        : installs.length === 1 ? { ok: false, message: '下载失败' } : { ok: true };
      return { ok: true, status: 200, json: async () => ({ value }) };
    }
  });
  const props = { open: true, schoolStatus: { state: 'unavailable', reason: 'browser_missing', canInstallBrowser: true } };
  r.mount(SchoolAccountDialog, props);
  await r.flushEffects();
  await r.settle();
  const render = () => r.render(SchoolAccountDialog, props);
  const buttons = () => r.find(render(), n => n.props?.onClick && r.textOf(n) === '下载并安装专用 Chromium');
  assert.deepEqual(installs, []);
  props.schoolStatus = { reason: 'browser_launch_failed', canInstallBrowser: false };
  assert.equal(buttons().length, 0);
  props.schoolStatus = { reason: 'browser_launch_failed', canInstallBrowser: true };
  assert.equal(buttons().length, 1);
  assert.match(r.textOf(render()), /网页手动登录/);
  await buttons()[0].props.onClick();
  assert.match(r.textOf(render()), /下载失败/);
  await buttons()[0].props.onClick();
  assert.deepEqual(installs, [{ confirm: true }, { confirm: true }]);
  assert.equal(buttons().length, 0);
  assert.match(r.textOf(render()), /已安装/);
});

test('browser repair resumes only the pending login once while its dialog remains open', async () => {
  const code = await bundleClientModule('src/client/SchoolAccountDialog.jsx');
  for (const close of [false, true]) {
    const r = createHookRunner(), logins = [];
    let finish;
    const props = { open: true, schoolStatus: { state: 'signed_out' }, onStatusUpdate(value) { props.schoolStatus = value; } };
    const { SchoolAccountDialog } = runBundled(code, r.react, { fetch: async (_, init) => {
      const { op, data } = JSON.parse(init.body);
      if (op === 'school-login') logins.push(data);
      if (op === 'school-install-browser') await new Promise(resolve => { finish = resolve; });
      const value = op === 'school-login' ? { state: 'unavailable', reason: 'browser_launch_failed', canInstallBrowser: true } : { ok: true };
      return { ok: true, json: async () => ({ value }) };
    } });
    r.mount(SchoolAccountDialog, props);
    const button = text => r.find(r.render(SchoolAccountDialog, props), n => n.props?.onClick && r.textOf(n) === text)[0];
    await r.flushEffects();
    await button('网页手动登录').props.onClick();
    const pending = button('下载并安装专用 Chromium').props.onClick();
    if (close) {
      button('关闭').props.onClick();
      props.open = false;
      r.render(SchoolAccountDialog, props);
      await r.flushEffects();
    }
    finish();
    await pending;
    assert.deepEqual(logins, close ? [{manual:true}] : [{manual:true},{manual:true}]);
  }
});

test('account dialog offers a retry after partial logout and clears it on success', async () => {
  const r = createHookRunner();
  let attempts = 0;
  const { SchoolAccountDialog } = runBundled(await bundleClientModule('src/client/SchoolAccountDialog.jsx'), r.react, {
    fetch: async (_, init) => {
      const value = JSON.parse(init.body).op === 'school-logout'
        ? { state: 'signed_out', reason: 'logout', credentialsRemoved: ++attempts === 2, cookiesCleared: true }
        : { saved: false, available: true };
      return { ok: true, status: 200, json: async () => ({ value }) };
    }
  });
  const props = { open: true, schoolStatus: { state: 'connected' }, onStatusUpdate: next => { props.schoolStatus = next; } };
  r.mount(SchoolAccountDialog, props);
  const button = label => r.find(r.render(SchoolAccountDialog, props), n => n.props?.onClick && r.textOf(n) === label)[0];
  for (const label of ['退出登录', '重试退出登录']) {
    button(label).props.onClick();
    button('确认退出登录').props.onClick();
    await r.settle();
  }
  assert.equal(button('重试退出登录'), undefined);
  assert.equal(attempts, 2);
});

test('reopening the drawer never replays completed updates or mislabels older releases', async () => {
  const code = await bundleClientModule('src/client/PluginInfoDrawer.jsx');
  for (const latestVersion of ['0.5.1', '0.5.2']) {
    const r = createHookRunner();
    const { PluginInfoDrawer } = runBundled(code, r.react, {
      fetch: async (_, init) => {
        const value = JSON.parse(init.body).op === 'plugin-info'
          ? { version: '0.5.2', updateJob: { state: 'updated_hot', toVersion: latestVersion } }
          : { currentVersion: '0.5.2', latestVersion, hasUpdate: false };
        return { ok: true, status: 200, json: async () => ({ value }) };
      }
    });
    r.mount(PluginInfoDrawer, {});
    await r.flushEffects();
    await r.settle();
    const text = r.textOf(r.render(PluginInfoDrawer, {}));
    assert.doesNotMatch(text, /正在刷新界面|立即更新/);
    assert.match(text, latestVersion === '0.5.1' ? /GitHub 最新发布版 v0.5.1，当前版本更高/ : /已是最新版本/);
  }
});

test('channel save failure keeps the previous offer; a later check failure does not undo a successful switch', async () => {
  const code = await bundleClientModule('src/client/PluginInfoDrawer.jsx');
  for (const betaEnabled of [false, true]) {
    const r = createHookRunner();
    let rejectSave = true;
    const { PluginInfoDrawer } = runBundled(code, r.react, {
      fetch: async (_, init) => {
        const { op, data } = JSON.parse(init.body);
        const success = value => ({ ok: true, status: 200, json: async () => ({ value }) });
        const failure = error => ({ ok: false, status: 500, json: async () => ({ error }) });
        if (op === 'plugin-info') return success({ version: '0.5.2', betaEnabled });
        if (op === 'plugin-set-beta') return rejectSave ? failure('设置未写入') : success({ version: '0.5.2', betaEnabled: data.enabled });
        if (data.force) return failure('无法读取新版本');
        return success({ latestVersion: betaEnabled ? '0.6.0-beta.1' : '0.5.3', hasUpdate: true, tgzAvailable: true });
      }
    });
    r.mount(PluginInfoDrawer, {});
    await r.flushEffects();
    await r.settle();
    const render = () => r.render(PluginInfoDrawer, {});
    const target = () => r.find(render(), n => n.props?.value === (betaEnabled ? 'stable' : 'beta'))[0];
    target().props.onChange();
    await r.settle();
    assert.equal(target().props.checked, false);
    const text = r.textOf(render());
    assert.ok(text.includes(`切换失败，仍使用${betaEnabled ? '尝鲜版' : '稳定版'}。设置未写入`));
    assert.ok(text.includes(betaEnabled ? 'v0.6.0-beta.1' : 'v0.5.3'));
    assert.match(text, /立即更新/);
    rejectSave = false;
    target().props.onChange();
    await r.settle();
    assert.equal(target().props.checked, true);
    assert.match(r.textOf(render()), /无法读取新版本/);
    assert.doesNotMatch(r.textOf(render()), /切换失败|立即更新/);
  }
});

test('leaving Beta discards a slow preview offer and preserves the installed version', async () => {
  const r = createHookRunner();
  const preview = Promise.withResolvers();
  const version = '0.6.0-beta.1';
  let betaEnabled = true;
  const { PluginInfoDrawer } = runBundled(await bundleClientModule('src/client/PluginInfoDrawer.jsx'), r.react, {
    fetch: async (_, init) => {
      const { op, data } = JSON.parse(init.body);
      if (op === 'plugin-set-beta') betaEnabled = data.enabled;
      const value = op !== 'plugin-check-update' ? { version, betaEnabled } : betaEnabled
        ? await preview.promise : { latestVersion: '0.5.2', hasUpdate: false };
      return { ok: true, status: 200, json: async () => ({ value }) };
    }
  });
  r.mount(PluginInfoDrawer, {});
  await r.flushEffects();
  await r.settle();
  const channel = value => r.find(r.render(PluginInfoDrawer, {}), n => n.props?.type === 'radio' && n.props.value === value)[0];
  assert.equal(channel('beta').props.checked, true);
  channel('stable').props.onChange();
  await r.settle();
  preview.resolve({ latestVersion: '0.6.0-beta.2', hasUpdate: true, tgzAvailable: true });
  await r.settle();
  assert.equal(channel('stable').props.checked, true);
  assert.equal(channel('beta').props.checked, false);
  const text = r.textOf(r.render(PluginInfoDrawer, {}));
  assert.match(text, /当前版本 v0\.6\.0-beta\.1/);
  assert.match(text, /v0\.5\.2，当前版本更高/);
  assert.doesNotMatch(text, /立即更新|beta\.2/);
});
test('managed drawer never asks for a release or shows self-update controls', async () => {
  const r = createHookRunner();
  const ops = [];
  const { PluginInfoDrawer } = runBundled(await bundleClientModule('src/client/PluginInfoDrawer.jsx'), r.react, {
    fetch: async (_, init) => {
      ops.push(JSON.parse(init.body).op);
      return { ok: true, status: 200, json: async () => ({ value: { version: '1.0.0', selfUpdate: false } }) };
    }
  });
  r.mount(PluginInfoDrawer, {});
  await r.flushEffects();
  await r.settle();
  const text = r.textOf(r.render(PluginInfoDrawer, {}));
  assert.match(text, /宿主统一更新/);
  assert.doesNotMatch(text, /检查更新|立即更新|更新通道|尝鲜版/);
  assert.deepEqual(ops, ['plugin-info']);
});

test('PluginInfoDrawer renders rollback history variants and hides them when self-update is disabled', async () => {
  const code = await bundleClientModule('src/client/PluginInfoDrawer.jsx');
  const mountWith = async (info, checkValue = { currentVersion: info.version, latestVersion: info.version, hasUpdate: false }) => {
    const r = createHookRunner();
    const calls = [];
    const { PluginInfoDrawer } = runBundled(code, r.react, {
      fetch: async (_, init) => {
        const { op } = JSON.parse(init.body);
        calls.push(op);
        const value = op === 'plugin-info' ? info : checkValue;
        return { ok: true, status: 200, json: async () => ({ value }) };
      }
    });
    r.mount(PluginInfoDrawer, {});
    await r.flushEffects();
    await r.settle();
    return { r, calls, tree: r.render(PluginInfoDrawer, {}) };
  };

  {
    const { r, calls, tree } = await mountWith({
      version: '0.6.0',
      betaEnabled: true,
      history: [
        { version: '0.6.0-beta.2', installedAt: Date.UTC(2026, 4, 1, 2, 3) },
        { version: '0.5.2', installedAt: null }
      ]
    });
    assert.equal(r.find(tree, n => n.type === 'details').length, 1);
    const summary = r.find(tree, n => n.type === 'summary');
    assert.equal(summary.length, 1);
    assert.equal(r.textOf(summary[0]), '历史版本');
    const text = r.textOf(tree);
    assert.ok(text.indexOf('v0.6.0-beta.2') < text.indexOf('v0.5.2'), 'newest version first');
    assert.match(text, /v0\.6\.0-beta\.2[\s\S]*Beta/);
    assert.ok(text.includes('安装于 2026-05-01 10:03'));
    assert.ok(text.includes('安装时间未知'));
    const buttons = r.find(tree, n => n.props?.onClick && n.props?.['aria-label']?.startsWith('回退到 '));
    assert.deepEqual(buttons.map(button => button.props['aria-label']), ['回退到 v0.6.0-beta.2', '回退到 v0.5.2']);
    assert.deepEqual(calls, ['plugin-info', 'plugin-check-update']);
  }

  {
    const { r, tree } = await mountWith({ version: '0.6.0', history: [] });
    assert.ok(r.textOf(tree).includes('暂无可回退的历史版本'));
    assert.equal(r.find(tree, n => n.type === 'details').length, 1);
    assert.equal(r.find(tree, n => n.props?.['aria-label']?.startsWith('回退到 ')).length, 0);
  }

  {
    const { r, tree } = await mountWith(
      { version: '0.6.0', history: [{ version: '0.5.2', installedAt: 1 }], historyError: '历史索引损坏' },
      { currentVersion: '0.6.0', latestVersion: '0.6.1', hasUpdate: true, tgzAvailable: true }
    );
    const text = r.textOf(tree);
    assert.ok(text.includes('历史版本不可用：历史索引损坏'));
    assert.equal(r.find(tree, n => n.props?.['aria-label']?.startsWith('回退到 ')).length, 0);
    assert.equal(r.find(tree, n => n.props?.onClick && r.textOf(n) === '立即更新').length, 1, 'ordinary update stays available');
  }

  {
    const { r, calls, tree } = await mountWith({
      version: '1.0.0',
      selfUpdate: false,
      history: [{ version: '0.5.2', installedAt: 1 }]
    });
    assert.deepEqual(calls, ['plugin-info']);
    assert.equal(r.find(tree, n => n.type === 'details').length, 0);
    assert.equal(r.find(tree, n => n.props?.['aria-label']?.startsWith('回退到 ')).length, 0);
    assert.doesNotMatch(r.textOf(tree), /历史版本|回退/);
  }
});

test('PluginInfoDrawer rollback requires explicit confirmation and cancels without a request', async () => {
  const r = createHookRunner();
  const code = await bundleClientModule('src/client/PluginInfoDrawer.jsx');
  const calls = [];
  let rejectRollback = false;
  const info = { version: '0.6.0', history: [{ version: '0.5.2', installedAt: null }] };
  const { PluginInfoDrawer } = runBundled(code, r.react, {
    fetch: async (_, init) => {
      const { op, data } = JSON.parse(init.body);
      calls.push({ op, data });
      if (op === 'plugin-rollback' && rejectRollback) {
        return { ok: false, status: 500, json: async () => ({ error: '目标版本不在可回退历史中' }) };
      }
      const value = op === 'plugin-info' ? info
        : op === 'plugin-check-update' ? { currentVersion: '0.6.0', latestVersion: '0.6.0', hasUpdate: false }
          : { state: 'restart_required', direction: 'rollback', toVersion: '0.5.2' };
      return { ok: true, status: 200, json: async () => ({ value }) };
    }
  });
  const props = {};
  r.mount(PluginInfoDrawer, props);
  await r.flushEffects();
  await r.settle();
  let tree = r.render(PluginInfoDrawer, props);
  r.find(tree, n => n.props?.['aria-label'] === '回退到 v0.5.2')[0].props.onClick();
  tree = r.render(PluginInfoDrawer, props);
  const dialog = r.find(tree, n => n.props?.title === '回退插件版本？')[0];
  assert.ok(dialog);
  assert.equal(dialog.props.open, true);
  assert.equal(dialog.props.closedBy, 'any');
  const body = r.textOf(dialog.children);
  assert.ok(body.includes('当前版本'));
  assert.ok(body.includes('v0.6.0'));
  assert.ok(body.includes('→'));
  assert.ok(body.includes('目标版本'));
  assert.ok(body.includes('v0.5.2'));
  assert.ok(body.includes('仅替换插件，不还原个人数据，旧版可能没有回退入口。'));
  const actionButtons = r.find(dialog, n => n.props?.onClick && ['取消', '回退到 v0.5.2'].includes(r.textOf(n)));
  const cancel = actionButtons.find(n => r.textOf(n) === '取消');
  const confirm = actionButtons.find(n => r.textOf(n) === '回退到 v0.5.2');
  assert.ok(cancel && confirm);
  const attrs = {};
  cancel.props.buttonRef({ setAttribute: (name, value) => { attrs[name] = value; } });
  assert.equal(attrs.autofocus, '');
  cancel.props.onClick();
  tree = r.render(PluginInfoDrawer, props);
  assert.equal(r.find(tree, n => n.props?.title === '回退插件版本？').length, 0);
  assert.equal(calls.filter(c => c.op === 'plugin-rollback').length, 0);
  assert.equal(calls.filter(c => c.op === 'plugin-apply-update').length, 0);

  rejectRollback = true;
  r.find(tree, n => n.props?.['aria-label'] === '回退到 v0.5.2')[0].props.onClick();
  tree = r.render(PluginInfoDrawer, props);
  r.find(tree, n => n.props?.onClick && r.textOf(n) === '回退到 v0.5.2')[0].props.onClick();
  await r.settle();
  tree = r.render(PluginInfoDrawer, props);
  const rejectedText = r.textOf(tree);
  assert.ok(rejectedText.includes('目标版本不在可回退历史中'));
  assert.doesNotMatch(rejectedText, /正在还原/);
  assert.equal(calls.filter(c => c.op === 'plugin-rollback').length, 1);
  assert.equal(r.find(tree, n => n.props?.onClick && r.textOf(n) === '检查更新')[0].props.disabled, false);
});

test('PluginInfoDrawer rollback reloads with restore wording after success and disconnect polling', async () => {
  const code = await bundleClientModule('src/client/PluginInfoDrawer.jsx');

  {
    const r = createHookRunner();
    let reloaded = 0;
    let scheduledReload = null;
    const calls = [];
    const snackbars = [];
    const info = { version: '0.6.0', history: [{ version: '0.5.2', installedAt: null }] };
    const { PluginInfoDrawer } = runBundled(code, r.react, {
      fetch: async (_, init) => {
        const { op, data } = JSON.parse(init.body);
        calls.push({ op, data });
        const value = op === 'plugin-info' ? info
          : op === 'plugin-check-update' ? { currentVersion: '0.6.0', latestVersion: '0.6.0', hasUpdate: false }
            : op === 'plugin-rollback' ? { state: 'updated_hot', direction: 'rollback', fromVersion: '0.6.0', toVersion: '0.5.2', message: '已回退至旧版' }
              : {};
        return { ok: true, status: 200, json: async () => ({ value }) };
      },
      setTimeout: (fn, ms) => { if (ms === 1000) { scheduledReload = fn; return 1; } return setTimeout(fn, 0); },
      window: { location: { reload: () => { reloaded++; } }, addEventListener() {}, removeEventListener() {} }
    });
    const props = { onShowSnackbar: (entry) => snackbars.push(entry) };
    r.mount(PluginInfoDrawer, props);
    await r.flushEffects();
    await r.settle();
    let tree = r.render(PluginInfoDrawer, props);
    const checksBefore = calls.filter(c => c.op === 'plugin-check-update').length;
    r.find(tree, n => n.props?.['aria-label'] === '回退到 v0.5.2')[0].props.onClick();
    tree = r.render(PluginInfoDrawer, props);
    r.find(tree, n => n.props?.onClick && r.textOf(n) === '回退到 v0.5.2')[0].props.onClick();
    await r.settle();
    tree = r.render(PluginInfoDrawer, props);
    assert.ok(r.textOf(tree).includes('已还原至 v0.5.2，正在刷新界面…'));
    assert.deepEqual(calls.filter(c => c.op === 'plugin-rollback'), [{ op: 'plugin-rollback', data: { targetVersion: '0.5.2' } }]);
    assert.equal(calls.filter(c => c.op === 'plugin-check-update').length, checksBefore, 'rollback must not check for upgrades');
    assert.equal(calls.filter(c => c.op === 'plugin-apply-update').length, 0, 'rollback must not auto-upgrade');
    assert.equal(calls.filter(c => c.op === 'plugin-set-beta').length, 0);
    scheduledReload?.();
    assert.equal(reloaded, 1);
    assert.equal(snackbars.length, 1);
    assert.equal(snackbars[0].message, '已还原至 v0.5.2，正在刷新界面…');
  }

  {
    const r = createHookRunner();
    let infoPolls = 0;
    const calls = [];
    let reloaded = 0;
    let scheduledReload = null;
    const fetch = async (_, init) => {
      const { op, data } = JSON.parse(init.body);
      calls.push({ op, data });
      if (op === 'plugin-info') {
        infoPolls++;
        const done = infoPolls >= 2;
        return { ok: true, status: 200, json: async () => ({ value: {
          version: done ? '0.5.2' : '0.6.0',
          betaEnabled: true,
          history: done ? [{ version: '0.6.0', installedAt: null }] : [{ version: '0.5.2', installedAt: null }],
          updateJob: done ? { state: 'updated_hot', direction: 'rollback', fromVersion: '0.6.0', toVersion: '0.5.2', message: '已回退' } : null
        } }) };
      }
      if (op === 'plugin-check-update') {
        return { ok: true, status: 200, json: async () => ({ value: { currentVersion: '0.6.0', latestVersion: '0.6.0', hasUpdate: false } }) };
      }
      if (op === 'plugin-rollback') throw new TypeError('Failed to fetch');
      return { ok: true, status: 200, json: async () => ({ value: {} }) };
    };
    const { PluginInfoDrawer } = runBundled(code, r.react, {
      fetch,
      setTimeout: (fn, ms) => { if (ms === 1000) { scheduledReload = fn; return 1; } return setTimeout(fn, 0); },
      window: { location: { reload: () => { reloaded++; } }, addEventListener() {}, removeEventListener() {} }
    });
    const props = { onShowSnackbar: () => {} };
    r.mount(PluginInfoDrawer, props);
    await r.flushEffects();
    await r.settle();
    let tree = r.render(PluginInfoDrawer, props);
    const checksBefore = calls.filter(c => c.op === 'plugin-check-update').length;
    r.find(tree, n => n.props?.['aria-label'] === '回退到 v0.5.2')[0].props.onClick();
    tree = r.render(PluginInfoDrawer, props);
    r.find(tree, n => n.props?.onClick && r.textOf(n) === '回退到 v0.5.2')[0].props.onClick();
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.ok(infoPolls >= 2, 'disconnect during rollback must poll plugin-info until updated_hot');
    tree = r.render(PluginInfoDrawer, props);
    const text = r.textOf(tree);
    assert.ok(text.includes('已还原至 v0.5.2，正在刷新界面…'));
    assert.ok(text.includes('当前版本 v0.5.2'));
    const radios = r.find(tree, n => n.props?.type === 'radio');
    assert.equal(radios.find(radio => radio.props.value === 'beta').props.checked, true);
    assert.deepEqual(calls.filter(c => c.op === 'plugin-rollback'), [{ op: 'plugin-rollback', data: { targetVersion: '0.5.2' } }]);
    assert.equal(calls.filter(c => c.op === 'plugin-check-update').length, checksBefore);
    assert.equal(calls.filter(c => c.op === 'plugin-apply-update').length, 0);
    scheduledReload?.();
    assert.equal(reloaded, 1);
  }
});

test('PluginInfoDrawer rollback shows busy state, restart wording, and manual fallback copy', async () => {
  const code = await bundleClientModule('src/client/PluginInfoDrawer.jsx');

  {
    const r = createHookRunner();
    const pending = Promise.withResolvers();
    const calls = [];
    const { PluginInfoDrawer } = runBundled(code, r.react, {
      fetch: async (_, init) => {
        const { op } = JSON.parse(init.body);
        calls.push(op);
        if (op === 'plugin-info') {
          return { ok: true, status: 200, json: async () => ({ value: { version: '0.6.0', history: [{ version: '0.5.2', installedAt: null }] } }) };
        }
        if (op === 'plugin-check-update') {
          return { ok: true, status: 200, json: async () => ({ value: { currentVersion: '0.6.0', latestVersion: '0.6.0', hasUpdate: false } }) };
        }
        if (op === 'plugin-rollback') {
          const value = await pending.promise;
          return { ok: true, status: 200, json: async () => ({ value }) };
        }
        return { ok: true, status: 200, json: async () => ({ value: {} }) };
      }
    });
    const props = {};
    r.mount(PluginInfoDrawer, props);
    await r.flushEffects();
    await r.settle();
    let tree = r.render(PluginInfoDrawer, props);
    r.find(tree, n => n.props?.['aria-label'] === '回退到 v0.5.2')[0].props.onClick();
    tree = r.render(PluginInfoDrawer, props);
    r.find(tree, n => n.props?.onClick && r.textOf(n) === '回退到 v0.5.2')[0].props.onClick();
    await r.settle();
    tree = r.render(PluginInfoDrawer, props);
    assert.ok(r.textOf(tree).includes('正在还原至 v0.5.2，请勿关闭应用…'));
    assert.equal(r.find(tree, n => n.props?.title === '回退插件版本？').length, 0);
    const radios = r.find(tree, n => n.props?.type === 'radio');
    assert.equal(radios.length, 2);
    assert.ok(radios.every(radio => radio.props.disabled === true));
    const checkButton = r.find(tree, n => n.props?.onClick && r.textOf(n) === '检查更新')[0];
    assert.equal(checkButton.props.disabled, true);
    const rollbackButtons = r.find(tree, n => n.props?.['aria-label']?.startsWith('回退到 '));
    assert.ok(rollbackButtons.length > 0);
    assert.ok(rollbackButtons.every(button => button.props.disabled === true));

    pending.resolve({ state: 'restart_required', direction: 'rollback', fromVersion: '0.6.0', toVersion: '0.5.2', restartRequired: true, message: '旧版已安装，请重启 DSH 生效' });
    await r.settle();
    tree = r.render(PluginInfoDrawer, props);
    assert.ok(r.textOf(tree).includes('旧版 v0.5.2 已自动安装完成，重启 DSH 后生效'));
    assert.equal(r.find(tree, n => n.props?.onClick && r.textOf(n) === '检查更新')[0].props.disabled, false);
    assert.equal(calls.filter(op => op === 'plugin-check-update').length, 1);
    assert.equal(calls.includes('plugin-apply-update'), false);
    assert.equal(calls.includes('plugin-set-beta'), false);
  }

  {
    const r = createHookRunner();
    const copied = [];
    const path = 'C:\\tmp\\dsh-ustc-campus-0.5.2.tgz';
    const { PluginInfoDrawer } = runBundled(code, r.react, {
      fetch: async (_, init) => {
        const { op } = JSON.parse(init.body);
        if (op === 'plugin-info') {
          return { ok: true, status: 200, json: async () => ({ value: { version: '0.6.0', history: [{ version: '0.5.2', installedAt: null }] } }) };
        }
        if (op === 'plugin-check-update') {
          return { ok: true, status: 200, json: async () => ({ value: { currentVersion: '0.6.0', latestVersion: '0.6.0', hasUpdate: false } }) };
        }
        if (op === 'plugin-rollback') {
          return { ok: true, status: 200, json: async () => ({ value: {
            state: 'fallback_manual',
            direction: 'rollback',
            fromVersion: '0.6.0',
            toVersion: '0.5.2',
            localTgzPath: path,
            message: '无法自动回退，请手动安装。'
          } }) };
        }
        return { ok: true, status: 200, json: async () => ({ value: {} }) };
      },
      navigator: { clipboard: { writeText: async (text) => { copied.push(text); } } }
    });
    const props = {};
    r.mount(PluginInfoDrawer, props);
    await r.flushEffects();
    await r.settle();
    let tree = r.render(PluginInfoDrawer, props);
    r.find(tree, n => n.props?.['aria-label'] === '回退到 v0.5.2')[0].props.onClick();
    tree = r.render(PluginInfoDrawer, props);
    r.find(tree, n => n.props?.onClick && r.textOf(n) === '回退到 v0.5.2')[0].props.onClick();
    await r.settle();
    tree = r.render(PluginInfoDrawer, props);
    const text = r.textOf(tree);
    assert.ok(text.includes('无法自动回退，请手动安装。'));
    assert.ok(text.includes(path));
    assert.ok(text.includes('完成回退安装'));
    await r.find(tree, n => n.props?.onClick && r.textOf(n) === '一键复制路径')[0].props.onClick();
    assert.deepEqual(copied, [path]);
    assert.equal(r.find(tree, n => n.props?.onClick && r.textOf(n) === '检查更新')[0].props.disabled, false);
    assert.equal(r.find(tree, n => n.props?.['aria-label'] === '回退到 v0.5.2')[0].props.disabled, false);
  }
});

test('SchoolAccountDialog and PluginInfoDrawer surface reportable faults', async () => {
  const runner = createHookRunner();

  // 1. SchoolAccountDialog shows 报告问题 ONLY when schoolStatus.fault.reportable is true
  const schoolCode = await bundleClientModule('src/client/SchoolAccountDialog.jsx');
  const reported = [];
  const { SchoolAccountDialog } = runBundled(schoolCode, runner.react, {
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ value: { available: true, saved: false, enabled: false } }) })
  });

  for (const status of [
    { state: 'unavailable', reason: 'browser_profile_locked', message: '浏览器配置被占用', fault: { category: 'browser', code: 'browser_profile_locked', reportable: true } },
    { state: 'unavailable', reason: 'browser_missing', message: '未找到浏览器' },
    { state: 'signed_out' }
  ]) {
    const r = createHookRunner();
    const { SchoolAccountDialog: Dlg } = runBundled(schoolCode, r.react, {
      fetch: async () => ({ ok: true, status: 200, json: async () => ({ value: { available: true, saved: false, enabled: false } }) })
    });
    const tree = r.mount(Dlg, {
      open: true,
      schoolStatus: status,
      onClose() {},
      onReportFault: (tool, fault) => reported.push({ tool, fault })
    });
    const btns = r.find(tree, (n) => n.type?.name === 'FaultReportButton' && n.props?.fault?.reportable === true);
    if (status.fault?.reportable) {
      assert.ok(btns.length >= 1);
      const renderedBtn = r.mount(btns[0].type, btns[0].props);
      const innerBtn = r.find(renderedBtn, (n) => n.props?.onClick && r.textOf(n) === '报告问题')[0];
      assert.ok(innerBtn);
      innerBtn.props.onClick();
    } else {
      assert.equal(btns.length, 0, JSON.stringify(status));
    }
  }
  assert.equal(reported.length, 1);
  assert.equal(reported[0].tool, 'desktop_school_login');

  const bbStatus = state => ({ state: 'connected', blackboard: { state, message: 'BB 后台诊断文字' } });
  for (const state of ['expired', 'pending', 'mfa']) {
    const tree = runner.mount(SchoolAccountDialog, { open: true, schoolStatus: bbStatus(state) });
    assert.doesNotMatch(runner.textOf(tree), /BB 后台诊断文字/);
    assert.equal(runner.textOf(tree).includes('打开 Blackboard 验证窗口'), state === 'mfa');
  }

  // 2. PluginInfoDrawer shows 报告问题 on check.fault / job.fault
  const drawerCode = await bundleClientModule('src/client/PluginInfoDrawer.jsx');
  const drawerReports = [];
  const dRunner = createHookRunner();
  const { PluginInfoDrawer } = runBundled(drawerCode, dRunner.react, {
    fetch: async (_u, init) => {
      const { op } = JSON.parse(init.body);
      if (op === 'plugin-info') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            value: {
              version: '0.4.1',
              updateJob: { state: 'failed', message: '下载失败', fault: { category: 'update', code: 'update_download_failed', reportable: true } }
            }
          })
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          value: {
            currentVersion: '0.4.1',
            error: '检查更新失败',
            fault: { category: 'update', code: 'update_check_failed', reportable: true }
          }
        })
      };
    }
  });
  let drawerTree = dRunner.mount(PluginInfoDrawer, { onReportFault: (tool, fault) => drawerReports.push({ tool, fault }) });
  await dRunner.flushEffects();
  await dRunner.settle();
  drawerTree = dRunner.render(PluginInfoDrawer, { onReportFault: (tool, fault) => drawerReports.push({ tool, fault }) });
  const drawerBtns = dRunner.find(drawerTree, (n) => n.type?.name === 'FaultReportButton' && n.props?.fault?.reportable === true);
  assert.ok(drawerBtns.length >= 1);
  const renderedDrawerBtn = dRunner.mount(drawerBtns[0].type, drawerBtns[0].props);
  const clickDrawerBtn = dRunner.find(renderedDrawerBtn, (n) => n.props?.onClick && dRunner.textOf(n) === '报告问题')[0];
  clickDrawerBtn.props.onClick();
  assert.equal(drawerReports[0].tool, 'desktop_updater');

});

// Tool cards nest function components, so a card is only readable after every
// component element in the tree has been invoked with its props.
function renderCardTree(runner, Component, props, rerender = false) {
  const expand = (node) => {
    if (Array.isArray(node)) return node.map(expand);
    if (!node || typeof node !== 'object') return node;
    if (typeof node.type === 'function') return expand(node.type({ ...node.props, children: node.children }));
    return { ...node, children: expand(node.children) };
  };
  return expand((rerender ? runner.render : runner.mount)(Component, props));
}

const CHECK_ICON_PATH = 'M5 12l5 5L20 7';

async function loadToolCards(runner) {
  const code = await bundleClientModule('src/client/ToolCards.jsx');
  return runBundled(code, runner.react, {
    window: { addEventListener() {}, removeEventListener() {} },
    document: { addEventListener() {}, removeEventListener() {} }
  });
}

test('the agenda card surfaces incomplete sources, paging, and empty or error states', async () => {
  const runner = createHookRunner();
  const { PlannerToolCard } = await loadToolCards(runner);
  const card = (tool, result, args = {}) => ({
    toolName: `mcp__ustc_campus__${tool}`,
    phase: 'result',
    block: { args: JSON.stringify(args), result }
  });
  const render = (props, rerender = false) => renderCardTree(runner, PlannerToolCard, props, rerender);
  const titleOf = (tree) => runner.textOf(runner.find(tree, (n) => n.props?.className === 'uc-tool-title')[0]);
  const fetchedAt = Date.UTC(2026, 11, 13, 4, 0); // 12-13 12:00 in Asia/Shanghai

  // 1. campus_agenda: incomplete sources, time/status per row, review link, paging and expand.
  const agendaItems = [{ title: '线性代数作业', kind: 'assignment', source: 'Blackboard', courseTitle: '线性代数', date: '2026-12-15', startTime: '23:59', status: '待提交' }];
  agendaItems.push(...Array.from({ length: 8 }, (_, i) => ({
    title: `课程 ${i + 1}`, kind: 'course', source: '教务课表', date: '2026-12-14', startTime: '08:00', endTime: '09:40', location: '一教'
  })));
  const agendaProps = card('campus_agenda', {
    state: 'partial', complete: false, from: '2026-12-14', through: '2026-12-20',
    message: '课表未完整核对，结果仅供参考。',
    sources: [
      { name: '课表', complete: false, fetchedAt },
      { name: '考试', complete: true, fetchedAt: null }
    ],
    items: agendaItems, total: 30, offset: 0, truncated: true, nextOffset: 25,
    review: { kind: 'local', label: '打开本地日历', url: 'https://ustc-campus.invalid/result?date=2026-12-14' }
  }, { from: '2026-12-14', through: '2026-12-20' });
  let tree = render(agendaProps);
  assert.equal(titleOf(tree), '综合日程');
  let text = runner.textOf(tree);
  assert.match(text, /课表未完整核对，结果仅供参考。/);
  assert.match(text, /课表未完整 · 12-13 12:00/);
  assert.doesNotMatch(text, /考试未完整/);
  assert.match(text, /2026-12-14 至 2026-12-20/);
  assert.match(text, /08:00–09:40 · 一教 · 教务课表/);
  assert.match(text, /截止 23:59 · Blackboard/);
  assert.match(text, /待提交/);
  assert.match(text, /打开本地日历/);
  assert.match(text, /显示第 1–9 项，共 30 项；其余 21 项未返回，可让 AI 从第 26 项继续查询/);
  assert.doesNotMatch(text, /课程 7/);
  runner.find(tree, (n) => n.type === 'button' && runner.textOf(n) === '查看全部 9 项')[0].props.onClick();
  tree = render(agendaProps, true);
  assert.match(runner.textOf(tree), /课程 8/);
  assert.match(runner.textOf(tree), /收起/);

  const secondPage = render(card('campus_agenda', {
    state: 'ok', complete: true, from: '2026-12-14', through: '2026-12-20',
    items: agendaItems.slice(0, 2), total: 30, offset: 25, truncated: false, nextOffset: null
  }));
  text = runner.textOf(secondPage);
  assert.match(text, /显示第 26–27 项，共 30 项/);
  assert.doesNotMatch(text, /未返回/);

  // 2. Unusable states, tool errors and the loading shell.
  const notConnected = render(card('campus_agenda', { state: 'not_connected', complete: false, message: '请先登录学校账号。' }));
  text = runner.textOf(notConnected);
  assert.equal(titleOf(notConnected), '综合日程');
  assert.match(text, /未登录/);
  assert.match(text, /请先登录学校账号。/);

  const invalid = render(card('campus_agenda', { state: 'invalid', message: '结束日期须不早于开始日期。' }));
  text = runner.textOf(invalid);
  assert.match(text, /参数有误/);
  assert.match(text, /结束日期须不早于开始日期。/);

  const unavailable = render(card('campus_agenda', { state: 'unavailable', complete: false }));
  assert.match(runner.textOf(unavailable), /暂时无法查询，请确认已登录学校账号后重试。/);

  const failed = render({
    toolName: 'mcp__ustc_campus__campus_agenda',
    phase: 'result',
    block: { isError: true, content: [{ type: 'text', text: '网络超时' }] }
  });
  text = runner.textOf(failed);
  assert.equal(titleOf(failed), '综合日程');
  assert.match(text, /异常/);
  assert.match(text, /网络超时/);

  const loading = render({ toolName: 'mcp__ustc_campus__campus_agenda', phase: 'preparing', block: { args: '{}' } });
  assert.equal(titleOf(loading), '正在汇总日程…');
  assert.equal(runner.find(loading, (n) => n.props?.role === 'progressbar').length, 1);
});

test('library and youth receipts keep their official details, and only a verified write gets a tick', async () => {
  const runner = createHookRunner();
  const { ReceiptToolCard } = await loadToolCards(runner);
  const render = (toolName, result) => renderCardTree(runner, ReceiptToolCard, {
    toolName: `mcp__ustc_campus__${toolName}`,
    phase: 'result',
    block: { result }
  });
  const titleOf = (tree) => runner.textOf(runner.find(tree, (n) => n.props?.className === 'uc-tool-title')[0]);
  const ticks = (tree) => runner.find(tree, (n) => n.props?.d === CHECK_ICON_PATH).length;

  const bb = render('bb_submit_assignment', { state:'uncertain', assignment:{title:'实验一'},
    review:{url:'https://www.bb.ustc.edu.cn/',label:'查看官方记录'} });
  assert.match(runner.textOf(bb), /待核实/);
  assert.match(runner.textOf(bb), /实验一/);
  assert.match(runner.textOf(bb), /查看官方记录/);
  assert.equal(ticks(bb), 0);
  const booked = render('campus_submit_library_booking', {
    state: 'verified', planId: 'p1', message: '预约已在官方记录中核实成功。',
    plan: { planId: 'p1', resource: { devName: '东区研讨室 201' }, begin: '2026-12-14 14:00', end: '2026-12-14 16:00' },
    reservation: { id: 'R-1001' },
    review: { kind: 'official_portal', label: '打开西区图书馆预约系统', url: 'https://ic.lib.ustc.edu.cn/' }
  });
  let text = runner.textOf(booked);
  assert.equal(titleOf(booked), '西区图书馆预约回执');
  assert.match(text, /已核验/);
  assert.match(text, /空间：东区研讨室 201/);
  assert.match(text, /时段：2026-12-14 14:00 – 2026-12-14 16:00/);
  assert.match(text, /官方记录编号：R-1001/);
  assert.match(text, /打开西区图书馆预约系统/);
  assert.equal(ticks(booked), 1);

  // An unverified write must not be presented as an official record.
  const viewed = render('campus_submit_youth_work', {state:'view', canEdit:true, existing:{worksName:'冬日', filenames:['冬.pdf']}});
  assert.match(runner.textOf(viewed), /只读查看.*冬日.*冬.pdf.*可申请修改/s);
  assert.equal(ticks(viewed), 0);
  const editing = render('campus_submit_youth_work', {state:'uncertain', mode:'edit', message:'请核对状态'});
  assert.match(runner.textOf(editing), /待核实.*请核对状态.*覆盖并重新提交/s);
  assert.equal(ticks(editing), 0);
  const official = 'https://young.ustc.edu.cn/login/group1/M00/aa/11/notice.jpg';
  const signup = render('youth_request_enroll', {state:'ready', plan:{title:'征集'}, instructionImages:[official,'https://example.org/a.jpg',official+'?private=1']});
  assert.deepEqual(runner.find(signup, n => n.type === 'img').map(n => n.props.src), [official]);
  const enrolled = render('campus_submit_youth_action', {
    state: 'uncertain', planId: 'y1', message: '报名状态暂未核实，请先查询本人报名记录。',
    plan: { planId: 'y1', title: '新年音乐会', action: 'enroll', holdStart: '2026-12-18 19:00', enrollmentRatio: '1/20', unit: 'team' }
  });
  text = runner.textOf(enrolled);
  assert.equal(titleOf(enrolled), '第二课堂报名/取消回执');
  assert.match(text, /待核实/);
  assert.match(text, /活动：新年音乐会/);
  assert.match(text, /操作：报名二课/);
  assert.match(text, /时间：2026-12-18 19:00/);
  assert.match(text, /队数：1\/20/);
  assert.equal(ticks(enrolled), 0);
});

test('BB dialog shows only the linked assignment, submits the chosen files directly, and refreshes the agenda', async () => {
  const runner = createHookRunner();
  const code = await bundleClientModule('src/client/DeepLinkDialogs.jsx', 'export { subscribeAgendaRefresh } from "./api.mjs";');
  const bbId = '11111111-2222-3333-4444-555555555555';
  const assignment = {
    courseId: '_1_1', contentId: '_2_1', title: '实验报告',
    reviewUrl: 'https://www.bb.ustc.edu.cn/webapps/assignment/uploadAssignment?course_id=_1_1&content_id=_2_1&mode=view'
  };
  const file = { name: 'lab.pdf', size: 2048 };
  const form = {
    fields: [['id',bbId], ['files', file], ['comment', '老师好'], ['resubmit', 'on']],
    elements: { namedItem: (name) => (name === 'files' ? { files: [file] } : null) }
  };
  const jsonCalls = [];
  const uploads = [];
  let uploadResult = { state: 'submitted', message: '已提交到 Blackboard。', assignment };
  class FormDataStub {
    constructor(source) { this.fields = [...source.fields]; }
    set(name, value) { this.fields = this.fields.filter(([key]) => key !== name); this.fields.push([name, value]); }
    get(name) { return this.fields.find(([key]) => key === name)?.[1] ?? null; }
    getAll(name) { return this.fields.filter(([key]) => key === name).map(([, value]) => value); }
  }
  const fetch = async (_url, init) => {
    if (typeof init.body === 'string') {
      jsonCalls.push(JSON.parse(init.body));
      return {
        ok: true,
        status: 200,
        json: async () => ({ value: [
          { id: 'other-request', assignment: { title: '另一份作业' }, busy: false },
          { id: bbId, assignment, busy: false }
        ] })
      };
    }
    uploads.push(init.body);
    return { ok: true, status: 200, json: async () => ({ value: uploadResult }) };
  };
  const { BbUploadDialog, subscribeAgendaRefresh } = runBundled(code, runner.react, {
    fetch,
    FormData: FormDataStub,
    window: { addEventListener() {}, removeEventListener() {} },
    document: { addEventListener() {}, removeEventListener() {} }
  });

  let refreshes = 0;
  const unsubscribe = subscribeAgendaRefresh(() => { refreshes += 1; });
  const openDialog = async (dialogProps) => {
    runner.mount(BbUploadDialog, dialogProps);
    await runner.flushEffects();
    await runner.settle();
    return runner.render(BbUploadDialog, dialogProps);
  };
  const submit = async (tree, dialogProps) => {
    runner.find(tree, (n) => n.type === 'form')[0].props.onSubmit({ preventDefault() {}, currentTarget: form });
    await runner.settle();
    return runner.render(BbUploadDialog, dialogProps);
  };
  const forms = (tree) => runner.find(tree, (n) => n.type === 'form').length;
  const props = { open: true, bbId, onClose() {}, onReportFault() {} };

  try {
    let tree = await openDialog(props);
    let text = runner.textOf(tree);
    assert.deepEqual(jsonCalls.map((call) => call.op), ['bb-requests']);
    assert.match(text, /实验报告/);
    assert.doesNotMatch(text, /另一份作业/);
    assert.match(text, /确认提交到 Blackboard/);
    assert.equal(runner.find(tree, (n) => n.type === 'input' && n.props.name === 'files').length, 1);

    tree = await submit(tree, props);
    assert.equal(uploads.length, 1);
    assert.equal(uploads[0].get('id'), bbId);
    assert.deepEqual(uploads[0].getAll('files'), [file]);
    assert.equal(uploads[0].get('comment'), '老师好');
    assert.equal(uploads[0].get('resubmit'), 'on');
    assert.equal(uploads[0].get('allowLate'), null);
    text = runner.textOf(tree);
    assert.match(text, /已提交到 Blackboard。/);
    assert.equal(forms(tree), 0, 'a submitted request must not offer a second submission');
    assert.equal(refreshes, 1);
    assert.deepEqual(jsonCalls.map((call) => call.op), ['bb-requests'], 'the result must not be replaced by a reloaded list');

    uploadResult = { state: 'uncertain', message: '提交状态未核实，请到 Blackboard 查看，不要重复提交。', assignment };
    tree = await submit(await openDialog(props), props);
    assert.match(runner.textOf(tree), /不要重复提交/);
    assert.equal(forms(tree), 0, 'an uncertain submission must not be retried from the dialog');
    assert.equal(refreshes, 1);

    uploadResult = { state: 'stopped_before_write', message: '提交请求未发出。', assignment };
    tree = await submit(await openDialog(props), props);
    assert.match(runner.textOf(tree), /提交请求未发出。/);
    assert.equal(forms(tree), 0, 'the one-time confirmation has been consumed');
    assert.equal(refreshes, 1);

    tree = await openDialog({ ...props, bbId: 'expired-request' });
    assert.match(runner.textOf(tree), /此作业请求已过期或不存在。/);
    assert.equal(forms(tree), 0);
  } finally {
    unsubscribe();
  }
});

test('desktop diagnosis sends only allowed fault metadata to a fresh conversation', async () => {
  const { openFaultDiagnosis } = await import('../src/client/fault-diagnosis.mjs');
  const opened = [], messages = [];
  let nextId = 0, accept = true;
  const ctx = {
    sessions: {
      async create(options) {
        assert.equal(options, undefined, 'do not reuse an existing chat or draft');
        return `diagnosis-${++nextId}`;
      },
      using: async (id, _options, run) => run({ binding: { session: {
        async prompt(content, mode) {
          messages.push({ id, content, mode });
          return { ok: accept };
        }
      } } })
    },
    uiWorkspace: { openSession: id => opened.push(id) }
  };
  const fault = { reportable: true, category: 'uncertain', code: 'private_code', message: 'private_raw_error' };
  await openFaultDiagnosis(ctx, 'arbitrary_tool_with_user_data', fault);
  await openFaultDiagnosis(ctx, 'desktop_bb_upload', { ...fault, category: 'arbitrary_private_value' });
  await openFaultDiagnosis(ctx, 'desktop_bb_upload', { ...fault, reportable: false });
  await openFaultDiagnosis(ctx, 'desktop_bb_upload', fault);
  await openFaultDiagnosis(ctx, 'desktop_updater', { ...fault, category: 'update' });
  assert.deepEqual(opened, ['diagnosis-1', 'diagnosis-2']);
  assert.deepEqual(messages.map(item => [item.id, item.mode]), [['diagnosis-1', 'queue'], ['diagnosis-2', 'queue']]);
  const [{ type, text }] = messages[0].content;
  assert.equal(type, 'text');
  assert.match(text, /desktop_bb_upload.*uncertain/);
  assert.match(text, /核对官方记录，不要重交/);
  assert.match(text, /我同意后才可调用 campus_report_issue/);
  assert.doesNotMatch(text, /private_code|private_raw_error/);
  accept = false;
  await assert.rejects(openFaultDiagnosis(ctx, 'desktop_updater', { ...fault, category: 'update' }));
  assert.deepEqual(opened, ['diagnosis-1', 'diagnosis-2'], 'do not switch to an empty chat when the prompt is rejected');
});

function createAgendaRunner() {
  let hooks = [];
  let effectSlots = new Map();
  let pendingEffects = [];
  let cursor = 0;
  const sameDeps = (a, b) => Array.isArray(a) && Array.isArray(b)
    && a.length === b.length && a.every((value, index) => Object.is(value, b[index]));
  const makeElement = () => ({
    clientHeight: 0,
    scrollTop: 0,
    addEventListener() {},
    removeEventListener() {},
    getBoundingClientRect: () => ({ top: 0, height: 0, left: 0, right: 0, bottom: 0, width: 0 }),
    querySelector: () => null,
    querySelectorAll: () => [],
    focus() {}
  });
  const attachRef = (props) => {
    const ref = props?.ref;
    if (!ref) return;
    const element = makeElement();
    if (typeof ref === 'function') ref(element);
    else ref.current = element;
  };
  const react = {
    Fragment: 'Fragment',
    Component: class Component { constructor(props) { this.props = props; } },
    createElement: (type, props, ...children) => {
      attachRef(props);
      return { type, props: props ?? {}, children: children.flat() };
    },
    jsx: (type, props) => {
      attachRef(props);
      return { type, props: props ?? {}, children: [].concat(props?.children ?? []) };
    },
    jsxs: (type, props) => {
      attachRef(props);
      return { type, props: props ?? {}, children: [].concat(props?.children ?? []) };
    },
    useState: (init) => {
      const index = cursor++;
      if (!(index in hooks)) hooks[index] = { value: typeof init === 'function' ? init() : init };
      const cell = hooks[index];
      return [cell.value, (next) => { cell.value = typeof next === 'function' ? next(cell.value) : next; }];
    },
    useRef: (init) => {
      const index = cursor++;
      if (!(index in hooks)) hooks[index] = { current: init };
      return hooks[index];
    },
    useMemo: (fn, deps) => {
      const index = cursor++;
      const previous = hooks[index];
      if (previous && sameDeps(previous.deps, deps)) return previous.value;
      const value = fn();
      hooks[index] = { deps, value };
      return value;
    },
    useCallback: (fn, deps) => {
      const index = cursor++;
      const previous = hooks[index];
      if (previous && sameDeps(previous.deps, deps)) return previous.value;
      hooks[index] = { deps, value: fn };
      return fn;
    },
    useEffect: (fn, deps) => { pendingEffects.push({ index: cursor++, fn, deps }); },
    useLayoutEffect: (fn, deps) => { pendingEffects.push({ index: cursor++, fn, deps }); },
    useId: () => {
      const index = cursor++;
      if (!(index in hooks)) hooks[index] = { value: `agenda-${index}` };
      return hooks[index].value;
    }
  };
  const find = (node, predicate, found = []) => {
    if (Array.isArray(node)) { node.forEach((child) => find(child, predicate, found)); return found; }
    if (!node || typeof node !== 'object') return found;
    if (predicate(node)) found.push(node);
    find(node.children, predicate, found);
    find(node.props?.footer, predicate, found);
    find(node.props?.action, predicate, found);
    find(node.props?.badge, predicate, found);
    return found;
  };
  const textOf = (node) => {
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (Array.isArray(node)) return node.map(textOf).join('');
    if (!node || typeof node !== 'object') return '';
    return [
      textOf(node.children),
      textOf(node.props?.footer),
      textOf(node.props?.action),
      textOf(node.props?.badge),
      typeof node.props?.content === 'string' ? node.props.content : ''
    ].join('');
  };
  const render = (Component, props) => {
    cursor = 0;
    pendingEffects = [];
    return Component(props);
  };
  return {
    react,
    mount: (Component, props) => {
      hooks = [];
      effectSlots = new Map();
      pendingEffects = [];
      return render(Component, props);
    },
    render,
    flushEffects: async () => {
      const queue = pendingEffects;
      pendingEffects = [];
      for (const { index, fn, deps } of queue) {
        const previous = effectSlots.get(index);
        if (previous && sameDeps(previous.deps, deps)) continue;
        if (typeof previous?.cleanup === 'function') previous.cleanup();
        const cleanup = await fn();
        effectSlots.set(index, { deps, cleanup: typeof cleanup === 'function' ? cleanup : null });
      }
    },
    unmount: () => {
      for (const slot of effectSlots.values()) {
        if (typeof slot.cleanup === 'function') slot.cleanup();
      }
      effectSlots.clear();
      pendingEffects = [];
      hooks = [];
    },
    find,
    textOf,
    settle: () => new Promise((resolve) => setTimeout(resolve, 0))
  };
}

function createAgendaEventTarget(extra = {}) {
  const listeners = new Map();
  return {
    ...extra,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatch(type) {
      for (const fn of [...(listeners.get(type) ?? [])]) fn();
    }
  };
}

async function setupAgendaHarness(tasks, startNow = Date.parse('2026-12-15T12:00:00+08:00'), assignments = []) {
  let now = startNow;
  class FixedDate extends Date {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  }
  const runner = createAgendaRunner();
  const calls = [];
  const timeouts = new Map();
  const clearedTimeouts = [];
  const intervals = new Map();
  const snackbars = [];
  const windowEvents = createAgendaEventTarget();
  const documentEvents = createAgendaEventTarget({ hidden: false });
  let timerId = 0;
  const agendaCode = await bundleClientModule('src/client/AgendaView.jsx');
  const { AgendaView } = runBundled(agendaCode, runner.react, {
    Date: FixedDate,
    fetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      calls.push(body);
      if (body.op !== 'agenda') throw new Error(`unexpected op: ${body.op}`);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          value: {
            from: body.data.from,
            through: body.data.through,
            timezone: 'Asia/Shanghai',
            imported: [],
            entries: [],
            unscheduled: [],
            truncated: false,
            warnings: [],
            demoAvailable: false,
            demoActive: false,
            accountState: 'signed_out',
            localTasks: [],
            youth: { state: 'ok', complete: true, verifiedCount: 0, tasks },
            assignments: { state: 'ok', complete: true, open: assignments, completed: [] },
            reservations: { count: 0, complete: true },
            freshness: {
              school: { at: 0, stale: false },
              exams: { at: 0, stale: false },
              youth: { at: 0, stale: false },
              reservations: { at: 0, stale: false },
              assignments: { at: 0, stale: false }
            },
            syncing: false,
            stale: false,
            cachedAt: null
          }
        })
      };
    },
    window: windowEvents,
    document: documentEvents,
    ResizeObserver: class ResizeObserver { observe() {} disconnect() {} },
    requestAnimationFrame: () => 0,
    cancelAnimationFrame() {},
    setTimeout: (fn, delay = 0) => {
      const id = ++timerId;
      timeouts.set(id, { id, fn, delay });
      return id;
    },
    clearTimeout: (id) => {
      clearedTimeouts.push(id);
      timeouts.delete(id);
    },
    setInterval: (fn, delay = 0) => {
      const id = ++timerId;
      intervals.set(id, { id, fn, delay });
      return id;
    },
    clearInterval: (id) => { intervals.delete(id); }
  });
  const props = {
    active: true,
    accountVersion: 1,
    schoolStatus: { state: 'signed_out' },
    recoveryVersion: 0,
    focusTarget: null,
    onOpenSchoolDialog() {},
    onSchoolStateHint() {},
    onShowSnackbar: (entry) => snackbars.push(entry),
    onReportFault() {},
    onFocusHandled() {}
  };
  let tree = runner.mount(AgendaView, props);
  await runner.flushEffects();
  await runner.settle();
  tree = runner.render(AgendaView, props);
  await runner.flushEffects();
  await runner.settle();
  tree = runner.render(AgendaView, props);
  const fireNearestTimeout = (at) => {
    const pending = [...timeouts.values()];
    assert.equal(pending.length, 1, 'expected exactly one expiry timer');
    const timer = pending[0];
    timeouts.delete(timer.id);
    if (at !== undefined) now = at;
    timer.fn();
    return timer;
  };
  return {
    AgendaView,
    runner,
    props,
    calls,
    timeouts,
    clearedTimeouts,
    intervals,
    snackbars,
    windowEvents,
    documentEvents,
    fireNearestTimeout,
    setNow(value) { now = value; },
    render: () => {
      tree = runner.render(AgendaView, props);
      return tree;
    }
  };
}

test('周历首屏按北京时间显示 BB 白天和深夜截止，跨周作业不混入', async () => {
  const rows = ['15T12:30','20T23:59','21T00:00'].map((stamp,i) => ({
    id:`bb_1:${i}`, kind:'assignment', title:`报告${i}`, date:`2026-12-${stamp.slice(0,2)}`,
    time:stamp.slice(3), dueAt:`2026-12-${stamp}:00+08:00`
  }));
  const h = await setupAgendaHarness([], undefined, rows);
  const buttons = h.runner.find(h.render(), n => n.type === 'button' && n.props['data-kind'] === 'assignment');
  assert.equal(buttons.length,2);
  const late = buttons.find(n => h.runner.textOf(n).includes('23:59'));
  assert.match(late.props.className,/uc-pin-chip/);
  assert.match(late.props['aria-label'],/报告1.*2026-12-20/);
  assert.ok(buttons.some(n => h.runner.textOf(n).includes('12:30')));
  h.runner.unmount();
});
test('AgendaView projects youth work at its real cutoff, keeps cross-week tasks and history, and hides it on the timer without refetching', async () => {
  const now = Date.parse('2026-12-15T12:00:00+08:00');
  const common = {
    kind: 'task',
    source: '青春科大 · 二课作品',
    youthWork: true,
    deadlineLabel: '作品截止',
    submissionOpen: true,
    done: false
  };
  const tasks = [
    { ...common, id: 'youth_before', title: '截止前作品', date: '2026-12-15',
      start: Date.parse('2026-12-15T11:59:00+08:00'), workCutoff: Date.parse('2026-12-15T11:59:00+08:00') },
    { ...common, id: 'youth_exact', title: '整点截止作品', date: '2026-12-15',
      start: Date.parse('2026-12-15T12:00:00+08:00'), workCutoff: Date.parse('2026-12-15T12:00:00+08:00') },
    { ...common, id: 'youth_soon', title: '一分钟待交作品', date: '2026-12-15',
      start: Date.parse('2026-12-15T12:01:00+08:00'), workCutoff: Date.parse('2026-12-15T12:01:00+08:00') },
    { ...common, id: 'youth_nextweek', title: '跨周待交作品', date: '2026-12-21',
      start: Date.parse('2026-12-21T12:01:00+08:00'), workCutoff: Date.parse('2026-12-21T12:01:00+08:00') },
    { id: 'youth_legacy', title: '旧缓存截止作品', kind: 'task', source: '青春科大 · 二课作品',
      youthWork: true, deadlineLabel: '作品截止', date: '2026-12-15',
      start: Date.parse('2026-12-15T11:59:00+08:00'), done: false },
    { ...common, id: 'youth_done', title: '已交过期作品', date: '2026-12-14',
      start: Date.parse('2026-12-14T11:59:00+08:00'), workCutoff: Date.parse('2026-12-14T11:59:00+08:00'),
      done: true, doneReason: 'submitted', completedAt: now - 3_600_000 },
    { id: 'youth_closed', title: '活动结束已关闭', kind: 'task', source: '青春科大 · 二课作品',
      youthWork: true, deadlineLabel: '活动结束', date: '2026-12-14',
      start: Date.parse('2026-12-14T12:00:00+08:00'), submissionOpen: false, done: false },
    { id: 'youth_open', title: '活动结束仍开放', kind: 'task', source: '青春科大 · 二课作品',
      youthWork: true, deadlineLabel: '活动结束', date: '2026-12-14',
      start: Date.parse('2026-12-14T12:00:00+08:00'), submissionOpen: true, done: false },
    { id: 'youth_unknown', title: '活动结束未明确', kind: 'task', source: '青春科大 · 二课作品',
      youthWork: true, deadlineLabel: '活动结束', date: '2026-12-14',
      start: Date.parse('2026-12-14T12:00:00+08:00'), done: false }
  ];
  const h = await setupAgendaHarness(tasks, now);
  let tree = h.render();
  const initial = h.runner.textOf(tree);
  assert.doesNotMatch(initial, /截止前作品|整点截止作品|旧缓存截止作品|活动结束已关闭/);
  assert.doesNotMatch(initial, /已交过期作品/);
  assert.match(initial, /一分钟待交作品/);
  assert.match(initial, /跨周待交作品/);
  assert.match(initial, /活动结束仍开放/);
  assert.match(initial, /活动结束未明确/);
  assert.equal(h.calls.filter((call) => call.op === 'agenda').length, 1);

  const calendarBlocks = h.runner.find(tree, (node) =>
    node.type === 'button' && String(node.props?.className ?? '').includes('uc-event-block'));
  assert.ok(calendarBlocks.some((block) => h.runner.textOf(block).includes('一分钟待交作品')));
  assert.equal(calendarBlocks.some((block) => /截止前作品|整点截止作品/.test(h.runner.textOf(block))), false);

  const timer = h.fireNearestTimeout(Date.parse('2026-12-15T12:01:00+08:00'));
  assert.equal(timer.delay, 60_000, 'timer targets the nearest cutoff');
  tree = h.runner.render(h.AgendaView, h.props);
  await h.runner.flushEffects();
  await h.runner.settle();
  tree = h.runner.render(h.AgendaView, h.props);
  const afterExpiry = h.runner.textOf(tree);
  assert.doesNotMatch(afterExpiry, /一分钟待交作品/);
  assert.match(afterExpiry, /跨周待交作品/);
  assert.equal(h.calls.filter((call) => call.op === 'agenda').length, 1, 'expiry must not refetch school data');
  const remaining = [...h.timeouts.values()];
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].delay, Date.parse('2026-12-21T12:01:00+08:00') - Date.parse('2026-12-15T12:01:00+08:00'));

  const completedTab = h.runner.find(tree, (node) =>
    node.type === 'button' && node.props?.role === 'tab' && h.runner.textOf(node).includes('已完成'))[0];
  assert.ok(completedTab);
  completedTab.props.onClick();
  tree = h.runner.render(h.AgendaView, h.props);
  const completed = h.runner.textOf(tree);
  assert.match(completed, /已交过期作品/);
  assert.doesNotMatch(completed, /一分钟待交作品/);
  h.runner.unmount();
});

test('AgendaView refreshes expiry from the minute clock, focus and visibility without extra requests for the clock tick', async () => {
  const start = Date.parse('2026-12-15T12:00:00+08:00');
  const common = {
    kind: 'task',
    source: '青春科大 · 二课作品',
    youthWork: true,
    deadlineLabel: '作品截止',
    submissionOpen: true,
    done: false,
    date: '2026-12-15'
  };
  const tasks = [
    { ...common, id: 'youth_a', title: '半小时作品', start: Date.parse('2026-12-15T12:30:00+08:00'), workCutoff: Date.parse('2026-12-15T12:30:00+08:00') },
    { ...common, id: 'youth_b', title: '一小时后作品', start: Date.parse('2026-12-15T13:00:00+08:00'), workCutoff: Date.parse('2026-12-15T13:00:00+08:00') },
    { ...common, id: 'youth_c', title: '两小时后作品', start: Date.parse('2026-12-15T14:00:00+08:00'), workCutoff: Date.parse('2026-12-15T14:00:00+08:00') }
  ];
  const h = await setupAgendaHarness(tasks, start);
  let tree = h.render();
  assert.match(h.runner.textOf(tree), /半小时作品/);
  assert.match(h.runner.textOf(tree), /一小时后作品/);
  assert.match(h.runner.textOf(tree), /两小时后作品/);
  const fetchCount = () => h.calls.filter((call) => call.op === 'agenda').length;
  assert.equal(fetchCount(), 1);

  h.setNow(Date.parse('2026-12-15T12:31:00+08:00'));
  const minuteTimer = [...h.intervals.values()].find((item) => item.delay === 60_000);
  assert.ok(minuteTimer, 'the 60s clock interval is registered');
  minuteTimer.fn();
  tree = h.render();
  assert.doesNotMatch(h.runner.textOf(tree), /半小时作品/);
  assert.match(h.runner.textOf(tree), /一小时后作品/);
  assert.equal(fetchCount(), 1, 'minute clock refresh is projection-only');
  await h.runner.flushEffects();
  assert.equal([...h.timeouts.values()].length, 1);

  h.setNow(Date.parse('2026-12-15T13:01:00+08:00'));
  h.windowEvents.dispatch('focus');
  await h.runner.settle();
  tree = h.render();
  assert.doesNotMatch(h.runner.textOf(tree), /一小时后作品/);
  assert.match(h.runner.textOf(tree), /两小时后作品/);
  assert.equal(fetchCount(), 2, 'focus refreshes expiry and reads agenda');

  h.setNow(Date.parse('2026-12-15T14:01:00+08:00'));
  h.documentEvents.hidden = true;
  h.documentEvents.dispatch('visibilitychange');
  await h.runner.settle();
  tree = h.render();
  assert.match(h.runner.textOf(tree), /两小时后作品/);
  assert.equal(fetchCount(), 2, 'hidden visibility change does not refresh');

  h.documentEvents.hidden = false;
  h.documentEvents.dispatch('visibilitychange');
  await h.runner.settle();
  tree = h.render();
  assert.doesNotMatch(h.runner.textOf(tree), /两小时后作品/);
  assert.equal(fetchCount(), 3, 'visible visibility change refreshes expiry and reads agenda');
  h.runner.unmount();
});

test('AgendaView caps long expiry timers and clears/reschedules them on account switch and unmount', async () => {
  const far = Date.parse('2098-01-01T12:00:00+08:00');
  const tasks = [{
    id: 'youth_far', title: '远期作品', kind: 'task', source: '青春科大 · 二课作品',
    youthWork: true, deadlineLabel: '作品截止', date: '2098-01-01',
    start: far, workCutoff: far, submissionOpen: true, done: false
  }];
  const h = await setupAgendaHarness(tasks);
  const initialTimers = [...h.timeouts.values()];
  assert.equal(initialTimers.length, 1);
  assert.equal(initialTimers[0].delay, 2_147_483_647, 'long delays stay within the setTimeout cap');
  const firstId = initialTimers[0].id;

  const nextProps = { ...h.props, accountVersion: 2 };
  h.runner.render(h.AgendaView, nextProps);
  await h.runner.flushEffects();
  await h.runner.settle();
  h.runner.render(h.AgendaView, nextProps);
  await h.runner.flushEffects();
  await h.runner.settle();
  h.runner.render(h.AgendaView, nextProps);
  assert.ok(h.clearedTimeouts.includes(firstId), 'account switch clears the old expiry timer');
  const switchedTimers = [...h.timeouts.values()];
  assert.equal(switchedTimers.length, 1);
  assert.equal(switchedTimers[0].delay, 2_147_483_647);
  assert.notEqual(switchedTimers[0].id, firstId);

  const switchedId = switchedTimers[0].id;
  h.runner.unmount();
  assert.equal([...h.timeouts.values()].length, 0);
  assert.ok(h.clearedTimeouts.includes(switchedId), 'unmount clears the expiry timer');
  const callsBefore = h.calls.length;
  h.windowEvents.dispatch('focus');
  await h.runner.settle();
  assert.equal(h.calls.length, callsBefore, 'unmounted agenda no longer listens to focus');
});

test('AgendaView closes open youth-work detail and submission confirmation at the cutoff', async () => {
  const start = Date.parse('2026-12-15T12:00:00+08:00');
  const firstCutoff = Date.parse('2026-12-15T12:01:00+08:00');
  const secondCutoff = Date.parse('2026-12-15T12:02:00+08:00');
  const common = {
    kind: 'task',
    source: '青春科大 · 二课作品',
    youthWork: true,
    deadlineLabel: '作品截止',
    submissionOpen: true,
    done: false,
    date: '2026-12-15'
  };
  const tasks = [
    { ...common, id: 'youth_first', title: '先截止作品', start: firstCutoff, workCutoff: firstCutoff },
    { ...common, id: 'youth_second', title: '后截止作品', start: secondCutoff, workCutoff: secondCutoff }
  ];
  const h = await setupAgendaHarness(tasks, start);
  let tree = h.render();
  const titleButton = (title) => h.runner.find(tree, (node) =>
    node.type === 'button' && node.props?.className === 'uc-task-title-btn' && h.runner.textOf(node) === title)[0];
  const detailDialog = () => h.runner.find(tree, (node) =>
    typeof node.type === 'function' && node.props?.target !== undefined && typeof node.props?.onSubmitWork === 'function')[0];
  const workDialog = () => h.runner.find(tree, (node) =>
    typeof node.type === 'function' && 'item' in (node.props ?? {}) && typeof node.props?.onVerified === 'function')[0];

  titleButton('先截止作品').props.onClick();
  tree = h.runner.render(h.AgendaView, h.props);
  assert.equal(detailDialog().props.target?.item?.title, '先截止作品');
  detailDialog().props.onSubmitWork(detailDialog().props.target.item);
  tree = h.runner.render(h.AgendaView, h.props);
  assert.equal(workDialog().props.item?.title, '先截止作品');

  h.fireNearestTimeout(firstCutoff);
  tree = h.runner.render(h.AgendaView, h.props);
  await h.runner.flushEffects();
  tree = h.runner.render(h.AgendaView, h.props);
  assert.equal(workDialog().props.item, null, 'expired submission confirmation closes');
  assert.match(h.snackbars.at(-1)?.message ?? '', /作品提交已截止.*我的二课/);

  tree = h.render();
  titleButton('后截止作品').props.onClick();
  tree = h.runner.render(h.AgendaView, h.props);
  assert.equal(detailDialog().props.target?.item?.title, '后截止作品');
  h.fireNearestTimeout(secondCutoff);
  tree = h.runner.render(h.AgendaView, h.props);
  await h.runner.flushEffects();
  tree = h.runner.render(h.AgendaView, h.props);
  assert.equal(detailDialog().props.target, null, 'expired detail closes');
  assert.match(h.snackbars.at(-1)?.message ?? '', /作品提交已截止.*我的二课/);
  assert.equal(h.snackbars.length, 2);
  h.runner.unmount();
});

test('PluginsView renders MdSwitch on both builtin and installed external plugins and triggers plugin-toggle', async () => {
  const runner = createHookRunner();
  const code = await bundleClientModule('src/client/PluginsView.jsx');
  const toggleOps = [];
  const stateChanges = [];
  const snackbars = [];
  const pluginState = { disabledBuiltins: [], disabledExternals: [] };

  const fetch = async (_url, init) => {
    const { op, data } = JSON.parse(init.body);
    if (op === 'plugin-market') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          value: {
            canManage: true,
            toggleMode: 'soft',
            pluginState,
            builtin: [
              { id: 'agenda', name: '日程与本地待办', summary: '周历', category: '日程', tab: 'agenda', tier: 'builtin', enabled: true },
              { id: 'campus-guides', name: '校园办事指南与网站导航', summary: '指南', category: '服务', tab: 'services', tier: 'builtin', enabled: true }
            ],
            connected: [{ id: 'dsh-ustc-notifai', name: 'NotifAI', summary: '通知', status: 'active' }],
            installed: [{ id: 'dsh-ustc-notifai', version: '1.0.0-beta.1', enabled: true, removable: true, connected: true }],
            verified: [{ id: 'dsh-ustc-notifai', name: 'NotifAI', summary: '通知', tier: 'verified', category: '资讯', repo: 'Enthusjast/dsh-ustc-notifai', repoUrl: 'https://github.com/Enthusjast/dsh-ustc-notifai', installUrl: 'https://github.com/Enthusjast/dsh-ustc-notifai' }],
            community: [{ id: 'uninstalled-comm', name: '未安装插件', summary: '市场插件', tier: 'community', repo: 'someone/uninstalled-comm', repoUrl: 'https://github.com/someone/uninstalled-comm', installUrl: 'https://github.com/someone/uninstalled-comm' }],
            discovered: [],
            marketUrl: 'https://github.com/TwinJades/dsh-ustc-campus-plugins',
            topic: 'dsh-ustc-campus-plugin'
          }
        })
      };
    }
    if (op === 'plugin-toggle') {
      toggleOps.push(data);
      const nextBuiltins = new Set(pluginState.disabledBuiltins);
      const nextExternals = new Set(pluginState.disabledExternals);
      if (data.kind === 'builtin') {
        if (data.enabled) nextBuiltins.delete(data.id);
        else nextBuiltins.add(data.id);
      } else {
        if (data.enabled) nextExternals.delete(data.id);
        else nextExternals.add(data.id);
      }
      pluginState.disabledBuiltins = [...nextBuiltins];
      pluginState.disabledExternals = [...nextExternals];
      return {
        ok: true,
        status: 200,
        json: async () => ({
          value: {
            ok: true,
            kind: data.kind,
            id: data.id,
            enabled: data.enabled,
            mode: data.kind === 'builtin' ? 'builtin' : 'soft',
            pluginState: { ...pluginState },
            message: `${data.enabled ? '已开启' : '已关闭'} ${data.id}`
          }
        })
      };
    }
    return { ok: false, status: 400, json: async () => ({}) };
  };

  const props = {
    active: true,
    pluginState,
    onPluginStateChange: next => stateChanges.push(next),
    onSelectTab() {},
    onShowSnackbar: s => snackbars.push(s)
  };
  const { PluginsView } = runBundled(code, runner.react, { fetch });
  runner.mount(PluginsView, props);
  await runner.flushEffects();
  await runner.settle();

  let tree = expandTree(runner.render(PluginsView, props));
  const switches = runner.find(tree, n => n.type === 'input' && n.props?.role === 'switch');
  // 2 builtin plugins + 1 installed external plugin = 3 switches (NOT on uninstalled-comm)
  assert.equal(switches.length, 3);
  assert.ok(switches.every(sw => Object.hasOwn(sw.props, 'switch')));

  // Toggle external plugin off
  await switches[0].props.onChange({ target: { checked: false } });
  await runner.flushEffects();
  await runner.settle();

  // Toggle builtin plugin `campus-guides` off
  tree = expandTree(runner.render(PluginsView, props));
  const switchesAfterExt = runner.find(tree, n => n.type === 'input' && n.props?.role === 'switch');
  await switchesAfterExt[2].props.onChange({ target: { checked: false } });
  await runner.flushEffects();
  await runner.settle();

  assert.deepEqual(toggleOps, [
    { kind: 'external', id: 'dsh-ustc-notifai', enabled: false },
    { kind: 'builtin', id: 'campus-guides', enabled: false }
  ]);
  assert.deepEqual(stateChanges.at(-1), {
    disabledBuiltins: ['campus-guides'],
    disabledExternals: ['dsh-ustc-notifai']
  });
  tree = expandTree(runner.render(PluginsView, props));
  assert.ok(runner.textOf(tree).includes('已关闭'));
});

test('ServicesView and CampusApp hide disabled builtin modules, owned quick links, and disabled external tabs while keeping plugins tab', async () => {
  const servicesRunner = createHookRunner();
  const servicesCode = await bundleClientModule('src/client/ServicesView.jsx');
  const { ServicesView } = runBundled(servicesCode, servicesRunner.react, {
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ value: {} }) })
  });
  const svProps = {
    active: false,
    accountVersion: 0,
    recoveryVersion: 0,
    schoolStatus: { state: 'signed_out' },
    disabledBuiltins: new Set(['transit', 'campus-guides', 'academics']),
    disabledExternals: new Set()
  };
  const svTree = expandTree(servicesRunner.mount(ServicesView, svProps), 3);
  const svText = servicesRunner.textOf(svTree);
  assert.equal(svText.includes('校园班车速查'), false);
  assert.equal(svText.includes('近期考试安排'), false);
  assert.equal(svText.includes('我的科大'), false);
  assert.equal(svText.includes('教务指南'), false);
  // BlackBoard / Library / Materials / Reviews remain enabled
  assert.equal(svText.includes('Blackboard'), true);
  assert.equal(svText.includes('西区图书馆'), true);
  assert.equal(svText.includes('评课社区'), true);
  assert.equal(svText.includes('也西书架'), true);

  const noReviewsText = servicesRunner.textOf(expandTree(servicesRunner.render(ServicesView, {
    ...svProps,
    disabledBuiltins: new Set(['reviews'])
  }), 3));
  assert.equal(noReviewsText.includes('评课社区'), false);
  assert.equal(noReviewsText.includes('也西书架'), true);
  const noMaterialsText = servicesRunner.textOf(expandTree(servicesRunner.render(ServicesView, {
    ...svProps,
    disabledBuiltins: new Set(['materials'])
  }), 3));
  assert.equal(noMaterialsText.includes('也西书架'), false);
  assert.equal(noMaterialsText.includes('评课社区'), true);

  // CampusApp hides disabled tabs and keeps `plugins` tab even if all 10 built-ins are disabled
  const appRunner = createHookRunner();
  const sharedGlobal = {};
  const extCode = await bundleClientModule('src/client/ext-ui.mjs');
  const { getCampusUiRegistry } = runBundled(extCode, appRunner.react, { globalThis: sharedGlobal });
  const reg = getCampusUiRegistry();
  const disposeExtTab = reg.registerTab({
    id: 'notifai',
    pluginId: 'dsh-ustc-notifai',
    label: '公开通知',
    Component: () => appRunner.react.createElement('div', {}, 'NotifAI 面板')
  });
  try {
    const appCode = await bundleClientModule('src/client/CampusApp.jsx');
    const allTenBuiltins = [
      'agenda', 'feed', 'academics', 'blackboard', 'youth',
      'library', 'transit', 'materials', 'reviews', 'campus-guides'
    ];
    const fetch = async (_url, init) => {
      const { op } = JSON.parse(init.body);
      if (op === 'plugin-state') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            value: {
              disabledBuiltins: allTenBuiltins,
              disabledExternals: ['dsh-ustc-notifai']
            }
          })
        };
      }
      if (op === 'plugin-market') {
        return { ok: true, status: 200, json: async () => ({ value: { builtin: [], connected: [], installed: [], verified: [], community: [], discovered: [] } }) };
      }
      if (op === 'onboarding-get') {
        return { ok: true, status: 200, json: async () => ({ value: { step: 0, started: true } }) };
      }
      if (op === 'school-status') {
        return { ok: true, status: 200, json: async () => ({ value: { state: 'signed_out', accountEpoch: 0, sessionVersion: 1 } }) };
      }
      return { ok: true, status: 200, json: async () => ({ value: {} }) };
    };
    const { CampusApp } = runBundled(appCode, appRunner.react, {
      globalThis: sharedGlobal,
      window: { addEventListener() {}, removeEventListener() {} },
      document: { head: null, hidden: false, addEventListener() {}, removeEventListener() {} },
      setInterval: () => 0,
      clearInterval() {},
      fetch
    });
    appRunner.mount(CampusApp, {});
    await appRunner.flushEffects();
    await appRunner.settle();
    const rendered = appRunner.render(CampusApp, {});
    const nav = appRunner.find(rendered, n => n.type?.name === 'WorkbenchNav')[0];
    assert.deepEqual([...nav.props.order], ['plugins']);
    assert.equal(nav.props.active, 'plugins');
  } finally {
    disposeExtTab();
  }
});
