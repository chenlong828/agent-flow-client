---
layer: design
module: global
status: current
generated: true
updated: 2026-12-29
---

# 业务场景索引

> 生成物，不手改。修改场景后运行 `bun run docs:index`；校验运行 `bun run docs:check`。

共 3 个场景。

## 执行面

### 节点执行

| 场景 | 状态 | 流程设计 | 代码入口 | 文档 | 测试 | 外部引用 |
|---|---|---|---|---|---|---|
| [SCN-0001 执行节点并回传结果](execution-plane/node-execution/execute-node-and-report/scenario.md) | designed | [scenario.md#3 运行序](execution-plane/node-execution/execute-node-and-report/scenario.md#3-运行序) | `CMP-cli src/components/cli/run.ts#runOnce`<br>`CMP-executor src/components/executor/executor.ts#NodeExecutor`<br>`CMP-result src/components/result/result.ts#assemble`<br>`CMP-runtime src/components/runtime/dsh-usage.ts#DshSessionUsageReader` | [docs/design/architecture.md#5. 主流程](../architecture.md#5-主流程)<br>[docs/design/architecture.md#6. 关键不变量](../architecture.md#6-关键不变量)<br>[docs/design/architecture.md#10. 失败与恢复](../architecture.md#10-失败与恢复)<br>[docs/requirements/REQ-0001-acp-dsh-home-config.md#5. 影响场景](../../requirements/REQ-0001-acp-dsh-home-config.md#5-影响场景)<br>[docs/requirements/REQ-0002-execution-reliability.md#4. 可靠性需求](../../requirements/REQ-0002-execution-reliability.md#4-可靠性需求) | `R1 TC-EXEC-001` 单节点成功：结果 JSON、技能落地、journal 收口<br>`R2 TC-EXEC-002` 并发两任务：同一 DSH 进程、各自结果、running 如实上报<br>`R3 TC-EXEC-003` prompt 超时：退出 1、结果 timeout<br>`N1 TC-EXEC-004` 技能包非法：不 prompt、退出 1、结果 asset 类 |  |

### 运行准备

| 场景 | 状态 | 流程设计 | 代码入口 | 文档 | 测试 | 外部引用 |
|---|---|---|---|---|---|---|
| [SCN-0002 配置 client 并完成自检](execution-plane/run-preparation/configure-and-self-check/scenario.md) | designed | [scenario.md#3 运行序](execution-plane/run-preparation/configure-and-self-check/scenario.md#3-运行序) | `CMP-cli src/components/cli/main.ts#main`<br>`CMP-cli src/components/cli/config.ts#loadConfig`<br>`CMP-observability src/components/observability/doctor.ts#collect` | [docs/design/architecture.md#3. 对外接口面](../architecture.md#3-对外接口面)<br>[docs/design/architecture.md#4. 组件与分层](../architecture.md#4-组件与分层)<br>[docs/design/architecture.md#10. 失败与恢复](../architecture.md#10-失败与恢复)<br>[docs/requirements/REQ-0001-acp-dsh-home-config.md#5. 影响场景](../../requirements/REQ-0001-acp-dsh-home-config.md#5-影响场景) | `R1 TC-CONFIG-001` 无 .config、无 env 时用 <runDir>/AF_DSH_HOME 与默认 state<br>`R2 TC-CONFIG-002` 绝对路径与相对路径都解析为绝对配置<br>`R3 TC-CONFIG-003` 非空 DSH_HOME 胜出；空值按未设置<br>`N1 TC-CONFIG-004` 非法 TOML、空值、类型与越界值一律 config_invalid/2 |  |

### 观测面

| 场景 | 状态 | 流程设计 | 代码入口 | 文档 | 测试 | 外部引用 |
|---|---|---|---|---|---|---|
| [SCN-0003 读取 Subagent 观测数据](execution-plane/observability/read-subagent-observations/scenario.md) | designed | [scenario.md#3 运行序](execution-plane/observability/read-subagent-observations/scenario.md#3-运行序) | `CMP-observer src/components/observer/routes.ts#sessionSubagents`<br>`CMP-observer src/components/observer/subagent-query.ts#listSubagents`<br>`CMP-observer src/components/observer/subagent-query.ts#getSubagent`<br>`CMP-observer src/components/observer/subagent-project.ts#discoverSubagents`<br>`CMP-cli src/components/cli/observer-setup.ts#setupObserver`<br>`CMP-cli src/components/cli/poll-capabilities.ts#pollExtraCapabilities`<br>`CMP-runtime src/components/runtime/runtime.ts#AcpRuntime`<br>`CMP-runtime src/components/runtime/runtime-state.ts#RuntimeState` | [docs/design/components/CMP-observer/spec.md#3.4 Subagent 观测（O-13/O-14）](../components/CMP-observer/spec.md#34-subagent-观测o-13o-14)<br>[docs/design/components/CMP-cli/spec.md#Subagent 观测（2026-12-27）](../components/CMP-cli/spec.md#subagent-观测2026-12-27)<br>[docs/design/components/CMP-runtime/spec.md#3.5 只读活跃查询（非 RuntimePort）](../components/CMP-runtime/spec.md#35-只读活跃查询非-runtimeport)<br>[docs/design/components/CMP-observer/spec.md#5. 验证](../components/CMP-observer/spec.md#5-验证)<br>[docs/design/test-matrix.md#7. 子代理观测专项（subagent-observability-v1 O-13/O-14，2026-12-27）](../test-matrix.md#7-子代理观测专项subagent-observability-v1-o-13o-142026-12-27) | `R1 TC-SUB-001` 列表发现与状态：活跃/已结束/多轮/嵌套/ref/时间窗/effectiveCreatedAt<br>`R2 TC-SUB-002` 详情事件：投影白名单/顺序seq/工具配对/截断/output/usage/error/分页<br>`R3 TC-SUB-003` 能力与降级：能力声明、dshHome 缺失、无 catalog、缺 descriptor/external/one-shot/unknown、非活跃根<br>`N1 TC-SUB-004` 异常与安全：根/子错误码、torn tail、header 校验、环/深/数截断、参数校验、405/401、内部键剥离 |  |
