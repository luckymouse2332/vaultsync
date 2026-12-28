# VaultSync

**Your vault. Your server. Just works.**

VaultSync 是面向 Obsidian 的自托管双向文件同步系统。M0.2 支持笔记和二进制附件、离线追赶、重命名、删除传播及手动保留冲突双方。建议只在已备份的测试库中试用。**服务端能读取内容。没有端到端加密，尚未通过移动端实机测试或独立安全审计。**

## 在本机启动

需要 Docker Desktop 或 Docker Engine 与 Compose v2+。以下命令在仓库根目录用 PowerShell 7 执行。管理员令牌用于创建 Vault，请用密码管理器单独保存。不要把它填入插件。

```powershell
$env:VAULTSYNC_ADMIN = [Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(32))
docker compose up -d --build
Invoke-RestMethod http://127.0.0.1:8787/health
$vault = Invoke-RestMethod -Method Post http://127.0.0.1:8787/v1/vaults -Headers @{ Authorization = "Bearer $env:VAULTSYNC_ADMIN" }
$vault.vault
$vault.join
```

每次 POST 都会新建一个库。保管好返回的 Vault ID 和注册令牌，后者能授权任意新设备。再次启动请将同一管理员令牌载入环境。数据保存在 Compose 命名卷，普通 `docker compose down` 保留卷。不要使用 `down -v` 清理有数据的实例。

Linux / macOS 可用以下等价命令。

```sh
export VAULTSYNC_ADMIN="$(openssl rand -hex 32)"
docker compose up -d --build
curl -fsS http://127.0.0.1:8787/health
curl -fsS -X POST -H "Authorization: Bearer $VAULTSYNC_ADMIN" http://127.0.0.1:8787/v1/vaults
```

默认只监听宿主机回环地址。跨设备使用时，在同机受信任的 TLS 反向代理后提供 HTTPS，转发 Authorization 和 WebSocket Upgrade，保留 /v1 路径，允许 16 MiB 请求体。手机上的 127.0.0.1 指手机本身。避免公开暴露明文服务。

## 安装插件

用 Node.js 24 和 pnpm 11.25.0 执行 `pnpm install --frozen-lockfile` 和 `pnpm build`。

1. 备份两端数据。将 `dist/vaultsync` 目录复制到各自的 `<Vault>/.obsidian/plugins/`，确认其中有 main.js 和 manifest.json。升级时保留原有 data.json 和索引，设备之间不要拷贝这些状态文件。
2. 在 Obsidian 的第三方插件中启用 VaultSync。设置服务器地址（如 `http://127.0.0.1:8787`）、Vault 标识（vault）和认证信息（join）。点连接，非空库先核对目标。每台设备会换取独立令牌。
3. 在 A 创建笔记，检查 B 是否收到。在 B 修改并确认 A 更新。断网时可继续编辑。状态显示冲突时，点击桌面状态栏或设置页同步状态，再点“保留双方”。未确认前仅暂停相关文件。
4. 文件消失会暂停并提示。通过命令面板“查看同步状态与冲突”核对缺失，选择恢复或确认删除。同名路径重新出现时，核对是新文件还是沿用原身份。单个 Markdown 文件的同路径更新可在所有打开视图失焦且内容与磁盘原文一致时自动应用。改名、删除和冲突处理仍需先保存并关闭文件。
5. 断开后该设备不再自动连接。保持地址与 Vault 标识不变、认证框留空，可复用已保存的设备令牌。

仅同步可见文件，忽略隐藏路径和空目录。单文件最大 16 MiB。超限文件、非规范路径和无法安全处理的文件按文件暂停。替换和删除前将原件复制到本地隐藏目录 `.vaultsync-recovery`，对应的 JSON 记录原路径与哈希。

## 从 M0 升级

已运行 M0.1 时，先暂停各端并备份 Vault、插件目录和服务数据卷。M0.2 沿用服务端 schema 002 与原 HTTP 报文。首次加载会验证已有日志并补写最新指针副本 seal。不要交替使用旧客户端写入同一索引。断网、半写、挂起操作及原设备凭据恢复见[故障恢复](docs/architecture/failure.md)。

先暂停所有设备并备份完整服务卷、各端 Vault、插件配置及索引。确认没有未解决的旧版在途提交、应用或冲突处理，再升级服务及所有客户端。服务器自动执行 002 迁移。首次上传循环改名会启用新版读写要求，旧端将收到 426。不要让旧版服务接管升级后的库。升级失败按[故障恢复](docs/architecture/failure.md)在隔离副本核对。

仅本机回环允许 HTTP。插件使用可用的 SecretStorage，跨启动验证成功前或旧版应用中配置仍可能含明文令牌。插件目录内的暂存与恢复副本也含明文。不要把这些目录同步到第三方或提交到 Git。未验证移动端实机，不用于生产。

## 开发与验证

使用近期 Rust stable、C 工具链（编译内置 SQLite）、Node.js 24、pnpm 11.25.0 和 Docker。Windows 需 MSVC C++ 构建工具。Rust 测试使用原生框架。Vitest 启动本地 debug 服务端，须先构建。

```sh
pnpm install --frozen-lockfile
cargo fmt --all -- --check
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked
cargo build --locked
pnpm check
pnpm lint
pnpm test
pnpm build
node tests/integration/physical.mjs
node tests/integration/compose.mjs
```

本机直接运行可在设置 VAULTSYNC_ADMIN 后执行 `cargo run --locked`。VAULTSYNC_DB 默认 vaultsync.sqlite，VAULTSYNC_ADDR 默认 127.0.0.1:8787。Compose 中 VAULTSYNC_PORT 调整宿主机端口。

先完成 debug 构建，再按需要运行各层测试。

| 命令 | 用途 |
| --- | --- |
| `pnpm test:quick` | 日常快速回归，覆盖第二轮审查、插件模拟和独立规划器校验。 |
| `pnpm test:integration` 或 `pnpm test` | 完整 Vitest 套件，包括真实服务、进程退出、故障注入、100 个状态机种子和排列测试。 |
| `pnpm test:extended` | 里程碑扩展验证，完整重跑并将多设备模型增至 1,000 个种子，每个种子 100 步。 |

物理卷、Docker 和桌面脚本独立执行。用 `node tests/integration/physical.mjs --linux` 在临时 Node 24 容器验证 Linux 文件系统，需要本地有 node:24-bookworm-slim 镜像。Windows 下先完成 debug 构建再启动服务进程，使用中的可执行文件无法被 Cargo 替换。

桌面验收需设置 OBSIDIAN_EXE 为可执行文件的绝对路径，运行 `node tests/integration/desktop.mjs`。脚本在 dist/smoke-* 创建独立配置、测试库及临时数据库，启动可见测试窗口并强制重启自己的进程。运行前关闭其他 Obsidian 窗口以方便区分。如宿主显示信任提示，先核实为本次生成的隔离库，再由操作者决定是否启用 VaultSync 与测试观察器。仅分发 dist/vaultsync，测试目录包含临时令牌。

## 进一步阅读

- [M0.2 验收基线](docs/audit/BASELINES.md) · [独立审查原文](docs/audit/M0.2-original.md) · [逐项修复与测试证据](docs/M0.2.md) · [客户端提交与恢复](docs/adr/0003-m02.md)

- [M0.1 修复与验证](docs/M0.1.md) · [原审查](docs/audit/M0-original.md) · [已确认计划](docs/audit/M0.1-plan.md)
- [M0 开发报告](docs/M0.md) · [后续计划](docs/roadmap.md)
- [架构](docs/architecture/README.md) · [协议 v1](docs/protocol/v1.md) · [架构决策](docs/adr/0001-m0.md)
- [一致性](docs/architecture/consistency.md) · [故障恢复](docs/architecture/failure.md) · [安全边界](docs/architecture/threat.md)
- [工程约束](AGENTS.md) · [MIT 许可证](LICENSE)
