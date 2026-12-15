import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { build } from 'esbuild';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const ITEM_ID = 'a'.repeat(32);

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
    useCallback: (fn) => fn(),
    useRef: (init) => {
      const i = cursor++;
      if (!(i in hooks)) hooks[i] = { current: init };
      return hooks[i];
    },
    useId: () => 'id'
  };
  const find = (node, predicate, found = []) => {
    if (Array.isArray(node)) { node.forEach((child) => find(child, predicate, found)); return found; }
    if (!node || typeof node !== 'object') return found;
    if (predicate(node)) found.push(node);
    find(node.children, predicate, found);
    find(node.props?.footer, predicate, found);
    find(node.props?.action, predicate, found);
    find(node.props?.badge, predicate, found);
    find(node.props?.title, predicate, found);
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

let bundledCode;
async function bundleDialog() {
  if (bundledCode) return bundledCode;
  const full = join(ROOT, 'src/client/YouthWorkDialog.jsx');
  const { outputFiles: [out] } = await build({
    stdin: { contents: readFileSync(full, 'utf8'), loader: 'jsx', resolveDir: dirname(full) },
    loader: { '.png': 'dataurl' },
    write: false,
    bundle: true,
    format: 'cjs',
    external: ['react'],
    jsx: 'automatic',
    logLevel: 'silent'
  });
  bundledCode = out.text;
  return bundledCode;
}

function runBundled(code, react, globals) {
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

class FormDataStub {
  constructor(source) {
    this.fields = source?.fields ? [...source.fields] : [];
  }
  append(name, value) { this.fields.push([name, value]); }
  set(name, value) {
    this.fields = this.fields.filter(([key]) => key !== name);
    this.fields.push([name, value]);
  }
  get(name) {
    const entry = this.fields.find(([key]) => key === name);
    return entry ? entry[1] : null;
  }
  getAll(name) {
    return this.fields.filter(([key]) => key === name).map(([, value]) => value);
  }
}

function jsonResponse(value) {
  return { ok: true, status: 200, json: async () => ({ value }) };
}

function createApi({ prepare, upload, status, uploadError }) {
  const calls = [];
  const fetch = async (url, init) => {
    assert.equal(url, '/api/ustc-campus');
    if (typeof init.body === 'string') {
      const body = JSON.parse(init.body);
      calls.push({ kind: 'json', op: body.op, data: body.data });
      if (body.op === 'youth-work-prepare') return jsonResponse(prepare);
      if (body.op === 'youth-work-status') {
        const value = typeof status === 'function' ? status(body.data) : status;
        if (value instanceof Error) throw value;
        return jsonResponse(value);
      }
      throw new Error(`unexpected op ${body.op}`);
    }
    calls.push({ kind: 'upload', form: init.body });
    if (uploadError) throw uploadError;
    const value = typeof upload === 'function' ? upload(init.body) : upload;
    return jsonResponse(value);
  };
  return { calls, fetch };
}

function makeItem(overrides = {}) {
  return {
    id: `youth_${ITEM_ID}`,
    title: '青春科大作品活动',
    deadlineLabel: '作品截止',
    date: '2026-12-20',
    start: Date.UTC(2026, 11, 20, 8, 0, 0),
    done: false,
    url: 'https://young.ustc.edu.cn/',
    ...overrides
  };
}

async function createHarness(api) {
  const runner = createHookRunner();
  const code = await bundleDialog();
  const { YouthWorkDialog } = runBundled(code, runner.react, {
    fetch: api.fetch,
    FormData: FormDataStub,
    window: { addEventListener() {}, removeEventListener() {} },
    document: { addEventListener() {}, removeEventListener() {} }
  });
  const props = { item: makeItem(), onClose() {}, onVerified() {} };
  const Comp = YouthWorkDialog;
  const render = () => runner.render(Comp, props);
  const open = async () => {
    runner.mount(Comp, props);
    await runner.flushEffects();
    await runner.settle();
    return render();
  };
  const click = async (tree, label) => {
    const button = runner.find(tree, (node) => typeof node.props?.onClick === 'function'
      && runner.textOf(node).includes(label))[0];
    assert.ok(button, `button "${label}" should exist`);
    button.props.onClick();
    await runner.settle();
    return render();
  };
  const setName = (tree, value) => {
    const input = runner.find(tree, (node) => node.type === 'input' && node.props?.name === 'worksName')[0];
    assert.ok(input, 'work name input should exist');
    input.props.onChange({ target: { value } });
    return render();
  };
  const setFiles = (tree, files) => {
    const input = runner.find(tree, (node) => node.type === 'input' && node.props?.name === 'files')[0];
    assert.ok(input, 'files input should exist');
    input.props.onChange({ target: { files } });
    return render();
  };
  const uploadCount = () => api.calls.filter((call) => call.kind === 'upload').length;
  const statusCalls = () => api.calls.filter((call) => call.kind === 'json' && call.op === 'youth-work-status');
  return { runner, open, render, click, setName, setFiles, uploadCount, statusCalls, props };
}

test('work dialog prepares by item id, validates the draft, and uploads only after explicit review confirmation', async () => {
  const verifiedMessage = '作品已提交并核实。';
  const api = createApi({
    prepare: { state: 'ready', planId: 'plan-1', title: '原创作品大赛', extensions: ['pdf', 'docx'] },
    upload: { state: 'verified', message: verifiedMessage, requestSent: true }
  });
  const harness = await createHarness(api);
  let onVerified = 0;
  harness.props.onVerified = () => { onVerified += 1; };

  let tree = await harness.open();
  assert.deepEqual(api.calls, [{ kind: 'json', op: 'youth-work-prepare', data: { itemId: ITEM_ID } }]);
  const text = harness.runner.textOf(tree);
  assert.match(text, /活动：原创作品大赛/);
  assert.match(text, /作品名称/);
  assert.equal(harness.runner.find(tree, (node) => node.type === 'input' && node.props?.name === 'files')[0].props.accept, '.pdf,.docx');

  tree = await harness.click(tree, '核对提交内容');
  assert.match(harness.runner.textOf(tree), /请填写 1–100 个字符的作品名称/);
  assert.equal(harness.uploadCount(), 0);

  tree = harness.setName(tree, 'x'.repeat(101));
  tree = await harness.click(tree, '核对提交内容');
  assert.match(harness.runner.textOf(tree), /请填写 1–100 个字符的作品名称/);
  assert.equal(harness.uploadCount(), 0);

  tree = harness.setName(tree, '  期末作品  ');
  tree = await harness.click(tree, '核对提交内容');
  assert.match(harness.runner.textOf(tree), /请选择 1–10 个作品文件/);
  assert.equal(harness.uploadCount(), 0);

  tree = harness.setFiles(tree, [{ name: 'draft.exe', size: 10 }]);
  tree = await harness.click(tree, '核对提交内容');
  assert.match(harness.runner.textOf(tree), /仅支持 pdf、docx 格式：draft\.exe/);
  assert.equal(harness.uploadCount(), 0);

  tree = harness.setFiles(tree, Array.from({ length: 11 }, (_, i) => ({ name: `p${i}.pdf`, size: 10 })));
  tree = await harness.click(tree, '核对提交内容');
  assert.match(harness.runner.textOf(tree), /请选择 1–10 个作品文件/);
  assert.equal(harness.uploadCount(), 0);

  tree = harness.setFiles(tree, [{ name: 'same.pdf', size: 10 }, { name: 'SAME.PDF', size: 10 }]);
  tree = await harness.click(tree, '核对提交内容');
  assert.match(harness.runner.textOf(tree), /作品文件名不能重复/);
  assert.equal(harness.uploadCount(), 0);

  tree = harness.setFiles(tree, [{ name: 'huge.pdf', size: 300 * 1024 * 1024 + 1 }]);
  tree = await harness.click(tree, '核对提交内容');
  assert.match(harness.runner.textOf(tree), /总计不能超过 300 MiB/);
  assert.equal(harness.uploadCount(), 0);

  const chosen = [
    { name: 'report.PDF', size: 2048 },
    { name: 'slides.docx', size: 3 * 1024 * 1024 }
  ];
  tree = harness.setFiles(tree, chosen);
  tree = await harness.click(tree, '核对提交内容');
  const review = harness.runner.textOf(tree);
  assert.match(review, /确认提交作品/);
  assert.match(review, /活动：原创作品大赛/);
  assert.match(review, /作品名称：\s*期末作品/);
  assert.match(review, /report\.PDF/);
  assert.match(review, /2\.0 KiB/);
  assert.match(review, /slides\.docx/);
  assert.match(review, /3\.0 MiB/);
  assert.match(review, /原创/);
  assert.match(review, /重复使用|复用|重复提交/);
  assert.match(review, /尚未上传/);
  assert.equal(harness.runner.find(tree, (node) => node.type === 'input').length, 0);
  assert.equal(harness.uploadCount(), 0, 'review must not upload anything');

  tree = await harness.click(tree, '返回修改');
  assert.equal(harness.uploadCount(), 0);
  assert.equal(harness.runner.find(tree, (node) => node.type === 'input' && node.props?.name === 'worksName')[0].props.value, '  期末作品  ');
  tree = await harness.click(tree, '核对提交内容');
  assert.equal(harness.uploadCount(), 0);

  tree = await harness.click(tree, '确认提交作品');
  assert.equal(harness.uploadCount(), 1);
  const upload = api.calls.find((call) => call.kind === 'upload');
  assert.equal(upload.form.get('op'), 'youth-work-submit');
  assert.equal(upload.form.get('planId'), 'plan-1');
  assert.equal(upload.form.get('worksName'), '期末作品');
  assert.deepEqual(upload.form.getAll('files'), chosen);
  assert.equal(onVerified, 1);
  const resultText = harness.runner.textOf(tree);
  assert.match(resultText, new RegExp(verifiedMessage));
  assert.equal(harness.runner.find(tree, (node) => typeof node.props?.onClick === 'function'
    && harness.runner.textOf(node).includes('确认提交作品')).length, 0);
});

test('uncertain outcomes allow only read-only status polling and never resend the upload', async () => {
  let statusResult = { state: 'uncertain', message: '仍在核实，请稍后。', requestSent: true };
  const api = createApi({
    prepare: { state: 'ready', planId: 'plan-2', title: '作品活动', extensions: ['pdf'] },
    upload: { state: 'uncertain', message: '提交状态未核实，不要重复提交。', requestSent: true },
    status: () => statusResult
  });
  const harness = await createHarness(api);
  let onVerified = 0;
  harness.props.onVerified = () => { onVerified += 1; };

  let tree = await harness.open();
  tree = harness.setName(tree, '作品 A');
  tree = harness.setFiles(tree, [{ name: 'a.pdf', size: 100 }]);
  tree = await harness.click(tree, '核对提交内容');
  tree = await harness.click(tree, '确认提交作品');
  assert.equal(harness.uploadCount(), 1);
  assert.equal(onVerified, 0);
  assert.match(harness.runner.textOf(tree), /不要重复提交/);
  assert.equal(harness.runner.find(tree, (node) => node.type === 'input').length, 0, 'ambiguous outcome must not expose a resend form');
  assert.equal(harness.runner.find(tree, (node) => typeof node.props?.onClick === 'function'
    && harness.runner.textOf(node).includes('确认提交作品')).length, 0);

  tree = await harness.click(tree, '核对状态');
  assert.equal(harness.uploadCount(), 1);
  let status = harness.statusCalls();
  assert.equal(status.length, 1);
  assert.deepEqual(status[0].data, { planId: 'plan-2' });
  assert.match(harness.runner.textOf(tree), /仍在核实，请稍后。/);
  assert.equal(harness.runner.find(tree, (node) => typeof node.props?.onClick === 'function'
    && harness.runner.textOf(node).includes('核对状态')).length, 1);

  statusResult = { state: 'verified', message: '校方已核实提交成功。', requestSent: true };
  tree = await harness.click(tree, '核对状态');
  assert.equal(harness.uploadCount(), 1);
  assert.equal(harness.statusCalls().length, 2);
  assert.equal(onVerified, 1);
  assert.match(harness.runner.textOf(tree), /校方已核实提交成功。/);
  assert.equal(harness.runner.find(tree, (node) => typeof node.props?.onClick === 'function'
    && harness.runner.textOf(node).includes('核对状态')).length, 0);
});

test('connection failure after upload is ambiguous; a definite non-sent failure can be edited and confirmed again', async () => {
  const failingApi = createApi({
    prepare: { state: 'ready', planId: 'plan-3', title: '作品活动', extensions: ['pdf'] },
    uploadError: new Error('网络中断')
  });
  const failing = await createHarness(failingApi);
  let tree = await failing.open();
  tree = failing.setName(tree, '作品 B');
  tree = failing.setFiles(tree, [{ name: 'b.pdf', size: 10 }]);
  tree = await failing.click(tree, '核对提交内容');
  tree = await failing.click(tree, '确认提交作品');
  assert.equal(failing.uploadCount(), 1);
  assert.match(failing.runner.textOf(tree), /网络中断/);
  assert.match(failing.runner.textOf(tree), /不要重复提交/);
  assert.equal(failing.runner.find(tree, (node) => typeof node.props?.onClick === 'function'
    && failing.runner.textOf(node).includes('核对状态')).length, 1);
  assert.equal(failing.runner.find(tree, (node) => node.type === 'input').length, 0);
  assert.equal(failing.runner.find(tree, (node) => typeof node.props?.onClick === 'function'
    && failing.runner.textOf(node).includes('确认提交作品')).length, 0);

  let uploadResponse = { state: 'failed', message: '校方拒绝：活动已截止。', requestSent: false };
  const api = createApi({
    prepare: { state: 'ready', planId: 'plan-4', title: '作品活动', extensions: ['pdf'] },
    upload: () => uploadResponse
  });
  const harness = await createHarness(api);
  let onVerified = 0;
  harness.props.onVerified = () => { onVerified += 1; };
  tree = await harness.open();
  tree = harness.setName(tree, '作品 C');
  tree = harness.setFiles(tree, [{ name: 'c.pdf', size: 10 }]);
  tree = await harness.click(tree, '核对提交内容');
  tree = await harness.click(tree, '确认提交作品');
  assert.equal(harness.uploadCount(), 1);
  assert.match(harness.runner.textOf(tree), /校方拒绝：活动已截止。/);
  assert.equal(harness.runner.find(tree, (node) => typeof node.props?.onClick === 'function'
    && harness.runner.textOf(node).includes('核对状态')).length, 0);

  tree = await harness.click(tree, '返回修改');
  assert.equal(harness.uploadCount(), 1);
  assert.equal(harness.runner.find(tree, (node) => node.type === 'input' && node.props?.name === 'worksName')[0].props.value, '作品 C');
  tree = await harness.click(tree, '核对提交内容');
  assert.equal(harness.uploadCount(), 1, 'returning to review must not resend');

  uploadResponse = { state: 'verified', message: '校方已核实提交成功。', requestSent: true };
  tree = await harness.click(tree, '确认提交作品');
  assert.equal(harness.uploadCount(), 2);
  assert.equal(onVerified, 1);
  assert.match(harness.runner.textOf(tree), /校方已核实提交成功。/);
});

test('a non-ready prepare shows its message with no form, and a null item stays closed', async () => {
  const api = createApi({
    prepare: { message: '活动已截止，无法提交作品。' }
  });
  const harness = await createHarness(api);
  let closed = 0;
  harness.props.onClose = () => { closed += 1; };
  let tree = await harness.open();
  assert.deepEqual(api.calls, [{ kind: 'json', op: 'youth-work-prepare', data: { itemId: ITEM_ID } }]);
  assert.match(harness.runner.textOf(tree), /活动已截止，无法提交作品。/);
  assert.equal(harness.runner.find(tree, (node) => node.type === 'input').length, 0);
  assert.equal(harness.uploadCount(), 0);
  tree = await harness.click(tree, '关闭');
  assert.equal(closed, 1);

  const closedApi = createApi({
    prepare: { state: 'ready', planId: 'x', title: 'x', extensions: ['pdf'] }
  });
  const runner = createHookRunner();
  const code = await bundleDialog();
  const { YouthWorkDialog } = runBundled(code, runner.react, {
    fetch: closedApi.fetch,
    FormData: FormDataStub,
    window: { addEventListener() {}, removeEventListener() {} },
    document: { addEventListener() {}, removeEventListener() {} }
  });
  const nullTree = runner.mount(YouthWorkDialog, { item: null, onClose() {}, onVerified() {} });
  await runner.flushEffects();
  assert.deepEqual(closedApi.calls, []);
  assert.equal(runner.find(nullTree, (node) => node.props?.open === true).length, 0);
});
