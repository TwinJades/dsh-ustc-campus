import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';

import { classifyItemIntent } from '../src/feed.mjs';
import {
  createCustomFeeds,
  CustomFeedError,
  parseCustomFeedContent,
  validateCustomFeedUrl
} from '../src/custom-feeds.mjs';
import { openCampus } from '../src/state.mjs';

const NOW = Date.UTC(2026, 11, 3, 10, 0, 0);

function makeMemoryStore() {
  const map = new Map();
  return {
    map,
    read: (k) => map.get(k),
    write: (k, v) => map.set(k, JSON.parse(JSON.stringify(v)))
  };
}

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-ustc-custom-feed-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('classifyItemIntent separates activities with registration cues from notices and summaries', () => {
  const a1 = classifyItemIntent({ title: '“人工智能前沿”周末主题讲座报名通知', source: 'saids' });
  assert.equal(a1.intent, 'activity');
  assert.equal(a1.requiresRegistration, true);

  const a2 = classifyItemIntent({ title: '2026年大学生研究计划宣介会第一场', source: 'youth-enrolling' });
  assert.equal(a2.intent, 'activity');
  assert.equal(a2.requiresRegistration, true);

  const n1 = classifyItemIntent({ title: '我校学子在全国大赛中取得佳绩', source: 'teach-info' });
  assert.equal(n1.intent, 'notice');
  assert.equal(n1.requiresRegistration, false);

  const n2 = classifyItemIntent({ title: '关于编报2027年度校内预算的通知', source: 'finance' });
  assert.equal(n2.intent, 'notice');
  assert.equal(n2.requiresRegistration, false);
});

test('validateCustomFeedUrl blocks unsafe schemes, credentials, loopback, and private hosts', () => {
  assert.equal(validateCustomFeedUrl('https://clubs.ustc.edu.cn/rss.xml'), 'https://clubs.ustc.edu.cn/rss.xml');

  for (const bad of [
    '',
    'http://clubs.ustc.edu.cn/rss.xml',
    'https://user:pass@clubs.ustc.edu.cn/rss.xml',
    'https://localhost/rss.xml',
    'https://127.0.0.1/rss.xml',
    'https://192.168.1.10/rss.xml',
    'https://intranet.local/feed.json',
    'https://service.internal/feed.xml',
    'javascript:alert(1)'
  ]) {
    assert.throws(() => validateCustomFeedUrl(bad), CustomFeedError, `should reject ${bad}`);
  }
});

test('parseCustomFeedContent parses RSS 2.0, Atom XML, and static JSON safely', () => {
  const rssSub = { id: 'custom:rss1', url: 'https://club.example.org/rss.xml', format: 'auto', defaultIntent: 'auto', category: 'activity' };
  const rssXml = `<?xml version="1.0" encoding="UTF-8"?>
    <rss version="2.0"><channel><title>科大社团聚合</title>
      <item>
        <title>周末动漫社放映会暨桌游报名</title>
        <link>https://club.example.org/posts/anime-1</link>
        <pubDate>Thu, 03 Dec 2026 08:00:00 +0800</pubDate>
      </item>
      <item>
        <title>恶意内网链接过滤验证</title>
        <link>http://127.0.0.1/secret</link>
      </item>
    </channel></rss>`;
  const rssItems = parseCustomFeedContent(rssXml, rssSub, NOW);
  assert.equal(rssItems.length, 2);
  assert.equal(rssItems[0].url, 'https://club.example.org/posts/anime-1');
  assert.equal(rssItems[0].date, '2026-12-03');
  assert.equal(rssItems[1].url, null, 'private IP item link should be stripped');

  const atomSub = { id: 'custom:atom1', url: 'https://lug.example.org/atom.xml', format: 'auto', defaultIntent: 'activity', category: 'tech' };
  const atomXml = `<?xml version="1.0" encoding="utf-8"?>
    <feed xmlns="http://www.w3.org/2005/Atom">
      <title>开源社团</title>
      <entry>
        <id>tag:lug.example.org,2026:1</id>
        <title>Linux 安装聚会</title>
        <link rel="alternate" href="/events/install-party"/>
        <updated>2026-12-04T10:00:00+08:00</updated>
      </entry>
    </feed>`;
  const atomItems = parseCustomFeedContent(atomXml, atomSub, NOW);
  assert.equal(atomItems.length, 1);
  assert.equal(atomItems[0].url, 'https://lug.example.org/events/install-party');
  assert.equal(atomItems[0].date, '2026-12-04');
  assert.equal(atomItems[0].intent, 'activity');

  const jsonSub = { id: 'custom:json1', url: 'https://agg.example.org/feed.json', format: 'auto', defaultIntent: 'auto', category: 'activity' };
  const jsonText = JSON.stringify({
    items: [
      {
        id: 'mp-001',
        title: '元旦晚会节目招募通知',
        url: 'https://mp.weixin.qq.com/s/demo123',
        date: '2026-12-06',
        time: '19:00-21:00',
        start: Date.UTC(2026, 11, 6, 11, 0, 0),
        end: Date.UTC(2026, 11, 6, 13, 0, 0),
        location: '大礼堂',
        intent: 'activity',
        requiresRegistration: true,
        organizer: '校学生会'
      }
    ]
  });
  const jsonItems = parseCustomFeedContent(jsonText, jsonSub, NOW);
  assert.equal(jsonItems.length, 1);
  assert.equal(jsonItems[0].intent, 'activity');
  assert.equal(jsonItems[0].requiresRegistration, true);
  assert.equal(jsonItems[0].location, '大礼堂');
  assert.equal(jsonItems[0].organizer, '校学生会');
});

test('createCustomFeeds persists subscriptions, refreshes over HTTPS, and removes cleanly', async () => {
  const store = makeMemoryStore();
  const xmlBody = '<rss version="2.0"><channel><item><title>合唱团专场音乐会报名</title><link>https://choir.example.org/show</link></item></channel></rss>';
  const fetchImpl = async () => new Response(xmlBody, { status: 200, headers: { 'content-type': 'application/xml' } });

  const cf = createCustomFeeds({ read: store.read, write: store.write, fetch: fetchImpl, now: () => NOW });
  const added = cf.add({ label: '合唱团动态', url: 'https://choir.example.org/rss.xml', defaultIntent: 'activity' });
  assert.equal(added.status, 'added');
  const subId = added.subscription.id;

  await cf.refresh({ force: true });
  assert.equal(cf.getItems().length, 1);
  assert.equal(cf.getItems()[0].title, '合唱团专场音乐会报名');

  // Reload from store
  const reloaded = createCustomFeeds({ read: store.read, write: store.write, fetch: fetchImpl, now: () => NOW });
  assert.equal(reloaded.list().length, 1);
  assert.equal(reloaded.getItems().length, 1);

  const removed = reloaded.remove({ id: subId });
  assert.equal(removed.status, 'removed');
  assert.equal(reloaded.list().length, 0);
  reloaded.close();
  cf.close();
});

test('openCampus fuses youth-enrolling and custom feeds, filters by intent, and ranks activities above dry budget notices', async (t) => {
  const dir = tempDir(t);
  const customJson = JSON.stringify({
    items: [
      {
        id: 'club-act-1',
        title: '推理协会推理剧本杀之夜报名',
        url: 'https://clubs.example.org/mystery',
        date: '2026-12-05',
        time: '19:00-21:30',
        start: NOW + 2 * 24 * 3600_000,
        end: NOW + 2 * 24 * 3600_000 + 2.5 * 3600_000,
        location: '中区青年之家',
        intent: 'activity',
        requiresRegistration: true
      }
    ]
  });
  const financeHtml = '<ul class="news_list"><li><span class="news_title"><a href="/2026/1203/c1a1/page.htm" title="关于编报2027年度校内预算的通知">关于编报2027年度校内预算的通知</a></span><span class="news_meta">2026-12-03</span></li></ul>';

  const campus = openCampus(dir, {
    now: () => NOW,
    fetch: async (url) => {
      if (String(url).includes('clubs.example.org')) {
        return new Response(customJson, { headers: { 'content-type': 'application/json' } });
      }
      if (String(url).includes('finance.ustc.edu.cn')) {
        return new Response(financeHtml, { headers: { 'content-type': 'text/html' } });
      }
      return new Response('', { status: 404 });
    }
  });
  t.after(() => campus.close());

  campus.addCustomFeed({ label: '社团活动 JSON', url: 'https://clubs.example.org/activities.json', defaultIntent: 'activity' });
  await campus.refresh({ force: true });

  const youthExtra = {
    extraSources: [{ id: 'youth-enrolling', label: '青春科大 · 报名中二课', category: 'activity', fetchedAt: NOW, error: null }],
    extraItems: [{
      id: 'youth-enrolling:abc123',
      youthItemId: 'abc123',
      source: 'youth-enrolling',
      category: 'activity',
      intent: 'activity',
      requiresRegistration: true,
      title: '2026年大学生研究计划宣介会第一场',
      url: 'https://young.ustc.edu.cn/login/sc-wisdom-group-learning/',
      date: '2026-12-06',
      time: '15:00-16:30',
      location: '东区第五教学楼5101',
      start: NOW + 3 * 24 * 3600_000,
      end: NOW + 3 * 24 * 3600_000 + 5400_000,
      secondClassroom: true,
      organizer: '教务处',
      enrollment: { state: 'cached', capacity: 130, enrolledCount: 0, remainingSlots: 130, ratio: '0/130' },
      hours: 2,
      registered: false
    }]
  };

  const mixed = campus.queryFeed({ sort: 'recommended', ...youthExtra });
  assert.ok(mixed.items.length >= 3);
  const topIds = mixed.items.slice(0, 2).map((x) => x.id);
  assert.ok(topIds.includes('youth-enrolling:abc123'), `expected youth activity in top2, got ${topIds}`);
  assert.notEqual(mixed.items[0].source, 'finance', 'dry budget notice should stay below engaging activities');
  const youthItem = mixed.items.find((x) => x.id === 'youth-enrolling:abc123');
  assert.equal(youthItem.enrollment.state, 'cached');
  assert.deepEqual(
    [youthItem.enrollment.enrolledCount, youthItem.enrollment.capacity,
      youthItem.enrollment.remainingSlots, youthItem.enrollment.ratio],
    [0, 130, 130, '0/130']
  );
  assert.equal('enrollmentRatio' in youthItem, false);
  assert.match(youthItem.reason, /二课报名中（已报名 0\/130，余 130）/);

  const onlyActivities = campus.queryFeed({ intent: 'activity', ...youthExtra });
  assert.ok(onlyActivities.items.every((x) => x.intent === 'activity'));
  assert.equal(onlyActivities.items.some((x) => x.source === 'finance'), false);

  const onlyNotices = campus.queryFeed({ intent: 'notice', ...youthExtra });
  assert.ok(onlyNotices.items.every((x) => x.intent === 'notice'));
  assert.ok(onlyNotices.items.some((x) => x.source === 'finance'));

  // Saving an activity from custom feed into local calendar succeeds (without enrolling)
  const customItem = onlyActivities.items.find((x) => x.source.startsWith('custom:'));
  assert.ok(customItem);
  const saved = campus.saveEvent({ id: customItem.id });
  assert.equal(saved.status, 'saved');
  assert.match(saved.note, /未报名/);
});

test('youth feed quota reasons report cached counts without uncertainty wording', (t) => {
  const campus = openCampus(tempDir(t), {
    now: () => NOW,
    fetch: async () => { throw new Error('unexpected fetch'); }
  });
  t.after(() => campus.close());
  const extraSources = [{ id: 'youth-enrolling', label: '青春科大 · 报名中二课', category: 'activity', fetchedAt: NOW, error: null }];
  const reason = (id, enrollment) => campus.queryFeed({
    source: 'youth-enrolling',
    sort: 'recommended',
    extraSources,
    extraItems: [{
      id: `youth-enrolling:${id}`,
      source: 'youth-enrolling',
      category: 'activity',
      intent: 'activity',
      requiresRegistration: true,
      title: `活动 ${id}`,
      date: '2026-12-06',
      enrollment
    }]
  }).items[0].reason;

  assert.match(reason('zero', { state: 'cached', capacity: 130, enrolledCount: 0, remainingSlots: 130 }),
    /二课报名中（已报名 0\/130，余 130）/);
  assert.match(reason('series', { state: 'cached', series: true }), /名额看子场次/);
  assert.match(reason('unlimited', { state: 'cached', unlimited: true, enrolledCount: 12 }),
    /名额不限，已报名 12/);
  assert.match(reason('full', { state: 'cached', capacity: 130, enrolledCount: 130, remainingSlots: 0 }), /已满/);
  assert.match(reason('capacity-only', { state: 'cached', capacity: 130 }), /限额 130/);
  assert.match(reason('team', { state: 'cached', unit: 'team', capacity: 10, enrolledCount: 3, remainingSlots: 7 }),
    /已报名 3\/10 队，余 7 队/);
  assert.doesNotMatch(reason('unknown', { state: 'cached' }), /余量待核实|报名人数待核实/);
});
