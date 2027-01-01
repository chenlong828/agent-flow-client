import type { RuntimeFailure, SessionOutcome } from "../executor/ports.ts";
import type { ErrorClass, ResultStatus, TaskError, TaskResult } from "../executor/types.ts";
import { SIGNAL_LIMITS, type TaskSignal } from "../signal/contract.ts";
import { sanitizeUsage } from "../shared/usage.ts";
import { EXTERNAL_INTERRUPT_CODES } from "./interrupt.ts";

/** 结果体里除 message 与 signals 之外字段的 JSON 开销余量（A-04）。 */
const RESULT_JSON_GUARD_BYTES = 1024;

export type ResultContext = {
  taskId: string;
  attempt: number;
  maxResultBytes: number;
  /** `CMP-signal.collect` 采集到的信号；只在 succeeded 时写入结果（A-04/A-05）。 */
  signals?: TaskSignal[];
  startedAt?: string;
  finishedAt?: string;
};

export type ErrorMapping = {
  class: ErrorClass;
  code: string;
};

export type TruncatedText = { text: string; truncated: boolean };

export const TRUNCATION_MARKER = "\n…[truncated]";

type MappingRule = { codes: readonly string[]; class: ErrorClass };

const MAPPING: readonly MappingRule[] = [
  { codes: ["not_prepared", "layout_invalid", "path_escape", "permission_denied", "disk_full"], class: "workspace" },
  { codes: ["download_failed", "checksum_mismatch", "unpack_failed", "invalid_skill_format", "io_error", "package_not_found", "input_fetch_failed", "input_checksum_mismatch", "input_path_invalid"], class: "asset" },
  { codes: ["spawn_failed", "process_exited", "prompt_failed", "session_log_too_large"], class: "runtime" },
  { codes: EXTERNAL_INTERRUPT_CODES, class: "runtime" },
  { codes: ["protocol_error", "signal_prepare_failed", "signal_mount_failed"], class: "protocol" },
  { codes: ["cancelled"], class: "cancelled" },
  { codes: ["timeout", "prompt_timeout", "idle_timeout"], class: "timeout" },
  { codes: ["unsupported_protocol", "unauthorized", "task_not_found", "payload_too_large"], class: "scheduler" },
  { codes: ["internal_error"], class: "internal" },
];

/** 组件稳定错误码 → ErrorClass；未知错误归 internal（CMP-result）。 */
export function classify(error: RuntimeFailure | { code: string; message: string }): ErrorMapping {
  for (const rule of MAPPING) {
    if (rule.codes.includes(error.code)) return { class: rule.class, code: error.code };
  }
  return { class: "internal", code: error.code };
}

/** 按 UTF-8 字节截断；含标记的总字节数不超过 maxBytes。 */
export function truncate(text: string, maxBytes: number): TruncatedText {
  if (maxBytes < 0) throw new RangeError("maxBytes 不能为负");
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return { text, truncated: false };
  const markerBytes = Buffer.byteLength(TRUNCATION_MARKER, "utf8");
  if (maxBytes < markerBytes) return { text: "", truncated: true };
  let budget = maxBytes - markerBytes;
  let out = "";
  for (const char of text) {
    const bytes = Buffer.byteLength(char, "utf8");
    if (bytes > budget) break;
    out += char;
    budget -= bytes;
  }
  return { text: `${out}${TRUNCATION_MARKER}`, truncated: true };
}

/** ACP 停止原因归一；未知值原样保留。 */
export function mapStopReason(raw: string | null): { value: string | null; unknown: boolean } {
  if (raw === null) return { value: null, unknown: false };
  const known = ["end_turn", "max_tokens", "max_turn_requests", "refusal", "cancelled"];
  return { value: raw, unknown: !known.includes(raw) };
}

/** 从 SessionOutcome 组装 TaskResult；纯函数，不抛业务异常。 */
export function assemble(outcome: SessionOutcome, ctx: ResultContext): TaskResult {
  const status = statusOf(outcome);
  const signals = status === "succeeded" ? attachSignals(ctx.signals) : undefined;
  const signalsBytes = signals === undefined ? 0 : Buffer.byteLength(JSON.stringify(signals), "utf8");
  const budget = signals === undefined
    ? ctx.maxResultBytes
    : Math.max(0, ctx.maxResultBytes - signalsBytes - RESULT_JSON_GUARD_BYTES);
  const truncated = truncate(outcome.finalText, budget);
  const error = outcome.error === undefined ? null : toTaskError(outcome.error);
  return {
    taskId: ctx.taskId,
    attempt: ctx.attempt,
    status,
    ...(outcome.sessionId === "" ? {} : { sessionId: outcome.sessionId }),
    message: truncated.text,
    truncated: truncated.truncated,
    stopReason: status === "succeeded" ? mapStopReason(outcome.stopReason).value : null,
    usage: sanitizeUsage(outcome.usage),
    error,
    ...(signals === undefined ? {} : { signals }),
    ...(ctx.startedAt === undefined ? {} : { startedAt: ctx.startedAt }),
    ...(ctx.finishedAt === undefined ? {} : { finishedAt: ctx.finishedAt }),
  };
}

/** 只保留最后窗口内的信号；整段超 16 KiB 时丢弃（不截断 reason）。 */
function attachSignals(signals: TaskSignal[] | undefined): TaskSignal[] | undefined {
  if (signals === undefined || signals.length === 0) return undefined;
  const window = signals.slice(-SIGNAL_LIMITS.maxCount);
  if (Buffer.byteLength(JSON.stringify(window), "utf8") > SIGNAL_LIMITS.maxBytes) return undefined;
  return window;
}

function statusOf(outcome: SessionOutcome): ResultStatus {
  if (outcome.error === undefined) return "succeeded";
  if (outcome.error.class === "cancelled") return "cancelled";
  if (outcome.error.class === "timeout") return "timeout";
  return "failed";
}

function toTaskError(error: RuntimeFailure): TaskError {
  const mapping = classify(error);
  return { class: mapping.class, code: mapping.code, message: error.message };
}
