import React, { useEffect, useId, useState } from 'react';
import { readAcademic } from './school-status.mjs';
import { AcademicAccess } from './SchoolAccountDialog.jsx';
import { MdBadge, MdButton, MdDialog, MdStatusBanner, SafeLink } from './ui.jsx';

const PERSONAL_PLAN_URL = 'https://jw.ustc.edu.cn/for-std/program';
const COURSE_STATES = {
  matched: { label: '已通过', tone: 'success' },
  in_progress: { label: '本学期在修', tone: 'primary' },
  failed: { label: '未通过', tone: 'error' },
  unmatched: { label: '未见修读记录', tone: 'neutral' },
  unknown: { label: '待核对', tone: 'warning' }
};
const PROGRESS_STATES = {
  met: { label: '已达标', tone: 'success' },
  open: { label: '进行中', tone: 'primary' },
  unknown: { label: '需教务核对', tone: 'warning' },
  none: { label: '无量化要求', tone: 'neutral' },
  unavailable: { label: '进度暂不可核对', tone: 'neutral' }
};

const FREE_COURSE_STATES = {
  eligible: { label: '可计入', tone: 'success' },
  pending: { label: '待核对', tone: 'warning' },
  excluded: { label: '不计入', tone: 'neutral' }
};

function usePlanRequest(key, syncStatus) {
  const [snapshot, setSnapshot] = useState(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (key == null) {
      setSnapshot(null);
      return undefined;
    }
    const controller = new AbortController();
    const finish = (result) => {
      if (!controller.signal.aborted) setSnapshot({ key, attempt, ...result });
    };
    readAcademic('plan-read', {}, controller.signal, syncStatus).then(
      value => { if (value) finish({ value }); },
      error => finish({ error: error.message })
    );
    return () => controller.abort();
  }, [key, attempt, syncStatus]);
  const current = snapshot?.key === key && snapshot.attempt === attempt ? snapshot : null;
  return { value: current?.value, error: current?.error, retry: () => setAttempt(n => n + 1) };
}

function CourseRow({ course }) {
  const status = COURSE_STATES[course.match];
  return (
    <li>
      <div>
        <strong>{course.name || course.code}</strong>
        <div className="uc-muted">
          {[course.code, course.required ? '必修' : '选修候选', course.credits != null && `${course.credits} 学分`, ...course.terms].filter(Boolean).join(' · ')}
        </div>
      </div>
      {status && (course.required || course.match !== 'unmatched') ? <MdBadge tone={status.tone}>{status.label}</MdBadge> : null}
    </li>
  );
}

function ModuleRequirements({ module }) {
  const constraints = [
    module.creditsUpperLimit > 0 && `最多 ${module.creditsUpperLimit} 学分`,
    module.courseUpperLimit > 0 && `最多 ${module.courseUpperLimit} 门`
  ].filter(Boolean);
  return constraints.length ? <span className="uc-plan-requirement uc-muted">{constraints.join(' · ')}</span> : null;
}

function requirementText(module) {
  return [
    module.requiredCredits > 0 && `要求 ${module.requiredCredits} 学分`,
    module.requiredCourseCount > 0 && `要求 ${module.requiredCourseCount} 门`,
    module.requiredSubmoduleCount > 0 && `要求 ${module.requiredSubmoduleCount} 个子模块`
  ].filter(Boolean).join(' · ');
}

function progressMetrics(module) {
  const { progress } = module;
  const rows = [];
  if (module.requiredCredits > 0) rows.push({
    key: 'credits',
    value: progress.credits,
    max: module.requiredCredits,
    text: progress.credits == null
      ? `学分进度待核对（要求 ${module.requiredCredits} 学分）`
      : `已修 ${progress.credits}/${module.requiredCredits} 学分`,
    label: `已修 ${progress.credits ?? '未知'} 学分，要求 ${module.requiredCredits} 学分`
  });
  if (module.requiredCourseCount > 0) rows.push({
    key: 'courses',
    value: progress.courses,
    max: module.requiredCourseCount,
    text: progress.courses == null
      ? `门数进度待核对（要求 ${module.requiredCourseCount} 门）`
      : `已修 ${progress.courses}/${module.requiredCourseCount} 门`,
    label: `已修 ${progress.courses ?? '未知'} 门，要求 ${module.requiredCourseCount} 门`
  });
  if (module.requiredSubmoduleCount > 0) rows.push({
    key: 'submodules',
    value: progress.submodules,
    max: module.requiredSubmoduleCount,
    text: progress.submodules == null
      ? `子模块进度待核对（要求 ${module.requiredSubmoduleCount} 个）`
      : `已满足 ${progress.submodules}/${module.requiredSubmoduleCount} 个子模块`,
    label: `已满足 ${progress.submodules ?? '未知'} 个子模块，要求 ${module.requiredSubmoduleCount} 个`
  });
  if (!rows.length) {
    if (progress.credits > 0) rows.push({ key: 'credits', value: null, max: 0, text: `已修 ${progress.credits} 学分（无下限）` });
    if (progress.courses > 0) rows.push({ key: 'courses', value: null, max: 0, text: `已修 ${progress.courses} 门（无下限）` });
  }
  return rows;
}

function ModuleProgress({ module }) {
  const progress = module.progress;
  const requirements = requirementText(module);
  if (!progress) return requirements ? <span className="uc-plan-progress-note uc-muted">{requirements}</span> : null;
  if (progress.state === 'unavailable') {
    return <span className="uc-plan-progress-note uc-muted">{['进度暂不可核对', requirements].filter(Boolean).join(' · ')}</span>;
  }
  if (progress.state === 'unknown' && !module.courses.length && !module.children.length && requirements) {
    return <span className="uc-plan-progress-note uc-muted">已核实 0 项，另有待核对 · {requirements}</span>;
  }
  const shared = progress.reason === 'shared';
  const state = PROGRESS_STATES[progress.state] ?? PROGRESS_STATES.unknown;
  return (
    <span className="uc-plan-progress">
      <MdBadge tone={shared ? 'warning' : state.tone}>{shared ? '归属待核对' : state.label}</MdBadge>
      {progress.state === 'met' ? <span className="uc-plan-progress-basis uc-muted">按课号匹配</span> : null}
      {progressMetrics(module).map(row => (
        <span className="uc-plan-progress-item" key={row.key}>
          <span className="uc-plan-progress-text uc-tabular">{row.text}</span>
          {row.value != null && row.max > 0 ? (
            <progress
              className="uc-plan-progress-bar"
              value={Math.min(row.max, Math.max(0, row.value))}
              max={row.max}
              aria-label={`${module.name}：${row.label}`}
            />
          ) : null}
        </span>
      ))}
    </span>
  );
}

function PlanModules({ modules }) {
  return modules.map((module, index) => (
    <details className="uc-plan-module" key={`${module.name}:${index}`}>
      <summary>
        <strong>{module.name}</strong>
        <ModuleProgress module={module} />
        <ModuleRequirements module={module} />
        {module.note && module.note.length <= 32 ? <span className="uc-muted">{module.note}</span> : null}
      </summary>
      <div className="uc-plan-module-body">
        {module.note?.length > 32 ? <p className="uc-muted">{module.note}</p> : null}
        {module.external ? <p className="uc-muted">此组引用其他培养要求，未列出的课程请到校方页面核对。</p> : null}
        {module.officialCandidates ? (
          <p className="uc-muted">方案未列候选，已按教务处课程目录补入四史课程；学分认定仍以教务审核为准。</p>
        ) : null}
        {module.courses.length ? (
          <>
            {module.courses.some(course => !course.required) ? <p className="uc-muted">选修候选不必全修，按本模块或上一级模块的要求选课。</p> : null}
            <ul className="uc-plan-courses" role="list">
              {module.courses.map((course, i) => <CourseRow key={`${course.code}:${i}`} course={course} />)}
            </ul>
          </>
        ) : null}
        {module.children.length ? <PlanModules modules={module.children} /> : null}
        {!module.children.length && !module.courses.length && !module.note && !module.external ? (
          <p className="uc-muted">该模块没有列出具体课程，请到校方页面核对。</p>
        ) : null}
      </div>
    </details>
  ));
}

function FreeCourseRow({ course }) {
  const status = FREE_COURSE_STATES[course.status] ?? FREE_COURSE_STATES.pending;
  return (
    <li>
      <div>
        <strong>{course.name || course.code}</strong>
        <div className="uc-muted">
          {[course.code, course.credits != null && `${course.credits} 学分`, course.reason].filter(Boolean).join(' · ')}
        </div>
      </div>
      <MdBadge tone={status.tone}>{status.label}</MdBadge>
    </li>
  );
}

function FreeCourseGroup({ title, courses, defaultOpen = false }) {
  const [expanded, setExpanded] = useState(Boolean(defaultOpen));
  if (!courses.length) return null;
  return (
    <details
      className="uc-plan-module"
      open={expanded}
      onToggle={(e) => setExpanded(e.currentTarget.open)}
    >
      <summary>
        <strong>{title}</strong>
        <span className="uc-muted">{courses.length} 门</span>
      </summary>
      <div className="uc-plan-module-body">
        <ul className="uc-plan-courses" role="list">
          {courses.map((course, index) => <FreeCourseRow key={`${course.code}:${index}`} course={course} />)}
        </ul>
      </div>
    </details>
  );
}

function FreeElectives({ freeElectives }) {
  const titleId = useId();
  if (!freeElectives) return null;
  const eligible = freeElectives.courses.filter(course => course.status === 'eligible');
  const pending = freeElectives.courses.filter(course => course.status === 'pending');
  const excluded = freeElectives.courses.filter(course => course.status === 'excluded');
  const verified = freeElectives.verifiedCredits;
  const requirement = freeElectives.requiredCredits;
  const summary = freeElectives.state === 'ok'
    ? `自由选修已核实 ${verified ?? 0} 学分。`
    : verified == null ? '暂时无法核对可计入自由选修的学分。'
      : freeElectives.pendingCount > 0
        ? `已核实 ${verified} 学分，另有 ${freeElectives.pendingCount} 门待核对。`
        : `已核实 ${verified} 学分，模块超出部分待核对。`;
  return (
    <section aria-labelledby={titleId} className="uc-plan-modules">
      <h3 id={titleId} className="uc-section-title">自由选修学分</h3>
      {freeElectives.state === 'unavailable' ? (
        <MdStatusBanner tone="warning">主修成绩暂不可核对，暂时无法核算自由选修学分。</MdStatusBanner>
      ) : (
        <>
          <div className="uc-kpi-grid">
            <div className="uc-kpi-card">
              <span className="uc-kpi-label">已核实可计入学分</span>
              <span className="uc-kpi-value uc-tabular">{verified ?? '—'}</span>
            </div>
            {requirement ? (
              <div className="uc-kpi-card">
                <span className="uc-kpi-label">本年级要求不低于</span>
                <span className="uc-kpi-value uc-tabular">{requirement}</span>
              </div>
            ) : null}
          </div>
          <MdStatusBanner tone={freeElectives.state === 'ok' ? 'info' : 'warning'}>{freeElectives.message ?? summary}</MdStatusBanner>
          <p className="uc-muted">自由选修包含其他可选本科课程、本研贯通课程，以及各模块超出要求的有效学分；普通研究生课程不计入。</p>
          {eligible.length ? <FreeCourseGroup title="可认定的剩余课程" courses={eligible} defaultOpen /> : (
            <p className="uc-muted">暂未发现已核实的自由选修剩余课程。</p>
          )}
          {freeElectives.excessCredits > 0 ? (
            <p className="uc-muted">其中 {freeElectives.excessCredits} 学分来自模块超出要求的有效学分。</p>
          ) : null}
          <FreeCourseGroup title="待核对课程" courses={pending} />
          <FreeCourseGroup title="不计入课程" courses={excluded} />
        </>
      )}
    </section>
  );
}

function PlanProgress({ plan }) {
  const { progress } = plan;
  const titleId = useId();
  return (
    <>
      <div>
        <h3 className="uc-section-title">我的教务培养方案{plan.year ? ` · ${plan.year} 级` : ''}</h3>
      </div>
      <div className="uc-kpi-grid">
        <div className="uc-kpi-card">
          <span className="uc-kpi-label">方案要求总学分</span>
          <span className="uc-kpi-value uc-tabular">{plan.requiredCredits ?? '—'}</span>
        </div>
        {progress.state === 'ok' ? (
          <>
            <div className="uc-kpi-card">
              <span className="uc-kpi-label">主修成绩单已通过学分</span>
              <span className="uc-kpi-value uc-tabular">{progress.passedCredits ?? '—'}</span>
            </div>
          </>
        ) : null}
      </div>
      {progress.state === 'ok' ? (
        <MdStatusBanner>课程状态和模块进度按课号对照成绩单与已选课程。选修候选不等于必修；替代课和学分认定以教务审核为准。</MdStatusBanner>
      ) : (
        <MdStatusBanner tone="warning">暂时无法核对本人主修成绩；下方仍是教务分配给你的方案。</MdStatusBanner>
      )}
      <section aria-labelledby={titleId} className="uc-plan-modules">
        <h3 id={titleId} className="uc-section-title">培养方案模块</h3>
        <PlanModules modules={plan.modules} />
      </section>
      <FreeElectives freeElectives={plan.freeElectives} />
    </>
  );
}

export function TrainingPlanDialog({ open, onClose, schoolStatus, accountVersion, recoveryVersion, onOpenSchoolDialog, onSyncSchoolStatus }) {
  const connected = schoolStatus?.state === 'connected';
  const details = usePlanRequest(open && connected ? `${accountVersion}:${recoveryVersion}` : null, onSyncSchoolStatus);
  const plan = details.value;

  return (
    <MdDialog open={open} onClose={onClose} size="lg" title="培养方案进度"
      footer={<MdButton variant="tonal" onClick={onClose}>关闭</MdButton>}>
      <SafeLink href={PERSONAL_PLAN_URL}>在教务系统核对本人培养方案</SafeLink>
      {!connected ? (
        <AcademicAccess schoolStatus={schoolStatus} onOpenSchoolDialog={onOpenSchoolDialog}>
          登录后自动读取教务分配给你的培养方案，无需选择院系、专业或年级。
        </AcademicAccess>
      ) : details.error || plan?.state === 'unavailable' ? (
        <MdStatusBanner tone="warning" action={<MdButton size="sm" onClick={details.retry}>重试</MdButton>}>
          {details.error || plan?.message || '暂时无法读取本人培养方案，请稍后重试。'}
        </MdStatusBanner>
      ) : plan?.state === 'ok' ? (
        <PlanProgress plan={plan} />
      ) : (
        <div className="uc-plan-summary">
          <span className="uc-muted">正在读取本人培养方案与修读记录…</span>
          <progress className="uc-plan-loading" aria-label="正在读取本人培养方案与修读记录" />
        </div>
      )}
    </MdDialog>
  );
}
