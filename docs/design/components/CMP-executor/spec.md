---
layer: design
module: execution-plane
component: CMP-executor
status: active
updated: 2027-01-01
---

# CMP-executor 组件规格（v3）

> 状态：`active`（executor contract v3，2026-11-12）。端口与值类型的唯一来源：`ports.ts`、`domain-types.ts`、`scheduler-port.ts`。
>
> 上游：`architecture.md` §4–§6；`SCN-0001`；[`contracts/executor-http-v3.md`](../../contracts/executor-http-v3.md)。

## 1. 职责与边界

- **业务价值**：保证「一个任务怎么执行」的顺序与失败语义：容器校验 → task-space → 实例 → session → 技能 → prompt → 日志上传 → 结果落盘。
- **负责**：任务状态 `received → running → settled`；同 `taskId` 单飞；实例级取消；`P-04` 日志上传时序（含 0 行空日志）；主会话 token 用量采集端口调用（`TokenUsagePort`：prompt 前 `snapshot`、prompt 后 `collect`，失败降级不影响任务）；结果组装与落盘；孤儿记录。
- **不负责**：调度器协议（gateway）、HTTP/ACP/文件细节（L0）、结果字段语义（result）、编排决策。
- 初始资料（2026-12-29）：`ExecutorRunInput.mediaType` 为 7 类闭集（`RunInputImageMediaType` 4 类图片 + `RunInputAttachmentMediaType` `text/markdown`/`application/zip`/`application/octet-stream`）；通用附件与图片走同一下载/校验/写入通道，保留服务端清洗后的名称/扩展名（多后缀、大写、unicode、无扩展名），不执行、不解压附件内容。
- 续跑提示词（`REQ-0115`，2027-01-01）：`TaskRequest.resumePrompt?: string`（加法可选，仅调度器续跑重开任务且人工填写非空提示词时下发）；`src/components/executor/resume-prompt.ts` 提供 `MAX_RESUME_PROMPT_BYTES=16384`、`parseResumePromptField(raw)`（缺省/空/纯空白为 `absent`、非字符串为 `invalid_type`、trim 后 UTF-8 >16384 为 `too_large`、否则 `present` 且返回 trim 后字符串）与 `promptForTask(task)`。
- **删除测试**：删掉后「先装技能再 prompt」「一任务一 session」「结果先落盘」会散到 CLI 与 L0。

## 2. 执行序列

1. `journal.append(received)`。
2. `workspace.ensureContainer` → `workspace.ensureTaskSpace(task, container)`（校验绝对路径且在 `workspacePath` 之下；不存在则建目录；**只建目录、不写内容**）。
2a. 带 `runId` 且注入了 `RunInputPort` 时：`seedRunInputs`——`listRunInputs` → 逐项下载（含图片与通用附件）→ 校验 `sizeBytes`+`sha256` → `workspace.inputs.write` 原子落 `<task-space>/inputs/<name>`（0400）；已存在且大小相同跳过。列表 404（旧服务端）或无 `runId` 视为无资料；下载/校验/路径错误在 `ensureInstance` 之前抛出，结果 `failed`（`input_fetch_failed`/`input_checksum_mismatch`/`input_path_invalid`，均 `asset`）；磁盘/权限错误原样抛出归 `workspace`。
3. `runtime.ensureInstance` → `recordOrphan`。
4. 若任务带 `resultSignal` 或 `confirmation`：`signal.prepare`（建目录/config/`--check`，一次 attempt 一个 server、每个契约一个工具）→ 得到 `mcpServers`；`resultSignal` 不支持时记 `signal.disabled` 继续（整个 attempt 不挂 MCP），`confirmation` 不支持时只跳过它并记 `signal.partial`，`confirmation.kind` 非 `confirmation_request` 时按 `signal_prepare_failed` 失败。
5. 建立 session：`task.resumeSessionId` 缺省时调用 `runtime.newSession(cwd=容器根, {mcpServers})` 新建 session；存在时调用 `runtime.resumeSession(resumeSessionId, cwd=容器根, {mcpServers})` 续跑同一 session（cwd 必须与持久化一致，失败报 `protocol_error`，不退化为新建）。回退重入按节点配置重置上下文时由编排侧省略 `resumeSessionId`，client 走同一新建路径、无额外逻辑。随后 `journal.mark(running, {sessionId})`；挂载失败且 `error.data.details` 命中 `mcp-client(agentflow)` 时用**相同** `mcpServers` 重建一次，仍失败报 `failed(protocol, signal_mount_failed)`。
6. `assets.install(task.skillSet, container)`：同 digest 短路；同容器安装由 assets 串行。
7. prompt 前（session 建立/技能安装完成后、即将 `runtime.prompt` 前）调用 `tokenUsage?.snapshot({dshHome, sessionId, resumed: task.resumeSessionId !== undefined})` 记录本次 attempt 基线（未注入端口时跳过；异常被吞掉返回 `null`）；随后 `runtime.prompt(task.prompt, {signal, timeoutMs, idleTimeoutMs?, onEvent})`：`onEvent` 把原始 ACP 事件写入本次 attempt 的会话日志。
8. prompt 结束**先 `signal.collect`（若启用）后关 session**；采集异常只记日志。在 `assemble` 前调用 `tokenUsage?.collect({..., baseline})` 提取本次 attempt 新增的主会话 token 用量（成功/失败/取消/超时路径均调用；异常被吞掉返回 `null`；未注入端口或 `null` 时保留 `outcome.usage` 旧语义）。
9. `scheduler.uploadSessionLog(taskId, attempt, gz)`：**先传日志、拿到 `200` 再报结果**；无事件时传 0 行 gzip ndjson；`413` 时改为上传空日志并把结果置 `failed(session_log_too_large)`；`404` 时丢弃上传与结果。
10. `result.assemble`（signals 与 message 共享预算；仅当采集到非空 `usage` 时以 `{...outcome, usage: collected}` 覆盖，再由 `CMP-result` 统一 `sanitizeUsage`）→ `journal.mark(settled, {result})` → `runtime.closeSession`。
11. 返回 `TaskResult`；上报与 `accepted` 由 CLI 负责。

- 任何 prompt 之前的失败都进 `settled`，不 prompt；这些失败同样按第 7 步先传 0 行空日志再报结果。
- 同 `taskId` 并发调用返回同一 Promise；不同 `taskId`（同实例）可并发。
- 取消：`cancelInstance` abort 该实例所有在跑任务并 `runtime.cancel`；`cancelAll` 用于停机。
- `shutdownInstances` 关闭所有实例进程并清孤儿记录。

## 3. 端口

| 端口 | 方法 | 说明 |
|---|---|---|
| `RuntimePort` | `ensureInstance` / `newSession` / `prompt` / `cancel` / `closeSession` / `shutdownInstance` / `activeSessions` | 一实例一进程；同实例多 session |
| `TokenUsagePort`（2026-12-29 加法） | `snapshot` / `collect` | 主会话 token 用量采集（`CMP-runtime#DshSessionUsageReader` 实现，`dashboard-stats-v1` §2.2）；`NodeExecutorOptions.tokenUsage?` 可选注入，组合根 `compose.ts`（`run`）与 `serve-compose.ts`（`serve`）均注入；未注入/异常/无数据返回 `null` 且不改变任务语义；不新增端点/能力 token |
| `WorkspacePort` | `ensureContainer` / `validate` / `resolve` / `ensureTaskSpace` / `packTaskSpace` / `inputs` | 容器预置、路径约束、task-space 与初始资料写入 |
| `RunInputPort` | `listRunInputs` / `downloadRunInput` | 初始资料拉取（`EXE-06/07`）；未注入时不拉取 |
| `AssetPort` | `install` / `verify` / `currentDigest` | 替换不叠加、digest 幂等 |
| `JournalPort` | `append` / `mark` / `settled` / `recordOrphan` / `listOrphans` / `clearOrphan` | 结果先落盘；孤儿记录 |
| `SchedulerPort` | `poll` / `reportResult` / `downloadPackage` | 由 gateway 实现；executor 不直接依赖 |
| `SignalPort` | `prepare`（契约集合）/ `collect` / `cleanup` | 信号目录/preflight/采集；契约不支持时返回 unsupported，不判失败 |

值类型：`TaskRequest`、`TaskResult`、`TaskRecord`、`PollRequest`、`PollResponse`、`ResultAck`、`SessionOutcome`、`ContainerPaths`、`InstalledSkills`、`OrphanRecord`、`ExecutorRunInput`（`mediaType` 为 `RunInputMediaType` 7 类闭集）。字段以契约 v3 §5 为准，组件不扩展。

## 4. 不变量

1. 一次任务执行只使用一个 session，不复用其它任务的 session；跨尝试续跑仅由 `resumeSessionId` 显式指定（走 `session/resume`），缺省一律新建 session（含回退重入重置上下文时编排侧省略该字段的任务）。
2. 未成功安装技能不得 prompt。
3. 结果先落 journal（`settled`）再交给 CLI 上报。
3a. 信号只在 `status=succeeded` 且采集到合法记录时进入 `TaskResult.signals`；采集异常不改变任务状态。`signals[]` 可同时含 `review_verdict` 与 `confirmation_request`，顺序按 `seq`。
3b. 续跑（`resumeSessionId`）不预期再交确认点（`signal.not_expected`）；review 续跑仍预期交付 verdict，缺了记 `signal.missing`。缺省 `resumeSessionId` 的新建路径（含回退重入重置上下文）按普通新任务采集信号，不标记为续跑。
3c. 初始资料写入在 `ensureInstance` 之前完成；失败不拉起 DSH、不建 session。已存在且大小相同的文件不重复下载（同一 run 的重派/续跑幂等）；通用附件与图片同样校验字节长度与 sha256，名称安全由 `CMP-workspace` 二次校验，不执行/不解压。
4. 同 `taskId` 至多一个在跑实例；重复调用返回同一结果 Promise。
5. 取消/超时不等待 prompt 自然结算；结果 `cancelled`/`timeout`。
6. 不自动重跑；重派是新 `attempt`。
7. token 用量采集只读本机 DSH 数据、不阻塞/不改变任务状态/消息/错误/信号/session 关闭/journal/调度推进；采集端口或其内部异常一律被吞掉并降级（无有效新用量时保留 `outcome.usage` 旧协议值或 `null`）；只计主会话本次 attempt 新增，不含子代理；续跑不重复累计；`usage` 字段非法值在结果组装时过滤（整对象无有效字段→`null`）。

## 5. 数据所有权

| 数据 | 写入口 | 一致性 |
|---|---|---|
| 在跑任务、结果缓存 | executor | 运行期；可从 journal 重建 |
| 任务状态/结果 | store（经 JournalPort） | 追加写；`settled` 先落盘（`result.usage` 新可选字段原样持久化） |
| token 采集基线/当次结果 | executor（经 `TokenUsagePort` 读取；内存传递） | 不落库、不缓存到 client 状态；由 `CMP-runtime` 只读本机 DSH 数据，结果写入 `TaskResult.usage` |

## 6. 验证

| 类型 | 用例 | 文件 |
|---|---|---|
| 正常 | 状态序列、技能、session 关闭 | `tests/components/executor/execute.test.ts` |
| 并发 | 同 taskId 单飞；同实例多任务 | 同上、`tests/scenarios/v2-serve.test.ts` |
| 会话 | 缺省新建 session；`resumeSessionId` 存在走 `session/resume` 且失败不降级；续跑信号归因 | `tests/components/executor/signal-flow.test.ts`、`execute.test.ts`、`tests/components/runtime/runtime.test.ts` |
| 失败 | 技能失败不 prompt；超时；取消 | 同上 |
| 初始资料 | 无 runId/空列表不建 inputs；图片与 md/zip/octet-stream 落盘并保留多后缀/大写/unicode/无扩展名；大小/摘要不符 `input_checksum_mismatch` 不写文件；下载/列表失败 `input_fetch_failed`；异常名 `input_path_invalid` | `tests/components/executor/execute.test.ts`、`tests/components/workspace/task-space.test.ts`、`tests/scenarios/v3-serve.test.ts` |
| 结果 | 截断、分类、外部可续跑码与未命中默认终止 | `tests/components/result/result.test.ts`、`tests/components/result/interrupt.test.ts` |
| 续跑提示词 | `parseResumePromptField`/`promptForTask` 模板与默认回退、executor 实际 prompt 与 observation 记录、空白提示词仍发原 `task.prompt`、1 MiB 检查、`tests/scenarios/resume-prompt.test.ts` 端到端（wire 下发、同 session `session/resume`、外部 401 结果上报） | `tests/components/executor/execute.test.ts`、`tests/components/executor/signal-flow.test.ts`、`tests/scenarios/resume-prompt.test.ts` |
| token 用量 | 成功/失败/超时/取消结果携带已采集 usage 且不改语义；续跑新 attempt 只上报本次新增；旧协议 `input/output` 与 `null` 兼容；无 DSH home/非 DSH 夹具/端口异常降级 `null`；未注入端口保持原行为 | `tests/components/executor/execute-usage.test.ts`（9 条）、`tests/scenarios/s0-exec.test.ts`（真实形态日志端到端） |

## 7. 单独运行

`bun test tests/components/executor/`（含 `execute-usage.test.ts`）；桩实现 4 个端口，不启动 DSH。token 采集端口由组合根注入 `CMP-runtime#DshSessionUsageReader`（`bun test tests/components/runtime/dsh-usage.test.ts`）。

## 8. 开放问题

- 多实例 home 派生（OQ-009）：当前一实例一进程，但 home 复用配置值。
- fan-out 同容器写冲突由流程层避免，client 不做仓库锁。
