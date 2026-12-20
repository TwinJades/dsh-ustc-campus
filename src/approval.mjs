const questions = {
  bb_submit: '确认上传这些附件并向 Blackboard 提交作业？',
  library: '提交这笔西区图书馆预约？',
  hs_library_book: '提交这笔高新园区图书馆预约？',
  hs_library_cancel: '取消这笔高新园区图书馆预约？',
  youth_enroll: '确认报名这项二课活动？',
  youth_work: '确认上传这些文件并向青春科大提交作品？',
  youth_work_edit: '确认覆盖青春科大已有作品并重新提交？',
  youth_cancel: '确认取消这项二课活动报名？',
  issue_report: '这次操作遇到了问题。你愿意用你的 github向作者提交 issues来报错？我真的很需要你的报错。你的反馈会帮助我迅速改进这个插件。',
  issue_feedback: '你愿意用你的 GitHub 向作者提交这条建议或反馈吗？你的反馈会帮助我改进这个插件。'
};
const yes = '确认提交', no = '不提交';
// A report leaves the machine for a public site, so neither option says "submit".
const reportLabels = ['不发送', '公开发送到 GitHub'];
const editLabels = ['不覆盖', '确认覆盖并重新提交'];
const labels = { issue_report: reportLabels, issue_feedback: reportLabels, youth_work_edit: editLabels };

export function conversationApproval(ctx, exec) {
  const approveAction = async (operation, details, signal) => {
    const {agent}=exec;
    const service=ctx.get('userQuestions');
    if(!agent || !service) return 'unavailable';
    // DSH's workspace mode is not the user's decision on one school action.
    const requiresWritableWorkspace = operation !== 'youth_enroll' && operation !== 'youth_cancel';
    const readOnly=()=>requiresWritableWorkspace && ctx.get('sandboxPolicy')?.resolve({session:agent.session})?.mode==='read-only';
    if(readOnly()) return 'read_only';
    const lifetime=AbortSignal.any([signal ?? new AbortController().signal,AbortSignal.timeout(90_000)]);
    if(lifetime.aborted) return 'unavailable';
    try {
      const [reject, approve] = labels[operation] ?? [no, yes];
      const result=await service.ask({agent,signal:lifetime,questions:[{
        id:operation,question:questions[operation],detail:details.split('\n').map(line=>`    ${line}`).join('\n'),
        options:[{label:reject},{label:approve}],intent:{kind:'approval',approve,reject}
      }]});
      if(lifetime.aborted) return 'unavailable';
      if(readOnly()) return 'read_only';
      const answer=result.answers.length===1?result.answers[0]:null;
      return answer?.id===operation && answer.custom===undefined && answer.selected.length===1 && answer.selected[0]===approve
        ? 'approved' : 'cancelled';
    } catch { return 'unavailable'; }
  };
  // Free text is collected by the native user-question provider, not by the model.
  approveAction.askFields = async (title, fields, signal) => {
    const { agent } = exec;
    const service = ctx.get('userQuestions');
    if (!agent || agent.session?.header?.origin === 'subagent' || !service || signal?.aborted) return null;
    const lifetime = AbortSignal.any([signal ?? new AbortController().signal, AbortSignal.timeout(300_000)]);
    const questions = fields.map(({ label }, i) => ({
      id: `signup_${i}`, header: '二课报名', question: `请填写：${approvalLabel(label)}`,
      detail: `    活动：${approvalText(title)}\n\n仅填写报名所需信息，勿填密码、验证码或密钥。填写后还需核对并确认。`
    }));
    try {
      const { answers } = await service.ask({ agent, signal: lifetime, questions });
      if (lifetime.aborted || !Array.isArray(answers) || answers.length !== questions.length) return null;
      return questions.map(({ id }) => {
        const answer = answers.find(row => row.id === id);
        return answer?.selected?.length === 0 && typeof answer.custom === 'string' ? answer.custom.trim() : '';
      });
    } catch { return null; }
  };
  return approveAction;
}

const escapeBidi = value => String(value ?? '').replace(/[\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g, c=>`\\u${c.charCodeAt(0).toString(16).padStart(4,'0')}`);

// Keep user-provided text within the field it belongs to.
export function approvalText(value) {
  return JSON.stringify(value ?? '').replace(/[\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g, c=>`\\u${c.charCodeAt(0).toString(16).padStart(4,'0')}`);
}

function approvalLabel(value) {
  return escapeBidi(value);
}

export function approvalFailure(decision) {
  if(decision==='cancelled') return '已取消，没有提交。';
  if(decision==='read_only') return '当前对话为只读，没有提交。';
  return '没有收到对话确认，未提交。';
}
