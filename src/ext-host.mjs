import { CAMPUS_API_VERSION, createExtensionRuntime } from './ext-runtime.mjs';
import { CampusInputError } from './faults.mjs';
import { sanitizeText } from './public-fetch.mjs';
import { SCHOOL_REQUEST_CAPABILITY } from './school-request.mjs';

const SOURCE_ID_RE = /^[a-z0-9][a-z0-9_:-]{1,63}$/;

function safeRun(listeners, ...args) {
  for (const listener of [...listeners]) {
    try {
      listener(...args);
    } catch {
      /* never let an extension listener break the host */
    }
  }
}

/**
 * Host-side public extension facade (`ustcCampusExt`, API v1.1).
 * Keeps `school.mjs` (credentials, cookies, browser pages) strictly private
 * while exposing full local profile, local agenda R/W, external agenda/feed
 * sources, non-sensitive account lifecycle events, read-only school data, and
 * capability-gated authenticated requests to official school hosts.
 */
export function createExtensionHost({
  runtime = createExtensionRuntime(),
  campus,
  profile,
  personal,
  school,
  account,
  grades,
  exams,
  trainingPlan,
  youth,
  bb,
  transit,
  schoolRequest,
  isExternalEnabled = () => true
}) {
  const sourceLabelProviders = new Map();
  const agendaSourceMap = new Map();
  const feedSourceMap = new Map();

  const verifiedListeners = new Set();
  const recoveredListeners = new Set();
  const invalidatedListeners = new Set();
  const beforeReplaceListeners = new Set();
  const pluginDisposers = new Set();

  function addSetListener(set, fn) {
    if (typeof fn !== 'function') return () => {};
    set.add(fn);
    return () => { set.delete(fn); };
  }

  function registerSourceLabels(providerId, getLabels) {
    const id = sanitizeText(providerId, 64);
    if (!id || typeof getLabels !== 'function') {
      throw new CampusInputError('请提供有效的来源名称提供方');
    }
    sourceLabelProviders.set(id, getLabels);
    return () => {
      if (sourceLabelProviders.get(id) === getLabels) sourceLabelProviders.delete(id);
    };
  }

  function allSourceLabels() {
    const merged = {};
    for (const getLabels of sourceLabelProviders.values()) {
      try {
        const map = getLabels();
        if (!map || typeof map !== 'object' || Array.isArray(map)) continue;
        for (const [k, v] of Object.entries(map)) {
          if (typeof k === 'string' && typeof v === 'string' && k && v) {
            merged[k] = sanitizeText(v, 80);
          }
        }
      } catch {
        /* isolate failing provider */
      }
    }
    return merged;
  }

  function registerAgendaSource(spec) {
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
      throw new CampusInputError('外部日程源配置无效');
    }
    const id = typeof spec.id === 'string' ? spec.id.trim() : '';
    const label = sanitizeText(spec.label, 60);
    if (!SOURCE_ID_RE.test(id) || !label || typeof spec.load !== 'function') {
      throw new CampusInputError('外部日程源需提供合法 id、label 与 load 函数');
    }
    const entry = {
      id,
      pluginId: typeof spec.pluginId === 'string' && spec.pluginId.trim() ? spec.pluginId.trim() : null,
      label,
      requiresSchoolAccount: spec.requiresSchoolAccount === true,
      maxAge: Number.isFinite(spec.maxAge) && spec.maxAge >= 60_000 ? spec.maxAge : 30 * 60_000,
      load: spec.load
    };
    agendaSourceMap.set(id, entry);
    return () => {
      if (agendaSourceMap.get(id) === entry) agendaSourceMap.delete(id);
    };
  }

  function registerFeedSource(spec) {
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
      throw new CampusInputError('外部资讯源配置无效');
    }
    const id = typeof spec.id === 'string' ? spec.id.trim() : '';
    const label = sanitizeText(spec.label, 60);
    if (!SOURCE_ID_RE.test(id) || !label || typeof spec.load !== 'function') {
      throw new CampusInputError('外部资讯源需提供合法 id、label 与 load 函数');
    }
    const entry = {
      id,
      pluginId: typeof spec.pluginId === 'string' && spec.pluginId.trim() ? spec.pluginId.trim() : null,
      label,
      category: sanitizeText(spec.category, 32) || 'campus',
      kind: ['event', 'notice', 'news'].includes(spec.kind) ? spec.kind : 'notice',
      maxAge: Number.isFinite(spec.maxAge) && spec.maxAge >= 60_000 ? spec.maxAge : 30 * 60_000,
      load: spec.load
    };
    feedSourceMap.set(id, entry);
    return () => {
      if (feedSourceMap.get(id) === entry) feedSourceMap.delete(id);
    };
  }

  function registerPlugin(manifest, setup) {
    const declaredCapabilities = Array.isArray(manifest?.capabilities)
      ? manifest.capabilities.filter(capability => typeof capability === 'string')
      : [];
    const result = runtime.registerPlugin(manifest, (pluginCtx) => {
      const api = {
        ...pluginCtx,
        profile: ext.profile,
        localAgenda: ext.localAgenda,
        agendaSources: {
          register(spec) {
            const normalized = spec && typeof spec === 'object' && !Array.isArray(spec)
              ? { ...spec, pluginId: manifest.id }
              : spec;
            const dispose = registerAgendaSource(normalized);
            return pluginCtx.contribute('agendaSource', spec?.id ?? 'source', dispose);
          }
        },
        feedSources: {
          register(spec) {
            const normalized = spec && typeof spec === 'object' && !Array.isArray(spec)
              ? { ...spec, pluginId: manifest.id }
              : spec;
            const dispose = registerFeedSource(normalized);
            return pluginCtx.contribute('feedSource', spec?.id ?? 'source', dispose);
          }
        },
        account: ext.account,
        schoolData: ext.schoolData
      };
      if (declaredCapabilities.includes(SCHOOL_REQUEST_CAPABILITY) && schoolRequest) {
        api.schoolRequest = Object.freeze({
          request: input => schoolRequest.request(input)
        });
      }
      if (typeof setup === 'function') {
        return setup(api);
      }
      return undefined;
    });
    if (result.ok) {
      const trackedDispose = () => {
        pluginDisposers.delete(trackedDispose);
        result.dispose();
      };
      pluginDisposers.add(trackedDispose);
      return { ...result, dispose: trackedDispose };
    }
    return result;
  }

  const ext = {
    apiVersion: CAMPUS_API_VERSION,
    registerPlugin,
    listPlugins: runtime.listPlugins,
    subscribe: runtime.subscribe,

    // Full local recommendation & campus identity profile (no artificial hiding).
    profile: {
      read: () => profile.readFeedProfile(),
      rank(items, options = {}) {
        const ctx = options.userContext
          ? options
          : {
              ...campus.recommendationContext(personal.courseTitles(), profile.reconcileIdentity()),
              ...options
            };
        return campus.recommender.rank(Array.isArray(items) ? items : [], ctx);
      },
      filterVisible: (items, options = {}) => campus.recommender.filterVisible(Array.isArray(items) ? items : [], options),
      version: () => campus.recommender.version(),
      recordFeedback: (payload) => campus.recordFeedFeedback(payload),
      recordSearch: (payload) => campus.recommender.recordSearch(payload),
      getRecommendationContext: () => campus.recommendationContext(personal.courseTitles(), profile.reconcileIdentity()),
      registerSourceLabels,
      allSourceLabels
    },

    localAgenda: {
      mutateItem: (data, options) => campus.mutateItem(data, options),
      findItems: (query) => campus.findItems(query, { includeSchool: false }),
      findTodo: (id) => campus.findItems({ id }).items.find(item => item.kind === 'task') ?? null,
      revision: () => campus.localRevision(),
      onChange: (listener) => campus.onAgendaChange(listener)
    },

    agendaSources: {
      register: registerAgendaSource,
      list: () => Array.from(agendaSourceMap.values()).filter(entry => !entry.pluginId || isExternalEnabled(entry.pluginId))
    },

    feedSources: {
      register: registerFeedSource,
      list: () => Array.from(feedSourceMap.values()).filter(entry => !entry.pluginId || isExternalEnabled(entry.pluginId))
    },

    // Strictly non-sensitive account lifecycle signals; never exposes credentials or cookies.
    account: {
      status: () => ({
        state: school.status().state,
        accountEpoch: account.currentEpoch(),
        sessionVersion: school.sessionVersion()
      }),
      currentEpoch: () => account.currentEpoch(),
      onVerified: (fn) => addSetListener(verifiedListeners, fn),
      onRecovered: (fn) => addSetListener(recoveredListeners, fn),
      onInvalidated: (fn) => addSetListener(invalidatedListeners, fn),
      onBeforeReplace: (fn) => addSetListener(beforeReplaceListeners, fn)
    },

    // Read-only school data facade (no withSchoolRequest / withSchoolPage / write ops).
    schoolData: {
      timetable: (data) => account.read(() => personal.timetableFor(data)),
      exams: (data) => account.read(() => exams.read(data)),
      grades: (data) => account.read(() => grades.read(data)),
      gradeTerms: (data) => account.read(() => grades.terms(data)),
      trainingPlan: () => account.read(() => trainingPlan.read()),
      youthActivities: (data) => account.read(() => youth.listActivities(data)),
      youthDetail: (data) => account.read(() => youth.getActivityDetail(data)),
      youthCredits: (data) => account.read(() => youth.readCredits(data)),
      bbCourses: (data) => account.read(() => bb.listCourses(data)),
      bbAssignments: (data) => account.read(() => bb.listAssignments(data)),
      transit: (data) => transit.read(data)
    },

    // Host-internal lifecycle triggers (not meant for external callers).
    _notifyVerified() {
      safeRun(verifiedListeners, { state: school.status().state, accountEpoch: account.currentEpoch() });
    },
    _notifyRecovered() {
      safeRun(recoveredListeners, { state: school.status().state, accountEpoch: account.currentEpoch(), sessionVersion: school.sessionVersion() });
    },
    _notifyInvalidated() {
      safeRun(invalidatedListeners, { accountEpoch: account.currentEpoch() });
    },
    _notifyBeforeReplace() {
      safeRun(beforeReplaceListeners);
    },
    close() {
      for (const dispose of [...pluginDisposers].reverse()) {
        try { dispose(); } catch { /* isolate */ }
      }
      pluginDisposers.clear();
      sourceLabelProviders.clear();
      agendaSourceMap.clear();
      feedSourceMap.clear();
      verifiedListeners.clear();
      recoveredListeners.clear();
      invalidatedListeners.clear();
      beforeReplaceListeners.clear();
      runtime.close();
    }
  };

  return ext;
}
