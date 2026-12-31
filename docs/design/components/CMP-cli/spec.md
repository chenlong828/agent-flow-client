---
layer: design
module: execution-plane
component: CMP-cli
status: active
updated: 2026-12-31
---

# CMP-cli 组件规格

> 状态：`active`（executor contract v2，2026-11-10）。命令面、配置、`run`、`doctor`、`serve` 单 poll 循环与退出码已实现；真实调度器联调待调度器侧。
>
> 上游：`docs/design/architecture.md` §3、§4、§10；`SCN-0002`；`REQ-0001`；`REQ-0002` R-04/R-09/R-10；配置键清单见 OQ-014。

## 1. 职责与边界

- **单元 / 层 / 类型**：组件；L2 整合；业务入口 + 组合根。
- **业务价值**：把操作者的运行意图变成一次 `serve` 循环、一次本地 `run` 或一次 `doctor`；没有它，client 无法被启动，L0 实现也无处装配。
- **负责 X**：
  - 命令解析与帮助；
  - 配置加载、优先级、校验、冻结；
  - `serve` 循环：注册、心跳、领取、容量、实例生命周期、控制事件分派；
  - `run` 单次：本地 `NodeRequest` → 内核 → stdout；
  - `doctor` 编排：收集检查项、聚合结论、退出码；
  - 组合根：读取配置、选择实现、注入依赖；
  - 信号与退出码。
- **不负责 Y**：
  - 节点执行顺序与状态机（`CMP-executor`）；
  - HTTP/ACP/文件/解压细节（L0）；
  - 结果语义（`CMP-result`）；
  - 编排决策。
- **变化轴**：命令与部署形态、并发模型、配置键。
- **删除测试**：删掉后没有启动入口，复杂度会集中到宿主机脚本——真边界。

## 2. 内部功能

### 2.1 命令面

```text
agent-flow-client serve   [--config <path>] [--state-root <path>] [--log-level <level>] [--permission deny|allow]
agent-flow-client run     --request <file> [--config <path>] [--state-root <path>] [--permission deny|allow]
agent-flow-client doctor  [--config <path>] [--workspace <path>] [--json]
agent-flow-client version [--json]
agent-flow-client --help
```

- `serve`：常驻；注册 + 心跳长轮询 + 领取 + 执行；SIGINT/SIGTERM 优雅停。
- 容量只有一个来源：配置 `capacity.maxInstances`（OQ-014 冻结键名）。不提供 `--concurrency`，避免 flag 与配置两个来源（`AH-01`）。
- `run`：单次；不接调度器；用本地 `TaskRequest` 驱动同一执行内核；stdout 只输出 `TaskResult` JSON。
- `doctor`：本地检查，不依赖调度器；S0 不检查网络。
- `version`：client 版本、ACP 协议版本、DSH 基线版本。
- `--permission`：ACP 权限请求的本地策略；默认 `deny`，S0 本地调试可显式 `allow`。键名与是否进 `.config` 待 OQ-014。

### 2.2 运行目录 `<runDir>`

- 打包态：`dirname(process.execPath)`（可执行文件所在目录）。
- 源码态：`process.execPath` 是 `bun`/`node` 时，从 `import.meta.dir` 向上找最近的 `package.json` 所在目录；找不到则退出 2。
- **不使用** `process.cwd()`；不从解释器安装目录推导。
- `.config` 与默认 `AF_DSH_HOME` 都以 `<runDir>` 为基准。

### 2.3 配置加载

```ts
type AppConfig = Readonly<{
  runDir: string;
  acp: {
    dshHome: string;
    dshHomeSource: "env" | "config" | "default";
    permission: "deny" | "allow";
  };
  state: { root: string; source: "cli" | "config" | "default" };
  logging: { level: LogLevel; source: "cli" | "config" | "default" };
  capacity: { maxInstances: number; source: "config" | "default" };
  // S1 起：scheduler.url / retention；键名沿用本表
}>;
```

**配置键（v1 冻结，`OQ-014`）**：

| 段 | 键 | 类型/范围 | 默认 | 覆盖方式 |
|---|---|---|---|---|
| `[acp]` | `dsh_home` | string，绝对或相对 `<runDir>` | `<runDir>/AF_DSH_HOME` | `DSH_HOME` > 配置 |
| `[acp]` | `permission` | `deny` / `allow` | `deny` | `--permission` > 配置 |
| `[state]` | `root` | string，相对 `<runDir>` 解析 | `<runDir>/.agent-flow-client` | `--state-root` > 配置 |
| `[logging]` | `level` | `debug` / `info` / `warn` / `error` | `info` | `--log-level` > 配置 |
| `[capacity]` | `max_concurrent` | integer 1..64 | `4` | 仅配置 |
| `[executor]` | `idle_timeout_ms` | integer ≥0，0=关闭 | `0` | 仅配置 |
| `[scheduler]` | `url` | string，S1 使用 | 无 | 仅配置（S1） |
| `[scheduler]` | `token` | string | 无 | `AF_SCHEDULER_TOKEN` > 配置 |
| `[scheduler]` | `client_id` | string，1–64 个不含空白/控制字符的稳定值 | 本机 `hostname()` | `AF_CLIENT_ID` > 配置 > `hostname()` |
| `[scheduler]` | `allow_unauthenticated` | boolean，默认 `false` | `false` | 仅配置 |
| `[scheduler]` | `allow_insecure_http` | boolean，默认 `false`（受控内网显式开启非 loopback HTTP；不豁免 token） | `false` | 仅配置 |
| `[scheduler.proxy]` | 可选表：`enabled`/`type`/`host`/`port`/`username`/`password`（见下方「调度器代理」） | 代理对象或 `null`（直连） | 缺省/`enabled = false`/空表直连 | 仅配置（无 `AF_*` 代理覆盖；不读 `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY`/`NO_PROXY`） |

开发期自报身份（`[scheduler].client_id`，2026-11-12）：

- 取值优先级：`AF_CLIENT_ID` > `[scheduler].client_id` > `hostname()`；来源记入 `scheduler.clientIdSource`，`doctor` 展示。
- 形状校验与服务端同一正则（`^[^\s\u0000-\u001f\u007f]{1,64}$`），空/全空白/超长/含空白 → **退出 2**（`config_invalid`），不回退 hostname。
- 必须跨重启稳定：不用 PID、时间戳、随机串；换机或重装才换值。
- `clientAddress` 取本机 `hostname()`，作为 `X-Client-Address` 仅供服务端展示，不可配置。
- `allow_unauthenticated = true` 时放开「非 loopback + 无 token」校验，改由 `X-Client-Id` 自报身份；默认 `false`（生产回补时保持关闭，不改代码）。
- 客户端不持久化服务端回写的身份；`clientId`/token 的权威仍在服务端。

优先级（高 → 低）：**CLI flag > 环境变量（`DSH_HOME`、`AF_SCHEDULER_URL`、`AF_SCHEDULER_TOKEN`、`AF_CLIENT_ID`）> `<runDir>/.config` > 默认值**；env 覆盖同样走 token/loopback 校验，不能绕过安全规则。`capacity.max_concurrent` 只能来自配置，不提供 flag（`AH-01`）。`[scheduler.proxy]` 仅来自配置文件（无 `AF_*`/环境变量覆盖，不读取代理环境变量），`[scheduler].url` 为空时仍解析并校验该表（非法即退出 2）。

`stateRoot` 默认选 `<runDir>/.agent-flow-client`：与 `REQ-0001` 的 `AF_DSH_HOME` 同一基准，不引入平台状态目录。运行目录不可写时**不静默回退**：退出 4（`state_root_unwritable`），提示用 `--state-root` 覆盖；`doctor` 报生效值。这是 `AH-02` 的收口。

规则：

- `.config` 为 TOML、UTF-8；用 Bun 内置 `Bun.TOML.parse`（不新增依赖）。
- 文件不存在 → 按默认值，不是错误。
- TOML 语法错误、`[acp].dsh_home` 非字符串、空/全空白 → **退出 2**，不回退默认。
- 未知键忽略并记 debug 日志；不做热加载。
- 空字符串环境变量按未设置处理。
- 相对路径按 `<runDir>` 解析，统一 `path.resolve` 为绝对路径；不做 `~` 展开。
- 解析出的 home 等于或位于 `~/.dsh` 之下 → **退出 2**（配置错误）。
- 目录不存在 → 以 `0700` 创建；已存在 → 必须是目录且可写；失败 **退出 4**（运行时目录错误）。
- 启动日志记录最终路径与来源（`env`/`config`/`default`），不打印配置内容或凭据。
- 加载后 `Object.freeze` 快照；运行期不重读。
- `DSH_HOME` 由 CLI 创建并校验 `0700`、拒绝 `~/.dsh`；运行期不删；实例终结由 `CMP-runtime.shutdownInstance` 删除。

### 2.4 `serve` 循环（v3 单 poll 循环）

1. 加载配置、组合根装配；清理孤儿；把 journal 中 `settled` 结果放入 `finished`。
2. 常驻 `poll`：请求带 `capacity.free = maxConcurrent - running.length`、`running[]`、`finished[]`、`archivedRuns[]`；服务端挂起 30s，客户端 40s 超时；响应里的 `archiveRequests` 转后台归档，不阻塞 poll。
3. 收到 `tasks[]`：先登记 in-flight，再发起下一次 poll；对每个任务启动执行。
4. 执行：`executor.executeTask`（容器 → 实例 → session → 技能 → prompt → 结果落盘）。
5. 结果：先落 journal `settled`，进 `finished[]`；`reportResult` 之前先确保 `P-04` 日志已上传（无事件传 0 行；`413` 转空日志 + `failed(session_log_too_large)`）；`accepted=true` 后记 `reported` 并移出，同时清理本地日志；`accepted=false` 丢弃。
6. `finished[]` 每轮 poll 都会重报；上报失败保留，直到 accepted。
7. `stop: true`：停止领取，跑完手上任务后退出 0。
8. `cancelInstances`：中止这些实例全部在跑任务，结果 `cancelled`；同批任务中属于这些实例的条目丢弃。
9. 退出：`401`/协议不匹配退出 3；持续不可达退出 6；SIGINT/SIGTERM 130/143；第二次信号强杀。

- 没有 register/heartbeat/claim/renew/bindSession/cleanupAcks/run_superseded。
- poll 与执行不共享锁；prompt 长等不阻塞 poll（独立任务）。

### 2.5 `run` 单次

1. 读取 `--request <file>` JSON，最小校验 `attemptId` / `instanceId` / `workspacePath` / `prompt` / `skillSet`；非法退出 2。
2. 用 `LocalScheduler` 实现 `SchedulerPort`：`poll` 只返回一次本地任务；`reportResult` 捕获结果；不产生调度器 I/O；技能集内联在任务里。
3. 调用 `executor.executeTask`；stdout 输出一份 `TaskResult` JSON；日志只走 stderr。
4. 退出码：结果 `succeeded` → 0；`failed` / `cancelled` / `timeout` → 1；配置/用法 2；运行时 4；工作区/资产 5。

`run` 启动时同样执行恢复：清孤儿（`store` + `runtime`）、把未收口 attempt 标记 `abandoned`，然后才执行新请求。

`LocalSchedulerAdapter` 是组合根的本地适配器，不是新组件；`run` 与 `serve` 共用同一执行内核。

### 2.6 `doctor`

- 收集检查项（由各 L0 暴露的 `diagnose()` 提供，CLI 编排）：
  - 配置：home 来源、绝对路径、不是 `~/.dsh`、存在/可写、权限；
  - DSH：二进制定位、版本、与基线兼容；
  - 凭据：`DEEPSEEK_API_KEY` 或 `.credentials.yaml` 是否存在（只显示“已配置/未配置”）；
  - 工作区（传 `--workspace` 时）：容器布局（`layout=superproject|container`）、`findProjectRoot(容器根) === 容器根`、可写、未初始化子模块告警（warn，不阻断）；
  - 残留：journal 未收口 attempt、实例锁、孤儿进程、残留 session；
  - 调度器连通性（S1；S0 标 `none`）；
  - 调度器身份（开发期）：`scheduler.client_id` 报生效值与来源（env/config/hostname）、非法值 fail；`scheduler.identity` 在无 token 时 warn「以 `X-Client-Id` 自报身份（开发期），服务端 `EXECUTOR_AUTH=on` 时会返回 401」；`scheduler.insecure_http` 对非 loopback 明文 HTTP 报 warn（详见下方「受控内网 HTTP（2026-12-29）」）。
- 输出：人类可读表格或 `--json`；生效配置脱敏。
- 退出码按阻塞项：配置 2、版本/鉴权 3、DSH/运行时 4、工作区/资产 5；全部通过 0（可有非阻塞警告）。
- `doctor` 不启动执行、不注册调度器、不改配置。

### 2.7 组合根

装配顺序：

```
config → observability → store → workspace → assets → runtime → gateway
      → executor（注入 result + 5 端口）→ CLI 命令
```

- 只有组合根 import L0 具体实现；`serve` 注入 gateway（同时作为 `SchedulerPort` 与 `RunInputPort`）；`run` 注入 `LocalSchedulerAdapter`，不注入 `RunInputPort`（手工任务没有执行面，跳过初始资料种子）。
- `serve` 组合根向 `setupObserver` 注入 `dshHome: config.acp.dshHome` 与 `sessionActive: (sid) => runtime.hasActiveSession(sid)`（runtime 晚于 observer 创建，以延迟引用解析；不改变执行/记录语义与装配顺序）。
- 模块内部禁止用环境变量挑选实现；配置在组合根读取、校验、类型化后传入。
- 测试通过测试组合根或桩端口注入。

### 2.8 信号与退出码

| 码 | 含义 |
|---|---|
| `0` | 成功；或 `doctor` 全绿 |
| `1` | `run` 产生了非成功 `TaskResult`（failed/cancelled/timeout） |
| `2` | 用法/配置错误（含非法 TOML、空值、指向 `~/.dsh`） |
| `3` | 鉴权或版本不兼容 |
| `4` | DSH/运行时失败（含 home 不可创建/不可写） |
| `5` | 工作区或资产失败 |
| `6` | 调度器不可达（持续重试后） |
| `130` | SIGINT 优雅退出 |
| `143` | SIGTERM 优雅退出 |

- 第二次信号：强杀进程组，记录未收口 attempt，以同一信号码退出。
- 退出码是 CLI 契约；组件错误码到退出码的映射在组合根完成。

## 3. 契约

### 3.1 CLI 操作面

- **签名**：进程入口 `main(argv, env, stdio) → Promise<number>`。
- **前置**：无。
- **后置**：按命令产生 stdout/stderr 与退出码；`run` 的 stdout 必须是单个可解析的 `TaskResult` JSON；日志不混入 stdout。
- **不变量**：配置启动时一次加载并冻结；`serve` 与 `run` 共用执行内核；`doctor` 不依赖网络（S0）。
- **错误模式**：配置错误 2、鉴权/版本 3、运行时 4、工作区/资产 5、调度器不可达 6、不静默回退。

### 3.2 对 `CMP-executor` 的调用

- 只调用 `executeTask`、`cancelInstance`、`cancelAll`、`snapshotRunning`、`shutdownInstances`；结果上报与 `accepted` 确认由 CLI 负责。
- 不直接调用 L0 组件完成执行；L0 只在组合根与 `doctor` 编排中出现。
- `serve` 不解释 `TaskResult` 业务含义；`run` 原样输出。

### 3.3 契约卡：配置快照

- **签名**：`loadConfig(runDir, env, fileReader) → AppConfig`。
- **前置**：`runDir` 已解析。
- **后置**：返回冻结的绝对路径配置；home 目录已确保存在且可写。
- **不变量**：env > config > default；空 env 视为未设置；非法输入不回退。
- **错误模式**：`config_invalid`（2）、`home_forbidden`（2）、`home_unwritable` / `home_create_failed`（4）。

## 4. 依赖与分层

| 依赖 | 契约 | 说明 |
|---|---|---|
| `CMP-executor` | `executeNode` / `cancelInstance` / `recover` | 唯一执行入口 |
| `SchedulerPort` | 6 个方法 | `serve` 用 lease 组；`run` 用本地适配器 |
| `CMP-store` | `JournalPort` | 启动恢复、锁、flush |
| `CMP-runtime` / `CMP-workspace` / `CMP-assets` | 各自端口 | 组合根注入；`doctor` 收集检查 |
| `CMP-observability` | `log` / `doctor` 渲染 | 日志与检查输出 |

- L2 → L1 契约；L0 实现只在组合根出现。
- 禁止边：L0 不得 import `CMP-cli`；`CMP-cli` 不把 L0 类型泄漏进 executor 契约。

## 5. 数据所有权

| 数据 | 写入口 | 读方 | 一致性 |
|---|---|---|---|
| 配置 | `CMP-cli`（加载后只读） | 全部（注入） | 启动校验；运行期不变 |
| 运行目录解析结果 | `CMP-cli` | 配置/home 解析 | 启动时一次 |
| `run` 的本地结果 | `CMP-cli`（stdout） | 操作者/测试 | 不持久化 |

## 6. 冷热与资源

- 热路径：租约循环（注册/心跳/领取/续约），同步依赖 1（`SchedulerPort`），独立定时器，失败退避，不阻塞执行。
- 冷路径：节点执行、恢复、`doctor`、技能安装；不与热路径共享队列/锁。
- `serve` 进程级资源：心跳任务、领取循环、每实例执行任务；容量上限防止超卖。

## 7. 验证计划

| 类型 | 用例 | 证明 |
|---|---|---|
| 配置矩阵 | `TC-CONFIG-001`…`004`：默认、绝对/相对、env 覆盖、非法 TOML/空值/不可写/`~/.dsh` | 生效值、来源、退出码、DSH 子进程入参 |
| 命令 | `--help`、`version`、未知命令、缺参数 | 输出/退出码 |
| `serve` | 桩端口：领取→执行→回报；取消；暂停/恢复；容量；二次信号 | 循环不重复执行、心跳不被阻塞 |
| `signals` | 查看某任务的信号：`--task <taskId> [--attempt n] [--json]`；只读，输出本次 attempt 挂载的 kinds/条数/会话与结果状态 |
| `run` | 单节点成功/失败/取消；stdout 只有 JSON；退出码 0/1 | 与 `serve` 共用内核 |
| `doctor` | 全绿、缺 DSH、版本不兼容、容器非法、残留 session/lock/孤儿 | 检查项、脱敏、退出码 |
| 架构 | import 边界；L0 只在组合根 | 静态检查 |

对应场景：`SCN-0002` 的 3+1；`SCN-0001` 的 R1 home 落点与 S0 用例。

## 8. 预算与单独运行

- 预算：目标 ≤35k token，上限 120k。
- 单独运行：`bun test tests/components/cli/`；用临时目录 + 假 L0 端口。
- 实现入口（T1/S1）：`src/components/cli/main.ts#main`、`config.ts#loadConfig`、`run-dir.ts#resolveRunDir`、`args.ts#parseArgs`、`doctor-checks.ts#collectDoctorChecks`、`exit-codes.ts#ExitCode`、`run.ts#runOnce`、`serve.ts#ServeRunner`、`serve-compose.ts#composeForServe`；测试 `tests/components/cli/`、`tests/scenarios/s1-serve.test.ts`。
- 状态：`active`。

## 9. 开放问题

- 除 `[acp].dsh_home` 外的配置键与优先级（OQ-014，M1）。
- 容量单位已冻结：实例数 + 同实例串行（OQ-011 已关闭，契约 §11）。
- `run` 的退出码 `1` 与 SIGTERM `143` 需在架构 §3.2 同步（本次已补，待确认）。
- 打包态 `process.execPath` 与源码态包根解析需在 S0 实测（REQ-0001 待确认项）。
- ~~`stateRoot` 默认与平台目录~~ 已定（2026-11-08）：`<runDir>/.agent-flow-client`；不可写退出 4，不静默回退。
- 权限策略默认值（`allow` / `deny`）与是否可配置，需在 S0 定。

## 观测面 v1（2026-11-17）

- 新增 `[observability]` / `[observability.http]` 配置：enabled/required/bind/port/advertise_url/token/max_streams/raw_enabled/rich_stream_enabled/workspace_files_enabled/retention。
- 非 loopback 无 token 在配置层拒绝（`observability_insecure`）；token 空时回退 `[scheduler].token`。
- `serve-compose` 启动 `CMP-observer`（`required=false` 失败降级为 `observability_disabled`），并把 `ObservationRecorder` 注入 executor；`run` 不启动。
- poll 请求在 enabled 时带 `X-Observability-Url`；`TaskRequest.runId` 写 `FileRunRegistry`。
- 退出时停止 observer；`ServeDeps` 增加 `runs`/`observer`。

## 工作区文件面（2026-12-19）

- `[observability.http]` 增 `workspace_files_enabled`（默认 false）；为 true 时要求 `enabled=true`，否则配置加载失败（`config_invalid`/退出 2）。
- `observer-setup` 在开关开启时创建并注入 `CMP-workspace-files`；`serve-compose` 仅在开关开启且观测 HTTP 启动成功后把 `workspace-files` 追加到 poll 能力头。
- 能力门 helper `pollExtraCapabilities` 有单元测试；真实 `serve` 的 poll 能力头有场景测试。

## 图片预览（2026-12-23）

- 不新增配置键；`serve-compose` 在观测 HTTP 启动成功后把 `file-preview-images` 追加到 poll 能力头，与 `workspace_files_enabled` 无关；`workspace-files` 仍按原开关声明。
- `pollExtraCapabilities` 返回 `workspace-files`（开关开启时）与 `file-preview-images`（HTTP 启动时）；单元测试 `TC-IMG-110`/`TC-WSF-110` 与真实 `serve` 场景覆盖。

## 附：联调可观测性（2026-11-18）

- `serve.started` 的 `msg` 是 JSON：`maxConcurrent`、`settled`、`schedulerUrl`、`clientId`、`stateRoot`、`dshHome`、`signalKinds`（不含 token）。
- `task.reported` 的 `msg` 是 JSON：`status`、`attempt`、`sessionId`、`signals{count,kinds}`、`resumeSessionId`/`continuation`。
- `signals --task` 只读查看某任务的信号与结果状态；`doctor` 提供 `signal.dir`/`signal.server`/`signal.check`/`signal.kinds`。
- 联调前置建议：`doctor --workspace <容器根>` 先过（`layout_invalid` 的修复口径：容器根不能位于任何 git 仓库内，改用系统临时目录）。

## Subagent 观测（2026-12-27）

- 不新增配置键；观测 HTTP 启动成功时 `pollExtraCapabilities` 追加能力 token `subagent-observability`（顺序：`workspace-files`（开关开启时）、`file-preview-images`、`subagent-observability`）；HTTP 未启动不声明；`O-01` health 字段不变。
- `observer-setup` 接收可选 `dshHome`/`sessionActive` 并透传到 `ObserverDeps`；`serve-compose` 注入 `config.acp.dshHome` 与 `AcpRuntime.hasActiveSession` 延迟引用；`setupObserver` 单测覆盖注入后 O-13 可达与活跃状态随 `sessionActive` 变化。
- 能力头精确断言同步更新：`tests/components/cli/poll-capabilities.test.ts`、`tests/scenarios/v3-serve.test.ts`；新增 `tests/components/observer/subagents.test.ts`（`TC-SUB-003`）覆盖能力声明与降级。

## 初始资料通用附件能力声明（2026-12-29）

- 不新增配置键、不改默认值；`CMP-gateway` 在 poll 能力头固定声明前缀 `run-inputs,run-input-attachments`，`serve-compose` 仍只经 `pollExtraCapabilities` 注入观测相关额外能力（顺序：`workspace-files`（开关开启且观测 HTTP 启动时）、`file-preview-images`、`subagent-observability`；不重复塞入附件/输入能力）。
- 实际发送形式：默认 `run-inputs,run-input-attachments`；观测 HTTP 启动后 `run-inputs,run-input-attachments,file-preview-images,subagent-observability`；开启工作区文件面时 `run-inputs,run-input-attachments,workspace-files,file-preview-images,subagent-observability`；`extraCapabilities` 中若含既有/重复 token 去重不重复输出。
- 旧 orchestrator 忽略额外 token，互操作不报错；旧 client 未声明 `run-input-attachments` 仍可接收纯图片运行，含非图片附件启动由编排侧 409 `client_unsupported` 拒绝。断言见 `tests/components/gateway/gateway.test.ts`、`tests/scenarios/v3-serve.test.ts` 与 `tests/components/cli/poll-capabilities.test.ts`（既有 `TC-WSF-110`/`TC-IMG-110` 保持）。

## 受控内网 HTTP（2026-12-29）

用于跨节点内网部署（`REQ-0107`）：默认安全口径不变，非 loopback `http://` 仅在显式开启开关后允许，且**不豁免 token**。部署拓扑、端口与操作步骤见根 [`cross-node-intranet.md`](../../../../../docs/design/deployments/cross-node-intranet.md)；契约传输口径说明见 [`executor-http-v3`](../../contracts/executor-http-v3.md) §3。

- **配置键**：`[scheduler].allow_insecure_http`，boolean，缺省 `false`，**仅配置文件**读取（不新增 `AF_*` 环境变量覆盖）；`AF_SCHEDULER_URL` 覆盖的 URL 同样按此规则校验。
- **生效字段**：`AppConfig["scheduler"]` 新增 `allowInsecureHttp: boolean`（配置原值快照）与 `insecureHttp: boolean`（派生：仅当 `url !== null`、协议 `http:` 且 host 非 loopback 时为 `true`；loopback 集合沿用 `127.0.0.1`/`::1`/`[::1]`/`localhost`）。两者均冻结在配置快照中。
- **错误码与消息**：
  - 非布尔值（字符串 `"true"`/`"yes"`、数字、数组等）：`config_invalid`，退出 2，消息 `[scheduler].allow_insecure_http 必须是布尔值`。
  - 非 loopback `http://` 且开关未开启（缺省/`false`）：保持 `scheduler_insecure_url`，退出 2，消息 `scheduler.url 必须 HTTPS（http 仅允许 loopback）；受控内网可显式设 [scheduler].allow_insecure_http = true`。
  - `https://` 始终允许；`http://` loopback 始终允许；非 loopback `http://` 仅当 `allowInsecureHttp === true` 允许。
- **与 token / `allow_unauthenticated` 关系**：不豁免 token 校验。`token === null && !loopback && !allowUnauthenticated` 仍报 `scheduler_token_missing` 退出 2（消息不变，与开关取值无关）；`allow_unauthenticated=true`（既有开发期旁路）仍可显式放行，与 `allow_insecure_http` **不强制互斥**；跨节点部署必须配置 token 并使用严格 Bearer。
- **`serve` 启动告警**：`insecureHttp === true` 时，启动阶段输出一条 `warn` 日志，事件 `scheduler.insecure_http`，消息 `调度器使用非 loopback 明文 HTTP：<url>（Bearer/token 明文传输，仅限受控内网）`；不含 token；受既有 `[logging].level` 过滤；loopback/HTTPS/未配置 URL 不输出。
- **`doctor` 检查**：新增 `id: "scheduler.insecure_http"`、`title: "调度器明文 HTTP"`：
  - `insecureHttp=true`：`status: warn`，detail 含 `<url>（非 loopback 明文 HTTP；Bearer/token 明文传输，仅限受控内网）`，remediation 提示确认受控内网且已配置 token、不可信网络改用 HTTPS；
  - `allowInsecureHttp=true` 但当前 URL 不适用：`status: pass`，detail `allow_insecure_http=true（当前 URL 不适用，仅非 loopback http:// 生效）`；
  - 未开启：`status: pass`，detail `未开启（非 loopback http:// 将被拒绝）`；
  - `warn` 不计入退出码（仅 `fail` 计入），`doctor` 仍退出 0，不把告警变阻塞项；输出不含 token。既有 `config.scheduler`/`scheduler.client_id`/`scheduler.token`/`scheduler.identity` 保留；缺 token 时后两者 remediation 补充「`allow_insecure_http` 不豁免 token；严格 Bearer 需服务端 `EXECUTOR_AUTH=on` 并登记 token」。
- **观测面一致性**：不改 `observability-config.ts` 既有语义——非 loopback `bind` 无 token 仍 `observability_insecure` 退出 2；`[observability.http].token` 空回退 `[scheduler].token`；`advertise_url` 默认 loopback、只校验 http(s)；`workspace_files_enabled=true` 需要 `enabled=true`。跨节点时观测面 `bind` 非 loopback 且复用 `[scheduler].token`，编排回调带该 Harness token。
- **兼容性**：loopback `http://`、任意 `https://`、`allow_unauthenticated` 默认/显式行为、`scheduler_token_missing`/`scheduler_insecure_url` 错误码、`observability_insecure` 与既有测试语义保持不变；不新增依赖/命令/网络调用；`run` 不连调度器，无需启动告警但配置校验相同。
- **验证映射**：新增 `TC-CLT-HTTP-1`–`10`（见 [`test-matrix.md`](../../test-matrix.md) §9）；`tests/components/cli/config.test.ts` 覆盖默认拒绝、显式开启+token 与字段/归一化、开启无 token 仍拒绝与 `allow_unauthenticated` 放行、非法值、`AF_SCHEDULER_URL`、loopback/HTTPS/未配置 url 回归、观测面组合；`tests/components/cli/commands.test.ts` 覆盖 `serve` 告警与 `doctor` warn/pass/退出码。

## 调度器代理（REQ-0114，2026-12-31）

用于让 client 与调度器之间的出站 HTTP 请求可选经 **SOCKS5** 或 **HTTP 代理**（含可选用户名/口令认证），默认或显式关闭时保持直连与既有 `fetch` 路径。约定见根 [`REQ-0114`](../../../../../docs/requirements/REQ-0114-client-harness-proxy-support.md)、跨项目用例 [`WS-TC-0128`](../../../../../docs/test_matrix/WS-TC-0128-client-harness-proxy-support.md)；传输与错误细节见 [`CMP-gateway`](../CMP-gateway/spec.md)「代理传输」节。

- **配置结构**：`[scheduler.proxy]` 表允许且仅允许 6 个大小写敏感键：`enabled`、`type`、`host`、`port`、`username`、`password`。不支持 URL 简写/别名（`[scheduler.proxy]` 非表如 `proxy = "..."`、或表内出现 `url = ...` 均按非法配置拒绝，不静默直连）。
- **默认/关闭语义**：表不存在 → `proxy = null`（直连）；`enabled` 存在时必须为 boolean，`enabled = false` → 显式关闭（不校验其余连接字段，`proxy = null`，仍先拒绝未知键）；`enabled` 缺省/`true` 且 `type/host/port/username/password` 均未出现（空表或仅 `enabled = true`）→ `proxy = null`；任一连接键出现则按完整代理校验（`type/host/port` 必填）。
- **字段规则**：
  - `type`：严格字符串 `socks5` 或 `http`（大小写敏感）。
  - `host`：字符串 1–255 字符，不含空白/控制字符（0x00–0x1f、0x7f）与 `/ \ @ ? # [ ]`；含 `:` 必须是合法 IPv6 裸字面量（如 `::1`，不带方括号）；不做 DNS 解析、不强制小写，保留原字符串。
  - `port`：TOML number 且 `Number.isInteger`，1–65535；字符串/浮点/越界均拒绝。
  - `username`/`password`：字符串；未出现或 `""` 视为未配置；非空时按 UTF-8 字节 1–255 且不含控制字符（不 trim，保留空白字符）；两者必须同时非空或同时为空/缺省。
- **生效配置与来源**：`AppConfig["scheduler"].proxy` 为 `Readonly<{ type: "socks5" | "http"; host: string; port: number; username: string | null; password: string | null }> | null`，代理对象随配置一起 `Object.freeze`。仅配置文件为来源；不提供 `AF_*` 代理覆盖，不读取 `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY`/`NO_PROXY`；既有 `AF_SCHEDULER_URL`/`AF_SCHEDULER_TOKEN`/`AF_CLIENT_ID` 语义不变。`resolveScheduler` 无论 `[scheduler].url` 是否配置都会解析并校验 `[scheduler.proxy]`（非法即退出 2）。
- **错误码/文案/退出码**：所有配置错误为 `ConfigError("config_invalid", message, 2)`；`main.ts` 输出 `配置错误（config_invalid）：<message>` 并退出 2；消息不包含用户名/口令值。精确消息（含 host 文案中的两个反斜杠字符，与实际实现及 `TC-CLT-PROXY-7` 一致）：

| 触发 | 精确 message |
|---|---|
| proxy 非表 | `[scheduler.proxy] 必须是表` |
| 未知键 `<key>` | `[scheduler.proxy] 不支持字段 <key>` |
| `enabled` 非布尔 | `[scheduler.proxy].enabled 必须是布尔值` |
| `type` 缺失/非法/非字符串 | `[scheduler.proxy].type 只能是 socks5 或 http` |
| `host` 缺失/非字符串/非法 | `[scheduler.proxy].host 必须是 1–255 个字符的主机名或 IP，且不能含空白、控制字符或 / \\ @ ? # [ ]` |
| `port` 缺失/非整数/越界 | `[scheduler.proxy].port 必须是 1..65535 的整数` |
| `username` 非字符串 | `[scheduler.proxy].username 必须是字符串` |
| `password` 非字符串 | `[scheduler.proxy].password 必须是字符串` |
| `username` 非空但超长/含控制字符 | `[scheduler.proxy].username 必须是 1–255 字节且不含控制字符` |
| `password` 非空但超长/含控制字符 | `[scheduler.proxy].password 必须是 1–255 字节且不含控制字符` |
| username/password 只有一边非空 | `[scheduler.proxy] 的 username 与 password 必须同时配置或同时留空` |

- **`doctor`/启动日志/脱敏**：
  - `doctor` 新增检查 `scheduler.proxy`（标题 `调度器代理`，`status` 恒 `pass`、无 remediation、不做网络探测）：`null` 为 `未配置（直连）`；有代理为 `{type} {host}:{port}（无认证）` 或 `{type} {host}:{port}（已配置认证）`，不输出用户名/口令；`doctor --json` 含同一检查项。
  - 人性化输出 `生效配置：...` 行末尾追加 `proxy=<同上 detail>`。
  - `serve.started` 的 `msg` JSON 新增 `schedulerProxy: null | { type, host, port, auth: boolean }`（`auth = username !== null && password !== null`，不含用户名/口令）；`scripts/serve-bg.ts` 保持只输出 `schedulerUrl`，不泄露代理凭据。
  - `ProxyTransportError`/`GatewayError`/`poll.failed` 等只含脱敏的 `type host:port` 与 stage/detail，不含用户名/口令/`Proxy-Authorization`。
- **覆盖与不覆盖**：经 `HttpTransport` 覆盖 `HttpScheduler` 的全部 7 类出站请求（`POST /poll`、`GET /runs/{id}/inputs`、`GET {downloadPath}`、`POST /tasks/{taskId}/result`、`GET /skill-packages/{packageId}`、`POST /tasks/{taskId}/session-log?attempt=n`、`POST /runs/{runId}/archive`）；不覆盖 `run` 模式（`LocalScheduler` 无调度器网络，仍校验配置）、`doctor`（无网络）、观测面入站 HTTP/SSE、本地 ACP/DSH 子进程 stdio、DSH 模型端点、`assets` 本地缓存、`scripts/mock-scheduler.ts`、`scripts/serve-bg.ts` 进程托管与 `src/mcp/signal-server.ts`。
- **验证映射**：`TC-CLT-PROXY-1`–`12` 见 [`test-matrix.md`](../../test-matrix.md) §11 与 `tests/components/cli/proxy-config.test.ts`（默认/关闭、正反例、优先级与 env 边界、`doctor`/CLI/脱敏）；`TC-CLT-PROXY-29`/`30` 见 `tests/scenarios/serve-proxy.test.ts`；示例配置（仅占位符）见仓库根 `README.md`。
