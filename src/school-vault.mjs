import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';

export class SchoolVaultError extends Error {
  constructor(message, code = 'vault') {
    super(message);
    this.name = 'SchoolVaultError';
    this.code = code;
  }
}

const TARGET_PREFIX = 'dsh-ustc-campus/profile/v1/';
const TIMEOUT_MS = 15_000;
const MAX_OUTPUT_BYTES = 64 * 1024;
const MAX_USERNAME = 512;
const MAX_PASSWORD = 1024;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

// Fixed script.  The credential itself only ever travels through stdin/stdout
// pipes; it is never placed in argv, the environment or a temporary file.
// `-EncodedCommand` carries this script, not the secret.
const POWERSHELL_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$source = @'
using System;
using System.Runtime.InteropServices;

namespace DshVault {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct Credential {
    public uint Flags;
    public uint Type;
    [MarshalAs(UnmanagedType.LPWStr)] public string TargetName;
    [MarshalAs(UnmanagedType.LPWStr)] public string Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public uint CredentialBlobSize;
    public IntPtr CredentialBlob;
    public uint Persist;
    public uint AttributeCount;
    public IntPtr Attributes;
    [MarshalAs(UnmanagedType.LPWStr)] public string TargetAlias;
    [MarshalAs(UnmanagedType.LPWStr)] public string UserName;
  }

  public static class Native {
    [DllImport("advapi32.dll", EntryPoint = "CredWriteW", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern bool CredWrite(ref Credential credential, uint flags);

    [DllImport("advapi32.dll", EntryPoint = "CredReadW", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern bool CredRead(string target, uint type, uint flags, out IntPtr credential);

    [DllImport("advapi32.dll", EntryPoint = "CredDeleteW", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern bool CredDelete(string target, uint type, uint flags);

    [DllImport("advapi32.dll")]
    public static extern void CredFree(IntPtr credential);
  }
}
'@

try {
  $utf8 = [System.Text.UTF8Encoding]::new($false)
  [Console]::InputEncoding = $utf8
  [Console]::OutputEncoding = $utf8
  Add-Type -TypeDefinition $source -Language CSharp
  $request = [Console]::In.ReadToEnd() | ConvertFrom-Json
  $op = [string]$request.op
  $target = [string]$request.target
  if ($op -notin @('read', 'exists', 'write', 'delete')) { throw 'op' }
  if ($target -notmatch '^[A-Za-z0-9._:/-]{1,512}$') { throw 'target' }

  $result = $null
  if ($op -eq 'write') {
    $username = [string]$request.username
    $password = [string]$request.password
    if ($username.Length -lt 1 -or $username.Length -gt 512) { throw 'username' }
    if ($password.Length -lt 1 -or $password.Length -gt 1024) { throw 'password' }
    $bytes = [System.Text.Encoding]::Unicode.GetBytes($password)
    $blob = [System.Runtime.InteropServices.Marshal]::AllocHGlobal($bytes.Length)
    try {
      [System.Runtime.InteropServices.Marshal]::Copy($bytes, 0, $blob, $bytes.Length)
      $credential = [DshVault.Credential]::new()
      $credential.Type = 1
      $credential.TargetName = $target
      $credential.UserName = $username
      $credential.Persist = 2
      $credential.CredentialBlobSize = [uint32]$bytes.Length
      $credential.CredentialBlob = $blob
      if (-not [DshVault.Native]::CredWrite([ref]$credential, 0)) { throw 'write' }
    } finally {
      [System.Runtime.InteropServices.Marshal]::FreeHGlobal($blob)
    }
    $result = [ordered]@{ ok = $true; found = $true }
  } elseif ($op -eq 'delete') {
    if ([DshVault.Native]::CredDelete($target, 1, 0)) {
      $result = [ordered]@{ ok = $true; found = $true }
    } else {
      $code = [System.Runtime.InteropServices.Marshal]::GetLastWin32Error()
      if ($code -eq 1168) { $result = [ordered]@{ ok = $true; found = $false } }
      else { throw 'delete' }
    }
  } else {
    $pointer = [IntPtr]::Zero
    if (-not [DshVault.Native]::CredRead($target, 1, 0, [ref]$pointer)) {
      $code = [System.Runtime.InteropServices.Marshal]::GetLastWin32Error()
      if ($code -eq 1168) { $result = [ordered]@{ ok = $true; found = $false } }
      else { throw 'read' }
    } else {
      try {
        $credential = [System.Runtime.InteropServices.Marshal]::PtrToStructure($pointer, [type][DshVault.Credential])
        if ($op -eq 'exists') {
          $result = [ordered]@{ ok = $true; found = $true }
        } else {
          $size = [int]$credential.CredentialBlobSize
          if ($size -lt 0 -or $size -gt 2560) { throw 'blob' }
          $bytes = New-Object byte[] $size
          if ($size -gt 0) {
            [System.Runtime.InteropServices.Marshal]::Copy($credential.CredentialBlob, $bytes, 0, $size)
          }
          $result = [ordered]@{
            ok = $true
            found = $true
            username = [string]$credential.UserName
            password = [System.Text.Encoding]::Unicode.GetString($bytes)
          }
        }
      } finally {
        [DshVault.Native]::CredFree($pointer)
      }
    }
  }
  [Console]::Out.WriteLine(($result | ConvertTo-Json -Compress))
} catch {
  [Console]::Out.WriteLine(([ordered]@{ ok = $false } | ConvertTo-Json -Compress))
}
`;

const ENCODED_SCRIPT = Buffer.from(POWERSHELL_SCRIPT, 'utf16le').toString('base64');
const managerError = () => new SchoolVaultError('无法访问 Windows 凭据管理器', 'credential-manager');
const unavailableError = () => new SchoolVaultError('此功能仅支持 Windows 凭据管理器', 'unavailable');
const invalidError = () => new SchoolVaultError('用户名或密码格式无效', 'invalid-input');

function powershellPath() {
  const root = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
  return join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

function validateCredentials(value) {
  try {
    if (value == null || typeof value !== 'object' || Array.isArray(value)) throw invalidError();
    const { username, password } = value;
    if (typeof username !== 'string' || typeof password !== 'string') throw invalidError();
    if (!username || username.length > MAX_USERNAME || CONTROL_RE.test(username)) throw invalidError();
    if (!password || password.length > MAX_PASSWORD || CONTROL_RE.test(password)) throw invalidError();
    return { username, password };
  } catch {
    throw invalidError();
  }
}

function invoke(request) {
  return new Promise((resolvePromise, rejectPromise) => {
    let child;
    try {
      child = spawn(powershellPath(), [
        '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
        '-EncodedCommand', ENCODED_SCRIPT,
      ], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    } catch {
      rejectPromise(managerError());
      return;
    }

    let settled = false;
    let output = '';
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) {
        try { child.kill(); } catch { /* process already gone */ }
        try { child.stdin.destroy(); } catch { /* already closed */ }
        rejectPromise(error);
      } else {
        resolvePromise(value);
      }
    };
    const timer = setTimeout(() => finish(new SchoolVaultError('凭据管理器响应超时', 'timeout')), TIMEOUT_MS);

    child.on('error', () => finish(managerError()));
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      if (settled) return;
      output += chunk;
      if (Buffer.byteLength(output, 'utf8') > MAX_OUTPUT_BYTES) finish(managerError());
    });
    child.on('close', code => {
      if (settled) return;
      if (code !== 0) { finish(managerError()); return; }
      let data;
      try { data = JSON.parse(output.trim()); }
      catch { finish(managerError()); return; }
      if (!data || data.ok !== true) { finish(managerError()); return; }
      if (request.op === 'read') {
        if (data.found !== true) { finish(null, null); return; }
        if (typeof data.username !== 'string' || typeof data.password !== 'string') {
          finish(managerError());
          return;
        }
        finish(null, { username: data.username, password: data.password });
        return;
      }
      finish(null, data.found === true);
    });

    child.stdin.on('error', () => finish(managerError()));
    try { child.stdin.end(JSON.stringify(request), 'utf8'); }
    catch { finish(managerError()); }
  });
}

/**
 * Create a credential vault bound to one absolute profile directory.
 * The Windows Credential Manager target is a hash of that directory, so two
 * profiles never share a stored school password.  No credential is written to
 * the profile directory itself.
 */
export function createSchoolVault(dir) {
  if (typeof dir !== 'string' || !dir.trim() || CONTROL_RE.test(dir)) {
    throw new SchoolVaultError('配置目录无效', 'invalid-directory');
  }
  let absolute;
  try { absolute = resolve(dir); }
  catch { throw new SchoolVaultError('配置目录无效', 'invalid-directory'); }
  const normalised = process.platform === 'win32' ? absolute.toLowerCase() : absolute;
  const target = `${TARGET_PREFIX}${createHash('sha256').update(normalised).digest('hex')}`;
  const available = process.platform === 'win32';

  // Credential Manager operations are serialised so a save followed by a read
  // in the same turn cannot race.  A failed task does not break the queue.
  let tail = Promise.resolve();
  const enqueue = task => {
    const next = tail.then(task, task);
    tail = next.then(() => undefined, () => undefined);
    return next;
  };
  const call = (op, payload = {}) => enqueue(() => invoke({ op, target, ...payload }));

  async function read() {
    if (!available) return null;
    return call('read');
  }

  async function save(value) {
    if (!available) throw unavailableError();
    const { username, password } = validateCredentials(value);
    await call('write', { username, password });
  }

  async function remove() {
    if (!available) throw unavailableError();
    return call('delete');
  }

  async function exists() {
    if (!available) return false;
    return call('exists');
  }

  return Object.freeze({ available, read, save, remove, exists });
}
