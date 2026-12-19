# 插件扩展与前端协作指南

**项目目标是打造面向中国科大学生的 USTC Automatic Personal AI Agent（自动个人 AI Agent）**。`dsh-ustc-campus`（自 `1.0.0-beta.1` 起）采用**高内聚、低耦合**的开放插件内核，参考 [yetone/magpie](https://github.com/yetone/magpie) 的扩展运行时设计：你可以开发一个**独立的 DSH 同级插件**，通过标准接口向「科大校园工作台」贡献新页签、校务卡片、外部日程/待办源、自定义资讯源、本地日程联动与完整推荐画像，无需修改主仓库或宿主源码。

- **插件市场目录**：[`TwinJades/dsh-ustc-campus-plugins`](https://github.com/TwinJades/dsh-ustc-campus-plugins)（欢迎提 PR 自荐或提交社区插件）
- **独立示范外部插件**：[`Enthusjast/dsh-ustc-notifai`](https://github.com/Enthusjast/dsh-ustc-notifai)（从主仓库解耦拆出的第一个完整插件，已移交 NotifAI 团队维护）

---

## 一、前端设计与风格协作规范（欢迎共创！）

为保持工作台交互体验、可访问性与视觉规范一致，**建议所有前端开发与界面贡献者（含 AI 辅助开发）配合使用以下两个开源 Skill**：

1. **Google Chrome `modern-web-guidance`**（现代 Web 平台最佳实践、语义化 HTML、可访问性与性能防坑）
   - 原仓库：<https://github.com/GoogleChrome/modern-web-guidance>
   - 安装命令：`npx skills add GoogleChrome/modern-web-guidance`（或 `npx modern-web-guidance@latest install`）
2. **Material Design 3 (`material-3`)**（MD3 设计 Token、组件规范、自适应布局与对比度审计）
   - 原仓库：<https://github.com/hamen/material-3-skill>
   - 安装命令：`npx skills add hamen/material-3-skill --skill material-3 -y`

> **欢迎设计共创与新风格探索**
> 我们非常欢迎社区同学提出界面优化建议、全新排版设计或自定义主题风格，**甚至重新设计整个工作台前端**！也欢迎使用审美能力出众的大模型（如 Claude Opus 5.5 等）参与前端打磨与视觉重构。只要核心扩展契约保持稳定，前端欢迎百花齐放。

---

## 二、开放边界与安全红线

| 能力域 | 是否开放 | 说明 |
| :--- | :--- | :--- |
| **前端工作台 UI** | **开放** | 新增顶层页签（Tab）、校务页功能卡、常用网站入口、应用内深链（`/ext/<pluginId>/...`）、共享 MD3 组件库（`kit`）与主题/日程上下文（`campus`）。每个外部界面自动包有 `PluginErrorBoundary`，单个插件报错不会导致工作台白屏。 |
| **完整本地推荐画像** | **完全开放** | `ustcCampusExt.profile` 支持读写完整脱敏画像（自动学籍特征、常驻校区、五育缺口、关注阶段、兴趣词、屏蔽词）、直接调用推荐排序引擎、上报反馈与注册来源中文名。 |
| **本地日程与待办读写** | **开放** | `ustcCampusExt.localAgenda` 支持读写本地待办、便笺与活动（建议在 `id` 中带插件专属前缀，避免冲突），以及监听变更。 |
| **外部日程/待办数据源** | **开放** | `ustcCampusExt.agendaSources.register(...)` 一次接入，自动同步到桌面周历、同步时间及 AI 综合日程工具 `campus_agenda`，并按源独立隔离超时与故障。 |
| **自定义资讯源** | **开放** | `ustcCampusExt.feedSources.register(...)` 支持编写自定义抓取与解析逻辑，自动融入「资讯」页筛选、收藏与排序。 |
| **账号非敏感生命周期** | **开放** | `ustcCampusExt.account` 广播登录核实、会话恢复、退出/换号清场（`onInvalidated`）、热更新前释放（`onBeforeReplace`），用于及时清理外部插件自身的个人缓存。 |
| **只读校务数据门面** | **开放** | `ustcCampusExt.schoolData` 提供课表、成绩、考试、培养方案、二课、Blackboard、班车等只读查询接口。 |
| **校方登录态受控请求** | **按能力开放（API 1.1）** | 仅当插件清单声明 `capabilities: ['school-authenticated-request']` 时，setup 收到 `pluginCtx.schoolRequest.request({ url, method?, form?, json?, accept? })`。宿主内部复用学校会话，只允许 HTTPS `*.ustc.edu.cn`，返回受限的 `{ ok, status, location, contentType, body, error }`；不暴露 Cookie、Set-Cookie、凭据、原始请求上下文或 `withSchoolRequest`，不改变登录流程。 |
| **核心登录与会话层（`school.mjs`）** | **不开放（核心黑盒）** | 学号凭据库、浏览器 Profile、Cookie、二次验证（MFA）以及 `withSchoolRequest` / `withSchoolPage` **绝不向外部插件暴露**，防止恶意插件篡改登录流程或直接操作高风险校务写接口；登录态只能通过 `schoolData`、声明 `school-authenticated-request` 的 `schoolRequest` 等宿主受控能力使用。 |
| **日程页“更多选项”菜单与右侧叠卡** | **不开放** | 保持日程页简洁一致，不提供局部菜单与叠卡插槽。 |

---

## 三、面向未来 Web 迁移的解耦原则

为了将来能平滑迁移到“校内服务器 + 标准统一身份认证 + 官方接口 + Gemini 式网页对话应用”，建议所有插件遵循**“核心逻辑与宿主薄适配分离”**：

1. **AI 工具走标准 MCP**：插件自带的 AI 工具尽量独立向宿主注册为标准 MCP Server（参考 `dsh-ustc-notifai` 的 `src/mcp.mjs`），不要硬编码进主插件子进程。
2. **前端页面不直接依赖 DSH API**：页签组件只接收 `CampusApp` 传入的 `props`（`kit`、`campus`）并通过自身后端 HTTP API（如 `/api/ustc-xxx`）通信，不直接在组件里调用 DSH 内部对象。
3. **只消费结构化数据与生命周期钩子**：通过 `ustcCampusExt` 读写画像、日程与账号事件，避免直接跨目录读写主插件的私有文件。

---

## 四、最小接入示例（Campus Plugin API v1）

### 1. 后端接入（`src/host.mjs`）

```js
export const inject = ['profileContext', 'connection'];

export function apply(ctx) {
  // 自身路由与状态独立维护，不阻塞于主插件是否存在
  ctx.inject(['ustcCampusExt'], (scope) => {
    const ext = scope.ustcCampusExt;
    const reg = ext.registerPlugin(
      {
        id: 'my-campus-plugin',
        name: '我的校园插件',
        version: '0.1.0',
        api: '^1',
        description: '示例扩展插件',
        repository: 'https://github.com/yourname/my-campus-plugin'
      },
      (pluginCtx) => {
        // 1. 注册外部日程数据源
        pluginCtx.onDispose(ext.agendaSources.register({
          id: 'my-source',
          label: '我的外部日程',
          requiresSchoolAccount: false,
          load: async ({ from, through }) => ({ entries: [], tasks: [], complete: true })
        }));

        // 2. 换号/退出时清理个人缓存
        pluginCtx.onDispose(ext.account.onInvalidated(() => {
          // clear user-scoped cache
        }));

        // 3. 需要带学校登录态访问校内接口时，在清单声明
        //    capabilities: ['school-authenticated-request']，然后：
        // const res = await pluginCtx.schoolRequest.request({
        //   url: 'https://example.ustc.edu.cn/path',
        //   method: 'GET',
        //   accept: 'text/html'
        // });
        // res: { ok, status, location, contentType, body, error }
      }
    );
    return () => reg.dispose();
  });
}
```

### 2. 前端页签接入（`src/client.mjs`）

主工作台在 `globalThis[Symbol.for('dsh-ustc-campus.ui.v1')]`（并在支持的宿主中同步通过 `ustcCampusUI`）暴露秩序无关的注册表：

```js
const UI_SYMBOL = Symbol.for('dsh-ustc-campus.ui.v1');

function getUiRegistry() {
  return globalThis[UI_SYMBOL] ?? null;
}

export function apply(ctx) {
  ctx.effect(() => {
    const ui = getUiRegistry();
    if (!ui) return undefined;
    const disposeTab = ui.registerTab({
      id: 'my-tab',
      pluginId: 'my-campus-plugin',
      label: '示例页',
      subtitle: '第三方扩展页签',
      order: 60,
      Component: MyTabView
    });
    return () => disposeTab();
  });
}
```

---

## 五、上架到插件市场 & 被 GitHub 自动发现

> [!IMPORTANT]
> **请务必为你的插件仓库添加 GitHub Topic：`dsh-ustc-campus-plugin`**（注意是**单数 `plugin`**，不是 `plugins`）。
> 在你插件仓库的 GitHub 主页右侧 **About → ⚙️ → Topics** 填入 `dsh-ustc-campus-plugin`（或运行 `gh repo edit <owner/repo> --add-topic dsh-ustc-campus-plugin`），主工作台与插件市场索引脚本才能自动发现并检测到你的插件。

1. **自动发现**：只要将你的 DSH 插件 GitHub 仓库添加 Topic **`dsh-ustc-campus-plugin`**，就会被插件市场仓库的定时索引脚本扫描并在工作台「插件 → GitHub 发现」中展示（标注为未审核）。
2. **发布建议（推荐附带 `.tgz` 与防篡改锁定）**：发布版本时运行 `npm pack` 并把生成的 `.tgz` 上传到 GitHub Releases。工作台一键安装会优先校验并安装 Release `.tgz`，无需在用户机器上触发构建；若仓库内已提交构建产物（`lib/client.js`），建议在 `package.json` 中使用 `prepack` 而非 `prepare` 脚本，防止从 Git URL 安装时被 DSH `pnpm allowBuilds` 拦截。对于合入 `verified/` 已审核目录的插件，清单强制锁定 `version`、`tgzUrl` 与 `sha256`（后续发版通过审核版本间 diff PR 升级），防止过审后上游悄悄篡改安装包。
3. **提交到插件市场**：Fork [`TwinJades/dsh-ustc-campus-plugins`](https://github.com/TwinJades/dsh-ustc-campus-plugins)（仓库内置 `AGENTS.md`，Fork 后可直接让 AI 助手一键生成清单并提交符合规范的 PR），按该仓库 `CONTRIBUTING.md` 提交 `community/<id>/manifest.json`（保留你自己的 `README.md`）并发起 PR，由维护者核查后合入「社区自荐 · 未审核」或「作者已审核」分区。若后续发现存在供应链投毒等严重安全风险，插件将被市场 `blocked.json` 紧急下架并在用户端标红警示。
