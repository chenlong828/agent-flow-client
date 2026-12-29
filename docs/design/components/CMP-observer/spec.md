---
layer: design
module: execution-plane
component: CMP-observer
status: active
updated: 2026-12-29
---

# CMP-observer 组件规格

> 状态：`active`（2026-11-17 观测面 v1；2026-12-19 增工作区文件面路由；2026-12-23 增图片原始字节读取；2026-12-27 增 O-13/O-14 子代理观测）。
> 上游：`docs/design/contracts/client-observability-v1.md`、`docs/design/contracts/client-workspace-files-v1.md`、根契约 [`subagent-observability-v1`](../../../../../docs/design/contracts/subagent-observability-v1.md)；工序 `docs/works/2026-11-06-observability-http/`、`docs/works/2026-12-19-workspace-files/`、`docs/works/2026-12-23-image-preview/`。

## 1. 职责与边界

- **单元 / 层 / 类型**：组件；L0 技术边界（HTTP 适配器：只读观测面 + 工作区文件面路由）。
- **业务价值**：把 client 本地执行过程变成调度器/运维可查询的只读信息面，并承载工作区文件面的 HTTP 入口；执行期可见性由消费方主动拉取本面（UI 经调度器产品 API）。没有它，执行细节只能靠日志文件与人工登录。
- **负责 X**：
  - HTTP 路由与鉴权（O-01–O-12；W-01–W-04 工作区文件面）；
  - attempt 查询/分页、session 查询、SSE；
  - 运行文件 `O-09`/`O-10` 与图片原始字节 `O-12` 的请求编排；
  - 子代理观测 `O-13`/`O-14`：只读发现、状态判定、详情与归一事件投影（`subagent-*.ts`）；
  - 工作区文件面 `W-01`–`W-04` 的请求解析、方法与请求体边界、响应信封；
  - 事件流广播与慢消费者隔离。
- **不负责 Y**：
  - 事件/meta 的持久化（`CMP-observability`）；
  - ACP 事件归一化与 raw 归档（`CMP-runtime`）；
  - run 注册表（`CMP-store`）；
  - 运行文件根内路径约束（`CMP-workspace`）；
  - 任意路径文件操作与路径校验（`CMP-workspace-files`）；
  - 控制面、文件写入/删除/上传、子代理控制与上游 DSH 改造；
  - 子代理数据持久化/归档/清理（持久数据权威在 DSH home，只读不写不加锁）。
- **变化轴**：观测 API 版本、内容级别、发现/鉴权方式、工作区文件面开关与路由。
- **删除测试**：删掉后本地执行细节重新变成不可查询，工作区文件面无 HTTP 入口；是真边界。

## 2. 内部功能

| 单元 | 职责 |
|---|---|
| `ObservationHttpServer` | Bun HTTP server、路由、错误信封、`no-store` |
| `ObserverAuth` | Bearer 校验；空 token 仅 loopback |
| `AttemptQuery` | O-02–O-05/O-07 的分页/过滤/SSE 编排 |
| `SessionQuery` | O-06/O-08、session→attempt 关联；同一 sessionId 多 attempt（续跑）时取 `startedAt` 最新的 attempt，忽略 `goneAt` |
| `SessionEventHub` | O-11 内存 ring、snapshot、订阅、关闭 |
| `RunFileQuery` | O-09/O-10/O-12 的 root/path 校验与 DTO/二进制响应映射 |
| `WorkspaceFilesHttp` | W-01–W-04 的请求解析、方法/请求体边界、错误信封；文件操作委托 `WorkspaceFilesPort` |
| `DshSessionReader` | O-13/O-14 的 DSH v4 会话日志只读读取（`subagent-reader.ts`）：`<dshHome>/sessions/*/<sessionId>/session.v4.jsonl.zstd`（兼容 `session.v4.jsonl`）定位、逐帧 zstd 扫描（仅解完整帧、忽略 torn tail、完整帧/JSON 损坏判 corrupt）、header `type="session"/version=4` 校验、16 MiB 压缩/32 MiB 解压上限、LRU 缓存（≤128 条，键含 dshHome+sessionId+size+mtime） |
| `SubagentState` | 子代理状态/结束原因/可用性/模式枚举与 `assessSubagentState` 纯判定（`subagent-state.ts`，契约 §3.3 候选 A；不依赖 mtime/projcache/flock/主 session 工具完成） |
| `SubagentProjector` | `subagent-project.ts` + `subagent-events.ts`：catalog 递归发现（header 校验、visited 防环、depth 8 / 500 条、external 叶子、`effectiveCreatedAt` 窗口过滤、`subagentRef`）、摘要/详情组装、事件白名单投影与截断、工具配对、`usage`/`output`/`error`、`tool.input` 递归剥离内部键 |
| `SubagentQuery` | `subagent-query.ts` + `subagent-validation.ts`：O-13/O-14 参数校验、根 session attempt 校验、`dshHome` 缺失 503、4000 ms 墙钟预算、游标分页与 400/404/410/422/503 映射；子日志串行读取（≤4 上限的保守实现） |

- 不持有持久化数据；内存仅 O-11 ring（默认 1000 条）与 `DshSessionReader` LRU 缓存（≤128 条、总字节上限 64 MiB；按 dshHome+sessionId+size+mtime 失效，重启清空；仅解析投影，不改变响应语义）。
- 事件写盘/广播失败只降级该请求，不影响执行。

## 3. 契约

### 3.1 端口

| 端口 | 提供方 | 用途 |
|---|---|---|
| `ObservationQuery` | `CMP-observability` | attempt/meta/events 查询 |
| `RunDirectory` | `CMP-store` | run → workspace/task-space |
| `RunFileReader` | `CMP-workspace` | 只读目录/文本读取与图片原始字节（`readImage`） |
| `SessionArchiveReader` | `CMP-runtime` 归档文件 | O-08 raw |
| `WorkspaceFilesPort` | `CMP-workspace-files` | W-01–W-04 任意路径列目录/读文本/图片原始字节/建一级目录 |
| `ObserverDeps.dshHome` | `CMP-cli` 组合根 | 子代理日志只读根（O-13/O-14；未注入返回 503，不泄露路径） |
| `ObserverDeps.sessionActive` | `CMP-runtime`（`AcpRuntime.hasActiveSession`） | 根 session 进程内活跃只读事实（缺省按 false，不伪造活跃） |

### 3.2 HTTP

- O-01–O-12 的端点、字段、错误码以 [`contracts/client-observability-v1.md`](../../contracts/client-observability-v1.md) 为准；W-01–W-04 以 [`contracts/client-workspace-files-v1.md`](../../contracts/client-workspace-files-v1.md) 为准。
- 两者共用 `/api/v1/observability` base、Bearer、错误信封与 `no-store`/`nosniff`；观测面 O-01–O-12 仍全部 `GET`，W 面含 `POST /workspace/directories`。
- 图片原始字节响应由共享 `binary` 助手输出：`content-type` 只用白名单图片 MIME，带 `content-length`、`no-store`、`nosniff`；错误信封按需保留 `details`。
- 工作区文件面默认关闭：配置关闭时 `/workspace/*` 返回 `403 workspace_files_disabled`；HTTP 未启动时不声明 `workspace-files` 能力。
- 消费方主动拉取/订阅：观测面是执行期过程信息的唯一来源；不提供 client 侧进度推送，也不主动通知调用方。
- O-05/O-11 SSE：snapshot、`Last-Event-ID`、15s heartbeat、`end`、慢消费者、`maxStreams`。
- O-09 超过 `limit` 返回 `limit+1` 扫描子集并置 `truncated`，不保证全局排序（契约 §11）；不要把它当目录索引。

### 3.3 启动/降级

- `[observability.http].enabled`；`required=false` 时 bind/初始化失败只记 `observability_disabled`。
- `enabled=true` 时事件记录独立于 HTTP 启动：即使 bind 失败，recorder 仍写 attempt/session 事件；只有 `enabled=false` 才关闭记录。
- 只有 HTTP 启动成功才在 poll 带 `X-Observability-Url`；`workspace_files_enabled=true` 且 HTTP 启动成功时组合根追加 `workspace-files` 能力 token；观测 HTTP 启动成功时追加 `file-preview-images` 与 `subagent-observability`（与工作区文件面开关无关）；HTTP 未启动不声明。
- `workspace_files_enabled=true` 要求 `[observability.http].enabled=true`；`workspace_files_enabled=true` 时由组合根创建并注入 `CMP-workspace-files`。
- `run` 不启动；`serve` 启动/停止。
- 非 loopback 无 token 在配置层拒绝。

### 3.4 Subagent 观测（O-13/O-14）

- 端点与 DTO 以根契约 [`subagent-observability-v1`](../../../../../docs/design/contracts/subagent-observability-v1.md) §2–§4 为准：`O-13 GET /api/v1/observability/sessions/{sessionId}/subagents`、`O-14 GET /api/v1/observability/sessions/{sessionId}/subagents/{subagentRef}`；查询参数 `createdAfter`/`createdBefore`/`limit`（1..200，默认 100）/`cursor`；全部 `GET`，沿用 Bearer、`no-store`/`nosniff`、错误信封与统一 405。
- 根 session 先经 `attempts.findBySession(sessionId)` 归属校验（未命中 404 `session_not_found`）；根日志缺失 410 `observation_gone`；根损坏/格式不支持/超限 422 `subagent_unreadable`（`details={scope:"root",reason}`）；`dshHome` 未注入 503 `service_unavailable`。
- 发现：根与已信任子日志的 `subagent/catalog` 按父事件顺序递归；子 header 校验 `id`/`origin`/`parentSession`，不信任视为 `missing` 且不读其事件/不递归；`visited` 防环/重复；`MAX_DEPTH=8`、`MAX_DESCENDANTS=500` 超限置 `truncated=true`；`external` 叶子不读日志；按 `effectiveCreatedAt` 归入 `[createdAfter, createdBefore)` 窗口（带窗口时缺失排除），祖先路径保留。
- 状态：`assessSubagentState` 按契约 §3.3；`rootActive` 必须 `attempt.status==="running"` 且注入的 `sessionActive(rootSessionId)===true`；子日志不可读一律不判 `active`；`turn/end` 优先于结算通知；多轮/多次 settled 取最新边界/最新通知。
- 详情：`output` 取最后非空 `assistant/message` 文本；`error` 取最新终态错误（`turn/end.reason.error` 或通知无详情错误）；`usage` 聚合全部 `assistant/message.data.usage`；事件白名单投影、确定性 `seq`、`eventCount`/`eventsTruncated`（5000 上限）、`cursor`/`limit`/`nextCursor` 分页；文本按 UTF-8 码点安全截断（正文/思考/用户消息/工具输出/最终输出 ≤16 KiB，工具输入/错误消息 ≤4 KiB，带 `truncated`/`originalBytes`）。
- 错误码：子详情 `410 subagent_gone`（`details.reason="log_missing"|"external_mode"`）、`422 subagent_unreadable`（`details={scope:"subagent",reason:"corrupt_log"|"unsupported_format"|"too_large"}`）、`404 subagent_not_found`；错误消息与 `details` 不含 sessionId/childId/路径；响应只含 `subagentRef` 与白名单字段。
- 能力与兼容：O-01–O-12 路由/响应/错误/既有测试不变；`client-observability-v1` 历史正文不改；本面不写 DSH home、不锁文件、不改归档/清理。

## 4. 数据所有权

- 无自有持久化；只读 `observability/sessions/*`、`runs/*`、工作区文件与 DSH home 子代理日志。
- 子代理数据权威在 DSH home（只读）：不写/不锁/不归档子会话，不把子代理复制进 `client-state/observability/sessions/`；LRU 缓存仅进程内解析结果。
- 工作区文件面与图片读取不落盘、不缓存、不写日志；工作区文件面唯一副作用是经 `CMP-workspace-files` 创建用户指定的一级目录。
- O-11 ring 是进程内派生状态，重启丢失；历史以 `CMP-observability` 的 preview 事件与 raw 为准。

## 5. 验证

- `tests/components/observer/`：attempt store、mapper、recorder、HTTP、files、server start。
- 契约测试：O-01–O-12 正常/错误/鉴权/SSE/文件路径逃逸；W-01–W-03 见 `workspace.test.ts`（`TC-WSF-101`–`104`）；O-12 与 W-04 见 `image.test.ts`（`TC-IMG-101`–`106`）。
- 工作区文件面：`tests/components/observer/workspace.test.ts` 覆盖路由、方法、请求体边界、鉴权、关闭行为与 health；`tests/components/cli/observer-setup.test.ts` 覆盖开关与组合根装配；`tests/scenarios/v3-serve.test.ts` 覆盖 poll 能力头（`workspace-files` 与 `file-preview-images`）。
- 子代理观测：`tests/components/observer/subagents.test.ts`（`TC-SUB-001`–`004`）、`subagents-limits.test.ts`（`TC-SUB-005`–`008`），覆盖发现/状态、详情/事件分页/截断、能力与降级、异常/上限/缓存/增量；`observer-setup.test.ts` 覆盖 `dshHome`/`sessionActive` 注入；`runtime.test.ts` 覆盖 `hasActiveSession`；`v3-serve.test.ts` 覆盖 poll 能力头。
- 本地联调：`/health`、O-02/O-04/O-06/O-08、O-11 snapshot/end；O-13/O-14；W-01–W-04。

## 6. 预算

目标 ≤60k / 上限 120k（源码 + 规格 + 测试，按字节折算）。观测面端点 O-01–O-12 与子代理 O-13/O-14 共 14 个（子代理实现拆分为 `subagent-{reader,state,project,events,query,validation,utils}.ts` 以满足质量预算）；W-01–W-04 属独立契约，路由在 `workspace-routes.ts`、文件操作在 `CMP-workspace-files`，不计入观测面「>12 端点」的拆分阈值；观测面端点继续增长再拆子模块。

## 附：续跑会话的查找口径（2026-11-18）

`§5.5` 续跑让同一 `sessionId` 出现在多个 attempt 上。`findBySession` 按 `startedAt` 降序、同刻按 `attemptId`（UUIDv7）降序取第一条，`goneAt` 不参与；`O-06`/`O-07`/`O-08`/`O-11` 共用该口径。修复前按目录顺序取第一条，会命中最早的旧超时 attempt，实时 session 视图显示旧状态（`tests/components/observer/attempt-store.test.ts` 覆盖）。

## 附：Subagent 观测实现说明（2026-12-27）

- 按根契约 `subagent-observability-v1` 新增 O-13/O-14；O-01–O-12 与 `client-observability-v1` 历史正文未改动。
- 子日志读取采用同步串行（≤4 并发上限的保守实现）；单请求墙钟预算默认 4000 ms，超时 503；测试可通过 `subagent-query.ts#SubagentQueryOptions` 注入时钟/上限（生产路由不暴露）。
- 缓存保存解析后的日志结果，键含 dshHome+sessionId+sizeBytes+mtimeMs，LRU ≤128 条且总字节 ≤64 MiB；文件 size/mtime 变化即失效。
- O-13 `cursor` 为不透明 base64url 偏移游标（`sa-list:<offset>`）；O-14 `cursor` 为十进制 `seq`；两者非法均 400 `validation_error`（`details.field="cursor"`）。
- `ObserverDeps.sessionActive` 缺省视为 false：未注入活跃事实时 open turn 只会判 `interrupted`，不会伪造活跃。
- 内部实现拆分为 `subagent-utils.ts`/`subagent-events.ts`/`subagent-validation.ts` 三个小单元，仅为本组件服务质量预算；对外契约仍只有 `O-13`/`O-14`。

## 附：跨节点内网观测面配置（2026-12-29）

- 协议、路由、能力与鉴权语义不变（`O-01`–`O-14`/`W-01`–`W-04`）；跨节点内网部署只使用既有配置：`[observability.http] enabled=true`、`workspace_files_enabled=true`、`bind` 非 loopback（如 `0.0.0.0` 或节点 LAN 地址）、空闲 `port`、`advertise_url` 填编排侧可达的节点地址、token 复用 `[scheduler].token`（或显式一致值）。
- 非 loopback `bind` 无 token 仍在配置层以 `observability_insecure` 退出 2；观测面所有端点（含 `O-01` `/health`）都需 `Authorization: Bearer <token>`，无 token/错 token/跨节点 token 均返回 `401 unauthorized`；编排侧回调使用该 Harness 的 `client_token`。
- 地址由 poll 的 `X-Observability-Url` 提供给编排侧登记（允许非 loopback `http(s)`），仅当观测面 HTTP 启动成功时才声明 `X-Observability-Url` 与 `file-preview-images`/`subagent-observability`；`workspace-files` 还需 `workspace_files_enabled=true`。
- 跨节点部署拓扑、端口、样例占位与排查见根 [`cross-node-intranet.md`](../../../../../docs/design/deployments/cross-node-intranet.md)；验证见根 [`WS-TC-0121`](../../../../../docs/test_matrix/WS-TC-0121-cross-node-client-intranet-access.md)。
