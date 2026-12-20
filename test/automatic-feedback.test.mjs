import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createAutomaticFeedback, COMPATIBILITY_ISSUE } from '../src/automatic-feedback.mjs';
import { CampusInputError, classifyError, classifyResultFault, sanitizeFault } from '../src/faults.mjs';
import { REPOSITORY } from '../src/issue-report.mjs';
import { observeDesktop } from '../src/desktop-feedback.mjs';

const VERSION = '0.6.0-beta.3';
const NODE_MAJOR = process.versions.node.split('.')[0];
const PLATFORM = ['win32', 'darwin', 'linux'].includes(process.platform) ? process.platform : 'other';
const ARCH = ['x64', 'arm64'].includes(process.arch) ? process.arch : 'other';
const runtimeFor = version => `${version} ${PLATFORM}/${ARCH} Node ${NODE_MAJOR}`;
const RUNTIME = runtimeFor(VERSION);
const REPO = `github.com/${REPOSITORY}`;
const ISSUE_API = `https://api.github.com/repos/${REPOSITORY}/issues/${COMPATIBILITY_ISSUE}`;
const COMMENT_PREFIX = `https://github.com/${REPOSITORY}/issues/${COMPATIBILITY_ISSUE}#issuecomment-`;
const FAULT_MARKER = '<!-- ustc-campus-report:auto-fault:v1 -->';
const COMPATIBILITY_MARKER = '<!-- ustc-campus-report:compatibility:v1 -->';
const CHECKS = ['browser', 'login', 'mfa', 'resume', 'vault', 'logout', 'timetable', 'grades', 'exams', 'assignments', 'youth', 'west', 'hs'];
const DAY1 = Date.parse('2026-12-15T12:00:00+08:00');
const DAY2 = DAY1 + 24 * 3600 * 1000;
const DAY3 = DAY2 + 24 * 3600 * 1000;
const FAULT_TIMEOUT = Object.freeze({ category: 'timeout', reportable: true, code: 'request_timeout' });
const faultTitle = (tool, kind, code, version = VERSION, browser = 'untested') => `[校园插件·自动报告] ${runtimeFor(version)} ${browser} ${tool} ${kind}/${code}`;
const faultBody = (tool, kind, code, version = VERSION, browser = 'untested') => `${FAULT_MARKER}\n环境：${runtimeFor(version)} ${browser}\n工具：${tool}\n类别：${kind}\n故障码：${code}`;
const compatibilityBody = (engine, observations = {}) => {
  const results = Object.fromEntries(CHECKS.map(key => [key, 'untested']));
  Object.assign(results, observations);
  return `${COMPATIBILITY_MARKER}\n[校园插件·兼容性] ${RUNTIME} ${engine}\n\n${CHECKS.map(key => `${key}: ${results[key]}`).join('\n')}`;
};

function tempDir(t, prefix = 'campus-automatic-feedback-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function readJson(dir, key) {
  const file = join(dir, `${key}.json`);
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : undefined;
}

const flush = (ms = 20) => new Promise(resolve => setTimeout(resolve, ms));

function makeFeedback(t, options) {
  const feedback = createAutomaticFeedback({ version: VERSION, delayMs: 0, ...options });
  t.after(async () => { await feedback.close(); });
  return feedback;
}

/** A scripted GitHub CLI stand-in. Every invocation is recorded; nothing runs a real command. */
function fakeGh(options = {}) {
  const calls = [];
  const comments = new Map();
  let nextComment = options.commentId ?? 9100;
  let nextIssue = options.issueId ?? 500;
  let owner = options.owner ?? 4242;
  const currentOwner = () => typeof owner === 'function' ? owner() : owner;
  const defaults = {
    auth: () => ({ code: 0, stdout: '✓ Logged in to github.com account tester (keyring)\n', stderr: '' }),
    user: () => ({ code: 0, stdout: `${currentOwner()}\n`, stderr: '' }),
    list: () => ({ code: 0, stdout: '[]\n', stderr: '' }),
    issue: () => ({ code: 0, stdout: `https://github.com/${REPOSITORY}/issues/${nextIssue++}\n`, stderr: '' }),
    comment: ({ input }) => {
      const id = nextComment++;
      comments.set(id, { id, user: { id: currentOwner() }, issue_url: ISSUE_API, body: input });
      return { code: 0, stdout: `${COMMENT_PREFIX}${id}\n`, stderr: '' };
    },
    inspect: ({ args }) => {
      const id = Number(args[1].split('/').pop());
      const comment = comments.get(id);
      return comment
        ? { code: 0, stdout: `${JSON.stringify(comment)}\n`, stderr: '' }
        : { code: 1, stdout: '', stderr: 'missing comment' };
    },
    patch: ({ args, input }) => {
      const id = Number(args[1].split('/').pop());
      const payload = JSON.parse(input);
      const comment = comments.get(id);
      if (comment && typeof payload.body === 'string') comment.body = payload.body;
      return { code: 0, stdout: '{}\n', stderr: '' };
    }
  };
  const routeOf = args => {
    if (args[0] === 'auth' && args[1] === 'status') return 'auth';
    if (args[0] === 'api' && args[1] === 'user' && args.includes('--jq')) return 'user';
    if (args[0] === 'issue' && args[1] === 'list') return 'list';
    if (args[0] === 'issue' && args[1] === 'create') return 'issue';
    if (args[0] === 'issue' && args[1] === 'comment') return 'comment';
    if (args[0] === 'api' && args.includes('--method')) return 'patch';
    if (args[0] === 'api' && /^repos\/[^/]+\/[^/]+\/issues\/comments\/\d+$/.test(args[1] ?? '')) return 'inspect';
    return 'unknown';
  };
  const run = async (file, args, runOptions = {}) => {
    const route = routeOf(args);
    const call = { file, args, route, input: runOptions.input, signal: runOptions.signal };
    calls.push(call);
    const handler = options[route] ?? defaults[route];
    if (!handler) return { code: 1, stdout: '', stderr: `unexpected ${args.join(' ')}` };
    return handler(call, { calls, comments, currentOwner, defaults });
  };
  return { run, calls, comments, setOwner(value) { owner = value; } };
}

test('feedback preferences start on, toggle independently, persist and reject invalid writes', async t => {
  const dir = tempDir(t);
  const gh = fakeGh();
  const feedback = makeFeedback(t, { dir, run: gh.run, now: () => DAY1 });

  const shape = prefs => assert.deepEqual(Object.keys(prefs).sort(), ['autoFaults', 'compatibility', 'error']);
  shape(feedback.preferences());
  assert.deepEqual(feedback.preferences(), { autoFaults: true, compatibility: true, error: null });
  assert.deepEqual(feedback.preferences({}), { autoFaults: true, compatibility: true, error: null });
  assert.deepEqual(readJson(dir, 'feedback-preferences'), { autoFaults: true, compatibility: true });

  assert.deepEqual(feedback.setPreference({ key: 'autoFaults', enabled: false }), { autoFaults: false, compatibility: true, error: null });
  assert.deepEqual(readJson(dir, 'feedback-preferences'), { autoFaults: false, compatibility: true });

  const restarted = makeFeedback(t, { dir, run: fakeGh().run, now: () => DAY1 });
  assert.deepEqual(restarted.preferences(), { autoFaults: false, compatibility: true, error: null });
  assert.deepEqual(restarted.setPreference({ key: 'compatibility', enabled: false }), { autoFaults: false, compatibility: false, error: null });
  assert.deepEqual(readJson(dir, 'feedback-preferences'), { autoFaults: false, compatibility: false });

  const restartedAgain = makeFeedback(t, { dir, run: fakeGh().run, now: () => DAY1 });
  assert.deepEqual(restartedAgain.preferences(), { autoFaults: false, compatibility: false, error: null });
  assert.deepEqual(restartedAgain.setPreference({ key: 'autoFaults', enabled: true }), { autoFaults: true, compatibility: false, error: null });
  assert.deepEqual(readJson(dir, 'feedback-preferences'), { autoFaults: true, compatibility: false });

  for (const call of [
    () => restartedAgain.preferences({ extra: true }),
    () => restartedAgain.setPreference({ key: 'autoFaults', enabled: 'yes' }),
    () => restartedAgain.setPreference({ key: 'other', enabled: true }),
    () => restartedAgain.setPreference({ key: 'compatibility', enabled: false, extra: true })
  ]) {
    assert.throws(call, CampusInputError);
  }
  assert.deepEqual(restartedAgain.preferences(), { autoFaults: true, compatibility: false, error: null });
  assert.equal(gh.calls.length, 0);
});

test('bad or unwritable feedback settings pause sending and leave the original file untouched', async t => {
  const cases = [
    '{not json',
    JSON.stringify({ autoFaults: 'false', compatibility: true }),
    JSON.stringify({ autoFaults: true, compatibility: true, extra: true })
  ];
  for (const content of cases) {
    const dir = tempDir(t, 'campus-feedback-corrupt-');
    const file = join(dir, 'feedback-preferences.json');
    writeFileSync(file, content);
    const gh = fakeGh();
    const feedback = makeFeedback(t, { dir, run: gh.run, now: () => DAY1 });
    const prefs = feedback.preferences();
    assert.deepEqual([prefs.autoFaults, prefs.compatibility], [false, false], content);
    assert.equal(typeof prefs.error, 'string');
    assert.ok(prefs.error.length > 0);
    await Promise.resolve(feedback.observeFault('campus_agenda', FAULT_TIMEOUT));
    assert.equal(feedback.observeCheck('login', 'pass', { source: 'chrome', major: 130 }), undefined);
    await flush();
    assert.equal(gh.calls.length, 0, content);
    assert.equal(readFileSync(file, 'utf8'), content, 'initialization must not overwrite an invalid preferences file');
  }

  const root = tempDir(t, 'campus-feedback-unwritable-');
  const directoryAsFile = join(root, 'not-a-directory');
  writeFileSync(directoryAsFile, 'occupied');
  const gh = fakeGh();
  const feedback = makeFeedback(t, { dir: directoryAsFile, run: gh.run, now: () => DAY1 });
  assert.equal(feedback.preferences().autoFaults, false);
  assert.ok(feedback.preferences().error);
  await Promise.resolve(feedback.observeFault('campus_agenda', FAULT_TIMEOUT));
  feedback.observeCheck('login', 'pass', { source: 'chrome', major: 130 });
  await flush();
  assert.equal(gh.calls.length, 0);
});

test('a preference save failure keeps the old values and disables automatic sending', async t => {
  const dir = tempDir(t);
  const gh = fakeGh();
  const feedback = makeFeedback(t, { dir, run: gh.run, now: () => DAY1 });
  assert.deepEqual(feedback.preferences(), { autoFaults: true, compatibility: true, error: null });

  rmSync(dir, { recursive: true, force: true });
  writeFileSync(dir, 'directory replaced');
  const saved = feedback.setPreference({ key: 'autoFaults', enabled: false });
  assert.equal(saved.autoFaults, true);
  assert.equal(saved.compatibility, true);
  assert.equal(typeof saved.error, 'string');
  assert.ok(saved.error.length > 0);

  await Promise.resolve(feedback.observeFault('campus_agenda', FAULT_TIMEOUT));
  feedback.observeCheck('login', 'pass', { source: 'chrome', major: 130 });
  await flush();
  assert.equal(gh.calls.length, 0);
});

test('missing or logged-out gh is skipped silently without any write', async t => {
  for (const code of ['ENOENT', 1, null]) {
    const dir = tempDir(t);
    const gh = fakeGh({ auth: () => ({ code, stdout: '', stderr: 'not logged in' }) });
    const feedback = makeFeedback(t, { dir, run: gh.run, now: () => DAY1 });
    assert.deepEqual(feedback.preferences(), { autoFaults: true, compatibility: true, error: null });

    const fault = feedback.observeFault('campus_agenda', FAULT_TIMEOUT);
    assert.equal(typeof fault?.then, 'function');
    await fault;
    assert.equal(feedback.observeCheck('login', 'pass', { source: 'firefox', major: 128 }), undefined);
    await flush();

    assert.ok(gh.calls.length >= 2);
    assert.ok(gh.calls.every(call => call.route === 'auth'));
    assert.ok(gh.calls.every(call => call.args.join(' ') === 'auth status --hostname github.com'));
    assert.ok(!gh.calls.some(call => /login|install|edit-last/.test(call.args.join(' '))));
    assert.equal(readJson(dir, 'feedback-state'), undefined);
  }
});

test('invalid inputs and MFA errors never send automatic fault reports', async t => {
  const dir = tempDir(t);
  const gh = fakeGh();
  const feedback = makeFeedback(t, { dir, run: gh.run, now: () => DAY1 });
  const mfa = classifyError(Object.assign(new Error('需要本人验证'), { code: 'SCHOOL_MFA_REQUIRED' }));
  const input = classifyError(Object.assign(new Error('坏参数'), { name: 'CampusInputError' }));
  assert.equal(mfa, null);
  assert.equal(input, null);

  const cases = [
    ['campus_report_issue', { category: 'internal', reportable: true, code: 'host_error' }],
    ['web_search', { category: 'internal', reportable: true, code: 'host_error' }],
    ['campus_agenda', { category: 'timeout', reportable: false, code: 'request_timeout' }],
    ['campus_agenda', { category: 'timeout' }],
    ['campus_agenda', { category: 'not_a_category', reportable: true }],
    ['campus_agenda', { category: 'internal', reportable: true, code: 'invalid_input' }],
    ['campus_agenda', { category: 'internal', reportable: true, code: 'mfa' }],
    ['campus_agenda', { category: 'internal', reportable: true, code: 'browser_missing' }],
    ['campus_agenda', null],
    ['school_timetable', mfa],
    ['school_timetable', input],
    ['school_timetable', sanitizeFault({ category: 'timeout', reportable: false })],
    ['school_timetable', classifyResultFault({ state: 'invalid' })],
    ['school_timetable', classifyResultFault({ state: 'empty' })]
  ];
  for (const [tool, fault] of cases) await Promise.resolve(feedback.observeFault(tool, fault));
  await flush();
  assert.equal(gh.calls.length, 0);
});

test('desktop reports identify the failed read and preserve allowlisted update and library stages only', async t => {
  const gh = fakeGh();
  const feedback = makeFeedback(t, { dir:tempDir(t), run:gh.run, now:()=>DAY1 });
  const pending = [];
  const observe = (tool, fault) => pending.push(feedback.observeFault(tool, fault));
  observeDesktop(observe,'school-exams',null,Object.assign(new Error('secret'),{code:'ECONNRESET'}));
  observeDesktop(observe,'plugin-apply-update',{state:'failed',fault:{category:'update',code:'update_install_failed',reportable:true}});
  observeDesktop(observe,'agenda',{faults:[{source:'west',category:'timeout',code:'library_records_timeout',reportable:true}]});
  await Promise.all(pending);
  assert.deepEqual(gh.calls.filter(c=>c.route==='issue').map(c=>c.input), [
    faultBody('desktop_school_exams','network','network_error'),
    faultBody('desktop_updater','update','update_install_failed'),
    faultBody('library_my_reservations','timeout','library_records_timeout')
  ]);
  for (const op of ['grade-read','grade-terms','campus-shuttle']) {
    const calls = [];
    observeDesktop((tool,fault)=>calls.push([tool,fault.category]),op,{state:'failure',reason:'network'});
    assert.deepEqual(calls,[[`desktop_${op.replaceAll('-','_')}`,'network']]);
  }
});

test('auto fault reports include the observed browser source and major version', async t => {
  const dir = tempDir(t);
  const gh = fakeGh();
  const feedback = makeFeedback(t, { dir, run: gh.run, now: () => DAY1 });
  feedback.observeCheck('browser', 'pass', { source: 'firefox', major: 128 });
  const fault = feedback.observeFault('campus_agenda', { category: 'browser', reportable: true, code: 'browser_launch_failed' });
  assert.equal(typeof fault?.then, 'function');
  assert.equal(feedback.setPreference({ key: 'compatibility', enabled: false }).compatibility, false);
  await fault;

  const created = gh.calls.filter(call => call.route === 'issue');
  assert.equal(created.length, 1);
  assert.deepEqual(created[0].args, ['issue', 'create', '--repo', REPO, '--title', faultTitle('campus_agenda', 'browser', 'browser_launch_failed', VERSION, 'firefox 128'), '--body-file', '-']);
  assert.equal(created[0].input, faultBody('campus_agenda', 'browser', 'browser_launch_failed', VERSION, 'firefox 128'));
  assert.equal(gh.calls.filter(call => call.route === 'comment').length, 0);
});

test('reportable faults create one fixed auto-report, drop private fields and dedupe concurrent and restarted calls', async t => {
  const dir = tempDir(t);
  const gh = fakeGh();
  const feedback = makeFeedback(t, { dir, run: gh.run, now: () => DAY1 });
  const tool = 'campus_agenda';
  const fault = {
    category: 'network', reportable: true, code: 'private_value',
    message: 'token=SECRET', path: 'C:\\Users\\alice\\secret', url: 'https://secret.example/a', args: { name: '张三' }
  };
  const pending = [feedback.observeFault(tool, fault), feedback.observeFault(tool, fault), feedback.observeFault(tool, fault)];
  assert.ok(pending.every(entry => typeof entry?.then === 'function'));
  await Promise.all(pending);

  const title = faultTitle(tool, 'network', 'network');
  const body = faultBody(tool, 'network', 'network');
  const listCalls = gh.calls.filter(call => call.route === 'list');
  const created = gh.calls.filter(call => call.route === 'issue');
  assert.equal(listCalls.length, 1);
  assert.deepEqual(listCalls[0].args, ['issue', 'list', '--repo', REPO, '--state', 'all', '--search', `"${title}" in:title`, '--json', 'title']);
  assert.equal(created.length, 1);
  assert.deepEqual(created[0].args, ['issue', 'create', '--repo', REPO, '--title', title, '--body-file', '-']);
  assert.equal(created[0].input, body);
  assert.ok(!created[0].args.includes(created[0].input));
  for (const output of [title, created[0].args.join('\n'), created[0].input]) {
    for (const secret of ['private_value', 'SECRET', 'secret.example', 'alice', '张三']) {
      assert.ok(!output.includes(secret), secret);
    }
  }

  const state = readJson(dir, 'feedback-state');
  assert.equal(state.count, 1);
  assert.equal(state.faults.length, 1);
  assert.match(state.faults[0], /^[a-f0-9]{64}$/);
  assert.ok(!JSON.stringify(state).includes(tool));
  assert.ok(!JSON.stringify(state).includes(FAULT_MARKER));

  await feedback.close();
  const restartedGh = fakeGh();
  const restarted = makeFeedback(t, { dir, run: restartedGh.run, now: () => DAY1 });
  const repeated = restarted.observeFault(tool, fault);
  assert.equal(typeof repeated?.then, 'function');
  await repeated;
  assert.deepEqual(restartedGh.calls.filter(call => call.route === 'issue' || call.route === 'list'), []);
  assert.equal(readJson(dir, 'feedback-state').faults.length, 1);

  const nextVersion = '0.6.0';
  const nextGh = fakeGh();
  const next = makeFeedback(t, { dir, run: nextGh.run, now: () => DAY1, version: nextVersion });
  await next.observeFault(tool, fault);
  const nextCreated = nextGh.calls.filter(call => call.route === 'issue');
  assert.equal(nextCreated.length, 1);
  assert.deepEqual(nextCreated[0].args, ['issue', 'create', '--repo', REPO, '--title', faultTitle(tool, 'network', 'network', nextVersion), '--body-file', '-']);
  assert.equal(nextCreated[0].input, faultBody(tool, 'network', 'network', nextVersion));
});

test('existing same-title issues and failed title lookups never create issues', async t => {
  const title = faultTitle('campus_agenda', 'timeout', 'request_timeout');
  const dir = tempDir(t);
  const gh = fakeGh({ list: () => ({ code: 0, stdout: `${JSON.stringify([{ title }])}\n`, stderr: '' }) });
  const feedback = makeFeedback(t, { dir, run: gh.run, now: () => DAY1 });
  await feedback.observeFault('campus_agenda', FAULT_TIMEOUT);
  assert.equal(gh.calls.filter(call => call.route === 'list').length, 1);
  assert.equal(gh.calls.filter(call => call.route === 'issue').length, 0);

  for (const list of [
    () => ({ code: 1, stdout: '', stderr: 'offline' }),
    () => ({ code: 0, stdout: 'not-json', stderr: '' })
  ]) {
    const failedDir = tempDir(t);
    const failedGh = fakeGh({ list });
    const failed = makeFeedback(t, { dir: failedDir, run: failedGh.run, now: () => DAY1 });
    await failed.observeFault('campus_agenda', FAULT_TIMEOUT);
    assert.equal(failedGh.calls.filter(call => call.route === 'list').length, 1);
    assert.equal(failedGh.calls.filter(call => call.route === 'issue').length, 0);
    assert.equal(readJson(failedDir, 'feedback-state'), undefined);
    await failed.close();
  }
});

test('fault reports are capped at three per profile per day and failed writes are not retried', async t => {
  const dir = tempDir(t);
  let now = DAY1;
  const gh = fakeGh();
  const feedback = makeFeedback(t, { dir, run: gh.run, now: () => now });
  const tools = ['campus_agenda', 'campus_shuttle', 'school_timetable', 'school_grades'];
  for (const tool of tools) await feedback.observeFault(tool, FAULT_TIMEOUT);
  const created = gh.calls.filter(call => call.route === 'issue');
  assert.equal(created.length, 3);
  assert.equal(gh.calls.filter(call => call.route === 'list').length, 3);
  assert.equal(created[0].input, faultBody(tools[0], 'timeout', 'request_timeout'));
  assert.equal(readJson(dir, 'feedback-state').count, 3);

  now = DAY2;
  await feedback.observeFault(tools[3], FAULT_TIMEOUT);
  assert.equal(gh.calls.filter(call => call.route === 'issue').length, 4);
  assert.equal(readJson(dir, 'feedback-state').count, 1);
  await feedback.observeFault(tools[3], FAULT_TIMEOUT);
  assert.equal(gh.calls.filter(call => call.route === 'issue').length, 4);

  const failedDir = tempDir(t);
  const failedGh = fakeGh({ issue: () => ({ code: 1, stdout: '', stderr: 'offline' }) });
  const failed = makeFeedback(t, { dir: failedDir, run: failedGh.run, now: () => DAY1 });
  await failed.observeFault('campus_agenda', FAULT_TIMEOUT);
  assert.equal(failedGh.calls.filter(call => call.route === 'issue').length, 1);
  assert.equal(readJson(failedDir, 'feedback-state').faults.length, 1);
  await failed.observeFault('campus_agenda', FAULT_TIMEOUT);
  assert.equal(failedGh.calls.filter(call => call.route === 'issue').length, 1);
  await failed.close();

  const restartedGh = fakeGh();
  const restarted = makeFeedback(t, { dir: failedDir, run: restartedGh.run, now: () => DAY1 });
  await restarted.observeFault('campus_agenda', FAULT_TIMEOUT);
  assert.deepEqual(restartedGh.calls.filter(call => call.route === 'issue' || call.route === 'list'), []);
});

test('compatibility observations coalesce, publish only fixed enums and stay silent when unchanged', async t => {
  const dir = tempDir(t);
  const gh = fakeGh({ commentId: 7001 });
  const feedback = makeFeedback(t, { dir, run: gh.run, now: () => DAY1 });
  const info = { source: 'chrome', major: 130, user: 'PB12345678', path: 'C:\\Users\\alice\\secret', note: 'private chat' };

  assert.equal(feedback.observeCheck('browser', 'pass', info), undefined);
  assert.equal(feedback.observeCheck('login', 'pass', info), undefined);
  assert.equal(feedback.observeCheck('timetable', 'na', info), undefined);
  feedback.observeCheck('grades', 'untested', info);
  feedback.observeCheck('grades', 'passed', info);
  feedback.observeCheck('not_a_check', 'pass', info);
  assert.equal(gh.calls.length, 0, 'setTimeout coalesces observations made in one turn');

  await flush();
  assert.deepEqual(gh.calls.map(call => call.route), ['auth', 'user', 'comment']);
  assert.equal(gh.calls[0].args.join(' '), 'auth status --hostname github.com');
  assert.deepEqual(gh.calls[1].args, ['api', 'user', '--jq', '.id']);
  assert.deepEqual(gh.calls[2].args, ['issue', 'comment', String(COMPATIBILITY_ISSUE), '--repo', REPO, '--body-file', '-']);
  const expectedBody = compatibilityBody('chrome 130', { browser: 'pass', login: 'pass', timetable: 'na' });
  assert.equal(gh.calls[2].input, expectedBody);
  for (const secret of ['PB12345678', 'alice', 'private chat', '4242']) {
    assert.ok(!expectedBody.includes(secret), secret);
  }

  const state = readJson(dir, 'feedback-state');
  const entries = Object.values(state.comments);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].id, 7001);
  assert.equal(entries[0].uncertain, false);
  assert.deepEqual(entries[0].results, {
    browser: 'pass', login: 'pass', mfa: 'untested', resume: 'untested', vault: 'untested', logout: 'untested',
    timetable: 'na', grades: 'untested', exams: 'untested', assignments: 'untested', youth: 'untested', west: 'untested', hs: 'untested'
  });
  const stateText = JSON.stringify(state);
  for (const leaked of [COMPATIBILITY_MARKER, 'browser: pass', 'PB12345678', 'chrome', 'secret', 'private chat', 'C:\\Users', '4242']) {
    assert.ok(!stateText.includes(leaked), leaked);
  }

  const restartedGh = fakeGh({ commentId: 7101 });
  const restarted = makeFeedback(t, { dir, run: restartedGh.run, now: () => DAY1 });
  restarted.observeCheck('login', 'pass', { source: 'chrome', major: 130 });
  await flush();
  assert.deepEqual(restartedGh.calls.map(call => call.route), ['auth', 'user']);
  assert.equal(Object.values(readJson(dir, 'feedback-state').comments)[0].id, 7001);
});

test('compatibility updates require ownership verification, change and a daily comment edit', async t => {
  const dir = tempDir(t);
  let now = DAY1;
  const gh = fakeGh({ commentId: 7101 });
  const feedback = makeFeedback(t, { dir, run: gh.run, now: () => now });
  const entry = () => Object.values(readJson(dir, 'feedback-state').comments)[0];

  feedback.observeCheck('login', 'pass', { source: 'chrome', major: 130 });
  await flush();
  assert.equal(gh.calls.filter(call => call.route === 'comment').length, 1);
  assert.equal(gh.comments.get(7101).body, compatibilityBody('chrome 130', { login: 'pass' }));

  now = DAY2;
  let mark = gh.calls.length;
  feedback.observeCheck('login', 'pass', { source: 'chrome', major: 130 });
  await flush();
  assert.deepEqual(gh.calls.slice(mark).map(call => call.route), ['auth', 'user'], 'unchanged results need no edit');

  mark = gh.calls.length;
  feedback.observeCheck('grades', 'fail', { source: 'chrome', major: 130 });
  await flush();
  assert.deepEqual(gh.calls.slice(mark).map(call => call.route), ['auth', 'user', 'inspect', 'patch']);
  const endpoint = `repos/${REPOSITORY}/issues/comments/7101`;
  assert.deepEqual(gh.calls[mark + 2].args, ['api', endpoint]);
  const patch = gh.calls[mark + 3];
  assert.deepEqual(patch.args, ['api', endpoint, '--method', 'PATCH', '--input', '-']);
  assert.ok(!patch.args.includes('--edit-last'));
  const changedBody = compatibilityBody('chrome 130', { login: 'pass', grades: 'fail' });
  assert.deepEqual(JSON.parse(patch.input), { body: changedBody });
  assert.equal(gh.comments.get(7101).body, changedBody);
  assert.equal(entry().uncertain, false);
  assert.equal(entry().results.grades, 'fail');

  mark = gh.calls.length;
  feedback.observeCheck('exams', 'fail', { source: 'chrome', major: 130 });
  await flush();
  assert.deepEqual(gh.calls.slice(mark).map(call => call.route), ['auth', 'user'], 'a later same-day change waits for the next day');
  assert.equal(entry().results.exams, 'fail');

  now = DAY3;
  mark = gh.calls.length;
  feedback.observeCheck('exams', 'fail', { source: 'chrome', major: 130 });
  await flush();
  assert.deepEqual(gh.calls.slice(mark).map(call => call.route), ['auth', 'user', 'inspect', 'patch']);
  const deferredPatch = gh.calls[mark + 3];
  assert.deepEqual(JSON.parse(deferredPatch.input), { body: compatibilityBody('chrome 130', { login: 'pass', grades: 'fail', exams: 'fail' }) });
  assert.equal(entry().uncertain, false);
});

test('a mismatched comment owner, issue or marker refuses PATCH and leaves state alone', async t => {
  const cases = [
    original => ({ ...original, id: original.id + 1 }),
    original => ({ ...original, user: { id: original.user.id + 1 } }),
    original => ({ ...original, issue_url: `https://api.github.com/repos/${REPOSITORY}/issues/${COMPATIBILITY_ISSUE + 1}` }),
    original => ({ ...original, body: original.body.replace(`${COMPATIBILITY_MARKER}\n`, '') }),
    original => ({ ...original, body: '手工评论，不属于插件' })
  ];
  for (const tamper of cases) {
    const dir = tempDir(t, 'campus-feedback-owner-');
    let now = DAY1;
    let original;
    let changed;
    const gh = fakeGh({
      commentId: 7200,
      inspect: () => ({ code: 0, stdout: `${JSON.stringify(changed ? changed() : original)}\n`, stderr: '' })
    });
    const feedback = makeFeedback(t, { dir, run: gh.run, now: () => now });
    feedback.observeCheck('login', 'pass', { source: 'firefox', major: 128 });
    await flush();
    original = JSON.parse(JSON.stringify(gh.comments.get(7200)));
    changed = () => tamper(original);

    now = DAY2;
    const mark = gh.calls.length;
    feedback.observeCheck('grades', 'fail', { source: 'firefox', major: 128 });
    await flush();
    assert.deepEqual(gh.calls.slice(mark).map(call => call.route), ['auth', 'user', 'inspect']);
    assert.equal(gh.calls.filter(call => call.route === 'patch').length, 0);
    assert.equal(gh.calls.filter(call => call.route === 'comment').length, 1);
    const entry = Object.values(readJson(dir, 'feedback-state').comments)[0];
    assert.equal(entry.results.grades, 'untested');
    assert.equal(gh.comments.get(7200).body, original.body);
  }
});

test('an ambiguous comment or edit result is reserved and never retried automatically', async t => {
  const dir = tempDir(t);
  const gh = fakeGh({ commentId: 7301, comment: () => ({ code: 0, stdout: 'https://example.invalid/not-an-issue-comment\n', stderr: '' }) });
  const feedback = makeFeedback(t, { dir, run: gh.run, now: () => DAY1 });
  feedback.observeCheck('login', 'pass', { source: 'chrome', major: 130 });
  await flush();
  assert.deepEqual(gh.calls.filter(call => call.route === 'comment' || call.route === 'patch').map(call => call.route), ['comment']);
  let entry = Object.values(readJson(dir, 'feedback-state').comments)[0];
  assert.equal(entry.uncertain, true);
  assert.equal(entry.id, null);

  const retryGh = fakeGh({ commentId: 7302 });
  const retry = makeFeedback(t, { dir, run: retryGh.run, now: () => DAY1 });
  retry.observeCheck('login', 'pass', { source: 'chrome', major: 130 });
  retry.observeCheck('grades', 'pass', { source: 'chrome', major: 130 });
  await flush();
  assert.deepEqual(retryGh.calls.filter(call => call.route === 'comment' || call.route === 'patch'), []);
  assert.equal(Object.values(readJson(dir, 'feedback-state').comments)[0].uncertain, true);

  const patchDir = tempDir(t, 'campus-feedback-patch-');
  let now = DAY1;
  let patchCalls = 0;
  const patchGh = fakeGh({
    commentId: 7401,
    patch: () => { patchCalls++; return { code: null, stdout: '', stderr: 'connection reset' }; }
  });
  const patcher = makeFeedback(t, { dir: patchDir, run: patchGh.run, now: () => now });
  patcher.observeCheck('login', 'pass', { source: 'chrome', major: 130 });
  await flush();
  assert.equal(patchCalls, 0);
  now = DAY2;
  patcher.observeCheck('grades', 'fail', { source: 'chrome', major: 130 });
  await flush();
  assert.equal(patchCalls, 1);
  entry = Object.values(readJson(patchDir, 'feedback-state').comments)[0];
  assert.equal(entry.uncertain, true);

  const patchRetryGh = fakeGh();
  const patchRetry = makeFeedback(t, { dir: patchDir, run: patchRetryGh.run, now: () => now });
  patchRetry.observeCheck('grades', 'fail', { source: 'chrome', major: 130 });
  await flush();
  assert.deepEqual(patchRetryGh.calls.filter(call => call.route === 'comment' || call.route === 'patch'), []);
  assert.equal(patchCalls, 1);
});

test('switching GitHub accounts creates a separate comment and never edits another account comment', async t => {
  const dir = tempDir(t);
  let now = DAY1;
  const gh = fakeGh({ commentId: 7500, owner: 1001 });
  const feedback = makeFeedback(t, { dir, run: gh.run, now: () => now });
  feedback.observeCheck('login', 'pass', { source: 'chrome', major: 130 });
  await flush();
  assert.equal(gh.calls.filter(call => call.route === 'comment').length, 1);
  const firstBody = gh.comments.get(7500).body;
  assert.equal(gh.comments.get(7500).user.id, 1001);

  gh.setOwner(2002);
  now = DAY2;
  feedback.observeCheck('login', 'pass', { source: 'chrome', major: 130 });
  await flush();
  assert.equal(gh.calls.filter(call => call.route === 'comment').length, 2);
  assert.equal(gh.calls.filter(call => call.route === 'patch').length, 0);
  assert.equal(gh.calls.filter(call => call.route === 'inspect').length, 0);
  assert.equal(gh.comments.get(7500).body, firstBody);
  assert.equal(gh.comments.get(7501).user.id, 2002);
  const secondBody = gh.comments.get(7501).body;
  assert.deepEqual(Object.values(readJson(dir, 'feedback-state').comments).map(entry => entry.id).sort(), [7500, 7501]);

  gh.setOwner(1001);
  now = DAY3;
  feedback.observeCheck('grades', 'fail', { source: 'chrome', major: 130 });
  await flush();
  const patches = gh.calls.filter(call => call.route === 'patch');
  assert.equal(patches.length, 1);
  assert.match(patches[0].args[1], /\/comments\/7500$/);
  assert.equal(gh.comments.get(7501).body, secondBody);
});

test('disabling or closing drops pending work, aborts requests and never replays after re-enable or restart', async t => {
  const pendingDir = tempDir(t);
  const pendingGh = fakeGh();
  const pending = makeFeedback(t, { dir: pendingDir, run: pendingGh.run, now: () => DAY1 });
  pending.observeCheck('login', 'pass', { source: 'chrome', major: 130 });
  assert.equal(pending.setPreference({ key: 'compatibility', enabled: false }).compatibility, false);
  await flush();
  assert.equal(pendingGh.calls.length, 0, 'the coalescing timer is cancelled');
  pending.setPreference({ key: 'compatibility', enabled: true });
  await flush();
  assert.equal(pendingGh.calls.length, 0, 'observations from the disabled window are not replayed');

  const holdDir = tempDir(t);
  let listEntered;
  const listStarted = new Promise(resolve => { listEntered = resolve; });
  let listSignal;
  const holdGh = fakeGh({
    list: call => new Promise(resolve => {
      listSignal = call.signal;
      listEntered();
      const done = () => resolve({ code: null, stdout: '', stderr: 'aborted' });
      if (call.signal.aborted) done();
      else call.signal.addEventListener('abort', done, { once: true });
    })
  });
  const holder = makeFeedback(t, { dir: holdDir, run: holdGh.run, now: () => DAY1 });
  const first = holder.observeFault('campus_agenda', FAULT_TIMEOUT);
  assert.equal(typeof first?.then, 'function');
  await listStarted;
  assert.equal(listSignal.aborted, false);
  const queued = holder.observeFault('school_timetable', FAULT_TIMEOUT);
  assert.equal(typeof queued?.then, 'function');
  holder.setPreference({ key: 'autoFaults', enabled: false });
  assert.equal(listSignal.aborted, true);
  await Promise.all([first, queued]);
  assert.equal(holdGh.calls.filter(call => call.route === 'issue').length, 0);
  holder.setPreference({ key: 'autoFaults', enabled: true });
  await flush();
  assert.equal(holdGh.calls.filter(call => call.route === 'issue').length, 0);
  assert.equal(holdGh.calls.filter(call => call.route === 'list').length, 1);
  assert.equal(readJson(holdDir, 'feedback-state'), undefined);

  const closeDir = tempDir(t);
  let closeEntered;
  const closeStarted = new Promise(resolve => { closeEntered = resolve; });
  let closeSignal;
  const closeGh = fakeGh({
    list: call => new Promise(resolve => {
      closeSignal = call.signal;
      closeEntered();
      const done = () => resolve({ code: null, stdout: '', stderr: 'aborted' });
      if (call.signal.aborted) done();
      else call.signal.addEventListener('abort', done, { once: true });
    })
  });
  const closer = createAutomaticFeedback({ dir: closeDir, run: closeGh.run, now: () => DAY1, version: VERSION, delayMs: 0 });
  const closingFault = closer.observeFault('campus_agenda', FAULT_TIMEOUT);
  await closeStarted;
  const closing = closer.close();
  assert.equal(typeof closing?.then, 'function');
  assert.equal(closeSignal.aborted, true);
  await closing;
  await closingFault;
  await Promise.resolve(closer.observeFault('campus_shuttle', FAULT_TIMEOUT));
  assert.equal(closer.observeCheck('login', 'pass', { source: 'chrome', major: 130 }), undefined);
  await flush();
  assert.equal(closeGh.calls.filter(call => call.route === 'issue' || call.route === 'comment').length, 0);
  assert.equal(readJson(closeDir, 'feedback-state'), undefined);

  const timerDir = tempDir(t);
  const timerGh = fakeGh();
  const timerFeedback = createAutomaticFeedback({ dir: timerDir, run: timerGh.run, now: () => DAY1, version: VERSION, delayMs: 0 });
  timerFeedback.observeCheck('login', 'pass', { source: 'chrome', major: 130 });
  const timerClosing = timerFeedback.close();
  assert.equal(typeof timerClosing?.then, 'function');
  await timerClosing;
  await flush();
  assert.equal(timerGh.calls.length, 0, 'a check waiting in the timer is dropped on close');
  const afterRestartGh = fakeGh();
  const afterRestart = makeFeedback(t, { dir: timerDir, run: afterRestartGh.run, now: () => DAY1 });
  await flush();
  assert.equal(afterRestartGh.calls.length, 0, 'a closed pending check is not replayed after restart');
  assert.equal(readJson(timerDir, 'feedback-state'), undefined);
});

test('concurrent feedback instances re-read and reserve shared state before writing', async t => {
  const dir = tempDir(t);
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let lists = 0;
  const gh = fakeGh({
    list: async () => {
      lists++;
      if (lists === 2) release();
      await gate;
      return { code: 0, stdout: '[]\n', stderr: '' };
    }
  });
  const first = makeFeedback(t, { dir, run: gh.run, now: () => DAY1 });
  const second = makeFeedback(t, { dir, run: gh.run, now: () => DAY1 });
  await Promise.all([
    first.observeFault('campus_agenda', FAULT_TIMEOUT),
    second.observeFault('campus_agenda', FAULT_TIMEOUT)
  ]);
  assert.equal(gh.calls.filter(call => call.route === 'list').length, 2);
  assert.equal(gh.calls.filter(call => call.route === 'issue').length, 1);
  assert.equal(readJson(dir, 'feedback-state').faults.length, 1);
});
