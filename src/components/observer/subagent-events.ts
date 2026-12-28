/** 子代理事件投影（subagent-observability-v1 §4.4）：白名单源事件、UTF-8 截断、工具配对与内部键剥离。 */

import type { SubagentEvent } from "./types.ts";
import type { DshLogEvent } from "./subagent-reader.ts";
import type { SubagentEndReason, SubagentError, SubagentOutput, SubagentUsage } from "./subagent-state.ts";
import { extractTurnFacts, isFailedEndReason, normalizeEndReason } from "./subagent-state.ts";
import {
  asFiniteNumber,
  asRecord,
  asString,
  eventTimeToIso,
  firstNonNull,
  stripInternalKeys,
  truncateUtf8,
} from "./subagent-utils.ts";

export const MAX_PROJECTED_EVENTS = 5000;
export const MAX_EVENT_TEXT_BYTES = 16384;
export const MAX_EVENT_ERROR_BYTES = 4096;
export const MAX_TOOL_INPUT_BYTES = 4096;

type EventDraft = Omit<SubagentEvent, "seq">;
type EventError = NonNullable<SubagentEvent["error"]>;
type ToolInputPreview = { input: unknown; truncated: boolean; originalBytes: number };
type AttemptFailure = { failed: boolean; errorValue?: unknown };

/** 投影前 5000 条归一事件；eventsTruncated 标记是否丢弃了更多可投影行。 */
export function projectSubagentEvents(
  events: readonly DshLogEvent[],
  now: Date,
): { events: SubagentEvent[]; eventsTruncated: boolean; eventCount: number } {
  const projected: SubagentEvent[] = [];
  let eventsTruncated = false;
  const toolNames = new Map<string, string>();
  for (const event of events) {
    if (projected.length >= MAX_PROJECTED_EVENTS) {
      eventsTruncated = true;
      break;
    }
    const drafts = projectEvent(event, now, toolNames);
    for (const draft of drafts) {
      if (projected.length >= MAX_PROJECTED_EVENTS) {
        eventsTruncated = true;
        break;
      }
      projected.push({ seq: projected.length + 1, ...draft });
    }
    if (eventsTruncated) break;
  }
  return { events: projected, eventsTruncated, eventCount: projected.length };
}

function projectEvent(event: DshLogEvent, now: Date, toolNames: Map<string, string>): EventDraft[] {
  const data = asRecord(event.data);
  if (event.type === "turn/start") return [projectTurnBoundary(event, data, now, true)];
  if (event.type === "turn/end") return [projectTurnBoundary(event, data, now, false)];
  if (event.type === "user/message") return [projectUserMessage(event, data, now)];
  if (event.type === "assistant/message") return projectAssistantMessage(event, data, now);
  if (event.type === "tool/call") return [projectToolCall(event, data, toolNames, now)];
  if (event.type === "tool/result") return [projectToolResult(event, data, toolNames, now)];
  if (event.type === "assistant/attempt") {
    const row = projectAssistantAttempt(event, data, now);
    return row === null ? [] : [row];
  }
  return [];
}

function projectTurnBoundary(
  event: DshLogEvent,
  data: Record<string, unknown> | null,
  now: Date,
  isStart: boolean,
): EventDraft {
  const ts = eventTimeToIso(event.time, now);
  const turn = asFiniteNumber(data?.turn);
  const label = turn === null ? "turn" : `turn ${turn}`;
  const row: EventDraft = {
    ts,
    kind: "phase",
    event: isStart ? "turn_start" : "turn_end",
    message: isStart ? `${label} started` : `${label} ended`,
  };
  const dataField = buildEventData(data);
  if (dataField !== undefined) row.data = dataField;
  if (isStart) return row;
  const reason = asRecord(data?.reason);
  const stopReason = normalizeEndReason(reason?.kind) ?? "unknown";
  row.message = `${label} ended: ${stopReason}`;
  row.stopReason = stopReason;
  const error = projectErrorObject(reason?.error, "direct");
  if (error !== undefined) row.error = error;
  return row;
}

function projectUserMessage(event: DshLogEvent, data: Record<string, unknown> | null, now: Date): EventDraft {
  const ts = eventTimeToIso(event.time, now);
  const joined = joinBlocksText(data?.content, "text");
  if (!joined.found || joined.text.trim() === "") {
    return { ts, kind: "message", event: "user_message", message: "[非文本消息]", truncated: false, originalBytes: 0 };
  }
  const trunc = truncateUtf8(joined.text, MAX_EVENT_TEXT_BYTES);
  return {
    ts,
    kind: "message",
    event: "user_message",
    message: trunc.text,
    truncated: trunc.truncated,
    originalBytes: trunc.originalBytes,
  };
}

function projectAssistantMessage(event: DshLogEvent, data: Record<string, unknown> | null, now: Date): EventDraft[] {
  const ts = eventTimeToIso(event.time, now);
  const rows: EventDraft[] = [];
  const dataField = buildEventData(data);
  const blocks = firstNonNull(data?.content, asRecord(data?.message)?.content);
  const reasoning = joinBlocksText(blocks, "reasoning");
  if (reasoning.found) {
    const trunc = truncateUtf8(reasoning.text, MAX_EVENT_TEXT_BYTES);
    const row: EventDraft = {
      ts,
      kind: "thought",
      event: "agent_thought_chunk",
      message: trunc.text,
      truncated: trunc.truncated,
      originalBytes: trunc.originalBytes,
    };
    if (dataField !== undefined) row.data = dataField;
    rows.push(row);
  }
  const text = joinBlocksText(blocks, "text");
  if (text.found) {
    const trunc = truncateUtf8(text.text, MAX_EVENT_TEXT_BYTES);
    const row: EventDraft = {
      ts,
      kind: "message",
      event: "agent_message_chunk",
      message: trunc.text,
      truncated: trunc.truncated,
      originalBytes: trunc.originalBytes,
    };
    if (dataField !== undefined) row.data = dataField;
    rows.push(row);
  }
  const usage = usageFromUnknown(data?.usage);
  if (usage !== null) {
    const row: EventDraft = {
      ts,
      kind: "usage",
      event: "usage_update",
      message: `usage: total ${usage.totalTokens}`,
      usage,
    };
    if (dataField !== undefined) row.data = dataField;
    rows.push(row);
  }
  return rows;
}

function projectToolCall(
  event: DshLogEvent,
  data: Record<string, unknown> | null,
  toolNames: Map<string, string>,
  now: Date,
): EventDraft {
  const ts = eventTimeToIso(event.time, now);
  const callId = asString(data?.callId);
  const rawName = asString(data?.name);
  const name = rawName === null || rawName === "" ? "tool" : rawName;
  if (callId !== null && callId !== "") toolNames.set(callId, name);
  const preview = toolArgumentsPreview(data?.arguments);
  const tool: NonNullable<SubagentEvent["tool"]> = { name, status: "in_progress" };
  if (preview.input !== undefined) tool.input = preview.input;
  const row: EventDraft = {
    ts,
    kind: "tool_call",
    event: "tool_call",
    message: `tool call: ${name}`,
    tool,
    truncated: preview.truncated,
    originalBytes: preview.originalBytes,
  };
  if (callId !== null && callId !== "") row.toolCallId = callId;
  const dataField = buildEventData(data);
  if (dataField !== undefined) row.data = dataField;
  return row;
}

function projectToolResult(
  event: DshLogEvent,
  data: Record<string, unknown> | null,
  toolNames: Map<string, string>,
  now: Date,
): EventDraft {
  const ts = eventTimeToIso(event.time, now);
  const messageRecord = asRecord(data?.message);
  const source = asRecord(messageRecord?.source);
  const callId = readToolResultCallId(data, messageRecord, source);
  const known = callId === null ? undefined : toolNames.get(callId);
  const name = known === undefined ? "tool" : known;
  const isError = data?.isError === true || messageRecord?.isError === true;
  const status: "failed" | "completed" = isError ? "failed" : "completed";
  const blocks = firstNonNull(data?.content, messageRecord?.content);
  const joined = joinBlocksText(blocks, "text");
  const tool: NonNullable<SubagentEvent["tool"]> = { name, status };
  const row: EventDraft = {
    ts,
    kind: "tool_result",
    event: "tool_call_update",
    message: `tool ${name}: ${status}`,
    tool,
  };
  if (callId !== null && callId !== "") row.toolCallId = callId;
  if (joined.found) {
    const trunc = truncateUtf8(joined.text, MAX_EVENT_TEXT_BYTES);
    tool.output = trunc.text;
    row.truncated = trunc.truncated;
    row.originalBytes = trunc.originalBytes;
  }
  const rawError = data?.error === undefined ? messageRecord?.error : data.error;
  if (isError || (rawError !== undefined && rawError !== null)) {
    row.error = projectErrorObject(rawError, "tool") ?? {};
  }
  const dataField = buildEventData(data);
  if (dataField !== undefined) row.data = dataField;
  return row;
}

function projectAssistantAttempt(
  event: DshLogEvent,
  data: Record<string, unknown> | null,
  now: Date,
): EventDraft | null {
  const failure = findAttemptError(data);
  if (!failure.failed) return null;
  const parsed = projectErrorObject(failure.errorValue, "tool");
  const row: EventDraft = {
    ts: eventTimeToIso(event.time, now),
    kind: "error",
    event: "assistant_attempt",
    message: "assistant attempt failed",
  };
  if (parsed !== undefined && Object.keys(parsed).length > 0) row.error = parsed;
  const dataField = buildEventData(data);
  if (dataField !== undefined) row.data = dataField;
  return row;
}

function readToolResultCallId(
  data: Record<string, unknown> | null,
  messageRecord: Record<string, unknown> | null,
  source: Record<string, unknown> | null,
): string | null {
  const candidates = [data?.callId, data?.toolCallId, messageRecord?.toolCallId, source?.callId];
  for (const candidate of candidates) {
    const text = asString(candidate);
    if (text !== null) return text;
  }
  return null;
}

function readStreamBlockFailure(block: Record<string, unknown>): AttemptFailure | null {
  const type = firstNonNull(asString(block.type), asString(block.kind));
  if (type === "error") return { failed: true, errorValue: firstNonNull(block.error, block) };
  const reason = firstNonNull(asRecord(block.reason), asRecord(block.finish));
  if (reason === null && type !== "finish") return null;
  const candidate = reason ?? block;
  const kind = asString(candidate.kind);
  if (kind === "error" || kind === "max-tokens" || kind === "blocked" || kind === "refusal") {
    return { failed: true, errorValue: firstNonNull(candidate.error, candidate) };
  }
  const hasError = candidate.error !== undefined && candidate.error !== null;
  return hasError ? { failed: true, errorValue: candidate.error } : null;
}

function findAttemptError(data: Record<string, unknown> | null): AttemptFailure {
  if (data === null) return { failed: false };
  if (data.error !== undefined && data.error !== null) return { failed: true, errorValue: data.error };
  const stream = data.stream;
  if (!Array.isArray(stream)) return { failed: false };
  for (const item of stream) {
    const block = asRecord(item);
    if (block === null) continue;
    const failure = readStreamBlockFailure(block);
    if (failure !== null) return failure;
  }
  return { failed: false };
}

function joinBlocksText(blocks: unknown, type: "text" | "reasoning"): { text: string; found: boolean } {
  if (typeof blocks === "string") {
    if (type === "text") return { text: blocks, found: true };
    return { text: "", found: false };
  }
  if (!Array.isArray(blocks)) return { text: "", found: false };
  let text = "";
  let found = false;
  for (const item of blocks) {
    const record = asRecord(item);
    if (record === null || record.type !== type) continue;
    if (typeof record.text !== "string") continue;
    text += record.text;
    found = true;
  }
  return { text, found };
}

function buildEventData(data: Record<string, unknown> | null): { turn?: number; step?: number } | undefined {
  if (data === null) return undefined;
  const turn = asFiniteNumber(data.turn);
  const step = asFiniteNumber(data.step);
  if (turn === null && step === null) return undefined;
  const out: { turn?: number; step?: number } = {};
  if (turn !== null) out.turn = turn;
  if (step !== null) out.step = step;
  return out;
}

function usageFromUnknown(value: unknown): SubagentUsage | null {
  const record = asRecord(value);
  if (record === null) return null;
  return {
    inputTokens: asFiniteNumber(record.inputTokens) ?? 0,
    outputTokens: asFiniteNumber(record.outputTokens) ?? 0,
    totalTokens: asFiniteNumber(record.totalTokens) ?? 0,
    cacheReadTokens: asFiniteNumber(record.cacheReadTokens) ?? 0,
  };
}

function toolArgumentsPreview(value: unknown): ToolInputPreview {
  if (value === undefined) return { input: undefined, truncated: false, originalBytes: 0 };
  let parsed: unknown = value;
  if (typeof value === "string") {
    try {
      parsed = JSON.parse(value);
    } catch {
      parsed = value;
    }
  }
  const stripped = stripInternalKeys(parsed);
  const serialized = typeof stripped === "string" ? stripped : JSON.stringify(stripped) ?? "";
  const trunc = truncateUtf8(serialized, MAX_TOOL_INPUT_BYTES);
  return {
    input: trunc.truncated ? trunc.text : stripped,
    truncated: trunc.truncated,
    originalBytes: trunc.originalBytes,
  };
}

function projectErrorObject(value: unknown, mapping: "direct" | "tool"): EventError | undefined {
  const record = asRecord(value);
  if (record === null) return undefined;
  const out: EventError = {};
  const code = mapping === "tool" ? asString(record.code) ?? asString(record.name) : asString(record.code);
  if (code !== null) out.code = code;
  const message = mapping === "tool" ? asString(record.reason) ?? asString(record.message) : asString(record.message);
  if (message !== null) {
    const trunc = truncateUtf8(message, MAX_EVENT_ERROR_BYTES);
    out.message = trunc.text;
    out.truncated = trunc.truncated;
    out.originalBytes = trunc.originalBytes;
  }
  return out;
}

export function extractSubagentOutput(events: readonly DshLogEvent[]): SubagentOutput | null {
  let last: string | null = null;
  for (const event of events) {
    if (event.type !== "assistant/message") continue;
    const data = asRecord(event.data);
    const blocks = firstNonNull(data?.content, asRecord(data?.message)?.content);
    const joined = joinBlocksText(blocks, "text");
    if (joined.found && joined.text.trim() !== "") last = joined.text;
  }
  if (last === null) return null;
  const trunc = truncateUtf8(last, MAX_EVENT_TEXT_BYTES);
  return { text: trunc.text, truncated: trunc.truncated, originalBytes: trunc.originalBytes };
}

export function extractSubagentUsage(events: readonly DshLogEvent[]): SubagentUsage | null {
  let found = false;
  const totals: SubagentUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0, cacheReadTokens: 0 };
  for (const event of events) {
    if (event.type !== "assistant/message") continue;
    const data = asRecord(event.data);
    const usage = usageFromUnknown(data?.usage);
    if (usage === null) continue;
    found = true;
    totals.inputTokens += usage.inputTokens;
    totals.outputTokens += usage.outputTokens;
    totals.totalTokens += usage.totalTokens;
    totals.cacheReadTokens += usage.cacheReadTokens;
  }
  return found ? totals : null;
}

export function extractSubagentError(events: readonly DshLogEvent[], endReason: SubagentEndReason): SubagentError | null {
  if (endReason === null || !isFailedEndReason(endReason)) return null;
  const facts = extractTurnFacts(events);
  let code: string | null = null;
  let rawMessage: string | null = null;
  if (facts.lastBoundary.kind === "turn_end" && facts.lastBoundary.error !== null) {
    code = facts.lastBoundary.error.code;
    rawMessage = facts.lastBoundary.error.message;
  }
  if (rawMessage === null) {
    return { kind: endReason, code, message: null, truncated: false, originalBytes: null };
  }
  const trunc = truncateUtf8(rawMessage, MAX_EVENT_ERROR_BYTES);
  return { kind: endReason, code, message: trunc.text, truncated: trunc.truncated, originalBytes: trunc.originalBytes };
}
