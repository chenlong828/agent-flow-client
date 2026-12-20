---
layer: history
module: global
status: frozen
updated: 2026-12-19
---

# 2026-12-19 client 工作区文件面（W-01–W-03）

## 背景

- 编排侧完成客户端工作区管理（`REQ-0009` / `SCN-0310`），`API-63`–`API-68` 已实现，并产出交接草案 [`client-handoff.md`](../../../../agent-flow-orchaster/docs/works/2026-12-17-client-workspace-management/client-handoff.md)。
- 交接要求 client 在现有观测 HTTP 服务上新增 `/workspace/*` 三个接口、配置开关与 `workspace-files` 能力。2026-12-19 用户先要求审视方案；审视发现挂载路径口径、1 MiB/2 MiB 上限冲突、符号链接/二进制/错误语义未定义等缺口，但均可由 client 侧定清，不构成无法实现的结构性阻碍。
- 用户 2026-12-19 指示：没有阻碍则先规划并实现，整理实际方案后再让编排侧调整或收敛。
- 本轮实现记录见 [`docs/works/2026-12-19-workspace-files/`](../../works/2026-12-19-workspace-files/brief.md)。

## 决策

1. **新增 L0 组件 `CMP-workspace-files`**，实现 `WorkspaceFilesPort`（由 `CMP-observer` 定义），负责绝对路径校验、列目录、读文本、建一级目录。它与 `CMP-workspace` 的 run 根约束语义相反，不共用 `WorkspaceFileReader`。
2. **HTTP 路由仍由 `CMP-observer` 承载**：在 `/api/v1/observability/workspace/*` 提供 `W-01`–`W-03`，复用现有 base、Bearer、错误信封与请求限制；观测面 `O-01`–`O-11` 的只读/GET 语义不变，另立契约 [`client-workspace-files-v1`](../../design/contracts/client-workspace-files-v1.md)。
3. **默认关闭且显式开启**：`[observability.http].workspace_files_enabled` 默认 `false`，要求 `enabled=true`；只有 HTTP 启动成功且开关开启时，poll 追加 `workspace-files` 能力（`run-inputs,workspace-files`）。关闭时 `/workspace/*` 返回 `403 workspace_files_disabled`。
4. **路径与语义按实际 OS 能力定**：路径校验与编排侧 `ensureWorkspacePath` 逐条一致；不设根白名单；符号链接按 OS 语义跟随，列表条目用 `lstat`，请求路径回显不返回 `realpath`；读取窗口 1 MiB，NUL 或非法 UTF-8 判二进制，截断保证 UTF-8 字符边界。
5. **请求边界**：`W-03` 请求体上限 8192 字节，超限用标准 `413 payload_too_large`（交接草案写 400，作为收敛项交编排侧）；未知字段忽略；`W-03` 原子 `mkdir`、无幂等键。
6. **条目/内容容量归属不变**：client 强制 2000 条 / 1 MiB，不按 JSON 转义后的体积再截断；编排侧消费方负责其 JSON 响应上限（当前 2 MiB 不够，需至少 8 MiB，登记为 `OQ-029` / 风险）。
7. **鉴权**沿用观测面：非空 token 要求 Bearer；token 为空时由配置层限制为 loopback 监听，不做请求级来源判断。

## 备选与否决

| 方案 | 结论 | 理由 |
|---|---|---|
| 把文件面塞进 `CMP-workspace` | 否决 | 该组件拥有容器/run 根的越界拒绝策略；任意路径面与之相反，混在一起会让「路径约束」变成两个方向 |
| 把文件面塞进 `CMP-observer` 自身逻辑 | 否决 | observer 的职责是只读观测与 HTTP 宿主；任意路径文件操作有独立契约与错误语义 |
| 新增独立 HTTP 服务/第二 URL | 否决 | 交接明确复用同一 base/Bearer；新增 URL 会增加发现、配置与鉴权面 |
| 复用 `WorkspaceFileReader` | 否决 | 它是相对路径 + run 根约束，且读取拒绝符号链接；新面需要任意绝对路径与跟随符号链接 |
| client 按 JSON 转义体积截断内容 | 否决 | 与既有「原始上限归 client、JSON 上限归消费方」的限额归属冲突；会让 1 MiB 承诺依赖转义内容 |
| 请求级 loopback 来源校验 | 暂不做 | 现有配置层已拒绝非 loopback 无 token；新增请求级判断属于观测面公共行为变更，另立 |

## 影响

- 组件表新增 `CMP-workspace-files`；`CMP-observer` 增 W 路由与 `WorkspaceFilesPort`；`CMP-gateway` 能力头支持额外 token；`CMP-cli` 增配置键与装配。
- 契约：新增 `client-workspace-files-v1`；`client-observability-v1` 增 health 字段、配置键与指针；`executor-http-v3` 增 `workspace-files` 能力声明与 `C-20`/§11.9。
- 编排侧需要收敛：`W-01`/`W-02` 的 JSON 响应上限至少 8 MiB；错误表增 413/403/405/404；补 `workspace-files` 能力与符号链接/截断语义。见 [`contract-diff.md`](../../works/2026-12-19-workspace-files/contract-diff.md)。
- 风险：任意可读路径面默认关闭；编排侧 2 MiB 上限的合法响应误判已登记 `risks.md` 与 `OQ-029`。
