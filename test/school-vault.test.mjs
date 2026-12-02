import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createSchoolVault, SchoolVaultError } from '../src/school-vault.mjs';

const isWindows = process.platform === 'win32';

function directory(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-ustc-campus-vault-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('non-Windows vault reports unavailable and never stores anything', { skip: isWindows }, async () => {
  const vault = createSchoolVault(join(tmpdir(), 'dsh-ustc-campus-vault-unavailable'));
  assert.equal(vault.available, false);
  assert.equal(await vault.read(), null);
  assert.equal(await vault.exists(), false);
  await assert.rejects(vault.save({ username: 'user', password: 'secret' }),
    error => error instanceof SchoolVaultError && error.code === 'unavailable');
  await assert.rejects(vault.remove(),
    error => error instanceof SchoolVaultError && error.code === 'unavailable');
});

test('Windows Credential Manager round trip is isolated per profile directory', { skip: !isWindows }, async t => {
  const dir = directory(t);
  const vault = createSchoolVault(dir);
  t.after(async () => { try { await vault.remove(); } catch { /* best effort cleanup */ } });
  assert.equal(vault.available, true);

  assert.equal(await vault.remove(), false, 'a fresh synthetic target has nothing to delete');
  assert.equal(await vault.exists(), false);
  assert.equal(await vault.read(), null);

  const first = { username: '测试 user', password: 'p@ss "quote" \\ backslash 密码' };
  assert.equal(await vault.save(first), undefined);
  assert.equal(await vault.exists(), true);
  assert.deepEqual(await vault.read(), first);
  assert.deepEqual(readdirSync(dir), [], 'the profile directory must not contain the secret');

  await vault.save({ username: 'second user', password: 'next password' });
  assert.deepEqual(await vault.read(), { username: 'second user', password: 'next password' });

  const otherDir = directory(t);
  const other = createSchoolVault(otherDir);
  t.after(async () => { try { await other.remove(); } catch { /* best effort cleanup */ } });
  assert.equal(await other.exists(), false, 'another profile directory must not see this credential');
  assert.equal(await other.read(), null);

  const same = createSchoolVault(join(dir, '.'));
  assert.deepEqual(await same.read(), { username: 'second user', password: 'next password' },
    'equivalent absolute paths share one target');

  assert.equal(await vault.remove(), true);
  assert.equal(await vault.remove(), false);
  assert.equal(await vault.exists(), false);
  assert.equal(await vault.read(), null);
});

test('invalid credentials are rejected without reaching the credential manager', { skip: !isWindows }, async t => {
  const dir = directory(t);
  const vault = createSchoolVault(dir);
  t.after(async () => { try { await vault.remove(); } catch { /* best effort cleanup */ } });
  const secret = 'must-not-appear-in-errors';

  for (const value of [undefined, null, 'text', [], {}, { username: 'user' },
    { username: '', password: 'x' }, { username: 'user', password: '' },
    { username: ['user'], password: 'x' }, { username: 'user', password: secret.repeat(50) },
    { username: `${secret}\n`, password: 'x' }]) {
    await assert.rejects(vault.save(value), error => {
      assert(error instanceof SchoolVaultError);
      assert.equal(error.code, 'invalid-input');
      assert.doesNotMatch(error.message, /must-not-appear/);
      return true;
    });
  }
  assert.equal(await vault.exists(), false);
});

test('a vault needs a usable profile directory', () => {
  for (const value of [undefined, null, 42, '', '   ', 'bad\u0000dir']) {
    assert.throws(() => createSchoolVault(value), error => {
      assert(error instanceof SchoolVaultError);
      assert.equal(error.code, 'invalid-directory');
      return true;
    });
  }
});
