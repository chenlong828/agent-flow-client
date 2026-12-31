# agent-flow-client

AgentFlow 的执行面客户端。它以一个 Bun + TypeScript 进程运行在本机，领取调度器下发的节点，在预置工作区中装配技能、启动 DSH 会话、执行任务，并回传结果、会话日志与运行归档。

调度器的编排决策不属于本仓库；client 只负责把已下发的节点可靠地执行出来，并暴露受控的观测与文件访问入口。

## 能力

| 能力 | 说明 |
|---|---|
| 调度器接入 | 按执行面契约 v3 长轮询领取任务，上报 `running[]`/`finished[]`，接收 `stop`、`cancelInstances` 与 `archiveRequests`。 |
| 本地执行 | `serve` 常驻执行与 `run --request` 单次执行共用同一执行内核；单任务输出 `TaskResult` JSON。 |
| 运行环境 | 校验预置工作区、创建 task-space、启动 DSH、建立 ACP session、按任务安装技能集，并支持超时、取消和空闲看门狗。 |
| 可靠交付 | 结果先落本地 journal 再上报；会话日志先于结果上传；未确认的结果会补报；崩溃后清理孤儿进程并等待调度器重派。 |
| 技能与隔离 | 技能按任务整体替换，不叠加；DSH 使用独立 `DSH_HOME`，默认不触碰用户 `~/.dsh`。 |
| 初始资料 | 按 `runId` 拉取调度器提供的图片资料，校验 SHA-256 后写入 task-space 的 `inputs/`。 |
| 会话日志与归档 | 上传本次尝试的 ACP 事件流（gzip JSONL，允许空日志），并按归档请求在后台打包上传 task-space。 |
| 结构化信号 | 通过任务级 MCP 工具接收 `review_verdict` 与 `confirmation_request`，随成功结果回传；支持续跑同一 session。 |
| 只读观测面 | `O-01`–`O-12`：健康检查、attempt 与日志、session 事件与 SSE、运行文件、图片原始字节。 |
| 工作区文件面 | 默认关闭。可列目录、读文本、读图片、创建一级目录；与观测面共用 HTTP 服务、鉴权和错误信封。 |
| 自检与排障 | `doctor` 检查配置、DSH、凭据、工作区与残留；`signals` 查看任务的结构化信号。 |

## 命令

```bash
bun run src/cli.ts serve      # 常驻：领取并执行调度器下发的任务
bun run src/cli.ts run --request <task.json>
bun run src/cli.ts doctor
bun run src/cli.ts signals --task <taskId> [--attempt n] [--json]
bun run src/cli.ts version --json
```

`serve` 需要配置 `[scheduler].url`；`run` 用于本地单任务验证。`run` 的 stdout 只输出 `TaskResult` JSON，日志写到 stderr。

退出码：`0` 成功，`1` 单次执行得到非成功结果，`2` 用法或配置错误，`3` 鉴权或协议不兼容，`4` DSH/运行时错误，`5` 工作区或资产错误，`6` 调度器不可达，`130`/`143` 收到 SIGINT/SIGTERM。

## 快速开始

需要 Bun 1.4+，以及可用的 DSH 入口。默认 DSH 基线为 `0.2.2-alpha.2`，可通过 `DSH_BIN` 指定其他入口。

```bash
export PATH="$HOME/.bun/bin:$PATH"
bun install
bun run src/cli.ts --help
bun test
bun run typecheck
```

执行任务前，由运行环境提供模型端点、凭据和 DSH 入口。密钥只放在本机环境或凭据文件，不要写进仓库：

```bash
export DSH_BIN=/path/to/dsh
export AF_LLM_BASE_URL=https://llm.example.com/v1
export HUNDSUN_PUBLIC_API_KEY=<密钥>
export AF_SCHEDULER_TOKEN=<可选：调度器 Bearer token>
```

配置文件默认是仓库根目录下的 `.config`（TOML）。最小示例：

```toml
[scheduler]
url = "https://scheduler.example.com"
client_id = "local-01"          # 跨重启稳定；也可用 AF_CLIENT_ID 覆盖
# allow_insecure_http = true    # 仅在受控内网使用非 loopback http:// 时显式开启；默认 false，不豁免 token

# 可选：与调度器通信的出站请求经 SOCKS5 或 HTTP 代理（不配置/enabled=false 均直连；仅配置文件，无环境变量覆盖）
# [scheduler.proxy]
# type = "socks5"               # socks5 | http
# host = "127.0.0.1"            # IP（IPv6 写裸地址如 ::1）或域名
# port = 1080
# username = "demo-user"        # 可选：与 password 同时配置或同时留空
# password = "<password>"       # 仅占位符；真实口令只写入受控本机配置，不要提交到仓库
# enabled = false               # 可选：显式关闭（保持直连）

[acp]
permission = "deny"             # ACP 权限请求默认拒绝，按需设为 allow

[state]
root = ".agent-flow-client"     # journal、日志与观测数据的本地目录

[capacity]
max_concurrent = 4
```

拿到一个预置好的工作区容器后，先自检再启动：

```bash
bun run src/cli.ts doctor --workspace /path/to/workspace
bun run src/cli.ts serve
```

工作区仓储、`.git` 与 task-space 由准备阶段提供，client 不 clone、不检出、不执行 git 命令。调度器地址与身份校验：生产环境使用 HTTPS + Bearer token；受控内网多机部署如需使用非 loopback `http://`，必须在配置中显式设 `[scheduler].allow_insecure_http = true`（默认 `false`，否则非 loopback HTTP 仍按 `scheduler_insecure_url` 退出 2；开启后仍需 token，`serve` 启动与 `doctor` 会输出受控内网明文告警）；开发期调度器关闭鉴权时，可使用稳定的 `client_id` 自报身份。可选代理配置见上例 `[scheduler.proxy]`：支持 SOCKS5 与 HTTP 代理（含可选认证），未配置或 `enabled = false` 直连，配置非法按 `config_invalid` 退出 2，代理失败不回退直连；`doctor` 的 `scheduler.proxy` 与启动日志只显示脱敏摘要（不输出用户名/口令）。不要把真实地址、token、代理凭据或密钥提交到本仓库；详细口径见 [`CMP-cli`](docs/design/components/CMP-cli/spec.md) 与 [`CMP-gateway`](docs/design/components/CMP-gateway/spec.md)。跨节点内网拓扑、凭据登记/轮换与实机接入步骤见工作区部署文档 [`cross-node-intranet.md`](../docs/design/deployments/cross-node-intranet.md)。

## 观测与文件访问

`serve` 在 `[observability.http]` 下启动本地 HTTP 服务，默认监听 `127.0.0.1:17890`，路径前缀为 `/api/v1/observability`。观测面全部为只读查询或 SSE；服务绑定到非 loopback 地址时必须配置 token（`[observability.http].token` 或 `[scheduler].token`），否则启动时直接拒绝；跨节点部署时所有观测面端点（含 `/health`）均需 Bearer，`advertise_url` 填编排侧可达的节点地址，编排侧使用该节点 Harness 的 `client_token` 回调。原始会话内容（raw）可通过 `raw_enabled` 关闭，数据默认保留 7 天、总量上限 1 GiB。

工作区文件面默认关闭，需显式开启：

```toml
[observability.http]
enabled = true
workspace_files_enabled = true
```

开启后，具有观测面访问权限的调用方可以按运行用户的权限读取任意绝对路径的目录列表、文本和图片，并创建一级目录。该面没有路径白名单，不应暴露给不可信网络。契约与边界见 [`client-observability-v1.md`](docs/design/contracts/client-observability-v1.md) 与 [`client-workspace-files-v1.md`](docs/design/contracts/client-workspace-files-v1.md)。

## 文档

从 [docs/README.md](docs/README.md) 进入文档导航。最常用的入口：

- [系统架构](docs/design/architecture.md)：组件、主流程、关键不变量与数据所有权；
- [执行面契约 v3](docs/design/contracts/executor-http-v3.md)：调度器与 client 的字段级契约；
- [只读观测面](docs/design/contracts/client-observability-v1.md) 与 [工作区文件面](docs/design/contracts/client-workspace-files-v1.md)；
- [路线图](docs/plan/roadmap.md) 与 [开放问题](docs/plan/open-questions.md)；
- [组件规格](docs/design/components/) 与 [测试矩阵](docs/design/test-matrix.md)。

## 目录

```text
src/      CLI 与执行内核（components/ 按组件划分）
tests/    单元、组件与场景测试
scripts/  桩调度器、后台托管与开发辅助脚本
docs/     需求、计划、设计、工序与历史
```

## 边界

本仓库只做执行面：不做编排决策，不读调度器数据库，不修改 DSH，不提供界面。执行控制只由 client 主动请求调度器；调度器主动调用 client 的只有观测与工作区文件 HTTP 面，它们不承接任务控制。跨边界上传的内容限于契约规定的结果、会话日志与 task-space 归档。

## 验证

```bash
bun test
bun run typecheck
bun run docs:check
bun run check          # 以上检查加上质量门禁
```
