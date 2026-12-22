import assert from 'node:assert/strict';
import test from 'node:test';

import { createGrades, GradesError } from '../src/grades.mjs';
import { createSnapshotCache } from '../src/snapshot-cache.mjs';

const SEMESTERS_PATH = '/for-std/grade/sheet/getSemesters';
const TYPES_PATH = '/for-std/grade/sheet/getGradeSheetTypes';
const LIST_PATH = '/for-std/grade/sheet/getGradeList';

const SEMESTERS = [
  { id: 202601, nameZh: '2026 春' },
  { id: 202502, nameZh: '2025 秋' }
];
const TYPES = [
  { id: 2, nameZh: '辅修' },
  { id: 1, nameZh: '主修' }
];
const LIST = {
  overview: {
    passedCredits: 42.5,
    gpa: 3.71,
    weightedScore: 88.2,
    notPassedCredits: 1,
    arithmeticScore: 87.1,
    overviewSecret: 'overview-secret'
  },
  semesters: [
    {
      id: 202601,
      nameZh: '2026 春',
      scores: [
        {
          courseNameCh: '数值分析',
          courseCode: '001046',
          lessonCode: '001046.01',
          credits: 3,
          total: 48,
          canSee: true,
          scoreCh: '92',
          gp: 4,
          passed: true,
          gradeIsShow: false,
          show: false,
          rowSecret: 'visible-secret'
        },
        {
          courseNameCh: '被隐藏的课程',
          courseCode: 'HIDDEN1',
          credits: '2',
          total: '32',
          canSee: false,
          scoreCh: 'HIDDEN-SCORE-XYZ',
          gp: 'HIDDEN-GP-XYZ',
          passed: true
        }
      ]
    },
    {
      id: 202502,
      nameZh: '2025 秋',
      scores: [
        {
          courseNameCh: '',
          courseNameEn: 'Linear Algebra',
          courseCode: 'MATH1001',
          credits: 4,
          total: 64,
          canSee: true,
          scoreCh: 85,
          gp: 3.7,
          passed: true
        }
      ]
    }
  ]
};

function response(url, { status = 200, body = '', headers = {} } = {}) {
  return {
    status: () => status,
    url: () => url,
    headers: () => headers,
    text: async () => body,
    dispose: async () => {}
  };
}

function jsonResponse(url, value, { status = 200, headers = {} } = {}) {
  return response(url, {
    status,
    body: JSON.stringify(value),
    headers: { 'content-type': 'application/json; charset=utf-8', ...headers }
  });
}

function fixture({
  semesters = SEMESTERS,
  types = TYPES,
  list = LIST,
  listResponse = null
} = {}) {
  return (url) => {
    if (url.pathname === SEMESTERS_PATH) return jsonResponse(url.href, semesters);
    if (url.pathname === TYPES_PATH) return jsonResponse(url.href, types);
    if (url.pathname === LIST_PATH) {
      return listResponse ? listResponse(url) : jsonResponse(url.href, list);
    }
    return jsonResponse(url.href, {}, { status: 404 });
  };
}

function makeGrades(handler = fixture(), { withSchoolContext, ...options } = {}) {
  const calls = [];
  const context = {
    request: {
      async get(url, options) {
        calls.push({ url: new URL(url), options });
        return handler(new URL(url), options);
      }
    }
  };
  const grades = createGrades({
    withSchoolContext: withSchoolContext ?? (async (callback) => callback(context)),
    ...options
  });
  return { grades, calls, context };
}

async function expectCode(promise, code) {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof GradesError, `expected GradesError, got ${error?.name}`);
    assert.equal(error.code, code, `expected code ${code}, got ${error.code}`);
    return true;
  });
}

test('createGrades requires an owner callback', () => {
  assert.throws(() => createGrades(), TypeError);
  assert.throws(() => createGrades({}), TypeError);
});

test('observations follow real grade reads, not fresh cache hits or late epochs', async () => {
  const observed = [];
  const { grades } = makeGrades(fixture(), {
    cache: createSnapshotCache(),
    observeCheck: (check, outcome) => observed.push([check, outcome])
  });
  await grades.read({ semesterId: 202601 });
  await grades.read({ semesterId: 202601 });
  assert.deepEqual(observed, [['grades', 'pass']]);

  let epoch = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let started;
  const startedPromise = new Promise((resolve) => { started = resolve; });
  const late = makeGrades((url, options) => {
    started();
    return gate.then(() => fixture()(url, options));
  }, {
    observeCheck: (check, outcome) => observed.push([check, outcome]),
    currentEpoch: () => epoch
  });
  const pending = late.grades.terms();
  await startedPromise;
  epoch++;
  release();
  await pending;
  assert.deepEqual(observed, [['grades', 'pass']]);
});

test('cold grade cache backoff reports unavailability, not a login request', async () => {
  const online = fixture();
  const { context, calls } = makeGrades(url => {
    if (calls.length === 1) throw new Error('offline');
    return online(url);
  });
  const grades = createGrades({ cache: createSnapshotCache(null, { now: () => 1000 }), withSchoolContext: fn => fn(context) });
  await expectCode(grades.terms(), 'network');
  await expectCode(grades.terms(), 'network');
  assert.equal(calls.length, 1);
  assert.equal((await grades.terms({ force: true })).semesters[0].id, SEMESTERS[0].id);
  await grades.read({ semesterId: 202601 });
  await grades.read({ semesterId: 202601, force: true });
  assert.equal(calls.filter(call => call.url.pathname === LIST_PATH).length, 2);
});

test('grade cache shares a semester across keyword and summary views without mixing term keys', async () => {
  const { context, calls } = makeGrades();
  const grades = createGrades({ cache: createSnapshotCache(), withSchoolContext: fn => fn(context) });
  const summary = await grades.read({ semesterId: 202601 });
  const detail = await grades.read({ semesterId: 202601, includeDetails: true, keyword: '数值' });
  assert.deepEqual(summary.grades, []);
  assert.deepEqual(detail.grades.map(row => row.courseName), ['数值分析']);
  assert.deepEqual(detail.overview, summary.overview);
  assert.equal(calls.filter(call => call.url.pathname === LIST_PATH).length, 1);
  assert.deepEqual((await grades.read({ semesterId: 202502, includeDetails: true })).grades.map(row => row.courseName), ['Linear Algebra']);
  assert.equal(calls.filter(call => call.url.pathname === LIST_PATH).length, 2);
});

test('terms discovers only server-provided ids and sanitized names', async () => {
  const semesters = [
    { id: 7, nameZh: '  2026\u0000 春 \n', ignored: 'term-secret' },
    { id: 7, nameZh: 'duplicate' },
    { id: 8, nameZh: '2025 秋', ignored: 'term-secret-2' },
    { id: 'bad', nameZh: 'not-an-id' },
    { id: -1, nameZh: 'negative' }
  ];
  const types = [
    { id: 2, nameZh: '辅修' },
    { id: 1, nameZh: '主修' }
  ];
  const { grades, calls } = makeGrades(fixture({ semesters, types }));

  const result = await grades.terms();

  assert.deepEqual(result.semesters, [
    { id: 7, name: '2026 春' },
    { id: 8, name: '2025 秋' }
  ]);
  assert.deepEqual(result.types, [
    { id: 2, name: '辅修' },
    { id: 1, name: '主修' }
  ]);
  assert.equal(result.defaultTrainTypeId, 1);
  assert.equal(result.contentIsUntrusted, true);
  assert.equal(JSON.stringify(result).includes('term-secret'), false);

  assert.equal(calls.length, 2);
  assert.deepEqual(calls.map((call) => call.url.pathname), [SEMESTERS_PATH, TYPES_PATH]);
  assert.equal(calls.every((call) => call.url.search === ''), true);
  assert.equal(calls[0].options.maxRedirects, 0);
  assert.equal(calls[0].options.timeout, 20_000);
  assert.equal(calls[0].options.failOnStatusCode, false);
});

test('read defaults to the preferred type, all terms and a summary without rows', async () => {
  const { grades, calls } = makeGrades();

  const result = await grades.read();

  assert.equal(result.state, 'ok');
  assert.equal(result.trainTypeId, 1);
  assert.equal(result.trainType, '主修');
  assert.deepEqual(result.semesters, [
    { id: 202601, name: '2026 春' },
    { id: 202502, name: '2025 秋' }
  ]);
  assert.deepEqual(result.overview, {
    passedCredits: 42.5,
    gpa: 3.71,
    weightedScore: 88.2,
    notPassedCredits: 1,
    arithmeticScore: 87.1
  });
  assert.equal(result.count, 3);
  assert.equal(result.totalInScope, 3);
  assert.equal(result.detailsOmitted, true);
  assert.deepEqual(result.grades, []);
  assert.equal(result.complete, true);
  assert.equal(result.keyword, '');
  assert.equal(result.contentIsUntrusted, true);

  const listCall = calls.at(-1);
  assert.equal(listCall.url.pathname, LIST_PATH);
  assert.equal(listCall.url.searchParams.get('trainTypeId'), '1');
  assert.equal(listCall.url.searchParams.get('semesterIds'), '202601,202502');
  assert.deepEqual(
    [...listCall.url.searchParams.keys()].sort(),
    ['semesterIds', 'trainTypeId']
  );

  const serialized = JSON.stringify(result);
  for (const hidden of [
    'HIDDEN-SCORE-XYZ',
    'HIDDEN-GP-XYZ',
    'visible-secret',
    'overview-secret',
    'studentId',
    'cookie',
    'https://'
  ]) {
    assert.equal(serialized.includes(hidden), false, `result leaked ${hidden}`);
  }
});

test('read returns visible rows and never exposes hidden scores or grade points', async () => {
  const { grades } = makeGrades();

  const result = await grades.read({ includeDetails: true });

  assert.equal(result.count, 3);
  assert.equal(result.detailsOmitted, false);
  assert.equal(result.grades.length, 3);

  const visible = result.grades.find((row) => row.courseName === '数值分析');
  assert.deepEqual(visible, {
    semesterId: 202601,
    semesterName: '2026 春',
    courseName: '数值分析',
    courseCode: '001046',
    classCode: '001046.01',
    credits: 3,
    hours: 48,
    visible: true,
    score: '92',
    gradePoint: 4,
    passed: true
  });

  const hidden = result.grades.find((row) => row.courseName === '被隐藏的课程');
  assert.equal(hidden.visible, false);
  assert.equal(hidden.credits, 2);
  assert.equal(hidden.hours, 32);
  assert.equal('score' in hidden, false);
  assert.equal('gradePoint' in hidden, false);
  assert.equal('passed' in hidden, false);

  const serialized = JSON.stringify(result);
  for (const hiddenValue of [
    'HIDDEN-SCORE-XYZ',
    'HIDDEN-GP-XYZ',
    'visible-secret',
    'overview-secret'
  ]) {
    assert.equal(serialized.includes(hiddenValue), false, `result leaked ${hiddenValue}`);
  }
});

test('keyword filters only course rows and keeps the full requested overview', async () => {
  const { grades } = makeGrades();

  const chinese = await grades.read({ includeDetails: true, keyword: '数值' });
  assert.equal(chinese.count, 1);
  assert.equal(chinese.totalInScope, 3);
  assert.deepEqual(chinese.grades.map((row) => row.courseName), ['数值分析']);
  assert.equal(chinese.overview.passedCredits, 42.5);

  const english = await grades.read({ includeDetails: true, keyword: 'linear' });
  assert.equal(english.count, 1);
  assert.deepEqual(english.grades.map((row) => row.courseName), ['Linear Algebra']);

  const summary = await grades.read({ keyword: '数值' });
  assert.equal(summary.count, 1);
  assert.equal(summary.totalInScope, 3);
  assert.equal(summary.detailsOmitted, true);
  assert.deepEqual(summary.grades, []);
});

test('grades expose teacher/type/details and distinguish full overview from filtered summary', async () => {
  const list = {
    overview: { passedCredits: 10, gpa: 4.2, weightedScore: 95, notPassedCredits: 0, arithmeticScore: 95 },
    semesters: [{
      id: 202601,
      nameZh: '2026 春',
      scores: [
        {
          courseNameCh: '数值分析', courseCode: '001046', credits: 3, canSee: true,
          scoreCh: '95', gp: 4.3, passed: true, teacherName: '张老师', examType: '期末',
          courseType: '必修', scoreDetails: [
            { name: '期中', score: '92', weight: 30 }, { name: '期末', score: '97', weight: 70 }
          ]
        },
        {
          courseNameCh: '大学物理', courseCode: '022001', credits: 4, canSee: true,
          scoreCh: '88', gp: 3.7, passed: true, teacherName: '李老师', courseType: '必修'
        },
        {
          courseNameCh: '待评教隐藏', courseCode: 'HIDDEN2', credits: 2, canSee: false,
          scoreCh: '99', gp: 4.3, passed: true, teacherName: '王老师',
          scoreDetails: [{ name: '隐藏分项', score: '99' }]
        }
      ]
    }]
  };
  const { grades } = makeGrades(fixture({ list }));
  const detail = await grades.read({ includeDetails: true });
  const math = detail.grades.find((row) => row.courseCode === '001046');
  assert.equal(math.teacher, '张老师');
  assert.equal(math.examType, '期末');
  assert.equal(math.courseType, '必修');
  assert.equal(math.category, '必修');
  assert.deepEqual(math.details, [
    { name: '期中', score: '92', weight: 30 },
    { name: '期末', score: '97', weight: 70 }
  ]);
  const hidden = detail.grades.find((row) => row.courseCode === 'HIDDEN2');
  assert.equal(hidden.visible, false);
  assert.equal('details' in hidden, false);
  assert.equal('score' in hidden, false);
  assert.equal(JSON.stringify(detail).includes('隐藏分项'), false);
  assert.equal(detail.overallOverview.gpa, 4.2);
  assert.equal(detail.filteredSummary.hiddenCount, 1);

  const byTeacher = await grades.read({ includeDetails: true, keyword: '张老师' });
  assert.equal(byTeacher.count, 1);
  assert.equal(byTeacher.grades[0].courseCode, '001046');
  assert.equal(byTeacher.overview.gpa, 4.2);
  assert.equal(byTeacher.overallOverview.gpa, 4.2);
  assert.equal(byTeacher.filteredSummary.gpa, 4.3);
  assert.equal(byTeacher.filteredSummary.credits, 3);
  assert.equal(byTeacher.filteredSummary.courseCount, 1);

  const byType = await grades.read({ includeDetails: true, keyword: '必修' });
  assert.equal(byType.count, 2);
  assert.deepEqual(byType.grades.map((row) => row.courseCode).sort(), ['001046', '022001']);
});

test('read validates requested ids against server discovery', async () => {
  const { grades, calls } = makeGrades();

  const one = await grades.read({
    semesterId: 202502,
    trainTypeId: 2,
    includeDetails: true
  });
  assert.equal(one.trainTypeId, 2);
  assert.equal(one.trainType, '辅修');
  assert.deepEqual(one.semesters, [{ id: 202502, name: '2025 秋' }]);
  assert.equal(one.count, 1);
  assert.deepEqual(one.grades.map((row) => row.courseName), ['Linear Algebra']);
  assert.equal(one.grades.every((row) => row.semesterId === 202502), true);
  const listCall = calls.at(-1);
  assert.equal(listCall.url.searchParams.get('trainTypeId'), '2');
  assert.equal(listCall.url.searchParams.get('semesterIds'), '202502');

  const zero = await grades.read({ semesterId: 0 });
  assert.equal(zero.semesters.length, 2);

  await expectCode(grades.read({ semesterId: 999 }), 'not_found');
  await expectCode(grades.read({ trainTypeId: 9 }), 'not_found');
});

test('read validates its bounded inputs before touching the owner session', async () => {
  let touched = false;
  const grades = createGrades({
    withSchoolContext: async () => {
      touched = true;
    }
  });

  await expectCode(grades.read(null), 'invalid_input');
  await expectCode(grades.read({ semesterId: '202601' }), 'invalid_input');
  await expectCode(grades.read({ semesterId: true }), 'invalid_input');
  await expectCode(grades.read({ semesterId: -1 }), 'invalid_input');
  await expectCode(grades.read({ semesterId: 10_000_001 }), 'invalid_input');
  await expectCode(grades.read({ trainTypeId: 1.5 }), 'invalid_input');
  await expectCode(grades.read({ trainTypeId: '1' }), 'invalid_input');
  await expectCode(grades.read({ includeDetails: 'yes' }), 'invalid_input');
  await expectCode(grades.read({ keyword: 'x'.repeat(201) }), 'invalid_input');
  await expectCode(grades.read({ keyword: 'bad\nkeyword' }), 'invalid_input');
  await expectCode(grades.read({ keyword: '\nleading' }), 'invalid_input');
  assert.equal(touched, false, 'invalid input must not open the school session');
});

test('empty discovery is an empty result, not a failure or a guessed type', async () => {
  const { grades, calls } = makeGrades(fixture({ semesters: [] }));
  const empty = await grades.read({ includeDetails: true });
  assert.equal(empty.state, 'empty');
  assert.equal(empty.count, 0);
  assert.equal(empty.complete, true);
  assert.deepEqual(empty.grades, []);
  assert.deepEqual(empty.semesters, []);
  assert.deepEqual(empty.overview, {
    passedCredits: null,
    gpa: null,
    weightedScore: null,
    notPassedCredits: null,
    arithmeticScore: null
  });
  assert.equal(calls.some((call) => call.url.pathname === LIST_PATH), false);

  const noTypes = makeGrades(fixture({ types: [] })).grades;
  await expectCode(noTypes.read(), 'access_denied');
  const terms = await noTypes.terms();
  assert.deepEqual(terms.types, []);
  assert.equal(terms.defaultTrainTypeId, null);
});

test('owner and transport failures keep distinct normal-read codes', async () => {
  const notConnected = createGrades({
    withSchoolContext: async () => {
      const error = new Error('private upstream detail');
      error.code = 'SCHOOL_NOT_CONNECTED';
      throw error;
    }
  });
  await expectCode(notConnected.terms(), 'not_connected');

  const noContext = createGrades({ withSchoolContext: async (callback) => callback({}) });
  await expectCode(noContext.terms(), 'context');

  const neverCalled = createGrades({ withSchoolContext: async () => {} });
  await expectCode(neverCalled.terms(), 'unavailable');

  const network = makeGrades(() => {
    throw new Error('socket failed at https://jw.ustc.edu.cn/?token=SECRET');
  }).grades;
  await assert.rejects(network.terms(), (error) => {
    assert.ok(error instanceof GradesError);
    assert.equal(error.code, 'network');
    assert.equal(error.message.includes('SECRET'), false);
    return true;
  });

  const unauthorized = makeGrades(() => response('https://jw.ustc.edu.cn/', {
    status: 401,
    headers: { 'content-type': 'application/json' },
    body: '{}'
  })).grades;
  await expectCode(unauthorized.terms(), 'authentication_required');

  const forbidden = makeGrades(() => response('https://jw.ustc.edu.cn/', {
    status: 403,
    headers: { 'content-type': 'application/json' },
    body: '{}'
  })).grades;
  await expectCode(forbidden.terms(), 'access_denied');

  const unavailable = makeGrades(() => response('https://jw.ustc.edu.cn/', {
    status: 500,
    headers: { 'content-type': 'application/json' },
    body: '{}'
  })).grades;
  await expectCode(unavailable.terms(), 'upstream_error');
});

test('redirects are limited to fixed official grade paths and login detection', async () => {
  const loginPath = makeGrades((url) => response(url.href, {
    status: 302,
    headers: { location: '/ucas-sso/login' }
  })).grades;
  await expectCode(loginPath.terms(), 'authentication_required');

  const loginHost = makeGrades((url) => response(url.href, {
    status: 302,
    headers: { location: 'https://passport.ustc.edu.cn/login' }
  })).grades;
  await expectCode(loginHost.terms(), 'authentication_required');

  const foreign = makeGrades((url) => response(url.href, {
    status: 302,
    headers: { location: 'https://evil.example/grade' }
  })).grades;
  await expectCode(foreign.terms(), 'incompatible');

  const unexpectedPath = makeGrades((url) => response(url.href, {
    status: 302,
    headers: { location: '/for-std/course-table' }
  })).grades;
  await expectCode(unexpectedPath.terms(), 'incompatible');

  let hops = 0;
  const loop = makeGrades((url) => {
    hops += 1;
    return response(url.href, {
      status: 302,
      headers: { location: url.pathname }
    });
  }).grades;
  await expectCode(loop.terms(), 'incompatible');
  assert.equal(hops, 6);

  let redirected = false;
  const oneHop = makeGrades((url) => {
    if (url.pathname === SEMESTERS_PATH && !redirected) {
      redirected = true;
      return response(url.href, {
        status: 302,
        headers: { location: SEMESTERS_PATH }
      });
    }
    return fixture()(url);
  });
  const terms = await oneHop.grades.terms();
  assert.equal(terms.semesters.length, 2);
  assert.equal(oneHop.calls.filter((call) => call.url.pathname === SEMESTERS_PATH).length, 2);
});

test('content and shape errors are bounded and do not echo upstream values', async () => {
  const htmlLogin = makeGrades((url) => response(url.href, {
    status: 200,
    body: '<form><input type="password" name="password"></form>',
    headers: { 'content-type': 'text/html' }
  })).grades;
  await expectCode(htmlLogin.terms(), 'authentication_required');

  const htmlOther = makeGrades((url) => response(url.href, {
    status: 200,
    body: '<html>maintenance</html>',
    headers: { 'content-type': 'text/html' }
  })).grades;
  await expectCode(htmlOther.terms(), 'incompatible');

  const jsonAsHtml = makeGrades((url) => response(url.href, {
    status: 200,
    body: '[]',
    headers: { 'content-type': 'text/html' }
  })).grades;
  const jsonTerms = await jsonAsHtml.terms();
  assert.deepEqual(jsonTerms.semesters, []);

  const invalidJson = makeGrades((url) => response(url.href, {
    status: 200,
    body: 'not json',
    headers: { 'content-type': 'application/json' }
  })).grades;
  await expectCode(invalidJson.terms(), 'incompatible');

  const wrongPath = makeGrades((url) => response('https://jw.ustc.edu.cn/for-std/course-table', {
    status: 200,
    body: '[]',
    headers: { 'content-type': 'application/json' }
  })).grades;
  await expectCode(wrongPath.terms(), 'incompatible');

  const missingType = makeGrades((url) => response(url.href, {
    status: 200,
    body: '[]'
  })).grades;
  await expectCode(missingType.terms(), 'incompatible');

  const tooLargeHeader = makeGrades((url) => response(url.href, {
    status: 200,
    body: '[]',
    headers: {
      'content-type': 'application/json',
      'content-length': String(5 * 1024 * 1024 + 1)
    }
  })).grades;
  await expectCode(tooLargeHeader.terms(), 'too_large');

  const tooLargeBody = makeGrades((url) => response(url.href, {
    status: 200,
    body: 'x'.repeat(5 * 1024 * 1024 + 1),
    headers: { 'content-type': 'application/json' }
  })).grades;
  await expectCode(tooLargeBody.terms(), 'too_large');

  const malformedTerms = makeGrades((url) => {
    if (url.pathname === SEMESTERS_PATH) {
      return jsonResponse(url.href, { items: [] });
    }
    return jsonResponse(url.href, TYPES);
  }).grades;
  await expectCode(malformedTerms.terms(), 'incompatible');

  const malformedList = makeGrades(fixture({
    list: { overview: {}, semesters: 'not-an-array' }
  })).grades;
  await expectCode(malformedList.read(), 'incompatible');

  const partialList = makeGrades(fixture({
    list: {
      overview: {},
      semesters: [
        { id: 202601, scores: 'not-an-array' },
        { id: 202502, scores: [{ courseNameCh: '正常课程', credits: 1, canSee: true }] }
      ]
    }
  })).grades;
  const partial = await partialList.read({ includeDetails: true });
  assert.equal(partial.count, 1);
  assert.equal(partial.complete, false);
});
