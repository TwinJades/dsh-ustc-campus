import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createBb, BbError } from '../src/bb.mjs';
import { createBbActions } from '../src/bb-actions.mjs';

const COURSE = '_1_1';
const CONTENT = '_2_1';
const OLD_ATTEMPT = '_3_1';
const NEW_ATTEMPT = '_4_1';
const DUE = '2099年1月1日 下午11:59';
const VIEW = `/webapps/assignment/uploadAssignment?course_id=${COURSE}&content_id=${CONTENT}&mode=view&group_id=`;
const NEW_ATTEMPT_URL = `/webapps/assignment/uploadAssignment?action=newAttempt&course_id=${COURSE}&content_id=${CONTENT}`;
const POST_URL = '/webapps/assignment/uploadAssignment?action=submit';
const absolute = (path) => new URL(path, 'https://www.bb.ustc.edu.cn').href;
const DOWNLOAD = `/webapps/assignment/download?course_id=${COURSE}&attempt_id=${NEW_ATTEMPT}&file_id=_5_1`;

const sha = (value) => createHash('sha256').update(value).digest('hex');

function coursePortal() {
  return `<html><body><a href="/webapps/blackboard/execute/launcher?type=Course&id=${COURSE}">合成课程</a></body></html>`;
}

function courseLauncher() {
  return `<html><body><ul id="courseMenuPalette_contents">
    <li><a href="/webapps/blackboard/content/listContent.jsp?course_id=${COURSE}&amp;content_id=_9_1">课程内容</a></li>
  </ul></body></html>`;
}

function assignmentPage(due = DUE) {
  return `<html><body><ul><li><h3>
    <a href="${VIEW.replaceAll('&', '&amp;')}">合成作业</a></h3>
    <div>提交一个合成文件。截止日期 ${due}。</div></li></ul></body></html>`;
}

function formPage(due = DUE) {
  return `<html><body>
    <h1 id="pageTitleHeader">上载作业：合成作业</h1>
    <div id="contentPanel">截止日期 ${due} 满分 100
      <form id="uploadAssignmentFormId" action="${POST_URL}" method="post" enctype="multipart/form-data">
        <input name="course_id" value="${COURSE}" type="hidden">
        <input name="content_id" value="${CONTENT}" type="hidden">
        <input name="attempt_id" value="" type="hidden">
        <input name="remove_file_id" value="" type="hidden">
        <input name="dispatch" value="" type="hidden">
        <textarea id="studentSubmission.text" name="studentSubmission.text"></textarea>
        <textarea id="student_commentstext" name="student_commentstext"></textarea>
        <input id="newFile_chooseLocalFile" type="file" multiple>
        <input name="bottom_提交" value="提交" type="submit">
      </form>
    </div></body></html>`;
}

function historyPage(attempt, due = DUE) {
  return `<html><body>
    <h1 id="pageTitleHeader">复查提交历史记录: 合成作业</h1>
    <div id="assignmentInfo"><h3>截止日期</h3><p>${due}</p></div>
    <h3 id="currentAttempt_label"><span class="mainLabel">尝试</span><span class="dateStamp">26-12-2 上午10:00</span></h3>
    <ul id="currentAttempt_submissionList"><li>
      <a class="attachment">synthetic.pdf</a>
      <a class="dwnldBtn" href="${DOWNLOAD.replaceAll('&', '&amp;')}"></a>
    </li></ul>
    <p id="bottom_submitButtonRow"><input value="开始新的" onclick="document.location='${NEW_ATTEMPT_URL.replaceAll('&', '&amp;')}';"></p>
  </body></html>`;
}

function response({ html = '', body = Buffer.alloc(0), type = 'text/html; charset=utf-8', status = 200 } = {}) {
  return {
    status: () => status,
    ok: () => status >= 200 && status < 300,
    headers: () => ({ 'content-type': type }),
    text: async () => html,
    body: async () => body
  };
}

function createFake() {
  const sim = {
    history: false,
    attempt: null,
    formDue: DUE,
    posts: 0,
    postBody: null,
    files: null,
    comment: '',
    receiptWrong: false,
    views: 0,
    downloads: 0,
    afterPost: false
  };
  const responsePromise = new Promise((resolve) => { sim.resolveResponse = resolve; });

  const page = () => {
    const listeners = new Map();
    const pageObject = {
      mainFrame: () => 'main-frame',
      on(event, callback) {
        listeners.set(event, callback);
      },
      off(event) {
        listeners.delete(event);
      },
      async route(_pattern, handler) {
        pageObject.handler = handler;
      },
      async goto(url) {
        sim.goto = url;
        const request = {
          url: () => absolute(url),
          method: () => 'GET',
          isNavigationRequest: () => true,
          frame: () => pageObject.mainFrame(),
          headers: () => ({})
        };
        await pageObject.handler(makeRoute(request, sim, null));
      },
      async waitForFunction() {},
      locator(selector) {
        if (selector === '#newFile_chooseLocalFile') {
          return {
            async setInputFiles(files) {
              sim.files = files;
            }
          };
        }
        if (selector.includes('bottom_提交')) {
          return {
            async click() {
              const form=new FormData();
              for(const [name,value] of Object.entries({
                course_id:COURSE,content_id:CONTENT,dispatch:'submit',attempt_id:'',remove_file_id:'',
                'studentSubmission.text':'',student_commentstext:sim.comment
              })) form.append(name,value);
              for(const [index,file] of sim.files.entries()) form.append(`newFile_LocalFile${index}`,new Blob([file.buffer],{type:'application/pdf'}),file.name);
              const post=new Response(form);
              const body=Buffer.from(await post.arrayBuffer());
              const request = {
                url: () => absolute(POST_URL),
                method: () => 'POST',
                isNavigationRequest: () => false,
                frame: () => 'main-frame',
                postDataBuffer: () => body,
                headers: () => Object.fromEntries(post.headers)
              };
              await pageObject.handler(makeRoute(request, sim, responsePromise));
            }
          };
        }
        throw new Error(`unexpected selector ${selector}`);
      },
      async evaluate(callback, argument) {
        const source = String(callback);
        if (source.includes('tinyMCE')) {
          sim.comment = argument;
          return undefined;
        }
        if (source.includes('newFile_FilePickerObject')) {
          return sim.files.map((file) => ({
            filename: file.name,
            sizeBytes: file.buffer.length,
            sha256: sha(file.buffer)
          }));
        }
        return undefined;
      },
      waitForResponse(predicate) {
        return new Promise((resolve) => {
          const original = sim.resolveResponse;
          sim.resolveResponse = (value) => {
            if (predicate(value)) {
              original(value);
              resolve(value);
            }
          };
        });
      },
      async close() {},
      _listeners: listeners
    };
    return pageObject;
  };

  const context = {
    request: {
      async get(url) {
        const parsed = new URL(url, 'https://www.bb.ustc.edu.cn');
        if (parsed.pathname === '/webapps/portal/execute/tabs/tabAction') {
          return response({ html: coursePortal() });
        }
        if (parsed.pathname === '/webapps/blackboard/execute/launcher') {
          return response({ html: courseLauncher() });
        }
        if (parsed.pathname === '/webapps/blackboard/content/listContent.jsp') {
          return response({ html: assignmentPage() });
        }
        if (parsed.pathname === '/webapps/assignment/uploadAssignment') {
          sim.views += 1;
          if (parsed.searchParams.get('action') === 'newAttempt') {
            return response({ html: formPage(sim.formDue) });
          }
          if (sim.history) return response({ html: historyPage(sim.attempt, sim.formDue) });
          return response({ html: formPage(sim.formDue) });
        }
        if (parsed.pathname === '/webapps/assignment/download') {
          sim.downloads += 1;
          return response({
            body: sim.receiptWrong ? Buffer.from('other') : Buffer.from('synthetic-submission'),
            type: 'application/pdf'
          });
        }
        return response({ status: 404, html: 'not found' });
      }
    },
    async newPage() {
      return page();
    }
  };

  return { sim, context, responsePromise };
}

function makeRoute(request, sim, responsePromise) {
  let handled = false;
  return {
    request: () => request,
    async fulfill({ body }) {
      handled = true;
      sim.fulfilled = body;
    },
    async continue() {
      handled = true;
      if (request.method() !== 'POST') return;
      sim.posts += 1;
      sim.postBody = request.postDataBuffer();
      sim.history = true;
      sim.attempt = NEW_ATTEMPT;
      const value = {
        url: () => absolute(POST_URL),
        status: () => 200,
        request: () => ({ method: () => 'POST' })
      };
      sim.resolveResponse?.(value);
    },
    async fallback() {
      return this.continue();
    },
    async abort() {
      handled = true;
      sim.aborted = true;
    },
    get handled() {
      return handled;
    }
  };
}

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
      expectedSha256: '0'.repeat(64),
      confirmedByUser: true
    }),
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
    expectedSha256: prepared.contentSha256,
    confirmedByUser: true
  });
  assert.equal(result.state, 'verified', JSON.stringify({result:result.result,prepared}));
  assert.equal(result.result.verified, true);
  assert.equal(result.result.newAttemptId, NEW_ATTEMPT);
  assert.equal(result.result.filesMatch, true);
  assert.equal(fake.sim.posts, 1);

  const again = await bb.submitAssignment({
    preparationId: prepared.preparationId,
    expectedSha256: prepared.contentSha256,
    confirmedByUser: true
  });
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
      expectedSha256: prepared.contentSha256,
      confirmedByUser: true
    }),
    (error) => error instanceof BbError && error.code === 'owner_mismatch'
  );
  assert.equal(other.sim.views, 0, 'owner mismatch must be rejected before any network read');
  assert.equal(fake.sim.posts, 0);
  const status = await bb.submissionStatus({ preparationId: prepared.preparationId });
  assert.equal(status.state, 'ready');

  holder.context = fake.context;
  const result = await bb.submitAssignment({
    preparationId: prepared.preparationId,
    expectedSha256: prepared.contentSha256,
    confirmedByUser: true
  });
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
    expectedSha256: prepared.contentSha256,
    confirmedByUser: true
  });
  assert.equal(result.state, 'uncertain');
  assert.equal(fake.sim.posts, 1);

  const repeated = await bb.submitAssignment({
    preparationId: prepared.preparationId,
    expectedSha256: prepared.contentSha256,
    confirmedByUser: true
  });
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
    expectedSha256: prepared.contentSha256,
    confirmedByUser: true
  });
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
      expectedSha256: prepared.contentSha256,
      confirmedByUser: true
    }),
    (error) => error instanceof BbError && error.code === 'owner_mismatch'
  );
  assert.equal(second.sim.views, 0);
  assert.equal(second.sim.posts, 0);
  const status = await reader.submissionStatus({ preparationId: prepared.preparationId });
  assert.equal(status.state, 'ready');
  assert.equal(status.ownerBound, false);
});

test('BB confirmation depends only on the host dialog, not supplied approval fields', async t => {
  const {bb,fake}=makeBb(t);
  let decision='cancelled';
  let shown;
  const actions=createBbActions({bb,approve:async (op,details)=>{shown={op,details};return decision;}});
  const draft=await actions.request({courseId:COURSE,contentId:CONTENT});
  const ready=await actions.prepare({id:draft.id,files:[material()],comment:'核对附件'});
  const sha256=ready.preparation.contentSha256;
  const args={id:draft.id,sha256,authorized:true,confirmation:'approved'};
  await assert.rejects(actions.confirm(args), /已取消/);
  assert.equal(fake.sim.posts,0);
  assert.equal(shown.op,'bb');
  assert.match(shown.details,/作业："合成作业"\n课程编号："_1_1"/);
  assert.match(shown.details,/synthetic\.pdf.*核对附件/s);
  decision='unavailable';
  await assert.rejects(actions.confirm(args), /未能取得/);
  assert.equal(fake.sim.posts,0);
  const aborted = new AbortController();
  aborted.abort();
  decision='approved';
  await assert.rejects(actions.confirm(args,aborted.signal), /已失效/);
  assert.equal(fake.sim.posts,0);
  const result=await actions.confirm(args);
  assert.equal(result.preparation.state,'verified');
  await assert.rejects(actions.confirm(args), /不匹配/);
  assert.equal(fake.sim.posts,1);
});
