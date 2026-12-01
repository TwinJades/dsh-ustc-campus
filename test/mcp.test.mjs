import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { connect as netConnect } from 'node:net';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

import {
  apply,
  buildMcpRegistration,
  createSchoolStatusPipe,
  normalizeSchoolStatus
} from '../src/mcp-host.mjs';

const SERVER_SOURCE = 'https://jw.ustc.edu.cn/for-std/course-table';

function tempDir(t, prefix = 'dsh-campus-mcp-test-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function seedPublicData(dir) {
  const now = Date.now();
  writeFileSync(
    join(dir, 'feed.json'),
    JSON.stringify({
      version: 1,
      sources: {
        news: {
          items: [
            {
              id: 'news:/info/1055/123.htm',
              source: 'news',
              title: '测试公开新闻',
              url: 'https://news.ustc.edu.cn/info/1055/123.htm',
              date: '2026-12-01',
              time: null,
              location: null,
              start: null,
              end: null
            }
          ],
          fetchedAt: now,
          error: null
        },
        lug: { items: [], fetchedAt: now, error: null }
      }
    }),
    'utf8'
  );
  writeFileSync(
    join(dir, 'materials.json'),
    JSON.stringify({
      version: 1,
      index: {
        data: {
          courses: [{ code: '001046', name: '数值分析', has_resources: true }]
        },
        fetchedAt: now,
        error: null
      },
      courses: {
        '001046': {
          data: {
            schema_version: 1,
            code: '001046',
            name: '数值分析',
            resources: [
              {
                id: 'resource-1',
                title: '公开资料索引条目',
                type: 'notes',
                locations: [
                  {
                    source_id: 'ustc-mirror',
                    access: 'open',
                    page_url: 'https://twinjades.github.io/USTC_Study_Materials_Navigation/',
                    download_url: 'https://twinjades.github.io/USTC_Study_Materials_Navigation/'
                  }
                ]
              }
            ]
          },
          fetchedAt: now,
          error: null
        }
      }
    }),
    'utf8'
  );
}

function fakeContext(dir, summary) {
  const cleanups = [];
  const registrations = [];
  return {
    cleanups,
    registrations,
    ctx: {
      profileContext: { dir },
      ustcSchool: { summary },
      effect(fn) {
        const dispose = fn();
        cleanups.push(dispose);
        return dispose;
      },
      mcpManager: {
        register(name, entry) {
          registrations.push({ name, entry });
        }
      }
    }
  };
}

function clientEnv(entry) {
  const base = {
    PATH: process.env.PATH ?? '',
    SystemRoot: process.env.SystemRoot ?? '',
    TEMP: process.env.TEMP ?? tmpdir(),
    TMP: process.env.TMP ?? tmpdir()
  };
  return { ...base, ...entry.env };
}

async function connect(t, entry) {
  const transport = new StdioClientTransport({
    command: entry.command,
    args: entry.args,
    cwd: entry.cwd,
    env: clientEnv(entry),
    stderr: 'pipe'
  });
  const client = new Client({ name: 'campus-mcp-test', version: '0.0.0' });
  await client.connect(transport);
  t.after(async () => {
    try {
      await client.close();
    } catch {
      /* already gone */
    }
  });
  return client;
}

function parseText(result) {
  assert.equal(result.isError, undefined);
  assert.ok(Array.isArray(result.content));
  assert.equal(result.content[0]?.type, 'text');
  return JSON.parse(result.content[0].text);
}

async function registrationFor(t, summary) {
  const profile = tempDir(t);
  const { ctx, registrations, cleanups } = fakeContext(profile, summary);
  await apply(ctx);
  t.after(async () => {
    for (const cleanup of cleanups.reverse()) {
      try {
        await cleanup();
      } catch {
        /* ignore */
      }
    }
  });
  assert.equal(registrations.length, 1);
  const { name, entry } = registrations[0];
  assert.equal(name, 'ustc_campus');
  assert.equal(entry.transport, 'stdio');
  assert.ok(entry.env.CAMPUS_MCP_DATA_DIR);
  return entry;
}

test('school status exposes only fixed safe keys and never timetable fields', async (t) => {
  const entry = await registrationFor(t, async () => ({
    state: 'connected',
    count: 3,
    timetable: [{ title: 'SECRET COURSE', room: 'SECRET ROOM', teacher: 'SECRET TEACHER' }],
    message: 'SECRET UPSTREAM MESSAGE',
    source: 'https://evil.example/',
    token: 'SECRET TOKEN'
  }));

  const client = await connect(t, entry);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((tool) => tool.name).sort(), [
    'campus_public_search',
    'school_timetable_status'
  ]);
  const statusTool = tools.find((tool) => tool.name === 'school_timetable_status');
  assert.equal(statusTool.annotations?.readOnlyHint, true);
  assert.deepEqual(statusTool.inputSchema.properties ?? {}, {});

  const result = await client.callTool({ name: 'school_timetable_status', arguments: {} });
  const status = parseText(result);
  assert.deepEqual(Object.keys(status).sort(), ['count', 'message', 'source', 'status']);
  assert.equal(status.status, 'ok');
  assert.equal(status.count, 3);
  assert.equal(status.source, SERVER_SOURCE);
  assert.ok(status.message.length > 0);
  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes('SECRET'), false);
  assert.equal(serialized.includes('evil.example'), false);
});

test('school status degrades to a fixed unavailable/error status without leaking details', async (t) => {
  const broken = await registrationFor(t, async () => {
    throw new Error('upstream SECRET stack detail');
  });
  const brokenClient = await connect(t, broken);
  const errorStatus = parseText(
    await brokenClient.callTool({ name: 'school_timetable_status', arguments: {} })
  );
  assert.equal(errorStatus.status, 'error');
  assert.equal(errorStatus.count, null);
  assert.equal(errorStatus.source, SERVER_SOURCE);
  assert.equal(JSON.stringify(errorStatus).includes('SECRET'), false);

  const offline = await registrationFor(t, async () => ({ status: 'ok', count: 9 }));
  const offlineEntry = { ...offline, env: { ...offline.env } };
  delete offlineEntry.env.CAMPUS_MCP_PIPE;
  const offlineClient = await connect(t, offlineEntry);
  const offlineStatus = parseText(
    await offlineClient.callTool({ name: 'school_timetable_status', arguments: {} })
  );
  assert.equal(offlineStatus.status, 'unavailable');
  assert.equal(offlineStatus.count, null);
});

test('campus_public_search returns verified clickable public links and validates input', async (t) => {
  const dataDir = tempDir(t, 'dsh-campus-mcp-public-');
  seedPublicData(dataDir);
  const registered = await registrationFor(t, async () => ({ status: 'ok', count: 1 }));
  const entry = { ...registered, env: { ...registered.env, CAMPUS_MCP_DATA_DIR: dataDir } };
  const client = await connect(t, entry);
  const { tools } = await client.listTools();
  const searchTool = tools.find((tool) => tool.name === 'campus_public_search');
  assert.ok(searchTool);
  assert.equal(searchTool.annotations?.readOnlyHint, true);
  assert.ok(searchTool.inputSchema.properties.query);
  assert.ok(searchTool.inputSchema.properties.limit);

  const result = await client.callTool({
    name: 'campus_public_search',
    arguments: { keyword: '测试', source: 'news', query: '001046', limit: 5 }
  });
  const payload = parseText(result);
  assert.equal(payload.timezone, 'Asia/Shanghai');
  assert.equal(payload.feed.items.length, 1);
  assert.equal(payload.feed.items[0].url, 'https://news.ustc.edu.cn/info/1055/123.htm');
  assert.equal(payload.feed.items[0].source, 'news');
  assert.equal(payload.materials.status, 'ok');
  assert.equal(payload.materials.resources.length, 1);
  const resource = payload.materials.resources[0];
  assert.match(resource.url, /^https:\/\//);
  assert.match(resource.pageUrl, /^https:\/\//);
  assert.equal(JSON.stringify(payload).includes('schedule'), false);
  assert.equal(JSON.stringify(payload).includes('timetable'), false);

  const invalid = await client.callTool({
    name: 'campus_public_search',
    arguments: { limit: 1000 }
  });
  assert.equal(invalid.isError, true);
});

test('host registration uses a random local pipe, the expected script and safe status transport', async (t) => {
  const profile = tempDir(t);
  let calls = 0;
  const pipe = await createSchoolStatusPipe({
    summary: async () => {
      calls += 1;
      return {
        state: 'connected',
        count: 7,
        timetable: [{ title: 'SECRET' }],
        message: 'SECRET'
      };
    }
  });
  t.after(() => pipe.close());

  assert.ok(pipe.address.length > 0);
  assert.ok(pipe.token.length >= 32);
  if (process.platform === 'win32') {
    assert.match(pipe.address, /^\\\\\.\\pipe\\dsh-ustc-campus-/);
  } else {
    assert.equal(pipe.address.startsWith('\\\\'), false);
  }

  const entry = buildMcpRegistration(pipe, join(profile, 'ustc-campus-mcp'));
  assert.equal(entry.transport, 'stdio');
  assert.equal(entry.args.length, 1);
  assert.match(entry.args[0], /[/\\]src[/\\]mcp\.mjs$/);
  assert.equal(entry.env.CAMPUS_MCP_PIPE, pipe.address);
  assert.equal(entry.env.CAMPUS_MCP_IPC_TOKEN, pipe.token);
  assert.equal(entry.env.CAMPUS_MCP_DATA_DIR, join(profile, 'ustc-campus-mcp'));
  assert.notEqual(entry.env.CAMPUS_MCP_DATA_DIR, join(profile, 'ustc-campus'));
  assert.deepEqual(
    Object.keys(entry.env).sort(),
    process.versions.electron && entry.env.ELECTRON_RUN_AS_NODE
      ? ['CAMPUS_MCP_DATA_DIR', 'CAMPUS_MCP_IPC_TOKEN', 'CAMPUS_MCP_PIPE', 'ELECTRON_RUN_AS_NODE']
      : ['CAMPUS_MCP_DATA_DIR', 'CAMPUS_MCP_IPC_TOKEN', 'CAMPUS_MCP_PIPE']
  );
  if (!process.versions.electron) assert.equal(entry.command, process.execPath);

  const client = await connect(t, entry);
  const status = parseText(await client.callTool({ name: 'school_timetable_status', arguments: {} }));
  assert.equal(status.status, 'ok');
  assert.equal(status.count, 7);
  assert.equal(calls, 1);
  assert.equal(JSON.stringify(status).includes('SECRET'), false);
});

test('status pipe rejects a request without its random capability token', async (t) => {
  const pipe = await createSchoolStatusPipe({
    summary: async () => ({ state: 'connected', count: 99 })
  });
  t.after(() => pipe.close());

  const reply = await new Promise((resolve) => {
    const socket = netConnect(pipe.address);
    let data = '';
    socket.setEncoding('utf8');
    socket.on('connect', () => {
      socket.write(`${JSON.stringify({ v: 1, op: 'school-status', token: 'wrong' })}\n`);
    });
    socket.on('data', (chunk) => {
      data += chunk;
      if (data.includes('\n')) {
        socket.destroy();
        resolve(data);
      }
    });
    socket.on('error', () => resolve(data));
  });

  const parsed = JSON.parse(reply.trim());
  assert.equal(parsed.ok, false);
  assert.equal(JSON.stringify(parsed).includes('99'), false);
});

test('normalizeSchoolStatus drops unknown text and maps ordinary summaries', () => {
  assert.deepEqual(normalizeSchoolStatus({ status: 'signed-out', count: 2, message: 'SECRET' }), {
    status: 'signed-out',
    count: null,
    source: SERVER_SOURCE,
    message: '教务登录已失效，需要本人重新授权。'
  });
  assert.deepEqual(normalizeSchoolStatus({ configured: false }), {
    status: 'not-configured',
    count: null,
    source: SERVER_SOURCE,
    message: '尚未配置教务课表连接。'
  });
  assert.equal(normalizeSchoolStatus({ state: 'connected', count: 4 }).status, 'ok');
  assert.equal(normalizeSchoolStatus({ state: 'pending' }).status, 'pending');
  assert.equal(normalizeSchoolStatus({ state: 'expired' }).status, 'signed-out');
  assert.equal(normalizeSchoolStatus({ status: 'SECRET', count: -1 }).status, 'unavailable');
  assert.equal(normalizeSchoolStatus({ status: 'SECRET', count: -1 }).count, null);
  assert.equal(normalizeSchoolStatus(null).status, 'unavailable');
});
