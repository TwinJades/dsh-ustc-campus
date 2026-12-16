import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Script } from 'node:vm';
import { inspectTgz, PLUGIN_NAME } from '../src/updater.mjs';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const REQUIRED_FILES = [
  'package/package.json',
  'package/cordis.patch.yml',
  'package/README.md',
  'package/LICENSE',
  'package/lib/client.js',
  'package/src/host.mjs',
  'package/src/school-browser.mjs',
  'package/src/school-browser-candidates.mjs',
  'package/src/automatic-feedback.mjs'
];
const ALLOWED_ENTRIES = [
  /^package$/,
  /^package\/package\.json$/,
  /^package\/cordis\.patch\.yml$/,
  /^package\/README\.md$/,
  /^package\/LICENSE$/,
  /^package\/src$/,
  /^package\/src\/[A-Za-z0-9_][A-Za-z0-9._-]*\.mjs$/,
  /^package\/lib$/,
  /^package\/lib\/client\.js$/,
  /^package\/docs$/,
  /^package\/docs\/third_party$/,
  /^package\/docs\/third_party\/[A-Za-z0-9_][A-Za-z0-9._-]*$/
];
const FORBIDDEN_ENTRY = /(?:^|\/)(?:node_modules|test|tests|temp|delivery|\.git|\.github)(?:\/|$)|\.(?:tgz|tar|gz|zip|sha1|sha256|sha512|md5|sig|asc|exe|dll|so|dylib|node|dmg|pkg|msi|crx|xpi)$/i;

function fail(message) {
  throw new Error(message);
}

function runTar(args) {
  try {
    const tar = process.platform === 'win32' ? join(process.env.SystemRoot, 'System32', 'tar.exe') : 'tar';
    return execFileSync(tar, args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (error) {
    const detail = String(error?.stderr ?? error?.message ?? error).trim();
    fail(`无法读取安装包归档：${detail}`);
  }
}

function safeArchivePath(line) {
  const normalized = line.endsWith('/') ? line.slice(0, -1) : line;
  if (!normalized || normalized.includes('\\') || normalized.includes('\0')) fail(`安装包路径不安全：${line}`);
  if (normalized !== 'package' && !normalized.startsWith('package/')) fail(`安装包条目不在 package/ 下：${line}`);
  if (normalized.split('/').some(part => !part || part === '.' || part === '..')) fail(`安装包路径不安全：${line}`);
  return normalized;
}

function validateEntries(lines) {
  if (!lines.length) fail('安装包条目为空');
  const entries = new Set();
  for (const line of lines) {
    const path = safeArchivePath(line);
    if (FORBIDDEN_ENTRY.test(path)) fail(`安装包包含禁止的文件或目录：${path}`);
    if (!ALLOWED_ENTRIES.some(pattern => pattern.test(path))) fail(`安装包包含不允许的路径：${path}`);
    if (entries.has(path)) fail(`安装包含重复条目：${path}`);
    entries.add(path);
  }
  return entries;
}

function walkFiles(dir, prefix = '') {
  const files = [];
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    const rel = prefix ? `${prefix}/${name}` : name;
    const stat = lstatSync(full);
    if (stat.isSymbolicLink()) fail(`安装包包含符号链接：${rel}`);
    if (stat.isDirectory()) files.push(...walkFiles(full, rel));
    else if (stat.isFile()) files.push(rel);
    else fail(`安装包包含非常规文件：${rel}`);
  }
  return files;
}

function sameFiles(label, actual, expected) {
  const missing = expected.filter(name => !actual.includes(name));
  const extra = actual.filter(name => !expected.includes(name));
  if (missing.length || extra.length) {
    fail(`安装包${label}与当前工作树不一致${missing.length ? `，缺少 ${missing.join(', ')}` : ''}${extra.length ? `，多出 ${extra.join(', ')}` : ''}`);
  }
}

function sameBytes(label, actualPath, expectedPath) {
  if (!readFileSync(actualPath).equals(readFileSync(expectedPath))) fail(`安装包中的 ${label} 与当前工作树不一致`);
}

function collectExportTargets(value, out = new Set()) {
  if (typeof value === 'string') {
    if (value.startsWith('./')) out.add(value);
  } else if (value && typeof value === 'object') {
    for (const child of Object.values(value)) collectExportTargets(child, out);
  }
  return out;
}

function requireRegularFile(path, label) {
  if (!existsSync(path)) fail(`安装包缺少 ${label}`);
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink()) fail(`安装包中的 ${label} 不是普通文件`);
  if (stat.size === 0) fail(`安装包中的 ${label} 为空`);
}

async function smoke(archive) {
  const manifestPath = join(ROOT, 'package.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const inspected = await inspectTgz(archive, manifest.version);
  assert.equal(inspected.name, manifest.name);
  assert.equal(inspected.version, manifest.version);

  const listing = runTar(['-tzf', archive]).split(/\r?\n/).filter(line => line.length > 0);
  const entries = validateEntries(listing);

  const rootSrc = readdirSync(join(ROOT, 'src'), { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.mjs'))
    .map(entry => entry.name)
    .sort();
  const rootDocs = walkFiles(join(ROOT, 'docs', 'third_party')).map(name => `docs/third_party/${name}`).sort();
  if (!rootDocs.length) fail('当前工作树缺少第三方许可证文件');

  const required = new Set(REQUIRED_FILES);
  for (const name of rootSrc) required.add(`package/src/${name}`);
  for (const name of rootDocs) required.add(`package/${name}`);
  for (const target of collectExportTargets(manifest.exports)) {
    if (!target.startsWith('./') || target.includes('\\') || target.split('/').includes('..')) {
      fail(`package.json 导出路径不安全：${target}`);
    }
    required.add(`package/${target.slice(2)}`);
  }
  const patchPath = manifest.dsh?.bundle?.patch;
  if (typeof patchPath !== 'string' || !patchPath.startsWith('./')) fail('package.json 缺少 DSH bundle patch');
  required.add(`package/${patchPath.slice(2)}`);

  const tempBase = join(ROOT, 'temp');
  mkdirSync(tempBase, { recursive: true });
  const work = mkdtempSync(join(tempBase, 'package-smoke-'));
  try {
    const destination = join(work, 'extracted');
    mkdirSync(destination);
    runTar(['-xzf', archive, '-C', destination]);
    const top = readdirSync(destination);
    if (top.length !== 1 || top[0] !== 'package') fail('安装包解压后的顶层内容不是唯一的 package/');
    const packageDir = join(destination, 'package');

    const files = walkFiles(packageDir);
    for (const name of files) {
      if (FORBIDDEN_ENTRY.test(`package/${name}`) || !ALLOWED_ENTRIES.some(pattern => pattern.test(`package/${name}`))) {
        fail(`安装包包含不允许的路径：package/${name}`);
      }
      if (!entries.has(`package/${name}`)) fail(`安装包解压出未列出的路径：package/${name}`);
    }
    for (const name of required) requireRegularFile(join(destination, name), name);

    const packagedManifest = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8'));
    assert.equal(packagedManifest.name, PLUGIN_NAME);
    assert.equal(packagedManifest.version, manifest.version);
    assert.equal(packagedManifest.dsh?.bundle?.patch, patchPath);
    for (const target of collectExportTargets(packagedManifest.exports)) {
      const resolved = resolve(packageDir, target);
      if (!resolved.startsWith(packageDir + sep)) fail(`package.json 导出路径越界：${target}`);
      requireRegularFile(resolved, `package.json 导出的 ${target}`);
    }

    const packagedSrc = files.filter(name => /^src\/[^/]+\.mjs$/.test(name)).map(name => name.slice('src/'.length)).sort();
    sameFiles('源码文件', packagedSrc, rootSrc);
    for (const name of rootSrc) sameBytes(`src/${name}`, join(packageDir, 'src', name), join(ROOT, 'src', name));
    const packagedDocs = files.filter(name => name.startsWith('docs/third_party/')).sort();
    sameFiles('第三方许可证文件', packagedDocs, rootDocs);
    for (const name of rootDocs) sameBytes(name, join(packageDir, name), join(ROOT, name));
    sameBytes('cordis.patch.yml', join(packageDir, 'cordis.patch.yml'), join(ROOT, 'cordis.patch.yml'));

    const patchText = readFileSync(join(packageDir, 'cordis.patch.yml'), 'utf8');
    const pluginNames = [...patchText.matchAll(/^\s*name:\s*['"]?([^'"\s]+)['"]?\s*$/gm)].map(match => match[1]);
    if (!pluginNames.length) fail('cordis.patch.yml 未声明插件入口');
    const exportKeys = new Set(Object.keys(packagedManifest.exports ?? {}));
    for (const name of pluginNames) {
      if (name !== packagedManifest.name && !name.startsWith(`${packagedManifest.name}/`)) {
        fail(`cordis.patch.yml 声明了其他插件：${name}`);
      }
      const target = name === packagedManifest.name ? '.' : `./${name.slice(packagedManifest.name.length + 1)}`;
      if (!exportKeys.has(target)) fail(`cordis.patch.yml 入口没有对应导出：${name}`);
    }

    assert.equal(packagedManifest.exports['./client'], './lib/client.js');
    sameBytes('lib/client.js', join(packageDir, 'lib/client.js'), join(ROOT, 'lib/client.js'));
    const client = readFileSync(join(packageDir, 'lib', 'client.js'), 'utf8');
    if (!client.startsWith("window.__ModuleLoader__.load({id:'dsh-ustc-campus',factory:require=>{")) {
      fail('lib/client.js 不是预期的校园插件客户端构建');
    }
    new Script(client, { filename: 'package/lib/client.js' });

    const { apply } = await import(pathToFileURL(join(packageDir, 'src', 'host.mjs')).href);
    if (typeof apply !== 'function') fail('打包后的 host.mjs 未导出 apply');

    execFileSync(process.execPath, [join(ROOT, 'test/fixtures/dsh-runtime/check.mjs'),
      join(packageDir, 'src/tools.mjs')], { stdio: 'inherit' });
    for (const managed of [false, true]) {
      const profileDir = join(work, managed ? 'managed' : 'profile');
      mkdirSync(profileDir);
      const services = {};
      const closers = [];
      let route;
      const ctx = {
        profileContext: { dir: profileDir },
        provide(name, value) { services[name] = value; },
        effect(callback) {
          const cleanup = callback();
          if (typeof cleanup === 'function') closers.push(cleanup);
        },
        inject(_name, callback) {
          callback({ connection: { fetch: { register(handler) { route = handler; } } } });
        }
      };
      let info;
      try {
        apply(ctx, { ...(managed ? { selfUpdate: false } : {}), feedbackRun: async () => ({code:'ENOENT'}) });
        if (!route || typeof route.fetch !== 'function') fail('打包后的 Host 未注册校园 API');
        if (!services.ustcCampus) fail('打包后的 Host 未提供校园服务');
        const post = (op, data = {}) => route.fetch(new Request('http://localhost/api/ustc-campus', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ op, data })
        }));
        const response = await post('plugin-info');
        assert.equal(response.status, 200);
        assert.equal(response.headers.get('cache-control'), 'no-store');
        const body = await response.json();
        info = body.value;
        assert.equal(info?.name, PLUGIN_NAME);
        assert.equal(info?.version, manifest.version);
        if (managed) {
          assert.equal(info.selfUpdate, false);
          for (const op of ['plugin-set-beta', 'plugin-check-update', 'plugin-apply-update', 'plugin-rollback']) {
            const denied = await post(op, { selfUpdate: true });
            assert.equal(denied.status, 400);
            assert.match(await denied.text(), /未知的校园操作/);
          }
        } else {
          assert.deepEqual(info.history, []);
          assert.equal((await post('plugin-set-beta', { enabled: false })).status, 200);
        }
      } finally {
        for (const cleanup of closers.reverse()) await cleanup();
      }
    }
    console.log(`package smoke passed: ${manifest.name}@${manifest.version} (${inspected.sha256.slice(0, 12)})`);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length !== 1) {
    console.error('用法: node scripts/package-smoke.mjs <安装包.tgz>');
    process.exitCode = 2;
    return;
  }
  const archive = resolve(args[0]);
  if (!existsSync(archive)) fail(`安装包不存在：${args[0]}`);
  await smoke(archive);
}

await main().catch(error => {
  console.error(`package smoke failed: ${error?.message ?? error}`);
  process.exitCode = 1;
});
