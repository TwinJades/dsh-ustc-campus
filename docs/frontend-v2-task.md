# 科大校园工作台前端 v2 重写任务说明（Material Design 3 + 对话内嵌小卡片）

> **任务定位**：面向 OPS 的纯前端重构任务书。表达产品愿景、MD3 设计规范、核心页面信息架构、交互体验与已查实的宿主接入契约；内部模块拆分、组件组织与实现细节由 OPS 自主决定。

---

## 1. 背景与核心目标

当前前端（`src/client.mjs` + `src/material.mjs`）存在根本性问题：

- 尽管宿主提供了 React，旧前端却在一个 `useEffect` 里硬写了 600+ 行命令式 `document.createElement` DOM 拼接与 65 行极简 CSS，视觉粗糙、排版混乱、交互生硬（满屏裸 `<details>` / `<dialog>` / `<select>`）。
- 后端近期新增的 25 源公开资讯、青春科大报名中二课融合、`activity / notice` 意图分层、本地推荐反馈与画像、自定义 RSS/JSON 订阅，以及班车/成绩/考试接口，旧前端均未完整接入。

**本次目标**：

1. **彻底推倒重写前端**：用现代 **React（JSX）+ Material Design 3（MD3）** 重塑整个「校园」工作台页面，达到真正舒适、克制、耐看且顺手的人类级桌面产品体验。
2. **零后端改动**：**本次严格定位为纯前端任务**。所有主页面功能与对话内嵌卡片均直接复用现有 `/api/ustc-campus` 接口与工具返回值，不修改后端抓取、鉴权、确认逻辑或 MCP 契约。
3. **落地「类 Gemini Keep」对话内嵌 MD3 小卡片**：利用 DeepSeek Harness（DSH）原生开放的 `tool.call.toolview` 槽位，为高频校园工具在对话流里渲染精致的交互小卡片。

---

## 2. 技术路线与边界约束

- **技术栈**：使用 React 组件重写（宿主外部提供 `react`，继续通过 `esbuild` 打包为 `dist/client.js` 供 `window.__ModuleLoader__.load` 加载）。
- **Material Design 3 Web 落地方式**：
  - 官方 `@material/web` 已处于维护模式、组件覆盖不全且与 React 配合生硬，**不要强行使用 `@material/web`**。
  - 采用 **完整 MD3 Design Token 体系（`--md-sys-color-*`、`--md-sys-typescale-*`、`--md-sys-shape-*`、`--md-sys-motion-*`）+ 贴合 MD3 规范的自研轻量 React 组件**。
- **契约保持**：
  - 保留现有宿主挂载槽位（`main`、`sidebar.panellist`，面板 key 为 `ustc-campus`）。
  - 保留 `/api/ustc-campus` 请求协议与 `https://ustc-campus.invalid` 本地深链拦截与跳转兼容（`parseLocalResultLink`）。
  - 新增接入 `@deepseek-ai/dsh-client-ui-tool`（在 `package.json` 的 `dsh.client.inject` 中声明）以注册对话内工具卡片。

---

## 3. Material Design 3 视觉与设计原则

整体气质：**干净、通透、克制、富有呼吸感**，与 DeepSeek Harness 桌面端自然融合，告别满屏生硬灰线框和堆砌表单。

- **配色与表面层次（Color & Tonal Surfaces）**：
  - 以 **科大蓝系**（经典钴蓝/深海蓝，如 `#005AC1` / `#1B5EBF` 附近）作为 MD3 Seed Color，生成完整的亮/暗两套语义色板（`primary` / `on-primary` / `primary-container` / `secondary` / `tertiary` / `error` / `surface` / `surface-container-lowest` ~ `surface-container-highest` / `outline` / `outline-variant`）。
  - **用 Tonal Surface 色阶区分信息层次**，而非依赖重阴影或到处画 1px 实线边框；分隔线仅在必要处使用柔和的 `outline-variant`。
  - **禁止硬编码颜色**：组件样式一律引用 `--md-sys-color-*` 变量，严格遵守 tonal pairing（如 `on-primary-container` 配 `primary-container`），确保对比度达标（正文 ≥ 4.5:1）。
  - **深浅色模式**：默认自动跟随宿主/系统主题，同时在顶部提供轻量的深/浅色切换入口。
- **排版与间距（Typography & Spacing）**：
  - 遵循 MD3 Type Scale（Display / Headline / Title / Body / Label），清晰区分层级；英文与数字优先 `Roboto Flex` / `Roboto`（含 `tabular-nums` 用于课表时间、班车时刻、绩点），中文优雅回退系统无衬线字体。
  - 采用 8dp 网格间距体系，留足呼吸感；宽屏下约束内容最大可读宽度，避免文字无限拉长。
- **圆角与动效（Shape & Motion）**：
  - 按钮、筛选胶囊使用 `full`（全圆角）；卡片使用 `medium` / `large`（`12–16px`）；弹窗与抽屉使用 `extra-large`（`28px`）。
  - 状态切换、弹层进出使用 MD3 标准缓动（Emphasized / Standard easing），克制流畅不卡顿。
- **自适应应用壳（Adaptive App Shell）**：
  - 桌面宽屏：左侧 **MD3 Navigation Rail**（3 个一级视图）+ 顶部轻量 App Bar（当前视图标题、高频操作与右上角常驻的 **学校账号状态胶囊/头像**）。
  - 窄屏（如 `< 768px`）：左侧 Rail 自动转为底部 **MD3 Navigation Bar**。
  - **学校账号入口**：右上角常驻状态指示（已登录 / 后台登录中 / 需本人 MFA 验证 / 未登录 / 已失效），点击弹出精致的 MD3 Dialog，集中管理学号密码（Windows 凭据管理器）、触发 MFA 验证窗口、重新核对状态与安全退出清理。

---

## 4. 主页面信息架构（3 个核心视图）

保持「**对话为主、工作台为辅**」的定位，将主页面收口为 3 个清晰、互不臃肿的一级视图：

### 视图一：日程（默认视图）

- **布局**：桌面宽屏采用 MD3 经典 **主从双栏（Supporting-Pane）布局**；窄屏自动堆叠或切换子标签。
  - **左侧主区（周视图时间轴）**：
    - 北京时间（`Asia/Shanghai`）周历时间轴，支持复用现有 `src/week-layout.mjs` 布局计算。
    - 顶部展示「全天 / 未公布时段」紧凑托盘；时间轴内增加**当前时间指示线**。
    - 课程、考试、二课活动、个人活动、待办使用柔和且辨识度高的 **MD3 Tonal 语义色块** 区分，文字排版清晰不挤成一团。
    - 交互：点击空白时段快速新建该时间点事项；点击任意日程块弹出 **MD3 详情弹层/侧抽屉**（完整信息、来源链接、个人事项可直接编辑、学校/本地事项支持隐藏或移除）。
  - **右侧辅助栏（待办 + 便笺）**：
    - **未排期待办**：支持直接在列表勾选完成（乐观更新 + 失败回滚）与点击编辑。
    - **便笺**：采用类 Google Keep 的紧凑卡片流，直观易扫读。
- **顶部工具条与收纳**：
  - 仅保留高频控件：**`+ 新建` 主按钮**（下拉或切换新建活动 / 待办 / 便笺）、周导航（`< 本周 >` + 当前周起止日期）、刷新日程。
  - 将「导入 `.ics` / 导入示例课表」「显示示例开关」「已移除事项回收站（支持恢复）」全部收纳至右上角 **MD3 溢出菜单（Menu）** 及对应的 **MD3 Dialog** 中，彻底消灭裸 `<details>`。
  - 同步状态提示（如学校账号未连接、需 MFA 验证、二课/考试同步提示）以优雅的轻量 Banner / Status Chip 展示，不堆成长串纯文本。

### 视图二：资讯与活动

完整接入后端已就绪的 25 官方源 + 青春科大报名中二课融合 + 本地多阶段推荐引擎 + 自定义订阅源能力：

- **筛选与控制区**：
  - 顶部采用 **MD3 Segmented Button** 快速切换意图：**全部 / 活动 / 通知**（对应后端 `intent`）。
  - 搭配 **MD3 Search Bar**（关键词检索）与 **Filter Chips**（排序切换「为你推荐 / 按时间」、来源分类或指定来源筛选、手动刷新）。
- **资讯卡片流**：
  - 每条内容以干净的 MD3 卡片呈现：标题（可点击打开原文）、来源徽章、时间与地点；若为融合进来的**青春科大报名中二课**，醒目展示二课标识、学时、已报/上限名额与剩余名额标签；推荐排序下以轻量标签展示推荐理由（`reason`）。
  - 卡片操作区：
    - 具备时间的活动支持一键 **收藏 / 取消收藏到本地日程**；
    - 提供直观的 **有用（赞）/ 不感兴趣** 按钮，直接调用后端 `feed-feedback` 更新本地推荐模型（点击不感兴趣可平滑收起并给 Undo Snackbar）。
- **右上角两个轻量管理入口（Dialog / Side Sheet）**：
  - **兴趣偏好与推荐画像**：展示后端 `feed-profile` 的本机兴趣画像概览，并提供标签化的兴趣词（Chips）增删管理（同步持久化并触发重排）。
  - **自定义订阅源**：接入 `feed-custom-list` / `feed-custom-add` / `feed-custom-remove`，支持用户添加和移除自定义 `https://` RSS/Atom/静态 JSON 订阅源，界面简洁明了并展示来源抓取状态。

### 视图三：校务速查

坚持轻量、高实用、不堆砌笨重表单的原则，收口为 3 块清爽模块：

1. **校园班车速查**（接入 `campus-shuttle`）：
   - 支持切换线路/园区方向与工作日/节假日，用 MD3 卡片清晰突出「即将发车 / 下一班」与完整时刻表，必要时附中区换乘提示。
2. **成绩与考试概览**（接入 `grade-terms`、`grade-read`、`school-exams`）：
   - 以清晰的统计卡片展示总 GPA、学分与学期切换汇总，以及近期考试安排（时间、地点、考场）；未登录学校账号时展示友好的空态与一键触发登录的按钮。
3. **校内常用直达（Quick Links）**：
   - 一组简洁的 MD3 快捷卡片，点击新标签页直达官方站点（**不在页面内硬做半成品搜索或笨重预约表单**）：
     - 也西书架：`https://twinjades.github.io/USTC_Study_Materials_Navigation/`（或官方导航页）
     - 教务课表系统：`https://jw.ustc.edu.cn/for-std/course-table`
     - Blackboard 教学平台：`https://www.bb.ustc.edu.cn/`
     - 青春科大（第二课堂）：`https://young.ustc.edu.cn/login/sc-wisdom-group-learning/`
     - 西区图书馆空间预约：`https://ic.lib.ustc.edu.cn/`
     - 高新园区图书馆预约：`https://hs.lib.ustc.edu.cn/`

#### 隐藏深链兼容（不占主页面版面）

- **主界面不放置** BB 作业上传或西区图书馆选房按钮。
- 仅当用户从对话流点击 `https://ustc-campus.invalid/bb/<id>` 或 `https://ustc-campus.invalid/library/<planId>` 深链时，自动切入校园页并按需弹出重写后的 **MD3 Dialog**，保持原有附件冻结上传与预约状态核对功能完全可用。

---

## 5. 类 Gemini Keep 对话内嵌 MD3 小卡片（已查实纯前端方案）

### 已查实的 DSH 宿主接入契约

经核查本机 DeepSeek Harness 内置的 `@deepseek-ai/dsh-client-ui-tool` 与 `@deepseek-ai/dsh-mcp-client`：

1. **声明依赖**：在 `package.json` 的 `dsh.client.inject` 数组中加入 `"@deepseek-ai/dsh-client-ui-tool"`。
2. **注册槽位**：在前端插件 `apply(ctx)` 中按 wire 工具名注册 `tool.call.toolview`：
   ```js
   ctx.slots.inject('tool.call.toolview', () =>
     ctx.slots.register({ name: 'tool.call.toolview', key: '<wire tool name>' }, MyCardComponent)
   );
   ```
3. **Wire 工具名规则**：
   - **DSH 原生工具**（定义于 `src/tools.mjs`）：直接使用工具名，如 `campus_save_event`、`campus_submit_bb`、`campus_submit_library_booking`、`campus_submit_hs_library`、`campus_submit_youth_action`。
   - **MCP 工具**（服务器名 `ustc_campus`，定义于 `src/mcp-host.mjs` 与 `src/mcp.mjs`）：固定为 `mcp__ustc_campus__<toolName>`，例如 `mcp__ustc_campus__calendar_edit`、`mcp__ustc_campus__calendar_list`、`mcp__ustc_campus__school_timetable`、`mcp__ustc_campus__school_exams`、`mcp__ustc_campus__campus_shuttle`。
4. **组件 Props 与容错**：
   - 宿主向注册组件传入 `ToolCallOwnerProps`（含 `callId`、`toolName`、`phase`：`preparing` / `start` / `result`，以及对应阶段的 `block`，可读取 `args` 与结果文本）。
   - 解析工具返回的 JSON 文本渲染卡片；**必须做好防御性解析**——加载中显示紧凑 MD3 进度行，返回异常或字段不完整时优雅降级为干净的摘要提示，且每张卡片保留**「展开查看原始详情」**折叠入口，绝不白屏或崩溃。

### 首批覆盖的 4 类高收益卡片

整体采用紧凑的 MD3 Tonal Card 风格，适配对话气泡宽度，不喧宾夺主：

1. **日程 / 待办 / 便笺卡（类 Gemini Keep 体验）**
   - 对应工具：`mcp__ustc_campus__calendar_edit`、`mcp__ustc_campus__calendar_list`、`campus_save_event`
   - 展示：类型图标（活动 / 待办 / 便笺）、标题、日期时间、地点、状态徽章（已创建 / 已更新 / 已收藏 / 已移除）。
   - 交互：待办条目支持**直接在对话卡片上勾选完成**（调用 `/api/ustc-campus` 的 `item-mutate`）；右上角提供一键按钮跳转至校园页打开该事项详情。
2. **课表与考试卡**
   - 对应工具：`mcp__ustc_campus__school_timetable`、`mcp__ustc_campus__school_exams`
   - 展示：按日期分组的紧凑时间轴列表（节次/时间、课程或考试名、教学楼教室/考场号），空态或同步异常时给出清晰提示。
3. **校园班车卡**
   - 对应工具：`mcp__ustc_campus__campus_shuttle`
   - 展示：线路与方向标题、工作日/节假日标识、高亮最近可乘班次与其余时刻胶囊，以及中区换乘提示（如有）。
4. **校务写操作回执卡**
   - 对应工具：`campus_submit_bb`、`campus_submit_library_booking`、`campus_submit_hs_library`、`campus_submit_youth_action`
   - 展示：明确的状态徽章（已核验 / 待核实 / 未提交 / 失败）、核心目标信息（作业名 / 研讨室与时段 / 活动名、官方记录编号）与醒目的**官方核对链接按钮**。

---

## 6. 现有后端 `/api/ustc-campus` 接口速查

所有接口均通过 `POST /api/ustc-campus`（JSON `{ op, data }`，返回 `{ value }`；BB 附件冻结走 `multipart/form-data`）调用，**本次无需改动后端**：

| 模块 | 可用 `op` |
|---|---|
| **日程与本地事项** | `agenda`、`agenda-local`、`item-find`、`item-mutate`、`import`、`forget`、`save` |
| **资讯、推荐与自定义源** | `feed`、`refresh`、`feed-feedback`、`feed-profile`、`feed-custom-list`、`feed-custom-add`、`feed-custom-remove` |
| **班车、成绩与考试** | `campus-shuttle`、`grade-terms`、`grade-read`、`school-exams` |
| **学校账号与凭据** | `school-status`、`school-summary`、`school-login`、`school-logout`、`school-credential-status`、`school-credentials-save`、`school-credentials-forget` |
| **深链兼容弹窗** | `bb-requests`、`bb-status`（+ `multipart/form-data` 附件冻结）、`library-space-categories`、`library-space-availability`、`library-booking-prepare`、`library-booking-status`、`library-booking-reservations`、`library-booking-unresolved` |

---

## 7. 验收标准

1. **构建与单测通过**：`npm run build` 正常产出 `dist/client.js`；`npm run test:campus` 全量通过；不修改任何后端业务逻辑。
2. **MD3 视觉与自适应达标**：
   - 亮/暗双主题均无硬编码色值冲突、无对比度问题、无溢出截断；
   - 桌面宽屏（主从双栏 + 左侧 Rail）与窄屏（单栏堆叠 + 底部 Bar）切换自然流畅；
   - 视觉整体清爽有质感，彻底告别旧版生硬线框与裸表单观感。
3. **核心交互闭环完整**：
   - 视图一：周历切换、点击空白新建、点击编辑/隐藏/移除、待办直接勾选、便笺查看、ICS 导入与回收站恢复均正常；
   - 视图二：活动/通知切换、关键词与来源筛选、收藏到日程、推荐反馈（赞/踩）、兴趣画像编辑与自定义订阅源增删均正常；
   - 视图三：班车速查、成绩/考试概览、常用直达外链及隐藏深链弹窗（`ustc-campus.invalid`）均正常；
   - 右上角学校账号登录、MFA 引导、退出清理均正常。
4. **对话内嵌小卡片生效**：在 DeepSeek Harness 桌面端实测触发上述 4 类工具时，对话流内正确渲染 MD3 卡片（含加载态、结果态、交互勾选/跳转与原始详情折叠），异常数据时优雅降级不崩溃。
