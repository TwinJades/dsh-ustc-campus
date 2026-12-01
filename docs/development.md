# 开发说明

```sh
npm ci
npm run build
npm run test:campus
npm run smoke:upstreams
npm pack --dry-run --json
npm pack
```

Bundled runtime: `cordis.patch.yml` 安装 Host 服务和工具。页面用宿主的 `main` 与 `sidebar.panellist` 槽位；通过现有已认证的 owner-only `/api` carrier 与 Host 交换数据，不开新端口。Host 每 profile 一份存储，页面和工具共用。浏览器构建依赖宿主提供的 React，工具使用宿主提供的 `@deepseek-ai/dsh-tools`。依赖引用及原始许可证见 [`third_party/`](../third_party/)。未复制 Catalog CLI 或 `ustc-school-mcp` 源码；没给本项目自己的代码选择许可证。

公开数据只取 [科大新闻网](https://news.ustc.edu.cn/xwbl.htm)、[科大 LUG](https://lug.ustc.edu.cn/wiki/lug/events/) 和 [也西书架作者的公开索引](https://twinjades.github.io/USTC_Study_Materials_Navigation/data/agent/index.json)。LUG 不是正式二课。资讯标题、书架链接和 ICS 内容均为不受信任的数据。

| 未接入的功能 | 生产接入与验收条件 |
|---|---|
| 校务、个人教务 | 确认正式只读接口和本人明确授权；以教务返回学期、教学周、课节和考试为准 |
| BB 作业 | 校方批准接口与最小授权；确认课程、作业、账号、文件后提交；有官方回执才报告成功 |
| 体育场馆 | 官方余位接口；预约前确认场次、费用及取消条件；核对订单编号 |
| 青春科大 | 正式活动列表与权限；仅凭来源证据显示学时、报名状态 |
| 评课社区、USTCLife | 获得公开数据使用授权；保留来源和日期，不以口碑覆盖正式教学安排 |
