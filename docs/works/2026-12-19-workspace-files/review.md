---
layer: works
module: global
status: active
updated: 2026-12-19
procedure: 2026-12-19-workspace-files
level: P1
---

# 评审：client 工作区文件面

## 1 结论

**通过（client 范围）**。blocker 0；decision 8 已落契约/测试；hold 5 已登记（见 `result.md` 与 `contract-diff.md`）。实现覆盖交接草案的 `W-01`–`W-03`，并补齐了交接中未定义的挂载路径、符号链接、二进制/截断与错误边界。

- 用户 2026-12-19 指示先实现、再交编排侧收敛，作为本 P1 工序的开工确认；最终合并前需再看本评审与 diff。
- 无 client 侧 blocker：审视阶段提出的挂载路径、容量上限、符号链接/二进制语义均已定案落地；其中容量上限的消费方改动列为 decision，交编排侧执行。

## 2 Blocker

无。

## 3 Decision now

| 编号 | 决策 | 依据 | 落点 |
|---|---|---|---|
| `D-01` | 挂载点为 `{X-Observability-Url}/workspace/*`；默认完整路径 `/api/v1/observability/workspace/*` | 编排侧适配器用 `${base}${path}`，base 含 `/api/v1/observability`；编排侧测试断言完整路径 | 契约 §1；`server.ts` 在 BASE 下分派；`TC-WSF-101`/`103` |
| `D-02` | 新增 L0 组件 `CMP-workspace-files`，不复用 `WorkspaceFileReader`，不塞进 `CMP-workspace` | run 文件面是根内相对路径且拒绝符号链接；新面是任意绝对路径且跟随符号链接，语义相反 | 组件规格；`src/components/workspace-files/`；`TC-WSF-001`–`006` |
| `D-03` | `[observability.http].workspace_files_enabled` 默认 false；开启要求 `enabled=true`；仅 HTTP 启动成功且开关开启时 poll 追加 `workspace-files`；关闭时 `403 workspace_files_disabled` | 交接要求默认关闭 + 显式能力；避免配置矛盾时静默不可用 | 契约 §2；配置/能力/关闭测试；`TC-WSF-110`、v3-serve 场景 |
| `D-04` | 路径校验逐条复刻编排侧 `ensureWorkspacePath`（1–1024、绝对、控制字符、尾斜杠、`.`/`..`/空段、根 `/`、反斜杠合法） | 两端必须同口径，否则编排侧通过、client 拒绝会出现不可解释 400 | 契约 §4；`paths.test.ts` 正反例 |
| `D-05` | 列表条目用 `lstat`；请求路径跟随符号链接（读用 `stat`/`fstat`）；响应 `path` 回显请求；断链/环 404；建目录目标符号链接 409；条目目录优先、名称 UTF-16 码元升序 | 交接只写「按 OS 语义」，需固化可测语义；UI 需要类型/大小/mtime | 契约 §3.1/§3.3；`TC-WSF-001`/`005`/`006` |
| `D-06` | 读取窗口 1 MiB；NUL 或非法 UTF-8 判二进制；截断保证 UTF-8 字符边界；`truncated = size > 1 MiB`（二进制同样）；按窗口判定 | 交接未定义二进制判定与边界；既有 `TextDecoder(fatal)` 在 1 MiB 切到多字节字符时会误判二进制 | 契约 §3.2；`TC-WSF-003`/`004`（含 1 MiB 边界） |
| `D-07` | `W-03` 请求体上限 8192 字节，超限用 `413 payload_too_large`（交接为 400）；空/非法/非对象/缺 path 400；未知字段忽略；errno 映射见契约 §5；`ENOSPC` 等未知错误 500 且不带路径 | 采用标准状态码并保持 5xx 不泄漏系统信息；编排侧适配器已保留 4xx 状态/code | 契约 §5；`TC-WSF-104`；`fs-errors.ts` |
| `D-08` | client 保持原始上限 2000 条/1 MiB，不按 JSON 转义后体积再截断；编排侧 `W-01`/`W-02` 的 JSON 响应上限需从 2 MiB 提到至少 8 MiB | 实测 1 MiB 全引号 JSON=2,097,301 字节、全控制字符约 6.29 MiB；2000 条控制字符文件名约 3.23 MiB；否则合法响应会被判非法/502 | 契约 §6；`contract-diff.md` §1.1；`OQ-029`；`risks.md` |

## 4 Verified sound

| 范围 | 证据 |
|---|---|
| 编排侧调用路径/形状 | 适配器 `${base}${path}` 与编排侧测试期望完整路径；client `TC-WSF-101` 在完整 URL 上覆盖 list/content/create 响应形状 |
| O-01–O-11 回归 | 原有 285 个测试 + 新增测试全部通过；观测端点未改字段，health 只增加 `workspaceFilesEnabled` |
| 鉴权与方法 | `TC-WSF-103` 覆盖无/错 Bearer 401、正确 Bearer 200、GET/POST 方法 405、未知路径 404、base 外 404；鉴权在方法/参数前 |
| 配置 | 默认 false；开启要求 enabled=true，矛盾配置 `config_invalid`/退出 2；config 单元测试通过 |
| 能力声明 | `TC-WSF-110` 覆盖开关/HTTP 启动两个条件；gateway 单元测试覆盖 `run-inputs,workspace-files` 与去重；v3-serve 真实进程覆盖开启后的 poll 头 |
| 路径与内容边界 | 路径正反例、2000 条上限、1 MiB 截断、UTF-8 边界、NUL/非法 UTF-8、符号链接（文件/目录/断链/环）、建目录不递归均有测试 |
| 不落盘/不记录内容 | 组件不写状态目录、不写日志；响应 `no-store`/`nosniff` 由既有 `json()` 提供 |
| 工程门禁 | `bun run typecheck`、`bun test`（313 pass / 0 fail）、`bun run docs:check`、`bun run quality:gate`（Q-01–Q-16 全 PASS）均通过 |

## 5 Hold

| 编号 | 事项 | 不阻塞理由 / 去向 |
|---|---|---|
| `H-01` | 真实跨仓库联调（编排侧服务 + client `API-66`–`API-68`） | 本轮在 client 侧完成契约/HTTP/能力验证；联调需编排侧先调大响应上限；`contract-diff.md` §3、`result.md` |
| `H-02` | 两仓 `executor-http-v3` 副本已有历史差异（client 副本 11.8 为 run-inputs，编排侧 11.8 为 2026-12-11 口径） | 本轮只补 `workspace-files` 能力声明；两仓契约同步另行处理，不阻塞本面 |
| `H-03` | 非 UTF-8 文件名无法通过 JSON 无损寻址 | 契约 §9 记录为已知限制；未新增编码方案 |
| `H-04` | 无请求级 loopback 判断、无单请求取消/限流；慢文件系统可能先触发编排侧 5 秒超时 | 现有配置层保证空 token 只监听 loopback；超时只影响该管理请求，不影响执行；契约 §9 记录 |
| `H-05` | 建目录无幂等键，超时重试可能得到 409 `path_exists` | 原子 `mkdir` 结果可解释；调用方按已存在处理，契约 §5 |

## 6 命令

```text
bun run check
# typecheck + 313 tests + docs:check + quality:gate，全部通过
```

## 7 收口补记（2026-12-19）

- 编排侧已收敛：`db0a26b` 将 `CMP-observability-client` 默认 JSON 上限提高到 8 MiB；权威 `executor-http-v3`、消费方规格与交接件已补齐 `workspace-files` 能力、`C-20`、错误码与语义。见 [收敛结果](../../../../agent-flow-orchaster/docs/works/2026-12-19-workspace-files-convergence/result.md)。
- 真实联调：编排侧使用 client 源码 `createObserverHandler` + `AbsoluteWorkspaceFiles` 跑通 `API-63`–`API-68`（含 1 MiB 引号文本）。
- 本机 dev client：已在 git 忽略的 `.agent-flow-client/orchaster-stub/client.toml` 中显式开启 `workspace_files_enabled=true`；重启后 health `workspaceFilesEnabled=true`、`API-66` 返回 200。旧 attempts 未清理。
- 状态：`D-08` 已关闭；`H-01` 部分关闭（真实 client 模块联调已完成，运行中完整 CLI 的 `API-67`/`API-68`/`API-63`–`API-65` 仍待补）；`H-02`–`H-05` 保留。
