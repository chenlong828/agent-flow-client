# 文档导航

先读仓库根目录的 [README](../README.md) 了解项目能力与快速开始；需要了解系统如何组织、有哪些契约和组件时，从这里进入。

## 推荐阅读顺序

1. [系统架构](design/architecture.md)：定位、运行模型、接口面、组件、主流程、关键不变量与数据所有权。
2. [执行面契约 v3](design/contracts/executor-http-v3.md)：调度器与 client 之间的字段级契约。
3. [只读观测面](design/contracts/client-observability-v1.md) 与 [工作区文件面](design/contracts/client-workspace-files-v1.md)：client 暴露的受控 HTTP 面。
4. [组件规格](design/components/)：每个组件的职责、内部功能、端口实现与验证入口。
5. [业务场景](design/scenarios/)：[执行节点并回传结果](design/scenarios/execution-plane/node-execution/execute-node-and-report/scenario.md)、[配置 client 并完成自检](design/scenarios/execution-plane/run-preparation/configure-and-self-check/scenario.md)、[读取 Subagent 观测数据](design/scenarios/execution-plane/observability/read-subagent-observations/scenario.md)。
6. [测试矩阵](design/test-matrix.md)：场景用例到测试文件的映射。
7. [路线图](plan/roadmap.md)、[风险](plan/risks.md)、[开放问题](plan/open-questions.md)。

## 目录与状态

文档按「五态分离」组织，位置即状态：

| 目录 | 回答什么 | 说明 |
|---|---|---|
| [requirements/](requirements/) | 为什么做 | 稳定编号的需求卡，只写问题与约束。 |
| [plan/](plan/) | 接下来做什么 | 路线图、风险与开放问题；不记录已完成工作的流水账。 |
| [design/](design/) | 系统现在是什么 | 现行设计的唯一依据。字段级契约在 `contracts/`，组件在 `components/`，场景在 `scenarios/`。 |
| [works/](works/) | 正在或近期做过什么 | 工序说明、过程与验收证据；结论应回填到 `design/`。 |
| [history/](history/) | 怎么走到这里 | 已归档的工序、被取代的契约与决策记录。冻结只读，不作为现行设计依据。 |

现行设计只放在 `design/`。如果历史文档与 `design/` 冲突，以 `design/` 为准。

## 组件入口

`design/components/` 下每个组件一份 `spec.md`：

- 入口与组合：[`CMP-cli`](design/components/CMP-cli/spec.md)
- 执行编排：[`CMP-executor`](design/components/CMP-executor/spec.md)、[`CMP-result`](design/components/CMP-result/spec.md)
- 外部适配：[`CMP-gateway`](design/components/CMP-gateway/spec.md)、[`CMP-runtime`](design/components/CMP-runtime/spec.md)、[`CMP-workspace`](design/components/CMP-workspace/spec.md)、[`CMP-assets`](design/components/CMP-assets/spec.md)、[`CMP-store`](design/components/CMP-store/spec.md)
- 信号与观测：[`CMP-signal`](design/components/CMP-signal/spec.md)、[`CMP-observability`](design/components/CMP-observability/spec.md)、[`CMP-observer`](design/components/CMP-observer/spec.md)、[`CMP-workspace-files`](design/components/CMP-workspace-files/spec.md)

## 文档约定

- 内容文档带 frontmatter：`layer`、`module`、`status`、`updated`。
- 现行文档只写当前事实；变更过程与取舍放到 `works/` 或 `history/`。
- 场景索引 `design/scenarios/_index.md` 是生成物，由 `bun run docs:index` 生成、`bun run docs:check` 校验，不手改。
- 文档写作规则见 `.agents/skills/doc-layout-spec`。
