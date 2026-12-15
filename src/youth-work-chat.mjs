import { open, lstat } from 'node:fs/promises';
import { basename, isAbsolute, join, parse, resolve } from 'node:path';
import { approvalFailure, approvalText } from './approval.mjs';

const invalid = message => ({ state: 'invalid', requestSent: false, message });
const failed = message => ({ state: 'failed', requestSent: false, message });
const changed = '附件已变化或无法读取，请重新选择并确认。未上传。';
const cancelled = (message = '已取消，未上传。') => ({ state: 'cancelled', requestSent: false, message });
const aborted = (signal, error) => signal?.aborted || error?.name === 'AbortError'
  || error?.code === 'ABORT_ERR' || /aborted|operation was aborted/i.test(String(error?.message ?? ''));

// Reject a link/junction anywhere in the user-supplied path. On Windows this
// is case-insensitive by construction (lstat accepts the requested casing),
// and macOS root aliases (/var, /tmp, /etc) are not user-supplied links.
async function linkFreePath(full) {
  const root = parse(full).root;
  let current = root;
  for (const part of full.slice(root.length).split(/[\\/]+/).filter(Boolean)) {
    current = join(current, part);
    const info = await lstat(current);
    if (info.isSymbolicLink() && !(process.platform === 'darwin' && /^\/(?:var|tmp|etc)$/.test(current))) return false;
  }
  return true;
}

// Paths and file contents stay inside the Host. Read bytes only after the owner
// has confirmed the named activity, work and exact local files.
export async function submitYouthWorkInChat(works, { itemId, worksName, filePaths }, approve, signal) {
  if (signal?.aborted) return cancelled();
  if (typeof worksName !== 'string' || !worksName.trim() || worksName.length > 100 || /[\x00-\x1f\x7f]/.test(worksName)) return invalid('请提供 1–100 字的作品名。');
  const paths = typeof filePaths === 'string' ? filePaths.split(/\r?\n/) : [];
  if (!paths.length || paths.length > 10 || paths.some(path => !isAbsolute(path) || /[\x00-\x1f\x7f]/.test(path)
    || (process.platform === 'win32' && (!/^[a-z]:[\\/]/i.test(path) || path.slice(2).includes(':'))))) return invalid('请提供 1–10 个完整本机文件路径，每行一个。');
  const plan = await works.prepare({itemId});
  if (signal?.aborted) return cancelled();
  if (plan.state !== 'ready') return plan;
  const files = [], names = new Set();
  let total = 0;
  try {
    for (const path of paths) {
      if (aborted(signal)) return cancelled();
      const full = resolve(path), filename = basename(full), key = filename.toLowerCase();
      if (!filename || filename.length > 255 || filename === '.' || filename === '..'
        || /[\x00-\x1f\x7f/\\]/.test(filename)) return invalid('附件文件名无效。');
      const info = await lstat(full);
      if (aborted(signal)) return cancelled();
      if (!info.isFile() || info.size === 0 || !await linkFreePath(full) || names.has(key)) return invalid('附件须为不重名的非空普通文件，不能使用链接。');
      if (!plan.extensions.some(ext => key.endsWith(`.${ext}`) && key.length > ext.length + 1)) return invalid('附件格式不符合该活动要求。');
      names.add(key);
      total += info.size;
      if (info.size > 300 * 1024 * 1024 || total > 300 * 1024 * 1024) return invalid('作品附件总计最多 300 MiB。');
      files.push({full,filename,info});
    }
  } catch (error) {
    return aborted(signal, error) ? cancelled() : invalid(changed);
  }
  if (signal?.aborted) return cancelled();
  const details = [`活动：${approvalText(plan.title)}`, `活动编号：${plan.itemId}`, `作品名称：${approvalText(worksName.trim())}`,
    ...files.map(({full,info}) => `附件：${approvalText(full)}（${info.size} 字节）`),
    '确认后会将上述文件和作品名称发送至青春科大。请确认作品符合活动要求，未重复用于其他二课项目。'].join('\n');
  const decision = await approve('youth_work', details, signal);
  if (signal?.aborted) return cancelled();
  if (decision !== 'approved') {
    const state = decision === 'read_only' ? 'read_only' : decision === 'unavailable' ? 'unavailable' : 'cancelled';
    return { state, requestSent: false, message: approvalFailure(decision) };
  }
  const attachments = [];
  try {
    for (const {full,filename,info} of files) {
      if (aborted(signal)) return cancelled();
      if (!await linkFreePath(full)) return invalid(changed);
      const file = await open(full, 'r');
      let closeError = null;
      try {
        const same = stat => stat.isFile() && ['dev','ino','size','mtimeMs','ctimeMs'].every(key => stat[key] === info[key]);
        if (!same(await file.stat())) return invalid(changed);
        const data = await file.readFile({signal});
        if (aborted(signal)) return cancelled();
        if (data.length !== info.size || !same(await file.stat())) return invalid(changed);
        attachments.push({filename,data});
      } finally {
        try { await file.close(); } catch (error) { closeError = error; }
      }
      if (closeError) throw closeError;
    }
  } catch (error) {
    if (aborted(signal, error)) return cancelled();
    if (error && ['ENOENT', 'ENOTDIR', 'EISDIR'].includes(error.code)) return invalid(changed);
    return failed('读取附件失败，未上传。请稍后重试或重新选择文件。');
  }
  if (signal?.aborted) return cancelled();
  return works.submit({planId:plan.planId,worksName:worksName.trim(),files:attachments},signal);
}
