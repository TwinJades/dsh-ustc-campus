/**
 * Owner-confirmed second-classroom (二课) works submission.
 *
 * Desktop and chat share one owner-bound write plan. Only explicit edits
 * can replace a verified work. Readback paths never leave this service.
 * A dispatched add is never replayed; status only reads the school record.
 */

import { randomUUID } from 'node:crypto';
import * as youthModule from './youth.mjs';

const {
  cleanId,
  cleanText,
  notConnectedError
} = youthModule;

const PLAN_TTL_MS = 15 * 60_000;
const MAX_PLANS = 32;
const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_PAGE_SIZE = 100;
const DEFAULT_MAX_PAGES = 20;
const DEFAULT_MAX_TOTAL = 2_000;
const MAX_RESPONSE_ROWS = 5_000;
const DEFAULT_VERIFY_ATTEMPTS = 2;
const DEFAULT_VERIFY_DELAY_MS = 300;
const MAX_TITLE_CHARS = 100;
const MAX_FILES = 10;
const MAX_FILE_BYTES = 300 * 1024 * 1024;
const MAX_TOTAL_BYTES = 300 * 1024 * 1024;
const MAX_FILENAME_CHARS = 255;
const MAX_UPLOAD_URL_CHARS = 4_096;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CONTROL_PATTERN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const ANY_CONTROL_PATTERN = /[\u0000-\u001f\u007f]/;
const EXTENSION_PATTERN = /^[a-z0-9][a-z0-9._+-]{0,31}$/;

function boundedInteger(value, fallback, min, max) {
  const number = Number(value);
  if (!Number.isSafeInteger(number)) return fallback;
  return Math.min(max, Math.max(min, number));
}


function sleep(ms, signal) {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}


function normalizeExtensions(raw) {
  const tokens = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(',')
      : [];
  const allowed = [];
  for (const token of tokens) {
    if (typeof token !== 'string' && typeof token !== 'number') continue;
    let extension = String(token).trim().toLowerCase().replace(/^\.+/, '');
    if (!extension) continue;
    if (!EXTENSION_PATTERN.test(extension)) continue;
    if (extension.includes('..') || extension.endsWith('.')) continue;
    if (!allowed.includes(extension)) allowed.push(extension);
  }
  return allowed;
}

function sameExtensions(left, right) {
  return left.length === right.length && left.every(extension => right.includes(extension));
}

function normalizeWorksName(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_TITLE_CHARS || ANY_CONTROL_PATTERN.test(trimmed)) return null;
  return trimmed;
}

function filenameProblem(filename) {
  if (typeof filename !== 'string') return 'invalid';
  if (!filename || filename.trim() === '' || filename.length > MAX_FILENAME_CHARS) return 'invalid';
  if (ANY_CONTROL_PATTERN.test(filename)) return 'invalid';
  if (filename.includes('/') || filename.includes('\\')) return 'invalid';
  if (filename === '.' || filename === '..') return 'invalid';
  return null;
}

function matchingExtension(filename, allowed) {
  const lower = filename.toLowerCase();
  const ordered = [...allowed].sort((left, right) => right.length - left.length || left.localeCompare(right));
  for (const extension of ordered) {
    if (lower.endsWith(`.${extension}`) && lower.length > extension.length + 1) return extension;
  }
  return null;
}

function validateFiles(files, extensions) {
  if (!Array.isArray(files) || files.length < 1 || files.length > MAX_FILES) {
    return { ok: false, reason: 'file_count', message: `作品需要 1 至 ${MAX_FILES} 个附件。` };
  }
  const prepared = [];
  const names = new Set();
  let totalBytes = 0;
  for (let index = 0; index < files.length; index += 1) {
    const file = files[index];
    if (!file || typeof file !== 'object' || Array.isArray(file)) {
      return { ok: false, reason: 'invalid_file', message: `第 ${index + 1} 个附件无效。` };
    }
    const problem = filenameProblem(file.filename);
    if (problem) {
      return { ok: false, reason: 'invalid_filename', message: `第 ${index + 1} 个附件文件名无效。` };
    }
    const nameKey = file.filename.toLowerCase();
    if (names.has(nameKey)) {
      return { ok: false, reason: 'duplicate_filename', message: '附件文件名不能重复。' };
    }
    names.add(nameKey);
    const extension = matchingExtension(file.filename, extensions);
    if (!extension) {
      return {
        ok: false,
        reason: 'invalid_extension',
        message: `第 ${index + 1} 个附件格式不在该项目允许范围内（${extensions.join(', ')}）。`
      };
    }
    if (!Buffer.isBuffer(file.data) || !file.data.length) {
      return { ok: false, reason: 'invalid_data', message: `第 ${index + 1} 个附件内容无效。` };
    }
    if (file.data.length > MAX_FILE_BYTES) {
      return { ok: false, reason: 'file_too_large', message: `第 ${index + 1} 个附件超过 300MiB 上限。` };
    }
    totalBytes += file.data.length;
    if (totalBytes > MAX_TOTAL_BYTES) {
      return { ok: false, reason: 'total_too_large', message: '附件总大小超过 300MiB 上限。' };
    }
    prepared.push(file);
  }
  return { ok: true, files: prepared };
}

function isRelativeUploadUrl(value) {
  if (typeof value !== 'string' || !value || value.length > MAX_UPLOAD_URL_CHARS) return false;
  if (ANY_CONTROL_PATTERN.test(value)) return false;
  if (value.startsWith('//') || value.startsWith('\\\\')) return false;
  if (value.includes('\\')) return false;
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(value)) return false;
  return true;
}

// null means malformed, never an empty submission. Accept exactly one
// nested work or one flat set with the same title on every attachment.
function parseWork(rows, itemId, readback = false) {
  if (!Array.isArray(rows) || !rows.length || rows.length > MAX_FILES) return null;
  const first = rows[0];
  const worksName = normalizeWorksName(first?.worksName);
  if (!worksName || rows.some(row => row?.worksName !== first.worksName
    || (row.itemId != null && cleanId(row.itemId) !== itemId))) return null;
  const nested = rows.some(row => Object.hasOwn(row, 'scItemWorks'));
  if (nested && rows.length !== 1) return null;
  const list = nested ? first.scItemWorks : rows;
  if (!Array.isArray(list) || !list.length || list.length > MAX_FILES) return null;
  const attachments = [];
  for (const file of list) {
    if (filenameProblem(file?.attaName) || !isRelativeUploadUrl(file.urls)
      || (file.itemId != null && cleanId(file.itemId) !== itemId)
      || (file.worksName != null && file.worksName !== first.worksName)) return null;
    const sort = readback ? file.sort : attachments.length;
    attachments.push({ attaName: file.attaName, urls: file.urls, itemId, sort });
  }
  return { worksName, attachments };
}

// The portal can append the zero-based upload index before the final extension.
// Only a new upload may use this alias; snapshots for editing must stay exact.
function numberedNameMatches(file, expected) {
  const dot = expected.attaName.lastIndexOf('.');
  return dot > 0 && file.sort === expected.sort
    && file.attaName === expected.attaName.slice(0, dot) + expected.sort + expected.attaName.slice(dot);
}

function attachmentListMatches(list, expected, itemId, allowNumbered = false) {
  if (!Array.isArray(list) || list.length !== expected.length) return false;
  const used = new Set();
  for (const item of expected) {
    const index = list.findIndex((raw, position) => {
      if (used.has(position) || !raw || typeof raw !== 'object') return false;
      if (raw.urls !== item.urls) return false;
      if (raw.attaName !== item.attaName && !(allowNumbered && numberedNameMatches(raw, item))) return false;
      if (raw.itemId != null && cleanId(raw.itemId) !== itemId) return false;
      return true;
    });
    if (index === -1) return false;
    used.add(index);
  }
  return true;
}

function matchesSubmission(work, plan) {
  const submission = plan.submission;
  return work?.worksName === submission.worksName && attachmentListMatches(
    work.attachments, submission.attachments, plan.itemId, !submission.retainExisting);
}

function publicWork(work) {
  return { worksName: work.worksName, filenames: work.attachments.map(file => file.attaName) };
}

function blocked(reason, message, state = 'not_eligible') {
  return { kind: 'blocked', state, reason, message };
}

function unknownWork() {
  return blocked('work_status_unknown', '暂时无法核实作品状态，请重新核对。');
}

export function createYouthWorks({
  withSchoolContext,
  now = Date.now,
  requestTimeoutMs = DEFAULT_TIMEOUT_MS,
  pageSize = DEFAULT_PAGE_SIZE,
  maxPages = DEFAULT_MAX_PAGES,
  maxTotal = DEFAULT_MAX_TOTAL,
  verifyAttempts = DEFAULT_VERIFY_ATTEMPTS,
  verifyDelayMs = DEFAULT_VERIFY_DELAY_MS,
  youthQuery: queryOverride,
  youthPost: postOverride,
  youthUpload: uploadOverride,
  obtainYouthSession: sessionOverride
} = {}) {
  if (typeof withSchoolContext !== 'function') {
    throw new TypeError('withSchoolContext must be a function');
  }

  const wire = {
    query: typeof queryOverride === 'function' ? queryOverride : youthModule.youthQuery,
    post: typeof postOverride === 'function' ? postOverride : youthModule.youthPost,
    upload: typeof uploadOverride === 'function' ? uploadOverride : youthModule.youthUpload,
    obtainSession: typeof sessionOverride === 'function' ? sessionOverride : youthModule.obtainYouthSession
  };
  const timeout = boundedInteger(requestTimeoutMs, DEFAULT_TIMEOUT_MS, 1_000, 120_000);
  const size = boundedInteger(pageSize, DEFAULT_PAGE_SIZE, 1, 100);
  const pagesCap = boundedInteger(maxPages, DEFAULT_MAX_PAGES, 1, 100);
  const totalCap = boundedInteger(maxTotal, DEFAULT_MAX_TOTAL, 1, 10_000);
  const attempts = boundedInteger(verifyAttempts, DEFAULT_VERIFY_ATTEMPTS, 1, 5);
  const delayMs = boundedInteger(verifyDelayMs, DEFAULT_VERIFY_DELAY_MS, 0, 5_000);

  const nowIsFunction = typeof now === 'function';
  function clockMs() {
    if (nowIsFunction) {
      try {
        const value = Number(now());
        if (Number.isSafeInteger(value) && value > 0) return value;
      } catch {
        /* use the wall clock */
      }
    }
    return Date.now();
  }
  const wireNow = () => clockMs();

  function wireOptions(signal) {
    const options = { now: wireNow, timeout, requestTimeoutMs: timeout };
    if (signal) options.signal = signal;
    return options;
  }

  const plans = new Map();
  let generation = 0;

  function pruneExpired() {
    const t = clockMs();
    for (const [id, plan] of plans) {
      if (plan.state === 'ready' && plan.expiresAt <= t) {
        plan.state = 'expired';
        plan.message = '二课作品提交计划已过期，请重新准备。';
      }
      if (plans.size > MAX_PLANS && !plan.busy && plan.state !== 'executing' && plan.state !== 'uncertain' && plan.state !== 'reported') {
        plans.delete(id);
      }
    }
  }

  function findActiveForItem(itemId) {
    for (const plan of plans.values()) {
      if (plan.itemId === itemId && (plan.busy || plan.state === 'executing' || plan.state === 'uncertain' || plan.state === 'reported')) return plan;
    }
    return null;
  }

  function view(plan, extra = {}) {
    const state = extra.state ?? plan.state;
    return {
      state,
      planId: plan.planId,
      itemId: plan.itemId,
      title: plan.title,
      mode: plan.mode,
      workCutoff: plan.workCutoff,
      ...(plan.original && { existing: publicWork(plan.original) }),
      extensions: [...plan.extensions],
      requestSent: plan.requestSent === true,
      accepted: plan.accepted ?? null,
      ...(plan.worksName ? { worksName: plan.worksName } : {}),
      ...(plan.verifiedAt != null ? { verifiedAt: plan.verifiedAt } : {}),
      ...(plan.reason ? { reason: plan.reason } : {}),
      message: extra.message ?? plan.message ?? '',
      untrustedContent: true,
      ...extra
    };
  }

  function failureResult(state, extra = {}) {
    return {
      state,
      ...extra,
      requestSent: extra.requestSent === true,
      untrustedContent: true
    };
  }

  async function runWithContext(fn) {
    try {
      return await withSchoolContext(async (context) => {
        if (!context) return { kind: 'not_connected' };
        return fn(context);
      });
    } catch (error) {
      return { kind: notConnectedError(error) ? 'not_connected' : 'failure' };
    }
  }

  async function readOwnRecord(context, token, itemId, options) {
    if (typeof wire.query !== 'function') return { kind: 'failure' };
    let page = 1;
    let total = null;
    while (page <= pagesCap) {
      let res;
      try {
        res = await wire.query(context, token, 'item/scParticipateItem/list', {
          queryCatelog: 0,
          pageNo: page,
          pageSize: size
        }, options);
      } catch {
        return { kind: 'failure' };
      }
      if (res?.kind === 'not_connected') return { kind: 'not_connected' };
      if (res?.kind !== 'ok') return { kind: 'failure' };
      const value = res.value;
      if (!value || typeof value !== 'object' || !Array.isArray(value.records)
        || value.records.length > MAX_RESPONSE_ROWS) return { kind: 'failure' };
      const rawTotal = typeof value.total === 'string' && /^\d+$/.test(value.total)
        ? Number(value.total)
        : value.total;
      if (!Number.isSafeInteger(rawTotal) || rawTotal < 0) return { kind: 'failure' };
      if (rawTotal > totalCap) return { kind: 'failure' };
      if (total === null) total = rawTotal;
      else if (total !== rawTotal) return { kind: 'failure' };
      const expectedOnPage = Math.min(size, Math.max(0, total - (page - 1) * size));
      if (value.records.length !== expectedOnPage) return { kind: 'failure' };
      for (const record of value.records) {
        if (cleanId(record?.id ?? record?.itemId) === itemId) return { kind: 'ok', record };
      }
      const lastPage = Math.max(1, Math.ceil(total / size));
      if (page >= lastPage) return { kind: 'ok', record: null };
      if (page >= pagesCap) return { kind: 'failure' };
      page += 1;
    }
    return { kind: 'failure' };
  }

  async function inspectWork(context, token, id, options, mode) {
    const found = await readOwnRecord(context, token, id, options);
    if (found.kind !== 'ok') return found;
    const r = found.record;
    if (!r) return blocked('not_in_own_list', '未在本人已参与项目中找到该作品项目。', 'not_found');
    if (String(r.itemCategory).trim() === '1') return blocked('series', '请先选择具体场次。');
    if (String(r.examineStatus).trim() === '-3' || /已取消|取消报名|已终止/.test([r.itemStatus_dictText, r.applyStatus_dictText].join(' '))) {
      return blocked('terminated', '该作品项目已终止或报名已取消。');
    }
    const title = cleanText(r.itemName ?? r.title, 200);
    if (!title) return { kind: 'failure' };
    let workCutoff = youthModule.youthWorkTiming(r).cutoff?.epoch ?? null;
    let extensions = normalizeExtensions(r.attaType);
    let form = r;
    const missingForm = !String(r.form ?? '').trim() && !String(r.form_dictText ?? '').trim();
    if (missingForm || !workCutoff || !extensions.length) {
      const d = await wire.query(context, token, 'item/scItem/queryById', { id }, options);
      if (d?.kind === 'ok' && cleanId(d.value?.id ?? d.value?.itemId) === id) {
        if (missingForm) form = d.value;
        workCutoff ??= youthModule.youthWorkTiming(d.value).cutoff?.epoch ?? null;
        if (!extensions.length) extensions = normalizeExtensions(d.value.attaType);
      } else if (mode !== 'view') return unknownWork();
    }
    if (!youthModule.isWorkForm(form)) return blocked('not_work_form', '该项目不是作品提交类项目。');
    const status = typeof r.workStatus === 'number' || typeof r.workStatus === 'string' ? String(r.workStatus).trim() : '';
    const response = await wire.query(context, token, 'item/scItemWorks/queryByItemId/' + id, {}, { ...options, allowArray: true });
    if (response?.kind !== 'ok' || !Array.isArray(response.value)) return unknownWork();
    const original = parseWork(response.value, id, mode === 'view');
    if (response.value.length && !original) return unknownWork();
    if (mode === 'create' && (status === '1' || original)) return blocked('work_submitted', '该项目已有作品，请先查看作品，再明确选择修改。', 'already_submitted');
    const closed = workCutoff !== null && clockMs() >= workCutoff;
    const open = youthModule.youthSubmissionOpen(r) === true;
    if (mode !== 'view') {
      if (closed) return blocked('deadline', '作品提交已截止。');
      if (!open) return blocked('cannot_submit_work', '学校当前未开放作品提交。');
      if (!extensions.length) return blocked('no_attachment_types', '未能核实学校允许的附件格式。');
      if (mode === 'edit' ? status !== '1' || !original : status !== '0') return unknownWork();
    } else if (!original) return status === '0' ? blocked('no_work', '尚未提交作品。') : unknownWork();
    return { kind: 'ok', context, title, extensions, workCutoff, original,
      canEdit: status === '1' && open && !closed && extensions.length > 0 };
  }

  async function recheckPlan(context, token, plan, options) {
    const fresh = await inspectWork(context, token, plan.itemId, options, plan.mode);
    if (fresh.kind === 'blocked') return { ...fresh, kind: 'state_changed' };
    if (fresh.kind !== 'ok') return { kind: fresh.kind, message: '无法核实作品状态，未提交。' };
    const changed = reason => ({ kind: 'state_changed', reason, message: '项目、原作品或附件限制已变化，请重新核对。' });
    if (fresh.title !== plan.title) return changed('title_changed');
    if (!sameExtensions(fresh.extensions, plan.extensions)) return changed('format_changed');
    if (fresh.workCutoff !== plan.workCutoff) return changed('deadline_changed');
    if (plan.original && (fresh.original.worksName !== plan.original.worksName
      || !attachmentListMatches(fresh.original.attachments, plan.original.attachments, plan.itemId))) return changed('original_changed');
    return null;
  }

  function activeResult(plan) {
    return plan.busy ? view(plan, { state: 'executing', message: '该作品正在提交，请稍后核对状态。' }) : view(plan);
  }

  async function prepare({ itemId, channel = 'desktop', mode = 'create' } = {}) {
    pruneExpired();
    if (!['desktop', 'chat'].includes(channel)) return failureResult('channel_mismatch', { message: '提交入口无效。' });
    if (!['create', 'view', 'edit'].includes(mode)) return failureResult('invalid', { message: '作品操作无效。' });
    const id = cleanId(itemId);
    if (!id) {
      return failureResult('invalid', {
        message: '请提供有效的二课作品项目 ID。'
      });
    }
    const existing = findActiveForItem(id);
    if (existing && (mode !== 'view' || existing.busy || existing.state === 'executing')) return activeResult(existing);

    const epoch = generation;
    const res = await runWithContext(async (context) => {
      const options = wireOptions();
      if (typeof wire.obtainSession !== 'function') return { kind: 'failure' };
      const session = await wire.obtainSession(context, options);
      if (session?.kind !== 'token' || typeof session.token !== 'string' || !session.token) {
        return { kind: session?.kind === 'not_connected' ? 'not_connected' : 'failure' };
      }
      if (existing && context !== existing.owner) return { kind: 'not_connected' };
      return inspectWork(context, session.token, id, options, mode);
    });
    if (epoch !== generation) {
      return failureResult('not_connected', {
        message: '学校账号已切换，请重新准备。'
      });
    }

    if (res.kind === 'not_connected') {
      return failureResult('not_connected', {
        itemId: id,
        message: '该功能需要登录学校账号，请在左侧「校园」页右上角登录后再试。'
      });
    }
    if (res.kind === 'failure') {
      return failureResult('failure', {
        itemId: id,
        message: '未能核实该二课作品项目信息，请稍后重试。'
      });
    }
    const latest = findActiveForItem(id);
    if (latest) {
      if (latest !== existing || latest.busy || (latest.state !== 'uncertain' && latest.state !== 'reported')) return activeResult(latest);
      if (res.kind === 'ok' && latest.submission && matchesSubmission(res.original, latest)) {
        markVerified(latest);
        return view(latest, { existing: publicWork(res.original), mode: 'view' });
      }
      return view(latest, {
        existing: res.kind === 'ok' ? publicWork(res.original) : undefined,
        message: res.kind === 'ok' ? '已读取校方作品，但与本次提交未完全匹配。请核对，勿重复提交。'
          : '尚未读到可核实的校方作品，请稍后核对，勿重复提交。'
      });
    }
    if (res.kind === 'blocked') {
      return failureResult(res.state, {
        itemId: id,
        ...(res.title ? { title: res.title } : {}),
        ...(res.reason ? { reason: res.reason } : {}),
        message: res.message
      });
    }

    if (mode === 'view') return { state: 'view', mode, itemId: id, title: res.title, existing: publicWork(res.original),
      canEdit: res.canEdit, workCutoff: res.workCutoff, requestSent: false, untrustedContent: true };
    for (const [key, draft] of plans) {
      if (draft.itemId === id && draft.state === 'ready') plans.delete(key);
    }
    const t = clockMs();
    const plan = {
      planId: randomUUID(),
      state: 'ready',
      owner: res.context,
      mode, channel, original: res.original, workCutoff: res.workCutoff,
      itemId: id,
      title: res.title,
      extensions: Object.freeze([...res.extensions]),
      requestSent: false,
      accepted: null,
      busy: false,
      preparedAt: new Date(t).toISOString(),
      expiresAt: t + PLAN_TTL_MS,
      reason: null,
      message: '二课作品提交计划已准备，尚未上传或提交。请核对项目与附件后确认提交。',
      worksName: null,
      submission: null,
      verifiedAt: null
    };
    plans.set(plan.planId, plan);
    pruneExpired();
    return view(plan);
  }

  async function verifyReadOnly(context, token, plan, options, signal, epoch) {
    if (typeof wire.query !== 'function') return 'uncertain';
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      if (attempt > 0) await sleep(delayMs, signal);
      if (signal?.aborted) return 'interrupted';
      if (generation !== epoch || plans.get(plan.planId) !== plan) return 'interrupted';
      let res;
      try {
        res = await wire.query(context, token,
          `item/scItemWorks/queryByItemId/${plan.itemId}`, {},
          { ...options, allowArray: true });
      } catch {
        res = { kind: 'failure' };
      }
      if (signal?.aborted) return 'interrupted';
      if (generation !== epoch || plans.get(plan.planId) !== plan) return 'interrupted';
      if (res?.kind === 'ok' && matchesSubmission(parseWork(res.value, plan.itemId, true), plan)) return 'verified';
    }
    return 'uncertain';
  }

  async function submit({ planId, worksName, files, channel = 'desktop', retainExisting = false } = {}, signal) {
    pruneExpired();
    if (typeof planId !== 'string' || !UUID_PATTERN.test(planId)) {
      return failureResult('invalid', {
        message: '请提供有效的二课作品提交计划编号。'
      });
    }
    const plan = plans.get(planId);
    if (!plan) {
      return failureResult('not_found', {
        planId,
        message: '找不到此二课作品提交计划，或计划已过期，请重新准备。'
      });
    }
    if (channel !== plan.channel) return failureResult('channel_mismatch', { message: '请在准备作品的原入口确认。' });
    if (plan.busy) {
      return failureResult('busy', {
        planId,
        itemId: plan.itemId,
        requestSent: plan.requestSent,
        message: '此二课作品请求正在处理中，请等待当前操作结束。'
      });
    }
    if (plan.state !== 'ready') return view(plan);
    if (plan.expiresAt <= clockMs()) {
      plan.state = 'expired';
      plan.message = '二课作品提交计划已过期，请重新准备。';
      return view(plan);
    }
    if (signal?.aborted) {
      return failureResult('cancelled', {
        planId,
        itemId: plan.itemId,
        message: '已取消提交，未写入任何内容。'
      });
    }

    const name = normalizeWorksName(worksName);
    if (!name) {
      return failureResult('invalid', {
        planId,
        itemId: plan.itemId,
        message: `作品标题需为 1 至 ${MAX_TITLE_CHARS} 个字符。`
      });
    }
    if (typeof retainExisting !== 'boolean' || (retainExisting && (plan.mode !== 'edit' || !Array.isArray(files) || files.length))) {
      return failureResult('invalid', { message: '仅修改作品时可保留全部原附件，不能同时上传新文件。' });
    }
    if (retainExisting && name === plan.original.worksName) return failureResult('invalid', { message: '作品没有改动。' });
    if (retainExisting && plan.original.attachments.some(file => !matchingExtension(file.attaName, plan.extensions))) {
      return failureResult('invalid', { message: '原附件格式不符合当前要求，请替换全部附件。' });
    }
    const validated = retainExisting ? { ok: true, files: [] } : validateFiles(files, plan.extensions);
    if (!validated.ok) {
      return failureResult('invalid', {
        planId,
        itemId: plan.itemId,
        reason: validated.reason,
        message: validated.message
      });
    }

    plan.busy = true;
    const epoch = generation;
    let addDispatched = false;
    try {
      const exec = await runWithContext(async (context) => {
        if (generation !== epoch || plans.get(planId) !== plan) return { kind: 'expired', started: false };
        if (context !== plan.owner) {
          return {
            kind: 'state_changed',
            reason: 'context_changed',
            message: '学校账号或浏览器会话已变化，请重新准备。'
          };
        }
        const options = wireOptions(signal);
        if (typeof wire.obtainSession !== 'function') {
          return { kind: 'failure', reason: 'session_unavailable', message: '当前无法连接二课平台。' };
        }
        const session = await wire.obtainSession(context, options);
        if (session?.kind !== 'token' || typeof session.token !== 'string' || !session.token) {
          return session?.kind === 'not_connected'
            ? { kind: 'not_connected', message: '学校会话不可用，没有提交。' }
            : { kind: 'failure', reason: 'session_failed', message: '暂时无法连接二课平台，没有提交。' };
        }
        if (signal?.aborted) return { kind: 'cancelled', started: false };
        if (generation !== epoch || plans.get(planId) !== plan) return { kind: 'expired', started: false };

        const preflight = await recheckPlan(context, session.token, plan, options);
        if (preflight) return preflight;
        const interrupted = started => {
          if (signal?.aborted) return { kind: 'cancelled', started };
          if (generation !== epoch || plans.get(planId) !== plan) return { kind: 'expired', started };
          if (plan.workCutoff !== null && clockMs() >= plan.workCutoff) return { kind: 'state_changed', reason: 'deadline', message: '作品提交已截止，未提交作品。' };
          if (clockMs() >= plan.expiresAt) return { kind: 'expired', started };
          return null;
        };
        const uploaded = retainExisting ? plan.original.attachments : [];
        let started = false;
        for (let index = 0; index < validated.files.length; index += 1) {
          const stop = interrupted(started);
          if (stop) return stop;
          if (plan.state !== 'executing') plan.state = 'executing';
          started = true;
          plan.requestSent = true;
          const file = validated.files[index];
          let upload;
          try {
            upload = await wire.upload(context, session.token, plan.itemId, file, wireOptions(signal));
          } catch {
            upload = { kind: 'uncertain' };
          }
          if (signal?.aborted) return { kind: 'cancelled', started: true };
          if (!upload || typeof upload !== 'object') {
            return {
              kind: 'uncertain',
              reason: 'upload_unknown',
              message: '附件上传结果不明确，未提交作品；请先核对平台状态，避免重复提交。'
            };
          }
          if (upload.kind !== 'ok') {
            if (upload.kind === 'rejected' || upload.kind === 'invalid') {
              return {
                kind: 'failed',
                reason: 'upload_rejected',
                message: '平台拒绝了附件上传，未提交作品。'
              };
            }
            if (upload.kind === 'failure') {
              return {
                kind: 'failed',
                reason: 'upload_failed',
                message: '附件上传失败，未提交作品。'
              };
            }
            return {
              kind: 'uncertain',
              reason: 'upload_uncertain',
              message: '附件上传结果不明确，未提交作品；请先核对平台状态，避免重复提交。'
            };
          }
          if (!isRelativeUploadUrl(upload.value)) {
            return {
              kind: 'failed',
              reason: 'invalid_upload_url',
              message: '附件上传返回的地址无效，未提交作品。'
            };
          }
          uploaded.push({
            attaName: file.filename,
            urls: upload.value,
            itemId: plan.itemId,
            sort: index
          });
        }
        const stop = interrupted(started);
        if (stop) return stop;
        const change = await recheckPlan(context, session.token, plan, options);
        if (change) return change;
        const cancelled = interrupted(started);
        if (cancelled) return cancelled;
        plan.state = 'executing';
        plan.worksName = name;
        plan.submission = {
          worksName: name,
          retainExisting,
          attachments: uploaded.map(item => ({ ...item }))
        };
        addDispatched = true;
        plan.requestSent = true;
        const payload = {
          itemId: plan.itemId,
          worksName: name,
          scItemWorks: uploaded.map(item => ({ ...item }))
        };
        let post;
        try {
          post = await wire.post(context, session.token, 'item/scItemWorks/add', payload, wireOptions(signal));
        } catch {
          post = { kind: 'uncertain' };
        }
        if (!post || typeof post !== 'object') post = { kind: 'uncertain' };
        if (post.kind === 'rejected' || post.kind === 'invalid') {
          return {
            kind: 'failed',
            accepted: false,
            reason: 'post_rejected',
            message: '二课平台拒绝了本次作品提交，未确认成功。'
          };
        }
        if (post.kind !== 'ok') {
          return {
            kind: 'uncertain',
            accepted: null,
            reason: 'post_uncertain',
            message: '提交结果暂未核实，请先在青春科大作品记录中核对，避免重复提交。'
          };
        }
        const verified = await verifyReadOnly(context, session.token, plan, options, signal, epoch);
        if (verified === 'verified') return { kind: 'verified', accepted: true };
        return {
          kind: 'reported',
          accepted: true,
          reason: verified === 'interrupted' ? 'verify_interrupted' : 'unverified',
          message: '二课平台已回复受理，尚未在官方作品记录中复查；请稍后核对状态，避免重复提交。'
        };
      });

      if (plans.get(planId) !== plan) {
        if (exec.kind === 'verified') {
          return failureResult('verified', {
            planId,
            itemId: plan.itemId,
            requestSent: plan.requestSent,
            accepted: true,
            verifiedAt: clockMs(),
            message: '已在青春科大作品记录中核实提交成功。'
          });
        }
        if (exec.kind === 'reported') {
          return failureResult('reported', {
            planId,
            itemId: plan.itemId,
            requestSent: plan.requestSent,
            accepted: true,
            ...(exec.reason ? { reason: exec.reason } : {}),
            message: '计划已失效；校方已回复受理，但尚未在官方作品记录中复查，请在青春科大作品记录中核对，避免重复提交。'
          });
        }
        if (exec.kind === 'uncertain' || addDispatched) {
          return failureResult('uncertain', {
            planId,
            itemId: plan.itemId,
            requestSent: plan.requestSent,
            accepted: exec.accepted ?? null,
            message: '计划已失效；提交结果未核实，请在青春科大作品记录中核对，避免重复提交。'
          });
        }
        if (exec.kind === 'state_changed' || exec.kind === 'failed') {
          return failureResult(exec.kind, {
            planId,
            itemId: plan.itemId,
            requestSent: plan.requestSent,
            ...(exec.reason ? { reason: exec.reason } : {}),
            message: exec.message
          });
        }
        if (exec.kind === 'cancelled' && exec.started) {
          return failureResult('cancelled', {
            planId,
            itemId: plan.itemId,
            requestSent: plan.requestSent,
            message: '提交已取消，作品未提交。'
          });
        }
        return failureResult('expired', {
          planId,
          itemId: plan.itemId,
          requestSent: plan.requestSent,
          message: '确认已失效，未继续提交。'
        });
      }

      if (exec.kind === 'verified') {
        markVerified(plan);
        return view(plan);
      }
      if (exec.kind === 'reported') {
        plan.state = 'reported';
        plan.accepted = true;
        plan.reason = exec.reason ?? 'unverified';
        plan.message = exec.message;
        return view(plan);
      }
      if (exec.kind === 'uncertain') {
        plan.state = 'uncertain';
        plan.accepted = exec.accepted ?? null;
        plan.reason = exec.reason ?? 'uncertain';
        plan.message = exec.message;
        return view(plan);
      }
      if (exec.kind === 'failed') {
        plan.state = 'failed';
        plan.accepted = exec.accepted ?? false;
        plan.reason = exec.reason ?? 'failed';
        plan.message = exec.message;
        return view(plan);
      }
      if (exec.kind === 'state_changed') {
        plan.state = 'state_changed';
        plan.accepted = false;
        plan.reason = exec.reason ?? 'state_changed';
        plan.message = exec.message;
        return view(plan);
      }
      if (exec.kind === 'invalid') {
        plan.reason = exec.reason ?? 'invalid';
        plan.message = exec.message;
        return failureResult('invalid', {
          planId,
          itemId: plan.itemId,
          reason: plan.reason,
          message: exec.message
        });
      }
      if (exec.kind === 'not_connected') {
        if (!plan.requestSent) {
          return failureResult('not_connected', {
            planId,
            itemId: plan.itemId,
            message: exec.message ?? '学校会话不可用，没有提交。'
          });
        }
        plan.state = 'uncertain';
        plan.accepted = null;
        plan.reason = 'session_lost';
        plan.message = '提交后会话不可用，请先在青春科大作品记录中核对，避免重复提交。';
        return view(plan);
      }
      if (exec.kind === 'failure') {
        if (!plan.requestSent) {
          plan.state = 'failed';
          plan.accepted = null;
          plan.reason = exec.reason ?? 'failure';
          plan.message = exec.message ?? '暂时无法连接二课平台，没有提交。';
          return view(plan);
        }
        plan.state = 'uncertain';
        plan.accepted = null;
        plan.reason = exec.reason ?? 'failure_after_write';
        plan.message = exec.message ?? '提交结果暂未核实，请先在青春科大作品记录中核对，避免重复提交。';
        return view(plan);
      }
      if (exec.kind === 'cancelled') {
        if (exec.started) {
          plan.state = 'cancelled';
          plan.accepted = null;
          plan.reason = 'cancelled';
          plan.message = '提交已取消，作品未提交；已上传的附件可能仍留在平台。';
          return view(plan);
        }
        return failureResult('cancelled', {
          planId,
          itemId: plan.itemId,
          message: '已取消提交，未写入任何内容。'
        });
      }
      if (exec.kind === 'expired') {
        if (exec.started) {
          plan.state = 'cancelled';
          plan.accepted = null;
          plan.reason = 'epoch_changed';
          plan.message = '学校账号或计划已失效，未继续提交作品。';
          return view(plan);
        }
        return failureResult('expired', {
          planId,
          itemId: plan.itemId,
          message: '确认已失效，未继续提交。'
        });
      }
      return failureResult('failure', {
        planId,
        itemId: plan.itemId,
        requestSent: plan.requestSent,
        message: '暂时无法完成作品提交，请稍后重试。'
      });
    } finally {
      plan.busy = false;
    }
  }

  function markVerified(plan) {
    plan.state = 'verified';
    plan.accepted = true;
    plan.verifiedAt = clockMs();
    plan.reason = null;
    plan.message = '已在青春科大作品记录中核实提交成功。';
  }

  async function status({ planId } = {}) {
    pruneExpired();
    if (typeof planId !== 'string' || !UUID_PATTERN.test(planId)) {
      return failureResult('invalid', {
        message: '请提供有效的二课作品提交计划编号。'
      });
    }
    const plan = plans.get(planId);
    if (!plan) {
      return failureResult('not_found', {
        planId,
        message: '找不到此二课作品提交计划，或计划已过期。'
      });
    }
    if ((plan.state !== 'uncertain' && plan.state !== 'reported') || plan.busy || !plan.submission) return view(plan);

    const epoch = generation;
    const res = await runWithContext(async (context) => {
      if (generation !== epoch || plans.get(planId) !== plan) return { kind: 'stale' };
      if (context !== plan.owner) return { kind: 'owner_mismatch' };
      if (typeof wire.obtainSession !== 'function') return { kind: 'failure' };
      const options = wireOptions();
      const session = await wire.obtainSession(context, options);
      if (session?.kind !== 'token' || typeof session.token !== 'string' || !session.token) {
        return { kind: 'failure' };
      }
      if (typeof wire.query !== 'function') return { kind: 'failure' };
      let query;
      try {
        query = await wire.query(context, session.token,
          `item/scItemWorks/queryByItemId/${plan.itemId}`, {},
          { ...options, allowArray: true });
      } catch {
        query = { kind: 'failure' };
      }
      if (query?.kind === 'ok' && matchesSubmission(parseWork(query.value, plan.itemId, true), plan)) {
        return { kind: 'verified' };
      }
      return { kind: 'unverified' };
    });

    if (plans.get(planId) !== plan) {
      return failureResult('not_found', {
        planId,
        message: '找不到此二课作品提交计划，或计划已过期。'
      });
    }
    if (res.kind === 'verified' && (plan.state === 'uncertain' || plan.state === 'reported')) markVerified(plan);
    return view(plan);
  }

  return Object.freeze({
    prepare,
    submit,
    status,
    clear() {
      generation += 1;
      plans.clear();
    }
  });
}
