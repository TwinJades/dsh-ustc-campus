import assert from 'node:assert/strict';
import { readdirSync, readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createBb } from '../src/bb.mjs';
import { createBbActions } from '../src/bb-actions.mjs';
import { CONTENT, COURSE, createFake } from './fixtures/bb-browser.mjs';

function makeBb() {
  const fake = createFake();
  const bb = createBb({ withSchoolContext: callback => callback({ request: fake.context.request }), withSchoolPage: callback => callback(fake.context) });
  return { bb, fake };
}

function material() {
  return { filename:'synthetic.pdf', data:Buffer.from('synthetic-submission') };
}

function tempReport(t, content = 'synthetic-submission') {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-bb-direct-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'synthetic.pdf');
  writeFileSync(file, Buffer.from(content));
  return { dir, file };
}

function freezeHistory(fake) {
  let serverHistory = fake.sim.history;
  let frozen = true;
  Object.defineProperty(fake.sim, 'history', {
    configurable: true,
    get: () => serverHistory,
    set: (value) => { if (!frozen) serverHistory = value; }
  });
  return {
    unfreeze() { frozen = false; },
    freeze() { frozen = true; },
    set(value) { serverHistory = value; }
  };
}

test('reads courses and assignments within fixed paths without opening attempts', async (t) => {
  const { bb, fake } = makeBb();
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
  const bb = createBb({ withSchoolContext: callback => callback({ request: fake.context.request }), withSchoolPage: callback => callback(fake.context) });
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
  const { bb, fake } = makeBb();
  fake.sim.history = true;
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

test('手动链接仅保存作业目标，选附件后一次提交，回读且不重放', async () => {
  const {bb,fake} = makeBb();
  const actions = createBbActions({bb});
  const link = await actions.request({courseId:COURSE, contentId:CONTENT});
  assert.equal(link.state,'awaiting_materials');
  assert.equal(fake.sim.posts,0);
  const input = {id:link.id,files:[material()],comment:'实验报告'};
  const result = await actions.upload(input);
  assert.equal(result.state,'submitted');
  assert.equal(fake.sim.posts,1);
  assert.equal(fake.sim.views,4);
  assert.equal(fake.sim.downloads,0);
  assert.deepEqual(actions.list(),[]);
  assert.doesNotMatch(JSON.stringify(result),/synthetic.pdf|实验报告|sha256|receipt|preparation/);
  await assert.rejects(actions.upload(input),/失效/);
  assert.equal(fake.sim.posts,1);
});

test('换号后旧链接不可提交',async()=>{
  const {bb,fake}=makeBb();
  const actions=createBbActions({bb});
  const {id}=await actions.request({courseId:COURSE,contentId:CONTENT});
  actions.clear();
  await assert.rejects(actions.upload({id,files:[material()]}),/失效/);
  assert.equal(fake.sim.posts,0);
});

test('重交、迟交选项仍按校方页面判断；同一份作业不并发发送',async()=>{
  const {bb,fake}=makeBb();
  const submit=options=>bb.submitAssignment({courseId:COURSE,contentId:CONTENT,files:[material()],...options});
  fake.sim.formDue='2000年1月1日 下午11:59';
  await assert.rejects(submit(),/截止/);
  assert.equal(fake.sim.posts,0);
  const first=submit({allowLate:true});
  await assert.rejects(submit({allowLate:true}),/正在提交/);
  assert.equal((await first).state,'submitted');
  await assert.rejects(submit({allowLate:true}),/重交/);
  assert.equal((await submit({allowLate:true,resubmit:true})).state,'submitted');
  assert.equal(fake.sim.posts,2);
  assert.equal(fake.sim.downloads,0);
});

test('提交需要页面权限，预读后更换会话不会写入', async () => {
  const first = createFake(), second = createFake();
  const input = { courseId: COURSE, contentId: CONTENT, files: [material()] };
  const withSchoolContext = () => assert.fail('提交不得回退到请求入口');
  await assert.rejects(createBb({ withSchoolContext }).submitAssignment(input), /页面访问/);
  const recovery = [];
  const bb = createBb({ withSchoolContext, withSchoolPage(callback, options) {
    recovery.push(options.recover);
    return callback(recovery.length === 1 ? first.context : second.context);
  }});
  assert.equal((await bb.submitAssignment(input)).state, 'stopped_before_write');
  assert.deepEqual(recovery, [true, false]);
  assert.equal(first.sim.posts + second.sim.posts, 0);
});
test('提交表单夹带额外附件时中止，网络结果不明时不自动再发',async()=>{
  const {bb,fake}=makeBb();
  const input={courseId:COURSE,contentId:CONTENT,files:[material()]};
  fake.sim.pickerPlaceholder='unexpected';
  assert.equal((await bb.submitAssignment(input)).state,'stopped_before_write');
  assert.equal(fake.sim.posts,0);
  fake.sim.pickerPlaceholder=null;
  fake.sim.postStatus=503;
  assert.equal((await bb.submitAssignment(input)).state,'uncertain');
  assert.equal(fake.sim.posts,1);
});

test('inspectAssignment detects unsubmitted and draft upload forms without opening attempts', async (t) => {
  const { bb, fake } = makeBb();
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
  const draftBb = createBb({ withSchoolContext: callback => callback({ request: draftContext.request }), withSchoolPage: async (cb) => cb(draftContext) });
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
  const bb = createBb({ withSchoolContext: callback => callback({ request: context.request }), withSchoolPage: async (cb) => cb(context) });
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

test('直交需本人确认：预览后一次提交，回读确认成功，不落盘附件副本', async (t) => {
  const { fake, bb } = makeBb();
  fake.sim.pickerPlaceholder = 'empty';
  const actions = createBbActions({ bb, owner: () => 'owner-a', accountLabel: () => '测试账号' });
  const { dir: tempDir, file: reportPath } = tempReport(t);
  const emptyPath = join(tempDir, 'empty.txt');
  writeFileSync(emptyPath, Buffer.alloc(0));

  await assert.rejects(
    actions.submitDirect({ courseId: COURSE, contentId: CONTENT, filePaths: [join(tempDir, 'missing.pdf')] }),
    (error) => /找不到本机文件/.test(error.message) && !error.message.includes(tempDir)
  );
  await assert.rejects(
    actions.submitDirect({ courseId: COURSE, contentId: CONTENT, filePaths: [emptyPath] }),
    /文件为空/
  );
  await assert.rejects(actions.submitDirect({ filePaths: ['relative.pdf'] }), /绝对路径/);

  let previewText = null;
  const submitted = await actions.submitDirect({
    courseId: COURSE,
    contentId: CONTENT,
    filePaths: [reportPath],
    comment: '直交测试'
  }, undefined, async (preview) => {
    previewText = preview;
    return true;
  });
  assert.equal(previewText.account, '测试账号');
  assert.equal(previewText.assignment.title, '合成作业');
  assert.equal(previewText.assignment.courseId, COURSE);
  assert.equal(previewText.assignment.contentId, CONTENT);
  assert.equal(previewText.dueAt, '2099-01-01T23:59:00+08:00');
  assert.equal(previewText.comment, '直交测试');
  assert.deepEqual(previewText.attachments, [
    { filename: 'synthetic.pdf', sizeBytes: Buffer.byteLength('synthetic-submission') }
  ]);
  assert.equal(previewText.totalBytes, Buffer.byteLength('synthetic-submission'));
  assert.equal(previewText.resubmit, false);
  assert.match(previewText.resubmitEffect.message, /首次|新.*提交/);
  assert.doesNotMatch(JSON.stringify(previewText), new RegExp(tempDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.doesNotMatch(JSON.stringify(previewText), /[a-f0-9]{64}|sha256/i);
  assert.equal(submitted.state,'submitted');
  assert.match(submitted.message, /核对|记录/);
  assert.equal(fake.sim.views,4);
  assert.equal(fake.sim.downloads,0);
  assert.deepEqual(actions.list(),[]);
  assert.deepEqual(readdirSync(tempDir).sort(),['empty.txt','synthetic.pdf']);
  assert.equal(fake.sim.posts, 1);
  assert.equal(fake.sim.files[0].name, 'synthetic.pdf');
  assert.doesNotMatch(JSON.stringify(submitted), /synthetic\.pdf|直交测试|sha256/);
});

test('直交拒绝、过期和换号立即作废，确认前不上传不提交', async (t) => {
  const { file } = tempReport(t);
  const { bb, fake } = makeBb();
  let owner = 'owner-a';
  let clock = 1_000_000;
  const actions = createBbActions({ bb, owner: () => owner, accountLabel: () => '账号甲', now: () => clock });
  const data = { courseId: COURSE, contentId: CONTENT, filePaths: [file], comment: '附言' };

  let calls = 0;
  const rejected = await actions.submitDirect(data, undefined, async (preview) => {
    calls++;
    assert.equal(preview.account, '账号甲');
    assert.equal(preview.assignment.title, '合成作业');
    return false;
  });
  assert.equal(calls, 1);
  assert.equal(rejected.state, 'stopped_before_write');
  assert.match(rejected.message, /取消/);
  assert.equal(fake.sim.posts, 0);
  assert.deepEqual(actions.list(), []);

  const failedApprove = await actions.submitDirect(data, undefined, async () => { throw new Error('对话不可用'); });
  assert.equal(failedApprove.state, 'stopped_before_write');
  assert.match(failedApprove.message, /取消/);
  assert.equal(fake.sim.posts, 0);

  const changedOwner = await actions.submitDirect(data, undefined, async () => {
    owner = 'owner-b';
    return true;
  });
  assert.equal(changedOwner.state, 'stopped_before_write');
  assert.match(changedOwner.message, /切换/);
  assert.equal(fake.sim.posts, 0);
  owner = 'owner-a';

  const expiredNative = await actions.submitDirect(data, undefined, async () => {
    clock += 31 * 60_000;
    return true;
  });
  assert.equal(expiredNative.state, 'stopped_before_write');
  assert.match(expiredNative.message, /过期/);
  assert.equal(fake.sim.posts, 0);

  clock = 2_000_000;
  const staged = await actions.submitDirect(data);
  assert.equal(staged.state, 'stopped_before_write');
  assert.equal(actions.list().length, 1);
  clock += 31 * 60_000;
  assert.deepEqual(actions.list(), []);
  await assert.rejects(actions.decide({ id: staged.reviewId, challenge: 'x', decision: 'approve' }), /失效/);
  assert.equal(fake.sim.posts, 0);

  clock = 3_000_000;
  const stagedOwner = await actions.submitDirect(data);
  owner = 'owner-b';
  assert.deepEqual(actions.list(), []);
  await assert.rejects(actions.decide({ id: stagedOwner.reviewId, challenge: 'x', decision: 'approve' }), /失效|切换/);
  owner = 'owner-a';
  assert.deepEqual(actions.list(), []);
  assert.equal(fake.sim.posts, 0);
});

test('直交缺少确认时暂存桌面复查，challenge 仅由 list 返回，decide 一次性确认', async (t) => {
  const { dir, file } = tempReport(t);
  const { bb, fake } = makeBb();
  const actions = createBbActions({ bb, owner: () => 'owner-a', accountLabel: () => '账号甲' });
  const data = { courseId: COURSE, contentId: CONTENT, filePaths: [file], comment: '复查附言' };

  let nativePreview = null;
  await actions.submitDirect(data, undefined, async (preview) => { nativePreview = preview; return false; });
  assert.equal(fake.sim.posts, 0);

  const staged = await actions.submitDirect(data);
  assert.equal(staged.state, 'stopped_before_write');
  assert.match(staged.reviewId, /^[0-9a-f-]{36}$/);
  assert.equal(staged.challenge, undefined);
  assert.equal(fake.sim.posts, 0);
  const items = actions.list();
  assert.equal(items.length, 1);
  const draft = items[0];
  assert.equal(draft.id, staged.reviewId);
  assert.equal(draft.busy, false);
  assert.deepEqual(draft.directPreview, nativePreview);
  assert.match(draft.challenge, /^[0-9a-f]{64}$/);
  assert.deepEqual(draft.assignment, {
    courseId: COURSE, contentId: CONTENT, title: '合成作业',
    reviewUrl: `https://www.bb.ustc.edu.cn/webapps/assignment/uploadAssignment?course_id=${COURSE}&content_id=${CONTENT}&mode=view&group_id=`
  });
  assert.doesNotMatch(JSON.stringify(items), new RegExp(dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.doesNotMatch(JSON.stringify(staged), new RegExp(draft.challenge));
  assert.equal(draft.directPreview.account, '账号甲');
  assert.equal(draft.directPreview.comment, '复查附言');
  assert.deepEqual(draft.directPreview.attachments, [
    { filename: 'synthetic.pdf', sizeBytes: Buffer.byteLength('synthetic-submission') }
  ]);

  await assert.rejects(actions.upload({ id: draft.id, files: [material()] }), /核对页|确认/);
  assert.equal(fake.sim.posts, 0);
  await assert.rejects(
    actions.decide({ id: draft.id, challenge: '0'.repeat(64), decision: 'approve' }),
    /凭据|无效/
  );
  assert.equal(fake.sim.posts, 0);
  assert.equal(actions.list().length, 1, 'wrong challenge must not consume the draft');

  const rejected = await actions.decide({ id: draft.id, challenge: draft.challenge, decision: 'reject' });
  assert.equal(rejected.state, 'stopped_before_write');
  assert.match(rejected.message, /取消/);
  assert.equal(fake.sim.posts, 0);
  assert.deepEqual(actions.list(), []);
  await assert.rejects(actions.decide({ id: draft.id, challenge: draft.challenge, decision: 'approve' }), /失效/);

  const staged2 = await actions.submitDirect(data);
  const draft2 = actions.list().find((row) => row.id === staged2.reviewId);
  const submitted = await actions.decide({ id: draft2.id, challenge: draft2.challenge, decision: 'approve' });
  assert.equal(submitted.state, 'submitted');
  assert.equal(fake.sim.posts, 1);
  assert.deepEqual(actions.list(), []);
  await assert.rejects(actions.decide({ id: draft2.id, challenge: draft2.challenge, decision: 'approve' }), /失效/);
  assert.equal(fake.sim.posts, 1);
  assert.doesNotMatch(JSON.stringify(submitted), new RegExp(dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.doesNotMatch(JSON.stringify(submitted), /synthetic\.pdf|复查附言|sha256/);
});

test('直交附件或作业在预览后变化会作废草稿，不上传也不提交', async (t) => {
  const { file } = tempReport(t, 'original-content');
  const { bb, fake } = makeBb();
  const actions = createBbActions({ bb, owner: () => 'owner-a', accountLabel: () => '账号甲' });
  const data = { courseId: COURSE, contentId: CONTENT, filePaths: [file] };

  const changedDuringApprove = await actions.submitDirect(data, undefined, async () => {
    writeFileSync(file, Buffer.from('changed-before-send'));
    return true;
  });
  assert.equal(changedDuringApprove.state, 'stopped_before_write');
  assert.match(changedDuringApprove.message, /变化/);
  assert.equal(fake.sim.posts, 0);
  assert.deepEqual(actions.list(), []);

  const { file: stagedFile } = tempReport(t, 'original-content');
  const staged = await actions.submitDirect({ ...data, filePaths: [stagedFile], comment: '复查' });
  const draft = actions.list().find((row) => row.id === staged.reviewId);
  writeFileSync(stagedFile, Buffer.from('changed-after-preview'));
  const changedBeforeConfirm = await actions.decide({
    id: draft.id, challenge: draft.challenge, decision: 'approve'
  });
  assert.equal(changedBeforeConfirm.state, 'stopped_before_write');
  assert.match(changedBeforeConfirm.message, /变化/);
  assert.equal(fake.sim.posts, 0);
  assert.deepEqual(actions.list(), []);

  const { file: goneFile } = tempReport(t, 'removed-before-confirm');
  const stagedGone = await actions.submitDirect({ ...data, filePaths: [goneFile] });
  const goneDraft = actions.list().find((row) => row.id === stagedGone.reviewId);
  rmSync(goneFile);
  const gone = await actions.decide({ id: goneDraft.id, challenge: goneDraft.challenge, decision: 'approve' });
  assert.equal(gone.state, 'stopped_before_write');
  assert.match(gone.message, /变化|找不到/);
  assert.equal(fake.sim.posts, 0);
  assert.deepEqual(actions.list(), []);
});

test('人工链接与直交复查共用一次性消费和在途互斥', async (t) => {
  const { file } = tempReport(t);
  const first = makeBb();
  const actions = createBbActions({ bb: first.bb, owner: () => 'owner-a', accountLabel: () => '账号甲' });
  const link = await actions.request({ courseId: COURSE, contentId: CONTENT });
  assert.equal(link.assignment.account, '账号甲');
  assert.match(link.assignment.dueAt, /^2099-/);
  assert.equal(link.assignment.resubmitEffect.previousAttemptPresent, false);
  let busyError = null;
  const submitted = await actions.submitDirect({
    courseId: COURSE, contentId: CONTENT, filePaths: [file]
  }, undefined, async () => {
    try { await actions.upload({ id: link.id, files: [material()] }); }
    catch (error) { busyError = error; }
    return true;
  });
  assert.match(busyError?.message ?? '', /正在提交/);
  assert.equal(submitted.state, 'submitted');
  assert.equal(first.fake.sim.posts, 1);
  assert.deepEqual(actions.list(), []);

  const second = makeBb();
  const actions2 = createBbActions({ bb: second.bb, owner: () => 'owner-a', accountLabel: () => '账号甲' });
  const manual = await actions2.request({ courseId: COURSE, contentId: CONTENT });
  const staged = await actions2.submitDirect({ courseId: COURSE, contentId: CONTENT, filePaths: [file] });
  const draft = actions2.list().find((row) => row.id === staged.reviewId);
  const decided = await actions2.decide({ id: draft.id, challenge: draft.challenge, decision: 'approve' });
  assert.equal(decided.state, 'submitted');
  assert.equal(second.fake.sim.posts, 1);
  await assert.rejects(actions2.upload({ id: manual.id, files: [material()] }), /失效/);
  assert.equal(second.fake.sim.posts, 1);
  assert.deepEqual(actions2.list(), []);
});

test('结果不明只核对不重试，未知状态跨重启保留，回读核实后按结果收口', async (t) => {
  const { file } = tempReport(t);
  const { bb, fake } = makeBb();
  const history = freezeHistory(fake);
  fake.sim.postStatus = 503;
  const dir = mkdtempSync(join(tmpdir(), 'dsh-bb-state-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const owner = 'owner-a';
  const actions = createBbActions({ bb, dataDir: dir, owner: () => owner, accountLabel: () => '账号甲' });
  const data = { courseId: COURSE, contentId: CONTENT, filePaths: [file], comment: 'secret-comment' };

  const first = await actions.submitDirect(data, undefined, async () => true);
  assert.equal(first.state, 'uncertain');
  assert.match(first.message, /核对|不明|重复/);
  assert.equal(fake.sim.posts, 1);
  assert.doesNotMatch(JSON.stringify(first), /synthetic\.pdf|secret-comment/);
  const stored = readFileSync(join(dir, 'bb-submissions.json'), 'utf8');
  assert.doesNotMatch(stored, /synthetic\.pdf|secret-comment|sha256/);
  const parsed = JSON.parse(stored);
  assert.equal(parsed.version, 1);
  assert.equal(parsed.rows.length, 1);
  assert.ok(['executing', 'uncertain'].includes(parsed.rows[0].state));
  assert.equal(parsed.rows[0].owner, owner);

  const restarted = createBbActions({ bb, dataDir: dir, owner: () => owner, accountLabel: () => '账号甲' });
  let approveCalls = 0;
  const second = await restarted.submitDirect(data, undefined, async () => { approveCalls++; return true; });
  assert.equal(approveCalls, 0);
  assert.equal(second.state, 'uncertain');
  assert.match(second.message, /核对|重新发起/);
  assert.equal(fake.sim.posts, 1);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'bb-submissions.json'), 'utf8')).rows, []);

  history.unfreeze();
  fake.sim.postStatus = 200;
  const third = await restarted.submitDirect(data, undefined, async () => { approveCalls++; return true; });
  assert.equal(approveCalls, 1);
  assert.equal(third.state, 'submitted');
  assert.equal(fake.sim.posts, 2);
});

test('重启后未知标记经官方回读确认已提交，不再次发送', async (t) => {
  const { file } = tempReport(t);
  const { bb, fake } = makeBb();
  const history = freezeHistory(fake);
  fake.sim.postStatus = 503;
  const dir = mkdtempSync(join(tmpdir(), 'dsh-bb-state-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const actions = createBbActions({ bb, dataDir: dir, owner: () => 'owner-a', accountLabel: () => '账号甲' });
  const data = { courseId: COURSE, contentId: CONTENT, filePaths: [file] };
  const first = await actions.submitDirect(data, undefined, async () => true);
  assert.equal(first.state, 'uncertain');
  assert.equal(fake.sim.posts, 1);

  history.unfreeze();
  fake.sim.history = true;
  const restarted = createBbActions({ bb, dataDir: dir, owner: () => 'owner-a', accountLabel: () => '账号甲' });
  const second = await restarted.submitDirect(data, undefined, async () => { throw new Error('must not ask again'); });
  assert.equal(second.state, 'submitted');
  assert.match(second.message, /核对|记录/);
  assert.equal(fake.sim.posts, 1);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'bb-submissions.json'), 'utf8')).rows, []);
});

test('回读的附件与本人确认的不一致不能报告成功', async t => {
  const {dir} = tempReport(t);
  const file = join(dir,'a.pdf');
  writeFileSync(file,'synthetic');
  const {bb,fake} = makeBb();
  const actions = createBbActions({bb,dataDir:dir,owner:()=> 'a'});
  const data = {courseId:COURSE,contentId:CONTENT,filePaths:[file]};
  const first = await actions.submitDirect(data,undefined,async()=>true);
  assert.equal(first.state,'reported');
  assert.match(first.message, /受理|回读|核对/);
  const second = await actions.submitDirect(data);
  assert.equal(second.state,'reported');
  assert.equal(fake.sim.posts,1);
  assert.equal(JSON.parse(readFileSync(join(dir, 'bb-submissions.json'), 'utf8')).rows.length, 1);
});
test('提交返回 2xx 但官方回读未确认时报告 reported，不重复发送', async (t) => {
  const { file } = tempReport(t);
  const { bb, fake } = makeBb();
  const history = freezeHistory(fake);
  const dir = mkdtempSync(join(tmpdir(), 'dsh-bb-state-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const actions = createBbActions({ bb, dataDir: dir, owner: () => 'owner-a', accountLabel: () => '账号甲' });
  const data = { courseId: COURSE, contentId: CONTENT, filePaths: [file] };
  const first = await actions.submitDirect(data, undefined, async () => true);
  assert.equal(first.state, 'reported');
  assert.match(first.message, /核对|未.*确认|受理/);
  assert.equal(fake.sim.posts, 1);
  const stored = JSON.parse(readFileSync(join(dir, 'bb-submissions.json'), 'utf8'));
  assert.equal(stored.rows.length, 1);
  assert.equal(stored.rows[0].state, 'reported');

  const restarted = createBbActions({ bb, dataDir: dir, owner: () => 'owner-a', accountLabel: () => '账号甲' });
  const pending = await restarted.submitDirect(data, undefined, async () => { throw new Error('must not ask'); });
  assert.equal(pending.state, 'reported');
  assert.equal(fake.sim.posts, 1);

  history.unfreeze();
  fake.sim.history = true;
  const second = await restarted.submitDirect(data, undefined, async () => { throw new Error('must not send'); });
  assert.equal(second.state, 'submitted');
  assert.equal(fake.sim.posts, 1);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'bb-submissions.json'), 'utf8')).rows, []);
});

test('BB 提交响应含 errorMap 时明确拒绝且不保留未知标记', async (t) => {
  const { file } = tempReport(t);
  const dir = mkdtempSync(join(tmpdir(), 'dsh-bb-state-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { bb, fake } = makeBb();
  fake.sim.postJson = { errorMap: { 'newFile_LocalFile0': '<b>附件为空</b>', global: '<i>请调整附件</i>' } };
  const actions = createBbActions({ bb, dataDir: dir, owner: () => 'owner-a', accountLabel: () => '账号甲' });
  const result = await actions.submitDirect({
    courseId: COURSE, contentId: CONTENT, filePaths: [file]
  }, undefined, async () => true);
  assert.equal(result.state, 'rejected');
  assert.match(result.message, /Blackboard 拒绝提交/);
  assert.match(result.message, /附件为空/);
  assert.doesNotMatch(result.message, /[<>]/);
  assert.equal(fake.sim.posts, 1);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'bb-submissions.json'), 'utf8')).rows, []);
});

test('执行中标记重启后按未核实处理，只读回读不重试', async (t) => {
  const { file } = tempReport(t);
  const { bb, fake } = makeBb();
  fake.sim.history = true;
  const dir = mkdtempSync(join(tmpdir(), 'dsh-bb-state-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const assignment = {
    courseId: COURSE, contentId: CONTENT, title: '合成作业',
    reviewUrl: `https://www.bb.ustc.edu.cn/webapps/assignment/uploadAssignment?course_id=${COURSE}&content_id=${CONTENT}&mode=view&group_id=`
  };
  writeFileSync(join(dir, 'bb-submissions.json'), JSON.stringify({
    version: 1,
    rows: [{ owner: 'owner-a', courseId: COURSE, contentId: CONTENT, state: 'executing', assignment, updatedAt: 1 }]
  }));
  const actions = createBbActions({ bb, dataDir: dir, owner: () => 'owner-a', accountLabel: () => '账号甲' });
  const result = await actions.submitDirect({
    courseId: COURSE, contentId: CONTENT, filePaths: [file]
  }, undefined, async () => { throw new Error('must not approve'); });
  assert.equal(result.state, 'submitted');
  assert.equal(fake.sim.posts, 0);
});

test('本机提交记录不可读时暂停提交，不上传不确认', async (t) => {
  const { file } = tempReport(t);
  const { bb, fake } = makeBb();
  const dir = mkdtempSync(join(tmpdir(), 'dsh-bb-state-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'bb-submissions.json'), '{broken');
  const actions = createBbActions({ bb, dataDir: dir, owner: () => 'owner-a', accountLabel: () => '账号甲' });
  let approveCalls = 0;
  const result = await actions.submitDirect({
    courseId: COURSE, contentId: CONTENT, filePaths: [file]
  }, undefined, async () => { approveCalls++; return true; });
  assert.equal(approveCalls, 0);
  assert.equal(result.state, 'stopped_before_write');
  assert.match(result.message, /记录|核对|暂停/);
  assert.equal(fake.sim.posts, 0);
});

test('人工链接确认同样受未知结果抑制与回读约束', async (t) => {
  const { bb, fake } = makeBb();
  const history = freezeHistory(fake);
  fake.sim.postStatus = 503;
  const dir = mkdtempSync(join(tmpdir(), 'dsh-bb-state-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const actions = createBbActions({ bb, dataDir: dir, owner: () => 'owner-a', accountLabel: () => '账号甲' });
  const link = await actions.request({ courseId: COURSE, contentId: CONTENT });
  const first = await actions.upload({ id: link.id, files: [material()] });
  assert.equal(first.state, 'uncertain');
  assert.equal(fake.sim.posts, 1);
  assert.equal(JSON.parse(readFileSync(join(dir, 'bb-submissions.json'), 'utf8')).rows.length, 1);

  history.unfreeze();
  fake.sim.history = true;
  const link2 = await actions.request({ courseId: COURSE, contentId: CONTENT });
  const second = await actions.upload({ id: link2.id, files: [material()] });
  assert.equal(second.state, 'submitted');
  assert.equal(fake.sim.posts, 1);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'bb-submissions.json'), 'utf8')).rows, []);
});

test('重交回读必须区分新的提交尝试，旧的提交历史不能算确认', async (t) => {
  const { file } = tempReport(t);
  const fake = createFake();
  const sim = fake.sim;
  sim.history = true;
  let stamp = '26-12-2 上午10:00';
  const originalGet = fake.context.request.get;
  const html = (text) => ({
    status: () => 200, ok: () => true,
    headers: () => ({ 'content-type': 'text/html; charset=utf-8' }),
    text: async () => text
  });
  const newAttempt = `/webapps/assignment/uploadAssignment?action=newAttempt&course_id=${COURSE}&content_id=${CONTENT}`;
  fake.context.request.get = async (url, options) => {
    const parsed = new URL(url, 'https://www.bb.ustc.edu.cn');
    if (parsed.pathname === '/webapps/assignment/uploadAssignment' && parsed.searchParams.get('mode') === 'view' && sim.history) {
      sim.views++;
      return html(`<html><body>
        <h1 id="pageTitleHeader">复查提交历史记录: 合成作业</h1>
        <div id="assignmentInfo"><h3>截止日期</h3><p>2099年1月1日 下午11:59</p></div>
        <h3 id="currentAttempt_label"><span class="mainLabel">尝试</span><span class="dateStamp">${stamp}</span></h3>
        <ul id="currentAttempt_submissionList"><li><a class="attachment">synthetic.pdf</a></li></ul>
        <p id="bottom_submitButtonRow"><input value="开始新的" onclick="document.location='${newAttempt.replaceAll('&', '&amp;')}';"></p>
      </body></html>`);
    }
    return originalGet(url, options);
  };
  const dir = mkdtempSync(join(tmpdir(), 'dsh-bb-state-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bb = createBb({
    withSchoolContext: callback => callback({ request: fake.context.request }),
    withSchoolPage: callback => callback(fake.context)
  });
  const actions = createBbActions({ bb, dataDir: dir, owner: () => 'owner-a', accountLabel: () => '账号甲' });
  const data = { courseId: COURSE, contentId: CONTENT, filePaths: [file], resubmit: true };
  const first = await actions.submitDirect(data, undefined, async () => true);
  assert.equal(sim.posts, 1);
  assert.equal(first.state, 'reported', 'same previous history page must not confirm a resubmit');
  assert.match(first.message, /核对|未.*确认|受理/);
  assert.equal(JSON.parse(readFileSync(join(dir, 'bb-submissions.json'), 'utf8')).rows.length, 1);

  const restarted = createBbActions({ bb, dataDir: dir, owner: () => 'owner-a', accountLabel: () => '账号甲' });
  const stillOld = await restarted.submitDirect(data, undefined, async () => { throw new Error('must not send'); });
  assert.equal(stillOld.state, 'reported');
  assert.equal(sim.posts, 1);

  stamp = '26-12-3 上午11:00';
  const confirmed = await restarted.submitDirect(data, undefined, async () => { throw new Error('must not send'); });
  assert.equal(confirmed.state, 'submitted');
  assert.equal(sim.posts, 1);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'bb-submissions.json'), 'utf8')).rows, []);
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
  const bb = createBb({ withSchoolContext: callback => callback({ request: context.request }), withSchoolPage: async (cb) => cb(context) });
  const checked = await bb.listAssignments({ courseId: COURSE, checkStatus: true });
  assert.equal(checked.assignments.length, 1);
  assert.match(checked.assignments[0].dueText[0], /2026年12月7日|最后提交时限/);
  assert.equal(checked.assignments[0].dueAt, '2026-12-07T05:00:00+08:00');
  const unchecked = await bb.listAssignments({ courseId: COURSE, checkStatus: false });
  assert.match(unchecked.assignments[0].dueText[0], /最后提交时限/);
  assert.match(unchecked.assignments[0].dueText[1], /完成时间/);
});

test('BB agenda reports exact todo deadlines and only confirmed submissions as submitted', async () => {
  const html = (text, status = 200) => ({ status: () => status, headers: () => ({ 'content-type': 'text/html' }), text: async () => text });
  const reviewPaths = [];
  const item = (id, title, text) => `<li><a href="/webapps/assignment/uploadAssignment?course_id=${COURSE}&content_id=${id}&mode=view">${title}</a><p>${text}</p></li>`;
  const form = (id, due, draft = false) => `<h1 id="pageTitleHeader">上载作业</h1>
    <div id="contentPanel">截止日期 ${due} 满分 100
    <form id="uploadAssignmentFormId" action="/webapps/assignment/uploadAssignment?action=submit" method="post" enctype="multipart/form-data">
      <input name="course_id" value="${COURSE}" type="hidden">
      <input name="content_id" value="${id}" type="hidden">
      <input name="attempt_id" value="" type="hidden">
      ${draft ? '<textarea>未提交草稿</textarea>' : ''}
      <input id="newFile_chooseLocalFile" type="file" multiple>
      <input name="bottom_提交" value="提交" type="submit">
    </form></div>`;
  const context = {
    async newPage() { assert.fail('no assignment navigation'); },
    request: {
      async get(url) {
        const { pathname, searchParams } = new URL(url);
        if (pathname.includes('/portal/')) return html(`<a href="/webapps/blackboard/execute/launcher?type=Course&id=${COURSE}">课程 A 2026FA</a><a href="/webapps/blackboard/execute/launcher?type=Course&id=_9_9">拒绝访问的课 2026FA</a>`);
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
        if (id === '_20_1') return html(`<h1 id="pageTitleHeader">复查提交历史记录</h1>
          <div id="assignmentInfo"><h3>截止日期</h3><p>2026年12月7日 上午0:01</p></div>
          <h3 id="currentAttempt_label"><span class="mainLabel">尝试</span><span class="dateStamp">26-12-3 上午10:00</span></h3>`);
        if (id === '_20_2') return html(form('_20_2', '2026年12月7日 上午5:00'));
        if (id === '_20_3') return html(form('_20_3', '2026年12月8日', true));
        return html('<h1 id="pageTitleHeader">上载作业</h1>');
      }
    }
  };
  const bb = createBb({ withSchoolContext: callback => callback({ request: context.request }), withSchoolPage: callback => callback(context) });
  const result = await bb.agenda({ term: '2026FA' });
  assert.equal(result.complete, false);
  assert.deepEqual(result.items.map(({ title, date, time, courseTitle, submitted, status }) =>
    [title, date, time, courseTitle, submitted, status]), [
    ['凌晨截止', '2026-12-07', '00:01', '课程 A 2026FA', true, 'submitted'],
    ['多时间歧义', '2026-12-07', '05:00', '课程 A 2026FA', false, 'not_submitted']
  ]);
  assert.equal(result.items[0].submittedAt, '26-12-3 上午10:00');
  assert.equal(result.items[0].submittedAtMs, Date.parse('2026-12-03T10:00:00+08:00'));
  assert.equal(result.items.filter((row) => row.submitted).length, 1);
  assert.equal(result.items[1].pointsPossible, 100);
  assert.equal(result.items[0].submissionAttemptCount, 1);
  assert.equal(result.items[0].lateLabelPresent, false);
  assert.deepEqual(reviewPaths.sort(), ['_20_1', '_20_2', '_20_3', '_20_4']);
  assert.equal(new URL(result.items[0].url).searchParams.get('content_id'), '_20_1');
});

test('BB exposes course instructors/state and assignment requirements, points and attachments', async () => {
  const html = (text = '') => ({
    status: () => 200,
    headers: () => ({ 'content-type': 'text/html' }),
    text: async () => text
  });
  const context = {
    request: {
      async get(url) {
        const parsed = new URL(url);
        if (parsed.pathname.includes('/portal/')) {
          return html(`<ul><li class="course-entry">
            <a href="/webapps/blackboard/execute/launcher?type=Course&id=${COURSE}">CS101.01.2026FA: 算法设计</a>
            <span class="instructor">张老师, 李老师</span><span class="course-status">已关闭</span>
          </li></ul>`);
        }
        if (parsed.pathname.endsWith('/launcher')) {
          return html(`<ul id="courseMenuPalette_contents">
            <li><a href="/webapps/blackboard/content/listContent.jsp?course_id=${COURSE}&amp;content_id=_9_1">课程内容</a></li>
          </ul>`);
        }
        if (parsed.pathname.endsWith('/listContent.jsp')) {
          return html(`<ul><li><h3><a href="/webapps/assignment/uploadAssignment?course_id=${COURSE}&amp;content_id=${CONTENT}&amp;mode=view">合成作业</a></h3>
            <div>写实验报告</div><div>满分 100</div>
            <a class="attachment" href="/bbcswebdav/pid-1-dt-content-rid-2_1/courses/x.pdf">实验说明.pdf</a>
          </li></ul>`);
        }
        return html('');
      }
    }
  };
  const bb = createBb({ withSchoolContext: callback => callback({ request: context.request }), withSchoolPage: async (cb) => cb(context) });
  const courses = await bb.listCourses({ term: '2026FA' });
  assert.equal(courses.courses.length, 1);
  assert.equal(courses.courses[0].title, 'CS101.01.2026FA: 算法设计');
  assert.deepEqual(courses.courses[0].instructors, ['张老师', '李老师']);
  assert.equal(courses.courses[0].status, '已关闭');
  assert.equal(courses.courses[0].available, false);
  assert.match(courses.courses[0].url, /\/webapps\/blackboard\/execute\/launcher\?type=Course&id=_1_1$/);
  const listing = await bb.listAssignments({ courseId: COURSE });
  const item = listing.assignments[0];
  assert.match(item.description, /写实验报告/);
  assert.equal(item.description.includes('合成作业'), false);
  assert.equal(item.pointsPossible, 100);
  assert.equal(item.instructorAttachmentCount, 1);
  assert.equal(item.instructorAttachments[0].name, '实验说明.pdf');
  assert.match(item.instructorAttachments[0].url, /bbcswebdav/);
});

test('BB inspect reports requirement, points, instructor attachments, submission summary and attempt count', async () => {
  const html = (text = '') => ({
    status: () => 200,
    headers: () => ({ 'content-type': 'text/html' }),
    text: async () => text
  });
  const context = {
    request: {
      async get(url) {
        const parsed = new URL(url);
        if (parsed.pathname.endsWith('/launcher')) {
          return html(`<ul id="courseMenuPalette_contents">
            <li><a href="/webapps/blackboard/content/listContent.jsp?course_id=${COURSE}&amp;content_id=_9_1">课程内容</a></li>
          </ul>`);
        }
        if (parsed.pathname.endsWith('/listContent.jsp')) {
          return html(`<ul><li><h3><a href="/webapps/assignment/uploadAssignment?course_id=${COURSE}&amp;content_id=${CONTENT}&amp;mode=view">合成作业</a></h3></li></ul>`);
        }
        if (parsed.pathname.endsWith('/uploadAssignment')) {
          return html(`<html><body>
            <h1 id="pageTitleHeader">复查提交历史记录: 合成作业</h1>
            <div id="contentPanel"><div id="assignmentDescription">请提交实验报告</div><div>满分 50</div></div>
            <div id="assignmentInfo"><h3>截止日期</h3><p>2099年1月1日 下午11:59</p></div>
            <h3 id="currentAttempt_label"><span class="mainLabel">逾期提交</span><span class="dateStamp">26-12-2 上午10:00</span></h3>
            <div id="currentAttempt_submission">我的回答<a class="attachment">draft.pdf</a></div>
            <select id="currentAttempt_attemptList"><option>1</option><option>2</option></select>
            <a class="attachment" href="/bbcswebdav/pid-1-dt-content-rid-2_1/courses/guide.pdf">教师说明.pdf</a>
            <ul id="currentAttempt_submissionList"><li><a class="attachment">submitted.pdf</a></li></ul>
          </body></html>`);
        }
        return html('');
      }
    }
  };
  const bb = createBb({ withSchoolContext: callback => callback({ request: context.request }), withSchoolPage: async (cb) => cb(context) });
  const result = await bb.inspectAssignment({ courseId: COURSE, contentId: CONTENT });
  assert.equal(result.pageKind, 'submission_history');
  assert.equal(result.description, '请提交实验报告');
  assert.equal(result.pointsPossible, 50);
  assert.equal(result.instructorAttachmentCount, 1);
  assert.equal(result.instructorAttachments[0].name, '教师说明.pdf');
  assert.equal(result.submissionTextSummary, '我的回答');
  assert.equal(result.submissionAttemptCount, 2);
  assert.equal(result.lateLabelPresent, true);
  assert.equal(result.attachmentCount, 1);
});

function termAgendaContext(portal) {
  const scanned = [];
  const reviewed = [];
  const page = (text, status = 200) => ({ status: () => status, headers: () => ({ 'content-type': 'text/html' }), text: async () => text });
  const context = {
    async newPage() { assert.fail('agenda must not open assignment pages'); },
    request: {
      async get(url) {
        const { pathname, searchParams } = new URL(url);
        if (pathname === '/webapps/portal/execute/tabs/tabAction') return page(portal);
        if (pathname.endsWith('/launcher')) {
          const courseId = searchParams.get('id');
          scanned.push(courseId);
          return page(`<div id="courseMenuPalette_contents"><a href="/webapps/blackboard/content/listContent.jsp?course_id=${courseId}">作业</a></div>`);
        }
        if (pathname.endsWith('/listContent.jsp')) {
          const courseId = searchParams.get('course_id');
          return page(`<ul><li><a href="/webapps/assignment/uploadAssignment?course_id=${courseId}&content_id=_20_1&mode=view">${courseId} 作业</a><p>截止 2025/12/20 23:59</p></li></ul>`);
        }
        assert.match(pathname, /uploadAssignment$/);
        assert.equal(searchParams.get('mode'), 'view');
        const courseId = searchParams.get('course_id');
        reviewed.push(courseId);
        return page(`<h1 id="pageTitleHeader">上载作业</h1>
          <div id="contentPanel">截止日期 2025年12月20日 下午11:59 满分 100
          <form id="uploadAssignmentFormId" action="/webapps/assignment/uploadAssignment?action=submit" method="post" enctype="multipart/form-data">
            <input name="course_id" value="${courseId}" type="hidden">
            <input name="content_id" value="_20_1" type="hidden">
            <input name="attempt_id" value="" type="hidden">
            <input id="newFile_chooseLocalFile" type="file" multiple>
            <input name="bottom_提交" value="提交" type="submit">
          </form></div>`);
      }
    }
  };
  return {
    bb: createBb({ withSchoolContext: callback => callback({ request: context.request }), withSchoolPage: callback => callback(context) }),
    scanned,
    reviewed
  };
}

test('guest help course is a login challenge, not a roster mismatch or a successful list', async () => {
  const { bb, scanned } = termAgendaContext(`
    <a class="logout topLevel" id="topframe.login.label" href="/webapps/login/">登录</a>
    <a href="/webapps/blackboard/execute/launcher?type=Course&id=_10_1">帮助课</a>`);
  await assert.rejects(bb.listCourses(), { code: 'authentication_required' });
  await assert.rejects(bb.agenda({ term:'2025FA', courseCodes:['CS101'] }), { code: 'authentication_required' });
  assert.deepEqual(scanned, []);
});
 
test('BB agenda keeps only the official schedule term, excluding old and future courses', async () => {
  const portal = `
    <select id="termFilter"><option value="2024FA">2024FA</option><option selected value="2026SP">2026SP</option></select>
    <a href="/webapps/blackboard/execute/launcher?type=Course&id=_1_1">CS1001.01.2025FA: 当前课程</a>
    <a href="/webapps/blackboard/execute/launcher?type=Course&id=_2_1">CS1001.01.2024FA: 去年课程</a>
    <a href="/webapps/blackboard/execute/launcher?type=Course&id=_3_1">CS1001.01.2026SP: 下学期课程</a>`;
  const { bb, scanned } = termAgendaContext(portal);
  const result = await bb.agenda({ term: '2025FA' });
  assert.equal(result.term, '2025FA');
  assert.deepEqual(scanned, ['_1_1']);
  assert.deepEqual(result.items.map((row) => [row.courseTitle, row.date, row.submitted]), [
    ['CS1001.01.2025FA: 当前课程', '2025-12-20', false]
  ]);
});

test('BB agenda uses marked current term but never selects the newest historical or future term by guess', async () => {
  const withMark = termAgendaContext(`
    <select id="termFilter">
      <option value="2024FA">2024FA</option>
      <option selected value="2025FA">2025-2026学年第一学期</option>
      <option value="2026SP">2026SP</option>
    </select>
    <a href="/webapps/blackboard/execute/launcher?type=Course&id=_1_1">CS1001.01.2025FA: 当前课程</a>
    <a href="/webapps/blackboard/execute/launcher?type=Course&id=_2_1">CS1001.01.2024FA: 去年课程</a>
    <a href="/webapps/blackboard/execute/launcher?type=Course&id=_3_1">CS1001.01.2026SP: 下学期课程</a>`);
  const marked = await withMark.bb.agenda();
  assert.equal(marked.term, '2025FA');
  assert.deepEqual(withMark.scanned, ['_1_1']);

  const byNewest = termAgendaContext(`
    <a href="/webapps/blackboard/execute/launcher?type=Course&id=_1_1">MATH2001.02.2025FA: 本学期课程</a>
    <a href="/webapps/blackboard/execute/launcher?type=Course&id=_2_1">MATH2001.02.2024FA: 去年课程</a>`);
  const newest = await byNewest.bb.agenda();
  assert.equal(newest.state, 'unavailable');
  assert.deepEqual(byNewest.scanned, []);
});

test('教务选课限定 BB 扫描范围：门户无学期时按数字课号、字母课号及课程全名匹配', async () => {
  const {bb,scanned} = termAgendaContext(`
    <a href="/webapps/blackboard/execute/launcher?type=Course&id=_1_1">001007.02: BB名称</a>
    <a href="/webapps/blackboard/execute/launcher?type=Course&id=_2_1">CS101B.01: 平台课程</a>
    <a href="/webapps/blackboard/execute/launcher?type=Course&id=_3_1">大学物理（上）</a>
    <a href="/webapps/blackboard/execute/launcher?type=Course&id=_4_1">CS102.01: 平台课程</a>
    <a href="/webapps/blackboard/execute/launcher?type=Course&id=_5_1">历史选修</a>`);
  const result = await bb.agenda({term:'2025FA',courseCodes:['001007','cs101b','PH101'],courseNames:['大学物理(上)','平台课程'],rosterComplete:true});
  assert.deepEqual(scanned,['_1_1','_2_1','_3_1']);
  assert.equal(result.items.length,3);
  assert.equal(result.complete,true);
});

test('教务同名重修排除过往学期，不用同名猜教学班；原学期课程 ID 可以消歧', async () => {
  const portal = ['CS101.01.2024FA: 数学','数学','数学','未选课号','CS102.01.2025FA: 同期未选','物理'].map((name,i)=>
    '<a href="/webapps/blackboard/execute/launcher?type=Course&id=_'+(i+1)+'_1">'+name+'</a>').join('');
  const scope = {term:'2025FA',courseCodes:['CS101','PHYS1'],courseNames:['数学','物理'],rosterComplete:true};
  const first = termAgendaContext(portal);
  assert.equal((await first.bb.agenda(scope)).complete,false);
  assert.deepEqual(first.scanned,['_6_1']);
  const second = termAgendaContext(portal);
  await second.bb.agenda({...scope,knownIds:['_1_1','_3_1']});
  assert.deepEqual(second.scanned,['_3_1','_6_1']);
  const absent = termAgendaContext(portal);
  const result = await absent.bb.agenda({...scope,courseNames:['其他'],courseCodes:['OTHER1']});
  assert.equal(result.fault.code,'bb_roster_unmatched');
  assert.equal(result.complete,false);
  assert.deepEqual(absent.scanned,[]);
});

test('BB agenda does not include a term-less class just because its code matches', async () => {
  const { bb, scanned } = termAgendaContext(`
    <a href="/webapps/blackboard/execute/launcher?type=Course&id=_1_1">MATH1001.01: 线性代数</a>
    <a href="/webapps/blackboard/execute/launcher?type=Course&id=_2_1">MATH1001.01.2024FA: 线性代数（去年）</a>`);
  const result = await bb.agenda({ term: '2025FA' });
  assert.equal(result.term, '2025FA');
  assert.deepEqual(scanned, []);
  assert.deepEqual(result.items, []);
});

test('BB distinguishes missing course labels from unknown current term and recognizes explicit underscore labels',async()=>{
  const link = name => '<a href="/webapps/blackboard/execute/launcher?type=Course&id=_1_1">'+name+'</a>';
  const unlabeled=termAgendaContext(link('微积分'));
  assert.equal((await unlabeled.bb.agenda({term:'2025FA'})).fault.code,'bb_term_unrecognized');
  assert.deepEqual(unlabeled.scanned,[]);
  const labeled=termAgendaContext(link('MA1001_01_2025FA: 微积分'));
  assert.equal((await labeled.bb.agenda()).fault.code,'bb_current_term_unknown');
  await labeled.bb.agenda({term:'2025FA'});
  assert.deepEqual(labeled.scanned,['_1_1']);
});

test('BB course listings expose parsed terms and fall back to portal term headings', async () => {
  const page = { status: () => 200, headers: () => ({ 'content-type': 'text/html' }), text: async () => `
    <select id="termFilter"><option selected>2025-2026学年第一学期</option></select>
    <h3 class="termHeading-course">2025-2026学年第一学期</h3>
    <div><ul><li><a href="/webapps/blackboard/execute/launcher?type=Course&id=_1_1">MATH3011.01: 线性代数</a></li></ul></div>
    <a href="/webapps/blackboard/execute/launcher?type=Course&id=_2_1">CS1001.01.2024FA: 计算导论</a>` };
  const context = {
    async newPage() { assert.fail('course listing must stay read-only without pages'); },
    request: { async get(url) {
      assert.equal(new URL(url).pathname, '/webapps/portal/execute/tabs/tabAction');
      return page;
    } }
  };
  const bb = createBb({ withSchoolContext: callback => callback({ request: context.request }), withSchoolPage: callback => callback(context) });
  const all = await bb.listCourses({});
  assert.deepEqual(all.courses.map(({ courseId, term, courseCode }) => [courseId, term, courseCode]), [
    ['_1_1', '2025FA', 'MATH3011'],
    ['_2_1', '2024FA', 'CS1001']
  ]);
  const current = await bb.listCourses({ term: '2025FA' });
  assert.deepEqual(current.courses.map((course) => course.courseId), ['_1_1']);
});
