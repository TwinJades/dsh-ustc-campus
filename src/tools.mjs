import { defineTool } from '@deepseek-ai/dsh-tools';
import { getBuiltinPlugin, ownerPluginOfNativeTool } from './builtin-plugins.mjs';
import { registerCampusSkills } from './skills.mjs';
import { bbResultLink, calendarReceiptLink } from './result-links.mjs';
import { approvalText, conversationApproval } from './approval.mjs';
import { createIssueReporter, isReportableKind, isReportableTool } from './issue-report.mjs';
import { libraryFeedback } from './mcp-host.mjs';
import { classifyError, classifyResultFault, FAULT_CATEGORIES, reportOffer } from './faults.mjs';

export const inject = ['tools', 'ustcCampus', 'ustcLibraryBooking', 'ustcHsLibrary', 'ustcYouthActions', 'ustcBb'];
const idParam = description => ({ type: 'string', required: true, description });
const toolOutput = { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] };
const optional = (description, values) => values === undefined ? { type: 'string', description } : { type: 'string', enum: values, description };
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
  const campus = ctx.ustcCampus;
  ctx.inject(['skills'], registerCampusSkills);
  const observe = typeof campus?.observeFault === 'function'
    ? (name, fault) => campus.observeFault(name, fault)
    : null;
  function disabledPluginResult(toolName) {
    const ownerId = ownerPluginOfNativeTool(toolName);
    if (!ownerId || campus?.isPluginEnabled?.(ownerId) !== false) return null;
    const pluginName = getBuiltinPlugin(ownerId)?.name || ownerId;
    return JSON.stringify({ state: 'disabled', message: `内置模块「${pluginName}」已在「插件」页关闭，请先开启后再试。` });
  }
  function register(name, description, parameters, run) {
    ctx.tools.register(defineTool({ name, description, parameters, output: toolOutput,
      async execute(args,exec) {
        const disabled = disabledPluginResult(name);
        if (disabled) return disabled;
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
    if (ctx.ustcBb) scope.tools.register(defineTool({
      name: 'campus_submit_bb_assignment',
      description: '按用户指定的绝对路径准备 Blackboard 作业，由本人在主对话核对一次后上传。不要再调用 MCP 提交。stopped_before_write 表示未提交；submitted 表示官方回读已核实；reported 表示校方已回复受理但官方回读尚未确认；uncertain 表示未收到明确回执；rejected 表示校方明确拒绝。reported 与 uncertain 都只查官方记录核对，不自动重试或重复提交。',
      parameters: {
        courseId: idParam('BB 课程 ID'), contentId: idParam('BB 作业 ID'),
        filePaths: idParam('本人指定的本机文件完整绝对路径，每行一个，1–10 个，总计最多 50 MiB'),
        comment: optional('作业附言'), resubmit: optional('明确要求重交', ['true', 'false']),
        allowLate: optional('明确允许迟交', ['true', 'false'])
      }, output: toolOutput,
      async execute(args, exec) {
        const disabled = disabledPluginResult('campus_submit_bb_assignment');
        if (disabled) return disabled;
        if (!exec.agent || exec.agent.session?.header?.origin === 'subagent') {
          return JSON.stringify({state:'stopped_before_write', message:'请由本人在主对话或校园页确认，未提交。'});
        }
        const ask = conversationApproval(scope, exec);
        const approve = async (p, signal) => (await ask('bb_submit', [
          `账号：${approvalText(p.account)}`,
          `课程 ${p.assignment.courseId} · 作业 ${p.assignment.contentId}：${approvalText(p.assignment.title)}`,
          `截止：${p.dueAt || approvalText(p.dueText.join(' ') || '未注明')}；允许迟交：${p.allowLate ? '是' : '否'}`,
          `附言：${approvalText(p.comment)}`,
          ...p.attachments.map(f => `附件：${approvalText(f.filename)}（${f.sizeBytes} 字节）`),
          p.resubmitEffect.message, ...p.warnings
        ].join('\n'), signal)) === 'approved';
        try {
          const result = await ctx.ustcBb.submitDirect({ ...args, filePaths:args.filePaths.split(/\r?\n/),
            resubmit:args.resubmit === 'true', allowLate:args.allowLate === 'true' }, approve, exec.signal);
          const {state, message, assignment} = result;
          return JSON.stringify(stripFaultAndAttachReport('campus_submit_bb_assignment',
            {state, message, assignment, review:bbResultLink(result)}, observe));
        } catch (error) {
          const stopped = error?.name === 'BbError' || bbAuth(error?.code);
          return JSON.stringify({state:stopped ? 'stopped_before_write' : 'uncertain', review:bbResultLink(),
            message:stopped ? error.message : '未能核实结果，请先到 Blackboard 核对，不要重复提交。'});
        }
      }
    }));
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
      ['campus_submit_library_booking','planId','提交已准备的西区研讨室预约（使用 library_request_booking 返回的 planId）。在对话中核对信息并经本人确认后提交，随后核对官方记录。verified 表示官方回读已核实；reported 表示校方已回复受理但官方记录尚未复查；rejected 表示校方明确拒绝；uncertain 表示未收到明确回执。reported 与 uncertain 都只读核对官方记录，不自动重试或重复提交。',async (args,approve,signal)=>libraryFeedback(await ctx.ustcLibraryBooking.confirm(args,approve,signal))],
      ['campus_submit_hs_library','planId','提交已准备的高新园区图书馆预约或取消请求（使用 hs_library_request_booking 或 hs_library_request_cancel 返回的 planId）。在对话中核对信息并经本人确认后提交，随后核对官方记录。verified 表示官方回读已核实；reported 表示校方已回复受理但官方记录尚未复查；rejected 表示校方明确拒绝；uncertain 表示未收到明确回执。reported 与 uncertain 都只读核对官方记录，不自动重试或重复提交。',async (args,approve,signal)=>ctx.ustcHsLibrary.confirm(args,approve,signal)],
      ['campus_submit_youth_action','planId','提交已准备的二课报名或取消请求（使用 youth_request_enroll 或 youth_request_cancel 返回的 planId）。需填表时由本人在 Ask 输入，禁止向模型提供答案；核对并确认后才提交，随后核对官方记录。verified 表示官方回读已核实；reported 表示校方已回复受理但官方记录尚未复查；rejected 表示校方明确拒绝；uncertain 表示未收到明确回执。reported 与 uncertain 都只读核对官方记录，不自动重试或重复提交。',async (args,approve,signal)=>ctx.ustcYouthActions.confirm(args,approve,signal)]
    ]) {
      scope.tools.register(defineTool({name,description,parameters:{[param]:idParam('准备请求返回的准确编号')},output:toolOutput,
        async execute(args,exec) {
          const disabled = disabledPluginResult(name);
          if (disabled) return disabled;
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
      description: '查看、首次提交或修改本人已报名的二课作品。先用我的二课列表和详情定位活动 ID，不要让用户手抄；多场次、多文件歧义或缺少作品名时先用 DSH Ask 问清，不代填，只用用户指定目录中本人选定的普通文件。mode=view 只读查看已有作品，不触发提交确认；mode=create（省略默认）首次提交，必填作品名和 1–10 个本机文件完整绝对路径，已有作品会被拒绝，须先查看再明确修改；mode=edit 仅在用户明确要求覆盖已有作品时使用，必填作品名，省略 filePaths 表示只改名并保留全部原附件，提供 filePaths 表示用新附件替换全部原附件；核对原附件、最终附件和保留或替换方式，经本人确认后才上传。reported 表示校方已回复受理但官方记录尚未复查；uncertain 表示未收到明确回执；rejected 表示校方明确拒绝。reported 与 uncertain 都仅传 planId 只读核对，不自动重试或重复提交。',
      parameters: {
        mode: optional('操作方式：create 首次提交（省略默认）；view 只查看已有作品；edit 修改已有作品并重新提交。', ['create', 'view', 'edit']),
        itemId: optional('活动 ID；create/view/edit 必填，从我的二课列表和详情定位'),
        worksName: optional('作品名称；create/edit 必填'),
        filePaths: optional('本机文件完整绝对路径，每行一个，最多十个；create 必填；edit 省略表示只改名并保留全部原附件，提供则表示替换全部原附件。不要传目录。'),
        planId: optional('仅用于核对上次提交结果；提供时不得再传 mode、itemId、worksName 或 filePaths')
      }, output: toolOutput,
      async execute(args, exec) {
        const disabled = disabledPluginResult('campus_submit_youth_work');
        if (disabled) return disabled;
        if (!exec.agent || exec.agent.session.header.origin === 'subagent') return JSON.stringify({ state:'unavailable', message:'请在主对话中办理。' });
        if (args.planId !== undefined) {
          if (args.mode !== undefined || args.itemId !== undefined || args.worksName !== undefined || args.filePaths !== undefined) {
            return JSON.stringify({ state: 'invalid', requestSent: false, message: '仅核对状态时只传 planId，不要同时传操作方式、活动或文件参数。' });
          }
        }
        const mode = args.mode === undefined ? 'create' : args.mode;
        if (args.planId === undefined) {
          if (!['create', 'view', 'edit'].includes(mode)) {
            return JSON.stringify({ state: 'invalid', requestSent: false, message: '作品操作无效。' });
          }
          if (mode === 'view' && (args.worksName !== undefined || args.filePaths !== undefined)) {
            return JSON.stringify({ state: 'invalid', requestSent: false, message: '查看作品时只传活动 ID，不要同时传作品名称或文件。' });
          }
          if (mode !== 'view' && (typeof args.worksName !== 'string' || !args.worksName.trim())) {
            return JSON.stringify({ state: 'invalid', requestSent: false, message: '请提供 1–100 字的作品名。' });
          }
          if (mode === 'create' && args.filePaths === undefined) {
            return JSON.stringify({ state: 'invalid', requestSent: false, message: '请提供 1–10 个完整本机文件路径，每行一个。' });
          }
        }
        try {
          let result;
          if (args.planId !== undefined) {
            result = await ctx.ustcYouthActions.workStatus({ planId: args.planId });
          } else {
            const data = mode === 'view'
              ? { itemId: args.itemId, mode }
              : { itemId: args.itemId, mode, worksName: args.worksName, ...(args.filePaths !== undefined ? { filePaths: args.filePaths } : {}) };
            result = await ctx.ustcYouthActions.submitWork(data, conversationApproval(scope,exec), exec.signal);
          }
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
