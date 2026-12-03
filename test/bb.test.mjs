import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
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
