import { afterAll, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DshSessionUsageReader } from "../../../src/components/runtime/dsh-usage.ts";
import {
  assistantUsageEvent,
  dshEvent,
  FIXTURE_BASE_MS,
  realSampleTurn,
  realStepUsage,
  sessionHeader,
  writeDshSessionLog,
  writeProjcacheTotals,
} from "./dsh-usage-fixture.ts";

const roots: string[] = [];

async function makeHome(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "afc-usage-"));
  roots.push(root);
  return root;
}

const reader = (): DshSessionUsageReader => new DshSessionUsageReader({ flushWaitMs: 0 });

afterAll(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true });
});

describe("DSH 主会话 token 用量采集", () => {
  test("真实形态多 step 日志：聚合 input/output/cacheRead/total", async () => {
    const home = await makeHome();
    const sessionId = "s-real";
    const usageReader = reader();
    const baseline = await usageReader.snapshot({ dshHome: home, sessionId, resumed: false });
    expect(baseline).toMatchObject({ logState: "missing", projcacheState: "missing" });

    await writeDshSessionLog(home, sessionId, realSampleTurn(4, FIXTURE_BASE_MS + 100));
    const usage = await usageReader.collect({ dshHome: home, sessionId, resumed: false, baseline });
    expect(usage).toEqual({
      inputTokens: 33369,
      outputTokens: 682,
      cacheReadTokens: 19584,
      totalTokens: 53635,
    });
  });

  test("含 cacheWriteTokens；缺 totalTokens 时按已有分量求和", async () => {
    const home = await makeHome();
    const sessionId = "s-cache-write";
    const baseline = await reader().snapshot({ dshHome: home, sessionId, resumed: false });
    await writeDshSessionLog(home, sessionId, [
      dshEvent("turn/start", 1, FIXTURE_BASE_MS, { turn: 1 }),
      assistantUsageEvent(2, FIXTURE_BASE_MS + 1, { inputTokens: 10, outputTokens: 5, cacheReadTokens: 2, cacheWriteTokens: 3 }),
      assistantUsageEvent(3, FIXTURE_BASE_MS + 2, { inputTokens: 1, outputTokens: 1, totalTokens: 5, cacheReadTokens: 3, cacheWriteTokens: 0 }),
      dshEvent("turn/end", 4, FIXTURE_BASE_MS + 3, { reason: { kind: "completed" } }),
    ]);
    const usage = await reader().collect({ dshHome: home, sessionId, resumed: false, baseline });
    expect(usage).toEqual({
      inputTokens: 11,
      outputTokens: 6,
      cacheReadTokens: 5,
      cacheWriteTokens: 3,
      totalTokens: 25,
    });
  });

  test("续跑同一 session：只计本次 prompt 新增，不含历史累计", async () => {
    const home = await makeHome();
    const sessionId = "s-resume";
    const firstTurn = [
      dshEvent("turn/start", 1, FIXTURE_BASE_MS, { turn: 1 }),
      assistantUsageEvent(2, FIXTURE_BASE_MS + 1, realStepUsage(100, 50, 20, 170)),
      dshEvent("turn/end", 3, FIXTURE_BASE_MS + 2, { reason: { kind: "completed" } }),
    ];
    const secondTurn = [
      dshEvent("turn/start", 4, FIXTURE_BASE_MS + 100, { turn: 2 }),
      assistantUsageEvent(5, FIXTURE_BASE_MS + 101, realStepUsage(10, 5, 2, 17)),
      dshEvent("turn/end", 6, FIXTURE_BASE_MS + 102, { reason: { kind: "completed" } }),
    ];
    await writeDshSessionLog(home, sessionId, firstTurn);
    const baseline = await reader().snapshot({ dshHome: home, sessionId, resumed: true });
    expect(baseline?.logState).toBe("ok");
    await writeDshSessionLog(home, sessionId, [...firstTurn, ...secondTurn]);
    const usage = await reader().collect({ dshHome: home, sessionId, resumed: true, baseline });
    expect(usage).toEqual({ inputTokens: 10, outputTokens: 5, cacheReadTokens: 2, totalTokens: 17 });
  });

  test("多 attempt 同一 session：每次结果只携带本次新增", async () => {
    const home = await makeHome();
    const sessionId = "s-attempts";
    const usageReader = reader();
    const turns = [1, 2, 3].map((index) => [
      dshEvent("turn/start", index * 10, FIXTURE_BASE_MS + index * 100, { turn: index }),
      assistantUsageEvent(index * 10 + 1, FIXTURE_BASE_MS + index * 100 + 1, realStepUsage(index, index, 0, index * 2)),
      dshEvent("turn/end", index * 10 + 2, FIXTURE_BASE_MS + index * 100 + 2, { reason: { kind: "completed" } }),
    ]);
    const usages = [];
    const allEvents = [];
    for (let index = 0; index < turns.length; index += 1) {
      const resumed = index > 0;
      const baseline = await usageReader.snapshot({ dshHome: home, sessionId, resumed });
      const turn = turns[index];
      if (turn === undefined) continue;
      allEvents.push(...turn);
      await writeDshSessionLog(home, sessionId, allEvents);
      usages.push(await usageReader.collect({ dshHome: home, sessionId, resumed, baseline }));
    }
    expect(usages).toEqual([
      { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, totalTokens: 2 },
      { inputTokens: 2, outputTokens: 2, cacheReadTokens: 0, totalTokens: 4 },
      { inputTokens: 3, outputTokens: 3, cacheReadTokens: 0, totalTokens: 6 },
    ]);
  });

  test("无 usage 字段 / 只有 used+size：返回 null", async () => {
    const home = await makeHome();
    const usageReader = reader();
    await writeDshSessionLog(home, "s-no-usage", [
      dshEvent("turn/start", 1, FIXTURE_BASE_MS),
      dshEvent("assistant/message", 2, FIXTURE_BASE_MS + 1, { content: [{ type: "text", text: "ok" }] }),
      dshEvent("turn/end", 3, FIXTURE_BASE_MS + 2, { reason: { kind: "completed" } }),
    ]);
    expect(await usageReader.collect({ dshHome: home, sessionId: "s-no-usage", resumed: false, baseline: null })).toBeNull();

    await writeDshSessionLog(home, "s-context-only", [
      dshEvent("turn/start", 1, FIXTURE_BASE_MS),
      dshEvent("assistant/message", 2, FIXTURE_BASE_MS + 1, { usage: { used: 512, size: 1000000 } }),
      dshEvent("usage_update", 3, FIXTURE_BASE_MS + 2, { used: 512, size: 1000000 }),
      dshEvent("turn/end", 4, FIXTURE_BASE_MS + 3, { reason: { kind: "completed" } }),
    ]);
    expect(await usageReader.collect({ dshHome: home, sessionId: "s-context-only", resumed: false, baseline: null })).toBeNull();
  });

  test("缺失/损坏/不支持格式/权限失败：降级 null 且不抛", async () => {
    const home = await makeHome();
    const usageReader = reader();
    const missingHome = join(home, "missing-home");
    const missingBaseline = await usageReader.snapshot({ dshHome: missingHome, sessionId: "s-1", resumed: false });
    expect(missingBaseline).toMatchObject({ logState: "missing", projcacheState: "missing" });
    expect(await usageReader.collect({ dshHome: missingHome, sessionId: "s-1", resumed: false, baseline: missingBaseline })).toBeNull();

    const badDir = join(home, "sessions", "project-a", "s-corrupt");
    await mkdir(badDir, { recursive: true });
    await writeFile(join(badDir, "session.v4.jsonl.zstd"), Buffer.from("not-a-zstd-frame"));
    expect(await usageReader.collect({ dshHome: home, sessionId: "s-corrupt", resumed: false, baseline: null })).toBeNull();

    const unsupported = await writeDshSessionLog(home, "s-v3", [dshEvent("turn/start", 1, FIXTURE_BASE_MS)], {
      plain: true,
      header: { type: "session", version: 3, id: "s-v3" },
    });
    expect(unsupported).toContain("session.v4.jsonl");
    expect(await usageReader.collect({ dshHome: home, sessionId: "s-v3", resumed: false, baseline: null })).toBeNull();

    const brokenDir = join(home, "sessions", "project-a", "s-broken-json");
    await mkdir(brokenDir, { recursive: true });
    await writeFile(
      join(brokenDir, "session.v4.jsonl"),
      `${JSON.stringify(sessionHeader("s-broken-json"))}\n{broken\n`,
      "utf8",
    );
    expect(await usageReader.collect({ dshHome: home, sessionId: "s-broken-json", resumed: false, baseline: null })).toBeNull();

    const denied = await writeDshSessionLog(home, "s-denied", realSampleTurn(1, FIXTURE_BASE_MS));
    await chmod(denied, 0o000);
    try {
      const baseline = await usageReader.snapshot({ dshHome: home, sessionId: "s-denied", resumed: false });
      expect(baseline?.logState).toBe("unreadable");
      expect(await usageReader.collect({ dshHome: home, sessionId: "s-denied", resumed: false, baseline })).toBeNull();
    } finally {
      await chmod(denied, 0o600);
    }
  });

  test("子代理日志不计入主会话用量（即使父日志有 catalog、子日志有大额 usage）", async () => {
    const home = await makeHome();
    const parentId = "s-parent";
    const childId = "s-child";
    const parentEvents = [
      dshEvent("turn/start", 1, FIXTURE_BASE_MS, { turn: 1 }),
      assistantUsageEvent(2, FIXTURE_BASE_MS + 1, realStepUsage(100, 20, 5, 125)),
      dshEvent("subagent/catalog", 3, FIXTURE_BASE_MS + 2, { childId, mode: "one-shot" }),
      dshEvent("turn/end", 4, FIXTURE_BASE_MS + 3, { reason: { kind: "completed" } }),
    ];
    await writeDshSessionLog(home, parentId, parentEvents);
    await writeDshSessionLog(home, childId, [
      dshEvent("turn/start", 1, FIXTURE_BASE_MS, { turn: 1 }),
      assistantUsageEvent(2, FIXTURE_BASE_MS + 1, realStepUsage(9999, 9999, 500, 20498)),
      dshEvent("turn/end", 3, FIXTURE_BASE_MS + 2, { reason: { kind: "completed" } }),
    ], { header: sessionHeader(childId, { parentSession: parentId, origin: "subagent" }) });
    const usage = await reader().collect({ dshHome: home, sessionId: parentId, resumed: false, baseline: null });
    expect(usage).toEqual({ inputTokens: 100, outputTokens: 20, cacheReadTokens: 5, totalTokens: 125 });

    await writeDshSessionLog(home, "s-parent-no-usage", [
      dshEvent("turn/start", 1, FIXTURE_BASE_MS, { turn: 1 }),
      dshEvent("subagent/catalog", 2, FIXTURE_BASE_MS + 1, { childId: "s-child-2", mode: "one-shot" }),
      dshEvent("turn/end", 3, FIXTURE_BASE_MS + 2, { reason: { kind: "completed" } }),
    ]);
    await writeDshSessionLog(home, "s-child-2", [
      assistantUsageEvent(1, FIXTURE_BASE_MS + 1, realStepUsage(777, 777, 0, 1554)),
      dshEvent("turn/end", 2, FIXTURE_BASE_MS + 2, { reason: { kind: "completed" } }),
    ], { header: sessionHeader("s-child-2", { parentSession: "s-parent-no-usage", origin: "subagent" }) });
    expect(await reader().collect({ dshHome: home, sessionId: "s-parent-no-usage", resumed: false, baseline: null })).toBeNull();
  });

  test("投影缓存兜底：日志缺失时新 session 用 totals，续跑用差值", async () => {
    const home = await makeHome();
    const usageReader = reader();
    const newBaseline = await usageReader.snapshot({ dshHome: home, sessionId: "s-proj-new", resumed: false });
    expect(newBaseline).toMatchObject({ logState: "missing", projcacheState: "missing" });
    await writeProjcacheTotals(home, "s-proj-new", {
      uncachedInputTokens: 100,
      outputTokens: 20,
      cacheReadTokens: 30,
      cacheWriteTokens: 5,
    });
    expect(await usageReader.collect({ dshHome: home, sessionId: "s-proj-new", resumed: false, baseline: newBaseline })).toEqual({
      inputTokens: 100,
      outputTokens: 20,
      cacheReadTokens: 30,
      cacheWriteTokens: 5,
      totalTokens: 155,
    });

    await writeProjcacheTotals(home, "s-proj-resume", {
      uncachedInputTokens: 10,
      outputTokens: 5,
      cacheReadTokens: 2,
      cacheWriteTokens: 1,
    });
    const resumedBaseline = await usageReader.snapshot({ dshHome: home, sessionId: "s-proj-resume", resumed: true });
    expect(resumedBaseline?.projcacheState).toBe("ok");
    await writeProjcacheTotals(home, "s-proj-resume", {
      uncachedInputTokens: 25,
      outputTokens: 12,
      cacheReadTokens: 7,
      cacheWriteTokens: 3,
    });
    expect(await usageReader.collect({ dshHome: home, sessionId: "s-proj-resume", resumed: true, baseline: resumedBaseline })).toEqual({
      inputTokens: 15,
      outputTokens: 7,
      cacheReadTokens: 5,
      cacheWriteTokens: 2,
      totalTokens: 29,
    });
  });

  test("投影缓存兜底边界：全零/非法/损坏/负差值降级 null；日志无 usage 时可用缓存", async () => {
    const home = await makeHome();
    const usageReader = reader();
    await writeProjcacheTotals(home, "s-zero", { uncachedInputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 });
    expect(await usageReader.collect({ dshHome: home, sessionId: "s-zero", resumed: false, baseline: null })).toBeNull();

    await writeProjcacheTotals(home, "s-negative", { uncachedInputTokens: -1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 });
    expect(await usageReader.collect({ dshHome: home, sessionId: "s-negative", resumed: false, baseline: null })).toBeNull();

    await writeProjcacheTotals(home, "s-bad-json", null);
    const badJsonPath = join(home, "storages", "session_projcache", "sessions", "s-bad-json.json");
    await writeFile(badJsonPath, "{broken", "utf8");
    expect(await usageReader.collect({ dshHome: home, sessionId: "s-bad-json", resumed: false, baseline: null })).toBeNull();

    await writeProjcacheTotals(home, "s-shrink", {
      uncachedInputTokens: 50,
      outputTokens: 10,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    });
    const shrinkBaseline = await usageReader.snapshot({ dshHome: home, sessionId: "s-shrink", resumed: true });
    await writeProjcacheTotals(home, "s-shrink", {
      uncachedInputTokens: 40,
      outputTokens: 10,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    });
    expect(await usageReader.collect({ dshHome: home, sessionId: "s-shrink", resumed: true, baseline: shrinkBaseline })).toBeNull();

    await writeDshSessionLog(home, "s-log-no-usage", [
      dshEvent("turn/start", 1, FIXTURE_BASE_MS),
      dshEvent("turn/end", 2, FIXTURE_BASE_MS + 1, { reason: { kind: "completed" } }),
    ]);
    await writeProjcacheTotals(home, "s-log-no-usage", {
      uncachedInputTokens: 7,
      outputTokens: 3,
      cacheReadTokens: 1,
      cacheWriteTokens: 0,
    });
    expect(await usageReader.collect({ dshHome: home, sessionId: "s-log-no-usage", resumed: false, baseline: null })).toEqual({
      inputTokens: 7,
      outputTokens: 3,
      cacheReadTokens: 1,
      cacheWriteTokens: 0,
      totalTokens: 11,
    });
  });

  test("日志落盘延迟：短重试后拿到本次 usage", async () => {
    const home = await makeHome();
    const sessionId = "s-delayed";
    const firstTurn = [
      dshEvent("turn/start", 1, FIXTURE_BASE_MS, { turn: 1 }),
      assistantUsageEvent(2, FIXTURE_BASE_MS + 1, realStepUsage(100, 50, 20, 170)),
      dshEvent("turn/end", 3, FIXTURE_BASE_MS + 2, { reason: { kind: "completed" } }),
    ];
    await writeDshSessionLog(home, sessionId, firstTurn);
    let now = 0;
    let sleeps = 0;
    const delayedReader = new DshSessionUsageReader({
      flushWaitMs: 100,
      retryIntervalMs: 10,
      now: () => now,
      sleep: async (ms) => {
        now += ms;
        sleeps += 1;
        if (sleeps === 1) {
          await writeDshSessionLog(home, sessionId, [
            ...firstTurn,
            dshEvent("turn/start", 4, FIXTURE_BASE_MS + 100, { turn: 2 }),
            assistantUsageEvent(5, FIXTURE_BASE_MS + 101, realStepUsage(8, 4, 2, 14)),
            dshEvent("turn/end", 6, FIXTURE_BASE_MS + 102, { reason: { kind: "completed" } }),
          ]);
        }
      },
    });
    const baseline = await delayedReader.snapshot({ dshHome: home, sessionId, resumed: true });
    const usage = await delayedReader.collect({ dshHome: home, sessionId, resumed: true, baseline });
    expect(usage).toEqual({ inputTokens: 8, outputTokens: 4, cacheReadTokens: 2, totalTokens: 14 });
    expect(sleeps).toBe(1);
  });

  test("非法 sessionId（路径穿越）不读任何文件，返回 null", async () => {
    const home = await makeHome();
    const usageReader = reader();
    expect(await usageReader.snapshot({ dshHome: home, sessionId: "../escape", resumed: false })).toBeNull();
    expect(await usageReader.collect({ dshHome: home, sessionId: "../escape", resumed: false, baseline: null })).toBeNull();
  });
});
