import { sanitizeText } from './public-fetch.mjs';

const DAY_MS = 24 * 60 * 60 * 1000;
const STORE_KEY = 'recommender';
const STORE_VERSION = 1;

const LONG_HALF_LIFE_MS = 45 * DAY_MS;
const SHORT_HALF_LIFE_MS = 5 * DAY_MS;

const MAX_LONG_TERMS = 300;
const MAX_SHORT_TERMS = 150;
const MAX_ITEM_RECORDS = 400;
const MAX_MUTED = 50;
const MAX_PINNED_INTERESTS = 24;

const DEFAULT_WEIGHTS = Object.freeze({
  shortTerm: 0.24,
  longTerm: 0.20,
  courseContext: 0.18,
  topicAffinity: 0.14,
  sourceCtr: 0.10,
  freshness: 0.14,
  urgency: 0.12,
  eventAction: 0.18
});

const WEIGHT_KEYS = Object.freeze(Object.keys(DEFAULT_WEIGHTS));
const WEIGHT_MIN = 0.03;
const WEIGHT_MAX = 0.45;
const LEARNING_RATE = 0.04;

export const TOPIC_TAXONOMY = Object.freeze({
  academic_course: Object.freeze({
    id: 'academic_course',
    label: '选课教务与培养',
    keywords: [
      '选课', '退课', '补选', '补考', '缓考', '重修', '期末', '期中', '课表', '教学',
      '学分', '培养方案', '转专业', '推免', '保研', '教务', '四六级', '六级', '四级',
      '考试', '考场', '成绩', '绩点', 'gpa', '课程', '实验课', '毕业设计', '毕业论文', '免修'
    ]
  }),
  research_lab: Object.freeze({
    id: 'research_lab',
    label: '科研与学术报告',
    keywords: [
      '科研', '论文', 'nature', 'science', 'cell', '实验', '量子', '大研', '大学生研究计划',
      '学术报告', '学术论坛', '学术交流', '讲座', '报告会', '诺贝尔', '超算', '智算',
      '瀚海学堂', '前沿', '院士', '研讨会', '课题组', '突破', '揭示', '团队', '实验室', '光钟'
    ]
  }),
  ai_cs: Object.freeze({
    id: 'ai_cs',
    label: '人工智能与计算机',
    keywords: [
      '人工智能', '大模型', 'llm', 'agent', '机器学习', '深度学习', '计算机', '算法',
      '系统', '网络安全', '网络空间安全', '密码', '开源', 'linux', 'lug', '软件自由日',
      '编程', 'ctf', 'hackergame', '数据科学', '数据结构', '操作系统', '编译', '代码',
      'ai', 'cs', '软件', '信息安全', '芯片', '算力', '计算系统'
    ]
  }),
  competition: Object.freeze({
    id: 'competition',
    label: '学科竞赛与双创',
    keywords: [
      '大赛', '竞赛', '挑战杯', '互联网+', '数学建模', 'robogame', '创新创业', '大创',
      '编程竞赛', '节能减排', '创新应用', '技能大赛', '获奖', '佳绩', '参赛', '初赛', '决赛', '创新'
    ]
  }),
  scholarship: Object.freeze({
    id: 'scholarship',
    label: '奖学金与荣誉评优',
    keywords: [
      '奖学金', '郭沫若', '国家奖学金', '宝钢', '评优', '荣誉', '助学金', '资助',
      '六有大学生', '自强之星', '奋进奖学金', '优秀学生', '拟推荐', '初评', '答辩', '表彰'
    ]
  }),
  exchange: Object.freeze({
    id: 'exchange',
    label: '国际交流与访学',
    keywords: [
      '国际交流', '海外', '交换', '暑期学校', '寒期学校', 'c9', '访学', '出国',
      '港澳台', 'csc', '全球合作', '国际会议', '联合培养', '留学', '外事', '全球化'
    ]
  }),
  career: Object.freeze({
    id: 'career',
    label: '就业实习与宣讲',
    keywords: [
      '招聘', '宣讲会', '实习', '就业', '校招', '内推', '求职', '双选会', '面试', 'offer', '简历'
    ]
  }),
  campus_life: Object.freeze({
    id: 'campus_life',
    label: '校园生活与服务',
    keywords: [
      '校医院', '门诊', '医保', '体检', '专家', '坐诊', '排班', '停水', '停电', '断网',
      '网络维护', '校园网', '交通', '非机动车', '保卫', '安全', '财务', '报销', '劳务费',
      '预算', '图书馆', '研讨室', '班车', '食堂', '宿舍', '一网通办', '高频业务', '服务指南', '就医'
    ]
  }),
  activity_club: Object.freeze({
    id: 'activity_club',
    label: '社团文化与二课活动',
    keywords: [
      '二课', '第二课堂', '社团', '志愿', '宣介会', '文艺', '演出', '体育', '武术',
      '运动会', '团委', '学生会', '文化节', '团校', '骨干培训', '文化驿站', '小聚', '打卡', '放映会'
    ]
  }),
  college_sgy: Object.freeze({
    id: 'college_sgy',
    label: '少年班学院',
    keywords: ['少年班', '少院', 'sgy']
  }),
  college_cs_ai: Object.freeze({
    id: 'college_cs_ai',
    label: '信息与智能学部院系',
    keywords: [
      '计算机学院', '计算机科学与技术', '人工智能与数据科学', '网络空间安全',
      '信息科学技术', '信智', '电子工程', '自动化', '微电子', '通信', '信号处理', '电路'
    ]
  }),
  college_sci_eng: Object.freeze({
    id: 'college_sci_eng',
    label: '数理化生工院系',
    keywords: [
      '物理', '力学', '电磁', '热学', '光学', '天文', '数学', '微积分', '线性代数',
      '概率论', '分析', '化学', '材料', '生命科学', '生物', '医学', '工程科学', '地球', '空间科学'
    ]
  })
});

export const TOPIC_IDS = Object.freeze(Object.keys(TOPIC_TAXONOMY));

const CATEGORY_DEFAULT_TOPICS = Object.freeze({
  academic: ['academic_course'],
  research: ['research_lab'],
  exchange: ['exchange'],
  student: ['scholarship', 'campus_life'],
  activity: ['activity_club'],
  lecture: ['research_lab', 'activity_club'],
  tech: ['ai_cs', 'activity_club'],
  service: ['campus_life'],
  campus: []
});

const SOURCE_DEFAULT_TOPICS = Object.freeze({
  sgy: ['college_sgy'],
  saids: ['ai_cs', 'college_cs_ai'],
  cybersec: ['ai_cs', 'college_cs_ai'],
  'cs-dynamic': ['ai_cs', 'college_cs_ai'],
  sist: ['college_cs_ai'],
  lug: ['ai_cs', 'activity_club'],
  'lug-news': ['ai_cs', 'activity_club'],
  ustcnet: ['campus_life', 'ai_cs'],
  hospital: ['campus_life'],
  bwc: ['campus_life'],
  finance: ['campus_life'],
  oic: ['exchange'],
  'teach-exchange': ['exchange', 'academic_course'],
  'teach-exam': ['academic_course'],
  teach: ['academic_course'],
  'teach-info': ['academic_course'],
  'news-research': ['research_lab'],
  'library-lecture': ['research_lab', 'activity_club']
});

const URGENCY_TERMS = Object.freeze([
  { term: '紧急', score: 1.0 },
  { term: '停水', score: 0.95 },
  { term: '停电', score: 0.95 },
  { term: '断网', score: 0.95 },
  { term: '网络维护', score: 0.85 },
  { term: '维护', score: 0.65 },
  { term: '最后提交', score: 0.9 },
  { term: '截止', score: 0.85 },
  { term: '补选', score: 0.8 },
  { term: '选课', score: 0.75 },
  { term: '考试', score: 0.7 },
  { term: '考场', score: 0.75 },
  { term: '排班', score: 0.65 },
  { term: '报名', score: 0.6 },
  { term: '申报', score: 0.6 },
  { term: '答辩', score: 0.65 },
  { term: '公示', score: 0.5 },
  { term: '预约', score: 0.55 },
  { term: '通知', score: 0.25 }
]);

const STOP_WORDS = new Set([
  '关于', '通知', '公告', '中国', '科学', '技术', '大学', '中国科大', '中国科学技术大学',
  '我校', '学校', '举办', '开展', '有关', '工作', '事项', '名单', '公示', '相关',
  '年度', '学年', '学期', '学院', '中心', '部门', '进行', '组织', '公布', '发布',
  '进一步', '加强', '做好', '召开', '安排', '计划', '活动', '信息', '服务', '最新',
  '第一', '第二', '第三', '第四', '第五', '一批', '二批', '首批', '汇总', '常见'
]);

const DRY_ADMIN_RE = /(?:预算|询价|采购|增值税|资金存放|竞争性选择|招投标|废旧|废弃非机动车)/;

const DICT_TERMS = Object.freeze(
  [...new Set(Object.values(TOPIC_TAXONOMY).flatMap((topic) => topic.keywords.map((kw) => kw.toLowerCase())))]
);

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function sigmoid(x) {
  if (x >= 20) return 1;
  if (x <= -20) return 0;
  return 1 / (1 + Math.exp(-x));
}

function decayFactor(ageMs, halfLifeMs) {
  if (!Number.isFinite(ageMs) || ageMs <= 0) return 1;
  return Math.pow(0.5, ageMs / halfLifeMs);
}

function parseDateMs(dateText) {
  if (typeof dateText !== 'string') return null;
  const match = dateText.match(/(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const ms = Date.UTC(year, month - 1, day) - 8 * 60 * 60 * 1000;
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Hybrid tokenizer: ASCII/alphanumeric words, curated USTC campus terms,
 * and filtered Chinese bigrams for open-vocabulary matching.
 */
export function tokenize(rawText) {
  const text = sanitizeText(String(rawText ?? ''), 600).toLowerCase();
  if (!text) return [];

  const tokens = new Set();

  for (const match of text.matchAll(/[a-z0-9][a-z0-9+.#-]{1,23}/g)) {
    const word = match[0].replace(/^[.-]+|[.-]+$/g, '');
    if (word.length >= 2 && !/^\d{4}$/.test(word) && !/^\d{1,2}$/.test(word)) {
      tokens.add(word);
    }
  }

  for (const term of DICT_TERMS) {
    if (text.includes(term)) tokens.add(term);
  }

  for (const match of text.matchAll(/[\u4e00-\u9fff]{2,}/g)) {
    const seg = match[0];
    if (seg.length <= 4 && !STOP_WORDS.has(seg)) {
      tokens.add(seg);
    }
    for (let i = 0; i < seg.length - 1; i += 1) {
      const bg = seg.slice(i, i + 2);
      if (!STOP_WORDS.has(bg)) tokens.add(bg);
    }
  }

  return [...tokens];
}

/** Normalize a title for cross-source near-duplicate clustering. */
export function normalizeForDedup(title) {
  let text = sanitizeText(String(title ?? ''), 300).toLowerCase();
  text = text
    .replace(/中国科学技术大学|中国科大|我校/g, '')
    .replace(/20\d{2}\s*[—–\-至]\s*20\d{2}\s*学?年?/g, '')
    .replace(/20\d{2}\s*年?/g, '')
    .replace(/^关于/, '')
    .replace(/(?:的)?(?:通知|公告|公示|预告|报名通知|评选通知|申报通知)$/, '')
    .replace(/[\s\-_—–·•:：,，.。!！?？()（）【】\[\]「」『』《》“”"'‘’/\\|]/g, '');
  return text;
}

function charBigrams(str) {
  const set = new Set();
  if (!str) return set;
  if (str.length <= 2) {
    set.add(str);
    return set;
  }
  for (let i = 0; i < str.length - 1; i += 1) {
    set.add(str.slice(i, i + 2));
  }
  return set;
}

function jaccardSet(a, b) {
  if (!a || !b || a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  const small = a.size <= b.size ? a : b;
  const large = small === a ? b : a;
  for (const key of small) {
    if (large.has(key)) intersection += 1;
  }
  const union = a.size + b.size - intersection;
  return union > 0 ? intersection / union : 0;
}

/** Extract topics, tokens, dedup signature, urgency and freshness for an item. */
export function extractItemFeatures(item, sourceMeta = null, nowMs = Date.now()) {
  const sourceId = item?.source ?? '';
  const category = item?.category ?? sourceMeta?.category ?? 'campus';
  const kind = sourceMeta?.kind ?? (item?.start != null ? 'event' : 'news');
  const collegeTags = Array.isArray(sourceMeta?.collegeTags) ? sourceMeta.collegeTags : [];
  const rawHaystack = `${item?.title ?? ''} ${item?.location ?? ''} ${collegeTags.join(' ')}`.toLowerCase();

  const tokens = tokenize(rawHaystack);
  const tokenSet = new Set(tokens);

  const topicScores = new Map();
  for (const topic of Object.values(TOPIC_TAXONOMY)) {
    let hits = 0;
    for (const kw of topic.keywords) {
      if (rawHaystack.includes(kw.toLowerCase())) hits += 1;
    }
    if (hits > 0) topicScores.set(topic.id, hits);
  }

  for (const tid of SOURCE_DEFAULT_TOPICS[sourceId] ?? []) {
    topicScores.set(tid, (topicScores.get(tid) ?? 0) + 0.75);
  }
  if (topicScores.size === 0) {
    for (const tid of CATEGORY_DEFAULT_TOPICS[category] ?? []) {
      topicScores.set(tid, 0.5);
    }
  }
  const topics = [...topicScores.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 3)
    .map(([id]) => id);

  let urgency = 0;
  for (const { term, score } of URGENCY_TERMS) {
    if (rawHaystack.includes(term) && score > urgency) urgency = score;
  }
  if (kind === 'notice' && urgency < 0.25) urgency = 0.25;

  let freshness = 0.35;
  const itemEpoch = item?.start ?? parseDateMs(item?.date);
  if (kind === 'event') {
    if (item?.past) {
      freshness = 0;
    } else if (item?.start != null) {
      const daysUntil = (item.start - nowMs) / DAY_MS;
      if (daysUntil <= 0) freshness = 1.0;
      else if (daysUntil <= 3) freshness = 0.98;
      else if (daysUntil <= 7) freshness = 0.88;
      else if (daysUntil <= 14) freshness = 0.72;
      else freshness = Math.max(0.35, 0.72 * decayFactor((daysUntil - 14) * DAY_MS, 21 * DAY_MS));
    } else {
      freshness = 0.45;
    }
  } else if (itemEpoch != null) {
    const ageMs = Math.max(0, nowMs - itemEpoch);
    const halfLife = urgency >= 0.65 ? 4 * DAY_MS : 10 * DAY_MS;
    freshness = decayFactor(ageMs, halfLife);
  }

  const dedupKey = normalizeForDedup(item?.title ?? '');
  const dedupBigrams = charBigrams(dedupKey);

  return {
    sourceId,
    category,
    kind,
    tokens,
    tokenSet,
    topics,
    urgency,
    freshness,
    itemEpoch,
    dedupKey,
    dedupBigrams,
    rawHaystack
  };
}

/** Say only what the feed knows: list counts are cached, never live. */
function enrollmentLabel(item) {
  const enrollment = item?.enrollment;
  if (!enrollment || typeof enrollment !== 'object') return null;
  if (enrollment.series === true) return '名额看子场次';
  const unlimited = enrollment.unlimited === true || enrollment.capacity === 0;
  const capacity = Number.isSafeInteger(enrollment.capacity) && enrollment.capacity > 0
    ? enrollment.capacity
    : null;
  const enrolled = Number.isSafeInteger(enrollment.enrolledCount) && enrollment.enrolledCount >= 0
    ? enrollment.enrolledCount
    : null;
  const remaining = Number.isSafeInteger(enrollment.remainingSlots) && enrollment.remainingSlots >= 0
    ? enrollment.remainingSlots
    : null;
  const unit = enrollment.unit === 'team' ? ' 队' : '';
  if (unlimited) return enrolled === null ? '名额不限' : `名额不限，已报名 ${enrolled}${unit}`;
  if (capacity === null && enrolled === null && remaining === null) return null;
  const parts = [];
  if (enrolled !== null && capacity !== null) parts.push(`已报名 ${enrolled}/${capacity}${unit}`);
  else if (enrolled !== null) parts.push(`已报名 ${enrolled}${unit}`);
  else if (capacity !== null) parts.push(`限额 ${capacity}${unit}`);
  if (remaining !== null) parts.push(remaining === 0 ? '已满' : `余 ${remaining}${unit}`);
  return parts.join('，');
}

/** Build a zero-click cold-start user context profile from courses, saved events, and explicit query interests. */
export function buildUserContextProfile(context = {}) {
  const courseTitles = Array.isArray(context?.courseTitles) ? context.courseTitles : [];
  const savedTitles = Array.isArray(context?.savedTitles) ? context.savedTitles : [];
  const queryInterests = Array.isArray(context?.queryInterests) ? context.queryInterests : [];
  const pinnedInterests = Array.isArray(context?.pinnedInterests) ? context.pinnedInterests : [];

  const termWeights = new Map();
  const topicWeights = new Map();

  const ingest = (texts, baseWeight) => {
    for (const raw of texts) {
      const text = sanitizeText(String(raw ?? ''), 200).toLowerCase();
      if (!text) continue;
      for (const tok of tokenize(text)) {
        termWeights.set(tok, Math.min(3, (termWeights.get(tok) ?? 0) + baseWeight));
      }
      for (const topic of Object.values(TOPIC_TAXONOMY)) {
        for (const kw of topic.keywords) {
          if (text.includes(kw.toLowerCase())) {
            topicWeights.set(topic.id, Math.min(3, (topicWeights.get(topic.id) ?? 0) + baseWeight));
            break;
          }
        }
      }
    }
  };

  ingest(courseTitles, 1.0);
  ingest(savedTitles, 0.9);
  ingest(pinnedInterests, 1.4);
  ingest(queryInterests, 1.8);

  return {
    termWeights,
    topicWeights,
    queryInterests: queryInterests
      .map((t) => sanitizeText(String(t ?? ''), 60))
      .filter(Boolean),
    pinnedInterests: pinnedInterests
      .map((t) => sanitizeText(String(t ?? ''), 60))
      .filter(Boolean),
    hasCourseContext: courseTitles.length > 0 || savedTitles.length > 0
  };
}

function emptyState() {
  return {
    version: STORE_VERSION,
    longTermTerms: {},
    shortTermTerms: {},
    sources: {},
    topics: {},
    items: {},
    mutedSources: [],
    mutedTopics: [],
    pinnedInterests: [],
    weights: { ...DEFAULT_WEIGHTS },
    stats: {
      totalImpressions: 0,
      totalPositive: 0,
      totalNegative: 0,
      updates: 0
    }
  };
}

function pruneMapByScore(record, maxEntries, nowMs, halfLifeMs) {
  const entries = Object.entries(record);
  if (entries.length <= maxEntries) return record;
  entries.sort((a, b) => {
    const scoreA = Math.abs(a[1].weight) * decayFactor(nowMs - (a[1].updatedAt ?? nowMs), halfLifeMs);
    const scoreB = Math.abs(b[1].weight) * decayFactor(nowMs - (b[1].updatedAt ?? nowMs), halfLifeMs);
    return scoreB - scoreA;
  });
  return Object.fromEntries(entries.slice(0, maxEntries));
}

function pruneItems(itemsRecord, maxEntries) {
  const entries = Object.entries(itemsRecord);
  if (entries.length <= maxEntries) return itemsRecord;
  entries.sort((a, b) => {
    const prioA = (a[1].disliked ? 1e13 : 0) + (a[1].lastUpdatedAt ?? a[1].lastShownAt ?? 0);
    const prioB = (b[1].disliked ? 1e13 : 0) + (b[1].lastUpdatedAt ?? b[1].lastShownAt ?? 0);
    return prioB - prioA;
  });
  return Object.fromEntries(entries.slice(0, maxEntries));
}

function normalizeLoadedState(raw) {
  const state = emptyState();
  if (!raw || typeof raw !== 'object') return state;

  const copyTermMap = (src, max) => {
    if (!src || typeof src !== 'object') return {};
    const out = {};
    for (const [k, v] of Object.entries(src).slice(0, max)) {
      const key = sanitizeText(k, 60).toLowerCase();
      if (!key || !v || typeof v !== 'object' || !Number.isFinite(v.weight)) continue;
      out[key] = {
        weight: clamp(v.weight, -10, 10),
        updatedAt: Number.isFinite(v.updatedAt) ? v.updatedAt : 0
      };
    }
    return out;
  };

  const copyStatMap = (src, max) => {
    if (!src || typeof src !== 'object') return {};
    const out = {};
    for (const [k, v] of Object.entries(src).slice(0, max)) {
      const key = sanitizeText(k, 60);
      if (!key || !v || typeof v !== 'object') continue;
      out[key] = {
        impressions: Math.max(0, Number(v.impressions) || 0),
        positive: Math.max(0, Number(v.positive) || 0),
        negative: Math.max(0, Number(v.negative) || 0),
        updatedAt: Number.isFinite(v.updatedAt) ? v.updatedAt : 0
      };
    }
    return out;
  };

  state.longTermTerms = copyTermMap(raw.longTermTerms, MAX_LONG_TERMS);
  state.shortTermTerms = copyTermMap(raw.shortTermTerms, MAX_SHORT_TERMS);
  state.sources = copyStatMap(raw.sources, 100);
  state.topics = copyStatMap(raw.topics, 50);

  if (raw.items && typeof raw.items === 'object') {
    for (const [id, rec] of Object.entries(raw.items).slice(0, MAX_ITEM_RECORDS)) {
      const cleanId = sanitizeText(id, 200);
      if (!cleanId || !rec || typeof rec !== 'object') continue;
      state.items[cleanId] = {
        impressions: Math.max(0, Number(rec.impressions) || 0),
        lastShownAt: Number.isFinite(rec.lastShownAt) ? rec.lastShownAt : 0,
        opened: Math.max(0, Number(rec.opened) || 0),
        saved: rec.saved === true,
        liked: rec.liked === true,
        disliked: rec.disliked === true,
        dwellMs: Math.max(0, Number(rec.dwellMs) || 0),
        fatigueApplied: rec.fatigueApplied === true,
        lastUpdatedAt: Number.isFinite(rec.lastUpdatedAt) ? rec.lastUpdatedAt : 0
      };
    }
  }

  const copyStringList = (arr, max) => {
    if (!Array.isArray(arr)) return [];
    const seen = new Set();
    const out = [];
    for (const val of arr) {
      const clean = sanitizeText(String(val ?? ''), 60);
      if (!clean || seen.has(clean.toLowerCase())) continue;
      seen.add(clean.toLowerCase());
      out.push(clean);
      if (out.length >= max) break;
    }
    return out;
  };

  state.mutedSources = copyStringList(raw.mutedSources, MAX_MUTED);
  state.mutedTopics = copyStringList(raw.mutedTopics, MAX_MUTED);
  state.pinnedInterests = copyStringList(raw.pinnedInterests, MAX_PINNED_INTERESTS);

  if (raw.weights && typeof raw.weights === 'object') {
    for (const key of WEIGHT_KEYS) {
      if (Number.isFinite(raw.weights[key])) {
        state.weights[key] = clamp(raw.weights[key], WEIGHT_MIN, WEIGHT_MAX);
      }
    }
  }

  if (raw.stats && typeof raw.stats === 'object') {
    state.stats = {
      totalImpressions: Math.max(0, Number(raw.stats.totalImpressions) || 0),
      totalPositive: Math.max(0, Number(raw.stats.totalPositive) || 0),
      totalNegative: Math.max(0, Number(raw.stats.totalNegative) || 0),
      updates: Math.max(0, Number(raw.stats.updates) || 0)
    };
  }

  return state;
}

function memoryStore() {
  const map = new Map();
  return {
    read: (k) => map.get(k),
    write: (k, v) => map.set(k, v)
  };
}

/**
 * Create a persistent local multi-stage recommender.
 */
export function createRecommender(options = {}) {
  const fallback = memoryStore();
  const read = typeof options.read === 'function' ? options.read : fallback.read;
  const write = typeof options.write === 'function' ? options.write : fallback.write;
  const now = typeof options.now === 'function' ? options.now : Date.now;

  let state;
  try {
    state = normalizeLoadedState(read(STORE_KEY));
  } catch {
    state = emptyState();
  }

  function persist() {
    try {
      write(STORE_KEY, state);
    } catch {
      /* keep in-memory state working even if disk storage fails */
    }
  }

  function decayedTermWeight(map, term, nowMs, halfLifeMs) {
    const entry = map[term];
    if (!entry) return 0;
    return entry.weight * decayFactor(nowMs - (entry.updatedAt ?? nowMs), halfLifeMs);
  }

  function addTermSignal(map, term, delta, nowMs, halfLifeMs) {
    const existing = decayedTermWeight(map, term, nowMs, halfLifeMs);
    const next = clamp(existing + delta, -8, 10);
    if (Math.abs(next) < 0.02) {
      delete map[term];
    } else {
      map[term] = { weight: Number(next.toFixed(4)), updatedAt: nowMs };
    }
  }

  function ensureStat(map, key) {
    if (!map[key]) {
      map[key] = { impressions: 0, positive: 0, negative: 0, updatedAt: now() };
    }
    return map[key];
  }

  function ensureItem(itemId) {
    if (!state.items[itemId]) {
      state.items[itemId] = {
        impressions: 0,
        lastShownAt: 0,
        opened: 0,
        saved: false,
        liked: false,
        disliked: false,
        dwellMs: 0,
        fatigueApplied: false,
        lastUpdatedAt: now()
      };
    }
    return state.items[itemId];
  }

  function bayesianCtr(stat) {
    if (!stat) return 0.25;
    const effectivePos = stat.positive;
    const effectiveTotal = Math.max(stat.impressions, stat.positive + stat.negative) + stat.negative * 0.5;
    return clamp((effectivePos + 1.0) / (effectiveTotal + 4.0), 0.02, 0.95);
  }

  function ucbBonus(impressions, totalImpressions) {
    if (totalImpressions < 2) return impressions === 0 ? 0.08 : 0.02;
    return Math.min(0.22, 0.11 * Math.sqrt(Math.log(totalImpressions + 2) / (impressions + 1)));
  }

  function computeFeatureVector(item, feat, userCtx, agendaInfo, nowMs) {
    let shortSum = 0;
    let longSum = 0;
    let shortHits = 0;
    let longHits = 0;
    const matchedUserTerms = [];

    for (const tok of feat.tokens) {
      const sw = decayedTermWeight(state.shortTermTerms, tok, nowMs, SHORT_HALF_LIFE_MS);
      const lw = decayedTermWeight(state.longTermTerms, tok, nowMs, LONG_HALF_LIFE_MS);
      if (sw !== 0) {
        shortSum += sw;
        if (sw > 0.25) shortHits += 1;
      }
      if (lw !== 0) {
        longSum += lw;
        if (lw > 0.25) longHits += 1;
      }
      if (sw > 0.4 || lw > 0.5) {
        matchedUserTerms.push({ term: tok, score: sw + lw });
      }
    }

    const normDenom = Math.sqrt(Math.max(1, feat.tokens.length));
    const shortTerm = clamp(0.5 + Math.tanh(shortSum / (normDenom * 1.4)) * 0.5, 0, 1);
    const longTerm = clamp(0.5 + Math.tanh(longSum / (normDenom * 1.6)) * 0.5, 0, 1);

    let ctxSum = 0;
    const explicitHits = [];
    for (const q of [...userCtx.queryInterests, ...userCtx.pinnedInterests]) {
      if (feat.rawHaystack.includes(q.toLowerCase())) {
        explicitHits.push(q);
        ctxSum += 1.5;
      }
    }
    for (const tok of feat.tokens) {
      const w = userCtx.termWeights.get(tok);
      if (w) ctxSum += w * 0.55;
    }
    for (const tid of feat.topics) {
      const tw = userCtx.topicWeights.get(tid);
      if (tw) ctxSum += tw * 0.7;
    }
    const courseContext = clamp(Math.tanh(ctxSum / 2.2), 0, 1);

    let topicAffinity = 0.25;
    if (feat.topics.length > 0) {
      const sum = feat.topics.reduce((acc, tid) => acc + bayesianCtr(state.topics[tid]), 0);
      topicAffinity = sum / feat.topics.length;
    }

    const sourceStat = state.sources[feat.sourceId];
    const sourceCtr = bayesianCtr(sourceStat);
    const freshness = feat.freshness;
    const urgency = feat.urgency;

    let eventAction = 0.25;
    let conflicts = false;
    if (feat.kind === 'event') {
      if (item.past) {
        eventAction = 0;
      } else if (item.start != null) {
        conflicts = agendaInfo?.overlaps?.(item) === true;
        if (conflicts) {
          eventAction = 0.05;
        } else {
          eventAction = item.secondClassroom ? 1.0 : 0.85;
          if (item.start - nowMs <= 7 * DAY_MS) eventAction = Math.min(1.0, eventAction + 0.12);
        }
      } else {
        eventAction = 0.3;
      }
    }

    const srcImp = sourceStat?.impressions ?? 0;
    const topicImp = feat.topics.length > 0
      ? Math.min(...feat.topics.map((tid) => state.topics[tid]?.impressions ?? 0))
      : 0;
    const exploration = feat.kind === 'event' && item.past
      ? 0
      : ucbBonus(Math.min(srcImp, topicImp), state.stats.totalImpressions);

    const itemRec = state.items[item.id];
    let fatiguePenalty = 0;
    if (itemRec && itemRec.impressions >= 2 && itemRec.opened === 0 && !itemRec.liked && !itemRec.saved) {
      fatiguePenalty = Math.min(0.35, 0.09 * (itemRec.impressions - 1));
    }

    return {
      features: {
        shortTerm,
        longTerm,
        courseContext,
        topicAffinity,
        sourceCtr,
        freshness,
        urgency,
        eventAction
      },
      meta: {
        shortHits,
        longHits,
        explicitHits: [...new Set(explicitHits)].slice(0, 3),
        matchedUserTerms: matchedUserTerms
          .sort((a, b) => b.score - a.score)
          .map((x) => x.term)
          .slice(0, 3),
        conflicts,
        exploration,
        fatiguePenalty,
        sourceImpressions: srcImp,
        sourcePositive: sourceStat?.positive ?? 0
      }
    };
  }

  function updateOnlineWeights(features, targetY) {
    let z = -0.35;
    for (const k of WEIGHT_KEYS) {
      z += (state.weights[k] ?? DEFAULT_WEIGHTS[k]) * (features[k] ?? 0);
    }
    const pred = sigmoid(z);
    const err = targetY - pred;
    for (const k of WEIGHT_KEYS) {
      const prev = state.weights[k] ?? DEFAULT_WEIGHTS[k];
      const next = clamp(prev + LEARNING_RATE * err * (features[k] ?? 0), WEIGHT_MIN, WEIGHT_MAX);
      state.weights[k] = Number(next.toFixed(4));
    }
    state.stats.updates += 1;
  }

  function applySignalToFeatures(item, sourceMeta, delta, targetY, nowMs) {
    const feat = extractItemFeatures(item, sourceMeta, nowMs);
    const termDeltaShort = delta * 0.65;
    const termDeltaLong = delta * 0.35;

    for (const tok of feat.tokens.slice(0, 24)) {
      addTermSignal(state.shortTermTerms, tok, termDeltaShort, nowMs, SHORT_HALF_LIFE_MS);
      addTermSignal(state.longTermTerms, tok, termDeltaLong, nowMs, LONG_HALF_LIFE_MS);
    }

    const srcStat = ensureStat(state.sources, feat.sourceId);
    if (delta > 0) srcStat.positive += delta;
    else srcStat.negative += Math.abs(delta);
    srcStat.updatedAt = nowMs;

    for (const tid of feat.topics) {
      const tStat = ensureStat(state.topics, tid);
      if (delta > 0) tStat.positive += delta;
      else tStat.negative += Math.abs(delta);
      tStat.updatedAt = nowMs;
    }

    if (targetY === 0 || targetY === 1) {
      const { features } = computeFeatureVector(
        item,
        feat,
        buildUserContextProfile({ pinnedInterests: state.pinnedInterests }),
        null,
        nowMs
      );
      updateOnlineWeights(features, targetY);
    }

    state.shortTermTerms = pruneMapByScore(state.shortTermTerms, MAX_SHORT_TERMS, nowMs, SHORT_HALF_LIFE_MS);
    state.longTermTerms = pruneMapByScore(state.longTermTerms, MAX_LONG_TERMS, nowMs, LONG_HALF_LIFE_MS);
  }

  function recordFeedback(event = {}, lookup = {}) {
    const nowMs = now();
    const action = sanitizeText(String(event?.action ?? ''), 32).toLowerCase();
    const getItem = typeof lookup.getItem === 'function' ? lookup.getItem : () => null;
    const getSourceMeta = typeof lookup.getSourceMeta === 'function' ? lookup.getSourceMeta : () => null;

    if (action === 'reset') {
      state = emptyState();
      persist();
      return { status: 'reset', profile: getProfile() };
    }

    if (action === 'mute_source' || action === 'unmute_source') {
      const source = sanitizeText(String(event.source ?? ''), 60).toLowerCase();
      if (!source) return { status: 'invalid', message: '请提供有效的来源 ID' };
      const set = new Set(state.mutedSources);
      if (action === 'mute_source') set.add(source);
      else set.delete(source);
      state.mutedSources = [...set].slice(0, MAX_MUTED);
      persist();
      return { status: action === 'mute_source' ? 'muted' : 'unmuted', source, mutedSources: [...state.mutedSources] };
    }

    if (action === 'mute_topic' || action === 'unmute_topic') {
      const topic = sanitizeText(String(event.topic ?? ''), 60).toLowerCase();
      if (!topic || !Object.hasOwn(TOPIC_TAXONOMY, topic)) {
        return { status: 'invalid', message: '无效的话题分类', validTopics: TOPIC_IDS };
      }
      const set = new Set(state.mutedTopics);
      if (action === 'mute_topic') set.add(topic);
      else set.delete(topic);
      state.mutedTopics = [...set].slice(0, MAX_MUTED);
      persist();
      return { status: action === 'mute_topic' ? 'muted' : 'unmuted', topic, mutedTopics: [...state.mutedTopics] };
    }

    if (action === 'set_interests') {
      const raw = Array.isArray(event.interests)
        ? event.interests
        : String(event.interests ?? '').split(/[,，、;；\n]/);
      const seen = new Set();
      const next = [];
      for (const value of raw) {
        const clean = sanitizeText(String(value ?? ''), 60);
        if (!clean || seen.has(clean.toLowerCase())) continue;
        seen.add(clean.toLowerCase());
        next.push(clean);
        if (next.length >= MAX_PINNED_INTERESTS) break;
      }
      state.pinnedInterests = next;
      persist();
      return { status: 'updated', pinnedInterests: [...state.pinnedInterests] };
    }

    if (action === 'impression') {
      const ids = Array.isArray(event.itemIds)
        ? event.itemIds
        : (event.itemId ? [event.itemId] : []);
      let recorded = 0;
      for (const rawId of ids.slice(0, 30)) {
        const id = sanitizeText(String(rawId ?? ''), 200);
        if (!id) continue;
        const rec = ensureItem(id);
        rec.impressions += 1;
        rec.lastShownAt = nowMs;
        rec.lastUpdatedAt = nowMs;
        state.stats.totalImpressions += 1;
        recorded += 1;

        const item = getItem(id);
        if (item) {
          const sourceMeta = getSourceMeta(item.source);
          const feat = extractItemFeatures(item, sourceMeta, nowMs);
          const srcStat = ensureStat(state.sources, feat.sourceId);
          srcStat.impressions += 1;
          srcStat.updatedAt = nowMs;
          for (const tid of feat.topics) {
            const tStat = ensureStat(state.topics, tid);
            tStat.impressions += 1;
            tStat.updatedAt = nowMs;
          }
          if (rec.impressions >= 3 && !rec.fatigueApplied && rec.opened === 0 && !rec.liked && !rec.saved) {
            rec.fatigueApplied = true;
            applySignalToFeatures(item, sourceMeta, -0.45, 0, nowMs);
          }
        }
      }
      state.items = pruneItems(state.items, MAX_ITEM_RECORDS);
      persist();
      return { status: 'recorded', action, count: recorded };
    }

    const itemId = sanitizeText(String(event.itemId ?? ''), 200);
    if (!itemId) return { status: 'invalid', message: '请提供有效的资讯 ID（itemId）' };
    const item = event.item && typeof event.item === 'object' ? event.item : getItem(itemId);
    const sourceMeta = item ? getSourceMeta(item.source) : null;
    const rec = ensureItem(itemId);
    rec.lastUpdatedAt = nowMs;

    if (action === 'open' || action === 'click') {
      const dwellMs = clamp(Number(event.dwellMs) || 0, 0, 3_600_000);
      rec.opened += 1;
      rec.dwellMs = Math.max(rec.dwellMs, dwellMs);
      rec.disliked = false;
      const strength = dwellMs >= 15_000 ? 1.5 : dwellMs > 0 && dwellMs < 2_000 ? 0.25 : 1.0;
      state.stats.totalPositive += 1;
      if (item) applySignalToFeatures(item, sourceMeta, strength, dwellMs >= 8_000 || dwellMs === 0 ? 1 : null, nowMs);
    } else if (action === 'dwell') {
      const dwellMs = clamp(Number(event.dwellMs) || 0, 0, 3_600_000);
      rec.dwellMs = Math.max(rec.dwellMs, dwellMs);
      if (dwellMs >= 8_000 && item) {
        const bonus = dwellMs >= 30_000 ? 1.0 : 0.55;
        state.stats.totalPositive += 1;
        applySignalToFeatures(item, sourceMeta, bonus, 1, nowMs);
      }
    } else if (action === 'save') {
      rec.saved = true;
      rec.disliked = false;
      state.stats.totalPositive += 1;
      if (item) applySignalToFeatures(item, sourceMeta, 2.2, 1, nowMs);
    } else if (action === 'like') {
      rec.liked = true;
      rec.disliked = false;
      state.stats.totalPositive += 1;
      if (item) applySignalToFeatures(item, sourceMeta, 2.0, 1, nowMs);
    } else if (action === 'ask') {
      rec.opened += 1;
      state.stats.totalPositive += 1;
      if (item) applySignalToFeatures(item, sourceMeta, 1.2, 1, nowMs);
    } else if (action === 'dislike') {
      rec.disliked = true;
      rec.liked = false;
      state.stats.totalNegative += 1;
      if (item) applySignalToFeatures(item, sourceMeta, -2.5, 0, nowMs);
    } else {
      return { status: 'invalid', message: `不支持的反馈动作：${action}` };
    }

    state.items = pruneItems(state.items, MAX_ITEM_RECORDS);
    persist();
    return { status: 'recorded', action, itemId };
  }

  function rank(items, options = {}) {
    const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : now();
    const getSourceMeta = typeof options.getSourceMeta === 'function' ? options.getSourceMeta : () => null;
    const explicitSourceFilter = options.explicitSourceFilter === true;
    const explicitKeywordFilter = options.explicitKeywordFilter === true;
    const agendaInfo = options.agendaInfo ?? null;
    const dedupe = options.dedupe !== false;

    const userCtx = buildUserContextProfile({
      courseTitles: options.userContext?.courseTitles,
      savedTitles: options.userContext?.savedTitles,
      queryInterests: options.interests,
      pinnedInterests: state.pinnedInterests
    });

    const mutedSources = new Set(state.mutedSources);
    const mutedTopics = new Set(state.mutedTopics);

    // Stage 1: Hard filter & feature extraction
    const candidates = [];
    for (const item of items) {
      const rec = state.items[item.id];
      if (rec?.disliked && !explicitKeywordFilter) continue;
      if (!explicitSourceFilter && !explicitKeywordFilter && mutedSources.has(item.source)) continue;

      const sourceMeta = getSourceMeta(item.source);
      const feat = extractItemFeatures(item, sourceMeta, nowMs);

      if (
        !explicitSourceFilter &&
        !explicitKeywordFilter &&
        feat.topics.length > 0 &&
        feat.topics.some((tid) => mutedTopics.has(tid))
      ) {
        continue;
      }

      const { features, meta } = computeFeatureVector(item, feat, userCtx, agendaInfo, nowMs);

      let rawScore = 0;
      for (const k of WEIGHT_KEYS) {
        rawScore += (state.weights[k] ?? DEFAULT_WEIGHTS[k]) * (features[k] ?? 0);
      }

      if (meta.explicitHits.length > 0) {
        rawScore += 0.35 + Math.min(0.25, (meta.explicitHits.length - 1) * 0.12);
      }

      const isActivity = item.intent === 'activity' || feat.kind === 'event' || item.source === 'youth-enrolling';
      if (isActivity && !(feat.kind === 'event' && item.past)) {
        rawScore += 0.12;
        if (item.requiresRegistration && item.registered !== true && item.enrollment?.full !== true) {
          rawScore += 0.06;
        }
        if (item.source === 'youth-enrolling' && item.registered === true) {
          rawScore -= 0.08;
        }
      } else if (
        DRY_ADMIN_RE.test(item.title) &&
        meta.shortHits === 0 &&
        meta.longHits === 0 &&
        meta.explicitHits.length === 0 &&
        meta.sourcePositive < 1.5
      ) {
        rawScore -= 0.14;
      }

      if (feat.kind === 'event' && item.past) {
        rawScore -= 1.2;
      } else if (meta.conflicts) {
        rawScore -= 0.45;
      }

      rawScore -= meta.fatiguePenalty;
      rawScore += meta.exploration;

      const channels = [];
      if (meta.explicitHits.length > 0 || meta.shortHits > 0 || meta.longHits > 0) channels.push('interest');
      if (userCtx.hasCourseContext && features.courseContext >= 0.32) channels.push('course_context');
      if (feat.urgency >= 0.65 && feat.freshness >= 0.35) channels.push('urgent');
      if (feat.kind === 'event' && !item.past && !meta.conflicts && item.start != null) channels.push('upcoming_event');
      if (meta.sourcePositive >= 1.5 && features.sourceCtr >= 0.35) channels.push('favorite_source');
      if (meta.sourceImpressions === 0 && meta.exploration >= 0.08 && !(feat.kind === 'event' && item.past)) {
        channels.push('exploration');
      }

      candidates.push({
        item,
        sourceMeta,
        feat,
        features,
        meta,
        rawScore,
        channels: channels.slice(0, 3),
        alsoIn: []
      });
    }

    candidates.sort((a, b) => {
      if (b.rawScore !== a.rawScore) return b.rawScore - a.rawScore;
      const timeA = a.feat.itemEpoch ?? 0;
      const timeB = b.feat.itemEpoch ?? 0;
      if (timeA !== timeB) return timeB - timeA;
      return a.item.title.localeCompare(b.item.title, 'zh-CN');
    });

    // Stage 2: Cross-source near-duplicate clustering
    let deduped = candidates;
    if (dedupe && candidates.length > 1) {
      deduped = [];
      const buckets = new Map();
      const undated = new Map();
      const allDates = new Map();
      const span = 7 * DAY_MS;
      // Rare grams first. A Jaccard match at 0.75 must share a token in
      // both prefixes of length |grams| - ceil(0.75 * |grams|) + 1.
      const counts = new Map();
      for (const { feat } of candidates) for (const gram of feat.dedupBigrams) counts.set(gram, (counts.get(gram) ?? 0) + 1);
      const index = (lookup, grams, id) => {
        for (const gram of grams) {
          let posting = lookup.get(gram);
          if (!posting) lookup.set(gram, posting = []);
          posting.push(id);
        }
      };
      for (const cand of candidates) {
        const { dedupKey, dedupBigrams: grams, itemEpoch, sourceId } = cand.feat;
        const week = itemEpoch == null ? null : Math.floor(itemEpoch / span);
        const prefix = [...grams].sort((a, b) => counts.get(a) - counts.get(b) || (a < b ? -1 : a > b ? 1 : 0))
          .slice(0, grams.size - Math.ceil(0.75 * grams.size) + 1);
        let match = Infinity;
        if (dedupKey.length >= 6) {
          const checked = new Set();
          const tables = week === null ? [allDates] : [undated, buckets.get(week - 1), buckets.get(week), buckets.get(week + 1)];
          for (const table of tables) if (table) {
            for (const gram of prefix) for (const id of table.get(gram) ?? []) {
              if (id >= match || checked.has(id)) continue;
              checked.add(id);
              const feat = deduped[id].feat;
              if (feat.sourceId === sourceId) continue;
              if (itemEpoch != null && feat.itemEpoch != null && Math.abs(itemEpoch - feat.itemEpoch) > span) continue;
              if (jaccardSet(grams, feat.dedupBigrams) >= 0.75) match = id;
            }
          }
        }
        if (match !== Infinity) {
          const kept = deduped[match];
          const label = cand.sourceMeta?.label ?? sourceId;
          if (label && !kept.alsoIn.includes(label)) kept.alsoIn.push(label);
        } else {
          const id = deduped.length;
          deduped.push(cand);
          index(allDates, prefix, id);
          if (week === null) index(undated, prefix, id);
          else {
            let bucket = buckets.get(week);
            if (!bucket) buckets.set(week, bucket = new Map());
            index(bucket, prefix, id);
          }
        }
      }
    }

    // Stage 3: MMR + Sliding-Window Diversity Re-ranking
    const selected = [];
    const remaining = [...deduped];
    const lambda = 0.78;
    const mmrWindow = Math.min(remaining.length, 60);
    const similarities = [];
    for (let i = 0; i < remaining.length; i++) remaining[i].rankIndex = i;

    while (remaining.length > 0 && selected.length < mmrWindow) {
      let bestIdx = 0;
      let bestMmr = -Infinity;
      const prev = selected[selected.length - 1];
      const sourceCounts = new Map();
      for (let i = Math.max(0, selected.length - 6); i < selected.length; i++) {
        const id = selected[i].feat.sourceId;
        sourceCounts.set(id, (sourceCounts.get(id) ?? 0) + 1);
      }
      let latest;
      if (prev) {
        const slot = (selected.length - 1) % 6;
        latest = similarities[slot] ??= new Float64Array(deduped.length);
      }

      for (let i = 0; i < remaining.length; i += 1) {
        const cand = remaining[i];
        const isPast = cand.feat.kind === 'event' && cand.item.past;
        let maxSim = 0;
        if (latest) latest[cand.rankIndex] = jaccardSet(cand.feat.tokenSet, prev.feat.tokenSet);
        for (const scores of similarities) maxSim = Math.max(maxSim, scores[cand.rankIndex]);

        let streakPenalty = 0;
        if (!isPast) {
          if (prev && prev.feat.sourceId === cand.feat.sourceId) {
            streakPenalty += 0.18;
          }
          const sameSourceCount = sourceCounts.get(cand.feat.sourceId) ?? 0;
          if (sameSourceCount >= 2) {
            streakPenalty += 0.22 * (sameSourceCount - 1);
          }
          const primaryTopic = cand.feat.topics[0];
          if (primaryTopic && prev && prev.feat.topics[0] === primaryTopic) {
            streakPenalty += 0.08;
          }
        }

        const mmrScore = lambda * cand.rawScore - (1 - lambda) * maxSim - streakPenalty;
        if (mmrScore > bestMmr) {
          bestMmr = mmrScore;
          bestIdx = i;
        }
      }

      selected.push(remaining.splice(bestIdx, 1)[0]);
    }

    if (remaining.length > 0) selected.push(...remaining);

    // Guarantee at least 1 exploration item inside top-8 when available and non-past
    if (selected.length >= 6 && state.stats.totalImpressions >= 4) {
      const hasExplorationInTop = selected.slice(0, 8).some((c) => c.channels.includes('exploration'));
      if (!hasExplorationInTop) {
        const expIdx = selected.findIndex(
          (c, idx) => idx >= 8 && c.channels.includes('exploration') && !(c.feat.kind === 'event' && c.item.past)
        );
        if (expIdx !== -1) {
          const [expItem] = selected.splice(expIdx, 1);
          selected.splice(Math.min(5, selected.length), 0, expItem);
        }
      }
    }

    // Stage 4: Attach explainable reasons and normalized scores (0..100)
    const maxRaw = selected.reduce((m, c) => Math.max(m, c.rawScore), 0.1);
    const minRaw = selected.reduce((m, c) => Math.min(m, c.rawScore), 0);
    const span = Math.max(0.25, maxRaw - minRaw);

    return selected.map((entry) => {
      const normalizedScore = Math.round(clamp(((entry.rawScore - minRaw) / span) * 100, 0, 100));
      const reason = buildExplainableReason(entry, agendaInfo, nowMs);
      return {
        ...entry.item,
        reason,
        score: normalizedScore,
        topics: entry.feat.topics,
        channels: entry.channels,
        alsoIn: entry.alsoIn
      };
    });
  }

  function buildExplainableReason(entry, agendaInfo, nowMs) {
    const { item, feat, meta, sourceMeta, channels } = entry;
    const reasons = [];

    if (meta.explicitHits.length > 0) {
      reasons.push(`兴趣匹配：${meta.explicitHits.join('、')}`);
    } else if (meta.matchedUserTerms.length > 0 && (meta.shortHits > 0 || meta.longHits > 0)) {
      reasons.push(`常看相关：${meta.matchedUserTerms.slice(0, 2).join('、')}`);
    } else if (channels.includes('course_context')) {
      reasons.push('与你的课表方向相关');
    } else if (channels.includes('favorite_source') && sourceMeta?.label) {
      reasons.push(`你常看「${sourceMeta.label}」`);
    } else if (channels.includes('exploration') && sourceMeta?.label && state.stats.totalImpressions >= 4) {
      reasons.push(`为你探索「${sourceMeta.label}」`);
    }

    if (feat.urgency >= 0.7 && feat.kind !== 'event') {
      reasons.push('近期重要通知');
    }
    if (item.source === 'youth-enrolling') {
      const quota = enrollmentLabel(item);
      reasons.push(quota ? `二课报名中（${quota}）` : '二课报名中');
    } else if (item.requiresRegistration && item.intent === 'activity') {
      reasons.push('需报名');
    }

    if (feat.kind === 'notice') {
      reasons.push('学校通知');
    } else if (feat.kind === 'news') {
      reasons.push('校园新闻');
    } else if (item.past) {
      reasons.push('已结束');
    } else if (item.start != null) {
      reasons.push(item.start > nowMs ? '未开始' : '进行中');
      if (item.secondClassroom) reasons.push('计入二课');
      if (agendaInfo?.overlaps?.(item)) {
        reasons.push('与已导入日程冲突');
      } else if (agendaInfo?.covered?.(item)) {
        reasons.push('与已导入日程不冲突');
      } else {
        reasons.push('本地日程未完整覆盖该时段，是否冲突待核对');
      }
    } else {
      reasons.push(item.date ? '具体时间待公布' : '时间待公布');
      if (agendaInfo?.hasAgenda) reasons.push('是否冲突待核对');
    }

    if (entry.alsoIn.length > 0) {
      reasons.push(`同步见于：${entry.alsoIn.slice(0, 2).join('、')}`);
    }

    return reasons.join('；');
  }

  function getProfile() {
    const nowMs = now();
    const topTerms = (map, halfLifeMs, limit) => Object.entries(map)
      .map(([term, rec]) => ({
        term,
        weight: Number((rec.weight * decayFactor(nowMs - (rec.updatedAt ?? nowMs), halfLifeMs)).toFixed(3))
      }))
      .filter((x) => x.weight > 0.15)
      .sort((a, b) => b.weight - a.weight)
      .slice(0, limit);

    const topSources = Object.entries(state.sources)
      .map(([source, stat]) => ({
        source,
        ctr: Number(bayesianCtr(stat).toFixed(3)),
        impressions: stat.impressions,
        positive: Number(stat.positive.toFixed(2))
      }))
      .sort((a, b) => b.ctr - a.ctr || b.positive - a.positive)
      .slice(0, 10);

    const topTopics = Object.entries(state.topics)
      .map(([topic, stat]) => ({
        topic,
        label: TOPIC_TAXONOMY[topic]?.label ?? topic,
        affinity: Number(bayesianCtr(stat).toFixed(3)),
        impressions: stat.impressions,
        positive: Number(stat.positive.toFixed(2))
      }))
      .sort((a, b) => b.affinity - a.affinity || b.positive - a.positive)
      .slice(0, 8);

    const dislikedCount = Object.values(state.items).filter((r) => r.disliked).length;

    return {
      shortTermInterests: topTerms(state.shortTermTerms, SHORT_HALF_LIFE_MS, 12),
      longTermInterests: topTerms(state.longTermTerms, LONG_HALF_LIFE_MS, 15),
      pinnedInterests: [...state.pinnedInterests],
      topSources,
      topTopics,
      mutedSources: [...state.mutedSources],
      mutedTopics: [...state.mutedTopics],
      dislikedCount,
      weights: { ...state.weights },
      stats: { ...state.stats }
    };
  }

  return {
    rank,
    recordFeedback,
    getProfile
  };
}
