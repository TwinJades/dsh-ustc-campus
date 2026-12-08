/**
 * Sanitized fault taxonomy shared across business modules, Host, MCP, native
 * DSH tools, and the Desktop UI. Fault objects carry only bounded category/code
 * labels — never upstream messages, URLs, credentials, or user arguments.
 */

export const FAULT_CATEGORIES = Object.freeze([
  'timeout',
  'network',
  'upstream',
  'browser',
  'parse',
  'storage',
  'update',
  'uncertain',
  'degraded',
  'internal'
]);

const FAULT_SET = new Set(FAULT_CATEGORIES);
const CODE_RE = /^[a-z][a-z0-9_]{1,47}$/;

const NON_REPORTABLE_ERROR_CODES = new Set([
  'SCHOOL_NOT_CONNECTED',
  'SCHOOL_LOGIN_PENDING',
  'SCHOOL_MFA_REQUIRED',
  'BB_LOGIN_PENDING',
  'BB_MFA_REQUIRED',
  'BB_SESSION_EXPIRED',
  'not_found',
  'authentication_required',
  'not_connected',
  'invalid',
  'invalid_input',
  'access_denied',
  'forbidden',
  'cancelled',
  'declined',
  'blocked',
  'full',
  'ineligible',
  'conflict',
  'browser_missing'
]);

const NON_REPORTABLE_RESULT_STATES = new Set([
  'ok',
  'empty',
  'not_connected',
  'signed_out',
  'signed-out',
  'expired',
  'pending',
  'not-configured',
  'not_applicable',
  'not_found',
  'invalid',
  'cancelled',
  'declined',
  'blocked',
  'full',
  'ineligible',
  'conflict',
  'awaiting_materials',
  'awaiting_confirmation',
  'prepared',
  'submitted',
  'verified',
  'saved',
  'created',
  'updated',
  'removed',
  'restored',
  'unchanged',
  'updated_hot',
  'restart_required',
  'replacing',
  'posted',
  'needs_setup',
  'unauthenticated',
  'school_login_pending',
  'school_mfa_required',
  'bb_login_pending',
  'bb_mfa_required',
  'bb_session_expired',
  'login_required',
  'confirmation_required'
]);

export const DESKTOP_FAULT_TOOLS = Object.freeze([
  'desktop_school_login', 'desktop_agenda', 'desktop_feed', 'desktop_notifai', 'desktop_services',
  'desktop_training_plan', 'desktop_updater', 'desktop_youth', 'desktop_bb_upload', 'desktop_library_booking'
]);

export function makeFault(category, code = null) {
  const normalized = FAULT_SET.has(category) ? category : 'internal';
  const safeCode = typeof code === 'string' && CODE_RE.test(code) ? code : null;
  return Object.freeze({
    category: normalized,
    ...(safeCode ? { code: safeCode } : {}),
    reportable: true
  });
}

export function sanitizeFault(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (raw.reportable !== true) return null;
  if (!FAULT_SET.has(raw.category)) return null;
  return makeFault(raw.category, raw.code);
}

export function classifyError(error, fallbackCategory = 'internal') {
  if (!error) return makeFault(fallbackCategory, 'unexpected_error');
  if (error?.fault === null) return null;
  const embedded = sanitizeFault(error?.fault);
  if (embedded) return embedded;
  if (error?.name === 'CampusInputError' || error?.name === 'CalendarParseError') return null;
  if (NON_REPORTABLE_ERROR_CODES.has(error?.code) || error?.reason === 'browser_missing') return null;
  if (error?.name === 'BbError' && error?.code && error.code !== 'upstream_error') return null;

  const code = String(error?.code ?? '');
  const reason = String(error?.reason ?? '');
  const msg = String(error?.message ?? '');

  if (code === 'IPC_TIMEOUT' || code === 'timeout' || code === 'ETIMEDOUT' || error?.name === 'TimeoutError') {
    return makeFault('timeout', 'request_timeout');
  }
  if (error?.name === 'AbortError') return null;
  if (
    ['browser_module_failed', 'browser_profile_locked', 'browser_launch_failed', 'browser_page_unavailable'].includes(reason)
  ) {
    return makeFault('browser', reason);
  }
  if (reason === 'browser' || code === 'browser') {
    return makeFault('browser', 'browser_launch_failed');
  }
  if (
    reason === 'network' || code === 'network'
    || ['ECONNRESET', 'ENOTFOUND', 'ECONNREFUSED', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT'].includes(code)
    || /fetch failed|networkerror|socket hang up/i.test(msg)
  ) {
    return makeFault('network', 'network_error');
  }
  if (code === 'incompatible' || code === 'too_large') return makeFault('parse', code);
  if (code === 'upstream_error' || ['incompatible', 'origin', 'date_mapping', 'upstream'].includes(reason)) {
    return makeFault('upstream', CODE_RE.test(reason) ? reason : 'upstream_error');
  }
  if (reason === 'parse' || error?.name === 'SyntaxError') {
    return makeFault('parse', 'parse_error');
  }
  if (
    reason === 'storage'
    || ['ENOENT', 'EACCES', 'EPERM', 'ENOSPC', 'EBUSY'].includes(code)
    || /sqlite/i.test(code || msg)
  ) {
    return makeFault('storage', 'storage_error');
  }
  return makeFault(fallbackCategory, 'unexpected_error');
}

export function classifyResultFault(result) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return null;
  const explicit = sanitizeFault(result.fault);
  if (explicit) return explicit;
  if (result.fault === null) return null;

  const state = String(result.state ?? result.status ?? '').trim().toLowerCase();
  const reason = String(result.reason ?? '').trim().toLowerCase();
  if (!state) return null;
  if (NON_REPORTABLE_RESULT_STATES.has(state)) return null;

  if (state === 'uncertain') return makeFault('uncertain', 'receipt_uncertain');
  if (state === 'fallback_manual') return makeFault('update', 'update_fallback_manual');

  if (state === 'failed' || state === 'failure' || state === 'error') {
    if (reason === 'network') return makeFault('network', 'operation_failed');
    if (reason === 'timeout') return makeFault('timeout', 'operation_failed');
    if (reason === 'storage') return makeFault('storage', 'operation_failed');
    if (reason === 'parse') return makeFault('parse', 'operation_failed');
    if (['incompatible', 'origin', 'date_mapping', 'upstream'].includes(reason)) return makeFault('upstream', reason);
    return makeFault('internal', 'operation_failed');
  }

  if (state === 'unavailable') {
    if (reason === 'closed' || reason === 'browser_missing') return null;
    if (reason === 'timeout') return makeFault('timeout', 'unavailable_timeout');
    if (reason === 'network') return makeFault('network', 'unavailable_network');
    if (reason.startsWith('browser_')) return makeFault('browser', CODE_RE.test(reason) ? reason : 'browser_launch_failed');
    if (reason === 'browser') return makeFault('browser', 'browser_launch_failed');
    if (['incompatible', 'origin', 'date_mapping', 'incomplete', 'upstream'].includes(reason)) {
      return makeFault('upstream', CODE_RE.test(reason) ? reason : 'upstream_error');
    }
    if (reason === 'storage') return makeFault('storage', 'storage_error');
    if (reason === 'parse') return makeFault('parse', 'parse_error');
    return makeFault('internal', 'unavailable');
  }

  if (state === 'degraded') return makeFault('degraded', 'degraded_missing_data');
  return null;
}

export function reportOffer(tool, faultOrCode) {
  if (!tool || typeof tool !== 'string') return null;
  const fault = sanitizeFault(faultOrCode);
  let kind = fault?.category ?? null;
  if (!kind && ['timeout', 'failed', 'unavailable'].includes(faultOrCode)) {
    kind = faultOrCode === 'timeout' ? 'timeout' : 'internal';
  }
  if (!kind || !FAULT_SET.has(kind)) return null;
  const instruction = kind === 'uncertain'
    ? '提交结果未核实。先提醒用户查看官方记录，不要重交；可只读排查，并在用户愿意时提供报告草稿。'
    : '可在本对话中只读排查，并在用户愿意时提供报告草稿。报告不得包含个人信息、原请求或日志。';
  return {
    tool: 'campus_report_issue',
    args: { mode: 'automatic', tool, kind },
    instruction
  };
}
