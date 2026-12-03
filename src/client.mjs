import { createElement, useEffect, useRef } from 'react';
import { material } from './material.mjs';
import { layoutWeek } from './week-layout.mjs';
import { parseLocalResultLink } from './result-links.mjs';

export const inject = ['slots', 'layout'];
const PANEL = 'ustc-campus';
const DAY = 86_400_000;
const tz = 'Asia/Shanghai';
const iso = ms => new Intl.DateTimeFormat('sv-SE', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(ms);
const hour = ms => new Intl.DateTimeFormat('zh-CN', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(ms);
const monday = () => { const day = Date.parse(`${iso(Date.now())}T00:00:00Z`); return day - (new Date(day).getUTCDay() + 6) % 7 * DAY; };
const dates = ms => new Date(ms).toISOString().slice(0, 10);
const labels = { course:'课程', exam:'考试', event:'活动', task:'待办', note:'便笺' };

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
  root.append(el('style', material), shell);
  const bar = el('header', null, 'campus-bar'), nav = el('nav'); nav.setAttribute('aria-label','校园页面');
  const calendarPage = el('div'), newsPage = el('div');
  const avatar = button(null, () => { school.showModal(); void refreshCredentials(); }); avatar.className = 'campus-avatar'; avatar.setAttribute('aria-label','学校账号'); avatar.title = '学校账号';
  const avatarIcon = document.createElementNS('http://www.w3.org/2000/svg','svg'); avatarIcon.setAttribute('viewBox','0 0 24 24'); avatarIcon.setAttribute('aria-hidden','true');
  const avatarPath = document.createElementNS(avatarIcon.namespaceURI,'path'); avatarPath.setAttribute('d','M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8Zm0 2c-4 0-7 2-7 5v1h14v-1c0-3-3-5-7-5Z'); avatarIcon.append(avatarPath); avatar.append(avatarIcon);
  const calendarNav = button('时间安排', () => { const wasHidden=calendarPage.hidden; showPage(false); if(wasHidden) refreshVisibleAgenda(); }), newsNav = button('资讯', () => showPage(true));
  function showPage(news) {
    calendarPage.hidden = news; newsPage.hidden = !news;
    (news ? newsNav : calendarNav).setAttribute('aria-current','page');
    (news ? calendarNav : newsNav).removeAttribute('aria-current'); root.scrollTop = 0;
  }
  nav.append(calendarNav,newsNav); bar.append(nav,avatar); shell.append(bar,calendarPage,newsPage);
  calendarPage.append(el('h1','时间安排'),el('p','校园工作台 · 北京时间','campus-muted'));
  newsPage.append(el('h1','校园资讯'),el('p','公开来源 · 原文可复查','campus-muted'));
  showPage(false);
  function section(page,title) { const panel = el('section', null, 'campus-card'); panel.append(el('h2', title)); page.append(panel); return panel; }

  const school = el('dialog'); school.setAttribute('aria-label','学校账号'); shell.append(school);
  school.append(el('h2','学校账号'));
  const schoolStatus = live();
  schoolStatus.className = 'campus-school-status';
  let schoolTimer;
  const schoolButtons = row();
  school.append(el('p','学校浏览器平时最小化。遇到验证时可从任务栏打开。密码只存本机 Windows 凭据管理器。','campus-muted'),schoolStatus);
  const showSchool = result => {
    schoolStatus.dataset.state = result.state;
    avatar.dataset.state = result.state;
    avatar.title = result.reason==='mfa' ? '学校账号：需要本人验证' : '学校账号';
    showVerification.hidden = result.state!=='pending' || result.reason!=='mfa';
    let stateLabel = { connected:'已登录', pending:'等候本人登录', expired:'登录已失效', signed_out:'未登录', unavailable:'暂无法核对', unknown:'尚未核对' }[result.state];
    if (result.state === 'pending' && result.reason === 'auto') stateLabel = '正在后台登录';
    else if (result.reason === 'mfa') stateLabel = '需要本人验证';
    schoolStatus.textContent = [stateLabel, result.message, result.state === 'connected' && Number.isInteger(result.count) ? `当前学期 ${result.count} 个已选教学班` : null].filter(Boolean).join(' · ');
  };
  const signIn = manual => task(schoolStatus, async () => {
    loginSchool.disabled = true;
    showVerification.disabled = true;
    schoolStatus.textContent = '正在连接学校…';
    try {
      const state = await call('school-login',{manual});
      showSchool(state);
      watchSchool(state.state);
      if(state.state==='connected') await loadAgenda(true);
    } finally { loginSchool.disabled = false; showVerification.disabled = false; }
  });
  function watchSchool(state) {
    if(state!=='pending' || schoolTimer) return;
    schoolTimer=setInterval(()=>void task(schoolStatus,async()=>{
      const status=await call('school-status');
      const needsVerification=status.state==='pending' && status.reason==='mfa';
      if (needsVerification && showVerification.hidden) agendaStatus.append(' · 学校需要本人验证，请从任务栏打开学校浏览器');
      showSchool(status);
      if(status.state==='pending') return;
      clearInterval(schoolTimer); schoolTimer=undefined;
      if(status.state==='connected') await loadAgenda(true);
    }),2000);
  }
  const showVerification = button('打开学校验证',()=>signIn(true));
  showVerification.hidden = true;
  school.append(showVerification);
  const loginSchool = button('在学校网页手动登录',()=>signIn(true));
  loginSchool.hidden=true;
  schoolButtons.append(loginSchool, button('重新核对状态', () => task(schoolStatus, async () => {
    schoolStatus.textContent = '正在核对教务课表…';
    showSchool(await call('school-summary'));
    await loadAgenda(true);
  })), link('官方课表查询页 ↗', 'https://jw.ustc.edu.cn/for-std/course-table'));
  const credentialPanel=el('div');
  const credentialForm=el('form',null,'campus-fields');
  const username=el('input'),password=el('input');
  username.name='username'; username.autocomplete='username'; username.required=true; username.spellcheck=false;
  username.setAttribute('autocapitalize','none'); username.setAttribute('autocorrect','off'); username.maxLength=160;
  password.name='password'; password.type='password'; password.autocomplete='current-password'; password.required=true; password.maxLength=512;
  const credentialState=live(), saveCredential=el('button','保存并自动登录','campus-primary'); saveCredential.type='submit';
  const reauth=button('后台重新登录',()=>signIn(false));
  const forget=button('删除已保存的凭据',()=>task(credentialState,async()=>paintCredentials(await call('school-credentials-forget'))));
  function paintCredentials(status) {
    credentialState.textContent=status.requiresLogout?'更换账号前，请先退出当前学校账号。':!status.available?'现在无法访问 Windows 凭据管理器。':status.enabled?'已保存到 Windows 凭据管理器，自动登录已启用。':status.saved?'已保存，自动登录已暂停。':'尚未保存凭据。';
    credentialForm.hidden=!status.available||status.requiresLogout; forget.hidden=!status.saved; reauth.hidden=!status.enabled;
    loginSchool.hidden=false;
  }
  credentialForm.append(label('学校账号',username),label('密码',password),saveCredential);
  credentialForm.onsubmit=event=>{event.preventDefault();void task(credentialState,async()=>{
    const data={username:username.value,password:password.value};credentialForm.reset();saveCredential.disabled=true;
    try{const result=await call('school-credentials-save',data);paintCredentials(result);if(result.enabled) await signIn(false);else if(result.available&&!result.requiresLogout) credentialState.textContent='没有保存凭据，请检查账号和密码后再试。';}finally{saveCredential.disabled=false;}
  });};
  const refreshCredentials=()=>task(credentialState,async()=>paintCredentials(await call('school-credential-status')));
  school.addEventListener('close',()=>credentialForm.reset());
  credentialPanel.append(credentialForm,credentialState,row(reauth,forget));school.append(credentialPanel);
  const advanced=el('details'); advanced.append(el('summary','其他登录与账号操作'),schoolButtons);school.append(advanced);
  school.append(button('退出此插件的学校账号',()=>task(schoolStatus,async()=>{
    const result=await call('school-logout');showSchool(result); clearInterval(schoolTimer);schoolTimer=undefined;
    schoolStatus.append(result.credentialsRemoved && result.cookiesCleared
      ? ' · 已清除本机保存的账号凭据和学校登录 Cookie。'
      : ' · 登录已停用，但凭据或 Cookie 未完全清理，请先重试退出再卸载。');
    await refreshCredentials(); await loadAgenda();
  })));
  school.append(row(button('关闭',()=>school.close())));
  void task(schoolStatus,async()=>{const state=await call('school-status');showSchool(state);watchSchool(state.state);});

  const agenda = section(calendarPage,'每周日历');
  const agendaStatus = live(), importStatus = live(), days = el('div', null, 'campus-days'), importedSources = el('ul', null, 'campus-list');
  const taskList=el('ul',null,'campus-list'),noteList=el('ul',null,'campus-list campus-notes'),trash=el('ul',null,'campus-list');
  const editor = el('dialog'); editor.setAttribute('aria-label','日程事项'); shell.append(editor);
  function editItem(item, suggestedDate, suggestedTime, suggestedKind = 'event') {
    const heading = el('h2',item?'编辑事项':'新建事项'), form = el('form',null,'campus-fields');
    const kind = select([['event','活动'],['task','待办'],['note','便笺']]); kind.value = item?.kind ?? suggestedKind;
    const input = (type,value) => { const x = el('input'); x.type = type; x.value = value ?? ''; return x; };
    const title = input('text',item?.title); title.required = true; title.autofocus = true;
    const day = input('date',item?.date ?? suggestedDate), start = input('time',item?.startTime ?? (item?.start != null && !item.allDay ? hour(item.start) : suggestedTime));
    const end = input('time',item?.endTime ?? (item?.end > item?.start && !item.allDay ? hour(item.end) : ''));
    const place = input('text',item?.location), note = el('textarea'); note.value = item?.notes ?? '';
    const done = input('checkbox'); done.checked = item?.done ?? false;
    const status = live(), submit = el('button','保存','campus-primary'); submit.type='submit';
    const actions = el('div',null,'campus-actions');
    actions.append(button('取消',()=>editor.close()),submit);
    form.append(label('类型',kind),label('标题',title),label('日期（便笺和待办可留空）',day),row(label('开始',start),label('结束',end)),label('地点',place),label('备注',note),label('已完成',done),status,actions);
    form.onsubmit = event => { event.preventDefault(); void task(status,async()=>{
      submit.disabled=true;
      try { await call('item-mutate',{action:item?'update':'create',id:item?.id,kind:kind.value,title:title.value,date:day.value,startTime:start.value,endTime:end.value,location:place.value,notes:note.value,done:done.checked}); editor.close(); await loadAgenda(); }
      finally { submit.disabled=false; }
    }); };
    editor.replaceChildren(heading,form); editor.showModal();
  }
  function removeItem(item, date) {
    const status = live(), cancel = button('取消',()=>editor.close()); cancel.autofocus = true;
    editor.replaceChildren(el('h2',item.personal?'移除事项':'从本地日历移除'),el('p',`${item.title}。不修改学校或原始导入文件。`),status,row(cancel,button('确认移除',()=>task(status,async()=>{
      if (item.saved) await call('save',{id:item.id,action:'remove'});
      else await call('item-mutate',{action:'remove',id:item.id,date});
      editor.close(); await loadAgenda();
    })))); editor.showModal();
  }
  function showItem(item, date) {
    const title = el('h2',item.title), info = el('div');
    const when = item.allDay ? '全天' : item.start == null ? item.time ?? (item.startTime && [item.startTime,item.endTime].filter(Boolean).join('–')) : `${hour(item.start)}${item.end > item.start ? '–'+hour(item.end) : ''}`;
    for(const value of [date,when,item.location,item.source,item.notes]) if(value) info.append(el('p',value));
    if(item.url) info.append(link('查看来源 ↗',item.url));
    const close = button('关闭',()=>editor.close()); close.autofocus = true;
    const actions = [close];
    if(item.personal) actions.push(button('编辑',()=>{editor.close();editItem(item);}));
    actions.push(button(item.school?'隐藏这一次':'移除',()=>{editor.close();removeItem(item,date);}));
    editor.replaceChildren(title,info,row(...actions)); if (!editor.open) editor.showModal();
  }
  function renderWeek(start, entries) {
    const {start:first,end:last,days:columns} = layoutWeek(start,entries);
    const header=el('div',null,'campus-week-row'), allDay=el('div',null,'campus-week-row'), timeline=el('div',null,'campus-week-row');
    const datesHeader=el('div',null,'campus-week-header'); datesHeader.append(header,allDay);
    const ruler=el('div',null,'campus-ruler');
    header.append(el('span','GMT+8','campus-week-label')); allDay.append(el('span','全天','campus-week-label')); timeline.append(ruler);
    const today=iso(Date.now());
    for(let minute=first;minute<last;minute+=60) {
      const tick=el('span',`${String(minute/60).padStart(2,'0')}:00`); tick.style.top=`${minute-first}px`; ruler.append(tick);
    }
    ruler.style.height=`${last-first}px`;
    for(const [index,day] of columns.entries()) {
      const heading=el('div',null,'campus-week-day'); heading.dataset.today=String(day.date===today);
      heading.append(el('span',`周${'一二三四五六日'[index]}`),el('strong',day.date.slice(-2).replace(/^0/,''))); header.append(heading);
      const tray=el('div',null,'campus-all-day'), track=el('div',null,'campus-track'); allDay.append(tray);timeline.append(track);
      function eventButton(item,timed) {
        const date=item.start==null ? item.date : iso(item.start);
        const chip=button(null,()=>showItem(item,date)); chip.className='campus-event'; chip.dataset.kind=item.kind;
        const time=timed ? hour(item.start) : '';
        chip.title=[item.title,time,item.location].filter(Boolean).join(' · ');
        chip.append(el('strong',item.title)); if(time) chip.append(el('span',time));
        if(item.done) chip.dataset.done='true';
        return chip;
      }
      for(const item of day.untimed) tray.append(eventButton(item,false));
      for(const block of day.timed) {
        const chip=eventButton(block.item,true);
        chip.style.top=`${block.from-first}px`; chip.style.height=`${block.visualEnd-block.from}px`;
        chip.style.insetInlineStart=`${block.lane/block.lanes*100}%`; chip.style.width=`calc(${100/block.lanes}% - 3px)`; track.append(chip);
      }
      track.onclick=event=>{
        if(event.target!==track) return;
        const minute=Math.floor((first+event.offsetY)/15)*15;
        editItem(null,day.date,`${String(Math.floor(minute/60)).padStart(2,'0')}:${String(minute%60).padStart(2,'0')}`);
      };
    }
    days.replaceChildren(datesHeader,timeline);
  }
  const showDemo = el('input'); showDemo.type = 'checkbox';
  let week = monday(), agendaSeq = 0, feedSeq = 0, agendaFlight;
  function loadAgenda(refresh = false) {
    const start = week, demo = showDemo.checked, key = `${start}/${demo}`;
    if (agendaFlight?.key === key && (!refresh || agendaFlight.refresh)) return agendaFlight.request;
    const id = ++agendaSeq;
    const request = call('agenda', { from:dates(start), through:dates(start+6*DAY), includeDemo:demo, refresh }).then(data=>{
      if(id===agendaSeq) renderAgenda(start,data);
    }).finally(()=>{if(agendaFlight?.request===request) agendaFlight=undefined;});
    agendaFlight={key,refresh,request};
    return request;
  }
  function renderAgenda(start,data) {
    const openTasks=[], openNotes=[];
    for(const item of data.unscheduled ?? []) {
      const li=el('li',null,item.kind==='task'?'campus-task':'campus-note');
      if(item.kind==='task') {
        const check=el('input');check.type='checkbox';check.checked=item.done;check.setAttribute('aria-label',`完成 ${item.title}`);
        check.onchange=()=>void task(agendaStatus,async()=>{const done=check.checked;try{await call('item-mutate',{action:'update',id:item.id,done});}catch(error){check.checked=!done;throw error;}await loadAgenda();}); li.append(check);
      }
      const open=button(item.title,()=>showItem(item));open.className='campus-item-title';li.append(open);
      if(item.notes) li.append(el('p',item.notes,'campus-muted'));
      (item.kind==='task'?openTasks:openNotes).push(li);
    }
    taskList.replaceChildren(...(openTasks.length?openTasks:[el('li','没有未排期的待办','campus-muted')]));
    noteList.replaceChildren(...(openNotes.length?openNotes:[el('li','还没有便笺','campus-muted')]));
    currentWeek.disabled = start === monday();
    const has = type => data.imported.some(x => !x.demo && x.kind === type);
    const missing = [...(!has('course') && !data.school ? ['尚未导入课表'] : []), ...(!has('exam') && (!data.exams || data.exams.state==='not_connected') ? ['尚未导入考试'] : [])];
    agendaStatus.textContent = [`${data.from} 至 ${data.through} · ${data.entries.length} 项`, ...missing,
      ...(data.truncated ? ['安排未完整展开，请勿视为完整课表'] : []), ...(data.warnings ?? [])].join(' · ');
    if (data.school?.state==='pending') {
      agendaStatus.append(avatar.title.includes('本人验证') ? ' · 请从任务栏打开学校浏览器，完成本人验证' : ' · 正在重新登录学校');
      watchSchool('pending');
    }
    else if (data.school?.state==='expired') agendaStatus.append(' · 学校登录已失效，点右上角学校账号重新登录');
    else if (data.school?.state==='signed_out') agendaStatus.append(' · 登录学校账号后同步教务课表');
    else if (data.school && (data.school.state!=='ok' || !data.school.complete)) agendaStatus.append(' · 学校课表未完整同步');
    if(data.exams?.state==='unavailable' || (['ok','empty'].includes(data.exams?.state) && !data.exams.complete)) agendaStatus.append(' · 官方考试安排未完整同步');
    if(data.youth?.state==='failure') agendaStatus.append(' · 本人二课未能同步，不代表没有报名');
    else if(data.youth?.state==='not_connected') agendaStatus.append(data.school?.state==='ok' ? ' · 青春科大尚未认证' : ' · 登录学校账号后可同步本人二课');
    else if(data.youth?.state==='empty') agendaStatus.append(' · 青春科大未返回本人报名记录');
    else if(data.youth?.state==='ok') {
      const inWeek=data.entries.filter(item=>item.id.startsWith('youth_')).length;
      agendaStatus.append(` · 本周二课：核对 ${data.youth.verifiedCount} 项，显示 ${inWeek} 项${data.youth.complete?'':'（同步不完整）'}`);
    }
    importedSources.replaceChildren(...data.imported.map(item => {
      const li = el('li', `${labels[item.kind]} · ${item.label}${item.truncated ? '（未完整展开）' : ''} `);
      const remove = button('移除此来源', () => { remove.replaceWith(button('确认移除此来源', () => task(importStatus, async () => {
        const result = await call('forget', { id: item.id });
        importStatus.textContent = `已移除：${result.label}`; await loadAgenda();
      }))); });
      li.append(remove); return li;
    }));
    if (!data.entries.length && data.truncated) agendaStatus.append(' · 本周结果不完整');
    renderWeek(start,data.entries);
  }
  agenda.append(link('查看青春科大本人报名 ↗','https://young.ustc.edu.cn/login'));
  const bbDialog=el('dialog'); bbDialog.setAttribute('aria-label','BB 提交确认'); shell.append(bbDialog);
  const bbStatus=live(), bbList=el('div');
  let selectedBbId;
  bbDialog.append(el('h2','BB 提交确认'),el('p','在此选好附件，回到对话让 AI 提交。最终确认和结果都在对话里。'),bbStatus,bbList,button('关闭',()=>bbDialog.close()));
  async function loadBbRequests() {
    const all=await call('bb-requests');
    const rows=selectedBbId?all.filter(item=>item.id===selectedBbId):all;
    bbList.replaceChildren();
    if(!rows.length) bbList.append(el('p',selectedBbId?'此作业请求已过期或不存在。':'没有作业请求。可在聊天中指定一份 BB 作业。'));
    for(const item of rows) {
      const panel=el('section',null,'campus-card');panel.append(el('h3',item.assignment.title));bbList.append(panel);
      if(item.assignment.reviewUrl) panel.append(link('在 Blackboard 查看该作业和提交记录 ↗',item.assignment.reviewUrl));
      const prepared=item.preparation;
      if(item.busy) { panel.append(el('p','正在核对作业或回执，不要重复操作。')); continue; }
      if(!prepared) {
        const form=el('form',null,'campus-fields');form.method='post';form.action='/api/ustc-campus';form.enctype='multipart/form-data';
        const files=el('input');files.type='file';files.name='files';files.required=true;files.multiple=true;
        const comment=el('textarea');comment.name='comment';comment.maxLength=10000;
        const resubmit=el('input');resubmit.type='checkbox';resubmit.name='resubmit';
        const late=el('input');late.type='checkbox';late.name='allowLate';
        const prepare=el('button','核对并冻结附件');prepare.type='submit';
        form.append(label('作业附件（必选，最多 10 个，总计 50 MiB）',files),label('附言',comment),label('明确重交',resubmit),label('我接受迟交',late),prepare);
        form.onsubmit=event=>{event.preventDefault();void task(bbStatus,async()=>{
          if(files.files.length>10||Array.from(files.files).reduce((sum,file)=>sum+file.size,0)>50*1024*1024) throw Error('最多 10 个附件，总计 50 MiB');
          const body=new FormData(form);body.set('id',item.id);prepare.disabled=true;
          try{
            const response=await fetch(form.action,{method:'POST',body,signal:lifetime.signal});
            const result=await response.json();if(!response.ok) throw Error(result.error);
            await loadBbRequests(); bbStatus.textContent='附件已准备。回到原对话，说「提交刚准备的 BB 作业」。';
          }finally{prepare.disabled=false;}
        });};
        panel.append(form);continue;
      }
      panel.append(el('p',[prepared.dueText,prepared.resubmit?'重交':'首次提交',prepared.lateNow?'已过截止':''].filter(Boolean).join(' · ')));
      for(const file of prepared.files ?? []) panel.append(el('p',`${file.filename} · ${file.sizeBytes} 字节`));
      if(prepared.comment) panel.append(el('p',prepared.comment));
      const states={ready:'等待本人确认',executing:'正在提交并核对',verified:'已从 BB 核验提交',stopped_before_write:'未提交',uncertain:'提交结果未确认，不要重试'};
      panel.append(el('p',states[prepared.state]??'状态未知'));
      if(prepared.state==='verified') {
        panel.append(el('p',`BB 提交编号：${prepared.result.newAttemptId} · 已核对 ${prepared.result.attachmentCount} 个附件`));
      } else if(prepared.result?.message) {
        panel.append(el('p',prepared.result.message));
      } else if(prepared.state==='ready' && !prepared.canExecute) {
        panel.append(el('p',prepared.deadlineKnown?'已过截止时间，当前未允许迟交。':'无法核实截止时间，不会提交。'));
      }
      if(prepared.state==='uncertain') panel.append(button('只读核对回执',()=>task(bbStatus,async()=>{await call('bb-status',{id:item.id});await loadBbRequests();})));
    }
  }
  function openBb(id) {
    selectedBbId=id; bbStatus.textContent=''; bbList.replaceChildren();
    if(!bbDialog.open) bbDialog.showModal();
    void task(bbStatus,loadBbRequests);
  }
  agenda.append(button('BB 提交确认',()=>openBb()));
  const libraryDialog=el('dialog');libraryDialog.setAttribute('aria-labelledby','campus-library-title');shell.append(libraryDialog);
  const libraryStatus=live(), libraryRooms=el('div'), libraryReview=el('div'), libraryHistory=el('div');
  const libraryDate=el('input');libraryDate.type='date';libraryDate.name='date';libraryDate.required=true;
  const libraryKind=select([]);libraryKind.name='kind';libraryKind.required=true;
  const librarySearch=el('form',null,'campus-fields');
  const searchRooms=el('button','查开放与占用');searchRooms.type='submit';
  librarySearch.append(label('日期',libraryDate),label('分类',libraryKind),searchRooms);
  const libraryTitle=el('h2','西区图书馆学习空间'); libraryTitle.id='campus-library-title';
  const libraryClose=button('关闭',()=>libraryDialog.close()); libraryClose.autofocus=true;
  libraryDialog.append(libraryTitle,link('官方预约系统 ↗','https://ic.lib.ustc.edu.cn/'),libraryStatus,librarySearch,libraryRooms,libraryReview,libraryHistory,libraryClose);
  function showBooking(result) {
    libraryReview.replaceChildren(el('p',result.message??'请核对预约状态。'));
    if(result.plan) {
      const p=result.plan;
      libraryReview.append(el('p',`${p.resource.devName} · ${p.begin} 至 ${p.end}`),el('p',`用途：${p.purpose} · ${p.people} 人`));
      if(p.participants.length) libraryReview.append(el('p',`参与人账号：${p.participants.join('、')}`));
    }
    if(result.reservation) {
      const r=result.reservation;
      const status=typeof r.status==='number'?`校方状态码 ${r.status}`:(r.status??'状态未公布');
      libraryReview.append(el('p',`官方记录编号：${r.id} · ${status}。审核或生效状态以校方为准。`));
    }
    if(result.review) libraryReview.append(link(result.review.label+' ↗',result.review.url));
    if(result.state==='ready') libraryReview.append(el('p',`到 DSH 对话中说「提交西区研讨室预约 ${result.planId}」，然后在对话里确认。`));
    else if(result.state==='uncertain' || result.state==='busy') {
      libraryReview.append(button('只读核对预约',()=>checkBooking(result.planId)));
    }
  }
  function checkBooking(planId) { return task(libraryStatus,async()=>showBooking(await call('library-booking-status',{planId}))); }
  function selectRoom(room,date) {
    const form=el('form',null,'campus-fields');
    const begin=el('input'),end=el('input'),purpose=el('input'),members=el('input');
    begin.type=end.type='time';begin.name='begin';end.name='end';begin.required=end.required=true;
    purpose.required=true;purpose.name='purpose';purpose.maxLength=100;members.name='participants';members.maxLength=1000;
    const prepare=el('button','核对预约条件');prepare.type='submit';
    form.append(el('h3',room.devName),label('开始时间',begin),label('结束时间',end),label('用途',purpose),label('其他参加者学校账号（用空格分隔；本人自动加入）',members),prepare);
    form.onsubmit=event=>{event.preventDefault();prepare.disabled=true;void task(libraryStatus,async()=>{
      try { showBooking(await call('library-booking-prepare',{kindId:room.kindId,devId:room.devId,begin:`${date} ${begin.value}`,end:`${date} ${end.value}`,title:purpose.value,participants:members.value.split(/[\s,，]+/).filter(Boolean)})); }
      finally { prepare.disabled=false; }
    });};
    libraryReview.replaceChildren(form);
  }
  async function queryRooms(date,kindId,page=1) {
    const result=await call('library-space-availability',{date,kindId,page,limit:15});
    libraryRooms.replaceChildren(el('p',result.message??result.occupancyNote));
    for(const room of result.items) {
      const panel=el('section',null,'campus-card');panel.append(el('h3',room.devName),el('p',[room.labName,`${room.minUser??'?'}–${room.maxUser??'?'} 人`].filter(Boolean).join(' · ')));
      if(room.openTimes?.length) panel.append(el('p',`开放：${room.openTimes.map(x=>`${x.openStartTime??'未公布'}–${x.openEndTime??'未公布'}`).join('、')}`));
      if(room.occupancyKnown) {
        if(room.occupied.length) {
          const intervals=el('ul');
          for(const x of room.occupied) intervals.append(el('li',`${x.startTime??x.resvBeginTime??'时间未公布'} – ${x.endTime??x.resvEndTime??'时间未公布'}`));
          panel.append(el('p','平台列出以下占用；准备时会重新核对。'),intervals);
        } else panel.append(el('p','未列出占用；仍需核对预约规则。'));
      } else panel.append(el('p','未取得占用信息'));
      panel.append(button('选择时段',()=>selectRoom({...room,kindId},date)));libraryRooms.append(panel);
    }
    if(result.nextPage) libraryRooms.append(button('下一页',()=>task(libraryStatus,()=>queryRooms(date,kindId,result.nextPage))));
  }
  librarySearch.onsubmit=event=>{event.preventDefault();libraryReview.replaceChildren();void task(libraryStatus,()=>queryRooms(libraryDate.value,Number(libraryKind.value)));};
  function openLibrary(planId) {
    if(!libraryDialog.open) libraryDialog.showModal();
    libraryDate.value=iso(Date.now()); libraryStatus.textContent=''; libraryRooms.replaceChildren(); libraryReview.replaceChildren(); libraryHistory.replaceChildren();
    if(planId) void task(libraryStatus,async()=>{
      const result=await call('library-booking-status',{planId});
      if(result.plan?.date) libraryDate.value=result.plan.date;
      showBooking(result);
    });
    void task(libraryStatus,async()=>{
      searchRooms.disabled=true;
      const result=await call('library-space-categories');
      if(!libraryStatus.textContent) libraryStatus.textContent=result.message??(planId?'':'选择日期和分类。');
      libraryKind.replaceChildren(...result.items.map(x=>new Option(x.kindName,String(x.kindId))));
      searchRooms.disabled=!result.items.length;
    });
    const officialList=el('div');
    libraryHistory.append(button('查询该日本人官方预约',()=>task(libraryStatus,async()=>{
      const result=await call('library-booking-reservations',{date:libraryDate.value});
      officialList.replaceChildren(el('p',result.message??(result.items.length?`${result.date} · 图书馆官方预约记录`:`${result.date} · 校方未返回预约记录`)));
      if(result.review) officialList.append(link(result.review.label+' ↗',result.review.url));
      for(const x of result.items) {
        const spaces=x.resources.map(r=>[r.labName,r.devName||r.roomName].filter(Boolean).join(' ')).filter(Boolean).join('、');
        const status=typeof x.status==='number'?`校方状态码 ${x.status}`:(x.status??'状态未公布');
        officialList.append(el('p',[spaces,x.begin,x.end,status,`记录编号 ${x.id}`].filter(Boolean).join(' · ')));
      }
    })),officialList);
    const unresolvedList=el('div');
    libraryHistory.append(button('查看待核实预约',()=>task(libraryStatus,async()=>{
      const result=await call('library-booking-unresolved');
      unresolvedList.replaceChildren(el('p',result.message??(result.items.length?'待核实预约':'没有待核实预约')));
      for(const x of result.items) unresolvedList.append(button(`${x.resource.devName||'学习空间'} · ${x.begin} · 核对`,()=>checkBooking(x.planId)));
    })),unresolvedList);
  }
  agenda.append(button('西区学习空间',()=>openLibrary()));
  const refreshAgenda = () => task(agendaStatus,()=>loadAgenda());
  function refreshVisibleAgenda() {
    if (!calendarPage.hidden && !document.hidden && !agendaFlight) void refreshAgenda();
  }
  const currentWeek = button('回到本周', () => { week = monday(); refreshAgenda(); });
  const demoLabel = label('显示示例', showDemo); demoLabel.className = 'campus-inline';
  const create=el('details',null,'campus-create'); create.append(el('summary','＋ 新建'));
  const createMenu=el('div');
  for(const kind of ['event','task','note']) {
    createMenu.append(button(labels[kind],()=>{create.open=false;editItem(null,kind==='event'?iso(Date.now()):undefined,undefined,kind);}));
  }
  create.append(createMenu);
  agenda.append(row(create,button('上周', () => { week -= 7 * DAY; refreshAgenda(); }),
    currentWeek, button('下周', () => { week += 7 * DAY; refreshAgenda(); }),
    button('刷新日程', () => task(agendaStatus,()=>loadAgenda(true))), demoLabel), agendaStatus, days);
  const tasks=section(calendarPage,'待办'),notes=section(calendarPage,'便笺');
  tasks.append(taskList);notes.append(noteList);
  const recycle = el('details'); recycle.append(el('summary','已移除事项'),trash);
  recycle.ontoggle = () => { if(recycle.open) void task(agendaStatus,async()=>{
    const result=await call('item-find'); trash.replaceChildren(...result.hidden.map(item=>{
      const li=el('li',item.title); li.append(button('恢复',()=>task(agendaStatus,async()=>{await call('item-mutate',{action:'restore',id:item.id});li.remove();await loadAgenda();}))); return li;
    })); if(!result.hidden.length) trash.append(el('li','没有已移除事项'));
  }); };
  agenda.append(recycle);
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

  const feed = section(newsPage,'推荐与最新');
  const source = select([['', '所有来源']]);
  const sort = select([['recommended', '为你推荐'],['time', '按时间']]);
  const filter = el('input'); filter.type = 'search'; filter.maxLength = 160;
  const interest = el('input'); interest.type = 'text'; interest.maxLength = 256; interest.placeholder = '如 Linux、科研';
  try { interest.value = localStorage.getItem('ustc-campus.interests') ?? ''; } catch { /* storage may be unavailable */ }
  const feedStatus = live(), feedList = el('ul', null, 'campus-list'), feedNodes = new Map();
  const feedArgs = () => ({ source: source.value || undefined, keyword: filter.value, sort: sort.value,
    interests: interest.value.split(/[,，、]+/).map(x => x.trim()).filter(Boolean) });
  async function loadFeed() {
    const id = ++feedSeq;
    const data = await call('feed', feedArgs());
    if (id !== feedSeq) return;
    if (!source.value && source.options.length===1) for(const s of data.sources) source.add(new Option(s.label,s.id));
    feedStatus.textContent = `${sort.value === 'recommended' ? '推荐排序' : '时间排序'} · ${data.items.length} 条 · ` + data.sources.map(s => `${s.label}：${s.fetchedAt != null ? `${iso(s.fetchedAt)} ${hour(s.fetchedAt)} 更新` : '无缓存'}${s.error ? `（${s.error}）` : ''}`).join('；');
    const active = new Set(data.items.map(item => item.id));
    for (const [key, node] of feedNodes) if (!active.has(key)) { node.remove(); feedNodes.delete(key); }
    for (const item of data.items) {
      let li = feedNodes.get(item.id);
      if (!li) {
        li = el('li'); li.append(el('strong'), el('p', null, 'campus-muted'));
        if (item.start != null && item.date) li.append(button('收藏到本地日程', () => task(feedStatus, async () => {
          const action = li.lastElementChild.dataset.action;
          await call('save', { id: item.id, action }); await Promise.all([loadFeed(), loadAgenda()]);
        })));
        feedNodes.set(item.id, li);
      }
      const title = li.firstElementChild;
      if (title.textContent !== item.title || title.dataset.url !== (item.url ?? '')) {
        title.replaceChildren(link(item.title, item.url)); title.dataset.url = item.url ?? '';
      }
      li.children[1].textContent = [data.sources.find(s=>s.id===item.source)?.label ?? item.source, item.start == null ? `日期 ${item.date ?? '未注明'}` : item.date, item.time,
        item.location, item.past && item.start != null ? '已结束' : null, item.reason].filter(Boolean).join(' · ');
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
  interest.onchange=()=>{try {localStorage.setItem('ustc-campus.interests',interest.value);} catch { /* storage may be unavailable */ } doFilter();};
  feed.append(el('p','兴趣匹配和近期活动优先，已知日程冲突降权；不判断报名资格。','campus-muted'));
  feed.append(row(label('来源', source), label('排序', sort), label('关键词', filter), label('兴趣', interest), button('应用筛选', doFilter), refresh), feedStatus, feedList);

  const materials = section(newsPage,'也西书架');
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
  function showResult(target) {
    return task(agendaStatus,async()=>{
      showPage(false);
      if(target.bbId) { openBb(target.bbId); return; }
      if(target.planId) { openLibrary(target.planId); return; }
      let date=target.date;
      let item;
      if(target.id) {
        if(target.removed || target.id.startsWith('per_')) {
          const result=await call('item-find',{id:target.id});
          item=(target.removed?result.hidden:result.items)[0];
        } else if(date) {
          const result=await call('agenda-local',{from:date,through:date,includeDemo:showDemo.checked});
          item=result.entries.find(item=>item.id===target.id);
        }
        if(lifetime.signal.aborted) return;
        if(item) date=item.date;
      }
      if(date) {
        const day=Date.parse(`${date}T00:00:00Z`);
        week=day-((new Date(day).getUTCDay()+6)%7)*DAY;
      }
      if(item && target.removed) {
        const close=button('关闭',()=>editor.close()); close.autofocus=true;
        editor.replaceChildren(el('h2',item.title),el('p','已从本地日历移除。学校或原始文件未更改。'),close);
        if(!editor.open) editor.showModal();
      } else if(item) {
        showItem(item.id.startsWith('per_')?{...item,personal:true}:item,date);
      }
      await loadAgenda();
      if(target.id && !item) agendaStatus.append(target.removed?' · 此事项已恢复或不存在':' · 此本地事项已移除或不存在');
    });
  }
  openMountedResult=showResult;
  const pendingResult=takeCampusResult();
  if(pendingResult) void showResult(pendingResult);
  window.addEventListener('focus',refreshVisibleAgenda);
  document.addEventListener('visibilitychange',refreshVisibleAgenda);
  const agendaTimer=setInterval(refreshVisibleAgenda,5*60_000);
  const feedTimer = setInterval(()=>{ if(!newsPage.hidden && !document.hidden) void sync(false); }, 10 * 60_000);
  refreshVisibleAgenda(); void doFilter().then(()=>sync(false));
  return () => { if(openMountedResult===showResult) openMountedResult=undefined; window.removeEventListener('focus',refreshVisibleAgenda); document.removeEventListener('visibilitychange',refreshVisibleAgenda); clearInterval(agendaTimer); clearInterval(feedTimer); clearInterval(schoolTimer); lifetime.abort(); root.replaceChildren(); };
}

let campusResult, openMountedResult;
function takeCampusResult() { const value=campusResult; campusResult=undefined; return value; }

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
  ctx.effect(()=>{
    const open=event=>{
      const anchor=event.target instanceof Element ? event.target.closest('a[href]') : null;
      const result=anchor&&parseLocalResultLink(anchor.href);
      if(!result) return;
      event.preventDefault(); event.stopImmediatePropagation();
      if(event.type==='auxclick' && event.button!==1) return;
      campusResult=result;
      ctx.layout.selectPanel(PANEL);
      if(openMountedResult && campusResult) void openMountedResult(takeCampusResult());
    };
    document.addEventListener('click',open,true);
    document.addEventListener('auxclick',open,true);
    return ()=>{document.removeEventListener('click',open,true);document.removeEventListener('auxclick',open,true);takeCampusResult();};
  });
  ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL }, CampusPage));
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name: 'sidebar.panellist', id: PANEL,
    order: 25, label: () => '校园' }, CampusIcon));
}
