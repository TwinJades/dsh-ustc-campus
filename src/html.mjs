import { createRequire } from 'node:module';

let cachedLoad = null;

function isCorruptCjsCssWhatCache(error) {
  return error instanceof TypeError && /Element|AttributeAction|SelectorType/.test(String(error.message));
}

function purgeCheerioCache(req) {
  const cache = req?.cache;
  if (!cache || typeof cache !== 'object') return;
  for (const key of Object.keys(cache)) {
    const normalized = key.replace(/\\/g, '/').toLowerCase();
    if (
      normalized.includes('/node_modules/cheerio/')
      || normalized.includes('/node_modules/css-select/')
      || normalized.includes('/node_modules/css-what/')
    ) {
      delete cache[key];
    }
  }
}

export function resetHtmlLoader() {
  cachedLoad = null;
}

/**
 * Lazy wrapper around `cheerio.load`. Keeping `cheerio` and `css-what` out of top-level static
 * imports avoids synchronous CJS circular-dependency crashes (`AttributeAction.Element`) during
 * DSH hot-reload module re-evaluation, and automatically purges/reloads corrupt CSS cache entries.
 */
export function load(...args) {
  if (!cachedLoad) {
    const req = createRequire(import.meta.url);
    try {
      cachedLoad = req('cheerio').load;
    } catch (error) {
      if (!isCorruptCjsCssWhatCache(error)) throw error;
      purgeCheerioCache(req);
      cachedLoad = req('cheerio').load;
    }
  }
  return cachedLoad(...args);
}
