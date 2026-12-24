import {
  errorText,
  fetchText,
  isNetworkFailure,
  safeHttpUrl,
  sanitizeText
} from './public-fetch.mjs';
import { classifyError } from './faults.mjs';

const BASE = 'https://twinjades.github.io/USTC_Study_Materials_Navigation';
const HOST = 'twinjades.github.io';
const INDEX_URL = `${BASE}/data/agent/index.json`;
const CACHE_KEY = 'materials';
const CACHE_VERSION = 1;
const INDEX_TTL = 6 * 60 * 60 * 1000;
const COURSE_TTL = 24 * 60 * 60 * 1000;
const MAX_QUERY_LENGTH = 200;
const MAX_COURSES_RETURNED = 30;
const MAX_RESOURCES_RETURNED = 100;
const MAX_LOCATIONS_PER_RESOURCE = 20;
const FAILURE_RETRY_MS = 10 * 60 * 1000;

function createEmptyCache() {
  return {
    version: CACHE_VERSION,
    index: { data: null, fetchedAt: null, error: null },
    courses: Object.create(null)
  };
}

function parseStoredValue(raw) {
  if (typeof raw !== 'string') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function loadCache(read) {
  let raw = null;
  try {
    raw = parseStoredValue(read(CACHE_KEY));
  } catch {
    raw = null;
  }
  const cache = createEmptyCache();
  if (!raw || typeof raw !== 'object') return cache;

  if (raw.index && typeof raw.index === 'object') {
    const data = normalizeIndex(raw.index.data);
    if (data) cache.index.data = data;
    if (Number.isFinite(raw.index.fetchedAt)) cache.index.fetchedAt = raw.index.fetchedAt;
    if (typeof raw.index.error === 'string' && raw.index.error) {
      cache.index.error = sanitizeText(raw.index.error, 240);
    }
  }

  if (raw.courses && typeof raw.courses === 'object') {
    for (const [code, entry] of Object.entries(raw.courses)) {
      if (!entry || typeof entry !== 'object') continue;
      const data = normalizeCourse(entry.data, code);
      if (!data) continue;
      cache.courses[code] = {
        data,
        fetchedAt: Number.isFinite(entry.fetchedAt) ? entry.fetchedAt : null,
        error:
          typeof entry.error === 'string' && entry.error
            ? sanitizeText(entry.error, 240)
            : null
      };
    }
  }
  return cache;
}

function normalizeIndex(raw) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.courses)) return null;
  const courses = [];
  const seen = new Set();
  for (const entry of raw.courses) {
    if (!entry || typeof entry !== 'object') continue;
    const code = sanitizeText(String(entry.code ?? ''), 64);
    const name = sanitizeText(String(entry.name ?? ''), 200);
    if (!code || !name || seen.has(code)) continue;
    seen.add(code);
    courses.push({
      code,
      name,
      hasResources: entry.has_resources === true || entry.hasResources === true,
      kind: sanitizeText(String(entry.kind ?? ''), 60) || null,
      tags: Array.isArray(entry.tags)
        ? entry.tags.map((tag) => sanitizeText(String(tag), 40)).filter(Boolean).slice(0, 20)
        : [],
      verifiedAt: sanitizeText(String(entry.verified_at ?? entry.verifiedAt ?? ''), 40) || null
    });
    if (courses.length >= 5000) break;
  }
  if (courses.length === 0) return null;
  return { schemaVersion: raw.schema_version ?? 1, courses };
}

function normalizeCourse(raw, expectedCode) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.resources)) return null;
  const code = sanitizeText(String(raw.code ?? expectedCode), 64) || expectedCode;
  return {
    schemaVersion: raw.schema_version ?? 1,
    code,
    name: sanitizeText(String(raw.name ?? ''), 200),
    kind: sanitizeText(String(raw.kind ?? ''), 60) || null,
    tags: Array.isArray(raw.tags)
      ? raw.tags.map((tag) => sanitizeText(String(tag), 40)).filter(Boolean).slice(0, 20)
      : [],
    hasResources: raw.has_resources === true || raw.hasResources === true,
    verifiedAt: sanitizeText(String(raw.verified_at ?? ''), 40) || null,
    resources: raw.resources.filter((resource) => resource && typeof resource === 'object')
  };
}

function isSafeCourseCode(code) {
  if (typeof code !== 'string' || code.length === 0 || code.length > 64) return false;
  if (/[\u0000-\u001f\u007f]/.test(code)) return false;
  if (/[\\/]/.test(code)) return false;
  if (code === '.' || code === '..') return false;
  return true;
}

/**
 * The materials site addresses a course with a twice-percent-encoded code
 * (for example `PHYS1008B+` -> `PHYS1008B%252B.json`).  Keep the path pinned
 * to the known base so a hostile index entry can never turn this into an
 * arbitrary fetch.
 */
function courseUrl(code) {
  if (!isSafeCourseCode(code)) {
    throw new Error(`课号格式不受支持：${sanitizeText(code, 64)}`);
  }
  const encoded = encodeURIComponent(encodeURIComponent(code));
  const url = new URL(`data/agent/courses/${encoded}.json`, `${BASE}/`);
  if (
    url.protocol !== 'https:' ||
    url.hostname !== HOST ||
    !url.pathname.startsWith('/USTC_Study_Materials_Navigation/data/agent/courses/')
  ) {
    throw new Error('课程资料地址不在允许范围内');
  }
  return url.href;
}

function isFresh(fetchedAt, ttl, nowMs) {
  return Number.isFinite(fetchedAt) && nowMs - fetchedAt >= 0 && nowMs - fetchedAt < ttl;
}

function failureActive(failure, nowMs) {
  return Boolean(failure) && nowMs < failure.at + FAILURE_RETRY_MS;
}

function sourceMeta(indexInfo, courseInfo, error = null) {
  return {
    id: 'ustc-study-materials',
    label: '也西书架',
    url: `${BASE}/`,
    fetchedAt: courseInfo?.fetchedAt ?? indexInfo?.fetchedAt ?? null,
    error: error
      ? sanitizeText(errorText(error), 240)
      : courseInfo?.error ?? indexInfo?.error ?? null
  };
}

function makeResult(status, message, extra = {}) {
  return {
    status,
    courses: extra.courses ?? [],
    resources: extra.resources ?? [],
    cached: extra.cached === true,
    message,
    source: extra.source ?? sourceMeta(null, null),
    coursesTotal: extra.coursesTotal ?? 0,
    coursesWithResources: extra.coursesWithResources ?? 0,
    coursesReturned: extra.coursesReturned ?? 0,
    coursesTruncated: extra.coursesTruncated === true,
    resourcesTruncated: extra.resourcesTruncated === true,
    locationsTruncated: extra.locationsTruncated === true,
    ...(extra.fault ? { fault: extra.fault } : {})
  };
}


function publicMetadata(raw, maxLength) {
  const text = sanitizeText(String(raw ?? ''), maxLength);
  if (!text) return null;
  return text.replace(/\b(?:javascript|data|vbscript|file|blob)\s*:/gi, '[已移除不安全链接]');
}

function buildResources(course) {
  const resources = [];
  const seen = new Set();
  let truncatedResources = false;
  let truncatedLocations = false;
  let skippedUnsafe = 0;

  outer: for (let resourceIndex = 0; resourceIndex < course.resources.length; resourceIndex += 1) {
    const resource = course.resources[resourceIndex];
    if (!resource || typeof resource !== 'object') continue;
    const locations = Array.isArray(resource.locations) ? resource.locations : [];
    const id = sanitizeText(String(resource.id ?? `resource-${resourceIndex}`), 200);
    const title = sanitizeText(String(resource.title ?? ''), 300) || '未命名资料';
    const type = sanitizeText(String(resource.type ?? 'other'), 60) || 'other';
    const verifiedAt = sanitizeText(String(resource.verified_at ?? ''), 40) || null;
    let emittedForResource = 0;

    for (const location of locations) {
      if (!location || typeof location !== 'object') {
        skippedUnsafe += 1;
        continue;
      }
      const pageUrl =
        safeHttpUrl(location.page_url, `${BASE}/`) ??
        safeHttpUrl(location.download_page, `${BASE}/`) ??
        null;
      const url = safeHttpUrl(location.download_url, pageUrl ?? `${BASE}/`);
      if (!url && !pageUrl) {
        skippedUnsafe += 1;
        continue;
      }

      const source = sanitizeText(String(location.source_id ?? ''), 100) || 'unknown';
      const access = sanitizeText(String(location.access ?? ''), 60) || 'unknown';
      const key = `${id}|${source}|${url ?? ''}|${pageUrl ?? ''}`;
      if (seen.has(key)) continue;
      if (emittedForResource >= MAX_LOCATIONS_PER_RESOURCE) {
        truncatedLocations = true;
        break;
      }
      if (resources.length >= MAX_RESOURCES_RETURNED) {
        truncatedResources = true;
        break outer;
      }
      seen.add(key);

      resources.push({
        id,
        title,
        type,
        source,
        access,
        url,
        pageUrl,
        licenseNote: publicMetadata(location.license_note, 500),
        attribution: publicMetadata(location.attribution, 300),
        verifiedAt
      });
      emittedForResource += 1;
    }
  }

  return { resources, truncatedResources, truncatedLocations, skippedUnsafe };
}

function courseSummary(course) {
  return {
    code: course.code,
    name: course.name,
    hasResources: course.hasResources === true,
    kind: course.kind ?? null,
    tags: [...(course.tags ?? [])],
    verifiedAt: course.verifiedAt ?? null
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
 * createMaterials({read, write, fetch, now})
 *
 * `lookup` never accepts a URL from the caller.  It searches the fixed public
 * agent index, then fetches at most the selected course document.
 */
export function createMaterials(options = {}) {
  const fallback = memoryStore();
  const read = typeof options.read === 'function' ? options.read : fallback.read;
  const write = typeof options.write === 'function' ? options.write : fallback.write;
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const now = typeof options.now === 'function' ? options.now : Date.now;

  const cache = loadCache(read);
  const pending = new Map();
  const controller = new AbortController();
  let closed = false;
  let indexFailure = null;
  const courseFailures = new Map();

  function writeCache() {
    try {
      write(CACHE_KEY, cache);
    } catch {
      // The in-memory cache remains usable for this process.
    }
  }

  function withPending(key, task) {
    if (pending.has(key)) return pending.get(key);
    const promise = Promise.resolve()
      .then(task)
      .finally(() => {
        pending.delete(key);
      });
    pending.set(key, promise);
    return promise;
  }

  function closedError() {
    const error = new Error('资料服务已关闭');
    error.code = 'CLOSED';
    return error;
  }

  async function getIndex() {
    const stored = cache.index;
    const nowMs = now();
    if (stored.data && isFresh(stored.fetchedAt, INDEX_TTL, nowMs)) {
      return {
        data: stored.data,
        cached: true,
        fetchedAt: stored.fetchedAt,
        error: stored.error
      };
    }
    if (closed) {
      if (stored.data) {
        return {
          data: stored.data,
          cached: true,
          fetchedAt: stored.fetchedAt,
          error: stored.error ?? '资料服务已关闭，使用缓存'
        };
      }
      throw closedError();
    }

    if (failureActive(indexFailure, nowMs)) {
      if (stored.data) {
        return {
          data: stored.data,
          cached: true,
          fetchedAt: stored.fetchedAt,
          error: errorText(indexFailure.error)
        };
      }
      throw indexFailure.error;
    }

    return withPending('index', async () => {
      try {
        const text = await fetchText(INDEX_URL, {
          fetch: fetchImpl,
          allowHosts: [HOST],
          signal: controller?.signal
        });
        let parsed;
        try {
          parsed = JSON.parse(text);
        } catch (error) {
          error.code = 'BAD_JSON';
          throw error;
        }
        const data = normalizeIndex(parsed);
        if (!data) throw new Error('课程目录为空或格式无法识别');

        const fetchedAt = now();
        cache.index = { data, fetchedAt, error: null };
        writeCache();
        indexFailure = null;
        return { data, cached: false, fetchedAt, error: null };
      } catch (error) {
        const message = errorText(error, '课程目录读取失败');
        indexFailure = { at: now(), error };
        cache.index = { ...cache.index, error: message };
        writeCache();
        if (stored.data) {
          return {
            data: stored.data,
            cached: true,
            fetchedAt: stored.fetchedAt,
            error: message
          };
        }
        throw error;
      }
    });
  }

  async function getCourse(code, hasResources) {
    const stored = cache.courses[code];
    const nowMs = now();
    if (stored?.data && isFresh(stored.fetchedAt, COURSE_TTL, nowMs)) {
      return {
        data: stored.data,
        cached: true,
        fetchedAt: stored.fetchedAt,
        error: stored.error
      };
    }
    if (closed) {
      if (stored?.data) {
        return {
          data: stored.data,
          cached: true,
          fetchedAt: stored.fetchedAt,
          error: stored.error ?? '资料服务已关闭，使用缓存'
        };
      }
      throw closedError();
    }

    const failure = courseFailures.get(code);
    if (failureActive(failure, nowMs)) {
      if (stored?.data) {
        return {
          data: stored.data,
          cached: true,
          fetchedAt: stored.fetchedAt,
          error: errorText(failure.error)
        };
      }
      throw failure.error;
    }

    const url = courseUrl(code);
    return withPending(`course:${code}`, async () => {
      try {
        const text = await fetchText(url, {
          fetch: fetchImpl,
          allowHosts: [HOST],
          signal: controller?.signal
        });
        let parsed;
        try {
          parsed = JSON.parse(text);
        } catch (error) {
          error.code = 'BAD_JSON';
          throw error;
        }
        const data = normalizeCourse(parsed, code);
        if (!data) throw new Error('课程资料格式无法识别');
        if (hasResources && data.resources.length === 0) {
          throw new Error('课程标记为有资料，但资料列表为空');
        }

        const fetchedAt = now();
        cache.courses[code] = { data, fetchedAt, error: null };
        writeCache();
        courseFailures.delete(code);
        return { data, cached: false, fetchedAt, error: null };
      } catch (error) {
        const message = errorText(error, '课程资料读取失败');
        courseFailures.set(code, { at: now(), error });
        const existing = cache.courses[code];
        if (existing?.data) {
          cache.courses[code] = { ...existing, error: message };
          writeCache();
          return {
            data: existing.data,
            cached: true,
            fetchedAt: existing.fetchedAt,
            error: message
          };
        }
        throw error;
      }
    });
  }

  async function lookup(query) {
    const raw = typeof query === 'string' ? query : query == null ? '' : String(query);
    const text = sanitizeText(raw, MAX_QUERY_LENGTH);
    if (!text) {
      return makeResult('invalid', '请输入课程名或课号。');
    }

    let indexInfo;
    try {
      indexInfo = await getIndex();
    } catch (error) {
      const offline = isNetworkFailure(error) || error?.code === 'CLOSED';
      const message = offline
        ? '当前离线，且没有缓存的课程目录，无法检索。'
        : `课程目录读取失败：${errorText(error)}`;
      return makeResult(offline ? 'offline' : 'error', message, {
        source: sourceMeta(null, null, error),
        fault: classifyError(error, offline ? 'network' : 'upstream')
      });
    }

    const courses = indexInfo.data.courses;
    const lower = text.toLowerCase();
    const exactCode = courses.filter((course) => course.code.toLowerCase() === lower);
    const exactName = courses.filter((course) => course.name === text);

    let matches;
    if (exactCode.length > 0) {
      matches = exactCode;
    } else if (exactName.length > 0) {
      matches = exactName;
    } else {
      matches = courses.filter(
        (course) =>
          course.name.toLowerCase().includes(lower) ||
          course.code.toLowerCase().includes(lower)
      );
    }

    const seen = new Set();
    matches = matches.filter((course) => {
      if (seen.has(course.code)) return false;
      seen.add(course.code);
      return true;
    });

    const coursesOut = matches.slice(0, MAX_COURSES_RETURNED).map(courseSummary);
    const courseMeta = {
      coursesTotal: matches.length,
      coursesWithResources: matches.filter((course) => course.hasResources === true).length,
      coursesReturned: coursesOut.length,
      coursesTruncated: matches.length > coursesOut.length
    };
    const cacheNote =
      indexInfo.cached && (indexInfo.error || now() - (indexInfo.fetchedAt ?? 0) >= INDEX_TTL)
        ? '（课程目录来自缓存）'
        : '';
    const courseNote =
      matches.length > coursesOut.length
        ? `共匹配到 ${matches.length} 门课程，仅返回前 ${MAX_COURSES_RETURNED} 门`
        : '';
    const courseSuffix = courseNote ? `；${courseNote}` : '';

    if (matches.length === 0) {
      const message = indexInfo.cached
        ? `当前缓存的课程目录中未收录与「${text}」匹配的课程${cacheNote}。`
        : `未收录与「${text}」匹配的课程。`;
      return makeResult('not-found', message, {
        courses: [],
        cached: indexInfo.cached,
        source: sourceMeta(indexInfo, null),
        ...courseMeta
      });
    }

    let selected = null;
    if (matches.length === 1) {
      selected = matches[0];
    } else if (exactCode.length === 1) {
      selected = exactCode[0];
    } else if (exactName.length === 1) {
      selected = exactName[0];
    } else {
      const withResources = matches.filter((course) => course.hasResources);
      if (withResources.length === 1) {
        selected = withResources[0];
      } else if (withResources.length === 0) {
        return makeResult('no-resources', `「${text}」匹配的课程均未收录可用资料${courseSuffix}。`, {
          courses: coursesOut,
          cached: indexInfo.cached,
          source: sourceMeta(indexInfo, null),
          ...courseMeta
        });
      } else {
        const shown = Math.min(8, coursesOut.length);
        return makeResult(
          'ambiguous',
          `「${text}」匹配到 ${matches.length} 门课程，请使用课号查询（仅显示前 ${shown} 个课号：${coursesOut
            .slice(0, shown)
            .map((course) => course.code)
            .join('、')}）${courseSuffix}。`,
          {
            courses: coursesOut,
            cached: indexInfo.cached,
            source: sourceMeta(indexInfo, null),
            ...courseMeta
          }
        );
      }
    }

    if (!selected.hasResources) {
      return makeResult(
        'no-resources',
        `「${selected.code} ${selected.name}」已收录，但目前没有可用资料${cacheNote}${courseSuffix}。`,
        {
          courses: coursesOut,
          cached: indexInfo.cached,
          source: sourceMeta(indexInfo, null),
          ...courseMeta
        }
      );
    }

    let courseInfo;
    try {
      courseInfo = await getCourse(selected.code, true);
    } catch (error) {
      const offline = isNetworkFailure(error) || error?.code === 'CLOSED';
      const label = `「${selected.code} ${selected.name}」`;
      const base = offline
        ? `当前离线，${label}的资料尚未缓存，联网后可查询`
        : `课程资料读取失败：${errorText(error)}`;
      const message = `${base}${courseSuffix}。`;
      return makeResult(offline ? 'offline' : 'error', message, {
        courses: coursesOut,
        cached: false,
        source: sourceMeta(indexInfo, null, error),
        fault: classifyError(error, offline ? 'network' : 'upstream'),
        ...courseMeta
      });
    }

    const selectedSummary = coursesOut.find((course) => course.code === selected.code);
    if (selectedSummary && courseInfo.data) {
      selectedSummary.kind = courseInfo.data.kind;
      selectedSummary.tags = [...courseInfo.data.tags];
      selectedSummary.verifiedAt = courseInfo.data.verifiedAt;
    }
    const built = buildResources(courseInfo.data);
    const resources = built.resources;
    const source = sourceMeta(indexInfo, courseInfo);
    const cached = courseInfo.cached;
    const dataNote = courseInfo.error
      ? '（缓存资料，可能不是最新）'
      : courseInfo.cached
        ? '（缓存）'
        : '';

    const notes = [];
    if (built.truncatedResources) {
      notes.push(`资料较多，仅显示前 ${MAX_RESOURCES_RETURNED} 条`);
    }
    if (built.truncatedLocations) {
      notes.push(`每个资源最多显示 ${MAX_LOCATIONS_PER_RESOURCE} 个来源链接`);
    }
    if (built.skippedUnsafe > 0 && resources.length > 0) {
      notes.push('部分资料链接未通过安全校验，未展示');
    }
    if (courseNote) notes.push(courseNote);
    const noteText = notes.length ? `；${notes.join('；')}` : '';

    if (resources.length === 0) {
      const hasRawResources = courseInfo.data.resources.length > 0;
      const message = hasRawResources
        ? `「${selected.code} ${selected.name}」的资料链接未通过安全校验，未展示${noteText}。`
        : `「${selected.code} ${selected.name}」已收录，但目前没有可用资料${dataNote}${courseSuffix}。`;
      return makeResult('no-resources', message, {
        courses: coursesOut,
        resources: [],
        cached,
        source,
        ...courseMeta,
        resourcesTruncated: built.truncatedResources,
        locationsTruncated: built.truncatedLocations
      });
    }

    const message = `已找到「${selected.code} ${selected.name}」的 ${resources.length} 条资料${dataNote}${cacheNote}${noteText}。`;
    return makeResult('ok', message, {
      courses: coursesOut,
      resources,
      cached,
      source,
      ...courseMeta,
      resourcesTruncated: built.truncatedResources,
      locationsTruncated: built.truncatedLocations
    });
  }

  function close() {
    closed = true;
    try {
      controller.abort();
    } catch {
      /* ignore */
    }
  }

  return { lookup, close };
}
