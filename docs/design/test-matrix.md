---
layer: design
module: global
status: current
updated: 2027-01-01
---

# 场景 UC → 测试矩阵（executor contract v3）

> 用途：把 `SCN-0001` / `SCN-0002` 的用例映射到测试文件，作为验收与覆盖证明的单一入口（`OQ-024` / `AH-08`）。
> 状态：`planned` 表示尚未创建；`existing` 表示已有测试。测试 ID 唯一，测试标题以 ID 开头。

## 1. 执行任务（`SCN-0001`）

| UC | 场景 | 阶段 | 主责组件 | 测试文件 | 测试 ID | 状态 |
|---|---|---|---|---|---|---|
| UC-01 | 单任务执行 | S0/S1 | executor/result | `tests/scenarios/s0-exec.test.ts` | `TC-EXEC-001` | existing |
| UC-02 | 顺序/并发两任务 | S2 | executor/cli | `tests/scenarios/v2-serve.test.ts` | `TC-EXEC-002` | existing |
| UC-03 | 同实例 fan-out 并发 | S2 | executor/cli | `tests/scenarios/v2-serve.test.ts` | TBD | existing |
| UC-04 | 技能切换 | S2 | assets/executor | `tests/components/assets/assets.test.ts` | TBD | existing |
| UC-04a | 多技能包布局（OQ-33） | S1 | assets | `tests/components/assets/package.test.ts`、`tests/components/assets/assets.test.ts` | `TC-ASSET-001` | existing |
| UC-05 | 容器非法 | S0 | workspace | `tests/components/workspace/workspace.test.ts` | TBD | existing |
| UC-06 | 技能包异常 | S0 | assets | `tests/scenarios/s0-exec.test.ts` | `TC-EXEC-004` | existing |
| UC-07 | 运行时不可用 | S0 | runtime | `tests/components/runtime/runtime.test.ts` | TBD | existing |
| UC-08 | 工作区不可写 | S0 | workspace | `tests/components/workspace/workspace.test.ts` | TBD | existing |
| UC-09 | prompt 超时 | S0 | runtime | `tests/components/runtime/runtime.test.ts` | TBD | existing |
| UC-10 | 工具权限 | S0 | runtime | `tests/components/runtime/runtime.test.ts` | TBD | existing |
| UC-11 | DSH 进程崩溃 | S0 | runtime | `tests/components/runtime/runtime.test.ts` | TBD | existing |
| UC-12 | 结果过大 | S1 | result/executor | `tests/components/result/result.test.ts`、`tests/components/executor/execute.test.ts` | TBD | existing |
| UC-13 | 取消执行 | S0/S2 | runtime/executor | `tests/scenarios/v2-serve.test.ts` | `TC-EXEC-003` | existing |
| UC-14 | 信号收口 | S0 | cli | `tests/components/cli/signals.test.ts` | TBD | existing |
| UC-15 | 崩溃重启补报 | S0/S2 | cli/store | `tests/components/store/journal.test.ts`、`tests/scenarios/v2-serve.test.ts` | TBD | existing |
| UC-16 | 孤儿进程 | S0 | runtime | `tests/components/runtime/runtime.test.ts` | TBD | existing |
| UC-17 | session 不复用 | S0 | runtime/executor | `tests/components/executor/execute.test.ts` | TBD | existing |
| UC-18 | 重跑/首份结果 | S1/S2 | gateway/executor | `tests/components/gateway/gateway.test.ts`、`tests/components/executor/execute.test.ts` | TBD | existing |
| UC-19 | 调度器不可达 | S1 | gateway/cli | `tests/components/gateway/transport.test.ts`、`tests/scenarios/v2-serve.test.ts` | TBD | existing |
| UC-20 | poll 断开/重连 | S1 | cli | `tests/scenarios/v2-serve.test.ts` | TBD | existing |
| UC-21 | 超时/重复派发 | S1 | gateway/executor | `tests/scenarios/v2-serve.test.ts` | TBD | existing |
| UC-22 | 重复投递/上报 | S1 | gateway | `tests/components/gateway/gateway.test.ts` | TBD | existing |
| UC-23 | 协议/鉴权失败 | S1 | gateway/cli | `tests/scenarios/v2-serve.test.ts`、`tests/components/gateway/transport.test.ts` | TBD | existing |
| UC-24 | 同容器同技能集并发 | S2 | executor/cli | `tests/scenarios/v2-serve.test.ts` | TBD | existing |
| UC-25 | 不同技能集并发 | S2 | assets | `tests/components/assets/package.test.ts` | TBD | existing |
| UC-26 | 容量上限 | S1/S2 | cli | `tests/scenarios/v2-serve.test.ts` | TBD | existing |
| UC-27 | 日志/结果上限 | S1/S3 | result/observability | `tests/components/result/result.test.ts` | TBD | existing |
| UC-28 | 不可信路径 | S0 | workspace | `tests/components/workspace/workspace.test.ts` | TBD | existing |
| UC-29 | 不可信包 | S0/S3 | assets | `tests/components/assets/assets.test.ts`、`tests/components/assets/package.test.ts` | TBD | existing |
| UC-30 | 凭据泄漏 | S3 | observability/result | `tests/components/observability/logger.test.ts` | TBD | existing |
| UC-31 | 会话隔离 | S0/S3 | runtime/cli | `tests/components/runtime/runtime.test.ts`、`tests/scenarios/s0-config.test.ts` | TBD | existing |

## 2. 配置与自检（`SCN-0002`）

| 用例 | 场景 | 阶段 | 主责组件 | 测试文件 | 测试 ID | 状态 |
|---|---|---|---|---|---|---|
| R1 | 默认 home | S0 | cli | `tests/components/cli/config.test.ts`、`tests/scenarios/s0-config.test.ts` | `TC-CONFIG-001` | existing |
| R2 | 绝对/相对路径 | S0 | cli | `tests/components/cli/config.test.ts` | `TC-CONFIG-002` | existing |
| R3 | env 覆盖 | S0 | cli | `tests/components/cli/config.test.ts` | `TC-CONFIG-003` | existing |
| N1 | 非法配置 | S0 | cli | `tests/components/cli/config.test.ts` | `TC-CONFIG-004` | existing |
| 补充 | `doctor` 缺 DSH/凭据/残留 | S0 | cli/observability | `tests/components/cli/commands.test.ts` | TBD | existing |
| R4 | 自报身份取值/来源/开发期提示 | S1 | cli/gateway | `tests/components/cli/config.test.ts`、`tests/components/cli/commands.test.ts`、`tests/components/gateway/transport.test.ts`、`tests/scenarios/v3-serve.test.ts` | `TC-CLT-ENR-1`…`4` | existing |
| N2 | 非法 `client_id` / `allow_unauthenticated` 类型 | S1 | cli | `tests/components/cli/config.test.ts` | `TC-CLT-ENR-3` | existing |

## 3. 契约 v3 专项

| 契约面 | 测试文件 |
|---|---|
| `P-01` poll 请求/响应/stop/cancelInstances | `tests/components/gateway/gateway.test.ts`、`tests/scenarios/v2-serve.test.ts` |
| `P-02` result 首份为准/404/accepted=false | `tests/components/gateway/gateway.test.ts` |
| `P-03` 下载/304/404/摘要 | `tests/components/gateway/gateway.test.ts`、`tests/components/assets/package.test.ts` |
| 头部/错误码/重试 | `tests/components/gateway/transport.test.ts` |
| 身份头 `X-Client-Id`/`X-Client-Address`（开发期） | `tests/components/gateway/transport.test.ts`、`tests/scenarios/v3-serve.test.ts` |
| `running[]`/`finished[]`/`archivedRuns` | `tests/scenarios/v2-serve.test.ts` |
| `P-04` 日志先于结果、空日志、413 | `tests/components/gateway/gateway.test.ts`、`tests/components/executor/execute.test.ts`、`tests/scenarios/v3-serve.test.ts` |
| `P-05` 归档后到覆盖、`invalid_state`、后台归档 | `tests/components/gateway/gateway.test.ts`、`tests/scenarios/v3-serve.test.ts` |
| task-space 校验/创建（不写内容） | `tests/components/workspace/task-space.test.ts`、`tests/components/executor/execute.test.ts`、`tests/scenarios/v3-serve.test.ts` |
| `archiveRequests`/`archivedRuns` 电平 | `tests/scenarios/v3-serve.test.ts` |

## 4. 覆盖门禁

- `TC-EXEC-001`…`004` 与 `TC-CONFIG-001`…`004` 是锚点；新增/改 UC 时同步更新本表。
- v3 关键门禁：空日志可结算、日志先于结果、task-space 只建目录、归档后台不阻塞 poll、`archivedRuns` 确认、结果先落盘后补报、并发不串、取消无残留。

## 5. 工作区文件面专项（`client-workspace-files-v1`，2026-12-19）

来源：编排侧 `REQ-0009` / `SCN-0310` 交接；client 侧契约与验收见 [`contracts/client-workspace-files-v1.md`](contracts/client-workspace-files-v1.md)、工序 [`2026-12-19-workspace-files`](../works/2026-12-19-workspace-files/brief.md)。

| 能力 | 主责组件 | 测试文件 | 测试 ID | 状态 |
|---|---|---|---|---|
| 配置开关、默认关闭、能力声明 | `CMP-cli` / `CMP-gateway` | `tests/components/cli/{config,poll-capabilities}.test.ts`、`tests/scenarios/v3-serve.test.ts` | `TC-WSF-110` | existing |
| `W-01` 列目录、home、排序、2000 与截断 | `CMP-workspace-files` / `CMP-observer` | `tests/components/workspace-files/files.test.ts`、`tests/components/observer/workspace.test.ts` | `TC-WSF-001`/`002`/`101`/`102` | existing |
| `W-02` 文本、二进制、1 MiB、UTF-8 边界、符号链接 | `CMP-workspace-files` / `CMP-observer` | 同上 | `TC-WSF-003`/`004`/`005`/`102` | existing |
| `W-03` 建目录、已存在、父目录、不递归 | `CMP-workspace-files` / `CMP-observer` | 同上 | `TC-WSF-006`/`101`/`104` | existing |
| 路径校验正反例 | `CMP-workspace-files` | `tests/components/workspace-files/paths.test.ts` | 路径用例 | existing |
| 鉴权、方法、请求体边界、关闭行为 | `CMP-observer` | `tests/components/observer/workspace.test.ts` | `TC-WSF-103`/`104` | existing |
| 组合根装配（开关开启后可访问） | `CMP-cli` | `tests/components/cli/observer-setup.test.ts` | — | existing |
| 真实联调（`API-66`–`API-68`） | 编排侧 + client | 编排侧收敛工序（真实 client 模块）；运行中 dev client 的 health + `API-66` | — | existing（完整 CLI 的 `API-67`/`API-68`/`API-63`–`API-65` 待补） |

## 6. 图片原始字节专项（`client-observability-v1` O-12 / `client-workspace-files-v1` W-04，2026-12-23）

来源：编排侧 `REQ-0012` 转交的 [`client-proposal.md`](../../../agent-flow-orchaster/docs/works/2026-12-23-image-preview/client-proposal.md)；client 侧契约与验收见 [`client-observability-v1`](contracts/client-observability-v1.md) §11.1、[`client-workspace-files-v1`](contracts/client-workspace-files-v1.md) §3.4，工序 [`2026-12-23-image-preview`](../works/2026-12-23-image-preview/brief.md)。

| 能力 | 主责组件 | 测试文件 | 测试 ID | 状态 |
|---|---|---|---|---|
| 图片白名单、魔数（PNG/JPEG/GIF/WebP/BMP/AVIF）与反例 | 共享纯模块 | `tests/components/shared/image.test.ts` | `TC-IMG-001`–`003` | existing |
| `W-04` 图片读取、符号链接、魔数伪装、上限 | `CMP-workspace-files` | `tests/components/workspace-files/files.test.ts` | `TC-IMG-004`/`005` | existing |
| `O-12` 图片读取、路径/类型/缺失/极限 | `CMP-workspace` | `tests/components/observer/files.test.ts` | `TC-IMG-006`/`007` | existing |
| `O-12`/`W-04` HTTP 契约：响应头、字节、鉴权/方法、run 状态、关闭、`details` | `CMP-observer` | `tests/components/observer/image.test.ts` | `TC-IMG-101`–`106` | existing |
| `file-preview-images` 能力声明与 `workspace-files` 回归 | `CMP-cli` / `CMP-gateway` | `tests/components/cli/poll-capabilities.test.ts`、`tests/scenarios/v3-serve.test.ts` | `TC-IMG-110`、`TC-WSF-110` | existing |
| 真实跨仓库联调（`API-69`/`API-70`） | 编排侧 + client | 编排侧工序（client 完成后） | — | planned |

## 7. 子代理观测专项（subagent-observability-v1 O-13/O-14，2026-12-27）

来源：根契约 [`subagent-observability-v1`](../../../docs/design/contracts/subagent-observability-v1.md)、根需求 `REQ-0102`；client 侧场景 `SCN-0003`。`O-01`–`O-12` 既有测试保持通过。

| 覆盖项 | 主责组件 | 测试文件 | 测试 ID | 状态 |
|---|---|---|---|---|
| 列表发现与状态（活跃/已结束/多轮/嵌套/`subagentRef`/时间窗/`effectiveCreatedAt` 回退） | `CMP-observer` | `tests/components/observer/subagents.test.ts` | `TC-SUB-001` | existing |
| 详情/事件投影（白名单、`seq`、工具配对、16KiB/4KiB 截断、`output`/`usage`/`error`、分页） | `CMP-observer` | `tests/components/observer/subagents.test.ts` | `TC-SUB-002` | existing |
| 能力声明与降级（`subagent-observability`、`dshHome` 缺失 503、无 catalog、缺 descriptor、`external`/`one-shot`/`unknown`、非活跃根） | `CMP-observer` / `CMP-cli` / `CMP-runtime` | `tests/components/observer/subagents.test.ts`、`tests/components/cli/poll-capabilities.test.ts`、`tests/scenarios/v3-serve.test.ts`、`tests/components/cli/observer-setup.test.ts` | `TC-SUB-003` | existing |
| 异常与安全（根/子 410/422、torn tail、header 校验、环/深/数量截断、参数校验、405/401、内部键剥离、无内部 id/路径） | `CMP-observer` | `tests/components/observer/subagents.test.ts` | `TC-SUB-004` | existing |
| 资源上限与缓存淘汰（16/32MiB、5000 事件、4000 ms 超时 503、LRU ≤128） | `CMP-observer` | `tests/components/observer/subagents-limits.test.ts` | `TC-SUB-005` | existing |
| 缓存命中与失效（size/mtime 变化、跨 dshHome 隔离） | `CMP-observer` | `tests/components/observer/subagents-limits.test.ts` | `TC-SUB-006` | existing |
| 状态判定纯函数边界（枚举映射、turn 边界、通知比较、attempt 起点、不可读不判活） | `CMP-observer` | `tests/components/observer/subagents-limits.test.ts` | `TC-SUB-007` | existing |
| 事件增量追加（`cursor` 新增、幂等、状态/输出/用量刷新、再次续跑切回活跃） | `CMP-observer` | `tests/components/observer/subagents-limits.test.ts` | `TC-SUB-008` | existing |
| 运行期活跃查询注入 | `CMP-runtime` | `tests/components/runtime/runtime.test.ts` | — | existing |
| 组合根注入 `dshHome`/`sessionActive` | `CMP-cli` | `tests/components/cli/observer-setup.test.ts` | — | existing |

## 8. 主会话 token 用量采集与 `usage` 兼容专项（`dashboard-stats-v1` §2，2026-12-29）

来源：根契约 [`dashboard-stats-v1`](../../../docs/design/contracts/dashboard-stats-v1.md) §2、根需求 `REQ-0104`；client 侧场景 `SCN-0001`（用例矩阵 UC-32…UC-38）。`TaskResult.usage` 加法可选字段 `cacheReadTokens`/`cacheWriteTokens`/`totalTokens`；旧 `inputTokens`/`outputTokens`/`null` 语义不变；新增测试为普通描述标题，未占/未新增 `TC-*` 编号。

| 覆盖项 | 主责组件 | 测试文件 | 用例标题（摘要） | 状态 |
|---|---|---|---|---|
| 真实形态日志多 step/缓存字段/缺 total 求和 | `CMP-runtime`（共享解析 `shared/dsh-session-log.ts`、`shared/json-record.ts`、`shared/usage.ts`） | `tests/components/runtime/dsh-usage.test.ts`、`tests/components/runtime/dsh-usage-fixture.ts` | 真实形态多 step 日志；含 `cacheWriteTokens`/缺 `totalTokens` 分量求和 | existing（T2 实跑通过） |
| 续跑差值/多 attempt | `CMP-runtime` | `tests/components/runtime/dsh-usage.test.ts` | 续跑同一 session 只计本次新增；多 attempt 每次只带本次新增 | existing（通过） |
| 无用量/降级 `null`/异常安全 | `CMP-runtime` | `tests/components/runtime/dsh-usage.test.ts` | 无 usage/仅 `used+size`；缺失/损坏/不支持/权限失败；投影缓存兜底与全零/非法/损坏/负差值；短重试；非法 sessionId 路径穿越 | existing（通过） |
| 子代理不计入 | `CMP-runtime` | `tests/components/runtime/dsh-usage.test.ts` | 父日志有 catalog、子日志有大额 usage 时主会话只计父自身 | existing（通过） |
| ACP `usage_update` 归一兼容 | `CMP-runtime` | `tests/components/runtime/runtime.test.ts` | `used/size`→`null`；新可选字段归一/非法过滤 | existing（通过） |
| 结果组装透传/旧字段/非法过滤/失败取消超时 | `CMP-result` | `tests/components/result/usage.test.ts` | 五字段透传；旧字段/`null` 合法；非法过滤与无有效字段 `null`；失败/取消/超时携带 usage 不改状态/错误 | existing（4 条通过） |
| 执行内核集成（成功/失败/超时/取消、续跑、旧协议、无 DSH home、端口异常、未注入端口） | `CMP-executor` | `tests/components/executor/execute-usage.test.ts` | 9 条（成功 journal/结果；旧协议；无 DSH home；端口异常；失败/超时/取消带 usage；续跑新 attempt；未注入端口） | existing（9 条通过） |
| journal/`P-02`/端到端不丢字段 | `CMP-store` / `CMP-gateway` / `CMP-cli` | `tests/components/store/journal.test.ts`、`tests/components/gateway/gateway.test.ts`、`tests/scenarios/s0-exec.test.ts`、`tests/fixtures/fake-acp.mjs` | journal 读回保留五字段；`P-02` 请求体携带新字段；真实形态 DSH 日志端到端结果与 journal 携带 usage | existing（各新增 1 条，通过） |

执行证据（2026-12-29 T2，详见 `task-spaces/20261228-232035/T2-result.md`）：定向 7 文件 59 pass / 0 fail；全量 `bun test` 358 pass / 8 fail（8 项均为既有环境限制：7 项缺 `zip`、1 项主机 PATH 存在 `dsh`，与本次改动无关）；`bun run typecheck`、`bun run docs:check`、`bun run quality:gate` exit 0。真实样本只读核验 3 个 session 与投影缓存 totals 一致、带基线复采为 `null`。

## 9. 受控内网 HTTP 开关专项（`REQ-0107`，2026-12-29）

来源：根需求 [`REQ-0107`](../../../docs/requirements/REQ-0107-cross-node-client-intranet-access.md)、根验证用例 [`WS-TC-0121`](../../../docs/test_matrix/WS-TC-0121-cross-node-client-intranet-access.md)、根部署口径 [`cross-node-intranet.md`](../../../docs/design/deployments/cross-node-intranet.md)；client 侧规格 [`CMP-cli`](components/CMP-cli/spec.md)「受控内网 HTTP（2026-12-29）」。编号重扫（2026-12-29 T5）：`af-client` 既有 `TC-CLT-ENR-1`–`4`（开发期 `X-Client-Id` 自报身份）与 `TC-CONFIG-001`–`006` 均保留；本次按 `TC-CLT-*` 段新增 **`TC-CLT-HTTP-1`–`10`**，与既有 ID 无冲突；新增测试为普通中文标题，T5 不改测试代码，矩阵 ID 作为验收/追溯映射到实际测试块与标题。既有 `TC-CONFIG-001`–`006`、`TC-CLT-ENR-1`–`4`、观测面/传输/场景测试全部作为回归约束保留。

| 用例 | 场景 | 主责组件 | 测试文件 | 测试 ID | 标题/断言摘要 | 状态 |
|---|---|---|---|---|---|---|
| N（默认安全口径） | 非 loopback `http://` 未开启开关被拒 | `CMP-cli` | `tests/components/cli/config.test.ts` | `TC-CLT-HTTP-1` | 「默认拒绝非 loopback http；错误提示可显式开启开关」→ `scheduler_insecure_url`/退出 2，消息含 `allow_insecure_http` | existing |
| R（显式允许） | `allow_insecure_http=true` + token 允许非 loopback HTTP | `CMP-cli` | 同上 | `TC-CLT-HTTP-2` | 「显式开启 + token 允许非 loopback http，暴露字段并归一化 URL」→ `allowInsecureHttp`/`insecureHttp` 为 true、`client_id` 生效、URL 去尾斜杠 | existing |
| N（token 不豁免） | 开启开关无 token 仍拒绝；`allow_unauthenticated` 显式放行 | `CMP-cli` | 同上 | `TC-CLT-HTTP-3` | 「显式开启但不豁免 token：无 token 仍拒绝；allow_unauthenticated 显式放行」→ `scheduler_token_missing`/2，二者不强制互斥 | existing |
| N（非法值） | 开关非布尔类型 | `CMP-cli` | 同上 | `TC-CLT-HTTP-4` | 「非法开关值一律 config_invalid/2 且不落入默认值」→ 字符串/数字/数组均 `config_invalid`/2，消息 `[scheduler].allow_insecure_http 必须是布尔值` | existing |
| R（env 覆盖） | `AF_SCHEDULER_URL` 覆盖同规则 | `CMP-cli` | 同上 | `TC-CLT-HTTP-5` | 「AF_SCHEDULER_URL 覆盖同样受开关约束」→ 未开开关拒绝、开开关无 token 仍拒绝、开开关 + env token 放行 | existing |
| R（既有回归） | loopback/HTTPS/未配置 URL 不受开关影响 | `CMP-cli` | 同上 | `TC-CLT-HTTP-6` | 「loopback/HTTPS 既有行为不变，开关 true 也不产生 insecureHttp」→ 行为不变、`insecureHttp=false` | existing |
| R（跨节点组合） | 非 loopback 观测面复用 scheduler token | `CMP-cli` | 同上 | `TC-CLT-HTTP-7` | 「观测面与开关组合：非 loopback bind 使用 scheduler token 回退」→ `bind=0.0.0.0`/LAN `advertise_url`/`workspace_files_enabled=true` 生效、token 回退 | existing |
| R（启动告警） | `serve` 明文 HTTP warn 不含 token | `CMP-cli` | `tests/components/cli/commands.test.ts` | `TC-CLT-HTTP-8` | 「serve 启动告警：非 loopback 明文 HTTP 输出一条 warn 且不含 token；loopback 不告警」→ 事件 `scheduler.insecure_http`、含 URL/「受控内网」、不含 token | existing |
| R（doctor warn） | doctor 告警且退出码不变 | `CMP-cli` | 同上 | `TC-CLT-HTTP-9` | 「doctor 非 loopback 明文 HTTP 输出 warn 且退出码不变」→ `[WARN] scheduler.insecure_http`、退出码 0、JSON `status=warn`/`exitCode=0`、不含 token | existing |
| R（doctor pass） | 未开启/不适用时 pass | `CMP-cli` | 同上 | `TC-CLT-HTTP-10` | 「doctor scheduler.insecure_http：未开启或开关开启但沿用 HTTPS 均为 pass」→ `[PASS]`、退出码 0 | existing |

执行证据（2026-12-29）：T2 实跑 `bun run typecheck`、`bun run quality:gate`、`bun run docs:check` 退出 0；新增配置/告警/doctor 用例与既有配置/doctor/场景用例全部通过（定向 54 pass / 1 既有环境失败 `AF_LLM_BASE_URL`；观测面/传输回归 84 pass；全量 368 pass / 8 既有环境失败）；T4 GPU-dev 实机 `doctor` 输出 `[WARN] scheduler.insecure_http` 且退出 0、`serve` 日志出现 `scheduler.insecure_http` warn 且无 token（证据 `task-spaces/20261229-115933/evidence/t4-config-backup-doctor.txt`、`T4-result.md`）；T5 复跑记录见 `task-spaces/20261229-115933/T5-result.md`。既有测试回归关系：`TC-CONFIG-001`–`004`（配置锚点）、`TC-CONFIG-005`（信号配置）、`TC-CONFIG-006`（`AF_SCHEDULER_URL`）、`TC-CLT-ENR-1`–`4`（开发期自报身份）、观测面配置与 `observability_insecure`、`tests/components/observer/*`/`gateway/*`/`cli/observer-setup.test.ts` 等均未改变语义并通过。

## 10 初始资料通用附件专项（`REQ-0109` 跨项目，2026-12-29）

来源：根需求 [`REQ-0109`](../../../docs/requirements/REQ-0109-launch-run-generic-attachments.md)、根验证用例 [`WS-TC-0123`](../../../docs/test_matrix/WS-TC-0123-launch-run-generic-attachments.md)、`executor-http-v3` §11.13；client 侧场景 `SCN-0001`。本次新增/更新测试使用普通中文标题（未占用/未新增 `TC-*` 编号），`test-matrix.md` 按测试块标题映射；7 类 `mediaType` 与能力头口径见 `CMP-gateway`/`CMP-executor`/`CMP-workspace` 规格。既有 `TC-EXEC-*`/`TC-CLT-*`/`TC-WSF-*`/`TC-IMG-*`/`TC-SUB-*` 保持回归。

| 覆盖项 | 主责组件 | 测试文件 | 测试块/标题摘要 | 状态 |
|---|---|---|---|---|
| poll 能力头固定前缀 `run-inputs,run-input-attachments`、常量导出、extraCapabilities 去重/顺序 | `CMP-gateway` / `CMP-cli` | `tests/components/gateway/gateway.test.ts`、`tests/components/cli/poll-capabilities.test.ts`、`tests/scenarios/v3-serve.test.ts` | 「extraCapabilities 追加能力 token 且去重」「能力常量与固定前缀：extra 含既有 token 不重复、顺序固定」；既有 `TC-WSF-110`/`TC-IMG-110` 保持 | existing |
| wire 7 类 `mediaType` 严格白名单（未知/空/大小写/带参数/相似前缀/缺失/非字符串拒绝为 `protocol_error`） | `CMP-gateway` | `tests/components/gateway/wire.test.ts` | 「7 类媒体类型闭集全部接受（4 图片 + md/zip/octet-stream）」「未知、空值、大小写或带参数/相似前缀的 mediaType：protocol_error（严格拒绝）」「mediaType 缺失或非字符串：protocol_error（同一拒绝文案）」；原有 downloadPath/非法类型/摘要/大小/穿越断言保持 | existing |
| `EXE-06/07` 通用附件列表/下载原样返回元数据与字节 | `CMP-gateway` | `tests/components/gateway/gateway.test.ts` | 「通用附件列表与下载：md/zip/octet-stream 原样返回元数据与字节」；既有列表/旧服务端 404/下载/路径校验保持 | existing |
| 通用附件落盘、名称保留（多后缀/大写/unicode/无扩展名）、大小不符校验、异常名安全 | `CMP-executor` | `tests/components/executor/execute.test.ts` | 「通用附件：md/zip/octet-stream 接收落盘，保留多后缀/大写扩展/unicode/无扩展名」「大小不符：failed(asset) input_checksum_mismatch，不写文件」「附件名安全：路径穿越/隐藏名/分隔符/超长名称一律 input_path_invalid，不落盘」；既有图片落盘/跳过/失败用例保持 | existing |
| `inputs/` 目录 0700、临时 0600、目标 0400 原子写、名称安全边界不放松、不执行/不解压 | `CMP-workspace` | `tests/components/workspace/task-space.test.ts` | 「通用附件名：保留扩展名/多后缀/大写/unicode，内容原样写入 0400（不解压/不执行）」「附件名安全边界不因扩展名放松：路径穿越/隐藏名/分隔符/控制字符/超长一律 path_escape」；既有 ensureInputsDir/writeInput/符号链接拒绝保持 | existing |
| 真实 serve 进程能力头与附件落盘/0400/不解压/下载请求 | `CMP-cli` / `CMP-gateway` / `CMP-executor` | `tests/scenarios/v3-serve.test.ts` | 「通用附件：md/zip/octet-stream 按服务端清洗名落盘、保留扩展名/unicode、0400，不执行不解压」；能力头断言更新为新前缀 | existing |

执行证据（2026-12-29 T3，详见 `task-spaces/20261229-130459/T3-result.md`）：定向 `bun test tests/components/gateway tests/components/executor/execute.test.ts tests/components/workspace/task-space.test.ts tests/components/cli/poll-capabilities.test.ts tests/scenarios/v3-serve.test.ts` **83 pass / 0 fail**（退出 0）；全量 `bun test` **379 pass / 8 fail**（退出 1，8 项与改动前基线一致：1 项缺 `AF_LLM_BASE_URL`、7 项本机缺 `zip`，均既有环境限制，非本次回归）；`bun run typecheck`、`bun run docs:check` 退出 0。T8 独立复核通过（2026-12-29，`task-spaces/20261229-130459/result.md` §3/§4、`evidence/t8/{af-client-static.log,af-client-test.log,cross-layer.log}`）：定向 83 pass/0 fail、全量 379 pass/8 fail（8 项既有环境失败：缺 `AF_LLM_BASE_URL` 1 项 + 缺 `zip` 7 项）、`typecheck`/`docs:check` 退出 0；真实跨层链路中本 client 以真实 `HttpScheduler`/`HttpTransport`/`parseRunInputs`/`seedRunInputs`/`TaskSpaceInputs`/`FileWorkspace` 接收 7 类初始资料并落盘 0400/sha256/路径安全、旧 client 仅 `run-inputs` 时附件 409/纯图片 201；未走 `dev-worktree` 真实 UI↔真实编排联调（UI 由 fake B1 浏览器场景覆盖）；本矩阵不记录未实跑项为通过。

## 11 调度器代理专项（`REQ-0114`，2026-12-31）

来源：根需求 [`REQ-0114`](../../../docs/requirements/REQ-0114-client-harness-proxy-support.md)、根验证用例 [`WS-TC-0128`](../../../docs/test_matrix/WS-TC-0128-client-harness-proxy-support.md)；client 侧规格 [`CMP-cli`](components/CMP-cli/spec.md)「调度器代理（REQ-0114，2026-12-31）」、[`CMP-gateway`](components/CMP-gateway/spec.md)「代理传输（REQ-0114，2026-12-31）」；场景 `SCN-0002`。本次新增/更新测试使用 `TC-CLT-PROXY-*` 标题映射（三位编号校验仅用于场景 frontmatter 的 `TC-CLT-*`/`TC-CONFIG-*` 等既有锚点，本表作为验收/追溯映射；`TC-CLT-PROXY-31` 未定义/空缺，不纳入映射）；既有 `TC-CONFIG-001`–`006`、`TC-CLT-ENR-1`–`4`、`TC-CLT-HTTP-1`–`10` 与全部既有回归保持。

| 用例 | 场景 | 主责组件 | 测试文件 | 测试 ID | 标题/断言摘要 | 状态 |
|---|---|---|---|---|---|---|
| 配置默认/关闭 | 无表/空表/仅 `enabled=true`/`enabled=false` 直连 | `CMP-cli` | `tests/components/cli/proxy-config.test.ts` | `TC-CLT-PROXY-1` | 「无表/空表/仅 enabled=true/enabled=false 均直连」 | existing |
| 配置解析 | 两类协议、认证、域名/IPv6、空白口令保留与冻结 | `CMP-cli` | 同上 | `TC-CLT-PROXY-2` | 「socks5/http、认证、域名/IPv6、空白口令保留与冻结」 | existing |
| 无 url 仍校验 | `scheduler.url` 为空仍解析合法代理 | `CMP-cli` | 同上 | `TC-CLT-PROXY-3` | 「scheduler.url 为空时仍解析合法代理」 | existing |
| 环境变量边界 | 不读 `HTTP_PROXY` 等、无 `AF_*` 覆盖 | `CMP-cli` | 同上 | `TC-CLT-PROXY-4` | 「不读取 HTTP_PROXY 等代理变量、无 AF_* 代理覆盖」 | existing |
| 结构正反例 | 非表、未知键、`enabled` 非布尔 | `CMP-cli` | 同上 | `TC-CLT-PROXY-5` | 「非表、未知键、enabled 非布尔」 | existing |
| 类型正反例 | 缺失/大小写/未知/非字符串拒绝 | `CMP-cli` | 同上 | `TC-CLT-PROXY-6` | 「缺失/大小写/未知/非字符串均拒绝」 | existing |
| host 正反例 | 缺失/空白/非法字符/方括号/伪 IPv6/超长/非字符串 | `CMP-cli` | 同上 | `TC-CLT-PROXY-7` | 「缺失、空白、非法字符、方括号/伪 IPv6、超长与非字符串」 | existing |
| port 正反例 | 缺失/字符串/浮点/布尔/越界 | `CMP-cli` | 同上 | `TC-CLT-PROXY-8` | 「缺失/字符串/浮点/布尔/越界均拒绝」 | existing |
| 凭据校验 | 类型、UTF-8 字节长度、控制字符与配对 | `CMP-cli` | 同上 | `TC-CLT-PROXY-9` | 「类型、长度（UTF-8 字节）、控制字符与配对」 | existing |
| 无 url 非法代理 | 无 `scheduler.url` 时非法代理仍 `config_invalid`/2 | `CMP-cli` | 同上 | `TC-CLT-PROXY-10` | 「无 scheduler.url 时非法代理仍 config_invalid/2」 | existing |
| doctor/CLI 脱敏 | `doctor` 检查项、人性化/JSON、生效配置行 | `CMP-cli` | 同上 | `TC-CLT-PROXY-11` | 「doctor 检查项、人性化/JSON 输出与生效配置行」 | existing |
| 启动前错误脱敏 | `config_invalid`/2 且不泄露凭据 | `CMP-cli` | 同上 | `TC-CLT-PROXY-12` | 「启动前 config_invalid/2 且不泄露凭据」 | existing |
| 双协议请求 | SOCKS5/HTTP × 无认证/认证：方法/头/二进制/认证隔离 | `CMP-gateway` | `tests/components/gateway/proxy-fetch.test.ts` | `TC-CLT-PROXY-13` | 「SOCKS5/HTTP × 无认证/认证：方法/头/二进制 body 与认证隔离」 | existing |
| HTTPS/SNI/CA | CONNECT/SOCKS5：SNI、认证隔离、IP 无 SNI、CA 注入 | `CMP-gateway` | 同上 | `TC-CLT-PROXY-14` | 「CONNECT/SOCKS5：SNI、认证隔离、IP 无 SNI 与 CA 注入」 | existing |
| 目标 TLS 边界 | 自签与主机名不匹配原样抛出，不归代理错误 | `CMP-gateway` | 同上 | `TC-CLT-PROXY-15` | 「自签与主机名不匹配原样抛出，不归类为代理错误」 | existing |
| 方法与 IPv6 | PUT/PATCH/DELETE/HEAD、set-cookie、IPv6 ATYP/CONNECT | `CMP-gateway` | 同上 | `TC-CLT-PROXY-16` | 「PUT/PATCH/DELETE/HEAD、set-cookie 与 IPv6 ATYP/CONNECT authority」 | existing |
| 错误与脱敏 | 认证/CONNECT/协议/关闭/不可达错误与脱敏 | `CMP-gateway` | 同上 | `TC-CLT-PROXY-17` | 「认证/CONNECT/协议/关闭/不可达错误与脱敏」 | existing |
| CONNECT 失败分类 | 认证/拒绝/非法响应/不完整/关闭/不可达 | `CMP-gateway` | 同上 | `TC-CLT-PROXY-18` | 「CONNECT 失败分类（认证/拒绝/非法响应/不完整/关闭/不可达）」 | existing |
| Abort/流取消 | 握手/连接/响应前 Abort、预取消与流读取取消 | `CMP-gateway` | 同上 | `TC-CLT-PROXY-19` | 「握手/连接/响应前 Abort、预取消与流读取 Abort/cancel」 | existing |
| 大响应与流 | 两类协议 2 MiB 二进制与分块流原样转发 | `CMP-gateway` | 同上 | `TC-CLT-PROXY-20` | 「两类协议 2MiB 二进制与分块流原样转发」 | existing |
| 并发隔离 | 两类代理 × 两目标 × 并行请求不串用 | `CMP-gateway` | 同上 | `TC-CLT-PROXY-21` | 「两类代理 × 两目标 × 并行请求不串用」 | existing |
| 目标 URL 校验 | 拒绝 userinfo/hash/非 http(s) 且不连接代理 | `CMP-gateway` | 同上 | `TC-CLT-PROXY-22` | 「拒绝 userinfo/hash/非 http(s) 且不连接代理」 | existing |
| 明文 HTTP 边界 | 407 认证失败、403/502 透传、非法/关闭/超时 Abort | `CMP-gateway` | 同上 | `TC-CLT-PROXY-32` | 「明文 HTTP：407 认证失败、403/502 透传、非法/关闭/超时 Abort」 | existing |
| 直连缺省 | 未配置与 `proxy=null` 直连不经过代理桩 | `CMP-gateway` | `tests/components/gateway/proxy-transport.test.ts` | `TC-CLT-PROXY-23` | 「未配置与 proxy=null 直连不经过代理桩」 | existing |
| 出站覆盖 | 两类协议覆盖 7 类请求与全部 `HttpTransport` 方法 | `CMP-gateway` | 同上 | `TC-CLT-PROXY-24` | 「两类协议覆盖 7 类请求与全部 HttpTransport 方法」 | existing |
| 注入优先级 | `fetchImpl` 优先于代理且不创建代理连接，调用形态保持 | `CMP-gateway` | 同上 | `TC-CLT-PROXY-25` | 「fetchImpl 优先于代理且不创建代理连接，调用形态保持」 | existing |
| CA 注入 seam | 两类协议 + `proxyFetchFactory` 注入测试 CA 成功 | `CMP-gateway` | 同上 | `TC-CLT-PROXY-26` | 「两类协议 + proxyFetchFactory 注入测试 CA 成功」 | existing |
| 失败不回退 | 代理失败映射 `GatewayError` 且不回退直连（目标桩请求数 0） | `CMP-gateway` | 同上 | `TC-CLT-PROXY-27` | 「代理失败映射 GatewayError 且不回退直连（stub 目标请求数 0）」 | existing |
| 映射/重试/terminal | `ProxyTransportError` 模板、`transportError`、`retryable`/`terminal`/`withRetry` | `CMP-gateway` | 同上 | `TC-CLT-PROXY-28` | 「ProxyTransportError 模板、transportError、retryable/terminal 与 withRetry」 | existing |
| serve 子进程 E2E | 经 SOCKS5/HTTP 代理轮询且 `serve.started` 脱敏 | `CMP-cli` / `CMP-gateway` | `tests/scenarios/serve-proxy.test.ts` | `TC-CLT-PROXY-29` | 「子进程 serve 经 SOCKS5/HTTP 代理轮询且 serve.started 脱敏」 | existing |
| 认证失败退出 | 代理认证失败 terminal 退出 3 且不静默回退直连 | `CMP-cli` / `CMP-gateway` | 同上 | `TC-CLT-PROXY-30` | 「代理认证失败 terminal 退出 3 且不静默回退直连」 | existing |

执行证据（2026-12-31 T2，详见 `task-spaces/20261231-050706/T2-result.md` §6）：`bun test tests/components/cli/proxy-config.test.ts tests/components/gateway/proxy-fetch.test.ts tests/components/gateway/proxy-transport.test.ts tests/scenarios/serve-proxy.test.ts` 退出 0，**31 pass / 0 fail**；`bun run typecheck`、`bun run docs:check`、`bun run quality:gate` 退出 0；`bun test` 退出 1，410 pass / 8 fail 且 8 项与改动前环境基线一致（7 项本机缺 `zip`、1 项缺 `AF_LLM_BASE_URL`）。测试桩 `tests/support/proxy-stubs.ts` 与 `tests/fixtures/proxy/`（自签证书仅测试用途，README 注明生成方式）仅使用回环临时端口与占位凭据，不含真实代理/凭据；`dev-worktree/env/client.toml` 保持无代理，`.env.example` 未新增代理环境变量。

## 12 外部可续跑中断与续跑提示词专项（`REQ-0115`，2027-01-01）

来源：根需求 [`REQ-0115`](../../../docs/requirements/REQ-0115-external-interruption-resume-and-human-pause-terminate.md)、根验证用例 [`WS-TC-0129`](../../../docs/test_matrix/WS-TC-0129-external-interruption-resume-and-human-pause-terminate.md)；client 侧规格 [`CMP-result`](components/CMP-result/spec.md) §6、[`CMP-runtime`](components/CMP-runtime/spec.md) §2.5、[`CMP-executor`](components/CMP-executor/spec.md) §2/§4、[`CMP-gateway`](components/CMP-gateway/spec.md) §3 1b；契约两侧最小同步见 [`executor-http-v3`](contracts/executor-http-v3.md) §11.14；场景 `SCN-0001`（扩展 UC-39–UC-45）。沿用普通描述标题（不新增 `TC-*` 锚点），测试与夹具如下：

| 覆盖项 | 场景 | 主责组件 | 测试文件 | 断言摘要 | 状态 |
|---|---|---|---|---|---|
| 外部码规则表与正反例 | `REQ-0115` | `CMP-result` | `tests/components/result/interrupt.test.ts` | 三码闭集/优先级；截图式 401/403/408/429/500/503/504/599 正例；未知/400/404/422/非法 JSON/状态冲突/非信封含 401/非独立 token 反例；结构化 `data`/嵌套层优先；网络 token/短句边界 | existing |
| 结果组装与分类 | `SCN-0001` | `CMP-result` | `tests/components/result/result.test.ts` | 外部码 `classify`/`assemble` 输出 `failed`+`runtime`+外部码且保留原消息；未知码默认终止；旧 timeout/prompt_failed/cancelled 回归 | existing |
| runtime `session/prompt` 分类 | `SCN-0001` | `CMP-runtime` | `tests/components/runtime/runtime.test.ts`、`tests/fixtures/fake-acp.mjs` | 经 `FAKE_ACP_PROMPT_ERROR`/`FAKE_ACP_NEW_SESSION_ERROR` 覆盖 401 信封、结构化 `data`、403/429/5xx/408/网络失败 e2e；未命中/非法信封保持 `prompt_failed`；`session/new` 来源不分类；进程崩溃/超时/取消/resume 诊断回归 | existing |
| wire 字段解析与校验 | `SCN-0001` | `CMP-gateway` | `tests/components/gateway/wire.test.ts` | `resumePrompt` trim/内部换行、缺省/空/空白不携带、无 `resumeSessionId` 仍解析、非字符串固定 `protocol_error` 文案、UTF-8 16384/16385 与多字节边界 | existing |
| 本地请求字段解析 | `SCN-0001` | `CMP-cli` | `tests/components/cli/request.test.ts` | 本地 `resumePrompt` 透传/缺省/空白、非字符串/超长 `RequestError`、trim 后多字节边界 | existing |
| 最终 prompt 选择与 observation | `SCN-0001` | `CMP-executor` | `tests/components/executor/execute.test.ts`、`tests/components/executor/signal-flow.test.ts` | `parseResumePromptField`、`promptForTask` 模板/默认回退、executor 实际发送与 `observation.prompt` 记录、空白提示词仍发原 `task.prompt`、`resumeSessionId` + 信号契约续跑兼容 | existing |
| 端到端 serve 场景 | `SCN-0001` | `CMP-cli`/`CMP-executor`/`CMP-gateway` | `tests/scenarios/resume-prompt.test.ts` | stub scheduler + `serve` + `fake-acp`：wire 下发/trim、模板 prompt、默认原 prompt、同 session `session/resume`、运行日志不含提示词；外部 401 结果上报 `failed+runtime+external_gateway_auth_failed`；turn failed 400 仍 `prompt_failed`；1 MiB 超限仍 `payload_too_large` | existing |

执行证据（2027-01-01 T2，详见 `task-spaces/20270101-071413/T2-result.md` §5）：改动前基线 `bun run typecheck` 退出 0、全量 `bun test` 410 pass / 8 fail（7 项缺 `zip`、1 项缺 `AF_LLM_BASE_URL`，既有环境失败）；定向 `bun test tests/components/result tests/components/runtime tests/components/executor tests/components/gateway tests/components/cli/request.test.ts tests/scenarios/confirm-flow.test.ts tests/scenarios/resume-prompt.test.ts` 退出 0（187 pass / 0 fail）；`tests/scenarios/resume-prompt.test.ts` 独立退出 0（4 pass / 0 fail）；`bun run typecheck`、`bun run docs:check`、`bun run quality:gate` 退出 0；最终全量 `bun test` 退出 1（449 pass / 8 fail，8 项与基线一致）；`git diff --check` 退出 0。
