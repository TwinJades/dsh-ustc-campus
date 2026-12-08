# 实现导航

[用户可见行为和限制](campus-capabilities.md)不在这里重复。本页用于从任务定位代码和测试。测试列中的文件都位于 `test/`，命令见[开发说明](development.md#本地开发与验证)。

[插件清单](../package.json)和 [Cordis patch](../cordis.patch.yml) 装配 Host、原生工具、MCP 桥以及桌面 bundle。桌面通过 [客户端 API](../src/client/api.mjs) 请求 [Host](../src/host.mjs) 的 `/api/ustc-campus`；对话工具的路径见[下文](#对话工具与确认)。

## 桌面与日程

| 改什么 | 从哪里读 | 定向测试 |
| --- | --- | --- |
| 宿主槽位、侧栏、工作台导航、主题、共用组件 | [client.mjs](../src/client.mjs) 注册主区、侧栏和工具卡；[CampusApp.jsx](../src/client/CampusApp.jsx) 组装页面；[api.mjs](../src/client/api.mjs) 管主题偏好，[material.mjs](../src/material.mjs) 管样式，[ui.jsx](../src/client/ui.jsx) 管共用组件；[PluginInfoDrawer.jsx](../src/client/PluginInfoDrawer.jsx) 管顶栏信息与更新抽屉，[FeedProfileDialog.jsx](../src/client/FeedProfileDialog.jsx) 管共用兴趣画像与脱敏身份弹窗，[IssueReportDialog.jsx](../src/client/IssueReportDialog.jsx) 管桌面端故障预览与确认上报 | `client-v2.test.mjs`（先构建）、`theme.test.mjs` |
| 周历叠课、重叠时段、截止点 | [AgendaView.jsx](../src/client/AgendaView.jsx) 渲染，[week-layout.mjs](../src/week-layout.mjs) 计算布局；自动同步的数据由 [account-data.mjs](../src/account-data.mjs) 汇集 | `week-layout.test.mjs`、`owner-cache.test.mjs` |
| ICS 导入、本地待办／便笺、隐藏与恢复 | [AgendaView.jsx](../src/client/AgendaView.jsx) → [state.mjs](../src/state.mjs) → [calendar.mjs](../src/calendar.mjs) / [local-items.mjs](../src/local-items.mjs) | `calendar.test.mjs`、`state.test.mjs`、`local-items.test.mjs`；影响对话时加 `mcp.test.mjs` |
| 未登录演示 | [demo-agenda.mjs](../src/demo-agenda.mjs) 按所看的北京时间周生成合成条目，[host.mjs](../src/host.mjs) 决定能否导入或显示。仅存导入开关，不写入本地事项或个人快照 | `demo-agenda.test.mjs`、`week-layout.test.mjs` |
| 资讯页、NotifAI 页、校务页、对话卡片、打开复查链接 | [FeedView.jsx](../src/client/FeedView.jsx)、[NotifAiView.jsx](../src/client/NotifAiView.jsx)、[NotifAiDetailDialog.jsx](../src/client/NotifAiDetailDialog.jsx)、[SafeMarkdown.jsx](../src/client/SafeMarkdown.jsx)、[ServicesView.jsx](../src/client/ServicesView.jsx)、[ToolCards.jsx](../src/client/ToolCards.jsx)、[DeepLinkDialogs.jsx](../src/client/DeepLinkDialogs.jsx)、[result-links.mjs](../src/result-links.mjs) | `client-v2.test.mjs`（先构建）；按下面的业务入口补测 |

## 账号与数据

- **登录与续期**：[SchoolAccountDialog.jsx](../src/client/SchoolAccountDialog.jsx) → [host.mjs](../src/host.mjs) → [school.mjs](../src/school.mjs)。独立浏览器会话由 `school.mjs` 管理；可选的 Windows 凭据保存由 [school-vault.mjs](../src/school-vault.mjs) 管理。对应 `school.test.mjs`、`school-vault.test.mjs`。
- **Blackboard 会话**：学校账号仍有效时，`school.mjs` 独立恢复 Blackboard，并通过 `school-status.blackboard` 区分处理中、等待验证和已失效。`bb-login` 只由桌面打开验证窗口；独立窗口必须重新核实教务账号归属，才把 Blackboard 的会话交回当前学校浏览器。不会重放已经开始的作业提交。
- **个人快照与后台同步**：[account-data.mjs](../src/account-data.mjs) 和 [snapshot-cache.mjs](../src/snapshot-cache.mjs) 管个人缓存。退出或换号时，Host 撤销旧账号的在途任务和确认，再清理个人缓存；测试须覆盖旧请求晚到时不能把数据写回来。对应 `owner-cache.test.mjs`。
- **校园身份画像**：[campus-identity.mjs](../src/campus-identity.mjs) 只保留白名单学籍字段，结合校务快照推导常用园区和五育缺口。退出学校账号清理个人校务快照，但保留已提取的粗粒度画像；另一学校账号不会继承。工作台的「清除画像」须二次确认，清空后暂停自动识别。
- **本地日程和公开缓存**：[state.mjs](../src/state.mjs) 管导入日历、用户事项、收藏和资讯偏好；班车使用 [campus-transit.mjs](../src/campus-transit.mjs) 的独立公开缓存。不要把本地用户事项或公开班车缓存划入退出学校账号时清理的个人快照。对应 `state.test.mjs`、`local-items.test.mjs`、`owner-cache.test.mjs` 和 `campus-transit.test.mjs`。

### 桌面 API 约定

| 操作 | 改动时要保留的契约 |
| --- | --- |
| `agenda` | 已有个人快照时先切片返回，按需后台刷新；显式 `refresh: true` 或无快照需要回源时可以等待上游。`stale`、`syncing` 用于界面同步状态，`cachedAt` 是该账号**课表**快照时间，不代表考试、二课、作业和预约全部刷新。 |
| `demo-agenda` | 仅在无已验证账号所有权、明确未登录时接受 `enabled`。`agenda` 以真实账号状态决定 `demoAvailable` 和 `demoActive`；登录、续期或有本人快照时均不得混入示例。示例只读，`agenda-local` 不返回示例，MCP 仅在未登录且显式 `includeDemo` 时返回。 |
| `feed` / `refresh` | 桌面的 `feed` 只查询缓存；网络刷新走 `refresh`。`page` / `pageSize` 在筛选、去重和排序之后切片，返回 `total`、`totalPages` 等分页字段。MCP 的 `campus_public_search` 另用 `offset` / `limit`，公开源冷启动时可以刷新。 |
| `notifai-list` / `notifai-sync` / `notifai-detail` | 列表和搜索只读本地缓存；显式同步及首次打开未缓存的正文才访问公开接口。截止日期是北京时间日历日。旧资讯仍走 `feed`。 |
| `notifai-bookmark` / `notifai-to-todo` / `notifai-feedback` | 阅读收藏和本地待办独立；只有确认待办表单才写日程。有用、不感兴趣、阅读、收藏与主动搜索复用本地兴趣画像。 |
| `feed-profile` / `feed-profile-identity` | 共用画像提供教务自动读取的脱敏校园身份（常驻校区由课表推导，不开放手动覆盖）和中文来源名；桌面可调整关注阶段与自动识别开关。MCP 按需返回生效的粗粒度标签。 |
| `plugin-info` / `plugin-check-update` / `plugin-apply-update` | 信息读取不联网；检查和下载来自 GitHub Releases，下载失败不触碰旧版。不支持安全替换时提供已校验的本地安装包。 |
| `campus-shuttle` | 桌面按日期自动选表，可手动覆盖；`autoScheduleType` 是自动判断，`dayType` 是本次实际用表，手动切换在 `dayBasis` 标记为 `manual_override`，标签读 `dayBadge`。MCP 不指定表型时可返回两套，不应擅自认定某套为当天运行。 |

## 对话工具与确认

1. [mcp.mjs](../src/mcp.mjs) 注册 stdio 工具；[mcp-host.mjs](../src/mcp-host.mjs) 通过本地 IPC 将明确列出的操作交给 Host。MCP 子进程的公开数据目录与 Host 分开，不访问学校浏览器或 Windows 凭据。不要把登录凭据、Cookie 或原始上游响应送进工具结果。
2. 对话中的西区／高新预约、高新取消预约和二课报名／取消先准备草稿，再由 [tools.mjs](../src/tools.mjs) 通过 [approval.mjs](../src/approval.mjs) 发起主对话确认。校园页二课入口复用同一套资格校验与结果核对，但在自己的确认界面提交，不接收对话草稿。**Blackboard 有两条路径**：用户明确指定完整本机路径时走 `bb_submit_assignment`；手动选附件时先准备、在校园页核对并冻结附件，再用 `campus_submit_bb` 确认提交。
3. 写入结果应区分已核实、待核实和未提交；保留官方复查入口或可定位的本地深链。待核实时查状态，不自动重发写请求。校方写入、核实和本地同步是不同步骤。
4. 改工具名、参数、结果或注册条件时，沿 `mcp.mjs` → `mcp-host.mjs` → `host.mjs` 查调用链；有原生确认的再查 `tools.mjs`，有对话卡的再查 `client.mjs` 和 `ToolCards.jsx`。用 `mcp.test.mjs` 验证 stdio 行为，再按业务补测；改卡片时加 `client-v2.test.mjs` 和实际桌面验收。
5. [faults.mjs](../src/faults.mjs) 统一将各模块、Host、MCP、原生工具与桌面的运行故障归一化为脱敏类别；[issue-report.mjs](../src/issue-report.mjs) 从白名单字段构造自动报错，或为用户描述的问题、建议准备公开草稿；只有 `tools.mjs` 收到主对话确认或桌面在 `IssueReportDialog.jsx` 明确点「确认发送」后才调用 GitHub CLI。`mcp.mjs` 的故障提示不传工具参数或原始错误。对应 `issue-report.test.mjs` 和 `mcp.test.mjs`。

### 对话工具索引

以 [MCP `registerTools`](../src/mcp.mjs) 和 [原生工具 `apply`](../src/tools.mjs) 的参数与结果为准。宿主按服务能力启用部分工具，原生确认依赖 `userQuestions`。

| 模块 | MCP 工具 | DSH 原生工具 |
| --- | --- | --- |
| 教务 | `school_timetable_status`、`school_timetable`、`school_grade_terms`、`school_grades`、`school_exams` | — |
| 本地日程 | `calendar_list`、`calendar_edit` | `campus_save_event` |
| 资讯、资料、评课 | `campus_public_search`、`course_reviews`、`campus_feed_feedback`、`campus_tune_feed_topic`、`campus_custom_feeds` | — |
| 班车 | `campus_shuttle` | — |
| 第二课堂 | `youth_list_activities`、`youth_activity_detail`、`youth_credits_attendance`、`youth_request_enroll`、`youth_request_cancel`、`youth_action_status` | `campus_submit_youth_action` |
| 西区图书馆 | `library_space_categories`、`library_space_availability`、`library_my_reservations`、`library_request_booking`、`library_booking_status` | `campus_submit_library_booking` |
| 高新图书馆 | `hs_library_categories`、`hs_library_availability`、`hs_library_my_reservations`、`hs_library_request_booking`、`hs_library_request_cancel`、`hs_library_booking_status` | `campus_submit_hs_library` |
| Blackboard | `bb_list_courses`、`bb_list_assignments`、`bb_inspect_assignment`、`bb_submit_assignment`、`bb_request_submission`、`bb_submission_status` | `campus_submit_bb` |
| 反馈 | — | `campus_report_issue` |

## 业务入口

| 业务 | 实现入口 | 定向测试 |
| --- | --- | --- |
| 教务课表、考试、成绩、培养方案 | [school.mjs](../src/school.mjs)、[exams.mjs](../src/exams.mjs)、[grades.mjs](../src/grades.mjs)、[training-plan.mjs](../src/training-plan.mjs)。培养方案由 [TrainingPlanDialog.jsx](../src/client/TrainingPlanDialog.jsx) 调 Host，不注册 MCP 工具 | `school.test.mjs`、`exams.test.mjs`、`grades.test.mjs`、`training-plan.test.mjs`；同步变化加 `owner-cache.test.mjs` |
| Blackboard | [bb.mjs](../src/bb.mjs) 读课程、作业和提交状态；[bb-actions.mjs](../src/bb-actions.mjs) 管提交；[bb-todos.mjs](../src/bb-todos.mjs) 管本地勾销状态 | `bb.test.mjs`、`owner-cache.test.mjs`；周历截止点加 `week-layout.test.mjs` |
| 青春科大 | [YouthActivities.jsx](../src/client/YouthActivities.jsx) 管列表与学时，[YouthDetailDialog.jsx](../src/client/YouthDetailDialog.jsx) 管场次和确认；[youth.mjs](../src/youth.mjs) 读取校方数据，[youth-actions.mjs](../src/youth-actions.mjs) 管报名或取消；[account-data.mjs](../src/account-data.mjs) 同步资讯和周历 | `youth.test.mjs`、`mcp.test.mjs`；同步加 `owner-cache.test.mjs`、`automatic-activities.test.mjs` |
| 西区／高新图书馆 | 西区 [library-spaces.mjs](../src/library-spaces.mjs) 查空间，[library-booking.mjs](../src/library-booking.mjs) 管预约；高新 [hs-library.mjs](../src/hs-library.mjs) 管查询、预约与取消 | `library-spaces.test.mjs`、`library-booking.test.mjs`、`hs-library.test.mjs`；预约同步加 `owner-cache.test.mjs` |
| 资讯、推荐、订阅 | [feed.mjs](../src/feed.mjs) 抓取公开源，[recommender.mjs](../src/recommender.mjs) 与 [ranking-v2.mjs](../src/ranking-v2.mjs)、[ranking-profile.mjs](../src/ranking-profile.mjs) 排序并维护画像，[custom-feeds.mjs](../src/custom-feeds.mjs) 管自定义源，[state.mjs](../src/state.mjs) 合并查询和保存反馈 | `public.test.mjs`、`extra-feeds.test.mjs`、`recommender.test.mjs`、`campus-identity.test.mjs`、`custom-feeds.test.mjs`、`state.test.mjs` |
| NotifAI 公开通知 | [notifai.mjs](../src/notifai.mjs) 存本机 SQLite、搜索与转换待办；[notifai-upstream.mjs](../src/notifai-upstream.mjs) 只读取公开接口；`campus_public_search(scope: 'notifai')` 走既有 IPC，不复用旧资讯源 | `notifai.test.mjs`、`mcp.test.mjs`、`owner-cache.test.mjs` |
| 插件版本与更新 | [updater.mjs](../src/updater.mjs) 查询 GitHub Release、下载并核验包，再交宿主安装。只在宿主支持热替换（HMR）时：先把 `replacing` 写入磁盘，再调用 `beforeReplace`（Host 传入 `school.prepareReplacement`）确认学校浏览器已释放并取得恢复函数，然后才移除旧版。准备被拒绝或 6 秒内没有答复时保留旧版并转为手动安装；旧版未被卸载的收尾（移除被拒、安装失败后恢复旧版、等重启生效）会调用恢复函数让旧版继续可用，已卸载的旧版不恢复；迟到的答复只用来恢复旧版，不再继续替换 | `updater.test.mjs`、`owner-cache.test.mjs` |
| 也西书架与评课 | [materials.mjs](../src/materials.mjs) 查公开资料索引，[icourse.mjs](../src/icourse.mjs) 查公开评课 | `public.test.mjs`、`icourse.test.mjs` |
| 校园班车 | [campus-transit.mjs](../src/campus-transit.mjs) 解析时刻表、节假日与换乘 | `campus-transit.test.mjs`；工具输出变化加 `mcp.test.mjs` |

校方接口的公开研究入口：教务考试可对照 [pyustc 的 EAMS 实现](https://github.com/USTC-XeF2/pyustc/tree/62c02d8) 和 [Life-USTC 客户端](https://github.com/Life-USTC/client-core/tree/00b699f)；成绩和西区研讨室可对照 [ustc-school-mcp](https://github.com/CPZIOO4/ustc-school-mcp/tree/6c4268d)。青春科大 `queryById` 是取详情的数据接口，不是可在浏览器打开的官方活动页；官网直链需在登录态从不同场次验证，不用门户首页替代。
