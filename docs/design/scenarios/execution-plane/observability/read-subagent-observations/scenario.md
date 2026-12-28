---
layer: design
module: execution-plane
status: designed
updated: 2026-12-27
flow: FLOW-OBS-001
scenario: SCN-0003
domain: 执行面
valueStream: 观测面
title: 读取 Subagent 观测数据
entries:
  - component: CMP-observer
    path: src/components/observer/routes.ts
    symbol: sessionSubagents
  - component: CMP-observer
    path: src/components/observer/subagent-query.ts
    symbol: listSubagents
  - component: CMP-observer
    path: src/components/observer/subagent-query.ts
    symbol: getSubagent
  - component: CMP-observer
    path: src/components/observer/subagent-project.ts
    symbol: discoverSubagents
  - component: CMP-cli
    path: src/components/cli/observer-setup.ts
    symbol: setupObserver
  - component: CMP-cli
    path: src/components/cli/poll-capabilities.ts
    symbol: pollExtraCapabilities
  - component: CMP-runtime
    path: src/components/runtime/runtime.ts
    symbol: AcpRuntime
  - component: CMP-runtime
    path: src/components/runtime/runtime-state.ts
    symbol: RuntimeState
docs:
  - path: docs/design/components/CMP-observer/spec.md
    heading: 3.4 Subagent 观测（O-13/O-14）
  - path: docs/design/components/CMP-cli/spec.md
    heading: Subagent 观测（2026-12-27）
  - path: docs/design/components/CMP-runtime/spec.md
    heading: 3.5 只读活跃查询（非 RuntimePort）
  - path: docs/design/components/CMP-observer/spec.md
    heading: 5. 验证
  - path: docs/design/test-matrix.md
    heading: 7. 子代理观测专项（subagent-observability-v1 O-13/O-14，2026-12-27）
tests:
  - role: R1
    id: TC-SUB-001
  - role: R2
    id: TC-SUB-002
  - role: R3
    id: TC-SUB-003
  - role: N1
    id: TC-SUB-004
---

# 读取 Subagent 观测数据

## 1. 场景与价值

调度器或 UI 需要查看某个执行节点根 session 下的子代理执行情况（活跃与已结束、嵌套后代、详情事件）。client 只读观测面从 DSH home 的 v4 会话日志发现并投影子代理数据，通过新增只读端点 `O-13`/`O-14` 提供列表与详情，不修改 DSH/ACP、不写 DSH home、不改既有 `O-01`–`O-12` 语义。

结果：调用方得到不泄露内部标识的子代理摘要、状态、输出、错误、用量与归一事件分页；旧数据/损坏/缺失/半写等异常以结构化降级或错误码返回，不影响其他观测端点与执行。

## 2. 入口

- `CMP-cli`：`setupObserver` 注入 `dshHome` 与 `sessionActive`（延迟引用 `AcpRuntime.hasActiveSession`）；`pollExtraCapabilities` 在观测 HTTP 启动成功时声明 `subagent-observability`。
- `CMP-observer`：`O-13 GET /api/v1/observability/sessions/{sessionId}/subagents` 与 `O-14 GET /api/v1/observability/sessions/{sessionId}/subagents/{subagentRef}`（`subagent-query.ts` 编排，`subagent-project.ts` 发现/投影，`subagent-reader.ts` 只读日志）。
- `CMP-runtime`：`RuntimeState.hasActiveSession` / `AcpRuntime.hasActiveSession` 提供根 session 进程内活跃事实。

## 3. 运行序

流程定义：`FLOW-OBS-001`。

1. **鉴权与方法**：HTTP 服务按观测面 Bearer/loopback 规则鉴权；非 `GET` 统一 `405 method_not_allowed`。
2. **参数校验**：校验 `sessionId`（`1..128` 位 `[A-Za-z0-9._-]` 且非 `.`/`..`）、`subagentRef`（`^sa_[A-Za-z0-9_-]{22}$`）、`createdAfter`/`createdBefore`（ISO-8601，`createdAfter < createdBefore`）、`limit`（1..200，默认 100）与 `cursor`；非法返回 `400 validation_error` 并带 `details.field`。
3. **根 session 归属**：`dshHome` 未注入返回 `503 service_unavailable`；`attempts.findBySession` 未命中返回 `404 session_not_found`；随后只读读取根日志：缺失 `410 observation_gone`，损坏/格式不支持/超限 `422 subagent_unreadable`（`scope="root"`）。
4. **读取根日志**：在 `<dshHome>/sessions/*/<sessionId>/` 定位 `session.v4.jsonl.zstd`（兼容 `session.v4.jsonl`）；逐帧扫描 zstd，只解完整帧、忽略 torn tail；校验 header `type="session"/version=4`、压缩 ≤16 MiB、解压 ≤32 MiB；缓存按 dshHome+sessionId+size+mtime 失效。
5. **递归发现与归属**：按父 `subagent/catalog` 事件顺序递归读取子日志（header `id`/`origin`/`parentSession` 校验，不信任视为 `missing` 不递归）；`visited` 防环/重复、`MAX_DEPTH=8`、`MAX_DESCENDANTS=500` 截断置 `truncated=true`；按 `effectiveCreatedAt` 归入 `[createdAfter, createdBefore)` 窗口；生成不透明 `subagentRef` 与摘要字段。
6. **状态判定**：`assessSubagentState` 取最新 `turn/end` 或 open turn + 最新 settled 通知；`rootActive` 需 `attempt.status==="running"` 且 `sessionActive(rootSessionId)===true`，open turn 起于当前 attempt 起点之后才判 `active`；不可读条目一律不判 `active`。
7. **列表响应（O-13）**：按递归发现顺序返回 `{items, nextCursor?, truncated}`，`O-13` 游标稳定分页。
8. **详情响应（O-14）**：在窗口过滤后的后代中匹配 `subagentRef`（不存在 `404 subagent_not_found`）；子缺失/外部模式 `410 subagent_gone`（`reason` 区分），子损坏/不支持/超限 `422 subagent_unreadable`（`scope="subagent"`）；可读时投影白名单事件（`seq` 从 1 连续）、截断正文/工具输出 ≤16 KiB、工具输入/错误消息 ≤4 KiB、剥离 `tool.input` 内部键、聚合 `usage`、取最后非空输出与最新终态错误，并按 `cursor`/`limit` 分页。

失败路径：

- 根日志缺失/损坏/不支持/超限：`O-13`/`O-14` 均在读取前返回 `410 observation_gone` 或 `422 subagent_unreadable`（`scope="root"`），不泄露路径。
- 单个子缺失/损坏/不支持/外部/超深/超数：只降级该条或其分支（列表保留条目与可用性标记；详情返回对应 `410`/`422`），不拖垮父列表与其他子代理。
- 半写/torn tail：忽略未完整帧并按已完整前缀投影，不视为损坏。
- 超预算：单请求墙钟预算 4000 ms，超时返回 `503 service_unavailable`；错误消息不含路径/堆栈。
- 未知查询参数忽略；`dshHome` 路径、`projectDir`、`childId`/`sessionId`/`attemptId` 不进入响应或错误消息。

## 4. 不可变引用

- 根契约 [`subagent-observability-v1`](../../../../../../../docs/design/contracts/subagent-observability-v1.md) §2–§4、§7.3。
- 既有观测契约 [`client-observability-v1`](../../../../contracts/client-observability-v1.md)：`O-01`–`O-12` 路径/参数/DTO/错误/语义不变。
- DSH 会话日志事实来源：T2 实证（DSH v4 header + 多帧 zstd JSONL、`subagent/catalog`、`subagent/descriptor`、`agent/inbox/spliced` settled 通知、`turn/*`、`assistant/message`、`tool/*`）。
- 预算/限制：16 MiB 压缩、32 MiB 解压、5000 投影事件、depth 8、500 后代、4000 ms、LRU ≤128、`limit` 1..200（默认 100）。

## 5. 失败路径与降级

见 §3 失败路径；状态语义与错误码映射以根契约 §3/§4.7 为准，本文不复制。

## 6. 测试映射

| 角色 | 测试 ID | 断言 |
|---|---|---|
| R1 | `TC-SUB-001` | 列表发现与状态：活跃/已结束/多轮/嵌套/`subagentRef`/时间窗/`effectiveCreatedAt` 回退 |
| R2 | `TC-SUB-002` | 详情与事件：白名单投影/`seq`/工具配对/16KiB 与 4KiB 截断/`output`/`usage`/`error`/分页 |
| R3 | `TC-SUB-003` | 能力与降级：能力 token、`dshHome` 缺失 503、无 catalog、缺 descriptor/`external`/`one-shot`/`unknown`、非活跃根 |
| N1 | `TC-SUB-004` | 异常与安全：根/子 410/422、torn tail、header 校验、环/深/数量截断、参数校验、405/401、内部键剥离 |

补充测试：`TC-SUB-005`（资源上限/超时/LRU）、`TC-SUB-006`（缓存命中与 size/mtime 失效、跨 home 隔离）、`TC-SUB-007`（状态纯函数边界）、`TC-SUB-008`（事件增量追加与续跑）。测试文件：`tests/components/observer/subagents.test.ts`、`tests/components/observer/subagents-limits.test.ts`、`tests/components/cli/observer-setup.test.ts`、`tests/components/runtime/runtime.test.ts`、`tests/scenarios/v3-serve.test.ts`；完整映射见 [`test-matrix.md`](../../../../test-matrix.md) §7。

## 7. 覆盖边界

覆盖 `af-client` 观测面的只读发现、状态判定、详情/事件投影、异常/资源/缓存/参数校验与能力声明。不覆盖：编排代理 API（`API-88`/`API-89`，见 `af-orchestrator` `SCN-0317`）、UI 展示（`af-ui` `SCN-0036`）、DSH/ACP 改造、子代理控制、归档/清理策略变更与跨清理保留。场景状态为 `designed`（沿用项目现有场景口径：单测已存在并通过，未标记 `verified`）。
