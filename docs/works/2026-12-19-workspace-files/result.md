---
layer: works
module: global
status: active
updated: 2026-12-19
procedure: 2026-12-19-workspace-files
level: P1
---

# 结果：client 工作区文件面（W-01–W-03）

## 1 结论

client 侧工作区文件面已实现并验证：在现有观测 HTTP 服务上新增 `W-01`–`W-03`，新增 `CMP-workspace-files` 组件，配置开关默认关闭，开启且 HTTP 启动成功后在 poll 声明 `workspace-files` 能力。契约、组件规格、架构、ADR、风险/OQ 已同步。

**编排侧已收敛（2026-12-19）**：`CMP-observability-client` 默认 JSON 上限由 2 MiB 提高到 8 MiB（提交 `db0a26b`）；权威 `executor-http-v3`、消费方规格与交接件已补齐 client 最终契约的能力、错误码与语义。编排侧真实联调已用 client 源码模块跑通 `API-63`–`API-68`，并验证 1 MiB 引号文本（JSON 转义后 >2 MiB）；见 [收敛结果](../../../../agent-flow-orchaster/docs/works/2026-12-19-workspace-files-convergence/result.md)。

**本机 dev client**：已在本机 git 忽略配置 `[observability.http]` 中显式设置 `workspace_files_enabled=true`；监督进程自动拉起后 health 返回 `workspaceFilesEnabled=true`，`API-66` 返回 200。健康检查中的 2 个尝试仍是 2026-11-18 的旧记录，未清理。

**未做**：运行中完整 CLI 的 `API-67`/`API-68`/`API-63`–`API-65` 联调；UI 入口不在本仓库范围。

## 2 实现落点

| 层/组件 | 内容 | 位置 |
|---|---|---|
| `CMP-workspace-files` | 路径校验、列目录、读文本、建目录、错误映射、文本判定 | [`src/components/workspace-files/`](../../../src/components/workspace-files/) |
| `CMP-observer` | `W-01`–`W-03` 路由、方法/请求体边界、health 字段、鉴权顺序 | [`src/components/observer/workspace-routes.ts`](../../../src/components/observer/workspace-routes.ts)、[`server.ts`](../../../src/components/observer/server.ts) |
| `CMP-cli` | `workspace_files_enabled` 配置校验、装配 | [`observability-config.ts`](../../../src/components/cli/observability-config.ts)、[`observer-setup.ts`](../../../src/components/cli/observer-setup.ts)、[`serve-compose.ts`](../../../src/components/cli/serve-compose.ts) |
| `CMP-gateway` | 额外能力 token 注入 poll | [`gateway.ts`](../../../src/components/gateway/gateway.ts)、[`poll-capabilities.ts`](../../../src/components/cli/poll-capabilities.ts) |
| 契约 | `client-workspace-files-v1`；观测面/执行面契约同步 | [`docs/design/contracts/`](../../design/contracts/client-workspace-files-v1.md) |
| 组件/架构 | 新组件规格、observer/gateway/cli/workspace 规格、architecture | [`CMP-workspace-files`](../../design/components/CMP-workspace-files/spec.md)、[`architecture.md`](../../design/architecture.md) |
| 决策/风险 | ADR、risks、open-questions、roadmap | [`2026-12-19-workspace-files-face.md`](../../history/decisions/2026-12-19-workspace-files-face.md)、[`risks.md`](../../plan/risks.md)、[`open-questions.md`](../../plan/open-questions.md) |
| 测试 | 组件、HTTP、路径、配置、能力、组合根、serve 场景 | `tests/components/workspace-files/`、`tests/components/observer/workspace.test.ts`、`tests/components/cli/{config,poll-capabilities,observer-setup}.test.ts`、`tests/components/gateway/gateway.test.ts`、`tests/scenarios/v3-serve.test.ts` |

## 3 验收结果

| 验收项（brief §4） | 证据 | 结果 |
|---|---|---|
| 默认关闭/开启后能力头 | config、`TC-WSF-110`、gateway 单元测试、v3-serve 场景 | 通过 |
| `W-01` 列表/上限/排序/符号链接 | `TC-WSF-001`/`002`、`paths.test.ts` | 通过 |
| `W-02` 文本/二进制/截断/边界 | `TC-WSF-003`–`005` | 通过 |
| `W-03` 建目录/已存在/父目录/不递归/符号链接 | `TC-WSF-006` | 通过 |
| HTTP 路由/鉴权/方法/请求体/关闭 | `TC-WSF-101`–`104` | 通过 |
| 完整 URL 与编排侧契约形状 | `TC-WSF-101`；契约 §1/§3 | 通过 |
| 任意路径/符号链接语义 | `TC-WSF-001`/`005`/`006`；契约 §3/§4 | 通过 |
| 文档/契约/架构/风险/OQ | 本轮 diff；见 §2 | 通过 |
| 门禁 | `bun run check`：typecheck、313 tests、docs:check、quality:gate 全通过 | 通过 |

## 4 偏差与待办

- **响应上限（编排侧）**：已收敛；编排侧默认 8 MiB（提交 `db0a26b`），`options.maxJsonBytes` 可覆盖。`OQ-029` 已关闭；风险行已补收敛注记；见 [`contract-diff.md`](contract-diff.md) §0/§1.1。
- **错误码/边界（编排侧文档）**：已收敛；编排侧 `executor-http-v3`、消费方规格与交接件已同步 413 `payload_too_large`、403 `workspace_files_disabled`、405/404 与符号链接/截断语义。
- **能力声明文档**：已收敛；两仓 `workspace-files` 能力声明已对齐。两仓 `executor-http-v3` 的既有 11.8 编号差异未整体重排。
- **真实联调**：编排侧已用真实 client 模块完成 `API-63`–`API-68`；运行中 dev client 已开启开关，`health` 与 `API-66` 验证通过。完整 CLI 下的 `API-67`/`API-68`/`API-63`–`API-65` 待补。
- **未决限制**：非 UTF-8 文件名不可无损寻址；无请求级 loopback 判断（配置层保证）；无单请求取消/限流；无建目录幂等键。均在契约 §9 或 review Hold 中记录。
- 本工序尚未归档；client 实现与编排侧收敛已完成，待运行中完整 CLI 的联调与 UI 入口接入后再决定关闭并移入 `history/works/`。
