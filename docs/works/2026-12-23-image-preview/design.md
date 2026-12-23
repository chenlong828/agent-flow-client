---
layer: works
module: global
status: active
updated: 2026-12-23
procedure: 2026-12-23-image-preview
level: P2
---

# 影响规格：client 图片原始字节读取（`O-12` / `W-04`）

> 上游提案见 [`client-proposal.md`](../../../../agent-flow-orchaster/docs/works/2026-12-23-image-preview/client-proposal.md)。本文件只记录 client 侧的组件级修改方案、契约 diff 与验证计划。
> 定级 **P2**：兼容性契约扩展与跨组件改动；不新增组件、不改模块边界、不改数据所有权、不新增配置键。

## 1 现状与修改落点

现状：观测 HTTP 服务由 `CMP-observer` 承载 `/api/v1/observability`；`O-09`/`O-10` 经 `RunFilePort` 委托 `CMP-workspace.WorkspaceFileReader`；`W-01`–`W-03` 经 `WorkspaceFilesPort` 委托 `CMP-workspace-files.AbsoluteWorkspaceFiles`；poll 能力由组合根 `pollExtraCapabilities` 计算。

| 位置 | 变更 |
|---|---|
| `src/components/shared/image.ts`（新增） | 纯模块：`MAX_PREVIEW_IMAGE_BYTES`、MIME 白名单、魔数识别与 `details` 常量 |
| `src/components/workspace/files.ts` | `WorkspaceFileReader.readImage`：run 根内路径、拒绝符号链接/非普通文件、越界与权限错误 |
| `src/components/workspace-files/files.ts` | `AbsoluteWorkspaceFiles.readImage`：绝对路径、跟随符号链接、非普通文件错误 |
| `src/components/observer/http-types.ts` | `PreviewImageFile`、两个端口的 `readImage` 方法、错误 `details` 透传 |
| `src/components/observer/routes.ts` | `runFileRaw`：`O-12` 参数、run 状态与端口调用 |
| `src/components/observer/workspace-routes.ts` | `W-04` 路由（在 `workspace_files_enabled` 门内） |
| `src/components/observer/server.ts` | `runs/{runId}/files/raw` 分派 |
| `src/components/observer/http.ts` | 二进制响应助手；错误信封序列化 `details` |
| `src/components/cli/poll-capabilities.ts` | HTTP 启动成功时追加 `file-preview-images` |

不新增组件：共享图片规则是 L0 纯工具，无状态、无 I/O、无业务编排，按「共享技术组件在 L0」放在既有 `src/components/shared/`（与 `uuid.ts` 同级）；`CMP-workspace` 与 `CMP-workspace-files` 各自保留本组件的路径语义与错误映射。

## 2 外部契约调整

### 2.1 端点

| ID | 方法/路径（相对观测面 base） | 成功响应 |
|---|---|---|
| `O-12` | `GET /runs/{runId}/files/raw?root=task-space\|workspace&path=<相对路径>` | `200` + 图片原始字节 |
| `W-04` | `GET /workspace/files/raw?path=<绝对路径>` | `200` + 图片原始字节 |

成功响应头：`content-type`（白名单图片 MIME，按字节魔数判定）、`content-length`、`cache-control: no-store`、`x-content-type-options: nosniff`；不返回 `content-disposition`、`range`、`etag`、`accept-ranges`。

### 2.2 共享图片规则

- MIME 白名单：`image/png`、`image/jpeg`、`image/gif`、`image/webp`、`image/bmp`、`image/avif`。
- 魔数：PNG 8 字节签名；JPEG `FF D8 FF`；GIF `GIF87a`/`GIF89a`；WebP `RIFF....WEBP`；BMP `BM` + 14 字节文件头后合法 DIB 头（头长属于 `{12,40,52,56,64,108,124}` 且文件包含完整 DIB 头）；AVIF 首个 box 为 `ftyp`，major brand 或 compatible brand 含 `avif`/`avis`。
- 上限 `8,388,608` 字节；恰好等于上限通过；超过返回 `413 payload_too_large`，`details={limit:"preview_image_bytes",maxBytes:8388608}`。
- 字节魔数不匹配返回 `415 unsupported_file`，`details={reason:"unsupported_image_format"}`；目录/符号链接（运行文件面）/设备/FIFO 等非普通文件返回 `415 unsupported_file`，不带 `details`。
- 尺寸判定先于读取与魔数判定：普通文件超过上限即 `413`；`O-12` 的 run 根越界判定先于尺寸判定。

### 2.3 错误与信封

错误信封扩展为 `{"error":{"code":"…","message":"…","details"?:{…}}}`；`details` 仅在错误携带时出现，既有错误语义不变。`ObserverError` / `RunFileError` / `WorkspaceFilesError` 都允许携带 `details`，HTTP 层统一序列化。

### 2.4 能力声明

- 新增 token `file-preview-images`，顺序无语义。
- 观测 HTTP 启动成功即声明，与 `workspace_files_enabled` 无关；`W-04` 在开关关闭时仍返回 `403 workspace_files_disabled`。
- `workspace-files` 语义不变：仅开关开启且 HTTP 启动成功时声明。
- 组合根实际顺序：`workspace-files`（若开启）后追加 `file-preview-images`；含 `run-inputs` 的 poll 头形如 `run-inputs,workspace-files,file-preview-images`。
- HTTP 未启动（`enabled=false`、bind 失败且 `required=false`）不声明。

## 3 组件间关系调整

- 新增调用边：`CMP-observer` → `CMP-workspace.WorkspaceFileReader#readImage`（经 `RunFilePort`）；`CMP-observer` → `CMP-workspace-files.AbsoluteWorkspaceFiles#readImage`（经 `WorkspaceFilesPort`，仍在 `workspace_files_enabled` 门内）。
- 两个文件组件 → `src/components/shared/image.ts`（纯函数与常量）；不产生业务反向依赖。
- 数据所有权不变：两个文件组件仍只读文件系统，不落盘、不缓存、不写日志；responses 在 `CMP-observer` 内完成。
- 既有 `O-09`/`O-10`、`W-01`–`W-03` 端口方法、路径与限制不变；`WorkspaceFileReader` 仍拒绝 run 根内符号链接，`AbsoluteWorkspaceFiles` 仍跟随符号链接。

## 4 行为与边界

1. `O-12` 沿用 `O-10` 的 `root` 解析（缺省 `task-space`）、相对 POSIX 路径校验、`path` 必填与 run 状态检查（404 `run_not_found` / 410 `run_gone`）；run 根外（含经符号链接父目录逃逸）返回 `400 path_escape`；run 文件面目标符号链接按现状拒绝为 `415`。
2. `W-04` 沿用 `W-02` 的绝对路径校验、`path` 必填与符号链接跟随；非普通文件 `415`；不存在/断链/环按既有映射为 `404 file_not_found`；读取 Errno 映射复用 `mapFsError`。
3. 读取时先 `lstat`（`O-12`）/`stat`（`W-04`）做类型与上限初判，打开后再用 `fstat` 复核普通文件与上限；最多分配 8 MiB 缓冲并一次读完，响应体与文件大小一致。
4. 不返回 `content-disposition`（文件名由编排侧按请求路径生成）；`O-12` 的 `name` 不进入响应头。
5. 不记录图片字节到日志、不写状态目录；错误 message 不带图片内容。

## 5 兼容、回滚与风险

- 全部为加法：新端点、新能力 token、错误信封可选 `details`；不改协议版本、既有端点字段与配置键。
- 回滚：删除新路由/方法/能力声明即可；旧编排侧忽略未知 token；无数据迁移。
- 风险：每个图片请求最多占用 8 MiB 内存缓冲，HTTP 服务没有请求级并发/限流（沿用现有风险）；`W-04` 暴露工作区可读图片，仍受 `workspace_files_enabled` 默认关闭约束；`O-12` 暴露 run 根内图片，随观测 HTTP 开启。

## 6 验证计划

| 范围 | 测试 |
|---|---|
| 魔数与白名单 | `tests/components/shared/image.test.ts`：六种正例、文本/SVG/PDF/ZIP 反例、BMP DIB 头、AVIF brand、截断 |
| `O-12` 读取 | `tests/components/observer/files.test.ts`：成功、魔数不符、目录/符号链接、缺少、越界、上限（含恰好与超 1 字节） |
| `W-04` 读取 | `tests/components/workspace-files/files.test.ts`：成功、魔数不符、目录/符号链接、缺少、上限、符号链接跟随 |
| HTTP 契约 | `tests/components/observer/image.test.ts`：`O-12`/`W-04` 完整 URL、响应头与字节、鉴权/方法、run 不存在/已清理、工作区文件面关闭、413/415 `details` |
| 能力声明 | `tests/components/cli/poll-capabilities.test.ts`、`tests/scenarios/v3-serve.test.ts` |
| 回归 | 既有 `O-01`–`O-11`、`W-01`–`W-03` 测试；`bun run check` 全绿 |

## 7 待定与偏差

- 实现与提案一致；若实现过程中发现提案口径不可行，先更新本文件再继续。
- 图片内存缓冲与无并发限流是本工序接受的既有边界，不新增配置；如后续需要流式/限流另立决策。
