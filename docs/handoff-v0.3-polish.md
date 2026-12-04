# v0.3 收尾优化与性能重构 Handoff

> **当前基线**：前端 v2（React + Material Design 3 + DSH `tool.call.toolview` 对话内嵌小卡片）已合入 `main`（提交 `0e3aae0`），334 项单元测试全部通过。
>
> **协作分工**：
> - **Part A（后端改造）**：交由 GPT 执行，严格对齐第 1 节接口契约，完成后跑通 `npm run build` 与 `npm run test:campus`。
> - **Part B（前端精修）**：后端落地后回炉微调 UI 与分页/隐私交互。
> - **Part C（README 瘦身与文档拆分）**：最后统一收口并准备发布。

---

## 1. 前后端共享接口契约（Part A 与 Part B 必须严格对齐）

所有既有 `/api/ustc-campus` 与 MCP 工具契约保持向后兼容，本次仅新增以下向后兼容字段/参数：

### 1.1 `POST /api/ustc-campus` — `op: 'agenda'`（SWR 持久化缓存）

- **请求**（不变）：`{ from, through, includeDemo?, refresh? }`
- **响应**（保留全部既有字段，新增可选只读字段）：
  - `stale?: boolean`：本次是否直接命中本地持久化缓存（并在后台触发了静默刷新）
  - `syncing?: boolean`：后台是否正在静默更新学校/考试/二课数据
  - `cachedAt?: number | null`：学校课表磁盘缓存最近更新时间（epoch ms）
- **行为契约**：本地磁盘有缓存且 `refresh !== true` 时，**直接切片返回（目标 < 50ms）**，绝不阻塞等待教务/考试/二课三路网络请求。

### 1.2 `POST /api/ustc-campus` — `op: 'feed'`（真分页 + 非阻塞纯本地查询）

- **请求**（在既有 `source`、`category`、`intent`、`keyword`、`sort`、`interests` 基础上新增）：
  - `page?: number`（从 1 开始；未传时可按全量或兼容旧调用返回，前端固定传 `page >= 1`）
  - `pageSize?: number`（1..100，前端默认 `20`）
- **响应**（保留 `items`、`sources`，新增分页元信息）：
  - `total: number`（当前筛选+去重后的总条数）
  - `page: number`（当前页码，越界时自动钳位到合法范围）
  - `pageSize: number`
  - `totalPages: number`
  - `hasMore: boolean`
- **行为契约**：`op: 'feed'` 严格只读本地磁盘/内存缓存，**绝不阻塞等待 Playwright 或外部网络请求**；强制/后台网络刷新仅走 `op: 'refresh'`。

### 1.3 `POST /api/ustc-campus` — `op: 'campus-shuttle'`（法定节假日与调休年表）

- **请求**：`{ fromCampus, toCampus, date, scheduleType? }`
  - 前端默认**不传 `scheduleType`**，由后端根据内置节假日年表自动判定；仅当用户主动点击「切换」时才显式传 `scheduleType: 'workday' | 'holiday'`。
- **响应**（在既有字段上新增极简前端展示字段）：
  - `autoScheduleType: 'workday' | 'holiday'`（按年表/星期自动判定的类型）
  - `dayBadge: string`（**极短 2–4 字标签**，如 `'工作日'`、`'节假日'`、`'国庆节'`、`'清明节'`、`'调休班'`）
  - `dayBasis: 'holiday_calendar' | 'makeup_workday' | 'weekend_rule' | 'manual_override'`
  - `isVacationMonth: boolean`（寒暑假参考月份，如 1–2 月、7–8 月，用于前端决定是否显示极短角落提示）
- **重要约定**：当用户显式传 `scheduleType` 手动覆盖另一套时刻表时，**不要再往 `warnings` 中塞入「指定 workday 与按星期给出的 holiday 提示不同」之类的冲突警告**（只在 `dayBasis: 'manual_override'` 体现即可）。
- **注意兼容**：MCP 工具 `campus_shuttle` 的既有单测（`test/campus-transit.test.mjs`、`test/mcp.test.mjs`）若校验「无 `scheduleType` 时返回 `needs_schedule_type` + 两套时刻」，可保留 MCP 侧兼容，或通过显式参数（如 `autoResolve: true` 供前端 `/api/ustc-campus` 使用）做到两边互不破坏。

---

## 2. Part A：后端改造任务清单（交 GPT 执行）

### A1. 学校浏览器改为真后台静默（消除弹窗闪烁）

- **现状问题**：`src/school.mjs` 的 `launch(mode)`（约 L854-875）写死了 `headless: mode === 'cleanup'`，平时后台同步用的 `mode = 'minimized'` 仍会创建有头浏览器窗口再通过 CDP 最小化，Windows 上每次都会闪出窗口并在任务栏冒图标。
- **改造要求**：
  1. 将所有日常后台同步、自动账密登录、读取课表/考试/成绩/二课/BB/图书馆统一切换为 **`headless: true`**（Playwright 1.65 默认启用新版 Chromium headless，与有头模式共用同一个 `school-browser` 持久 profile 与 Cookie 存储），实现零窗口弹出、零任务栏闪烁。
  2. **仅在以下两种场景才启动有头窗口（`headless: false`）**：
     - 后台自动登录检测到需要本人完成 **MFA 二次验证**（或验证码）；
     - 用户在账号弹窗主动点击「在学校网页手动登录」。
  3. 切有头窗口前先安全关闭无头 context（避免 profile 锁冲突）；本人完成登录/验证拿到 Cookie 后立即关闭有头窗口，后续所有读写切回 `headless: true` 静默运行。
  4. 同步更新 `test/school.test.mjs` 中相关断言。

### A2. 整学期持久化磁盘缓存 + SWR 架构（切周提速 >10x，7s → <50ms）

- **现状问题**：
  - `src/school.mjs` 的 `readAgenda`（约 L1133-1240）单次请求 `print-data` 明明拿到了**整个学期的全部课次与周次日期映射**，却只截出当前 7 天并把其余 17 周丢弃；
  - `src/host.mjs` 的 `schoolWeeks`、`examWeeks`、`youthWeeks`、`youthEnrollingCache`、`cachedSchoolCourseTitles` 全是**纯内存 5 分钟缓存**，重启即清空，切换下一周即缓存未命中并重新同步拉三路接口，导致切周卡 5–7 秒；
  - `src/grades.mjs` 完全无缓存；`src/campus-transit.mjs` 仅进程内内存缓存。
- **改造要求**：
  1. **账号个人数据磁盘缓存**（例如 `school-cache.json`，原子临时文件写入 + `0o600` 权限，存放于 `ustc-campus` 数据目录）：
     - **教务课表**：单次拉取直接解析并持久化**整个学期的全部课次与日期映射**，任意周 `[from, through]` 查询直接从本地内存/磁盘毫秒切片返回；`cachedSchoolCourseTitles` 同步由整学期课表派生。
     - **考试安排**：整学期考试列表持久化落盘，任意日期窗口本地切片。
     - **本人已报二课**：整份已报名活动列表持久化落盘，任意日期窗口本地切片。
     - **报名中二课资讯**（`youth-enrolling`）：持久化落盘。
     - **成绩单与学期列表**：按参数键持久化落盘。
  2. **公开数据磁盘缓存**：`campus-transit.mjs` 班车时刻表持久化落盘（如 `transit-cache.json`），按天后台校对。
  3. **SWR（Stale-While-Revalidate）刷新策略**：
     - `op: 'agenda'` 默认先读磁盘缓存立刻返回（目标 < 50ms）；若超过冷却期（建议参考：课表 6 小时、考试 2 小时、已报二课 30 分钟、成绩 2 小时），在后台非阻塞触发静默刷新并去重（coalescing），绝不阻塞翻周。
     - 仅当 `refresh: true`（用户手动点刷新）或本地完全无缓存且账号已连接时才等待同步。
  4. **隐私清理红线**：在 `school-logout`、切换账号保存新凭据、以及 `invalidateAccountData()` 时，**立即删除 `school-cache.json` 并清空对应内存缓存**，严禁残留上一账号的任何个人课表/考试/二课/成绩。

### A3. 修复「二课活动导入日历失败，但 AI 可以查到」

- **现状定位**：`src/youth.mjs` 的 `readEnrolled`（L602-699）与 `enrolledRow`（L550-573）。
  - `item/scParticipateItem/list`（`queryCatelog: 0`）返回的本人已参与记录中，很多活动缺少 `booleanRegistration` 或 `st`/`et` 举办时间；
  - `readEnrolled` 强制要求 `registration(record) === true`，触发最多 `MAX_DETAIL_CHECKS = 12` 次串行 `queryById`；一旦历史记录超过 12 条或存在无时间项，即把 `complete` 标为 `false`，并在 L697 `if (entries.length === 0 && !complete) return result('failure')` 直接返回整周失败（「本人二课同步失败」）。
  - 而 AI 调用的 `listYouthActivities({ mode: 'enrolled' })` 不强制 `booleanRegistration === 1` 也不因单条缺时间判整批失败，因此 AI 能查到。
- **改造要求**：
  1. 对于 `item/scParticipateItem/list`（`queryCatelog: 0`）返回的本人已参与记录，除非 `booleanRegistration` 显式为 `0` / `'0'`，否则不再视为未报名、不再为了核对 `booleanRegistration` 盲发 12 次串行 `queryById`。
  2. 仅对缺少 `st`/`et` 举办时间且状态未明确结束的记录，按需做有限并发（如并发 4）的详情补查；确实无具体举办时间或系列活动父壳的记录直接跳过，**绝不因此把整批结果标成 `failure`**。
  3. 配合 A2 将拉取到的本人已报二课整表落盘缓存。

### A4. 工具耗时大削减 & 测试报告缺陷修复

依据实测日志（`session-4f9b72d0`，56 次工具调用）与测试报告（`D:\临时文件\dsh-ustc-browser-测试报告-2026-12-04.md`）：

1. **二课草稿 / 提交 / 状态核对大幅提速（15.7s → ~1.5s，提交核对 40s+ → ~2.5s；修复 ISSUE-03）**
   - 定位：`src/youth-actions.mjs` 的 `findInOwnList()`（L67-89）与 `verifyOutcome()`（L354-371）。
   - 根因：`prepareEnroll`、`confirm.preflight`、`verifyOutcome`（×3 轮）及 `status` 每次都无脑分页扫描最多 10 页（每页 100 条）历史已参与列表。
   - 改动：
     - 优先信任 `item/scItem/queryById` 返回的实时 `booleanRegistration`（实测 1.05s 且报名后立刻更新）；
     - 确需查个人列表核对时，优先传 `itemName` 关键词过滤或仅查第 1 页（按最新报名倒序），彻底取消盲扫 10 页历史记录；
     - `verifyOutcome` 改为「实时详情已反映目标状态或个人列表命中即 `verified`」，最多轻量化重试 2 次短间隔，不再卡几十秒还误报 `uncertain`。
2. **西区图书馆分类 45s 假死超时修复（45.05s × 3 → 2~3s 快速返回 `not_connected`；修复 ISSUE-01）**
   - 定位：`src/library-spaces.mjs` `SESSION_POLLS = 60`（L50）与 `verifySession`（L421-448）。
   - 改动：大幅收缩轮询次数与总等待上限（总轮询 ≤ 8s）；当检测到停留在任意统一认证登录页（`IDENTITY_HOSTS` 含 `id.ustc.edu.cn`、`passport.ustc.edu.cn` 且重定向停止）时立即快速返回 `not_connected`，避免撑爆 IPC 45s 超时。
3. **Blackboard 作业状态批量核对提速（8.22s → ~2s）**
   - 定位：`src/bb.mjs` `listAssignments({ checkStatus: true })`。
   - 改动：将串行逐个作业页打开核对改为有限并发（如并发 4），保持零写入副作用语义不变。
4. **超时上限收紧优化**
   - 定位：`src/mcp-host.mjs`（`SUMMARY_TIMEOUT_MS = 45_000`、`UPLOAD_TIMEOUT_MS = 60_000`、`IPC_TIMEOUT_MS = 70_000`）与 `src/mcp.mjs`（`IPC_TIMEOUT_MS = 50_000`）。
   - 改动：完成上述真实耗时削减后，将普通只读工具超时收紧至 **25s**（快速失败优于卡死 45s）；仅对 `bb-submit` 和重型批量检查保留 **45–60s**。
5. **测试报告其余两项小缺陷顺手修**
   - **ISSUE-06**：`bb_submission_status` 查询不存在/过期的 UUID 时，统一返回结构化 `{ state: 'not_found', id, message }`（而非抛裸 Error 字符串），与其他 3 个状态查询工具一致。
   - **ISSUE-02**：`youth_list_activities` 公开列表返回 `note` 明示 `enrolledCount / remainingSlots` 为上游列表缓存，余量以详情或报名草稿实时校验为准。

### A5. 资讯致命 Bug 修复 + 倒排桶去重 + 快照缓存 + 服务端真分页（3s → <30ms）

- **致命 Bug 修复（`src/host.mjs:105-107`）**：
  - `youth.listActivities({ mode: 'enrolling' })` 返回的是 **`res.items`**，但 `src/host.mjs:107` 误判成了 **`Array.isArray(res.activities)`**，导致 `youthEnrollingCache` 永远为空——每次点击活动/通知/分类/来源都会现场发一次 Playwright 网络请求（白等 1.5–3s）然后把结果扔掉！
  - 修复为读取 `res.items`，将 `youth-enrolling` 结果纳入磁盘缓存（A2），并保证 **`op: 'feed'` 路径绝不同步发起 Playwright/外部网络请求**（只读缓存，后台异步刷新）。
- **去重算法轻量优化（`src/recommender.mjs` Stage 2）**：
  - Stage 1 评分排序已是 O(N log N)，Stage 3 MMR（Top-60 × 滑窗 6）已是 O(N)，无需大改推荐算法。
  - 给 Stage 2 跨源相似去重加一个轻量「日期分桶 + bigram 倒排索引」，把最坏 O(N²) 降到近 O(N)，几千条资讯也能毫秒级完成。
- **排序结果快照缓存 + 真分页**：
  - 在 `state.mjs` / `feed.mjs` 对排序后的列表建立按查询参数 + 数据/反馈版本号键控的内存缓存（仅在刷新源数据、收藏、点赞/点踩、修改兴趣或增删自定义源时递增版本号失效）。
  - 实现第 1.2 节的 `page` / `pageSize` 分页切片与分页元信息返回。

### A6. 校车内置法定节假日与调休年表

- 定位：`src/campus-transit.mjs`。
- 改动：
  1. 内置 **2026–2027 年国务院法定节假日（放假日期与节日简称）与周末调休补班日期表**（超出内置年份时自动回退周六日星期规则）。
  2. 实现第 1.3 节约定的 `autoScheduleType`、`dayBadge`（极短 2–4 字）、`dayBasis`、`isVacationMonth` 返回字段；手动覆盖 `scheduleType` 时不再产生刺眼的橙色冲突警告。
  3. 保持既有 `test/campus-transit.test.mjs` 与 `test/mcp.test.mjs` 通过。

### A7. 支持 GitHub 仓库 URL 直接安装

- 现状：`.gitignore` 忽略了 `dist/`，而 `package.json` 仅有 `"prepublishOnly": "npm run build"`。若用户按 GitHub 网址安装插件，缺少 `dist/client.js` 会导致前端加载失败。
- 改动：在 `package.json` 的 `scripts` 中增加 `"prepare": "npm run build"`，并确保 `npm pack --dry-run` 与本地构建测试均正常。

---

## 3. Part B：前端精修任务清单（后端完成后执行）

1. **日程页（`src/client/AgendaView.jsx`）**
   - 右上角溢出菜单**彻底移除**「显示示例课表」及导入弹窗中的「导入示例课表（测试数据）」与 `showDemo` 状态；
   - 保留干净的 **「导入 `.ics` 日历」** 入口（注明与官方自动同步课表并存显示）；
   - 对接后端 SWR 缓存响应（`stale` / `syncing`）：切周瞬间切换无骨架屏闪烁，后台静默同步仅在刷新图标上轻量提示；若返回 `stale` 且 `syncing`，延迟短时间自动再拉一次最新结果实现无感刷新。
2. **资讯页（`src/client/FeedView.jsx`）**
   - 接入后端 `page` / `pageSize`（默认 `pageSize: 20`），任何筛选/排序/搜索变化自动重置 `page = 1`；
   - 列表底部新增紧凑美观的 **MD3 分页栏**（上一页 / 页码 / 下一页 / 共 N 条 · 第 X / Y 页），翻页平滑滚回列表顶部；
   - 验证修复后的青春科大报名中二课卡片正常融合显示。
3. **校务页（`src/client/ServicesView.jsx` + `src/material.mjs`）**
   - **校园班车速查（极简文字）**：
     - 移除「运行时刻表：工作日 | 节假日」大号 Segmented Button，移除橙色冲突提示条；
     - 乘车日期旁仅展示一个极短状态胶囊（后端 `dayBadge`，如 `工作日` / `节假日` / `国庆节` / `调休班`）+ 紧挨一个低调的 **`切换`** 小按钮用于手动切换另一套表；
     - 中区提示压成极短一行（如 `中区按就近东/西区站点显示`）；仅在 `isVacationMonth` 时角落展示一行极短灰字 `寒暑假以公告为准`。
   - **成绩单隐私重构（与底部小卡片完全统一）**：
     - 页面编排调整为：**校园班车速查** → **近期考试安排** → **底部统一小卡片区**；
     - 「成绩与绩点」不再大面积平铺在中间，而是做成一张与「校内常用直达」**完全同尺寸、同风格的紧凑 MD3 小卡片**（图标 + `成绩与绩点` + `点击查看`，**主页面零 GPA/学分数字外露**）；
     - 点击该小卡片弹出精致的 **MD3 Dialog** 查看学期切换、GPA/学分总览与逐门成绩明细，关闭即隐藏。

---

## 4. Part C：README 瘦身与文档拆分

1. **拆分大表格**：将现 `README.md` 中的「功能与实测状态」与「不做、受限与暂缓的功能」两张大表迁至 `docs/campus-capabilities.md`（或独立 `docs/status-and-scope.md`），README 仅保留导航链接。
2. **新版 `README.md` 内容清单**（直白、简洁、面向使用者 + 文档导航，不记录历史报错）：
   - **项目定位与适配平台**：明确说明适配 **DeepSeek Harness（DSH）** 与 **中国科大「词元工坊」（校方 DSH-based 应用）**。
   - **三种安装方式 + 醒目使用提醒**：
     1. **npm 包名（最推荐，支持自动检查更新）**：`dsh-ustc-campus`
     2. **GitHub 仓库网址**：`https://github.com/TwinJades/dsh-ustc-campus`（提醒需本机直连 GitHub，且插件页不会自动检测新版本）
     3. **本地地址（离线 / 本地开发）**：从 Releases 下载 `.tgz` 填入完整本地路径，或本地克隆构建后填入目录路径
     - **提醒**：非中国科大或 DeepSeek 官方产品；不要下载 GitHub 自动生成的源码 ZIP；凭据仅保存在本机 Windows 凭据管理器；多桌面端或独立配置目录需分别安装；卸载前先在校园页右上角退出学校账号以清理凭据与本地个人缓存；写操作以官方回执为准。
   - **核心能力速览**：简明呈现对话查办校务 + 侧栏 MD3 工作台 + 对话内嵌小卡片。
   - **当前局限性说明**：明确告知当前上线的是 **Demo 版本**，还有很大进步空间——接入 AI 查办校务的功能已基本完善，但**校园资讯部分目前体验还不够好**，仍在持续打磨。
   - **欢迎加入共创**：热烈欢迎科大同学与开发者参与共建；说明如反响（Stars）不错，会建 **QQ 群** 拉开发团队，并仿照 **[也西书架（TwinJades/USTC_Study_Materials_Navigation）](https://github.com/TwinJades/USTC_Study_Materials_Navigation)** 的开放协作工作流（看板认领、分支 PR 审核、公开致谢）持续迭代。
   - **文档导航**：指向 `docs/development.md`、`docs/campus-capabilities.md`、`docs/verification.md` 等。

---

## 5. 验收清单

- [ ] `npm run build` 与 `npm run test:campus` 全量通过；
- [ ] 日常后台同步课表/考试/二课/作业/成绩全程 **0 浏览器窗口弹出、0 任务栏闪烁**，仅 MFA/手动登录时弹窗；
- [ ] 日程页切换上下周 **< 50ms 瞬时响应**，重启 DSH 后课表/考试/二课直接秒开，退出学校账号后个人磁盘缓存完全清除；
- [ ] 已报名二课活动正常显示在周历中，不再报「本人二课同步失败」；
- [ ] 资讯页切换活动/通知/来源/翻页 **< 50ms 瞬时响应**，每页 20 条分页正常，青春科大报名中二课正确融进资讯流；
- [ ] 二课报名准备与提交核对降至数秒内，西区图书馆未登录时 2–8s 内快速返回 `not_connected` 不再 45s 超时；
- [ ] 校务页无刺眼警告条与冗余文字，成绩单以底部紧凑小卡片收口、点击弹 Dialog 查看；
- [ ] README 精简清晰，三种安装方式与局限性/共创说明齐全。

---

## 附：交给 GPT 执行后端（Part A）的启动提示词

```text
请先完整阅读 `docs/handoff-v0.3-polish.md`（重点关注第 1 节「前后端共享接口契约」与第 2 节「Part A：后端改造任务清单」）以及 `docs/development.md`。

本次请你只负责完成 **Part A（A1–A7）的全部后端与构建改造**，不要修改 `src/client/*`、`src/material.mjs` 或 `README.md`（前端精修与 README 瘦身由后续环节承接）。

关键要求：
1. 严格遵守第 1 节定义的新增/兼容接口契约（`agenda` SWR、`feed` 真分页且非阻塞、`campus-shuttle` 内置 2026–2027 节假日年表与极简 `dayBadge`）。
2. 隐私红线：`school-logout` 与切换账号时必须彻底清理新增的个人数据磁盘缓存。
3. 补齐对应单元测试，完成后运行 `npm run build` 和 `npm run test:campus` 确认全量通过，并汇报每个子项（A1–A7）的改动摘要与实测耗时对比。
```
