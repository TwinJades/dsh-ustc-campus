import { defineTool } from '@deepseek-ai/dsh-tools';
import { bbResultLink, calendarReceiptLink, localResultLink } from './result-links.mjs';
import { conversationApproval } from './approval.mjs';
import { bbFeedback, libraryFeedback } from './mcp-host.mjs';

export const inject = ['tools', 'ustcCampus', 'ustcBb', 'ustcLibraryBooking', 'ustcHsLibrary', 'ustcYouthActions'];
const date = description => ({ type: 'string', required: true, description });
const optional = description => ({ type: 'string', description });
const toolOutput = { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] };

export function apply(ctx) {
  const campus = ctx.ustcCampus;
  function register(name, description, parameters, run) {
    ctx.tools.register(defineTool({ name, description, parameters, output: toolOutput,
      async execute(args,exec) { return JSON.stringify(await run(args,exec)); },
    }));
  }
  register('campus_agenda', '查询本地校园日历与本地事项（北京时间 YYYY-MM-DD，最多 31 天）；查看示例课表时设 includeDemo 为 true。', {
    from: date('起始日期 YYYY-MM-DD'), through: date('结束日期 YYYY-MM-DD，最多 31 天'),
    includeDemo: { type: 'boolean', description: '仅查看示例课时设为 true' },
  }, args=>({...campus.agenda(args),review:localResultLink({date:args.from})}));
  register('campus_feed', '查询校园公开资讯或活动，返回来源及可复查链接。', {
    source: optional('来源 ID，省略时查询全部'),
    keyword: optional('筛选关键词'), sort: { type: 'string', enum: ['time', 'recommended'], description: '排序方式' },
    interests: { type: 'array', items: { type: 'string' }, description: '用户给出的兴趣关键词' },
    offset: { type: 'number', description: '分页起点，默认 0' },
  }, async ({ offset = 0, ...args }) => {
    await campus.refresh();
    const result = campus.queryFeed(args);
    const from = Math.min(result.items.length, Math.max(0, Math.trunc(offset)));
    const items = result.items.slice(from, from + 25);
    return { ...result, items, total: result.items.length, nextOffset: from + items.length < result.items.length ? from + items.length : null };
  });
  register('campus_materials', '查询也西书架公开课程资料索引，返回原始出处链接与访问方式。传入课号或课程名；多门候选时先让用户选择。',
    { query: date('课号或课程名') }, ({ query }) => campus.lookup(query));
  const withReceipt=(run,args)=>{const result=run(args);const review=calendarReceiptLink(result,args.date);return review?{...result,review}:result;};
  register('campus_save_event', '根据活动 ID 在本地日历中收藏或取消收藏公开活动，并附上返回的 review 链接。',
    { id: date('campus_feed 返回的活动 ID'), action: { type: 'string', enum: ['save', 'remove'], description: '保存（默认）或取消收藏' } }, args=>withReceipt(campus.saveEvent,args));
  register('campus_find_items', '查找本地活动、待办、便笺及已移除项目。',
    {keyword:optional('关键词，可省略')}, campus.findItems);
  register('campus_edit_item', '在本地日历中新建、更新、移除或恢复事项，并附上返回的 review 链接。修改或移除前先查询准确 ID；隐藏导入课表时须传 date。', {
    action:{type:'string',required:true,enum:['create','update','remove','restore'],description:'新建、更新、移除或恢复'},
    id:optional('修改、移除或恢复使用查询返回的准确 ID'),
    kind:{type:'string',enum:['event','task','note'],description:'活动、待办或便笺'},
    title:optional('标题'),date:optional('北京时间 YYYY-MM-DD；隐藏导入事项时必填'),
    startTime:optional('开始 HH:mm'),endTime:optional('结束 HH:mm'),location:optional('地点'),notes:optional('备注'),
    done:{type:'boolean',description:'待办是否完成'},
  }, args=>withReceipt(campus.mutateItem,args));
  ctx.inject(['userQuestions'], scope=>{
    for(const [name,param,description,run] of [
      ['campus_submit_bb','id','提交已选好附件的 Blackboard 作业（使用 bb_request_submission 返回的 id）。在对话中核对附件与目标并经本人确认后提交，随后核对官方记录。',async (args,approve,signal)=>{
        const result=bbFeedback(await ctx.ustcBb.confirm(args,approve,signal));
        return {...result,review:bbResultLink(result)};
      }],
      ['campus_submit_library_booking','planId','提交已准备的西区研讨室预约（使用 library_request_booking 返回的 planId）。在对话中核对信息并经本人确认后提交，随后核对官方记录。',async (args,approve,signal)=>libraryFeedback(await ctx.ustcLibraryBooking.confirm(args,approve,signal))],
      ['campus_submit_hs_library','planId','提交已准备的高新园区图书馆预约或取消请求（使用 hs_library_request_booking 或 hs_library_request_cancel 返回的 planId）。在对话中核对信息并经本人确认后提交，随后核对官方记录。',async (args,approve,signal)=>ctx.ustcHsLibrary.confirm(args,approve,signal)],
      ['campus_submit_youth_action','planId','提交已准备的二课报名或取消请求（使用 youth_request_enroll 或 youth_request_cancel 返回的 planId）。在对话中核对活动信息并经本人确认后提交，随后核对官方记录。',async (args,approve,signal)=>ctx.ustcYouthActions.confirm(args,approve,signal)]
    ]) {
      scope.tools.register(defineTool({name,description,parameters:{[param]:date('准备请求返回的准确编号')},output:toolOutput,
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
