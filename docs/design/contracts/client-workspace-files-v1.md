---
layer: design
module: execution-plane
status: current
updated: 2026-12-23
contract: client-workspace-files-v1
version: 2026-12-23.1
---

# client-workspace-files-v1：client 工作区文件面

> 依据：编排侧 [`client-handoff.md`](../../../../agent-flow-orchaster/docs/works/2026-12-17-client-workspace-management/client-handoff.md) 的工作区文件面交接草案（2026-12-19 实现）；2026-12-23 增 `W-04`（图片原始字节，见编排侧 [`client-proposal.md`](../../../../agent-flow-orchaster/docs/works/2026-12-23-image-preview/client-proposal.md)）。本契约由 client 作为服务提供方维护；与编排侧适配器消费口径的差异见 client 工序 [`2026-12-19-workspace-files`](../../works/2026-12-19-workspace-files/contract-diff.md)。
> 本面复用观测面 HTTP 服务、base、Bearer 与错误信封，但与只读观测面 `O-01`–`O-12` 是**独立契约**；不改变观测面的只读承诺。
> 路径是绝对 POSIX 路径；不设根白名单，符号链接按操作系统语义跟随。访问范围由 client 运行用户权限决定。

## 1 端点总表

base = poll 时上报的 `X-Observability-Url`（默认 `http://127.0.0.1:17890/api/v1/observability`）。下表路径均相对该 base。

| ID | 方法 / 路径 | 用途 | 成功响应 |
|---|---|---|---|
| `W-01` | `GET /workspace/files?path=<绝对路径>` | 列一层目录；省略 `path` 时从运行用户 home 起 | 200 `WorkspaceFileListing` |
| `W-02` | `GET /workspace/files/content?path=<绝对路径>` | 读文本；二进制只返回元数据 | 200 `WorkspaceFileContent` |
| `W-03` | `POST /workspace/directories` | 创建一级空目录，不递归、不覆盖 | 201 `{path}` |
| `W-04` | `GET /workspace/files/raw?path=<绝对路径>` | 读取图片原始字节 | 200 + 图片字节 |

- `W-01` 的完整调用路径示例：`{base}/workspace/files`。
- 只支持上表方法；方法不匹配返回 `405 method_not_allowed`。
- 面关闭时 `/workspace/*` 返回 `403 workspace_files_disabled`（鉴权之后判断）；未匹配的子路径返回 `404 not_found`。
- 不在本面范围：文件写入、重命名、删除、上传、下载、递归建目录、改权限、git 操作。`W-04` 是只读预览，不是下载语义（不返回 `content-disposition`/`range`/`etag`）。

## 2 传输、鉴权与能力

- 传输：复用观测面 HTTP 服务；JSON UTF-8、camelCase、ISO-8601 UTC；响应带 `cache-control: no-store`、`x-content-type-options: nosniff`。
- 鉴权：与观测面相同。token 非空时要求 `Authorization: Bearer <token>`；token 为空时，配置层只允许在 loopback 地址监听（非 loopback 无 token 拒绝启动），**请求级不做来源地址判断**。401 响应为 `{"error":{"code":"unauthorized",...}}`。
- 配置：`[observability.http].workspace_files_enabled`，默认 `false`；设为 `true` 时要求同一 `[observability.http].enabled=true`，否则配置加载失败（`config_invalid`/退出 2）。
- 能力声明：只有 `workspace_files_enabled=true` 且观测面 HTTP 服务启动成功时，poll 的 `X-Executor-Capabilities` 追加 `workspace-files`；HTTP 未启动、开关关闭或配置未启用时不声明。
- 图片预览能力：新增 `file-preview-images`（顺序无语义）；只要观测面 HTTP 服务启动成功就声明，与 `workspace_files_enabled` 无关，表示该 client 已实现 `O-12` 与 `W-04`。2026-12-29 起 `CMP-gateway` 固定前缀为 `run-inputs,run-input-attachments`（通用附件能力，见 `executor-http-v3` §11.13）；同时开启工作区文件面时实际发送形式为 `run-inputs,run-input-attachments,workspace-files,file-preview-images`（观测 HTTP 启动且工作区开关开启），再追加 `subagent-observability`；`W-04` 仍受 `workspace_files_enabled` 约束，关闭时返回 `403 workspace_files_disabled`。
- 关闭时接口行为：`403 workspace_files_disabled`；默认关闭，不声明 `workspace-files` 能力（`file-preview-images` 仍按观测 HTTP 启动声明）。
- 不新增 `X-Observability-Url`、第二个 URL 或执行面 poll 端点，不升 `X-Executor-Protocol`。

## 3 对象与端点

### 3.1 `W-01` 目录列表

查询：`path` 可选。省略（无该参数）时返回运行用户 home 的列表；`path` 存在时必须通过 §4 的路径校验（空串返回 400）。

```json
{
  "home": "/Users/alice",
  "path": "/Users/alice/projects",
  "entries": [
    {
      "name": "demo",
      "type": "dir",
      "sizeBytes": null,
      "modifiedAt": "2026-12-19T00:00:00.000Z"
    }
  ],
  "truncated": false
}
```

- `home` 始终是运行用户 home 的绝对路径；`path` 回显请求路径（省略时为 home），不返回 `realpath`。
- 条目来自 `lstat`（不跟随条目本身的符号链接）：`entries[].type` 闭集 `file | dir | symlink | other`；`sizeBytes` 仅普通文件为数字，其余为 `null`；`modifiedAt` 为条目自身（符号链接为链接自身）的 mtime。
- 返回条目按「目录在前，名称按 UTF-16 码元升序」排序；`truncated=true` 时只保证所返回集合的排序，不保证是目录的全局前 2000 条。
- 最多 2000 条；超过时 `truncated=true`。隐藏条目也返回。单个条目 lstat 失败（如并发消失）时跳过该条目。
- `path` 指向文件或非目录时返回 `415 unsupported_file`；不存在返回 `404 file_not_found`；无权限返回 `403 file_permission_denied`；路径中的父组件不是目录返回 `404 file_not_found`。
- `path` 本身是符号链接时跟随到目录；`path` 回显请求路径。

### 3.2 `W-02` 文本读取

查询：`path` 必填。缺失或空串返回 `400 validation_error`。

```json
{
  "path": "/Users/alice/projects/demo/README.md",
  "name": "README.md",
  "sizeBytes": 1234,
  "modifiedAt": "2026-12-19T00:00:00.000Z",
  "content": "# Demo\n",
  "encoding": "utf-8",
  "binary": false,
  "truncated": false
}
```

- `path` 回显请求路径；`name` 是请求路径的最后一段（`posix.basename`）。`sizeBytes`、`modifiedAt` 取自目标文件的 fstat。
- 目标是普通文件；符号链接跟随到目标后再判断。目录、设备、FIFO、socket 等非普通文件返回 `415 unsupported_file`；符号链接指向目录或断链/环按 404/415 规则处理（断链与环为 `404 file_not_found`）。
- 只读前 1 MiB（1048576 字节）窗口；`truncated = 目标大小 > 1 MiB`（二进制同样按此判定）。`sizeBytes` 始终是完整大小。
- 文本判定：读取窗口内出现 NUL 字节或不能按 UTF-8 严格解码时为二进制；二进制返回 `content=null`、`encoding=null`、`binary=true`。判定按窗口进行，窗口之后的字节不参与。
- 文本 `content` 保证是合法 UTF-8；截断时最多丢弃尾部 3 字节以落到字符边界。`encoding` 只有 `utf-8` 与 `null` 两种值。
- 不落盘、不记录文件内容；不返回文件内容到日志。

### 3.3 `W-03` 创建一级目录

请求体：JSON 对象 `{"path":"/绝对路径"}`；未知字段忽略；`Content-Type` 不作强制校验。请求体上限 8192 字节；超过返回 `413 payload_too_large`。空体、非法 JSON、非对象、缺 `path` 或 `path` 不是字符串返回 `400 validation_error`。

- 成功返回 201 `{"path":"<请求路径>"}`；按进程 umask 的默认权限创建，不指定自定义权限。
- 只创建一级：父目录必须存在且是目录；不递归、不覆盖、不删除。
- 目标已存在（普通文件、目录、符号链接，含断链）返回 `409 path_exists`。
- 父目录缺失、父路径组件不是目录、父路径符号链接成环返回 `404 parent_not_found`。
- 无权限或只读文件系统返回 `403 file_permission_denied`；路径过长返回 `400 validation_error`。
- 父路径中的符号链接按操作系统语义跟随；目标路径本身是符号链接时按「已存在」处理。

### 3.4 `W-04` 图片原始字节读取

查询：`path` 必填。缺失返回 `400 validation_error`；空串、非绝对、非规范化、控制字符、超长沿用 §4 路径校验返回 `400 validation_error`。

- 路径语义与 `W-02` 一致：绝对、规范化 POSIX 路径；符号链接按操作系统语义跟随；目标必须是普通文件，目录、设备、FIFO、socket 等非普通文件返回 `415 unsupported_file`；不存在、断链、环返回 `404 file_not_found`；无权限返回 `403 file_permission_denied`。
- 成功 `200`：响应体是图片原始字节；带 `content-type`（白名单图片 MIME，按实际字节魔数判定）、`content-length`（文件大小）、`cache-control: no-store`、`x-content-type-options: nosniff`；不返回 `content-disposition`/`range`/`etag`/`accept-ranges`。
- 图片 MIME 白名单、魔数识别与 8 MiB 上限与 `O-12` 相同，以 [`client-observability-v1`](client-observability-v1.md) §11.1 为准；超限返回 `413 payload_too_large`、魔数不符返回 `415 unsupported_file`，`details` 同那里。
- 尺寸判定先于读取与魔数判定；读取结果不落盘、不缓存、不写日志、不转 JSON/base64。

## 4 路径校验

与编排侧 `ensureWorkspacePath` 同一口径（逐条一致）：

- 字符串，长度 1–1024 字符（按 JS UTF-16 长度）；
- 必须以 `/` 开头；根 `/` 合法；
- 不能包含控制字符 `U+0000`–`U+001F` 与 `U+007F`；
- 非根路径不能以 `/` 结尾；按 `/` 分段后不允许空段、`.`、`..`；
- 反斜杠 `\` 是合法字符（不按 Windows 分隔符处理）；
- 不检查存在性、不解析 `realpath`、不限制符号链接、不设根白名单。

## 5 错误码与请求边界

错误信封沿用观测面：`{"error":{"code":"...","message":"..."}}`。

| HTTP | code | 触发 |
|---|---|---|
| 400 | `validation_error` | 路径非绝对/不规范化/含控制字符/超长、`path` 缺失或类型错误、请求体非法 |
| 401 | `unauthorized` | 缺少或错误 Bearer |
| 403 | `workspace_files_disabled` | 工作区文件面未开启 |
| 403 | `file_permission_denied` | 运行用户无读权限或无创建权限（含只读文件系统） |
| 404 | `file_not_found` | 列目录/读文本/读图片目标不存在、父组件不是目录、符号链接断链/环 |
| 404 | `parent_not_found` | 建目录时父目录不存在/不是目录/父路径成环 |
| 405 | `method_not_allowed` | 方法不匹配 |
| 409 | `path_exists` | 建目录时目标已存在 |
| 413 | `payload_too_large` | `W-03` 请求体超过 8192 字节；`W-04` 图片超过 8 MiB（`details={limit:"preview_image_bytes",maxBytes:8388608}`） |
| 415 | `unsupported_file` | 目标类型不支持（读非普通文件、列非目录）；`W-04` 图片魔数不符（`details={reason:"unsupported_image_format"}`） |
| 404 | `not_found` | base 之外的路径或未知 `/workspace/*` 子路径 |
| 500 | `internal` | 未分类错误；不返回路径或系统错误详情 |

- 鉴权在方法/参数校验之前；`401` 优先于 `403/404/405`。
- 方法校验按子路径进行：`/workspace/files`、`/workspace/files/content` 只接受 GET，`/workspace/directories` 只接受 POST；观测面其余路径仍只接受 GET。
- `W-03` 没有幂等键；建目录是原子 `mkdir`。超时后重试可能得到 `409 path_exists`，调用方应按「已存在」处理或提示。
- 5xx 只返回通用 message，不返回原始路径/errno 详情。

## 6 消费方容量约定

client 保持**原始**限制：目录 2000 条、文本 1 MiB、请求体 8192 字节。消费者对 JSON 响应必须预留转义后的体积：

- 1 MiB 文本全为 `"` 时，JSON 约 2,097,301 字节，已超过 2 MiB 上限；
- 1 MiB 控制字符文本约 6.29 MiB；
- 2000 个 255 字节控制字符文件名约 3.23 MiB。

因此消费方对 `W-01`/`W-02` 的 JSON 响应上限必须至少 **8 MiB**（保持 5 秒超时）。编排侧 `CMP-observability-client` 已于 2026-12-19 将默认上限由 2 MiB 调整为 8 MiB（提交 `db0a26b`，`options.maxJsonBytes` 仍可覆盖）；client 不按 JSON 转义后的体积再截断内容。若消费方把上限降到该值以下，合法的 1 MiB 文本或 2000 条目响应会以非法响应/502 失败。收敛记录见 [`contract-diff.md`](../../works/2026-12-19-workspace-files/contract-diff.md) 与编排侧 [收敛结果](../../../../agent-flow-orchaster/docs/works/2026-12-19-workspace-files-convergence/result.md)。

## 7 与既有契约的关系

- `O-01`–`O-12` 的端点、路径、字段与只读语义不变；health 增加派生字段 `workspaceFilesEnabled`（加法）。`O-12` 与 `W-04` 共用图片规则，不改变 `O-09`/`O-10` 与 `W-01`–`W-03`。
- 观测面与工作区文件面共享 HTTP 服务、base、Bearer 与错误信封；`W-01`–`W-03` 的 POST 不改变观测面全部 GET 的承诺。
- 运行文件面 `O-09`/`O-10` 仍限制在 run 的 task-space/workspace 根内；工作区文件面不做根约束，二者实现分离。
- 本面不改变 `executor-http-v3` 的协议版本；只在 poll 增加可选能力 token：`workspace-files` 按本面开关声明，`file-preview-images` 在观测面 HTTP 启动成功后声明。

## 8 验收与测试

| 用例 | 覆盖 | 测试 ID / 位置 |
|---|---|---|
| 默认关闭、开关/能力门禁、401 与 loopback 配置 | 配置、poll 能力、关闭行为 | `TC-WSF-110`、`tests/components/cli/{config,poll-capabilities}.test.ts`、配置非法用例 |
| 列表（home/指定路径、类型/大小/时间、2000 与 truncated、符号链接、排序） | W-01 语义 | `TC-WSF-001`/`002`、`tests/components/workspace-files/files.test.ts` |
| 文本/二进制、1 MiB 截断、UTF-8 边界、符号链接与特殊类型 | W-02 语义 | `TC-WSF-003`–`005`、`tests/components/workspace-files/files.test.ts` |
| 建目录成功/已存在/父目录缺失/不递归/符号链接父路径 | W-03 语义 | `TC-WSF-006`、`tests/components/workspace-files/files.test.ts` |
| 路径校验正反例 | §4 | `tests/components/workspace-files/paths.test.ts` |
| HTTP 路由、完整 URL、方法、请求体边界、鉴权、health | §1–§3、§5 | `TC-WSF-101`–`104`、`tests/components/observer/workspace.test.ts` |
| 组合根装配（开关开启后经 HTTP 可访问） | §2 | `tests/components/cli/observer-setup.test.ts` |
| 真实 serve 的 poll 能力头 | §2 | `tests/scenarios/v3-serve.test.ts` |
| 图片魔数/白名单/8 MiB 上限 | 共享图片规则 | `TC-IMG-001`–`003`、`tests/components/shared/image.test.ts` |
| `W-04` 六种图片、响应头、符号链接、魔数伪装、限额、权限 | §3.4 | `TC-IMG-004`/`005`、`TC-IMG-102`/`104`/`106`、`tests/components/observer/image.test.ts` |
| `file-preview-images` 能力声明 | §2 | `TC-IMG-110`、`tests/components/cli/poll-capabilities.test.ts`、`tests/scenarios/v3-serve.test.ts` |
| 回归 | O-01–O-12、运行文件面 | 现有测试全绿 |

## 9 非目标与已知限制

- 不提供根白名单、路径收敛、访问审计内容、文件写入/删除/下载。
- 非 UTF-8 文件名在 HTTP/JSON 层可能无法无损寻址；本版不额外放宽或编码。
- 读取窗口之外的内容不参与二进制判定；大于 1 MiB 的文件只返回窗口内内容。
- 图片读取按普通文件大小先判上限，最多在内存中缓冲 8 MiB；不返回 `Range`/`ETag`/`Content-Disposition`，不缓存图片内容。
- 5 秒超时由编排侧适配器控制；client 侧没有单请求取消或限流，慢文件系统/超大目录/并发图片请求可能先超时或占用内存。
- 文件内容不落盘、不写日志。
