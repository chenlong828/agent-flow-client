/** DSH 主会话 token 用量采集（`dashboard-stats-v1` §2.2）：只读 DSH 会话日志/投影缓存，失败降级 null。 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleepTimer } from "node:timers/promises";
import type { TokenUsagePort } from "../executor/ports.ts";
import type {
  SessionUsageBaseline,
  TokenUsageCollectInput,
  TokenUsageSnapshotInput,
  TokenUsageTotals,
} from "../executor/domain-types.ts";
import type { TaskUsage } from "../executor/types.ts";
import { readDshSessionLog, type DshLogEvent } from "../shared/dsh-session-log.ts";
import { asRecord } from "../shared/json-record.ts";
import { asTokenCount, TASK_USAGE_FIELDS, type TaskUsageField } from "../shared/usage.ts";

const COMPONENT_FIELDS = ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens"] as const;
const DEFAULT_FLUSH_WAIT_MS = 150;
const DEFAULT_RETRY_INTERVAL_MS = 25;
const PROJECTION_CACHE_PATH = ["storages", "session_projcache", "sessions"] as const;
const TOKENS_PATH = ["record", "rows", "tokenUsage", "val", "totals"] as const;

type LogState = { state: "ok" | "missing" | "unreadable"; events: DshLogEvent[] };
type ProjcacheState = { state: "ok" | "missing" | "unreadable"; totals: TokenUsageTotals | null };
type EventUsage = Partial<Record<TaskUsageField, number>>;
type LogUsageResult = { usage: TaskUsage | null; hasTurnEnd: boolean };
type AttemptResult = { usage: TaskUsage | null; settled: boolean };

export type DshSessionUsageReaderOptions = {
  /** prompt 返回后等待日志落盘的短上限（毫秒）；0 表示只读一次。 */
  flushWaitMs?: number;
  retryIntervalMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
};

/** CMP-runtime 对 `TokenUsagePort` 的实现：主会话日志优先、投影缓存差值兜底。 */
export class DshSessionUsageReader implements TokenUsagePort {
  readonly #flushWaitMs: number;
  readonly #retryIntervalMs: number;
  readonly #now: () => number;
  readonly #sleep: (ms: number) => Promise<void>;

  constructor(options: DshSessionUsageReaderOptions = {}) {
    this.#flushWaitMs = options.flushWaitMs ?? DEFAULT_FLUSH_WAIT_MS;
    this.#retryIntervalMs = options.retryIntervalMs ?? DEFAULT_RETRY_INTERVAL_MS;
    this.#now = options.now ?? Date.now;
    this.#sleep = options.sleep ?? sleepTimer;
  }

  async snapshot(input: TokenUsageSnapshotInput): Promise<SessionUsageBaseline | null> {
    try {
      if (!isSafeSessionId(input.sessionId)) return null;
      const log = readLogState(input.dshHome, input.sessionId);
      const projcache = readProjcacheState(input.dshHome, input.sessionId);
      return {
        sessionId: input.sessionId,
        logState: log.state,
        logEventCount: log.state === "ok" ? log.events.length : null,
        projcacheState: projcache.state,
        projcacheTotals: projcache.state === "ok" ? projcache.totals : null,
      };
    } catch {
      return null;
    }
  }

  async collect(input: TokenUsageCollectInput): Promise<TaskUsage | null> {
    try {
      if (!isSafeSessionId(input.sessionId)) return null;
      const deadline = this.#now() + this.#flushWaitMs;
      let latest: TaskUsage | null = null;
      for (;;) {
        const attempt = this.#attempt(input);
        if (attempt.usage !== null) latest = attempt.usage;
        if (attempt.settled) return latest;
        if (this.#now() >= deadline) return latest;
        await this.#sleep(this.#retryIntervalMs);
      }
    } catch {
      return null;
    }
  }

  #attempt(input: TokenUsageCollectInput): AttemptResult {
    const log = readLogState(input.dshHome, input.sessionId);
    const sliced = sliceLogEvents(log, input.baseline, input.resumed);
    const logUsage = sliced.ok ? extractLogUsage(sliced.events) : { usage: null, hasTurnEnd: false };
    if (logUsage.usage !== null && logUsage.hasTurnEnd) return { usage: logUsage.usage, settled: true };
    const after = readProjcacheState(input.dshHome, input.sessionId);
    const projected = projcacheUsage(input.baseline, after, input.resumed);
    if (logUsage.usage !== null) return { usage: logUsage.usage, settled: false };
    if (projected !== null) return { usage: projected, settled: true };
    if (logUsage.hasTurnEnd) return { usage: null, settled: true };
    if (log.state === "unreadable") return { usage: null, settled: true };
    return { usage: null, settled: false };
  }
}

function isSafeSessionId(value: string): boolean {
  if (value === "." || value === "..") return false;
  return /^[A-Za-z0-9._-]{1,128}$/.test(value);
}

function readLogState(dshHome: string, sessionId: string): LogState {
  try {
    const result = readDshSessionLog(dshHome, sessionId);
    if (result.ok) return { state: "ok", events: result.events };
    if (result.reason === "missing") return { state: "missing", events: [] };
    return { state: "unreadable", events: [] };
  } catch {
    return { state: "unreadable", events: [] };
  }
}

function readProjcacheState(dshHome: string, sessionId: string): ProjcacheState {
  const path = join(dshHome, ...PROJECTION_CACHE_PATH, `${sessionId}.json`);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    const code = asRecord(error)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return { state: "missing", totals: null };
    return { state: "unreadable", totals: null };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { state: "unreadable", totals: null };
  }
  const totals = parseTotals(nestedRecord(parsed, TOKENS_PATH));
  if (totals === null) return { state: "unreadable", totals: null };
  return { state: "ok", totals };
}

function nestedRecord(value: unknown, keys: readonly string[]): Record<string, unknown> | null {
  let current: Record<string, unknown> | null = asRecord(value);
  for (const key of keys) {
    if (current === null) return null;
    current = asRecord(current[key]);
  }
  return current;
}

function parseTotals(value: Record<string, unknown> | null): TokenUsageTotals | null {
  if (value === null) return null;
  if (!hasAnyTotalsField(value)) return null;
  const inputTokens = readTotalsField(value, "uncachedInputTokens");
  const outputTokens = readTotalsField(value, "outputTokens");
  const cacheReadTokens = readTotalsField(value, "cacheReadTokens");
  const cacheWriteTokens = readTotalsField(value, "cacheWriteTokens");
  if (inputTokens === null || outputTokens === null || cacheReadTokens === null || cacheWriteTokens === null) return null;
  return { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens };
}

function hasAnyTotalsField(record: Record<string, unknown>): boolean {
  return "uncachedInputTokens" in record
    || "outputTokens" in record
    || "cacheReadTokens" in record
    || "cacheWriteTokens" in record;
}

function readTotalsField(record: Record<string, unknown>, key: string): number | null {
  if (!(key in record)) return 0;
  const value = asTokenCount(record[key]);
  return value === undefined ? null : value;
}

function sliceLogEvents(
  log: LogState,
  baseline: SessionUsageBaseline | null,
  resumed: boolean,
): { ok: boolean; events: DshLogEvent[] } {
  if (log.state !== "ok") return { ok: false, events: [] };
  if (baseline !== null && baseline.logState === "ok" && baseline.logEventCount !== null) {
    if (log.events.length < baseline.logEventCount) return { ok: false, events: [] };
    return { ok: true, events: log.events.slice(baseline.logEventCount) };
  }
  const freshSession = !resumed && (baseline === null || baseline.logState === "missing");
  if (freshSession) return { ok: true, events: log.events };
  return { ok: false, events: [] };
}

function usageFromEvent(event: DshLogEvent): EventUsage | null {
  if (event.type !== "assistant/message") return null;
  const data = asRecord(event.data);
  const usage = asRecord(data?.usage);
  if (usage === null) return null;
  return tokenFieldsFromRecord(usage);
}

function tokenFieldsFromRecord(record: Record<string, unknown>): EventUsage | null {
  const fields: EventUsage = {};
  for (const field of TASK_USAGE_FIELDS) {
    const value = asTokenCount(record[field]);
    if (value !== undefined) fields[field] = value;
  }
  return Object.keys(fields).length === 0 ? null : fields;
}

function extractLogUsage(events: readonly DshLogEvent[]): LogUsageResult {
  let found = false;
  let hasTurnEnd = false;
  const sums: Record<TaskUsageField, number> = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
  };
  const present: Record<TaskUsageField, boolean> = {
    inputTokens: false,
    outputTokens: false,
    cacheReadTokens: false,
    cacheWriteTokens: false,
    totalTokens: false,
  };
  for (const event of events) {
    if (event.type === "turn/end") hasTurnEnd = true;
    const fields = usageFromEvent(event);
    if (fields === null) continue;
    found = true;
    let components = 0;
    for (const field of COMPONENT_FIELDS) {
      const value = fields[field];
      if (value === undefined) continue;
      present[field] = true;
      sums[field] += value;
      components += value;
    }
    sums.totalTokens += fields.totalTokens ?? components;
    present.totalTokens = true;
  }
  if (!found) return { usage: null, hasTurnEnd };
  const usage: TaskUsage = {};
  for (const field of TASK_USAGE_FIELDS) {
    if (present[field]) usage[field] = sums[field];
  }
  return { usage, hasTurnEnd };
}

function deltaTotals(before: TokenUsageTotals, after: TokenUsageTotals): TokenUsageTotals | null {
  const keys = ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens"] as const;
  const out: TokenUsageTotals = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  for (const key of keys) {
    const diff = after[key] - before[key];
    if (diff < 0) return null;
    out[key] = diff;
  }
  return out;
}

function totalsToUsage(totals: TokenUsageTotals): TaskUsage | null {
  const components = [totals.inputTokens, totals.outputTokens, totals.cacheReadTokens, totals.cacheWriteTokens];
  if (components.every((value) => value === 0)) return null;
  const totalTokens = components.reduce((sum, value) => sum + value, 0);
  return {
    inputTokens: totals.inputTokens,
    outputTokens: totals.outputTokens,
    cacheReadTokens: totals.cacheReadTokens,
    cacheWriteTokens: totals.cacheWriteTokens,
    totalTokens,
  };
}

function projcacheUsage(
  baseline: SessionUsageBaseline | null,
  after: ProjcacheState,
  resumed: boolean,
): TaskUsage | null {
  if (after.state !== "ok" || after.totals === null) return null;
  if (baseline !== null && baseline.projcacheState === "ok" && baseline.projcacheTotals !== null) {
    const delta = deltaTotals(baseline.projcacheTotals, after.totals);
    return delta === null ? null : totalsToUsage(delta);
  }
  const freshSession = !resumed && (baseline === null || baseline.projcacheState === "missing");
  return freshSession ? totalsToUsage(after.totals) : null;
}
