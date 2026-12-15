import { defineTool } from '@deepseek-ai/dsh-tools';
import { registerCampusSkills } from './skills.mjs';
import { calendarReceiptLink } from './result-links.mjs';
import { conversationApproval } from './approval.mjs';
import { createIssueReporter, isReportableKind, isReportableTool } from './issue-report.mjs';
import { libraryFeedback } from './mcp-host.mjs';
import { classifyError, classifyResultFault, FAULT_CATEGORIES, reportOffer } from './faults.mjs';

export const inject = ['tools', 'ustcCampus', 'ustcLibraryBooking', 'ustcHsLibrary', 'ustcYouthActions'];
const idParam = description => ({ type: 'string', required: true, description });
const toolOutput = { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] };
const optional = (description, values) => ({ type: 'string', enum: values, description });
function observeFault(observe, name, fault) {
  if (!observe || !fault) return;
  if (!isReportableTool(name) || !isReportableKind(fault.category)) return;
  try {
    const pending = observe(name, fault);
    if (pending && typeof pending.catch === 'function') pending.catch(() => {});
  } catch {
    /* observing is best effort and must never change the tool result */
  }
}
function stripFaultAndAttachReport(name, result, observe = null) {
  if (!result || typeof result !== 'object') return result;
  const fault = classifyResultFault(result);
  const offer = fault ? reportOffer(name, fault) : null;
  if (fault) observeFault(observe, name, fault);
  if ('fault' in result) {
    const clean = { ...result };
    delete clean.fault;
    return offer ? { ...clean, report: offer } : clean;
  }
  return offer ? { ...result, report: offer } : result;
}
const bbAuth = code => ['SCHOOL_NOT_CONNECTED', 'SCHOOL_LOGIN_PENDING', 'SCHOOL_MFA_REQUIRED',
  'BB_LOGIN_PENDING', 'BB_MFA_REQUIRED', 'BB_SESSION_EXPIRED'].includes(code);
export function apply(ctx) {
  ctx.inject(['skills'], registerCampusSkills);
  const campus = ctx.ustcCampus;
  const observe = typeof campus?.observeFault === 'function'
    ? (name, fault) => campus.observeFault(name, fault)
    : null;
  function register(name, description, parameters, run) {
    ctx.tools.register(defineTool({ name, description, parameters, output: toolOutput,
      async execute(args,exec) {
        try { return JSON.stringify(stripFaultAndAttachReport(name, await run(args,exec), observe)); }
        catch (error) {
          if (error?.name === 'CampusInputError') return JSON.stringify({ state: 'invalid', message: error.message });
          const fault = classifyError(error, 'internal');
          observeFault(observe, name, fault);
          const offer = reportOffer(name, fault);
          return JSON.stringify({ state: 'unavailable', message: '当前操作失败，请稍后重试。', ...(offer ? { report: offer } : {}) });
        }
      },
    }));
  }
  const withReceipt=(run,args)=>{const result=run(args);const review=calendarReceiptLink(result,args.date);return review?{...result,review}:result;};
  register('campus_save_event', '根据公开活动 ID 在本地日历中收藏或取消收藏活动，并附上返回的 review 链接。',
    { id: idParam('campus_public_search 返回的活动 ID'), action: { type: 'string', enum: ['save', 'remove'], description: '保存（默认）或取消收藏' } }, args=>withReceipt(campus.saveEvent,args));
  const reporter = createIssueReporter();
  ctx.inject(['userQuestions'], scope=>{
    scope.tools.register(defineTool({name:'campus_report_issue',
      description:'把科大校园工作台的运行故障、功能建议或一般反馈公开发送到作者的 GitHub 仓库。只读排查后的故障用 bug：写清现象、脱敏证据和复现步骤，区分已确认和未确认，不外发个人信息、账号、密钥、原始日志或本机路径。缺少诊断信息时可用 automatic，仅接受工具名和故障类别。功能建议用 suggestion。每次调用都展示即将公开的全文并请用户本人确认；拒绝或发送结果不明时不要重试。',
      parameters:{
        mode:{ type:'string', required:true, enum:['automatic','bug','suggestion'], description:'automatic：只用工具名和故障类别；bug：经脱敏的故障详情；suggestion：功能建议和一般反馈。' },
        tool:{ type:'string', description:'automatic 专用：真实运行失败的工具名，如 campus_shuttle。' },
        kind:optional('automatic 专用：故障类别。', [...FAULT_CATEGORIES]),
        title:{ type:'string', description:'bug／suggestion 专用：1–120 字的标题。' },
        body:{ type:'string', description:'bug／suggestion 专用：1–4000 字的说明。' }
      },output:toolOutput,
      async execute(args,exec) {
        if(!exec.agent || exec.agent.session.header.origin==='subagent') return JSON.stringify({state:'unavailable',message:'请在主对话中发送错误报告。'});
        return JSON.stringify(await reporter.report(args, conversationApproval(scope,exec), exec.signal));
      }}));
    for(const [name,param,description,run] of [
      ['campus_submit_library_booking','planId','提交已准备的西区研讨室预约（使用 library_request_booking 返回的 planId）。在对话中核对信息并经本人确认后提交，随后核对官方记录。',async (args,approve,signal)=>libraryFeedback(await ctx.ustcLibraryBooking.confirm(args,approve,signal))],
      ['campus_submit_hs_library','planId','提交已准备的高新园区图书馆预约或取消请求（使用 hs_library_request_booking 或 hs_library_request_cancel 返回的 planId）。在对话中核对信息并经本人确认后提交，随后核对官方记录。',async (args,approve,signal)=>ctx.ustcHsLibrary.confirm(args,approve,signal)],
      ['campus_submit_youth_action','planId','提交已准备的二课报名或取消请求（使用 youth_request_enroll 或 youth_request_cancel 返回的 planId）。需填表时由本人在 Ask 输入，禁止向模型提供答案；核对并确认后才提交，随后核对官方记录。',async (args,approve,signal)=>ctx.ustcYouthActions.confirm(args,approve,signal)]
    ]) {
      scope.tools.register(defineTool({name,description,parameters:{[param]:idParam('准备请求返回的准确编号')},output:toolOutput,
        async execute(args,exec) {
          if(!exec.agent || exec.agent.session.header.origin==='subagent') return JSON.stringify({state:'unavailable',message:'请在主对话中提交。'});
          try { return JSON.stringify(stripFaultAndAttachReport(name, await run(args,conversationApproval(scope,exec),exec.signal), observe)); }
          catch(error) {
            if (bbAuth(error?.code) || error?.name === 'CampusInputError' || error?.name === 'BbError' && error.code !== 'upstream_error') {
              return JSON.stringify({ state: 'incomplete', message: error.message });
            }
            const fault = classifyError(error, 'uncertain');
            observeFault(observe, name, fault);
            const offer = reportOffer(name, fault);
            return JSON.stringify({ state: 'unavailable', message: '本次提交结果未核实，请先核对官方记录，不要重复提交。', ...(offer ? { report: offer } : {}) });
          }
        }
      }));
    }
    scope.tools.register(defineTool({
      name: 'campus_submit_youth_work',
      description: '首次提交本人已报名二课作品。先查我的二课和活动详情；仅用本人指定的文件，核对名称、文件和活动，经本人确认后才上传。结果不明时仅传 planId 核对，不重交。',
      parameters: {
        itemId: optional('活动 ID，首次提交必填'), worksName: optional('作品名称，首次提交必填'),
        filePaths: optional('本机文件完整绝对路径，每行一个，最多十个。不要传目录。'),
        planId: optional('仅用于核对上次提交结果；提供时不得再传其他参数')
      }, output: toolOutput,
      async execute(args, exec) {
        if (!exec.agent || exec.agent.session.header.origin === 'subagent') return JSON.stringify({ state:'unavailable', message:'请在主对话中办理。' });
        if (args.planId !== undefined && (args.itemId !== undefined || args.worksName !== undefined || args.filePaths !== undefined)) {
          return JSON.stringify({ state: 'invalid', requestSent: false, message: '仅核对状态时只传 planId，不要同时传活动或文件参数。' });
        }
        try {
          const result = args.planId !== undefined
            ? await ctx.ustcYouthActions.workStatus({planId:args.planId})
            : await ctx.ustcYouthActions.submitWork(args, conversationApproval(scope,exec), exec.signal);
          return JSON.stringify(stripFaultAndAttachReport('campus_submit_youth_work', result, observe));
        } catch (error) {
          if (error?.name === 'CampusInputError' || bbAuth(error?.code) || error?.name === 'BbError' && error.code !== 'upstream_error') {
            return JSON.stringify({ state: 'incomplete', message: error.message });
          }
          const fault = classifyError(error, 'uncertain');
          observeFault(observe, 'campus_submit_youth_work', fault);
          const offer = reportOffer('campus_submit_youth_work', fault);
          return JSON.stringify({ state: 'unavailable', message: '本次提交结果未核实，请先核对官方记录，不要重复提交。', ...(offer ? { report: offer } : {}) });
        }
      }
    }));
  });
}
