import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sanitizeText } from './public-fetch.mjs';

export const MARKET_REPO = 'TwinJades/dsh-ustc-campus-plugins';
export const MARKET_URL = `https://github.com/${MARKET_REPO}`;
export const DISCOVERY_TOPIC = 'dsh-ustc-campus-plugin';

const REGISTRY_URL = `https://raw.githubusercontent.com/${MARKET_REPO}/main/registry.json`;
const TAGGED_URLS = [
  `https://raw.githubusercontent.com/${MARKET_REPO}/main/tagged.json`,
  `https://raw.githubusercontent.com/${MARKET_REPO}/dist/tagged.json`
];
const GITHUB_TOPIC_SEARCH_URL = `https://api.github.com/search/repositories?q=${encodeURIComponent(`topic:${DISCOVERY_TOPIC}`)}&sort=updated&per_page=30`;

const CACHE_TTL_MS = 10 * 60_000;
const TAGGED_MAX_AGE_MS = 48 * 60 * 60_000;
const REQUEST_TIMEOUT_MS = 8_000;
const REPO_SLUG_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const ID_RE = /^[a-z0-9][a-z0-9-]{1,47}$/;
const SHA256_RE = /^[0-9a-f]{64}$/i;

export const BUILTIN_PLUGINS = Object.freeze([
  { id: 'agenda', name: '日程与本地待办', summary: '北京时间周历、.ics 导入、本地待办与便笺、综合日程规划。', category: '日程', tab: 'agenda', tier: 'builtin' },
  { id: 'feed', name: '校园资讯与推荐', summary: '25 个官方及校内公开资讯源、自定义订阅、本地兴趣画像排序。', category: '资讯', tab: 'feed', tier: 'builtin' },
  { id: 'academics', name: '教务与个人学业', summary: '课表同步、成绩与 GPA 查询、培养方案核算、近期考试安排。', category: '教务', tab: 'services', tier: 'builtin' },
  { id: 'blackboard', name: 'Blackboard 课程作业', summary: '当前学期课程与作业截止同步、提交状态核对与附件提交。', category: '学习', tab: 'agenda', tier: 'builtin' },
  { id: 'youth', name: '青春科大第二课堂', summary: '二课活动检索、五育学时、对话/桌面报名取消与作品提交。', category: '活动', tab: 'feed', tier: 'builtin' },
  { id: 'library', name: '西区与高新图书馆', summary: '学习空间分类、实时占用查询与研讨室预约/取消。', category: '场地', tab: 'services', tier: 'builtin' },
  { id: 'transit', name: '校园班车时刻', summary: '各校区及高新/先研院/太湖路班车时刻、节假日年表与换乘建议。', category: '生活', tab: 'services', tier: 'builtin' },
  { id: 'materials-reviews', name: '也西书架与评课社区', summary: '公开课程资料检索与 USTC 评课社区公开评分和点评查询。', category: '学习', tab: 'services', tier: 'builtin' }
]);

function safeHttps(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const u = new URL(raw.trim());
    return u.protocol === 'https:' && !u.username && !u.password ? u.href : null;
  } catch {
    return null;
  }
}

function normalizeMarketEntry(raw, fallbackTier) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const repo = typeof raw.repo === 'string' && REPO_SLUG_RE.test(raw.repo.trim()) ? raw.repo.trim() : null;
  const repoUrl = safeHttps(raw.repoUrl) ?? (repo ? `https://github.com/${repo}` : null);
  const installUrl = safeHttps(raw.installUrl) ?? repoUrl;
  if (!repoUrl || !installUrl) return null;
  const id = typeof raw.id === 'string' && ID_RE.test(raw.id.trim())
    ? raw.id.trim()
    : (repo ? repo.split('/')[1].toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 48) : '');
  const name = sanitizeText(raw.name, 80) || id;
  if (!id || !name) return null;
  const tier = ['verified', 'community', 'discover'].includes(raw.tier) ? raw.tier : fallbackTier;
  return {
    id,
    name,
    summary: sanitizeText(raw.summary || raw.description, 240),
    tier,
    category: sanitizeText(raw.category, 32) || '社区扩展',
    author: sanitizeText(raw.author || raw.owner, 80),
    repo: repo ?? undefined,
    repoUrl,
    installUrl,
    readmeUrl: safeHttps(raw.readmeUrl) ?? `${repoUrl}#readme`,
    stars: Number.isSafeInteger(raw.stars) && raw.stars >= 0 ? raw.stars : null,
    version: sanitizeText(raw.version, 64) || undefined,
    tgzUrl: safeHttps(raw.tgzUrl) ?? undefined,
    sha256: typeof raw.sha256 === 'string' && SHA256_RE.test(raw.sha256.trim()) ? raw.sha256.trim().toLowerCase() : undefined,
    api: sanitizeText(raw.api, 24) || '^1',
    tab: typeof raw.tab === 'string' ? sanitizeText(raw.tab, 48) : null
  };
}

function normalizeBlockedList(rawBlocked) {
  if (!Array.isArray(rawBlocked)) return [];
  const seen = new Set();
  const out = [];
  for (const item of rawBlocked) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    const reason = sanitizeText(item.reason, 240);
    if (!ID_RE.test(id) || !reason || seen.has(id.toLowerCase())) continue;
    seen.add(id.toLowerCase());
    out.push({
      id,
      reason,
      blockedAt: sanitizeText(item.blockedAt, 64) || undefined
    });
  }
  return out;
}

async function fetchJsonWithTimeout(fetchFn, url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  timer.unref?.();
  try {
    const res = await fetchFn(url, {
      signal: controller.signal,
      headers: {
        Accept: 'application/vnd.github+json, application/json',
        'User-Agent': 'dsh-ustc-campus'
      }
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

export function createPluginMarket({
  dir = null,
  fetch = globalThis.fetch,
  now = Date.now,
  listConnectedPlugins = () => []
} = {}) {
  const cacheFile = dir ? join(dir, 'plugin-market-cache.json') : null;
  let memoryCache = null;

  function readDiskCache() {
    if (!cacheFile || !existsSync(cacheFile)) return null;
    try {
      const parsed = JSON.parse(readFileSync(cacheFile, 'utf8'));
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  }

  function writeDiskCache(payload) {
    if (!cacheFile) return;
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(cacheFile, JSON.stringify(payload), 'utf8');
    } catch {
      /* cache write is best-effort */
    }
  }

  async function fetchRegistry() {
    const raw = await fetchJsonWithTimeout(fetch, REGISTRY_URL);
    if (!raw || typeof raw !== 'object') throw new Error('registry invalid');
    const verified = (Array.isArray(raw.verified) ? raw.verified : [])
      .map(item => normalizeMarketEntry(item, 'verified'))
      .filter(Boolean);
    const community = (Array.isArray(raw.community) ? raw.community : [])
      .map(item => normalizeMarketEntry(item, 'community'))
      .filter(Boolean);
    const blocked = normalizeBlockedList(raw.blocked);
    return { verified, community, blocked };
  }

  async function fetchTaggedOrSearch({ excludedRepos, excludedIds }) {
    for (const url of TAGGED_URLS) {
      try {
        const raw = await fetchJsonWithTimeout(fetch, url);
        const generated = Date.parse(raw?.generated ?? '');
        if (raw?.version === 1 && Number.isFinite(generated) && now() - generated <= TAGGED_MAX_AGE_MS && Array.isArray(raw.plugins)) {
          return raw.plugins
            .map(item => normalizeMarketEntry({ ...item, tier: 'discover' }, 'discover'))
            .filter(entry => entry
              && !excludedIds.has(entry.id.toLowerCase())
              && (!entry.repo || !excludedRepos.has(entry.repo.toLowerCase())));
        }
      } catch {
        /* try next source */
      }
    }

    const search = await fetchJsonWithTimeout(fetch, GITHUB_TOPIC_SEARCH_URL);
    const items = Array.isArray(search?.items) ? search.items : [];
    return items
      .map(repo => normalizeMarketEntry({
        id: repo?.name,
        name: repo?.name,
        summary: repo?.description,
        repo: repo?.full_name,
        repoUrl: repo?.html_url,
        installUrl: repo?.html_url,
        author: repo?.owner?.login,
        stars: repo?.stargazers_count,
        tier: 'discover'
      }, 'discover'))
      .filter(entry => entry
        && !excludedIds.has(entry.id.toLowerCase())
        && (!entry.repo || !excludedRepos.has(entry.repo.toLowerCase())));
  }

  function dedupeEntries(entries, seenIds, seenRepos) {
    const out = [];
    for (const entry of Array.isArray(entries) ? entries : []) {
      if (!entry || !entry.id) continue;
      const lowerId = entry.id.toLowerCase();
      const lowerRepo = typeof entry.repo === 'string' && entry.repo ? entry.repo.toLowerCase() : null;
      if (seenIds.has(lowerId) || (lowerRepo && seenRepos.has(lowerRepo))) continue;
      seenIds.add(lowerId);
      if (lowerRepo) seenRepos.add(lowerRepo);
      out.push(entry);
    }
    return out;
  }

  function buildResponse(snapshot, { stale = false, warning = null } = {}) {
    const blocked = normalizeBlockedList(snapshot?.blocked);
    const seenIds = new Set(['dsh-ustc-campus', ...blocked.map(item => item.id.toLowerCase())]);
    const seenRepos = new Set(['twinjades/dsh-ustc-campus', MARKET_REPO.toLowerCase()]);
    const verified = dedupeEntries(snapshot?.verified, seenIds, seenRepos);
    const community = dedupeEntries(snapshot?.community, seenIds, seenRepos);
    const discovered = dedupeEntries(snapshot?.discovered, seenIds, seenRepos);
    return {
      builtin: BUILTIN_PLUGINS,
      connected: listConnectedPlugins(),
      verified,
      community,
      discovered,
      blocked,
      marketUrl: MARKET_URL,
      topic: DISCOVERY_TOPIC,
      fetchedAt: snapshot?.fetchedAt ?? null,
      stale,
      warning
    };
  }

  async function load({ force = false } = {}) {
    const current = now();
    if (!force && memoryCache && current - memoryCache.fetchedAt < CACHE_TTL_MS) {
      return buildResponse(memoryCache, { stale: false });
    }
    if (!force && !memoryCache) {
      const disk = readDiskCache();
      if (disk && Number.isFinite(disk.fetchedAt) && current - disk.fetchedAt < CACHE_TTL_MS) {
        memoryCache = disk;
        return buildResponse(memoryCache, { stale: false });
      }
    }

    const seenIds = new Set(['dsh-ustc-campus']);
    const seenRepos = new Set([
      'twinjades/dsh-ustc-campus',
      MARKET_REPO.toLowerCase()
    ]);

    try {
      const reg = await fetchRegistry();
      for (const item of reg.blocked) {
        seenIds.add(item.id.toLowerCase());
      }
      const verified = dedupeEntries(reg.verified, seenIds, seenRepos);
      const community = dedupeEntries(reg.community, seenIds, seenRepos);
      let discovered = [];
      let warning = null;
      try {
        const rawDiscovered = await fetchTaggedOrSearch({ excludedRepos: seenRepos, excludedIds: seenIds });
        discovered = dedupeEntries(rawDiscovered, seenIds, seenRepos);
      } catch {
        warning = 'GitHub 主题发现暂时不可用，已展示市场目录。';
      }
      const snapshot = {
        verified,
        community,
        discovered,
        blocked: reg.blocked,
        fetchedAt: now()
      };
      memoryCache = snapshot;
      writeDiskCache(snapshot);
      return buildResponse(snapshot, { stale: false, warning });
    } catch {
      const fallback = memoryCache ?? readDiskCache();
      if (fallback) {
        return buildResponse(fallback, {
          stale: true,
          warning: '暂时无法连接插件市场仓库，以下为上次缓存目录。'
        });
      }
      return buildResponse(null, {
        stale: true,
        warning: '暂时无法连接 GitHub 插件市场，请检查网络或稍后刷新。'
      });
    }
  }

  return { load };
}
