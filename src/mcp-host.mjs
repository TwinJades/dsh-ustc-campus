/**
 * Host-side bridge between the Desktop host and the read-only stdio MCP
 * server.
 *
 * It registers one MCP child with the host's MCP manager and exposes exactly
 * one private capability to that child: a random local named pipe that answers
 * a single `school-status` request with a fixed-shape summary.  No TCP port is
 * opened and no personal timetable is sent to the child (or to the model).
 */

import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SOURCE_URL = 'https://jw.ustc.edu.cn/for-std/course-table';
const IPC_MAX_REQUEST_BYTES = 8 * 1024;
const IPC_TIMEOUT_MS = 16_000;
const SUMMARY_TIMEOUT_MS = 15_000;
const MAX_COUNT = 1_000_000;

const STATUS_MESSAGES = Object.freeze({
  ok: '教务课表状态可用；本工具只报告状态，不返回课表内容。',
  pending: '请在打开的独立浏览器窗口完成统一身份认证。',
  'not-configured': '尚未配置教务课表连接。',
  'signed-out': '教务登录已失效，需要本人重新授权。',
  unavailable: '暂时无法读取教务课表状态。',
  error: '教务课表状态读取失败。'
});

const STATUS_ALIASES = new Map([
  ['ok', 'ok'],
  ['ready', 'ok'],
  ['connected', 'ok'],
  ['signed-in', 'ok'],
  ['signed_in', 'ok'],
  ['logged-in', 'ok'],
  ['logged_in', 'ok'],
  ['active', 'ok'],
  ['pending', 'pending'],
  ['verifying', 'pending'],
  ['not-configured', 'not-configured'],
  ['not_configured', 'not-configured'],
  ['unconfigured', 'not-configured'],
  ['missing', 'not-configured'],
  ['signed-out', 'signed-out'],
  ['signed_out', 'signed-out'],
  ['logged-out', 'signed-out'],
  ['logged_out', 'signed-out'],
  ['unauthenticated', 'signed-out'],
  ['expired', 'signed-out'],
  ['unauthorized', 'signed-out'],
  ['unavailable', 'unavailable'],
  ['unknown', 'unavailable'],
  ['offline', 'unavailable'],
  ['network-error', 'unavailable'],
  ['network_error', 'unavailable'],
  ['error', 'error'],
  ['failed', 'error'],
  ['invalid', 'error']
]);

const PLUGIN_ROOT = dirname(fileURLToPath(import.meta.url));
const SERVER_SCRIPT = join(PLUGIN_ROOT, 'mcp.mjs');

/**
 * Reduce any school summary to the four safe keys the model may see.  Course
 * titles, teachers, rooms, credentials and upstream error text are discarded.
 */
export function normalizeSchoolStatus(raw) {
  let status = null;
  if (raw && typeof raw === 'object') {
    const named = typeof raw.state === 'string'
      ? raw.state.trim().toLowerCase()
      : typeof raw.status === 'string'
        ? raw.status.trim().toLowerCase()
        : '';
    status = STATUS_ALIASES.get(named) ?? null;
    if (!status) {
      if (raw.configured === false || raw.hasAccount === false) status = 'not-configured';
      else if (raw.authenticated === false || raw.signedIn === false || raw.loggedIn === false) status = 'signed-out';
      else if (raw.connected === false || raw.available === false) status = 'unavailable';
      else status = 'unavailable';
    }
  } else {
    status = 'unavailable';
  }

  const candidate = raw && typeof raw === 'object'
    ? raw.count ?? raw.courseCount ?? raw.coursesCount ?? raw.classCount
    : null;
  const count = status === 'ok' && Number.isSafeInteger(candidate) && candidate >= 0 && candidate <= MAX_COUNT
    ? candidate
    : null;

  return { status, count, source: SOURCE_URL, message: STATUS_MESSAGES[status] };
}

function tokenMatches(expected, actual) {
  if (typeof expected !== 'string' || typeof actual !== 'string' || !expected) return false;
  const left = Buffer.from(expected, 'utf8');
  const right = Buffer.from(actual, 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Start the private status pipe.  Windows uses a random named pipe; other
 * platforms use a socket in a freshly created 0700 temporary directory.
 * The address itself is the capability; a random token adds a second check.
 */
export async function createSchoolStatusPipe({ summary } = {}) {
  if (typeof summary !== 'function') throw new TypeError('summary must be a function');

  const token = randomBytes(32).toString('hex');
  let socketDir = null;
  let address;
  if (process.platform === 'win32') {
    address = `\\\\.\\pipe\\dsh-ustc-campus-${process.pid}-${randomUUID()}`;
  } else {
    socketDir = mkdtempSync(join(tmpdir(), 'dsh-ustc-campus-'));
    chmodSync(socketDir, 0o700);
    address = join(socketDir, 'status.sock');
  }

  const sockets = new Set();
  let closed = false;

  const server = createServer({ allowHalfOpen: false }, (socket) => {
    sockets.add(socket);
    socket.setEncoding('utf8');
    let buffer = '';
    let handled = false;
    let processing = false;

    const drop = () => {
      sockets.delete(socket);
      socket.destroy();
    };
    const timer = setTimeout(drop, IPC_TIMEOUT_MS);
    timer.unref?.();

    const reply = (payload) => {
      if (handled || socket.destroyed) return;
      handled = true;
      clearTimeout(timer);
      try {
        socket.end(`${JSON.stringify(payload)}\n`);
      } catch {
        drop();
      }
    };

    socket.on('error', drop);
    socket.on('close', () => {
      clearTimeout(timer);
      sockets.delete(socket);
    });
    socket.on('data', async (chunk) => {
      if (handled || processing) return;
      buffer += chunk;
      if (Buffer.byteLength(buffer) > IPC_MAX_REQUEST_BYTES) {
        reply({ v: 1, ok: false, error: 'too-large' });
        return;
      }
      const newline = buffer.indexOf('\n');
      if (newline < 0) return;

      let request;
      try {
        request = JSON.parse(buffer.slice(0, newline));
      } catch {
        request = null;
      }
      if (!request || request.v !== 1 || request.op !== 'school-status') {
        reply({ v: 1, ok: false, error: 'bad-request' });
        return;
      }
      if (!tokenMatches(token, request.token)) {
        reply({ v: 1, ok: false, error: 'forbidden' });
        return;
      }
      processing = true;

      let status;
      try {
        const value = await withTimeout(Promise.resolve().then(summary), SUMMARY_TIMEOUT_MS);
        status = value === undefined
          ? normalizeSchoolStatus({ status: 'unavailable' })
          : normalizeSchoolStatus(value);
      } catch {
        status = normalizeSchoolStatus({ status: 'error' });
      }
      if (closed) return;
      reply({ v: 1, ok: true, result: status });
    });
  });

  try {
    await new Promise((resolve, reject) => {
      const onError = (error) => {
        server.off('listening', onListening);
        reject(error);
      };
      const onListening = () => {
        server.off('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(address);
    });
  } catch (error) {
    if (socketDir) {
      try {
        rmSync(socketDir, { recursive: true, force: true });
      } catch {
        /* ignore cleanup failure */
      }
    }
    throw error;
  }

  return {
    address,
    token,
    async close() {
      if (closed) return;
      closed = true;
      for (const socket of sockets) {
        try {
          socket.destroy();
        } catch {
          /* ignore */
        }
      }
      sockets.clear();
      await new Promise((resolve) => server.close(() => resolve()));
      if (socketDir) {
        try {
          rmSync(socketDir, { recursive: true, force: true });
        } catch {
          /* the OS may already have removed it */
        }
      }
    }
  };
}

/**
 * Pick a plain Node executable for the child.  Desktop may run the Host in
 * Electron: if its bundled Node is present, use that and avoid depending on
 * the ELECTRON_RUN_AS_NODE fuse; otherwise fall back to Electron-as-Node.
 */
function nodeRuntime() {
  if (process.versions.electron) {
    const resources = process.resourcesPath;
    if (typeof resources === 'string' && resources) {
      const bundled = join(
        resources,
        'runtime',
        'primary-runtime',
        'dependencies',
        'node',
        'bin',
        process.platform === 'win32' ? 'node.exe' : 'node'
      );
      if (existsSync(bundled)) return { command: bundled, env: {} };
    }
    return { command: process.execPath, env: { ELECTRON_RUN_AS_NODE: '1' } };
  }
  return { command: process.execPath, env: {} };
}

/** Build the MCP manager entry that starts this package's stdio server. */
export function buildMcpRegistration(pipe, dataDir) {
  const runtime = nodeRuntime();
  const env = {
    ...runtime.env,
    CAMPUS_MCP_PIPE: pipe.address,
    CAMPUS_MCP_IPC_TOKEN: pipe.token,
    CAMPUS_MCP_DATA_DIR: dataDir
  };

  return {
    transport: 'stdio',
    command: runtime.command,
    args: [SERVER_SCRIPT],
    env,
    cwd: PLUGIN_ROOT
  };
}

export const name = 'dsh-ustc-campus-mcp';
export const inject = ['mcpManager', 'ustcSchool', 'profileContext'];

export async function apply(ctx) {
  const dataDir = join(ctx.profileContext.dir, 'ustc-campus-mcp');
  mkdirSync(dataDir, { recursive: true });

  const pipe = await createSchoolStatusPipe({
    summary: () => ctx.ustcSchool.summary()
  });
  ctx.effect(() => () => pipe.close());

  try {
    ctx.mcpManager.register('ustc_campus', buildMcpRegistration(pipe, dataDir));
  } catch (error) {
    await pipe.close();
    throw error;
  }
}
