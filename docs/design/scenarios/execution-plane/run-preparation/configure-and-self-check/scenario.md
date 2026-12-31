---
layer: design
module: execution-plane
status: designed
updated: 2026-12-31
flow: FLOW-CONFIG-001
scenario: SCN-0002
domain: 执行面
valueStream: 运行准备
title: 配置 client 并完成自检
entries:
  - component: CMP-cli
    path: src/components/cli/main.ts
    symbol: main
  - component: CMP-cli
    path: src/components/cli/config.ts
    symbol: loadConfig
  - component: CMP-observability
    path: src/components/observability/doctor.ts
    symbol: collect
docs:
  - path: docs/design/architecture.md
    heading: 3. 对外接口面
  - path: docs/design/architecture.md
    heading: 4. 组件与分层
  - path: docs/design/architecture.md
    heading: 10. 失败与恢复
  - path: docs/requirements/REQ-0001-acp-dsh-home-config.md
    heading: 5. 影响场景
tests:
  - role: R1
    id: TC-CONFIG-001
  - role: R2
    id: TC-CONFIG-002
  - role: R3
    id: TC-CONFIG-003
  - role: N1
    id: TC-CONFIG-004
---

# 配置 client 并完成自检

## 1. 场景与价值

操作员在首次安装、换机器、修改配置或排障时，先让 client 加载配置并完成一次自检，确认“这台机器当前能不能执行任务”。

结果：配置被校验并冻结，`doctor` 给出可用或阻塞的结论；操作员知道关键配置的生效值、来源和下一步动作。

本场景不覆盖：任务执行（`SCN-0001`）、热加载、安装与打包、凭据签发、多实例 home 派生（OQ-009）。

## 2. 入口

- `CMP-cli`：`doctor` 提供纯检查入口，输出生效配置、检查项与结论。
- `CMP-cli` 的配置加载：`run` 与 `serve` 启动时复用同一套加载、校验和冻结逻辑。

只解析 `.config` 不构成场景；本场景的价值在“配置 + 自检 + 可判定结论”。

## 3. 运行序

流程定义：`FLOW-CONFIG-001`。

1. **读取**：CLI 参数、环境变量与 `<runDir>/.config`。
2. **合并**：优先级为 CLI 参数 > 环境变量 > `.config` > 默认值；相对路径以 `<runDir>` 为基准，不做 `~` 展开。
3. **校验**：检查 TOML 语法、类型、取值范围与安全约束（如 `DSH_HOME` 不得指向 `~/.dsh`、非 loopback 观测地址必须有 token、非 loopback `http://` 默认拒绝且仅显式 `[scheduler].allow_insecure_http = true` 允许且不豁免 token、可选 `[scheduler.proxy]` 按 `socks5`/`http` 结构化字段严格校验且未知键不忽略、其余未知键忽略）。非法即失败，不回退默认。
4. **冻结**：启动时生成生效配置快照；运行期修改 `.config` 不切换。
5. **准备目录**：确认 `DSH_HOME`、`stateRoot` 等目录可写；不创建 session。
6. **自检**：`doctor` 检查运行目录、`DSH_HOME` 来源与可写性、`state.root`、DSH 入口与版本、模型凭据、调度器地址与身份（含 `scheduler.insecure_http` 明文 HTTP 告警/状态与 `scheduler.proxy` 脱敏代理状态：`未配置（直连）` 或 `{type} {host}:{port}（无认证/已配置认证）`）、信号目录与 server；传入 `--workspace` 时再检查容器布局、子模块、项目根与可写性；同时报告残留 session 与孤儿记录。
7. **输出**：生效配置（脱敏）、来源、检查项与结论；`doctor --json` 只输出结构化报告。
8. **失败**：配置错误退出 2，凭据或版本问题退出 3，DSH/状态问题退出 4，工作区或资产问题退出 5，调度器问题退出 6；不静默回退，不启动执行。

## 4. 不可变引用

- [架构 §3.2](../../../../architecture.md#32-cli-操作面)：CLI 命令、配置加载/校验/冻结与退出码。
- `REQ-0001`：`[acp].dsh_home` 的默认值，以及环境变量 > 配置 > 默认值的优先级。
- `DSH_HOME` 语义：session 按 home 归属，不按 profile；home 不得指向 `~/.dsh`。
- `doctor` 不启动执行；调度器连通性检查目前为 `none`，不阻塞自检。
- DSH 基线 `0.2.2-alpha.2`；版本不兼容按退出码 3。
- 配置键、默认值与安全规则以 [`CMP-cli` 组件规格](../../../../components/CMP-cli/spec.md) 为准。

## 5. 测试映射

UC 到测试文件的完整映射见 [`test-matrix.md`](../../../../test-matrix.md)。

| 角色 | 测试 ID | 断言 |
|---|---|---|
| R1 | `TC-CONFIG-001` | 无 `.config`、无 env：默认 `<runDir>/AF_DSH_HOME` 与默认 state 生效 |
| R2 | `TC-CONFIG-002` | `.config` 的绝对/相对路径都归一为绝对路径，并传给 DSH 子进程 |
| R3 | `TC-CONFIG-003` | 非空环境变量覆盖 `.config`；启动后修改文件不切换 |
| N1 | `TC-CONFIG-004` | 非法 TOML、空值、类型或越界值一律报 `config_invalid`，退出 2，不回退默认 |

补充检查不替代 3+1：

- 缺 DSH 入口退出 4；DSH 版本不兼容退出 3。
- 容器根非法退出 5。
- 残留 session 与孤儿记录会报告，并给出处置建议。
- 缺模型凭据时 `doctor` 报阻塞项，不误报全绿。
- 生效配置输出脱敏，凭据只显示“已配置/未配置”。
- 开发期自报身份：`client_id` 来源为 env/config/hostname，`doctor` 报取值与来源；非法 `client_id` 退出 2；`allow_unauthenticated` 默认关闭。
- 观测 HTTP 默认只监听 loopback；非 loopback 无 token 时配置拒绝启动。
- 受控内网 HTTP（`REQ-0107`）：非 loopback `http://` 默认仍 `scheduler_insecure_url` 退出 2；显式 `allow_insecure_http = true` 后才允许且不豁免 token；`serve` 启动与 `doctor` 的 `scheduler.insecure_http` 给出受控内网明文告警（`warn` 不改变退出码、输出不含 token）；loopback/HTTPS 与 `allow_unauthenticated` 既有行为不变。
- 跨节点观测面配置：非 loopback `bind` 复用 `[scheduler].token` 并通过 `advertise_url` 声明编排侧可达地址；观测面与编排侧严格 Bearer 口径见根 [`cross-node-intranet.md`](../../../../../../../docs/design/deployments/cross-node-intranet.md)。

受控内网 HTTP 补充映射（编号与完整断言见 [`test-matrix.md`](../../../../test-matrix.md) §9，`TC-CLT-HTTP-1`–`10`）：

| 项 | 测试 ID | 断言摘要 |
|---|---|---|
| 默认拒绝 | `TC-CLT-HTTP-1` | 非 loopback `http://` 未开开关仍 `scheduler_insecure_url`/2，提示可显式开启 |
| 显式开启 | `TC-CLT-HTTP-2` | 开关 true + token 允许非 loopback HTTP，`allowInsecureHttp`/`insecureHttp` 字段正确、URL 归一化 |
| token 不豁免 | `TC-CLT-HTTP-3` | 开关 true 无 token 仍 `scheduler_token_missing`/2；`allow_unauthenticated=true` 显式放行 |
| 非法值 | `TC-CLT-HTTP-4` | 非布尔值 `config_invalid`/2 精确消息，不静默回退 |
| env 覆盖 | `TC-CLT-HTTP-5` | `AF_SCHEDULER_URL` 覆盖同样受开关与 token 约束 |
| 既有回归 | `TC-CLT-HTTP-6` | loopback/HTTPS/未配置 url 在开关 true/false 下行为不变 |
| 观测面组合 | `TC-CLT-HTTP-7` | `allow_insecure_http=true` + 非 loopback bind 观测面 + token 复用通过 |
| 启动告警 | `TC-CLT-HTTP-8` | `serve` 输出一条 `warn` 事件 `scheduler.insecure_http`（含 URL、不含 token），loopback 不告警 |
| doctor 告警 | `TC-CLT-HTTP-9` | `doctor` 输出 `[WARN] scheduler.insecure_http`，退出码 0、JSON `status=warn`、不含 token |
| doctor pass | `TC-CLT-HTTP-10` | 未开启或开关开启但沿用 HTTPS/loopback 时为 `[PASS]` |

调度器代理补充映射（`REQ-0114`，编号与完整断言见 [`test-matrix.md`](../../../../test-matrix.md) §11 与根 [`WS-TC-0128`](../../../../../../../docs/test_matrix/WS-TC-0128-client-harness-proxy-support.md)；规格见 [`CMP-cli`](../../../../components/CMP-cli/spec.md)「调度器代理」与 [`CMP-gateway`](../../../../components/CMP-gateway/spec.md)「代理传输」）：

| 项 | 测试 ID | 断言摘要 |
|---|---|---|
| 配置默认/关闭 | `TC-CLT-PROXY-1` | 无表/空表/仅 `enabled=true`/`enabled=false` 均直连，`scheduler.proxy=null` |
| 配置解析与冻结 | `TC-CLT-PROXY-2` | `socks5`/`http`、认证、域名/IPv4/IPv6、空白口令保留、对象冻结 |
| 无 url 校验 | `TC-CLT-PROXY-3` / `10` | `scheduler.url` 为空仍解析合法代理；非法仍 `config_invalid`/退出 2 |
| 环境变量边界 | `TC-CLT-PROXY-4` | 不读 `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY`/`NO_PROXY`，无 `AF_*` 代理覆盖 |
| 结构/字段正反例 | `TC-CLT-PROXY-5`–`9` | 非表/未知键/`enabled` 非布尔；`type`/`host`/`port`/凭据类型、长度、控制字符、配对精确拒绝且不泄露凭据 |
| `doctor`/脱敏 | `TC-CLT-PROXY-11` / `12` | `scheduler.proxy` 检查项、生效配置行 `proxy=...`、JSON 同项；启动前错误不泄露用户名/口令 |
| 两类代理传输 | `TC-CLT-PROXY-13`–`22`、`32` | SOCKS5/HTTP × http/https、认证、CONNECT/绝对 URI、TLS/SNI/CA、错误分类与脱敏、Abort/超时、2 MiB/流、并发、目标 URL 校验、明文 HTTP 403/502 边界 |
| 出站覆盖/注入/错误 | `TC-CLT-PROXY-23`–`28` | 未配置/`proxy=null` 直连；7 类请求全覆盖；`fetchImpl` 优先；`proxyFetchFactory` CA；失败映射且目标请求数 0 不回退；模板/`retryable`/`terminal`/`withRetry` |
| `serve` 端到端 | `TC-CLT-PROXY-29` / `30` | 子进程经两类代理轮询且 `serve.started` 脱敏；认证失败退出 3 且目标请求数 0 |

## 6. 覆盖范围

配置加载、优先级、校验、冻结与 `doctor` 的可判定结论；`--workspace` 的容器诊断；开发期自报身份的取值与来源；受控内网 HTTP 开关解析/校验/告警/`doctor` 检查与跨节点配置组合（`REQ-0107`，测试映射 `TC-CLT-HTTP-1`–`10`）；可选 `[scheduler.proxy]` 配置解析/校验/直连缺省/`doctor` 与启动摘要脱敏（`REQ-0114`，测试映射 `TC-CLT-PROXY-1`–`12`，出站传输与 `serve` 端到端见 `test-matrix.md` §11）。

不覆盖：热加载、多实例 home 派生与回收（OQ-009）、凭据签发、安装打包、界面、代理出站传输细节（由 `CMP-gateway` 代理传输专项与 `serve-proxy` 场景测试覆盖）。
