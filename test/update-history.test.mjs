import test from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspectTgz } from '../src/updater.mjs';
import { createUpdateHistory } from '../src/update-history.mjs';

const PLUGIN = 'dsh-ustc-campus';
const pkgName = version => `${PLUGIN}-${version}.tgz`;

/** A minimal tar writer so each fixture package has an explicit, deterministic content hash. */
function tar(entries) {
  const octal = (n, size) => n.toString(8).padStart(size - 1, '0') + '\0';
  const out = [];
  for (const item of entries) {
    const header = Buffer.alloc(512);
    const data = Buffer.from(item.data ?? '');
    header.write(item.name ?? '', 0, 100);
    header.write(octal(0o644, 8), 100);
    header.write(octal(0, 8), 108);
    header.write(octal(0, 8), 116);
    header.write(octal(data.length, 12), 124);
    header.write('        ', 148);
    header.write(item.type ?? '0', 156);
    header.write('ustar\0' + '00', 257);
    let sum = 0;
    for (const byte of header) sum += byte;
    header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
    out.push(header, data, Buffer.alloc((512 - data.length % 512) % 512));
  }
  out.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(out));
}
const packageJson = (version, extra = {}) => JSON.stringify({ name: PLUGIN, version, dsh: { bundle: {} }, ...extra });
function makeTgz(version, extra = [], manifestExtra = {}) {
  return tar([
    { name: 'package/package.json', data: packageJson(version, manifestExtra) },
    { name: 'package/src/index.mjs', data: 'export {}' },
    ...extra.map(([name, data]) => ({ name: `package/${name}`, data }))
  ]);
}

function setup(t, options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'campus-history-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const updatesDir = join(root, 'updates');
  const stageDir = join(root, 'stage');
  mkdirSync(updatesDir, { recursive: true });
  mkdirSync(stageDir, { recursive: true });
  let time = 1000;
  const recycled = [];
  const state = { recycleOk: true };
  const history = createUpdateHistory({
    updatesDir,
    inspectTgz,
    now: () => time,
    recycle: async (path, historyRoot) => {
      recycled.push({ path, root: historyRoot });
      if (!state.recycleOk) return false;
      rmSync(path, { recursive: true, force: true });
      return true;
    },
    ...options
  });
  const stage = (version, extra = []) => {
    const file = join(stageDir, `stage-${version}-${Math.random().toString(16).slice(2)}.tgz`);
    writeFileSync(file, makeTgz(version, extra));
    return file;
  };
  return {
    root, updatesDir, stageDir, history, recycled, state, stage,
    historyDir: join(updatesDir, 'history'),
    indexFile: join(updatesDir, 'history', 'index.json'),
    advance: ms => { time += ms; },
    now: () => time
  };
}

const readIndexFile = kit => JSON.parse(readFileSync(kit.indexFile, 'utf8'));
async function upgrade(kit, fromVersion, toVersion, extra = []) {
  const file = kit.stage(toVersion, extra);
  const begin = await kit.history.begin({ from: { version: fromVersion }, to: { version: toVersion, file } });
  assert.equal(begin.ok, true, JSON.stringify(begin));
  kit.advance(10);
  const settled = await kit.history.settle({ version: toVersion, applied: true });
  assert.equal(settled.ok, true, JSON.stringify(settled));
  return { begin, settled, file };
}

test('initialize archives the verified source with content address and no path in the index', async t => {
  const kit = setup(t);
  const source = kit.stage('0.5.0');
  const first = await kit.history.initialize({ version: '0.5.0', source });
  assert.equal(first.ok, true);
  assert.equal(first.historyError, null);
  assert.equal(first.current.version, '0.5.0');
  assert.equal(first.current.installedAt, null, 'initial installation time is unknown');
  assert.deepEqual(first.previous, []);
  assert.deepEqual(first.evicted, []);
  const inspected = await inspectTgz(source, '0.5.0');
  assert.equal(first.current.sha256, inspected.sha256);
  const archive = join(kit.historyDir, inspected.sha256, pkgName('0.5.0'));
  assert.deepEqual(readFileSync(archive), readFileSync(source));
  assert.ok(existsSync(source), 'the installed source file is copied read-only, never removed');
  assert.deepEqual(readdirSync(kit.historyDir).sort(), [inspected.sha256, 'index.json'].sort());
  const index = readIndexFile(kit);
  assert.deepEqual(Object.keys(index).sort(), ['current', 'pending', 'previous']);
  assert.deepEqual(Object.keys(index.current).sort(), ['installedAt', 'sha256', 'version']);
  assert.equal(index.pending, null);
  assert.equal(JSON.stringify(index).includes(kit.root.replace(/\\/g, '\\\\')), false, 'no local path is stored');

  // A second startup observation preserves the recorded installation time.
  kit.advance(5000);
  const second = await kit.history.initialize({ version: '0.5.0', source });
  assert.equal(second.ok, true);
  assert.equal(second.current.installedAt, null);
  assert.deepEqual(second.previous, []);
});

test('a missing or unverifiable source initializes an empty history and never fabricates an entry', async t => {
  for (const make of [
    kit => ({ version: '0.5.0', source: null }),
    kit => ({ version: '0.5.0', source: join(kit.root, 'missing.tgz') }),
    kit => { const file = join(kit.root, 'wrong.tgz'); writeFileSync(file, makeTgz('0.4.0')); return { version: '0.5.0', source: file }; },
    kit => { const file = join(kit.root, 'bad.tgz'); writeFileSync(file, Buffer.from('not gzip')); return { version: '0.5.0', source: file }; }
  ]) {
    const kit = setup(t);
    const result = await kit.history.initialize(make(kit));
    assert.equal(result.ok, true);
    assert.equal(result.historyError, null);
    assert.equal(result.current, null);
    assert.deepEqual(result.previous, []);
    assert.deepEqual(readIndexFile(kit), { current: null, previous: [], pending: null });
    assert.deepEqual(readdirSync(kit.historyDir), ['index.json']);
    assert.equal((await kit.history.list()).error, null);
  }
});

test('successive upgrades keep the current package plus five previous versions newest-first', async t => {
  const kit = setup(t);
  const versions = ['0.5.0', '0.5.1', '0.5.2', '0.6.0-beta.1', '0.6.0-beta.2', '0.6.0-beta.3', '0.6.0'];
  const source = kit.stage(versions[0]);
  await kit.history.initialize({ version: versions[0], source });
  for (let i = 1; i < versions.length; i++) await upgrade(kit, versions[i - 1], versions[i]);
  const listed = await kit.history.list();
  assert.equal(listed.error, null);
  assert.deepEqual(listed.entries.map(entry => entry.version), ['0.6.0-beta.3', '0.6.0-beta.2', '0.6.0-beta.1', '0.5.2', '0.5.1']);
  assert.ok(listed.entries.every(entry => typeof entry.installedAt === 'number' && entry.installedAt > 1000));
  const snapshot = await kit.history.snapshot();
  assert.equal(snapshot.current.version, '0.6.0');
  assert.equal(snapshot.previous.length, 5);
  // The evicted 0.5.0 archive was recycled with the history root as its boundary.
  assert.equal(kit.recycled.length, 1);
  assert.equal(kit.recycled[0].root, kit.historyDir);
  const zeroFiveZero = (await inspectTgz(kit.stage('0.5.0'), '0.5.0')).sha256;
  assert.equal(kit.recycled[0].path, join(kit.historyDir, zeroFiveZero));
  assert.equal(existsSync(join(kit.historyDir, zeroFiveZero)), false);
  for (const version of ['0.6.0', '0.6.0-beta.3', '0.5.1']) {
    const resolved = await kit.history.resolve(version);
    assert.equal(resolved.ok, true, version);
    assert.equal(resolved.entry.version, version);
  }
});

test('rollback promotes the selected history version and puts the replaced stable release first', async t => {
  const kit = setup(t);
  const versions = ['0.5.0', '0.5.1', '0.5.2', '0.6.0-beta.1', '0.6.0-beta.2', '0.6.0-beta.3', '0.6.0'];
  await kit.history.initialize({ version: versions[0], source: kit.stage(versions[0]) });
  for (let i = 1; i < versions.length; i++) await upgrade(kit, versions[i - 1], versions[i]);
  const before = readFileSync(kit.indexFile, 'utf8');
  const parsedBefore = JSON.parse(before);
  const currentBefore = parsedBefore.current;
  kit.advance(1000);
  const started = await kit.history.begin({ from: { version: '0.6.0' }, to: { version: '0.6.0-beta.2' } });
  assert.equal(started.ok, true);
  assert.deepEqual(started.pending.from, currentBefore);
  assert.equal(started.pending.to.version, '0.6.0-beta.2');
  assert.equal(started.pending.to.installedAt, null);
  const settled = await kit.history.settle({ version: '0.6.0-beta.2', applied: true });
  assert.equal(settled.ok, true);
  assert.equal(settled.promoted, true);
  assert.equal(settled.current.version, '0.6.0-beta.2');
  assert.equal(settled.current.installedAt, kit.now());
  const listed = await kit.history.list();
  assert.deepEqual(listed.entries.map(entry => entry.version), ['0.6.0', '0.6.0-beta.3', '0.6.0-beta.1', '0.5.2', '0.5.1']);
  // The replaced stable entry keeps its original installation time.
  assert.equal(listed.entries[0].installedAt, currentBefore.installedAt);
  assert.equal(listed.entries.some(entry => entry.version === '0.6.0-beta.2'), false);
  assert.equal((await kit.history.snapshot()).pending, null);
  assert.equal(await kit.history.resolve('0.6.0-beta.2').then(result => result.ok), true);
  assert.ok((await kit.history.resolve('0.6.0')).ok);
});

test('begin only records a transaction; failure, restoration and abandonment never promote or evict', async t => {
  const kit = setup(t);
  await kit.history.initialize({ version: '0.5.0', source: kit.stage('0.5.0') });
  await upgrade(kit, '0.5.0', '0.5.1');
  const before = readIndexFile(kit);
  const file = kit.stage('0.5.2');
  const begun = await kit.history.begin({ from: { version: '0.5.1' }, to: { version: '0.5.2', file } });
  assert.equal(begun.ok, true);
  assert.equal(begun.pending.to.installedAt, null);
  assert.equal(begun.pending.from.installedAt, before.current.installedAt);
  const afterBegin = readIndexFile(kit);
  assert.deepEqual(afterBegin.current, before.current);
  assert.deepEqual(afterBegin.previous, before.previous);
  assert.notEqual(afterBegin.pending, null);
  assert.equal(JSON.stringify(afterBegin.pending).includes(kit.root.replace(/\\/g, '\\\\')), false);
  assert.equal(kit.recycled.length, 0);

  // Failed replacement clears pending and leaves history untouched.
  const failed = await kit.history.settle({ version: '0.5.2', applied: false });
  assert.equal(failed.ok, true);
  assert.equal(failed.promoted, false);
  assert.deepEqual(failed.evicted, []);
  assert.deepEqual(readIndexFile(kit), before);
  assert.equal(kit.recycled.length, 0);
  // Clearing again is idempotent.
  assert.equal((await kit.history.settle({ version: '0.5.2', applied: false })).ok, true);

  // An abandoned transaction is cleared on startup when the old version still runs.
  await kit.history.begin({ from: { version: '0.5.1' }, to: { version: '0.5.2', file } });
  const restartedOld = await kit.history.initialize({ version: '0.5.1', source: null });
  assert.equal(restartedOld.ok, true);
  assert.deepEqual(readIndexFile(kit), before);
  assert.equal(restartedOld.evicted.length, 0);
  assert.equal(kit.recycled.length, 0);
});

test('settle applied requires the matching pending target and is idempotent after promotion', async t => {
  const kit = setup(t);
  await kit.history.initialize({ version: '0.5.0', source: kit.stage('0.5.0') });
  const noPending = await kit.history.settle({ version: '0.5.1', applied: true });
  assert.equal(noPending.ok, false);
  assert.equal(noPending.promoted, false);
  assert.equal(noPending.historyError, null);
  const file = kit.stage('0.5.1');
  await kit.history.begin({ from: { version: '0.5.0' }, to: { version: '0.5.1', file } });
  const wrong = await kit.history.settle({ version: '9.9.9', applied: true });
  assert.equal(wrong.ok, false);
  assert.equal(wrong.historyError, null);
  assert.notEqual(readIndexFile(kit).pending, null, 'a mismatched settle does not touch the transaction');
  const ok = await kit.history.settle({ version: '0.5.1', applied: true });
  assert.equal(ok.ok, true);
  assert.equal(ok.promoted, true);
  const again = await kit.history.settle({ version: '0.5.1', applied: true });
  assert.equal(again.ok, true);
  assert.equal(again.promoted, false);
  assert.deepEqual(again.evicted, []);
  assert.equal(readIndexFile(kit).current.version, '0.5.1');
  assert.deepEqual(readIndexFile(kit).previous.map(entry => entry.version), ['0.5.0']);
});

test('a late failure only clears the transaction naming its target version and digest', async t => {
  const kit = setup(t);
  await kit.history.initialize({ version: '0.5.0', source: kit.stage('0.5.0') });
  await upgrade(kit, '0.5.0', '0.5.1');
  const fileA = kit.stage('0.5.2');
  const entryA = await kit.history.archive({ file: fileA, version: '0.5.2' });
  await kit.history.begin({ from: { version: '0.5.1' }, to: { version: '0.5.2', file: fileA } });
  const pendingA = readIndexFile(kit).pending;
  // Same target version with different bytes is still a different transaction.
  const fileB = kit.stage('0.5.2', [['src/other.mjs', 'export const other = true']]);
  const entryB = await kit.history.archive({ file: fileB, version: '0.5.2' });
  assert.notEqual(entryA.sha256, entryB.sha256);
  const settleB = await kit.history.settle({ version: '0.5.2', applied: false, sha256: entryB.sha256 });
  assert.equal(settleB.ok, true);
  assert.equal(readIndexFile(kit).pending.to.sha256, entryA.sha256, 'a mismatched digest never clears pending');
  const earlyByOtherVersion = await kit.history.settle({ version: '0.5.1', applied: false });
  assert.equal(earlyByOtherVersion.ok, true);
  assert.notEqual(readIndexFile(kit).pending, null, 'a late failure for the old version never clears the new pending');
  const cleared = await kit.history.settle({ version: '0.5.2', applied: false, sha256: entryA.sha256 });
  assert.equal(cleared.ok, true);
  assert.equal(readIndexFile(kit).pending, null);
  assert.deepEqual(readIndexFile(kit).current, pendingA.from);
});

test('begin is idempotent for the same pair and refuses to overwrite a different transaction', async t => {
  const kit = setup(t);
  await kit.history.initialize({ version: '0.5.0', source: kit.stage('0.5.0') });
  const next = kit.stage('0.5.1');
  const first = await kit.history.begin({ from: { version: '0.5.0' }, to: { version: '0.5.1', file: next } });
  const again = await kit.history.begin({ from: { version: '0.5.0' }, to: { version: '0.5.1', file: next } });
  assert.equal(first.ok, true);
  assert.equal(again.ok, true);
  assert.deepEqual(again.pending, first.pending);
  const other = kit.stage('0.5.2');
  const conflict = await kit.history.begin({ from: { version: '0.5.0' }, to: { version: '0.5.2', file: other } });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.historyError, null);
  const index = readIndexFile(kit);
  assert.equal(index.pending.to.version, '0.5.1');
  assert.equal(index.current.version, '0.5.0');
  assert.deepEqual(index.previous, []);
});

test('begin without an archived current transaction still promotes a verified target', async t => {
  const kit = setup(t);
  await kit.history.initialize({ version: '0.5.0', source: null });
  const file = kit.stage('0.5.1');
  const begun = await kit.history.begin({ from: { version: '0.5.0' }, to: { version: '0.5.1', file } });
  assert.equal(begun.ok, true);
  assert.equal(begun.pending.from, null);
  assert.equal(begun.pending.to.version, '0.5.1');
  const settled = await kit.history.settle({ version: '0.5.1', applied: true });
  assert.equal(settled.ok, true);
  assert.equal(settled.promoted, true);
  assert.equal(settled.current.version, '0.5.1');
  assert.deepEqual(settled.evicted, []);
  assert.deepEqual(readIndexFile(kit).previous, []);
});

test('an archive target not in history is refused and rollback never accepts an external path', async t => {
  const kit = setup(t);
  await kit.history.initialize({ version: '0.5.0', source: kit.stage('0.5.0') });
  const rollback = await kit.history.begin({ from: { version: '0.5.0' }, to: { version: '0.4.0' } });
  assert.equal(rollback.ok, false);
  assert.equal(rollback.historyError, null);
  assert.equal(readIndexFile(kit).pending, null);
  const wrong = kit.stage('0.5.1');
  const wrongVersion = await kit.history.begin({ from: { version: '0.5.0' }, to: { version: '0.5.2', file: wrong } });
  assert.equal(wrongVersion.ok, false);
  assert.equal(readIndexFile(kit).pending, null);
});

test('a same-version reinstall replaces the digest, removes duplicate versions and recycles the old archive', async t => {
  const kit = setup(t);
  const firstFile = kit.stage('0.5.0');
  const first = await kit.history.initialize({ version: '0.5.0', source: firstFile });
  const secondFile = kit.stage('0.5.0', [['src/extra.mjs', 'export const rebuilt = true']]);
  kit.advance(200);
  const second = await kit.history.initialize({ version: '0.5.0', source: secondFile });
  assert.equal(second.ok, true);
  assert.notEqual(second.current.sha256, first.current.sha256);
  assert.equal(second.current.version, '0.5.0');
  assert.equal(second.current.installedAt, kit.now());
  assert.deepEqual(second.previous, []);
  assert.equal(second.evicted.length, 1);
  assert.equal(second.evicted[0].sha256, first.current.sha256);
  assert.equal(existsSync(join(kit.historyDir, first.current.sha256)), false);
  assert.equal((await kit.history.resolve('0.5.0')).entry.sha256, second.current.sha256);
});

test('an external verified file install switches current only when package version agrees', async t => {
  const kit = setup(t);
  await kit.history.initialize({ version: '0.5.0', source: kit.stage('0.5.0') });
  const next = kit.stage('0.5.1');
  kit.advance(50);
  const switched = await kit.history.initialize({ version: '0.5.1', source: next });
  assert.equal(switched.ok, true);
  assert.equal(switched.current.version, '0.5.1');
  assert.equal(switched.current.installedAt, kit.now());
  assert.deepEqual(switched.previous.map(entry => entry.version), ['0.5.0']);
  assert.equal(switched.evicted.length, 0);
  const snapshot = await kit.history.snapshot();
  assert.equal(snapshot.current.version, '0.5.1');

  // An unverifiable source for another running version leaves history untouched.
  const untouched = await kit.history.initialize({ version: '0.5.2', source: kit.stage('0.5.1') });
  assert.equal(untouched.ok, true);
  assert.equal(untouched.current.version, '0.5.1');
  assert.deepEqual(untouched.previous.map(entry => entry.version), ['0.5.0']);
  assert.equal(readIndexFile(kit).current.version, '0.5.1');

  // A source with a different package version is not accepted for the running version.
  const mismatch = await kit.history.initialize({ version: '0.5.2', source: kit.stage('0.5.3') });
  assert.equal(mismatch.ok, true);
  assert.equal(readIndexFile(kit).current.version, '0.5.1');
});

test('startup settles a pending replacement once the target runs and ignores late old callbacks', async t => {
  const kit = setup(t);
  await kit.history.initialize({ version: '0.5.0', source: kit.stage('0.5.0') });
  const file = kit.stage('0.5.1');
  kit.advance(10);
  await kit.history.begin({ from: { version: '0.5.0' }, to: { version: '0.5.1', file } });
  const second = createUpdateHistory({
    updatesDir: kit.updatesDir, inspectTgz, now: kit.now,
    recycle: async (path) => { kit.recycled.push({ path, root: kit.historyDir }); rmSync(path, { recursive: true, force: true }); return true; }
  });
  kit.advance(100);
  const promoted = await second.initialize({ version: '0.5.1', source: null });
  assert.equal(promoted.ok, true);
  assert.equal(promoted.current.version, '0.5.1');
  assert.equal(promoted.current.installedAt, kit.now());
  assert.deepEqual(promoted.previous.map(entry => entry.version), ['0.5.0']);
  assert.equal(readIndexFile(kit).pending, null);

  // The old updater instance settles late after the HMR handoff: no overwrite, no second promotion.
  kit.advance(500);
  const late = await kit.history.settle({ version: '0.5.1', applied: true });
  assert.equal(late.ok, true);
  assert.equal(late.promoted, false);
  const lateFailure = await kit.history.settle({ version: '0.5.1', applied: false });
  assert.equal(lateFailure.ok, true);
  assert.equal(readIndexFile(kit).current.version, '0.5.1');
  assert.equal(readIndexFile(kit).current.installedAt, kit.now() - 500);
  assert.deepEqual(readIndexFile(kit).previous.map(entry => entry.version), ['0.5.0']);
  assert.equal((await second.list()).entries.length, 1);
});

test('polling settles a running target without cancelling an in-flight replacement', async t => {
  const kit = setup(t);
  await kit.history.initialize({ version: '0.5.0', source: kit.stage('0.5.0') });
  const file = kit.stage('0.5.1');
  await kit.history.begin({ from: { version: '0.5.0' }, to: { version: '0.5.1', file } });
  const promoted = await kit.history.refresh({ version: '0.5.1' });
  assert.equal(promoted.ok, true);
  assert.equal(promoted.current.version, '0.5.1');
  assert.deepEqual((await kit.history.list()).entries.map(entry => entry.version), ['0.5.0']);

  const file2 = kit.stage('0.5.2');
  await kit.history.begin({ from: { version: '0.5.1' }, to: { version: '0.5.2', file: file2 } });
  const running = await kit.history.refresh({ version: '0.5.1' });
  assert.equal(running.current.version, '0.5.1');
  assert.equal(readIndexFile(kit).pending.to.version, '0.5.2');
  assert.equal((await kit.history.settle({ version: '0.5.2', applied: true, sha256: 'f'.repeat(64) })).ok, false);
  assert.equal(readIndexFile(kit).pending.to.version, '0.5.2');
});

test('first-run migration includes a verified backup only with an effective last-update record', async t => {
  const oldVersion = '0.6.0-beta.2';
  const newVersion = '0.6.0-beta.3';
  const oldTgz = makeTgz(oldVersion);
  const lastUpdate = { state: 'updated_hot', fromVersion: oldVersion, toVersion: newVersion, updatedAt: 999 };

  // A bare root-cache file with no binding or backup is not trusted.
  {
    const kit = setup(t);
    writeFileSync(join(kit.updatesDir, pkgName(oldVersion)), oldTgz);
    const result = await kit.history.initialize({ version: newVersion, source: kit.stage(newVersion), lastUpdate });
    assert.equal(result.ok, true);
    assert.equal(result.current.version, newVersion);
    assert.deepEqual(result.previous, []);
    assert.deepEqual(readdirSync(kit.historyDir).filter(name => name !== 'index.json').length, 1);
  }
  // A caller-supplied backup path is verified and recorded with an unknown installation time.
  {
    const kit = setup(t);
    const backup = join(kit.updatesDir, oldVersion, pkgName(oldVersion));
    mkdirSync(join(kit.updatesDir, oldVersion), { recursive: true });
    writeFileSync(backup, oldTgz);
    writeFileSync(join(kit.updatesDir, pkgName(oldVersion)), oldTgz);
    const result = await kit.history.initialize({ version: newVersion, source: kit.stage(newVersion), lastUpdate, migration: backup });
    assert.equal(result.ok, true);
    assert.equal(result.current.version, newVersion);
    assert.equal(result.previous.length, 1);
    assert.equal(result.previous[0].version, oldVersion);
    assert.equal(result.previous[0].installedAt, null);
    assert.equal(result.previous[0].sha256, (await inspectTgz(backup, oldVersion)).sha256);
    // Running initialization again does not re-migrate or duplicate.
    const again = await kit.history.initialize({ version: newVersion, source: null, lastUpdate, migration: backup });
    assert.equal(again.ok, true);
    assert.equal(again.previous.length, 1);
    assert.equal(readIndexFile(kit).previous.length, 1);
  }
  // Conventional path form and bool form.
  {
    const kit = setup(t);
    const backup = join(kit.updatesDir, oldVersion, pkgName(oldVersion));
    mkdirSync(join(kit.updatesDir, oldVersion), { recursive: true });
    writeFileSync(backup, oldTgz);
    const result = await kit.history.initialize({ version: newVersion, source: kit.stage(newVersion), lastUpdate, migration: true });
    assert.equal(result.previous[0].version, oldVersion);
  }
  // Ineffective updates and wrong running versions do not migrate.
  for (const [record, version] of [
    [{ ...lastUpdate, state: 'failed' }, newVersion],
    [{ ...lastUpdate, state: 'fallback_manual' }, newVersion],
    [{ ...lastUpdate, toVersion: '0.6.0-beta.4' }, newVersion],
    [{ ...lastUpdate, fromVersion: newVersion }, newVersion],
    [lastUpdate, '0.6.0']
  ]) {
    const kit = setup(t);
    const backup = join(kit.updatesDir, oldVersion, pkgName(oldVersion));
    mkdirSync(join(kit.updatesDir, oldVersion), { recursive: true });
    writeFileSync(backup, oldTgz);
    const result = await kit.history.initialize({ version, source: kit.stage(version), lastUpdate: record, migration: backup });
    assert.equal(result.ok, true);
    assert.deepEqual(result.previous.filter(entry => entry.version === oldVersion), []);
  }
  // A tampered backup is rejected without fabricating history.
  {
    const kit = setup(t);
    const backup = join(kit.updatesDir, oldVersion, pkgName(oldVersion));
    mkdirSync(join(kit.updatesDir, oldVersion), { recursive: true });
    writeFileSync(backup, makeTgz('0.6.0-beta.1'));
    const result = await kit.history.initialize({ version: newVersion, source: kit.stage(newVersion), lastUpdate, migration: { version: oldVersion, file: backup } });
    assert.equal(result.ok, true);
    assert.deepEqual(result.previous, []);
  }
});

test('a corrupt or unsafe index disables history writes and rollback while keeping every file', async t => {
  const kit = setup(t);
  const source = kit.stage('0.5.0');
  const first = await kit.history.initialize({ version: '0.5.0', source });
  const archive = join(kit.historyDir, first.current.sha256, pkgName('0.5.0'));
  const forbidden = [
    '{not json',
    JSON.stringify({ current: { ...first.current, path: archive }, previous: [], pending: null }),
    JSON.stringify({ current: first.current, previous: [first.current], pending: null }),
    JSON.stringify({ current: first.current, previous: Array.from({ length: 6 }, (_, i) => ({ version: `0.4.${i}`, sha256: 'a'.repeat(64), installedAt: null })), pending: null }),
    JSON.stringify({ current: first.current, previous: [], pending: { from: null, to: null } }),
    JSON.stringify({ current: first.current, previous: [] })
  ];
  for (const content of forbidden) {
    writeFileSync(kit.indexFile, content);
    const initialized = await kit.history.initialize({ version: '0.5.1', source: kit.stage('0.5.1') });
    assert.equal(initialized.ok, false);
    assert.ok(initialized.historyError);
    assert.equal(initialized.error, initialized.historyError);
    const listed = await kit.history.list();
    assert.deepEqual(listed.entries, []);
    assert.ok(listed.error);
    assert.equal(kit.history.historyError(), listed.error);
    const resolved = await kit.history.resolve('0.5.0');
    assert.equal(resolved.ok, false);
    assert.ok(resolved.error);
    const begun = await kit.history.begin({ from: { version: '0.5.0' }, to: { version: '0.5.1', file: kit.stage('0.5.1') } });
    assert.equal(begun.ok, false);
    assert.ok(begun.historyError);
    const settled = await kit.history.settle({ version: '0.5.1', applied: true });
    assert.equal(settled.ok, false);
    assert.ok(settled.historyError);
    const pruned = await kit.history.prune({ keep: [] });
    assert.equal(pruned.ok, false);
    assert.deepEqual(pruned.removed, []);
    assert.deepEqual(readFileSync(kit.indexFile, 'utf8'), content, 'the corrupt index file is kept unchanged');
    assert.ok(existsSync(archive), 'archived packages are never removed while the index is disabled');
    assert.deepEqual(kit.recycled, []);
  }
});

test('resolve verifies managed paths, regular files, digest limits and package contents', async t => {
  const kit = setup(t);
  const source = kit.stage('0.5.0');
  const init = await kit.history.initialize({ version: '0.5.0', source });
  const archive = join(kit.historyDir, init.current.sha256, pkgName('0.5.0'));
  const resolved = await kit.history.resolve('0.5.0');
  assert.equal(resolved.ok, true);
  assert.equal(resolved.path, archive);
  assert.deepEqual(resolved.entry, init.current);

  for (const bad of ['', '0.5', '../0.5.0', '0.5.0/../x', 'latest', '1.2.3-beta.1-beta']) {
    const result = await kit.history.resolve(bad);
    assert.equal(result.ok, false, bad);
  }
  const unknown = await kit.history.resolve('0.5.1');
  assert.equal(unknown.ok, false);
  assert.ok(unknown.error);

  // Missing archive and tampered content both fail verification.
  const original = readFileSync(archive);
  writeFileSync(archive, makeTgz('0.5.0', [['src/tampered.mjs', 'bad']]));
  assert.equal((await kit.history.resolve('0.5.0')).ok, false);
  rmSync(archive);
  assert.equal((await kit.history.resolve('0.5.0')).ok, false);
  writeFileSync(archive, original);
  assert.equal((await kit.history.resolve('0.5.0')).ok, true);

  // An archive above the size ceiling is refused before hashing.
  truncateSync(archive, 20 * 1024 * 1024 + 1);
  assert.equal((await kit.history.resolve('0.5.0')).ok, false);
  writeFileSync(archive, original);
  assert.equal((await kit.history.resolve('0.5.0')).ok, true);

  // Directory traversal and non-file entries are rejected as well.
  const elsewhere = join(kit.root, 'elsewhere');
  mkdirSync(elsewhere);
  writeFileSync(join(elsewhere, pkgName('0.5.0')), original);
  try {
    const link = join(kit.historyDir, init.current.sha256, pkgName('0.5.0'));
    rmSync(link);
    symlinkSync(join(elsewhere, pkgName('0.5.0')), link);
    assert.equal((await kit.history.resolve('0.5.0')).ok, false, 'a symlinked archive is refused');
  } catch (error) {
    if (error?.code !== 'EPERM' && error?.code !== 'EACCES' && error?.code !== 'ENOSYS') throw error;
  }
});

test('archive validates inputs, dedupes identical content and leaves no temporary file', async t => {
  const kit = setup(t);
  const source = kit.stage('0.5.0');
  const entry = await kit.history.archive({ file: source, version: '0.5.0' });
  assert.equal(entry.version, '0.5.0');
  const archive = join(kit.historyDir, entry.sha256, pkgName('0.5.0'));
  assert.ok(existsSync(archive));
  assert.equal(readdirSync(join(kit.historyDir, entry.sha256)).length, 1);
  const again = await kit.history.archive({ file: source, version: '0.5.0' });
  assert.equal(again.sha256, entry.sha256);
  assert.equal(readdirSync(join(kit.historyDir, entry.sha256)).length, 1);
  await assert.rejects(kit.history.archive({ file: source, version: '0.5.1' }), /版本/);
  await assert.rejects(kit.history.archive({ file: source, version: '0.5.0', sha256: 'f'.repeat(64) }), /摘要/);
  await assert.rejects(kit.history.archive({ file: join(kit.root, 'missing.tgz'), version: '0.5.0' }));
  assert.ok(existsSync(source), 'source is never deleted');
  const historyEntries = readdirSync(kit.historyDir).sort();
  assert.deepEqual(historyEntries, [entry.sha256].sort());

  // A tampered managed archive is repaired from verified bytes on the next archive.
  writeFileSync(archive, makeTgz('0.5.0', [['src/tampered.mjs', 'bad']]));
  const repaired = await kit.history.archive({ file: source, version: '0.5.0' });
  assert.equal(repaired.sha256, entry.sha256);
  assert.deepEqual(readFileSync(archive), readFileSync(source));

  // A caller-resolved file:<absolute> source works as an initialize source too.
  const kit2 = setup(t);
  const file = kit2.stage('0.5.0');
  const initialized = await kit2.history.initialize({ version: '0.5.0', source: `file:${file}` });
  assert.equal(initialized.ok, true);
  assert.equal(initialized.current.version, '0.5.0');
});

test('begin accepts a package archived first as a managed entry', async t => {
  const kit = setup(t);
  await kit.history.initialize({ version: '0.5.0', source: kit.stage('0.5.0') });
  const file = kit.stage('0.5.1');
  const entry = await kit.history.archive({ file, version: '0.5.1' });
  const snapshot = await kit.history.snapshot();
  const begun = await kit.history.begin({ from: snapshot.current, to: entry });
  assert.equal(begun.ok, true);
  assert.deepEqual(begun.pending.from, snapshot.current);
  assert.equal(begun.pending.to.sha256, entry.sha256);
  assert.equal(begun.pending.to.installedAt, null);
  const settled = await kit.history.settle({ version: '0.5.1', applied: true });
  assert.equal(settled.promoted, true);
  assert.equal(settled.current.sha256, entry.sha256);
  assert.deepEqual(settled.previous.map(item => item.version), ['0.5.0']);
});

test('rotation recycles evicted archives and failure keeps files until a later prune', async t => {
  const kit = setup(t);
  const versions = ['0.5.0', '0.5.1', '0.5.2', '0.6.0-beta.1', '0.6.0-beta.2', '0.6.0-beta.3', '0.6.0'];
  await kit.history.initialize({ version: versions[0], source: kit.stage(versions[0]) });
  for (let i = 1; i < versions.length; i++) {
    if (i === versions.length - 1) {
      // Make the only eviction fail: the index still promotes and the old archive stays.
      kit.state.recycleOk = false;
    }
    const result = await upgrade(kit, versions[i - 1], versions[i]);
    if (i === versions.length - 1) {
      assert.equal(result.settled.evicted.length, 1);
      assert.equal(result.settled.evicted[0].version, '0.5.0');
      assert.ok(result.settled.cleanupError);
      const evicted = result.settled.evicted[0];
      const dir = join(kit.historyDir, evicted.sha256);
      assert.ok(existsSync(dir), 'failed recycle keeps the old archive directory');
      assert.equal((await kit.history.snapshot()).error, null);
      assert.deepEqual((await kit.history.list()).entries.map(entry => entry.version), ['0.6.0-beta.3', '0.6.0-beta.2', '0.6.0-beta.1', '0.5.2', '0.5.1']);
      kit.state.recycleOk = true;
      const kept = await kit.history.prune({ evicted: result.settled.evicted, keep: ['0.5.0'] });
      assert.equal(kept.ok, true);
      assert.ok(kept.retained.includes(evicted.sha256), 'a kept version archive survives cleanup');
      assert.ok(existsSync(dir));
      const pruned = await kit.history.prune({ evicted: result.settled.evicted, keep: [] });
      assert.equal(pruned.ok, true);
      assert.equal(pruned.cleanupError, null);
      assert.ok(pruned.removed.includes(evicted.sha256));
      assert.equal(existsSync(dir), false);
    }
  }
  assert.equal(kit.recycled.filter(item => item.root === kit.historyDir).length >= 2, true);
});

test('prune only recycles explicitly evicted managed buckets and protects kept versions or paths', async t => {
  const kit = setup(t);
  const source = kit.stage('0.5.0');
  const entry = await kit.history.archive({ file: source, version: '0.5.0' });
  // Unlisted buckets are never touched, even when unreferenced.
  const untouched = await kit.history.prune({ evicted: [], keep: [] });
  assert.deepEqual(untouched.removed, []);
  assert.ok(existsSync(join(kit.historyDir, entry.sha256)));
  // A kept version, package filename or absolute path survives an explicit eviction request.
  for (const keepValue of ['0.5.0', pkgName('0.5.0'), join(kit.root, 'elsewhere', pkgName('0.5.0'))]) {
    const kept = await kit.history.prune({ evicted: [entry], keep: [keepValue] });
    assert.equal(kept.ok, true);
    assert.ok(kept.retained.includes(entry.sha256), String(keepValue));
    assert.ok(existsSync(join(kit.historyDir, entry.sha256)));
  }
  const removed = await kit.history.prune({ evicted: [entry], keep: [] });
  assert.ok(removed.removed.includes(entry.sha256));
  assert.equal(existsSync(join(kit.historyDir, entry.sha256)), false);

  // Foreign content inside an evicted hash directory is not ours to recycle.
  const foreignDir = join(kit.historyDir, 'b'.repeat(64));
  mkdirSync(foreignDir);
  writeFileSync(join(foreignDir, 'notes.txt'), 'keep');
  const foreign = await kit.history.prune({ evicted: ['b'.repeat(64)], keep: [] });
  assert.ok(foreign.retained.includes('b'.repeat(64)));
  assert.ok(existsSync(join(foreignDir, 'notes.txt')));

  // A temporary file in flight keeps its directory.
  const tempDir = join(kit.historyDir, 'c'.repeat(64));
  mkdirSync(tempDir);
  writeFileSync(join(tempDir, `.${PLUGIN}-0.5.0.x.tmp`), 'partial');
  const inFlight = await kit.history.prune({ evicted: ['c'.repeat(64)], keep: [] });
  assert.ok(inFlight.retained.includes('c'.repeat(64)));
  assert.ok(existsSync(tempDir));
});

test('protectedVersions lists current, previous and pending entries', async t => {
  const kit = setup(t);
  assert.deepEqual(kit.history.protectedVersions(), []);
  await kit.history.initialize({ version: '0.5.0', source: kit.stage('0.5.0') });
  await upgrade(kit, '0.5.0', '0.5.1');
  assert.deepEqual(kit.history.protectedVersions().sort(), ['0.5.0', '0.5.1'].sort());
  const file = kit.stage('0.5.2');
  await kit.history.begin({ from: { version: '0.5.1' }, to: { version: '0.5.2', file } });
  assert.deepEqual(kit.history.protectedVersions().sort(), ['0.5.0', '0.5.1', '0.5.2'].sort());
});
