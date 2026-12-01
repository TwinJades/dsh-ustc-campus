import { createElement, useEffect, useRef } from 'react';

export const inject = ['slots'];
const PANEL = 'ustc-campus';
const DAY = 86_400_000;
const tz = 'Asia/Shanghai';
const iso = ms => new Intl.DateTimeFormat('sv-SE', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(ms);
const hour = ms => new Intl.DateTimeFormat('zh-CN', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(ms);
const monday = () => { const day = Date.parse(`${iso(Date.now())}T00:00:00Z`); return day - (new Date(day).getUTCDay() + 6) % 7 * DAY; };
const dates = ms => new Date(ms).toISOString().slice(0, 10);
const labels = { course: '课程', exam: '考试', event: '收藏', news: '科大新闻网', lug: '科大 LUG' };
const css = `
.campus-workbench { overflow:auto; height:100%; color-scheme:light dark; color:inherit; font:inherit }
.campus-shell { max-width:1100px; margin:auto; padding:clamp(16px,4vw,46px); line-height:1.55 }
.campus-shell h1 { font-size:clamp(26px,4vw,42px); margin:0 }
.campus-shell h2 { margin:0 0 .6rem; font-size:1.28rem }
.campus-shell h3 { margin:0; font-size:1rem }
.campus-shell p { margin:.45rem 0 }
.campus-kicker { font-size:.8rem; font-weight:700; letter-spacing:.12em; opacity:.75 }
.campus-card { border:1px solid color-mix(in srgb,currentColor 22%,transparent); border-radius:14px; padding:1.1rem; margin:1.2rem 0 }
.campus-controls { display:flex; gap:.55rem; flex-wrap:wrap; align-items:end; margin:.65rem 0 }
.campus-controls label { display:grid; gap:.2rem; font-size:.85rem; min-width:0 }
.campus-shell button,.campus-shell input,.campus-shell select { font:inherit; color:inherit; background:transparent; border:1px solid color-mix(in srgb,currentColor 35%,transparent); border-radius:7px; padding:.3rem .55rem; max-width:100% }
.campus-shell select option { color:CanvasText; background:Canvas }
.campus-shell button { cursor:pointer }
.campus-shell button:disabled { opacity:.65; cursor:wait }
.campus-shell .campus-primary { background:#2357ad; border-color:#2357ad; color:#fff; font-weight:650 }
.campus-shell .campus-school-status { border-inline-start:3px solid currentColor; background:color-mix(in srgb,currentColor 5%,transparent); padding:.55rem .7rem }
.campus-school-status[data-state="connected"] { border-color:#258058 }
.campus-school-status[data-state="unavailable"],.campus-school-status[data-state="expired"] { border-color:#b96223 }
.campus-shell .campus-inline { display:flex; flex-direction:row-reverse; align-items:center; gap:.35rem; align-self:center }
.campus-shell :focus-visible { outline:2px solid Highlight; outline-offset:2px }
.campus-shell a { color:LinkText; text-decoration:underline }
.campus-muted { opacity:.77; font-size:.88rem }
.campus-days { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(15rem,100%),1fr)); gap:.7rem }
.campus-day { border:1px solid color-mix(in srgb,currentColor 17%,transparent); border-radius:9px; padding:.65rem; min-width:0; overflow-wrap:anywhere }
.campus-list { list-style:none; padding:0; margin:.4rem 0 }
.campus-list li { padding:.45rem 0; overflow-wrap:anywhere }
.campus-list li+li { border-top:1px solid color-mix(in srgb,currentColor 15%,transparent) }
.campus-list button { margin:.25rem 0 }
.campus-shell details { margin:.85rem 0 }
.campus-shell summary { cursor:pointer }
`;

function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (className) node.className = className;
  return node;
}
function button(text, action) { const b = el('button', text); b.type = 'button'; b.onclick = action; return b; }
function label(text, node) { const l = el('label', text); l.append(node); return l; }
function select(entries) { const s = el('select'); for (const [id, text] of entries) s.add(new Option(text, id)); return s; }
function live() { const node = el('p', '', 'campus-muted'); node.setAttribute('role', 'status'); return node; }
function row(...nodes) { const box = el('div', null, 'campus-controls'); box.append(...nodes); return box; }
function link(text, value) {
  const node = el('span', text);
  try {
    const url = new URL(value);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return node;
    const a = el('a', text); a.href = url.href; a.target = '_blank'; a.rel = 'noopener noreferrer'; return a;
  } catch { return node; }
}

function mount(root) {
  const lifetime = new AbortController();
  const call = async (op, data = {}) => {
    const response = await fetch('/api/ustc-campus', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ op, data }), signal: lifetime.signal });
    const result = await response.json().catch(() => { throw new Error(`校园服务未返回有效结果（HTTP ${response.status}）`); });
    if (!response.ok) throw new Error(result.error ?? `HTTP ${response.status}`);
    return result.value;
  };
  const fail = (where, error) => { if (!lifetime.signal.aborted) where.textContent = error.message; };
  const task = async (status, work) => { try { await work(); } catch (error) { fail(status, error); } };
  const shell = el('main', null, 'campus-shell');
  const style = el('style', css);
  root.append(style, shell);
  shell.append(el('p', '校园 · 本地工作台', 'campus-kicker'), el('h1', '科大校园工作台'),
    el('p', '独立非官方插件 · 北京时间（Asia/Shanghai）', 'campus-muted'));
  function section(title) { const panel = el('section', null, 'campus-card'); panel.append(el('h2', title)); shell.append(panel); return panel; }

  const school = section('学校教务');
  const schoolStatus = live();
  schoolStatus.className = 'campus-school-status';
  let schoolTimer;
  const schoolButtons = row();
  school.append(el('p', '在独立浏览器窗口完成统一身份认证。这里只读核对本人课表，不代填密码或验证码。', 'campus-muted'), schoolButtons, schoolStatus);
  const showSchool = result => {
    schoolStatus.dataset.state = result.state;
    const stateLabel = { connected:'已登录', pending:'等候本人登录', expired:'登录已失效', signed_out:'未登录', unavailable:'暂无法核对', unknown:'尚未核对' }[result.state];
    schoolStatus.textContent = [stateLabel, result.message, result.state === 'connected' && Number.isInteger(result.count) ? `当前学期 ${result.count} 个已选教学班` : null].filter(Boolean).join(' · ');
  };
  const loginSchool = button('前往学校登录', () => task(schoolStatus, async () => {
    loginSchool.disabled = true;
    schoolStatus.textContent = '正在打开学校登录窗口…';
    try {
      const state = await call('school-login');
      showSchool(state);
      clearInterval(schoolTimer);
      if (state.state === 'pending') schoolTimer = setInterval(() => void task(schoolStatus, async () => {
        const status = await call('school-status');
        showSchool(status);
        if (status.state !== 'pending') clearInterval(schoolTimer);
      }), 3000);
    } finally { loginSchool.disabled = false; }
  }));
  loginSchool.className = 'campus-primary';
  schoolButtons.append(loginSchool, button('重新核对状态', () => task(schoolStatus, async () => {
    schoolStatus.textContent = '正在核对教务课表…';
    showSchool(await call('school-summary'));
  })), link('官方课表查询页 ↗', 'https://jw.ustc.edu.cn/for-std/course-table'));
  school.append(el('p', '查询页可能要求在你的常用浏览器另行登录；聊天仅读取连接状态与教学班数量，不读取课表明细。', 'campus-muted'));
  void task(schoolStatus, async () => showSchool(await call('school-status')));

  const agenda = section('每周安排');
  const agendaStatus = live(), importStatus = live(), days = el('div', null, 'campus-days'), importedSources = el('ul', null, 'campus-list');
  const showDemo = el('input'); showDemo.type = 'checkbox';
  let week = monday(), agendaSeq = 0, feedSeq = 0;
  async function loadAgenda() {
    const id = ++agendaSeq, start = week;
    const data = await call('agenda', { from: dates(start), through: dates(start + 6 * DAY), includeDemo: showDemo.checked });
    if (id !== agendaSeq) return;
    currentWeek.disabled = start === monday();
    const has = type => data.imported.some(x => !x.demo && x.kind === type);
    const missing = [...(!has('course') ? ['尚未导入课表'] : []), ...(!has('exam') ? ['尚未导入考试'] : [])];
    agendaStatus.textContent = [`${data.from} 至 ${data.through} · ${data.entries.length} 项`, ...missing,
      ...(data.truncated ? ['安排未完整展开，请勿视为完整课表'] : []), ...(data.warnings ?? [])].join(' · ');
    importedSources.replaceChildren(...data.imported.map(item => {
      const li = el('li', `${labels[item.kind]} · ${item.label}${item.truncated ? '（未完整展开）' : ''} `);
      const remove = button('移除此来源', () => { remove.replaceWith(button('确认移除此来源', () => task(importStatus, async () => {
        const result = await call('forget', { id: item.id });
        importStatus.textContent = `已移除：${result.label}`; await loadAgenda();
      }))); });
      li.append(remove); return li;
    }));
    if (!data.entries.length) {
      days.replaceChildren(el('p', data.truncated ? '未能完整展开这一周。' : '这一周没有已记录的安排。', 'campus-muted'));
      return;
    }
    const columns = Array.from({ length: 7 }, (_, i) => {
      const date = dates(start + i * DAY), box = el('article', null, 'campus-day'), list = el('ul', null, 'campus-list');
      box.append(el('h3', `周${'一二三四五六日'[i]} ${date.slice(5)}`), list);
      for (const item of data.entries) {
        const first = item.start == null ? item.date : iso(item.start);
        const last = item.end > item.start ? iso(item.end - 1) : first;
        if (date < first || date > last) continue;
        const li = el('li');
        const time = item.allDay ? '全天' : item.start == null ? item.time || '未公布时间' :
          `${date === first ? hour(item.start) : '00:00'}${item.end > item.start ? '–' + (date === iso(item.end) ? hour(item.end) : '24:00') : ''}`;
        li.append(el('strong', item.title), el('p', `${labels[item.kind]} · ${time}${item.location ? ' · ' + item.location : ''}`, 'campus-muted'), el('p', item.source, 'campus-muted'));
        if (item.kind === 'event') li.append(button('取消收藏', () => task(agendaStatus, async () => {
          await call('save', { id: item.id, action: 'remove' }); await Promise.all([loadAgenda(), loadFeed()]);
        })));
        list.append(li);
      }
      if (!list.childElementCount) box.append(el('p', '暂无已记录安排', 'campus-muted'));
      return box;
    });
    days.replaceChildren(...columns);
  }
  const refreshAgenda = () => task(agendaStatus, loadAgenda);
  const currentWeek = button('回到本周', () => { week = monday(); refreshAgenda(); });
  const demoLabel = label('显示示例', showDemo); demoLabel.className = 'campus-inline';
  agenda.append(row(button('上周', () => { week -= 7 * DAY; refreshAgenda(); }),
    currentWeek, button('下周', () => { week += 7 * DAY; refreshAgenda(); }),
    button('刷新安排', refreshAgenda), demoLabel), agendaStatus, days);
  showDemo.onchange = refreshAgenda;
  const importer = el('details'); importer.append(el('summary', '导入 ICS 或查看示例'));
  const kind = select([['course', '课程'], ['exam', '考试']]);
  const sourceName = el('input'); sourceName.type = 'text'; sourceName.maxLength = 160; sourceName.placeholder = '例如：2026 秋课表';
  const file = el('input'); file.type = 'file'; file.accept = '.ics,text/calendar';
  const form = el('form');
  const submit = el('button', '导入'); submit.type = 'submit';
  form.append(row(label('类型', kind), label('来源名称（相同名称覆盖此来源）', sourceName), label('ICS 文件', file), submit));
  form.onsubmit = event => { event.preventDefault(); void task(importStatus, async () => {
    const selected = file.files?.[0]; if (!selected) throw new Error('先选择 ICS 文件');
    if (selected.size > 1024 * 1024) throw new Error('ICS 文件最大 1 MiB');
    submit.disabled = true;
    try {
      const result = await call('import', { kind: kind.value, source: sourceName.value.trim() || selected.name, text: await selected.text() });
      importStatus.textContent = [`已导入：${result.label}（${result.seriesCount} 组）`, ...result.warnings].join('；');
      await loadAgenda();
    } finally { submit.disabled = false; }
  }); };
  importer.append(form, button('导入示例课表（测试数据）', () => task(importStatus, async () => {
    await call('import', { kind: 'course', demo: true }); showDemo.checked = true; week = Date.parse('2026-11-30');
    importStatus.textContent = '已导入示例，不是本人已选课'; await loadAgenda();
  })), importStatus, importedSources);
  agenda.append(importer);

  const feed = section('资讯与活动');
  const source = select([['', '所有来源'], ['news', '科大新闻网'], ['lug', '科大 LUG']]);
  const sort = select([['time', '时间'], ['recommended', '推荐']]);
  const filter = el('input'); filter.type = 'search'; filter.maxLength = 160;
  const interest = el('input'); interest.type = 'text'; interest.maxLength = 256; interest.placeholder = '如 Linux、科研';
  const feedStatus = live(), feedList = el('ul', null, 'campus-list'), feedNodes = new Map();
  const feedArgs = () => ({ source: source.value || undefined, keyword: filter.value, sort: sort.value,
    interests: interest.value.split(/[,，、]+/).map(x => x.trim()).filter(Boolean) });
  async function loadFeed() {
    const id = ++feedSeq;
    const data = await call('feed', feedArgs());
    if (id !== feedSeq) return;
    feedStatus.textContent = `${sort.value === 'recommended' ? '推荐排序' : '时间排序'} · ${data.items.length} 条 · ` + data.sources.map(s => `${s.label}：${s.fetchedAt != null ? `${iso(s.fetchedAt)} ${hour(s.fetchedAt)} 更新` : '无缓存'}${s.error ? `（${s.error}）` : ''}`).join('；');
    const active = new Set(data.items.map(item => item.id));
    for (const [key, node] of feedNodes) if (!active.has(key)) { node.remove(); feedNodes.delete(key); }
    for (const item of data.items) {
      let li = feedNodes.get(item.id);
      if (!li) {
        li = el('li'); li.append(el('strong'), el('p', null, 'campus-muted'));
        if (item.source === 'lug' && item.date) li.append(button('收藏到本地日程', () => task(feedStatus, async () => {
          const action = li.lastElementChild.dataset.action;
          await call('save', { id: item.id, action }); await Promise.all([loadFeed(), loadAgenda()]);
        })));
        feedNodes.set(item.id, li);
      }
      const title = li.firstElementChild;
      if (title.textContent !== item.title || title.dataset.url !== (item.url ?? '')) {
        title.replaceChildren(link(item.title, item.url)); title.dataset.url = item.url ?? '';
      }
      li.children[1].textContent = [labels[item.source], item.source === 'news' ? `发布 ${item.date}` : item.date, item.time,
        item.location, item.past && item.source === 'lug' ? '已结束' : null, item.reason].filter(Boolean).join(' · ');
      if (li.children.length === 3) {
        li.lastElementChild.dataset.action = item.saved ? 'remove' : 'save';
        li.lastElementChild.textContent = item.saved ? '取消收藏' : '收藏到本地日程';
      }
      if (li.parentNode === feedList && feedList.moveBefore) feedList.moveBefore(li, null);
      else feedList.append(li);
    }
  }
  const doFilter = () => task(feedStatus, loadFeed);
  const sync = force => task(feedStatus, async () => {
    refresh.disabled = true;
    try { await call('refresh', { force }); await loadFeed(); }
    finally { refresh.disabled = false; }
  });
  const refresh = button('刷新资讯', () => sync(true));
  for (const field of [source, sort, filter, interest]) field.onchange = doFilter;
  feed.append(row(label('来源', source), label('排序', sort), label('关键词', filter), label('兴趣', interest), button('应用筛选', doFilter), refresh), feedStatus, feedList);

  const materials = section('也西书架');
  const bookForm = el('form'), query = el('input'), search = el('button', '查资料'), bookStatus = live(), books = el('ul', null, 'campus-list');
  query.type = 'search'; query.required = true; query.maxLength = 160; query.placeholder = '如 数值分析 / 001046'; search.type = 'submit';
  bookForm.append(row(label('课号或课程名', query), search)); materials.append(bookForm, bookStatus, books);
  async function lookup() {
    search.disabled = true; bookStatus.textContent = '正在查索引…'; books.replaceChildren();
    try {
      const result = await call('materials', { query: query.value.trim() });
      bookStatus.textContent = `${result.message ?? ''}${result.cached ? '（缓存）' : ''}`;
      for (const item of result.resources ?? []) {
        const li = el('li'); li.append(link(item.title, item.url ?? item.downloadUrl ?? item.pageUrl),
          el('p', [item.type, item.attribution ?? item.source, item.access].filter(Boolean).join(' · '), 'campus-muted')); books.append(li);
      }
      if (!result.resources?.length) for (const course of result.courses ?? []) {
        const li = el('li', `${course.code} · ${course.name}`);
        if (result.courses.length > 1) li.append(' ', button('查这门课', () => { query.value = course.code; void task(bookStatus, lookup); }));
        books.append(li);
      }
    } finally { search.disabled = false; }
  }
  bookForm.onsubmit = event => { event.preventDefault(); void task(bookStatus, lookup); };
  void refreshAgenda(); void doFilter().then(() => sync(false));
  return () => { clearInterval(schoolTimer); lifetime.abort(); root.replaceChildren(); };
}

function CampusPage() {
  const root = useRef(null);
  useEffect(() => mount(root.current), []);
  return createElement('div', { className: 'campus-workbench', ref: root });
}
function CampusIcon({ size }) {
  return createElement('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, 'aria-hidden': true },
    createElement('path', { d: 'M3 9l9-5 9 5-9 5-9-5zm3 2v6c3 3 9 3 12 0v-6m3-2v8' }));
}
export function apply(ctx) {
  ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL }, CampusPage));
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name: 'sidebar.panellist', id: PANEL,
    order: 25, label: () => '校园' }, CampusIcon));
}
