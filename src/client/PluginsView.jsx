import React, { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { campusApi, triggerAgendaRefresh } from './api.mjs';
import { getCampusUiRegistry } from './ext-ui.mjs';
import {
  CopyIcon,
  DownloadIcon,
  ExternalLinkIcon,
  RefreshIcon,
  SearchIcon,
  TrashIcon
} from './icons.jsx';
import {
  MdBadge,
  MdButton,
  MdDialog,
  MdSegmentedButton,
  MdStatusBanner,
  MdSwitch,
  SafeLink
} from './ui.jsx';

const FILTER_OPTIONS = [
  { value: 'all', label: '全部' },
  { value: 'connected', label: '已安装' },
  { value: 'market', label: '插件市场' },
  { value: 'discover', label: 'GitHub 发现' },
  { value: 'builtin', label: '内置模块' }
];

const TIER_BADGES = Object.freeze({
  builtin: { label: '内置模块', tone: 'neutral' },
  verified: { label: '作者已审核', tone: 'success' },
  community: { label: '社区自荐 · 未审核', tone: 'warning' },
  discover: { label: 'GitHub 发现 · 未审核', tone: 'warning' },
  connected: { label: '已接入扩展', tone: 'neutral' }
});

async function copyText(text, onShowSnackbar, successMessage) {
  try {
    if (navigator?.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      onShowSnackbar?.({ message: successMessage });
      return;
    }
  } catch {
    /* fallback below */
  }
  onShowSnackbar?.({ message: `请手动复制：${text}` });
}

function PluginCard({
  item,
  connectedInfo,
  installedInfo,
  canManage,
  canToggle = false,
  enabled = true,
  canOpenTab = true,
  toggling = false,
  busy,
  tabId,
  onSelectTab,
  onToggle,
  onRequestInstall,
  onRequestRemove,
  onShowSnackbar
}) {
  const tierMeta = TIER_BADGES[item.tier] ?? TIER_BADGES.community;
  const installUrl = item.installUrl || item.repoUrl;
  const aiPrompt = installUrl
    ? `请从 GitHub 仓库 ${installUrl} 安装并启用「${item.name}」插件。如果需要我确认运行构建脚本或重启，请先告诉我。`
    : '';
  const isConnected = Boolean(connectedInfo || (item.tier !== 'builtin' && tabId));
  const isInstalled = Boolean(installedInfo);
  const isFailed = connectedInfo?.status === 'failed';
  const versionText = installedInfo?.version || item.version;
  const isDisabled = canToggle && !enabled;

  return (
    <article className={`uc-surface-card uc-plugin-card ${isDisabled ? 'uc-plugin-card--disabled' : ''}`.trim()}>
      <header className="uc-plugin-card-head">
        <div className="uc-plugin-title-group">
          <h3 className="uc-plugin-title">{item.name}</h3>
          <div className="uc-plugin-badges">
            <MdBadge tone={tierMeta.tone}>{tierMeta.label}</MdBadge>
            {item.category ? <MdBadge tone="neutral">{item.category}</MdBadge> : null}
            {installedInfo?.blockedReason ? (
              <MdBadge tone="error">已安全下架 · 建议卸载</MdBadge>
            ) : isDisabled ? (
              <MdBadge tone="neutral">已关闭</MdBadge>
            ) : isConnected ? (
              <MdBadge tone={isFailed ? 'error' : 'success'}>
                {isFailed ? '接入异常' : '已接入'}
              </MdBadge>
            ) : isInstalled ? (
              <MdBadge tone="neutral">已安装 · 待重启或未启用</MdBadge>
            ) : null}
          </div>
        </div>
        {(item.stars != null || canToggle) ? (
          <div className="uc-plugin-card-controls">
            {item.stars != null ? (
              <span className="uc-muted uc-tabular" style={{ fontSize: 'var(--md-sys-typescale-label-medium-size)' }}>
                ★ {item.stars}
              </span>
            ) : null}
            {canToggle ? (
              <MdSwitch
                checked={enabled}
                disabled={busy || toggling}
                label={`${enabled ? '关闭' : '开启'} ${item.name}`}
                onChange={(nextChecked) => onToggle?.(nextChecked)}
              />
            ) : null}
          </div>
        ) : null}
      </header>

      <p className="uc-plugin-summary">{item.summary || item.description || '暂无简介'}</p>

      <div className="uc-plugin-meta uc-muted">
        {item.author ? <span>作者：{item.author}</span> : null}
        {versionText ? <span className="uc-tabular">版本：{versionText}</span> : null}
        {item.repo ? <span className="uc-tabular">{item.repo}</span> : null}
        {connectedInfo?.error ? <span style={{ color: 'var(--md-sys-color-error)' }}>异常：{connectedInfo.error}</span> : null}
      </div>

      <footer className="uc-plugin-actions">
        {tabId && canOpenTab && !isDisabled && (item.tier === 'builtin' || isConnected) && typeof onSelectTab === 'function' ? (
          <MdButton variant="filled" size="sm" onClick={() => onSelectTab(tabId)}>
            打开页面
          </MdButton>
        ) : null}
        {item.tier !== 'builtin' ? (
          canManage ? (
            <>
              {!isInstalled && !isConnected && installUrl ? (
                <>
                  <MdButton
                    variant="tonal"
                    size="sm"
                    disabled={busy}
                    icon={<DownloadIcon size={14} />}
                    onClick={() => onRequestInstall?.(item)}
                  >
                    {busy ? '安装中…' : '安装'}
                  </MdButton>
                  <MdButton
                    variant="outlined"
                    size="sm"
                    icon={<CopyIcon size={14} />}
                    onClick={() => void copyText(installUrl, onShowSnackbar, '已复制仓库安装地址')}
                  >
                    复制地址
                  </MdButton>
                </>
              ) : null}
              {isInstalled && installedInfo.removable !== false ? (
                <MdButton
                  variant="outlined"
                  size="sm"
                  disabled={busy}
                  icon={<TrashIcon size={14} />}
                  onClick={() => onRequestRemove?.(item, installedInfo)}
                >
                  {busy ? '卸载中…' : '卸载'}
                </MdButton>
              ) : null}
            </>
          ) : (
            installUrl && !isConnected && !isInstalled ? (
              <>
                <MdButton
                  variant="tonal"
                  size="sm"
                  icon={<CopyIcon size={14} />}
                  onClick={() => void copyText(installUrl, onShowSnackbar, '已复制仓库安装地址，请在 DSH「插件 → 添加插件」中粘贴')}
                >
                  复制安装地址
                </MdButton>
                <MdButton
                  variant="outlined"
                  size="sm"
                  icon={<CopyIcon size={14} />}
                  onClick={() => void copyText(aiPrompt, onShowSnackbar, '已复制 AI 安装指令，可直接发给对话中的 AI')}
                >
                  复制 AI 安装指令
                </MdButton>
              </>
            ) : null
          )
        ) : null}
        {item.repoUrl ? (
          <SafeLink href={item.repoUrl} className="uc-btn uc-btn--text uc-btn--sm" showIcon={false}>
            <ExternalLinkIcon size={14} />
            <span>查看仓库</span>
          </SafeLink>
        ) : null}
      </footer>
    </article>
  );
}

export function PluginsView({ active, pluginState, onPluginStateChange, onSelectTab, onShowSnackbar }) {
  const registry = useMemo(() => getCampusUiRegistry(), []);
  const uiSnapshot = useSyncExternalStore(registry.subscribe, registry.getSnapshot, registry.getSnapshot);

  const [market, setMarket] = useState(null);
  const [loading, setLoading] = useState(false);
  const [filter, setFilter] = useState('all');
  const [query, setQuery] = useState('');
  const [dialogState, setDialogState] = useState(null);
  const [submitting, setSubmitting] = useState(false);
  const [togglingId, setTogglingId] = useState(null);
  const [dialogError, setDialogError] = useState(null);

  const effectivePluginState = market?.pluginState ?? pluginState;
  const disabledBuiltins = useMemo(
    () => new Set(Array.isArray(effectivePluginState?.disabledBuiltins) ? effectivePluginState.disabledBuiltins : []),
    [effectivePluginState?.disabledBuiltins]
  );
  const disabledExternals = useMemo(
    () => new Set(Array.isArray(effectivePluginState?.disabledExternals) ? effectivePluginState.disabledExternals : []),
    [effectivePluginState?.disabledExternals]
  );

  const loadMarket = useCallback(async (force = false) => {
    setLoading(true);
    try {
      const data = await campusApi('plugin-market', { force });
      setMarket(data);
      if (data?.pluginState) onPluginStateChange?.(data.pluginState);
    } catch (error) {
      onShowSnackbar?.({ message: error?.message || '读取插件列表失败' });
    } finally {
      setLoading(false);
    }
  }, [onPluginStateChange, onShowSnackbar]);

  const handleToggle = useCallback(async (kind, item, nextEnabled) => {
    if (togglingId) return;
    setTogglingId(item.id);
    try {
      const payload = await campusApi('plugin-toggle', { kind, id: item.id, enabled: nextEnabled });
      if (payload?.ok) {
        if (payload.pluginState) onPluginStateChange?.(payload.pluginState);
        setMarket((prev) => {
          if (!prev) return prev;
          return {
            ...prev,
            ...(payload.pluginState ? { pluginState: payload.pluginState } : {}),
            ...(payload.restartRequired ? { pendingRestart: true } : {}),
            builtin: (prev.builtin ?? []).map(entry => (
              kind === 'builtin' && entry.id === item.id ? { ...entry, enabled: nextEnabled } : entry
            )),
            installed: (prev.installed ?? []).map(entry => (
              kind === 'external' && entry.id === item.id ? { ...entry, enabled: nextEnabled } : entry
            ))
          };
        });
        if (kind === 'external' || ['agenda', 'academics', 'blackboard', 'youth', 'library'].includes(item.id)) {
          triggerAgendaRefresh();
        }
        onShowSnackbar?.({ message: payload.message || (nextEnabled ? '已开启' : '已关闭') });
      } else {
        onShowSnackbar?.({ message: payload?.message || '切换插件状态失败' });
      }
    } catch (error) {
      onShowSnackbar?.({ message: error?.message || '切换插件状态失败' });
    } finally {
      setTogglingId(null);
    }
  }, [togglingId, onPluginStateChange, onShowSnackbar]);

  useEffect(() => {
    if (active && !market) void loadMarket(false);
  }, [active, market, loadMarket]);

  const canManage = Boolean(market?.canManage);

  const uiTabByPluginId = useMemo(() => {
    const map = new Map();
    for (const tab of uiSnapshot.tabs) {
      if (tab.pluginId) map.set(tab.pluginId, tab.id);
      map.set(tab.id, tab.id);
    }
    return map;
  }, [uiSnapshot.tabs]);

  const catalogById = useMemo(() => {
    const map = new Map();
    for (const item of market?.verified ?? []) map.set(item.id, item);
    for (const item of market?.community ?? []) if (!map.has(item.id)) map.set(item.id, item);
    for (const item of market?.discovered ?? []) if (!map.has(item.id)) map.set(item.id, item);
    return map;
  }, [market?.verified, market?.community, market?.discovered]);

  const connectedById = useMemo(() => {
    const map = new Map();
    for (const item of market?.connected ?? []) {
      map.set(item.id, { ...item, tier: catalogById.get(item.id)?.tier ?? 'connected' });
    }
    for (const tab of uiSnapshot.tabs) {
      const key = tab.pluginId || tab.id;
      if (!map.has(key)) {
        map.set(key, {
          id: key,
          name: tab.label,
          summary: tab.subtitle || '已接入工作台的外部扩展页签',
          status: 'active',
          tier: catalogById.get(key)?.tier ?? 'connected'
        });
      }
    }
    return map;
  }, [market?.connected, uiSnapshot.tabs, catalogById]);

  const installedById = useMemo(() => {
    const map = new Map();
    for (const inst of market?.installed ?? []) {
      map.set(inst.id, inst);
    }
    return map;
  }, [market?.installed]);

  const installedList = useMemo(() => {
    const merged = new Map();
    for (const inst of market?.installed ?? []) {
      const catalog = catalogById.get(inst.id);
      const connected = connectedById.get(inst.id);
      merged.set(inst.id, {
        ...(catalog ?? {}),
        id: inst.id,
        name: catalog?.name || connected?.name || inst.id,
        summary: catalog?.summary || connected?.summary || '已安装至当前 DSH 配置的校园扩展插件',
        version: inst.version || connected?.version || catalog?.version,
        tier: catalog?.tier ?? connected?.tier ?? 'connected',
        status: connected?.status,
        error: connected?.error
      });
    }
    for (const [id, conn] of connectedById.entries()) {
      if (!merged.has(id)) {
        const catalog = catalogById.get(id);
        merged.set(id, {
          ...(catalog ?? {}),
          ...conn,
          id,
          name: conn.name || catalog?.name || id,
          summary: conn.summary || catalog?.summary
        });
      }
    }
    return Array.from(merged.values());
  }, [market?.installed, catalogById, connectedById]);

  const keyword = query.trim().toLowerCase();
  const matchesQuery = useCallback((item) => {
    if (!keyword) return true;
    const text = `${item.name ?? ''} ${item.id ?? ''} ${item.summary ?? ''} ${item.description ?? ''} ${item.author ?? ''} ${item.repo ?? ''}`.toLowerCase();
    return text.includes(keyword);
  }, [keyword]);

  const installedFiltered = useMemo(() => installedList.filter(matchesQuery), [installedList, matchesQuery]);
  const installedOrConnectedIds = useMemo(() => new Set(installedList.map(item => item.id)), [installedList]);
  const hideInstalledInAll = filter === 'all';
  const verifiedItems = useMemo(
    () => (market?.verified ?? []).filter(item => matchesQuery(item) && (!hideInstalledInAll || !installedOrConnectedIds.has(item.id))),
    [market?.verified, matchesQuery, hideInstalledInAll, installedOrConnectedIds]
  );
  const communityItems = useMemo(
    () => (market?.community ?? []).filter(item => matchesQuery(item) && (!hideInstalledInAll || !installedOrConnectedIds.has(item.id))),
    [market?.community, matchesQuery, hideInstalledInAll, installedOrConnectedIds]
  );
  const discoveredItems = useMemo(
    () => (market?.discovered ?? []).filter(item => matchesQuery(item) && (!hideInstalledInAll || !installedOrConnectedIds.has(item.id))),
    [market?.discovered, matchesQuery, hideInstalledInAll, installedOrConnectedIds]
  );
  const builtinItems = useMemo(() => (market?.builtin ?? []).filter(matchesQuery), [market?.builtin, matchesQuery]);

  const showInstalled = filter === 'all' || filter === 'connected';
  const showMarket = filter === 'all' || filter === 'market';
  const showDiscover = filter === 'all' || filter === 'discover';
  const showBuiltin = filter === 'all' || filter === 'builtin';

  const openInstallDialog = useCallback((item) => {
    setDialogError(null);
    setDialogState({ mode: 'install', item, installedInfo: null });
  }, []);

  const openRemoveDialog = useCallback((item, installedInfo) => {
    setDialogError(null);
    setDialogState({ mode: 'remove', item, installedInfo });
  }, []);

  const closeDialog = useCallback(() => {
    if (submitting) return;
    setDialogState(null);
    setDialogError(null);
  }, [submitting]);

  const handleConfirmDialog = useCallback(async () => {
    if (!dialogState || submitting) return;
    const { mode, item } = dialogState;
    setSubmitting(true);
    setDialogError(null);
    try {
      const payload = mode === 'install'
        ? await campusApi('plugin-install', { id: item.id, repo: item.repo, confirmed: true })
        : await campusApi('plugin-remove', { id: item.id, confirmed: true });
      if (payload?.ok) {
        setDialogState(null);
        setDialogError(null);
        onShowSnackbar?.({ message: payload.message || (mode === 'install' ? '安装成功' : '卸载成功') });
        await loadMarket(true);
      } else {
        setDialogError({
          message: payload?.message || (mode === 'install' ? '安装失败' : '卸载失败'),
          fallbackCopyUrl: payload?.fallbackCopyUrl || item.installUrl || item.repoUrl || null
        });
      }
    } catch (error) {
      setDialogError({
        message: error?.message || (mode === 'install' ? '安装失败' : '卸载失败'),
        fallbackCopyUrl: item.installUrl || item.repoUrl || null
      });
    } finally {
      setSubmitting(false);
    }
  }, [dialogState, submitting, onShowSnackbar, loadMarket]);

  const installedBlocked = market?.installed?.filter(inst => inst.blockedReason) ?? [];

  const busyPluginId = submitting ? dialogState?.item?.id : market?.inFlight?.id ?? null;
  const dialogItem = dialogState?.item ?? null;
  const dialogTierMeta = dialogItem ? (TIER_BADGES[dialogItem.tier] ?? TIER_BADGES.community) : null;

  return (
    <div className="uc-page-container">
      <div className="uc-plugins-page">
        <div className="uc-plugins-toolbar">
          <MdSegmentedButton
            ariaLabel="插件分类筛选"
            options={FILTER_OPTIONS}
            value={filter}
            onChange={setFilter}
          />
          <div className="uc-plugins-toolbar-right">
            <label className="uc-plugins-search">
              <SearchIcon size={16} />
              <input
                type="search"
                className="uc-input uc-plugins-search-input"
                placeholder="搜索插件名称、作者或仓库…"
                aria-label="搜索插件"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            </label>
            <MdButton
              variant="outlined"
              size="sm"
              disabled={loading}
              icon={<RefreshIcon size={15} className={loading ? 'uc-icon-spin' : ''} />}
              onClick={() => void loadMarket(true)}
            >
              {loading ? '刷新中…' : '刷新目录'}
            </MdButton>
            {market?.marketUrl ? (
              <SafeLink href={market.marketUrl} className="uc-btn uc-btn--tonal uc-btn--sm" showIcon={false}>
                <ExternalLinkIcon size={14} />
                <span>提交 / 查看市场</span>
              </SafeLink>
            ) : null}
          </div>
        </div>

        {installedBlocked.map(inst => (
          <MdStatusBanner key={`blocked-${inst.id}`} tone="error">
            安全警示：已安装插件「{inst.id}」已被插件市场下架（{inst.blockedReason}），建议立即卸载。
          </MdStatusBanner>
        ))}

        {market?.pendingRestart ? (
          <MdStatusBanner tone="warning">
            插件安装或卸载已写入 DSH 配置，请重启 DSH 使其生效。
          </MdStatusBanner>
        ) : null}

        <MdStatusBanner tone="info">
          {canManage
            ? '可直接在本页一键安装或卸载校园扩展插件；安装社区未审核插件前请核对仓库源码。'
            : '当前宿主未开放插件管理接口，无法直接一键安装或卸载。可复制仓库地址或 AI 指令，在 DSH 侧栏「插件 → 添加插件」中手动安装。'}
        </MdStatusBanner>

        {market?.warning ? <MdStatusBanner tone="warning">{market.warning}</MdStatusBanner> : null}

        {showInstalled ? (
          <section className="uc-plugins-section" aria-label="已安装的扩展插件">
            <div className="uc-section-head">
              <h2 className="uc-section-title">已安装的扩展插件（{installedFiltered.length}）</h2>
            </div>
            {installedFiltered.length === 0 ? (
              <div className="uc-surface-card uc-empty-state">
                <span>尚未安装其他校园扩展插件。可以从下方插件市场一键安装，例如「NotifAI 全校公开通知」。</span>
              </div>
            ) : (
              <div className="uc-plugins-grid">
                {installedFiltered.map(item => {
                  const instInfo = installedById.get(item.id);
                  const isExtEnabled = (instInfo ? instInfo.enabled !== false : true) && !disabledExternals.has(item.id);
                  return (
                    <PluginCard
                      key={item.id}
                      item={item}
                      connectedInfo={connectedById.get(item.id)}
                      installedInfo={instInfo}
                      canManage={canManage}
                      canToggle
                      enabled={isExtEnabled}
                      toggling={togglingId === item.id}
                      onToggle={(next) => void handleToggle('external', item, next)}
                      busy={busyPluginId === item.id}
                      tabId={uiTabByPluginId.get(item.id)}
                      onSelectTab={onSelectTab}
                      onRequestInstall={openInstallDialog}
                      onRequestRemove={openRemoveDialog}
                      onShowSnackbar={onShowSnackbar}
                    />
                  );
                })}
              </div>
            )}
          </section>
        ) : null}

        {showMarket ? (
          <>
            <section className="uc-plugins-section" aria-label="作者已审核插件">
              <div className="uc-section-head">
                <h2 className="uc-section-title">作者已审核（{verifiedItems.length}）</h2>
              </div>
              {verifiedItems.length === 0 ? (
                <div className="uc-surface-card uc-empty-state">
                  <span>{loading ? '正在加载市场目录…' : '暂无匹配的已审核插件'}</span>
                </div>
              ) : (
                <div className="uc-plugins-grid">
                  {verifiedItems.map(item => {
                    const instInfo = installedById.get(item.id);
                    const connInfo = connectedById.get(item.id);
                    const showSwitch = Boolean(instInfo || connInfo);
                    return (
                      <PluginCard
                        key={item.id}
                        item={item}
                        connectedInfo={connInfo}
                        installedInfo={instInfo}
                        canManage={canManage}
                        canToggle={showSwitch}
                        enabled={(instInfo ? instInfo.enabled !== false : true) && !disabledExternals.has(item.id)}
                        toggling={togglingId === item.id}
                        onToggle={(next) => void handleToggle('external', item, next)}
                        busy={busyPluginId === item.id}
                        tabId={uiTabByPluginId.get(item.id)}
                        onSelectTab={onSelectTab}
                        onRequestInstall={openInstallDialog}
                        onRequestRemove={openRemoveDialog}
                        onShowSnackbar={onShowSnackbar}
                      />
                    );
                  })}
                </div>
              )}
            </section>

            <section className="uc-plugins-section" aria-label="社区自荐插件">
              <div className="uc-section-head">
                <h2 className="uc-section-title">社区自荐 · 未审核（{communityItems.length}）</h2>
              </div>
              {communityItems.length === 0 ? (
                <div className="uc-surface-card uc-empty-state">
                  <span>暂无社区自荐插件，欢迎向插件市场仓库提交 PR！</span>
                </div>
              ) : (
                <div className="uc-plugins-grid">
                  {communityItems.map(item => {
                    const instInfo = installedById.get(item.id);
                    const connInfo = connectedById.get(item.id);
                    const showSwitch = Boolean(instInfo || connInfo);
                    return (
                      <PluginCard
                        key={item.id}
                        item={item}
                        connectedInfo={connInfo}
                        installedInfo={instInfo}
                        canManage={canManage}
                        canToggle={showSwitch}
                        enabled={(instInfo ? instInfo.enabled !== false : true) && !disabledExternals.has(item.id)}
                        toggling={togglingId === item.id}
                        onToggle={(next) => void handleToggle('external', item, next)}
                        busy={busyPluginId === item.id}
                        tabId={uiTabByPluginId.get(item.id)}
                        onSelectTab={onSelectTab}
                        onRequestInstall={openInstallDialog}
                        onRequestRemove={openRemoveDialog}
                        onShowSnackbar={onShowSnackbar}
                      />
                    );
                  })}
                </div>
              )}
            </section>
          </>
        ) : null}

        {showDiscover ? (
          <section className="uc-plugins-section" aria-label="GitHub 主题发现">
            <div className="uc-section-head">
              <h2 className="uc-section-title">GitHub 发现（Topic: {market?.topic ?? 'dsh-ustc-campus-plugin'} · {discoveredItems.length}）</h2>
            </div>
            {discoveredItems.length === 0 ? (
              <div className="uc-surface-card uc-empty-state">
                <span>暂无未收录的 GitHub Topic 仓库；开发者可为自己的插件仓库添加 topic <code>dsh-ustc-campus-plugin</code>。</span>
              </div>
            ) : (
              <div className="uc-plugins-grid">
                {discoveredItems.map(item => {
                  const instInfo = installedById.get(item.id);
                  const connInfo = connectedById.get(item.id);
                  const showSwitch = Boolean(instInfo || connInfo);
                  return (
                    <PluginCard
                      key={item.repoUrl || item.id}
                      item={item}
                      connectedInfo={connInfo}
                      installedInfo={instInfo}
                      canManage={canManage}
                      canToggle={showSwitch}
                      enabled={(instInfo ? instInfo.enabled !== false : true) && !disabledExternals.has(item.id)}
                      toggling={togglingId === item.id}
                      onToggle={(next) => void handleToggle('external', item, next)}
                      busy={busyPluginId === item.id}
                      tabId={uiTabByPluginId.get(item.id)}
                      onSelectTab={onSelectTab}
                      onRequestInstall={openInstallDialog}
                      onRequestRemove={openRemoveDialog}
                      onShowSnackbar={onShowSnackbar}
                    />
                  );
                })}
              </div>
            )}
          </section>
        ) : null}

        {showBuiltin ? (
          <section className="uc-plugins-section" aria-label="内置功能模块">
            <div className="uc-section-head">
              <h2 className="uc-section-title">内置模块（{builtinItems.length}）</h2>
            </div>
            <div className="uc-plugins-grid">
              {builtinItems.map(item => {
                const isBuiltinOn = !disabledBuiltins.has(item.id);
                const targetTabOpen = !item.tab
                  || item.tab === 'services'
                  || !disabledBuiltins.has(item.tab);
                return (
                  <PluginCard
                    key={item.id}
                    item={item}
                    canToggle
                    enabled={isBuiltinOn}
                    canOpenTab={targetTabOpen}
                    toggling={togglingId === item.id}
                    onToggle={(next) => void handleToggle('builtin', item, next)}
                    tabId={item.tab}
                    onSelectTab={onSelectTab}
                    onShowSnackbar={onShowSnackbar}
                  />
                );
              })}
            </div>
          </section>
        ) : null}
      </div>

      <MdDialog
        open={Boolean(dialogState)}
        onClose={closeDialog}
        closedBy={submitting ? 'none' : 'closerequest'}
        title={dialogItem
          ? (dialogState.mode === 'install' ? `安装「${dialogItem.name}」` : `卸载「${dialogItem.name}」`)
          : ''}
        footer={dialogItem ? (
          <>
            <MdButton variant="outlined" autoFocus disabled={submitting} onClick={closeDialog}>
              取消
            </MdButton>
            {dialogState.mode === 'install' ? (
              <MdButton variant="filled" disabled={submitting} onClick={() => void handleConfirmDialog()}>
                {submitting ? '安装中…' : '确认安装'}
              </MdButton>
            ) : (
              <MdButton variant="danger" disabled={submitting} onClick={() => void handleConfirmDialog()}>
                {submitting ? '卸载中…' : '确认卸载'}
              </MdButton>
            )}
          </>
        ) : null}
      >
        {dialogItem ? (
          <div className="uc-plugin-dialog-body">
            {dialogState.mode === 'install' ? (
              <>
                <div className="uc-plugin-dialog-meta">
                  <div>
                    <span className="uc-muted">插件 ID：</span>
                    <code className="uc-tabular">{dialogItem.id}</code>
                  </div>
                  {dialogItem.author ? (
                    <div>
                      <span className="uc-muted">作者：</span>
                      <span>{dialogItem.author}</span>
                    </div>
                  ) : null}
                  <div>
                    <span className="uc-muted">审核状态：</span>
                    <MdBadge tone={dialogTierMeta.tone}>{dialogTierMeta.label}</MdBadge>
                  </div>
                  {dialogItem.repoUrl ? (
                    <div>
                      <span className="uc-muted">源码仓库：</span>
                      <SafeLink href={dialogItem.repoUrl} className="uc-link">{dialogItem.repo || dialogItem.repoUrl}</SafeLink>
                    </div>
                  ) : null}
                </div>
                {dialogItem.sha256 ? (
                  <MdStatusBanner tone="info">
                    已锁定版本 {dialogItem.version || ''}，安装前将强制核对 SHA-256 防篡改校验，防止上游包被替换。
                  </MdStatusBanner>
                ) : dialogItem.tier !== 'verified' ? (
                  <MdStatusBanner tone="warning">
                    该插件未经过主工作台维护者逐行安全审计且未锁定校验哈希，将拉取作者仓库当前版本并在本机运行其代码（作者后续改动仓库代码会影响实际安装内容）。确认前请先查看上方源码仓库。
                  </MdStatusBanner>
                ) : (
                  <p className="uc-muted" style={{ margin: 0 }}>
                    将优先校验并安装其 GitHub Release 安装包（无资产时从仓库安装），安装结果会同步到当前 DSH 配置。
                  </p>
                )}
              </>
            ) : (
              <>
                <p style={{ margin: 0 }}>
                  将从当前 DSH 配置中移除扩展插件「{dialogItem.name}」。插件此前在本机保存的缓存与本地数据不会自动删除。
                </p>
                <div className="uc-plugin-dialog-meta">
                  <div>
                    <span className="uc-muted">插件 ID：</span>
                    <code className="uc-tabular">{dialogItem.id}</code>
                  </div>
                  {dialogState.installedInfo?.version ? (
                    <div>
                      <span className="uc-muted">已装版本：</span>
                      <span className="uc-tabular">{dialogState.installedInfo.version}</span>
                    </div>
                  ) : null}
                </div>
              </>
            )}
            {dialogError ? (
              <MdStatusBanner
                tone="error"
                action={dialogError.fallbackCopyUrl ? (
                  <MdButton
                    variant="outlined"
                    size="sm"
                    icon={<CopyIcon size={14} />}
                    onClick={() => void copyText(dialogError.fallbackCopyUrl, onShowSnackbar, '已复制安装地址')}
                  >
                    复制安装地址
                  </MdButton>
                ) : null}
              >
                {dialogError.message}
              </MdStatusBanner>
            ) : null}
          </div>
        ) : null}
      </MdDialog>
    </div>
  );
}
