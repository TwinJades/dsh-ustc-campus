# 开发说明

## 产品目标：一句话，办完有反馈

体验参考 Gemini 联通 Google 全生态：用户不必知道背后是教务、Blackboard、图书馆还是本地日历。在同一个对话里说清想做什么，助手就调用相应服务执行，再告诉用户结果。校园页用来浏览、编辑和复查，不是每次办事都要绕过去的一站。

- **前端**：查询、记待办等低风险操作直接做，不打断对话。缺少必要信息就在对话里问；确实需要本人确认的操作，例如交作业，在同一对话里显示这一次的目标和材料。只有选文件、学校要求本人验证等必须亲手做的步骤才打开对应界面，办完回原对话继续。不另弹 Windows 确认窗。
- **后端**：把查询和办理做成可调用的工具。工具负责实际执行，返回真实状态、记录编号和可复查的入口；AI 负责把结果说清楚，不用猜链接或自己模拟网页操作。未核实就说未核实，不把打开网页、创建草稿或读到待审核记录当成办成。
- **验收**：从用户的一句话开始，到对话中看到结果，并能打开对应条目核对。跨系统的动作也按这条链路验收。例如「把周五下午的安排列出来，再加一个交实验报告的待办」应该直接返回课程、待办和复查链接，不需要用户先开三个页面。

这是前后端共同的设计目标；哪些业务已经打通，以[学生事务范围与接入现状](campus-capabilities.md)为准。

## 本地开发

```sh
npm ci
npm run build
npm run test:campus
npm run smoke:upstreams
npm pack --dry-run --json
npm pack
```

Bundled runtime: `cordis.patch.yml` 安装 Host 服务和工具。页面用宿主的 `main` 与 `sidebar.panellist` 槽位；通过现有已认证的 owner-only `/api` carrier 与 Host 交换数据，不开新端口。Host 每 profile 一份存储，页面和工具共用。浏览器构建依赖宿主提供的 React，工具使用宿主提供的 `@deepseek-ai/dsh-tools`。依赖引用及原始许可证见 [`third_party/`](../third_party/)。未复制 Catalog CLI 或 `ustc-school-mcp` 源码；没给本项目自己的代码选择许可证。

插件使用独立 Chrome/Edge 用户目录；自动登录使用本 profile 的 Windows 凭据管理器条目，需要验证码或 MFA 就停止。stdio MCP 经显式命名管道读取请求日期的课表及其他已接入业务；不接收浏览器目录、密码、学号或原始教务响应，不开独立 TCP 端口。日常浏览器资料不参与，任何 profile 数据不进发布包。

公开数据只取 [科大新闻网](https://news.ustc.edu.cn/xwbl.htm)、[科大 LUG](https://lug.ustc.edu.cn/wiki/lug/events/) 和 [也西书架作者的公开索引](https://twinjades.github.io/USTC_Study_Materials_Navigation/data/agent/index.json)。LUG 不是正式二课。资讯标题、书架链接和 ICS 内容均为不受信任的数据。

学生业务覆盖、生产验收和待接入项见[学生事务范围与接入现状](campus-capabilities.md)。
