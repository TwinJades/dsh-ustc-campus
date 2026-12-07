import React, { useCallback, useEffect, useState } from 'react';
import { campusApi } from './api.mjs';
import { CloseIcon } from './icons.jsx';
import { MdBadge, MdButton, MdChip, MdDialog, MdStatusBanner } from './ui.jsx';

const DEGREE_OPTIONS = [
  { value: '', label: '未指定（跟随自动/不限）' },
  { value: 'undergrad', label: '本科生' },
  { value: 'master', label: '硕士研究生' },
  { value: 'phd', label: '博士研究生' }
];

const DEGREE_LABELS = Object.freeze({
  undergrad: '本科生',
  master: '硕士',
  phd: '博士'
});

const FOCUS_STAGE_OPTIONS = [
  { value: 'course_credits', label: '选课与学分' },
  { value: 'youth_credits', label: '二课五育' },
  { value: 'research_competition', label: '科研与竞赛' },
  { value: 'grad_admission', label: '升学与保研' },
  { value: 'abroad', label: '出国交流' },
  { value: 'career', label: '实习就业' }
];

const COMMON_COLLEGES = [
  '少年班学院',
  '数学科学学院',
  '物理学院',
  '化学与材料科学学院',
  '生命科学与医学部',
  '工程科学学院',
  '信息科学技术学院',
  '计算机科学与技术学院',
  '网络空间安全学院',
  '人工智能与数据科学学院',
  '地球和空间科学学院',
  '管理学院',
  '公共事务学院',
  '人文与社会科学学院',
  '环境科学与工程系',
  '微电子学院',
  '软件学院'
];

const GRADE_YEARS = [2027, 2026, 2025, 2024, 2023, 2022, 2021, 2020, 2019, 2018];

function formatIdentitySummary(fields) {
  if (!fields) return '';
  const parts = [];
  if (fields.colleges?.length) parts.push(fields.colleges.join('、'));
  if (fields.major) parts.push(fields.major);
  if (fields.gradeYear) parts.push(`${fields.gradeYear}级`);
  if (fields.degreeLevel) parts.push(DEGREE_LABELS[fields.degreeLevel] ?? fields.degreeLevel);
  if (fields.hasMinor) parts.push('含辅修/双学位');
  if (fields.campusZones?.length) {
    parts.push(fields.campusZones.map((z) => (z === 'gaoxin' ? '高新园区' : '本部')).join(' / '));
  }
  return parts.join(' · ');
}

function hasManualOverride(manual) {
  if (!manual) return false;
  return Boolean(
    manual.degreeLevel
    || manual.gradeYear !== null
    || manual.colleges?.length
    || manual.major
    || manual.hasMinor
    || manual.campusZones?.length
    || manual.focusStages?.length
  );
}

export function FeedProfileDialog({
  open,
  onClose,
  localInterests = [],
  onUpdateInterests,
  onProfileChanged,
  onShowSnackbar
}) {
  const [profile, setProfile] = useState(null);
  const [tags, setTags] = useState(localInterests);
  const [newTag, setNewTag] = useState('');
  const [customCollege, setCustomCollege] = useState('');
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [confirmResetOpen, setConfirmResetOpen] = useState(false);
  const [confirmError, setConfirmError] = useState('');

  const loadProfile = useCallback(async () => {
    setErrorMsg('');
    try {
      const data = await campusApi('feed-profile');
      setProfile(data);
      const merged = Array.from(new Set([...(data?.pinnedInterests ?? []), ...localInterests]));
      setTags(merged);
    } catch (err) {
      setErrorMsg(err.message);
    }
  }, [localInterests]);

  useEffect(() => {
    if (open) void loadProfile();
  }, [open, loadProfile]);

  const updateIdentity = async (payload, message) => {
    setBusy(true);
    setErrorMsg('');
    try {
      const res = await campusApi('feed-profile-identity', payload);
      setProfile(res?.profile ?? null);
      onProfileChanged?.();
      if (message) onShowSnackbar?.({ message });
    } catch (err) {
      setErrorMsg(err.message);
    } finally {
      setBusy(false);
    }
  };

  const persistTags = async (nextTags) => {
    setBusy(true);
    setErrorMsg('');
    try {
      const res = await campusApi('feed-feedback', { action: 'set_interests', interests: nextTags });
      const saved = res?.pinnedInterests ?? nextTags;
      setTags(saved);
      onUpdateInterests?.(saved);
      onProfileChanged?.();
    } catch (err) {
      setErrorMsg(err.message);
    } finally {
      setBusy(false);
    }
  };

  const handleAddTag = (e) => {
    e.preventDefault();
    const cleaned = newTag.trim();
    if (!cleaned) return;
    if (!tags.some((t) => t.toLowerCase() === cleaned.toLowerCase())) {
      const next = [...tags, cleaned].slice(0, 24);
      setNewTag('');
      void persistTags(next);
    } else {
      setNewTag('');
    }
  };

  const handleUnmute = async (action, key, value) => {
    setBusy(true);
    setErrorMsg('');
    try {
      await campusApi('feed-feedback', { action, [key]: value });
      await loadProfile();
      onProfileChanged?.();
    } catch (err) {
      setErrorMsg(err.message);
    } finally {
      setBusy(false);
    }
  };

  const handleUndoTune = async (adjustmentId) => {
    setBusy(true);
    setErrorMsg('');
    try {
      await campusApi('feed-tune', { action: 'undo', adjustmentId });
      await loadProfile();
      onProfileChanged?.();
      onShowSnackbar?.({ message: '已撤销该话题微调' });
    } catch (err) {
      setErrorMsg(err.message);
    } finally {
      setBusy(false);
    }
  };

  // Opening this confirmation is local only; the clearing RPC is sent by 清除 below.
  const handleResetRequest = () => {
    setConfirmError('');
    setConfirmResetOpen(true);
  };

  const handleResetConfirm = async () => {
    setBusy(true);
    setConfirmError('');
    try {
      const res = await campusApi('feed-feedback', { action: 'reset', confirm: true });
      setProfile(res?.profile ?? null);
      setTags([]);
      onUpdateInterests?.([]);
      onProfileChanged?.();
      setConfirmResetOpen(false);
      onShowSnackbar?.({ message: '已清除本地推荐偏好画像与识别到的身份' });
    } catch (err) {
      setConfirmError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const handleResumeAutoIdentity = async () => {
    await updateIdentity({ autoEnabled: true }, '已恢复自动识别身份');
  };

  const identity = profile?.identity;
  const manual = identity?.manual ?? {
    degreeLevel: null,
    gradeYear: null,
    colleges: [],
    major: null,
    hasMinor: false,
    campusZones: [],
    focusStages: []
  };
  const autoSummary = identity?.autoEnabled && identity?.auto ? formatIdentitySummary(identity.auto) : '';
  const sourceLabelOf = (id) => profile?.sourceLabels?.[id] ?? id;

  const toggleManualZone = (zone) => {
    const current = manual.campusZones ?? [];
    const next = current.includes(zone) ? current.filter((z) => z !== zone) : [...current, zone];
    void updateIdentity({ manual: { campusZones: next } });
  };

  const toggleManualStage = (stage) => {
    const current = manual.focusStages ?? [];
    const next = current.includes(stage) ? current.filter((s) => s !== stage) : [...current, stage];
    void updateIdentity({ manual: { focusStages: next } });
  };

  const toggleManualCollege = (college) => {
    const cleaned = college.trim().slice(0, 80);
    if (!cleaned) return;
    const current = manual.colleges ?? [];
    const next = current.includes(cleaned)
      ? current.filter((c) => c !== cleaned)
      : [...current, cleaned].slice(0, 8);
    void updateIdentity({ manual: { colleges: next } });
  };

  return (
    <MdDialog
      open={open}
      onClose={onClose}
      size="lg"
      title="兴趣偏好与本地推荐画像"
      footer={(
        <>
          <MdButton
            variant="text"
            disabled={busy}
            style={{ color: 'var(--md-sys-color-error)', marginInlineEnd: 'auto' }}
            onClick={handleResetRequest}
          >
            清除画像
          </MdButton>
          <MdButton variant="tonal" onClick={onClose}>完成</MdButton>
        </>
      )}
    >
      <p className="uc-muted" style={{ margin: 0 }}>
        所有校园身份与推荐特征均保存在本机，用于为你排序校园资讯与 NotifAI 通知，绝不外发。
      </p>

      {errorMsg ? <MdStatusBanner tone="error">{errorMsg}</MdStatusBanner> : null}

      {/* Section 1: Campus Identity */}
      <div className="uc-identity-card">
        <div className="uc-account-row uc-account-row--spread">
          <strong style={{ fontSize: 'var(--md-sys-typescale-title-small-size)' }}>我的校园身份</strong>
          {hasManualOverride(manual) ? (
            <MdButton
              variant="text"
              size="sm"
              disabled={busy}
              onClick={() => void updateIdentity({ resetManual: true }, '已清除手动身份覆盖')}
            >
              清除手动覆盖
            </MdButton>
          ) : null}
        </div>

        {autoSummary ? (
          <div style={{ fontSize: 'var(--md-sys-typescale-body-small-size)' }}>
            <span>已从本机教务/校务自动识别：{autoSummary}</span>
            {identity.auto?.youthGapModules?.length ? (
              <span className="uc-muted"> · 五育缺口：{identity.auto.youthGapModules.join('、')}</span>
            ) : null}
            {identity.autoSources?.length ? (
              <div className="uc-muted" style={{ marginTop: 2 }}>
                来源：{identity.autoSources.join('、')}（仅脱敏粗粒度标签）
              </div>
            ) : null}
          </div>
        ) : (
          <div className="uc-muted" style={{ fontSize: 'var(--md-sys-typescale-body-small-size)' }}>
            {identity?.autoEnabled === false
              ? '自动身份识别已暂停，可手动填写或在下方恢复。'
              : '未登录校务或暂无自动识别结果时，可直接手动设置以下选项（手动设置优先覆盖自动识别）。'}
          </div>
        )}

        <div className="uc-switch-row">
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={identity?.autoEnabled !== false}
              disabled={busy}
              onChange={(e) => void updateIdentity({ autoEnabled: e.target.checked })}
            />
            <span>启用自动识别</span>
          </label>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={identity?.youthGapBoostEnabled !== false}
              disabled={busy}
              onChange={(e) => void updateIdentity({ youthGapBoostEnabled: e.target.checked })}
            />
            <span>二课五育补缺加权</span>
          </label>
        </div>

        <div className="uc-identity-grid">
          <label className="uc-field">
            <span className="uc-field-label">学历层次</span>
            <select
              className="uc-select"
              disabled={busy}
              value={manual.degreeLevel ?? ''}
              onChange={(e) => void updateIdentity({ manual: { degreeLevel: e.target.value || null } })}
            >
              {DEGREE_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>{opt.label}</option>
              ))}
            </select>
          </label>

          <label className="uc-field">
            <span className="uc-field-label">入学年份 / 年级</span>
            <select
              className="uc-select"
              disabled={busy}
              value={manual.gradeYear ?? ''}
              onChange={(e) => void updateIdentity({ manual: { gradeYear: e.target.value ? Number(e.target.value) : null } })}
            >
              <option value="">未指定（跟随自动/不限）</option>
              {GRADE_YEARS.map((y) => (
                <option key={y} value={y}>{y} 级</option>
              ))}
            </select>
          </label>
        </div>

        <div className="uc-field">
          <span className="uc-field-label">常驻校区（可多选，不选为不限）</span>
          <div className="uc-chip-row">
            <MdChip
              selected={manual.campusZones?.includes('main')}
              disabled={busy}
              onClick={() => toggleManualZone('main')}
            >
              本部（东/西/中/南/北）
            </MdChip>
            <MdChip
              selected={manual.campusZones?.includes('gaoxin')}
              disabled={busy}
              onClick={() => toggleManualZone('gaoxin')}
            >
              高新园区
            </MdChip>
          </div>
        </div>

        <div className="uc-field">
          <span className="uc-field-label">学院（可多选，最多 8 个）</span>
          <div className="uc-account-row">
            <select
              className="uc-select"
              style={{ flex: 1 }}
              disabled={busy}
              value=""
              onChange={(e) => {
                if (e.target.value) toggleManualCollege(e.target.value);
              }}
            >
              <option value="">选择学院添加…</option>
              {COMMON_COLLEGES.map((col) => (
                <option key={col} value={col}>
                  {manual.colleges?.includes(col) ? `✓ ${col}` : col}
                </option>
              ))}
            </select>
            <input
              className="uc-input"
              style={{ flex: 1 }}
              placeholder="或输入其他学院回车添加"
              maxLength={80}
              disabled={busy}
              value={customCollege}
              onChange={(e) => setCustomCollege(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  if (customCollege.trim()) {
                    toggleManualCollege(customCollege);
                    setCustomCollege('');
                  }
                }
              }}
            />
          </div>
          {manual.colleges?.length ? (
            <div className="uc-chip-row">
              {manual.colleges.map((col) => (
                <button
                  key={col}
                  type="button"
                  className="uc-chip uc-chip--selected"
                  disabled={busy}
                  title="点击移除"
                  onClick={() => toggleManualCollege(col)}
                >
                  <span>{col}</span>
                  <CloseIcon size={13} />
                </button>
              ))}
            </div>
          ) : null}
        </div>

        <div className="uc-field">
          <span className="uc-field-label">当前关注阶段</span>
          <div className="uc-chip-row">
            {FOCUS_STAGE_OPTIONS.map((stage) => (
              <MdChip
                key={stage.value}
                selected={manual.focusStages?.includes(stage.value)}
                disabled={busy}
                onClick={() => toggleManualStage(stage.value)}
              >
                {stage.label}
              </MdChip>
            ))}
          </div>
        </div>
      </div>

      {/* Section 2: Pinned Interests & Learned Topics */}
      <div className="uc-surface-card" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        <strong style={{ fontSize: 'var(--md-sys-typescale-title-small-size)' }}>关注关键词</strong>
        <form onSubmit={handleAddTag} style={{ display: 'flex', gap: 8 }}>
          <input
            className="uc-input"
            placeholder="例如：Linux、人工智能、物理、志愿"
            maxLength={60}
            value={newTag}
            onChange={(e) => setNewTag(e.target.value)}
          />
          <MdButton type="submit" variant="filled" size="sm" disabled={busy || !newTag.trim()}>
            添加
          </MdButton>
        </form>
        <div className="uc-chip-row">
          {tags.length ? tags.map((tag) => (
            <button
              key={tag}
              type="button"
              className="uc-chip uc-chip--selected"
              title="点击移除"
              disabled={busy}
              onClick={() => void persistTags(tags.filter((x) => x !== tag))}
            >
              <span>{tag}</span>
              <CloseIcon size={13} />
            </button>
          )) : <span className="uc-muted">暂未固定兴趣词</span>}
        </div>
      </div>

      {profile ? (
        <div className="uc-surface-card--outlined uc-surface-card" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <strong style={{ fontSize: 'var(--md-sys-typescale-title-small-size)' }}>本机学习画像</strong>
            <span className="uc-muted uc-tabular" style={{ fontSize: 'var(--md-sys-typescale-body-small-size)' }}>
              正反馈 {profile.stats?.totalPositive ?? 0} · 负反馈 {profile.stats?.totalNegative ?? 0}
            </span>
          </div>

          {profile.topics?.length ? (
            <div>
              <div className="uc-field-label" style={{ marginBottom: 6 }}>学到的话题与来源</div>
              <div className="uc-chip-row">
                {profile.topics.slice(0, 10).map((t) => (
                  <MdBadge key={t.id} tone="secondary">
                    {t.label}{t.sourceLabels?.length ? ` · ${t.sourceLabels.map(sourceLabelOf).join('、')}` : ''}
                  </MdBadge>
                ))}
              </div>
            </div>
          ) : null}

          {profile.topicAdjustments?.length ? (
            <div>
              <div className="uc-field-label" style={{ marginBottom: 6 }}>对话微调（点击撤销）</div>
              <div className="uc-chip-row">
                {profile.topicAdjustments.slice(0, 8).map((a) => (
                  <MdChip
                    key={a.id}
                    onClick={busy ? undefined : () => void handleUndoTune(a.id)}
                    title="撤销这项话题微调"
                  >
                    {`${a.directionLabel}「${a.label}」·${a.strengthLabel} · ${sourceLabelOf(a.sourceLabel)}`}
                  </MdChip>
                ))}
              </div>
            </div>
          ) : null}

          {profile.mutedSources?.length ? (
            <div>
              <div className="uc-field-label" style={{ marginBottom: 6 }}>已屏蔽来源（点击恢复）</div>
              <div className="uc-chip-row">
                {profile.mutedSources.map((s) => (
                  <MdChip key={s} onClick={() => void handleUnmute('unmute_source', 'source', s)}>
                    恢复 {sourceLabelOf(s)}
                  </MdChip>
                ))}
              </div>
            </div>
          ) : null}

          {profile.mutedTopics?.length ? (
            <div>
              <div className="uc-field-label" style={{ marginBottom: 6 }}>已屏蔽话题（点击恢复）</div>
              <div className="uc-chip-row">
                {profile.mutedTopics.map((t) => (
                  <MdChip key={t} onClick={() => void handleUnmute('unmute_topic', 'topic', t)}>
                    恢复 {t}
                  </MdChip>
                ))}
              </div>
            </div>
          ) : null}
        </div>
      ) : null}

      {profile && !busy && profile.identity?.autoEnabled === false ? (
        <MdStatusBanner
          tone="info"
          action={(
            <MdButton variant="text" size="sm" onClick={() => void handleResumeAutoIdentity()}>
              恢复自动识别
            </MdButton>
          )}
        >
          已停止自动识别身份，推荐仅按固定兴趣词与手动填写的身份排序。
        </MdStatusBanner>
      ) : null}

      {/* Opening this confirmation is local only; the clearing RPC is sent by 清除 below. */}
      <MdDialog
        open={confirmResetOpen}
        onClose={() => { if (!busy) setConfirmResetOpen(false); }}
        closedBy={busy ? 'none' : 'any'}
        size="sm"
        title="清除画像与身份？"
        footer={(
          <>
            <MdButton
              buttonRef={(button) => button?.setAttribute('autofocus', '')}
              variant="text"
              disabled={busy}
              onClick={() => setConfirmResetOpen(false)}
            >
              取消
            </MdButton>
            <MdButton
              variant="filled"
              disabled={busy}
              style={{ background: 'var(--md-sys-color-error)' }}
              onClick={() => void handleResetConfirm()}
            >
              清除
            </MdButton>
          </>
        )}
      >
        <p style={{ margin: 0 }}>
          将清除本机的学习信号、固定兴趣词、屏蔽来源与话题，以及手动填写和自动识别到的身份（年级、学院、校区等）。收藏与本地待办不受影响。
        </p>
        <p className="uc-muted" style={{ margin: 0 }}>
          清除后不再自动识别身份，可在本窗口中恢复。此操作无法撤销。
        </p>
        {confirmError ? <MdStatusBanner tone="error">{confirmError}</MdStatusBanner> : null}
      </MdDialog>
    </MdDialog>
  );
}
