import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createBb, BbError } from '../src/bb.mjs';
import { createBbActions } from '../src/bb-actions.mjs';
import { conversationApproval } from '../src/approval.mjs';

import { CONTENT, COURSE, NEW_ATTEMPT, OLD_ATTEMPT, createFake, sha } from './fixtures/bb-browser.mjs';

const approve = async () => true;

function makeBb(t, { dataDir = true } = {}) {
  const fake = createFake();
  const calls = [];
  const holder = { context: fake.context };
  const dir = dataDir ? mkdtempSync(join(tmpdir(), 'dsh-bb-test-')) : null;
  if (dir) t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bb = createBb({
    withSchoolContext: async (callback) => {
      calls.push(Date.now());
      return callback(holder.context);
    },
    dataDir: dir ?? undefined
  });
  return { bb, fake, calls, dir, holder };
}

function material() {
  return { filename:'synthetic.pdf', data:Buffer.from('synthetic-submission') };
}

test('reads courses and assignments within fixed paths without opening attempts', async (t) => {
  const { bb, fake } = makeBb(t);
  const courses = await bb.listCourses({});
  assert.equal(courses.count, 1);
  assert.equal(courses.courses[0].courseId, COURSE);

  const listing = await bb.listAssignments({ courseId: COURSE });
  assert.equal(listing.status, 'entries_found');
  assert.equal(listing.assignments.length, 1);
  assert.equal(listing.assignments[0].contentId, CONTENT);
  assert.equal(listing.attemptsOpened, false);
  assert.equal(fake.sim.views, 0, 'listing must not open the assignment entry');
});

test('bulk status checks overlap four at a time and preserve catalogue order without writes', { timeout: 2500 }, async () => {
  const ids = [CONTENT, '_21_1', '_22_1', '_23_1', '_24_1'];
  const fake = createFake({ assignmentIds: ids });
  const get = fake.context.request.get;
  const gate = Promise.withResolvers();
  const fourStarted = Promise.withResolvers();
  let count = 0, active = 0, peak = 0;
  fake.context.request.get = async (url, options) => {
    if (new URL(url).pathname === '/webapps/assignment/uploadAssignment') {
      assert.match(url, /mode=view/);
      peak = Math.max(peak, ++active);
      if (++count === 4) fourStarted.resolve();
      await gate.promise;
      active--;
    }
    return get(url, options);
  };
  const bb = createBb({ withSchoolContext: callback => callback(fake.context) });
  const result = bb.listAssignments({ courseId: COURSE, checkStatus: true });
  await fourStarted.promise;
  assert.equal(count, 4);
  gate.resolve();
  const out = await result;
  assert.deepEqual(out.assignments.map(row => row.contentId), ids);
  assert.ok(out.assignments.every(row => row.submissionState === 'not_submitted'));
  assert.equal(out.attemptsOpened, false);
  assert.equal(peak, 4);
  assert.equal(fake.sim.posts, 0);
});

test('inspect reports history without treating it as a new submission', async (t) => {
  const { bb, fake } = makeBb(t);
  fake.sim.history = true;
  fake.sim.attempt = OLD_ATTEMPT;
  const result = await bb.inspectAssignment({
    courseId: COURSE,
    contentId: CONTENT,
    includeAttachmentNames: true
  });
  assert.equal(result.pageKind, 'submission_history');
  assert.equal(result.submissionState, 'historical_attempt_present');
  assert.equal(result.attemptScope, 'currently_displayed_attempt');
  assert.equal(result.submittedByThisCall, false);
  assert.equal(result.newAttemptRequested, false);
  assert.deepEqual(result.attachmentNames, ['synthetic.pdf']);
  assert.equal(result.attemptTimeText, '26-12-2 上午10:00');
});

test('prepare freezes a local file and never uploads', async (t) => {
  const { bb, fake } = makeBb(t);
  const file = material();
  const result = await bb.prepareSubmission({
    courseId: COURSE,
    contentId: CONTENT,
    files: [file],
    comment: 'synthetic comment'
  });
  assert.equal(result.state, 'ready');
  assert.equal(result.canExecute, true);
  assert.equal(result.durable, true);
  assert.equal(fake.sim.posts, 0);
  assert.equal(fake.sim.files, null);
  assert.equal(result.files[0].filename, 'synthetic.pdf');
  assert.equal(result.files[0].sha256, sha(Buffer.from('synthetic-submission')));
});

test('requires owner confirmation and exact digest before any write', async (t) => {
  const { bb, fake } = makeBb(t);
  const file = material();
  const prepared = await bb.prepareSubmission({ courseId: COURSE, contentId: CONTENT, files: [file] });
  await assert.rejects(
    bb.submitAssignment({ preparationId: prepared.preparationId, expectedSha256: prepared.contentSha256 }),
    (error) => error instanceof BbError && error.code === 'confirmation_required'
  );
  await assert.rejects(
    bb.submitAssignment({
      preparationId: prepared.preparationId,
      expectedSha256: '0'.repeat(64)
    }, () => assert.fail('mismatched digest must not show the window')),
    (error) => error instanceof BbError
  );
  assert.equal(fake.sim.posts, 0);
  const status = await bb.submissionStatus({ preparationId: prepared.preparationId });
  assert.equal(status.state, 'ready');
});

test('submits once, verifies a new attempt and never posts again', async (t) => {
  const { bb, fake } = makeBb(t);
  const file = material();
  const prepared = await bb.prepareSubmission({
    courseId: COURSE,
    contentId: CONTENT,
    files: [file],
    comment: '中文附言：附件已核对。'
  });
  const result = await bb.submitAssignment({
    preparationId: prepared.preparationId,
    expectedSha256: prepared.contentSha256
  }, approve);
  assert.equal(result.state, 'verified', JSON.stringify({result:result.result,prepared}));
  assert.equal(result.result.verified, true);
  assert.equal(result.result.newAttemptId, NEW_ATTEMPT);
  assert.equal(result.result.filesMatch, true);
  assert.equal(fake.sim.posts, 1);

  const again = await bb.submitAssignment({
    preparationId: prepared.preparationId,
    expectedSha256: prepared.contentSha256
  }, () => assert.fail('a verified preparation must not prompt again'));
  assert.equal(again.state, 'verified');
  assert.equal(fake.sim.posts, 1, 'repeated submit must not POST again');
});

test('a preparation can only execute in the exact context that prepared it', async (t) => {
  const { bb, fake, holder } = makeBb(t);
  const file = material();
  const prepared = await bb.prepareSubmission({ courseId: COURSE, contentId: CONTENT, files: [file] });
  const other = createFake();
  holder.context = other.context;
  await assert.rejects(
    bb.submitAssignment({
      preparationId: prepared.preparationId,
      expectedSha256: prepared.contentSha256
    }, () => assert.fail('a different school session must not prompt')),
    (error) => error instanceof BbError && error.code === 'owner_mismatch'
  );
  assert.equal(other.sim.views, 0, 'owner mismatch must be rejected before any network read');
  assert.equal(fake.sim.posts, 0);
  const status = await bb.submissionStatus({ preparationId: prepared.preparationId });
  assert.equal(status.state, 'ready');

  holder.context = fake.context;
  const result = await bb.submitAssignment({
    preparationId: prepared.preparationId,
    expectedSha256: prepared.contentSha256
  }, approve);
  assert.equal(result.state, 'verified');
  assert.equal(fake.sim.posts, 1);
});

test('uncertain submission only recovers through read-only verification', async (t) => {
  const { bb, fake, holder } = makeBb(t);
  const file = material();
  fake.sim.receiptWrong = true;
  const prepared = await bb.prepareSubmission({ courseId: COURSE, contentId: CONTENT, files: [file] });
  const result = await bb.submitAssignment({
    preparationId: prepared.preparationId,
    expectedSha256: prepared.contentSha256
  }, approve);
  assert.equal(result.state, 'uncertain');
  assert.equal(fake.sim.posts, 1);

  const repeated = await bb.submitAssignment({
    preparationId: prepared.preparationId,
    expectedSha256: prepared.contentSha256
  }, () => assert.fail('an uncertain preparation must not prompt again'));
  assert.equal(repeated.state, 'uncertain');
  assert.equal(fake.sim.posts, 1, 'an uncertain result must not be replayed');

  const other = createFake();
  holder.context = other.context;
  const skipped = await bb.submissionStatus({
    preparationId: prepared.preparationId,
    verify: true
  });
  assert.equal(skipped.verificationSkipped, 'owner_mismatch');
  assert.equal(skipped.state, 'uncertain');
  assert.equal(other.sim.views, 0);
  assert.equal(other.sim.downloads, 0);
  holder.context = fake.context;
  fake.sim.receiptWrong = false;
  const verified = await bb.submissionStatus({
    preparationId: prepared.preparationId,
    verify: true
  });
  assert.equal(verified.state, 'verified');
  assert.equal(verified.result.filesMatch, true);
  assert.equal(fake.sim.posts, 1);
});

test('unknown deadline or a past deadline stops before the write', async (t) => {
  const { bb, fake } = makeBb(t);
  const file = material();
  fake.sim.formDue = '2000年1月1日 下午11:59';
  const prepared = await bb.prepareSubmission({ courseId: COURSE, contentId: CONTENT, files: [file] });
  assert.equal(prepared.deadlineKnown, true);
  assert.equal(prepared.canExecute, false);
  const result = await bb.submitAssignment({
    preparationId: prepared.preparationId,
    expectedSha256: prepared.contentSha256
  }, approve);
  assert.equal(result.state, 'stopped_before_write');
  assert.equal(fake.sim.posts, 0);
});

test('duplicate preparation for the same frozen plan returns one id', async (t) => {
  const { bb } = makeBb(t);
  const file = material();
  const first = await bb.prepareSubmission({ courseId: COURSE, contentId: CONTENT, files: [file] });
  const second = await bb.prepareSubmission({ courseId: COURSE, contentId: CONTENT, files: [file] });
  assert.equal(first.preparationId, second.preparationId);
});

test('a durable job cannot execute after the preparing process is gone', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-bb-restart-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const first = createFake();
  const writer = createBb({
    withSchoolContext: async (callback) => callback(first.context),
    dataDir: dir
  });
  const file = material();
  const prepared = await writer.prepareSubmission({
    courseId: COURSE,
    contentId: CONTENT,
    files: [file]
  });

  const second = createFake();
  const reader = createBb({
    withSchoolContext: async (callback) => callback(second.context),
    dataDir: dir
  });
  await assert.rejects(
    reader.submitAssignment({
      preparationId: prepared.preparationId,
      expectedSha256: prepared.contentSha256
    }, () => assert.fail('a record from another process must not prompt')),
    (error) => error instanceof BbError && error.code === 'owner_mismatch'
  );
  assert.equal(second.sim.views, 0);
  assert.equal(second.sim.posts, 0);
  const status = await reader.submissionStatus({ preparationId: prepared.preparationId });
  assert.equal(status.state, 'ready');
  assert.equal(status.ownerBound, false);
});

test('BB accepts only an exact conversation decision for the prepared materials', async t => {
  const {bb,fake}=makeBb(t);
  let decision='不提交', onApproval, shown, readOnly=false;
  const agent={session:{header:{}}};
  const approve=conversationApproval({get:key=>key==='userQuestions'?{async ask(request){
    assert.equal(request.agent,agent);
    [shown]=request.questions;
    onApproval?.();
    if(decision==='unavailable') throw Error('No DSH answerer');
    return {answers:[{id:'bb',selected:[decision]}]};
  }}:key==='sandboxPolicy'?{resolve:()=>({mode:readOnly?'read-only':'workspace-write'})}:undefined},{agent});
  const actions=createBbActions({bb});
  const draft=await actions.request({courseId:COURSE,contentId:CONTENT});
  const ready=await actions.prepare({id:draft.id,files:[material()],comment:'核对附件'});
  const sha256=ready.preparation.contentSha256;
  const args={id:draft.id,sha256,authorized:true,confirmation:'approved'};
  const confirm=signal=>actions.confirm(args,approve,signal??new AbortController().signal);
  await assert.rejects(confirm(), /已取消/);
  assert.equal(fake.sim.posts,0);
  assert.equal(shown.id,'bb');
  assert.equal(shown.intent.always,undefined);
  assert.match(shown.detail,/作业："合成作业"\n    课程编号："_1_1"/);
  assert.match(shown.detail,/synthetic\.pdf.*核对附件/s);
  decision='unavailable';
  await assert.rejects(confirm(), /没有收到对话确认/);
  assert.equal(fake.sim.posts,0);
  const aborted = new AbortController();
  aborted.abort();
  decision='确认提交';
  await assert.rejects(confirm(aborted.signal), /已失效/);
  assert.equal(fake.sim.posts,0);
  const during = new AbortController();
  onApproval=()=>during.abort();
  await assert.rejects(confirm(during.signal), /没有收到对话确认|已失效/);
  assert.equal(fake.sim.posts,0);
  onApproval=()=>{readOnly=true;};
  await assert.rejects(confirm(), /只读/);
  assert.equal(fake.sim.posts,0);
  readOnly=false; onApproval=null;
  const result=await confirm();
  assert.equal(result.preparation.state,'verified');
  await assert.rejects(confirm(), /不匹配/);
  assert.equal(fake.sim.posts,1);
});

function workerDirectory(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-bb-concurrent-'));
  const cleanup = [];
  t.after(async () => {
    await Promise.all(cleanup.map(stop => stop()));
    rmSync(dir, {recursive:true, force:true});
  });
  return {dir, cleanup};
}

async function startWorker({dir, cleanup}) {
  const child = fork(new URL('./fixtures/bb-approval-worker.mjs', import.meta.url), [dir], {execArgv:[]});
  const exited = once(child, 'exit');
  cleanup.push(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  });
  function next(type) {
    return new Promise((resolve, reject) => {
      const onExit = () => reject(new Error(`BB worker exited before ${type}`));
      const onMessage = (message) => {
        if (message.type !== type && message.type !== 'error') return;
        child.off('message', onMessage);
        child.off('exit', onExit);
        if (message.type === 'error') reject(new Error(message.message));
        else resolve(message);
      };
      child.on('message', onMessage);
      child.once('exit', onExit);
    });
  }
  await next('ready');
  return {
    next,
    send: (type, value) => child.send({type, value}),
    async stop() { child.disconnect(); await exited; },
    async crash() { child.kill(); assert.deepEqual(await exited, [null, 'SIGTERM']); }
  };
}

test('two processes sharing a BB profile only open one approval and send one POST', { timeout: 8_000 }, async (t) => {
  const shared = workerDirectory(t);
  const a = await startWorker(shared);
  const b = await startWorker(shared);

  const aPrepared = a.next('prepared'), bPrepared = b.next('prepared');
  a.send('prepare');
  b.send('prepare');
  const [first, second] = await Promise.all([aPrepared, bPrepared]);
  assert.notEqual(first.preparationId, second.preparationId, 'each process prepared in its own school session');
  assert.equal(first.sha256, second.sha256, 'the material and official baseline are identical');

  const parentApproval = a.next('window'), parentOutcome = a.next('outcome'), childOutcome = b.next('outcome');
  a.send('confirm');
  await parentApproval;
  b.send('confirm');
  const blocked = await childOutcome;
  assert.deepEqual(blocked, {type:'outcome', code:'approval_pending', approvals:0, posts:0});

  a.send('decision', 'approved');
  assert.deepEqual(await parentOutcome, {type:'outcome', state:'verified', approvals:1, posts:1});
  const repeat = b.next('outcome');
  b.send('confirm');
  assert.deepEqual(await repeat, {type:'outcome', code:'already_verified', approvals:0, posts:0});
  await Promise.all([a.stop(), b.stop()]);
});

test('cancelling a shared BB approval lets another process request a new one', { timeout: 8_000 }, async (t) => {
  const shared = workerDirectory(t);
  const a = await startWorker(shared);
  const b = await startWorker(shared);

  const aPrepared = a.next('prepared'), bPrepared = b.next('prepared');
  a.send('prepare');
  b.send('prepare');
  await Promise.all([aPrepared, bPrepared]);
  const aWindow = a.next('window'), aOutcome = a.next('outcome');
  a.send('confirm');
  await aWindow;
  a.send('decision', 'cancelled');
  const cancelled = await aOutcome;
  assert.equal(cancelled.posts, 0);
  assert.equal(cancelled.approvals, 1);
  assert.match(cancelled.message, /已取消/);

  const bWindow = b.next('window'), bOutcome = b.next('outcome');
  b.send('confirm');
  await bWindow;
  b.send('decision', 'approved');
  assert.deepEqual(await bOutcome, {type:'outcome', state:'verified', approvals:1, posts:1});
  await Promise.all([a.stop(), b.stop()]);
});

test('a crashed BB confirmer blocks only until its approval lease expires', { timeout: 8_000 }, async (t) => {
  const shared = workerDirectory(t);
  const a = await startWorker(shared);
  const prepared = a.next('prepared');
  a.send('prepare');
  const {preparationId} = await prepared;
  const aWindow = a.next('window');
  a.send('confirm');
  await aWindow;
  const journal = JSON.parse(readFileSync(join(shared.dir, 'bb-submissions.json'), 'utf8'));
  const deadline = journal.jobs.find(job => job.id === preparationId).approval.expiresAt;
  assert.ok(deadline > Date.now() && deadline <= Date.now() + 120_000);
  await a.crash();

  const b = await startWorker(shared);
  const bPrepared = b.next('prepared');
  b.send('prepare');
  await bPrepared;
  const blocked = b.next('outcome');
  b.send('confirm');
  assert.deepEqual(await blocked, {type:'outcome', code:'approval_pending', approvals:0, posts:0});

  // Advance only the worker's clock, not the persisted lease or system time.
  b.send('clock', deadline + 1);
  const bWindow = b.next('window'), recovered = b.next('outcome');
  b.send('confirm');
  await bWindow;
  b.send('decision', 'approved');
  assert.deepEqual(await recovered, {type:'outcome', state:'verified', approvals:1, posts:1});
  await b.stop();
});

test('inspectAssignment detects unsubmitted and draft upload forms without opening attempts', async (t) => {
  const { bb, fake } = makeBb(t);
  const unsubmitted = await bb.inspectAssignment({ courseId: COURSE, contentId: CONTENT });
  assert.equal(unsubmitted.pageKind, 'upload_form');
  assert.equal(unsubmitted.submissionState, 'not_submitted');
  assert.equal(unsubmitted.submitted, false);
  assert.equal(unsubmitted.attemptOpened, false);
  assert.equal(unsubmitted.uploadSupported, true);
  assert.equal(unsubmitted.dueAt, '2099-01-01T23:59:00+08:00');
  assert.equal(fake.sim.posts, 0);

  const draftContext = {
    newPage: fake.context.newPage,
    request: {
      async get(url) {
        const parsed = new URL(url, 'https://www.bb.ustc.edu.cn');
        if (parsed.pathname === '/webapps/assignment/uploadAssignment') {
          return {
            status: () => 200,
            ok: () => true,
            headers: () => ({ 'content-type': 'text/html; charset=utf-8' }),
            text: async () => `<html><body><div id="contentPanel">截止日期 2099年1月1日 下午11:59 满分 100
              <form id="uploadAssignmentFormId" action="/webapps/assignment/uploadAssignment?action=submit" method="post" enctype="multipart/form-data">
                <input name="course_id" value="${COURSE}" type="hidden">
                <input name="content_id" value="${CONTENT}" type="hidden">
                <input name="attempt_id" value="_8_1" type="hidden">
                <textarea id="studentSubmission.text"></textarea>
              </form></div></body></html>`
          };
        }
        return fake.context.request.get(url);
      }
    }
  };
  const draftBb = createBb({ withSchoolContext: async (cb) => cb(draftContext) });
  const draft = await draftBb.inspectAssignment({ courseId: COURSE, contentId: CONTENT });
  assert.equal(draft.pageKind, 'upload_form_draft');
  assert.equal(draft.submissionState, 'draft_present');
  assert.equal(draft.submitted, false);
});

test('listAssignments with checkStatus checks submitted, unsubmitted, and group assignments safely', async (t) => {
  const htmlRes = (html) => ({
    status: () => 200,
    ok: () => true,
    headers: () => ({ 'content-type': 'text/html; charset=utf-8' }),
    text: async () => html
  });
  const context = {
    async newPage() { throw new Error('must not open browser page'); },
    request: {
      async get(url) {
        const parsed = new URL(url, 'https://www.bb.ustc.edu.cn');
        if (parsed.pathname === '/webapps/blackboard/execute/launcher') {
          return htmlRes(`<html><body><ul id="courseMenuPalette_contents">
            <li><a href="/webapps/blackboard/content/listContent.jsp?course_id=${COURSE}&amp;content_id=_9_1">课程内容</a></li>
          </ul></body></html>`);
        }
        if (parsed.pathname === '/webapps/blackboard/content/listContent.jsp') {
          return htmlRes(`<html><body><ul>
            <li><h3><a href="/webapps/assignment/uploadAssignment?course_id=${COURSE}&amp;content_id=_2_1&amp;mode=view&amp;group_id=">作业一</a></h3></li>
            <li><h3><a href="/webapps/assignment/uploadAssignment?course_id=${COURSE}&amp;content_id=_2_2&amp;mode=view&amp;group_id=">作业二</a></h3></li>
            <li><h3><a href="/webapps/assignment/uploadAssignment?course_id=${COURSE}&amp;content_id=_2_3&amp;mode=view&amp;group_id=_7_1">小组作业三</a></h3></li>
          </ul></body></html>`);
        }
        if (parsed.pathname === '/webapps/assignment/uploadAssignment') {
          const contentId = parsed.searchParams.get('content_id');
          if (contentId === '_2_1') {
            return htmlRes(`<html><body><h1 id="pageTitleHeader">复查提交历史记录: 作业一</h1>
              <div id="assignmentInfo"><h3>截止日期</h3><p>2099年1月1日 下午11:59</p></div>
              <h3 id="currentAttempt_label"><span class="mainLabel">尝试</span><span class="dateStamp">26-12-2 上午10:00</span></h3>
              <ul id="currentAttempt_submissionList"><li><a class="attachment">a.pdf</a></li></ul></body></html>`);
          }
          if (contentId === '_2_2') {
            return htmlRes(`<html><body><h1 id="pageTitleHeader">上载作业：作业二</h1>
              <div id="contentPanel">截止日期 2099年1月2日 下午11:59 满分 100
              <form id="uploadAssignmentFormId" action="/webapps/assignment/uploadAssignment?action=submit" method="post" enctype="multipart/form-data">
                <input name="course_id" value="${COURSE}" type="hidden">
                <input name="content_id" value="_2_2" type="hidden">
                <input name="attempt_id" value="" type="hidden">
                <input id="newFile_chooseLocalFile" type="file" multiple>
                <input name="bottom_提交" value="提交" type="submit">
              </form></div></body></html>`);
          }
        }
        return htmlRes('not found');
      }
    }
  };
  const bb = createBb({ withSchoolContext: async (cb) => cb(context) });
  const result = await bb.listAssignments({ courseId: COURSE, checkStatus: true });
  assert.equal(result.statusChecked, true);
  assert.equal(result.attemptsOpened, false);
  assert.equal(result.assignments.length, 3);
  assert.equal(result.assignments[0].submissionState, 'historical_attempt_present');
  assert.equal(result.assignments[0].attachmentCount, 1);
  assert.equal(result.assignments[1].submissionState, 'not_submitted');
  assert.equal(result.assignments[1].dueTextAvailable, true);
  assert.equal(result.assignments[2].submissionState, 'unknown');
  assert.match(result.assignments[2].statusNote, /小组作业/);
});

test('submitDirect reads local file paths and submits directly with official receipt without confirmation', async (t) => {
  const { fake, bb } = makeBb(t);
  const actions = createBbActions({ bb });
  const tempDir = mkdtempSync(join(tmpdir(), 'dsh-bb-direct-'));
  t.after(() => rmSync(tempDir, { recursive: true, force: true }));
  const reportPath = join(tempDir, 'synthetic.pdf');
  const emptyPath = join(tempDir, 'empty.txt');
  writeFileSync(reportPath, Buffer.from('synthetic-submission'));
  writeFileSync(emptyPath, Buffer.alloc(0));

  await assert.rejects(
    actions.submitDirect({ courseId: COURSE, contentId: CONTENT, filePaths: [join(tempDir, 'missing.pdf')] }),
    /找不到本机文件/
  );
  await assert.rejects(
    actions.submitDirect({ courseId: COURSE, contentId: CONTENT, filePaths: [emptyPath] }),
    /文件为空/
  );

  const submitted = await actions.submitDirect({
    courseId: COURSE,
    contentId: CONTENT,
    filePaths: [reportPath],
    comment: '直交测试'
  });
  assert.equal(submitted.preparation.state, 'verified');
  assert.equal(submitted.preparation.result.newAttemptId, NEW_ATTEMPT);
  assert.equal(fake.sim.posts, 1);
  assert.equal(fake.sim.files[0].name, 'synthetic.pdf');
});

test('listAssignments prioritizes date/time deadline lines over generic closing notes and history parses dueAt', async () => {
  const htmlRes = (html) => ({
    status: () => 200,
    ok: () => true,
    headers: () => ({ 'content-type': 'text/html; charset=utf-8' }),
    text: async () => html
  });
  const courseUrl = `https://www.bb.ustc.edu.cn/webapps/blackboard/execute/launcher?type=Course&id=${COURSE}`;
  const listPath = `/webapps/blackboard/content/listContent.jsp?course_id=${COURSE}&content_id=_9_1`;
  const hwPath = `/webapps/assignment/uploadAssignment?course_id=${COURSE}&content_id=_88_1&mode=view&group_id=`;
  const context = {
    async newPage() { throw new Error('must not open browser page'); },
    request: {
      async get(rawUrl) {
        const u = new URL(rawUrl, 'https://www.bb.ustc.edu.cn');
        const target = `${u.pathname}${u.search}`;
        if (rawUrl === courseUrl) {
          return htmlRes(`<div id="courseMenuPalette_contents"><a href="${listPath}">作业</a></div>`);
        }
        if (target === listPath) {
          return htmlRes(`<ul><li>
            <a href="${hwPath}">HW-4</a>
            <p>提交通道关闭后不再接受任何提交（不设补交）。</p>
            <p>本次作业的布置时间是 2026/11/27，完成时间是 2026/12/06（周日）。</p>
            <p>2026/12/07（周一）05:00 （24 小时制）是本次作业的最后提交时限。</p>
          </li></ul>`);
        }
        if (u.pathname === '/webapps/assignment/uploadAssignment') {
          return htmlRes(`<html><body><h1 id="pageTitleHeader">复查提交历史记录：HW-4</h1>
            <div id="assignmentInfo"><h3>截止日期</h3><p>2026年12月7日 上午5:00</p></div>
            <h3 id="currentAttempt_label"><span class="mainLabel">已完成</span><span class="dateStamp">26-12-3 上午10:00</span></h3>
            <ul id="currentAttempt_submissionList"></ul></body></html>`);
        }
        return htmlRes('not found');
      }
    }
  };
  const bb = createBb({ withSchoolContext: async (cb) => cb(context) });
  const checked = await bb.listAssignments({ courseId: COURSE, checkStatus: true });
  assert.equal(checked.assignments.length, 1);
  assert.match(checked.assignments[0].dueText[0], /2026年12月7日|最后提交时限/);
  assert.equal(checked.assignments[0].dueAt, '2026-12-07T05:00:00+08:00');
  const unchecked = await bb.listAssignments({ courseId: COURSE, checkStatus: false });
  assert.match(unchecked.assignments[0].dueText[0], /最后提交时限/);
  assert.match(unchecked.assignments[0].dueText[1], /完成时间/);
});

test('BB agenda keeps exact deadlines from the catalog and read-only detail, not date-only text or opening times', async () => {
  const html = (text, status = 200) => ({ status: () => status, headers: () => ({ 'content-type': 'text/html' }), text: async () => text });
  const reviewPaths = [];
  const item = (id, title, text) => `<li><a href="/webapps/assignment/uploadAssignment?course_id=${COURSE}&content_id=${id}&mode=view">${title}</a><p>${text}</p></li>`;
  const context = {
    async newPage() { assert.fail('no assignment navigation'); },
    request: {
      async get(url) {
        const { pathname, searchParams } = new URL(url);
        if (pathname.includes('/portal/')) return html(`<a href="/webapps/blackboard/execute/launcher?type=Course&id=${COURSE}">课程 A</a><a href="/webapps/blackboard/execute/launcher?type=Course&id=_9_9">拒绝访问的课</a>`);
        if (pathname.endsWith('/launcher')) return searchParams.get('id') === COURSE
          ? html(`<div id="courseMenuPalette_contents"><a href="/webapps/blackboard/content/listContent.jsp?course_id=${COURSE}">作业</a></div>`)
          : html('', 403);
        if (pathname.endsWith('/listContent.jsp')) return html(`<ul>
          ${item('_20_1', '凌晨截止', '2026/12/07（周一）00:01 是本次作业的最后提交时限。')}
          ${item('_20_2', '多时间歧义', '2026/12/06 23:00 开始提交，2026/12/07 05:00 截止。')}
          ${item('_20_3', '只有日期', '截止日期 2026/12/08。')}
          ${item('_20_4', '无效日期', '截止日期 2026/02/30 20:00。')}</ul>`);
        assert.match(pathname, /uploadAssignment$/);
        assert.equal(searchParams.get('mode'), 'view');
        const id = searchParams.get('content_id');
        reviewPaths.push(id);
        const due = id === '_20_2' ? '2026年12月7日 上午5:00' : '2026年12月8日';
        return html(`<h1 id="pageTitleHeader">复查提交历史记录</h1><div id="assignmentInfo"><h3>截止日期</h3><p>${due}</p></div>`);
      }
    }
  };
  const bb = createBb({ withSchoolContext: callback => callback(context) });
  const result = await bb.agenda();
  assert.equal(result.complete, false);
  assert.deepEqual(result.entries.map(({ title, date, start, end, courseTitle }) => [title, date, new Date(start).toISOString(), end === start, courseTitle]), [
    ['凌晨截止', '2026-12-07', '2026-12-06T16:01:00.000Z', true, '课程 A'],
    ['多时间歧义', '2026-12-07', '2026-12-06T21:00:00.000Z', true, '课程 A']
  ]);
  assert.deepEqual(reviewPaths.sort(), ['_20_2', '_20_3', '_20_4']);
  assert.equal(new URL(result.entries[0].url).searchParams.get('content_id'), '_20_1');
});
