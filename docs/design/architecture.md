---
layer: design
module: global
status: current
updated: 2026-12-29
---

# 执行面客户端架构

> 范围：client 的定位、运行模型、对外接口面、组件边界、主流程、关键不变量与数据所有权。字段级契约、组件内部实现与测试用例不在这里展开。
>
> 契约入口：[执行面 v3](contracts/executor-http-v3.md)（调度器契约在本仓库的同步副本，冲突时以调度器仓库为准）、[只读观测面 v1](contracts/client-observability-v1.md)、[工作区文件面 v1](contracts/client-workspace-files-v1.md)。

## 1. 定位

- client 是**执行面**：把调度器下发的节点在本机执行出来，只回传结果与必要的执行证据；下一节点、评审、分支、回退等编排决策都在调度器。
- 单进程 Bun CLI：常驻 `serve` 与单次 `run` 共用同一个执行内核。
- **没有本地控制面 HTTP 或 IPC**。调度器到 client 的入站面只有受控的观测与工作区文件 HTTP 服务，它们不承接任务控制。
- 跨边界交互：
  - client 主动出站：长轮询、拉取技能包与初始资料、上传结果/会话日志/归档；
  - 调度器主动入站：读取观测数据与工作区文件；
  - 任务控制随 `poll` 响应下发，没有独立控制端点。

## 2. 运行模型

| 维度 | 规则 |
|---|---|
| 进程 | 一个 client 进程；`serve` 常驻，`run` 单次；两者共享执行内核。 |
| 实例 | 一个已登记的工作区执行上下文，对应一个 DSH 进程；同一实例的多个任务可并发，共享容器与同一技能集。 |
| 任务 | 一次 `taskId` 执行对应一次尝试与一个 session。续跑（`resumeSessionId`）是同一 `taskId` 的新尝试，用 `session/resume` 复用指定 session；缺省 `resumeSessionId` 一律新建 session（回退重入按节点配置重置上下文时编排侧也省略该字段，client 按普通新建处理）。 |
| 工作区 | 一个**容器**，准备阶段预置，可含 0..N 个带 `.git` 的仓库；根自身可以是 git 超级项目；任务共享，产物默认保留。 |
| task-space | 每次运行独立的工作目录，位于工作区内；由调度器下发路径，client 只校验与创建，不推导。任务资料与归档都以它为界。 |
| 技能 | 任务级集合；安装在容器根 `.dsh/skills/<name>/SKILL.md`；整组替换、按 digest 幂等、同容器安装串行。 |
| 容量 | 本地 `capacity.max_concurrent`；`poll` 上报 `capacity.free = maxConcurrent - running.length`；调度器不超卖。 |
| 判活 | `poll` 长轮询：服务端挂起约 30 秒，客户端超时 40 秒；没有独立心跳端点。 |
| 控制 | `poll` 响应内的 `stop`、`cancelInstances`、`archiveRequests` 电平信号。实例级取消立即生效。 |
| DSH 隔离 | client 使用独立的 `DSH_HOME`（默认 `<runDir>/AF_DSH_HOME`），不得指向用户 `~/.dsh`；不修改 DSH 本体。 |

## 3. 对外接口面

### 3.1 执行面：调度器契约 v3

调度器是契约权威。完整字段、错误码、容量与超时见 [`contracts/executor-http-v3.md`](contracts/executor-http-v3.md)。

| 契约面 | 操作 | 目的 |
|---|---|---|
| `P-01` 取任务 | `POST /api/v1/executor/poll` | 长轮询领取任务；上报 `running[]`、`finished[]`、`archivedRuns[]`；接收 `stop`、`cancelInstances`、`archiveRequests`。 |
| `P-02` 交结果 | `POST /api/v1/executor/tasks/{taskId}/result` | 提交 `TaskResult`；同一 `taskId` 首份结果为准；`usage` 加法可选字段（`cacheReadTokens`/`cacheWriteTokens`/`totalTokens`，原 `inputTokens`/`outputTokens` 语义不变，见 `executor-http-v3` §11.12 与 `dashboard-stats-v1` §2）。 |
| `P-03` 技能包 | `GET /api/v1/executor/skill-packages/{packageId}` | 获取技能 zip；支持 `If-None-Match`，304 命中缓存。 |
| `P-04` 会话日志 | `POST /api/v1/executor/tasks/{taskId}/session-log?attempt=n` | 上传该次尝试的 gzip JSONL 会话事件流；允许 0 行；必须先于结果。 |
| `P-05` 运行归档 | `POST /api/v1/executor/runs/{runId}/archive` | 上传 task-space 的 tar.gz；后台执行，不阻塞 poll。 |
| `EXE-06` 列出初始资料 | `GET /api/v1/executor/runs/{runId}/inputs` | 列出本 run 的初始资料（图片与通用附件，`mediaType` 7 类闭集）。 |
| `EXE-07` 下载初始资料 | `GET /api/v1/executor/runs/{runId}/inputs/{inputId}` | 下载单张初始资料（图片或通用附件）；client 校验大小与 SHA-256 后保留扩展名写入 task-space（不执行/不解压）。 |

`poll` 通过 `X-Executor-Capabilities` 声明能力：固定前缀 `run-inputs,run-input-attachments`（后者表示可接收非图片初始资料/通用附件）；观测 HTTP 启动后追加 `file-preview-images` 与 `subagent-observability`，工作区文件面开启且 HTTP 启动成功后追加 `workspace-files`（去重后顺序固定）。协议头为 `X-Executor-Protocol: 3`。开发期调度器关闭鉴权时，client 可以用稳定的 `X-Client-Id` 自报身份；生产使用 Bearer token。

### 3.2 CLI 操作面

| 命令 | 用途 |
|---|---|
| `serve` | 常驻注册、领取、执行、上报与归档。 |
| `run --request <file>` | 用本地 TaskRequest 单次执行；stdout 只输出 `TaskResult` JSON。 |
| `doctor` | 不依赖调度器的本地自检：配置、DSH、凭据、工作区、残留与信号服务。 |
| `signals` | 查看某个任务最近的信号与结果状态。 |
| `version` | 打印 client 版本、ACP 协议与 DSH 基线。 |

`run` 得到非成功任务结果时退出 `1`；用法/配置错误为 `2`；鉴权或协议不兼容为 `3`；DSH/运行时错误为 `4`；工作区或资产错误为 `5`；调度器不可达为 `6`；SIGINT/SIGTERM 为 `130`/`143`。配置与状态路径在启动时一次性解析、校验并冻结，不做热加载。

### 3.3 只读观测面

`CMP-observer` 在 `/api/v1/observability` 提供 `O-01`–`O-12`，全部为 `GET`/SSE：

| 类别 | 端点 | 用途 |
|---|---|---|
| 健康 | `O-01` | 存活、版本、计数与能力开关。 |
| attempt | `O-02`–`O-05` | attempt 列表/详情、规范化日志、日志 SSE。 |
| session | `O-06`–`O-08`、`O-11` | session 元数据、事件分页、原始 zstd 归档、运行中富事件 SSE。 |
| 运行文件 | `O-09`、`O-10`、`O-12` | run 内文件列表、文本读取、图片原始字节。 |

消费方（调度器、UI 经调度器产品 API、运维）按需拉取或订阅，client 不推进度。默认只监听 `127.0.0.1:17890`；非 loopback 绑定必须配置 token；`raw_enabled` 可关闭原始会话内容。数据和保留策略由 `CMP-observability` 管理。字段与错误码以 [`contracts/client-observability-v1.md`](contracts/client-observability-v1.md) 为准。

### 3.4 工作区文件面

同一个观测 HTTP 服务在 `/api/v1/observability/workspace/*` 承载 `W-01`–`W-04`：列目录、读文本、创建一级目录、读图片。复用观测服务的地址、Bearer 鉴权与错误信封。

- 默认关闭，只有 `[observability.http].workspace_files_enabled = true` 且观测 HTTP 启动成功时才启用并声明能力。
- `CMP-workspace-files` 负责按**任意绝对路径**执行文件操作；没有根目录白名单，可访问范围等于运行用户的权限。
- 只读操作之外只支持创建一级空目录；不提供写文件、删除、上传或下载。
- 图片读取支持六种白名单格式（PNG/JPEG/GIF/WebP/BMP/AVIF），上限 8 MiB，按魔数识别；`O-12` 与 `W-04` 共用该规则。

契约见 [`contracts/client-workspace-files-v1.md`](contracts/client-workspace-files-v1.md)。

### 3.5 结构化信号与续跑

任务可以在 `TaskRequest` 中携带 `resultSignal`、`confirmation` 等信号契约。`CMP-signal` 在 attempt 级别准备信号目录与 stdio MCP server，一个 attempt 一个 server、每个契约一个工具：

- `review_verdict`：review 节点的结构化判决；
- `confirmation_request`：执行中的临时确认点。

client 采集到的合法信号只伴随 `status=succeeded` 的 `TaskResult.signals` 回传；失败、超时和取消不带信号。确认点不是阻塞：调度器用同一 `taskId` 的新 attempt 下发 `resumeSessionId`，client 通过 `session/resume` 继续同一 session。缺省 `resumeSessionId` 即新建 session；回退重入按节点配置重置上下文时编排侧也省略该字段，client 走普通新建 session 路径（无额外分支、不清空 task-space）。信号契约细节见 [`contracts/executor-http-v3.md`](contracts/executor-http-v3.md) 的 `C-13`/`C-15`。

## 4. 组件与分层

### 4.1 组件

所有组件规格均为现行（`active`）。

| 层 | 组件 | 职责 | 规格 |
|---|---|---|---|
| L2 | `CMP-cli` | 命令、配置、`serve` 循环、组合根、信号与退出码。 | [`CMP-cli`](components/CMP-cli/spec.md) |
| L1b | `CMP-executor` | 任务尝试状态机、端口定义、取消与超时、技能刷新、日志与结果时序。 | [`CMP-executor`](components/CMP-executor/spec.md) |
| L1a | `CMP-result` | `TaskResult` 组装、错误分类、截断（纯策略）。 | [`CMP-result`](components/CMP-result/spec.md) |
| L0 | `CMP-gateway` | 调度器 HTTP 契约、长轮询、鉴权、协议协商与错误归一。 | [`CMP-gateway`](components/CMP-gateway/spec.md) |
| L0 | `CMP-runtime` | DSH 进程、实例 profile、ACP session、取消与进程回收。 | [`CMP-runtime`](components/CMP-runtime/spec.md) |
| L0 | `CMP-workspace` | 容器校验、task-space、路径约束、初始资料写入与归档打包。 | [`CMP-workspace`](components/CMP-workspace/spec.md) |
| L0 | `CMP-assets` | 技能包获取/校验、原子替换、缓存与失效。 | [`CMP-assets`](components/CMP-assets/spec.md) |
| L0 | `CMP-store` | journal、孤儿记录、run 注册表与会话日志持久化。 | [`CMP-store`](components/CMP-store/spec.md) |
| L0 | `CMP-signal` | per-attempt 信号目录、MCP server 预检/采集/清理。 | [`CMP-signal`](components/CMP-signal/spec.md) |
| L0 | `CMP-observability` | 结构化日志、脱敏、attempt/session 事件存储、doctor 渲染。 | [`CMP-observability`](components/CMP-observability/spec.md) |
| L0 | `CMP-observer` | 观测 HTTP、SSE、运行文件查询与工作区文件面路由。 | [`CMP-observer`](components/CMP-observer/spec.md) |
| L0 | `CMP-workspace-files` | 任意绝对路径的列目录、读文本、读图片、建一级目录。 | [`CMP-workspace-files`](components/CMP-workspace-files/spec.md) |

### 4.2 端口与跨组件契约

端口全部由 `CMP-executor` 定义（标注者除外），L0 实现，经组合根注入；`CMP-executor` 不直接依赖调度器、文件系统或 DSH 的具体实现。

| 端口 | 实现方 | 用途 |
|---|---|---|
| `SchedulerPort` | `CMP-gateway` | `poll`、结果、技能包、会话日志、归档 |
| `RunInputPort` | `CMP-gateway` | 初始资料列表与下载 |
| `RuntimePort` | `CMP-runtime` | 实例、session、prompt、取消、关闭 |
| `TokenUsagePort` | `CMP-runtime`（`DshSessionUsageReader`） | prompt 前 `snapshot` / prompt 后 `collect` 主会话本次 attempt token 用量；只读 DSH 日志/投影缓存，异常降级 `null`；`dashboard-stats-v1` §2.2 |
| `WorkspacePort` | `CMP-workspace` | 容器校验、task-space、路径、打包、输入写入 |
| `AssetPort` | `CMP-assets` | 技能集安装与 digest |
| `JournalPort` | `CMP-store` | 任务状态、结果、孤儿记录 |
| `ObservationPort` | `CMP-observability` / `CMP-observer` 的 recorder | attempt/session 事件与 raw 归档 |
| `RunRegistryPort` | `CMP-store` | run → workspace/task-space |
| `SignalPort` | `CMP-signal` | 信号目录、预检、采集与清理 |
| `WorkspaceFilesPort` | `CMP-workspace-files`（由 `CMP-observer` 定义） | 工作区文件面 `W-01`–`W-04` |

依赖方向是 `L2 → L1 → 端口 ← L0`，L0 之间不横向调用。组件之间不共享可变状态、不互相读存储；跨组件数据只走端口。额外禁止边：

- `CMP-result` 不依赖任何端口或适配器（只共用无端口纯函数 `shared/usage.ts`）；
- 共享只读解析/校验模块：`shared/dsh-session-log.ts`（DSH v4 会话日志只读解析，原 `observer/subagent-reader.ts` 迁移并保留 re-export 兼容入口）、`shared/json-record.ts`（解析收窄工具，observer 原导出保留）、`shared/usage.ts`（`TASK_USAGE_FIELDS`/`asTokenCount`/`sanitizeUsage`，runtime 归一与 result 组装共用）；位于 `shared/` 不依赖端口/页面，运行期采集与观测面子代理读取共享同一只读解析器，避免 L0 横向依赖与重复实现；
- `CMP-runtime` 不依赖 workspace/assets/gateway；`CMP-gateway` 不依赖 runtime/workspace/assets；`CMP-assets` 不依赖 gateway；
- L0 的 `*Admin` 管理面只允许 CLI 调用；
- 组合根 `CMP-cli` 是唯一可以同时依赖 L0 具体实现的地方。

### 4.3 需求、场景与验证入口

- 需求：[`REQ-0001`](../requirements/REQ-0001-acp-dsh-home-config.md)（独立的 DSH_HOME 配置）、[`REQ-0002`](../requirements/REQ-0002-execution-reliability.md)（执行稳定性与可靠性）。
- 场景：[`SCN-0002` 配置 client 并完成自检](scenarios/execution-plane/run-preparation/configure-and-self-check/scenario.md)、[`SCN-0001` 执行节点并回传结果](scenarios/execution-plane/node-execution/execute-node-and-report/scenario.md)。
- 用例到测试文件的映射：[`test-matrix.md`](test-matrix.md)。
- 门禁：`bun run check`（typecheck、测试、文档索引与质量门禁）。

## 5. 主流程

1. **领取**：`poll` 长轮询返回 `tasks[]`；client 先把任务登记为 in-flight，再发起下一轮 `poll`。
2. **准备 task-space**：校验 `taskSpacePath` 位于 `workspacePath` 之下并创建目录；若任务带 `runId`，经 `EXE-06/07` 拉取初始资料（图片与通用附件）并校验大小/摘要后写入 `<task-space>/inputs/`（保留扩展名、0400，不执行/不解压）。
3. **准备实例**：`CMP-workspace` 校验预置容器；`CMP-runtime` 确保实例 DSH 进程可用。
4. **建立 session**：`resumeSessionId` 缺省时调用 `session/new`（普通尝试与回退重入重置上下文均如此），cwd 固定为容器根；存在时用 `session/resume` 复用指定 session。
5. **刷技能**：`CMP-assets` 拉取并校验技能包，按技能名归位后原子替换容器根 `.dsh/skills`；同 digest 短路，失败回滚且不 prompt。
6. **执行**：prompt 前记录 token 采集基线（`TokenUsagePort.snapshot`，未注入时跳过）；下发 prompt，消费 ACP 事件；强制执行 `timeoutMs` 与可选的 idle 看门狗；事件按尝试持久化；prompt 结束后（成功/失败/取消/超时路径）调用 `TokenUsagePort.collect` 提取本次 attempt 主会话新增 token 用量（异常/无数据降级 `null`，不改变任务结果/状态/关闭时序；不含子代理、续跑不重复累计）。
7. **结算**：`CMP-result` 组装 `TaskResult`（若采集到非空 usage 覆盖 `outcome.usage`，并统一 `sanitizeUsage` 过滤非法/未知字段）；结果先写入 journal 为 `settled`，再确保会话日志已上传，然后调用 `reportResult`。`accepted=true` 后记 `reported`；未确认前留在 `finished[]`，重启后继续补报。
8. **归档**：`poll` 的 `archiveRequests` 转为后台任务：打包 task-space 为 tar.gz 并上传，不阻塞 poll；已归档的 run 写入 `archivedRuns[]`。
9. **收尾**：关闭 session。实例进程可留给后续任务；`stop` 时停止领取、跑完手上任务后退出；`cancelInstances` 立即中止对应实例的在跑任务。

技能安装、容器校验或 DSH 启动失败都按任务失败上报，不降级执行。

## 6. 关键不变量

1. **at-least-once**：同一 `taskId` 可能被执行多次；调度器以第一份被接受的结果为准，client 不承诺 exactly-once。
2. 普通任务每次尝试一个 session；只有携带 `resumeSessionId` 的续跑才复用指定 session。缺省 `resumeSessionId` 即新建 session（含回退重入按节点配置重置上下文的节点任务，client 无额外分支）。
3. 先装技能再 prompt；技能刷新是整组替换而不是叠加；失败不留下半套。
4. 同一容器上并发任务由调度器保证使用同一技能集 digest；client 只保证同容器安装临界区串行。
5. 结果先落 journal（`settled`）再上报；未 accepted 前一直保留在 `finished[]`。
6. 取消是实例级：`cancelInstances` 命中该实例全部在跑任务，结果报 `cancelled`。
7. 会话日志必须先于结果上传；允许 0 行日志；日志上传 `413` 转为空日志并把任务结算为 `session_log_too_large`。
8. task-space 必须位于工作区内；任务读写限制在 task-space 与工作区内；初始资料只写入 `<task-space>/inputs/`。
9. 容器根由准备阶段提供。它可以是 git 仓库或超级项目，也可以在任何仓库之外，但必须满足 `findProjectRoot(容器根) === 容器根`；client 不 clone、不 checkout、不执行 git 命令。
10. 工作区默认保留；回收由运维按 `instanceId` 处理。
11. `poll` 的 `running[]` 必须包含全部在跑任务；`finished[]` 必须包含全部「有结果未确认」任务；`archivedRuns[]` 必须覆盖已归档的 run。
12. `stop` 后停止领取，跑完手上任务后退出 0；第二次信号强杀。
13. 任务超时只终止该任务：`session/cancel` → `session/close`；同实例无其它 session 时才回收进程组，避免连带杀死并发任务。
14. 信号只随 `status=succeeded` 的结果回传；失败、超时和取消不带信号。
15. token 用量采集只读本机 DSH 数据、不影响任务状态/结果/信号/关闭/推进；无数据/解析失败/旧日志降级 `usage=null`（或保留旧 ACP `outcome.usage`），不估算/不编造；只计主会话本次 attempt 新增，不含子代理内部消耗、续跑不重复累计；`TaskResult.usage` 旧 `inputTokens`/`outputTokens`/`null` 语义不变，新可选字段非法值被过滤且不导致错误。

## 7. 数据所有权

| 数据/状态 | 唯一写入口 | 一致性/保留 |
|---|---|---|
| 工作区容器与任务产物 | `CMP-workspace` | 本地强一致；默认保留。 |
| task-space / 输入资料 / 归档包 | `CMP-workspace` | 只建目录、原子写入；归档包是临时文件。 |
| 技能缓存与落地 | `CMP-assets` | 原子替换；digest 幂等；缓存可失效。 |
| DSH 进程 / session | `CMP-runtime` | 一实例一进程；session 关闭后归档原始事件。 |
| `DSH_HOME` | CLI 创建并校验；`CMP-runtime` 写入 | 不指向 `~/.dsh`；独立于用户 DSH。 |
| 主会话 token 用量（DSH 会话日志/投影缓存） | 本机 DSH 写入；`CMP-runtime#DshSessionUsageReader` 只读 | 采集基线/当次结果不落库、不缓存；只读主会话日志/投影缓存，失败降级 `null`；采集值随 `TaskResult.usage`（新可选字段）进入 journal/上报，由调度器持久化与聚合。 |
| `<stateRoot>/journal.jsonl`、`orphans/` | `CMP-store` | 追加写；崩溃可从 journal 重建。 |
| `<stateRoot>/session-logs/` | `CMP-store` | 按 `taskId + attempt` 保存待上传的原始行。 |
| `<stateRoot>/runs/` | `CMP-store` | run → workspace/task-space 的注册表。 |
| `<stateRoot>/cache/` | `CMP-assets` | 技能包缓存；可失效。 |
| `<stateRoot>/logs/` | `CMP-observability` | 结构化日志与轮转。 |
| `<stateRoot>/observability/` | `CMP-observability` | attempt/session 事件与 raw 归档；按保留策略清理。 |
| `<stateRoot>/signals/<taskId>/<attempt>/` | `CMP-signal` | 按保留期清理；不进归档。 |
| 任务在跑/已结算状态 | `CMP-executor` | 运行期状态；可从 journal 重建。 |
| 结果确认（`accepted`） | 调度器 | client 只记本地 `reported`；未确认结果保留到 accepted。 |
| 配置 | `CMP-cli` | 启动校验、冻结；运行期不变。 |

规则：每份共享数据只有一个写入口；client 本地记录只用于恢复与补报，不构成第二真相；结果归属以 `taskId` 为准。观测与工作区文件面不持有 client 状态。

## 8. 工作区与技能可见性

```text
<workspace>/                    ← 容器根：技能根、session cwd；可为 git 超级项目根
├── .git/ (.gitmodules)         ← 可选：超级项目
├── .dsh/skills/                ← 当前任务的技能集（替换式刷新）
│   └── <name>/SKILL.md
├── repo-a/    (.git)           ← 准备阶段预置的代码/文档容器
└── uumail/    (.git)           ← 子模块；未初始化时 doctor warn，不阻断任务
```

- 工作区由准备阶段预置，`TaskRequest.workspacePath` 带容器路径；仓库清单由目录本身表达。
- 容器根可以是 git 超级项目，也可以在任意仓库之外；但不能位于另一个仓库内部。
- `.git` 可以是目录或文件（worktree、submodule 指针）；子模块由人或节点自行初始化。
- DSH 的项目根取 `cwd` 向上最近的 `.git`，因此 session 的 `cwd` 必须是容器根。
- 技能可见性：实例 profile 保留 `includeDefaultRoots: true`，把 `dshHome`、`agentsHome`、`bundledSkillDir` 指向三个真实空目录，**屏蔽全局技能根，保留项目 `.dsh` 与 `.agents`**。同名时 `.dsh` 优先。
- 不要通过 `DSH_HOME` 环境变量关闭技能，它同时影响 settings、credentials 等插件。

## 9. 控制信号

- 通道只有 `poll` 响应中的 `stop`、`cancelInstances[]`、`archiveRequests[]`；没有独立控制端点，也没有 WebSocket。
- `stop`：停止领取，跑完手上任务后退出 0。
- `cancelInstances[]`：中止这些实例的全部在跑任务并上报 `cancelled`；同批中属于这些实例的新任务不执行。
- `archiveRequests[]`：按 `runId` 后台归档对应 task-space，已完成的上报 `archivedRuns[]`。
- 这些都是**电平信号**：调度器持续下发，直到 client 在 `poll` 中反映对应状态。
- 没有 `pause`/`resume`、`seq`/`ackSeq` 或补发。权限请求仍由 client 本地策略裁决，不经过该通道。

## 10. 失败与恢复

- **重复派发**：`finished[]` 让调度器不重发已有结果的任务；同一 `taskId` 以首份结果为准。
- **poll 响应丢失**：任务未登记即视为未收到，调度器下一轮可重发，不需要客户端幂等键。
- **结果上报失败**：保留 `settled` 结果，重试传输并继续在 `finished[]` 中上报；重启后补报。
- **会话日志失败**：日志必须先于结果；旧服务端 404 后不再重试；413 转为空日志并把任务结算为 `session_log_too_large`。
- **超时/卡死**：`timeoutMs` 到点取消并上报 `timeout`；可选 idle 看门狗上报 `idle_timeout`；是否重派由调度器决定。
- **client 崩溃**：重启清理孤儿进程组；`settled` 结果补报；`received`/`running` 直接丢弃并等待调度器重派。
- **调度器不可达**：退避重试；达到阈值退出 6；401 或协议不兼容时停止并退出 3。
- **归档失败**：只影响归档，不阻塞 poll 与任务结果；调度器继续下发 `archiveRequests` 直至完成或放弃。
- client 不自动重跑任务；重试归属调度器。

## 11. 不做

- 不做编排决策（下一节点、评审、分支、fan-out 拆分、回退）。
- 不读调度器数据库，不修改 DSH，不做界面，不做跨 client 迁移。
- 不提供本地**控制面** HTTP/IPC 服务；观测与工作区文件面是独立受控的入站面，不承接任务控制。
- 不上传任务明确规定之外的工作区内容；跨边界上传只有结果、会话日志与 task-space 归档。
- 不保证 exactly-once；不自动重跑；不承诺跨平台（当前以 macOS/Linux 为验证目标）。

## 12. 运行约束

- 配置在启动时从 CLI 参数、环境变量与 `<runDir>/.config` 合并，校验后冻结；相对路径以 `<runDir>` 为基准，不做 `~` 展开。
- `DSH_HOME` 默认 `<runDir>/AF_DSH_HOME`，不得等于或位于 `~/.dsh` 下；`stateRoot` 默认 `<runDir>/.agent-flow-client`，不可写时退出 4，不静默回退。
- 执行前需要模型端点与凭据，由运行环境提供（`AF_LLM_BASE_URL`、`HUNDSUN_PUBLIC_API_KEY` 等）；端点不进仓库。
- 观测 HTTP 默认开启，监听 `127.0.0.1:17890`；非 loopback 必须有 token。工作区文件面默认关闭。
- 所有配置键、来源与取值范围以 [`CMP-cli` 组件规格](components/CMP-cli/spec.md) 为准。
