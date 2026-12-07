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
  isWeekendIso,
  mondayOf,
  safeExternalUrl,
  shIsoDate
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

test('dist/client.js bundles cleanly with react external only and registers all expected slots', () => {
  const bundle = readFileSync(join(ROOT, 'dist', 'client.js'), 'utf8');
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
    useId: () => ':r0:'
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
  assert.deepEqual(Array.from(exports.inject), ['slots', 'layout']);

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
    'mcp__ustc_campus__bb_submit_assignment',
    'mcp__ustc_campus__bb_submission_status',
    'campus_submit_bb',
    'campus_submit_library_booking',
    'campus_submit_hs_library',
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
    toolName: 'campus_submit_bb',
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
});

test('clearing the feed profile asks for confirmation first and only then clears identity', async () => {
  const source = readFileSync(join(ROOT, 'src/client/FeedView.jsx'), 'utf8');
  const { outputFiles: [out] } = await build({ stdin: { contents: `${source}\nexport { FeedProfileDialog };`,
    loader: 'jsx', resolveDir: join(ROOT, 'src/client') }, write: false, bundle: true, format: 'cjs',
    external: ['react'], jsx: 'automatic', logLevel: 'silent' });

  let hooks, cursor, effects;
  const slot = (init) => { const i = cursor++; if (!(i in hooks)) hooks[i] = init; return hooks[i]; };
  const react = {
    Fragment: 'Fragment',
    // The automatic runtime passes children as a prop, so keep them on the node for tree walks.
    jsx: (type, props) => ({ type, props: props ?? {}, children: [].concat(props?.children ?? []) }),
    jsxs: (type, props) => ({ type, props: props ?? {}, children: [].concat(props?.children ?? []) }),
    useState: (init) => { const cell = slot({ value: typeof init === 'function' ? init() : init });
      return [cell.value, (next) => { cell.value = typeof next === 'function' ? next(cell.value) : next; }]; },
    useEffect: (fn) => { effects.push(fn); return () => {}; },
    useMemo: (fn) => fn(), useCallback: (fn) => fn, useRef: (init) => slot({ current: init }), useId: () => 'id'
  };
  const calls = [];
  let autoEnabled = true;
  const fetch = async (_url, init) => {
    const { op, data } = JSON.parse(init.body);
    calls.push({ op, data });
    if (op === 'feed-profile-identity') autoEnabled = data.autoEnabled;
    if (op === 'feed-feedback' && data.action === 'reset' && data.confirm === true) autoEnabled = false;
    const profile = { pinnedInterests: [], identity: { autoEnabled } };
    return { ok: true, status: 200, json: async () => ({ value: op === 'feed-profile' ? profile : { profile } }) };
  };
  const mod = { exports: {} };
  const sandbox = { console, setTimeout, clearTimeout, window: {}, document: {}, URL, Element: class Element {}, fetch };
  vm.runInNewContext(`(function(module, exports, require) {${out.text}})`, sandbox)(
    mod, mod.exports, (id) => { if (id === 'react' || id === 'react/jsx-runtime') return react; throw new Error(`Unexpected require: ${id}`); });
  const Dialog = mod.exports.FeedProfileDialog;

  const render = (props) => { cursor = 0; effects = []; return Dialog(props); };
  const mount = (props) => { hooks = {}; return render(props); };
  const find = (node, predicate, found = []) => {
    if (Array.isArray(node)) { node.forEach((child) => find(child, predicate, found)); return found; }
    if (!node || typeof node !== 'object') return found;
    if (predicate(node)) found.push(node);
    find(node.children, predicate, found);
    find(node.props.footer, predicate, found);
    return find(node.props.action, predicate, found);
  };
  const byText = (tree, text) => find(tree, (n) => n.children.some((child) => child === text));
  // Handlers fire their RPC without awaiting, so let the mock response land before re-rendering.
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  const changed = [], snacks = [];
  const base = { open: true, localInterests: [], onClose() {}, onProfileChanged: () => changed.push(1),
    onShowSnackbar: (s) => snacks.push(s.message) };

  let tree = mount(base);
  await Promise.all(effects.map((fn) => fn())); // Opening loads the profile, which reports auto identification on.
  tree = render(base);
  assert.equal(byText(tree, '恢复自动识别').length, 0, 'no resume action while automatic identification is on');

  byText(tree, '清除画像')[0].props.onClick();
  assert.equal(calls.filter((c) => c.op === 'feed-feedback').length, 0, 'opening the dialog sends no feedback RPC');
  tree = render(base);
  byText(tree, '取消')[0].props.onClick();
  tree = render(base);
  assert.equal(calls.filter((c) => c.op === 'feed-feedback').length, 0, 'cancel sends no feedback RPC');

  byText(tree, '清除画像')[0].props.onClick();
  tree = render(base);
  byText(tree, '清除')[0].props.onClick();
  await settle();
  assert.deepEqual(calls.filter((c) => c.op === 'feed-feedback'), [{ op: 'feed-feedback', data: { action: 'reset', confirm: true } }]);
  tree = render(base);
  assert.equal(byText(tree, '恢复自动识别').length, 1, 'a cleared profile offers to resume automatic identification');
  byText(tree, '恢复自动识别')[0].props.onClick();
  await settle();
  assert.deepEqual(calls.at(-1), { op: 'feed-profile-identity', data: { autoEnabled: true } });
  assert.equal(autoEnabled, true);
});
