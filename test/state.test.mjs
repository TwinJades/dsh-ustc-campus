import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { openCampus } from '../src/state.mjs';

const offline = async () => { throw new TypeError('offline'); };
const friday = { from: '2026-12-04', through: '2026-12-04' };
const ics = readFileSync(new URL('../demo/demo.ics', import.meta.url), 'utf8');
function directory(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-ustc-campus-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('same-source ICS update replaces in place; invalid update preserves both sources; removal is scoped', t => {
  const dir = directory(t);
  let campus = openCampus(dir, { fetch: offline });
  const importOptions = { kind: 'course', source: '测试 A' };
  const { id } = campus.importCalendar({ ...importOptions, text: ics });
  campus.importCalendar({ kind: 'course', source: '测试 B', text: ics });
  campus.importCalendar({ ...importOptions, text: ics.replace('东区教学楼 101', '更新地点') });
  assert.throws(() => campus.importCalendar({ ...importOptions, text: 'invalid ICS' }));
  campus.close();
  campus = openCampus(dir, { fetch: offline });
  t.after(() => campus.close());
  const result = campus.agenda(friday);
  assert.equal(result.imported.length, 2);
  assert.deepEqual(result.entries.filter(item => item.source === '测试 A').map(item => item.location), ['更新地点','东区教学楼 205']);
  campus.forgetCalendar({ id });
  assert.deepEqual(campus.agenda(friday).imported.map(x => x.label), ['测试 B']);
});

test('corrupt schedule is reported and never overwritten', t => {
  const dir = directory(t), file = join(dir, 'schedule.json');
  writeFileSync(file, '{ incomplete');
  const campus = openCampus(dir, { fetch: offline });
  t.after(() => campus.close());
  assert.match(campus.agenda(friday).warnings.join(), /无法读取本地课表/);
  assert.throws(() => campus.importCalendar({ kind: 'course', source: '测试', text: ics }), /存储不可用/);
  assert.equal(readFileSync(file, 'utf8'), '{ incomplete');
});

test('public event saved multiple times persists once across process state', async t => {
  const dir = directory(t);
  const news = '<li class="row"><a href="info/1055/123.htm">测试新闻</a><div class="date">2026-12-01</div></li>';
  const lug = '<table><thead><tr><th>日期</th><th>时间</th><th>地点</th><th>内容</th></tr></thead><tbody><tr><td>2026-12-04</td><td>19:00–20:00</td><td>3A101</td><td>测试活动</td></tr></tbody></table>';
  let campus = openCampus(dir, { fetch: async url => new Response(String(url).includes('lug.') ? lug : news, { headers: { 'content-type': 'text/html' } }) });
  await campus.refresh();
  const item = campus.queryFeed({ source: 'lug' }).items[0];
  assert.equal(campus.saveEvent({ id: item.id }).status, 'saved');
  assert.equal(campus.saveEvent({ id: item.id }).status, 'already_saved');
  campus.close();
  campus = openCampus(dir, { fetch: offline });
  t.after(() => campus.close());
  assert.equal(campus.agenda(friday).entries.filter(x => x.id === item.id).length, 1);
  assert.equal(campus.saveEvent({ id: item.id, action: 'remove' }).status, 'removed');
  assert.equal(campus.saveEvent({ id: item.id, action: 'remove' }).status, 'not_saved');
});
