import { load } from 'cheerio';

import {
  errorText,
  fetchText,
  safeHttpUrl,
  sanitizeText,
  shanghaiEpoch
} from './public-fetch.mjs';

/**
 * Fixed public sources.  No caller-supplied URL is ever fetched.
 *
 * `kind` separates event listings from notice/news listings so a published
 * date is never mistaken for an activity time: only `event` sources carry a
 * start/end and can be saved to the local agenda.
 */
export const FEED_SOURCES = Object.freeze({
  news: Object.freeze({
    id: 'news',
    label: '中国科大新闻网',
    kind: 'news',
    parser: 'news',
    url: 'https://news.ustc.edu.cn/xwbl.htm',
    origin: 'https://news.ustc.edu.cn/',
    hosts: Object.freeze(['news.ustc.edu.cn'])
  }),
  teach: Object.freeze({
    id: 'teach',
    label: '教务处教学通知',
    kind: 'notice',
    parser: 'list',
    url: 'https://www.teach.ustc.edu.cn/category/notice/notice-teaching',
    origin: 'https://www.teach.ustc.edu.cn/',
    hosts: Object.freeze(['www.teach.ustc.edu.cn', 'teach.ustc.edu.cn'])
  }),
  'teach-exam': Object.freeze({
    id: 'teach-exam',
    label: '教务处考试通知',
    kind: 'notice',
    parser: 'list',
    url: 'https://www.teach.ustc.edu.cn/category/notice/notice-exam',
    origin: 'https://www.teach.ustc.edu.cn/',
    hosts: Object.freeze(['www.teach.ustc.edu.cn', 'teach.ustc.edu.cn'])
  }),
  ustc: Object.freeze({
    id: 'ustc',
    label: '科大通知公告',
    kind: 'notice',
    parser: 'ustc-notice',
    url: 'https://www.ustc.edu.cn/tzgg.htm',
    origin: 'https://www.ustc.edu.cn/',
    hosts: Object.freeze(['www.ustc.edu.cn', 'ustc.edu.cn'])
  }),
  youth: Object.freeze({
    id: 'youth',
    label: '校团委通知公告',
    kind: 'notice',
    parser: 'list',
    url: 'https://young.ustc.edu.cn/15063/list.htm',
    origin: 'https://young.ustc.edu.cn/',
    hosts: Object.freeze(['young.ustc.edu.cn'])
  }),
  stuhome: Object.freeze({
    id: 'stuhome',
    label: '学工动态',
    kind: 'news',
    parser: 'list',
    url: 'https://stuhome.ustc.edu.cn/2315/list.htm',
    origin: 'https://stuhome.ustc.edu.cn/',
    hosts: Object.freeze(['stuhome.ustc.edu.cn'])
  }),
  library: Object.freeze({
    id: 'library',
    label: '图书馆服务公告',
    kind: 'news',
    parser: 'list',
    url: 'https://lib.ustc.edu.cn/category/%E6%9C%8D%E5%8A%A1%E5%85%AC%E5%91%8A/',
    origin: 'https://lib.ustc.edu.cn/',
    hosts: Object.freeze(['lib.ustc.edu.cn'])
  }),
  'library-lecture': Object.freeze({
    id: 'library-lecture',
    label: '图书馆讲座培训',
    kind: 'event',
    parser: 'library-lecture',
    url: 'https://lib.ustc.edu.cn/category/%E8%AE%B2%E5%BA%A7%E5%9F%B9%E8%AE%AD/',
    origin: 'https://lib.ustc.edu.cn/',
    hosts: Object.freeze(['lib.ustc.edu.cn'])
  }),
  lug: Object.freeze({
    id: 'lug',
    label: 'USTC LUG 活动',
    kind: 'event',
    parser: 'lug',
    url: 'https://lug.ustc.edu.cn/wiki/lug/events/',
    origin: 'https://lug.ustc.edu.cn/',
    hosts: Object.freeze(['lug.ustc.edu.cn'])
  })
});

/** Explicit DOM selectors for the shared list parser. */
const SOURCE_SELECTORS = Object.freeze({
  teach: Object.freeze({
    rows: 'ul.article-list > li',
    link: 'span.post a[href]',
    title: 'span.post a',
    date: 'span.date'
  }),
  'teach-exam': Object.freeze({
    rows: 'ul.article-list > li',
    link: 'span.post a[href]',
    title: 'span.post a',
    date: 'span.date'
  }),
  stuhome: Object.freeze({
    rows: 'ul.news_list > li',
    link: 'span.news_title a[href]',
    title: 'span.news_title a',
    date: 'span.news_meta'
  }),
  youth: Object.freeze({
    rows: 'ul.text-ul > li',
    link: 'a[href][title]',
    title: 'a[href][title]',
    date: 'i'
  }),
  library: Object.freeze({
    rows: 'ul.lists > li',
    link: 'a.item[href]',
    title: 'p',
    date: 'span.date'
  }),
  'library-lecture': Object.freeze({
    rows: 'ul.lists > li',
    link: 'a.item[href]',
    title: 'p',
    date: 'span.date'
  })
});

const SOURCE_IDS = Object.freeze(Object.keys(FEED_SOURCES));
const CACHE_KEY = 'feed';
const CACHE_VERSION = 1;
const STALE_MS = 6 * 60 * 60 * 1000;
const RETRY_AFTER_FAILURE_MS = 10 * 60 * 1000;
const MAX_ITEMS_PER_SOURCE = 400;
const DETAIL_FETCH_LIMIT = 6;
const DETAIL_TIMEOUT_MS = 10_000;

const MAX_ID_LENGTH = 200;
const EPOCH_MIN = Date.UTC(1970, 0, 1);
const EPOCH_MAX = Date.UTC(2100, 11, 31, 23, 59, 59, 999);

function createEmptyCache() {
  const sources = {};
  for (const id of SOURCE_IDS) {
    sources[id] = { items: [], fetchedAt: null, error: null };
  }
  return { version: CACHE_VERSION, sources };
}

function parseStoredValue(raw) {
  if (typeof raw !== 'string') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function hashKey(value) {
  let hash = 0x811c9dc5;
  const text = String(value);
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

/** Only links on the source's own host are shown; no cross-site redirects. */
function sourceItemUrl(raw, source) {
  const url = safeHttpUrl(raw, source.origin);
  if (!url) return null;
  const host = new URL(url).hostname.toLowerCase();
  const allowed = source.hosts.some((allowedHost) => {
    const value = allowedHost.toLowerCase();
    return host === value || host.endsWith(`.${value}`);
  });
  return allowed ? url : null;
}

function boundedEpoch(value) {
  if (!Number.isSafeInteger(value)) return null;
  return value >= EPOCH_MIN && value <= EPOCH_MAX ? value : null;
}

function makeItemId(sourceId, url, fallback) {
  let key;
  if (url) {
    try {
      const parsed = new URL(url);
      key = `${parsed.pathname}${parsed.search}`;
    } catch {
      key = hashKey(fallback);
    }
  } else {
    key = hashKey(fallback);
  }
  const base = `${sourceId}:${key}`;
  return base.length <= MAX_ID_LENGTH
    ? base
    : `${sourceId}:h:${hashKey(key)}`;
}

function datePartsFromText(raw) {
  const text = sanitizeText(String(raw ?? ''), 80);
  if (!text) return null;
  const dates = [
    ...text.matchAll(/(\d{4})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})\s*日?/g)
  ];
  if (dates.length === 0) return null;

  const first = dates[0];
  const last = dates[dates.length - 1];
  const start = {
    year: Number(first[1]),
    month: Number(first[2]),
    day: Number(first[3])
  };
  if (shanghaiEpoch(start.year, start.month, start.day) == null) return null;

  let end = null;
  if (dates.length > 1) {
    end = {
      year: Number(last[1]),
      month: Number(last[2]),
      day: Number(last[3])
    };
    if (shanghaiEpoch(end.year, end.month, end.day) == null) end = null;
  }

  return { start, end, date: formatDate(start) };
}

function formatDate(parts) {
  const pad = (value) => String(value).padStart(2, '0');
  return `${parts.year}-${pad(parts.month)}-${pad(parts.day)}`;
}

function parseClockRange(raw) {
  const text = sanitizeText(String(raw ?? ''), 80);
  if (!text) return null;
  const match = text.match(
    /(\d{1,2})\s*[:：]\s*(\d{2})(?:\s*[:：]\s*(\d{2}))?\s*(?:[-–—－~～至到]\s*(\d{1,2})\s*[:：]\s*(\d{2})(?:\s*[:：]\s*(\d{2}))?)?/
  );
  if (!match) return null;

  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return null;
  const hasEnd = match[4] != null && match[5] != null;
  const endHour = hasEnd ? Number(match[4]) : null;
  const endMinute = hasEnd ? Number(match[5]) : null;
  if (hasEnd && (endHour > 23 || endMinute > 59)) return null;

  return {
    startHour: hour,
    startMinute: minute,
    endHour,
    endMinute
  };
}

function eventEpochs(dateInfo, clockInfo) {
  if (!dateInfo || !clockInfo) return { start: null, end: null };
  let start = shanghaiEpoch(
    dateInfo.start.year,
    dateInfo.start.month,
    dateInfo.start.day,
    clockInfo.startHour,
    clockInfo.startMinute
  );
  if (start == null) return { start: null, end: null };

  let end = null;
  if (clockInfo.endHour != null) {
    const endDate = dateInfo.end ?? dateInfo.start;
    end = shanghaiEpoch(
      endDate.year,
      endDate.month,
      endDate.day,
      clockInfo.endHour,
      clockInfo.endMinute
    );
    if (end != null && end < start) end += 24 * 60 * 60 * 1000;
  }
  return { start, end };
}

function dayEpoch(dateText) {
  const info = datePartsFromText(dateText);
  if (!info) return null;
  return shanghaiEpoch(info.start.year, info.start.month, info.start.day);
}

/**
 * Some official notice lists print only MM-DD.  Infer the year from the
 * current Asia/Shanghai date and never place a posted notice in the future
 * (a 12-30 row seen in January belongs to the previous year).
 */
function monthDayDate(raw, nowMs) {
  const text = sanitizeText(String(raw ?? ''), 40);
  if (!text) return null;
  const match = text.match(/(?:^|\D)(\d{1,2})\s*[-/.月]\s*(\d{1,2})(?:\s*日)?(?:\D|$)/);
  if (!match) return null;

  const month = Number(match[1]);
  const day = Number(match[2]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;

  const currentYear = new Date(nowMs + 8 * 60 * 60 * 1000).getUTCFullYear();
  let year = currentYear;
  let epoch = shanghaiEpoch(year, month, day);
  if (epoch == null) return null;
  if (epoch > nowMs + 36 * 60 * 60 * 1000) {
    year -= 1;
    epoch = shanghaiEpoch(year, month, day);
    if (epoch == null) return null;
  }

  const start = { year, month, day };
  return { start, end: null, date: formatDate(start) };
}

function normalizeCachedItem(raw, sourceId) {
  if (!raw || typeof raw !== 'object') return null;
  const title = sanitizeText(raw.title, 500);
  if (!title) return null;

  let start = boundedEpoch(raw.start);
  let end = boundedEpoch(raw.end);
  if (start == null) end = null;
  else if (end != null && end < start) end = null;
  const date = raw.date == null ? null : sanitizeText(String(raw.date), 40) || null;
  const time = raw.time == null ? null : sanitizeText(String(raw.time), 40) || null;
  const location = raw.location == null ? null : sanitizeText(String(raw.location), 300) || null;
  const url = sourceItemUrl(raw.url, FEED_SOURCES[sourceId]);
  const rawId = sanitizeText(String(raw.id ?? ''), 400);
  const fallback = `${date ?? ''}|${time ?? ''}|${title}`;
  const id =
    rawId && rawId.length <= MAX_ID_LENGTH
      ? rawId
      : makeItemId(sourceId, url, fallback);

  return {
    id,
    source: sourceId,
    title,
    url,
    date,
    time,
    location,
    start,
    end,
    secondClassroom: raw.secondClassroom === true,
    reason: '',
    past: false
  };
}

/** Normalise a cached feed without ever throwing on corrupt storage. */
function loadCache(read) {
  let raw = null;
  try {
    raw = parseStoredValue(read(CACHE_KEY));
  } catch {
    raw = null;
  }

  const cache = createEmptyCache();
  if (!raw || typeof raw !== 'object' || !raw.sources) return cache;

  for (const id of SOURCE_IDS) {
    const source = raw.sources[id];
    if (!source || typeof source !== 'object') continue;
    if (Array.isArray(source.items)) {
      const seen = new Set();
      const items = [];
      for (const entry of source.items) {
        const item = normalizeCachedItem(entry, id);
        if (!item || seen.has(item.id)) continue;
        seen.add(item.id);
        items.push(item);
        if (items.length >= MAX_ITEMS_PER_SOURCE) break;
      }
      cache.sources[id].items = items;
    }
    const fetchedAt = boundedEpoch(source.fetchedAt);
    if (fetchedAt != null) cache.sources[id].fetchedAt = fetchedAt;
    if (typeof source.error === 'string' && source.error) {
      cache.sources[id].error = sanitizeText(source.error, 240);
    }
  }
  return cache;
}

function parseNewsHtml(html) {
  const $ = load(String(html ?? ''));
  let rows = $('ul.info-list').first().children('li').toArray();
  if (rows.length === 0) rows = $('ul.info-list li').toArray();

  const items = [];
  const seen = new Set();

  for (const row of rows) {
    const element = $(row);
    const link = element.find('a[href]').first();
    if (link.length === 0) continue;

    const title = sanitizeText(link.attr('title') || link.text(), 500);
    if (!title) continue;

    const href = String(link.attr('href') ?? '').trim();
    const url = href.startsWith('#') ? null : sourceItemUrl(href, FEED_SOURCES.news);
    const rawDate = element.find('.date').first().text();
    const dateInfo = datePartsFromText(rawDate);
    const date = dateInfo?.date ?? (sanitizeText(rawDate, 40) || null);

    const id = makeItemId('news', url, `${date ?? ''}|${title}`);
    if (seen.has(id)) continue;
    seen.add(id);

    items.push({
      id,
      source: 'news',
      title,
      url,
      date,
      time: null,
      location: null,
      start: null,
      end: null,
      secondClassroom: false,
      reason: '',
      past: false
    });
    if (items.length >= MAX_ITEMS_PER_SOURCE) break;
  }
  return items;
}

function findLugTable($) {
  const tables = $('table').toArray();
  for (const table of tables) {
    const headers = $(table)
      .find('thead th')
      .toArray()
      .map((cell) => sanitizeText($(cell).text(), 40));
    if (headers.length === 0) continue;
    const hasDate = headers.some((text) => text.includes('日期'));
    const hasTime = headers.some((text) => text.includes('时间'));
    const hasContent = headers.some((text) => text.includes('内容'));
    if (hasDate && hasTime && hasContent) {
      return {
        table,
        index: {
          date: headers.findIndex((text) => text.includes('日期')),
          time: headers.findIndex((text) => text.includes('时间')),
          location: headers.findIndex((text) => text.includes('地点')),
          content: headers.findIndex((text) => text.includes('内容'))
        }
      };
    }
  }
  return null;
}

function parseLugHtml(html) {
  const $ = load(String(html ?? ''));
  const found = findLugTable($);
  if (!found) return [];

  const rows = $(found.table).find('tbody tr').toArray();
  const sourceRows = rows.length > 0 ? rows : $(found.table).find('tr').toArray();
  const items = [];
  const seen = new Set();

  for (const row of sourceRows) {
    const cells = $(row).find('td').toArray();
    if (cells.length < 3) continue;

    const readCell = (index) => (index >= 0 && index < cells.length ? $(cells[index]) : $([]));
    const contentCell = readCell(found.index.content);
    const link = contentCell.find('a[href]').first();
    const title = sanitizeText(link.attr('title') || link.text() || contentCell.text(), 500);
    if (!title) continue;

    const href = link.length > 0 ? String(link.attr('href') ?? '').trim() : '';
    const url = href && !href.startsWith('#') ? sourceItemUrl(href, FEED_SOURCES.lug) : null;

    const dateRaw = sanitizeText(readCell(found.index.date).text(), 80);
    const dateInfo = datePartsFromText(dateRaw);
    const timeRaw = sanitizeText(readCell(found.index.time).text(), 80) || null;
    const clockInfo = parseClockRange(timeRaw);
    const { start, end } = eventEpochs(dateInfo, clockInfo);
    const location = sanitizeText(readCell(found.index.location).text(), 300) || null;

    const id = makeItemId('lug', url, `${dateRaw}|${timeRaw ?? ''}|${title}`);
    if (seen.has(id)) continue;
    seen.add(id);

    items.push({
      id,
      source: 'lug',
      title,
      url,
      date: dateInfo?.date ?? (dateRaw || null),
      time: timeRaw,
      location,
      start,
      end,
      secondClassroom: false,
      reason: '',
      past: false
    });
    if (items.length >= MAX_ITEMS_PER_SOURCE) break;
  }
  return items;
}

function parseNoticeList(html, source, nowMs) {
  const selectors = SOURCE_SELECTORS[source.id];
  if (!selectors) throw new Error(`来源 ${source.id} 缺少列表选择器`);

  const $ = load(String(html ?? ''));
  const rows = $(selectors.rows).toArray();
  const items = [];
  const seen = new Set();

  for (const row of rows) {
    const element = $(row);
    const link = element.find(selectors.link).first();
    if (link.length === 0) continue;

    const titleNode = selectors.title ? element.find(selectors.title).first() : link;
    const title = sanitizeText(
      link.attr('title') || titleNode.text() || link.text(),
      500
    );
    if (!title) continue;

    const dateRaw = sanitizeText(element.find(selectors.date).first().text(), 80);
    const dateInfo = datePartsFromText(dateRaw) ?? monthDayDate(dateRaw, nowMs);
    if (!dateInfo) continue;

    const href = String(link.attr('href') ?? '').trim();
    const url = href && !href.startsWith('#') ? sourceItemUrl(href, source) : null;

    const id = makeItemId(source.id, url, `${dateInfo.date}|${title}`);
    if (seen.has(id)) continue;
    seen.add(id);

    items.push({
      id,
      source: source.id,
      title,
      url,
      date: dateInfo.date,
      time: null,
      location: null,
      start: null,
      end: null,
      secondClassroom: false,
      reason: '',
      past: false
    });
    if (items.length >= MAX_ITEMS_PER_SOURCE) break;
  }
  return items;
}

/**
 * The main 通知公告 page prints one table per notice category with MM-DD
 * dates.  Rows without both a title link and a valid date are ignored, which
 * also skips navigation and layout tables.
 */
function parseUstcNotices(html, source, nowMs) {
  const $ = load(String(html ?? ''));
  let rows = $('table[frag] tr').toArray();
  if (rows.length === 0) rows = $('table tr').toArray();
  const items = [];
  const seen = new Set();

  for (const row of rows) {
    const element = $(row);
    if (element.find('td').length > 8) continue;
    const link = element.find('td a[href]').first();
    if (link.length === 0) continue;

    const title = sanitizeText(link.attr('title') || link.text(), 500);
    if (!title) continue;

    const dateRaw = sanitizeText(element.find('td').last().text(), 80);
    const dateInfo = datePartsFromText(dateRaw) ?? monthDayDate(dateRaw, nowMs);
    if (!dateInfo) continue;

    const href = String(link.attr('href') ?? '').trim();
    const url = href && !href.startsWith('#') ? sourceItemUrl(href, source) : null;

    const id = makeItemId(source.id, url, `${dateInfo.date}|${title}`);
    if (seen.has(id)) continue;
    seen.add(id);

    items.push({
      id,
      source: source.id,
      title,
      url,
      date: dateInfo.date,
      time: null,
      location: null,
      start: null,
      end: null,
      secondClassroom: false,
      reason: '',
      past: false
    });
    if (items.length >= MAX_ITEMS_PER_SOURCE) break;
  }
  return items;
}

function extractClockText(raw) {
  const text = sanitizeText(String(raw ?? ''), 120);
  const match = text.match(
    /\d{1,2}\s*[:：]\s*\d{2}(?:\s*[:：]\s*\d{2})?(?:\s*[-–—－~～至到]\s*\d{1,2}\s*[:：]\s*\d{2}(?:\s*[:：]\s*\d{2})?)?/
  );
  return match ? sanitizeText(match[0], 40) : null;
}

/**
 * A library lecture detail page labels the activity with 时间/地点.  The list
 * date is only the publication date, so it is never used as the event date.
 */
function parseLectureDetail(html, nowMs) {
  const $ = load(String(html ?? ''));
  const body = $('.post-body').first();
  if (body.length === 0) return null;

  const lines = body
    .find('p')
    .toArray()
    .map((node) => sanitizeText($(node).text(), 300))
    .filter(Boolean);

  const timeLine = lines.find((line) => /^(?:活动|讲座|培训|报告)?时间\s*[：:]/.test(line));
  if (!timeLine) return null;
  const timeValue = timeLine.replace(/^(?:活动|讲座|培训|报告)?时间\s*[：:]\s*/, '');
  const dateInfo = datePartsFromText(timeValue) ?? monthDayDate(timeValue, nowMs);
  const clockInfo = parseClockRange(timeValue);
  if (!dateInfo || !clockInfo) return null;
  const { start, end } = eventEpochs(dateInfo, clockInfo);
  if (start == null) return null;

  const locationLine = lines.find((line) => /^地点\s*[：:]/.test(line));
  const location = locationLine
    ? sanitizeText(locationLine.replace(/^地点\s*[：:]\s*/, ''), 300) || null
    : null;

  // Only an explicit statement or badge counts as 二课; otherwise leave false.
  const secondClassroom = /(?:已纳入|纳入)\s*第二课堂|二课(?:报名|学时|二维码)/.test(
    body.text()
  );

  return {
    date: dateInfo.date,
    time: extractClockText(timeValue),
    location,
    start,
    end,
    secondClassroom
  };
}

async function parseLibraryLectures(html, source, nowMs, context) {
  const seeds = parseNoticeList(html, source, nowMs);
  const items = [];
  const seen = new Set();
  let attempts = 0;

  for (const seed of seeds) {
    if (attempts >= DETAIL_FETCH_LIMIT) break;
    if (!seed.url) continue;
    attempts += 1;

    let detailHtml;
    try {
      detailHtml = await fetchText(seed.url, {
        fetch: context.fetch,
        allowHosts: source.hosts,
        signal: context.signal,
        timeoutMs: DETAIL_TIMEOUT_MS
      });
    } catch {
      continue;
    }

    const detail = parseLectureDetail(detailHtml, nowMs);
    if (!detail) continue;

    const id = makeItemId(source.id, seed.url, `${detail.date}|${seed.title}`);
    if (seen.has(id)) continue;
    seen.add(id);

    items.push({
      id,
      source: source.id,
      title: seed.title,
      url: seed.url,
      date: detail.date,
      time: detail.time,
      location: detail.location,
      start: detail.start,
      end: detail.end,
      secondClassroom: detail.secondClassroom,
      reason: '',
      past: false
    });
    if (items.length >= MAX_ITEMS_PER_SOURCE) break;
  }
  return items;
}

async function parseSourceHtml(html, source, nowMs, context) {
  switch (source.parser) {
    case 'news':
      return parseNewsHtml(html);
    case 'lug':
      return parseLugHtml(html);
    case 'ustc-notice':
      return parseUstcNotices(html, source, nowMs);
    case 'list':
      return parseNoticeList(html, source, nowMs);
    case 'library-lecture':
      return parseLibraryLectures(html, source, nowMs, context);
    default:
      throw new Error(`来源 ${source.id} 没有可用的解析器`);
  }
}

function normalizeSourceFilter(source) {
  if (source == null || source === '' || source === 'all') return [...SOURCE_IDS];
  const values = (Array.isArray(source) ? source : [source])
    .flatMap((value) => String(value).split(','))
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);
  const selected = [];
  for (const id of SOURCE_IDS) {
    if (values.includes(id)) selected.push(id);
  }
  return selected;
}

function normalizeInterests(interests) {
  if (interests == null) return [];
  const values = Array.isArray(interests)
    ? interests
    : String(interests).split(/[,，、;；\n]/);
  const result = [];
  const seen = new Set();
  for (const value of values) {
    const display = sanitizeText(String(value), 60);
    const key = display.toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    result.push(display);
    if (result.length >= 20) break;
  }
  return result;
}

function toEpoch(value) {
  if (Number.isFinite(value)) return value;
  if (value instanceof Date && Number.isFinite(value.getTime())) return value.getTime();
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function normalizeAgenda(agenda) {
  if (!Array.isArray(agenda)) return [];
  const result = [];
  for (const entry of agenda) {
    if (!entry || typeof entry !== 'object') continue;
    const start = toEpoch(entry.start);
    if (start == null) continue;
    const end = toEpoch(entry.end);
    result.push({ start, end: end == null || end < start ? start : end });
  }
  return result;
}

/**
 * The caller says which stretch of time the imported agenda actually covers.
 * Without a complete range a missing overlap proves nothing, so the feed must
 * not report "no conflict".
 */
function normalizeAgendaCoverage(coverage) {
  if (!coverage || typeof coverage !== 'object') return null;
  const start = toEpoch(coverage.start);
  const end = toEpoch(coverage.end);
  if (start == null || end == null || end <= start) return null;
  return { start, end, complete: coverage.complete === true };
}

/** An entry with no end (or end === start) occupies a single instant. */
function occupiedInterval(start, end) {
  if (start == null) return null;
  if (end == null || end <= start) return { start, end: start, instant: true };
  return { start, end, instant: false };
}

/**
 * Half-open intervals [start, end): adjacent ranges do not conflict, while an
 * instant conflicts with a range it touches at the range's start and not at
 * its end.  Two instants conflict only when they are the same instant.
 */
function intervalsConflict(a, b) {
  if (!a || !b) return false;
  if (a.instant && b.instant) return a.start === b.start;
  if (a.instant) return b.start <= a.start && a.start < b.end;
  if (b.instant) return a.start <= b.start && b.start < a.end;
  return a.start < b.end && b.start < a.end;
}

function coverageCovers(interval, coverage) {
  if (!interval || !coverage || coverage.complete !== true) return false;
  if (interval.instant) {
    return interval.start >= coverage.start && interval.start < coverage.end;
  }
  return interval.start >= coverage.start && interval.end <= coverage.end;
}

function overlapsAgenda(item, agenda) {
  const interval = occupiedInterval(item.start, item.end);
  if (!interval || agenda.length === 0) return false;
  return agenda.some((entry) => intervalsConflict(interval, occupiedInterval(entry.start, entry.end)));
}

function itemDateEpoch(item) {
  return item.start ?? dayEpoch(item.date);
}

function sourceKind(sourceId) {
  return FEED_SOURCES[sourceId]?.kind ?? 'news';
}

function computePast(item, nowMs) {
  if (sourceKind(item.source) !== 'event') return false;
  if (item.end != null) return item.end < nowMs;
  if (item.start != null) return item.start < nowMs;
  const day = dayEpoch(item.date);
  if (day != null) return day + 24 * 60 * 60 * 1000 < nowMs;
  return false;
}

function chronologicalRank(item) {
  if (sourceKind(item.source) !== 'event') {
    return item.date && dayEpoch(item.date) != null ? 2 : 4;
  }
  if (item.start != null) return item.past ? 3 : 0;
  if (item.date && dayEpoch(item.date) != null) return item.past ? 3 : 1;
  return item.past ? 3 : 4;
}

/** Time ordering: actionable upcoming events, then recent news, then history. */
function compareChronological(a, b) {
  const rankA = chronologicalRank(a);
  const rankB = chronologicalRank(b);
  if (rankA !== rankB) return rankA - rankB;

  const timeA = itemDateEpoch(a);
  const timeB = itemDateEpoch(b);
  if (timeA != null && timeB != null && timeA !== timeB) {
    // Upcoming events (including date-only ones) soonest first; news and
    // history newest first.
    if (rankA <= 1) return timeA - timeB;
    return timeB - timeA;
  }
  if (timeA == null && timeB != null) return 1;
  if (timeA != null && timeB == null) return -1;
  return a.title.localeCompare(b.title, 'zh-CN');
}

function buildReason(item, interests, agenda, coverage, nowMs) {
  const haystack = `${item.title} ${item.location ?? ''}`.toLowerCase();
  const hits = interests.filter((term) => haystack.includes(term.toLowerCase()));
  const reasons = [];
  if (hits.length > 0) reasons.push(`兴趣匹配：${hits.slice(0, 3).join('、')}`);

  const kind = sourceKind(item.source);
  if (kind === 'notice') {
    reasons.push('公开通知，非活动');
  } else if (kind === 'news') {
    reasons.push('公开新闻');
  } else if (item.past) {
    reasons.push('已结束');
  } else if (item.start != null) {
    reasons.push(item.start > nowMs ? '尚未开始' : '进行中');
    if (item.secondClassroom) reasons.push('来源标注纳入二课，未核对报名');
    const interval = occupiedInterval(item.start, item.end);
    if (overlapsAgenda(item, agenda)) {
      reasons.push('与已导入日程时间冲突');
    } else if (coverageCovers(interval, coverage)) {
      reasons.push('与已导入日程不冲突');
    } else {
      // A missing overlap only rules conflict out when the imported agenda is
      // known to cover this whole stretch of time.
      reasons.push('未确认日程完整覆盖该时段，无法判断是否冲突');
    }
  } else {
    reasons.push(item.date ? '仅有日期，时间未注明，无法判断能否参加' : '时间未注明，无法判断能否参加');
    if (agenda.length > 0) reasons.push('无法判断是否与已导入日程冲突');
  }
  return reasons.join('；');
}

function scoreItem(item, interests, agenda, nowMs) {
  const haystack = `${item.title} ${item.location ?? ''}`.toLowerCase();
  let score = 0;
  for (const term of interests) {
    if (haystack.includes(term.toLowerCase())) score += 30;
  }

  if (sourceKind(item.source) === 'event') {
    if (item.past) {
      score -= 100;
    } else if (item.start != null) {
      score += 20;
      if (item.start - nowMs <= 7 * 24 * 60 * 60 * 1000) score += 10;
      if (overlapsAgenda(item, agenda)) score -= 50;
    } else {
      score -= 5;
    }
  } else {
    score += 5;
  }
  return score;
}

function sortItems(items, sort, interests, agenda, nowMs) {
  if (sort === 'recommend') {
    const withScore = items.map((item) => ({
      item,
      score: scoreItem(item, interests, agenda, nowMs)
    }));
    withScore.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return compareChronological(a.item, b.item);
    });
    return withScore.map((entry) => entry.item);
  }

  return [...items].sort(compareChronological);
}

function publicItem(item, interests, agenda, nowMs, coverage) {
  const past = computePast(item, nowMs);
  return {
    id: item.id,
    source: item.source,
    title: item.title,
    url: item.url,
    date: item.date,
    time: item.time,
    location: item.location,
    start: item.start,
    end: item.end,
    secondClassroom: item.secondClassroom === true,
    reason: buildReason({ ...item, past }, interests, agenda, coverage, nowMs),
    past
  };
}

function memoryStore() {
  const map = new Map();
  return {
    read: (key) => map.get(key),
    write: (key, value) => map.set(key, value)
  };
}

/**
 * createFeed({read, write, fetch, now})
 *
 * `read`/`write` are synchronous key/value storage supplied by the host,
 * `fetch` and `now` are injectable for tests.  `query` is synchronous and
 * returns the last good cache immediately; a stale cache is refreshed in the
 * background (call `refresh({force:true})` when the caller wants to await it).
 */
export function createFeed(options = {}) {
  const fallback = memoryStore();
  const read = typeof options.read === 'function' ? options.read : fallback.read;
  const write = typeof options.write === 'function' ? options.write : fallback.write;
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const now = typeof options.now === 'function' ? options.now : Date.now;

  const cache = loadCache(read);
  let refreshing = null;
  let lastAttempt = 0;
  let closed = false;
  let controller = null;

  function writeCache() {
    try {
      write(CACHE_KEY, cache);
    } catch {
      // A broken host store must not take the feed down; the in-memory copy
      // still serves this process.
    }
  }

  function statuses(ids) {
    return ids.map((id) => ({
      id,
      label: FEED_SOURCES[id].label,
      fetchedAt: cache.sources[id].fetchedAt ?? null,
      error: cache.sources[id].error ?? null
    }));
  }

  function isStale(id) {
    const fetchedAt = cache.sources[id].fetchedAt;
    if (!Number.isFinite(fetchedAt)) return true;
    if (cache.sources[id].error) return true;
    return now() - fetchedAt >= STALE_MS;
  }

  function latestFetchedAt(ids) {
    let latest = null;
    for (const id of ids) {
      const value = cache.sources[id].fetchedAt;
      if (Number.isFinite(value) && (latest == null || value > latest)) latest = value;
    }
    return latest;
  }

  async function runRefresh() {
    controller = new AbortController();
    const refreshNow = now();
    lastAttempt = refreshNow;
    const signal = controller.signal;

    const results = await Promise.allSettled(
      SOURCE_IDS.map(async (id) => {
        const source = FEED_SOURCES[id];
        const html = await fetchText(source.url, {
          fetch: fetchImpl,
          allowHosts: source.hosts,
          signal
        });
        const items = await parseSourceHtml(html, source, refreshNow, {
          fetch: fetchImpl,
          signal
        });
        if (items.length === 0) {
          throw new Error('页面中没有解析到条目');
        }
        return { id, items };
      })
    );

    if (closed) {
      return { sources: statuses(SOURCE_IDS), fetchedAt: latestFetchedAt(SOURCE_IDS) };
    }

    const fetchedAt = now();
    results.forEach((result, index) => {
      const id = SOURCE_IDS[index];
      if (result.status === 'fulfilled') {
        cache.sources[id] = {
          items: result.value.items.slice(0, MAX_ITEMS_PER_SOURCE),
          fetchedAt,
          error: null
        };
      } else {
        // Keep the last successful items and timestamp; expose the fault.
        cache.sources[id] = {
          ...cache.sources[id],
          error: errorText(result.reason, '来源暂时不可用')
        };
      }
    });
    writeCache();

    return { sources: statuses(SOURCE_IDS), fetchedAt: latestFetchedAt(SOURCE_IDS) };
  }

  function refresh(refreshOptions = {}) {
    if (closed) {
      return Promise.resolve({
        sources: statuses(SOURCE_IDS),
        fetchedAt: latestFetchedAt(SOURCE_IDS)
      });
    }
    if (refreshing) return refreshing;

    const force = refreshOptions?.force === true;
    const stale = SOURCE_IDS.some((id) => isStale(id));
    if (!force && !stale) {
      return Promise.resolve({
        sources: statuses(SOURCE_IDS),
        fetchedAt: latestFetchedAt(SOURCE_IDS)
      });
    }

    if (lastAttempt > 0 && now() - lastAttempt < RETRY_AFTER_FAILURE_MS) {
      // A non-force refresh (including the tool path) must not hammer a source
      // that just failed.  An explicit {force:true} still bypasses this.
      return Promise.resolve({
        sources: statuses(SOURCE_IDS),
        fetchedAt: latestFetchedAt(SOURCE_IDS)
      });
    }

    refreshing = runRefresh()
      .catch((error) => {
        // runRefresh catches per-source failures, so this is unexpected.
        for (const id of SOURCE_IDS) {
          cache.sources[id] = {
            ...cache.sources[id],
            error: errorText(error, '刷新失败')
          };
        }
        writeCache();
        return { sources: statuses(SOURCE_IDS), fetchedAt: latestFetchedAt(SOURCE_IDS) };
      })
      .finally(() => {
        refreshing = null;
        controller = null;
      });

    return refreshing;
  }

  function maybeAutoRefresh(selectedIds) {
    if (closed || refreshing) return;
    if (!selectedIds.some((id) => isStale(id))) return;
    if (lastAttempt > 0 && now() - lastAttempt < RETRY_AFTER_FAILURE_MS) return;
    refresh().catch(() => {
      /* surfaced through source metadata on the next query */
    });
  }

  function query(queryOptions = {}) {
    const selectedIds = normalizeSourceFilter(queryOptions?.source);
    maybeAutoRefresh(selectedIds);

    const keyword = sanitizeText(String(queryOptions?.keyword ?? ''), 120).toLowerCase();
    const interests = normalizeInterests(queryOptions?.interests);
    const agenda = normalizeAgenda(queryOptions?.agenda);
    const coverage = normalizeAgendaCoverage(queryOptions?.agendaCoverage);
    const sort =
      queryOptions?.sort === 'recommended' || queryOptions?.sort === 'recommend'
        ? 'recommend'
        : 'time';
    const nowMs = now();

    let items = [];
    for (const id of selectedIds) {
      items.push(...cache.sources[id].items);
    }

    if (keyword) {
      items = items.filter((item) => {
        const haystack = `${item.title} ${item.location ?? ''} ${item.date ?? ''}`.toLowerCase();
        return haystack.includes(keyword);
      });
    }

    const projected = items.map((item) => publicItem(item, interests, agenda, nowMs, coverage));
    const sorted = sortItems(projected, sort, interests, agenda, nowMs);

    return {
      items: sorted,
      sources: statuses(selectedIds)
    };
  }

  function close() {
    closed = true;
    try {
      controller?.abort();
    } catch {
      /* ignore */
    }
    controller = null;
    refreshing = null;
  }

  return { query, refresh, close };
}
