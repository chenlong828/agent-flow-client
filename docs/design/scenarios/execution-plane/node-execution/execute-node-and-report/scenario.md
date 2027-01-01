---
layer: design
module: execution-plane
status: designed
updated: 2027-01-01
flow: FLOW-EXEC-001
scenario: SCN-0001
domain: 执行面
valueStream: 节点执行
title: 执行节点并回传结果
entries:
  - component: CMP-cli
    path: src/components/cli/run.ts
    symbol: runOnce
  - component: CMP-executor
    path: src/components/executor/executor.ts
    symbol: NodeExecutor
  - component: CMP-result
    path: src/components/result/result.ts
    symbol: assemble
  - component: CMP-runtime
    path: src/components/runtime/dsh-usage.ts
    symbol: DshSessionUsageReader
docs:
  - path: docs/design/architecture.md
    heading: 5. 主流程
  - path: docs/design/architecture.md
    heading: 6. 关键不变量
  - path: docs/design/architecture.md
    heading: 10. 失败与恢复
  - path: docs/requirements/REQ-0001-acp-dsh-home-config.md
    heading: 5. 影响场景
  - path: docs/requirements/REQ-0002-execution-reliability.md
    heading: 4. 可靠性需求
tests:
  - role: R1
    id: TC-EXEC-001
  - role: R2
    id: TC-EXEC-002
  - role: R3
    id: TC-EXEC-003
  - role: N1
    id: TC-EXEC-004
---

# 执行节点并回传结果

## 1. 场景与价值

调度器把可执行任务下发给 client；client 在本机准备 task-space、容器与 DSH 实例，建立 ACP session、装配技能、下发 prompt，最后回传结果，并按契约上传本次尝试的会话日志与运行归档。

结果：调度器拿到可判定的 `TaskResult` 与执行证据。

- 生产：`serve` 通过 `poll` 领取任务并执行。
- 本地：`run --request` 用同一形状的 `TaskRequest` 触发同一执行内核，只是不经调度器。

本场景不覆盖编排决策（下一节点、评审、分支、fan-out 拆分、回退）、界面与跨 client 迁移。字段级语义见 [`executor-http-v3.md`](../../../../contracts/executor-http-v3.md)。2026-12-29 起初始资料扩展为图片+通用附件：`EXE-06/07` 的 `mediaType` 7 类闭集（4 种图片 + `text/markdown`/`application/zip`/`application/octet-stream`），client wire 严格白名单拒绝未知/空值（`protocol_error`），通用附件保留服务端清洗名/扩展名并按 `sizeBytes`+`sha256` 校验后 0400 原子写入 `<task-space>/inputs/<name>`（不执行/不解压）；poll 能力头固定前缀 `run-inputs,run-input-attachments`（再追加观测能力）。2026-12-29 起补充 token 用量采集与 `usage` 加法兼容（`dashboard-stats-v1` §2）：`CMP-executor` 在 prompt 前/后经 `TokenUsagePort` 采集本次 attempt 主会话新增 token 用量，`CMP-result` 统一 `sanitizeUsage` 后随 `TaskResult.usage`（可选 `cacheReadTokens`/`cacheWriteTokens`/`totalTokens`）落 journal 与上报；无数据/解析失败降级 `null` 且不影响任务语义，旧字段/旧协议兼容。2027-01-01 起补充外部可续跑中断分类与续跑提示词（`REQ-0115` / `WS-TC-0129`）：仅 `session/prompt` 失败按可扩展规则表与受限 `turn failed` 信封/网络信封识别三个外部码（`status=failed`、`class=runtime`；未命中/未知保持 `prompt_failed` 既有终态）；`TaskRequest.resumePrompt` 经 wire/本地请求校验后只在续跑同一 session 且提示词非空时以固定模板发送（不含专家块、不重复原任务提示词），其余情况仍发送原 `task.prompt` 且 `task.prompt` 永不被改写。

## 2. 入口

- `CMP-cli`：`serve` 常驻领取；`run --request` 单次执行；组合根 `compose.ts`/`serve-compose.ts` 注入 `tokenUsage: new DshSessionUsageReader()`。
- `CMP-executor`：`NodeExecutor`，负责尝试状态、执行顺序、取消与结算，以及 `NodeExecutorOptions.tokenUsage?` 的 prompt 前 `snapshot` / prompt 后 `collect` 调用。
- `CMP-runtime` / `CMP-workspace` / `CMP-assets` / `CMP-result` / `CMP-signal`：由组合根注入的端口实现；token 采集实现见 `CMP-runtime` 的 `src/components/runtime/dsh-usage.ts#DshSessionUsageReader`（只读主会话日志/投影缓存，共享解析器 `shared/dsh-session-log.ts`、校验 `shared/usage.ts`、`shared/json-record.ts`；`observer/subagent-reader.ts` 保留 re-export 兼容入口）。

## 3. 运行序

流程定义：`FLOW-EXEC-001`。

1. **领取**：`poll` 返回 `tasks[]`，携带 `taskId`、`attempt`、工作区、task-space、技能集、`timeoutMs` 等；client 先登记在跑状态，再发起下一轮 `poll`。
2. **task-space 与初始资料**：校验 task-space 位于工作区内并创建；带 `runId` 时经 `EXE-06/07` 拉取初始资料（图片与通用附件；wire 拒绝未知/空 `mediaType` 为 `protocol_error`）、校验大小与摘要后保留名称/扩展名以 0400 原子写入 `<task-space>/inputs/`（不执行/不解压）。
3. **准备实例**：`CMP-workspace` 校验预置容器；`CMP-runtime` 确保 DSH 实例可用。
4. **建立 session**：普通尝试新建 session，cwd 固定为容器根；带 `resumeSessionId` 的续跑用 `session/resume` 复用该 session。
5. **刷技能**：`CMP-assets` 下载、校验并原子替换容器根 `.dsh/skills`；同 digest 短路，失败回滚且不 prompt。
6. **执行**：prompt 前（session 建立、技能安装完成后）调用 `tokenUsage?.snapshot({dshHome, sessionId, resumed})` 记录本次基线；下发 prompt，消费 ACP 事件；强制执行 `timeoutMs` 与可选的 idle 看门狗；prompt 结束后（成功/失败/取消/超时路径）调用 `tokenUsage?.collect({..., baseline})` 从本机 DSH 主会话日志/投影缓存提取本次 attempt 新增 token 用量（只计本次、不含子代理、异常吞掉降级 `null`，不改变任务状态/结果/关闭流程）。
7. **结算**：`CMP-result` 组装 `TaskResult`（采集到非空 usage 时覆盖 `outcome.usage`；`assemble` 统一 `sanitizeUsage` 过滤非法/未知字段，无有效字段→`null`，旧字段语义不变）；结果先写入 journal（`settled`，含 `usage` 新可选字段），再上传会话日志，随后 `reportResult`。`accepted=true` 后记 `reported`；未确认前留在 `finished[]`，重启后补报。
8. **归档**：收到 `archiveRequests` 后，后台打包 task-space 为 tar.gz 并上传，完成后通过 `archivedRuns[]` 回报。
9. **收尾**：关闭 session；按控制信号停止领取或立即取消对应实例的任务。

失败路径：

- 容器非法或路径越界：不 prompt，任务失败（工作区类）。
- 技能获取、校验或替换失败：原子回滚，不 prompt，任务失败（资产类）。
- DSH 启动或 ACP 会话失败：关闭坏 session，必要时回收进程组，任务失败（运行时类）。
- prompt 超时或取消：`session/cancel` 后关闭 session；同实例没有其它 session 时才回收进程组，结果报 `timeout` / `cancelled`。
- 结果上报失败：保留 `settled` 结果并继续在 `finished[]` 重报。
- 会话日志上传失败：日志先于结果；允许空日志；`413` 转空日志并以 `failed(session_log_too_large)` 结算；`404` 放弃本次上传。
- 崩溃或重启：清理孤儿与残留 session；补报 `settled` 结果；其他未完成任务等调度器重派；client 不自动重跑。
- 调度器不可达：退避重连；达到阈值退出 6；401 或协议不兼容退出 3。
- token 采集降级：无 DSH home/非 DSH 夹具、日志或投影缓存缺失/损坏/不支持格式/权限失败/超限、只有上下文 `used/size`、无 usage 事件、负差值、非法 sessionId、采集端口抛异常、日志落盘延迟超过短重试上限 → `usage=null`（或保留旧 ACP `outcome.usage`），任务状态/结论/消息/错误/信号/journal/推进不变；子代理日志不读取不计入；续跑无可信基线时宁缺不重计。

## 4. 不可变引用

- [执行面契约 v3](../../../../contracts/executor-http-v3.md)：任务、结果、会话日志、运行归档、task-space 与初始资料；初始资料 7 类媒体类型、`EXE-06/07` 与 `run-input-attachments` 能力见 §3/§4.6/§4.7/§6 `C-18`/`C-19`/`C-22`/§11.13（两份副本最小同步，D5 全量对账保留为后续开放项）；`TaskResult.usage` 加法可选字段与修订见 §11.12（`dashboard-stats-v1` §2.1；旧 `inputTokens`/`outputTokens`/`null` 语义不变，旧 client/旧 orchestrator 兼容）。
- 根契约 `dashboard-stats-v1` §2.2：主会话 token 采集语义（本次 attempt 新增、不含子代理、失败降级、不改任务语义）；`CMP-runtime` §2.8/§3.6、`CMP-executor` §2/§3/§4、`CMP-result` §2 与 `docs/design/test-matrix.md` §8。
- ACP：`session/new`、`session/resume`、`session/prompt`、`session/update`、`session/cancel`、`session/close`。
- DSH 基线：`0.2.2-alpha.2`；升级前复跑关键用例。
- `DSH_HOME`：client 使用独立目录，不得指向 `~/.dsh`；session 按 home 归属。
- 工作区：容器根即 session cwd 与技能根；技能可见性规则见 [架构 §8](../../../../architecture.md#8-工作区与技能可见性)。

配置与自检见 `SCN-0002`；本场景只断言执行时使用了生效配置的 home。

## 5. 用例矩阵

本节是稳定性与可靠性回归矩阵，不替代 `SCN-0001` 的 3 正 1 反最小验收。

### 正常执行

| ID | 用例 | 期望行为 |
|---|---|---|
| UC-01 | 单任务执行 | 一份 `TaskResult`，session 关闭，退出 0 |
| UC-02 | 顺序多任务 | 第二个任务只看到自己的技能，产物叠加，实例进程复用 |
| UC-03 | 同实例 fan-out 并发 | 同实例多任务并发，结果不串、技能不互相覆盖 |
| UC-04 | 技能切换 | 整组替换不叠加，按 digest 幂等 |
| UC-04a | 多技能包安装 | 每个技能独占目录；同名显式失败；包内 `scripts/`、`references/` 随技能落位 |

### 输入与环境故障

| ID | 用例 | 期望行为 |
|---|---|---|
| UC-05 | 容器非法 | `layout_invalid` 或 `path_escape`，不 prompt |
| UC-06 | 技能包异常 | 回滚且不留半套，不 prompt，任务失败 |
| UC-07 | 运行时不可用 | 明确错误类别，不误跑 |
| UC-08 | 工作区不可写或磁盘满 | 任务失败，不破坏已有产物 |

### 执行中故障

| ID | 用例 | 期望行为 |
|---|---|---|
| UC-09 | prompt 超时 | 超时后取消并关闭 session，报 `timeout` |
| UC-10 | 工具失败或权限拒绝 | 按本地策略拒绝，模型收到可读结果，不挂起 |
| UC-11 | DSH 进程崩溃 | 关闭坏 session，回收进程组，报运行时错误 |
| UC-12 | 结果过大 | 截断并标记，结果仍可解析 |

### 控制与中断

| ID | 用例 | 期望行为 |
|---|---|---|
| UC-13 | 取消执行 | `cancelInstances` 中止该实例全部在跑任务，结果报 `cancelled` |
| UC-14 | 关闭与二次信号 | 优雅收口；第二次信号强杀并记录未收口尝试 |

### 崩溃与恢复

| ID | 用例 | 期望行为 |
|---|---|---|
| UC-15 | client 崩溃重启 | 清孤儿；补报 `settled` 结果；其他任务等调度器重派；不自动重跑 |
| UC-16 | 孤儿进程 | 进程组清理完成，`kill -0` 为假 |
| UC-17 | 崩溃 session | 不复用旧 session，不阻塞新 session |
| UC-18 | 重跑 | 同一 `taskId` 第一份结果为准；新 attempt 正常执行；`finished[]` 防重发 |

### 网络与调度

| ID | 用例 | 期望行为 |
|---|---|---|
| UC-19 | 调度器不可达 | `poll` 退避重试；持续不可达退出 6 |
| UC-20 | poll 长轮询断开 | 重连后继续上报 `running`/`finished` |
| UC-21 | 超时与重复派发 | 超时任务报 `timeout`；同一 `taskId` 第一份结果为准 |
| UC-22 | 重复投递或上报 | `finished[]` 防重发；重复结果 `accepted=false` |
| UC-23 | 协议或鉴权失败 | `X-Executor-Protocol` 不匹配或 401，停止并退出 3 |

### 并发与资源

| ID | 用例 | 期望行为 |
|---|---|---|
| UC-24 | 同容器同技能集并发 | 多 session 同一 DSH 进程，事件与结果不串 |
| UC-25 | 不同技能集并发 | 调度器保证同容器同 digest；client 安装临界区串行 |
| UC-26 | 容量上限 | `capacity.free` 如实上报；不超卖 |
| UC-27 | 资源上限 | 结果截断；会话日志超限转为失败；观测数据按保留策略清理 |

### 安全与隔离

| ID | 用例 | 期望行为 |
|---|---|---|
| UC-28 | 不可信路径 | 拒绝访问并报 `path_escape` |
| UC-29 | 不可信压缩包 | 拒绝或限额，不写出工作区 |
| UC-30 | 凭据泄漏 | 日志与结果脱敏，凭据不进入边界 |
| UC-31 | 会话隔离 | `DSH_HOME` 不指向 `~/.dsh`；观测只按已记录的 session 查询 |

### token 用量采集与 usage 兼容（2026-12-29）

| ID | 用例 | 期望行为 |
|---|---|---|
| UC-32 | 真实形态日志多 step/cache 字段 | 主会话 `assistant/message.data.usage` 聚合 `inputTokens`/`outputTokens`/`cacheReadTokens`/`totalTokens`；出现 `cacheWriteTokens` 时采集；缺 `totalTokens` 按已有分量求和 |
| UC-33 | 续跑不重复累计 | 同一 session 二次 prompt / 多 attempt 只统计本次 prompt 后新增切片，不重复计入历史累计；`resume` 基线缺失且无缓存差值→`null` |
| UC-34 | 多 attempt / 子代理不计入 | 同一任务多 attempt 各自结果只带本次新增；父日志有 `subagent/catalog` 或子日志含大额 usage 时主会话只计父自身，不递归读取子会话 |
| UC-35 | 降级 `null` 不伤任务 | 无 DSH home/非 DSH 夹具、日志缺失/损坏/不支持版本/权限失败/超限、只有 `used/size`、无 usage 事件、投影缓存全零/非法/负差值、采集端口抛异常、短重试超时均返回 `null` 或保留旧协议值；任务状态/消息/错误/信号/关闭/journal/推进不变 |
| UC-36 | 失败/取消/超时带 usage | prompt 已开始且产生可读 usage 时，失败/取消/超时结果仍可携带已采集分量且保留原状态/错误/信号语义；prompt 前失败/取消不采集 |
| UC-37 | 投影缓存兜底与安全 | 日志不可用/无 usage 时使用 `session_projcache` totals（新 session）或 `after-before` 差值（续跑）；非法 sessionId（路径穿越）不读文件返回 `null`；不写 DSH home、不读凭据 |
| UC-38 | 结果/序列化兼容 | `TaskResult.usage` 五字段经 `CMP-result` 透传/过滤（非法字段丢弃、整对象无有效字段→`null`），journal 读回/`P-02` 请求体/`run` stdout 不丢字段；旧 `inputTokens`/`outputTokens`/`null` 合法；旧 orchestrator 忽略新字段不报错 |

### 外部可续跑中断与续跑提示词（2027-01-01，`REQ-0115`）

| ID | 用例 | 期望行为 |
|---|---|---|
| UC-39 | 外部网关认证失败（截图式 401） | `session/prompt` JSON-RPC error 结构化 `data` 或受限 `Internal error: turn failed: <status>: {json}` 信封命中 401/403 + `authentication_failed`/`permission_error` 等 → `status=failed`、`error.class=runtime`、`error.code=external_gateway_auth_failed`，`message` 保持原文本 |
| UC-40 | 外部上游/网络失败与默认终止 | 429/408/5xx + 上游码或 `type` → `external_upstream_unavailable`；网络 token/精确短句 → `external_network_failed`；400/404/422、未知码、非法 JSON、状态冲突、非 `turn failed` 信封、`session/new`/`session/resume` 等其他来源与全部未知文本不分类，保持 `prompt_failed` 既有 `failed` 终态（规则可扩展、默认终止） |
| UC-41 | 续跑提示词字段解析/校验/透传 | wire 与本地请求解析 `TaskRequest.resumePrompt`：缺省/空/纯空白不携带，trim 后保留；非字符串/超 16384 UTF-8 字节分别以固定 `protocol_error`/`RequestError` 拒绝；不依赖 `resumeSessionId` |
| UC-42 | 续跑最终 prompt 与 observation | `resumeSessionId` 存在且 `resumePrompt` 非空时发送固定续跑模板（task-space 定位 + `[人工续跑提示]` + 原文，无 `[专家]` 块、不重复原 `task.prompt`）；缺失/空白/普通任务原样发送 `task.prompt`；`observation.prompt` 记录实际发送文本；`serve` 1 MiB 检查覆盖最终文本 |
| UC-43 | 延端到端与日志边界 | stub scheduler + `serve` + fake ACP：wire 下发/trim、同 session `session/resume`、运行日志不含续跑提示词；外部 401 端到端上报外部码；turn failed 400 仍 `prompt_failed`；超限仍 `payload_too_large` |

## 6. 可靠性需求与门禁

`R-01`…`R-10` 的定义与 owner 见 [`REQ-0002`](../../../../../requirements/REQ-0002-execution-reliability.md) §4。

| 需求 | 覆盖用例 | 门禁 |
|---|---|---|
| R-01 不重复执行 | UC-18、UC-22 | 重复投递、重派测试 |
| R-02 结果不丢 | UC-01、UC-19、UC-21 | 结果上报重试测试 |
| R-03 中断收敛 | UC-13、UC-14 | 取消后进程残留检查 |
| R-04 崩溃可恢复 | UC-15、UC-16、UC-17 | 崩溃重启测试 |
| R-05 技能不串或不半套 | UC-04、UC-06、UC-25 | 技能替换与失败注入 |
| R-06 session 不复用 | UC-02、UC-17 | 顺序节点测试；显式续跑除外 |
| R-07 资源上限 | UC-12、UC-26、UC-27 | 上限注入与清理测试 |
| R-08 失败可分类 | UC-05–UC-11、UC-23 | 错误映射表 |
| R-09 可观测 | UC-15、UC-19 | 日志字段与 `doctor` |
| R-10 安全边界 | UC-28–UC-31 | 路径、凭据与隔离测试 |

## 7. 测试映射

UC 到测试文件的完整映射见 [`test-matrix.md`](../../../../test-matrix.md)。

| 角色 | 测试 ID | 断言 |
|---|---|---|
| R1 | `TC-EXEC-001` | 单任务成功：`TaskResult`、usage、退出 0；会话落 client home，`~/.dsh/sessions` 无新增 |
| R2 | `TC-EXEC-002` | 并发两任务：同一 DSH 进程、各自结果、`running[]` 如实上报 |
| R3 | `TC-EXEC-003` | prompt 超时：退出 1，结果 `timeout` |
| N1 | `TC-EXEC-004` | 技能包非法：不 prompt，退出 1，结果 `asset` 类 |

补充：UC-01…UC-31 的测试实现与新增能力（初始资料、会话日志、归档、信号、续跑、观测面、工作区文件面）见测试矩阵与对应契约。

**token 用量采集与 usage 兼容专项测试映射（2026-12-29，普通描述标题，未占/未新增 `TC-*` 编号；完整映射见 [`test-matrix.md`](../../../../test-matrix.md) §8）：**

| 覆盖（对应 UC） | 测试文件 | 数量/结果 |
|---|---|---|
| UC-32…UC-37 采集器/降级/续跑/子代理/投影缓存/短重试/安全 + `runtime.test.ts` 归一 | `tests/components/runtime/dsh-usage.test.ts`（夹具 `tests/components/runtime/dsh-usage-fixture.ts`）、`tests/components/runtime/runtime.test.ts` | 11 条 + 1 条；T2 实跑通过 |
| UC-35/UC-36/UC-38 执行内核集成（成功/失败/超时/取消、续跑、旧协议、无 DSH home、端口异常、未注入端口） | `tests/components/executor/execute-usage.test.ts` | 9 条；通过 |
| UC-38 `CMP-result` 透传/旧字段兼容/非法过滤/失败取消超时带 usage | `tests/components/result/usage.test.ts` | 4 条；通过 |
| UC-39/UC-40 外部中断分类规则/运行时分流/结果映射 | `tests/components/result/interrupt.test.ts`、`tests/components/result/result.test.ts`、`tests/components/runtime/runtime.test.ts`（夹具 `tests/fixtures/fake-acp.mjs` 的 `FAKE_ACP_PROMPT_ERROR`/`FAKE_ACP_NEW_SESSION_ERROR`/`FAKE_ACP_PROMPT_LOG`） | 2027-01-01 定向集 187 pass / 0 fail；`tests/components/result/interrupt.test.ts` 覆盖规则闭集与正反例 |
| UC-41/UC-42/UC-43 续跑提示词解析/组装/observation/端到端 | `tests/components/gateway/wire.test.ts`、`tests/components/cli/request.test.ts`、`tests/components/executor/execute.test.ts`、`tests/components/executor/signal-flow.test.ts`、`tests/scenarios/resume-prompt.test.ts` | 2027-01-01 上述定向集通过；`tests/scenarios/resume-prompt.test.ts` 4 pass / 0 fail |
| UC-38 journal/`P-02`/端到端 | `tests/components/store/journal.test.ts`、`tests/components/gateway/gateway.test.ts`、`tests/scenarios/s0-exec.test.ts`、`tests/fixtures/fake-acp.mjs` | 各新增 1 条；T2 定向 7 文件 59 pass / 0 fail，全量 `bun test` 358 pass / 8 既有环境失败（7 项缺 `zip`、1 项主机 PATH 有 `dsh`，与本次改动无关） |

## 8. 覆盖边界

覆盖本机执行、结果与日志交付、任务级并发的隔离，以及超时、取消和崩溃恢复；2026-12-29 增补主会话 token 用量采集/`usage` 加法兼容（UC-32…UC-38，采集失败降级且不影响任务语义）。不覆盖编排决策、评审、跨 client 迁移、界面、多实例 home 派生（OQ-009）和产物上传语义之外的工作区管理；不覆盖子代理内部 token 统计、历史回填（根契约 `dashboard-stats-v1` 已知边界）与 DSH/ACP 协议修改。
