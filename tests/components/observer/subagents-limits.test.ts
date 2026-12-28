import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { appendFile, stat, utimes } from "node:fs/promises";
import {
  BASE_MS,
  addAttempt,
  assistantMessageEvent,
  catalogEvent,
  childHeader,
  cleanupFixtures,
  createFixture,
  descriptorEvent,
  getJson,
  sessionHeader,
  turnEnd,
  turnStart,
  userMessageEvent,
  writeSessionLog,
} from "./subagents-fixture.ts";
import {
  MAX_COMPRESSED_BYTES,
  MAX_DECOMPRESSED_BYTES,
  SubagentLogCache,
  readDshSessionLog,
} from "../../../src/components/observer/subagent-reader.ts";
import { MAX_PROJECTED_EVENTS } from "../../../src/components/observer/subagent-events.ts";
import { DEFAULT_SUBAGENT_REQUEST_BUDGET_MS, listSubagents } from "../../../src/components/observer/subagent-query.ts";
import { ObserverError } from "../../../src/components/observer/http-types.ts";
import {
  assessSubagentState,
  extractTurnFacts,
  normalizeEndReason,
  normalizeSubagentMode,
  stateForEndReason,
} from "../../../src/components/observer/subagent-state.ts";

afterEach(cleanupFixtures);

function plainText(lines: readonly unknown[]): string {
  return `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`;
}

function eventsOf(body: Record<string, unknown>): Array<Record<string, unknown>> {
  const events = body.events;
  if (typeof events !== "object" || events === null) return [];
  const items = (events as Record<string, unknown>).items;
  return Array.isArray(items) ? (items as Array<Record<string, unknown>>) : [];
}

function itemsOf(body: Record<string, unknown>): Array<Record<string, unknown>> {
  const items = body.items;
  return Array.isArray(items) ? (items as Array<Record<string, unknown>>) : [];
}

function subagentRefValue(rootId: string, childId: string): string {
  const digest = createHash("sha256").update(`${rootId}\0${childId}`, "utf8").digest();
  return `sa_${digest.subarray(0, 16).toString("base64url")}`;
}

describe("subagent 观测资源与边界", () => {
  test("TC-SUB-005 资源上限与缓存淘汰：16/32MiB、5000 事件、超时 503、LRU ≤128", async () => {
    expect(MAX_COMPRESSED_BYTES).toBe(16 * 1024 * 1024);
    expect(MAX_DECOMPRESSED_BYTES).toBe(32 * 1024 * 1024);
    expect(MAX_PROJECTED_EVENTS).toBe(5000);
    expect(DEFAULT_SUBAGENT_REQUEST_BUDGET_MS).toBe(4000);

    const fixture = await createFixture();
    await addAttempt(fixture, { sessionId: "root-limit-reader" });
    await writeSessionLog(fixture.dshHome, "root-limit-reader", [
      sessionHeader("root-limit-reader"),
      descriptorEvent(0, BASE_MS, { label: "reader-limit" }),
    ]);
    const tooLargeCompressed = readDshSessionLog(fixture.dshHome, "root-limit-reader", { maxCompressedBytes: 10 });
    expect(tooLargeCompressed).toEqual({ ok: false, reason: "too_large" });
    const tooLargeDecompressed = readDshSessionLog(fixture.dshHome, "root-limit-reader", { maxDecompressedBytes: 10 });
    expect(tooLargeDecompressed).toEqual({ ok: false, reason: "too_large" });

    const many = await createFixture();
    const manyRoot = "root-5000";
    await addAttempt(many, { sessionId: manyRoot, status: "running", startedAt: BASE_MS });
    await writeSessionLog(many.dshHome, manyRoot, [
      sessionHeader(manyRoot),
      catalogEvent(0, BASE_MS + 10, {
        childId: "many-events",
        name: "many",
        label: "5000 事件",
        childCreatedAt: BASE_MS + 1000,
      }),
    ]);
    const manyLines: unknown[] = [
      childHeader("many-events", manyRoot, { createdAt: BASE_MS + 1000 }),
      descriptorEvent(0, BASE_MS + 1000),
    ];
    let seq = 1;
    for (let index = 0; index < 5000; index += 1) {
      manyLines.push(turnStart(seq, BASE_MS + 2000 + index, 1));
      seq += 1;
    }
    manyLines.push(assistantMessageEvent(seq, BASE_MS + 3000, {
      text: "full output",
      usage: { inputTokens: 7, outputTokens: 3, totalTokens: 10, cacheReadTokens: 1 },
    }));
    seq += 1;
    manyLines.push(turnEnd(seq, BASE_MS + 3100, 1, "completed"));
    await writeSessionLog(many.dshHome, "many-events", manyLines, { singleFrame: true });
    const manyRef = subagentRefValue(manyRoot, "many-events");
    const manyDetail = await getJson(many, `/sessions/${manyRoot}/subagents/${manyRef}`);
    expect(manyDetail.status).toBe(200);
    expect(manyDetail.body.eventCount).toBe(5000);
    expect(manyDetail.body.eventsTruncated).toBe(true);
    expect(manyDetail.body.subagent).toMatchObject({ state: "completed", endReason: "completed", turnCount: 5000 });
    expect(manyDetail.body.output).toEqual({ text: "full output", truncated: false, originalBytes: 11 });
    expect(manyDetail.body.usage).toEqual({ inputTokens: 7, outputTokens: 3, totalTokens: 10, cacheReadTokens: 1 });
    expect(manyDetail.body.error).toBeNull();
    expect(eventsOf(manyDetail.body)).toHaveLength(100);
    expect(eventsOf(manyDetail.body)[0]).toMatchObject({ seq: 1, event: "turn_start" });
    expect(manyDetail.body.events).toMatchObject({ nextCursor: "100" });
    const manyLast = await getJson(many, `/sessions/${manyRoot}/subagents/${manyRef}?cursor=4900&limit=200`);
    expect(manyLast.status).toBe(200);
    const lastItems = eventsOf(manyLast.body);
    expect(lastItems).toHaveLength(100);
    expect(lastItems[0]).toMatchObject({ seq: 4901 });
    expect(lastItems[lastItems.length - 1]).toMatchObject({ seq: 5000 });
    expect("nextCursor" in ((manyLast.body.events ?? {}) as Record<string, unknown>)).toBe(false);

    const timeout = await createFixture();
    await addAttempt(timeout, { sessionId: "root-timeout", status: "running", startedAt: BASE_MS - 1000 });
    await writeSessionLog(timeout.dshHome, "root-timeout", [
      sessionHeader("root-timeout"),
      catalogEvent(0, BASE_MS + 10, { childId: "timeout-child", name: "to", childCreatedAt: BASE_MS + 1000 }),
    ]);
    await writeSessionLog(timeout.dshHome, "timeout-child", [
      childHeader("timeout-child", "root-timeout", { createdAt: BASE_MS + 1000 }),
      descriptorEvent(0, BASE_MS + 1000),
      turnStart(1, BASE_MS + 1100, 1),
      turnEnd(2, BASE_MS + 1200, 1, "completed"),
    ]);
    let ticks = 0;
    const nowMs = () => {
      ticks += 1;
      return ticks * 60;
    };
    let timeoutError: unknown;
    try {
      await listSubagents(timeout.deps, "root-timeout", new URLSearchParams(), { budgetMs: 200, nowMs });
    } catch (error) {
      timeoutError = error;
    }
    expect(timeoutError instanceof ObserverError).toBe(true);
    const obsError = timeoutError as ObserverError;
    expect(obsError.status).toBe(503);
    expect(obsError.code).toBe("service_unavailable");
    expect(obsError.message).not.toContain(timeout.dshHome);
    expect(obsError.message).not.toContain("timeout-child");

    const cache = new SubagentLogCache();
    const fingerprintOf = (index: number) => ({
      sessionId: `s-${index}`,
      sizeBytes: index,
      mtimeMs: index,
    });
    const valueOf = (index: number) => {
      const fingerprint = fingerprintOf(index);
      return {
        ok: true as const,
        header: { id: fingerprint.sessionId, version: 4, createdAt: 1, parentSession: null, origin: null, delegationDepth: 0 },
        events: [],
        fingerprint,
        compressedBytes: index,
        decompressedBytes: index,
      };
    };
    for (let index = 0; index < 130; index += 1) cache.set("ns", fingerprintOf(index), valueOf(index));
    expect(cache.size()).toBeLessThanOrEqual(128);
    expect(cache.get("ns", fingerprintOf(0))).toBeNull();
    expect(cache.get("ns", fingerprintOf(129))).not.toBeNull();
    const keyed = new SubagentLogCache();
    keyed.set("ns", { sessionId: "same", sizeBytes: 1, mtimeMs: 1 }, valueOf(1));
    keyed.set("ns", { sessionId: "same", sizeBytes: 2, mtimeMs: 2 }, valueOf(2));
    expect(keyed.get("ns", { sessionId: "same", sizeBytes: 1, mtimeMs: 1 })).toBeNull();
    expect(keyed.get("ns", { sessionId: "same", sizeBytes: 2, mtimeMs: 2 })).not.toBeNull();
    expect(keyed.size()).toBe(1);
    keyed.invalidate("ns", "same");
    expect(keyed.size()).toBe(0);
    const tiny = new SubagentLogCache({ maxEntries: 2 });
    tiny.set("ns", fingerprintOf(1), valueOf(1));
    tiny.set("ns", fingerprintOf(2), valueOf(2));
    tiny.set("ns", fingerprintOf(3), valueOf(3));
    expect(tiny.size()).toBe(2);
    expect(tiny.get("ns", fingerprintOf(1))).toBeNull();
  });

  test("TC-SUB-006 缓存命中与失效：size/mtime 变化立即失效、跨 DSH home 不串", async () => {
    const fixture = await createFixture();
    const rootId = "root-cache";
    await addAttempt(fixture, { sessionId: rootId, status: "running", startedAt: BASE_MS - 10_000 });
    await writeSessionLog(fixture.dshHome, rootId, [
      sessionHeader(rootId),
      catalogEvent(0, BASE_MS + 10, { childId: "cache-child", name: "cc", label: "cache", childCreatedAt: BASE_MS + 1000 }),
    ]);
    const completedLines = (padding: string) => [
      childHeader("cache-child", rootId, { createdAt: BASE_MS + 1000 }),
      descriptorEvent(0, BASE_MS + 1000, { label: "cache" }),
      turnStart(1, BASE_MS + 1100, 1),
      userMessageEvent(2, BASE_MS + 1200, padding),
      turnEnd(3, BASE_MS + 1300, 1, "completed"),
    ];
    const failedLines = (padding: string) => [
      childHeader("cache-child", rootId, { createdAt: BASE_MS + 1000 }),
      descriptorEvent(0, BASE_MS + 1000, { label: "cache" }),
      turnStart(1, BASE_MS + 1100, 1),
      userMessageEvent(2, BASE_MS + 1200, padding),
      turnEnd(3, BASE_MS + 1300, 1, "error", { code: "E", message: "boom" }),
    ];
    const baseCompleted = plainText(completedLines("PAD"));
    const baseFailed = plainText(failedLines("PAD"));
    const diff = Buffer.byteLength(baseFailed, "utf8") - Buffer.byteLength(baseCompleted, "utf8");
    const completedPadding = diff > 0 ? "PAD" + " ".repeat(diff) : "PAD";
    const failedPadding = diff < 0 ? "PAD" + " ".repeat(-diff) : "PAD";
    const completedText = plainText(completedLines(completedPadding));
    const failedText = plainText(failedLines(failedPadding));
    expect(Buffer.byteLength(completedText, "utf8")).toBe(Buffer.byteLength(failedText, "utf8"));

    const childPath = await writeSessionLog(fixture.dshHome, "cache-child", completedLines(completedPadding), { plain: true });
    const t0 = new Date(1_700_000_000_000);
    await utimes(childPath, t0, t0);
    const firstStat = await stat(childPath);
    const cacheRef = subagentRefValue(rootId, "cache-child");
    const first = await getJson(fixture, `/sessions/${rootId}/subagents/${cacheRef}`);
    expect(first.status).toBe(200);
    expect(first.body.subagent).toMatchObject({ state: "completed", endReason: "completed" });

    await writeSessionLog(fixture.dshHome, "cache-child", failedLines(failedPadding), { plain: true });
    await utimes(childPath, t0, t0);
    const secondStat = await stat(childPath);
    expect(secondStat.size).toBe(firstStat.size);
    expect(secondStat.mtimeMs).toBe(firstStat.mtimeMs);
    const cached = await getJson(fixture, `/sessions/${rootId}/subagents/${cacheRef}`);
    expect(cached.status).toBe(200);
    expect(cached.body.subagent).toMatchObject({ state: "completed", endReason: "completed" });

    const t1 = new Date(1_700_000_001_000);
    await utimes(childPath, t1, t1);
    const mtimeChanged = await getJson(fixture, `/sessions/${rootId}/subagents/${cacheRef}`);
    expect(mtimeChanged.status).toBe(200);
    expect(mtimeChanged.body.subagent).toMatchObject({ state: "failed", endReason: "error" });

    const sizeChangedLines = [
      childHeader("cache-child", rootId, { createdAt: BASE_MS + 1000 }),
      descriptorEvent(0, BASE_MS + 1000, { label: "cache" }),
      turnStart(1, BASE_MS + 1100, 1),
      userMessageEvent(2, BASE_MS + 1200, "PAD"),
      assistantMessageEvent(3, BASE_MS + 1250, { text: "size-change" }),
      turnEnd(4, BASE_MS + 1300, 1, "completed"),
    ];
    const sizeChangedPath = await writeSessionLog(fixture.dshHome, "cache-child", sizeChangedLines, { plain: true });
    await utimes(sizeChangedPath, t1, t1);
    const sizeStat = await stat(sizeChangedPath);
    expect(sizeStat.size).not.toBe(secondStat.size);
    const sizeChanged = await getJson(fixture, `/sessions/${rootId}/subagents/${cacheRef}`);
    expect(sizeChanged.status).toBe(200);
    expect(sizeChanged.body.subagent).toMatchObject({ state: "completed", endReason: "completed" });
    expect(sizeChanged.body.output).toEqual({ text: "size-change", truncated: false, originalBytes: 11 });

    const other = await createFixture();
    await addAttempt(other, { sessionId: rootId, status: "running", startedAt: BASE_MS - 10_000 });
    await writeSessionLog(other.dshHome, rootId, [
      sessionHeader(rootId),
      catalogEvent(0, BASE_MS + 10, { childId: "cache-child", name: "cc", label: "cache", childCreatedAt: BASE_MS + 1000 }),
    ]);
    const otherChildPath = await writeSessionLog(other.dshHome, "cache-child", failedLines(failedPadding), { plain: true });
    await utimes(otherChildPath, t0, t0);
    const isolated = await getJson(other, `/sessions/${rootId}/subagents/${cacheRef}`);
    expect(isolated.status).toBe(200);
    expect(isolated.body.subagent).toMatchObject({ state: "failed", endReason: "error" });
  });

  test("TC-SUB-007 状态判定纯函数边界：枚举、turn 边界、通知比较、attempt 起点、不可读不判活", () => {
    expect(normalizeSubagentMode("continuable")).toBe("continuable");
    expect(normalizeSubagentMode("one-shot")).toBe("one-shot");
    expect(normalizeSubagentMode("external")).toBe("external");
    expect(normalizeSubagentMode("weird")).toBe("unknown");
    expect(normalizeSubagentMode(undefined)).toBe("unknown");

    expect(normalizeEndReason("completed")).toBe("completed");
    expect(normalizeEndReason("error")).toBe("error");
    expect(normalizeEndReason("aborted")).toBe("aborted");
    expect(normalizeEndReason("max-tokens")).toBe("max-tokens");
    expect(normalizeEndReason("blocked")).toBe("blocked");
    expect(normalizeEndReason("interrupted")).toBe("interrupted");
    expect(normalizeEndReason("forked")).toBe("forked");
    expect(normalizeEndReason("refusal")).toBe("refusal");
    expect(normalizeEndReason("unrecognized")).toBe("unknown");
    expect(normalizeEndReason(undefined)).toBeNull();
    expect(normalizeEndReason(null)).toBeNull();
    expect(normalizeEndReason("")).toBeNull();

    expect(stateForEndReason("completed")).toBe("completed");
    for (const reason of ["error", "max-tokens", "blocked", "refusal"] as const) {
      expect(stateForEndReason(reason)).toBe("failed");
    }
    expect(stateForEndReason("aborted")).toBe("cancelled");
    expect(stateForEndReason("interrupted")).toBe("interrupted");
    expect(stateForEndReason("forked")).toBe("interrupted");
    expect(stateForEndReason("unknown")).toBe("unknown");
    expect(stateForEndReason(null)).toBe("unknown");

    const openFacts = extractTurnFacts([
      { type: "subagent/descriptor", time: 500 },
      { type: "turn/start", seq: 1, time: 1500, data: { turn: 1, extra: "ignored" } },
      { type: "user/message", seq: 2, time: 1700, data: {} },
    ]);
    expect(openFacts).toEqual({
      turnCount: 1,
      startedAtMs: 1500,
      lastEventAtMs: 1700,
      lastBoundary: { kind: "turn_start", turn: 1, timeMs: 1500 },
    });
    const noTurnFacts = extractTurnFacts([
      { type: "subagent/descriptor", time: 500 },
      { type: "step/start", time: 700, data: {} },
    ]);
    expect(noTurnFacts).toMatchObject({
      turnCount: 0,
      startedAtMs: 500,
      lastEventAtMs: 700,
      lastBoundary: { kind: "none" },
    });
    const multiFacts = extractTurnFacts([
      { type: "turn/start", seq: 1, time: 1000, data: { turn: 1 } },
      { type: "turn/end", seq: 2, time: 2000, data: { turn: 1, reason: { kind: "completed" } } },
      { type: "turn/start", seq: 3, time: 3000, data: { turn: 2 } },
    ]);
    expect(multiFacts).toMatchObject({
      turnCount: 2,
      startedAtMs: 1000,
      lastEventAtMs: 3000,
      lastBoundary: { kind: "turn_start", turn: 2, timeMs: 3000 },
    });
    const errorFacts = extractTurnFacts([
      { type: "turn/end", time: 2000, data: { turn: 1, reason: { kind: "error", error: { code: "E", message: "boom" } } } },
    ]);
    expect(errorFacts.turnCount).toBe(0);
    expect(errorFacts.startedAtMs).toBe(2000);
    expect(errorFacts.lastBoundary).toEqual({
      kind: "turn_end",
      turn: 1,
      timeMs: 2000,
      endReason: "error",
      error: { code: "E", message: "boom" },
    });
    const missingReasonFacts = extractTurnFacts([{ type: "turn/end", time: 2000, data: { turn: 1 } }]);
    expect(missingReasonFacts.lastBoundary).toEqual({
      kind: "turn_end",
      turn: 1,
      timeMs: 2000,
      endReason: null,
      error: null,
    });
    const unknownReasonFacts = extractTurnFacts([
      { type: "turn/end", time: 2000, data: { turn: 1, reason: { kind: "weird" } } },
    ]);
    expect(unknownReasonFacts.lastBoundary).toMatchObject({ endReason: "unknown" });

    const runningAttempt = { status: "running", startedAt: new Date(1000).toISOString() };
    const availableOpen = { availability: "available" as const, facts: openFacts };
    const assess = (input: {
      attempt: { status: string; startedAt: string } | null;
      sessionActive: boolean;
      notice: { stopReason?: string; timeMs: number } | null;
      child: { availability: "available" | "external" | "missing" | "corrupt" | "unsupported"; facts: typeof openFacts } | null;
    }) => assessSubagentState(input);
    expect(assess({ attempt: runningAttempt, sessionActive: true, notice: null, child: availableOpen })).toEqual({
      state: "active",
      endReason: null,
      finishedAtMs: null,
    });
    const earlyFacts = extractTurnFacts([{ type: "turn/start", time: 500, data: { turn: 1 } }]);
    expect(
      assess({ attempt: runningAttempt, sessionActive: true, notice: null, child: { availability: "available", facts: earlyFacts } }),
    ).toEqual({ state: "interrupted", endReason: null, finishedAtMs: null });
    expect(
      assess({ attempt: { status: "completed", startedAt: runningAttempt.startedAt }, sessionActive: true, notice: null, child: availableOpen }),
    ).toEqual({ state: "interrupted", endReason: null, finishedAtMs: null });
    expect(assess({ attempt: runningAttempt, sessionActive: false, notice: null, child: availableOpen })).toEqual({
      state: "interrupted",
      endReason: null,
      finishedAtMs: null,
    });
    expect(assess({ attempt: null, sessionActive: true, notice: null, child: availableOpen })).toEqual({
      state: "interrupted",
      endReason: null,
      finishedAtMs: null,
    });
    expect(
      assess({
        attempt: { status: "running", startedAt: "not-a-date" },
        sessionActive: true,
        notice: null,
        child: availableOpen,
      }),
    ).toEqual({ state: "interrupted", endReason: null, finishedAtMs: null });

    expect(
      assess({ attempt: runningAttempt, sessionActive: true, notice: { stopReason: "completed", timeMs: 2000 }, child: availableOpen }),
    ).toEqual({ state: "completed", endReason: "completed", finishedAtMs: 2000 });
    expect(
      assess({ attempt: runningAttempt, sessionActive: true, notice: { stopReason: "completed", timeMs: 1000 }, child: availableOpen }),
    ).toEqual({ state: "active", endReason: null, finishedAtMs: null });
    expect(
      assess({ attempt: runningAttempt, sessionActive: true, notice: { timeMs: 2000 }, child: availableOpen }),
    ).toEqual({ state: "unknown", endReason: null, finishedAtMs: 2000 });
    expect(
      assess({ attempt: runningAttempt, sessionActive: true, notice: { stopReason: "weird", timeMs: 2000 }, child: availableOpen }),
    ).toEqual({ state: "unknown", endReason: "unknown", finishedAtMs: 2000 });
    expect(
      assess({ attempt: runningAttempt, sessionActive: true, notice: { stopReason: "aborted", timeMs: 2000 }, child: availableOpen }),
    ).toEqual({ state: "cancelled", endReason: "aborted", finishedAtMs: 2000 });
    expect(
      assess({ attempt: runningAttempt, sessionActive: true, notice: { stopReason: "forked", timeMs: 2000 }, child: availableOpen }),
    ).toEqual({ state: "interrupted", endReason: "forked", finishedAtMs: 2000 });
    expect(
      assess({ attempt: runningAttempt, sessionActive: true, notice: { stopReason: "max-tokens", timeMs: 2000 }, child: availableOpen }),
    ).toEqual({ state: "failed", endReason: "max-tokens", finishedAtMs: 2000 });
    expect(
      assess({ attempt: runningAttempt, sessionActive: true, notice: { stopReason: "refusal", timeMs: 2000 }, child: availableOpen }),
    ).toEqual({ state: "failed", endReason: "refusal", finishedAtMs: 2000 });

    const turnEndFacts = extractTurnFacts([
      { type: "turn/start", time: 1500, data: { turn: 1 } },
      { type: "turn/end", time: 2500, data: { turn: 1, reason: { kind: "completed" } } },
    ]);
    expect(
      assess({
        attempt: runningAttempt,
        sessionActive: true,
        notice: { stopReason: "error", timeMs: 3000 },
        child: { availability: "available", facts: turnEndFacts },
      }),
    ).toEqual({ state: "completed", endReason: "completed", finishedAtMs: 2500 });

    const noneFacts = extractTurnFacts([]);
    expect(
      assess({
        attempt: runningAttempt,
        sessionActive: true,
        notice: { stopReason: "error", timeMs: 3000 },
        child: { availability: "available", facts: noneFacts },
      }),
    ).toEqual({ state: "failed", endReason: "error", finishedAtMs: 3000 });
    expect(
      assess({
        attempt: runningAttempt,
        sessionActive: true,
        notice: null,
        child: { availability: "available", facts: noneFacts },
      }),
    ).toEqual({ state: "unknown", endReason: null, finishedAtMs: null });

    for (const availability of ["missing", "corrupt", "unsupported", "external"] as const) {
      expect(
        assess({
          attempt: runningAttempt,
          sessionActive: true,
          notice: null,
          child: { availability, facts: openFacts },
        }),
      ).toEqual({ state: "unknown", endReason: null, finishedAtMs: null });
      expect(
        assess({
          attempt: runningAttempt,
          sessionActive: true,
          notice: { stopReason: "error", timeMs: 2000 },
          child: { availability, facts: openFacts },
        }),
      ).toEqual({ state: "failed", endReason: "error", finishedAtMs: 2000 });
    }
    expect(
      assess({ attempt: runningAttempt, sessionActive: true, notice: null, child: null }),
    ).toEqual({ state: "unknown", endReason: null, finishedAtMs: null });
  });

  test("TC-SUB-008 事件增量追加：cursor 只取新增、幂等、状态/输出/用量刷新、再次续跑切回 active", async () => {
    const fixture = await createFixture();
    const rootId = "root-incremental";
    await addAttempt(fixture, { sessionId: rootId, status: "running", startedAt: BASE_MS - 10_000 });
    fixture.active.add(rootId);
    await writeSessionLog(fixture.dshHome, rootId, [
      sessionHeader(rootId),
      catalogEvent(0, BASE_MS + 10, { childId: "inc-child", name: "inc", label: "incremental", childCreatedAt: BASE_MS + 1000 }),
    ]);
    const childPath = await writeSessionLog(fixture.dshHome, "inc-child", [
      childHeader("inc-child", rootId, { createdAt: BASE_MS + 1000 }),
      descriptorEvent(0, BASE_MS + 1000, { label: "incremental" }),
      turnStart(1, BASE_MS + 1100, 1),
      assistantMessageEvent(2, BASE_MS + 1200, {
        text: "v1",
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, cacheReadTokens: 0 },
      }),
    ], { plain: true });
    const incRef = subagentRefValue(rootId, "inc-child");
    const initial = await getJson(fixture, `/sessions/${rootId}/subagents/${incRef}`);
    expect(initial.status).toBe(200);
    expect(initial.body.subagent).toMatchObject({
      state: "active",
      finishedAt: null,
      turnCount: 1,
      lastEventAt: new Date(BASE_MS + 1200).toISOString(),
    });
    expect(initial.body.output).toEqual({ text: "v1", truncated: false, originalBytes: 2 });
    expect(initial.body.usage).toEqual({ inputTokens: 1, outputTokens: 1, totalTokens: 2, cacheReadTokens: 0 });
    expect(eventsOf(initial.body).map((item) => item.seq)).toEqual([1, 2, 3]);
    expect(eventsOf(initial.body).map((item) => item.event)).toEqual(["turn_start", "agent_message_chunk", "usage_update"]);
    expect(initial.body.eventCount).toBe(3);
    expect("nextCursor" in ((initial.body.events ?? {}) as Record<string, unknown>)).toBe(false);

    const appended = [
      assistantMessageEvent(3, BASE_MS + 1300, {
        text: "v2",
        usage: { inputTokens: 2, outputTokens: 2, totalTokens: 4, cacheReadTokens: 0 },
      }),
      turnEnd(4, BASE_MS + 1400, 1, "completed"),
    ];
    await appendFile(childPath, appended.map((line) => `${JSON.stringify(line)}\n`).join(""), "utf8");
    const afterAppend = await getJson(fixture, `/sessions/${rootId}/subagents/${incRef}?cursor=3`);
    expect(afterAppend.status).toBe(200);
    expect(eventsOf(afterAppend.body).map((item) => item.seq)).toEqual([4, 5, 6]);
    expect(eventsOf(afterAppend.body).map((item) => item.event)).toEqual([
      "agent_message_chunk",
      "usage_update",
      "turn_end",
    ]);
    expect("nextCursor" in ((afterAppend.body.events ?? {}) as Record<string, unknown>)).toBe(false);
    expect(afterAppend.body.subagent).toMatchObject({
      state: "completed",
      endReason: "completed",
      finishedAt: new Date(BASE_MS + 1400).toISOString(),
    });
    expect(afterAppend.body.output).toEqual({ text: "v2", truncated: false, originalBytes: 2 });
    expect(afterAppend.body.usage).toEqual({ inputTokens: 3, outputTokens: 3, totalTokens: 6, cacheReadTokens: 0 });
    expect(afterAppend.body.eventCount).toBe(6);
    const repeated = await getJson(fixture, `/sessions/${rootId}/subagents/${incRef}?cursor=3`);
    expect(eventsOf(repeated.body).map((item) => item.seq)).toEqual([4, 5, 6]);
    const atEnd = await getJson(fixture, `/sessions/${rootId}/subagents/${incRef}?cursor=6`);
    expect(eventsOf(atEnd.body)).toEqual([]);
    expect("nextCursor" in ((atEnd.body.events ?? {}) as Record<string, unknown>)).toBe(false);

    await appendFile(childPath, `${JSON.stringify(turnStart(5, BASE_MS + 2000, 2))}\n`, "utf8");
    const resumed = await getJson(fixture, `/sessions/${rootId}/subagents/${incRef}?cursor=6`);
    expect(resumed.status).toBe(200);
    const resumedEvents = eventsOf(resumed.body);
    expect(resumedEvents.map((item) => item.seq)).toEqual([7]);
    expect(resumedEvents[0]).toMatchObject({ event: "turn_start", message: "turn 2 started" });
    expect(resumed.body.subagent).toMatchObject({
      state: "active",
      finishedAt: null,
      turnCount: 2,
      lastEventAt: new Date(BASE_MS + 2000).toISOString(),
    });
    expect(resumed.body.eventCount).toBe(7);
    const afterResume = await getJson(fixture, `/sessions/${rootId}/subagents/${incRef}?cursor=7`);
    expect(eventsOf(afterResume.body)).toEqual([]);
  });
});
