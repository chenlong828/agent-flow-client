/** 子代理递归发现、元数据/状态汇总与详情组装（subagent-observability-v1 §2.3–§2.5、§3.3、§4）。 */

import { createHash } from "node:crypto";
import type { SubagentDetailResponse, SubagentEvent, SubagentSummary } from "./types.ts";
import type { DshLogEvent, DshSessionHeader, DshSessionReadResult, SubagentLogFailureReason } from "./subagent-reader.ts";
import type {
  ChildTurnFacts,
  SettledNotice,
  SubagentAvailability,
  SubagentMode,
} from "./subagent-state.ts";
import { assessSubagentState, extractTurnFacts, normalizeSubagentMode } from "./subagent-state.ts";
import {
  extractSubagentError,
  extractSubagentOutput,
  extractSubagentUsage,
  projectSubagentEvents,
} from "./subagent-events.ts";
import {
  asFiniteNumber,
  asNonEmptyString,
  asRecord,
  asString,
  firstEventTimeMs,
  firstFiniteNumber,
  firstNonNull,
  isoOrNull,
  isSafeSessionId,
} from "./subagent-utils.ts";

export const MAX_SUBAGENT_DEPTH = 8;
export const MAX_SUBAGENT_DESCENDANTS = 500;

export type SubagentDiscoveryContext = {
  rootSessionId: string;
  rootEvents: readonly DshLogEvent[];
  readChild: (sessionId: string) => DshSessionReadResult;
  attempt: { status: string; startedAt: string } | null;
  sessionActive: boolean;
  createdAfterMs: number | null;
  createdBeforeMs: number | null;
  maxDepth?: number;
  maxDescendants?: number;
};

export type DiscoveredSubagent = {
  summary: SubagentSummary;
  childEvents: DshLogEvent[] | null;
  availability: SubagentAvailability;
  readFailureReason: SubagentLogFailureReason | null;
  effectiveCreatedAtMs: number | null;
};

export type SubagentDiscoveryResult = { items: DiscoveredSubagent[]; truncated: boolean };
export type SubagentDetailQuery = { cursorSeq: number; limit: number };

type DiscoveryState = {
  rootSessionId: string;
  readChild: (sessionId: string) => DshSessionReadResult;
  attempt: { status: string; startedAt: string } | null;
  sessionActive: boolean;
  maxDepth: number;
  maxDescendants: number;
  visited: Set<string>;
  items: DiscoveredSubagent[];
  truncated: boolean;
  stop: boolean;
};

type Branch = {
  sessionId: string;
  events: readonly DshLogEvent[];
  path: readonly string[];
  ref: string | null;
  depth: number;
};

type CatalogEntry = {
  childId: string;
  childCreatedAt: number | null;
  mode: unknown;
  label: string | null;
  name: string | null;
  eventTimeMs: number | null;
};

type DescriptorInfo = {
  provider: string | null;
  label: string | null;
  agentProvider: string | null;
  agentModel: string | null;
  agentReasoningEffort: string | null;
};

type ChildRead = {
  availability: SubagentAvailability;
  readFailureReason: SubagentLogFailureReason | null;
  header: DshSessionHeader | null;
  events: DshLogEvent[] | null;
  descriptor: DescriptorInfo | null;
};

/** 不透明稳定引用：sa_ + base64url(SHA-256(rootSessionId + NUL + childId)[0..16])。 */
export function subagentRef(rootSessionId: string, childId: string): string {
  const digest = createHash("sha256").update(`${rootSessionId}\0${childId}`, "utf8").digest();
  return `sa_${digest.subarray(0, 16).toString("base64url")}`;
}

export function discoverSubagents(context: SubagentDiscoveryContext): SubagentDiscoveryResult {
  const state: DiscoveryState = {
    rootSessionId: context.rootSessionId,
    readChild: context.readChild,
    attempt: context.attempt,
    sessionActive: context.sessionActive,
    maxDepth: context.maxDepth ?? MAX_SUBAGENT_DEPTH,
    maxDescendants: context.maxDescendants ?? MAX_SUBAGENT_DESCENDANTS,
    visited: new Set([context.rootSessionId]),
    items: [],
    truncated: false,
    stop: false,
  };
  visitCatalog(state, {
    sessionId: context.rootSessionId,
    events: context.rootEvents,
    path: [],
    ref: null,
    depth: 0,
  });
  const items = filterDiscovered(state.items, context.createdAfterMs, context.createdBeforeMs);
  return { items, truncated: state.truncated };
}

function visitCatalog(state: DiscoveryState, branch: Branch): void {
  if (state.stop) return;
  const notices = extractNotices(branch.events);
  const entries = extractCatalogEntries(branch.events);
  for (const entry of entries) {
    if (state.stop) return;
    if (state.visited.has(entry.childId)) continue;
    const childDepth = branch.depth + 1;
    if (childDepth > state.maxDepth) {
      state.truncated = true;
      return;
    }
    if (state.items.length >= state.maxDescendants) {
      state.truncated = true;
      state.stop = true;
      return;
    }
    state.visited.add(entry.childId);
    const childRead = readChildForEntry(state, entry, branch.sessionId);
    const notice = notices.get(entry.childId) ?? null;
    const item = buildDiscovered(
      state,
      entry,
      childRead,
      { path: branch.path, ref: branch.ref, depth: childDepth },
      notice,
    );
    state.items.push(item);
    if (state.items.length >= state.maxDescendants) {
      state.truncated = true;
      state.stop = true;
      return;
    }
    if (childRead.availability === "available" && childRead.events !== null) {
      visitCatalog(state, {
        sessionId: entry.childId,
        events: childRead.events,
        path: item.summary.path,
        ref: item.summary.subagentRef,
        depth: childDepth,
      });
    }
  }
}

function filterDiscovered(
  items: readonly DiscoveredSubagent[],
  createdAfterMs: number | null,
  createdBeforeMs: number | null,
): DiscoveredSubagent[] {
  if (createdAfterMs === null && createdBeforeMs === null) return [...items];
  const out: DiscoveredSubagent[] = [];
  for (const item of items) {
    const created = item.effectiveCreatedAtMs;
    if (created === null) continue;
    if (createdAfterMs !== null && created < createdAfterMs) continue;
    if (createdBeforeMs !== null && created >= createdBeforeMs) continue;
    out.push(item);
  }
  return out;
}

function extractCatalogEntries(events: readonly DshLogEvent[]): CatalogEntry[] {
  const entries: CatalogEntry[] = [];
  for (const event of events) {
    if (event.type !== "subagent/catalog") continue;
    const data = asRecord(event.data);
    const childId = asNonEmptyString(data?.childId);
    if (childId === null) continue;
    entries.push({
      childId,
      childCreatedAt: asFiniteNumber(data?.childCreatedAt),
      mode: data?.mode,
      label: asNonEmptyString(data?.label),
      name: asNonEmptyString(data?.name),
      eventTimeMs: asFiniteNumber(event.time),
    });
  }
  return entries;
}

function readSettledNotice(
  item: unknown,
  eventTimeMs: number,
): { senderSessionId: string; notice: SettledNotice } | null {
  const record = asRecord(item);
  const source = asRecord(record?.source);
  if (source?.kind !== "subagent-settled") return null;
  const senderSessionId = asNonEmptyString(source.senderSessionId);
  if (senderSessionId === null) return null;
  const stopReason = asString(source.stopReason);
  const notice: SettledNotice = stopReason === null ? { timeMs: eventTimeMs } : { stopReason, timeMs: eventTimeMs };
  return { senderSessionId, notice };
}

function extractNotices(events: readonly DshLogEvent[]): Map<string, SettledNotice> {
  const notices = new Map<string, SettledNotice>();
  for (const event of events) {
    if (event.type !== "agent/inbox/spliced") continue;
    const eventTimeMs = asFiniteNumber(event.time);
    if (eventTimeMs === null) continue;
    const data = asRecord(event.data);
    const inserted = data?.inserted;
    if (!Array.isArray(inserted)) continue;
    for (const item of inserted) {
      const parsed = readSettledNotice(item, eventTimeMs);
      if (parsed !== null) notices.set(parsed.senderSessionId, parsed.notice);
    }
  }
  return notices;
}

function extractDescriptor(events: readonly DshLogEvent[]): DescriptorInfo | null {
  for (const event of events) {
    if (event.type !== "subagent/descriptor") continue;
    const data = asRecord(event.data);
    if (data === null) continue;
    return {
      provider: asNonEmptyString(data.provider),
      label: asNonEmptyString(data.label),
      agentProvider: asNonEmptyString(data.agentProvider),
      agentModel: asNonEmptyString(data.agentModel),
      agentReasoningEffort: asNonEmptyString(data.agentReasoningEffort),
    };
  }
  return null;
}

function extractAssistantRoute(events: readonly DshLogEvent[]): { provider: string | null; model: string | null } | null {
  for (const event of events) {
    if (event.type !== "assistant/message") continue;
    const data = asRecord(event.data);
    const message = asRecord(data?.message);
    const source = firstNonNull(asRecord(data?.source), asRecord(message?.source));
    if (source === null) continue;
    const provider = asNonEmptyString(source.provider);
    const model = asNonEmptyString(source.model);
    if (provider === null && model === null) continue;
    return { provider, model };
  }
  return null;
}

function readChildForEntry(state: DiscoveryState, entry: CatalogEntry, parentSessionId: string): ChildRead {
  const empty: ChildRead = {
    availability: "missing",
    readFailureReason: null,
    header: null,
    events: null,
    descriptor: null,
  };
  if (normalizeSubagentMode(entry.mode) === "external") {
    return { ...empty, availability: "external" };
  }
  if (!isSafeSessionId(entry.childId)) return empty;
  const result = state.readChild(entry.childId);
  if (!result.ok) {
    if (result.reason === "missing") return empty;
    if (result.reason === "corrupt_log") return { ...empty, availability: "corrupt", readFailureReason: "corrupt_log" };
    if (result.reason === "too_large") return { ...empty, availability: "unsupported", readFailureReason: "too_large" };
    return { ...empty, availability: "unsupported", readFailureReason: "unsupported_format" };
  }
  const header = result.header;
  const originOk = header.origin === null || header.origin === "subagent";
  const trusted = header.id === entry.childId && originOk && header.parentSession === parentSessionId;
  if (!trusted) return empty;
  return {
    availability: "available",
    readFailureReason: null,
    header,
    events: result.events,
    descriptor: extractDescriptor(result.events),
  };
}

function buildDiscovered(
  state: DiscoveryState,
  entry: CatalogEntry,
  childRead: ChildRead,
  parent: { path: readonly string[]; ref: string | null; depth: number },
  notice: SettledNotice | null,
): DiscoveredSubagent {
  const descriptor = childRead.descriptor;
  const events = childRead.events;
  const header = childRead.header;
  const label = firstNonNull(entry.label, descriptor === null ? null : descriptor.label);
  const displayName = firstNonNull(entry.name, label, "subagent") ?? "subagent";
  const path = [...parent.path, displayName];
  const name = firstNonNull(entry.name, displayName);
  const mode: SubagentMode = normalizeSubagentMode(entry.mode);
  const provider = firstNonNull(descriptor?.provider, mode === "external" ? "external" : null);
  const route = events === null ? null : extractAssistantRoute(events);
  const agentProvider = firstNonNull(descriptor?.agentProvider, route?.provider);
  const agentModel = firstNonNull(descriptor?.agentModel, route?.model);
  const reasoningEffort = firstNonNull(descriptor?.agentReasoningEffort);
  const effectiveCreatedAtMs = firstFiniteNumber(
    entry.childCreatedAt,
    header === null ? null : header.createdAt,
    events === null ? null : firstEventTimeMs(events),
    entry.eventTimeMs,
  );
  const facts: ChildTurnFacts | null = events === null ? null : extractTurnFacts(events);
  const assessment = assessSubagentState({
    attempt: state.attempt,
    sessionActive: state.sessionActive,
    notice,
    child: facts === null ? null : { availability: "available", facts },
  });
  const summary: SubagentSummary = {
    subagentRef: subagentRef(state.rootSessionId, entry.childId),
    name,
    label,
    mode,
    provider,
    agentProvider,
    agentModel,
    reasoningEffort,
    state: assessment.state,
    endReason: assessment.endReason,
    availability: childRead.availability,
    depth: parent.depth,
    path,
    parentRef: parent.ref,
    createdAt: isoOrNull(effectiveCreatedAtMs),
    startedAt: isoOrNull(facts?.startedAtMs),
    finishedAt: isoOrNull(assessment.finishedAtMs),
    lastEventAt: events === null ? isoOrNull(notice?.timeMs) : isoOrNull(facts?.lastEventAtMs),
    turnCount: facts === null ? 0 : facts.turnCount,
  };
  return {
    summary,
    childEvents: events,
    availability: childRead.availability,
    readFailureReason: childRead.readFailureReason,
    effectiveCreatedAtMs,
  };
}

function paginateProjectedEvents(
  events: readonly SubagentEvent[],
  cursorSeq: number,
  limit: number,
): { items: SubagentEvent[]; nextCursor?: string } {
  const items: SubagentEvent[] = [];
  let hasMore = false;
  for (const event of events) {
    if (event.seq <= cursorSeq) continue;
    if (items.length < limit) {
      items.push(event);
      continue;
    }
    hasMore = true;
    break;
  }
  if (!hasMore || items.length === 0) return { items };
  const last = items[items.length - 1];
  return last === undefined ? { items } : { items, nextCursor: String(last.seq) };
}

export function buildSubagentDetail(
  item: DiscoveredSubagent,
  now: Date,
  query: SubagentDetailQuery,
): SubagentDetailResponse {
  const events = item.childEvents ?? [];
  const projected = projectSubagentEvents(events, now);
  return {
    subagent: item.summary,
    output: extractSubagentOutput(events),
    error: extractSubagentError(events, item.summary.endReason),
    usage: extractSubagentUsage(events),
    eventCount: projected.eventCount,
    eventsTruncated: projected.eventsTruncated,
    events: paginateProjectedEvents(projected.events, query.cursorSeq, query.limit),
  };
}
