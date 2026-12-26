---
layer: works
module: global
status: active
updated: 2026-12-23
procedure: 2026-12-23-image-preview
level: P2
---

# 结果：client 图片原始字节读取（`O-12` / `W-04`）

## 1 结论

client 侧图片原始字节读取已实现并验证：新增 `O-12`（运行文件）与 `W-04`（工作区文件）两个只读端点、共享图片规则（六种 MIME、8 MiB 上限、魔数识别）、错误 `details` 与 poll 能力 `file-preview-images`。契约、组件规格、架构、测试矩阵与计划文档已同步。

**与提案的关系**：功能与契约口径按提案实现，无结构性偏差；实现细节（判定顺序、魔数结构口径、端口返回类型）见 [`review.md`](review.md) 与 §4.5。

**待办**：真实跨仓库联调（编排侧 `API-69`/`API-70`）与 UI 接入由后续工序完成。本机常驻 dev client 已 reload（serve pid 53774，第 36 次），新 poll 开始携带 `file-preview-images`；`W-04` 已在运行中的 dev client 上实测。

## 2 实现落点

| 层/组件 | 内容 | 位置 |
|---|---|---|
| 共享纯模块 | `MAX_PREVIEW_IMAGE_BYTES`、MIME 白名单、魔数识别、`details` 常量、`PreviewImageFile` | [`src/components/shared/image.ts`](../../../src/components/shared/image.ts) |
| `CMP-workspace` | `WorkspaceFileReader.readImage`：run 根内路径、拒绝符号链接/非普通文件、越界/权限/上限/魔数错误 | [`src/components/workspace/files.ts`](../../../src/components/workspace/files.ts) |
| `CMP-workspace-files` | `AbsoluteWorkspaceFiles.readImage`：绝对路径、跟随符号链接、普通文件/上限/魔数错误 | [`src/components/workspace-files/files.ts`](../../../src/components/workspace-files/files.ts) |
| `CMP-observer` | `O-12`/`W-04` 路由、`binary` 响应助手、错误信封 `details` 序列化 | [`routes.ts`](../../../src/components/observer/routes.ts)、[`workspace-routes.ts`](../../../src/components/observer/workspace-routes.ts)、[`http.ts`](../../../src/components/observer/http.ts)、[`server.ts`](../../../src/components/observer/server.ts) |
| `CMP-cli` | `file-preview-images` 能力声明 | [`poll-capabilities.ts`](../../../src/components/cli/poll-capabilities.ts) |
| 契约 | `client-observability-v1`（`O-12`）、`client-workspace-files-v1`（`W-04` 与能力）、`executor-http-v3` 副本（`C-21`/`K-03`/`K-04`） | [`contracts/`](../../design/contracts/client-observability-v1.md) |
| 组件/架构 | observer/workspace/workspace-files/cli/gateway 规格，`architecture.md` | [`CMP-observer`](../../design/components/CMP-observer/spec.md)、[`CMP-workspace`](../../design/components/CMP-workspace/spec.md)、[`CMP-workspace-files`](../../design/components/CMP-workspace-files/spec.md)、[`architecture.md`](../../design/architecture.md) |
| 测试矩阵/计划 | 新增图片专项、风险与路线图 | [`test-matrix.md`](../../design/test-matrix.md)、[`risks.md`](../../plan/risks.md)、[`roadmap.md`](../../plan/roadmap.md) |
| 测试与样本 | 共享魔数、组件读取、HTTP 契约、能力与 serve 场景；真实图片样本复制自上游 fixtures | [`tests/components/shared/`](../../../tests/components/shared/image.test.ts)、[`tests/components/observer/image.test.ts`](../../../tests/components/observer/image.test.ts)、[`tests/fixtures/image-preview/`](../../../tests/fixtures/image-preview/) |

## 3 验收结果

| 验收项（brief §4） | 证据 | 结果 |
|---|---|---|
| 1. 六种真实图片、响应头与字节一致 | `TC-IMG-101`/`102`；`TC-IMG-004`/`006` | 通过 |
| 2. 文本伪装/SVG/PDF/ZIP、目录与非普通文件 | `TC-IMG-001`–`003`、`TC-IMG-004`/`006`、`TC-IMG-103`/`104` | 通过 |
| 3. 恰好 8 MiB 通过、+1 字节 413 与 `details` | `TC-IMG-005`/`007`、`TC-IMG-103`/`104` | 通过 |
| 4. 越界/缺失/权限/run 状态/工作区关闭 | `TC-IMG-006`/`103`/`104`/`106` | 通过 |
| 5. `file-preview-images` 声明、`workspace-files` 不变、HTTP 未启动不声明 | `TC-IMG-110`/`TC-WSF-110`、`tests/scenarios/v3-serve.test.ts` | 通过 |
| 6. 不回归 + 全部门禁 | `bun run check`：328 tests pass，typecheck/docs:check/quality:gate 通过 | 通过 |

## 4 回传给编排侧的施工结果

### 4.1 端点与响应头

- `O-12`：`GET {base}/runs/{runId}/files/raw?root=task-space|workspace&path=<相对路径>`；`root` 缺省 `task-space`；`path` 必填。
- `W-04`：`GET {base}/workspace/files/raw?path=<绝对路径>`；仍在 `workspace_files_enabled` 门内，关闭时 `403 workspace_files_disabled`。
- 成功 `200`：响应体为原始图片字节；`content-type` 仅 `image/png`、`image/jpeg`、`image/gif`、`image/webp`、`image/bmp`、`image/avif`（按魔数）；`content-length` 为文件大小；`cache-control: no-store`、`x-content-type-options: nosniff`；不返回 `content-disposition`、`range`、`etag`、`accept-ranges`。
- 魔数：PNG 8 字节签名；JPEG `FF D8 FF`；GIF `GIF87a`/`GIF89a`；WebP `RIFF....WEBP`；BMP `BM` + 合法且完整的 DIB 头；AVIF 首个 `ftyp` box 的 major/compatible brand 含 `avif`/`avis`。

### 4.2 能力声明行为

- 观测 HTTP 启动成功：poll 追加 `file-preview-images`（与 `workspace_files_enabled` 无关）。
- `workspace-files` 语义不变：仅 `workspace_files_enabled=true` 且 HTTP 启动成功时声明。
- 实际 header（含 `run-inputs` 前缀）：仅观测面 `run-inputs,file-preview-images`；同时开启工作区文件面 `run-inputs,workspace-files,file-preview-images`；HTTP 未启动/关闭 `run-inputs`。
- `file-preview-images` 表示已实现 `O-12` 与 `W-04`；`W-04` 关闭仍以 `403 workspace_files_disabled` 表达。

### 4.3 错误码与 `details`

| HTTP | code | 触发 | `details` |
|---|---|---|---|
| 400 | `validation_error` | `path` 缺失/空/非法、`root` 非法 | 无 |
| 400 | `path_escape` | `O-12` 相对路径非法段、越出 run 根、符号链接父目录逃逸 | 无 |
| 401 | `unauthorized` | Bearer 缺失/错误 | 无 |
| 403 | `workspace_files_disabled` | `W-04` 所在工作区文件面关闭 | 无 |
| 403 | `file_permission_denied` | 运行用户无读权限 | 无 |
| 404 | `file_not_found` | 目标缺失、断链/环、父组件非目录 | 无 |
| 404 | `run_not_found` | run 不存在（`O-12`） | 无 |
| 405 | `method_not_allowed` | 非 `GET` | 无 |
| 410 | `run_gone` | run 已按保留策略清理（`O-12`） | 无 |
| 413 | `payload_too_large` | 图片超过 8 MiB | `{limit:"preview_image_bytes",maxBytes:8388608}` |
| 415 | `unsupported_file` | 目录/符号链接（`O-12`）/设备/FIFO 等非普通文件 | 无 |
| 415 | `unsupported_file` | 内容魔数不在白名单 | `{reason:"unsupported_image_format"}` |

### 4.4 测试命令与结果

```text
bun run check
# typecheck + 328 tests（48 文件）+ docs:check + quality:gate，全部通过
```

真实图片样本来自上游 [`fixtures/`](../../../../agent-flow-orchaster/docs/works/2026-12-23-image-preview/fixtures/README.md)，已复制到 [`tests/fixtures/image-preview/`](../../../tests/fixtures/image-preview/)；8 MiB 与 8 MiB + 1 字节样本由测试在临时目录生成，不入库。内部仓库（hundsun）禁止 `.zip` 后缀提交，故本地 ZIP 反例夹具改名为 `archive.zip.bin`（内容不变，仍作 ZIP 反例）。

### 4.5 与提案的偏差

无功能偏差。实现补充口径：

- 判定顺序为「类型 → run 越界 → 8 MiB → 读取/魔数」；超限文件即使内容不是白名单图片也返回 413。
- AVIF 要求首个 box 为 `ftyp`；BMP 要求 DIB 头长度合法且文件包含完整头。
- `O-12` 的 `realpath` 失败按 errno 映射为 403/404/415/500，避免不可读文件被误报 `path_escape`；`O-10` 行为未改。
- 图片响应不带 `content-disposition`；文件名由编排侧按请求路径生成。

## 5 未做与后续

- **真实跨仓库联调**：编排侧 `API-69`/`API-70`、`CMP-observability-client` 原始读取端口与 OpenAPI 实现后，用真实 client 联调六种图片、伪装、超限与能力门禁。
- **UI 接入**：由 UI 项目在编排侧接口完成后另行接入。
- **能力生效**：本机常驻 dev client 已执行 reload（serve pid 53774，第 36 次）；health 可达，`W-04` 对临时 PNG 返回 `200`、`content-type: image/png`、`content-length: 73`，响应体与文件一致。新 poll 已带 `file-preview-images`；未在运行中的 dev client 上改动 run 状态做 `O-12` 实况探测（由组件/HTTP 测试覆盖）。
- **接受的边界**：单请求 ≤8 MiB 内存缓冲、无并发/限流、不支持 SVG/Range/ETag/缓存；已登记 `risks.md`。
