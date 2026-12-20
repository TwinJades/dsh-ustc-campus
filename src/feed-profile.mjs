import { z } from 'zod';
import { CampusInputError } from './faults.mjs';

const identityChanges = z.strictObject({
  autoEnabled: z.boolean().optional(), youthGapBoostEnabled: z.boolean().optional(), resetManual: z.boolean().optional(),
  manual: z.strictObject({
    focusStages: z.array(z.enum(['course_credits', 'youth_credits', 'research_competition', 'grad_admission', 'abroad', 'career'])).max(6).optional()
  }).optional()
});

export function createFeedProfile({ campus, school, personal, transit, trainingPlan, account, sourceLabels, externalFeedSources = () => [] }) {
  let profileSnapshot, profileOwner;
  const externalFeedCache = new Map();
  const FEED_EXT_TIMEOUT_MS = 8_000;

  async function refreshExternalFeeds(force = false) {
    const sources = typeof externalFeedSources === 'function' ? externalFeedSources() : [];
    const current = Date.now();
    await Promise.all(sources.map(async (src) => {
      const prev = externalFeedCache.get(src.id);
      if (!force && prev && current - prev.fetchedAt < (src.maxAge ?? 30 * 60_000)) return;
      try {
        const items = await Promise.race([
          Promise.resolve().then(() => src.load({ force })),
          new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), FEED_EXT_TIMEOUT_MS))
        ]);
        const normalized = (Array.isArray(items) ? items : [])
          .filter(item => item && typeof item === 'object' && item.id && item.title)
          .map(item => ({ ...item, source: item.source || src.id }));
        externalFeedCache.set(src.id, {
          items: normalized,
          status: { id: src.id, label: src.label, ok: true, count: normalized.length, fetchedAt: Date.now() },
          fetchedAt: Date.now()
        });
      } catch {
        if (!prev) {
          externalFeedCache.set(src.id, {
            items: [],
            status: { id: src.id, label: src.label, ok: false, count: 0, fetchedAt: null },
            fetchedAt: Date.now()
          });
        }
      }
    }));
  }

  function externalFeedData() {
    const sources = typeof externalFeedSources === 'function' ? externalFeedSources() : [];
    const activeIds = new Set(sources.map(s => s.id));
    for (const key of externalFeedCache.keys()) {
      if (!activeIds.has(key)) externalFeedCache.delete(key);
    }
    const extraItems = [];
    const extraSources = [];
    for (const src of sources) {
      const cached = externalFeedCache.get(src.id);
      if (cached) {
        extraItems.push(...cached.items);
        extraSources.push(cached.status);
      }
    }
    return { extraItems, extraSources };
  }
  function reconcileIdentity() {
    const accountKey = school.feedAccountKey();
    const snapshot = personal.recommendationSnapshot();
    if (profileSnapshot !== snapshot || profileOwner !== accountKey) {
      profileSnapshot = snapshot;
      profileOwner = accountKey;
      if (accountKey) campus.recommender.setAccountProfile({ accountKey, fields: snapshot.fields, sources: snapshot.sources });
    }
    const behavioral = campus.recommender.identityAutoEnabled()
      ? new Set([...campus.recommendationCampusZones(snapshot), ...(!accountKey ? transit.campusZones() : [])]) : [];
    campus.recommender.setBehaviorCampusZones([...behavioral]);
    return snapshot;
  }

  function refreshIdentity(readTrainingPlan = trainingPlan.read) {
    if (school.status().state !== 'connected' || !school.feedAccountKey() || !campus.recommender.identityAutoEnabled()) return;
    const epoch = account.currentEpoch();
    void personal.refreshRecommendationProfile({ readTrainingPlan })
      .then(() => { if (epoch === account.currentEpoch()) reconcileIdentity(); }).catch(() => {});
  }

  function readFeedProfile() {
    reconcileIdentity();
    refreshIdentity();
    const extLabels = Object.fromEntries((typeof externalFeedSources === 'function' ? externalFeedSources() : []).map(s => [s.id, s.label]));
    return { ...campus.feedProfile(), sourceLabels: { ...campus.sourceLabels(), ...extLabels, ...sourceLabels() } };
  }

  function recordFeedFeedback(data) {
    if (data.action === 'reset' && data.confirm !== true) throw new CampusInputError('请先确认清空本地兴趣画像。');
    const result = campus.recordFeedFeedback(data);
    return result?.profile ? { ...result, profile: readFeedProfile() } : result;
  }
  const queryFeed = (data = {}) => {
    const recommended = data.sort === 'recommended' || data.sort === 'recommend';
    const trusted = recommended ? reconcileIdentity() : undefined;
    const ext = externalFeedData();
    const feedPersonal = personal.feed();
    const mergedExtraItems = [...(feedPersonal.extraItems ?? []), ...ext.extraItems];
    const mergedExtraSources = [...(feedPersonal.extraSources ?? []), ...ext.extraSources];
    return campus.queryFeed({
      ...data,
      ...(recommended && { courseTitles: personal.courseTitles() }),
      ...feedPersonal,
      extraItems: mergedExtraItems,
      extraSources: mergedExtraSources
    }, trusted);
  };
  async function refreshFeed(options = {}) {
    refreshIdentity();
    const [result] = await Promise.all([
      campus.refresh(options), personal.refreshFeed(options.force === true), refreshExternalFeeds(options.force === true)
    ]);
    return result;
  }
  function changeIdentity(data) {
    const patch = identityChanges.safeParse(data);
    if (!patch.success) throw new CampusInputError('校园身份设置无效。');
    campus.recommender.setIdentityPreferences(patch.data);
    if (patch.data.autoEnabled === true) profileSnapshot = undefined;
    return { status: 'saved', profile: readFeedProfile() };
  }

  return { reconcileIdentity, refreshIdentity, readFeedProfile, recordFeedFeedback, queryFeed, refreshFeed, changeIdentity,
    clear() {
      profileSnapshot = profileOwner = undefined;
      campus.recommender.setBehaviorCampusZones([]);
    }
  };
}
