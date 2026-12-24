import { createHash } from 'node:crypto';
import { openLocalStore } from './local-store.mjs';
import { isReportableKind, isReportableTool, REPOSITORY, runGh } from './issue-report.mjs';
import { CampusInputError, LIBRARY_TIMEOUT_CODES, sanitizeFault } from './faults.mjs';

export const COMPATIBILITY_ISSUE = 9;
const repo = `github.com/${REPOSITORY}`;
const issue = `https://api.github.com/repos/${REPOSITORY}/issues/${COMPATIBILITY_ISSUE}`;
const commentPrefix = `https://${repo}/issues/${COMPATIBILITY_ISSUE}#issuecomment-`;
const keys = ['autoFaults', 'compatibility'];
const checks = ['browser','login','mfa','resume','vault','logout','timetable','grades','exams','assignments','youth','west','hs'];
const sources = ['chrome','msedge','chromium','firefox','firefox-snap','chromium-snap','managed'];
const codes = new Set([
  'browser_module_failed','browser_launch_failed','browser_page_unavailable','parse_error','storage_error',
  'request_timeout','network_error','upstream_error','host_error','incompatible','date_mapping',
  ...LIBRARY_TIMEOUT_CODES,
  'update_check_failed','update_download_failed','update_verify_failed','update_source_mismatch',
  'update_state_write_failed','update_release_timeout','update_release_failed','update_remove_failed',
  'update_install_failed','update_unrecovered','update_failed','rollback_failed'
]);
const outcomes = new Set(['pass','fail','untested','na']);
const hash = text => createHash('sha256').update(text).digest('hex');
const isId = id => Number.isSafeInteger(id) && id > 0;
const platform = ['win32','darwin','linux'].includes(process.platform) ? process.platform : 'other';
const arch = ['x64','arm64'].includes(process.arch) ? process.arch : 'other';
const stateKey = 'feedback-state', prefKey = 'feedback-preferences';
const errorText = '无法读取或保存反馈设置，已暂停自动反馈。';
const validPrefs = value => value && Object.keys(value).length === 2 && keys.every(k => typeof value[k] === 'boolean');
const dayOf = ms => Math.floor((ms + 8 * 3600000) / 86400000);
const safeResults = raw => Object.fromEntries(checks.map(k => [k, outcomes.has(raw?.[k]) ? raw[k] : 'untested']));

export function createAutomaticFeedback({ dir, run = runGh, now = Date.now, version, delayMs = 60000 }) {
  const store = openLocalStore(dir);
  let error = null, closed = false, timer, queue = Promise.resolve();
  let settings = store.read(prefKey);
  if (settings === undefined && !store.storageIssues.size) {
    settings = { autoFaults: true, compatibility: true };
    try { store.write(prefKey, settings); } catch { error = errorText; }
  }
  if (!validPrefs(settings) || store.storageIssues.size) {
    error = errorText;
    settings = { autoFaults: false, compatibility: false };
  }
  const validVersion = typeof version === 'string' && /^\d{1,8}\.\d{1,8}\.\d{1,8}(?:-beta\.\d{1,8})?$/.test(version);
  const environment = `${version} ${platform}/${arch} Node ${process.versions.node.split('.')[0]}`;
  const controllers = new Map(keys.map(key => [key, new AbortController()]));
  let browser = 'untested';
  const pending = new Map();
  const active = key => !closed && !error && validVersion && settings[key];
  function preferences(data = {}) {
    if (!data || typeof data !== 'object' || Array.isArray(data) || Object.keys(data).length) throw new CampusInputError('反馈设置不接受参数');
    return { ...settings, error };
  }
  function cancel(key) {
    controllers.get(key).abort();
    controllers.set(key, new AbortController());
    if (key === 'compatibility') { clearTimeout(timer); timer = null; pending.clear(); browser = 'untested'; }
  }
  function setPreference(data) {
    if (!data || typeof data !== 'object' || Array.isArray(data) || Object.keys(data).length !== 2 || !keys.includes(data.key) || typeof data.enabled !== 'boolean') throw new CampusInputError('请选择有效的反馈设置');
    const next = { ...settings, [data.key]: data.enabled };
    try {
      store.write(prefKey, next);
      settings = next;
      error = null;
      if (!data.enabled) cancel(data.key);
    } catch { error = errorText; keys.forEach(cancel); }
    return preferences();
  }
  // Re-read and reserve synchronously before each write, including across HMR instances.
  function state() {
    const value = store.read(stateKey);
    if (!store.storageIssues.size && value === undefined) return { faults: [], comments: {}, day: -1, count: 0 };
    if (store.storageIssues.size || !Array.isArray(value?.faults) || !value.comments || typeof value.comments !== 'object' || Array.isArray(value.comments)
      || !Number.isSafeInteger(value.day) || !Number.isSafeInteger(value.count) || value.count < 0) {
      error = errorText;
      throw new Error(errorText);
    }
    return value;
  }
  function persist(value) {
    try { store.write(stateKey, value); }
    catch { error = errorText; throw new Error(errorText); }
  }
  function enqueue(key, action) {
    if (!active(key)) return;
    const { signal } = controllers.get(key);
    const check = () => {
      if (signal.aborted || !active(key)) throw new Error('cancelled');
    };
    const gh = async (args, input) => {
      check();
      const result = await run('gh', args, { input, signal });
      check();
      if (result?.code !== 0) throw new Error('gh unavailable');
      return result.stdout.trim();
    };
    queue = queue.then(async () => {
      await gh(['auth','status','--hostname','github.com']);
      await action(gh, check);
    }).catch(() => {});
    return queue;
  }
  function observeFault(tool, raw) {
    const fault = sanitizeFault(raw);
    if (['browser_missing','browser_profile_locked','window_closed','mfa','cancelled','invalid_input','not_connected','update_fallback_manual'].includes(fault?.code)) return;
    if (!active('autoFaults') || !isReportableTool(tool) || !fault || !isReportableKind(fault.category)) return;
    const kind = fault.category;
    const code = codes.has(fault.code) ? fault.code : kind;
    const title = `[校园插件·自动报告] ${environment} ${browser} ${tool} ${kind}/${code}`;
    const engine = browser;
    const id = hash(title);
    return enqueue('autoFaults', async (gh, check) => {
      const eligible = value => !value.faults.includes(id) && (value.day !== dayOf(now()) || value.count < 3);
      if (!eligible(state())) return;
      const matches = JSON.parse(await gh(['issue','list','--repo',repo,'--state','all','--search',`"${title}" in:title`,'--json','title']));
      if (!Array.isArray(matches) || matches.some(item => typeof item?.title !== 'string' || item.title === title)) return;
      check();
      const value = state();
      if (!eligible(value)) return;
      const day = dayOf(now());
      persist({ ...value, day, count: value.day === day ? value.count + 1 : 1, faults: [...value.faults.slice(-2047), id] });
      await gh(['issue','create','--repo',repo,'--title',title,'--body-file','-'],
        `<!-- ustc-campus-report:auto-fault:v1 -->\n环境：${environment} ${engine}\n工具：${tool}\n类别：${kind}\n故障码：${code}`);
    });
  }
  async function identity(gh) {
    const id = Number(await gh(['api','user','--jq','.id']));
    if (!isId(id)) throw new Error('unknown identity');
    return id;
  }
  async function publish(gh, check, observations, engine) {
    const user = await identity(gh);
    const env = `${environment} ${engine}`;
    const key = hash(`${user}:${env}`);
    const previous = state().comments[key];
    if (previous && (!isId(previous.id) || previous.uncertain)) return;
    const results = { ...safeResults(previous?.results), ...observations };
    const digest = hash(JSON.stringify(results));
    if (previous?.digest === digest) {
      if (JSON.stringify(previous.results) !== JSON.stringify(results)) {
        const value = state();
        value.comments[key] = { ...previous, results };
        persist(value);
      }
      return;
    }
    const day = dayOf(now());
    const marker = '<!-- ustc-campus-report:compatibility:v1 -->';
    const body = `${marker}\n[校园插件·兼容性] ${env}\n\n${checks.map(k => `${k}: ${results[k]}`).join('\n')}`;
    const endpoint = previous && `repos/${REPOSITORY}/issues/comments/${previous.id}`;
    if (previous && previous.day !== day) {
      const comment = JSON.parse(await gh(['api', endpoint]));
      if (comment?.id !== previous.id || comment?.user?.id !== user || comment.issue_url !== issue || !comment.body?.startsWith(`${marker}\n`)) return;
    }
    check();
    const value = state();
    if (JSON.stringify(value.comments[key]) !== JSON.stringify(previous)) return;
    const entry = { id: previous?.id ?? null, results, digest, day, uncertain: true };
    if (previous?.day === day) {
      value.comments[key] = { ...previous, results };
      persist(value);
      return;
    }
    value.comments = Object.fromEntries([...Object.entries(value.comments).filter(([k]) => k !== key).slice(-63), [key,entry]]);
    persist(value);
    if (previous) {
      await gh(['api', endpoint,'--method','PATCH','--input','-'], JSON.stringify({body}));
    } else {
      const url = await gh(['issue','comment',String(COMPATIBILITY_ISSUE),'--repo',repo,'--body-file','-'], body);
      if (!url.startsWith(commentPrefix)) return;
      entry.id = Number(url.slice(commentPrefix.length));
      if (!isId(entry.id)) return;
    }
    check();
    const latest = state();
    if (latest.comments[key]?.digest !== digest || !latest.comments[key].uncertain) return;
    latest.comments[key] = { ...entry, uncertain: false };
    persist(latest);
  }
  function observeCheck(check, outcome, info) {
    if (!active('compatibility') || !checks.includes(check) || !outcomes.has(outcome) || outcome === 'untested') return;
    if (sources.includes(info?.source)) browser = `${info.source} ${isId(info.major) && info.major < 10000 ? info.major : 'untested'}`;
    if (!pending.has(browser)) pending.set(browser, {});
    pending.get(browser)[check] = outcome;
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      for (const [engine, observations] of pending) enqueue('compatibility', (gh, check) => publish(gh, check, observations, engine));
      pending.clear();
    }, delayMs);
    timer.unref?.();
  }
  function close() { closed = true; keys.forEach(cancel); return queue; }
  return { preferences, setPreference, observeFault, observeCheck, close };
}
