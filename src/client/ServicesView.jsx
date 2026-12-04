import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  addDaysIso,
  campusApi,
  CAMPUSES,
  isWeekendIso,
  shCurrentMinutes,
  shIsoDate
} from './api.mjs';
import {
  AccountIcon,
  BusIcon,
  CalendarIcon,
  ChevronDownIcon,
  ExternalLinkIcon,
  GradeIcon,
  RefreshIcon,
  SwapIcon
} from './icons.jsx';
import {
  MdBadge,
  MdButton,
  MdIconButton,
  MdSegmentedButton,
  MdStatusBanner,
  SafeLink
} from './ui.jsx';

const QUICK_LINKS = [
  {
    title: '也西书架',
    desc: '公开课程资料与往年试卷索引',
    url: 'https://twinjades.github.io/USTC_Study_Materials_Navigation/'
  },
  {
    title: '教务课表系统',
    desc: '官方选课、个人课表与成绩单',
    url: 'https://jw.ustc.edu.cn/for-std/course-table'
  },
  {
    title: 'Blackboard 教学平台',
    desc: '课程课件、公告与作业提交',
    url: 'https://www.bb.ustc.edu.cn/'
  },
  {
    title: '青春科大（第二课堂）',
    desc: '二课活动报名、学时与志愿记录',
    url: 'https://young.ustc.edu.cn/login/sc-wisdom-group-learning/'
  },
  {
    title: '西区图书馆空间预约',
    desc: '西区研讨室与学习空间预约',
    url: 'https://ic.lib.ustc.edu.cn/'
  },
  {
    title: '高新园区图书馆预约',
    desc: '高新图书馆研讨室与座位预约',
    url: 'https://hs.lib.ustc.edu.cn/'
  }
];

function formatCountdown(diffMin) {
  if (diffMin <= 0) return '即将发车';
  if (diffMin < 60) return `${diffMin} 分钟后`;
  const h = Math.floor(diffMin / 60);
  const m = diffMin % 60;
  return m ? `${h} 小时 ${m} 分钟后` : `${h} 小时后`;
}

export function ServicesView({ active, accountVersion, schoolStatus, onOpenSchoolDialog }) {
  return (
    <div className="uc-page-container">
      <div className="uc-services-grid">
        <div className="uc-col-span-12">
          <ShuttleSection active={active} />
        </div>
        <div className="uc-col-span-6">
          <GradesSection
            active={active}
            accountVersion={accountVersion}
            schoolStatus={schoolStatus}
            onOpenSchoolDialog={onOpenSchoolDialog}
          />
        </div>
        <div className="uc-col-span-6">
          <ExamsSection
            active={active}
            accountVersion={accountVersion}
            schoolStatus={schoolStatus}
            onOpenSchoolDialog={onOpenSchoolDialog}
          />
        </div>
        <div className="uc-col-span-12">
          <QuickLinksSection />
        </div>
      </div>
    </div>
  );
}

function ShuttleSection({ active }) {
  const [fromCampus, setFromCampus] = useState('东区');
  const [toCampus, setToCampus] = useState('西区');
  const [date, setDate] = useState(() => shIsoDate());
  const [scheduleType, setScheduleType] = useState(() => (isWeekendIso(shIsoDate()) ? 'holiday' : 'workday'));
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [nowMin, setNowMin] = useState(() => shCurrentMinutes());

  useEffect(() => {
    const t = setInterval(() => setNowMin(shCurrentMinutes()), 30_000);
    return () => clearInterval(t);
  }, []);

  const queryShuttle = useCallback(async () => {
    if (fromCampus === toCampus) {
      setData(null);
      setErrorMsg('起点和终点不能是同一校区');
      return;
    }
    setLoading(true);
    setErrorMsg('');
    try {
      const res = await campusApi('campus-shuttle', {
        fromCampus,
        toCampus,
        date,
        scheduleType
      });
      setData(res);
    } catch (err) {
      setErrorMsg(err.message);
    } finally {
      setLoading(false);
    }
  }, [fromCampus, toCampus, date, scheduleType]);

  useEffect(() => {
    if (active) void queryShuttle();
  }, [active, queryShuttle]);

  const isToday = date === shIsoDate();
  const nextDeparture = useMemo(() => {
    if (!isToday || !data?.departures?.length) return null;
    return data.departures.find((d) => d.minutes >= nowMin) ?? null;
  }, [isToday, data?.departures, nowMin]);

  const handleSwap = () => {
    setFromCampus(toCampus);
    setToCampus(fromCampus);
  };

  return (
    <section className="uc-surface-card" aria-label="校园班车速查">
      <div className="uc-section-head">
        <h2 className="uc-section-title">
          <BusIcon size={20} />
          <span>校园班车速查</span>
        </h2>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          {data?.source?.url ? <SafeLink href={data.source.url}>官方时刻表</SafeLink> : null}
          <MdIconButton label="刷新班车时刻" disabled={loading} onClick={() => void queryShuttle()}>
            <RefreshIcon size={17} />
          </MdIconButton>
        </div>
      </div>

      <div className="uc-shuttle-controls">
        <label className="uc-field" style={{ minWidth: 132 }}>
          <span className="uc-field-label">出发校区</span>
          <select className="uc-select" value={fromCampus} onChange={(e) => setFromCampus(e.target.value)}>
            {CAMPUSES.map((c) => <option key={c} value={c}>{c}</option>)}
          </select>
        </label>

        <MdIconButton label="对调起点和终点" variant="tonal" onClick={handleSwap}>
          <SwapIcon size={18} />
        </MdIconButton>

        <label className="uc-field" style={{ minWidth: 132 }}>
          <span className="uc-field-label">目的校区</span>
          <select className="uc-select" value={toCampus} onChange={(e) => setToCampus(e.target.value)}>
            {CAMPUSES.map((c) => <option key={c} value={c}>{c}</option>)}
          </select>
        </label>

        <label className="uc-field" style={{ minWidth: 146 }}>
          <span className="uc-field-label">乘车日期</span>
          <input
            type="date"
            className="uc-input"
            value={date}
            onChange={(e) => {
              const next = e.target.value;
              setDate(next);
              if (/^\d{4}-\d{2}-\d{2}$/.test(next)) {
                setScheduleType(isWeekendIso(next) ? 'holiday' : 'workday');
              }
            }}
          />
        </label>

        <div className="uc-field">
          <span className="uc-field-label">运行时刻表</span>
          <MdSegmentedButton
            ariaLabel="班车运行类型"
            value={scheduleType}
            onChange={setScheduleType}
            options={[
              { value: 'workday', label: '工作日' },
              { value: 'holiday', label: '节假日' }
            ]}
          />
        </div>
      </div>

      {errorMsg ? <MdStatusBanner tone="error">{errorMsg}</MdStatusBanner> : null}

      {data?.transferNotice ? (
        <div style={{ marginBottom: 10 }}>
          <MdStatusBanner tone="info">{data.transferNotice}</MdStatusBanner>
        </div>
      ) : null}

      {data?.warnings?.length ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginBottom: 10 }}>
          {data.warnings.map((w, idx) => (
            <MdStatusBanner key={idx} tone="warning">{w.message ?? String(w)}</MdStatusBanner>
          ))}
        </div>
      ) : null}

      {/* Next Departure Highlight */}
      {data?.state === 'ok' && isToday ? (
        <div className="uc-shuttle-next-card">
          <div>
            <div style={{ fontSize: 'var(--md-sys-typescale-label-medium-size)', opacity: 0.85 }}>
              {nextDeparture ? '最近可乘班次' : '今日班次状态'}
            </div>
            <div className="uc-shuttle-next-time uc-tabular">
              {nextDeparture ? nextDeparture.time : '今日已无后续班次'}
            </div>
            {nextDeparture ? (
              <div style={{ fontSize: 'var(--md-sys-typescale-body-small-size)', marginTop: 2 }}>
                {nextDeparture.route}
                {nextDeparture.note ? ` · ${nextDeparture.note}` : ''}
              </div>
            ) : null}
          </div>
          {nextDeparture ? (
            <MdBadge tone="primary" className="uc-tabular">
              {formatCountdown(nextDeparture.minutes - nowMin)}
            </MdBadge>
          ) : null}
        </div>
      ) : null}

      {loading && !data ? (
        <div className="uc-tool-progress"><div className="uc-tool-progress-bar" /></div>
      ) : null}

      {data && data.state !== 'ok' ? (
        <MdStatusBanner tone={data.state === 'unavailable' ? 'error' : 'info'}>
          {data.message ?? '暂无匹配班次'}
        </MdStatusBanner>
      ) : null}

      {data?.state === 'ok' && data.routes?.length ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          {data.routes.map((route) => (
            <div key={route.id} className="uc-surface-card--outlined uc-surface-card" style={{ padding: 14 }}>
              <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginBottom: 10 }}>
                <strong style={{ fontSize: 'var(--md-sys-typescale-title-small-size)' }}>
                  {route.stops.join(' → ')}
                </strong>
                <div className="uc-chip-row">
                  {route.destinationIsIntermediate ? <MdBadge tone="neutral">经停到达</MdBadge> : null}
                  {route.originIsPassThrough ? <MdBadge tone="warning">始发站发车时刻</MdBadge> : null}
                  <MdBadge tone="secondary" className="uc-tabular">{route.departures.length} 班</MdBadge>
                </div>
              </div>
              <div className="uc-time-pills">
                {route.departures.map((dep, idx) => {
                  const isPast = isToday && dep.minutes < nowMin;
                  const isNext = nextDeparture && dep.time === nextDeparture.time && route.stops.join(' → ') === nextDeparture.route;
                  const pillClass = [
                    'uc-time-pill uc-tabular',
                    isPast ? 'uc-time-pill--past' : '',
                    isNext ? 'uc-time-pill--next' : ''
                  ].filter(Boolean).join(' ');
                  const titleParts = [
                    dep.publicBus ? '# 公交/接驳车' : null,
                    dep.note,
                    dep.stopTimes ? Object.entries(dep.stopTimes).map(([k, v]) => `${k} ${v}`).join(' · ') : null
                  ].filter(Boolean);
                  return (
                    <span key={`${dep.time}-${idx}`} className={pillClass} title={titleParts.join(' | ')}>
                      {dep.time}
                      {dep.publicBus ? '#' : ''}
                      {dep.saturdayOnly ? ' (仅周六)' : ''}
                    </span>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      ) : null}
    </section>
  );
}

function GradesSection({ active, accountVersion, schoolStatus, onOpenSchoolDialog }) {
  const [termsData, setTermsData] = useState(null);
  const [semesterId, setSemesterId] = useState('0');
  const [trainTypeId, setTrainTypeId] = useState('');
  const [gradeData, setGradeData] = useState(null);
  const [showDetails, setShowDetails] = useState(false);
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [notConnected, setNotConnected] = useState(false);

  const isConnected = schoolStatus?.state === 'connected';

  const loadTermsAndGrades = useCallback(async (withDetails = showDetails, selSem = semesterId, selType = trainTypeId) => {
    setLoading(true);
    setErrorMsg('');
    setNotConnected(false);
    try {
      let currentTerms = termsData;
      if (!currentTerms) {
        currentTerms = await campusApi('grade-terms');
        setTermsData(currentTerms);
      }
      const effectiveType = selType || (currentTerms?.defaultTrainTypeId != null ? String(currentTerms.defaultTrainTypeId) : '');
      if (!selType && effectiveType) setTrainTypeId(effectiveType);

      const res = await campusApi('grade-read', {
        semesterId: Number(selSem) || 0,
        ...(effectiveType ? { trainTypeId: Number(effectiveType) } : {}),
        includeDetails: withDetails
      });
      setGradeData(res);
    } catch (err) {
      if (/登录学校账号|未连接|已失效|SCHOOL_NOT_CONNECTED/.test(err.message)) {
        setNotConnected(true);
      } else {
        setErrorMsg(err.message);
      }
    } finally {
      setLoading(false);
    }
  }, [termsData, showDetails, semesterId, trainTypeId]);

  useEffect(() => {
    setTermsData(null);
    setGradeData(null);
  }, [accountVersion]);

  useEffect(() => {
    if (!active) return;
    if (!isConnected) {
      setNotConnected(true);
      return;
    }
    void loadTermsAndGrades();
  }, [active, isConnected, accountVersion]); // eslint-disable-line react-hooks/exhaustive-deps

  const handleFilterChange = (nextSem, nextType, nextDetails) => {
    setSemesterId(nextSem);
    setTrainTypeId(nextType);
    setShowDetails(nextDetails);
    if (isConnected) {
      void loadTermsAndGrades(nextDetails, nextSem, nextType);
    }
  };

  return (
    <section className="uc-surface-card" aria-label="成绩与学分概览" style={{ height: '100%' }}>
      <div className="uc-section-head">
        <h2 className="uc-section-title">
          <GradeIcon size={20} />
          <span>成绩与绩点</span>
        </h2>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <SafeLink href="https://jw.ustc.edu.cn/for-std/grade/sheet">教务成绩单</SafeLink>
          {isConnected ? (
            <MdIconButton label="刷新成绩" disabled={loading} onClick={() => void loadTermsAndGrades()}>
              <RefreshIcon size={17} />
            </MdIconButton>
          ) : null}
        </div>
      </div>

      {notConnected || !isConnected ? (
        <div className="uc-empty-state">
          <AccountIcon size={28} />
          <span>登录学校账号后可查看总 GPA、学分汇总与各学期成绩</span>
          <MdButton variant="tonal" size="sm" onClick={onOpenSchoolDialog}>
            登录学校账号
          </MdButton>
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
            <select
              aria-label="选择学期"
              className="uc-select"
              style={{ flex: 1, minWidth: 160 }}
              value={semesterId}
              onChange={(e) => handleFilterChange(e.target.value, trainTypeId, showDetails)}
            >
              <option value="0">全部学期汇总</option>
              {(termsData?.semesters ?? []).map((s) => (
                <option key={s.id} value={String(s.id)}>{s.name}</option>
              ))}
            </select>

            {(termsData?.types?.length ?? 0) > 1 ? (
              <select
                aria-label="修读类型"
                className="uc-select"
                style={{ width: 'auto', minWidth: 120 }}
                value={trainTypeId}
                onChange={(e) => handleFilterChange(semesterId, e.target.value, showDetails)}
              >
                {termsData.types.map((t) => (
                  <option key={t.id} value={String(t.id)}>{t.name}</option>
                ))}
              </select>
            ) : null}
          </div>

          {errorMsg ? <MdStatusBanner tone="error">{errorMsg}</MdStatusBanner> : null}
          {loading && !gradeData ? <div className="uc-tool-progress"><div className="uc-tool-progress-bar" /></div> : null}

          {gradeData?.overview ? (
            <div className="uc-kpi-grid">
              <div className="uc-kpi-card">
                <span className="uc-kpi-label">GPA</span>
                <span className="uc-kpi-value uc-tabular">{gradeData.overview.gpa ?? '—'}</span>
              </div>
              <div className="uc-kpi-card">
                <span className="uc-kpi-label">已通过学分</span>
                <span className="uc-kpi-value uc-tabular">{gradeData.overview.passedCredits ?? '—'}</span>
              </div>
              <div className="uc-kpi-card">
                <span className="uc-kpi-label">加权均分</span>
                <span className="uc-kpi-value uc-tabular">{gradeData.overview.weightedScore ?? '—'}</span>
              </div>
              <div className="uc-kpi-card">
                <span className="uc-kpi-label">课程数</span>
                <span className="uc-kpi-value uc-tabular">{gradeData.totalInScope ?? 0}</span>
              </div>
            </div>
          ) : null}

          {gradeData ? (
            <div>
              <MdButton
                variant="outlined"
                size="sm"
                icon={<ChevronDownIcon size={15} />}
                disabled={loading}
                onClick={() => handleFilterChange(semesterId, trainTypeId, !showDetails)}
              >
                {showDetails ? '收起课程明细' : `查看课程明细（${gradeData.totalInScope ?? 0} 门）`}
              </MdButton>
            </div>
          ) : null}

          {showDetails && gradeData?.grades?.length ? (
            <div className="uc-table-wrap" style={{ maxHeight: 320, overflowY: 'auto' }}>
              <table className="uc-table">
                <thead>
                  <tr>
                    <th>课程</th>
                    <th>学分</th>
                    <th>成绩</th>
                    <th>绩点</th>
                  </tr>
                </thead>
                <tbody>
                  {gradeData.grades.map((g, i) => (
                    <tr key={`${g.courseCode}-${g.classCode}-${i}`}>
                      <td>
                        <div style={{ fontWeight: 500 }}>{g.courseName || g.courseCode}</div>
                        <div className="uc-muted" style={{ fontSize: 'var(--md-sys-typescale-label-small-size)' }}>
                          {g.semesterName}
                        </div>
                      </td>
                      <td className="uc-tabular">{g.credits ?? '—'}</td>
                      <td className="uc-tabular">{g.visible === false ? '未公开' : (g.score ?? '—')}</td>
                      <td className="uc-tabular">{g.visible === false ? '—' : (g.gradePoint ?? '—')}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
        </div>
      )}
    </section>
  );
}

function ExamsSection({ active, accountVersion, schoolStatus, onOpenSchoolDialog }) {
  const [examsData, setExamsData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [notConnected, setNotConnected] = useState(false);

  const isConnected = schoolStatus?.state === 'connected';

  const loadExams = useCallback(async () => {
    const today = shIsoDate();
    setLoading(true);
    setErrorMsg('');
    setNotConnected(false);
    try {
      const res = await campusApi('school-exams', {
        from: today,
        through: addDaysIso(today, 180)
      });
      setExamsData(res);
    } catch (err) {
      if (/登录学校账号|未连接|已失效|SCHOOL_NOT_CONNECTED/.test(err.message)) {
        setNotConnected(true);
      } else {
        setErrorMsg(err.message);
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    setExamsData(null);
  }, [accountVersion]);

  useEffect(() => {
    if (!active) return;
    if (!isConnected) {
      setNotConnected(true);
      return;
    }
    void loadExams();
  }, [active, isConnected, accountVersion, loadExams]);

  return (
    <section className="uc-surface-card" aria-label="近期考试安排" style={{ height: '100%' }}>
      <div className="uc-section-head">
        <h2 className="uc-section-title">
          <CalendarIcon size={20} />
          <span>近期考试安排</span>
        </h2>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <SafeLink href="https://jw.ustc.edu.cn/for-std/exam-arrange">教务考试页</SafeLink>
          {isConnected ? (
            <MdIconButton label="刷新考试安排" disabled={loading} onClick={() => void loadExams()}>
              <RefreshIcon size={17} />
            </MdIconButton>
          ) : null}
        </div>
      </div>

      {notConnected || !isConnected ? (
        <div className="uc-empty-state">
          <AccountIcon size={28} />
          <span>登录学校账号后可查看近期已公布的考试时间与考场号</span>
          <MdButton variant="tonal" size="sm" onClick={onOpenSchoolDialog}>
            登录学校账号
          </MdButton>
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {errorMsg ? <MdStatusBanner tone="error">{errorMsg}</MdStatusBanner> : null}
          {loading && !examsData ? <div className="uc-tool-progress"><div className="uc-tool-progress-bar" /></div> : null}

          {examsData?.warnings?.length ? (
            examsData.warnings.map((w, i) => (
              <MdStatusBanner key={i} tone="warning">{w}</MdStatusBanner>
            ))
          ) : null}

          {examsData && (!examsData.entries || examsData.entries.length === 0) ? (
            <div className="uc-empty-state">
              <span>未来 180 天内暂无已公布具体时间的考试安排</span>
            </div>
          ) : null}

          {examsData?.entries?.length ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8, maxHeight: 360, overflowY: 'auto' }}>
              {examsData.entries.map((exam, idx) => (
                <div key={`${exam.title}-${exam.date}-${idx}`} className="uc-tool-item">
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
                      <strong style={{ fontSize: 'var(--md-sys-typescale-title-small-size)' }}>
                        {exam.title}
                      </strong>
                      {exam.examType ? <MdBadge tone="error">{exam.examType}</MdBadge> : null}
                    </div>
                    <div className="uc-muted uc-tabular" style={{ fontSize: 'var(--md-sys-typescale-body-small-size)', marginTop: 3 }}>
                      {[
                        exam.date,
                        exam.startTime ? (exam.endTime ? `${exam.startTime}–${exam.endTime}` : exam.startTime) : null,
                        exam.location
                      ].filter(Boolean).join(' · ')}
                    </div>
                    {exam.note ? (
                      <div className="uc-muted" style={{ fontSize: 'var(--md-sys-typescale-label-small-size)', marginTop: 2 }}>
                        {exam.note}
                      </div>
                    ) : null}
                  </div>
                </div>
              ))}
            </div>
          ) : null}
        </div>
      )}
    </section>
  );
}

function QuickLinksSection() {
  return (
    <section className="uc-surface-card" aria-label="校内常用直达">
      <div className="uc-section-head">
        <h2 className="uc-section-title">校内常用直达</h2>
      </div>
      <div className="uc-quick-links">
        {QUICK_LINKS.map((item) => (
          <a
            key={item.url}
            href={item.url}
            target="_blank"
            rel="noopener noreferrer"
            className="uc-quick-link-card"
          >
            <div style={{ minWidth: 0 }}>
              <div style={{ fontWeight: 600, fontSize: 'var(--md-sys-typescale-title-small-size)' }}>
                {item.title}
              </div>
              <div className="uc-muted" style={{ fontSize: 'var(--md-sys-typescale-body-small-size)', marginTop: 2 }}>
                {item.desc}
              </div>
            </div>
            <ExternalLinkIcon size={16} />
          </a>
        ))}
      </div>
    </section>
  );
}
