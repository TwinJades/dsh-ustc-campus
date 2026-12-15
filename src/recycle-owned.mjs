import { execFile } from 'node:child_process';
import { lstat, realpath } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const windows = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName Microsoft.VisualBasic
$p = $env:USTC_RECYCLE_TARGET
if ([IO.Directory]::Exists($p)) {
  [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($p,'OnlyErrorDialogs','SendToRecycleBin')
} else {
  [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($p,'OnlyErrorDialogs','SendToRecycleBin')
}`;
const mac = `ObjC.import('Foundation'); function run(argv) {
  if (!$.NSFileManager.defaultManager.trashItemAtURLResultingItemURLError($.NSURL.fileURLWithPath(argv[0]), null, null)) throw Error('trash failed');
}`;

// Only versioned artifacts directly owned by these two stores. Never fall back to unlink.
export async function recycleOwned(path, root) {
  try {
    root = resolve(root);
    path = resolve(path);
    const history = basename(root) === 'history' && basename(dirname(root)) === 'updates';
    const browser = basename(root) === 'school-browsers';
    const cache = basename(root) === 'updates';
    if (!history && !browser && !cache) return false;
    const packageName = /^dsh-ustc-campus-\d+\.\d+\.\d+(?:-beta\.\d+)?\.tgz$/;
    const stat = await lstat(path);
    if (stat.isSymbolicLink() || (await lstat(root)).isSymbolicLink()) return false;
    if (cache) {
      if (dirname(path) !== root || !stat.isFile() || !packageName.test(basename(path))) return false;
    } else if (browser) {
      if (dirname(path) !== root || !stat.isDirectory() || !/^chromium-\d+$/.test(basename(path))) return false;
    } else {
      const bucket = stat.isDirectory() ? path : dirname(path);
      if (dirname(bucket) !== root || !/^[a-f0-9]{64}$/.test(basename(bucket)) || (await lstat(bucket)).isSymbolicLink()) return false;
      if (path !== bucket && (!stat.isFile() || !packageName.test(basename(path)))) return false;
    }
    if (await realpath(path) !== resolve(await realpath(root), path.slice(root.length + 1))) return false;
    const options = { windowsHide: true, timeout: 15000 };
    if (process.platform === 'win32') {
      await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', windows], {
        ...options, env: { ...process.env, USTC_RECYCLE_TARGET: path }
      });
    } else if (process.platform === 'darwin') {
      await run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', mac, path], options);
    } else if (process.platform === 'linux') {
      await run('gio', ['trash', '--', path], options);
    } else return false;
    return await lstat(path).then(() => false, error => error.code === 'ENOENT');
  } catch { return false; }
}
