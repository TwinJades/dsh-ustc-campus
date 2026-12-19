# 科大校园工作台 · Agent 入口

- **项目目标：打造 USTC Automatic Personal AI Agent**（面向中国科大学生的自动个人 AI Agent）：在统一身份认证与隐私边界内，从“对话查办”逐步具备主动感知、定时处理与授权执行能力。
- **DeepSeek Harness（DSH）是唯一的主要设计目标**。默认行为以原版 DSH 为准，不修改宿主源码，也不要求用户改造宿主。词元工坊只保持兼容，不在本仓库增加其专属逻辑、配置或依赖；定制由下游自行维护。
- 安装与功能看 [README](README.md)；使用方式和实测范围看 [功能指南](docs/campus-capabilities.md)。
- 本地开发、真实数据验收和安装看 [开发说明](docs/development.md)。源码和测试按 [桌面与日程](docs/architecture.md#桌面与日程)、[账号与数据](docs/architecture.md#账号与数据)、[对话工具](docs/architecture.md#对话工具与确认)、[业务模块](docs/architecture.md#业务入口) 定位。
- 未完成事项记在 [项目待办](docs/backlog.md)，验收通过后删掉对应条目。旧版记录见 [历史验证](docs/verification.md)。
- 多人协作时按 [贡献记录](docs/contributors.md) 认领、交接，并登记已完成工作的署名和依据。
- 分支协作遵循 **GitHub Flow**（见 [开发说明](docs/development.md#git-分支与协作规范github-flow)）：保持 `main` 稳定可安装，新工作从 `main` 拉短期分支开发并经验证后合入，合并后删除分支。
- 临时产物放 `temp/` 下的任务专用子目录，用完即清理。
