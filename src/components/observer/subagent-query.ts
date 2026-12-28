/** O-13/O-14 编排（subagent-observability-v1 §4）：参数校验、根 session 校验、预算/缓存/游标/错误映射。 */

import { ObserverError, type AttemptStorePort } from "./http-types.ts";
import type { AttemptSummary, SubagentDetailResponse, SubagentListResponse, SubagentSummary } from "./types.ts";
import { readDshSessionLog, SubagentLogCache } from "./subagent-reader.ts";
import type { DshLogEvent, DshSessionReadResult, ReadDshSessionOptions } from "./subagent-reader.ts";
import type { DiscoveredSubagent, SubagentDiscoveryContext } from "./subagent-project.ts";
import { buildSubagentDetail, discoverSubagents } from "./subagent-project.ts";
import type { SubagentQueryParams } from "./subagent-validation.ts";
import {
  encodeListCursor,
  parseSubagentQuery,
  validateSessionId,
  validateSubagentRef,
} from "./subagent-validation.ts";

export const DEFAULT_SUBAGENT_REQUEST_BUDGET_MS = 4000;

export type SubagentQueryDeps = {
  attempts: AttemptStorePort;
  dshHome?: string;
  sessionActive?: (sessionId: string) => boolean;
  now?: () => Date;
};

export type SubagentQueryOptions = {
  budgetMs?: number;
  cache?: SubagentLogCache;
  readerOptions?: ReadDshSessionOptions;
  nowMs?: () => number;
  maxDepth?: number;
  maxDescendants?: number;
};

type Deadline = { nowMs: () => number; deadlineAt: number };

type RequestContext = {
  deps: SubagentQueryDeps;
  dshHome: string;
  sessionId: string;
  attempt: AttemptSummary;
  params: SubagentQueryParams;
  options: SubagentQueryOptions | undefined;
};

const defaultCache = new SubagentLogCache();

function createDeadline(options: SubagentQueryOptions | undefined): Deadline {
  const nowMs = options?.nowMs ?? Date.now;
  const budgetMs = options?.budgetMs ?? DEFAULT_SUBAGENT_REQUEST_BUDGET_MS;
  return { nowMs, deadlineAt: nowMs() + budgetMs };
}

function checkDeadline(deadline: Deadline): void {
  if (deadline.nowMs() >= deadline.deadlineAt) {
    throw new ObserverError(503, "service_unavailable", "subagent 观测超时");
  }
}

function ensureDshHome(deps: SubagentQueryDeps): string {
  const dshHome = deps.dshHome;
  if (dshHome === undefined || dshHome === "") {
    throw new ObserverError(503, "service_unavailable", "subagent 观测暂不可用");
  }
  return dshHome;
}

async function requireSessionAttempt(deps: SubagentQueryDeps, sessionId: string): Promise<AttemptSummary> {
  const attempt = await deps.attempts.findBySession(sessionId);
  if (attempt === null) throw new ObserverError(404, "session_not_found", "session 不存在");
  return attempt;
}

function rethrowOrUnavailable(error: unknown): ObserverError {
  if (error instanceof ObserverError) return error;
  return new ObserverError(503, "service_unavailable", "subagent 观测暂不可用");
}

function readRootLog(
  ctx: RequestContext,
  cache: SubagentLogCache,
  deadline: Deadline,
): { events: DshLogEvent[]; header: { id: string; version: number } } {
  checkDeadline(deadline);
  const result = readDshSessionLog(ctx.dshHome, ctx.sessionId, ctx.options?.readerOptions, cache);
  checkDeadline(deadline);
  if (result.ok) return result;
  if (result.reason === "missing") {
    throw new ObserverError(410, "observation_gone", "session 观测数据不可用");
  }
  throw new ObserverError(422, "subagent_unreadable", "subagent 数据不可读", {
    scope: "root",
    reason: result.reason,
  });
}

function makeReadChild(
  dshHome: string,
  cache: SubagentLogCache,
  options: SubagentQueryOptions | undefined,
  deadline: Deadline,
): (sessionId: string) => DshSessionReadResult {
  return (childSessionId: string): DshSessionReadResult => {
    checkDeadline(deadline);
    const result = readDshSessionLog(dshHome, childSessionId, options?.readerOptions, cache);
    checkDeadline(deadline);
    return result;
  };
}

function makeDiscoveryContext(
  ctx: RequestContext,
  rootEvents: readonly DshLogEvent[],
  readChild: (sessionId: string) => DshSessionReadResult,
): SubagentDiscoveryContext {
  const context: SubagentDiscoveryContext = {
    rootSessionId: ctx.sessionId,
    rootEvents,
    readChild,
    attempt: { status: ctx.attempt.status, startedAt: ctx.attempt.startedAt },
    sessionActive: ctx.deps.sessionActive !== undefined && ctx.deps.sessionActive(ctx.sessionId) === true,
    createdAfterMs: ctx.params.createdAfterMs,
    createdBeforeMs: ctx.params.createdBeforeMs,
  };
  if (ctx.options?.maxDepth !== undefined) context.maxDepth = ctx.options.maxDepth;
  if (ctx.options?.maxDescendants !== undefined) context.maxDescendants = ctx.options.maxDescendants;
  return context;
}

function executeList(ctx: RequestContext): SubagentListResponse {
  const deadline = createDeadline(ctx.options);
  const cache = ctx.options?.cache ?? defaultCache;
  checkDeadline(deadline);
  const root = readRootLog(ctx, cache, deadline);
  const readChild = makeReadChild(ctx.dshHome, cache, ctx.options, deadline);
  const discovered = discoverSubagents(makeDiscoveryContext(ctx, root.events, readChild));
  const offset = ctx.params.listCursorOffset;
  const page = discovered.items.slice(offset, offset + ctx.params.limit);
  const items: SubagentSummary[] = [];
  for (const item of page) items.push(item.summary);
  const response: SubagentListResponse = { items, truncated: discovered.truncated };
  const nextOffset = offset + page.length;
  if (nextOffset < discovered.items.length) response.nextCursor = encodeListCursor(nextOffset);
  return response;
}

function assertItemReadable(item: DiscoveredSubagent): void {
  if (item.availability === "available") return;
  if (item.availability === "external") {
    throw new ObserverError(410, "subagent_gone", "subagent 执行日志不可用", { reason: "external_mode" });
  }
  if (item.availability === "missing") {
    throw new ObserverError(410, "subagent_gone", "subagent 执行日志不可用", { reason: "log_missing" });
  }
  if (item.availability === "corrupt") {
    throw new ObserverError(422, "subagent_unreadable", "subagent 数据不可读", {
      scope: "subagent",
      reason: "corrupt_log",
    });
  }
  const reason = item.readFailureReason === "too_large" ? "too_large" : "unsupported_format";
  throw new ObserverError(422, "subagent_unreadable", "subagent 数据不可读", { scope: "subagent", reason });
}

function executeDetail(ctx: RequestContext, subagentRef: string): SubagentDetailResponse {
  const deadline = createDeadline(ctx.options);
  const cache = ctx.options?.cache ?? defaultCache;
  checkDeadline(deadline);
  const root = readRootLog(ctx, cache, deadline);
  const readChild = makeReadChild(ctx.dshHome, cache, ctx.options, deadline);
  const discovered = discoverSubagents(makeDiscoveryContext(ctx, root.events, readChild));
  let target: DiscoveredSubagent | null = null;
  for (const item of discovered.items) {
    if (item.summary.subagentRef !== subagentRef) continue;
    target = item;
    break;
  }
  if (target === null) throw new ObserverError(404, "subagent_not_found", "subagent 不存在");
  assertItemReadable(target);
  const now = ctx.deps.now === undefined ? new Date() : ctx.deps.now();
  return buildSubagentDetail(target, now, {
    cursorSeq: ctx.params.detailCursorSeq,
    limit: ctx.params.limit,
  });
}

/** O-13：返回根 session 的（递归、窗口过滤后的）子代理摘要列表。 */
export async function listSubagents(
  deps: SubagentQueryDeps,
  sessionId: string,
  searchParams: URLSearchParams,
  options?: SubagentQueryOptions,
): Promise<SubagentListResponse> {
  validateSessionId(sessionId);
  const params = parseSubagentQuery(searchParams, "list");
  const dshHome = ensureDshHome(deps);
  try {
    const attempt = await requireSessionAttempt(deps, sessionId);
    const ctx: RequestContext = { deps, dshHome, sessionId, attempt, params, options };
    return executeList(ctx);
  } catch (error) {
    throw rethrowOrUnavailable(error);
  }
}

/** O-14：返回指定子代理的摘要、输出/错误/用量与归一事件分页。 */
export async function getSubagent(
  deps: SubagentQueryDeps,
  sessionId: string,
  subagentRef: string,
  searchParams: URLSearchParams,
  options?: SubagentQueryOptions,
): Promise<SubagentDetailResponse> {
  validateSessionId(sessionId);
  validateSubagentRef(subagentRef);
  const params = parseSubagentQuery(searchParams, "detail");
  const dshHome = ensureDshHome(deps);
  try {
    const attempt = await requireSessionAttempt(deps, sessionId);
    const ctx: RequestContext = { deps, dshHome, sessionId, attempt, params, options };
    return executeDetail(ctx, subagentRef);
  } catch (error) {
    throw rethrowOrUnavailable(error);
  }
}
