# 贡献记录

**截至 2026 年 12 月 7 日（北京时间），科大校园工作台从立项到下列功能的设计、开发、测试、文档、发布和维护，全部由刘睿瑞（[@TwinJades](https://github.com/TwinJades)）一人完成。** `JadeTwin` 和 `TwinJades` 是同一人的两种提交署名。

**项目阶段：已有项目间合作，本仓库仍由 @TwinJades 单人开发和维护。** 上游合作不等于本仓库已进入多人共同开发阶段。

## 刘睿瑞（TwinJades）已完成的功能

- **桌面工作台与对话入口**：为 DeepSeek Harness／词元工坊开发「校园」插件，实现日程、资讯、校务三页、侧栏排序、主题切换，以及对话内的课表、考试、作业和预约等结果卡片。[首版插件](https://github.com/TwinJades/dsh-ustc-campus/commit/79792e87b39d0e4177e70f3850ba69cea7df8d4e) · [桌面与对话卡片](https://github.com/TwinJades/dsh-ustc-campus/commit/bd97c87ddb071fa68edba22178139e129d3d2e19)
- **学校账号与个人学业**：接入学校登录、本机凭据保存和会话恢复；查询本人课表、考试、成绩、GPA 和学分，并按本人培养方案展示修读进度。[校务接入](https://github.com/TwinJades/dsh-ustc-campus/commit/523caba04771540ea7a56bb881007ad815093c08) · [会话恢复](https://github.com/TwinJades/dsh-ustc-campus/commit/a2df45b0c3746859d22161e41832d44b56f008a8)
- **周历与本地待办**：实现 `.ics` 导入、示例课表、本地活动、待办和便笺；把本人课表、考试、已报名二课和已确认的图书馆预约同步到周历，并单独标出 Blackboard 作业截止时间。[周历同步](https://github.com/TwinJades/dsh-ustc-campus/commit/afe48e155281d688dd7a6daac413738f5c5ee7b6)
- **Blackboard**：查询课程、作业、截止时间和提交状态；支持通过本机文件路径提交附件，也可在校园页手选附件，经本人确认后提交并核对校方记录。[附件提交修复](https://github.com/TwinJades/dsh-ustc-campus/commit/0fa1d54588b6cbe5a1a95b8c51d0ce333b387914)
- **青春科大**：实现二课活动和系列场次查询、报名名额、本人已报名活动和五育学时查询，并支持确认后报名或取消常规活动。
- **图书馆与班车**：接入西区和高新图书馆的空间、占用和个人预约查询，支持确认预约，高新另支持取消；实现校园班车时刻、节假日班次与换乘查询。
- **资讯、课程资料与评课**：聚合 25 个公开资讯源，融合报名中的二课，实现本地推荐、活动收藏及 RSS／Atom／JSON 订阅；接入也西书架资料和 USTC 评课社区的公开课程点评。[资讯与推荐](https://github.com/TwinJades/dsh-ustc-campus/commit/ceb555001f5f976133ab4f09e7b56a96427d5cae)

合成样例、回归测试、桌面验收、使用文档、插件打包和发布也由 @TwinJades 完成。各功能的实测范围见[功能指南](campus-capabilities.md#功能与实测状态)，早期验收见[历史验证](verification.md)。

## 项目间合作与外部参考

- **NotifAI 公开资讯数据源**：中国科大少年班学院 25 级崔俊熙、雷章越、杜思成提供 [NotifAI](https://github.com/NotifAI-USTC/NotifAI) 的公开通知接口。数据源由 NotifAI 提供，双方项目独立；三位同学不参与校园工作台插件开发。
- **上游合作**：@TwinJades 向 `pyustc` 提交了体育场馆 CAS 登录修复，[PR #8](https://github.com/USTC-XeF2/pyustc/pull/8) 已合并。该修复归属 `pyustc`，不计为校园工作台已实现的场馆预约功能。
- **公开实现参考**：感谢 `pyustc`、`Life-USTC` 和 `ustc-school-mcp` 提供公开实现，供教务、二课和西区研讨室等接口对照。具体版本见[实现导航](architecture.md#业务入口)，随包分发的依赖见[第三方许可证与声明](third_party/README.md)。

## 多人协作时怎么更新

- **认领工作**：先看[项目待办](backlog.md)，在对应 GitHub Issue 下留言；没有对应 Issue 就新建一个。进度和交接留在 Issue，已完成的贡献记在这里。
- **登记成果**：合并 PR 时一起更新本页；没有代码提交的贡献（如复现问题、设计或实测）也可以登记。每条写「公开署名、具体成果、依据」，依据可链接到 PR、提交、Issue 或可公开的验收记录。
- **共同完成**：按实际分工给参与者署名，不只记 PR 提交人。群内反馈或私下实测先征得本人同意，再使用对方选定的公开署名；不贴私聊、学号等个人资料。
