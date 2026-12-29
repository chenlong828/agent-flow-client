---
layer: design
module: execution-plane
component: CMP-gateway
status: active
updated: 2026-12-29
---

# CMP-gateway 组件规格（v3）

> 状态：`active`（executor contract v3，2026-11-12）。字段权威：[`contracts/executor-http-v3.md`](../../contracts/executor-http-v3.md)；本规格只写防腐层实现语义。
>
> 上游：`architecture.md` §3.1/§9/§10；`SCN-0001`；v1/v2 归档于 `docs/history/works/`。

## 1. 职责与边界

- **单元 / 层**：组件；L0 基础设施；HTTP 防腐层。
- **负责**：五端点 `poll`/`reportResult`/`downloadPackage`/`uploadSessionLog`/`uploadArchive`，加法端点 `listRunInputs`/`downloadRunInput`（`EXE-06/07`）；Bearer 鉴权与开发期 `X-Client-Id` 自报身份；`X-Executor-Protocol: 3`；超时/重试；HTTP 错误信封归一；poll 能力头（固定前缀 `run-inputs,run-input-attachments` + 组合根注入的额外 token）。
- **不负责**：任务状态机（executor）、结果语义（result）、进程/文件（runtime/workspace/assets）、调度器内部任务列表。
- **变化轴**：调度器协议。

## 2. 实现 `SchedulerPort` 与 `RunInputPort`

| 方法 | 传输语义 | 返回 | 错误 |
|---|---|---|---|
| `poll(request)` | `POST /poll`；客户端超时 40s；带 `capacity.free`、`running[]`、`finished[]`、`archivedRuns` | `PollResponse`（含 `archiveRequests`） | `unreachable`、`timeout`、`unauthorized`、`unsupported_protocol` |
| `reportResult(result)` | `POST /tasks/{taskId}/result`；5xx/网络退避重试；404 → `accepted=false`；`409 session_log_missing` → 交给调用方补传日志 | `ResultAck` | 同上 + `payload_too_large`、`session_log_missing` |
| `uploadSessionLog(taskId, attempt, bytes)` | `POST /tasks/{taskId}/session-log?attempt=n`；`application/x-ndjson` + gzip；同键后到覆盖，`200` 返回 `stored` | `SessionLogAck` | `task_not_found`、`payload_too_large`、`unreachable`、`timeout` |
| `uploadArchive(runId, bytes)` | `POST /runs/{runId}/archive`；`application/gzip`；终态前置；后到覆盖 | `ArchiveAck` | `run_not_found`、`invalid_state`、`payload_too_large`、`unreachable`、`timeout` |
| `downloadPackage(pkg)` | `GET /skill-packages/{packageId}`；支持 `If-None-Match`；304 → `notModified` | `PackageDownload` | `package_not_found`、`unreachable` |
| `listRunInputs(runId)` | `GET /runs/{runId}/inputs`；严格解析 `items[]`（类型/大小/摘要/`downloadPath` 必须指向本 run 的该 input）；404 且非 `run_not_found` → `[]` 并记 `run_inputs.unavailable` | `ExecutorRunInput[]` | `run_not_found`、`protocol_error`、`unreachable`、`timeout` |
| `downloadRunInput(ref)` | `GET {ref.downloadPath}`（`getBytes`，120s，5xx/网络退避）；路径必须匹配 `/runs/{runId}/inputs/{inputId}` 且 `inputId` 一致 | `Uint8Array` | `protocol_error`、`input_not_found`、`unreachable`、`timeout` |

- 公共头：`Authorization: Bearer <token>`、`X-Executor-Protocol: 3`、`X-Request-Id`、`X-Client-Id`（总是带，取值见 `CMP-cli` 配置）、`X-Client-Address`（可选，仅服务端展示）。
- poll 额外带 `X-Executor-Capabilities`：固定前缀 `run-inputs,run-input-attachments` 始终声明（`C-18`/`C-22`，导出常量 `RUN_INPUTS_CAPABILITY`/`RUN_INPUT_ATTACHMENTS_CAPABILITY`），再由 `extraCapabilities` 按组合根已启动能力去重追加（工作区文件面开启且观测 HTTP 启动成功时 `workspace-files`（`C-20`）、观测 HTTP 启动成功时 `file-preview-images`（`C-21`）、`subagent-observability`）；只给 poll 带，其它请求不带；`pollExtraCapabilities`/`CMP-cli` 不重复塞附件能力。
- 没有 `runId`/`register`/`heartbeat`/`claim`/`renew`/`bindSession`；`clientId` 只作为请求头，不在本地持久化，也不读服务端回写。
- HTTP 状态与 JSON 信封不进入端口；错误码闭集：`unsupported_protocol`、`unauthorized`、`task_not_found`、`run_not_found`、`package_not_found`、`session_log_missing`、`invalid_state`、`invalid_archive`、`payload_too_large`、`unreachable`、`timeout`、`protocol_error`。
- 二进制上传必须带 `Content-Length`；`bytes`/`sha256` 一律指压缩后内容。

## 3. 不变量

1. `poll` 是唯一常驻请求；`running[]`/`finished[]`/`archivedRuns` 原样上报，不做业务判断。
1a. `parseTask` 读入 `resultSignal` 与 `confirmation`（加法，`C-13`/`C-15`）：只做形状提取（`version`/`kind`/`schema`/`required`），不做语义校验；不合法或缺省时忽略（空对象 `{}` 视为不存在）。`TaskResult.signals` 随 `reportResult` 原样透传，不序列化、不白名单。
2. `reportResult` 不做客户端去重；首份为准由调度器决定；`accepted=false` 由 CLI 丢弃。
3. 4xx 不重试（`task_not_found` 转 ack false）；仅 5xx/网络类退避。
4. `downloadPackage` 只在同源 URL 带 token；跨 host 不带。
5. `uploadSessionLog`/`uploadArchive` 不做本地重试编排；重试与「先日志后结果」由 executor/CLI 决定。
6. `P-04` 的 `404` 由调用方丢弃上传与结果，`413` 由调用方转「空日志 + 失败结果」流程。
7. 有 token 时 `Bearer` 与 `X-Client-Id` 同时带；优先关系由服务端判定，客户端不因 401 自动降级或切模式。
8. 凭据不进日志/结果/错误 message。
9. 初始资料解析是白名单：`mediaType` 只接受 7 类闭集（4 种图片 `image/png`/`image/jpeg`/`image/webp`/`image/gif` + 通用附件 `text/markdown`/`application/zip`/`application/octet-stream`），其他/空/未知/非字符串（含大小写差异、带参数如 `text/markdown; charset=utf-8`、相似前缀）一律 `GatewayError("protocol_error", "初始资料类型不受支持：<值>")`，不做前缀猜测、不降级；`sizeBytes` 为正整数、`sha256` 为 64 位小写 hex、`downloadPath` 精确等于 `/runs/{runId}/inputs/{inputId}`；任一不符即 `protocol_error`。
10. `EXE-06` 的 404 只有在不是 `run_not_found` 时才按「旧服务端无此端点」处理；run 不存在仍让任务失败。

## 4. 依赖与分层

- 依赖：`SchedulerPort`/`RunInputPort` 类型、`CMP-observability`、标准库 `fetch`、`run-input-wire`（严格解析）。
- 禁止边：不 import CLI/executor 具体实现/runtime/workspace/assets；不读 journal。

## 5. 数据所有权

| 数据 | 写入口 | 保留 |
|---|---|---|
| 无状态（v2 删除幂等缓存、租约、ackSeq） | — | — |
| 请求审计（requestId） | 日志 | 本地 |

## 6. 验证

| 类型 | 用例 | 文件 |
|---|---|---|
| 传输 | 头、错误码、超时、重试 | `tests/components/gateway/transport.test.ts` |
| 身份 | 五端点 `X-Client-Id`/地址头、Bearer 共存 | `tests/components/gateway/transport.test.ts`、`tests/scenarios/v3-serve.test.ts` |
| poll | 请求形状、stop/cancelInstances、能力头固定前缀 `run-inputs,run-input-attachments` 与 extraCapabilities 去重/顺序 | `tests/components/gateway/gateway.test.ts` |
| 初始资料 | `EXE-06/07` 7 类 `mediaType` 严格白名单（未知/空/大小写/带参数/相似前缀/非字符串拒绝）、列表/下载原样返回元数据与字节、附件（md/zip/octet-stream）列表与下载、旧服务端 404 兼容、`downloadPath` 校验 | `tests/components/gateway/gateway.test.ts`、`tests/components/gateway/wire.test.ts`、`tests/scenarios/v3-serve.test.ts` |
| result | 首份/重复/404 | 同上 |
| package | 200/304/404 | 同上 |
| 端到端 | poll 循环、并发、取消、finished | `tests/scenarios/v2-serve.test.ts` |

## 7. 单独运行

`bun test tests/components/gateway/`；用 `tests/support/stub-scheduler.ts`，不连真实服务。

## 8. 开放问题

- 真实调度器联调未做（调度器侧契约已定，实现待建）。
