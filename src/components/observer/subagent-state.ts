/** 子代理状态语义（subagent-observability-v1 §3）：纯函数判定，不依赖 mtime/projcache/flock。 */

import type { DshLogEvent } from "./subagent-reader.ts";
import { asFiniteNumber, asRecord, asString, firstEventTimeMs } from "./subagent-utils.ts";

export type SubagentState = "active" | "completed" | "failed" | "cancelled" | "interrupted" | "unknown";
export type SubagentEndReason =
  | "completed"
  | "error"
  | "aborted"
  | "max-tokens"
  | "blocked"
  | "interrupted"
  | "forked"
  | "refusal"
  | "unknown"
  | null;
export type SubagentAvailability = "available" | "external" | "missing" | "corrupt" | "unsupported";
export type SubagentMode = "continuable" | "one-shot" | "external" | "unknown";
export type SubagentUsage = { inputTokens: number; outputTokens: number; totalTokens: number; cacheReadTokens: number };
export type SubagentOutput = { text: string; truncated: boolean; originalBytes: number };
export type SubagentError = {
  kind: string;
  code: string | null;
  message: string | null;
  truncated: boolean;
  originalBytes: number | null;
};

export type SettledNotice = { stopReason?: string; timeMs: number };
export type TurnEndError = { code: string | null; message: string | null };
export type TurnBoundary =
  | { kind: "none" }
  | { kind: "turn_start"; turn: number | null; timeMs: number | null }
  | {
      kind: "turn_end";
      turn: number | null;
      timeMs: number | null;
      endReason: SubagentEndReason;
      error: TurnEndError | null;
    };
export type ChildTurnFacts = {
  turnCount: number;
  startedAtMs: number | null;
  lastEventAtMs: number | null;
  lastBoundary: TurnBoundary;
};
export type SubagentStateInput = {
  attempt: { status: string; startedAt: string } | null;
  sessionActive: boolean;
  notice: SettledNotice | null;
  child: { availability: SubagentAvailability; facts: ChildTurnFacts } | null;
};
export type SubagentStateResult = {
  state: SubagentState;
  endReason: SubagentEndReason;
  finishedAtMs: number | null;
};

const KNOWN_END_REASONS = new Set([
  "completed",
  "error",
  "aborted",
  "max-tokens",
  "blocked",
  "interrupted",
  "forked",
  "refusal",
]);

export function normalizeSubagentMode(value: unknown): SubagentMode {
  if (value === "continuable" || value === "one-shot" || value === "external") return value;
  return "unknown";
}

/** 结束原因归一：缺失/空返回 null；未识别非空串返回 unknown。 */
export function normalizeEndReason(kind: unknown): SubagentEndReason {
  const value = asString(kind);
  if (value === null || value === "") return null;
  if (KNOWN_END_REASONS.has(value)) return value as Exclude<SubagentEndReason, null>;
  return "unknown";
}

export function stateForEndReason(endReason: SubagentEndReason): SubagentState {
  if (endReason === "completed") return "completed";
  if (endReason === "aborted") return "cancelled";
  if (endReason === "interrupted" || endReason === "forked") return "interrupted";
  if (isFailedEndReason(endReason)) return "failed";
  return "unknown";
}

export function isFailedEndReason(endReason: SubagentEndReason): boolean {
  return endReason === "error" || endReason === "max-tokens" || endReason === "blocked" || endReason === "refusal";
}

/** 从子日志事件提取 turn 边界与时间事实；状态/输出/用量/错误都以此为准。 */
export function extractTurnFacts(events: readonly DshLogEvent[]): ChildTurnFacts {
  let turnCount = 0;
  let startedAtMs: number | null = null;
  let lastEventAtMs: number | null = null;
  let lastBoundary: TurnBoundary = { kind: "none" };
  for (const event of events) {
    const eventTime = asFiniteNumber(event.time);
    if (eventTime !== null) lastEventAtMs = eventTime;
    if (event.type === "turn/start") {
      turnCount += 1;
      if (startedAtMs === null && eventTime !== null) startedAtMs = eventTime;
      const data = asRecord(event.data);
      lastBoundary = { kind: "turn_start", turn: asFiniteNumber(data?.turn), timeMs: eventTime };
      continue;
    }
    if (event.type !== "turn/end") continue;
    const data = asRecord(event.data);
    const reason = asRecord(data?.reason);
    lastBoundary = {
      kind: "turn_end",
      turn: asFiniteNumber(data?.turn),
      timeMs: eventTime,
      endReason: normalizeEndReason(reason?.kind),
      error: readTurnError(reason),
    };
  }
  if (startedAtMs === null) startedAtMs = firstEventTimeMs(events);
  return { turnCount, startedAtMs, lastEventAtMs, lastBoundary };
}

function readTurnError(reason: Record<string, unknown> | null): TurnEndError | null {
  const error = asRecord(reason?.error);
  if (error === null) return null;
  return { code: asString(error.code), message: asString(error.message) };
}

/** 状态判定（契约 §3.3 候选 A）；日志不可读时一律不判 active。 */
export function assessSubagentState(input: SubagentStateInput): SubagentStateResult {
  const child = input.child;
  if (child === null || child.availability !== "available") return assessByNotice(input.notice);
  const boundary = child.facts.lastBoundary;
  if (boundary.kind === "turn_end") {
    return {
      state: stateForEndReason(boundary.endReason),
      endReason: boundary.endReason,
      finishedAtMs: boundary.timeMs,
    };
  }
  if (boundary.kind === "turn_start") return assessOpenTurn(input, boundary.timeMs);
  return assessByNotice(input.notice);
}

function assessByNotice(notice: SettledNotice | null): SubagentStateResult {
  if (notice === null) return { state: "unknown", endReason: null, finishedAtMs: null };
  const endReason = normalizeEndReason(notice.stopReason);
  return { state: stateForEndReason(endReason), endReason, finishedAtMs: notice.timeMs };
}

function assessOpenTurn(input: SubagentStateInput, lastStartMs: number | null): SubagentStateResult {
  const notice = input.notice;
  if (notice !== null && lastStartMs !== null && notice.timeMs >= lastStartMs) return assessByNotice(notice);
  const attempt = input.attempt;
  const attemptStartMs = attempt === null ? Number.NaN : Date.parse(attempt.startedAt);
  const rootActive = attempt !== null && attempt.status === "running" && input.sessionActive === true;
  if (rootActive && Number.isFinite(attemptStartMs) && lastStartMs !== null && lastStartMs >= attemptStartMs) {
    return { state: "active", endReason: null, finishedAtMs: null };
  }
  return { state: "interrupted", endReason: null, finishedAtMs: null };
}
