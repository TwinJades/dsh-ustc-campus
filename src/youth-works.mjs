/**
 * Owner-confirmed second-classroom (二课) works submission.
 *
 * This is a desktop-only workflow.  The renderer captures files after the
 * person confirms the exact operation and passes them as frozen in-memory
 * objects; nothing is read from arbitrary paths, uploaded to another host or
 * kept after the submission settles.
 *
 * Lifecycle:
 *   1. `prepare({ itemId })` scans the signed-in owner's HaveSign list
 *      (`item/scParticipateItem/list`, queryCatelog=0) and freezes the
 *      project title and `attaType` extension allowlist in a plan.
 *   2. `submit({ planId, worksName, files }, signal)` re-reads the owner
 *      list, verifies that the project is still an initial work-submission
 *      item (`form=1`, `canSubmitWork=1`, `workStatus=0`,
 *      `examineStatus!=-3`) in the same browser context, then uploads the
 *      attachments sequentially and posts exactly one `item/scItemWorks/add`.
 *   3. The result is verified read-only with
 *      `item/scItemWorks/queryByItemId/<itemId>`.  An unknown write outcome
 *      becomes `uncertain` and is never retried; `status` can only read.
 *   4. `clear()` advances the epoch and drops all plans, cancelling work that
 *      has not written yet.  A plan is also bound to its preparing context.
 *
 * Outputs never contain access tokens, cookies, file contents or raw
 * upstream records.  Uploaded URLs and file names stay internal to the plan
 * so that `status` can verify them against the official record.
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

function isSetFlag(value) {
  return value === true || value === 1 || value === '1';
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

function currentWorkStatus(record) {
  return String(record?.workStatus);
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

function validateWorkRecord(record, itemId) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    return { ok: false, state: 'failure', reason: 'record_invalid', message: '作品项目记录无效。' };
  }
  if (cleanId(record.id ?? record.itemId ?? itemId) !== itemId) {
    return { ok: false, state: 'failure', reason: 'record_mismatch', message: '作品项目记录与请求不一致。' };
  }
  const title = cleanText(record.itemName ?? record.title, 200);
  const withTitle = title ? { title } : {};
  if (currentWorkStatus(record) === '1') {
    return {
      ok: false,
      state: 'already_submitted',
      reason: 'work_submitted',
      message: '该作品项目已提交作品，不会覆盖已提交作品。',
      ...withTitle
    };
  }
  if (String(record.form) !== '1') {
    return {
      ok: false,
      state: 'not_eligible',
      reason: 'not_work_form',
      message: '该项目不是作品提交类项目。',
      ...withTitle
    };
  }
  if (!isSetFlag(record.canSubmitWork)) {
    return {
      ok: false,
      state: 'not_eligible',
      reason: 'cannot_submit_work',
      message: '当前不可提交该项目的作品。',
      ...withTitle
    };
  }
  const status = currentWorkStatus(record);
  if (status !== '0') {
    return {
      ok: false,
      state: 'not_eligible',
      reason: 'work_not_initial',
      message: '该作品项目当前不是初始可提交状态。',
      ...withTitle
    };
  }
  if (String(record.examineStatus) === '-3' || /已取消|取消报名|已终止/.test(`${record.itemStatus_dictText ?? ''} ${record.applyStatus_dictText ?? ''}`)) {
    return {
      ok: false,
      state: 'not_eligible',
      reason: 'terminated',
      message: '该作品项目已终止，当前不可提交作品。',
      ...withTitle
    };
  }
  const extensions = normalizeExtensions(record.attaType);
  if (extensions.length === 0) {
    return {
      ok: false,
      state: 'not_eligible',
      reason: 'no_attachment_types',
      message: '该作品项目未提供可用的附件格式限制，无法安全提交。',
      ...withTitle
    };
  }
  if (!title) {
    return { ok: false, state: 'failure', reason: 'title_missing', message: '作品项目标题缺失，无法准备提交计划。' };
  }
  return { ok: true, title, extensions };
}

function attachmentListMatches(list, expected, itemId) {
  if (!Array.isArray(list) || list.length !== expected.length) return false;
  const used = new Set();
  for (const item of expected) {
    const index = list.findIndex((raw, position) => {
      if (used.has(position) || !raw || typeof raw !== 'object') return false;
      if (raw.attaName !== item.attaName || raw.urls !== item.urls) return false;
      if (raw.itemId != null && cleanId(raw.itemId) !== itemId) return false;
      return true;
    });
    if (index === -1) return false;
    used.add(index);
  }
  return true;
}

function sameWorksName(raw, expected) {
  return typeof raw === 'string' && raw.trim() === expected;
}

function matchesSubmission(result, itemId, worksName, attachments) {
  if (!Array.isArray(result)) return false;
  for (const row of result) {
    if (!row || typeof row !== 'object') continue;
    if (row.itemId != null && cleanId(row.itemId) !== itemId) continue;
    if (Array.isArray(row.scItemWorks)) {
      if (!sameWorksName(row.worksName, worksName)) continue;
      if (attachmentListMatches(row.scItemWorks, attachments, itemId)) return true;
      continue;
    }
    if (row.worksName != null || row.attaName != null || row.urls != null) {
      if (!sameWorksName(row.worksName, worksName)) continue;
      if (attachments.length === 1 && attachmentListMatches([row], attachments, itemId)) return true;
    }
  }
  // Some upstream builds flatten one attachment per array element, repeating
  // the works title on each row.  Require the title on every row so a bare
  // attachment list from another endpoint can never satisfy verification.
  if (result.length === attachments.length && result.length > 0
    && result.every(row => row && typeof row === 'object'
      && sameWorksName(row.worksName, worksName)
      && (row.itemId == null || cleanId(row.itemId) === itemId))) {
    return attachmentListMatches(result, attachments, itemId);
  }
  return false;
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
      if (plans.size > MAX_PLANS && !plan.busy && plan.state !== 'executing' && plan.state !== 'uncertain') {
        plans.delete(id);
      }
    }
  }

  function findActiveForItem(itemId) {
    for (const plan of plans.values()) {
      if (plan.itemId === itemId && (plan.state === 'ready' || plan.state === 'executing'
        || plan.state === 'uncertain' || plan.state === 'verified')) return plan;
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

  async function prepare({ itemId, channel } = {}) {
    pruneExpired();
    if (channel !== undefined && channel !== 'desktop') {
      return failureResult('channel_mismatch', {
        message: '作品提交仅支持在桌面端确认后执行。'
      });
    }
    const id = cleanId(itemId);
    if (!id) {
      return failureResult('invalid', {
        message: '请提供有效的二课作品项目 ID。'
      });
    }
    const existing = findActiveForItem(id);
    if (existing) return view(existing);

    const epoch = generation;
    const res = await runWithContext(async (context) => {
      const options = wireOptions();
      if (typeof wire.obtainSession !== 'function') return { kind: 'failure' };
      const session = await wire.obtainSession(context, options);
      if (session?.kind !== 'token' || typeof session.token !== 'string' || !session.token) {
        return { kind: session?.kind === 'not_connected' ? 'not_connected' : 'failure' };
      }
      const found = await readOwnRecord(context, session.token, id, options);
      if (found.kind !== 'ok') return found;
      if (!found.record) {
        return {
          kind: 'blocked',
          state: 'not_found',
          reason: 'not_in_own_list',
          message: '未在本人已参与项目中找到该作品项目。'
        };
      }
      const check = validateWorkRecord(found.record, id);
      if (!check.ok) return { kind: 'blocked', ...check };
      return {
        kind: 'ok',
        context,
        title: check.title,
        extensions: check.extensions
      };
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
    if (res.kind === 'blocked') {
      return failureResult(res.state, {
        itemId: id,
        ...(res.title ? { title: res.title } : {}),
        ...(res.reason ? { reason: res.reason } : {}),
        message: res.message
      });
    }

    const latest = findActiveForItem(id);
    if (latest) return view(latest);
    const t = clockMs();
    const plan = {
      planId: randomUUID(),
      state: 'ready',
      owner: res.context,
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
    const submission = plan.submission;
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
      if (res?.kind === 'ok' && matchesSubmission(res.value, plan.itemId,
        submission.worksName, submission.attachments)) return 'verified';
    }
    return 'uncertain';
  }

  async function submit({ planId, worksName, files, channel } = {}, signal) {
    pruneExpired();
    if (channel !== undefined && channel !== 'desktop') {
      return failureResult('channel_mismatch', {
        planId: typeof planId === 'string' ? planId : undefined,
        message: '作品提交仅支持在桌面端确认后执行。'
      });
    }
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
    const validated = validateFiles(files, plan.extensions);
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

        const preflight = await readOwnRecord(context, session.token, plan.itemId, options);
        if (preflight.kind === 'not_connected') {
          return { kind: 'not_connected', message: '学校会话不可用，没有提交。' };
        }
        if (preflight.kind !== 'ok') {
          return { kind: 'failure', reason: 'status_unavailable', message: '暂时无法核实作品项目状态，没有提交。' };
        }
        if (!preflight.record) {
          return {
            kind: 'state_changed',
            reason: 'not_in_own_list',
            message: '该作品项目已不在本人已参与项目列表中，未提交作品。'
          };
        }
        const initial = validateWorkRecord(preflight.record, plan.itemId);
        if (!initial.ok) {
          if (initial.state === 'failure') {
            return { kind: 'failure', reason: initial.reason, message: initial.message };
          }
          return {
            kind: 'state_changed',
            reason: initial.reason ?? initial.state,
            message: initial.state === 'already_submitted'
              ? '该作品项目已提交作品，不会覆盖已提交作品。'
              : initial.message
          };
        }
        if (initial.title !== plan.title) {
          return {
            kind: 'state_changed',
            reason: 'title_changed',
            message: '作品项目信息已变化，请重新准备。'
          };
        }
        if (!sameExtensions(initial.extensions, plan.extensions)) {
          return {
            kind: 'state_changed',
            reason: 'format_changed',
            message: '作品附件格式限制已变化，请重新准备。'
          };
        }
        const revalidated = validateFiles(files, initial.extensions);
        if (!revalidated.ok) {
          return { kind: 'invalid', reason: revalidated.reason, message: revalidated.message };
        }
        if (signal?.aborted) return { kind: 'cancelled', started: false };
        if (generation !== epoch || plans.get(planId) !== plan) return { kind: 'expired', started: false };

        if (typeof wire.upload !== 'function') {
          return { kind: 'failure', reason: 'upload_unavailable', message: '当前版本缺少作品上传能力，未提交。' };
        }
        const uploaded = [];
        let started = false;
        for (let index = 0; index < revalidated.files.length; index += 1) {
          if (signal?.aborted) return { kind: 'cancelled', started };
          if (generation !== epoch || plans.get(planId) !== plan) return { kind: 'expired', started };
          if (plan.state !== 'executing') plan.state = 'executing';
          started = true;
          plan.requestSent = true;
          const file = revalidated.files[index];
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
        if (signal?.aborted) return { kind: 'cancelled', started: true };
        if (generation !== epoch || plans.get(planId) !== plan) return { kind: 'expired', started: true };

        // Re-read status, permissions and format once more immediately before
        // the final write so a concurrent submission or format change cannot
        // be overwritten by this plan.
        const recheck = await readOwnRecord(context, session.token, plan.itemId, options);
        if (recheck.kind === 'not_connected' || recheck.kind === 'failure') {
          return {
            kind: 'uncertain',
            reason: 'status_unconfirmed',
            message: '提交前无法再次核实作品项目状态，未提交作品；请先核对平台状态。'
          };
        }
        if (!recheck.record) {
          return {
            kind: 'state_changed',
            reason: 'not_in_own_list',
            message: '该作品项目已不在本人已参与项目列表中，未提交作品。'
          };
        }
        const latest = validateWorkRecord(recheck.record, plan.itemId);
        if (!latest.ok) {
          if (latest.state === 'failure') {
            return {
              kind: 'uncertain',
              reason: latest.reason,
              message: '提交前无法核实作品项目状态，未提交作品；请先核对平台状态。'
            };
          }
          return {
            kind: 'state_changed',
            reason: latest.reason ?? latest.state,
            message: latest.state === 'already_submitted'
              ? '该作品项目已提交作品，不会覆盖已提交作品。'
              : latest.message
          };
        }
        if (latest.title !== plan.title) {
          return { kind: 'state_changed', reason: 'title_changed', message: '作品项目信息已变化，请重新准备。' };
        }
        if (!sameExtensions(latest.extensions, plan.extensions)) {
          return { kind: 'state_changed', reason: 'format_changed', message: '作品附件格式限制已变化，请重新准备。' };
        }
        if (signal?.aborted) return { kind: 'cancelled', started: true };
        if (generation !== epoch || plans.get(planId) !== plan) return { kind: 'expired', started: true };

        plan.worksName = name;
        plan.submission = {
          worksName: name,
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
          kind: 'uncertain',
          accepted: true,
          reason: verified === 'interrupted' ? 'verify_interrupted' : 'unverified',
          message: '请求已受理，尚未在官方作品记录中核实；请稍后核对状态，避免重复提交。'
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
        plan.state = 'verified';
        plan.accepted = true;
        plan.verifiedAt = clockMs();
        plan.reason = null;
        plan.message = '已向青春科大提交作品，并在官方作品记录中核实。';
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
    if (plan.state !== 'uncertain' || plan.busy || !plan.submission) return view(plan);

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
      if (query?.kind === 'ok' && matchesSubmission(query.value, plan.itemId,
        plan.submission.worksName, plan.submission.attachments)) {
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
    if (res.kind === 'verified') {
      plan.state = 'verified';
      plan.accepted = true;
      plan.verifiedAt = clockMs();
      plan.reason = null;
      plan.message = '已在青春科大作品记录中核实提交成功。';
    }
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
