import { defineTool } from '@deepseek-ai/dsh-tools';
import { bbResultLink, calendarReceiptLink } from './result-links.mjs';
import { conversationApproval } from './approval.mjs';
import { bbFeedback, libraryFeedback } from './mcp-host.mjs';

export const inject = ['tools', 'ustcCampus', 'ustcBb', 'ustcLibraryBooking', 'ustcHsLibrary', 'ustcYouthActions'];
const idParam = description => ({ type: 'string', required: true, description });
const toolOutput = { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] };

export function apply(ctx) {
  const campus = ctx.ustcCampus;
  function register(name, description, parameters, run) {
    ctx.tools.register(defineTool({ name, description, parameters, output: toolOutput,
      async execute(args,exec) { return JSON.stringify(await run(args,exec)); },
    }));
  }
  const withReceipt=(run,args)=>{const result=run(args);const review=calendarReceiptLink(result,args.date);return review?{...result,review}:result;};
  register('campus_save_event', '根据公开活动 ID 在本地日历中收藏或取消收藏活动，并附上返回的 review 链接。',
    { id: idParam('campus_public_search 返回的活动 ID'), action: { type: 'string', enum: ['save', 'remove'], description: '保存（默认）或取消收藏' } }, args=>withReceipt(campus.saveEvent,args));
  ctx.inject(['userQuestions'], scope=>{
    for(const [name,param,description,run] of [
      ['campus_submit_bb','id','提交已在校园页选好附件的 Blackboard 作业（使用 bb_request_submission 返回的 id）。在对话中确认后再提交并核对官方回执。',async (args,approve,signal)=>{
        const result=bbFeedback(await ctx.ustcBb.confirm(args,approve,signal));
        return {...result,review:bbResultLink(result)};
      }],
      ['campus_submit_library_booking','planId','提交已准备的西区研讨室预约（使用 library_request_booking 返回的 planId）。在对话中核对信息并经本人确认后提交，随后核对官方记录。',async (args,approve,signal)=>libraryFeedback(await ctx.ustcLibraryBooking.confirm(args,approve,signal))],
      ['campus_submit_hs_library','planId','提交已准备的高新园区图书馆预约或取消请求（使用 hs_library_request_booking 或 hs_library_request_cancel 返回的 planId）。在对话中核对信息并经本人确认后提交，随后核对官方记录。',async (args,approve,signal)=>ctx.ustcHsLibrary.confirm(args,approve,signal)],
      ['campus_submit_youth_action','planId','提交已准备的二课报名或取消请求（使用 youth_request_enroll 或 youth_request_cancel 返回的 planId）。在对话中核对活动信息并经本人确认后提交，随后核对官方记录。',async (args,approve,signal)=>ctx.ustcYouthActions.confirm(args,approve,signal)]
    ]) {
      scope.tools.register(defineTool({name,description,parameters:{[param]:idParam('准备请求返回的准确编号')},output:toolOutput,
        async execute(args,exec) {
          if(!exec.agent || exec.agent.session.header.origin==='subagent') return JSON.stringify({state:'unavailable',message:'请在主对话中提交。'});
          try { return JSON.stringify(await run(args,conversationApproval(scope,exec),exec.signal)); }
          catch(error) {
            if(error?.name==='BbError' || error?.name==='CampusInputError') return JSON.stringify({state:'incomplete',message:error.message});
            throw error;
          }
        }
      }));
    }
  });
}
