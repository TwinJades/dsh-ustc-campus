import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, truncateSync, symlinkSync, appendFileSync, readFileSync, renameSync } from 'node:fs';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { build } from 'esbuild';

import { submitYouthWorkInChat } from '../src/youth-work-chat.mjs';
import { approvalFailure, approvalText, conversationApproval } from '../src/approval.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const ITEM_ID = 'w'.repeat(32);
const PLAN_ID = '11111111-2222-3333-4444-555555555555';

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'yc-youth-work-chat-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function readyPlan(overrides = {}) {
  return {
    state: 'ready',
    planId: PLAN_ID,
    itemId: ITEM_ID,
    title: '校园摄影作品',
    extensions: ['pdf', 'docx'],
    mode: 'create',
    requestSent: false,
    ...overrides
  };
}

function fakeWorks({ plan = readyPlan(), result = { state: 'verified', planId: PLAN_ID, requestSent: true }, prepareHook, submitHook } = {}) {
  const calls = { prepare: [], submit: [] };
  return {
    calls,
    works: {
      async prepare(input) {
        calls.prepare.push(input);
        if (prepareHook) return prepareHook(input, calls);
        return plan;
      },
      async submit(input, signal) {
        calls.submit.push({ input, signal });
        if (submitHook) return submitHook(input, signal, calls);
        return result;
      }
    }
  };
}

function file(name, content = 'synthetic') {
  return { name, content };
}

function writeFiles(dir, entries) {
  const paths = [];
  for (const entry of entries) {
    const path = join(dir, entry.name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, entry.content);
    paths.push(path);
  }
  return paths;
}

function symlinkOrNull(target, link, type) {
  try {
    symlinkSync(target, link, type);
    return true;
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOTSUP', 'EINVAL'].includes(error?.code)) return false;
    throw error;
  }
}

test('rejects invalid names and path lists before calling prepare or approval', async (t) => {
  const dir = tempDir(t);
  const fake = fakeWorks();
  let approved = 0;
  const approve = async () => { approved += 1; return 'approved'; };
  const signal = new AbortController().signal;
  const call = args => submitYouthWorkInChat(fake.works, args, approve, signal);

  const base = join(dir, 'a.pdf');
  const invalidNames = ['', '   ', 'x'.repeat(101), 'bad\nname', undefined];
  for (const worksName of invalidNames) {
    const result = await call({ itemId: ITEM_ID, worksName, filePaths: base });
    assert.equal(result.state, 'invalid', `worksName=${JSON.stringify(worksName)}`);
  }

  const tooMany = Array.from({ length: 11 }, (_, index) => join(dir, `f${index}.pdf`)).join('\n');
  const invalidPaths = [
    undefined,
    '',
    'relative.pdf',
    'one.pdf\n' + base,
    join(dir, 'a.pdf') + '\u0000.pdf',
    tooMany
  ];
  if (process.platform === 'win32') {
    invalidPaths.push('\\\\server\\share\\a.pdf', 'C:relative.pdf', join(dir, 'a.pdf') + ':stream');
  }
  for (const filePaths of invalidPaths) {
    const result = await call({ itemId: ITEM_ID, worksName: '期末作品', filePaths });
    assert.equal(result.state, 'invalid', `filePaths=${JSON.stringify(filePaths)}`);
  }

  assert.equal(fake.calls.prepare.length, 0);
  assert.equal(fake.calls.submit.length, 0);
  assert.equal(approved, 0);
});

test('rejects empty, directory, disallowed extension, duplicate basename and oversized totals before approval', async t => {
  const dir = tempDir(t);
  writeFiles(dir, [
    file('empty.pdf', ''),
    file('notes.txt', 'text'),
    file('d1/same.pdf', 'one'),
    file('d2/same.pdf', 'two'),
    file('d1/One.pdf', 'three'),
    file('d2/one.pdf', 'four'),
    file('big.pdf', '')
  ]);
  mkdirSync(join(dir, 'folder.pdf'));
  const byName = name => join(dir, name);
  const reject = async (paths, expected) => {
    const fake = fakeWorks();
    let approved = 0;
    const result = await submitYouthWorkInChat(fake.works, {
      itemId: ITEM_ID, worksName: '期末作品', filePaths: paths.join('\n')
    }, async () => { approved += 1; return 'approved'; }, new AbortController().signal);
    assert.equal(result.state, 'invalid');
    assert.match(result.message, expected);
    assert.equal(result.requestSent, false);
    assert.equal(approved, 0);
    assert.equal(fake.calls.submit.length, 0);
    assert.equal(fake.calls.prepare.length, 1);
  };

  await reject([byName('empty.pdf')], /非空普通文件/);
  await reject([join(dir, 'folder.pdf')], /非空普通文件/);
  await reject([byName('notes.txt')], /格式不符合/);
  await reject([byName('d1/same.pdf'), byName('d2/same.pdf')], /不重名/);
  await reject([byName('d1/One.pdf'), byName('d2/one.pdf')], /不重名/);

  truncateSync(byName('big.pdf'), 300 * 1024 * 1024 + 1);
  await reject([byName('big.pdf')], /总计最多 300 MiB/);
});

test('rejects symlinked locations (including a directory junction on Windows)', async t => {
  const dir = tempDir(t);
  writeFiles(dir, [file('real/a.pdf', 'synthetic')]);
  const linkDir = join(dir, 'linked');
  const created = symlinkOrNull(join(dir, 'real'), linkDir, process.platform === 'win32' ? 'junction' : 'dir');
  if (!created) {
    t.skip('symlinks are unavailable on this host');
    return;
  }
  const fake = fakeWorks();
  let approved = 0;
  const result = await submitYouthWorkInChat(fake.works, {
    itemId: ITEM_ID, worksName: '期末作品', filePaths: join(linkDir, 'a.pdf')
  }, async () => { approved += 1; return 'approved'; }, new AbortController().signal);
  assert.equal(result.state, 'invalid');
  assert.match(result.message, /不能使用链接/);
  assert.equal(approved, 0);
  assert.equal(fake.calls.submit.length, 0);

  const linkFile = join(dir, 'file-link.pdf');
  if (symlinkOrNull(join(dir, 'real', 'a.pdf'), linkFile, 'file')) {
    const second = fakeWorks();
    const linked = await submitYouthWorkInChat(second.works, {
      itemId: ITEM_ID, worksName: '期末作品', filePaths: linkFile
    }, async () => 'approved', new AbortController().signal);
    assert.equal(linked.state, 'invalid');
    assert.match(linked.message, /不能使用链接/);
    assert.equal(second.calls.submit.length, 0);
  }
});

test('asks approval with the exact plan and files before reading bytes, then submits trimmed name and file data', async t => {
  const dir = tempDir(t);
  const paths = writeFiles(dir, [file('a.pdf', 'first-bytes'), file('b.DOCX', 'second-bytes')]);
  const events = [];
  const fake = fakeWorks({
    prepareHook: () => { events.push('prepare'); return readyPlan(); },
    submitHook: input => { events.push('submit'); return { state: 'verified', planId: input.planId, requestSent: true }; }
  });
  const controller = new AbortController();
  let approval;
  const result = await submitYouthWorkInChat(fake.works, {
    itemId: ITEM_ID,
    worksName: '  我的作品  ',
    filePaths: paths.join('\r\n')
  }, async (operation, details, signal) => {
    events.push('approve');
    approval = { operation, details, signal };
    assert.equal(fake.calls.submit.length, 0, 'no bytes may be submitted before approval');
    return 'approved';
  }, controller.signal);

  assert.deepEqual(events, ['prepare', 'approve', 'submit']);
  assert.equal(result.state, 'verified');
  assert.equal(approval.operation, 'youth_work');
  assert.equal(approval.signal, controller.signal);
  assert.ok(approval.details.includes(`活动：${approvalText('校园摄影作品')}`));
  assert.ok(approval.details.includes('作品名称："我的作品"'));
  assert.ok(approval.details.includes(`附件：${approvalText(paths[0])}（11 字节）`));
  assert.ok(approval.details.includes(`附件：${approvalText(paths[1])}（12 字节）`));

  assert.equal(fake.calls.submit.length, 1);
  assert.deepEqual(fake.calls.prepare[0], { itemId: ITEM_ID, mode: 'create', channel: 'chat' });
  assert.deepEqual(fake.calls.submit[0].input.planId, PLAN_ID);
  assert.equal(fake.calls.submit[0].input.channel, 'chat');
  assert.equal(fake.calls.submit[0].input.worksName, '我的作品');
  assert.equal(fake.calls.submit[0].input.retainExisting, false);
  assert.deepEqual(fake.calls.submit[0].input.files.map(item => item.filename), ['a.pdf', 'b.DOCX']);
  assert.deepEqual(fake.calls.submit[0].input.files.map(item => item.data), [Buffer.from('first-bytes'), Buffer.from('second-bytes')]);
  assert.equal(fake.calls.submit[0].signal, controller.signal);
});

test('does not read or submit when approval is denied, read-only, unavailable or aborted', async t => {
  const dir = tempDir(t);
  const paths = writeFiles(dir, [file('a.pdf', 'synthetic')]);
  for (const decision of ['cancelled', 'read_only', 'unavailable']) {
    const fake = fakeWorks();
    const result = await submitYouthWorkInChat(fake.works, {
      itemId: ITEM_ID, worksName: '作品', filePaths: paths[0]
    }, async () => decision, new AbortController().signal);
    assert.equal(result.requestSent, false);
    assert.equal(result.message, approvalFailure(decision));
    assert.equal(fake.calls.submit.length, 0);
  }

  const controller = new AbortController();
  const aborted = fakeWorks();
  const afterApprovalAbort = await submitYouthWorkInChat(aborted.works, {
    itemId: ITEM_ID, worksName: '作品', filePaths: paths[0]
  }, async () => {
    controller.abort();
    return 'approved';
  }, controller.signal);
  assert.equal(afterApprovalAbort.requestSent, false);
  assert.equal(aborted.calls.submit.length, 0);

  const abortedDuringPrepare = new AbortController();
  const prepareAbort = fakeWorks({
    prepareHook: () => { abortedDuringPrepare.abort(); return readyPlan(); }
  });
  let asked = 0;
  const result = await submitYouthWorkInChat(prepareAbort.works, {
    itemId: ITEM_ID, worksName: '作品', filePaths: paths[0]
  }, async () => { asked += 1; return 'approved'; }, abortedDuringPrepare.signal);
  assert.equal(result.requestSent, false);
  assert.equal(asked, 0);
  assert.equal(prepareAbort.calls.submit.length, 0);
});

test('revalidates files after approval and refuses files deleted, changed or swapped for links', async t => {
  const dir = tempDir(t);
  const deletedPath = writeFiles(dir, [file('deleted.pdf', 'synthetic')])[0];
  const fakeDeleted = fakeWorks();
  const deleted = await submitYouthWorkInChat(fakeDeleted.works, {
    itemId: ITEM_ID, worksName: '作品', filePaths: deletedPath
  }, async () => {
    rmSync(deletedPath);
    return 'approved';
  }, new AbortController().signal);
  assert.equal(deleted.state, 'invalid');
  assert.match(deleted.message, /已变化或无法读取/);
  assert.equal(fakeDeleted.calls.submit.length, 0);

  const changedPath = writeFiles(dir, [file('changed.pdf', 'synthetic')])[0];
  const fakeChanged = fakeWorks();
  const changed = await submitYouthWorkInChat(fakeChanged.works, {
    itemId: ITEM_ID, worksName: '作品', filePaths: changedPath
  }, async () => {
    appendFileSync(changedPath, '-more');
    return 'approved';
  }, new AbortController().signal);
  assert.equal(changed.state, 'invalid');
  assert.match(changed.message, /已变化或无法读取/);
  assert.equal(fakeChanged.calls.submit.length, 0);

  const swapPath = writeFiles(dir, [file('swapped.pdf', 'synthetic')])[0];
  const savedPath = join(dir, 'saved-swapped.pdf');
  const targetDir = join(dir, 'swap-target');
  mkdirSync(targetDir);
  const fakeSwap = fakeWorks();
  const swapped = await submitYouthWorkInChat(fakeSwap.works, {
    itemId: ITEM_ID, worksName: '作品', filePaths: swapPath
  }, async () => {
    if (process.platform === 'win32') {
      renameSync(swapPath, savedPath);
      symlinkSync(targetDir, swapPath, 'junction');
    } else {
      renameSync(swapPath, savedPath);
      symlinkSync(savedPath, swapPath, 'file');
    }
    return 'approved';
  }, new AbortController().signal);
  assert.equal(swapped.state, 'invalid');
  assert.match(swapped.message, /已变化或无法读取/);
  assert.equal(fakeSwap.calls.submit.length, 0);
});

test('view returns the prepared view without confirmation or submit and rejects extra arguments', async () => {
  const view = {
    state: 'view', mode: 'view', itemId: ITEM_ID, title: '校园摄影作品',
    existing: { worksName: '原作', filenames: ['旧.pdf', '说明.docx'] },
    canEdit: true, workCutoff: null, requestSent: false
  };
  const fake = fakeWorks({ plan: view });
  let approved = 0;
  const approve = async () => { approved += 1; return 'approved'; };
  const signal = new AbortController().signal;
  assert.deepEqual(await submitYouthWorkInChat(fake.works, { itemId: ITEM_ID, mode: 'view' }, approve, signal), view);
  assert.deepEqual(fake.calls.prepare, [{ itemId: ITEM_ID, mode: 'view', channel: 'chat' }]);
  assert.equal(fake.calls.submit.length, 0);
  assert.equal(approved, 0);

  for (const extra of [{ worksName: '作品' }, { filePaths: 'C:\\a.pdf' }]) {
    const refused = await submitYouthWorkInChat(fake.works, { itemId: ITEM_ID, mode: 'view', ...extra }, approve, signal);
    assert.equal(refused.state, 'invalid');
    assert.equal(refused.requestSent, false);
  }
  assert.equal(fake.calls.prepare.length, 1);
  assert.equal(fake.calls.submit.length, 0);
  assert.equal(approved, 0);
});

test('create reports blocked and already-submitted plans without asking or reading', async t => {
  for (const blocked of [
    { state: 'already_submitted', reason: 'work_submitted', itemId: ITEM_ID, message: '该项目已有作品，请先查看作品，再明确选择修改。', requestSent: false },
    { state: 'not_eligible', reason: 'deadline', itemId: ITEM_ID, message: '作品提交已截止。', requestSent: false }
  ]) {
    const dir = tempDir(t);
    const path = writeFiles(dir, [file('a.pdf', 'synthetic')])[0];
    const fake = fakeWorks({ plan: blocked });
    let approved = 0;
    const result = await submitYouthWorkInChat(fake.works, {
      itemId: ITEM_ID, worksName: '作品', filePaths: path
    }, async () => { approved += 1; return 'approved'; }, new AbortController().signal);
    assert.deepEqual(result, blocked);
    assert.deepEqual(fake.calls.prepare, [{ itemId: ITEM_ID, mode: 'create', channel: 'chat' }]);
    assert.equal(fake.calls.submit.length, 0);
    assert.equal(approved, 0);
  }
});

test('edit rename-only confirms overwriting with original attachments and retains without reading files', async t => {
  const fake = fakeWorks({
    plan: readyPlan({ mode: 'edit', existing: { worksName: '原作', filenames: ['旧.pdf', '说明.docx'] } })
  });
  const controller = new AbortController();
  let approval;
  const result = await submitYouthWorkInChat(fake.works, {
    itemId: ITEM_ID, mode: 'edit', worksName: '  新作品  '
  }, async (operation, details, signal) => {
    approval = { operation, details, signal };
    assert.equal(fake.calls.submit.length, 0);
    return 'approved';
  }, controller.signal);
  assert.equal(result.state, 'verified');
  assert.deepEqual(fake.calls.prepare, [{ itemId: ITEM_ID, mode: 'edit', channel: 'chat' }]);
  assert.equal(approval.operation, 'youth_work_edit');
  assert.equal(approval.signal, controller.signal);
  assert.ok(approval.details.includes(`活动：${approvalText('校园摄影作品')}`));
  assert.ok(approval.details.includes(`现有作品：${approvalText('原作')}`));
  assert.ok(approval.details.includes(`原附件：${approvalText('旧.pdf')}、${approvalText('说明.docx')}`));
  assert.ok(approval.details.includes('修改方式：保留全部原附件'));
  assert.ok(approval.details.includes(`新的作品名称：${approvalText('新作品')}`));
  assert.ok(approval.details.includes(`最终附件：${approvalText('旧.pdf')}、${approvalText('说明.docx')}（保留原附件）`));
  assert.equal(fake.calls.submit.length, 1);
  assert.deepEqual(fake.calls.submit[0].input, {
    planId: PLAN_ID, channel: 'chat', worksName: '新作品', files: [], retainExisting: true
  });
  assert.equal(fake.calls.submit[0].signal, controller.signal);

  let asked = 0;
  const noChange = await submitYouthWorkInChat(fake.works, {
    itemId: ITEM_ID, mode: 'edit', worksName: ' 原作 '
  }, async () => { asked += 1; return 'approved'; }, controller.signal);
  assert.equal(noChange.state, 'invalid');
  assert.equal(noChange.requestSent, false);
  assert.equal(asked, 0);
  assert.equal(fake.calls.submit.length, 1);
});

test('edit replacement shows old and final attachments, reads only after approval and replaces the full set', async t => {
  const dir = tempDir(t);
  const paths = writeFiles(dir, [file('new.pdf', 'new-bytes'), file('final.DOCX', 'final-bytes')]);
  const events = [];
  const fake = fakeWorks({
    plan: readyPlan({ mode: 'edit', existing: { worksName: '原作', filenames: ['旧.pdf', '说明.docx'] } }),
    prepareHook: () => { events.push('prepare'); return readyPlan({ mode: 'edit', existing: { worksName: '原作', filenames: ['旧.pdf', '说明.docx'] } }); },
    submitHook: input => { events.push('submit'); return { state: 'verified', planId: input.planId, requestSent: true }; }
  });
  let approval;
  const result = await submitYouthWorkInChat(fake.works, {
    itemId: ITEM_ID, mode: 'edit', worksName: '修订作品', filePaths: paths.join('\r\n')
  }, async (operation, details, signal) => {
    events.push('approve');
    approval = { operation, details, signal };
    assert.equal(fake.calls.submit.length, 0);
    return 'approved';
  }, new AbortController().signal);
  assert.deepEqual(events, ['prepare', 'approve', 'submit']);
  assert.equal(result.state, 'verified');
  assert.equal(approval.operation, 'youth_work_edit');
  assert.ok(approval.details.includes(`原附件：${approvalText('旧.pdf')}、${approvalText('说明.docx')}`));
  assert.ok(approval.details.includes('修改方式：替换全部附件'));
  assert.ok(approval.details.includes(`最终附件：${approvalText(paths[0])}（9 字节）`));
  assert.ok(approval.details.includes(`最终附件：${approvalText(paths[1])}（11 字节）`));
  assert.ok(approval.details.includes('原附件将被移除'));
  assert.deepEqual(fake.calls.submit[0].input, {
    planId: PLAN_ID,
    channel: 'chat',
    worksName: '修订作品',
    retainExisting: false,
    files: [
      { filename: 'new.pdf', data: Buffer.from('new-bytes') },
      { filename: 'final.DOCX', data: Buffer.from('final-bytes') }
    ]
  });

  const denied = fakeWorks({ plan: readyPlan({ mode: 'edit', existing: { worksName: '原作', filenames: ['旧.pdf'] } }) });
  const refused = await submitYouthWorkInChat(denied.works, {
    itemId: ITEM_ID, mode: 'edit', worksName: '修订作品', filePaths: paths[0]
  }, async () => 'cancelled', new AbortController().signal);
  assert.equal(refused.state, 'cancelled');
  assert.equal(refused.requestSent, false);
  assert.equal(denied.calls.submit.length, 0);

  const badFormat = fakeWorks({ plan: readyPlan({ mode: 'edit', existing: { worksName: '原作', filenames: ['旧.pdf'] } }) });
  const textPath = writeFiles(dir, [file('notes.txt', 'text')])[0];
  let asked = 0;
  const invalidFile = await submitYouthWorkInChat(badFormat.works, {
    itemId: ITEM_ID, mode: 'edit', worksName: '修订作品', filePaths: textPath
  }, async () => { asked += 1; return 'approved'; }, new AbortController().signal);
  assert.equal(invalidFile.state, 'invalid');
  assert.match(invalidFile.message, /格式不符合/);
  assert.equal(asked, 0);
  assert.equal(badFormat.calls.submit.length, 0);

  const controller = new AbortController();
  const abortedRename = fakeWorks({
    plan: readyPlan({ mode: 'edit', existing: { worksName: '原作', filenames: ['旧.pdf'] } })
  });
  const abortedResult = await submitYouthWorkInChat(abortedRename.works, {
    itemId: ITEM_ID, mode: 'edit', worksName: '新作'
  }, async () => { controller.abort(); return 'approved'; }, controller.signal);
  assert.equal(abortedResult.state, 'cancelled');
  assert.equal(abortedRename.calls.submit.length, 0);
});

test('an abort during pre-approval file checks returns cancelled without asking or reading', async t => {
  const dir = tempDir(t);
  const path = writeFiles(dir, [file('abort-precheck.pdf', 'synthetic-bytes')])[0];
  const original = fsp.lstat;
  const controller = new AbortController();
  let hooked = false;
  fsp.lstat = async (...args) => {
    const value = await original(...args);
    if (!hooked && args[0] === path) {
      hooked = true;
      controller.abort();
    }
    return value;
  };
  syncBuiltinESMExports();
  t.after(() => { fsp.lstat = original; syncBuiltinESMExports(); });
  const fake = fakeWorks();
  let asked = 0;
  const result = await submitYouthWorkInChat(fake.works, {
    itemId: ITEM_ID, worksName: '作品', filePaths: path
  }, async () => { asked += 1; return 'approved'; }, controller.signal);
  assert.equal(hooked, true);
  assert.equal(result.state, 'cancelled');
  assert.equal(result.requestSent, false);
  assert.equal(asked, 0);
  assert.equal(fake.calls.submit.length, 0);
});

test('an abort during readFile and a close failure after abort stay cancelled', async t => {
  const dir = tempDir(t);
  const path = writeFiles(dir, [file('abort-read.pdf', 'synthetic-bytes')])[0];
  const original = fsp.open;
  for (const failClose of [false, true]) {
    const controller = new AbortController();
    const wrapped = [];
    fsp.open = async (...args) => {
      const handle = await original(...args);
      const readFile = handle.readFile.bind(handle);
      const close = handle.close.bind(handle);
      handle.readFile = async options => {
        controller.abort();
        return readFile(options);
      };
      if (failClose) handle.close = async () => { await close(); throw new Error('close failed'); };
      wrapped.push(handle);
      return handle;
    };
    syncBuiltinESMExports();
    const fake = fakeWorks();
    const result = await submitYouthWorkInChat(fake.works, {
      itemId: ITEM_ID, worksName: '作品', filePaths: path
    }, async () => 'approved', controller.signal);
    assert.equal(result.state, 'cancelled');
    assert.equal(result.requestSent, false);
    assert.equal(fake.calls.submit.length, 0);
    assert.ok(wrapped.length >= 1);
  }
  fsp.open = original;
  syncBuiltinESMExports();
});

test('an unexpected attachment read error is an explicit unsubmitted failure, not a path hint', async t => {
  const dir = tempDir(t);
  const path = writeFiles(dir, [file('read-fails.pdf', 'synthetic-bytes')])[0];
  const original = fsp.open;
  fsp.open = async (...args) => {
    const handle = await original(...args);
    handle.readFile = async () => { throw Object.assign(new Error('too many open files'), { code: 'EMFILE' }); };
    return handle;
  };
  syncBuiltinESMExports();
  t.after(() => { fsp.open = original; syncBuiltinESMExports(); });
  const fake = fakeWorks();
  const result = await submitYouthWorkInChat(fake.works, {
    itemId: ITEM_ID, worksName: '作品', filePaths: path
  }, async () => 'approved', new AbortController().signal);
  assert.equal(result.state, 'failed');
  assert.equal(result.requestSent, false);
  assert.match(result.message, /读取附件失败/);
  assert.equal(fake.calls.submit.length, 0);
});

test('conversation approval enforces availability, read-only workspace and exact option selection', async () => {
  const agent = { session: { header: { origin: 'main' } } };
  const mkService = answer => {
    const asked = [];
    return {
      asked,
      service: {
        async ask(request) {
          asked.push(request);
          return { answers: [typeof answer === 'function' ? answer(request) : answer] };
        }
      }
    };
  };
  const mkCtx = (service, modeRef) => ({
    get(key) {
      if (key === 'userQuestions') return service;
      if (key === 'sandboxPolicy') return { resolve: () => ({ mode: modeRef.value }) };
      return null;
    }
  });

  let asked = 0;
  const noAgent = conversationApproval(mkCtx({ async ask() { asked += 1; } }, { value: 'workspace-write' }), {});
  assert.equal(await noAgent('youth_work', 'x', new AbortController().signal), 'unavailable');
  const noService = conversationApproval(mkCtx(null, { value: 'workspace-write' }), { agent });
  assert.equal(await noService('youth_work', 'x', new AbortController().signal), 'unavailable');
  assert.equal(asked, 0);

  const mode = { value: 'read-only' };
  const { service: readOnlyService, asked: readOnlyAsked } = mkService({ id: 'youth_work', selected: ['确认提交'] });
  const readOnly = conversationApproval(mkCtx(readOnlyService, mode), { agent });
  assert.equal(await readOnly('youth_work', '活动：测试', new AbortController().signal), 'read_only');
  assert.equal(readOnlyAsked.length, 0);

  const flipped = { value: 'workspace-write' };
  const { service: flipService } = mkService(request => {
    flipped.value = 'read-only';
    return { id: request.questions[0].id, selected: ['确认提交'] };
  });
  assert.equal(await conversationApproval(mkCtx(flipService, flipped), { agent })(
    'youth_work', '活动：测试', new AbortController().signal), 'read_only');

  const approveMode = { value: 'workspace-write' };
  const { service: approveService, asked: approvalCalls } = mkService({ id: 'youth_work', selected: ['确认提交'] });
  const approve = conversationApproval(mkCtx(approveService, approveMode), { agent });
  const signal = new AbortController().signal;
  assert.equal(await approve('youth_work', '活动：测试\n附件：a.pdf', signal), 'approved');
  assert.equal(approvalCalls.length, 1);
  const question = approvalCalls[0].questions[0];
  assert.equal(question.id, 'youth_work');
  assert.equal(question.question, '确认上传这些文件并向青春科大提交作品？');
  assert.deepEqual(question.options.map(option => option.label), ['不提交', '确认提交']);
  assert.deepEqual(question.intent, { kind: 'approval', approve: '确认提交', reject: '不提交' });
  assert.equal(question.detail, '    活动：测试\n    附件：a.pdf');
  assert.equal(approvalCalls[0].agent, agent);
  assert.equal(approvalCalls[0].signal.aborted, false);

  const editMode = { value: 'workspace-write' };
  const { service: editService, asked: editCalls } = mkService({ id: 'youth_work_edit', selected: ['确认覆盖并重新提交'] });
  const editApprove = conversationApproval(mkCtx(editService, editMode), { agent });
  assert.equal(await editApprove('youth_work_edit', '原附件：旧.pdf\n最终附件：新.pdf', signal), 'approved');
  assert.equal(editCalls.length, 1);
  const editQuestion = editCalls[0].questions[0];
  assert.equal(editQuestion.id, 'youth_work_edit');
  assert.equal(editQuestion.question, '确认覆盖青春科大已有作品并重新提交？');
  assert.deepEqual(editQuestion.options.map(option => option.label), ['不覆盖', '确认覆盖并重新提交']);
  assert.deepEqual(editQuestion.intent, { kind: 'approval', approve: '确认覆盖并重新提交', reject: '不覆盖' });
  assert.equal(editQuestion.detail, '    原附件：旧.pdf\n    最终附件：新.pdf');

  for (const answer of [
    { id: 'youth_work_edit', selected: ['不覆盖'] },
    { id: 'youth_work_edit', selected: ['确认提交'] },
    { id: 'youth_work_edit', selected: ['不覆盖', '确认覆盖并重新提交'] }
  ]) {
    const { service: deniedEditService } = mkService(answer);
    assert.equal(await conversationApproval(mkCtx(deniedEditService, { value: 'workspace-write' }), { agent })(
      'youth_work_edit', '原附件：旧.pdf', new AbortController().signal), 'cancelled');
  }
  const { service: readOnlyEditService, asked: readOnlyEditAsked } = mkService({ id: 'youth_work_edit', selected: ['确认覆盖并重新提交'] });
  assert.equal(await conversationApproval(mkCtx(readOnlyEditService, { value: 'read-only' }), { agent })(
    'youth_work_edit', '原附件：旧.pdf', new AbortController().signal), 'read_only');
  assert.equal(readOnlyEditAsked.length, 0);

  for (const answer of [
    { id: 'youth_work', selected: ['不提交'] },
    { id: 'youth_work', selected: [], custom: '确认提交' },
    { id: 'other', selected: ['确认提交'] },
    { id: 'youth_work', selected: ['不提交', '确认提交'] }
  ]) {
    const modeKeep = { value: 'workspace-write' };
    const { service } = mkService(answer);
    assert.equal(await conversationApproval(mkCtx(service, modeKeep), { agent })(
      'youth_work', '活动：测试', new AbortController().signal), 'cancelled');
  }

  const throwing = conversationApproval(mkCtx({ async ask() { throw new Error('offline'); } }, { value: 'workspace-write' }), { agent });
  assert.equal(await throwing('youth_work', '活动：测试', new AbortController().signal), 'unavailable');

  const preAborted = new AbortController();
  preAborted.abort();
  let preAsked = 0;
  const { service: preService } = mkService({ id: 'youth_work', selected: ['确认提交'] });
  preService.ask = async () => { preAsked += 1; throw new Error('should not ask'); };
  assert.equal(await conversationApproval(mkCtx(preService, { value: 'workspace-write' }), { agent })(
    'youth_work', '活动：测试', preAborted.signal), 'unavailable');
  assert.equal(preAsked, 0);

  assert.equal(approvalFailure('cancelled'), '已取消，没有提交。');
  assert.equal(approvalFailure('read_only'), '当前对话为只读，没有提交。');
  assert.equal(approvalFailure('unavailable'), '没有收到对话确认，未提交。');
  assert.equal(approvalText('a\nb'), '"a\\nb"');
  assert.equal(approvalText('\u202e'), '"\\u202e"');
});

test('campus_submit_youth_work schema, status-only branch, no retry and approval wiring', async t => {
  const dir = tempDir(t);
  const hook = join(dir, 'hooks.mjs');
  const child = join(dir, 'child.mjs');
  const log = join(dir, 'log.jsonl');
  const toolsUrl = new URL('../src/tools.mjs', import.meta.url).href;
  const stub = name => `data:text/javascript,${encodeURIComponent(name === 'dsh-tools' ? 'export const defineTool = tool => tool;' : 'export const inject = []; export function apply() {}')}`;
  writeFileSync(hook, `export async function resolve(specifier, context, next) {
    if (specifier === '@deepseek-ai/dsh-tools') return { url: ${JSON.stringify(stub('dsh-tools'))}, shortCircuit: true };
    if (specifier.startsWith('@deepseek-ai/')) return { url: ${JSON.stringify(stub('other'))}, shortCircuit: true };
    return next(specifier, context);
  }`);
  writeFileSync(child, `
    import { register } from 'node:module';
    import { appendFileSync } from 'node:fs';
    register(${JSON.stringify(pathToFileURL(hook).href)});
    const { apply } = await import(${JSON.stringify(toolsUrl)});
    const record = value => appendFileSync(${JSON.stringify(log)}, JSON.stringify(value) + '\\n');
    const registered = new Map(), scopes = [], calls = [], questions = [];
    let mode = 'workspace-write', answer = '确认提交', askCount = 0;
    let statusBehavior = 'ok', submitBehavior = 'ok';
    const DETAIL = ['活动：测试', '附件：a.pdf'].join('\\n');
    const ctx = {
      ustcCampus: {},
      ustcLibraryBooking: {},
      ustcHsLibrary: {},
      ustcYouthActions: {
        async submitWork(data, approve, signal) {
          calls.push(['submit', data]);
          if (submitBehavior === 'throw') throw new Error('submit failed');
          const decision = await approve('youth_work', DETAIL, signal);
          calls.push(['decision', decision]);
          return { state: decision === 'approved' ? 'verified' : ['read_only', 'unavailable'].includes(decision) ? decision : 'cancelled', decision };
        },
        async workStatus(data) {
          calls.push(['status', data]);
          if (statusBehavior === 'throw') throw new Error('status offline');
          return { state: 'uncertain', planId: data.planId, requestSent: true, message: '待核实' };
        }
      },
      tools: { register: tool => registered.set(tool.name, tool) },
      inject(deps, callback) { if (deps.includes('userQuestions')) scopes.push(callback); },
      get(key) {
        if (key === 'userQuestions') {
          return {
            async ask({ questions: asked }) {
              askCount += 1;
              questions.push(...asked);
              return { answers: [{ id: asked[0].id, selected: [answer] }] };
            }
          };
        }
        if (key === 'sandboxPolicy') return { resolve: () => ({ mode }) };
        return null;
      }
    };
    apply(ctx);
    record({ step: 'before', names: [...registered.keys()] });
    for (const scope of scopes) scope(ctx);
    const tool = registered.get('campus_submit_youth_work');
    const { default: assert } = await import('node:assert/strict');
    for (const key of ['itemId', 'worksName', 'filePaths', 'planId']) {
      assert.equal(Object.hasOwn(tool.parameters[key], 'enum'), false, key);
    }
    record({
      step: 'schema',
      parameters: Object.fromEntries(Object.entries(tool.parameters).map(([key, value]) => [key, { type: value.type, required: value.required }])),
      modeEnum: tool.parameters.mode.enum,
      output: tool.output.schema.type
    });
    const run = async (args, origin) => {
      calls.length = 0;
      const output = JSON.parse(await tool.execute(args, {
        agent: { session: { header: { origin } } },
        signal: new AbortController().signal
      }));
      record({ step: 'run', origin, args, output, calls: [...calls], askCount });
      return output;
    };
    const statusId = '${'22222222-2222-3333-4444-555555555555'}';
    await run({ planId: statusId, itemId: '${ITEM_ID}', worksName: 'x', filePaths: 'C:\\\\a.pdf' }, 'subagent');
    await run({ planId: statusId }, 'main');
    statusBehavior = 'throw';
    await run({ planId: statusId }, 'main');
    statusBehavior = 'ok';
    await run({ planId: statusId, itemId: '${ITEM_ID}', worksName: 'x', filePaths: 'C:\\\\a.pdf' }, 'main');
    await run({ itemId: '${ITEM_ID}', worksName: '我的作品', filePaths: 'C:\\\\a.pdf' }, 'main');
    answer = '不提交';
    await run({ itemId: '${ITEM_ID}', worksName: '我的作品', filePaths: 'C:\\\\a.pdf' }, 'main');
    answer = '确认提交';
    mode = 'read-only';
    await run({ itemId: '${ITEM_ID}', worksName: '我的作品', filePaths: 'C:\\\\a.pdf' }, 'main');
    mode = 'workspace-write';
    submitBehavior = 'throw';
    await run({ itemId: '${ITEM_ID}', worksName: '我的作品', filePaths: 'C:\\\\a.pdf' }, 'main');
    submitBehavior = 'ok';
    record({ step: 'questions', ids: questions.map(question => question.id), detail: questions[0]?.detail });
    record({ step: 'done' });
  `);
  await new Promise((resolvePromise, reject) => {
    const proc = spawn(process.execPath, ['--no-warnings', child], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    proc.stderr.on('data', chunk => { stderr += chunk; });
    proc.on('error', reject);
    proc.on('exit', code => code === 0 ? resolvePromise() : reject(new Error(stderr)));
  });
  const events = readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(events[0], { step: 'before', names: ['campus_save_event'] });
  assert.deepEqual(events[1], {
    step: 'schema',
    parameters: {
      mode: { type: 'string' },
      itemId: { type: 'string' },
      worksName: { type: 'string' },
      filePaths: { type: 'string' },
      planId: { type: 'string' }
    },
    modeEnum: ['create', 'view', 'edit'],
    output: 'string'
  });
  const runs = events.filter(event => event.step === 'run');
  assert.equal(runs[0].origin, 'subagent');
  assert.equal(runs[0].output.state, 'unavailable');
  assert.equal(runs[0].calls.length, 0);
  assert.equal(runs[0].askCount, 0);

  const statusId = '22222222-2222-3333-4444-555555555555';
  assert.equal(runs[1].output.state, 'uncertain');
  assert.deepEqual(runs[1].calls, [['status', { planId: statusId }]]);
  assert.equal(runs[1].askCount, 0);

  // A failed status check only calls status once and never submits.
  assert.equal(runs[2].output.state, 'unavailable');
  assert.deepEqual(runs[2].calls, [['status', { planId: statusId }]]);
  assert.equal(runs[2].askCount, 0);

  // Mixing planId with submission arguments is rejected without any call.
  assert.equal(runs[3].output.state, 'invalid');
  assert.equal(runs[3].output.requestSent, false);
  assert.deepEqual(runs[3].calls, []);
  assert.equal(runs[3].askCount, 0);

  assert.equal(runs[4].output.state, 'verified');
  assert.deepEqual(runs[4].calls[0], ['submit', { itemId: ITEM_ID, mode: 'create', worksName: '我的作品', filePaths: 'C:\\a.pdf' }]);
  assert.deepEqual(runs[4].calls[1], ['decision', 'approved']);
  assert.equal(runs[4].askCount, 1);

  assert.equal(runs[5].output.state, 'cancelled');
  assert.deepEqual(runs[5].calls[0][0], 'submit');
  assert.deepEqual(runs[5].calls[1], ['decision', 'cancelled']);
  assert.equal(runs[5].askCount, 2);

  assert.equal(runs[6].output.state, 'read_only');
  assert.equal(runs[6].calls[0][0], 'submit');
  assert.deepEqual(runs[6].calls[1], ['decision', 'read_only']);
  assert.equal(runs[6].askCount, 2, 'read-only workspace never asks the user');

  assert.equal(runs[7].output.state, 'unavailable');
  assert.equal(runs[7].calls.length, 1);
  assert.equal(runs[7].askCount, 2);

  assert.deepEqual(events.at(-2), {
    step: 'questions',
    ids: ['youth_work', 'youth_work'],
    detail: '    活动：测试\n    附件：a.pdf'
  });
  assert.deepEqual(events.at(-1), { step: 'done' });
});

test('campus_submit_youth_work routes view and edit modes with explicit overwrite confirmation', async t => {
  const dir = tempDir(t);
  const hook = join(dir, 'hooks.mjs');
  const child = join(dir, 'child.mjs');
  const log = join(dir, 'log.jsonl');
  const toolsUrl = new URL('../src/tools.mjs', import.meta.url).href;
  const stub = name => `data:text/javascript,${encodeURIComponent(name === 'dsh-tools' ? 'export const defineTool = tool => tool;' : 'export const inject = []; export function apply() {}')}`;
  writeFileSync(hook, `export async function resolve(specifier, context, next) {
    if (specifier === '@deepseek-ai/dsh-tools') return { url: ${JSON.stringify(stub('dsh-tools'))}, shortCircuit: true };
    if (specifier.startsWith('@deepseek-ai/')) return { url: ${JSON.stringify(stub('other'))}, shortCircuit: true };
    return next(specifier, context);
  }`);
  writeFileSync(child, `
    import { register } from 'node:module';
    import { appendFileSync } from 'node:fs';
    register(${JSON.stringify(pathToFileURL(hook).href)});
    const { apply } = await import(${JSON.stringify(toolsUrl)});
    const record = value => appendFileSync(${JSON.stringify(log)}, JSON.stringify(value) + '\\n');
    const registered = new Map(), scopes = [], calls = [], questions = [];
    let mode = 'workspace-write', answer = '确认覆盖并重新提交', askCount = 0;
    const ctx = {
      ustcCampus: {},
      ustcLibraryBooking: {},
      ustcHsLibrary: {},
      ustcYouthActions: {
        async submitWork(data, approve, signal) {
          calls.push(['submit', data]);
          if (data.mode === 'view') {
            return { state: 'view', mode: 'view', itemId: data.itemId, title: '测试活动',
              existing: { worksName: '原作', filenames: ['旧.pdf'] }, canEdit: true, workCutoff: null, requestSent: false };
          }
          const operation = data.mode === 'edit' ? 'youth_work_edit' : 'youth_work';
          const decision = await approve(operation, '原附件：旧.pdf\\n最终附件：新.pdf', signal);
          calls.push(['decision', decision, operation]);
          return { state: decision === 'approved' ? 'verified' : ['read_only', 'unavailable'].includes(decision) ? decision : 'cancelled', decision };
        },
        async workStatus(data) { calls.push(['status', data]); return { state: 'uncertain', planId: data.planId }; }
      },
      tools: { register: tool => registered.set(tool.name, tool) },
      inject(deps, callback) { if (deps.includes('userQuestions')) scopes.push(callback); },
      get(key) {
        if (key === 'userQuestions') {
          return {
            async ask({ questions: asked }) {
              askCount += 1;
              questions.push(...asked);
              return { answers: [{ id: asked[0].id, selected: [answer] }] };
            }
          };
        }
        if (key === 'sandboxPolicy') return { resolve: () => ({ mode }) };
        return null;
      }
    };
    apply(ctx);
    for (const scope of scopes) scope(ctx);
    const tool = registered.get('campus_submit_youth_work');
    const run = async (args, origin) => {
      calls.length = 0;
      const output = JSON.parse(await tool.execute(args, {
        agent: { session: { header: { origin } } },
        signal: new AbortController().signal
      }));
      record({ step: 'run', origin, args, output, calls: [...calls], askCount });
      return output;
    };
    await run({ itemId: '${ITEM_ID}', mode: 'view' }, 'main');
    await run({ itemId: '${ITEM_ID}', mode: 'view', worksName: '作品' }, 'main');
    await run({ itemId: '${ITEM_ID}', mode: 'view', filePaths: 'C:\\\\a.pdf' }, 'main');
    await run({ itemId: '${ITEM_ID}', mode: 'other', worksName: '作品', filePaths: 'C:\\\\a.pdf' }, 'main');
    await run({ itemId: '${ITEM_ID}', mode: 'edit' }, 'main');
    await run({ itemId: '${ITEM_ID}', mode: 'edit', worksName: '新作' }, 'subagent');
    await run({ itemId: '${ITEM_ID}', mode: 'edit', worksName: '新作' }, 'main');
    await run({ itemId: '${ITEM_ID}', mode: 'edit', worksName: '新作', filePaths: 'C:\\\\a.pdf' }, 'main');
    answer = '不覆盖';
    await run({ itemId: '${ITEM_ID}', mode: 'edit', worksName: '新作', filePaths: 'C:\\\\a.pdf' }, 'main');
    answer = '确认覆盖并重新提交';
    mode = 'read-only';
    await run({ itemId: '${ITEM_ID}', mode: 'edit', worksName: '新作' }, 'main');
    mode = 'workspace-write';
    await run({ planId: '33333333-3333-3333-4444-555555555555', mode: 'edit' }, 'main');
    record({ step: 'questions', questions: questions.map(question => ({
      id: question.id, question: question.question,
      labels: question.options.map(option => option.label), detail: question.detail
    })) });
    record({ step: 'done' });
  `);
  await new Promise((resolvePromise, reject) => {
    const proc = spawn(process.execPath, ['--no-warnings', child], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    proc.stderr.on('data', chunk => { stderr += chunk; });
    proc.on('error', reject);
    proc.on('exit', code => code === 0 ? resolvePromise() : reject(new Error(stderr)));
  });
  const events = readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const runs = events.filter(event => event.step === 'run');
  assert.equal(runs.length, 11);

  assert.equal(runs[0].output.state, 'view');
  assert.equal(runs[0].output.planId, undefined);
  assert.deepEqual(runs[0].calls, [['submit', { itemId: ITEM_ID, mode: 'view' }]]);
  assert.equal(runs[0].askCount, 0);

  for (const index of [1, 2, 3, 4]) {
    assert.equal(runs[index].output.state, 'invalid', `run ${index}`);
    assert.equal(runs[index].output.requestSent, false);
    assert.deepEqual(runs[index].calls, [], `run ${index}`);
    assert.equal(runs[index].askCount, 0, `run ${index}`);
  }
  assert.equal(runs[5].origin, 'subagent');
  assert.equal(runs[5].output.state, 'unavailable');
  assert.deepEqual(runs[5].calls, []);
  assert.equal(runs[5].askCount, 0);

  assert.equal(runs[6].output.state, 'verified');
  assert.deepEqual(runs[6].calls, [
    ['submit', { itemId: ITEM_ID, mode: 'edit', worksName: '新作' }],
    ['decision', 'approved', 'youth_work_edit']
  ]);
  assert.equal(runs[6].askCount, 1);

  assert.equal(runs[7].output.state, 'verified');
  assert.deepEqual(runs[7].calls, [
    ['submit', { itemId: ITEM_ID, mode: 'edit', worksName: '新作', filePaths: 'C:\\a.pdf' }],
    ['decision', 'approved', 'youth_work_edit']
  ]);
  assert.equal(runs[7].askCount, 2);

  assert.equal(runs[8].output.state, 'cancelled');
  assert.deepEqual(runs[8].calls[1], ['decision', 'cancelled', 'youth_work_edit']);
  assert.equal(runs[8].askCount, 3);

  assert.equal(runs[9].output.state, 'read_only');
  assert.deepEqual(runs[9].calls[1], ['decision', 'read_only', 'youth_work_edit']);
  assert.equal(runs[9].askCount, 3);

  assert.equal(runs[10].output.state, 'invalid');
  assert.deepEqual(runs[10].calls, []);
  assert.equal(runs[10].askCount, 3);

  const asked = events.at(-2);
  assert.equal(asked.step, 'questions');
  assert.equal(asked.questions.length, 3);
  for (const question of asked.questions) {
    assert.equal(question.id, 'youth_work_edit');
    assert.equal(question.question, '确认覆盖青春科大已有作品并重新提交？');
    assert.deepEqual(question.labels, ['不覆盖', '确认覆盖并重新提交']);
    assert.equal(question.detail, '    原附件：旧.pdf\n    最终附件：新.pdf');
  }
  assert.deepEqual(events.at(-1), { step: 'done' });
});

function createHookRunner() {
  let hooks = {};
  let cursor = 0;
  let effects = [];
  const react = {
    Fragment: 'Fragment',
    Component: class Component { constructor(props) { this.props = props; } },
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat() }),
    jsx: (type, props) => ({ type, props: props ?? {}, children: [].concat(props?.children ?? []) }),
    jsxs: (type, props) => ({ type, props: props ?? {}, children: [].concat(props?.children ?? []) }),
    useState: init => {
      const i = cursor++;
      if (!(i in hooks)) hooks[i] = { value: typeof init === 'function' ? init() : init };
      const cell = hooks[i];
      return [cell.value, next => { cell.value = typeof next === 'function' ? next(cell.value) : next; }];
    },
    useEffect: fn => { effects.push(fn); return () => {}; },
    useLayoutEffect: fn => { effects.push(fn); return () => {}; },
    useMemo: fn => fn(),
    useCallback: fn => fn(),
    useRef: init => {
      const i = cursor++;
      if (!(i in hooks)) hooks[i] = { current: init };
      return hooks[i];
    },
    useId: () => 'id'
  };
  const find = (node, predicate, found = []) => {
    if (Array.isArray(node)) { node.forEach(child => find(child, predicate, found)); return found; }
    if (!node || typeof node !== 'object') return found;
    if (predicate(node)) found.push(node);
    find(node.children, predicate, found);
    find(node.props?.footer, predicate, found);
    find(node.props?.action, predicate, found);
    find(node.props?.badge, predicate, found);
    find(node.props?.title, predicate, found);
    return found;
  };
  const textOf = node => {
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
    mount: (Component, props) => { hooks = {}; cursor = 0; effects = []; return Component(props); },
    render: (Component, props) => { cursor = 0; effects = []; return Component(props); },
    flushEffects: async () => {
      const queue = effects.splice(0);
      for (const fn of queue) await fn();
    },
    find,
    textOf
  };
}

let toolCardsCode;
async function loadToolCards(runner) {
  if (!toolCardsCode) {
    const full = join(ROOT, 'src/client/ToolCards.jsx');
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
    toolCardsCode = out.text;
  }
  const mod = { exports: {} };
  const sandbox = {
    console, setTimeout, clearTimeout, setInterval, clearInterval, AbortController, AbortSignal, URL,
    Element: class Element {},
    window: { addEventListener() {}, removeEventListener() {} },
    document: { addEventListener() {}, removeEventListener() {} }
  };
  vm.runInNewContext(`(function(module, exports, require) {${toolCardsCode}})`, sandbox)(
    mod,
    mod.exports,
    id => {
      if (id === 'react' || id === 'react/jsx-runtime') return runner.react;
      throw new Error(`Unexpected require: ${id}`);
    }
  );
  return mod.exports;
}

function renderCardTree(runner, Component, props) {
  const expand = node => {
    if (Array.isArray(node)) return node.map(expand);
    if (!node || typeof node !== 'object') return node;
    if (typeof node.type === 'function') return expand(node.type({ ...node.props, children: node.children }));
    return { ...node, children: expand(node.children) };
  };
  return expand(runner.mount(Component, props));
}

test('youth work receipt card shows activity, work name and only marks verified as checked', async () => {
  const runner = createHookRunner();
  const { ReceiptToolCard } = await loadToolCards(runner);
  const CHECK_ICON_PATH = 'M5 12l5 5L20 7';
  const render = result => renderCardTree(runner, ReceiptToolCard, {
    toolName: 'campus_submit_youth_work',
    phase: 'result',
    block: { result }
  });

  const verified = render({
    state: 'verified', planId: PLAN_ID, title: '校园摄影作品', worksName: '期末作品',
    message: '已向青春科大提交作品，并在官方作品记录中核实。'
  });
  const verifiedText = runner.textOf(verified);
  assert.equal(runner.textOf(runner.find(verified, node => node.props?.className === 'uc-tool-title')[0]), '第二课堂作品提交');
  assert.match(verifiedText, /已核验/);
  assert.match(verifiedText, /活动：校园摄影作品/);
  assert.match(verifiedText, /作品：期末作品/);
  assert.equal(runner.find(verified, node => node.props?.d === CHECK_ICON_PATH).length, 1);

  const uncertain = render({
    state: 'uncertain', planId: PLAN_ID, title: '校园摄影作品', worksName: '期末作品',
    message: '请求已受理，尚未在官方作品记录中核实；请稍后核对状态，避免重复提交。'
  });
  const uncertainText = runner.textOf(uncertain);
  assert.match(uncertainText, /待核实/);
  assert.match(uncertainText, /活动：校园摄影作品/);
  assert.match(uncertainText, /作品：期末作品/);
  assert.equal(runner.find(uncertain, node => node.props?.d === CHECK_ICON_PATH).length, 0);
});
