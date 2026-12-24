import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { BbError, submittedEpoch } from './bb.mjs';

const TTL = 30 * 60_000;
const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
const MAX_COMMENT_CHARS = 10_000;
const ID_PATTERN = /^_?\d+(?:_\d+)?$/;
const REVIEW_URL_PATTERN = /^https:\/\/(?:www\.)?bb\.ustc\.edu\.cn\/webapps\/assignment\/uploadAssignment\?/;
const DURABLE_VERSION = 1;
const DURABLE_FILE = 'bb-submissions.json';
const MAX_DURABLE_BYTES = 256 * 1024;
const MAX_DURABLE_ROWS = 128;
const STAGED_MESSAGE = '尚未提交。请在桌面校园页核对并确认本次提交。';

function requireValue(condition, message, code = 'invalid_input') {
  if (!condition) throw new BbError(message, code);
}

function sha256(data) {
  return createHash('sha256').update(data).digest('hex');
}

function cleanText(value, max = 300) {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

function boundedText(value, max, label) {
  requireValue(typeof value === 'string' && value.length <= max, `${label}格式无效。`);
  return value;
}

function requireId(value, label) {
  requireValue(typeof value === 'string' && ID_PATTERN.test(value), `请使用有效的 BB ${label} ID。`);
}

function safeMessage(error, fallback = '未提交。') {
  const text = error instanceof BbError || error?.state === 'stopped_before_write' || error?.state === 'rejected'
    ? error.message : fallback;
  return cleanText(text, 300) || fallback;
}

function safeAssignment(info) {
  if (!info || typeof info !== 'object') return null;
  const courseId = typeof info.courseId === 'string' && ID_PATTERN.test(info.courseId) ? info.courseId : null;
  const contentId = typeof info.contentId === 'string' && ID_PATTERN.test(info.contentId) ? info.contentId : null;
  if (!courseId || !contentId) return null;
  const reviewUrl = typeof info.reviewUrl === 'string' && REVIEW_URL_PATTERN.test(info.reviewUrl) ? info.reviewUrl : null;
  return { courseId, contentId, title: cleanText(info.title, 300), reviewUrl };
}

function persistedAssignment(raw, courseId, contentId) {
  const title = cleanText(raw?.title, 300);
  const reviewUrl = typeof raw?.reviewUrl === 'string' && raw.reviewUrl.length <= 500
    && REVIEW_URL_PATTERN.test(raw.reviewUrl) && !/[\u0000-\u001f\u007f]/.test(raw.reviewUrl)
    ? raw.reviewUrl : null;
  return { courseId, contentId, title, reviewUrl };
}

function assignmentSignature(info) {
  return JSON.stringify({
    courseId: info?.courseId ?? null,
    contentId: info?.contentId ?? null,
    title: cleanText(info?.title, 300),
    reviewUrl: info?.reviewUrl ?? null,
    pageKind: info?.pageKind ?? null,
    submissionState: info?.submissionState ?? null,
    dueAt: info?.dueAt ?? null,
    uploadSupported: info?.uploadSupported === true,
    attemptTimeText: info?.attemptTimeText ?? null,
    attachmentCount: info?.attachmentCount ?? 0,
    attachmentNames: Array.isArray(info?.attachmentNames) ? info.attachmentNames : null
  });
}

function attemptBaseline(info) {
  const history = info?.pageKind === 'submission_history'
    || info?.submissionState === 'historical_attempt_present';
  return {
    history,
    attemptTimeText: history ? (typeof info?.attemptTimeText === 'string' ? cleanText(info.attemptTimeText, 200) : null) : null
  };
}

function attachmentDigest(names) {
  return sha256(JSON.stringify(names.map(name => cleanText(name)).sort()));
}

function historyConfirmed(info, previous) {
  if (!info || info.pageKind !== 'submission_history'
    || info.submissionState !== 'historical_attempt_present') return false;
  if (info.continueControlPresent || info.attachmentNamesTruncated) return false;
  if (previous?.attachments && (!Array.isArray(info.attachmentNames)
    || attachmentDigest(info.attachmentNames) !== previous.attachments)) return false;
  if (!previous || previous.history !== true) return true;
  const before = typeof previous.attemptTimeText === 'string' ? previous.attemptTimeText : null;
  const after = typeof info.attemptTimeText === 'string' ? cleanText(info.attemptTimeText, 200) : null;
  if (!before || !after || after === before) return false;
  const beforeEpoch = submittedEpoch(before);
  const afterEpoch = submittedEpoch(after);
  if (beforeEpoch === null || afterEpoch === null || afterEpoch <= beforeEpoch) return false;
  return true;
}

function isLate(info, nowMs) {
  return Boolean(info?.dueAt && nowMs > Date.parse(info.dueAt));
}

function resubmitEffectFor(info, resubmit) {
  const previous = info?.pageKind === 'submission_history'
    || info?.submissionState === 'historical_attempt_present';
  if (previous) {
    if (resubmit === true) {
      return {
        previousAttemptPresent: true,
        createsNewAttempt: true,
        message: '将创建新的提交尝试，原提交记录仍保留在 Blackboard 历史中。'
      };
    }
    if (resubmit === false) {
      return {
        previousAttemptPresent: true,
        createsNewAttempt: false,
        message: '该作业已有提交记录；未指定重交时不能提交。'
      };
    }
    return {
      previousAttemptPresent: true,
      createsNewAttempt: null,
      message: '该作业已有提交记录；勾选明确重交将创建新的提交尝试，原提交记录仍保留。'
    };
  }
  return {
    previousAttemptPresent: false,
    createsNewAttempt: resubmit === true,
    message: '首次提交，将创建新的提交记录。'
  };
}

function buildPreview({ account, info, comment, files, totalBytes, resubmit, allowLate, late }) {
  const warnings = [];
  if (late) warnings.push('已过截止时间，本次将按迟交提交。');
  const effect = resubmitEffectFor(info, resubmit);
  return {
    account,
    assignment: safeAssignment(info),
    dueAt: info.dueAt ?? null,
    dueText: Array.isArray(info.dueText) ? info.dueText.slice(0, 4).map((line) => cleanText(line, 300)) : [],
    comment,
    attachments: files.map(({ filename, sizeBytes }) => ({ filename, sizeBytes })),
    totalBytes,
    resubmit: resubmit === true,
    allowLate: allowLate === true,
    resubmitEffect: effect,
    warnings
  };
}

function manualAssignment(info, account) {
  return {
    ...safeAssignment(info),
    account,
    dueAt: info.dueAt ?? null,
    dueText: Array.isArray(info.dueText) ? info.dueText.slice(0, 4).map((line) => cleanText(line, 300)) : [],
    resubmitEffect: resubmitEffectFor(info, null),
    uploadSupported: info.uploadSupported === true,
    pageKind: info.pageKind ?? null,
    submissionState: info.submissionState ?? null
  };
}

function readLocalFiles(filePaths, { withData = false } = {}) {
  if (!Array.isArray(filePaths) || filePaths.length < 1 || filePaths.length > 10) {
    throw new BbError('请提供 1–10 个本机文件路径。');
  }
  const files = [];
  const names = new Set();
  let totalBytes = 0;
  for (const raw of filePaths) {
    if (typeof raw !== 'string' || !raw.trim() || raw.trim().length > 500) {
      throw new BbError('文件路径格式无效。');
    }
    const trimmed = raw.trim();
    if (!isAbsolute(trimmed) || (process.platform === 'win32' && !/^[A-Za-z]:[\\/]/.test(trimmed))) {
      throw new BbError('请选择本机文件的完整绝对路径。');
    }
    const full = resolve(trimmed);
    const name = basename(full);
    let st;
    try {
      st = lstatSync(full);
    } catch {
      throw new BbError(`找不到本机文件：${name}`);
    }
    if (!st.isFile() || name.length > 125 || /[\\\r\n\u202a-\u202e\u2066-\u2069]/u.test(name)) {
      throw new BbError(`不是有效文件：${name}`);
    }
    if (st.size <= 0) {
      throw new BbError(`文件为空，无法提交：${name}`);
    }
    totalBytes += st.size;
    if (totalBytes > MAX_UPLOAD_BYTES) {
      throw new BbError('附件总大小不能超过 50 MiB。');
    }
    const key = name.toLowerCase();
    if (names.has(key)) {
      throw new BbError(`附件文件名重复，请重命名后再交：${name}`);
    }
    names.add(key);
    let data;
    try {
      data = readFileSync(full);
    } catch {
      throw new BbError(`无法读取本机文件：${name}`);
    }
    if (data.length !== st.size || data.length <= 0) {
      throw new BbError(`本机文件在读取时发生变化：${name}`);
    }
    files.push({
      path: full,
      filename: name,
      sizeBytes: data.length,
      sha256: sha256(data),
      ...(withData ? { data } : {})
    });
  }
  return { files, totalBytes };
}

function verifyAttachmentFiles(paths, expected) {
  let loaded;
  try {
    loaded = readLocalFiles(paths, { withData: true });
  } catch {
    throw new BbError('附件已变化或无法读取，请重新发起并确认。', 'changed');
  }
  const actualMeta = loaded.files.map(({ filename, sizeBytes, sha256 }) => ({ filename, sizeBytes, sha256 }));
  const expectedMeta = expected.map(({ filename, sizeBytes, sha256 }) => ({ filename, sizeBytes, sha256 }));
  if (JSON.stringify(actualMeta) !== JSON.stringify(expectedMeta)) {
    throw new BbError('附件内容已变化，请重新发起并确认。', 'changed');
  }
  return loaded.files.map(({ filename, data }) => ({ filename, data }));
}

function checkAssignmentForSubmit(info, { resubmit, allowLate, nowMs }) {
  if (info?.pageKind === 'upload_form_draft') {
    throw new BbError('页面存在未提交草稿或已有作答，不能自动覆盖；请先在 Blackboard 核对。', 'state_mismatch');
  }
  const history = info?.pageKind === 'submission_history'
    || info?.submissionState === 'historical_attempt_present';
  if (!history) {
    requireValue(info?.pageKind === 'upload_form' && info?.submissionState === 'not_submitted',
      '该作业页面状态暂未核实，不能自动提交。', 'unsupported_assignment');
    requireValue(info?.uploadSupported === true,
      '该作业页面暂不支持已验证的附件上传。', 'unsupported_assignment');
  }
  requireValue(history === resubmit,
    '已有提交请指定重交；首次提交不能使用重交模式。', 'state_mismatch');
  requireValue(allowLate || !isLate(info, nowMs),
    '已过截止时间，迟交请指定 allowLate。', 'late');
}

function lockKey(courseId, contentId) {
  return `${courseId}:${contentId}`;
}

function rowKey(owner, courseId, contentId) {
  return `${owner}\u0000${courseId}\u0000${contentId}`;
}

function validOwner(value) {
  return typeof value === 'string' && value.length <= 200 && !/[\u0000-\u001f\u007f]/.test(value) ? value : null;
}

function restoreDurableRow(raw, rowKeyFor) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const owner = validOwner(raw.owner ?? '');
  if (owner === null) return null;
  const courseId = typeof raw.courseId === 'string' && ID_PATTERN.test(raw.courseId) ? raw.courseId : null;
  const contentId = typeof raw.contentId === 'string' && ID_PATTERN.test(raw.contentId) ? raw.contentId : null;
  if (!courseId || !contentId) return null;
  const state = raw.state === 'reported' ? 'reported'
    : (raw.state === 'executing' || raw.state === 'uncertain' ? 'uncertain' : null);
  if (!state) return null;
  const previous = raw.previousAttempt && typeof raw.previousAttempt === 'object'
    ? {
      history: raw.previousAttempt.history === true,
      attachments: raw.previousAttempt.attachments,
      attemptTimeText: typeof raw.previousAttempt.attemptTimeText === 'string'
        ? cleanText(raw.previousAttempt.attemptTimeText, 200) : null
    }
    : { history: false, attemptTimeText: null };
  const entry = {
    owner,
    courseId,
    contentId,
    state,
    assignment: persistedAssignment(raw.assignment, courseId, contentId),
    previousAttempt: previous,
    updatedAt: Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0
  };
  return { key: rowKeyFor(owner, courseId, contentId), entry };
}

function createUnknownStore(dataDir, clock) {
  const file = typeof dataDir === 'string' && dataDir.trim() ? join(dataDir, DURABLE_FILE) : null;
  const rows = new Map();
  let unreadable = false;

  if (file) {
    try {
      const info = statSync(file);
      if (!info.isFile() || info.size > MAX_DURABLE_BYTES) {
        unreadable = true;
      } else {
        const parsed = JSON.parse(readFileSync(file, 'utf8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)
          || parsed.version !== DURABLE_VERSION || !Array.isArray(parsed.rows)
          || parsed.rows.length > MAX_DURABLE_ROWS) {
          unreadable = true;
        } else {
          for (const raw of parsed.rows) {
            const restored = restoreDurableRow(raw, rowKey);
            // Any unreadable entry may hide a previous send: fail closed.
            if (!restored) { unreadable = true; rows.clear(); break; }
            rows.set(restored.key, restored.entry);
          }
        }
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') unreadable = true;
    }
  }

  function sync() {
    if (!file) return true;
    if (unreadable) return false;
    const list = Array.from(rows.values()).filter((row) => row.state === 'executing' || row.state === 'uncertain' || row.state === 'reported');
    if (list.length > MAX_DURABLE_ROWS) return false;
    let temporary = null;
    try {
      mkdirSync(dirname(file), { recursive: true });
      temporary = `${file}.tmp-${process.pid}-${Date.now()}-${randomBytes(4).toString('hex')}`;
      writeFileSync(temporary, JSON.stringify({ version: DURABLE_VERSION, rows: list }), {
        encoding: 'utf8',
        mode: 0o600,
        flag: 'wx',
        flush: true
      });
      renameSync(temporary, file);
      return true;
    } catch {
      if (temporary) {
        try { unlinkSync(temporary); } catch { /* best effort */ }
      }
      return false;
    }
  }

  return {
    unreadable: () => unreadable,
    get(owner, courseId, contentId) {
      return rows.get(rowKey(owner, courseId, contentId)) ?? null;
    },
    markExecuting({ owner, courseId, contentId, assignment, previousAttempt }) {
      const key = rowKey(owner, courseId, contentId);
      const previous = rows.get(key) ?? null;
      const entry = {
        owner,
        courseId,
        contentId,
        state: 'executing',
        assignment: persistedAssignment(assignment, courseId, contentId),
        previousAttempt: {
          history: previousAttempt?.history === true,
          attachments: previousAttempt.attachments,
          attemptTimeText: previousAttempt?.history === true && typeof previousAttempt.attemptTimeText === 'string'
            ? cleanText(previousAttempt.attemptTimeText, 200) : null
        },
        updatedAt: clock()
      };
      rows.set(key, entry);
      if (!sync()) {
        if (previous) rows.set(key, previous); else rows.delete(key);
        return false;
      }
      return true;
    },
    markUncertain(owner, courseId, contentId) {
      const key = rowKey(owner, courseId, contentId);
      const row = rows.get(key);
      if (!row) return true;
      const next = { ...row, state: 'uncertain', updatedAt: clock() };
      rows.set(key, next);
      if (!sync()) {
        // The earlier executing marker (if any) already suppresses a resend.
        return false;
      }
      return true;
    },
    markReported(owner, courseId, contentId) {
      const key = rowKey(owner, courseId, contentId);
      const row = rows.get(key);
      if (!row) return true;
      const next = { ...row, state: 'reported', updatedAt: clock() };
      rows.set(key, next);
      if (!sync()) {
        // The earlier executing marker (if any) already suppresses a resend.
        return false;
      }
      return true;
    },
    remove(owner, courseId, contentId) {
      const key = rowKey(owner, courseId, contentId);
      const row = rows.get(key);
      if (!row) return true;
      if (!file) {
        rows.delete(key);
        return true;
      }
      rows.delete(key);
      if (!sync()) {
        rows.set(key, row);
        return false;
      }
      return true;
    }
  };
}

export function createBbActions({ bb, dataDir = null, now = Date.now, owner = () => '', accountLabel = () => '' } = {}) {
  const clock = typeof now === 'function' ? now : Date.now;
  const store = createUnknownStore(dataDir, clock);
  // A manual/direct draft holds only the target and safe preview metadata;
  // attachment content is never copied to disk or kept in the draft row.
  const links = new Map();
  const sending = new Set();
  let generation = 0;

  const ownerKey = () => validOwner(owner());
  const accountLabelValue = () => {
    try {
      const value = typeof accountLabel === 'function' ? accountLabel() : '';
      return cleanText(value, 200) || '当前学校账号';
    } catch { return '当前学校账号'; }
  };

  function prune() {
    const current = clock();
    const currentOwner = ownerKey();
    for (const [id, row] of links) {
      if (row.busy) continue;
      if (current >= row.expires || row.owner !== currentOwner) links.delete(id);
    }
  }

  function consumePending(currentOwner, courseId, contentId) {
    for (const [id, row] of links) {
      if (row.busy) continue;
      if (row.owner === currentOwner && row.courseId === courseId && row.contentId === contentId) {
        links.delete(id);
      }
    }
  }

  function challengeMatches(input, expected) {
    if (typeof input !== 'string' || typeof expected !== 'string' || input.length !== expected.length) return false;
    const a = Buffer.from(input, 'utf8');
    const b = Buffer.from(expected, 'utf8');
    return a.length === b.length && timingSafeEqual(a, b);
  }

  async function reconcileUnknown(row, { clearOnNotSubmitted, ownerAtStart, epoch }) {
    const fallback = safeAssignment(row.assignment) ?? {
      courseId: row.courseId, contentId: row.contentId, title: cleanText(row.assignment?.title, 300), reviewUrl: null
    };
    const pending = row.state === 'reported' ? 'reported' : 'uncertain';
    const reported = pending === 'reported';
    let info;
    try {
      info = await bb.inspectAssignment({ courseId: row.courseId, contentId: row.contentId, includeAttachmentNames: true });
    } catch {
      return {
        state: pending,
        message: reported
          ? '提交请求已收到校方回复，但暂时无法读取官方记录；请先打开 Blackboard 核对，不要重复提交。'
          : '提交结果不确定，且暂时无法读取官方记录；请先打开 Blackboard 核对，不要重复提交。',
        assignment: fallback
      };
    }
    const assignment = safeAssignment(info) ?? fallback;
    if (epoch !== generation || ownerKey() !== ownerAtStart) {
      return {
        state: pending,
        message: reported
          ? '提交请求已收到校方回复（学校账号或会话已变化），尚未回读官方记录；请先在 Blackboard 官方记录中核对。'
          : '提交结果未核实（学校账号或会话已变化）；请先在 Blackboard 官方记录中核对。',
        assignment
      };
    }
    if (historyConfirmed(info, row.previousAttempt)) {
      store.remove(row.owner, row.courseId, row.contentId);
      return { state: 'submitted', message: '已在 Blackboard 官方提交记录中核对到本次提交。', assignment };
    }
    if (info.pageKind === 'submission_history' || info.submissionState === 'historical_attempt_present') {
      // An old history page alone is not proof that this resubmission was sent.
      return {
        state: pending,
        message: reported
          ? '校方已回复受理，但官方记录中的提交历史尚未确认是本次提交；请先在 Blackboard 核对官方记录，不要重复提交。'
          : '官方记录中的提交历史无法确认是本次提交；请先在 Blackboard 核对官方记录，不要重复提交。',
        assignment
      };
    }
    if (info.pageKind === 'upload_form' && info.submissionState === 'not_submitted') {
      if (reported) {
        return {
          state: 'reported',
          message: '校方已回复受理，但官方记录暂未显示本次提交；请先在 Blackboard 核对，不要重复提交。',
          assignment
        };
      }
      if (clearOnNotSubmitted) store.remove(row.owner, row.courseId, row.contentId);
      return {
        state: 'uncertain',
        message: '上次提交结果未核实；官方记录暂未显示本次提交。请先在 Blackboard 核对，如确认未提交，请由本人重新发起并确认。',
        assignment
      };
    }
    return {
      state: pending,
      message: reported
        ? '校方已回复受理，但官方提交记录尚未确认本次提交；请先在 Blackboard 官方记录中核对，不要重复提交。'
        : '提交结果仍不确定；请先在 Blackboard 官方记录中核对，不要重复提交。',
      assignment
    };
  }

  async function executeWrite({ owner: writeOwner, epoch, expires, assignment, previousAttempt, files, comment, resubmit, allowLate, signal, snapshot }) {
    let markerWritten = false;
    previousAttempt = { ...previousAttempt, attachments: attachmentDigest(files.map(f => f.filename)) };
    const beforePost = () => {
      requireValue(epoch === generation && ownerKey() === writeOwner && clock() < expires && !signal?.aborted,
        '确认已失效，请重新发起。');
      if (store.unreadable()) {
        throw new BbError('无法读取本机提交记录，已停止，没有提交。', 'storage');
      }
      if (!store.markExecuting({
        owner: writeOwner,
        courseId: assignment.courseId,
        contentId: assignment.contentId,
        assignment,
        previousAttempt
      })) {
        throw new BbError('无法保存本次提交状态，已停止，没有提交。', 'storage');
      }
      markerWritten = true;
    };
    let result;
    try {
      result = await bb.submitAssignment({
        courseId: assignment.courseId,
        contentId: assignment.contentId,
        files,
        comment,
        resubmit,
        allowLate
      }, signal, { beforePost, checkPreview: info => assignmentSignature(info) === snapshot });
    } catch (error) {
      if (!markerWritten) {
        return {
          state: 'stopped_before_write',
          message: safeMessage(error, '提交前核对失败，没有提交。'),
          assignment
        };
      }
      store.markUncertain(writeOwner, assignment.courseId, assignment.contentId);
      return {
        state: 'uncertain',
        message: '提交请求可能已发出，结果不明；请先在 Blackboard 官方记录中核对，不要重复提交。',
        assignment
      };
    }
    const resultAssignment = safeAssignment(result?.assignment) ?? assignment;
    if (result?.state === 'stopped_before_write') {
      if (markerWritten) store.remove(writeOwner, assignment.courseId, assignment.contentId);
      return {
        state: 'stopped_before_write',
        message: safeMessage(result, '提交请求未发出，没有提交。'),
        assignment: resultAssignment
      };
    }
    if (result?.state === 'rejected') {
      if (markerWritten) store.remove(writeOwner, assignment.courseId, assignment.contentId);
      return {
        state: 'rejected',
        message: safeMessage(result, 'Blackboard 拒绝了本次提交。'),
        assignment: resultAssignment
      };
    }
    if (result?.state === 'uncertain') {
      store.markUncertain(writeOwner, assignment.courseId, assignment.contentId);
      return {
        state: 'uncertain',
        message: '提交请求已发出但结果不明；请先在 Blackboard 官方记录中核对，不要重复提交。',
        assignment: resultAssignment
      };
    }
    if (result?.state === 'submitted') {
      if (epoch !== generation || ownerKey() !== writeOwner) {
        store.markReported(writeOwner, assignment.courseId, assignment.contentId);
        return {
          state: 'reported',
          message: '提交请求已收到校方回复（学校账号或会话已变化），尚未回读官方记录；请先在 Blackboard 官方记录中核对。',
          assignment: resultAssignment
        };
      }
      let after;
      try {
        after = await bb.inspectAssignment({
          courseId: assignment.courseId,
          contentId: assignment.contentId,
          includeAttachmentNames: true
        });
      } catch {
        store.markReported(writeOwner, assignment.courseId, assignment.contentId);
        return {
          state: 'reported',
          message: '提交请求已收到校方回复，但暂时无法回读官方记录；请先在 Blackboard 核对，不要重复提交。',
          assignment: resultAssignment
        };
      }
      if (epoch !== generation || ownerKey() !== writeOwner) {
        store.markReported(writeOwner, assignment.courseId, assignment.contentId);
        return {
          state: 'reported',
          message: '提交请求已收到校方回复（学校账号或会话已变化），尚未回读官方记录；请先在 Blackboard 官方记录中核对。',
          assignment: safeAssignment(after) ?? resultAssignment
        };
      }
      const afterAssignment = safeAssignment(after) ?? resultAssignment;
      if (historyConfirmed(after, previousAttempt)) {
        store.remove(writeOwner, assignment.courseId, assignment.contentId);
        return {
          state: 'submitted',
          message: '已向 Blackboard 提交，并已在官方提交记录中核对。',
          assignment: afterAssignment
        };
      }
      store.markReported(writeOwner, assignment.courseId, assignment.contentId);
      return {
        state: 'reported',
        message: '提交请求已收到校方回复，但官方提交记录尚未确认本次提交；请先在 Blackboard 核对，不要重复提交。',
        assignment: afterAssignment
      };
    }
    store.markUncertain(writeOwner, assignment.courseId, assignment.contentId);
    return {
      state: 'uncertain',
      message: '未收到明确的提交结果；请先在 Blackboard 官方记录中核对，不要重复提交。',
      assignment: resultAssignment
    };
  }

  async function request({ courseId, contentId } = {}) {
    const epoch = generation;
    const ownerAtStart = ownerKey();
    requireValue(ownerAtStart !== null, '请先登录学校账号。');
    const info = await bb.inspectAssignment({ courseId, contentId, includeAttachmentNames: true });
    if (epoch !== generation || ownerKey() !== ownerAtStart) {
      throw new BbError('学校账号已切换，请重新查找作业。');
    }
    prune();
    const assignment = manualAssignment(info, accountLabelValue());
    const id = randomUUID();
    links.set(id, {
      id,
      kind: 'manual',
      owner: ownerAtStart,
      courseId,
      contentId,
      assignment,
      snapshot: assignmentSignature(info),
      baseline: attemptBaseline(info),
      busy: false,
      expires: clock() + TTL
    });
    return { id, assignment, state: 'awaiting_materials', message: '请打开校园页选择附件并提交。' };
  }

  async function finishDraft(kind, input, signal) {
    prune();
    const { id, challenge, decision } = input;
    const row = links.get(id);
    requireValue(row && !row.busy, '作业链接已失效或正在提交。');
    requireValue(row.kind === kind, '请在对应的桌面核对页确认此提交请求。');
    if (kind === 'direct') {
      requireValue(decision === 'approve' || decision === 'reject', '请选择确认或拒绝提交。');
      requireValue(challengeMatches(challenge, row.challenge), '核对凭据无效，未提交。');
    }
    const { courseId, contentId, owner: ownerAtStart, assignment } = row;
    const key = lockKey(courseId, contentId);
    requireValue(!sending.has(key), '该作业正在提交。');
    const epoch = generation;
    consumePending(ownerAtStart, courseId, contentId);
    const stopped = message => ({ state: 'stopped_before_write', message, assignment: safeAssignment(assignment) });
    if (signal?.aborted || (kind === 'direct' && decision === 'reject')) return stopped('已取消，没有提交。');
    if (store.unreadable()) return stopped('无法读取本机提交记录，已暂停提交；请先核对 Blackboard 官方记录。');
    sending.add(key);
    try {
      const marker = store.get(ownerAtStart, courseId, contentId);
      if (marker) return await reconcileUnknown(marker, { clearOnNotSubmitted: true, ownerAtStart, epoch });
      let info;
      try {
        info = await bb.inspectAssignment({ courseId, contentId, includeAttachmentNames: true });
      } catch {
        return stopped('无法重新核对作业信息，没有提交。');
      }
      if (epoch !== generation || ownerKey() !== ownerAtStart || clock() >= row.expires || signal?.aborted) {
        return stopped('核对已过期或账号已变化，请重新发起。');
      }
      if (assignmentSignature(info) !== row.snapshot) return stopped('作业信息已变化，请重新发起并确认。');
      const { comment = '', resubmit = false, allowLate = false } = kind === 'direct' ? row : input;
      let files = input.files;
      try {
        checkAssignmentForSubmit(info, { resubmit, allowLate, nowMs: clock() });
        if (kind === 'direct') files = verifyAttachmentFiles(row.paths, row.expected);
      } catch (error) {
        return stopped(safeMessage(error));
      }
      return await executeWrite({ owner: ownerAtStart, epoch, expires: row.expires, snapshot: row.snapshot,
        assignment: safeAssignment(info), previousAttempt: row.baseline, files, comment, resubmit, allowLate, signal });
    } finally {
      sending.delete(key);
    }
  }

  async function submitDirect(data = {}, signal, approve) {
    const {
      courseId,
      contentId,
      filePaths,
      comment = '',
      resubmit = false,
      allowLate = false
    } = data ?? {};
    boundedText(comment, MAX_COMMENT_CHARS, '附言');
    requireValue(typeof resubmit === 'boolean' && typeof allowLate === 'boolean', '提交选项必须为布尔值。');
    const ownerAtStart = ownerKey();
    requireValue(ownerAtStart !== null, '请先登录学校账号。');
    const epoch = generation;
    const startedAt = clock();
    const expiresAt = startedAt + TTL;
    const key = lockKey(courseId, contentId);

    if (sending.has(key)) throw new BbError('该作业正在提交。');
    const marker = store.get(ownerAtStart, courseId, contentId);
    if (marker) {
      sending.add(key);
      try { return await reconcileUnknown(marker, { clearOnNotSubmitted: true, ownerAtStart, epoch }); }
      finally { sending.delete(key); }
    }
    const loaded = readLocalFiles(filePaths);
    requireId(courseId, '课程');
    requireId(contentId, '作业');
    if (store.unreadable()) {
      let assignment = { courseId, contentId, title: '', reviewUrl: null };
      try {
        const info = await bb.inspectAssignment({ courseId, contentId, includeAttachmentNames: false });
        assignment = safeAssignment(info) ?? assignment;
      } catch { /* keep the minimal safe target */ }
      return {
        state: 'stopped_before_write',
        message: '无法读取本机提交记录，已暂停提交；请先核对 Blackboard 官方记录。',
        assignment
      };
    }
    sending.add(key);
    try {
      let info;
      try {
        info = await bb.inspectAssignment({ courseId, contentId, includeAttachmentNames: true });
      } catch (error) {
        if (epoch !== generation || ownerKey() !== ownerAtStart) {
          throw new BbError('学校账号已切换，没有提交。');
        }
        throw error;
      }
      const assignment = safeAssignment(info);
      if (epoch !== generation || ownerKey() !== ownerAtStart) {
        return { state: 'stopped_before_write', message: '学校账号已切换，没有提交。', assignment };
      }
      const nowMs = clock();
      checkAssignmentForSubmit(info, { resubmit, allowLate, nowMs });
      const late = isLate(info, nowMs);
      const preview = buildPreview({
        account: accountLabelValue(),
        info,
        comment,
        files: loaded.files,
        totalBytes: loaded.totalBytes,
        resubmit,
        allowLate,
        late
      });
      const fingerprint = JSON.stringify({
        files: loaded.files.map(({ filename, sizeBytes, sha256 }) => ({ filename, sizeBytes, sha256 })),
        comment,
        resubmit,
        allowLate,
        snapshot: assignmentSignature(info)
      });
      if (typeof approve !== 'function') {
        prune();
        for (const [id, row] of links) {
          if (row.kind !== 'direct' || row.busy || row.owner !== ownerAtStart) continue;
          if (row.courseId !== courseId || row.contentId !== contentId) continue;
          if (row.expires > clock() && row.fingerprint === fingerprint) {
            return { state: 'stopped_before_write', message: STAGED_MESSAGE, assignment, reviewId: id };
          }
          links.delete(id);
        }
        const id = randomUUID();
        const challenge = randomBytes(32).toString('hex');
        links.set(id, {
          id,
          kind: 'direct',
          owner: ownerAtStart,
          courseId,
          contentId,
          assignment,
          preview,
          challenge,
          fingerprint,
          paths: loaded.files.map((file) => file.path),
          expected: loaded.files.map(({ filename, sizeBytes, sha256 }) => ({ filename, sizeBytes, sha256 })),
          comment,
          resubmit,
          allowLate,
          snapshot: assignmentSignature(info),
          baseline: attemptBaseline(info),
          busy: false,
          expires: expiresAt
        });
        return { state: 'stopped_before_write', message: STAGED_MESSAGE, assignment, reviewId: id };
      }

      let approved;
      try {
        approved = await approve(preview, signal);
      } catch {
        approved = false;
      }
      if (approved !== true) {
        if (epoch === generation) consumePending(ownerAtStart, courseId, contentId);
        return { state: 'stopped_before_write', message: '已取消，没有提交。', assignment };
      }
      if (signal?.aborted) {
        return { state: 'stopped_before_write', message: '操作已取消，没有提交。', assignment };
      }
      if (epoch !== generation || ownerKey() !== ownerAtStart) {
        return { state: 'stopped_before_write', message: '学校账号已切换，没有提交。', assignment };
      }
      if (clock() >= expiresAt) {
        return { state: 'stopped_before_write', message: '确认已过期，没有提交。', assignment };
      }
      consumePending(ownerAtStart, courseId, contentId);
      if (store.unreadable()) {
        return {
          state: 'stopped_before_write',
          message: '无法读取本机提交记录，已暂停提交；请先核对 Blackboard 官方记录。',
          assignment
        };
      }
      const appeared = store.get(ownerAtStart, courseId, contentId);
      if (appeared) {
        return await reconcileUnknown(appeared, { clearOnNotSubmitted: true, ownerAtStart, epoch });
      }
      let info2;
      try {
        info2 = await bb.inspectAssignment({ courseId, contentId, includeAttachmentNames: true });
      } catch {
        return { state: 'stopped_before_write', message: '未能重新核对作业信息，没有提交。', assignment };
      }
      if (epoch !== generation || ownerKey() !== ownerAtStart) {
        return { state: 'stopped_before_write', message: '学校账号已切换，没有提交。', assignment };
      }
      if (clock() >= expiresAt) {
        return { state: 'stopped_before_write', message: '确认已过期，没有提交。', assignment };
      }
      const currentAssignment = safeAssignment(info2) ?? assignment;
      if (assignmentSignature(info2) !== assignmentSignature(info)) {
        return {
          state: 'stopped_before_write',
          message: '作业信息已变化，请重新核对并确认。',
          assignment: currentAssignment
        };
      }
      let filesVerified;
      try {
        filesVerified = verifyAttachmentFiles(loaded.files.map((file) => file.path), loaded.files);
      } catch {
        return {
          state: 'stopped_before_write',
          message: '附件已变化或无法读取，请重新发起并确认。',
          assignment: currentAssignment
        };
      }
      return await executeWrite({
        owner: ownerAtStart,
        epoch, expires: expiresAt, snapshot: assignmentSignature(info),
        assignment: currentAssignment,
        previousAttempt: attemptBaseline(info2),
        files: filesVerified,
        comment,
        resubmit,
        allowLate,
        signal
      });
    } finally {
      sending.delete(key);
    }
  }

  return {
    request,
    upload: (input, signal) => finishDraft('manual', input, signal),
    decide: (input, signal) => finishDraft('direct', input, signal),
    submitDirect,
    list() {
      prune();
      return Array.from(links.values(), (row) => row.kind === 'direct'
        ? { id: row.id, assignment: row.assignment, busy: row.busy, directPreview: row.preview, challenge: row.challenge }
        : { id: row.id, assignment: row.assignment, busy: row.busy });
    },
    clear() {
      generation++;
      links.clear();
    }
  };
}
