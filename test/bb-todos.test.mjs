import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { createBbTodos } from '../src/bb-todos.mjs';

const FIXED = Date.parse('2026-12-04T00:00:00+08:00');
const item = {
  id: 'bb_1:2',
  title: '作业',
  courseTitle: '课程',
  dueAt: '2026-12-04T10:00:00+08:00',
  url: 'https://www.bb.ustc.edu.cn/webapps/assignment/uploadAssignment?course_id=_1_1&content_id=_2_1',
  submittedAt: '26-12-03 上午10:00',
  submittedAtMs: Date.parse('2026-12-03T10:00:00+08:00')
};

test('verified todo records keep the official submission timestamp and reject uncomplete', t => {
  const dir = mkdtempSync(join(tmpdir(), 'campus-bb-todos-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'bb-todos.json');
  let todos = createBbTodos(file, { now: () => FIXED });
  const completed = todos.complete(item, { verified: true });
  assert.equal(completed.status, 'completed');
  assert.equal(completed.item.submittedAt, item.submittedAt);
  assert.equal(completed.item.submittedAtMs, item.submittedAtMs);

  todos = createBbTodos(file, { now: () => FIXED + 1 });
  const stored = todos.list();
  assert.deepEqual(stored.map((row) => [row.id, row.verified, row.submittedAt, row.submittedAtMs]), [
    [item.id, true, item.submittedAt, item.submittedAtMs]
  ]);
  assert.throws(() => todos.uncomplete(item.id), /不能撤销提交记录/);
});
