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

test('v0.3 frontend polish: AgendaView SWR & no demo, FeedView pagination, ServicesView streamlined & Grades dialog', () => {
  const agendaSrc = readFileSync(join(ROOT, 'src', 'client', 'AgendaView.jsx'), 'utf8');
  assert.equal(/\bshowDemo\b|\bincludeDemo\b|示例课表/.test(agendaSrc), false, 'AgendaView must remove demo schedule UI and state');
  assert.ok(agendaSrc.includes('agenda?.stale') && agendaSrc.includes('agenda?.syncing'), 'AgendaView must handle SWR stale/syncing');
  assert.ok(agendaSrc.includes('uc-icon-spin'), 'AgendaView must show subtle sync spin indicator');

  const feedSrc = readFileSync(join(ROOT, 'src', 'client', 'FeedView.jsx'), 'utf8');
  assert.ok(feedSrc.includes('PAGE_SIZE = 20'), 'FeedView must default pageSize to 20');
  assert.ok(feedSrc.includes('uc-pagination'), 'FeedView must render MD3 pagination bar');
  assert.ok(feedSrc.includes('feedData?.total'), 'FeedView must display backend total count');

  const servicesSrc = readFileSync(join(ROOT, 'src', 'client', 'ServicesView.jsx'), 'utf8');
  assert.equal(servicesSrc.includes('MdSegmentedButton'), false, 'ServicesView must remove workday/holiday segmented button');
  assert.ok(servicesSrc.includes('dayBadge'), 'ServicesView must render backend dayBadge');
  assert.ok(servicesSrc.includes('isVacationMonth'), 'ServicesView must support vacation month corner note');
  assert.ok(servicesSrc.includes('<GradesDialog') && servicesSrc.includes('<MdDialog'), 'ServicesView must gate grades inside MdDialog');

  assert.ok(material.includes('.uc-pagination'), 'material.mjs must style pagination bar');
  assert.ok(material.includes('.uc-shuttle-date-group'), 'material.mjs must style shuttle date badge group');
  assert.ok(material.includes('.uc-icon-spin'), 'material.mjs must style sync spin animation');
});
