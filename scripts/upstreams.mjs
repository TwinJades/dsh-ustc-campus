import assert from 'node:assert/strict';
import { createFeed } from '../src/feed.mjs';
import { createMaterials } from '../src/materials.mjs';
const state = new Map();
const options = { read: key => state.get(key), write: (key, value) => state.set(key, value) };
const feed = createFeed(options), materials = createMaterials(options);
try {
  await feed.refresh({ force: true });
  const { items, sources } = feed.query();
  for (const source of sources) {
    assert.equal(source.error, null, source.label);
    assert(source.fetchedAt);
    console.log(`${source.label}: ${items.filter(item => item.source === source.id).length} items`);
  }
  const course = await materials.lookup('001046');
  assert.equal(course.status, 'ok', course.message);
  assert(course.resources.some(item => item.title && item.url), 'expected a downloadable course resource');
  console.log(`001046: ${course.resources.length} public locations`);
} finally { feed.close(); materials.close(); }
