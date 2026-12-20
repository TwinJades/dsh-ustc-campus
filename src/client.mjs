import React from 'react';
import { parseLocalResultLink } from './result-links.mjs';
import {
  clearPendingCampusResult,
  dispatchCampusResult,
  PANEL_ID,
  registerPanelSelector
} from './client/api.mjs';
import { CampusApp } from './client/CampusApp.jsx';
import { getCampusUiRegistry } from './client/ext-ui.mjs';
import { CampusCapIcon } from './client/icons.jsx';
import {
  CalendarToolCard,
  PlannerToolCard,
  ReceiptToolCard,
  ScheduleToolCard,
  ShuttleToolCard,
  withToolCardBoundary
} from './client/ToolCards.jsx';
import { openFaultDiagnosis } from './client/fault-diagnosis.mjs';

export const inject = ['slots', 'layout', 'sessions', 'uiWorkspace'];

const TOOL_VIEW_COMPONENTS = [
  ['mcp__ustc_campus__calendar_edit', withToolCardBoundary(CalendarToolCard)],
  ['mcp__ustc_campus__calendar_list', withToolCardBoundary(CalendarToolCard)],
  ['campus_save_event', withToolCardBoundary(CalendarToolCard)],
  ['mcp__ustc_campus__school_timetable', withToolCardBoundary(ScheduleToolCard)],
  ['mcp__ustc_campus__school_exams', withToolCardBoundary(ScheduleToolCard)],
  ['mcp__ustc_campus__campus_shuttle', withToolCardBoundary(ShuttleToolCard)],
  ['mcp__ustc_campus__campus_agenda', withToolCardBoundary(PlannerToolCard)],
  ['mcp__ustc_campus__bb_submit_assignment', withToolCardBoundary(ReceiptToolCard)],
  ['mcp__ustc_campus__bb_request_submission', withToolCardBoundary(ReceiptToolCard)],
  ['campus_submit_bb_assignment', withToolCardBoundary(ReceiptToolCard)],
  ['campus_submit_library_booking', withToolCardBoundary(ReceiptToolCard)],
  ['campus_submit_hs_library', withToolCardBoundary(ReceiptToolCard)],
  ['mcp__ustc_campus__youth_request_enroll', withToolCardBoundary(ReceiptToolCard)],
  ['campus_submit_youth_work', withToolCardBoundary(ReceiptToolCard)],
  ['campus_submit_youth_action', withToolCardBoundary(ReceiptToolCard)]
];

function CampusIcon({ size }) {
  return React.createElement(CampusCapIcon, { size });
}

export function apply(ctx) {
  async function openSignup(itemId) {
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(itemId)) throw new Error('活动编号无效');
    const id = await ctx.sessions.create();
    await ctx.sessions.using(id, { source: 'campus-youth-signup' }, async ({binding}) => {
      const text = `请用 youth_request_enroll 准备二课活动 ${itemId} 的报名。若已准备好，请调用 campus_submit_youth_action 让插件通过 Ask 向我收集报名信息并确认，不要代填或另行索要个人信息。取消或结果不明时不要重试。`;
      const result = await binding.session.prompt([{type:'text', text}], 'queue');
      if (!result.ok) throw new Error('未能打开报名会话');
      ctx.uiWorkspace.openSession(id);
    });
  }
  registerPanelSelector((panelId) => ctx.layout?.selectPanel?.(panelId));
  const uiRegistry = getCampusUiRegistry();
  if (typeof ctx.provide === 'function') {
    try { ctx.provide('ustcCampusUI', uiRegistry); } catch { /* ignore if host restricts client provide */ }
  }

  ctx.effect(() => {
    const openLocalLink = (event) => {
      if (event.type === 'auxclick' && event.button !== 1) return;
      const anchor = event.target instanceof Element ? event.target.closest('a[href]') : null;
      const result = anchor && parseLocalResultLink(anchor.href);
      if (!result) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      dispatchCampusResult(result);
    };
    document.addEventListener('click', openLocalLink, true);
    document.addEventListener('auxclick', openLocalLink, true);
    return () => {
      document.removeEventListener('click', openLocalLink, true);
      document.removeEventListener('auxclick', openLocalLink, true);
      clearPendingCampusResult();
      registerPanelSelector(null);
    };
  });

  function CampusPanel(props) {
    return React.createElement(CampusApp, { ...props, openSignup, openFaultDiagnosis: (tool, fault) => openFaultDiagnosis(ctx, tool, fault) });
  }
  ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL_ID }, CampusPanel));
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist',
    id: PANEL_ID,
    order: 25,
    label: () => '校园'
  }, CampusIcon));

  for (const [wireName, CardComponent] of TOOL_VIEW_COMPONENTS) {
    ctx.slots.inject('tool.call.toolview', () =>
      ctx.slots.register({ name: 'tool.call.toolview', key: wireName }, CardComponent)
    );
  }
}
