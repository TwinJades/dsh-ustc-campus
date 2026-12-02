import { randomUUID } from 'node:crypto';
import { BB_ORIGIN, BbError } from './bb.mjs';
import { approvalFailure, approvalText } from './native-approval.mjs';

const officialLogin = new URL('https://passport.ustc.edu.cn/login');
const callback = new URL('/webapps/bb-SSOIntegrationDemo-BBLEARN/execute/authValidate/customLogin', BB_ORIGIN);
callback.searchParams.set('returnUrl', `${BB_ORIGIN}/webapps/portal/frameset.jsp`);
callback.searchParams.set('authProviderId', '_103_1');
officialLogin.searchParams.set('service', callback.href);
const ALLOWED = new Set(['www.bb.ustc.edu.cn','bb.ustc.edu.cn','passport.ustc.edu.cn','id.ustc.edu.cn']);
const TTL = 30 * 60_000;

export async function openBbSession(context) {
  const page=await context.newPage();
  try {
    await page.route('**/*', route=>{
      const request=route.request();
      const url=new URL(request.url());
      return url.protocol==='https:' && !url.port && !url.username && !url.password && ALLOWED.has(url.hostname) ? route.continue() : route.abort();
    });
    await page.goto(officialLogin.href,{waitUntil:'domcontentloaded',timeout:12_000});
    const url=new URL(page.url());
    const onPortal=(url.origin===BB_ORIGIN||url.origin==='https://bb.ustc.edu.cn')
      && /^\/webapps\/portal\/(?:frameset\.jsp|execute\/tabs\/tabAction)$/.test(url.pathname);
    if (!onPortal) throw new BbError('BB 需要本人在学校官方页面完成认证', 'authentication_required');
  } finally { await page.close(); }
}

export function createBbActions({bb, approve}) {
  const drafts=new Map();
  let generation=0;
  function prune() {
    for(const [id,row] of drafts) {
      const state = row.preparation?.state;
      if (!row.busy && state!=='executing' && state!=='uncertain' && Date.now()-row.created>TTL) drafts.delete(id);
    }
  }
  function item(id) { prune(); const row=drafts.get(id); if(!row) throw new BbError('找不到此 BB 请求，或请求已过期'); return row; }
  const view = row => ({id:row.id,assignment:row.assignment,preparation:row.preparation??null,busy:row.busy});
  async function request({courseId,contentId}) {
    prune();
    const epoch=generation;
    const info=await bb.inspectAssignment({courseId,contentId});
    if(epoch!==generation) throw new BbError('学校账号已切换，请重新查找作业。');
    const existing=[...drafts.values()].find(x=>x.assignment.courseId===courseId && x.assignment.contentId===contentId && !['stopped_before_write','verified'].includes(x.preparation?.state));
    if(existing) return view(existing);
    if(drafts.size>=16) throw new BbError('BB 请求过多，请先处理已有请求');
    const row={id:randomUUID(),assignment:{courseId,contentId,title:info.title},created:Date.now(),busy:false}; drafts.set(row.id,row);
    return view(row);
  }
  async function prepare({id,files,comment='',resubmit=false,allowLate=false}) {
    const row=item(id);
    if(row.busy || row.preparation) throw new BbError('此 BB 请求已冻结材料或正在处理');
    const epoch=generation;
    row.busy=true;
    try {
      row.preparation=await bb.prepareSubmission({...row.assignment,files,comment,resubmit,allowLate});
      if(epoch!==generation) throw new BbError('学校账号已切换，请重新准备。');
    }
    finally { row.busy=false; }
    return view(row);
  }
  async function confirm({id,sha256}, signal) {
    const row=item(id), p=row.preparation;
    if(row.busy || !p || p.state!=='ready' || !p.canExecute || p.contentSha256!==sha256) {
      throw new BbError('待确认的提交目标或材料不匹配');
    }
    const epoch=generation;
    row.busy=true;
    try {
      row.preparation=await bb.submitAssignment({preparationId:p.preparationId,expectedSha256:sha256},async()=>{
        const decision=await approve('bb', [
          `作业：${approvalText(row.assignment.title)}`, `课程编号：${approvalText(row.assignment.courseId)}　作业编号：${approvalText(row.assignment.contentId)}`,
          `操作：${p.resubmit?'重交':'首次提交'}　${p.allowLate?'允许迟交':'不允许迟交'}`, `截止：${approvalText(p.dueText)}`,
          '', ...p.files.map(f=>`附件：${approvalText(f.filename)}（${f.sizeBytes} 字节）`), '', `附言：${approvalText(p.comment||'无')}`
        ].join('\n'), signal);
        if(decision!=='approved') throw new BbError(approvalFailure(decision));
        if(signal?.aborted || epoch!==generation || drafts.get(id)!==row || Date.now()-row.created>TTL) throw new BbError('确认已失效，没有提交');
        return true;
      },signal);
      return view(row);
    } finally { row.busy=false; }
  }
  async function status(id) {
    const row=item(id);
    if(row.preparation?.state==='uncertain' && !row.busy) {
      row.busy=true;
      try { row.preparation=await bb.submissionStatus({preparationId:row.preparation.preparationId,verify:true}); }
      finally { row.busy=false; }
    }
    return view(row);
  }
  return {
    request,prepare,confirm,status,
    list:()=>{prune();return [...drafts.values()].map(view);},
    clear:()=>{generation++;drafts.clear();}
  };
}
