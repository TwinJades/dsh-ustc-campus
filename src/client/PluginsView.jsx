import React, { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { campusApi } from './api.mjs';
import { getCampusUiRegistry } from './ext-ui.mjs';
import { CopyIcon, ExternalLinkIcon, RefreshIcon, SearchIcon } from './icons.jsx';
import { MdBadge, MdButton, MdSegmentedButton, MdStatusBanner, SafeLink } from './ui.jsx';

const FILTER_OPTIONS = [
  { value: 'all', label: '全部' },
  { value: 'connected', label: '已接入' },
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
  tabId,
  onSelectTab,
  onShowSnackbar
}) {
  const tierMeta = TIER_BADGES[item.tier] ?? TIER_BADGES.community;
  const installUrl = item.installUrl || item.repoUrl;
  const aiPrompt = installUrl
    ? `请从 GitHub 仓库 ${installUrl} 安装并启用「${item.name}」插件。如果需要我确认运行构建脚本或重启，请先告诉我。`
    : '';
  const isConnected = Boolean(connectedInfo || tabId);
  const isFailed = connectedInfo?.status === 'failed';

  return (
    <article className="uc-surface-card uc-plugin-card">
      <header className="uc-plugin-card-head">
        <div className="uc-plugin-title-group">
          <h3 className="uc-plugin-title">{item.name}</h3>
          <div className="uc-plugin-badges">
            <MdBadge tone={tierMeta.tone}>{tierMeta.label}</MdBadge>
            {item.category ? <MdBadge tone="neutral">{item.category}</MdBadge> : null}
            {isConnected ? (
              <MdBadge tone={isFailed ? 'error' : 'success'}>
                {isFailed ? '接入异常' : '已接入'}
              </MdBadge>
            ) : null}
          </div>
        </div>
        {item.stars != null ? (
          <span className="uc-muted uc-tabular" style={{ fontSize: 'var(--md-sys-typescale-label-medium-size)' }}>
            ★ {item.stars}
          </span>
        ) : null}
      </header>

      <p className="uc-plugin-summary">{item.summary || item.description || '暂无简介'}</p>

      <div className="uc-plugin-meta uc-muted">
        {item.author ? <span>作者：{item.author}</span> : null}
        {item.version ? <span className="uc-tabular">版本：{item.version}</span> : null}
        {item.repo ? <span className="uc-tabular">{item.repo}</span> : null}
        {connectedInfo?.error ? <span style={{ color: 'var(--md-sys-color-error)' }}>异常：{connectedInfo.error}</span> : null}
      </div>

      <footer className="uc-plugin-actions">
        {tabId && typeof onSelectTab === 'function' ? (
          <MdButton variant="filled" size="sm" onClick={() => onSelectTab(tabId)}>
            打开页面
          </MdButton>
        ) : null}
        {installUrl && !isConnected ? (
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

export function PluginsView({ active, onSelectTab, onShowSnackbar }) {
  const registry = useMemo(() => getCampusUiRegistry(), []);
  const uiSnapshot = useSyncExternalStore(registry.subscribe, registry.getSnapshot, registry.getSnapshot);

  const [market, setMarket] = useState(null);
  const [loading, setLoading] = useState(false);
  const [filter, setFilter] = useState('all');
  const [query, setQuery] = useState('');

  const loadMarket = useCallback(async (force = false) => {
    setLoading(true);
    try {
      const data = await campusApi('plugin-market', { force });
      setMarket(data);
    } catch (error) {
      onShowSnackbar?.({ message: error?.message || '读取插件列表失败' });
    } finally {
      setLoading(false);
    }
  }, [onShowSnackbar]);

  useEffect(() => {
    if (active && !market) void loadMarket(false);
  }, [active, market, loadMarket]);

  const uiTabByPluginId = useMemo(() => {
    const map = new Map();
    for (const tab of uiSnapshot.tabs) {
      if (tab.pluginId) map.set(tab.pluginId, tab.id);
      map.set(tab.id, tab.id);
    }
    return map;
  }, [uiSnapshot.tabs]);

  const marketTierById = useMemo(() => {
    const map = new Map();
    for (const item of market?.verified ?? []) map.set(item.id, 'verified');
    for (const item of market?.community ?? []) map.set(item.id, 'community');
    for (const item of market?.discovered ?? []) map.set(item.id, 'discover');
    return map;
  }, [market?.verified, market?.community, market?.discovered]);

  const connectedList = useMemo(() => {
    const byId = new Map();
    for (const item of market?.connected ?? []) {
      byId.set(item.id, { ...item, tier: marketTierById.get(item.id) ?? 'connected' });
    }
    for (const tab of uiSnapshot.tabs) {
      const key = tab.pluginId || tab.id;
      if (!byId.has(key)) {
        byId.set(key, {
          id: key,
          name: tab.label,
          summary: tab.subtitle || '已接入工作台的外部扩展页签',
          status: 'active',
          tier: marketTierById.get(key) ?? 'connected'
        });
      }
    }
    return Array.from(byId.values());
  }, [market?.connected, uiSnapshot.tabs, marketTierById]);

  const connectedById = useMemo(() => new Map(connectedList.map(item => [item.id, item])), [connectedList]);

  const keyword = query.trim().toLowerCase();
  const matchesQuery = useCallback((item) => {
    if (!keyword) return true;
    const text = `${item.name ?? ''} ${item.id ?? ''} ${item.summary ?? ''} ${item.description ?? ''} ${item.author ?? ''} ${item.repo ?? ''}`.toLowerCase();
    return text.includes(keyword);
  }, [keyword]);

  const verifiedItems = useMemo(() => (market?.verified ?? []).filter(matchesQuery), [market?.verified, matchesQuery]);
  const communityItems = useMemo(() => (market?.community ?? []).filter(matchesQuery), [market?.community, matchesQuery]);
  const discoveredItems = useMemo(() => (market?.discovered ?? []).filter(matchesQuery), [market?.discovered, matchesQuery]);
  const builtinItems = useMemo(() => (market?.builtin ?? []).filter(matchesQuery), [market?.builtin, matchesQuery]);
  const connectedFiltered = useMemo(() => connectedList.filter(matchesQuery), [connectedList, matchesQuery]);

  const showConnected = filter === 'all' || filter === 'connected';
  const showMarket = filter === 'all' || filter === 'market';
  const showDiscover = filter === 'all' || filter === 'discover';
  const showBuiltin = filter === 'all' || filter === 'builtin';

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

        <MdStatusBanner tone="info">
          第三方插件与本工作台同级运行于 DSH，无法由本页直接一键安装或卸载。复制仓库安装地址或 AI 指令，在 DSH 侧栏「插件 → 添加插件」中即可安装；涉及社区未审核插件请注意核对源码。
        </MdStatusBanner>

        {market?.warning ? <MdStatusBanner tone="warning">{market.warning}</MdStatusBanner> : null}

        {showConnected ? (
          <section className="uc-plugins-section" aria-label="已接入的外部插件">
            <div className="uc-section-head">
              <h2 className="uc-section-title">已接入的外部插件（{connectedFiltered.length}）</h2>
            </div>
            {connectedFiltered.length === 0 ? (
              <div className="uc-surface-card uc-empty-state">
                <span>尚未接入其他校园扩展插件。可以从下方插件市场安装，例如「NotifAI 全校公开通知」。</span>
              </div>
            ) : (
              <div className="uc-plugins-grid">
                {connectedFiltered.map(item => (
                  <PluginCard
                    key={item.id}
                    item={item}
                    connectedInfo={item}
                    tabId={uiTabByPluginId.get(item.id)}
                    onSelectTab={onSelectTab}
                    onShowSnackbar={onShowSnackbar}
                  />
                ))}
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
                  {verifiedItems.map(item => (
                    <PluginCard
                      key={item.id}
                      item={item}
                      connectedInfo={connectedById.get(item.id)}
                      tabId={item.tab || uiTabByPluginId.get(item.id)}
                      onSelectTab={onSelectTab}
                      onShowSnackbar={onShowSnackbar}
                    />
                  ))}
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
                  {communityItems.map(item => (
                    <PluginCard
                      key={item.id}
                      item={item}
                      connectedInfo={connectedById.get(item.id)}
                      tabId={item.tab || uiTabByPluginId.get(item.id)}
                      onSelectTab={onSelectTab}
                      onShowSnackbar={onShowSnackbar}
                    />
                  ))}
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
                {discoveredItems.map(item => (
                  <PluginCard
                    key={item.repoUrl || item.id}
                    item={item}
                    connectedInfo={connectedById.get(item.id)}
                    tabId={uiTabByPluginId.get(item.id)}
                    onSelectTab={onSelectTab}
                    onShowSnackbar={onShowSnackbar}
                  />
                ))}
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
              {builtinItems.map(item => (
                <PluginCard
                  key={item.id}
                  item={item}
                  tabId={item.tab}
                  onSelectTab={onSelectTab}
                  onShowSnackbar={onShowSnackbar}
                />
              ))}
            </div>
          </section>
        ) : null}
      </div>
    </div>
  );
}
