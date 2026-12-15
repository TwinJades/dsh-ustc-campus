import { open, lstat } from 'node:fs/promises';
import { basename, isAbsolute, join, parse, resolve } from 'node:path';
import { approvalFailure, approvalText } from './approval.mjs';

const invalid = message => ({ state: 'invalid', requestSent: false, message });
const failed = message => ({ state: 'failed', requestSent: false, message });
const changed = '附件已变化或无法读取，请重新选择并确认。未上传。';
const cancelled = (message = '已取消，未上传。') => ({ state: 'cancelled', requestSent: false, message });
const aborted = (signal, error) => signal?.aborted || error?.name === 'AbortError'
  || error?.code === 'ABORT_ERR' || /aborted|operation was aborted/i.test(String(error?.message ?? ''));
const MODES = ['create', 'view', 'edit'];
const MAX_FILE_BYTES = 300 * 1024 * 1024;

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

function validWorksName(value) {
  return typeof value === 'string' && value.trim() && value.length <= 100 && !/[\x00-\x1f\x7f]/.test(value);
}

function parseFilePaths(filePaths) {
  const paths = typeof filePaths === 'string' ? filePaths.split(/\r?\n/) : [];
  if (!paths.length || paths.length > 10 || paths.some(path => !isAbsolute(path) || /[\x00-\x1f\x7f]/.test(path)
    || (process.platform === 'win32' && (!/^[a-z]:[\\/]/i.test(path) || path.slice(2).includes(':'))))) return null;
  return paths;
}

async function gatherFiles(paths, extensions, signal) {
  const files = [], names = new Set();
  let total = 0;
  try {
    for (const path of paths) {
      if (aborted(signal)) return { result: cancelled() };
      const full = resolve(path), filename = basename(full), key = filename.toLowerCase();
      if (!filename || filename.length > 255 || filename === '.' || filename === '..'
        || /[\x00-\x1f\x7f/\\]/.test(filename)) return { result: invalid('附件文件名无效。') };
      const info = await lstat(full);
      if (aborted(signal)) return { result: cancelled() };
      if (!info.isFile() || info.size === 0 || !await linkFreePath(full) || names.has(key)) return { result: invalid('附件须为不重名的非空普通文件，不能使用链接。') };
      if (!extensions.some(ext => key.endsWith(`.${ext}`) && key.length > ext.length + 1)) return { result: invalid('附件格式不符合该活动要求。') };
      names.add(key);
      total += info.size;
      if (info.size > MAX_FILE_BYTES || total > MAX_FILE_BYTES) return { result: invalid('作品附件总计最多 300 MiB。') };
      files.push({ full, filename, info });
    }
  } catch (error) {
    return { result: aborted(signal, error) ? cancelled() : invalid(changed) };
  }
  if (aborted(signal)) return { result: cancelled() };
  return { files };
}

async function readApprovedFiles(files, signal) {
  const attachments = [];
  try {
    for (const { full, filename, info } of files) {
      if (aborted(signal)) return { result: cancelled() };
      if (!await linkFreePath(full)) return { result: invalid(changed) };
      const file = await open(full, 'r');
      let closeError = null;
      try {
        const same = stat => stat.isFile() && ['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs'].every(key => stat[key] === info[key]);
        if (!same(await file.stat())) return { result: invalid(changed) };
        const data = await file.readFile({ signal });
        if (aborted(signal)) return { result: cancelled() };
        if (data.length !== info.size || !same(await file.stat())) return { result: invalid(changed) };
        attachments.push({ filename, data });
      } finally {
        try { await file.close(); } catch (error) { closeError = error; }
      }
      if (closeError) throw closeError;
    }
  } catch (error) {
    if (aborted(signal, error)) return { result: cancelled() };
    if (error && ['ENOENT', 'ENOTDIR', 'EISDIR'].includes(error.code)) return { result: invalid(changed) };
    return { result: failed('读取附件失败，未上传。请稍后重试或重新选择文件。') };
  }
  if (aborted(signal)) return { result: cancelled() };
  return { attachments };
}

function confirmDetails(plan, worksName, files) {
  return [`活动：${approvalText(plan.title)}`, `活动编号：${plan.itemId}`, `作品名称：${approvalText(worksName)}`,
    ...files.map(({ full, info }) => `附件：${approvalText(full)}（${info.size} 字节）`),
    '确认后会将上述文件和作品名称发送至青春科大。请确认作品符合活动要求，未重复用于其他二课项目。'].join('\n');
}

function editDetails(plan, worksName, files, retainExisting) {
  const existingNames = plan.existing.filenames.map(item => approvalText(item)).join('、');
  const lines = [
    `活动：${approvalText(plan.title)}`,
    `活动编号：${plan.itemId}`,
    `现有作品：${approvalText(plan.existing.worksName)}`,
    `原附件：${existingNames}`,
    `修改方式：${retainExisting ? '保留全部原附件，仅修改作品名称' : '替换全部附件'}`,
    `新的作品名称：${approvalText(worksName)}`
  ];
  if (retainExisting) {
    lines.push(`最终附件：${existingNames}（保留原附件）`);
    lines.push('确认后将覆盖青春科大已有作品并重新提交。');
  } else {
    lines.push(...files.map(({ full, info }) => `最终附件：${approvalText(full)}（${info.size} 字节）`));
    lines.push('确认后将用上述最终附件覆盖青春科大已有作品并重新提交，原附件将被移除。');
  }
  return lines.join('\n');
}

// Paths and file contents stay inside the Host. Read bytes only after the owner
// has confirmed the named activity, work and exact local files.
export async function submitYouthWorkInChat(works, { itemId, worksName, filePaths, mode = 'create' } = {}, approve, signal) {
  if (signal?.aborted) return cancelled();
  if (!MODES.includes(mode)) return invalid('作品操作无效。');
  if (mode === 'view') {
    if (worksName !== undefined || filePaths !== undefined) {
      return invalid('查看作品时只传活动 ID，不要同时传作品名称或文件。');
    }
    const view = await works.prepare({ itemId, mode: 'view', channel: 'chat' });
    if (signal?.aborted) return cancelled();
    return view;
  }
  if (!validWorksName(worksName)) return invalid('请提供 1–100 字的作品名。');
  const name = worksName.trim();
  const retainExisting = mode === 'edit' && (filePaths === undefined
    || (typeof filePaths === 'string' && !filePaths.trim()));
  let paths = null;
  if (!retainExisting) {
    paths = parseFilePaths(filePaths);
    if (!paths) return invalid('请提供 1–10 个完整本机文件路径，每行一个。');
  }
  const plan = await works.prepare({ itemId, mode, channel: 'chat' });
  if (signal?.aborted) return cancelled();
  if (plan.state !== 'ready') return plan;
  if (mode === 'edit') {
    if (!plan.existing || typeof plan.existing.worksName !== 'string' || !Array.isArray(plan.existing.filenames)) {
      return invalid('未能核实已有作品信息，请重新查看作品后再试。');
    }
    if (retainExisting && name === plan.existing.worksName) return invalid('作品没有改动。');
  }
  if (signal?.aborted) return cancelled();

  let files = [];
  if (!retainExisting) {
    const gathered = await gatherFiles(paths, Array.isArray(plan.extensions) ? plan.extensions : [], signal);
    if (gathered.result) return gathered.result;
    files = gathered.files;
  }
  if (signal?.aborted) return cancelled();

  const operation = mode === 'edit' ? 'youth_work_edit' : 'youth_work';
  const details = mode === 'edit' ? editDetails(plan, name, files, retainExisting) : confirmDetails(plan, name, files);
  const decision = await approve(operation, details, signal);
  if (signal?.aborted) return cancelled();
  if (decision !== 'approved') {
    const state = decision === 'read_only' ? 'read_only' : decision === 'unavailable' ? 'unavailable' : 'cancelled';
    return { state, requestSent: false, message: approvalFailure(decision) };
  }

  if (retainExisting) {
    if (signal?.aborted) return cancelled();
    return works.submit({ planId: plan.planId, channel: 'chat', worksName: name, files: [], retainExisting: true }, signal);
  }
  const read = await readApprovedFiles(files, signal);
  if (read.result) return read.result;
  return works.submit({ planId: plan.planId, channel: 'chat', worksName: name, files: read.attachments, retainExisting: false }, signal);
}
