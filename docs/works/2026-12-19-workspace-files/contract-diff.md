---
layer: works
module: global
status: active
updated: 2026-12-19
procedure: 2026-12-19-workspace-files
level: P1
---

# 编排侧收敛项：client 工作区文件面（client-workspace-files-v1）

> client 最终契约：[`client-workspace-files-v1`](../../design/contracts/client-workspace-files-v1.md)。
> 交接草案：[`client-handoff.md`](../../../../agent-flow-orchaster/docs/works/2026-12-17-client-workspace-management/client-handoff.md)。
> client 实现已完成；以下按「是否需要编排侧改」列出实际方案。接口路径/请求/响应形状与交接草案一致，**不需要编排侧改端点或 DTO**。

## 0 收敛状态（2026-12-19）

编排侧已按本文收敛，client 仓库代码无需再改：

- `CMP-observability-client` 默认 JSON 上限 2 MiB → 8 MiB（提交 `db0a26b`），覆盖 `W-01`/`W-02` 的 JSON 转义体积；`options.maxJsonBytes` 仍可覆盖。
- 权威 `executor-http-v3` 已补 `workspace-files` 能力声明、`C-20`、§11.9；消费方规格与交接件补齐 client 最终错误码、请求边界和语义口径。
- 编排侧真实联调使用 client 源码 `createObserverHandler` + `AbsoluteWorkspaceFiles` 通过 `API-63`–`API-68`，包含 1 MiB 引号文本（JSON 转义后 >2 MiB）；见 [收敛结果](../../../../agent-flow-orchaster/docs/works/2026-12-19-workspace-files-convergence/result.md)。
- 运行中的 dev client 已在本机 git 忽略配置 `[observability.http]` 中显式设置 `workspace_files_enabled=true`；重启后 health 返回 `workspaceFilesEnabled=true`，`API-66` 返回 200。旧 attempts 未清理。
- 尚未通过运行中的完整 CLI 执行 `API-67`/`API-68`/`API-63`–`API-65`；编排侧已用真实 client 模块覆盖，完整 CLI 联调待后续。

本文 §1–§3 保留为收敛时的实际方案与原始依据；§1.1 的待办已完成。

## 1 当时需要编排侧改（影响使用，已收敛）

### 1.1 响应 JSON 上限：2 MiB → 至少 8 MiB（已收敛）

- 现状：收敛前编排侧 `CMP-observability-client` 的 `DEFAULT_MAX_JSON_BYTES` 为 2 MiB；`readJson` 同时检查 `Content-Length` 与响应体字节数，超限会抛非法响应（产品 API 映射为 502）。2026-12-19 收敛后默认为 8 MiB（[`adapter.ts:31`](../../../../agent-flow-orchaster/src/components/observability-client/adapter.ts#L31)）。
- client 侧约束（交接草案要求）：`W-01` 最多 2000 条、`W-02` 原始文本最多 1 MiB。JSON 转义会放大：
  - 1 MiB 内容全为 `"`：JSON 约 **2,097,301 字节**；
  - 1 MiB 内容为控制字符：约 **6.29 MiB**；
  - 2000 个 255 字节控制字符文件名：约 **3.23 MiB**。
- 结论：合法的 1 MiB 文本/2000 条目响应可能被适配器判为非法响应。**当时需要编排侧把 `W-01`/`W-02` 的 JSON 响应上限提高到至少 8 MiB**（保持 5 秒超时）；或者为这两个端点提供按方法/端点的 `maxJsonBytes` 配置。
- client 不额外按 JSON 转义后的体积截断；编排侧已按建议调整为 8 MiB。此项曾登记 `OQ-029` 与 `risks.md`，现已关闭/补记收敛。

### 1.2 错误码与请求边界

| 项 | 交接草案 | client 实现 | 编排侧动作 |
|---|---|---|---|
| `W-03` 请求体超过 8192 字节 | 400 `validation_error` | **413 `payload_too_large`** | 契约/错误表更新；适配器已保留 4xx 状态与 code，无需改路由代码 |
| 工作区文件面关闭 | 未指定 | **403 `workspace_files_disabled`** | 契约补充；能力未声明时编排侧不会调用，正常路径不触发 |
| 未知 `/workspace/*` 子路径 | 未指定 | 404 `not_found` | 契约补充 |
| 方法不匹配 | 未指定 | 405 `method_not_allowed` | 契约补充 |
| `W-03` 无幂等键 | 未指定 | 原子 `mkdir`；超时重试可能 409 `path_exists` | 调用方按「已存在」处理或提示；契约补充 |

### 1.3 路径、符号链接与内容语义（编排侧契约/测试口径）

- 挂载点：base = poll 上报的 `X-Observability-Url`（默认 `.../api/v1/observability`）；端点 `{base}/workspace/files` 等。交接草案「client HTTP 服务 base 下 `/workspace/*`」按此收敛；编排侧代码无需改，文档可写清完整路径。
- 路径校验：与编排侧 `ensureWorkspacePath` 逐条一致（1–1024、绝对、控制字符、尾斜杠、空段/`.`/`..`、根 `/`、反斜杠合法）。编排侧测试可直接复用现有正反例。
- 符号链接：
  - `W-01` 的条目用 `lstat`（`type=symlink`、`sizeBytes=null`、`modifiedAt` 为链接自身 mtime）；
  - `W-01`/`W-02` 的请求 `path` 跟随符号链接；响应 `path` 回显请求路径，不返回 `realpath`；
  - 断链/成环 → 404 `file_not_found`；`W-03` 目标为符号链接（含断链）→ 409 `path_exists`；父路径中的符号链接跟随；
  - 目录/特殊文件读取 → 415 `unsupported_file`。
- 文本/二进制：读取窗口 1 MiB；窗口内 NUL 或不能 UTF-8 严格解码 → 二进制；截断时保证 `content` 是合法 UTF-8；`truncated = 文件大小 > 1 MiB`（二进制同样）；`sizeBytes` 始终是完整大小。
- 排序：`W-01` 返回条目按「目录优先、名称 UTF-16 码元升序」；`truncated=true` 时子集不保证是全局前 2000 条。
- 建目录错误映射：父目录不存在/不是目录/父路径成环 → 404 `parent_not_found`；只读文件系统并入 403 `file_permission_denied`；`ENOSPC` 等未分类写入错误 → 500 `internal`（编排侧会映射为 504，属已记录语义）。
- 鉴权：与观测面共享；**token 为空仅通过配置层限制为 loopback 监听**，不做请求级来源判断；编排侧不要写「请求级 loopback 校验」的测试期望。

### 1.4 能力声明

- client 发送：`X-Executor-Capabilities: run-inputs,workspace-files`（逗号分隔；顺序无语义）。条件：`[observability.http].enabled=true`、`workspace_files_enabled=true`、观测 HTTP 启动成功。
- 编排侧 `http-gateway` 规格已列两个 token；`executor-http-v3` 契约仍写「当前唯一 token 为 run-inputs」，需要补上 `workspace-files` 条件（client 副本已在 2026-12-19 更新，见 [`executor-http-v3.md`](../../design/contracts/executor-http-v3.md) §3 能力声明与 §11.9）。
- 不新增执行面端点，不升 `X-Executor-Protocol`。

## 2 不需要编排侧改

- 端点路径、方法、请求/响应字段与交接草案一致：
  - `GET {base}/workspace/files?path=...` → `{home, path, entries, truncated}`；
  - `GET {base}/workspace/files/content?path=...` → `{path, name, sizeBytes, modifiedAt, content, encoding, binary, truncated}`；
  - `POST {base}/workspace/directories` → 201 `{path}`。
- client 侧实现：`CMP-workspace-files`、`CMP-observer` W 路由、配置开关、能力头、health 的 `workspaceFilesEnabled`（加法字段）。
- `workspace_files_enabled` 配置键由 client 自定并已落契约；编排侧只需按能力 token 判断是否可用。

## 3 client 侧验证证据（本轮实际执行）

- `bun run typecheck`：通过。
- `bun test`：新增 27 个测试（`TC-WSF-001`–`006`、`TC-WSF-101`–`104`、`TC-WSF-110`、路径正反例、配置/能力/serve 场景），全量通过（见 [`result.md`](result.md)）。
- `bun run docs:check`、`bun run quality:gate`：通过。
- 真实联调：编排侧收敛工序已用真实 client 模块跑通 `API-63`–`API-68`；运行中的 dev client 在开启开关并重启后，`health` 返回 `workspaceFilesEnabled=true`、`API-66` 返回 200。完整 CLI 下的 `API-67`/`API-68`/`API-63`–`API-65` 仍待后续联调。
