# 更新日志

科大校园工作台（`dsh-ustc-campus`）的版本变化，面向使用者。

- 日期均为北京时间（UTC+8）。
- 内容来自 [GitHub Releases](https://github.com/TwinJades/dsh-ustc-campus/releases)、[npm 发布记录](https://www.npmjs.com/package/dsh-ustc-campus?activeTab=versions) 和仓库提交历史；每节附来源链接。
- 没有单独发布过的版本，在首次带上这些改动的版本下注明。

## v1.0.1 — 2026-12-25

- **适配教务系统入口页改版**：`/for-std/course-table`、`/for-std/exam-arrange`、`/for-std/program` 等入口不再跳转到带内部编号的地址后，课表、考试、培养方案与连接状态仍可正常读取；从页面内联脚本识别学号与方案编号，保留旧跳转兼容，登录页判定不再被页面脚本注释误触发（#20）。
- 新增第 10 个内置模块 **学校邮箱**（`mail`）：复用学校账号会话读取科大邮箱文件夹、邮件摘要、正文与附件（MCP 只读工具），并在主对话确认后支持标记已读/未读、发送邮件和附件（原生工具）；发送前列出收件人、抄送、密送、主题、正文摘要与附件名，发送后回读已发送文件夹，结果不明时只读核对不自动重发。关闭模块后 MCP 与原生工具一并停用。
- 写入结果区分 `reported`、`rejected` 与 `uncertain`；已受理不再误报为未知，也不会自动重发。西区图书馆预约返回 `code:0` 后即使回读未命中，也保留已受理回执并只读核对本人记录。
- 二课取消报名区分活动详情与本人报名记录，确认后重新核对取消资格；更新包遇到临时网关错误最多重试一次，区分检查、下载、校验、替换和回退故障；校务网络报告区分学期、成绩、考试与班车，成绩和考试只读请求遇到连接重置时最多重试一次；西区预约查询共享 40 秒读取预算，不重试写入。

## v1.0.1-beta.2 — 2026-12-23

- 写入结果区分 `reported`（已收到校方成功回复但官方回读未确认）、`rejected`（校方明确业务拒绝）与 `uncertain`（无有效响应或响应不可解析）；已受理不再误报为未知，也不会自动重发。
- 西区图书馆预约返回 `code:0` 后即使回读未命中，也保留已受理回执并只读核对本人记录。
- MCP 工具描述、回执卡与诊断文案同步新状态。

## v1.0.1-beta.1 — 2026-12-21

- 二课取消报名区分活动详情与本人报名记录，确认后重新核对取消资格（#10）。
- 更新包遇到临时网关错误时最多重试一次，区分检查、下载、校验、替换和回退故障（#12）。
- 校务网络报告区分学期、成绩、考试与班车；成绩和考试只读请求遇到连接重置时最多重试一次（#13）。
- 西区预约查询共享 40 秒读取预算，区分登录和读取预约记录超时，不重试写入（#14）。
- 校园办事指南与网站导航移至[独立插件](https://github.com/TwinJades/dsh-ustc-campus-guides/releases/tag/v0.1.0)，工作台保留帮助和排障。原来关闭指南的用户升级后仍隐藏其工作台入口。

## v1.0.0 — 2026-12-21

- Blackboard 作业上传前由本人核对一次。提交后核对官方记录，结果不明时重复请求只复查，不重发。
- 周历在较矮窗口也能看到作业截止时间，滚动时保留屏幕外的截止提醒。
- 也西书架与评课社区可分别开关；升级会保留原来同时关闭的选择。
- 综合日程分别标明各来源时效；切换学校账号后旧请求与确认失效。

## v1.0.0-beta.6 — 2026-12-19

- **开放插件受控校方请求能力（Campus Plugin API 1.1）**：新增 [school-request.mjs](src/school-request.mjs)，插件清单声明 `school-authenticated-request` 后可在 setup 拿到 `schoolRequest.request(...)`，由宿主内部复用学校会话访问 HTTPS `*.ustc.edu.cn`，返回受限的 `{ ok, status, location, contentType, body, error }`；仍然不暴露 `school.mjs`、Cookie、凭据、MFA、`withSchoolRequest` 或 `withSchoolPage`，也不允许插件篡改登录流程。
- **请求边界与脱敏**：仅允许 GET/HEAD/POST/PUT/PATCH/DELETE、仅允许表单或 JSON 请求体、默认不自动跟随重定向、限制请求/响应大小与超时，响应不返回 Set-Cookie 或原始响应头；外部插件旧 API `^1` 保持兼容。

## v1.0.0-beta.5 — 2026-12-18

- **9 个内置模块真正插件化，支持开关滑条按需启停**：
  - 新增统一内置插件声明表 [builtin-plugins.mjs](src/builtin-plugins.mjs) 与原子持久化存储 [plugin-state.mjs](src/plugin-state.mjs)（`ustc-campus/plugin-state.json`），将原有 8 个内置模块与新拆出的第 9 个内置模块 **`campus-guides`（校园办事指南与网站导航）** 全部纳入独立声明、边界校验与开关管控。
  - 校务页原 10 个硬编码「常用网站直达」入口按归属拆绑：教务课表归属 `academics`、Blackboard 归属 `blackboard`、青春科大归属 `youth`、西区/高新图书馆归属 `library`、评课社区/也西书架归属 `materials-reviews`；其余「我的科大」「学工系统」「教务指南」与 `ustc-guidelines`、`ustc-sites` 对话技能一并收归 `campus-guides`。
- **内置模块与外部扩展双向开关（全链路真隔离）**：
  - 在「插件」页中为**所有 9 个内置模块**及**所有已安装/已接入的外部扩展插件**均新增 MD3 滑动开关（[`MdSwitch`](src/client/ui.jsx) 基于原生 `<input type="checkbox" role="switch" switch>` 构建）；关闭后页面卡片进入停用状态并收起「打开页面」按钮。
  - 关闭任意模块后立即全链路生效：`CampusApp` 与 `ServicesView` 实时隐藏其对应导航页签、班车/成绩考试/学业卡片及归属直达网址（`plugins` 导航页永久保留，防止误关后无法恢复）；`account-data.mjs` 跳过其后台校务请求且不产生误报；`host.mjs`、`mcp-host.mjs`、`mcp.mjs`、`tools.mjs`、`skills.mjs` 同步拦截对应后端操作、对话工具与指南技能；`ext-host.mjs` 同步停用外部扩展注入的日程/资讯数据源。
  - 外部扩展自动探测宿主 `pluginManager` 开关接口（`setBundleEnabled` / `enableBundle`+`disableBundle`），在原版 DSH 暂未开放该接口时平滑切换为工作台内软开关并明确提示。

## v1.0.0-beta.4 — 2026-12-18

- **修复热更新（HMR）触发 `css-what` `AttributeAction.Element` 导入崩溃（#11）**：新增懒加载 HTML 解析门面 [html.mjs](src/html.mjs)，移除 10 个核心模块顶层对 `cheerio` 的静态导入；并在检测到 DSH HMR 清理 CJS 缓存导致的局部循环依赖错误时自动清理并重加载本地解析缓存。
- **修复重启后仍残留“插件当前不可用”假警报（#11）**：`updater.mjs` 在全新进程/实例启动正常时，会自动清理磁盘上遗留的 `update_unrecovered` 故障记录，不再误报。
- **插件市场供应链防篡改校验与紧急下架**：
  - `verified/` 已审核插件支持（并在市场中强制）通过 `version` + `tgzUrl` + `sha256` 锁定已审计安装包；安装器只拉取钉死地址并核对文件 SHA-256，校验不通过立即中止安装且不提供手动兜底，防止过审后上游悄悄替换包内容。
  - 接入插件市场 `blocked` 黑名单机制：被市场紧急下架的插件会从列表过滤、禁止新安装，并对已安装用户展示红色安全警示、提示立即卸载。

## v1.0.0-beta.3 — 2026-12-18

- **修复插件一键安装误退回源码及 `allowBuilds` 报错**：当 `api.github.com` 遇到匿名限流或超时失败时，`downloadVerifiedReleaseTgz` 新增基于 `releases.atom` 的免限流回退解析，在仓库已转让或 API 受限的情况下依然能精准命中并校验 Release `.tgz` 安装包；若某插件确未提供 Release `.tgz` 且触发 pnpm 的 `ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED`，弹窗直接给出清晰的中文说明并引导复制仓库地址安装。
- **插件重复来源全链路去重**：服务端市场严格按 `verified > community > discovered` 对插件 `id` 与 `repo` 双键去重（避免仓库更名/转让后同时在「GitHub 发现」重复出现，也清理重复的 `tagged.json` 项）；前端「全部」视图中已安装的插件只保留在顶部「已安装的扩展插件」分组，不再在下方市场列表中重复渲染。

## v1.0.0-beta.2 — 2026-12-17

- **「插件」页直接一键安装与安全卸载**：通过 DSH 宿主 `pluginManager` 服务，支持在工作台「插件」页识别当前 DSH 配置已安装的校园扩展插件，并提供带明确二次确认（未审核社区插件附带风险提示）的**一键安装**与**安全卸载**能力，以及需要重启时的顶栏提醒。
- **安装校验与自动降级**：安装前优先从目标插件 GitHub Releases 拉取 `.tgz` 并执行 tar 结构、`package.json` 标识与 `dsh.bundle` 校验，无 Release 资产时自动回退到 `github:owner/repo`；卸载严格限定校园扩展白名单，绝不误删宿主组件或其他无关插件。当集成宿主未开放 `pluginManager` 时，自动优雅降级为复制仓库安装地址与 AI 安装指令。

## v1.0.0-beta.1 — 2026-12-17

- **开放插件化架构（Campus Plugin API v1）**：参考 Magpie 扩展机制重构内核，暴露后端 `ustcCampusExt` 与前端 `ustcCampusUI` 扩展接口，支持第三方 DSH 插件注册独立工作台页签、校务页功能卡片、常用网站入口、应用内深链、完整本地推荐画像读写、本地日程读写、外部日程/待办数据源、自定义资讯源与账号非敏感生命周期事件，并自带 `onDispose` 逆序清理与 `PluginErrorBoundary` 崩溃隔离；`school.mjs` 统一身份认证、凭据库与浏览器页面保持核心黑盒，不向外部开放。
- **新增「插件」工作台页面**：内置与「日程 / 资讯 / 校务」平级的「插件」页，展示已接入外部插件、内置模块、社区插件市场（`dsh-ustc-campus-plugins`，区分作者已审核与社区自荐·未审核）及 GitHub Topic 发现（`dsh-ustc-campus-plugin`）。
- **NotifAI 拆分为独立插件 `dsh-ustc-notifai`**：原内置 NotifAI 全校公开通知功能与独立 MCP 工具（`notifai_search` / `notifai_detail`）已完整剥离至独立插件仓库 [`dsh-ustc-notifai`](https://github.com/TwinJades/dsh-ustc-notifai)。从 `0.6.x` 升级后安装 `dsh-ustc-notifai` 时，会自动无损迁移旧目录中的 `notifai.sqlite` 缓存、收藏与待办关联；升级前排好的页签顺序也会继续保留。

## v0.6.3 — 2026-12-16

- 修复青春科大为附件名追加序号后，已提交作品仍提示无法核实的问题。核对时仍要求活动、作品名、附件数量和上传地址一致。
- 提交结果待核实时，查看作品会重新读取校方记录。核对成功后刷新日程，不会重新上传或提交。

[反馈问题](https://github.com/TwinJades/dsh-ustc-campus/issues) · [正式版](https://github.com/TwinJades/dsh-ustc-campus/releases/tag/v0.6.3)

## v0.6.2 — 2026-12-16

- 修复原版 DSH 中仅能收藏活动、无法调用二课作品、报名、图书馆预约和故障反馈工具的问题。提交仍需本人确认。
- 客户端统一从 `lib/client.js` 加载。原版继续独立更新，集成安装可关闭独立更新并保留版本信息。

[反馈问题](https://github.com/TwinJades/dsh-ustc-campus/issues) · [正式版](https://github.com/TwinJades/dsh-ustc-campus/releases/tag/v0.6.2)

## v0.6.1 — 2026-12-16

- 二课作品到截止时从周历和待办移除，已提交仍在「已完成」。只有活动结束时间时，学校未明确关闭提交就保留提醒。
- 修复桌面作品附件被当作 Blackboard 表单处理的问题。提交前核对本人作品记录，状态不明时只提示重新核对。
- 桌面和主对话均可查看已有作品。明确选择修改、核对原作和最终附件并确认覆盖后，才能改名或替换全部附件。结果不明时只查状态，不重复发送。

已用真实账号只读核对本人列表、活动详情和空作品记录。提交、修改及报名 Ask 的写入流程仅做合成回归，未向学校提交材料或报名。

[反馈问题](https://github.com/TwinJades/dsh-ustc-campus/issues) · [正式版](https://github.com/TwinJades/dsh-ustc-campus/releases/tag/v0.6.1)
## v0.6.0 — 2026-12-15

本版包含 `0.6.0-beta.1` 至 `0.6.0-beta.3` 的登录、更新通道、历史回退、引导、自动反馈和跨平台适配，并新增以下二课能力：

- **二课作品不再占满周历**：按校方 `form` 区分参与方式，`form=1` 的提交作品类项目只在截止日（`attaEndTime`，未给出时用活动结束时间）画点并进入待办；已提交（`workStatus=1`）进入已完成，不占小时格。现场参与类活动保持原样。旧报名快照会重新读取，作品截止可跨周显示；列表缺少 `form` 时从校方详情安全补充，不按活动时长猜测。
- **作品提交**：在日程待办或作品详情点「提交作品」，核对活动、作品名和附件后确认；主对话也可用 `campus_submit_youth_work` 指定本机完整路径。提交前重新核对本人报名、权限、格式、身份与作品状态，只允许首次提交，不覆盖已交作品；支持 1–10 个附件和合计 300 MiB，结果不明时只核对状态、不重试。上传后以校方作品记录回读核实。
- **报名额外信息**：常规活动需要院系、班级、自定义字段、手机或邮箱时，由本人在原版 DSH Ask 中填写，答案不交给模型，也不回显在错误或日志中；填写后仍需本人最终确认。报名说明参考图显示在对话卡片中。马拉松专项等特殊资料仍引导到官网办理。
- **确认与安全**：二课写入前重新检查资格、表单或作品状态，拒绝、取消、只读和状态变化不会发出写入；取消或结果不明后不会自动重发。

### 验证与限制

Windows 上已运行合成数据回归测试，包括二课日历投影、作品上传与回读、主对话工具与 Ask 流程、前端确认卡片和周历/待办交互。真实二课作品提交及 Ask 填表仍需在真实活动上由本人确认后验收；三平台 CI 与真实校务验收结果以发布记录为准。

## v0.6.0-beta.3 — 2026-12-15

从尝鲜版打开 **校园 → 右上角 (i) → 检查更新**，核对版本后安装；也可以下载本页 `.tgz` 原地安装。稳定版仍为 [v0.5.2](https://github.com/TwinJades/dsh-ustc-campus/releases/tag/v0.5.2)。

- **登录**：支持系统 Chrome、Edge、Chromium 和原版 Firefox。优先使用上次验证成功的浏览器。缺少或无法启动时，可确认下载专用 Chromium。Safari 本身不作为登录引擎。
- **历史版本**：支持独立更新时，在信息面板中选择最近五个能从本机安装包核实的历史版本。只替换插件，不恢复数据，不改变通道。仅下载的包不算历史；首次使用可能没有记录，旧版可能没有回退入口。
- **引导与设置**：首次进入工作台可跳过四步引导；右上角齿轮可重看、选主题和配色。
- **公开反馈**：「设置 → 隐私与反馈」中「自动报告插件故障」「参与兼容性反馈」默认开启，可独立关闭。已登录 GitHub CLI 时，以当前 GitHub 账号自动公开提交技术故障或在[专帖 #9](https://github.com/TwinJades/dsh-ustc-campus/issues/9)反馈运行情况，无逐次预览。只发送版本、系统、架构、浏览器、预定义检查结果或工具和故障分类等固定字段，不发送原始日志、学校身份、业务内容或聊天。主对话中的建议和诊断仍需本人核对全文后批准。

- **词元工坊专项许可**：仅从本版起、明确附带声明的版本允许中国科大词元工坊内置、适配并随内测版和正式版分发。完整条件见 README；其他项目仍适用原许可。

Windows、macOS、Ubuntu 三个平台的 GitHub 托管运行器已通过合成登录、专用 Chromium 与原版 Firefox、系统凭据读写清理和实际安装包加载检查。本机用合成数据验证了 Windows 凭据管理器和 Edge 工作台交互，包括窄窗、深色、回退断连和复制路径。三平台自动化使用本地合成网页，不等同于真实校务验收。原版 Firefox 在学校网站上的登录和本人验证、Snap 与 macOS/Linux 真机校务仍需反馈。故障请[另开 Issue](https://github.com/TwinJades/dsh-ustc-campus/issues)，不要附账号、日志或附件。

## v0.6.0-beta.2 — 2026-12-14

### 从 Beta 1 更新

打开 **校园 → 右上角 (i) → 尝鲜版 → 检查更新**，确认目标是 `0.6.0-beta.2` 后再点「立即更新」。若宿主不支持直接替换，可下载本页 `dsh-ustc-campus-0.6.0-beta.2.tgz` 原地安装。无需先卸载或退出学校账号。稳定版用户可继续使用 [v0.5.2](https://github.com/TwinJades/dsh-ustc-campus/releases/tag/v0.5.2)。

### 本次变化与测试重点

- **校务与登录**：顶栏、考试、成绩、培养方案共用学校账号状态。网络或教务服务失败不再当作未登录。请留意后台登录恢复后能否自动看到日程和校务数据；换号后旧学期和旧考试不应残留。
- **二课查询 [#6](https://github.com/TwinJades/dsh-ustc-campus/issues/6)**：列表读取失败时区分超时、网络、上游服务和解析问题，方便判断下一步。欢迎复测「已结束」带关键词的查询。
- **二课填表 [#7](https://github.com/TwinJades/dsh-ustc-campus/issues/7)**：需本人填表时，对话返回活动名、资料类型、插件内场次详情和官网「我要报名」入口。插件不会代填或提交。
- **校务 → 常用网站直达**：新增「学工系统」链接。

### 已知限制与反馈

官网的活动详情为同址弹窗，官网链接只能打开报名列表，仍需按名称核对场次。尚未确认 #6 的偶发失败是否与关键词或分页大小有关。macOS 和 Linux 尚未完成真机验证。

如遇异常，请在原 Issue 或 [GitHub Issues](https://github.com/TwinJades/dsh-ustc-campus/issues) 留下版本、操作步骤和错误类别，不要附带学号、凭据或原始日志。

## v0.6.0-beta.1 — 2026-12-14

这是 0.6.0 的首个公开测试版。日常使用可继续留在 [v0.5.2 稳定版](https://github.com/TwinJades/dsh-ustc-campus/releases/tag/v0.5.2)。

### 如何试用

1. 下载本页附件 `dsh-ustc-campus-0.6.0-beta.1.tgz`，在 DSH「插件 → 添加插件」中填入文件的完整本地路径，原地安装，无需先卸载。不要下载源码 ZIP。
2. 打开「校园 → 右上角 (i)」，确认版本为 `0.6.0-beta.1`。若想继续接收测试版，在「更新通道」选「尝鲜版」。默认选「稳定版」。

### 这次请重点测试

- **更新通道**：尝鲜版同时检查 Beta 和正式版，点「立即更新」才安装。切换后重启，确认偏好仍在。保存失败会提示仍在使用哪个通道，并保留之前的更新结果。
- **账号与日程**：本次重新整理了学校登录、课表读取和后台同步。请留意重启后的课表、考试、BB 作业分类、二课和图书馆预约是否正常；换账号后，原账号隐藏的校方事项不应影响新账号。

### 已知限制与反馈

- 0.5.2 没有通道选择器，首次试用需手动安装。如果已从仓库安装 `0.6.0`，它的版本号高于本次 Beta，也不会收到升级提示。切回稳定版不自动降级。由宿主统一更新的版本不提供通道选择。
- macOS 和 Linux 尚未完成真机验收。遇到问题可在校园页点「报告问题」，或到 [GitHub Issues](https://github.com/TwinJades/dsh-ustc-campus/issues) 反馈。请附系统、插件版本和复现步骤，不要上传学号、凭据、Cookie 或未脱敏的截图。

## v0.5.2 — 2026-12-14

- **更新提示**：不再把历史热更新记录显示成正在刷新。本机版本高于 GitHub 最新发布版时分别标明两个版本。

- **跨平台凭据保存**：学校账号密码除 Windows 凭据管理器外，新增 macOS 钥匙串和 Linux Secret Service；凭据保存不可用时改为手动登录。
- **浏览器回退与手动安装**：学校浏览器在 Chrome／Edge 不可用时，依次回退到系统 Chromium 和 Playwright 管理的 Chromium。Playwright Chromium 不会自动下载，只在手动触发时安装到插件自己的目录。
- **可关闭插件自更新**：插件配置 `selfUpdate: false` 时，插件不再提供检查更新和安装，校园页 `(i)` 改为提示「此版本由宿主统一更新」。

**验证范围**：macOS 和 Linux 仅完成静态代码适配，尚未真机验证。下载流程的自动化测试不代表已在各平台完成真实联网安装。

## v0.5.1 — 2026-12-13

新增四个校园对话技能，可以直接问 AI，也可以用命令指定：

- `/ustc-guidelines`：先读分类目录，再查校方原文，覆盖本研教务、证明、学生事务、就医、场馆等；第二课堂制度暂不收录。
- `/ustc-sites`：按用途找网站，区分西区与高新图书馆、校园网与校外访问，以及校方与社区入口。
- `/ustc-campus-help`：查询登录、日历导入、页面排序、通知与待办等插件用法。
- `/ustc-campus-diagnosis`：按来源排查故障，区分未连接、超时和旧缓存；不会自动发布反馈。

帮助与排障按已安装版本读取仓库文档。查原文需要联网，不需要安装 Python 或 uv。没有提高插件的最低宿主版本；技能和按需加载是否可用取决于宿主支持。

来源：[Release v0.5.1](https://github.com/TwinJades/dsh-ustc-campus/releases/tag/v0.5.1) · [功能指南](https://github.com/TwinJades/dsh-ustc-campus/blob/v0.5.1/docs/campus-capabilities.md) · [排障问答目录](https://github.com/TwinJades/dsh-ustc-campus/blob/v0.5.1/docs/troubleshooting.md#目录) · [改动范围](https://github.com/TwinJades/dsh-ustc-campus/compare/v0.5.0...v0.5.1)

## v0.5.0 — 2026-12-13

- **综合日程**：对话中一次查课程、考试、已报名二课、图书馆预约、本地事项和 Blackboard 截止时间。桌面「同步时间」按来源显示最近读取时间和旧缓存。
- **校务同步**：Blackboard 识别访客门户并按需恢复登录，按教务选课名单筛本学期作业。修复西区图书馆统一认证跳转和超时误判；日程按来源显示故障及报告入口（[#5](https://github.com/TwinJades/dsh-ustc-campus/issues/5)）。
- **刷新与界面**：班车和考试手动刷新会重查校方数据；校务入口改为图标加名称；修正资讯搜索、推荐和 NotifAI 的阅读体验。

**提交行为变更**：Blackboard 接受指定的本机绝对路径直接提交，或从校园页手选文件后点击提交；没有二次确认，不再保存附件副本或回执。结果不明时请先到校方记录核对。二课和图书馆仍需本人确认。

来源：[Release v0.5.0](https://github.com/TwinJades/dsh-ustc-campus/releases/tag/v0.5.0) · [改动范围](https://github.com/TwinJades/dsh-ustc-campus/compare/v0.4.3...v0.5.0)

## v0.4.3 — 2026-12-08

- **Blackboard 按需登录**：会话有效就直接使用，过期才从 Blackboard 官方入口尝试恢复；校外网络会先经过学校的校外访问验证。使用已保存的凭据，不后台保活。校方要求本人验证时，校园页仍提供验证入口。普通 Blackboard 会话过期不会把教务账号标成掉线，也不会重交作业（[#1](https://github.com/TwinJades/dsh-ustc-campus/issues/1)）。
- **用 AI 排查故障**：在校园页点「报告问题」会另开对话，AI 只读排查本机可访问的信息，整理现象、脱敏证据和复现步骤；发送到 GitHub 前仍须由你核对全文并确认（[#4](https://github.com/TwinJades/dsh-ustc-campus/issues/4)）。
- **热更新**：修复从 0.4.2 等旧版热更新后学校浏览器驱动无法加载、登录状态无法核对的问题；无法确认旧浏览器已释放时不继续替换（[#3](https://github.com/TwinJades/dsh-ustc-campus/issues/3)）。
- 修复打开「资讯」即白屏；校园 `(i)` 信息抽屉里的 QQ 图标可查看交流群号 `1139146562`。

**版本说明**：v0.4.3 的最终内容是提交 [`2d90dbd`](https://github.com/TwinJades/dsh-ustc-campus/commit/2d90dbde0f55ecd8bdd0712c4cbfafd7b5dcb1b1)（12-08 18:51），Release 页面发布于当天 16:55，之后更新到该提交。已安装早期 v0.4.3 的用户不会收到同版本提示，需要重新下载 Release 页面的 `dsh-ustc-campus-0.4.3.tgz` 原地覆盖，不必卸载或清除校园数据。npm 上的 0.4.3 于 12-09 21:16 发布，打包自同一提交。

来源：[Release v0.4.3](https://github.com/TwinJades/dsh-ustc-campus/releases/tag/v0.4.3) · [改动范围](https://github.com/TwinJades/dsh-ustc-campus/compare/v0.4.2...v0.4.3)

## v0.4.2 — 2026-12-08

- 修复后台自动登录期间短窗口等待、避免并发读取误报未连接，同时保留人工登录／二次验证快速失败和 Blackboard 静默重连（[#1](https://github.com/TwinJades/dsh-ustc-campus/issues/1)）。
- 浏览器故障细分为驱动、缺失、配置占用、启动、页面异常 5 类原因并支持瞬时锁重试；热替换前优先关闭学校浏览器上下文；修复 MCP 状态和 IPC 超时诊断（[#3](https://github.com/TwinJades/dsh-ustc-campus/issues/3)）。
- 统一业务模块、Host、MCP、原生工具和桌面端的故障分类与脱敏上报流程；桌面端新增「报告问题」交互和预览确认弹窗（[#4](https://github.com/TwinJades/dsh-ustc-campus/issues/4)）。

来源：[Release v0.4.2](https://github.com/TwinJades/dsh-ustc-campus/releases/tag/v0.4.2) · [改动范围](https://github.com/TwinJades/dsh-ustc-campus/compare/v0.4.1...v0.4.2)

## v0.4.1 — 2026-12-08

- **NotifAI 公开通知页与对话检索**：新增桌面端「NotifAI」标签页，本机缓存全校 137 个公开来源近 180 天的通知，按北京时间截止日历日筛选；支持分组筛选、正文阅读、收藏和「加入待办 → 日程联动」。搜索词、推荐反馈和账号信息不发往 NotifAI 上游。
- **教务身份与课表校区自动识别**：登录教务后自动读取脱敏校园身份（学历层次、入学年份／年级、学院与专业），并由本学期课表判断常驻校区（本部／高新园区）。只保留当前关注阶段、关注关键词和自动识别开关，与资讯页和 NotifAI 共用推荐排序。
- **顶栏插件信息与更新检查**：顶栏新增 `(i)` 信息与更新抽屉，显示当前版本、仓库入口，并从 GitHub Releases 检查更新；支持时自动下载校验安装，否则回退到本地 `.tgz`。
- **Blackboard 会话恢复与问题反馈**：教务登录仍有效时独立恢复 Blackboard 会话，并区分验证窗口状态；主对话新增 `campus_report_issue`，经你确认后才创建 GitHub Issue。

版本号曾先改为 0.4.0，但没有单独发布；0.4.0 及之前的改动随 0.4.1 一起发布。

来源：[Release v0.4.1](https://github.com/TwinJades/dsh-ustc-campus/releases/tag/v0.4.1) · [功能指南](https://github.com/TwinJades/dsh-ustc-campus/blob/v0.4.1/docs/campus-capabilities.md) · [改动范围](https://github.com/TwinJades/dsh-ustc-campus/compare/v0.3.8...v0.4.1)

## v0.3.8 — 2026-12-07

- **Blackboard 交作业**：修复部分作业上传附件时被误判为「附件数量不一致」的问题。提交页没有可识别的截止时间时不再拦截，是否受理以 Blackboard 为准。
- **提交状态更准确**：未发出请求时显示具体原因；结果待核实时先查回执，不要重复提交。
- **校园工作台**：日程时间轴显示整点；待办、已完成和便笺改为叠卡；配色同步到常用按钮，课程、考试和截止点保留各自的语义色。
- **校务和资讯**：培养方案区分已核实的学分和待核对的课程；资讯兴趣画像显示可读话题，并可根据已确认的第二课堂报名调整推荐。

此前未单独发布的改动（12-05 至 12-06）：

- 改进课程作业和校务页，补充二课名额与周历布局。
- 恢复演示日程，改进桌面会话恢复；重写 README 和交流群说明。

来源：[Release v0.3.8](https://github.com/TwinJades/dsh-ustc-campus/releases/tag/v0.3.8) · [功能指南](https://github.com/TwinJades/dsh-ustc-campus/blob/v0.3.8/docs/campus-capabilities.md) · [改动范围](https://github.com/TwinJades/dsh-ustc-campus/compare/v0.3.3...v0.3.8)

## v0.3.3 — 2026-12-05

- 登录后，周历自动加入有明确时间的 Blackboard 作业截止点，以及西区和高新园区图书馆已确认的预约。
- 修复已参与的二课没有出现在周历的问题。
- 周历中作业截止用红色标记，考试用黄色标记，浅色和深色模式均生效。
- README 新增界面截图和可复制的 AI 安装提示词。

此前未单独发布的改动（12-04 至 12-05）：

- 校园截止时间和图书馆预约同步到日程；二课活动改为从官方个人报名列表同步。
- 周历区分作业截止和考试。

来源：[Release v0.3.3](https://github.com/TwinJades/dsh-ustc-campus/releases/tag/v0.3.3) · [改动范围](https://github.com/TwinJades/dsh-ustc-campus/compare/v0.3.0...v0.3.3)

## v0.3.0 — 2026-12-04

- **真后台无头静默同步**：课表、作业、成绩、二课和图书馆同步改为无头浏览器静默运行；只有二次验证或主动手动登录时弹窗。
- **整学期持久化缓存**：课表、考试、已报二课和成绩单落盘缓存，日程页上下周切换更快；退出学校账号立即清理全部个人缓存。
- **资讯真分页**：后端每页 20 条并去重，前端新增分页栏和回顶。
- **校务页与班车年表**：内置 2026–2027 年法定节假日与调休年表；「成绩与绩点」收到底部小卡片，点击查看详情。
- **安装与许可**：支持用 GitHub 仓库地址直接安装；改为 AGPL-3.0 开源协议。

修复报名中二课融合显示，以及部分已报二课不显示的问题。

来源：[Release v0.3.0](https://github.com/TwinJades/dsh-ustc-campus/releases/tag/v0.3.0) · [改动范围](https://github.com/TwinJades/dsh-ustc-campus/compare/v0.1.1...v0.3.0)

## 0.2.15 — 2026-12-03（仅 npm）

没有 GitHub Release 和标签，以下据提交记录整理：

- 校园资讯源扩充到 25 个，新增多阶段本地推荐。
- 区分活动与通知两类意图，融合二课报名中的活动。
- 支持自定义 RSS／JSON 资讯源。

来源：[npm 0.2.15](https://www.npmjs.com/package/dsh-ustc-campus/v/0.2.15) · [改动范围](https://github.com/TwinJades/dsh-ustc-campus/compare/c234c4904020624c83fa75335100ab96ef63514f...e987baf03d9fa5800783464f05e55e805379b9f4)

## 0.2.14 — 2026-12-03（仅 npm）

没有 GitHub Release 和标签，以下据提交记录整理。0.2.8 至 0.2.13 也没有单独发布，一并列出：

- **校园日历与登录**：新增校园日历和学校登录保存。
- **校务数据与本人确认的操作**：读取课表、考试安排和成绩；二课记录不确定时不进入个人日历；支持静默登录、Blackboard 附件本人复核和预约回执核对；查询官方班车和西区研讨室数据。
- **写入确认**：校园写入需要 Windows 原生确认；Blackboard 提交前先预留确认，多个实例共用同一配置时不会重复弹窗。
- **二课**：新增每周同步入口和明确的结果状态；报名存疑时对照官方活动详情。
- **Blackboard**：支持指定本机文件路径直接提交作业。
- **登录与统一认证**：统一登录提示；自动刷新过期的统一认证会话；等待登录表单挂载后再提交。
- **图书馆与二课修复**：西区图书馆统一认证跳转合并；Blackboard 截止时间排序；二课取消报名、评分和志愿守卫修复；班车和高新图书馆体验修正。

来源：[npm 0.2.14](https://www.npmjs.com/package/dsh-ustc-campus/v/0.2.14) · [改动范围](https://github.com/TwinJades/dsh-ustc-campus/compare/v0.1.1...c234c4904020624c83fa75335100ab96ef63514f)

## v0.1.1 — 2026-12-02

修正日历分类、单来源展开限时和活动冲突判断；新增独立的学校官方登录和本地 stdio MCP。已在 DeepSeek Harness Desktop 0.2.2-rc.5 验证公共 MCP 问答和未登录状态；真实学校账号登录后的个人查询当时尚未验收。

来源：[Release v0.1.1](https://github.com/TwinJades/dsh-ustc-campus/releases/tag/v0.1.1) · [改动范围](https://github.com/TwinJades/dsh-ustc-campus/compare/v0.1.0...v0.1.1)

## v0.1.0 — 2026-12-02

首个版本。同一个 `.tgz` 用于 DeepSeek Harness 桌面和词元工坊。此版本只读公开资讯并维护本地日程，不提交教务或报名。

来源：[Release v0.1.0](https://github.com/TwinJades/dsh-ustc-campus/releases/tag/v0.1.0)

## 发布渠道对照

| 版本 | GitHub Release | npm | 日期（北京时间） |
| --- | --- | --- | --- |
| [0.5.2](https://github.com/TwinJades/dsh-ustc-campus/releases/tag/v0.5.2) | 有 | 无 | 2026-12-14 |
| 0.5.1 | 有 | 有 | 2026-12-13 |
| 0.5.0 | 有 | 无 | 2026-12-13 |
| 0.4.3 | 有 | 有 | 2026-12-08（npm 12-09） |
| 0.4.2 | 有 | 无 | 2026-12-08 |
| 0.4.1 | 有 | 无 | 2026-12-08 |
| 0.3.8 | 有 | 有 | 2026-12-07 |
| 0.3.3 | 有 | 有 | 2026-12-05 |
| 0.3.0 | 有 | 有 | 2026-12-04 |
| 0.2.15 | 无 | 有 | 2026-12-03 |
| 0.2.14 | 无 | 有 | 2026-12-03 |
| 0.1.1 | 有 | 无 | 2026-12-02 |
| 0.1.0 | 有 | 无 | 2026-12-02 |

npm 上的 `0.0.0-stage`（2026-12-03）是占位包，不是可安装的版本。
