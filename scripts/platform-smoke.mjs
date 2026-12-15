import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';

import { createSchoolBrowserRuntime, LaunchError } from '../src/school-browser.mjs';
import {
  browserCandidates,
  managedChromiumExecutable,
  managedChromiumInstall,
  SCHOOL_FIREFOX_PROFILE_DIR,
  SCHOOL_PROFILE_DIR,
  systemFirefoxExecutables,
  targetChromiumRevision
} from '../src/school-browser-candidates.mjs';
import {
  installManagedChromium,
  OWNERSHIP_MARKER,
  resolvePlaywrightCli,
  SCHOOL_BROWSERS_DIR
} from '../src/school-browser-install.mjs';

const platform = process.platform;
const arch = process.arch;
const env = process.env;
const home = homedir();
const label = `${platform}-${arch}`;

const ACTION_TIMEOUT = 30_000;
const NAV_TIMEOUT = 60_000;
const OPEN_TIMEOUT = 90_000;
const REQUEST_TIMEOUT = 30_000;
const CLOSE_TIMEOUT = 20_000;
const SERVER_TIMEOUT = 15_000;
const INSTALL_DEADLINE = 16 * 60 * 1000;

const ENGINE_CHECKS = [
  'cookie_expiry_shared',
  'login_redirect_set_cookie',
  'route_interception',
  'memory_file_upload',
  'restart_same_profile',
  'separate_profile_isolated',
  'headed_verify_page',
  'blackboard_window_isolated',
  'clear_cookies_logged_out'
];

const outcomes = [];
let cleanupFailures = 0;

function withTimeout(promise, ms, description) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${description} timed out after ${ms}ms`)), ms);
  });
  return Promise.race([Promise.resolve(promise), timeout]).finally(() => {
    clearTimeout(timer);
  });
}

function messageOf(error) {
  return error?.message ?? String(error);
}

async function check(name, task) {
  try {
    await task();
    outcomes.push({ name, ok: true });
    console.log(`[${label}] check ${name}: PASS`);
    return true;
  } catch (error) {
    outcomes.push({ name, ok: false, error: messageOf(error) });
    console.error(`[${label}] check ${name}: FAIL: ${messageOf(error)}`);
    return false;
  }
}

async function checkDriver(name, task) {
  try {
    await task();
    outcomes.push({ name: `driver:${name}`, ok: true });
    console.log(`[${label}] driver ${name}: PASS`);
    return true;
  } catch (error) {
    outcomes.push({ name: `driver:${name}`, ok: false, error: messageOf(error) });
    console.error(`[${label}] driver ${name}: FAIL: ${messageOf(error)}`);
    return false;
  }
}

function recordCleanupFailure(scope, error) {
  cleanupFailures += 1;
  console.error(`[${label}] cleanup ${scope}: FAIL: ${messageOf(error)}`);
}

function blockEngineChecks(engine, reason) {
  for (const name of ENGINE_CHECKS) {
    const fullName = `${engine}.${name}`;
    outcomes.push({ name: fullName, ok: false, error: reason });
    console.error(`[${label}] check ${fullName}: FAIL: ${reason}`);
  }
}

function summarize() {
  const passed = outcomes.filter((entry) => entry.ok).length;
  const failed = outcomes.length - passed;
  const suffix = cleanupFailures ? `, ${cleanupFailures} cleanup failures` : '';
  const line = `[${label}] summary: ${passed} passed, ${failed} failed${suffix}`;
  if (failed || cleanupFailures) console.error(line);
  else console.log(line);
}

function configureTarget(target) {
  if (target && typeof target.setDefaultTimeout === 'function') target.setDefaultTimeout(ACTION_TIMEOUT);
  if (target && typeof target.setDefaultNavigationTimeout === 'function') {
    target.setDefaultNavigationTimeout(NAV_TIMEOUT);
  }
}

async function openPage(context) {
  const page = await withTimeout(context.newPage(), ACTION_TIMEOUT, 'create page');
  configureTarget(page);
  return page;
}

async function closePage(page, scope) {
  if (!page) return;
  try {
    if (typeof page.isClosed !== 'function' || !page.isClosed()) {
      await withTimeout(page.close(), CLOSE_TIMEOUT, 'close page');
    }
  } catch (error) {
    recordCleanupFailure(`${scope}.page`, error);
  }
}

async function closeContext(context, scope) {
  if (!context) return;
  try {
    await withTimeout(context.close(), CLOSE_TIMEOUT, 'close context');
  } catch (error) {
    recordCleanupFailure(`${scope}.context`, error);
  }
}

async function closeBlackboardWindow(window, scope) {
  if (!window || typeof window.close !== 'function') return;
  try {
    await withTimeout(window.close(), CLOSE_TIMEOUT, 'close Blackboard window');
  } catch (error) {
    recordCleanupFailure(`${scope}.blackboard`, error);
  }
}

async function closeRuntime(runtime, scope) {
  if (!runtime || typeof runtime.close !== 'function') return;
  try {
    await withTimeout(runtime.close(), CLOSE_TIMEOUT, 'close browser runtime');
  } catch (error) {
    recordCleanupFailure(`${scope}.runtime`, error);
  }
}

function parseArgs(argv) {
  let firefox = null;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--firefox') {
      if (index + 1 >= argv.length) throw new Error('--firefox requires an absolute executable path');
      if (firefox !== null) throw new Error('--firefox was provided more than once');
      firefox = argv[index + 1];
      index += 1;
    } else if (arg.startsWith('--firefox=')) {
      if (firefox !== null) throw new Error('--firefox was provided more than once');
      firefox = arg.slice('--firefox='.length);
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (firefox !== null) {
    if (!firefox) throw new Error('--firefox requires an absolute executable path');
    if (!isAbsolute(firefox)) throw new Error(`--firefox must be an absolute path: ${firefox}`);
  }
  return { firefox };
}

function resolveFirefoxPath(explicit) {
  let path = explicit;
  if (path) {
    let stat;
    try {
      stat = statSync(path);
    } catch {
      throw new Error(`--firefox path does not exist: ${path}`);
    }
    if (!stat.isFile()) throw new Error(`--firefox path is not a regular file: ${path}`);
  } else {
    const detected = systemFirefoxExecutables({ platform, arch, env, home });
    if (!detected.length) {
      throw new Error('no original system Firefox found; pass --firefox <absolute path>');
    }
    path = detected[0];
  }
  if (!/^firefox(?:\.exe)?$/i.test(basename(path))) {
    throw new Error(`--firefox does not name an original Firefox executable: ${path}`);
  }
  return path;
}

const HIDDEN_SYSTEM_PROBE = Object.freeze({
  isFile() { return false; },
  isDirectory() { return false; },
  isSymbolicLink() { return false; },
  realpath(path) { return path; },
  readHead() { return ''; },
  readdir() { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); }
});

function chromiumCandidatesFor(dir) {
  return () => browserCandidates({
    dir,
    platform,
    arch,
    env,
    home,
    probe: HIDDEN_SYSTEM_PROBE
  });
}

function managedCandidatesFor(dir, executable) {
  return () => [{
    id: 'managed',
    engine: 'chromium',
    executablePath: executable,
    profileDir: join(dir, SCHOOL_PROFILE_DIR)
  }];
}

function firefoxCandidatesFor(dir, firefoxPath) {
  return () => {
    const resolved = browserCandidates({ dir, platform, arch, env, home, firefoxExecutable: firefoxPath });
    const selected = resolved.filter(candidate => candidate.id === 'firefox' && candidate.executablePath === firefoxPath);
    assert.equal(selected.length, 1, 'the original Firefox executable must resolve as a Firefox candidate');
    assert.equal(selected[0].channel, 'moz-firefox');
    assert.equal(selected[0].profileDir, join(dir, SCHOOL_FIREFOX_PROFILE_DIR));
    return selected;
  };
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  })[char]);
}

function cookieValue(req, name) {
  const header = req.headers.cookie ?? '';
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return null;
}

async function readRequestBody(req, limit = 2 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error('request body exceeds limit');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function parseMultipartFile(body, contentType) {
  const match = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType ?? '');
  const boundary = match?.[1] ?? match?.[2];
  if (!boundary) return null;
  const marker = Buffer.from(`--${boundary}`);
  let cursor = body.indexOf(marker);
  while (cursor !== -1) {
    let start = cursor + marker.length;
    if (body.subarray(start, start + 2).toString('latin1') === '--') break;
    if (body.subarray(start, start + 2).toString('latin1') === '\r\n') start += 2;
    const headersEnd = body.indexOf('\r\n\r\n', start);
    if (headersEnd === -1) break;
    const headers = body.subarray(start, headersEnd).toString('utf8');
    const next = body.indexOf(marker, headersEnd + 4);
    if (next === -1) break;
    let dataEnd = next;
    if (body[dataEnd - 2] === 0x0d && body[dataEnd - 1] === 0x0a) dataEnd -= 2;
    if (/name="file"/i.test(headers)) {
      const filename = /filename="([^"]*)"/i.exec(headers)?.[1] ?? '';
      return { filename, data: body.subarray(headersEnd + 4, dataEnd) };
    }
    cursor = next;
  }
  return null;
}

function sendHtml(res, status, body, extraHeaders = {}) {
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>synthetic</title></head><body>${body}</body></html>`;
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders
  });
  res.end(html);
}

async function startSyntheticServer() {
  const token = `smoke-${randomBytes(12).toString('hex')}`;
  const hits = new Map();
  const server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const pathname = url.pathname;
      hits.set(pathname, (hits.get(pathname) ?? 0) + 1);

      if (pathname === '/' && req.method === 'GET') {
        sendHtml(res, 200, '<main>synthetic-home</main>');
        return;
      }

      if (pathname === '/login' && req.method === 'GET') {
        sendHtml(res, 200, [
          '<main>synthetic-login-page</main>',
          '<form method="post" action="/login">',
          '<label>username <input id="username" name="username" autocomplete="off"></label>',
          '<label>password <input id="password" name="password" type="password" autocomplete="off"></label>',
          '<button type="submit">sign in</button>',
          '</form>'
        ].join(''));
        return;
      }

      if (pathname === '/login' && req.method === 'POST') {
        const body = (await readRequestBody(req, 64 * 1024)).toString('utf8');
        const params = new URLSearchParams(body);
        if (params.get('username') === 'student' && params.get('password') === 'secret') {
          res.writeHead(302, {
            Location: '/protected',
            'Set-Cookie': `smoke_session=${token}; Path=/; Max-Age=3600; HttpOnly; SameSite=Lax`,
            'Cache-Control': 'no-store'
          });
          res.end();
        } else {
          sendHtml(res, 401, '<main>synthetic-login-invalid</main>');
        }
        return;
      }

      if (pathname === '/protected' && req.method === 'GET') {
        if (cookieValue(req, 'smoke_session') === token) {
          sendHtml(res, 200, '<main>synthetic-protected-ok</main>');
        } else {
          sendHtml(res, 401, '<main>synthetic-login-required</main>');
        }
        return;
      }

      if (pathname === '/echo' && req.method === 'GET') {
        res.writeHead(200, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': 'no-store'
        });
        res.end(`synthetic-echo|${req.headers.cookie ?? ''}`);
        return;
      }

      if (pathname === '/redirect' && req.method === 'GET') {
        const requested = url.searchParams.get('to');
        const target = requested === '/verify' || requested === '/login' || requested === '/protected'
          ? requested
          : '/verify';
        res.writeHead(302, { Location: target, 'Cache-Control': 'no-store' });
        res.end();
        return;
      }

      if (pathname === '/verify' && req.method === 'GET') {
        sendHtml(res, 200, '<main>synthetic-verify-page-ok</main>');
        return;
      }

      if (pathname === '/form' && req.method === 'GET') {
        sendHtml(res, 200, [
          '<main>synthetic-form-page</main>',
          '<form method="post" action="/upload" enctype="multipart/form-data">',
          '<input type="file" name="file">',
          '<button type="submit">upload</button>',
          '</form>'
        ].join(''));
        return;
      }

      if (pathname === '/upload' && req.method === 'POST') {
        const contentType = req.headers['content-type'] ?? '';
        const body = await readRequestBody(req);
        const parsed = parseMultipartFile(body, contentType);
        if (!parsed) {
          sendHtml(res, 400, '<main>synthetic-upload-invalid</main>');
          return;
        }
        const hash = createHash('sha256').update(parsed.data).digest('hex');
        sendHtml(
          res,
          200,
          `<main>synthetic-upload-ok|${escapeHtml(parsed.filename)}|${hash}|${parsed.data.length}</main>`
        );
        return;
      }

      if (pathname === '/intercept' && req.method === 'GET') {
        sendHtml(res, 200, '<main>synthetic-server-intercept-hit</main>');
        return;
      }

      sendHtml(res, 404, '<main>synthetic-not-found</main>');
    })().catch((error) => {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      }
      res.end(`synthetic-error:${messageOf(error)}`);
    });
  });
  server.requestTimeout = SERVER_TIMEOUT;
  server.headersTimeout = SERVER_TIMEOUT;
  server.keepAliveTimeout = 5_000;
  server.on('clientError', (error, socket) => {
    socket.destroy();
  });
  await withTimeout(new Promise((resolve, reject) => {
    const onError = (error) => reject(error);
    server.once('error', onError);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', onError);
      resolve();
    });
  }), SERVER_TIMEOUT, 'start synthetic server');
  const address = server.address();
  assert.ok(address && typeof address === 'object' && address.port > 0, 'synthetic server has a port');
  return {
    base: `http://127.0.0.1:${address.port}`,
    token,
    hits,
    async close() {
      await withTimeout(new Promise((resolve) => {
        let settled = false;
        let timer = null;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve();
        };
        try {
          server.close(finish);
          server.closeAllConnections?.();
        } catch {
          finish();
        }
        timer = setTimeout(finish, SERVER_TIMEOUT);
        timer.unref?.();
      }), SERVER_TIMEOUT, 'stop synthetic server');
    }
  };
}

function failingChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.killed = false;
  child.kill = () => {
    child.killed = true;
  };
  queueMicrotask(() => {
    child.stdout.emit('data', 'synthetic offline failure\n');
    child.emit('close', 1, null);
  });
  return child;
}

function makeSetup(server, parameters) {
  return {
    base: server.base,
    token: server.token,
    hits: server.hits,
    ...parameters
  };
}

async function runEngineSuite(engine, runtime, setup) {
  let mainContext = null;
  let lastContext = null;
  const driverName = engine === 'chromium'
    ? `chromium (managed ${setup.revision})`
    : 'firefox (moz-firefox original)';

  const driverOk = await checkDriver(driverName, async () => {
    const context = await runtime.open({ headless: true, timeout: OPEN_TIMEOUT });
    mainContext = context;
    configureTarget(context);
    const page = await openPage(context);
    try {
      const response = await page.goto(`${setup.base}/`, { timeout: NAV_TIMEOUT });
      assert.equal(response?.status(), 200, 'synthetic home page status');
      assert.match(await page.textContent('body'), /synthetic-home/);
    } finally {
      await closePage(page, `${engine}.driver`);
    }
  });

  try {
    if (!driverOk) {
      if (mainContext) {
        const context = mainContext;
        mainContext = null;
        await closeContext(context, `${engine}.driver`);
      }
      blockEngineChecks(engine, 'driver launch failed');
      return;
    }

    await check(`${engine}.cookie_expiry_shared`, async () => {
      const context = mainContext;
      assert.ok(context, 'main headless context is open');
      const expires = Math.floor(Date.now() / 1000) + 3600;
      await withTimeout(context.addCookies([{
        name: 'smoke_written',
        value: 'written-2026',
        url: setup.base,
        expires
      }]), ACTION_TIMEOUT, 'add expiring cookie');
      const cookies = await withTimeout(context.cookies(), ACTION_TIMEOUT, 'read cookies');
      const written = cookies.find((cookie) => cookie.name === 'smoke_written');
      assert.ok(written, 'expiring cookie is present in the headless context');
      assert.equal(written.value, 'written-2026');
      assert.ok(written.expires > Math.floor(Date.now() / 1000), 'cookie carries a future expiry');

      const viaRequest = await context.request.get(`${setup.base}/echo`, { timeout: REQUEST_TIMEOUT });
      assert.equal(viaRequest.status(), 200);
      assert.match(await viaRequest.text(), /smoke_written=written-2026/);

      const page = await openPage(context);
      try {
        const response = await page.goto(`${setup.base}/echo`, { timeout: NAV_TIMEOUT });
        assert.equal(response?.status(), 200);
        assert.match(await page.textContent('body'), /smoke_written=written-2026/);
      } finally {
        await closePage(page, `${engine}.cookie_expiry_shared`);
      }
    });

    await check(`${engine}.login_redirect_set_cookie`, async () => {
      const context = mainContext;
      assert.ok(context, 'main headless context is open');
      const page = await openPage(context);
      try {
        const loginResponse = await page.goto(`${setup.base}/login`, { timeout: NAV_TIMEOUT });
        assert.equal(loginResponse?.status(), 200);
        assert.match(await page.textContent('body'), /synthetic-login-page/);
        await page.fill('#username', 'student', { timeout: ACTION_TIMEOUT });
        await page.fill('#password', 'secret', { timeout: ACTION_TIMEOUT });
        await Promise.all([
          page.waitForURL((url) => url.pathname === '/protected', { timeout: NAV_TIMEOUT }),
          page.click('button[type=submit]', { timeout: ACTION_TIMEOUT })
        ]);
        await page.waitForLoadState('load', { timeout: NAV_TIMEOUT });
        assert.equal(new URL(page.url()).pathname, '/protected');
        assert.match(await page.textContent('body'), /synthetic-protected-ok/);
      } finally {
        await closePage(page, `${engine}.login_redirect_set_cookie`);
      }
      const cookies = await withTimeout(context.cookies(), ACTION_TIMEOUT, 'read cookies after login');
      const session = cookies.find((cookie) => cookie.name === 'smoke_session');
      assert.ok(session, 'Set-Cookie session is stored in the browser context');
      assert.equal(session.value, setup.token);
      assert.ok(session.expires > Math.floor(Date.now() / 1000), 'Set-Cookie carries expiry');
      const viaRequest = await context.request.get(`${setup.base}/protected`, { timeout: REQUEST_TIMEOUT });
      assert.equal(viaRequest.status(), 200);
      assert.match(await viaRequest.text(), /synthetic-protected-ok/);
    });

    await check(`${engine}.route_interception`, async () => {
      const context = mainContext;
      assert.ok(context, 'main headless context is open');
      const pattern = '**/intercept';
      const before = setup.hits.get('/intercept') ?? 0;
      await withTimeout(context.route(pattern, async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'text/html; charset=utf-8',
          body: '<!doctype html><main>synthetic-route-intercepted</main>'
        });
      }), ACTION_TIMEOUT, 'register route');
      let page = null;
      try {
        page = await openPage(context);
        const response = await page.goto(`${setup.base}/intercept`, { timeout: NAV_TIMEOUT });
        assert.equal(response?.status(), 200);
        assert.match(await page.textContent('body'), /synthetic-route-intercepted/);
        assert.equal(setup.hits.get('/intercept') ?? 0, before, 'fulfilled route never reaches the server');
      } finally {
        if (page) await closePage(page, `${engine}.route_interception`);
        await withTimeout(context.unroute(pattern), ACTION_TIMEOUT, 'unroute');
      }
    });

    await check(`${engine}.memory_file_upload`, async () => {
      const context = mainContext;
      assert.ok(context, 'main headless context is open');
      let page = null;
      try {
        page = await openPage(context);
        const formResponse = await page.goto(`${setup.base}/form`, { timeout: NAV_TIMEOUT });
        assert.equal(formResponse?.status(), 200);
        assert.match(await page.textContent('body'), /synthetic-form-page/);
        const payload = `synthetic-upload-payload-${engine}-${setup.token}`;
        const expectedHash = createHash('sha256').update(payload, 'utf8').digest('hex');
        await page.setInputFiles('input[type=file]', {
          name: 'synthetic-upload.txt',
          mimeType: 'text/plain',
          buffer: Buffer.from(payload, 'utf8')
        }, { timeout: ACTION_TIMEOUT });
        await Promise.all([
          page.waitForURL((url) => url.pathname === '/upload', { timeout: NAV_TIMEOUT }),
          page.click('button[type=submit]', { timeout: ACTION_TIMEOUT })
        ]);
        await page.waitForLoadState('load', { timeout: NAV_TIMEOUT });
        const text = await page.textContent('body');
        assert.match(
          text,
          new RegExp(`synthetic-upload-ok\\|synthetic-upload\\.txt\\|${expectedHash}\\|${Buffer.byteLength(payload, 'utf8')}`)
        );
      } finally {
        if (page) await closePage(page, `${engine}.memory_file_upload`);
        if (mainContext === context) {
          mainContext = null;
          await closeContext(context, `${engine}.memory_file_upload`);
        }
      }
    });

    if (mainContext) {
      const context = mainContext;
      mainContext = null;
      await closeContext(context, `${engine}.phase1`);
    }

    await check(`${engine}.restart_same_profile`, async () => {
      const context = await runtime.open({ headless: true, timeout: OPEN_TIMEOUT });
      configureTarget(context);
      lastContext = context;
      let page = null;
      try {
        const cookies = await withTimeout(context.cookies(), ACTION_TIMEOUT, 'read cookies after restart');
        assert.ok(cookies.some((cookie) => cookie.name === 'smoke_session' && cookie.value === setup.token),
          'session cookie survives closing and restarting the same profile');
        assert.ok(cookies.some((cookie) => cookie.name === 'smoke_written' && cookie.value === 'written-2026'),
          'expiring cookie survives closing and restarting the same profile');
        const viaRequest = await context.request.get(`${setup.base}/protected`, { timeout: REQUEST_TIMEOUT });
        assert.equal(viaRequest.status(), 200);
        page = await openPage(context);
        const response = await page.goto(`${setup.base}/protected`, { timeout: NAV_TIMEOUT });
        assert.equal(response?.status(), 200);
        assert.match(await page.textContent('body'), /synthetic-protected-ok/);
      } finally {
        if (page) await closePage(page, `${engine}.restart_same_profile`);
        await closeContext(context, `${engine}.restart_same_profile`);
      }
    });

    await check(`${engine}.separate_profile_isolated`, async () => {
      const otherRuntime = setup.createOtherRuntime();
      let context = null;
      let page = null;
      try {
        context = await otherRuntime.open({ headless: true, timeout: OPEN_TIMEOUT });
        configureTarget(context);
        const cookies = await withTimeout(context.cookies(), ACTION_TIMEOUT, 'read other profile cookies');
        assert.equal(cookies.some((cookie) => cookie.name === 'smoke_session'), false,
          'a different profile does not share the session');
        assert.equal(cookies.some((cookie) => cookie.name === 'smoke_written'), false,
          'a different profile does not share other campus cookies');
        const viaRequest = await context.request.get(`${setup.base}/protected`, { timeout: REQUEST_TIMEOUT });
        assert.equal(viaRequest.status(), 401);
        page = await openPage(context);
        const response = await page.goto(`${setup.base}/protected`, { timeout: NAV_TIMEOUT });
        assert.equal(response?.status(), 401);
        assert.match(await page.textContent('body'), /synthetic-login-required/);
      } finally {
        if (page) await closePage(page, `${engine}.separate_profile_isolated`);
        if (context) await closeContext(context, `${engine}.separate_profile_isolated`);
        await closeRuntime(otherRuntime, `${engine}.separate_profile_isolated`);
      }
    });

    await check(`${engine}.headed_verify_page`, async () => {
      const context = await runtime.open({
        headless: false,
        previousContext: lastContext,
        timeout: OPEN_TIMEOUT
      });
      configureTarget(context);
      let page = null;
      try {
        page = await openPage(context);
        const response = await page.goto(`${setup.base}/redirect?to=/verify`, { timeout: NAV_TIMEOUT });
        assert.equal(response?.status(), 200);
        assert.equal(new URL(page.url()).pathname, '/verify');
        assert.match(await page.textContent('body'), /synthetic-verify-page-ok/);
      } finally {
        if (page) await closePage(page, `${engine}.headed_verify_page`);
        await closeContext(context, `${engine}.headed_verify_page`);
      }
    });

    await check(`${engine}.blackboard_window_isolated`, async () => {
      const context = await runtime.open({ headless: true, timeout: OPEN_TIMEOUT });
      configureTarget(context);
      let window = null;
      let bbPage = null;
      let mainPage = null;
      try {
        const mainCookies = await withTimeout(context.cookies(), ACTION_TIMEOUT, 'main cookies');
        assert.ok(mainCookies.some((cookie) => cookie.name === 'smoke_session' && cookie.value === setup.token));

        window = await runtime.openBlackboard({ timeout: OPEN_TIMEOUT });
        assert.ok(window?.context, 'Blackboard window exposes a separate context');
        assert.notEqual(window.context, context, 'Blackboard temporary window is not the main session');
        configureTarget(window.context);

        bbPage = await openPage(window.context);
        const bbProtected = await bbPage.goto(`${setup.base}/protected`, { timeout: NAV_TIMEOUT });
        assert.equal(bbProtected?.status(), 401, 'Blackboard temporary context does not inherit the school cookie');
        assert.match(await bbPage.textContent('body'), /synthetic-login-required/);
        const bbCookies = await withTimeout(window.context.cookies(), ACTION_TIMEOUT, 'Blackboard cookies');
        assert.equal(bbCookies.some((cookie) => cookie.name === 'smoke_session'), false);

        const expires = Math.floor(Date.now() / 1000) + 3600;
        await withTimeout(window.context.addCookies([{
          name: 'bb_cookie',
          value: 'bb-only',
          url: setup.base,
          expires
        }]), ACTION_TIMEOUT, 'add Blackboard-only cookie');
        const bbCookiesAfter = await withTimeout(window.context.cookies(), ACTION_TIMEOUT, 'Blackboard cookies after add');
        assert.ok(bbCookiesAfter.some((cookie) => cookie.name === 'bb_cookie' && cookie.value === 'bb-only'));

        const mainAfter = await withTimeout(context.cookies(), ACTION_TIMEOUT, 'main cookies after Blackboard');
        assert.equal(mainAfter.some((cookie) => cookie.name === 'bb_cookie'), false,
          'Blackboard cookie never leaks into the main session');
        const mainEcho = await context.request.get(`${setup.base}/echo`, { timeout: REQUEST_TIMEOUT });
        const mainEchoText = await mainEcho.text();
        assert.match(mainEchoText, new RegExp(`smoke_session=${setup.token}`));
        assert.equal(mainEchoText.includes('bb_cookie='), false);

        const bbEcho = await window.context.request.get(`${setup.base}/echo`, { timeout: REQUEST_TIMEOUT });
        const bbEchoText = await bbEcho.text();
        assert.match(bbEchoText, /bb_cookie=bb-only/);
        assert.equal(bbEchoText.includes('smoke_session='), false);

        mainPage = await openPage(context);
        const mainProtected = await mainPage.goto(`${setup.base}/protected`, { timeout: NAV_TIMEOUT });
        assert.equal(mainProtected?.status(), 200);
        assert.match(await mainPage.textContent('body'), /synthetic-protected-ok/);
      } finally {
        if (bbPage) await closePage(bbPage, `${engine}.blackboard_window_isolated`);
        if (window) await closeBlackboardWindow(window, `${engine}.blackboard_window_isolated`);
        if (mainPage) await closePage(mainPage, `${engine}.blackboard_window_isolated`);
        await closeContext(context, `${engine}.blackboard_window_isolated`);
      }
    });

    await check(`${engine}.clear_cookies_logged_out`, async () => {
      const cleared = await withTimeout(runtime.clearProfiles(), CLOSE_TIMEOUT, 'clear campus profiles');
      assert.equal(cleared, true, 'all existing campus profile partitions were cleared');
      const context = await runtime.open({ headless: true, timeout: OPEN_TIMEOUT });
      configureTarget(context);
      let page = null;
      try {
        const cookies = await withTimeout(context.cookies(), ACTION_TIMEOUT, 'read cookies after clear');
        assert.equal(cookies.some((cookie) => cookie.name === 'smoke_session'), false, 'session cookie removed');
        assert.equal(cookies.some((cookie) => cookie.name === 'smoke_written'), false, 'added cookie removed');
        assert.equal(cookies.some((cookie) => cookie.name === 'bb_cookie'), false, 'temporary cookie never persisted');
        const viaRequest = await context.request.get(`${setup.base}/protected`, { timeout: REQUEST_TIMEOUT });
        assert.equal(viaRequest.status(), 401);
        page = await openPage(context);
        const response = await page.goto(`${setup.base}/protected`, { timeout: NAV_TIMEOUT });
        assert.equal(response?.status(), 401);
        assert.match(await page.textContent('body'), /synthetic-login-required/);
      } finally {
        if (page) await closePage(page, `${engine}.clear_cookies_logged_out`);
        await closeContext(context, `${engine}.clear_cookies_logged_out`);
      }
    });
  } finally {
    if (mainContext) {
      const context = mainContext;
      mainContext = null;
      await closeContext(context, `${engine}.cleanup`);
    }
  }
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`[${label}] invalid arguments: ${messageOf(error)}`);
    console.error('usage: node scripts/platform-smoke.mjs [--firefox <absolute path>]');
    process.exitCode = 2;
    return;
  }

  console.log(`[${label}] platform: ${platform} ${arch}, node ${process.version}`);

  let firefoxPath;
  try {
    firefoxPath = resolveFirefoxPath(args.firefox);
  } catch (error) {
    console.error(`[${label}] driver firefox (moz-firefox original): FAIL: ${messageOf(error)}`);
    outcomes.push({ name: 'driver:firefox', ok: false, error: messageOf(error) });
    blockEngineChecks('firefox', 'original Firefox unavailable');
    summarize();
    process.exitCode = 1;
    return;
  }

  const workRoot = mkdtempSync(join(tmpdir(), 'dsh-ustc-campus-platform-smoke-'));
  const chromiumDir = join(workRoot, 'chromium');
  const chromiumOtherDir = join(workRoot, 'chromium-other');
  const firefoxDir = join(workRoot, 'firefox');
  const firefoxOtherDir = join(workRoot, 'firefox-other');
  const missingDir = join(workRoot, 'missing');
  const verifyTempRoot = join(workRoot, 'verify-temp');
  for (const dir of [chromiumDir, chromiumOtherDir, firefoxDir, firefoxOtherDir, missingDir, verifyTempRoot]) {
    mkdirSync(dir, { recursive: true });
  }

  let server = null;
  let chromiumRuntime = null;

  try {
    await check('missing_sources_no_auto_install', async () => {
      let installerCalls = 0;
      const missingCandidates = browserCandidates({
        dir: missingDir,
        platform,
        arch,
        env,
        home,
        probe: HIDDEN_SYSTEM_PROBE
      });
      assert.deepEqual(missingCandidates, [], 'production resolver reports every source missing');
      const missingRuntime = createSchoolBrowserRuntime({
        dir: missingDir,
        platform,
        arch,
        env,
        home,
        tempRoot: verifyTempRoot,
        candidates: () => missingCandidates,
        installer: async () => {
          installerCalls += 1;
          return { ok: true };
        }
      });
      try {
        await assert.rejects(
          () => missingRuntime.open({ headless: true, timeout: 5_000 }),
          (error) => error instanceof LaunchError && error.reason === 'browser_missing'
        );
        assert.equal(installerCalls, 0, 'opening with every source missing never starts a download');
        assert.equal(existsSync(join(missingDir, SCHOOL_BROWSERS_DIR)), false,
          'no browser directory is created before an explicit install');
        assert.equal(missingRuntime.canInstall('browser_missing'), true);
        assert.equal(missingRuntime.canInstall('browser_launch_failed'), true);
        assert.equal(missingRuntime.canInstall('browser_profile_locked'), false);
        assert.equal(missingRuntime.canInstall('browser_module_failed'), false);
        assert.equal(missingRuntime.hasProfile(), false);
      } finally {
        await closeRuntime(missingRuntime, 'missing_sources_no_auto_install');
      }
    });

    server = await startSyntheticServer();

    await check('installer_fault_injection', async () => {
      let spawnCalls = 0;
      let observedSpawn = null;
      const browsersDir = join(chromiumDir, SCHOOL_BROWSERS_DIR);
      const expectedRevision = targetChromiumRevision({ platform, arch, env });
      const cliPath = resolvePlaywrightCli();
      assert.ok(existsSync(cliPath), 'plugin playwright-core CLI exists');
      const firstRuntime = createSchoolBrowserRuntime({
        dir: chromiumDir,
        platform,
        arch,
        env,
        home,
        tempRoot: verifyTempRoot,
        candidates: () => [],
        installer: (targetDir, options) => installManagedChromium(targetDir, {
          ...options,
          spawn: (command, spawnArgs, childOptions) => {
            spawnCalls += 1;
            observedSpawn = { command, args: spawnArgs, options: childOptions };
            return failingChild();
          }
        })
      });
      try {
        const result = await withTimeout(firstRuntime.install(), ACTION_TIMEOUT, 'fault-injected download');
        assert.equal(result?.ok, false);
        assert.equal(result.message, '浏览器下载失败，请检查网络后重试。');
        assert.equal(result.message.includes('synthetic offline failure'), false, 'upstream log is never surfaced');
        assert.equal(spawnCalls, 1, 'the fault-injected download runs once');
        assert.ok(observedSpawn, 'the real installer reached the injected spawn seam');
        assert.equal(observedSpawn.command, process.execPath);
        assert.equal(observedSpawn.args[0], cliPath);
        assert.deepEqual(observedSpawn.args.slice(1), [
          'install', 'chromium', '--no-shell', '--no-progress', '--no-remove'
        ]);
        assert.equal(observedSpawn.options.shell, false);
        assert.equal(observedSpawn.options.env.PLAYWRIGHT_BROWSERS_PATH, browsersDir,
          'the download targets only the isolated task directory');
        assert.equal(managedChromiumExecutable(browsersDir, { platform, arch, env }), null);
        const state = managedChromiumInstall(browsersDir, expectedRevision, { platform, arch, env });
        assert.equal(state?.complete ?? false, false, 'a failed download leaves no complete target');
      } finally {
        await closeRuntime(firstRuntime, 'installer_fault_injection');
      }
    });

    let chromiumInstallOk = false;
    let chromiumRevision = null;
    let chromiumExecutable = null;
    await check('installer_real_target_revision', async () => {
      chromiumRuntime = createSchoolBrowserRuntime({
        dir: chromiumDir,
        platform,
        arch,
        env,
        home,
        tempRoot: verifyTempRoot,
        candidates: chromiumCandidatesFor(chromiumDir)
      });
      const result = await withTimeout(
        chromiumRuntime.install(),
        INSTALL_DEADLINE,
        'managed Chromium install'
      );
      assert.equal(result?.ok, true, `managed Chromium install failed: ${result?.message ?? 'unknown error'}`);
      assert.equal(result.message, undefined);

      const browsersDir = join(chromiumDir, SCHOOL_BROWSERS_DIR);
      const expectedRevision = targetChromiumRevision({ platform, arch, env });
      assert.ok(typeof expectedRevision === 'string' && /^\d+$/.test(expectedRevision),
        'target Chromium revision is resolved from playwright-core');
      chromiumRevision = expectedRevision;
      const state = managedChromiumInstall(browsersDir, expectedRevision, { platform, arch, env });
      assert.ok(state, 'installed target revision is recognized');
      assert.equal(state.complete, true, 'target has INSTALLATION_COMPLETE and executable');
      assert.ok(state.executable && existsSync(state.executable), 'managed Chromium executable exists');
      assert.equal(managedChromiumExecutable(browsersDir, { platform, arch, env }), state.executable);
      assert.ok(existsSync(join(state.root, OWNERSHIP_MARKER)), 'verified target is marked plugin-owned');
      chromiumExecutable = state.executable;

      const resolved = browserCandidates({
        dir: chromiumDir,
        platform,
        arch,
        env,
        home,
        probe: HIDDEN_SYSTEM_PROBE
      });
      assert.equal(resolved.length, 1, 'hidden system sources resolve only the managed candidate');
      assert.deepEqual(resolved[0], {
        id: 'managed',
        engine: 'chromium',
        executablePath: state.executable,
        profileDir: join(chromiumDir, SCHOOL_PROFILE_DIR)
      });
      chromiumInstallOk = true;
    });

    if (!chromiumInstallOk) {
      console.error(`[${label}] driver chromium (managed): FAIL: managed Chromium installation failed`);
      outcomes.push({ name: 'driver:chromium', ok: false, error: 'installation failed' });
      blockEngineChecks('chromium', 'managed Chromium installation failed');
    } else {
      await runEngineSuite('chromium', chromiumRuntime, makeSetup(server, {
        revision: chromiumRevision,
        createOtherRuntime: () => createSchoolBrowserRuntime({
          dir: chromiumOtherDir,
          platform,
          arch,
          env,
          home,
          tempRoot: verifyTempRoot,
          candidates: managedCandidatesFor(chromiumOtherDir, chromiumExecutable)
        })
      }));
    }

    const firefoxRuntime = createSchoolBrowserRuntime({
      dir: firefoxDir,
      platform,
      arch,
      env,
      home,
      tempRoot: verifyTempRoot,
      candidates: firefoxCandidatesFor(firefoxDir, firefoxPath)
    });
    try {
      await runEngineSuite('firefox', firefoxRuntime, makeSetup(server, {
        createOtherRuntime: () => createSchoolBrowserRuntime({
          dir: firefoxOtherDir,
          platform,
          arch,
          env,
          home,
          tempRoot: verifyTempRoot,
          candidates: firefoxCandidatesFor(firefoxOtherDir, firefoxPath)
        })
      }));
    } finally {
      await closeRuntime(firefoxRuntime, 'firefox');
    }
  } finally {
    if (chromiumRuntime) await closeRuntime(chromiumRuntime, 'chromium');
    if (server) {
      try {
        await server.close();
      } catch (error) {
        recordCleanupFailure('synthetic-server', error);
      }
    }
    try {
      rmSync(workRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch (error) {
      recordCleanupFailure('temp-directory', error);
    }
    summarize();
    if (outcomes.some((entry) => !entry.ok) || cleanupFailures) process.exitCode = 1;
  }
}

await main().catch((error) => {
  console.error(`[${label}] platform smoke failed: ${messageOf(error)}`);
  process.exitCode = 1;
});
