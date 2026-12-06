import assert from 'node:assert/strict';
import test from 'node:test';

import { FEED_SOURCES } from '../src/feed.mjs';
import {
  buildUserContextProfile,
  createRecommender,
  extractItemFeatures,
  normalizeForDedup,
  tokenize
} from '../src/recommender.mjs';

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 3, 10, 0, 0);

function makeMemoryStore() {
  const map = new Map();
  return {
    map,
    read: (k) => map.get(k),
    write: (k, v) => map.set(k, JSON.parse(JSON.stringify(v)))
  };
}

function getSourceMeta(id) {
  return FEED_SOURCES[id] ?? null;
}

function makeItem(id, source, title, extra = {}) {
  return {
    id,
    source,
    category: FEED_SOURCES[source]?.category ?? 'campus',
    title,
    url: `https://example.ustc.edu.cn/${id}`,
    date: extra.date ?? '2026-12-03',
    time: extra.time ?? null,
    location: extra.location ?? null,
    start: extra.start ?? null,
    end: extra.end ?? null,
    secondClassroom: extra.secondClassroom === true,
    past: extra.past === true,
    reason: ''
  };
}

test('1. zero-click cold-start ranks CS/AI items higher for CS/AI course schedules', () => {
  const rec = createRecommender({ now: () => NOW });
  const items = [
    makeItem('fin1', 'finance', '关于编报2027年度校内预算的通知'),
    makeItem('hosp1', 'hospital', '校医院内科专家坐诊排班表'),
    makeItem('ai1', 'saids', '人工智能与大模型前沿算法讲座暨机器学习研讨'),
    makeItem('cs1', 'cs-dynamic', '计算系统概论实验竞赛与开源操作系统交流会'),
    makeItem('bwc1', 'bwc', '校园下半年废弃非机动车回收处置通知')
  ];

  const ranked = rec.rank(items, {
    nowMs: NOW,
    getSourceMeta,
    userContext: {
      courseTitles: ['计算系统概论A', '机器学习与人工智能导论'],
      savedTitles: []
    }
  });

  const topTwoIds = ranked.slice(0, 2).map((x) => x.id);
  assert.ok(topTwoIds.includes('ai1'), `expected ai1 in top2, got ${topTwoIds}`);
  assert.ok(topTwoIds.includes('cs1'), `expected cs1 in top2, got ${topTwoIds}`);
  assert.match(ranked[0].reason, /课表方向相关/);
});

test('2. online feedback (like, dwell, save, dislike) persists and updates weights & rankings', () => {
  const store = makeMemoryStore();
  let nowMs = NOW;
  const rec = createRecommender({ read: store.read, write: store.write, now: () => nowMs });

  const aiItem = makeItem('ai1', 'saids', '深度学习与大模型系统研究学术报告');
  const chemItem = makeItem('chem1', 'news-research', '有机催化反应机理取得新进展');
  const finItem = makeItem('fin1', 'finance', '劳务费代扣代缴增值税税务说明');

  const beforeWeights = { ...rec.getProfile().weights };

  rec.recordFeedback({ action: 'like', itemId: aiItem.id, item: aiItem }, { getSourceMeta });
  rec.recordFeedback({ action: 'open', itemId: aiItem.id, item: aiItem, dwellMs: 25_000 }, { getSourceMeta });
  rec.recordFeedback({ action: 'dislike', itemId: finItem.id, item: finItem }, { getSourceMeta });

  // Reload from storage to confirm persistence
  const reloaded = createRecommender({ read: store.read, write: store.write, now: () => nowMs });
  const profile = reloaded.getProfile();
  assert.equal(profile.dislikedCount, 1);
  assert.ok(profile.stats.updates >= 3);
  assert.notDeepEqual(profile.weights, beforeWeights);

  const unseenAi = makeItem('ai2', 'lug-news', '大模型 Agent 与开源系统专题分享');
  const ranked = reloaded.rank([finItem, chemItem, unseenAi], { nowMs, getSourceMeta });
  assert.equal(ranked.some((x) => x.id === finItem.id), false, 'disliked item should be filtered');
  assert.equal(ranked[0].id, unseenAi.id, 'positive AI signal should lift unseen AI item');
});

test('3. dual-horizon temporal decay: short-term decays faster than long-term', () => {
  const store = makeMemoryStore();
  let nowMs = NOW;
  const rec = createRecommender({ read: store.read, write: store.write, now: () => nowMs });

  const quantumItem = makeItem('q1', 'news-research', '量子光学精密测量重要突破');
  rec.recordFeedback({ action: 'save', itemId: quantumItem.id, item: quantumItem }, { getSourceMeta });

  const initial = rec.getProfile();
  const s0 = initial.shortTermInterests.find((x) => x.term === '量子')?.weight ?? 0;
  const l0 = initial.longTermInterests.find((x) => x.term === '量子')?.weight ?? 0;
  assert.ok(s0 > 0 && l0 > 0);

  // Advance 15 days (3 half-lives for short-term, 1/3 half-life for long-term)
  nowMs += 15 * DAY;
  const later = rec.getProfile();
  const s1 = later.shortTermInterests.find((x) => x.term === '量子')?.weight ?? 0;
  const l1 = later.longTermInterests.find((x) => x.term === '量子')?.weight ?? 0;
  assert.ok(s1 / s0 < 0.2, `short term should decay sharply, ratio=${s1 / s0}`);
  assert.ok(l1 / l0 > 0.7, `long term should decay slowly, ratio=${l1 / l0}`);
});

test('4. impression-without-click fatigue penalizes ignored items', () => {
  const rec = createRecommender({ now: () => NOW });
  const itemA = makeItem('a1', 'teach-info', '教务系统日常维护通知A');
  const itemB = makeItem('b1', 'teach-info', '教务系统日常维护通知B');
  const map = new Map([[itemA.id, itemA], [itemB.id, itemB]]);
  const lookup = { getItem: (id) => map.get(id), getSourceMeta };

  // Repeatedly expose itemA without clicking it 4 times
  for (let i = 0; i < 4; i += 1) {
    rec.recordFeedback({ action: 'impression', itemIds: [itemA.id] }, lookup);
  }

  const ranked = rec.rank([itemA, itemB], { nowMs: NOW, getSourceMeta });
  assert.equal(ranked[0].id, itemB.id, 'fresh unseen itemB should rank above fatigued itemA');
});

test('5. cross-source near-duplicate titles collapse and attach alsoIn', () => {
  const rec = createRecommender({ now: () => NOW });
  const n1 = makeItem('u1', 'ustc', '关于申报2026年度国家留学基金委公派留学项目的通知', { date: '2026-12-01' });
  const n2 = makeItem('o1', 'oic', '2026年度国家留学基金委公派留学项目申报公告', { date: '2026-12-02' });
  const n3 = makeItem('t1', 'teach', '本周本科生选课补退选提醒', { date: '2026-12-03' });

  const key1 = normalizeForDedup(n1.title);
  const key2 = normalizeForDedup(n2.title);
  assert.ok(key1.includes('公派留学') && key2.includes('公派留学'));

  const ranked = rec.rank([n1, n2, n3], { nowMs: NOW, getSourceMeta });
  assert.equal(ranked.length, 2, 'near-duplicate cross-source notice should collapse into one cluster');
  const kept = ranked.find((x) => x.id === 'u1' || x.id === 'o1');
  assert.ok(kept);
  assert.equal(kept.alsoIn.length, 1);
  assert.match(kept.reason, /同步见于/);
});

test('cross-source dedup respects the seven-day boundary and still matches undated notices', () => {
  const rec = createRecommender({ now: () => NOW });
  const title = '合成留学奖学金申报结果';
  const item = (id, source, date) => ({ ...makeItem(id, source, title), date });
  const a = item('a', 'ustc', '2026-12-02');
  const sevenDays = item('b', 'oic', '2026-12-09');
  const eightDays = item('c', 'teach', '2026-12-10');
  assert.equal(rec.rank([a, sevenDays], { getSourceMeta }).length, 1);
  assert.equal(rec.rank([a, eightDays], { getSourceMeta }).length, 2);
  assert.equal(rec.rank([a, item('d', 'oic', null)], { getSourceMeta }).length, 1);
  assert.equal(rec.rank([a, item('e', 'ustc', a.date)], { getSourceMeta }).length, 2);
});

test('6. MMR and sliding-window diversity prevent consecutive same-source flooding', () => {
  const rec = createRecommender({ now: () => NOW });
  const items = [
    makeItem('n1', 'news', '校园新闻人工智能突破进展一'),
    makeItem('n2', 'news', '校园新闻人工智能算法研讨二'),
    makeItem('n3', 'news', '校园新闻大模型计算平台三'),
    makeItem('n4', 'news', '校园新闻机器学习教学改革四'),
    makeItem('s1', 'saids', '人工智能与数据科学学院学术报告通知'),
    makeItem('c1', 'cs-dynamic', '计算机学院大模型竞赛通知')
  ];

  // Give 'news' strong CTR boost to try to flood top slots
  for (let i = 0; i < 4; i += 1) {
    rec.recordFeedback({ action: 'like', itemId: 'seed-news', item: makeItem('seed-news', 'news', '人工智能大模型') }, { getSourceMeta });
  }

  const ranked = rec.rank(items, { nowMs: NOW, getSourceMeta, interests: ['人工智能'] });
  // Check top 3 does not consist solely of 'news'
  const top3Sources = ranked.slice(0, 3).map((x) => x.source);
  const newsCountTop3 = top3Sources.filter((s) => s === 'news').length;
  assert.ok(newsCountTop3 <= 2, `expected source diversity in top3, got ${top3Sources}`);
});

test('7. UCB exploration guarantees an unseen source appears inside top-8', () => {
  const rec = createRecommender({ now: () => NOW });
  const items = [];
  for (let i = 0; i < 10; i += 1) {
    const it = makeItem(`news_${i}`, 'news', `校园快讯实验室建设成果第${i}期`, { date: '2026-12-03' });
    items.push(it);
    rec.recordFeedback({ action: 'impression', itemIds: [it.id] }, { getItem: () => it, getSourceMeta });
    if (i < 5) rec.recordFeedback({ action: 'like', itemId: it.id, item: it }, { getSourceMeta });
  }
  const unexplored = makeItem('oic_1', 'oic', '海外知名高校暑期交流资助通知', { date: '2026-12-03' });
  items.push(unexplored);

  const ranked = rec.rank(items, { nowMs: NOW, getSourceMeta });
  const top8 = ranked.slice(0, 8);
  assert.ok(top8.some((x) => x.source === 'oic'), 'unexplored source should be promoted into top-8');
});

test('8. mute_source, mute_topic, set_interests, and reset work cleanly', () => {
  const rec = createRecommender({ now: () => NOW });
  const items = [
    makeItem('f1', 'finance', '年度预算编报通知'),
    makeItem('a1', 'lug', 'Linux 内核沙龙活动', { start: NOW + 2 * DAY, end: NOW + 2 * DAY + 3600_000 }),
    makeItem('s1', 'sgy', '少年班学院郭沫若奖学金答辩')
  ];

  rec.recordFeedback({ action: 'mute_source', source: 'finance' }, { getSourceMeta });
  rec.recordFeedback({ action: 'mute_topic', topic: 'college_sgy' }, { getSourceMeta });
  rec.recordFeedback({ action: 'set_interests', interests: ['Linux'] }, { getSourceMeta });

  const filtered = rec.rank(items, { nowMs: NOW, getSourceMeta });
  assert.deepEqual(filtered.map((x) => x.id), ['a1']);
  assert.match(filtered[0].reason, /兴趣匹配：Linux/);

  const unmuted = rec.recordFeedback({ action: 'unmute_source', source: 'finance' }, { getSourceMeta });
  assert.equal(unmuted.mutedSources.length, 0);

  const resetRes = rec.recordFeedback({ action: 'reset' }, { getSourceMeta });
  assert.equal(resetRes.status, 'reset');
  assert.equal(resetRes.profile.pinnedInterests.length, 0);
  assert.equal(rec.rank(items, { nowMs: NOW, getSourceMeta }).length, 3);
});

test('9. offline evaluation benchmark: personalized NDCG@10 & HitRate@5 significantly outperform baseline', () => {
  // Construct 30 diverse USTC items: 24 non-target newer notices first, 6 slightly older AI/CS targets after
  const catalog = [
    ...Array.from({ length: 24 }, (_, i) => {
      const pool = [
        ['finance', `校内设备采购与报销流程调整公告${i}`],
        ['hospital', `校医院周末内科专家门诊排班表${i}`],
        ['bwc', `校园交通安全及电动车停放管理通知${i}`],
        ['stuhome', `新生心理健康主题班会总结新闻${i}`],
        ['youth-news', `校学生武术与健美操比赛报道${i}`],
        ['sgy', `物理学前沿基础学科交叉论坛纪要${i}`]
      ];
      const [src, title] = pool[i % pool.length];
      return makeItem(`other_${i}`, src, title, { date: '2026-12-03' });
    }),
    makeItem('ai_1', 'saids', '大模型推理优化与 Agent 系统前沿报告', { date: '2026-12-01' }),
    makeItem('ai_2', 'cs-dynamic', '计算机学院操作系统内核源码剖析讲座', { date: '2026-12-01' }),
    makeItem('ai_3', 'lug', 'LUG 周末 Linux 容器与编译工具链分享', { date: '2026-12-05', start: NOW + 2 * DAY, end: NOW + 2 * DAY + 7200_000 }),
    makeItem('ai_4', 'cybersec', '网络空间安全学院 CTF 攻防赛前集训', { date: '2026-12-01' }),
    makeItem('ai_5', 'ustcnet', '校园超算与 AI 智算集群算力使用培训', { date: '2026-12-01' }),
    makeItem('ai_6', 'lug-news', '软件自由日开源大模型本地部署回顾', { date: '2026-11-30' })
  ];

  const relevantIds = new Set(['ai_1', 'ai_2', 'ai_3', 'ai_4', 'ai_5', 'ai_6']);

  function ndcgAtK(rankedList, k = 10) {
    let dcg = 0;
    let idcg = 0;
    for (let i = 0; i < Math.min(k, rankedList.length); i += 1) {
      if (relevantIds.has(rankedList[i].id)) dcg += 1 / Math.log2(i + 2);
    }
    for (let i = 0; i < Math.min(k, relevantIds.size); i += 1) {
      idcg += 1 / Math.log2(i + 2);
    }
    return dcg / idcg;
  }

  function hitRateAtK(rankedList, k = 5) {
    return rankedList.slice(0, k).filter((x) => relevantIds.has(x.id)).length / Math.min(k, relevantIds.size);
  }

  // Unpersonalized baseline (chronological / zero-signal ordering)
  const baseline = catalog;
  const baseNdcg = ndcgAtK(baseline, 10);

  // Simulate user clicking/liking 3 held-out AI/CS items before evaluating on the catalog
  const rec = createRecommender({ now: () => NOW });
  const seedClicks = [
    makeItem('seed_1', 'saids', '深度学习框架与大模型训练公开课'),
    makeItem('seed_2', 'cs-dynamic', '编译原理与开源操作系统项目申报'),
    makeItem('seed_3', 'lug', '开源社区 Linux 安全编程夜谈')
  ];
  for (const s of seedClicks) {
    rec.recordFeedback({ action: 'like', itemId: s.id, item: s }, { getSourceMeta });
    rec.recordFeedback({ action: 'open', itemId: s.id, item: s, dwellMs: 20_000 }, { getSourceMeta });
  }

  const personalized = rec.rank(catalog, {
    nowMs: NOW,
    getSourceMeta,
    userContext: { courseTitles: ['计算系统概论', '人工智能基础'] }
  });
  const persNdcg = ndcgAtK(personalized, 10);
  const persHit5 = hitRateAtK(personalized, 5);

  assert.ok(persNdcg > baseNdcg + 0.25, `expected personalized NDCG@10 (${persNdcg.toFixed(3)}) >> baseline (${baseNdcg.toFixed(3)})`);
  assert.ok(persNdcg >= 0.75, `expected strong NDCG@10 >= 0.75, got ${persNdcg.toFixed(3)}`);
  assert.ok(persHit5 >= 0.8, `expected HitRate@5 >= 0.8, got ${persHit5.toFixed(3)}`);
});

test('tokenizer and context builder handle empty/mixed strings safely', () => {
  assert.deepEqual(tokenize(''), []);
  const toks = tokenize('关于 CS1002A 大模型 Agent 实验的通知');
  assert.ok(toks.includes('cs1002a'));
  assert.ok(toks.includes('agent'));
  assert.ok(toks.includes('大模型'));

  const feat = extractItemFeatures(makeItem('x', 'news', '普通校园新闻'), FEED_SOURCES.news, NOW);
  assert.ok(Array.isArray(feat.topics));

  const ctx = buildUserContextProfile({ courseTitles: ['人工智能基础'] });
  assert.equal(ctx.hasCourseContext, true);
  assert.ok(ctx.topicWeights.get('ai_cs') > 0);
});

test('10. profile and reasons use readable topics instead of raw tokenizer fragments', () => {
  const store = makeMemoryStore();
  const rec = createRecommender({ read: store.read, write: store.write, now: () => NOW });
  const music = makeItem('music1', 'lug', '古琴专场音乐会', { date: '2026-12-05', start: NOW + 2 * DAY });
  const chem = makeItem('chem1', 'news-research', '有机催化反应机理取得新进展');

  rec.recordFeedback({ action: 'like', itemId: music.id, item: music }, { getSourceMeta });
  const profile = rec.getProfile();
  const topic = profile.topics.find((entry) => entry.id === 'activity_club');
  assert.ok(topic, 'activity topic should be shown');
  assert.equal(topic.label, '社团文化与二课活动');
  assert.ok(topic.sourceLabels.includes('资讯反馈'));
  assert.ok(profile.topics.every((entry) => typeof entry.label === 'string' && entry.label.length >= 4));

  const ranked = rec.rank([chem, music], { nowMs: NOW, getSourceMeta });
  const musicRanked = ranked.find((entry) => entry.id === music.id);
  assert.match(musicRanked.reason, /社团文化与二课活动/);
  assert.doesNotMatch(musicRanked.reason, /古琴|乐会|动中/);
});

test('11. explicit search is weak, deduplicated and stores no query text', () => {
  const store = makeMemoryStore();
  let nowMs = NOW;
  const rec = createRecommender({ read: store.read, write: store.write, now: () => nowMs });

  const first = rec.recordSearch({ keyword: '音乐会', channel: 'chat' });
  const second = rec.recordSearch({ keyword: '音乐会', channel: 'feed' });
  assert.equal(first.status, 'recorded');
  assert.equal(second.status, 'deduped');
  assert.equal(second.topics[0].topic, 'activity_club');
  assert.equal(JSON.stringify(store.map.get('recommender')).includes('音乐会'), false);

  const profile = rec.getProfile();
  const topic = profile.topics.find((entry) => entry.id === 'activity_club');
  assert.ok(topic.searchWeight > 0);
  assert.ok(topic.sourceLabels.includes('对话反馈'));

  const music = makeItem('music1', 'lug', '古琴专场音乐会', { date: '2026-12-05', start: NOW + 2 * DAY });
  const other = makeItem('music2', 'lug', '开源技术分享会', { date: '2026-12-06', start: NOW + 3 * DAY });
  const ranked = rec.rank([other, music], { nowMs, getSourceMeta });
  assert.match(ranked.find((entry) => entry.id === music.id).reason, /最近搜索过/);

  nowMs += 30 * DAY;
  const later = rec.getProfile().topics.find((entry) => entry.id === 'activity_club');
  assert.ok(!later || later.searchWeight < 0.01, 'search evidence must fade quickly');
});

test('12. confirmed registration snapshots are account-scoped, series-deduped and cancellable', () => {
  const store = makeMemoryStore();
  const rec = createRecommender({ read: store.read, write: store.write, now: () => NOW });
  const items = [
    { itemId: '101', title: '古琴专场音乐会（第一场）', start: NOW + 2 * DAY, seriesKey: 'series-music' },
    { itemId: '102', title: '古琴专场音乐会（第二场）', start: NOW + 3 * DAY, seriesKey: 'series-music' }
  ];
  rec.setAccountKey('account-a');
  rec.syncRegistrationSnapshot({ accountKey: 'account-a', items, complete: true, readAt: NOW });
  let profile = rec.getProfile();
  assert.equal(profile.registeredActivities, 2);
  const registered = profile.topics.find((entry) => entry.id === 'activity_club');
  assert.ok(registered.sourceLabels.includes('已报名二课'));

  // An incomplete read adds but never removes.
  rec.syncRegistrationSnapshot({ accountKey: 'account-a', items: [], complete: false, readAt: NOW });
  assert.equal(rec.getProfile().registeredActivities, 2);

  // An authoritative complete read removes only the missing registration.
  rec.syncRegistrationSnapshot({ accountKey: 'account-a', items: [items[1]], complete: true, readAt: NOW });
  assert.equal(rec.getProfile().registeredActivities, 1);

  const music = makeItem('music1', 'lug', '古琴专场音乐会', { date: '2026-12-05', start: NOW + 2 * DAY });
  const other = makeItem('other1', 'lug', '开源技术分享会', { date: '2026-12-06', start: NOW + 3 * DAY });
  const ranked = rec.rank([other, music], { nowMs: NOW, getSourceMeta });
  assert.match(ranked.find((entry) => entry.id === music.id).reason, /已报名相关二课/);

  const cancelAt = NOW + 10 * 60_000;
  const canceled = rec.cancelRegistration({ accountKey: 'account-a', itemId: '102', verifiedAt: cancelAt });
  assert.equal(canceled.status, 'canceled');
  assert.equal(rec.getProfile().registeredActivities, 0);

  // An in-flight read that started before the cancellation must not re-add it.
  rec.syncRegistrationSnapshot({
    accountKey: 'account-a', items: [items[1]], complete: true, readAt: NOW + 60_000
  });
  assert.equal(rec.getProfile().registeredActivities, 0);

  // A newer authoritative read means the owner re-enrolled.
  rec.syncRegistrationSnapshot({
    accountKey: 'account-a', items: [items[1]], complete: true, readAt: cancelAt + 60_000
  });
  assert.equal(rec.getProfile().registeredActivities, 1);

  // A repeated status read for the old cancellation must not clear the newer enrollment.
  const repeated = rec.cancelRegistration({ accountKey: 'account-a', itemId: '102', verifiedAt: cancelAt });
  assert.equal(repeated.status, 'newer-enrollment');
  assert.equal(rec.getProfile().registeredActivities, 1);

  rec.setAccountKey('account-b');
  assert.equal(rec.getProfile().registeredActivities, 0);
  const stale = rec.cancelRegistration({ accountKey: 'account-a', itemId: '102' });
  assert.equal(stale.status, 'stale');
  const staleSnapshot = rec.syncRegistrationSnapshot({
    accountKey: 'account-a', items, complete: true, readAt: NOW
  });
  assert.equal(staleSnapshot.status, 'stale');
  assert.equal(rec.getProfile().registeredActivities, 0);
});

test('13. topic tuning enforces strength boundaries, dedup, undo and manual priority', () => {
  const store = makeMemoryStore();
  const rec = createRecommender({ read: store.read, write: store.write, now: () => NOW });

  const forbidden = rec.tuneTopic({ topic: 'activity_club', direction: 'more', strength: 'heavy' });
  assert.equal(forbidden.status, 'forbidden');
  assert.equal(rec.getProfile().topicAdjustments.length, 0);

  const light = rec.tuneTopic({ topic: 'activity_club', direction: 'more', strength: 'light' });
  assert.equal(light.status, 'adjusted');
  const upgraded = rec.tuneTopic({ topic: 'activity_club', direction: 'more', strength: 'medium' });
  assert.equal(upgraded.status, 'adjusted');
  assert.equal(upgraded.upgraded, true);
  const duplicate = rec.tuneTopic({ topic: 'activity_club', direction: 'more', strength: 'medium' });
  assert.equal(duplicate.status, 'deduped', 'same topic+direction+source must not accumulate');

  const hostVerified = rec.tuneTopic(
    { topic: 'activity_club', direction: 'more', strength: 'heavy' },
    { verifiedInstruction: true }
  );
  assert.equal(hostVerified.status, 'adjusted');
  assert.equal(hostVerified.upgraded, true);

  const desktop = rec.tuneTopic({ topic: 'activity_club', direction: 'more', strength: 'heavy', source: 'desktop' });
  assert.equal(desktop.status, 'adjusted');
  let profile = rec.getProfile();
  const tuned = profile.topics.find((entry) => entry.id === 'activity_club');
  assert.ok(tuned.sourceLabels.includes('对话反馈'));
  assert.ok(tuned.sourceLabels.includes('桌面手动'));
  assert.ok(Math.abs(tuned.tuneWeight) <= 0.3);

  rec.recordFeedback({ action: 'set_interests', interests: ['古琴'] });
  rec.recordFeedback({ action: 'mute_topic', topic: 'activity_club' });
  profile = rec.getProfile();
  assert.deepEqual(profile.pinnedInterests, ['古琴']);
  assert.ok(profile.mutedTopics.includes('activity_club'));
  const mutedRank = rec.rank([makeItem('music1', 'lug', '古琴专场音乐会', { start: NOW + 2 * DAY })], {
    nowMs: NOW,
    getSourceMeta
  });
  assert.equal(mutedRank.length, 0, 'automatic tuning must not unmute a muted topic');

  rec.recordFeedback({ action: 'unmute_topic', topic: 'activity_club' });
  const ranked = rec.rank([makeItem('music1', 'lug', '古琴专场音乐会', { start: NOW + 2 * DAY })], {
    nowMs: NOW,
    getSourceMeta
  });
  assert.match(ranked[0].reason, /希望多推/);

  const undone = rec.undoTopicAdjustment({ adjustmentId: light.undoId });
  assert.equal(undone.status, 'undone');
  assert.equal(rec.getProfile().topicAdjustments.some((entry) => entry.id === light.undoId), false);
  const missing = rec.undoTopicAdjustment({ adjustmentId: light.undoId });
  assert.equal(missing.status, 'not-found');
});
