---
layer: design
module: execution-plane
component: CMP-gateway
status: active
updated: 2027-01-01
---

# CMP-gateway 组件规格（v3）

> 状态：`active`（executor contract v3，2026-11-12）。字段权威：[`contracts/executor-http-v3.md`](../../contracts/executor-http-v3.md)；本规格只写防腐层实现语义。
>
> 上游：`architecture.md` §3.1/§9/§10；`SCN-0001`；v1/v2 归档于 `docs/history/works/`。

## 1. 职责与边界

- **单元 / 层**：组件；L0 基础设施；HTTP 防腐层。
- **负责**：五端点 `poll`/`reportResult`/`downloadPackage`/`uploadSessionLog`/`uploadArchive`，加法端点 `listRunInputs`/`downloadRunInput`（`EXE-06/07`）；Bearer 鉴权与开发期 `X-Client-Id` 自报身份；`X-Executor-Protocol: 3`；超时/重试；HTTP 错误信封归一；poll 能力头（固定前缀 `run-inputs,run-input-attachments` + 组合根注入的额外 token）；可选调度器出站代理传输（SOCKS5/HTTP，见「代理传输」节）。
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
- HTTP 状态与 JSON 信封不进入端口；错误码闭集：`unsupported_protocol`、`unauthorized`、`task_not_found`、`run_not_found`、`package_not_found`、`session_log_missing`、`invalid_state`、`invalid_archive`、`validation_error`、`payload_too_large`、`unreachable`、`timeout`、`protocol_error`、`proxy_unreachable`、`proxy_auth_failed`、`proxy_connect_failed`、`proxy_protocol_error`（后四码仅由代理传输产生，映射见「代理传输」节）。
- 二进制上传必须带 `Content-Length`；`bytes`/`sha256` 一律指压缩后内容。
- 可选代理：当 `HttpTransport` 收到非空 `proxy` 时，上表全部请求均经对应协议代理发出（覆盖 `post/get/getBytes/postBytes`）；未配置或 `proxy=null` 时保持既有 `fetchImpl ?? fetch` 直连路径。代理失败映射为上述代理错误码，且**不回退直连**。

## 3. 不变量

1. `poll` 是唯一常驻请求；`running[]`/`finished[]`/`archivedRuns` 原样上报，不做业务判断。
1a. `parseTask` 读入 `resultSignal` 与 `confirmation`（加法，`C-13`/`C-15`）：只做形状提取（`version`/`kind`/`schema`/`required`），不做语义校验；不合法或缺省时忽略（空对象 `{}` 视为不存在）。`TaskResult.signals` 随 `reportResult` 原样透传，不序列化、不白名单。
1b. `parseTask` 读入 `resumePrompt`（`REQ-0115`，2027-01-01）：复用 `CMP-executor` 的 `parseResumePromptField`；缺省/空串/纯空白不输出字段（不携带，走默认继续语义）；非字符串抛 `GatewayError("protocol_error", "调度器响应字段非法：resumePrompt")`；trim 后 UTF-8 字节超 16384 抛 `GatewayError("protocol_error", "调度器响应字段非法：resumePrompt 不能超过 16384 字节")`；仅携带归一后的非空字符串，校验不依赖 `resumeSessionId` 是否存在。`cli/request.ts#loadLocalRequest` 使用同一校验口径（非字符串/超长抛 `RequestError`：`resumePrompt 必须是字符串` / `resumePrompt 不能超过 16384 字节`）。`TaskResult.error.code` 外部可续跑三码按普通开放字符串透传，不做白名单拦截。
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

- 依赖：`SchedulerPort`/`RunInputPort` 类型、`CMP-observability`、标准库 `fetch`、`run-input-wire`（严格解析）；代理传输在 Bun 1.4.4 的 Node 兼容层 `node:net`/`node:tls`/`node:http` 上自实现（无新增依赖，不改 Bun 版本；不依赖环境变量代理）。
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
| 续跑提示词字段 | wire `resumePrompt` trim/内部换行/空白与缺省省略、无 `resumeSessionId` 仍解析、非字符串固定 `protocol_error` 文案、UTF-8 16384/16385 多字节边界；本地请求同口径与 `RequestError`；`tests/scenarios/resume-prompt.test.ts` 端到端 | `tests/components/gateway/wire.test.ts`、`tests/components/cli/request.test.ts`、`tests/scenarios/resume-prompt.test.ts` |
| package | 200/304/404 | 同上 |
| 端到端 | poll 循环、并发、取消、finished | `tests/scenarios/v2-serve.test.ts` |
| 代理配置/校验 | 默认直连/显式关闭、正反例、优先级/env 边界、`doctor`/启动错误脱敏（`TC-CLT-PROXY-1`–`12`） | `tests/components/cli/proxy-config.test.ts` |
| 代理传输 | 两类协议 × http/https、认证、TLS/SNI、错误分类/脱敏、Abort/超时、2 MiB/流、并发、请求接入与 `serve` 端到端（`TC-CLT-PROXY-13`–`30`、`32`） | `tests/components/gateway/proxy-fetch.test.ts`、`tests/components/gateway/proxy-transport.test.ts`、`tests/scenarios/serve-proxy.test.ts` |

## 7. 单独运行

`bun test tests/components/gateway/`；用 `tests/support/stub-scheduler.ts`，不连真实服务。代理专项：`bun test tests/components/gateway/proxy-fetch.test.ts tests/components/gateway/proxy-transport.test.ts tests/scenarios/serve-proxy.test.ts`，使用 `tests/support/proxy-stubs.ts` 回环桩与 `tests/fixtures/proxy/` 自签测试证书（仅测试用途）；不访问外网、不使用真实代理地址/凭据。

## 8. 开放问题

- 真实调度器联调未做（调度器侧契约已定，实现待建）。

## 代理传输（REQ-0114，2026-12-31）

`af-client` 可为与调度器的出站请求配置统一自实现的 SOCKS5/HTTP 代理传输；配置键/默认/错误见 [`CMP-cli`](../CMP-cli/spec.md)「调度器代理」节，根需求与用例见 [`REQ-0114`](../../../../../docs/requirements/REQ-0114-client-harness-proxy-support.md)、[`WS-TC-0128`](../../../../../docs/test_matrix/WS-TC-0128-client-harness-proxy-support.md)。

**模块与导出**（`src/components/gateway/proxy-fetch.ts` 为公共入口；为满足 `quality:gate` 预算拆为 7 个 `proxy-*.ts`，均无新增依赖）：

| 模块 | 职责 |
|---|---|
| `proxy-types.ts` | `SchedulerProxyConfig`/`ProxyErrorStage`/`ProxyFetchInit`/`ProxyFetchTls`/`ProxyFetch`、`ProxyTransportError`（stage/字段/消息模板）、`abortReason`、凭据编码与目标地址类型 |
| `proxy-socket.ts` | 连接代理（`proxy_unreachable`）、握手后剩余字节归还 socket、错误归类 |
| `proxy-reader.ts` | 握手阶段原始字节读取（定长/定界符、16 KiB 响应头上限、EOF/close/error、Abort） |
| `proxy-handshake.ts` | SOCKS5（RFC 1928 CONNECT + RFC 1929 认证）、HTTP `CONNECT` 隧道（Basic 认证/响应行与 2xx）、目标 TLS 包装 |
| `proxy-request.ts` | 头整理（删 `Proxy-Authorization`、目标 `Host`、`Connection: close`、自动 `Content-Length`）、明文 HTTP 绝对 URI 转发、隧道内请求、Abort/错误映射 |
| `proxy-response.ts` | `IncomingMessage` → Web `Response`（流式 body、多值响应头、无 body 状态、取消/异常传播） |
| `proxy-fetch.ts` | `createProxyFetch(proxy, tls?)` 编排：目标 URL 校验、每请求新建连接、明文/隧道分流、TLS 与 Abort 生命周期 |

- **目标与 URL**：目标仅允许 `http:`/`https:`；拒绝含 userinfo/fragment 的目标；目标主机取 `URL.hostname`（IPv6 去方括号）、端口取 `URL.port` 或默认 80/443。
- **SOCKS5**：仅 `CONNECT (0x01)`（不支持 BIND/UDP）；问候有认证 `[5,1,2]`/无认证 `[5,1,0]`；`0xFF` 或要求未提供认证方式 → `proxy_auth_failed`，版本/方法非法 → `proxy_protocol_error`；RFC 1929 认证按 UTF-8 字节长度校验，`VER!=1` → `proxy_protocol_error`、`STATUS!=0` → `proxy_auth_failed`；目标 IPv4 `ATYP=1`/IPv6 `ATYP=4`/域名 `ATYP=3`（域名不本地解析，交代理解析，>255 报协议错误）；回复按 `ATYP` 消费绑定地址+端口，`REP!=0` → `proxy_connect_failed`（`REP=<n>`）；剩余字节保留给后续 TLS/HTTP；定长读取阶段 EOF/close → `proxy_unreachable`（`连接被代理关闭`）。
- **HTTP 代理**：`username` 与 `password` 非空时发 `Proxy-Authorization: Basic base64(UTF-8(user:pass))`，否则不发；`Proxy-Authorization` 仅发给代理、绝不转发/带入目标请求。HTTP 目标向代理发绝对 URI `METHOD http://target[:port]/path?query HTTP/1.1`（非默认端口才含端口），`407` → `proxy_auth_failed`（`HTTP 407`），其它状态按响应原样返回（含 403/502 等不可区分边界），非法响应/连接失败 → `proxy_protocol_error`/`proxy_unreachable`。HTTPS 目标发 `CONNECT <authority> HTTP/1.1` + `Host`/`Proxy-Connection: Keep-Alive` + 可选 `Proxy-Authorization`，读取响应头上限 16 KiB：响应行须匹配 `^HTTP/1\.[01] (\d{3}) `，`407` → `proxy_auth_failed`，非 2xx → `proxy_connect_failed`（`HTTP <status>`），2xx 进入隧道；无字节 EOF/close → `proxy_unreachable`（`连接被代理关闭`），部分字节后 EOF → `proxy_protocol_error`（`响应不完整`）。
- **TLS（仅 `https://` 目标）**：隧道 socket 上 `tls.connect({ socket, host, servername(仅非 IP), ca?, rejectUnauthorized: true })`；默认系统 CA 校验链与主机名，域名发 SNI、IP 字面量不发 SNI 但仍校验证书 SAN；证书/主机名错误**不是** `ProxyTransportError`，原样抛出底层错误（上层 `transportError` 归为既有 `unreachable`）；生产不提供关闭校验配置，`ProxyFetchTls` 仅内部/测试工厂注入 CA。
- **请求/响应语义**：支持 `GET/POST/HEAD/PUT/PATCH/DELETE`；复制调用方头、删 `Proxy-Authorization`、设目标 `Host` 与 `Connection: close`、body 存在时设实际 `Content-Length`；不自动注入 `accept-encoding`/`user-agent`/`accept`、不自动解压、不跟随 3xx；请求体支持 `string`/`Uint8Array`/`ArrayBuffer`/`ArrayBufferView`/`null`；响应流式转发（不整体缓冲）、保留多值响应头、`204/205/304`/`HEAD` 无 body；不内置超时，完全由调用方 `AbortSignal` 控制；Abort 在连接/握手/CONNECT/TLS/响应头/响应体/流取消任一阶段清理 socket 与监听器；每个请求独立 socket/状态，无模块级可变状态，可并发。
- **错误模板**（`label = "${type} ${host}:${port}"`，`tail = detail ? "，${detail}" : ""`；`ProxyTransportError` 字段 `stage`/`proxyType`/`proxyHost`/`proxyPort`/`detail?`，`detail` 只含系统错误码/`REP=<n>`/`HTTP <status>`/固定短语，绝不含用户名/口令/`Proxy-Authorization`）：
  - `proxy_unreachable`：`代理不可达（${label}${tail}）`
  - `proxy_auth_failed`：`代理认证失败（${label}${tail}）`
  - `proxy_connect_failed`：`代理拒绝了目标连接（${label}${tail}）`
  - `proxy_protocol_error`：`代理返回了非法响应（${label}${tail}）`
- **`HttpTransport` 接入**：`TransportOptions` 新增 `proxy?: SchedulerProxyConfig | null`（`serve-compose` 传 `config.scheduler.proxy`）与 `proxyFetchFactory?: (proxy) => ProxyFetch`（测试注入 seam）。网络选择严格按优先级：① `fetchImpl !== undefined` → 使用 `fetchImpl`（整层网络替换、忽略代理、不建代理连接、调用形态保持 `{method,headers,body,signal}`）→ ② `proxy` 非空 → `proxyFetchFactory(proxy)` 或 `createProxyFetch(proxy)`（同一实例首次创建后复用，内部每请求新建连接）→ ③ 原生 `fetch` 直连。
- **`GatewayError` 与重试**：新增 `proxy_unreachable`、`proxy_auth_failed`、`proxy_connect_failed`、`proxy_protocol_error`；`RETRYABLE = ["unreachable","timeout","proxy_unreachable","proxy_connect_failed"]`；`terminal = unauthorized | unsupported_protocol | proxy_auth_failed`（`serve` poll/report 遇 terminal 走 `ExitCode.auth=3`）；代理错误 `status = null`。`transportError` 顺序：`GatewayError` 原样 → `timedOut` 或 `AbortError`/`TimeoutError` → `timeout`（`请求超时`）→ `ProxyTransportError` → 同名 code，message 为脱敏模板（不加「调度器不可达：」前缀）→ 其它（目标 TLS/直连网络错误）→ `unreachable`（`调度器不可达：...`）。`withRetry` 按上述 `retryable` 生效。
- **已知限制/边界**：仅 HTTP/1.1；不跟随重定向；每请求新连接（无连接复用/池化）；不支持 `FormData`/`Blob`/`ReadableStream` 请求体；明文 HTTP 目标经 HTTP 代理时目标请求头（含 `Authorization`）对代理可见，代理 403/502 与目标响应协议上不可区分并按响应透传；HTTP CONNECT 与 SOCKS5 不向目标转发明文代理认证头；目标 TLS 证书/主机名错误不归类为代理错误；依赖 Bun 1.4.4 Node 兼容层，升级 Bun 前须复跑代理专项。风险/开放问题见根 `REQ-0114-OQ1`–`OQ4` 与 [`risks.md`](../../../../../docs/plan/risks.md)。
