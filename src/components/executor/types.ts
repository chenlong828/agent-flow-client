import type { SkillSet } from "./contract-types.ts";
import type { ResultSignalContract, TaskSignal } from "../signal/contract.ts";

/**
 * CMP-executor 值类型（executor-http-v2 §5）。
 * 端口接口在 `ports.ts`，调度器端口在 `scheduler-port.ts`。
 */

export type TaskId = string;
export type InstanceId = string;
export type NodeId = string;
export type SessionId = string;

export type {
  ArchiveAck,
  ArchiveRequest,
  FinishedTask,
  PollRequest,
  PollResponse,
  ResultAck,
  RunningTask,
  SessionLogAck,
  SkillPackage,
  SkillSet,
  StoredStatus,
} from "./contract-types.ts";

/** 本地状态：received → running → settled（结果落盘） → reported（已 accepted）。 */
export type TaskState = "received" | "running" | "settled" | "reported";

export type ResultStatus = "succeeded" | "failed" | "cancelled" | "timeout";

export type ErrorClass =
  | "workspace"
  | "asset"
  | "runtime"
  | "protocol"
  | "cancelled"
  | "timeout"
  | "scheduler"
  | "internal";

/** `P-02` 结果用量（`dashboard-stats-v1` §2.1 加法扩展；旧字段语义不变）。 */
export type TaskUsage = {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  totalTokens?: number;
};

/** 兼容旧名；与 `TaskUsage` 等价。 */
export type Usage = TaskUsage;

export type TaskError = {
  class: ErrorClass;
  code: string;
  message: string;
};

export type TaskResult = {
  taskId: TaskId;
  attempt: number;
  status: ResultStatus;
  sessionId?: SessionId;
  message: string;
  truncated: boolean;
  stopReason: string | null;
  usage: Usage | null;
  error: TaskError | null;
  /** v3 加法（`C-14`）：结构化信号；只在 succeeded 且采集到合法信号时出现。 */
  signals?: TaskSignal[];
  startedAt?: string;
  finishedAt?: string;
};

export type TaskRequest = {
  taskId: TaskId;
  instanceId: InstanceId;
  nodeId: NodeId;
  attempt: number;
  /** v3 加法：运行归属；手工任务可缺。 */
  runId?: string;
  prompt: string;
  workspacePath: string;
  taskSpacePath: string;
  timeoutMs: number;
  skillSet: SkillSet;
  /** v3 加法（`C-13`）：编排侧下发的信号契约；存在即表示本节点必须走 MCP 信号。 */
  resultSignal?: ResultSignalContract;
  /** v3 加法（`C-13`）：review 额外挂载的确认工具契约（`confirmation_request`，`required=false`）。 */
  confirmation?: ResultSignalContract;
  /** 第二场景预留（§5.5，`T-RVM-09`）：续跑已有 session；缺省表示新建。 */
  resumeSessionId?: SessionId;
  /** v3 加法（REQ-0115）：续跑可选人工提示词；缺省表示默认继续语义。 */
  resumePrompt?: string;
};

/** 初始资料图片媒体类型（4 类闭集）。 */
export type RunInputImageMediaType = "image/png" | "image/jpeg" | "image/webp" | "image/gif";

/** 初始资料通用附件媒体类型（3 类闭集）。 */
export type RunInputAttachmentMediaType = "text/markdown" | "application/zip" | "application/octet-stream";

/** `EXE-06` 初始资料媒体类型闭集：图片 + 通用附件（共 7 类）。 */
export type RunInputMediaType = RunInputImageMediaType | RunInputAttachmentMediaType;

/** 执行面初始资料（`EXE-06/07`）：图片与通用附件，`downloadPath` 相对 executor base。 */
export type ExecutorRunInput = {
  inputId: string;
  /** 服务端清洗/去重后的 task-space 文件名；client 仍做二次校验。 */
  name: string;
  mediaType: RunInputMediaType;
  sizeBytes: number;
  sha256: string;
  downloadPath: string;
};

export type TaskRecord = {
  v: 2;
  ts: string;
  taskId: TaskId;
  attempt: number;
  instanceId: InstanceId;
  nodeId: NodeId;
  state: TaskState;
  sessionId?: SessionId;
  result?: TaskResult;
};

export type OrphanRecord = {
  pid: number;
  pgid?: number;
  instanceId: InstanceId;
  taskId?: TaskId;
  createdAt: string;
  host: string;
};
