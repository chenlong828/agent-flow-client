---
layer: works
module: global
status: active
updated: 2026-12-23
procedure: 2026-12-23-image-preview
level: P2
---

# 工序：client 图片原始字节读取（`O-12` / `W-04`）

> 上游：编排侧 [`client-proposal.md`](../../../../agent-flow-orchaster/docs/works/2026-12-23-image-preview/client-proposal.md)（`REQ-0012`，由 `REQ-0044` 转交）。
> 用户确认（2026-12-23）：契约按提案建议执行；顺序为先 client、再 orchaster、最后 UI。本工序实现 client 侧 `T-IMG-02`。

## 1 范围

| 做 | 不做 |
|---|---|
| 在观测 HTTP 服务上新增 `O-12`（运行文件图片原始字节）与 `W-04`（工作区文件图片原始字节） | SVG/PDF/ZIP 等非白名单类型；Range、ETag、缓存、上传/下载/写入 |
| 新增共享纯模块：8 MiB 上限、MIME 白名单、魔数识别 | 新增组件或有状态服务；新增配置键；新 URL/协议版本 |
| `CMP-workspace` / `CMP-workspace-files` 各增加图片读取方法，复用现有路径与错误语义 | 改造 `O-09`/`O-10`、`W-01`–`W-03` 的既有字段与限制 |
| poll 能力 `file-preview-images`（观测 HTTP 启动成功即声明；`W-04` 仍受 `workspace_files_enabled` 约束） | UI 渲染、编排侧 `API-69`/`API-70` 与 BFF 转发 |
| 契约、组件规格、架构、测试矩阵、计划文档与测试 | 图片内容转 JSON/base64、写日志、落盘 |

## 2 任务表

| ID | 类型 | 组件 | 内容 | 状态 |
|---|---|---|---|---|
| `T-IMG-02a` | design | global | 组件级方案、契约 diff、P2 定级与确认记录 | 完成 |
| `T-IMG-02b` | change | 共享纯模块 | `src/components/shared/image.ts`：8 MiB、白名单、魔数识别 | 完成 |
| `T-IMG-02c` | change | `CMP-workspace` | `WorkspaceFileReader.readImage`：run 根内路径、拒绝符号链接/非普通文件 | 完成 |
| `T-IMG-02d` | change | `CMP-workspace-files` | `AbsoluteWorkspaceFiles.readImage`：绝对路径、跟随符号链接、非普通文件 | 完成 |
| `T-IMG-02e` | change | `CMP-observer` | `O-12`/`W-04` 路由、二进制响应助手、错误信封 `details` | 完成 |
| `T-IMG-02f` | change | `CMP-cli` | `file-preview-images` 能力声明 | 完成 |
| `T-IMG-02g` | test | 上述组件 | 魔数/上限/路径/错误/能力/HTTP/组合根/serve 场景测试 | 完成 |
| `T-IMG-02h` | docs | global | 契约、组件规格、架构、测试矩阵、计划文档 | 完成 |

## 3 定级与确认

- **P2**：新增两个兼容性端点、扩展两份公共契约与能力 token，跨 `CMP-workspace` / `CMP-workspace-files` / `CMP-observer` / `CMP-cli` 四组件；不新增组件、不改模块边界、不改数据所有权、不新增配置键。方案由提案固定，client 侧只补错误 `details` 与边界口径。
- **人工门**：上游用户 2026-12-23 已确认契约按提案执行；P2 最终确认在合并前由用户看实际 diff 与 [`review.md`](review.md)。本工序先实现、测试、落文档，再提交评审。
- 设计取舍与契约 diff 见 [`design.md`](design.md) 与 [`review.md`](review.md)。

## 4 验收标准

1. 真实 PNG/JPEG/GIF/WebP/BMP/AVIF 经 `O-12` 与 `W-04` 返回 `200`、正确 `content-type`、`content-length` 等于文件大小、`cache-control: no-store`、`x-content-type-options: nosniff`，响应体字节与文件一致。
2. 文本伪装 `.png`、SVG、PDF、ZIP 返回 `415 unsupported_file`，`details.reason=unsupported_image_format`；目录、非普通文件按现有语义返回 `415`；运行文件面的符号链接按现状拒绝。
3. 恰好 8 MiB 通过；8 MiB + 1 字节返回 `413 payload_too_large`，`details.limit=preview_image_bytes`、`details.maxBytes=8388608`。
4. 路径越界、缺失文件、权限不足、run 不存在/已清理、工作区文件面关闭分别返回约定错误；`W-04` 关闭为 `403 workspace_files_disabled`，`O-12` 不受该开关影响。
5. 观测 HTTP 启动成功时 poll 声明 `file-preview-images`；`workspace-files` 仍按原开关声明；HTTP 未启动不声明。
6. 现有 `O-01`–`O-11`、`W-01`–`W-03` 测试不回归；`bun run typecheck`、`bun test`、`bun run docs:check`、`bun run quality:gate` 通过。

## 5 装载清单

- 上游提案与设计：`../../../../agent-flow-orchaster/docs/works/2026-12-23-image-preview/{client-proposal,design,brief}.md`、`fixtures/README.md`
- 现有契约：[`client-observability-v1`](../../design/contracts/client-observability-v1.md)、[`client-workspace-files-v1`](../../design/contracts/client-workspace-files-v1.md)
- 现有规格：[`CMP-observer`](../../design/components/CMP-observer/spec.md)、[`CMP-workspace`](../../design/components/CMP-workspace/spec.md)、[`CMP-workspace-files`](../../design/components/CMP-workspace-files/spec.md)
- 代码：`src/components/{observer,workspace,workspace-files,cli,shared}/`
- 测试：`tests/components/{observer,workspace-files,cli}/`、`tests/scenarios/v3-serve.test.ts`
- 先例工序：[`2026-12-19-workspace-files`](../2026-12-19-workspace-files/brief.md)
