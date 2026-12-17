import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

import { load, resetHtmlLoader } from '../src/html.mjs';

test('html loader is lazy on module import and recovers from corrupt css-what CJS cache', () => {
  resetHtmlLoader();
  const req = createRequire(new URL('../src/html.mjs', import.meta.url));
  const cheerioPath = req.resolve('cheerio');
  const cssWhatPath = req.resolve('css-what');

  // Inject corrupt cache entries mimicking DSH HMR partial CJS cache invalidation
  req.cache[cssWhatPath] = {
    id: cssWhatPath,
    filename: cssWhatPath,
    loaded: true,
    exports: {}
  };
  req.cache[cheerioPath] = {
    id: cheerioPath,
    filename: cheerioPath,
    loaded: true,
    get exports() {
      throw new TypeError("Cannot read properties of undefined (reading 'Element')");
    }
  };

  try {
    const $ = load('<div class="ustc"><span>ok</span></div>');
    assert.equal($('div.ustc span').text(), 'ok');
    assert.equal(load('<b>hi</b>', {}, false).text(), 'hi');
  } finally {
    resetHtmlLoader();
  }
});
