import assert from 'node:assert/strict';
import test from 'node:test';
import { createExtensionHost } from '../src/ext-host.mjs';
import { CampusInputError } from '../src/faults.mjs';
import { createSchoolRequest, SCHOOL_REQUEST_CAPABILITY } from '../src/school-request.mjs';

function response(status, body = '', headers = {}, url = '') {
  return {
    status: () => status,
    headers: () => ({ ...headers }),
    url: () => url,
    text: async () => body,
    dispose: async () => {}
  };
}

function direct({ fetchImpl, withSchoolRequest } = {}) {
  const calls = [];
  let sessions = 0;
  const context = {
    request: {
      fetch: async (url, options) => {
        calls.push({ url, options });
        return fetchImpl
          ? fetchImpl(url, options)
          : response(200, 'ok', { 'content-type': 'text/plain' });
      }
    }
  };
  const schoolRequest = createSchoolRequest({
    withSchoolRequest: withSchoolRequest ?? (async operation => {
      sessions += 1;
      return operation(context);
    })
  });
  return { schoolRequest, calls, sessions: () => sessions };
}

test('GET requests return only sanitized status, location, content type and bounded body', async () => {
  const { schoolRequest, calls, sessions } = direct({
    fetchImpl: async (url, options) => {
      return response(200, '<html>ok</html>', {
        'content-type': 'text/html; charset=utf-8',
        'set-cookie': 'qseat=secret',
        'cache-control': 'no-store'
      }, url);
    }
  });
  const result = await schoolRequest.request({
    url: 'https://example.ustc.edu.cn/path?x=1',
    accept: 'text/html'
  });
  assert.deepEqual(result, {
    ok: true,
    status: 200,
    location: null,
    contentType: 'text/html; charset=utf-8',
    body: '<html>ok</html>'
  });
  assert.equal(JSON.stringify(result).includes('qseat'), false);
  assert.equal(sessions(), 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://example.ustc.edu.cn/path?x=1');
  assert.equal(calls[0].options.method, 'GET');
  assert.equal(calls[0].options.maxRedirects, 0);
  assert.equal(calls[0].options.headers.accept, 'text/html');
});

test('redirects are returned to the caller without auto-following or leaking headers', async () => {
  const { schoolRequest, calls } = direct({
    fetchImpl: async (url, options) => response(302, '', {
      location: 'https://id.ustc.edu.cn/oidc/authorize?x=1',
      'set-cookie': 'secret=1',
      'content-type': 'text/html'
    }, url)
  });
  const result = await schoolRequest.request({ url: 'https://example.ustc.edu.cn/login' });
  assert.deepEqual(result, {
    ok: true,
    status: 302,
    location: 'https://id.ustc.edu.cn/oidc/authorize?x=1',
    contentType: 'text/html',
    body: ''
  });
  assert.equal(calls[0].options.maxRedirects, 0);
  assert.equal(JSON.stringify(result).includes('secret=1'), false);
});

test('URL, method and body inputs are strictly validated before touching the session', async () => {
  const { schoolRequest, calls, sessions } = direct();
  const bad = [
    null,
    [],
    {},
    { url: 'http://example.ustc.edu.cn/' },
    { url: 'https://example.com/' },
    { url: 'https://ustc.edu.cn.evil.example/' },
    { url: 'https://user:pass@example.ustc.edu.cn/' },
    { url: 'https://example.ustc.edu.cn:8443/' },
    { url: 'https://example.ustc.edu.cn/#hash' },
    { url: 'https://example.ustc.edu.cn/', method: 'TRACE' },
    { url: 'https://example.ustc.edu.cn/', method: 'GET', form: { a: '1' } },
    { url: 'https://example.ustc.edu.cn/', form: { a: '1' }, json: { a: 1 } },
    { url: 'https://example.ustc.edu.cn/', method: 'POST', form: [] },
    { url: 'https://example.ustc.edu.cn/', method: 'POST', form: { a: { nested: true } } },
    { url: 'https://example.ustc.edu.cn/', method: 'POST', form: { ['k'.repeat(129)]: 'v' } },
    { url: 'https://example.ustc.edu.cn/', method: 'POST', form: { a: 'x'.repeat(4097) } },
    { url: 'https://example.ustc.edu.cn/', method: 'POST', json: { a: 'x'.repeat(300 * 1024) } },
    { url: 'https://example.ustc.edu.cn/', accept: 'bad\nheader' }
  ];
  for (const input of bad) {
    await assert.rejects(schoolRequest.request(input), CampusInputError);
  }
  assert.equal(calls.length, 0);
  assert.equal(sessions(), 0);
});

test('POST form and JSON bodies are forwarded with safe origin/referer headers', async () => {
  const { schoolRequest, calls } = direct({
    fetchImpl: async (url, options) => response(200, JSON.stringify({ ok: true }), {
      'content-type': 'application/json'
    }, url)
  });
  let result = await schoolRequest.request({
    url: 'https://example.ustc.edu.cn/api/claim',
    method: 'POST',
    form: { task_id: 'checkin', csrf: 'token', count: 2, flag: true },
    accept: 'application/json'
  });
  assert.equal(result.ok, true);
  assert.equal(result.body, '{"ok":true}');
  assert.equal(calls[0].options.method, 'POST');
  assert.deepEqual(calls[0].options.form, {
    task_id: 'checkin',
    csrf: 'token',
    count: '2',
    flag: 'true'
  });
  assert.equal(calls[0].options.headers.origin, 'https://example.ustc.edu.cn');
  assert.equal(calls[0].options.headers.referer, 'https://example.ustc.edu.cn/');
  assert.equal(calls[0].options.headers.accept, 'application/json');

  result = await schoolRequest.request({
    url: 'https://example.ustc.edu.cn/api/json',
    method: 'PUT',
    json: { list: [1, 2], ok: true }
  });
  assert.equal(result.ok, true);
  assert.equal(calls[1].options.method, 'PUT');
  assert.deepEqual(calls[1].options.data, { list: [1, 2], ok: true });
  assert.equal(calls[1].options.form, undefined);
});

test('upstream failures are mapped to fixed error labels and never leak details', async () => {
  const { schoolRequest: network } = direct({
    fetchImpl: async () => { throw new Error('cookie=secret'); }
  });
  let result = await network.request({ url: 'https://example.ustc.edu.cn/' });
  assert.deepEqual(result, {
    ok: false, status: 0, location: null, contentType: null, body: '', error: 'request_failed'
  });
  assert.equal(JSON.stringify(result).includes('secret'), false);

  const { schoolRequest: auth } = direct({
    withSchoolRequest: async () => {
      const error = new Error('cookie=secret');
      error.code = 'SCHOOL_NOT_CONNECTED';
      throw error;
    }
  });
  result = await auth.request({ url: 'https://example.ustc.edu.cn/' });
  assert.equal(result.error, 'not_connected');
  assert.equal(JSON.stringify(result).includes('secret'), false);

  const { schoolRequest: tooLargeHeader } = direct({
    fetchImpl: async (url) => response(200, '', { 'content-length': String(2 * 1024 * 1024) }, url)
  });
  result = await tooLargeHeader.request({ url: 'https://example.ustc.edu.cn/' });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'response_too_large');

  const { schoolRequest: tooLargeBody } = direct({
    fetchImpl: async (url) => response(200, 'x'.repeat(1024 * 1024 + 1), {}, url)
  });
  result = await tooLargeBody.request({ url: 'https://example.ustc.edu.cn/' });
  assert.equal(result.error, 'response_too_large');

  const { schoolRequest: missing } = direct({
    withSchoolRequest: async operation => operation({ request: {} })
  });
  result = await missing.request({ url: 'https://example.ustc.edu.cn/' });
  assert.equal(result.error, 'request_unavailable');

  const { schoolRequest: httpError } = direct({
    fetchImpl: async (url) => response(500, 'server error', { 'content-type': 'text/plain' }, url)
  });
  result = await httpError.request({ url: 'https://example.ustc.edu.cn/' });
  assert.equal(result.ok, true);
  assert.equal(result.status, 500);
  assert.equal(result.body, 'server error');
});

test('ustcCampusExt gives schoolRequest only to plugins declaring the capability', async () => {
  const calls = [];
  const host = createExtensionHost({
    campus: {
      recommender: { rank: x => x, filterVisible: x => x, version: () => 1, recordSearch() {} },
      recommendationContext: () => ({}),
      recordFeedFeedback: () => ({}),
      mutateItem: () => ({}),
      findItems: () => ({ items: [] }),
      localRevision: () => 1,
      onAgendaChange: () => () => {}
    },
    profile: { readFeedProfile: () => ({}), reconcileIdentity: () => ({}) },
    personal: { courseTitles: () => [] },
    school: { status: () => ({ state: 'signed_out' }), sessionVersion: () => 1 },
    account: { currentEpoch: () => 1, read: fn => fn() },
    schoolRequest: {
      request: async input => {
        calls.push(input);
        return { ok: true, status: 200, location: null, contentType: 'text/plain', body: 'ok' };
      }
    }
  });

  try {
    assert.equal(host.schoolRequest, undefined, 'raw host facade must not expose schoolRequest');
    assert.equal(host.schoolData.withSchoolRequest, undefined);
    assert.equal(host.account.withSchoolRequest, undefined);

    let denied;
    const without = host.registerPlugin(
      { id: 'plain-plugin', name: '普通插件', api: '^1.1' },
      api => { denied = api; }
    );
    assert.equal(without.ok, true);
    assert.equal(denied.schoolRequest, undefined);
    assert.equal(denied.withSchoolRequest, undefined);

    let granted;
    const allowed = host.registerPlugin(
      {
        id: 'request-plugin',
        name: '请求插件',
        api: '^1.1',
        capabilities: [SCHOOL_REQUEST_CAPABILITY]
      },
      api => { granted = api; }
    );
    assert.equal(allowed.ok, true);
    assert.equal(typeof granted.schoolRequest?.request, 'function');
    assert.deepEqual(Object.keys(granted.schoolRequest), ['request']);
    assert.equal(granted.withSchoolRequest, undefined);
    const result = await granted.schoolRequest.request({
      url: 'https://example.ustc.edu.cn/'
    });
    assert.deepEqual(result, {
      ok: true, status: 200, location: null, contentType: 'text/plain', body: 'ok'
    });
    assert.deepEqual(calls, [{ url: 'https://example.ustc.edu.cn/' }]);
    assert.equal('csrf' in granted.schoolRequest, false);
    assert.equal('cookie' in granted.schoolRequest, false);
  } finally {
    host.close();
  }
});
