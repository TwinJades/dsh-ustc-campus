/**
 * Owner-confirmed second-classroom (二课) enrollment and cancellation actions.
 *
 * Follows the same fail-closed prepare -> confirm -> official-readback
 * contract as `library-booking.mjs`:
 *   1. `prepareEnroll` / `prepareCancel` verify upstream eligibility and freeze
 *      a single plan with a SHA-256 digest bound to the preparing context.
 *   2. `confirm` either displays the frozen details in the main conversation via
 *      `approve(operation, details, signal)` (chat channel) or requires the
 *      *desktop* channel to echo the frozen `digest` it rendered (desktop
 *      channel). Both send at most ONE POST.
 *   3. After POST, read-only verification checks both `scParticipateItem/list`
 *      and `scItem/queryById` (retrying only the read-only check when the
 *      upstream async queue is still settling).
 *   4. `status` is strictly read-only and never re-sends a POST.
 *
 * Every plan is bound to the channel that prepared it. A plan prepared for the
 * desktop UI can only be confirmed from the desktop route with the digest the
 * screen rendered; a chat draft cannot be confirmed from the renderer and a
 * desktop draft cannot be confirmed from the conversation. While a plan for the
 * same action, item and channel is still pending (ready, executing or
 * uncertain), preparing that action again returns the existing plan instead of
 * creating a second one that could issue another upstream POST.
 */

import { createHash, randomUUID } from 'node:crypto';
import { approvalFailure, approvalText } from './approval.mjs';
import { YOUTH_ENROLLED_LINK, YOUTH_PORTAL_LINK, YOUTH_SIGNUP_LINK, youthActivityLink } from './result-links.mjs';
import { makeFault } from './faults.mjs';
import {
  activityImageUrl,
  cleanId,
  cleanText,
  deriveCancelPolicy,
  findYouthEnrollmentRow,
  formatEnrollmentRatio,
  localTime,
  locationOf,
  notConnectedError,
  obtainYouthSession,
  readEnrollment,
  registration,
  youthPost,
  youthQuery
} from './youth.mjs';

const PLAN_TTL_MS = 15 * 60_000;
const MAX_PLANS = 32;
const DEFAULT_VERIFY_ATTEMPTS = 2;
const DEFAULT_VERIFY_DELAY_MS = 300;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CHANNELS = new Set(['chat', 'desktop']);
const UNSETTLED_STATES = new Set(['ready', 'executing', 'uncertain', 'reported']);

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function digestOf(value) {
  return createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex');
}
// Upstream boolean flags arrive as JSON `true`, the number 1 or the string '1'.
function isSetFlag(value) {
  return value === true || value === 1 || value === '1';
}

function sleep(ms, signal) {
  if (ms <= 0) return Promise.resolve();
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

async function registrationForm(context, token, itemId, opts) {
  const response = await youthQuery(context, token, 'item/scItemRegistration/getOptions', { itemId }, { ...opts, allowArray: true });
  if (response.kind !== 'ok' || !Array.isArray(response.value) || !response.value.length || response.value.length > 6) return null;
  const fields = [], images = [];
  const seen = new Set();
  for (const option of response.value) {
    const key = option?.value;
    if (typeof key !== 'string' || seen.has(key)) return null;
    seen.add(key);
    if (key === 'picUrls') {
      if (typeof option.text !== 'string') return null;
      for (const path of option.text.split(',')) {
        const url = activityImageUrl(path);
        if (!url || images.length >= 10) return null;
        images.push(url);
      }
      continue;
    }
    const label = cleanText(option.text, 100);
    const standard = (label === '院系' && ['college','collegeName','departmentName'].includes(key))
      || (label === '班级' && ['classes','classesName','className'].includes(key));
    if (!label || !(standard || ['remarks','phone','email'].includes(key))) return null;
    fields.push({ key, label });
  }
  return { fields, images };
}

function validAnswer(key, text) {
  if (!text || /[\u0000-\u001f\u007f]/.test(text) || text.length > 254) return false;
  if (key === 'phone') return /^1[3-9]\d{9}$/.test(text);
  if (key === 'email') return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text);
  return key !== 'remarks' || text.length <= 50;
}

async function readItemState(context, token, itemId, opts, { target, title, checkCancelPolicy } = {}) {
  const result = await youthQuery(context, token, 'item/scItem/queryById', { id: itemId }, opts);
  const detail = result.kind === 'ok' && cleanId(result.value.id ?? result.value.itemId) === itemId ? result.value : null;
  const reg = registration(detail);
  if (target !== undefined && reg === target) return { kind: 'verified' };
  if (target === undefined && !detail) return { kind: result.kind === 'ok' ? 'failure' : result.kind };

  // Detail rows answer enrollment and activity-level blocks; they are never
  // themselves the authoritative per-enrollment cancelSign row.
  if (target === undefined && !checkCancelPolicy && reg !== null) {
    return { kind: 'ok', detail, ownFound: reg, ownRecord: null, ownRecordSource: reg ? 'detail' : null };
  }
  if (target === undefined && checkCancelPolicy && reg === false) {
    return { kind: 'ok', detail, ownFound: false, ownRecord: null, ownRecordSource: null };
  }
  const nowMs = typeof opts.now === 'function' ? Number(opts.now()) : undefined;
  if (target === undefined && checkCancelPolicy && reg === true
    && !deriveCancelPolicy(detail, { now: Number.isFinite(nowMs) ? nowMs : undefined }).cancelAllowed) {
    return { kind: 'ok', detail, ownFound: true, ownRecord: null, ownRecordSource: null };
  }

  // Absence from a filtered or truncated list does not prove cancellation.
  if (target === false) return { kind: 'uncertain' };
  const own = await findYouthEnrollmentRow(context, token, itemId, title || cleanText(detail?.itemName ?? detail?.title, 100), opts);
  const ownRecord = own.kind === 'ok' ? own.record ?? null : null;
  const found = Boolean(ownRecord && registration(ownRecord) !== false);
  if (target === true) return { kind: found ? 'verified' : 'uncertain' };
  if (own.kind !== 'ok') return { kind: own.kind };
  const enrolledRow = ownRecord && (reg === true || found) ? ownRecord : null;
  return {
    kind: 'ok', detail,
    ownFound: reg === true || found,
    ownRecord: enrolledRow,
    ownRecordSource: enrolledRow ? 'enrolled-list' : null
  };
}

function summarizePlanContent(action, itemId, detail) {
  const quota = readEnrollment(detail);
  const parent = cleanId(detail.pid);
  return {
    version: 1,
    action,
    itemId,
    ...(parent && parent !== '0' && parent !== itemId ? { seriesKey: parent } : {}),
    title: cleanText(detail.itemName ?? detail.title, 200),
    organizer: cleanText(detail.businessDeptName ?? detail.bussinessDeptName ?? detail.businessDeptId_dictText, 120) || null,
    module: cleanText(detail.moduleName ?? detail.module_dictText, 80) || null,
    holdStart: cleanText(detail.st ?? detail.startTime, 32) || null,
    holdEnd: cleanText(detail.et ?? detail.endTime, 32) || null,
    location: locationOf(detail) || null,
    hours: detail.validHour ?? detail.serviceHour ?? null,
    unit: quota.unit,
    enrolledCount: quota.enrolledCount,
    capacity: quota.capacity,
    enrollmentRatio: formatEnrollmentRatio(quota.enrolledCount, quota.unlimited ? 0 : quota.capacity)
  };
}

function formatApprovalDetails(plan) {
  const c = plan.content;
  const actionLabel = c.action === 'enroll' ? '报名二课活动' : '取消二课活动报名';
  const timeText = c.holdStart && c.holdEnd
    ? `${c.holdStart} 至 ${c.holdEnd}`
    : (c.holdStart || '以官方详情页为准');
  const lines = [
    `操作：${actionLabel}`,
    `活动：${approvalText(c.title)}`,
    `活动编号：${c.itemId}`,
    `组织方：${approvalText(c.organizer || '未提供')}`,
    `举办时间：${approvalText(timeText)}`,
    `地点：${approvalText(c.location || '以官方详情页为准')}`
  ];
  if (c.enrollmentRatio) {
    lines.push(`${c.unit === 'team' ? '报名队数' : '报名人数'}：${c.enrollmentRatio}`);
  }
  return lines.join('\n');
}

export function createYouthActions({
  withSchoolContext,
  now = Date.now,
  requestTimeoutMs = 20_000,
  verifyAttempts = DEFAULT_VERIFY_ATTEMPTS,
  verifyDelayMs = DEFAULT_VERIFY_DELAY_MS
} = {}) {
  if (typeof withSchoolContext !== 'function') {
    throw new TypeError('withSchoolContext must be a function');
  }

  const plans = new Map();
  let generation = 0;
  const clockMs = () => (typeof now === 'function' ? Number(now()) : Date.now());

  function pruneExpired() {
    const t = clockMs();
    for (const [id, plan] of plans) {
      if (plan.state === 'ready' && plan.expiresAt <= t) {
        plan.state = 'expired';
      }
      if (plans.size > MAX_PLANS && plan.state !== 'executing' && plan.state !== 'uncertain' && plan.state !== 'reported') {
        plans.delete(id);
      }
    }
  }

  function view(plan, extra = {}) {
    const resolvedState = extra.state ?? plan.state;
    const fault = extra.fault ?? (resolvedState === 'reported'
      ? makeFault('uncertain', 'youth_receipt_reported')
      : resolvedState === 'uncertain'
        ? makeFault('uncertain', 'youth_receipt_uncertain')
        : resolvedState === 'failure'
          ? makeFault('upstream', 'youth_action_failed')
          : null);
    return {
      state: plan.state,
      planId: plan.planId,
      action: plan.content.action,
      channel: plan.channel,
      ...(plan.form && { hasForm: true, instructionImages: plan.form.images }),
      digest: plan.digest,
      requestSent: plan.requestSent,
      accepted: plan.accepted,
      ...(plan.verifiedAt != null ? { verifiedAt: plan.verifiedAt } : {}),
      plan: {
        ...plan.content,
        preparedAt: plan.preparedAt,
        expiresAt: new Date(plan.expiresAt).toISOString(),
        validMinutes: Math.round(PLAN_TTL_MS / 60_000)
      },
      review: YOUTH_ENROLLED_LINK,
      ...(plan.reason ? { reason: plan.reason } : {}),
      ...(plan.message ? { message: plan.message } : {}),
      ...(fault ? { fault } : {}),
      untrustedContent: true,
      ...extra
    };
  }

  // While an earlier plan for the same action, item and channel is ready,
  // executing or still uncertain, preparing the same action again must reuse
  // it: a second plan could otherwise send a second upstream POST for a
  // request the first one may already have accepted.
  function findUnsettled(action, itemId, channel) {
    for (const plan of plans.values()) {
      if (plan.content.action === action && plan.content.itemId === itemId
        && plan.channel === channel && UNSETTLED_STATES.has(plan.state)) return plan;
    }
    return null;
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

  function validateEnrollEligibility(detail, ownFound, tNow, form) {
    if (String(detail.itemCategory) === '1') {
      return { ok: false, state: 'series_parent', message: '该条目为系列项目，请先用 youth_activity_detail 查看并选择具体子活动 ID。' };
    }
    // `needSignInfo` is the extra enrollment information the student must type
    // in on the portal; `marathon` is the separate campus-marathon entry. The
    // upstream record carries no on-site check-in field, so none is claimed.
    // The upstream title is returned as its own field, never interpolated into
    // the message.
    const needsSignInfo = isSetFlag(detail.needSignInfo);
    const marathon = isSetFlag(detail.marathon);
    if ((needsSignInfo && !form) || marathon) {
      const required = needsSignInfo && marathon
        ? '额外报名信息和马拉松参赛资料'
        : marathon ? '马拉松参赛资料' : '额外报名信息';
      const title = cleanText(detail.itemName ?? detail.title, 200);
      return {
        ok: false,
        state: 'requires_portal_form',
        message: `该活动需要填写${required}，请前往青春科大官网手动填写提交。`,
        ...(title ? { title } : {})
      };
    }
    const reg = registration(detail);
    if (reg === true || ownFound) {
      return { ok: false, state: 'already_enrolled', message: '本人已报名该活动，无需重复报名。', review: YOUTH_ENROLLED_LINK };
    }
    if (String(detail.examineStatus) === '-3') {
      return { ok: false, state: 'not_eligible', message: '该活动已终止，当前不可报名。' };
    }
    if (detail.applyStatus != null && Number(detail.applyStatus) !== 26) {
      return { ok: false, state: 'not_eligible', message: '该活动当前不在报名中状态，无法报名。' };
    }
    const applyStart = localTime(detail.applySt);
    const applyEnd = localTime(detail.applyEt);
    if (applyStart && tNow < applyStart.epoch) {
      return { ok: false, state: 'not_eligible', message: '尚未到该活动的报名开始时间。' };
    }
    if (applyEnd && tNow >= applyEnd.epoch) {
      return { ok: false, state: 'not_eligible', message: '该活动报名时间已截止。' };
    }
    const quota = readEnrollment(detail);
    if (quota.capacity !== null && quota.capacity > 0
      && quota.enrolledCount !== null && quota.enrolledCount >= quota.capacity) {
      return { ok: false, state: 'full', message: '该活动报名名额已满。' };
    }
    return { ok: true };
  }

  async function prepareEnroll({ itemId, channel = 'chat' } = {}) {
    pruneExpired();
    const epoch = generation;
    const id = cleanId(itemId);
    if (!id) {
      return { state: 'invalid', message: '请提供有效的二课活动 ID。', untrustedContent: true };
    }
    if (!CHANNELS.has(channel)) {
      return { state: 'invalid', message: '未知的二课操作来源。', untrustedContent: true };
    }
    const pending = findUnsettled('enroll', id, channel);
    if (pending) return view(pending);

    const res = await runWithContext(async (context) => {
      const opts = { now, requestTimeoutMs };
      const session = await obtainYouthSession(context, opts);
      if (session.kind !== 'token') return { kind: session.kind };
      const stateRes = await readItemState(context, session.token, id, opts);
      if (stateRes.kind !== 'ok') return { kind: stateRes.kind };
      const form = channel === 'chat' && isSetFlag(stateRes.detail.needSignInfo) && !isSetFlag(stateRes.detail.marathon)
        ? await registrationForm(context, session.token, id, opts) : null;
      const check = validateEnrollEligibility(stateRes.detail, stateRes.ownFound, clockMs(), form);
      if (!check.ok) return { kind: 'blocked', check };
      return { kind: 'ok', context, detail: stateRes.detail, form };
    });
    if (epoch !== generation) return { state: 'not_connected', requestSent: false, message: '学校账号已切换，请重新准备。' };

    if (res.kind === 'not_connected') {
      return { state: 'not_connected', message: '该功能需要登录学校账号，请在左侧「校园」页右上角登录后再试。', untrustedContent: true };
    }
    if (res.kind === 'failure') {
      return {
        state: 'failure',
        message: '未能核实该二课活动信息，请稍后重试。',
        fault: makeFault('upstream', 'youth_prepare_failed'),
        untrustedContent: true
      };
    }
    if (res.kind === 'blocked') {
      return {
        state: res.check.state,
        itemId: id,
        ...(res.check.title ? { title: res.check.title } : {}),
        requestSent: false,
        message: res.check.message,
        ...(res.check.state === 'requires_portal_form'
          ? { review: youthActivityLink(id), portal: YOUTH_SIGNUP_LINK }
          : { review: res.check.review ?? YOUTH_PORTAL_LINK }),
        untrustedContent: true
      };
    }

    const content = summarizePlanContent('enroll', id, res.detail);
    if (!content.title) {
      return {
        state: 'failure',
        message: '活动标题缺失，无法准备报名计划。',
        fault: makeFault('parse', 'youth_title_missing'),
        untrustedContent: true
      };
    }
    const latest = findUnsettled('enroll', id, channel);
    if (latest) return view(latest);
    const plan = createPlan(content, res.context, channel);
    plan.form = res.form;
    plan.message = res.form ? '请查看报名说明，调用 campus_submit_youth_action 由本人在 Ask 中填写并确认。不要在聊天中索取答案。' : '二课报名计划已准备，尚未提交。请核对活动信息后确认提交。';
    plans.set(plan.planId, plan);
    return view(plan);
  }

  function createPlan(content, owner, channel) {
    const t = clockMs();
    return {
      planId: randomUUID(),
      state: 'ready',
      content,
      digest: digestOf(content),
      channel,
      owner,
      requestSent: false,
      accepted: null,
      preparedAt: new Date(t).toISOString(),
      expiresAt: t + PLAN_TTL_MS,
      busy: false,
      reason: null,
      message: ''
    };
  }

  async function prepareCancel({ itemId, channel = 'chat' } = {}) {
    pruneExpired();
    const epoch = generation;
    const id = cleanId(itemId);
    if (!id) {
      return { state: 'invalid', message: '请提供有效的二课活动 ID。', untrustedContent: true };
    }
    if (!CHANNELS.has(channel)) {
      return { state: 'invalid', message: '未知的二课操作来源。', untrustedContent: true };
    }
    const pending = findUnsettled('cancel', id, channel);
    if (pending) return view(pending);

    const res = await runWithContext(async (context) => {
      const opts = { now, requestTimeoutMs };
      const session = await obtainYouthSession(context, opts);
      if (session.kind !== 'token') return { kind: session.kind };
      const stateRes = await readItemState(context, session.token, id, opts, { checkCancelPolicy: true });
      if (stateRes.kind !== 'ok') return { kind: stateRes.kind };
      const reg = registration(stateRes.detail);
      if (!stateRes.ownFound && reg !== true) {
        return { kind: 'blocked', state: 'not_enrolled', message: '当前账号未报名该活动，无需取消。' };
      }
      const policy = deriveCancelPolicy(stateRes.detail, {
        enrolledRow: stateRes.ownRecord,
        enrolledRowSource: stateRes.ownRecordSource,
        now: clockMs()
      });
      if (!policy.cancelAllowed) {
        return { kind: 'blocked', state: 'not_cancellable', message: policy.cancelRuleNote };
      }
      return { kind: 'ok', context, detail: stateRes.detail };
    });
    if (epoch !== generation) return { state: 'not_connected', requestSent: false, message: '学校账号已切换，请重新准备。' };

    if (res.kind === 'not_connected') {
      return { state: 'not_connected', message: '该功能需要登录学校账号，请在左侧「校园」页右上角登录后再试。', untrustedContent: true };
    }
    if (res.kind === 'failure') {
      return {
        state: 'failure',
        message: '未能核实该二课报名状态，请稍后重试。',
        fault: makeFault('upstream', 'youth_cancel_prepare_failed'),
        untrustedContent: true
      };
    }
    if (res.kind === 'blocked') {
      return {
        state: res.state,
        itemId: id,
        requestSent: false,
        message: res.message,
        review: YOUTH_ENROLLED_LINK,
        untrustedContent: true
      };
    }

    const content = summarizePlanContent('cancel', id, res.detail);
    const latest = findUnsettled('cancel', id, channel);
    if (latest) return view(latest);
    const plan = createPlan(content, res.context, channel);
    plan.message = '二课取消报名计划已准备，尚未提交。请核对活动信息后确认提交。';
    plans.set(plan.planId, plan);
    return view(plan);
  }

  async function verifyOutcome(context, token, content, opts, signal) {
    const attempts = Math.min(2, Math.max(1, verifyAttempts));
    for (let i = 0; i < attempts; i += 1) {
      if (i > 0) await sleep(verifyDelayMs, signal);
      if (signal?.aborted) break;
      const check = await readItemState(context, token, content.itemId,
        { ...opts, timeout: Math.min(requestTimeoutMs, 2_500) },
        { target: content.action === 'enroll', title: content.title });
      if (check.kind === 'verified') return check;
    }
    return { kind: 'uncertain' };
  }

  async function confirm({ planId, digest, channel } = {}, approve, signal) {
    pruneExpired();
    if (typeof planId !== 'string' || !UUID_PATTERN.test(planId)) {
      return { state: 'invalid', message: '请提供有效的二课操作计划编号。', untrustedContent: true };
    }
    const plan = plans.get(planId);
    if (!plan) {
      return { state: 'not_found', planId, message: '找不到此二课操作计划，或计划已过期，请重新准备。', untrustedContent: true };
    }
    const target = channel === undefined ? 'chat' : channel;
    if (target !== plan.channel) {
      return { state: 'channel_mismatch', planId, action: plan.content.action, requestSent: plan.requestSent,
        message: '此二课操作计划不属于当前确认页面，没有提交。请在准备它的页面重新准备并确认。', untrustedContent: true };
    }
    if (plan.busy) {
      return { state: 'busy', planId, action: plan.content.action, requestSent: plan.requestSent,
        message: '此二课请求正在处理中，请等待当前操作结束。', untrustedContent: true };
    }
    if (plan.state !== 'ready') {
      return view(plan);
    }
    if (plan.expiresAt <= clockMs()) {
      plan.state = 'expired';
      plan.message = '二课操作计划已过期，请重新准备。';
      return view(plan);
    }
    if (target === 'desktop') {
      // The renderer proves it displayed this exact frozen plan by echoing its
      // digest; a conversation draft or a different plan can never match it.
      if (typeof digest !== 'string' || digest !== plan.digest) {
        return { state: 'authorization_required', planId, action: plan.content.action, requestSent: false,
          message: '确认内容与准备的二课计划不一致，没有提交。', untrustedContent: true };
      }
    } else if (typeof approve !== 'function') {
      return { state: 'authorization_required', planId, message: '需要在对话中明确确认后才能提交。', untrustedContent: true };
    }

    for (const other of plans.values()) {
      if (other !== plan && other.content.itemId === plan.content.itemId
        && (other.busy || other.state === 'executing' || other.state === 'uncertain' || other.state === 'reported')) {
        return { state: 'state_changed', planId, action: plan.content.action, requestSent: false,
          message: '该活动已有另一笔操作处理中或待核实。请先在发起操作的页面核对结果。', untrustedContent: true };
      }
    }
    plan.busy = true;
    try {
      const payload = {};
      let details = formatApprovalDetails(plan);
      if (plan.form?.fields.length) {
        const fields = plan.form.fields;
        const answers = await approve.askFields?.(plan.content.title, fields, signal);
        if (!answers || signal?.aborted || plans.get(planId) !== plan) {
          return { state: 'cancelled', planId, requestSent: false, message: '未完成填写，没有报名。' };
        }
        for (const [i, {key, label}] of fields.entries()) {
          if (!validAnswer(key, answers[i])) return { state: 'invalid', planId, requestSent: false,
            message: '请完整填写报名信息，检查手机号、邮箱格式和自定义信息（最多 50 字）。未提交。' };
          payload[key] = answers[i];
          details += `\n${approvalText(label)}：${approvalText(answers[i])}`;
        }
      }
      const decision = target === 'desktop' ? 'approved'
        : await approve(plan.content.action === 'enroll' ? 'youth_enroll' : 'youth_cancel', details, signal);
      if (signal?.aborted) {
        return { state: 'expired', planId, requestSent: false, message: '确认已失效，没有提交。', untrustedContent: true };
      }
      if (decision !== 'approved') {
        return { state: decision, planId, requestSent: false, message: approvalFailure(decision), untrustedContent: true };
      }
      if (plan.expiresAt <= clockMs()) {
        plan.state = 'expired';
        plan.message = '二课操作计划已过期，没有提交。';
        return view(plan);
      }

      const execRes = await runWithContext(async (context) => {
        if (context !== plan.owner) {
          return { kind: 'state_changed', message: '学校账号或浏览器会话已变化，请重新准备。' };
        }
        const opts = { now, requestTimeoutMs };
        const session = await obtainYouthSession(context, opts);
        if (session.kind !== 'token') return { kind: session.kind };

        const preflight = await readItemState(context, session.token, plan.content.itemId, opts,
          { checkCancelPolicy: plan.content.action === 'cancel' });
        if (preflight.kind !== 'ok') return { kind: preflight.kind };

        if (plan.content.action === 'enroll') {
          if (plan.form) {
            const current = isSetFlag(preflight.detail.needSignInfo)
              ? await registrationForm(context, session.token, plan.content.itemId, opts) : null;
            if (canonicalJson(current) !== canonicalJson(plan.form) || cleanText(preflight.detail.itemName ?? preflight.detail.title, 200) !== plan.content.title) {
              return { kind: 'state_changed', message: '活动或报名表已变化，请重新准备。' };
            }
          }
          const check = validateEnrollEligibility(preflight.detail, preflight.ownFound, clockMs(), plan.form);
          if (!check.ok) {
            return { kind: 'state_changed', reason: check.state, message: check.message };
          }
        } else {
          const reg = registration(preflight.detail);
          if (!preflight.ownFound && reg !== true) {
            return { kind: 'state_changed', reason: 'not_enrolled', message: '该活动已不在本人报名列表中，未重复取消。' };
          }
          const policy = deriveCancelPolicy(preflight.detail, {
            enrolledRow: preflight.ownRecord,
            enrolledRowSource: preflight.ownRecordSource,
            now: clockMs()
          });
          if (!policy.cancelAllowed) {
            return { kind: 'state_changed', reason: 'not_cancellable', message: policy.cancelRuleNote };
          }
        }

        const endpoint = plan.content.action === 'enroll'
          ? `item/scItemRegistration/enter/${encodeURIComponent(plan.content.itemId)}`
          : `item/scItemRegistration/cancellRegistration/${encodeURIComponent(plan.content.itemId)}`;

        if (signal?.aborted || plans.get(planId) !== plan) return { kind: 'state_changed', message: '确认已失效，没有提交。' };
        plan.state = 'executing';
        plan.requestSent = true;
        const post = await youthPost(context, session.token, endpoint, payload, opts);
        if (post.kind === 'rejected') {
          return { kind: 'rejected', message: plan.form ? '平台未接受本次报名，请核对填写信息。' : post.message };
        }
        if (post.kind === 'not_connected' || post.kind === 'failure') {
          return { kind: 'uncertain', accepted: null, message: '提交时会话或网络中断，请用 youth_action_status 查询最新状态。' };
        }
        if (post.kind === 'uncertain') {
          return { kind: 'uncertain', accepted: null, message: '暂未收到平台明确回执，请用 youth_action_status 查询最新状态。' };
        }

        const verified = await verifyOutcome(context, session.token, plan.content, opts, signal);
        if (verified.kind === 'verified') {
          return { kind: 'verified', serverMessage: post.message };
        }
        return {
          kind: 'reported',
          accepted: true,
          reason: 'readback',
          message: '二课平台已回复受理，尚未在官方记录中复查，请稍后用 youth_action_status 查询，避免重复提交。'
        };
      });
      if (plans.get(planId) !== plan) return { state: 'expired', planId, requestSent: plan.requestSent,
        message: '学校账号已切换，无法继续核对此计划。' };

      if (execRes.kind === 'not_connected') {
        if (!plan.requestSent) {
          return { state: 'not_connected', planId, requestSent: false, message: '学校会话不可用，没有提交。', untrustedContent: true };
        }
        plan.state = 'uncertain';
        plan.message = '提交后会话不可用，请用 youth_action_status 查询。';
        return view(plan);
      }
      if (execRes.kind === 'failure') {
        plan.state = 'failure';
        plan.message = '确认前未能连上二课平台，没有提交。';
        return view(plan);
      }
      if (execRes.kind === 'state_changed') {
        plan.state = 'state_changed';
        plan.reason = execRes.reason ?? 'state_changed';
        plan.message = execRes.message;
        return view(plan);
      }
      if (execRes.kind === 'rejected') {
        plan.state = 'rejected';
        plan.accepted = false;
        plan.message = execRes.message;
        return view(plan);
      }
      if (execRes.kind === 'verified') {
        plan.state = 'verified';
        plan.accepted = true;
        plan.verifiedAt = now();
        plan.message = plan.content.action === 'enroll'
          ? '已向二课平台提交报名，并在官方记录中核实已报名。'
          : '已向二课平台提交取消报名，并在官方记录中核实已取消。';
        return view(plan);
      }
      if (execRes.kind === 'reported') {
        plan.state = 'reported';
        plan.accepted = true;
        plan.reason = execRes.reason ?? 'readback';
        plan.message = execRes.message;
        return view(plan);
      }
      plan.state = 'uncertain';
      plan.accepted = execRes.accepted ?? null;
      plan.reason = execRes.reason ?? null;
      plan.message = execRes.message;
      return view(plan);
    } finally {
      plan.busy = false;
    }
  }

  async function status({ planId } = {}) {
    pruneExpired();
    if (typeof planId !== 'string' || !UUID_PATTERN.test(planId)) {
      return { state: 'invalid', message: '请提供有效的二课操作计划编号。', untrustedContent: true };
    }
    const plan = plans.get(planId);
    if (!plan) {
      return { state: 'not_found', planId, message: '找不到此二课操作计划，或计划已过期。', untrustedContent: true };
    }
    if (plan.state !== 'uncertain' && plan.state !== 'reported') {
      return view(plan);
    }

    const res = await runWithContext(async (context) => {
      const opts = { now, requestTimeoutMs };
      const session = await obtainYouthSession(context, opts);
      if (session.kind !== 'token') return { kind: session.kind };
      if (context !== plan.owner) return { kind: 'still_uncertain' };
      return readItemState(context, session.token, plan.content.itemId, opts,
        { target: plan.content.action === 'enroll', title: plan.content.title });
    });
    if (plans.get(planId) !== plan) return { state: 'not_found', planId, message: '找不到此二课操作计划，或计划已过期。' };

    if (res.kind === 'verified') {
      plan.state = 'verified';
      plan.accepted = true;
      plan.reason = null;
      plan.verifiedAt = now();
      plan.message = plan.content.action === 'enroll'
        ? '已在二课记录中确认报名成功。'
        : '已在二课记录中确认取消成功。';
    }
    return view(plan);
  }

  return Object.freeze({
    prepareEnroll,
    prepareCancel,
    confirm,
    status,
    clear() { generation++; plans.clear(); }
  });
}
