import { agendaDiagnostic, CampusInputError, classifyError, classifyResultFault, sanitizeFault } from './faults.mjs';

const operations = new Map();
for (const [key, names] of Object.entries({
  school_login: 'school-login school-summary school-logout school-credentials-save school-credentials-forget school-install-browser bb-login',
  agenda: 'agenda agenda-local item-mutate item-find import forget save bb-todo',
  feed: 'feed refresh feed-profile feed-profile-identity feed-custom-list feed-custom-add feed-custom-remove feed-tune',
  notifai: 'notifai-list notifai-sync notifai-detail notifai-bookmark notifai-to-todo',
  services: 'grade-read grade-terms school-exams campus-shuttle',
  training_plan: 'plan-read', updater: 'plugin-check-update plugin-apply-update plugin-rollback plugin-set-beta',
  youth: 'youth-detail youth-list youth-credits youth-prepare youth-confirm youth-work-prepare youth-work-submit youth-work-status',
  bb_upload: 'bb-upload',
  library_booking: 'library-space-categories library-space-availability library-booking-prepare library-booking-reservations'
})) for (const op of names.split(' ')) operations.set(op, `desktop_${key}`);

const expected = new Set(['browser_missing', 'browser_profile_locked', 'window_closed', 'mfa', 'credentials', 'invalid_input', 'cancelled', 'declined', 'full', 'not_connected', 'authentication_required', 'requires_form', 'form_required', 'fallback_manual', 'login_required', 'library_not_connected']);
const sources = { school: 'school_timetable', exams: 'school_exams', youth: 'youth_list_activities', assignments: 'bb_list_assignments', west: 'library_my_reservations', hs: 'hs_library_my_reservations' };

export function observeDesktop(observe, op, value, error) {
  const tool = operations.get(op);
  if (!tool || error instanceof CampusInputError || expected.has(error?.code) || expected.has(error?.reason)) return;
  if (error) {
    const fault = classifyError(error);
    if (fault) observe(tool, fault);
    return;
  }
  if (!value || expected.has(value.reason) || expected.has(value.state)) return;
  if (op === 'agenda' && Array.isArray(value.faults)) {
    for (const entry of value.faults) {
      const fault = sanitizeFault(entry);
      const { source, code } = agendaDiagnostic(entry);
      if (!fault || expected.has(code) || value.freshness?.[source]?.at != null) continue;
      observe(sources[source] ?? tool, fault);
    }
    return;
  }
  if (value.stale || value.offline || value.fromCache) return;
  const fault = classifyResultFault(value);
  if (fault) observe(tool, fault);
}
