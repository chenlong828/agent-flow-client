---
layer: design
module: execution-plane
component: CMP-result
status: active
updated: 2027-01-01
---

# CMP-result 组件规格（v2）

> 状态：`active`。纯策略组件，无 I/O、无端口、无持久化。

## 1. 职责

- 从 `SessionOutcome` 组装 `TaskResult`；
- `usage` 共享校验归一（`shared/usage.ts#sanitizeUsage`：只保留有限非负整数的 5 个已知 token 字段，过滤非法/未知字段；无有效字段→`null`；旧 `inputTokens`/`outputTokens`/`null` 语义不变；非法/缺失不抛错）；
- 组件错误码 → `ErrorClass`（v2 无 `retryable`）；v3 增 `session_log_too_large` → `runtime`；
- UTF-8 安全截断（上限 256 KiB）；
- 停止原因归一。

## 2. 组装规则

- 无 error 且 stopReason 正常 → `succeeded`。
- `class=cancelled` → `cancelled`；`class=timeout` → `timeout`；其他 error → `failed`。
- `message` 有输出就填，空串只表示确实没有输出。
- `signals` 只在 `succeeded` 且采集到合法记录时写入；超过 8 条取最后 8 条，整段超 16 KiB 时丢弃（不截断 `reason`）。
- `error` 为 `{class, code, message}`；无 `retryable`/`reason`。
- `taskId`/`attempt` 来自上下文，不从模型输出推断。
- `usage`：`assemble` 统一走 `sanitizeUsage(outcome.usage)`（`dashboard-stats-v1` §2.1：`inputTokens`/`outputTokens` 原语义 + 可选 `cacheReadTokens`/`cacheWriteTokens`/`totalTokens`）；缺失/无有效字段为 `null`，非法/未知字段被过滤不报错；成功/失败/取消/超时结果均可携带已采集的有效 usage；`TaskResult` 其他字段与信号/截断规则不变。

## 3. 截断

- 单位 UTF-8 字节；标记 `\n…[truncated]`（15 字节）。
- 有 `signals` 时 `message` 预算 = `maxResultBytes - signals 字节 - 1 KiB`；无 `signals` 时与旧行为一致。
- 总字节数（含标记）≤ `maxBytes`；不切断码点；`maxBytes < 15` 返回空串 + `truncated=true`。

## 4. 错误映射

闭集：`workspace` / `asset` / `runtime` / `protocol` / `cancelled` / `timeout` / `scheduler` / `internal`。约定 code：`prompt_timeout`（总超时）、`idle_timeout`（无进度）。

| 新 code | class | 触发 |
|---|---|---|
| `input_fetch_failed` | `asset` | 初始资料列表/下载失败（网络、5xx、超时重试后） |
| `input_checksum_mismatch` | `asset` | 初始资料长度或 SHA-256 不符 |
| `input_path_invalid` | `asset` | 初始资料名/路径穿越、符号链接或目录越界 |

## 5. 验证

`tests/components/result/result.test.ts`；token 用量扩展与兼容见 `tests/components/result/usage.test.ts`（4 条：五字段透传、旧字段/`null` 兼容、非法过滤与无有效字段 `null`、失败/取消/超时携带 usage 不改状态/错误语义）。外部可续跑分类正反例与规则表见 `tests/components/result/interrupt.test.ts`（`REQ-0115`，2027-01-01）。

## 6. 外部可续跑中断分类（`REQ-0115`，2027-01-01）

> 需求与跨项目验证用例见根 [`REQ-0115`](../../../../../docs/requirements/REQ-0115-external-interruption-resume-and-human-pause-terminate.md)、[`WS-TC-0129`](../../../../../docs/test_matrix/WS-TC-0129-external-interruption-resume-and-human-pause-terminate.md)；实现位于 `src/components/result/interrupt.ts`，由 `CMP-runtime` 在 `session/prompt` 失败路径调用。

- **边界**：不新增 `ResultStatus` / `ErrorClass` / `TaskError` 字段闭集、不新增结果状态或错误类别；外部可续跑以 `status="failed"` + `error.class="runtime"` + 三个专用 `error.code` 表达（`error.message` 保持原错误文本，不裁剪、不写凭据）。旧 scheduler 可正常接受并以 `failed` 终态结算，新 scheduler/run 才按码识别可续跑；未知/未命中码保持既有 `prompt_failed`（默认终止）。
- **错误码闭集**：`EXTERNAL_INTERRUPT_CODES` = `external_gateway_auth_failed`（外部模型网关/权限认证失败）、`external_upstream_unavailable`（外部模型网关/上游不可用、限流或超时）、`external_network_failed`（到外部模型服务的网络层失败）；`MAPPING` 将三码映射到 `runtime`，`statusOf` 因 class 非 `cancelled`/`timeout` 自然输出 `failed`。
- **可扩展规则表 `EXTERNAL_INTERRUPT_RULES`（按优先级命中第一条，默认 `null` 终止）**：
  1. `external_gateway_auth_failed`：`httpStatus`/`status` ∈ {401, 403}，或 `code` ∈ {`authentication_failed`,`invalid_api_key`,`unauthorized`,`permission_denied`}，或 `type` ∈ {`authentication_error`,`permission_error`}；
  2. `external_upstream_unavailable`：`httpStatus`/`status` ∈ {408, 429} 或 500–599，或 `code` ∈ {`rate_limit_exceeded`,`overloaded`,`service_unavailable`,`api_error`,`upstream_error`,`server_error`,`internal_server_error`}，或 `type` ∈ {`rate_limit_error`,`api_error`,`overloaded_error`,`server_error`}；
  3. `external_network_failed`：网络错误独立 token（`ECONNREFUSED`/`ECONNRESET`/`ETIMEDOUT`/`ENOTFOUND`/`EAI_AGAIN`/`EPIPE`/`EHOSTUNREACH`/`ENETUNREACH`/`UND_ERR_CONNECT_TIMEOUT`/`UND_ERR_SOCKET`/`UND_ERR_HEADERS_TIMEOUT`/`UND_ERR_BODY_TIMEOUT`）或精确短句（trim 后忽略大小写整段等于 `fetch failed`/`socket hang up`/`network error`）；
  4. 其他（含 400/404/422、未知 code/type、字段缺失或类型不符、JSON 解析失败、信封状态码冲突）不分类，保留 `prompt_failed` 既有 `failed` 终态。
- **识别输入与限制**（解析规则与边界见 `CMP-runtime` §2.5）：结构化 `error.data` 可核验字段优先；无结构化字段时才走受限 `turn failed` HTTP JSON 信封与网络信封；仅 `session/prompt` 失败进入分类，不基于模型输出/普通文案做泛化匹配，也不改变 `session/new`、`session/resume`、进程退出、取消、超时等既有路径。
- **扩展入口**：未来新增可续跑 case = 在 `EXTERNAL_INTERRUPT_RULES` 增加一条结构化条件并在 `EXTERNAL_INTERRUPT_CODES` 加码，同时扩展 `af-orchestrator` 外部码清单、`af-ui` 标签与测试/文档（见根 `REQ-0115-OQ1`）；未命中与未知永远默认终止，不实现通用模糊匹配。
