---
layer: works
module: global
status: active
updated: 2026-12-19
procedure: 2026-12-19-workspace-files
level: P1
---

# 工序：client 工作区文件面（W-01–W-03）

> 上游：编排侧 [`client-handoff.md`](../../../../agent-flow-orchaster/docs/works/2026-12-17-client-workspace-management/client-handoff.md)；上游需求 `REQ-0009` / 场景 `SCN-0310`（编排侧）。
> 用户 2026-12-19 指示：先分析审视方案；没有阻碍则先规划并实现，整理实际方案后再让编排侧调整或收敛。本工序按此执行，client 侧不等待编排侧改码。

## 1 范围

| 做 | 不做 |
|---|---|
| 在观测 HTTP 服务上新增 `W-01`–`W-03`：列目录、读文本、建一级空目录 | 改编排侧代码/契约副本；UI 入口与选择器 |
| 新增 `CMP-workspace-files` 组件：任意绝对路径、无根白名单、符号链接按 OS 语义 | 文件写入/重命名/删除/上传/下载、递归建目录 |
| `[observability.http].workspace_files_enabled` 开关（默认关闭）与 `workspace-files` poll 能力声明 | 新增 URL、协议版本、观测面只读端点 |
| 路径/截断/二进制/符号链接/错误码契约与测试 | client 侧访问白名单、内容审计、内容日志 |
| 契约、组件规格、架构、ADR、风险/OQ、给编排侧的收敛项 | 真实跨仓库联调（见 `result.md` 的待办） |

## 2 任务表

| ID | 类型 | 组件 | 内容 | 状态 |
|---|---|---|---|---|
| `T-WSF-01` | design | `CMP-workspace-files` / `CMP-observer` / `CMP-cli` | 组件切分、契约 `client-workspace-files-v1`、决策记录 | 完成 |
| `T-WSF-02` | change | `CMP-workspace-files` | 路径校验、列目录/读文本/建目录、错误映射、文本判定 | 完成 |
| `T-WSF-03` | change | `CMP-observer` | W 路由、方法/请求体边界、鉴权、health 字段、组合根装配 | 完成 |
| `T-WSF-04` | change | `CMP-gateway` / `CMP-cli` | 配置开关与校验、poll 能力头（组合根注入） | 完成 |
| `T-WSF-05` | test | 上述组件 | 组件/HTTP/配置/能力/serve 场景测试 | 完成 |
| `T-WSF-06` | docs | 契约/规格/架构/plan | 契约、组件规格、架构、ADR、risks、open-questions、roadmap | 完成 |
| `T-WSF-07` | handoff | 编排侧 | `contract-diff.md`：响应上限、错误码、语义口径收敛项 | 完成（编排侧 2026-12-19 收敛，默认 8 MiB，提交 `db0a26b`） |
| `T-WSF-08` | ops | dev client | 在本机 git 忽略配置开启 `workspace_files_enabled`，由外部监督进程拉起；health/API-66 验证 | 完成 |

## 3 定级与确认

- **P1**：新增一个 L0 组件与公共 HTTP 契约、扩大 HTTP 面的能力（任意可读路径 + 建目录）、跨仓库消费者需要调整响应上限；触及组件切分、公共契约、安全面与跨团队边界。
- 人工门：P1 需人参与模块切分与契约定义并最终确认。用户 2026-12-19 明确要求「先规划并实现，整理出实际方案再让编排侧调整或收敛」，据此先落 client 实现与契约；最终合并前再由用户看 diff 与本评审记录确认。
- 本机 dev 配置：`[observability.http].workspace_files_enabled=true` 已写入 git 忽略的 `.agent-flow-client/orchaster-stub/client.toml`；dev 环境由外部监督进程自动拉起，该配置不进仓库。
- 关键取舍见 [`review.md`](review.md)。

## 4 验收标准

1. 默认关闭时不声明能力；开启且观测 HTTP 启动成功后 poll 头为 `run-inputs,workspace-files`；HTTP 启动失败或关闭时不声明。
2. `W-01` 省略 `path` 返回 home；指定路径列一层；类型/大小/mtime、目录优先排序、2000 条与 `truncated`。
3. `W-02` 文本读取、1 MiB 截断、UTF-8 字符边界、二进制元数据、NUL 判定；不落盘、不记录内容。
4. `W-03` 建一级目录成功/已存在/父目录缺失/父路径非目录/不递归/符号链接目标；`201/409/404/403/400` 与错误码符合契约。
5. 鉴权 401/403、方法 405、请求体 8000 字节边界（413）、关闭行为 403 `workspace_files_disabled`。
6. 任意路径与符号链接按 OS 语义；与编排侧 `ensureWorkspacePath` 同一路径校验口径。
7. 契约、组件规格、架构、ADR、风险/OQ 与编排侧收敛项落盘。
8. `bun run check` 全绿（typecheck + test + docs:check + quality:gate）。

## 5 装载清单

- 上游交接：`../agent-flow-orchaster/docs/works/2026-12-17-client-workspace-management/{client-handoff,proposal,review,result}.md`
- 现有契约：`docs/design/contracts/{client-observability-v1,executor-http-v3}.md`
- 现有规格：`docs/design/components/CMP-{observer,workspace,gateway,cli}/spec.md`
- 代码：`src/components/{observer,workspace-files,workspace,gateway,cli}/`、`src/components/cli/{observer-setup,serve-compose,observability-config}.ts`
- 测试：`tests/components/{workspace-files,observer,cli,gateway}/`、`tests/scenarios/v3-serve.test.ts`
