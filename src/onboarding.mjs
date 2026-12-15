import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { openLocalStore } from './local-store.mjs';
import { CampusInputError } from './faults.mjs';

const ended = { step: 0, started: true };
const validStep = step => Number.isInteger(step) && step >= 0 && step <= 4;
const priorFiles = ['school.json','school-cache.json','items.json','saved.json','feed.json','update-channel.json','updates/last-update.json','schedule.json','recommender.json','custom-feeds.json','demo-agenda.json'];

export function openOnboarding(dir) {
  const store = openLocalStore(dir);
  const saved = store.read('onboarding');
  let progress = ended;
  if (saved === undefined && !store.storageIssues.size) {
    const existing = priorFiles.some(file => {
      try { lstatSync(join(dir, file)); return true; }
      catch (error) { return error.code !== 'ENOENT'; }
    });
    const first = existing ? ended : { step: 1, started: false };
    try { store.write('onboarding', first); progress = first; } catch { /* explicit replay remains available */ }
  } else if (validStep(saved?.step) && (saved.started === true || (saved.started === false && saved.step === 1))) {
    progress = { step: saved.step, started: saved.started };
  }
  return {
    get(data) {
      if (!data || Array.isArray(data) || Object.keys(data).length) throw new CampusInputError('引导查询不接受参数');
      return progress;
    },
    set(data) {
      if (!data || Array.isArray(data) || Object.keys(data).length !== 1 || !validStep(data.step)) throw new CampusInputError('引导步骤无效');
      const next = { step: data.step, started: true };
      // Only an explicit action may repair a malformed record.
      openLocalStore(dir).write('onboarding', next);
      return progress = next;
    }
  };
}
