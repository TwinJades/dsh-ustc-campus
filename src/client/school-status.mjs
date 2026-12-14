import { campusApi } from './api.mjs';

// Passive checks never start a login. A concurrent academic read can upgrade
// the shared check to a verification, but not while the user is signing in.
export function createSchoolStatusSync(onStatus) {
  let flight;
  function cancel() {
    flight?.controller.abort();
    flight = null;
  }
  function sync({ verify = false, resume = false } = {}) {
    if (flight) {
      flight.verify ||= verify;
      flight.resume ||= resume;
      return flight.promise;
    }
    const task = { verify, resume, controller: new AbortController() };
    flight = task;
    const { signal } = task.controller;
    task.promise = (async () => {
      let status = await campusApi('school-status', {}, signal);
      if (signal.aborted) return;
      if (((task.verify || task.resume) && status.state === 'expired') || (task.verify && status.state === 'connected')) {
        status = await campusApi('school-summary', {}, signal);
        if (signal.aborted) return;
        // Expiry can initiate a background login before summary returns.
        if (status.state === 'expired') status = await campusApi('school-status', {}, signal);
      }
      if (!signal.aborted) return onStatus(status);
    })().finally(() => { if (flight === task) flight = null; });
    return task.promise;
  }
  return { sync, cancel };
}

const sessionErrors = new Set(['not_connected', 'SCHOOL_NOT_CONNECTED', 'authentication_required']);
const pendingErrors = new Set(['SCHOOL_LOGIN_PENDING', 'SCHOOL_MFA_REQUIRED']);

// Restricted to the academic readers. Never repeat a write or re-verify a
// pending login. Null means the account UI has taken over (or a stale read).
export async function readAcademic(op, data, signal, syncStatus) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const value = await campusApi(op, data, signal);
      if (value?.state !== 'not_connected' && value?.state !== 'pending') return value;
      throw Object.assign(new Error(value.message), { code: value.state === 'pending' ? 'SCHOOL_LOGIN_PENDING' : 'not_connected' });
    } catch (error) {
      if (signal.aborted) return null;
      const pending = pendingErrors.has(error.code);
      if (!pending && !sessionErrors.has(error.code)) throw error;
      const state = await syncStatus({ verify: !pending && attempt === 0 });
      if (signal.aborted || state !== 'connected') return null;
      if (attempt === 1) throw new Error('暂时无法读取教务数据，请刷新重试。', { cause: error });
    }
  }
}
