// HTTPS form is accepted by DSH's Markdown renderer; the campus client
// handles this reserved origin in-app. It is never fetched or sent to a site.
const LOCAL_ORIGIN = 'https://ustc-campus.invalid';
const ID = /^[^\u0000-\u001f\u007f]{1,200}$/u;
const DATE = /^\d{4}-\d{2}-\d{2}$/u;
const PLAN_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;

export const BLACKBOARD_LOGIN_LINK = Object.freeze({ kind: 'local', label: '在校园页打开学号登录', url: `${LOCAL_ORIGIN}/school` });

export function libraryPlanLink(planId) {
  return typeof planId==='string' && PLAN_ID.test(planId)
    ? {kind:'local',label:'在校园页查看预约请求',url:`${LOCAL_ORIGIN}/library/${planId}`} : null;
}

export function bbMaterialsLink(id) {
  return typeof id==='string' && PLAN_ID.test(id)
    ? {kind:'local',label:'在校园页选择 BB 作业附件',url:`${LOCAL_ORIGIN}/bb/${id}`} : null;
}

export function localResultLink({ id, date, removed = false } = {}) {
  const u = new URL('/result', LOCAL_ORIGIN);
  if (typeof id === 'string' && ID.test(id)) u.searchParams.set('id', id);
  if (typeof date === 'string' && DATE.test(date)) u.searchParams.set('date', date);
  if (removed) u.searchParams.set('view', 'removed');
  return { kind: 'local', label: removed ? '查看本地已移除事项' : u.searchParams.has('id') ? '查看本地事项' : '打开本地日历', url: u.href };
}

const YOUTH_ID = /^[A-Za-z0-9_-]{1,128}$/;
const EXT_PLUGIN_ID = /^[a-z0-9][a-z0-9-]{1,47}$/;
export function youthActivityLink(id) {
  return typeof id === 'string' && YOUTH_ID.test(id)
    ? { kind: 'local', label: '在校园页查看该场活动', url: `${LOCAL_ORIGIN}/youth/${id}` } : null;
}

export function extensionResultLink(pluginId, subpath = '', label = '在校园页打开') {
  if (typeof pluginId !== 'string' || !EXT_PLUGIN_ID.test(pluginId)) return null;
  const cleanSub = typeof subpath === 'string' ? subpath.replace(/^\/+/, '').slice(0, 200) : '';
  const path = cleanSub ? `/ext/${pluginId}/${cleanSub}` : `/ext/${pluginId}`;
  return { kind: 'local', label: String(label || '在校园页打开').slice(0, 60), url: `${LOCAL_ORIGIN}${path}` };
}

export function parseLocalResultLink(url) {
  let u;
  try { u = new URL(url); } catch { return null; }
  if (u.origin !== LOCAL_ORIGIN || u.username || u.password || u.hash) return null;
  if (u.pathname === '/school') return u.search ? null : { schoolLogin: true };
  if (u.pathname.startsWith('/ext/')) {
    const rest = u.pathname.slice('/ext/'.length);
    const slash = rest.indexOf('/');
    const extPluginId = slash === -1 ? rest : rest.slice(0, slash);
    const extPath = slash === -1 ? '' : rest.slice(slash + 1);
    if (!EXT_PLUGIN_ID.test(extPluginId)) return null;
    const extQuery = Object.fromEntries(u.searchParams.entries());
    return { extPluginId, extPath, extQuery };
  }
  if (u.pathname.startsWith('/youth/')) {
    const youthId = u.pathname.slice('/youth/'.length);
    return !u.search && YOUTH_ID.test(youthId) ? { youthId } : null;
  }
  if(u.pathname.startsWith('/library/')) {
    const planId=u.pathname.slice('/library/'.length);
    return !u.search && PLAN_ID.test(planId) ? {planId} : null;
  }
  if(u.pathname.startsWith('/bb/')) {
    const bbId=u.pathname.slice('/bb/'.length);
    return !u.search && PLAN_ID.test(bbId) ? {bbId} : null;
  }
  if(u.pathname!=='/result') return null;
  const id = u.searchParams.get('id'), date = u.searchParams.get('date'), view = u.searchParams.get('view');
  if ((id !== null && !ID.test(id)) || (date !== null && !DATE.test(date)) || (view !== null && view !== 'removed')) return null;
  return { id, date, removed: view === 'removed' };
}

export function calendarReceiptLink(value, date) {
  if (!['created','exists','updated','removed','already_removed','hidden_imported','already_hidden','restored','already_restored','saved','already_saved'].includes(value?.status)) return null;
  const item = value.item ?? value.hidden ?? value.event;
  const removed = ['removed','already_removed','hidden_imported','already_hidden'].includes(value.status);
  // Unfavoriting an event does not create a tombstone; show the date, not a non-existent record.
  return localResultLink({ id: removed && value.event ? null : item?.id ?? value.id, date: item?.date ?? value.date ?? date, removed: removed && !value.event });
}

export const LIBRARY_RESULT_LINK = Object.freeze({ kind: 'official_portal', label: '打开西区图书馆预约系统', url: 'https://ic.lib.ustc.edu.cn/' });
export const HS_LIBRARY_RESULT_LINK = Object.freeze({ kind: 'official_portal', label: '打开高新园区图书馆预约系统', url: 'https://hs.lib.ustc.edu.cn/' });
export const YOUTH_PORTAL_LINK = Object.freeze({ kind: 'official_portal', label: '打开青春科大二课平台', url: 'https://young.ustc.edu.cn/login/sc-wisdom-group-learning/' });
export const YOUTH_SIGNUP_LINK = Object.freeze({ kind: 'official_portal', label: '打开青春科大「我要报名」', url: `${YOUTH_PORTAL_LINK.url}myproject/SignUp` });
export const YOUTH_ENROLLED_LINK = Object.freeze({ kind: 'official_record_page', label: '在青春科大「已参与项目」核对报名状态', url: 'https://young.ustc.edu.cn/login/sc-wisdom-group-learning/myproject/HaveSign' });

export function bbResultLink(value) {
  const fallback={kind:'official_portal',label:'打开 Blackboard 课程入口',url:'https://www.bb.ustc.edu.cn/'};
  const href=value?.assignment?.reviewUrl ?? value?.reviewUrl;
  if(typeof href!=='string' || !/^https:\/\/(?:www\.)?bb\.ustc\.edu\.cn\/webapps\/assignment\/uploadAssignment\?/.test(href)) return fallback;
  const url=new URL(href), params=url.searchParams;
  if(url.hash || [...params.keys()].some(k=>!['course_id','content_id','mode','group_id'].includes(k))
    || params.get('mode')!=='view' || (params.get('group_id')??'')!==''
    || !/^_?\d+(?:_\d+)?$/.test(params.get('course_id')??'') || !/^_?\d+(?:_\d+)?$/.test(params.get('content_id')??'')) return fallback;
  return {kind:'official_record_page',label:'在 Blackboard 查看该作业和提交记录',url:url.href};
}
