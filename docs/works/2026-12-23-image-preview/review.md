---
layer: works
module: global
status: active
updated: 2026-12-23
procedure: 2026-12-23-image-preview
level: P2
---

# 评审：client 图片原始字节读取（`O-12` / `W-04`）

## 1 结论

**通过（client 范围）**。blocker 0；decision 8 已落契约/测试；hold 4 已登记（见下）。实现覆盖提案的 `O-12` / `W-04`、`file-preview-images` 能力、共享魔数规则、8 MiB 上限与错误 `details`，未发现与提案的结构性偏差。

- 上游用户 2026-12-23 已确认契约按提案执行、顺序为先 client、再 orchaster、最后 UI；本工序按此实现。
- P2 最终确认：合并/交付编排侧前由用户看本评审与 diff 确认；本记录不代替该确认。

## 2 Blocker

无。

## 3 Decision now

| 编号 | 决策 | 依据 | 落点 |
|---|---|---|---|
| `D-01` | 共享图片规则放 `src/components/shared/image.ts` 纯模块；不新增组件 | 提案要求共享纯模块；两处路径语义不同，但白名单/上限/魔数必须同源 | 共享模块；`TC-IMG-001`–`003`；架构 §4 |
| `D-02` | 端口最小接口 `readImage → { mediaType, bytes }`；响应 `content-length` 由字节长度计算，不返回 `content-disposition` | 响应不需要文件名；提案明确不承诺 `content-disposition`、不返回 `Range`/`ETag` | `http-types.ts`；`http.ts#binary`；`TC-IMG-101`/`102` |
| `D-03` | 观测面错误信封增加可选 `details`；`RunFileError`/`WorkspaceFilesError` 允许携带；图片 413 带 `limit`/`maxBytes`，魔数不符 415 带 `reason` | 提案要求 `details`；既有错误不强制携带，保持兼容 | `http.ts#errorResponse`；`TC-IMG-103`/`104` |
| `D-04` | `file-preview-images` 在观测 HTTP 启动成功即声明，与 `workspace_files_enabled` 无关；`W-04` 仍受该开关约束；`workspace-files` 语义不变 | 提案建议口径；运行文件图片预览不应被工作区开关阻断 | `poll-capabilities.ts`；`TC-IMG-110`/`TC-WSF-110`；`v3-serve` 场景 |
| `D-05` | 判定顺序：run/路径/类型 → 越界 → 8 MiB → 读取与魔数；`O-12` 按运行文件面现状拒绝符号链接，`W-04` 跟随符号链接；非普通文件 415 不带 `details` | 与 `O-10`/`W-02` 既有语义一致；尺寸先于读取避免超限读取 | `CMP-workspace`/`CMP-workspace-files` 实现；`TC-IMG-004`–`007`、`103`/`104` |
| `D-06` | 魔数口径固化：BMP 需 `BM` + 合法且完整的 DIB 头；AVIF 首个 `ftyp` box 的 major 或 compatible brand 含 `avif`/`avis` | 提案只给口径，需可测实现；避免任意字节误判为图片 | 共享模块；`TC-IMG-003` |
| `D-07` | 单请求最多缓冲 8 MiB，不流式、不新增并发限流；`Range`/`ETag`/缓存不做 | 客户端可先 `stat` 且响应需 `content-length`；实现简单可控；接受风险登记到 `risks.md` | `readImage` 实现；`risks.md`；`TC-IMG-005`/`007` |
| `D-08` | `O-12` 的 `realpath` 失败按 errno 映射（`EACCES` → 403、`ENOENT` → 404 等），不再回退成 `path_escape`；`O-10` 保持既有行为不改 | 不可读文件应返回 `file_permission_denied`；本工序不回改既有 `O-10` 语义 | `workspace/files.ts#realpathOrThrow`；`TC-IMG-106` |

## 4 Verified sound

| 范围 | 证据 |
|---|---|
| 六种真实图片 | `TC-IMG-101`（`O-12`）/`102`（`W-04`）：200、`content-type`、`content-length` 等于文件大小、响应体字节一致；`cache-control: no-store`、`x-content-type-options: nosniff`；无 `etag`/`accept-ranges`/`content-disposition` |
| 魔数与反例 | `TC-IMG-001`–`003`：PNG/JPEG/GIF/WebP/BMP/AVIF 正例；文本伪装、SVG、PDF、ZIP、伪造 BMP/AVIF、截断头反例 |
| 8 MiB 边界 | `TC-IMG-005`（W-04）/`007`（O-12）：恰好 8 MiB 通过；+1 字节 413 且 `details` 完整 |
| 路径/类型/缺失/越界/权限 | `TC-IMG-004`/`006`、`103`/`104`/`106`：绝对/相对校验、越界、符号链接跟随/拒绝、目录、缺失、`run_not_found`/`run_gone`、`workspace_files_disabled`、403 `file_permission_denied` |
| 鉴权/方法/未知路径 | `TC-IMG-105`：401、405、404；鉴权顺序沿用观测面 |
| 能力声明 | `TC-IMG-110`/`TC-WSF-110`；`v3-serve`：观测 HTTP 开启/关闭、工作区文件面开启三种路径的 poll 头 |
| 既有面回归 | 全量 `bun test`：328 pass / 0 fail（48 文件）；`O-01`–`O-11` 与 `W-01`–`W-03` 原测试全部通过 |
| 不落盘/不记录内容 | 代码检查：`readImage` 只读文件并返回字节；不调用 logger、不写状态目录、不缓存 |
| 本机 dev client | reload 后 serve pid 53774（第 36 次）；health `ok`、`workspaceFilesEnabled=true`；`W-04` 对临时 PNG 实测 200、`content-type: image/png`、`content-length: 73`、响应体与文件一致 |
| 契约与文档 | 两份契约、`executor-http-v3` 副本（`C-21`/`K-03`/`K-04`）、组件规格、架构、测试矩阵、风险与路线图已同步；`docs:check` 通过（2 个场景索引无 diff） |
| 工程门禁 | `bun run check`：typecheck、`bun test`、`docs:check`、`quality:gate`（Q-01–Q-16 全 PASS）通过 |

## 5 Hold

| 编号 | 事项 | 不阻塞理由 / 去向 |
|---|---|---|
| `H-01` | 真实跨仓库联调（编排侧 `API-69`/`API-70`） | 提案约定 client 完成后编排侧再实现；本工序已用真实 HTTP 与真实图片样本验证 client 面；见 `result.md` §4 |
| `H-02` | 图片请求的内存缓冲与并发限流 | 单请求上限 8 MiB；HTTP 面沿用既有 Bearer/loopback 与无并发限流边界；已登记 `risks.md`；流式/限流另立决策 |
| `H-03` | 编排侧权威契约需同步 client 口径 | client 副本已补 `file-preview-images`/`C-21`/`K-03`/`K-04`；编排侧在实现 `API-69`/`API-70` 时同步其权威副本；不阻塞 client |
| `H-04` | SVG/PDF/ZIP 等不支持；UI 接入不在本仓库 | 提案明确首期不支持 SVG；白名单外返回 415；UI 由 UI 项目另行接入 |

## 6 命令

```text
bun run check
# typecheck + 328 tests + docs:check + quality:gate，全部通过
```

## 7 确认记录

- 2026-12-23：上游用户确认契约按提案执行（8 MiB、六种图片、`file-preview-images`、`API-69`/`API-70`、先 client 后 orchaster 最后 UI）。
- 2026-12-23：client 实现完成，等待用户最终确认后交付编排侧。
