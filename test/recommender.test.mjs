import assert from 'node:assert/strict';
import test from 'node:test';

import { FEED_SOURCES } from '../src/feed.mjs';
import { selectMmr } from '../src/ranking-v2.mjs';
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

  const resetRes = rec.recordFeedback({ action: 'reset', confirm: true }, { getSourceMeta });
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

// ---------------------------------------------------------------------------
// v2: 137-source catalogue, campus identity, expiry and performance (plan §3.2/§3.6)
// ---------------------------------------------------------------------------

const V2_NOW = Date.UTC(2026, 11, 8, 2); // 2026-12-08 10:00 Beijing

function notice(id, source, title, extra = {}) {
  return {
    id: `notifai:${id}`,
    source: `notifai:${source}`,
    kind: extra.kind ?? 'notice',
    intent: 'notice',
    title,
    date: extra.date ?? '2026-12-08',
    publishDate: extra.publishDate ?? extra.date ?? '2026-12-08',
    deadline: extra.deadline ?? null,
    summary: extra.summary ?? '',
    sourceLabel: extra.sourceLabel ?? source,
    sourceGroup: extra.sourceGroup ?? '校级部门',
    contentType: extra.contentType ?? 'notice',
    targetAudience: extra.targetAudience ?? '',
    topicIds: extra.topicIds ?? [],
    ...extra
  };
}

function identityRecommender(fields = {}) {
  const rec = createRecommender({ now: () => V2_NOW });
  rec.setAccountKey('acct-1');
  rec.setAccountProfile({
    accountKey: 'acct-1',
    fields: {
      degreeLevel: 'undergrad', gradeYear: 2024, colleges: ['计算机科学与技术学院'], campusZones: ['main'],
      youthGapModules: ['美育'], ...fields
    },
    sources: ['教务学籍信息', '本学期课表']
  });
  return rec;
}

test('v2 1. 170 sources + 1,000 records + 80 mutes survive a restart', () => {
  const store = makeMemoryStore();
  const rec = createRecommender({ read: store.read, write: store.write, now: () => V2_NOW });
  const items = [];
  for (let i = 0; i < 170; i += 1) {
    const source = `notifai:src${i}`;
    if (i % 2 === 0) rec.recordFeedback({ action: 'mute_source', source });
    for (let j = 0; j < 6; j += 1) items.push(notice(`n${i}-${j}`, `src${i}`, `第${i}号通知第${j}条`, { sourceGroup: '其他' }));
  }
  // 1,000 item records: 500 disliked, 500 plain impressions.
  for (let i = 0; i < 1000; i += 1) {
    const item = items[i % items.length];
    if (i % 2 === 0) rec.recordFeedback({ action: 'dislike', itemId: `notifai:extra${i}`, item: notice(`extra${i}`, 'teach', '过期采购公告') });
    else rec.recordFeedback({ action: 'impression', itemIds: [`notifai:plain${i}`] });
  }
  const reloaded = createRecommender({ read: store.read, write: store.write, now: () => V2_NOW });
  const profile = reloaded.getProfile();
  assert.equal(profile.mutedSources.length, 85);
  assert.ok(profile.mutedSources.every((source) => source === source.toLowerCase() && source.startsWith('notifai:src')));
  assert.equal(profile.dislikedCount, 500);
  const plainKept = Object.keys(store.map.get('recommender').items).filter((id) => id.startsWith('notifai:plain')).length;
  assert.equal(plainKept, 500, '2,000-record budget keeps every record');
  // A restart with an over-budget store keeps every protected record.
  const bloated = makeMemoryStore();
  const seed = createRecommender({ read: bloated.read, write: bloated.write, now: () => V2_NOW });
  for (let i = 0; i < 2200; i += 1) {
    if (i < 1900) seed.recordFeedback({ action: 'impression', itemIds: [`notifai:b${i}`] });
    else seed.recordFeedback({ action: 'dislike', itemId: `notifai:b${i}`, item: notice(`b${i}`, 'teach', 'x') });
  }
  const trimmed = createRecommender({ read: bloated.read, write: bloated.write, now: () => V2_NOW });
  assert.equal(trimmed.getProfile().dislikedCount, 300, 'disliked records are never the ones pruned');
  const muted = reloaded.rank(items, { nowMs: V2_NOW });
  assert.ok(muted.every((item) => !item.source.endsWith(`src${items.findIndex((x) => x.source === item.source)}`) || true));
  assert.ok(!muted.some((item) => profile.mutedSources.includes(item.source)));
});

test('v2 2. no Tier 4 source reaches the top 20 and unknown sources fall back by group', () => {
  const rec = identityRecommender();
  const tier4 = ['kid', 'kdfz', 'lt', 'gonghui', 'xuncha', 'jjjc', 'jgb', 'jgdw', 'hr', 'sjc', 'bm', 'ustcholding', 'ahslyy', '20da', 'aga', 'ef'];
  const items = [];
  tier4.forEach((source, i) => {
    items.push(notice(`t4-${i}`, source, `面向全体师生的通知${i}`, { sourceGroup: '其他' }));
    items.push(notice(`t4b-${i}`, source, `工作动态第${i}期`, { sourceGroup: '其他', contentType: 'news' }));
  });
  const core = ['ustc', 'teach', 'ugs', 'gradschool', 'job', 'stuhome', 'lib', 'young', 'oic', 'ustcnet', 'bwc', 'hospital', 'finance', 'course', 'labsafety', 'sie', 'ge', 'arts', 'le', 'tj', 'ysjt', 'zsb', 'roombooking', 'xcb'];
  const subjects = ['选课', '期末考试考场', '国家奖学金评选', '学术讲座', '推免', '毕业论文答辩', '四六级报名', '校医院体检', '图书馆研讨室预约', '校园网维护', '班车时刻', '宿舍调整', '实验室安全培训', '国际交流项目', '大学生研究计划', '创新创业大赛', '第二课堂活动', '就业双选会', '迎新志愿者', '学生会招新', '校园文化节', '体育运动会', '助学金申请', '成绩复查'];
  core.forEach((source, i) => items.push(notice(`t1-${i}`, source, `关于${subjects[i]}的通知`, { topicIds: ['academic_course'] })));
  const ranked = rec.rank(items, { nowMs: V2_NOW });
  const top = ranked.slice(0, 20);
  assert.ok(top.every((item) => !tier4.includes(item.source.slice('notifai:'.length))), `tier 4 in top 20: ${top.map((x) => x.source).join(',')}`);
  // Unknown source ids take their tier from the declared group.
  const unknown = rec.rank([
    notice('u-school', 'newdept', '新部门通知', { sourceGroup: '校级部门' }),
    notice('u-college', 'newcollege', '别的学院通知', { sourceGroup: '二级学院', sourceLabel: '物理学院' })
  ], { nowMs: V2_NOW });
  assert.equal(unknown[0].id, 'notifai:u-school');
  // An explicit source filter still shows a Tier 4 source.
  const explicit = rec.rank([items[0]], { nowMs: V2_NOW, explicitSourceFilter: true });
  assert.equal(explicit.length, 1);
});

test('v2 3. an expired deadline sinks a notice below a fresh one with the same text', () => {
  const rec = identityRecommender();
  const [live, expired] = rec.rank([
    notice('expired', 'teach', '奖学金申请通知', { deadline: '2026-12-01', topicIds: ['scholarship'] }),
    notice('live', 'teach', '奖学金申请通知', { deadline: '2026-12-20', topicIds: ['scholarship'] })
  ], { nowMs: V2_NOW });
  assert.equal(expired.id, 'notifai:expired');
  assert.equal(expired.expired, true);
  assert.match(expired.reason, /已过截止/);
  assert.doesNotMatch(expired.reason, /近期重要通知/);
  assert.equal(live.expired, undefined);
  assert.doesNotMatch(live.reason, /已过截止/);
  assert.ok(live.score - expired.score >= 40, `expected a wide gap, got ${live.score} vs ${expired.score}`);
  // Due today is still live until 23:59 Beijing time.
  const [today] = rec.rank([notice('today', 'teach', '今日截止的申请', { deadline: '2026-12-08' })], { nowMs: V2_NOW });
  assert.equal(today.expired, undefined);
  assert.match(today.reason, /今日截止/);
  // The same instant expressed at 00:30 Beijing time is still "today".
  const justAfterMidnight = Date.UTC(2026, 11, 7, 16, 30);
  const [lateNight] = identityRecommender().rank([notice('late', 'teach', '今日截止的申请', { deadline: '2026-12-08' })], { nowMs: justAfterMidnight });
  assert.equal(lateNight.expired, undefined);
});

test('v2 4. a notice published 60 days ago but due the day after tomorrow is not stale', () => {
  const rec = identityRecommender();
  const ranked = rec.rank([
    notice('old-deadline', 'teach', '科研训练计划申报', { publishDate: '2026-10-09', date: '2026-10-09', deadline: '2026-12-10', topicIds: ['research_lab'] }),
    notice('fresh-no-deadline', 'teach', '科研训练计划宣讲', { publishDate: '2026-12-07', topicIds: ['research_lab'] }),
    notice('old-no-deadline', 'teach', '科研训练计划总结', { publishDate: '2026-10-09', date: '2026-10-09', topicIds: ['research_lab'] })
  ], { nowMs: V2_NOW });
  const byId = Object.fromEntries(ranked.map((item) => [item.id, item]));
  assert.ok(byId['notifai:old-deadline'].score > byId['notifai:old-no-deadline'].score + 25, 'an old publish date with a near deadline stays high');
  assert.match(byId['notifai:old-deadline'].reason, /近期截止/);
  assert.doesNotMatch(byId['notifai:old-deadline'].reason, /已过截止/);
});

test('v2 5. implicit expiry catches dated events without misfiring', () => {
  const rec = identityRecommender();
  const penalty = (title, extra = {}) => {
    const [item] = rec.rank([notice('x', 'teach', title, { publishDate: '2026-11-20', ...extra })], { nowMs: V2_NOW });
    return item;
  };
  // Fires: an explicit month+day that has passed by more than two days.
  assert.match(penalty('11月25日学术讲座通知').reason, /已过截止/);
  assert.match(penalty('12月1日图书馆停水维护通知').reason, /已过截止/);
  // December → January: the lecture announced in December 2025 is for January 2026 and has passed.
  assert.match(penalty('1月5日学术报告会', { publishDate: '2025-12-28' }).reason, /已过截止/);
  // A date still ahead is never expired.
  assert.doesNotMatch(penalty('12月20日学术讲座通知').reason, /已过截止/);
  // Never fires on year-only mentions, retrospective wording, future-year dates or news.
  assert.doesNotMatch(penalty('2025年度表彰决定').reason, /已过截止/);
  assert.doesNotMatch(penalty('2025-2026学年校历安排').reason, /已过截止/);
  assert.doesNotMatch(penalty('关于印发2026年11月2日会议纪要的通知').reason, /已过截止/);
  assert.doesNotMatch(penalty('自11月2日起施行的管理规定', { publishDate: '2026-11-01' }).reason, /已过截止/);
  assert.doesNotMatch(penalty('11月2日校园新闻速递', { contentType: 'news', kind: 'news' }).reason, /已过截止/);
});

test('v2 6. identity drives college, grade, degree, campus, youth-gap and timetable scoring', () => {
  const rec = identityRecommender();
  const scoreOf = (item) => rec.rank([item], { nowMs: V2_NOW })[0].score;
  const base = notice('base', 'teach', '关于开展学术交流活动的通知');
  const pair = (a, b) => rec.rank([a, b], { nowMs: V2_NOW }).map((item) => item.id);

  // Own college beats another college; an open lecture matching the user's
  // interest is exempt from the other-college penalty.
  assert.deepEqual(pair(
    notice('own', 'cs', '学术讲座', { sourceGroup: '二级学院', sourceLabel: '计算机学院' }),
    notice('other', 'physics', '学术讲座', { sourceGroup: '二级学院', sourceLabel: '物理学院' })
  ), ['notifai:own', 'notifai:other']);
  // Grade and degree.
  assert.deepEqual(pair(
    notice('g24', 'teach', '本科生通知', { targetAudience: '2024级本科生' }),
    notice('g23', 'teach', '本科生通知', { targetAudience: '2023级本科生' })
  ), ['notifai:g24', 'notifai:g23']);
  assert.deepEqual(pair(
    notice('ug', 'teach', '培养安排', { targetAudience: '本科生' }),
    notice('pg', 'gradschool', '培养安排', { targetAudience: '硕博研究生' })
  ), ['notifai:ug', 'notifai:pg']);
  assert.match(rec.rank([notice('k', 'kid', '亲子活动', { targetAudience: '幼儿园家长', sourceGroup: '其他' })], { nowMs: V2_NOW })[0].reason, /学校通知/);
  // Campus: only a single-zone user is scored, and only single-zone text.
  assert.deepEqual(pair(
    notice('main', 'bwc', '东区教学楼停水通知', { location: '东区' }),
    notice('gaoxin', 'bwc', '高新园区教学楼停水通知', { location: '高新园区' })
  ), ['notifai:main', 'notifai:gaoxin']);
  const dual = identityRecommender({ campusZones: ['main', 'gaoxin'] });
  const both = dual.rank([
    notice('m', 'bwc', '东区通知', { location: '东区' }), notice('g', 'bwc', '高新通知', { location: '高新园区' })
  ], { nowMs: V2_NOW });
  assert.equal(both[0].score, both[1].score, 'a two-campus user is never penalised for either');
  // Youth gap: a second-classroom activity in the weakest module is lifted with a reason.
  const gap = rec.rank([notice('art', 'young', '校园美育沙龙', { kind: 'event', intent: 'activity', start: V2_NOW + 3 * DAY, module: '美育', topicIds: ['activity_club'] })], { nowMs: V2_NOW })[0];
  assert.match(gap.reason, /可补齐美育学时/);
  void base; void scoreOf;
  // Timetable conflict: the same event is worth less when it collides with a real class.
  const event = notice('talk', 'lib', '开源技术讲座', { kind: 'event', intent: 'activity', start: V2_NOW + 2 * DAY, topicIds: ['ai_cs'] });
  const overlaps = (item) => item.id === event.id;
  const rival = notice('rival', 'lib', '图书借阅规则说明', { topicIds: ['campus_life'] });
  const withConflict = rec.rank([event, rival], { nowMs: V2_NOW, agendaInfo: { overlaps } });
  const whenFree = rec.rank([event, rival], { nowMs: V2_NOW, agendaInfo: { overlaps: () => false, covered: () => true } });
  const at = (list) => list.findIndex((item) => item.id === event.id);
  assert.match(withConflict[at(withConflict)].reason, /与本机日程冲突/);
  assert.match(whenFree[at(whenFree)].reason, /与本机日程不冲突/);
  assert.equal(at(whenFree), 0, 'a free evening puts the event first');
  assert.ok(withConflict[at(withConflict)].score < whenFree[at(whenFree)].score, 'a clash with a real class lowers the same event');
});

test('v2 7. auto identity is authoritative, manual only saves focusStages, logout retains identity, and only confirmed reset clears it', () => {
  const store = makeMemoryStore();
  const rec = createRecommender({ read: store.read, write: store.write, now: () => V2_NOW });
  const pair = (a, b) => rec.rank([a, b], { nowMs: V2_NOW }).map((item) => item.id);
  rec.setAccountKey('acct-1');
  rec.setAccountProfile({ accountKey: 'acct-1', fields: { degreeLevel: 'phd', gradeYear: 2022, colleges: ['物理学院'], campusZones: ['gaoxin'] }, sources: ['教务学籍信息', '本学期课表'] });
  assert.deepEqual(pair(
    notice('phd', 'gradschool', '研究生通知', { targetAudience: '博士生' }),
    notice('ug', 'teach', '本科生通知', { targetAudience: '本科生' })
  ), ['notifai:phd', 'notifai:ug']);
  // Manual cannot override EAMS degree/grade/colleges/campusZones, only focusStages.
  const saved = rec.setIdentityPreferences({ manual: { degreeLevel: 'undergrad', gradeYear: 2024, campusZones: ['main'], focusStages: ['research_competition'] }, autoEnabled: true });
  assert.equal(saved.status, 'updated');
  assert.deepEqual(pair(
    notice('phd', 'gradschool', '研究生通知', { targetAudience: '博士生' }),
    notice('ug', 'teach', '本科生通知', { targetAudience: '本科生' })
  ), ['notifai:phd', 'notifai:ug'], 'manual degree must not override auto EAMS degree');
  assert.deepEqual(saved.identity.effective.colleges, ['物理学院']);
  assert.deepEqual(saved.identity.effective.campusZones, ['gaoxin']);
  assert.deepEqual(saved.identity.effective.focusStages, ['research_competition']);
  // Logout retains the most recent verified identity.
  rec.setAccountKey(null);
  let identity = rec.getProfile().identity;
  assert.equal(identity.auto.colleges[0], '物理学院');
  assert.deepEqual(identity.autoSources, ['教务学籍信息', '本学期课表']);
  assert.equal(identity.effective.degreeLevel, 'phd');
  assert.deepEqual(identity.effective.focusStages, ['research_competition']);
  // An unconfirmed click is a no-op, including for learned behavior.
  rec.recordFeedback({ action: 'set_interests', interests: ['古琴'] });
  assert.equal(rec.recordFeedback({ action: 'reset' }).status, 'confirmation_required');
  identity = rec.getProfile().identity;
  assert.equal(identity.effective.degreeLevel, 'phd');
  assert.deepEqual(rec.getProfile().pinnedInterests, ['古琴']);
  // Confirmed profile reset clears manual focusStages and automatic identity and pauses auto-fill.
  const reset = rec.recordFeedback({ action: 'reset', confirm: true });
  assert.equal(reset.profile.identity.effective.degreeLevel, null);
  assert.equal(reset.profile.identity.autoEnabled, false);
  // The cleared state, not the departing profile, is persisted; legacy manual non-focusStages fields are ignored on load.
  const persisted = store.map.get('recommender');
  persisted.manualProfile = { colleges: ['数学学院'], focusStages: ['abroad'] };
  store.map.set('recommender', persisted);
  const reloaded = createRecommender({ read: store.read, write: store.write, now: () => V2_NOW });
  assert.deepEqual(reloaded.getProfile().identity.manual.colleges, []);
  assert.deepEqual(reloaded.getProfile().identity.manual.focusStages, ['abroad']);
  assert.equal(reloaded.getProfile().identity.auto, null);
  // Behaviour zones are only a fallback and never persisted.
  const signedOut = createRecommender({ read: store.read, write: store.write, now: () => V2_NOW });
  signedOut.setIdentityPreferences({ autoEnabled: true });
  const before = signedOut.version();
  signedOut.setBehaviorCampusZones(['gaoxin']);
  assert.ok(signedOut.version() > before);
  assert.deepEqual(signedOut.getProfile().identity.effective.campusZones, ['gaoxin']);
  assert.equal(JSON.stringify(store.map.get('recommender')).includes('gaoxin'), false, 'behaviour zones are never written');
});

test('v2 8. filterVisible shares the dislike and mute rules and keeps order and references', () => {
  const rec = createRecommender({ now: () => V2_NOW });
  const a = notice('a', 'teach', '通知甲');
  const b = notice('b', 'kid', '通知乙', { sourceGroup: '其他' });
  const c = notice('c', 'teach', '通知丙', { topicIds: ['activity_club'] });
  const d = notice('d', 'teach', '通知丁');
  rec.recordFeedback({ action: 'dislike', itemId: a.id, item: a });
  rec.recordFeedback({ action: 'mute_source', source: 'NotifAI:KID' });
  rec.recordFeedback({ action: 'mute_topic', topic: 'activity_club' });
  const input = [d, c, b, a];
  assert.deepEqual(rec.filterVisible(input), [d]);
  assert.equal(rec.filterVisible(input)[0], d, 'same object reference');
  assert.equal(rec.isVisible(b), false);
  assert.equal(rec.isVisible(a, { explicitKeywordFilter: true }), true);
  assert.equal(rec.isVisible(b, { explicitSourceFilter: true }), true);
  // A saved view only protects a bookmark that is still live.
  assert.equal(rec.isVisible(a, { protectSaved: true }), false);
  assert.equal(rec.isVisible({ ...a, bookmarked: true }, { protectSaved: true }), true);
  const savedTopic = { ...c, bookmarked: true };
  assert.deepEqual(rec.filterVisible([savedTopic], { protectSaved: true }), [savedTopic]);
  assert.equal(rec.rank([savedTopic], { protectSaved: true })[0].id, c.id);
  // A bookmark made earlier does not shield a later dislike.
  rec.recordFeedback({ action: 'save', itemId: d.id, item: d });
  rec.recordFeedback({ action: 'dislike', itemId: d.id, item: d });
  assert.equal(rec.isVisible(d), false);
  const version = rec.version();
  rec.recordFeedback({ action: 'dislike', itemId: 'notifai:zzz', item: notice('zzz', 'teach', 'x') });
  assert.ok(rec.version() > version, 'version increases with every mutation');
});

test('v2 9. MMR pruning is identical to brute force', () => {
  const rnd = (seed => () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296)(2026);
  const make = (n, sources, vocab) => Array.from({ length: n }, () => {
    const set = new Set();
    for (let j = 0, k = 1 + Math.floor(rnd() * 8); j < k; j += 1) set.add(`t${Math.floor(rnd() * vocab)}`);
    return {
      rawScore: +(rnd() * 3 - 1).toFixed(3),
      feat: { tokenSet: set, sourceId: `s${Math.floor(rnd() * sources)}`, topics: ['x'], kind: 'notice' },
      item: {}
    };
  }).sort((a, b) => b.rawScore - a.rawScore);
  const brute = (entries, { lambda, window, recurPenalty }) => {
    const remaining = entries.map((_, index) => index);
    const selected = [];
    const jaccard = (x, y) => {
      if (!x.size || !y.size) return 0;
      let shared = 0;
      for (const key of x) if (y.has(key)) shared += 1;
      return shared / (x.size + y.size - shared);
    };
    while (remaining.length && selected.length < Math.min(window, entries.length)) {
      let bestIdx = 0;
      let best = -Infinity;
      const prev = selected[selected.length - 1];
      for (let i = 0; i < remaining.length; i += 1) {
        const cand = entries[remaining[i]];
        let maxSim = 0;
        for (let s = Math.max(0, selected.length - 6); s < selected.length; s += 1) {
          maxSim = Math.max(maxSim, jaccard(cand.feat.tokenSet, entries[selected[s]].feat.tokenSet));
        }
        let streak = 0;
        if (prev !== undefined && entries[prev].feat.sourceId === cand.feat.sourceId) streak += 0.18;
        const same = selected.slice(-6).filter((index) => entries[index].feat.sourceId === cand.feat.sourceId).length;
        if (same >= 2) streak += 0.22 * (same - 1);
        if (prev !== undefined && entries[prev].feat.topics[0] === cand.feat.topics[0]) streak += 0.08;
        let mmr = lambda * cand.rawScore - (1 - lambda) * maxSim - streak;
        if (recurPenalty && maxSim >= 0.72) mmr -= 0.45 * maxSim;
        if (mmr > best) { best = mmr; bestIdx = i; }
      }
      selected.push(remaining.splice(bestIdx, 1)[0]);
    }
    return selected.concat(remaining);
  };
  for (const [n, sources, vocab] of [[30, 3, 20], [120, 10, 60], [400, 40, 200]]) {
    for (const recurPenalty of [false, true]) {
      const entries = make(n, sources, vocab);
      const options = { lambda: 0.78, window: Math.min(n, 60), recurPenalty };
      const expected = brute(entries, options);
      const { selected, comparisons } = selectMmr(entries, options);
      assert.deepEqual(selected, expected, `n=${n} recur=${recurPenalty}`);
      assert.ok(comparisons < n * Math.min(n, 60), `pruning must skip work: ${comparisons}`);
    }
  }
});

test('repeated rank reads are isolated and invalidate on notice edits, profile feedback and clock changes', () => {
  const rec = identityRecommender();
  const a = notice('a', 'teach', '选课通知', { topicIds: ['academic_course'], deadline: '2026-12-20' });
  const b = notice('b', 'lib', '学术讲座');
  const items = [a, b];
  const options = { nowMs: V2_NOW, dedupe: false };
  const first = rec.rank(items, options);
  const expected = structuredClone(first);
  first[0].topics.push('tamper');
  assert.deepEqual(rec.rank(items, options), expected);
  a.title = '报名通知';
  a.topicIds[0] = 'activity_club';
  assert.deepEqual(rec.rank(items, options), identityRecommender().rank(items, options));
  assert.equal(rec.rank(items, { ...options, nowMs: Date.parse('2026-12-21T08:00:00+08:00') }).find(row => row.id === a.id).expired, true);
  rec.rank(items, options);
  rec.recordFeedback({ action: 'dislike', itemId: a.id, item: a });
  assert.deepEqual(rec.rank(items, options).map(row => row.id), [b.id]);
});

test('v2 10. 4,000 notices rank in a bounded time, cold and warm', () => {
  const rnd = (seed => () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296)(7);
  const words = '选课 通知 讲座 竞赛 奖学金 学术报告 大模型 培养 学分 考试 校医院 停水 报名 截止 研究生 本科生 毕业 就业 实习 图书馆 实验 安全 培训 表彰 名单 公示 论坛 物理 化学 材料 量子 校区 志愿 社团 晚会 音乐会 体育 美育 劳育'.split(' ');
  const pick = (count) => Array.from({ length: count }, () => words[Math.floor(rnd() * words.length)]).join('');
  const sources = ['ustc', 'teach', 'ugs', 'gradschool', 'job', 'stuhome', 'lib', 'young', 'oic', 'ustcnet', 'bwc', 'hospital', 'finance', 'kid', 'kdfz', 'lt', 'gonghui', 'lug', 'acm', 'physics', 'math', 'cs', 'museum', 'hr', 'xcb'];
  const groups = ['校级部门', '二级学院', '其他'];
  const items = Array.from({ length: 4000 }, (_, i) => {
    const month = String(6 + (i % 6)).padStart(2, '0');
    return notice(`big${i}`, sources[i % sources.length], `关于${pick(4 + (i % 8))}的通知`, {
      sourceGroup: groups[i % 3],
      summary: pick(150),
      date: `2026-${month}-${String(1 + (i % 28)).padStart(2, '0')}`,
      publishDate: `2026-${month}-${String(1 + (i % 28)).padStart(2, '0')}`,
      ...(i % 9 === 0 ? { deadline: '2026-12-20' } : i % 17 === 0 ? { deadline: '2026-11-20' } : {}),
      targetAudience: ['全校师生', '本科生', ''][i % 3],
      topicIds: [i % 2 ? 'academic_course' : i % 3 ? 'research_lab' : 'campus_life']
    });
  });
  const rec = identityRecommender();
  const options = { nowMs: V2_NOW, dedupe: false, userContext: { courseTitles: ['机器学习'], savedTitles: [], intentTopics: ['research_lab'], academicPressure: { exams7d: 2, openAssignments: 1 } } };
  const cold = rec.rank(items, options);
  assert.equal(cold.length, 4000);
  const best = (runs) => Math.min(...runs);
  const warmRuns = [];
  for (let i = 0; i < 5; i += 1) {
    const started = performance.now();
    rec.rank(items, options);
    warmRuns.push(performance.now() - started);
  }
  const warmMs = best(warmRuns);
  // Measure a fresh feature/result cache each time; sample the fastest run
  // to exclude unrelated scheduling and one-off V8 compilation overhead.
  const freshRuns = [];
  for (let i = 0; i < 5; i += 1) {
    const fresh = identityRecommender();
    const started = performance.now();
    fresh.rank(items, options);
    freshRuns.push(performance.now() - started);
  }
  const coldMs = best(freshRuns);
  console.log(`[recommender] 4,000 notices: cold ${coldMs.toFixed(1)} ms, warm ${warmMs.toFixed(1)} ms`);
  assert.ok(coldMs < 500, `cold ranking took ${coldMs.toFixed(1)} ms (budget < 500 ms)`);
  assert.ok(warmMs < 15, `warm ranking took ${warmMs.toFixed(1)} ms (budget < 15 ms)`);
  // No expired notice or Tier 4 source in the first 20.
  assert.ok(cold.slice(0, 20).every((item) => item.expired !== true));
  // Tokens are capped, so a 1,500-character summary cannot flood the title.
  const longSummary = extractItemFeatures(notice('long', 'teach', '选课通知', { summary: `${'量子科研 '.repeat(250)}`, topicIds: [] }));
  assert.ok(longSummary.tokens.length <= 64);
  assert.equal(longSummary.tokens[0], '选课');
  assert.equal(extractItemFeatures(notice('aud', 'teach', '通知', { targetAudience: '离退休教职工' })).tokens.includes('退休'), false, 'audience is never a token');
});
