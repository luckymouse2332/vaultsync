Analyzed audit.test.ts:L250-845

已完成对 VaultSync M0 的独立工程审查。本轮未修改任何业务代码，新增独立对抗测试集 [audit.test.ts](file:///d:/mouse/Projects/vaultsync/tests/integration/audit.test.ts)（11 组测试、19 项具体断言），在真实 Rust 服务端、Windows NTFS 文件系统与 Obsidian 存储适配层上实际复现并验证了以下缺陷。

---

## 一、审查总览

| 级别 | 数量 | 核心风险摘要 |
| --- | --- | --- |
| **Critical** | 4 | 大小写改名跨设备**静默删文件**；同内容文件互换路径**静默删文件**；远端删+改名落入本地已编辑路径**永久锁死客户端**；Rust/TS 路径校验不一致导致**追加日志永久投毒** |
| **High** | 7 | 16 个未鉴权慢连接**挂死全服**；`finishResolution` 崩溃恢复使 `heads` 回退至 `cursor` 之前**永久漏事件**；扫描期改名竞态**丢失 File ID**；本地互换路径死锁与乱序 `seq` **伪造冲突副本**；`VaultFiles` 大小写卡死、BOM 永败、空目录卡死与 **`TFile` 劫持在编辑标签页至隐藏目录**；`requestUrl` 无超时与 WS 失败触发 **2 秒全库哈希风暴**；`Index` `O(N^2)` 写放大与内存峰值 |
| **Medium** | 5 | `cursor=0` 跨文件回滚漏检；80 字中文文件名冲突无法生成副本；容器 PID 1 忽略 `SIGTERM` 每次重启触发 `SIGKILL`；`.vaultsync-recovery` 与服务端孤立 `objects` 无界增长；移动端无状态栏冲突提示且明文存储令牌/快照 |
| **Low** | 3 | 幂等重放仍广播 WS 唤醒并写 `committed` 日志；单连接全局 `Mutex` 抵消 SQLite WAL 读写并发；配置切换 URL/Vault 时空令牌提示语死代码与重复点击竞态 |

---

## 二、分级问题清单

### Critical（数据丢失、全库不可恢复锁死、协议不变量破坏）

#### [C-1] 大小写敏感度失配：仅改大小写重命名在大小写不敏感文件系统上跨全设备静默删除文件
- **代码位置**：[packages/sync-core/src/index.ts](file:///d:/mouse/Projects/vaultsync/packages/sync-core/src/index.ts#L236-L263)、[apps/obsidian-plugin/src/storage.ts](file:///d:/mouse/Projects/vaultsync/apps/obsidian-plugin/src/storage.ts#L62-L77)
- **触发条件**：设备 A 将 `Note.md` 改名为 `note.md`（内容不变），运行于大小写不敏感文件系统（Windows NTFS、macOS APFS、iOS）上的设备 B 拉取并执行 `apply()`。
- **根因与复现步骤**（已由 [audit.test.ts](file:///d:/mouse/Projects/vaultsync/tests/integration/audit.test.ts#L266-L300) 在真实 NTFS 目录复现）：
  1. `apply()` 中 `moved = ("Note.md" !== "note.md")` 为 `true`。
  2. `target = await hashAt(this.fs, "note.md")` 在大小写不敏感磁盘上命中原文件 `Note.md`，因哈希等于 `to.hash`，跳过写入分支（`if (to.hash && target !== to.hash)` 为 `false`）。
  3. 紧接着进入 `if (moved || !to.hash)` 分支，调用 `replace("Note.md", expected, null)` **将磁盘上唯一的文件直接删除**，并将 `s.base[file]` 更新为 `note.md`。
  4. 下一轮 `sync()` 时，设备 B 的 `scan()` 发现磁盘不存在 `note.md`，将其判定为用户本地删除，**向服务端提交 tombstone，进而把设备 A 上的原文件也一并删除**。
  5. 若经由 Obsidian `VaultFiles.read("note.md")`，则因 `getAbstractFileByPath` 区分大小写返回 `null`，而 `adapter.exists("note.md")` 未传 `sensitive = true` 返回 `true`，永久抛出 `文件未就绪 note.md`（见 `[H-5]`）。
- **修复建议**：
  1. 在 `Files` 接口显式提供原子 `move(from, to, expected)` 原语，对仅大小写变化的路径（`from.toLowerCase() === to.toLowerCase() && from !== to`）使用平台安全重命名（或经临时文件名两步重命名），禁止走“目标跳过创建 + 删除源路径”逻辑。
  2. `VaultFiles` 中所有 `adapter.exists(path, true)` 均显式传入 `sensitive = true`。

#### [C-2] 离线期间两份同内容文件互换路径（如空白笔记/模板笔记交换文件名），重放后静默销毁其一并传播删除
- **代码位置**：[packages/sync-core/src/index.ts](file:///d:/mouse/Projects/vaultsync/packages/sync-core/src/index.ts#L241-L255)、[packages/sync-core/src/index.ts](file:///d:/mouse/Projects/vaultsync/packages/sync-core/src/index.ts#L293-L335)
- **触发条件**：`a.md`（`F1`）与 `b.md`（`F2`）内容哈希相同（例如两篇空白笔记或同一模板笔记）；设备 B 离线期间，设备 A 通过中间名完成 `a.md <-> b.md` 交换并同步；随后设备 B 上线同步。
- **根因与复现步骤**（见 [audit.test.ts](file:///d:/mouse/Projects/vaultsync/tests/integration/audit.test.ts#L302-L343)）：
  1. `reconcile()` 将日志折叠为各文件最新 `heads` 后按 `seq` 逐个调用 `apply()`，没有对多文件搬移做暂存（staging）或路径归属检查。
  2. 第一步应用 `F2`（`b.md -> a.md`）：`a.md` 上仍是 `F1`，但因哈希恰好等于 `F2.hash`，`apply()` 跳过写入 `a.md` 并删除 `b.md`。
  3. 第二步应用 `F1`（`a.md -> b.md`）：将 `b.md` 写出后，**把刚刚作为 `F2` 目标路径保留的 `a.md` 当作 `F1` 旧路径直接删除**。
  4. 设备 B 磁盘只剩 `b.md`，而 `s.base[F2]` 已记录为 `a.md`；下一轮 `b.sync()` 将缺失的 `a.md` 作为 tombstone 上传，**彻底删掉设备 A 上的 `a.md`**。
- **修复建议**：
  1. `reconcile()` 执行多文件变更前，若某次远端写入/移动的目标路径仍被本地另一未迁移的 `s.base` 文件占用，或源路径已被前序操作覆盖，必须先将搬移源暂存至临时恢复路径（两阶段置换），不得仅凭内容哈希相等跳过或直接按原路径删除。

#### [C-3] 远端“删除 B + 将 A 改名为 B”与本地“编辑 B”并发时，`tracked` 映射覆盖导致 `sync()` 与 `keepBoth()` 永久锁死
- **代码位置**：[packages/sync-core/src/index.ts](file:///d:/mouse/Projects/vaultsync/packages/sync-core/src/index.ts#L128-L133)、[packages/sync-core/src/index.ts](file:///d:/mouse/Projects/vaultsync/packages/sync-core/src/index.ts#L294-L334)
- **触发条件**：`a.md`（`F1`）与 `b.md`（`F2`）已同步；设备 A 删除 `b.md` 并将 `a.md` 重命名为 `b.md`；设备 B 离线修改了 `b.md`。
- **根因与复现步骤**（见 [audit.test.ts](file:///d:/mouse/Projects/vaultsync/tests/integration/audit.test.ts#L345-L378)）：
  1. 设备 B 首轮 `sync()`：`F2`（远端删除 vs 本地编辑 `b.md`）进入 `s.conflicts[F2]`；随后处理 `F1`（远端改名到 `b.md`）时发现磁盘 `b.md` 哈希不符，又将磁盘 `b.md` 绑定到 `s.queue[F1]` 与 `s.conflicts[F1]`（同一物理路径被两个 `File ID` 同时认领）。
  2. 第二轮 `sync()`（或用户点击任意一个冲突的 `keepBoth()`，因其入口先调用 `this.cycle()`）：`scan()` 构建 `tracked` 时 `s.queue[F1]` 覆盖了 `"b.md" -> F1`，导致 **`s.queue[F2]` 在重扫后丢失**，而 `s.conflicts[F2]` 仍存在。
  3. `reconcile()` 处理 `F2` 时见 `local` 为 `undefined` 且 `s.conflicts[F2]` 非空，直落入 `apply()` 试图按旧基线哈希删除 `b.md`，校验失败抛出 `Local file changed during apply`。此后**任何 `sync()` 与 `keepBoth()` 调用均 100% 抛错，客户端永久报废**。
- **修复建议**：
  1. `reconcile()` 检查远端重命名目标占用（第 315–327 行）时，若目标路径已被另一文件的本地队列项或未决冲突（`F2`）占用，严禁把该磁盘文件二次包装为 `F1` 的 `s.queue[F1]`；应将 `F1` 标记为目标路径被占用的独立阻塞/冲突状态，待 `F2` 解决后再推进。

#### [C-4] Rust 与 TypeScript `validPath` 对 `U+FEFF` 空白裁剪语义不一致，单条提交可对追加日志永久投毒
- **代码位置**：[apps/server/src/db.rs](file:///d:/mouse/Projects/vaultsync/apps/server/src/db.rs#L27-L57)、[packages/protocol/src/index.ts](file:///d:/mouse/Projects/vaultsync/packages/protocol/src/index.ts#L15-L33)、[packages/protocol/src/index.ts](file:///d:/mouse/Projects/vaultsync/packages/protocol/src/index.ts#L40-L58)
- **触发条件**：任一认证客户端提交路径 `"CON\uFEFF.txt"`（或 `"NUL\uFEFF.md"` 等含 `U+FEFF` 零宽不换行空格的保留设备名）。
- **根因与复现步骤**（见 [audit.test.ts](file:///d:/mouse/Projects/vaultsync/tests/integration/audit.test.ts#L380-L429)）：
  1. Rust `str::trim_end()` 按 Unicode `White_Space` 属性裁剪，`U+FEFF` 属于 `Cf`（格式字符）不被裁剪，`stem` 为 `"CON\u{FEFF}"`，服务端 `valid_path` 返回 `true` 并写入不可变 `revisions` 表（`200 OK`）。
  2. ECMAScript 规范将 `U+FEFF` 额外列入 `String.prototype.trimEnd()` 裁剪集合，TypeScript 侧 `stem` 变为 `"CON"`，`validPath` 返回 `false`。
  3. 即便后续操作立刻删除该文件，历史 `seq` 仍永久保留在 `GET /v1/{vault}/changes` 分页结果中；所有 TypeScript 客户端拉取日志时在 `revision()` 校验处抛出 `Invalid revision`，游标永远无法越过该序号，**整库所有设备永久瘫痪**。
- **修复建议**：
  1. 双端统一改为显式拒绝全部 Unicode 格式控制字符（`\p{Cf}` 或显式禁止 `U+FEFF`），并将保留名裁剪改为仅裁剪 ASCII 空格 `' '`（而非语言运行时相关的 `trimEnd` / `trim_end`）。
  2. 同步补充 `tests/fixtures/v1.json` 共享测试向量（同时覆盖 Rust 与 TS）。

---

### High（严重可用性故障、漏事件分叉、身份丢失、高频资源耗尽）

#### [H-1] `put_blob` 先于鉴权缓冲 16 MiB 请求体，叠加无读超时的 `GlobalConcurrencyLimitLayer(16)` 可被 16 个未鉴权慢连接完全挂死全服
- **代码位置**：[apps/server/src/main.rs](file:///d:/mouse/Projects/vaultsync/apps/server/src/main.rs#L136-L159)、[apps/server/src/main.rs](file:///d:/mouse/Projects/vaultsync/apps/server/src/main.rs#L283-L309)
- **触发条件**：16 个未携带任何 Token 的客户端（或弱网下失联的移动设备半开 TCP 连接）向 `PUT /v1/{vault}/objects/{hash}` 发送请求头并声明 `Content-Length` 但不发完请求体。
- **根因与复现步骤**（见 [audit.test.ts](file:///d:/mouse/Projects/vaultsync/tests/integration/audit.test.ts#L431-L465)）：
  1. Axum 按参数顺序在进入 `put_blob` 函数体执行 `s.auth(&v, &h)` **之前**先运行 `b: Bytes` 提取器，阻塞等待完整请求体（最高 `16 * 16 MiB = 256 MiB` 未鉴权内存缓冲）。
  2. `GlobalConcurrencyLimitLayer::new(16)` 达到上限后无限排队等待信号量（不返回 `429`），且 `axum::serve` 未配置 HTTP header/body 读超时。
  3. 实测仅建立 16 个未鉴权半开 `PUT` 连接即可使 `GET /health` 及所有库的正常同步请求无限期挂死。
- **修复建议**：
  1. 将设备鉴权移入 Axum `middleware::from_fn_with_state`，在读取请求体之前拒绝未授权请求。
  2. 为 HTTP 服务配置请求头与请求体超时（如 `TimeoutLayer`）及负载丢弃（`LoadShedLayer` 返回 `429 Busy`），并将 `/health` 置于并发限制层之外。

#### [H-2] `finishResolution` 在 `pull()` 落盘游标之后、`apply()` 落盘 `intent` 之前崩溃，重启重放会将 `s.heads[copy.file]` 倒退回 `s.cursor` 之前导致永久漏事件
- **代码位置**：[packages/sync-core/src/index.ts](file:///d:/mouse/Projects/vaultsync/packages/sync-core/src/index.ts#L413-L449)、[packages/sync-core/src/index.ts](file:///d:/mouse/Projects/vaultsync/packages/sync-core/src/index.ts#L193)
- **触发条件**：`keepBoth()` 提交冲突副本 `copy`（`seq = 3`）成功后，另一设备立刻修改了该副本（`seq = 4`）；本机执行第 429 行 `await this.pull()` 将 `s.cursor = 4` 与 `s.heads[copy.file] = seq 4` 持久化落盘，随即在进入 `apply()` 保存 `s.intent` 前发生进程退出或 I/O 异常。
- **根因与复现步骤**（见 [audit.test.ts](file:///d:/mouse/Projects/vaultsync/tests/integration/audit.test.ts#L467-L539)）：
  1. 重启后 `s.intent` 为空而 `s.resolution` 仍在，`cycle()` 重新执行 `finishResolution(s.resolution)`。
  2. `submit(copy)` 幂等返回旧修订 `ack`（`seq = 3`），第 421 行 `s.heads[ack.file] = ack` 与第 427 行 `s.base[ack.file] = ack` **未做 `seq` 单调性检查，直接把 `s.heads[copy.file]` 从 `seq = 4` 覆盖回 `seq = 3`**。
  3. 后续 `pull()` 因 `s.cursor` 已是 `4`，永远不再拉取 `seq = 4`；双端静默分叉，违反“游标之前的事件必须已应用或转为冲突”的核心不变量。
- **修复建议**：
  1. 所有写入 `s.heads[file]` 的位置（含 `send()` 第 211 行与 `finishResolution()` 第 421 行）统一强制单调保护：`if (!s.heads[ack.file] || s.heads[ack.file].seq < ack.seq) s.heads[ack.file] = ack`。
  2. `s.base[ack.file]` 写入磁盘副本后仅当未落后于 `s.heads[ack.file]` 时才视作追平，否则由后续 `reconcile()` 继续追赶 `seq = 4`。

#### [H-3] `scan()` 异步全库哈希期间发生本地重命名，当前周期会抢先提交旧 `File ID` 的删除并丢失文件身份
- **代码位置**：[packages/sync-core/src/index.ts](file:///d:/mouse/Projects/vaultsync/packages/sync-core/src/index.ts#L108-L174)、[apps/obsidian-plugin/src/index.ts](file:///d:/mouse/Projects/vaultsync/apps/obsidian-plugin/src/index.ts#L62-L69)
- **触发条件**：`Engine.scan()` 正在逐文件异步 `read` + `sha`（大库耗时数百毫秒至数秒，期间持有 `this.serial` 锁）时，用户在 Obsidian 中重命名尚未扫到的文件 `A -> B`。
- **根因与复现步骤**（见 [audit.test.ts](file:///d:/mouse/Projects/vaultsync/tests/integration/audit.test.ts#L541-L586)）：
  1. Obsidian 立即完成磁盘改名并触发 `v.on("rename")`，但 `engine.rename(A, B)` 被排在当前 `sync()` 所在的 `this.serial` 队列**之后**。
  2. 当前正在执行的 `scan()` 扫到路径 `A` 时 `fs.read(A)` 返回 `null`，将其生成为 `hash: null` 的删除操作，并在**同一轮 `cycle()` 内直接提交给服务端**（使 `s.base[F1].hash` 变为 `null`）。
  3. 待 `engine.rename(A, B)` 终于执行时，第 117 行 `if (x.hash && ...)` 因 `s.base[F1].hash` 已为 `null` 而静默丢弃重命名；下一轮同步将 `B` 作为全新 `File ID` 创建，破坏重命名身份连续性（若远端同时编辑了 `F1`，还会退化为误删冲突 + 重复文件）。
- **修复建议**：
  1. 将 `rename(from, to)` 先同步写入内存待合并移动队列（无需等待 `this.serial`），在 `scan()` 结束落队列前复核本轮扫描期间是否收到过 `rename`/文件变更事件；若有则在提交网络请求前重扫或合并移动映射。

#### [H-4] 多文件重命名编排缺陷：本地互换路径永久死锁、离线删后改名篡夺身份、远端链式改名后编辑伪造冲突副本
- **代码位置**：[packages/sync-core/src/index.ts](file:///d:/mouse/Projects/vaultsync/packages/sync-core/src/index.ts#L128-L133)、[packages/sync-core/src/index.ts](file:///d:/mouse/Projects/vaultsync/packages/sync-core/src/index.ts#L293-L359)
- **触发条件与实测表现**（三项均由 [audit.test.ts](file:///d:/mouse/Projects/vaultsync/tests/integration/audit.test.ts#L588-L671) 复现）：
  1. **本地路径互换永久死锁**：同步前执行 `a.md -> tmp.md`、`b.md -> a.md`、`tmp.md -> b.md`，服务端上 `F1` 与 `F2` 互相占用对方目标路径，单步直提导致双双返回 `409 Conflict`，永远抛出 `Path collision: a.md, b.md` 且重试无法自愈。
  2. **离线“删除 `a.md` + 将 `b.md` 改名为 `a.md`”篡夺身份并卡死**：`scan()` 第 131 行遍历 `s.queue` 构建 `tracked` 时**缺少 `if (op.hash)` 过滤**，`F1` 的待发删除队列项反向覆盖了 `s.moves[F2] = "a.md"`，导致 `b.md` 的内容以 `F1` 身份上传、服务端旧 `b.md` 未被删除，且次轮同步永久卡死在 `Path collision: a.md`。
  3. **远端链式改名后编辑触发乱序 `seq` 伪造冲突**：设备 A 依次执行 `b.md -> c.md`（`seq 3`）、`a.md -> b.md`（`seq 4`）、编辑 `c.md`（`seq 5`）。未做任何本地修改的设备 B 上线后，按最终头 `seq` 排序使 `F1`（`seq 4`，目标 `b.md`）先于 `F2`（`seq 5`，迁出 `b.md`）执行，误把磁盘尚未迁走的旧 `b.md` 当作本地冲突；首次点击 `keepBoth()` 报错 `Conflict has changed`，二次点击则在全库凭空制造出一份多余的 `a (conflict ...).md` 重复文件。
  4. 此外，`Engine.rename()` 第 112–119 行拼接 `s.base` 与 `s.queue` 时未按 `file` 去重，若文件同时存在于两者且目标以 `${from}/` 开头（如 `notes -> notes/index.md`），会被二次替换为 `notes/index.md/index.md`（见 [audit.test.ts](file:///d:/mouse/Projects/vaultsync/tests/integration/audit.test.ts#L817-L832)）。
- **修复建议**：
  1. `scan()` 遍历 `s.queue` 构建 `tracked` 时仅纳入存活项或区分删除墓碑，禁止已删除 `File ID` 覆盖迁入该路径的存活 `File ID`。
  2. `Engine.rename()` 先按 `file` 构建唯一 `Map` 再计算一次新路径。
  3. 本地发送批次（`cycle()`）遇到文件互换环或“删旧建新同路径/父子前缀”时，先发删除、对互换环使用服务端临时路径两步提交；远端应用批次（`reconcile()`）先做拓扑排序/两阶段暂存搬移，消除因后续编辑抬高 `seq` 导致的迁出晚于迁入问题。

#### [H-5] Obsidian `VaultFiles` 存储层四大缺陷：大小写卡死、UTF-8 BOM 笔记永久失败、空目录阻塞同名文件、以及 `Vault.rename` 劫持打开中的编辑器标签页至隐藏目录
- **代码位置**：[apps/obsidian-plugin/src/storage.ts](file:///d:/mouse/Projects/vaultsync/apps/obsidian-plugin/src/storage.ts#L62-L137)
- **触发条件与实测表现**（见 [audit.test.ts](file:///d:/mouse/Projects/vaultsync/tests/integration/audit.test.ts#L673-L705)）：
  1. **大小写路径/目录卡死**：`read()` 第 72 行与 `replace()` 第 134 行调用 `adapter.exists(path)` 未传 `sensitive = true`；且第 129 行 `!vault.getAbstractFileByPath(dir)` 在已有 `Notes/a.md` 时对远端 `notes/b.md` 调用 `vault.createFolder("notes")`，在 Windows/macOS/iOS 上底层 `mkdir` 直接抛错卡死整轮同步。
  2. **带 UTF-8 BOM 的 `.md` 文件永远无法应用远端更新**：第 89 行 `new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })` 保留了首字符 `\uFEFF`，而 Obsidian `Vault.process` 读取文本时默认剥离 BOM，导致第 96 行 `current !== old` 恒成立，永久抛出 `编辑冲突`；同理，非 UTF-8 编码 `.md` 文件首次可经 `readBinary`/`createBinary` 同步，后续一旦修改即因 `fatal: true` 永久抛 `TypeError`。
  3. **远端删除或远端重命名劫持用户正在编辑的标签页**：`Engine.apply` 无 `move` 接口，所有远端重命名与 `.md` 删除都会走第 111 行 `await this.vault.rename(file, ".vaultsync-recovery/<uuid>.md")`。Obsidian 的 `Vault.rename` 会原地修改存活 `TFile.path` 并通知打开的 `MarkdownView`（`onRename`），**将用户当前打开的笔记标签页静默重定向到 `.vaultsync-recovery/<uuid>.md`**；用户继续输入的内容全部落入被 `hidden()` 忽略的隐藏目录，既不显示在文件树也永远不会同步。同时第 118 行回滚却混用了低层 `adapter.rename`，导致内存索引失步。
  4. **空父目录残留阻塞“目录变文件”**：删除 `dir/open.md` 后空的 `TFolder("dir")` 留在 Vault 中；若远端随后创建无后缀文件 `dir`，`file("dir")` 因命中 `TFolder` 永久抛出 `路径已占用 dir`。
- **修复建议**：
  1. 恢复备份改用 `adapter.copy` / `adapter.writeBinary` 写入 `.vaultsync-recovery/`，再用 `vault.delete(file, true)` 删除原件（或对重命名直接调用 `vault.rename(file, to.path)` 以保留用户打开的编辑器标签页焦点！）。
  2. `TextDecoder` 去掉 `ignoreBOM: true`（或显式对齐 BOM 处理），对非 UTF-8 `.md` 回退到二进制替换路径。
  3. 删除/移走文件后自底向上清理空父目录（或当目标路径上是空 `TFolder` 时先移除空目录）。

#### [H-6] Obsidian 插件 `requestUrl` 完全无超时控制，且 WebSocket 升级失败而 HTTP 正常时触发每 2 秒一次的全库 SHA-256 扫描风暴
- **代码位置**：[apps/obsidian-plugin/src/index.ts](file:///d:/mouse/Projects/vaultsync/apps/obsidian-plugin/src/index.ts#L25-L34)、[packages/sync-core/src/index.ts](file:///d:/mouse/Projects/vaultsync/packages/sync-core/src/index.ts#L482-L502)
- **触发条件**：
  1. 移动端切后台/Wi-Fi 切蜂窝或反向代理产生半死 TCP 连接时，`http.ts` 中的 30 秒 `AbortSignal.timeout` 仅存在于默认 `fetch` 实现，插件注入的 `requestUrl` 包装器**没有任何超时**，`Engine.serial`、`Loop.running` 与 `disconnect()` 的 `await stopped` 将永久挂死。
  2. 反向代理未透传 WebSocket `Upgrade`（HTTP 正常返回 200，WS 立即断开）时，`engine.sync()` 每次成功都会把 `this.failures` 清零，导致 WS `onclose` 中的 `if (!this.failures) this.wake(2000)` 无限触发（见 [audit.test.ts](file:///d:/mouse/Projects/vaultsync/tests/integration/audit.test.ts#L728-L756)）——**每小时执行 1,800 次全库所有文件的 SHA-256 读取计算与 HTTP 轮询**，严重消耗 CPU、SSD 寿命与移动设备电量。
- **修复建议**：
  1. 为插件 `request` 包装器增加 `Promise.race` 超时保护（注意对 `16 MiB` 上传/下载留出合理超时上限如 60–120 秒）。
  2. 在 `Loop` 中为 WebSocket 独立维护 `wsFailures` 指数退避，且连接存活超过阈值后才清零 `wsFailures`；WS 退避重连仅重建订阅或轻量唤醒，避免驱动 2 秒间隔的全盘哈希重扫。

#### [H-7] `Index` 将待发文件 Base64 内联进单一 JSON 状态并逐文件双写校验，产生 `O(N^2)` 磁盘写放大与移动端 OOM 崩溃风险
- **代码位置**：[packages/sync-core/src/index.ts](file:///d:/mouse/Projects/vaultsync/packages/sync-core/src/index.ts#L169-L171)、[packages/sync-core/src/index.ts](file:///d:/mouse/Projects/vaultsync/packages/sync-core/src/index.ts#L204-L222)、[apps/obsidian-plugin/src/storage.ts](file:///d:/mouse/Projects/vaultsync/apps/obsidian-plugin/src/storage.ts#L43-L55)
- **触发条件**：首次导入或离线批量新增附件（如 20–100 个数 MiB 的 PDF/图片）。
- **根因与实测数据**（见 [audit.test.ts](file:///d:/mouse/Projects/vaultsync/tests/integration/audit.test.ts#L774-L815)）：
  1. `scan()` 一次性将所有待发文件的 Base64 字符串装入 `s.queue`；随后每发送 1 个文件，`send()` 先令 `s.flight = p`（在 JSON 中重复一份当前文件 Base64）并调用 `save()`，提交成功后再调用一次 `save()`。
  2. `N` 个待发文件会触发 `2N + 1` 次全量 JSON 序列化、UTF-8 编码、SHA-256 计算、整文件写入与整文件读回校验。实测仅 `N = 10` 个 `64 KiB` 文件（共 `640 KiB`）即产生 21 次索引落盘、读写各超 `9.5 MiB`（>15 倍放大）；若为 100 个 `10 MiB` 附件（`1 GiB` 库），累计磁盘读写将超过 **`130 GiB`**，且内存峰值（多份数百 MiB 字符串并存）在 iOS WKWebView（Jetsam 约 300–500 MB 上限）必然触发系统杀进程。
  3. 此外，若新库**首次** `Index.save()`（写入 `slot 1`，此时 `slot 0` 尚不存在）遭遇磁盘满或断电产生半截文件，`Index.load()` 会永久报错 `同步索引损坏`（见 [audit.test.ts](file:///d:/mouse/Projects/vaultsync/tests/integration/audit.test.ts#L817-L830)）。
- **修复建议**：
  1. 将待上传字节从 `State` JSON 中剥离（仅在 `Pending` 中保存 `{ op }` 与预期哈希，发送前从工作区或独立按哈希命名的 staging 文件读取并复核哈希，若发送前本地文件又变则更新队列），使 `Index` 恒为纯元数据轻量快照。

---

### Medium（边界故障、兼容性缺口、资源无界增长与恢复脆弱性）

#### [M-1] `cursor === 0` 时跨文件服务端历史回滚漏检
- **代码位置**：[packages/sync-core/src/index.ts](file:///d:/mouse/Projects/vaultsync/packages/sync-core/src/index.ts#L176-L197)
- **触发条件与复现**（见 [audit.test.ts](file:///d:/mouse/Projects/vaultsync/tests/integration/audit.test.ts#L707-L726)）：新客户端首次未拉到远端日志（`s.cursor = 0`）并上传了 `F1`（`seq = 1`），此时 `s.cursor` 仍为 `0` 而 `s.heads[F1].seq === 1`。若服务端随后回滚到空库备份且另一设备提交了另一文件 `F2` 占据 `seq = 1`，客户端再执行 `pull()` 时仅检查了 `s.heads[e.file]`（`F2` 为空），未检查 `s.heads` 中是否已有其他文件占用了同一 `seq = 1`，导致分叉检测完全失效，本地 `F1` 被误认为已同步而永远不会上传。
- **修复建议**：在 `pull()` 中校验任意已知头：`if (Object.values(s.heads).some((h) => h.seq === e.seq && h.rev !== e.rev)) throw Error("Server history changed")`。

#### [M-2] 合法长文件名（如 80 个汉字）发生冲突时 `keepBoth()` 永远无法分配副本路径
- **代码位置**：[packages/sync-core/src/index.ts](file:///d:/mouse/Projects/vaultsync/packages/sync-core/src/index.ts#L371-L377)
- **触发条件与复现**（见 [audit.test.ts](file:///d:/mouse/Projects/vaultsync/tests/integration/audit.test.ts#L758-L771)）：单段文件名接近 255 UTF-8 字节上限（如 80 个中文字符 + `.md` = 243 字节，符合 `validPath`）时，直接拼接 `" (conflict 12345678)"`（20 字节）变为 263 字节 > 255，`validPath(name)` 恒为 `false`，用户点击“保留双方”永远抛出 `Cannot allocate conflict path`。此外，macOS/iOS Finder 拖入的 NFD 文件名或单个 `> 16 MiB` 文件会在 `scan()` 第 150/155 行直接抛错中断**整库**同步，缺乏单文件隔离暂停。
- **修复建议**：生成冲突副本路径时按 UTF-8 字符边界截断主文件名，保证单段 `<= 255` 字节且总长 `<= 1024` 字节；对超限与非法路径文件记入本地隔离列表并提示用户，不阻塞其余合法文件同步。

#### [M-3] 容器镜像以 PID 1 直接运行 `vaultsync` 且无信号处理，`docker compose restart/stop` 每次均超时并触发 `SIGKILL`
- **代码位置**：[deploy/Dockerfile](file:///d:/mouse/Projects/vaultsync/deploy/Dockerfile#L12)、[apps/server/src/main.rs](file:///d:/mouse/Projects/vaultsync/apps/server/src/main.rs#L305-L309)
- **触发条件**：执行 `docker compose stop` 或 `docker compose restart`。
- **根因**：Linux 容器内 PID 1 默认忽略未显式注册处理器的 `SIGTERM`/`SIGINT`。服务端未监听 `tokio::signal` 也未调用 `axum::serve(...).with_graceful_shutdown(...)`，导致每次停止容器都挂起 10 秒后被 Docker 强制 `SIGKILL`，无法排空在途事务与执行 SQLite WAL 干净检查点。
- **修复建议**：在 `main.rs` 中接入 `tokio::signal`（Unix `SIGTERM` + `ctrl_c`）驱动 `with_graceful_shutdown`，并在退出前显式关闭/checkpoint SQLite 连接（或在 `Dockerfile` 中启用 `init` / `tini`）。

#### [M-4] 客户端 `.vaultsync-recovery` 与服务端孤立 `objects` / 墓碑 `heads` 无界增长，缺乏配额与回收机制
- **代码位置**：[apps/obsidian-plugin/src/storage.ts](file:///d:/mouse/Projects/vaultsync/apps/obsidian-plugin/src/storage.ts#L102-L120)、[apps/server/src/main.rs](file:///d:/mouse/Projects/vaultsync/apps/server/src/main.rs#L136-L159)、[apps/server/src/db.rs](file:///d:/mouse/Projects/vaultsync/apps/server/src/db.rs#L154-L163)
- **触发条件**：日常频繁同步二进制附件、`.canvas`、`.base`、`.json` 或重命名/删除文件；或持有效设备令牌上传未引用对象。
- **根因**：客户端每次应用非 `.md` 更新、任意文件删除或远端重命名都在 `.vaultsync-recovery/` 永久留存完整旧文件而无容量上限与过期清理；服务端 `PUT /objects/{hash}` 无单库容量配额与未引用对象 GC，且 `heads` 表保留所有已删除墓碑行，前缀冲突查询 `instr(...)` 随历史文件总数线性扫描。
- **修复建议**：为 `.vaultsync-recovery` 增加总大小/天数上限滚动清理；服务端为 `heads` 建立 `WHERE path IS NOT NULL` 的部分索引并增加每库对象总容量配额与孤立对象定时清理。

#### [M-5] 移动端交互可见性与本地凭据保护缺口（`isDesktopOnly: false`）
- **代码位置**：[apps/obsidian-plugin/manifest.json](file:///d:/mouse/Projects/vaultsync/apps/obsidian-plugin/manifest.json#L8)、[apps/obsidian-plugin/src/index.ts](file:///d:/mouse/Projects/vaultsync/apps/obsidian-plugin/src/index.ts#L49-L51)、[apps/obsidian-plugin/src/index.ts](file:///d:/mouse/Projects/vaultsync/apps/obsidian-plugin/src/index.ts#L106-L152)
- **触发条件**：在 iOS / Android 端启用插件，或将 `.obsidian` 纳入第三方云盘/Git，或连接远程明文 `http://` 地址。
- **根因**：
  1. Obsidian 移动端没有底部状态栏（`addStatusBarItem()` 在移动端不可见），且插件未注册任何命令面板命令（`addCommand`）、侧边栏图标或首次冲突 `Notice`，移动端用户出现冲突暂停或同步报错时**主界面没有任何可见提示**。
  2. 冲突弹窗对“远端重命名 + 本地删除”仅显示本地旧路径，且点击任一条目的“保留双方”即立刻关闭整个弹窗，多冲突批量处理体验脆弱。
  3. 对非回环（非 `127.0.0.1` / `localhost`）的明文 `http://` 服务器地址未做任何拦截或高危警告；`data.json` 明文保存长期设备令牌。
- **修复建议**：注册 `VaultSync: 查看同步状态与冲突` 命令并在新冲突出现时弹出一次性 `Notice`；对非回环 `http://` 地址默认拒绝或要求显式二次确认。

---

### Low（工程细节、写放大回声与并发锁粒度）

#### [L-1] 本地应用远端写入与服务端提交广播造成双重“自我回声”全库重扫，且幂等重放仍广播通知
- **代码位置**：[apps/obsidian-plugin/src/index.ts](file:///d:/mouse/Projects/vaultsync/apps/obsidian-plugin/src/index.ts#L56-L61)、[apps/server/src/main.rs](file:///d:/mouse/Projects/vaultsync/apps/server/src/main.rs#L189-L192)
- **说明**：① 插件应用远端变更调用 `Vault` API 时会触发自身监听的 `create/modify/delete` 事件置位 `Loop.pending = true`；② 设备提交 `POST /ops` 后服务端向包括提交者自身在内的所有 WS 连接广播 `"sync"`（即使 `db::commit` 命中幂等重放未产生新 `seq` 也会记录 `"committed"` 日志并广播），导致每次正常上传或下载完成后 180ms 都会额外多跑一轮全库文件读取与 SHA-256 计算。
- **修复建议**：服务端仅在新分配 `seq` 时记录提交日志并广播 `(vault, source_device)` 以跳过提交设备自身；客户端对内部 `apply` 期间产生的已知路径事件做抑制。

#### [L-2] 服务端单 `Arc<Mutex<Connection>>` 串行化所有读写请求，抵消 SQLite WAL 并发读能力
- **代码位置**：[apps/server/src/main.rs](file:///d:/mouse/Projects/vaultsync/apps/server/src/main.rs#L66-L95)
- **说明**：每个 HTTP 请求（鉴权 + 业务）需两次获取同一个 `Mutex<Connection>`；当某个客户端上传或下载 `16 MiB` BLOB（伴随 `synchronous=FULL` 刷盘）时，其余所有库的 `/changes`、`/ops` 和 WS 鉴权全部阻塞在同一把锁上。
- **修复建议**：保留 1 个写连接（处理 `commit` / `put_blob` / 注册）并分离只读连接池（处理 `auth` / `changes` / `get_blob`），真正发挥 SQLite WAL 读写并行能力。

#### [L-3] 插件重复连接未先停止旧 `Loop`，且切换服务器/Vault 留空令牌时错误提示死代码
- **代码位置**：[apps/obsidian-plugin/src/index.ts](file:///d:/mouse/Projects/vaultsync/apps/obsidian-plugin/src/index.ts#L81-L108)、[apps/obsidian-plugin/src/index.ts](file:///d:/mouse/Projects/vaultsync/apps/obsidian-plugin/src/index.ts#L204-L219)
- **说明**：① 非空库连接确认弹窗打开前未禁用“连接”按钮，`start()` 覆盖 `this.loop` 前也未调用 `await this.loop?.stop()`，若并发触发两次连接会产生两个并行的 `Loop` + `Index` 实例互相覆盖代数；② 修改 URL 或 Vault ID 后留空认证框点击连接时，`new Http(url, vault, "", request)` 先抛出英文 `"Invalid connection"`，使第 105 行 `"请输入注册令牌"` 永远无法到达。
- **修复建议**：`start()` 开头先停止旧 `this.loop` 并串行化 `connect/disconnect`；在构造 `Http` 前显式校验 `join` 非空。

---

## 三、自动化测试覆盖度评估

现有测试（Rust 2 项单元测试 + Vitest [sync.test.ts](file:///d:/mouse/Projects/vaultsync/tests/integration/sync.test.ts) 16 项集成测试 + [compose.mjs](file:///d:/mouse/Projects/vaultsync/tests/integration/compose.mjs) + [desktop.mjs](file:///d:/mouse/Projects/vaultsync/tests/integration/desktop.mjs)）在单文件掉线重放、基础四类冲突与分页追赶上设计扎实，但存在四个结构性盲区，直接导致上述问题全部漏检：

1. **模拟层失真**：[tests/simulation/client.ts](file:///d:/mouse/Projects/vaultsync/tests/simulation/client.ts#L10-L43) 中的 `Disk` 使用扁平且大小写敏感的 `Map<string, Uint8Array>`，既不模拟 Windows/macOS/iOS 的大小写不敏感别名（漏检 `[C-1]`），也不模拟目录层级互斥（允许 `"foo"` 与 `"foo/bar.md"` 同时并存，漏检 `[H-5]` 目录冲突）。
2. **插件存储层与 UI 零单测**：`apps/obsidian-plugin/src/storage.ts`（`VaultFiles`、`Index`）与 `apps/obsidian-plugin/src/index.ts` 在 Vitest 中此前为 **0 覆盖**（因 `obsidian` 包无运行时入口而未做 `vi.mock` 测试），导致 BOM、大小写 `adapter.exists`、`TFile` 路径劫持与 `Index` 写放大全部未被自动化断言覆盖。
3. **缺少多文件交叉重命名状态空间测试**：原有重命名测试仅覆盖单文件 `before -> after` 和单次 `old -> new` 撞未同步新文件，未覆盖双文件互换（`[C-2]`、`[H-4]`）、删旧并改名顶替（`[C-3]`、`[H-4]`）与链式改名后二次编辑引起的 `seq` 倒挂（`[H-4]`）。
4. **缺少服务端慢连接/协议边界差分测试**：未对 Rust 与 TS 的 `validPath` 做模糊/边界差分测试（漏检 `[C-4]` `U+FEFF`），也未对 HTTP 并发层做慢请求超时测试（漏检 `[H-1]`）。

---

## 四、验证执行记录

- **已执行并通过**：
  - `cargo fmt --all -- --check`
  - `cargo clippy --locked --all-targets -- -D warnings`
  - `cargo test --locked`（2/2 通过）
  - `cargo build --locked`
  - `tsc --noEmit`（`pnpm check` 等价命令，0 错误）
  - `biome lint apps packages tests`（`pnpm lint` 等价命令，16 个文件 0 警告 0 错误）
  - `vitest run`（27/27 通过：含原有 [sync.test.ts](file:///d:/mouse/Projects/vaultsync/tests/integration/sync.test.ts) 16 项 + 新增独立验证 [audit.test.ts](file:///d:/mouse/Projects/vaultsync/tests/integration/audit.test.ts) 11 项）
  - `node apps/obsidian-plugin/build.mjs`（`pnpm build` 等价命令，打包通过）
- **未重跑范围及原因**：本轮按要求未修改任何服务端、部署或插件业务代码，因此未重新触发 Docker `compose.mjs` 容器构建与真机可见窗口 `desktop.mjs` 验收脚本。

---

## 五、准入结论：M0 当前**不具备**直接进入 M1 的条件（No-Go，建议先完成 M0 修复收口版本 M0.1）

### 判定依据
1. **存在违反核心数据安全不变量的静默删文件缺陷（`[C-1]`、`[C-2]`）**：[一致性文档](file:///d:/mouse/Projects/vaultsync/docs/architecture/consistency.md)与工程约束明确要求“禁止静默覆盖”和“无法确认安全时暂停该文件”。但当前在 Windows/macOS/iOS（Obsidian 主力平台）上进行一次常见的大小写重命名，或离线交换两篇同内容笔记文件名，均会在**无任何报错和冲突提示的情况下将文件从所有设备彻底删除**。在修复前直接推进 M1 移动端实机与多端互操作测试，极易造成测试库乃至试用数据静默丢失。
2. **存在不可自愈的整库/单端永久锁死路径（`[C-3]`、`[C-4]`、`[H-5]`）**：多文件交叉改名冲突、带 UTF-8 BOM 的 Markdown 编辑、以及 Rust/TS `U+FEFF` 校验分歧均会导致客户端或整库日志进入永久报错循环，用户无法通过 UI 恢复。
3. **M1 首要目标（移动端实机与跨平台验证）已被已知架构瓶颈直接阻断（`[H-6]`、`[H-7]`、`[M-5]`）**：[路线图](file:///d:/mouse/Projects/vaultsync/docs/roadmap.md)将 Android/iOS 实机验证列为 M1 第一优先级，但当前 `requestUrl` 无超时、WS 断连 2 秒全盘哈希风暴、`Index` 内联 Base64 的 `O(N^2)` 写放大与内存峰值，以及移动端无可见冲突入口，决定了移动端在含附件场景下必然遭遇挂死或 OOM。

### 进入 M1 的最低准入门槛（Exit Criteria）
1. **清零全部 4 项 Critical**：统一双端 `validPath` 并补充共享向量；为 `Files` 与 `Engine` 引入大小写安全重命名与多文件两阶段暂存应用；修复 `reconcile()` 目标占用时的双 `File ID` 抢占。
2. **修复阻塞日常与移动端运行的关键 High 项**：服务端鉴权前置 + HTTP 读超时（`[H-1]`）；`s.heads` 更新强制 `seq` 单调性（`[H-2]`）；扫描期 `rename` 竞态保护（`[H-3]`）；`VaultFiles` 停止用 `Vault.rename` 将存活 `TFile` 移入 `.vaultsync-recovery`、对齐 BOM 处理并传入 `adapter.exists(path, true)`（`[H-5]`）；`requestUrl` 增加超时与 WS 独立退避（`[H-6]`）；将文件二进制内容从 `Index` JSON 中解耦（`[H-7]`）。
3. **将 [audit.test.ts](file:///d:/mouse/Projects/vaultsync/tests/integration/audit.test.ts) 中的 11 组反例反转为您修复后的不变量回归测试**，并在大小写不敏感文件系统 + 目录层级模拟下全部转绿。
