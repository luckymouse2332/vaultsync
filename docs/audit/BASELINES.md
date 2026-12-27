# VaultSync 工程基线

## M0.1 审查基线

本地附注标签 `m0.1-audited` 固定首次提交。M0.1 仍有已知缺陷，未通过验收，不作为稳定发布版本。保留标签以便对照后续修复。

- [M0 原审查](M0-original.md)、[原始反例归档](audit.test.ts.txt)和[改写后的回归测试](../../tests/integration/audit.test.ts)记录上一轮缺陷与修复。
- [M0.1 修复报告](../M0.1.md)记录当时的本地验证范围。后续[独立对抗测试](../../tests/integration/m01-audit.test.ts)新增 H-1 至 H-4、M-1 至 M-3 共七组复现。应按审查轮次区分同名编号。
- 标签中的七组测试断言故障现象。断言成立表示缺陷可以复现。M0.2 分支改为正向不变量断言。复测请使用隔离库，先执行 `cargo build --locked`，再执行 `pnpm test`。

## M0.2 验收基线

2026-12-27，用户批准[独立审查结论](M0.2-original.md)。从 `m0.1-audited` 到受审提交 `52361872fded67180570d69195e0ac6dad8c7dcf` 共 10 次提交。Critical 和 High 各 0 项，2 项 Medium 和 1 项 Low 已按原编号列入 [M1 待办](../roadmap.md)。本地附注标签 `m0.2-verified` 标记包含本次归档的快进合并结果。保留原审查标签及分支历史，未发布正式版本，M1 等待单独任务。

[原文归档](M0.2-original.md)保留审查过程、探针记录、原始本机链接和结论。UTF-8、LF、末尾一个换行时 SHA-256 为 `6B521371D7D8D23FA9C2230FBFB9D636FF0857FAE744E1E1B2384EB24D59144A`。文中的准入建议记录审查者意见，开发进度以路线图为准。[修复与本地验收报告](../M0.2.md)保留独立复审前的原始状态。

### 受审提交的验证记录

下列核验在归档提交前完成。仅使用临时库和随机测试凭据。受审提交与 `26f28a3` 的差异仅限 README 和 docs，应用、协议包、测试、部署文件与锁文件相同。

| 验收项 | 记录与结论 |
| --- | --- |
| Docker Compose 部署与正常重启 | 在 `5236187` 运行 [compose.mjs](../../tests/integration/compose.mjs)，独立项目构建镜像并启动，写入对象与修订。SIGTERM 到退出耗时 588 毫秒，退出码 0。重启后健康检查、原设备凭据、完整修订和对象内容核验通过。容器、网络和测试卷已清理。 |
| 服务端异常退出恢复 | 完整 Vitest 中的 [ack lost, SIGKILL server](../../tests/integration/sync.test.ts) 通过。丢确认后终止真实 Rust 服务端，重新打开同一临时数据库，重启客户端并注入重复事件和本地写后中断。最终双方收敛，服务端只有一条修订。 |
| 真实 Obsidian 桌面 | 已核对 [desktop.mjs](../../tests/integration/desktop.mjs) 在 Windows、Obsidian 1.14.5 的成功运行记录。该次运行在 `26f28a3` 后、文档提交前完成。操作者授权隔离库后通过上传下载、二进制增删改、无回声、强退重启、离线追赶、远端移动及真实编辑器冲突检查。本次在 `5236187` 重建的 main.js 与当时安装的副本 SHA-256 一致，均为 `9B7557184440C083B3A40D9A3CAB55782FC56F60704C58F5E0026560B0F9D8BB`。沿用该次桌面结果，未重复启动窗口。 |
| 构建与自动化 | 冻结依赖安装、Rust 格式、Clippy、Rust 测试 4/4、debug 构建、TypeScript 检查、Lint、插件构建、Windows 真实卷均通过。`pnpm test --reporter=verbose` 通过 7 个文件、76/76 项，0 跳过，21.72 秒。Windows 增量缓存硬链接不可用时 Cargo 回退复制。扩展测试和 Linux 卷的既有结果见修复报告。 |

验收范围不含移动端实机、macOS 真实卷、断电持久性或生产可用性。
