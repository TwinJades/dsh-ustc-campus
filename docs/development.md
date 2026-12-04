# 开发说明

本文档面向开发者与协作 AI Agent，说明产品设计目标、仓库结构、开发命令与接口边界。用户使用指引见 [README](../README.md)。

## 产品目标：一句话，办完有反馈

体验上对标 Gemini 联动 Google 生态：用户不用记住背后是教务、Blackboard、青春科大还是图书馆，在同一个对话里说明想查什么或办什么，助手调用对应工具执行后给出明确结果与核对链接。侧栏「校园」页用于可视化浏览周历、编辑事项和上传附件。

- **交互原则**：查询、本地日程操作以及用户已直接指定文件路径的 Blackboard 提交直接执行；预约研讨室、二课报名/取消等校方写操作使用 DSH 原生对话内确认（`userQuestions`），展示本次具体目标后再发送。必须由本人完成的步骤（如学校二次验证）会引导到对应页面，完成后回原对话继续。
- **工具契约**：工具负责执行真实请求并返回准确状态、记录编号和复查入口（`review` 链接）。遇到网络断开或异步队列处理延迟时如实返回待核实状态，改用状态查询工具复查，不自动重发写请求。

## 模块结构

- [host.mjs](../src/host.mjs) / [mcp-host.mjs](../src/mcp-host.mjs)：Cordis Host 插件入口与私有 IPC 管道，统一持有各校务服务并在本地隔离数据目录运行。
- [mcp.mjs](../src/mcp.mjs) / [tools.mjs](../src/tools.mjs)：暴露给模型的工具层。所有只读查询、本地日程读写及校方写操作的「准备草稿」走 stdio MCP；涉及本地对话内确认的提交动作（`campus_submit_bb`、`campus_submit_library_booking`、`campus_submit_hs_library`、`campus_submit_youth_action`）由 DSH 原生工具注册。
- [approval.mjs](../src/approval.mjs) / [result-links.mjs](../src/result-links.mjs)：对话内确认封装与可点击复查链接生成（官方记录页与 `ustc-campus.invalid` 本地深链）。
- 业务模块：
  - [school.mjs](../src/school.mjs) / [school-vault.mjs](../src/school-vault.mjs)：独立浏览器会话与 Windows 凭据管理器存取。
  - [bb.mjs](../src/bb.mjs) / [bb-actions.mjs](../src/bb-actions.mjs)：Blackboard 课程、作业状态核对（未交/已交/草稿）、材料冻结与提交回执。
  - [youth.mjs](../src/youth.mjs) / [youth-actions.mjs](../src/youth-actions.mjs)：青春科大活动列表/详情（含报名人数/人数上限与余量）、学时与志愿签到记录、对话确认式报名/取消与异步落库读回。
  - [library-spaces.mjs](../src/library-spaces.mjs) / [library-booking.mjs](../src/library-booking.mjs)：西区图书馆空间占用、规则摘要（含 48h 提前窗口校验）与确认预约。
  - [hs-library.mjs](../src/hs-library.mjs)：高新园区图书馆（`hs.lib.ustc.edu.cn`）空间分类/占用规则查询、本人预约记录及对话确认式预约/取消。
  - [exams.mjs](../src/exams.mjs) / [grades.mjs](../src/grades.mjs)：教务考试安排与成绩单查询。
  - [campus-transit.mjs](../src/campus-transit.mjs)：校园班车、高新园区、太湖路园区时刻表解析与中区换乘提示。
  - [feed.mjs](../src/feed.mjs) / [custom-feeds.mjs](../src/custom-feeds.mjs) / [recommender.mjs](../src/recommender.mjs) / [materials.mjs](../src/materials.mjs) / [calendar.mjs](../src/calendar.mjs) / [local-items.mjs](../src/local-items.mjs) / [state.mjs](../src/state.mjs)：25 个官方公开资讯抓取（支持 `category` 与 `intent: 'activity' | 'notice'` 分层、`requiresRegistration` 标记及并发限流）、已登录时融合青春科大报名中二课活动（`youth-enrolling`）、安全受限（仅 `https://` 公网主机）的自定义 RSS/Atom/JSON 订阅管理、本机多阶段个性化推荐引擎（课表冷启动、长短期双兴趣衰减、曝光疲劳、跨源去重、MMR+滑窗多样性打散、在线逻辑回归权值更新；`/api/ustc-campus` 新增 `feed-feedback`、`feed-profile`、`feed-custom-list`、`feed-custom-add`、`feed-custom-remove`，MCP 新增 `campus_feed_feedback` 与 `campus_custom_feeds` 工具）、也西书架索引、ICS 解析与本地日程存储。
- [client.mjs](../src/client.mjs)：挂载在宿主 `main` 与 `sidebar.panellist` 槽位的前端界面，通过 `/api/ustc-campus` 与 Host 通信。

## 本地开发与构建

```sh
npm ci
npm run build
npm run test:campus
npm run smoke:upstreams
npm pack --dry-run --json
npm pack
```

- 前端通过 esbuild 打包至 `dist/client.js`，直接复用宿主提供的 React。
- 从 Git 仓库安装时，npm 的 `prepare` 会生成 `dist/client.js`，无需把产物提交到仓库。
- stdio MCP 子进程仅通过显式命名管道与 Host 交换归一化后的结果，不接触浏览器目录、密码或内部凭据。
- 校园页日程先读账号缓存，再后台更新；手动刷新才等待上游。退出学校账号或换号时删除个人快照；校车时刻表是独立的公开缓存，不受退出影响。资讯查询只读缓存，取新数据走 `refresh`。
- **真账号测试规范**：开展真账号实时功能或对话体验测试时，必须先把待测包直接安装进用户日常使用的 `desktop` 配置（`dsh plugin --profile desktop add <tgz>`），并在用户日常默认工作区（`C:\Users\user\Documents\deepseek-harness-default-workspace`）下触发实测对话，使全部测试记录与工具调用过程直接保留在桌面端会话历史中方便用户回看。
- **GitHub 与 npm 发布规范**：包内代码、依赖或构建产物有实质改动时，更新 `package.json` 和 `package-lock.json` 的版本号，推送 `main`，创建带 `.tgz` 的 GitHub Release，再运行 `gh workflow run publish-npm.yml --ref main -f version=<版本号>`，并核对 npm 官方源上的 `latest`。纯文档更新无需升版或重复发布。不要在发布包或 Release 中附加校验文件。
- **首次配置 npm 自动发布**：在 npm 包的 **Settings → Trusted Publisher** 中绑定 GitHub Actions，填写 `TwinJades`、`dsh-ustc-campus`、`publish-npm.yml` 和环境 `npm-publish`，启用直接执行 `npm publish` 的权限。GitHub 上的 `npm-publish` 环境只允许 `main`。之后触发工作流即可发布，无需保存 npm Token 或逐次审批。
- 第三方依赖许可见 [`third_party/`](../third_party/)；各校务接入现状见 [学生事务接入现状](campus-capabilities.md)，验收进度见 [验证记录](verification.md)。

## 公开数据源

- 公开资讯：[中国科大新闻网](https://news.ustc.edu.cn/xwbl.htm)、[USTC LUG 活动](https://lug.ustc.edu.cn/wiki/lug/events/)、学校与各部门官方通知页。
- 课程资料索引：[也西书架公开索引](https://twinjades.github.io/USTC_Study_Materials_Navigation/data/agent/index.json)。
- 班车时刻：[科大移动班车查询](https://weixine.ustc.edu.cn/ustcqy/mobile/busTimetable)（含 `/xyy` 与 `/thl`）。
