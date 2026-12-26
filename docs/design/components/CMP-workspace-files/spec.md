---
layer: design
module: execution-plane
status: active
updated: 2026-12-23
component: CMP-workspace-files
---

# `CMP-workspace-files` 组件规格

> 状态：`active`（2026-12-19，P1 实现；2026-12-23 增 `W-04` 图片原始字节）。
> 上游：编排侧 [`client-handoff.md`](../../../../../agent-flow-orchaster/docs/works/2026-12-17-client-workspace-management/client-handoff.md)；2026-12-23 图片提案 [`client-proposal.md`](../../../../../agent-flow-orchaster/docs/works/2026-12-23-image-preview/client-proposal.md)；契约 [`client-workspace-files-v1`](../../contracts/client-workspace-files-v1.md)。
> 工序：[`2026-12-19-workspace-files`](../../../works/2026-12-19-workspace-files/brief.md)、[`2026-12-23-image-preview`](../../../works/2026-12-23-image-preview/brief.md)。

## 1. 职责与边界

- **单元 / 层 / 类型**：组件；L0 基础设施；技术边界（文件系统访问）。
- **业务价值**：为编排侧登记的工作区提供「用户授权范围内的任意绝对路径浏览、文本读取与一级空目录创建」。没有它，客户端工作区的目录浏览/建目录能力不存在。
- **负责 X**：
  - 绝对 POSIX 路径校验（与编排侧 `ensureWorkspacePath` 同口径）；
  - 一层目录列表（2000 条上限、类型/大小/mtime、排序与截断）；
  - 文本读取（1 MiB 窗口、二进制判定、UTF-8 字符边界截断、符号链接跟随）；
  - 图片原始字节读取（白名单魔数、8 MiB 上限、符号链接跟随）；
  - 一级空目录创建（不递归、不覆盖、父目录必须存在）；
  - 文件系统错误归一为契约错误码。
- **不负责 Y**：
  - HTTP 路由、鉴权、请求体解析、错误信封（`CMP-observer`）；
  - 能力声明与配置解析（`CMP-gateway` / `CMP-cli`）；
  - 运行容器与 run 根内路径约束（`CMP-workspace`，与 `O-09`/`O-10` 的语义分离）；
  - 文件写入/删除/重命名/上传/下载，以及 git/容器布局校验。
- **变化轴**：路径校验口径、文件类型/二进制判定、列表与内容上限、错误映射。
- **删除测试**：删掉后任意路径的目录/文本/建目录能力消失，复杂度不会转移到 `CMP-workspace` 或 `CMP-observer`（它们是不同的约束模型）。

## 2. 内部功能

| 单元 | 职责 |
|---|---|
| `AbsoluteWorkspaceFiles` | 实现 `WorkspaceFilesPort`：列目录、读文件、读图片、建目录；home 默认取 `os.homedir()`，测试可注入 |
| `ensureAbsolutePath` | 路径形状校验，抛 `validation_error` |
| `mapFsError` | 按操作（读/建目录）映射 errno；未知错误落 `internal` 且不带路径 |
| `decodeText` | 读取窗口的文本/二进制判定与 UTF-8 边界处理 |

- 列表条目用 `lstat`；路径目标与读文件用 `stat`/`fstat` 跟随符号链接；读文件以 `O_RDONLY|O_NONBLOCK` 打开后再 fstat，避免 FIFO 等特殊文件阻塞请求。
- 列表只保留至多 2000 条；返回集合按目录优先、名称 UTF-16 码元升序；截断时子集不保证全局有序。
- 读取窗口最多 1 MiB；窗口内出现 NUL 或 UTF-8 严格解码失败即二进制；截断时最多丢弃尾部 3 字节落到字符边界。
- 图片读取在 `stat`/`fstat` 确认普通文件后先判 8 MiB 上限，再一次性读入缓冲并按共享魔数规则判定 MIME；不识别或非白名单图片抛 `415 unsupported_file` 并带 `details.reason`；上限 413 带 `details.limit`/`details.maxBytes`。
- 不持有持久化数据；不缓存；不写日志内容；图片内容同样不落盘、不写日志。

## 3. 契约

- 对外端点由 [`client-workspace-files-v1`](../../contracts/client-workspace-files-v1.md) 定义：`W-01`/`W-02`/`W-03`/`W-04`。
- 实现的端口 `WorkspaceFilesPort` 定义在 [`CMP-observer`](../CMP-observer/spec.md)（`src/components/observer/http-types.ts`）：
  - `listDirectory({path?}) → WorkspaceFileListing`
  - `readFile({path}) → WorkspaceFileContent`
  - `readImage({path}) → PreviewImageFile`（`mediaType` + `bytes`）
  - `createDirectory({path}) → {path}`
- 错误：`WorkspaceFilesError` 携带 `status`/`code`/`message`，图片错误另带可选 `details`；HTTP 层直接用错误信封输出。错误码、触发条件与请求体边界以契约 §5 为准。
- 共享图片规则（白名单、8 MiB、魔数与 `details` 常量）来自 `src/components/shared/image.ts`，与 `CMP-workspace` 共用；本组件不自行复制白名单。
- 不变量：路径必须绝对、规范化且不含控制字符；建目录只建一级且不覆盖；读文本 `content` 始终是合法 UTF-8；5xx 不携带路径信息。
- 幂等/顺序：读接口只读、不缓存；建目录以 `mkdir` 原子防重，重复调用得到 `path_exists`；无幂等键。
- 超时/取消：本组件不设置自己的超时；单个请求由 HTTP 服务/编排侧适配器约束（编排侧 5 秒）。

入口：

- `src/components/workspace-files/files.ts#AbsoluteWorkspaceFiles`
- `src/components/workspace-files/paths.ts#ensureAbsolutePath`
- `src/components/workspace-files/fs-errors.ts#mapFsError`
- `src/components/workspace-files/text.ts#decodeText`

## 4. 数据所有权

- 无自有持久化数据；不写 client 状态目录。
- 只读访问用户文件系统；唯一副作用是 `mkdir` 创建用户指定的一级空目录。
- 文件内容不落盘、不缓存、不写日志。

## 5. 依赖与边界

- 允许依赖：Node 标准库（`node:fs`、`node:fs/promises`、`node:os`、`node:path`）；`CMP-observer` 的端口/值类型（仅 type-only 导入）；共享图片纯模块 `src/components/shared/image.ts`。
- 禁止依赖：`CMP-observer` 的运行时路由/鉴权/错误信封逻辑；`CMP-workspace` 的容器与 run 根约束；`CMP-cli` 配置；`CMP-gateway`。
- 装配位置：`src/components/cli/observer-setup.ts` 在 `workspace_files_enabled=true` 时创建并注入 `ObserverDeps.workspaceFiles`；HTTP 路由在 `CMP-observer`，能力头在组合根。
- 不共享 run 文件面的 `WorkspaceFileReader`：后者限定相对路径与 run 根并拒绝符号链接读取，语义不同。

## 6. 验证

- 组件测试：`tests/components/workspace-files/files.test.ts`（列表/上限/文本/二进制/截断/符号链接/图片/建目录）、`tests/components/workspace-files/paths.test.ts`（路径正反例）。
- HTTP 契约测试：`tests/components/observer/workspace.test.ts`（`TC-WSF-101`–`104`）、`tests/components/observer/image.test.ts`（`TC-IMG-101`–`106` 的 `W-04` 部分）；组合根 `tests/components/cli/observer-setup.test.ts`。
- 单独验证命令：`bun test tests/components/workspace-files tests/components/observer/workspace.test.ts tests/components/observer/image.test.ts tests/components/cli/observer-setup.test.ts`。
- 与 `CMP-observer` 的契约测试覆盖：成功、错误码、参数/请求体边界、方法/鉴权/关闭行为。

## 7. 预算

- 目标 ≤30k / 上限 120k（源码 + 规格 + 测试，按字节折算）。
- 实测（2026-12-19）：组件源码约 9.9 KB；组件测试约 11.4 KB；HTTP 路由测试约 8.5 KB；规格约 6 KB。折算 token 远低于上限。
- 2026-12-23：新增图片读取后，单请求最多占用 8 MiB 图片缓冲；组件仍无持久状态。
- 组件的内存状态为空；每次请求只持有当前文件句柄/目录句柄与当前结果缓冲（≤1 MiB 文本、≤8 MiB 图片 + 2000 条目）。
