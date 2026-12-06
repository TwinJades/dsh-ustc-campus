import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CATALOG_INFO_URL, FOUR_HISTORY_CODES, catalogKind, fourHistoryCandidates,
  frozenFourHistoryCandidates, isJointCourseCode, readCourseCatalog
} from '../src/course-catalog.mjs';

const response = (value, { status = 200, headers = {} } = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: name => headers[name] ?? null },
  text: async () => typeof value === 'string' ? value : JSON.stringify(value)
});

test('the catalog request is a single fixed-endpoint POST carrying only capped exact codes', async () => {
  const seen = [];
  const codes = Array.from({ length: 230 }, (_, index) => `CODE${index}`);
  codes.push('code0', '  ', 'bad code!');
  const index = await readCourseCatalog(codes, {
    fetchImpl: async (url, init) => {
      seen.push({ url, init });
      return response([{ code: 'CODE3', name: { cn: '课程' }, credit: 2,
        courseCategory: '本科计划内课程', courseClassify: null, valid: true }]);
    }
  });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, CATALOG_INFO_URL);
  assert.equal(seen[0].init.method, 'POST');
  assert.equal(seen[0].init.redirect, 'error');
  const body = JSON.parse(seen[0].init.body);
  assert.equal(body.codes.length, 200);
  assert.equal(body.codes[0], 'CODE0');
  assert.equal(body.codes.at(-1), 'CODE199');
  assert.ok(!seen[0].init.body.includes('sid'));
  assert.deepEqual(index.get('code3'), {
    code: 'CODE3', name: '课程', credits: 2, category: '本科计划内课程', classify: '', valid: true
  });
});

test('the catalog reader refuses malformed, oversized and non-array responses', async () => {
  await assert.rejects(readCourseCatalog(['XX'], { url: 'https://example.invalid/' }), /地址/);
  await assert.rejects(readCourseCatalog(['XX'], { fetchImpl: async () => response('not json') }), /无法识别/);
  await assert.rejects(readCourseCatalog(['XX'], { fetchImpl: async () => response({ data: [] }) }), /结构/);
  const index = await readCourseCatalog(['XX'], {
    fetchImpl: async () => response([{ code: 'XX', credit: 'many' }])
  });
  assert.deepEqual(index.get('xx'), {
    code: 'XX', name: '', credits: null, category: '', classify: '', valid: true
  });
  await assert.rejects(readCourseCatalog(['XX'], { fetchImpl: async () => response([], { status: 503 }) }));
  await assert.rejects(readCourseCatalog(['XX'], {
    fetchImpl: async () => response([], { headers: { 'content-length': String(5 * 1024 * 1024) } })
  }));
});

test('catalog classification is conservative and recognises joint fifth-level codes', () => {
  assert.equal(isJointCourseCode('CS50001'), true);
  assert.equal(isJointCourseCode('MARX6023P'), false);
  assert.equal(isJointCourseCode('001046'), false);
  assert.equal(catalogKind({ code: 'CS50001', category: '研究生课程' }), 'joint');
  assert.equal(catalogKind({ code: 'A1', category: '本科计划内课程' }), 'undergraduate');
  assert.equal(catalogKind({ code: 'A2', category: '核心通识' }), 'undergraduate');
  assert.equal(catalogKind({ code: 'A3', category: '研究生课程' }), 'graduate');
  assert.equal(catalogKind({ code: 'A4', category: '素能拓展课程' }), 'unknown');
});

test('only live catalog records classified as four histories become candidates', () => {
  const index = new Map([
    ['marx1503', { code: 'MARX1503', name: '改革开放史', credits: 1, category: '核心通识', classify: '四史' }],
    ['marx1505', { code: 'MARX1505', name: '改革开放史', credits: 2, category: '核心通识', classify: '思政选修' }],
    ['marx6023p', { code: 'MARX6023P', name: '中共党史专题研究', credits: 3, category: '研究生课程', classify: '四史' }]
  ]);
  assert.deepEqual(fourHistoryCandidates(index).map(course => course.code), ['MARX1503']);
  assert.deepEqual(frozenFourHistoryCandidates().map(course => course.code), [...FOUR_HISTORY_CODES]);
  assert.equal(new Set(FOUR_HISTORY_CODES).size, FOUR_HISTORY_CODES.length);
});
