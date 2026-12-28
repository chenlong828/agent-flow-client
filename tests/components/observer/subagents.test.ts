import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  BASE_MS,
  addAttempt,
  assistantMessageEvent,
  catalogEvent,
  childHeader,
  cleanupFixtures,
  createFixture,
  descriptorEvent,
  ev,
  getJson,
  inboxSettledEvent,
  requestJson,
  sessionHeader,
  toolCallEvent,
  toolResultEvent,
  turnEnd,
  turnStart,
  userMessageEvent,
  writeSessionLog,
} from "./subagents-fixture.ts";
import {
  encodeListCursor,
  parseSubagentQuery,
  validateSessionId,
  validateSubagentRef,
} from "../../../src/components/observer/subagent-validation.ts";
import { getSubagent, listSubagents } from "../../../src/components/observer/subagent-query.ts";
import { subagentRef } from "../../../src/components/observer/subagent-project.ts";
import {
  assessSubagentState,
  extractTurnFacts,
  normalizeEndReason,
  normalizeSubagentMode,
  stateForEndReason,
} from "../../../src/components/observer/subagent-state.ts";
import { MAX_PROJECTED_EVENTS, extractSubagentError, extractSubagentOutput, extractSubagentUsage } from "../../../src/components/observer/subagent-events.ts";
import {
  MAX_COMPRESSED_BYTES,
  MAX_DECOMPRESSED_BYTES,
  SubagentLogCache,
  readDshSessionLog,
} from "../../../src/components/observer/subagent-reader.ts";
import { pollExtraCapabilities, SUBAGENT_OBSERVABILITY_CAPABILITY } from "../../../src/components/cli/poll-capabilities.ts";
import { makeObserverConfig } from "./subagents-fixture.ts";
import { ObserverError } from "../../../src/components/observer/http-types.ts";

afterEach(cleanupFixtures);

function expectedRef(rootSessionId: string, childId: string): string {
  const digest = createHash("sha256").update(`${rootSessionId}\0${childId}`, "utf8").digest();
  return `sa_${digest.subarray(0, 16).toString("base64url")}`;
}

function itemsOf(body: Record<string, unknown>): Array<Record<string, unknown>> {
  const items = body.items;
  return Array.isArray(items) ? (items as Array<Record<string, unknown>>) : [];
}

function eventsOf(body: Record<string, unknown>): Array<Record<string, unknown>> {
  const events = body.events;
  if (typeof events !== "object" || events === null) return [];
  const items = (events as Record<string, unknown>).items;
  return Array.isArray(items) ? (items as Array<Record<string, unknown>>) : [];
}

function findByName(items: Array<Record<string, unknown>>, name: string): Record<string, unknown> {
  const found = items.find((item) => item.name === name);
  if (found === undefined) throw new Error(`没有找到 name=${name}`);
  return found;
}

async function captureObserverError(action: () => Promise<unknown>): Promise<ObserverError> {
  try {
    await action();
  } catch (error) {
    if (!(error instanceof ObserverError)) throw error;
    return error;
  }
  throw new Error("期望抛出 ObserverError");
}

describe("subagent 观测", () => {
  test("TC-SUB-001 列表发现与状态：活跃/已结束/多轮/嵌套/ref/时间窗/effectiveCreatedAt", async () => {
    const fixture = await createFixture();
    const rootId = "root-001";
    await addAttempt(fixture, { sessionId: rootId, status: "running", startedAt: BASE_MS });
    fixture.active.add(rootId);
    const rootLines: unknown[] = [sessionHeader(rootId, { createdAt: BASE_MS - 60_000 })];
    let rootSeq = 0;
    const catalog = (childId: string, name: string, label: string, childCreatedAt: number) => {
      rootLines.push(catalogEvent(rootSeq++, BASE_MS + 100 + rootSeq * 10, { childId, name, label, childCreatedAt }));
    };
    catalog("child-active", "t1", "执行 T1", BASE_MS + 1000);
    catalog("child-completed", "t2", "完成", BASE_MS + 2000);
    catalog("child-error", "t3", "失败", BASE_MS + 3000);
    catalog("child-aborted", "t4", "取消", BASE_MS + 4000);
    catalog("child-max-tokens", "t5", "上限", BASE_MS + 5000);
    catalog("child-blocked", "t6", "阻塞", BASE_MS + 6000);
    catalog("child-orphan", "t7", "孤儿", BASE_MS + 7000);
    catalog("child-nest", "tn", "嵌套父", BASE_MS + 8000);
    catalog("child-multi", "tm", "多轮", BASE_MS + 9000);
    rootLines.push(inboxSettledEvent(rootSeq++, BASE_MS + 9250, [{ childId: "child-multi", stopReason: "completed" }]));
    rootLines.push(inboxSettledEvent(rootSeq++, BASE_MS + 9400, [{ childId: "child-multi", stopReason: "error" }]));
    rootLines.push(ev("system/message", rootSeq++, BASE_MS + 9500, { text: "ROOT_SYSTEM_SECRET" }));
    await writeSessionLog(fixture.dshHome, rootId, rootLines);

    await writeSessionLog(fixture.dshHome, "child-active", [
      childHeader("child-active", rootId, { createdAt: BASE_MS + 1000 }),
      descriptorEvent(0, BASE_MS + 1000, {
        label: "执行 T1",
        provider: "spawn",
        agentProvider: "provider-x",
        agentModel: "model-y",
        agentReasoningEffort: "high",
      }),
      turnStart(1, BASE_MS + 1500, 1),
      assistantMessageEvent(2, BASE_MS + 2000, {
        text: "working",
        usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3, cacheReadTokens: 4 },
      }),
      toolCallEvent(3, BASE_MS + 2100, { callId: "call-a", name: "bash", arguments: "{}" }),
      toolResultEvent(4, BASE_MS + 2200, { callId: "call-a", content: [{ type: "text", text: "ok" }] }),
    ]);
    await writeSessionLog(fixture.dshHome, "child-completed", [
      childHeader("child-completed", rootId, { createdAt: BASE_MS + 2000 }),
      descriptorEvent(0, BASE_MS + 2000),
      turnStart(1, BASE_MS + 2100, 1),
      assistantMessageEvent(2, BASE_MS + 2200, { text: "done" }),
      turnEnd(3, BASE_MS + 3000, 1, "completed"),
    ]);
    await writeSessionLog(fixture.dshHome, "child-error", [
      childHeader("child-error", rootId, { createdAt: BASE_MS + 3000 }),
      descriptorEvent(0, BASE_MS + 3000),
      turnStart(1, BASE_MS + 3100, 1),
      turnEnd(2, BASE_MS + 3500, 1, "error", { code: "AUTH", message: "401 unauthorized" }),
    ]);
    await writeSessionLog(fixture.dshHome, "child-aborted", [
      childHeader("child-aborted", rootId, { createdAt: BASE_MS + 4000 }),
      descriptorEvent(0, BASE_MS + 4000),
      turnStart(1, BASE_MS + 4100, 1),
      turnEnd(2, BASE_MS + 4500, 1, "aborted"),
    ]);
    await writeSessionLog(fixture.dshHome, "child-max-tokens", [
      childHeader("child-max-tokens", rootId, { createdAt: BASE_MS + 5000 }),
      descriptorEvent(0, BASE_MS + 5000),
      turnStart(1, BASE_MS + 5100, 1),
      turnEnd(2, BASE_MS + 5500, 1, "max-tokens"),
    ]);
    await writeSessionLog(fixture.dshHome, "child-blocked", [
      childHeader("child-blocked", rootId, { createdAt: BASE_MS + 6000 }),
      descriptorEvent(0, BASE_MS + 6000),
      turnStart(1, BASE_MS + 6100, 1),
      turnEnd(2, BASE_MS + 6500, 1, "blocked"),
    ]);
    await writeSessionLog(fixture.dshHome, "child-orphan", [
      childHeader("child-orphan", rootId, { createdAt: BASE_MS + 7000 }),
      descriptorEvent(0, BASE_MS + 7000),
      turnStart(1, BASE_MS - 1000, 1),
    ]);
    await writeSessionLog(fixture.dshHome, "child-nest", [
      childHeader("child-nest", rootId, { createdAt: BASE_MS + 8000 }),
      descriptorEvent(0, BASE_MS + 8000),
      turnStart(1, BASE_MS + 8010, 1),
      turnEnd(2, BASE_MS + 8050, 1, "completed"),
      catalogEvent(3, BASE_MS + 8060, {
        childId: "grand-1",
        name: "g1",
        label: "孙代",
        childCreatedAt: BASE_MS + 8100,
      }),
    ]);
    await writeSessionLog(fixture.dshHome, "grand-1", [
      childHeader("grand-1", "child-nest", { createdAt: BASE_MS + 8100 }),
      descriptorEvent(0, BASE_MS + 8100, { label: "孙代" }),
      turnStart(1, BASE_MS + 8110, 1),
      turnEnd(2, BASE_MS + 8150, 1, "completed"),
      catalogEvent(3, BASE_MS + 8160, {
        childId: "great-1",
        name: "gg1",
        label: "曾孙",
        childCreatedAt: BASE_MS + 8200,
      }),
    ]);
    await writeSessionLog(fixture.dshHome, "great-1", [
      childHeader("great-1", "grand-1", { createdAt: BASE_MS + 8200 }),
      descriptorEvent(0, BASE_MS + 8200, { label: "曾孙" }),
      turnStart(1, BASE_MS + 8210, 1),
      turnEnd(2, BASE_MS + 8250, 1, "completed"),
    ]);
    await writeSessionLog(fixture.dshHome, "child-multi", [
      childHeader("child-multi", rootId, { createdAt: BASE_MS + 9000 }),
      descriptorEvent(0, BASE_MS + 9000),
      turnStart(1, BASE_MS + 9100, 1),
      turnEnd(2, BASE_MS + 9200, 1, "completed"),
      turnStart(3, BASE_MS + 9300, 2),
    ]);

    const listed = await getJson(fixture, `/sessions/${rootId}/subagents`);
    expect(listed.status).toBe(200);
    expect(listed.body.truncated).toBe(false);
    expect("nextCursor" in listed.body).toBe(false);
    const items = itemsOf(listed.body);
    expect(items.map((item) => item.name)).toEqual([
      "t1",
      "t2",
      "t3",
      "t4",
      "t5",
      "t6",
      "t7",
      "tn",
      "g1",
      "gg1",
      "tm",
    ]);
    const t1 = findByName(items, "t1");
    expect(t1).toMatchObject({
      name: "t1",
      label: "执行 T1",
      mode: "continuable",
      provider: "spawn",
      agentProvider: "provider-x",
      agentModel: "model-y",
      reasoningEffort: "high",
      state: "active",
      endReason: null,
      availability: "available",
      depth: 1,
      path: ["t1"],
      parentRef: null,
      createdAt: new Date(BASE_MS + 1000).toISOString(),
      startedAt: new Date(BASE_MS + 1500).toISOString(),
      finishedAt: null,
      lastEventAt: new Date(BASE_MS + 2200).toISOString(),
      turnCount: 1,
    });
    expect(t1.subagentRef).toBe(expectedRef(rootId, "child-active"));
    expect(String(t1.subagentRef)).toMatch(/^sa_[A-Za-z0-9_-]{22}$/);
    expect(subagentRef("root-other", "child-active")).not.toBe(t1.subagentRef);
    expect(String(t1.subagentRef)).not.toContain("child-active");
    expect(findByName(items, "t2")).toMatchObject({
      state: "completed",
      endReason: "completed",
      finishedAt: new Date(BASE_MS + 3000).toISOString(),
    });
    expect(findByName(items, "t3")).toMatchObject({ state: "failed", endReason: "error" });
    expect(findByName(items, "t4")).toMatchObject({ state: "cancelled", endReason: "aborted" });
    expect(findByName(items, "t5")).toMatchObject({ state: "failed", endReason: "max-tokens" });
    expect(findByName(items, "t6")).toMatchObject({ state: "failed", endReason: "blocked" });
    expect(findByName(items, "t7")).toMatchObject({ state: "interrupted", endReason: null, finishedAt: null });
    const tn = findByName(items, "tn");
    const g1 = findByName(items, "g1");
    const gg1 = findByName(items, "gg1");
    expect(tn).toMatchObject({ depth: 1, path: ["tn"], parentRef: null });
    expect(g1).toMatchObject({
      depth: 2,
      path: ["tn", "g1"],
      parentRef: expectedRef(rootId, "child-nest"),
    });
    expect(gg1).toMatchObject({
      depth: 3,
      path: ["tn", "g1", "gg1"],
      parentRef: expectedRef(rootId, "grand-1"),
      state: "completed",
    });
    expect(findByName(items, "tm")).toMatchObject({
      state: "failed",
      endReason: "error",
      finishedAt: new Date(BASE_MS + 9400).toISOString(),
      turnCount: 2,
    });
    for (const item of items) {
      expect(item.path instanceof Array).toBe(true);
      expect((item.path as string[]).length).toBe(item.depth as number);
      expect("sessionId" in item).toBe(false);
      expect("attemptId" in item).toBe(false);
      expect("childId" in item).toBe(false);
    }
    expect(listed.text).not.toContain("child-active");
    expect(listed.text).not.toContain("grand-1");
    expect(listed.text).not.toContain("/secret/");
    expect(listed.text).not.toContain(fixture.dshHome);
    expect(listed.text).not.toContain(rootId);
    expect(listed.text).not.toContain("ROOT_SYSTEM_SECRET");

    const windowQuery = new URLSearchParams({
      createdAfter: new Date(BASE_MS + 3000).toISOString(),
      createdBefore: new Date(BASE_MS + 5000).toISOString(),
    }).toString();
    const windowed = await getJson(fixture, `/sessions/${rootId}/subagents?${windowQuery}`);
    expect(windowed.status).toBe(200);
    expect(itemsOf(windowed.body).map((item) => item.name)).toEqual(["t3", "t4"]);

    const nestedWindow = new URLSearchParams({
      createdAfter: new Date(BASE_MS + 8050).toISOString(),
      createdBefore: new Date(BASE_MS + 8150).toISOString(),
    }).toString();
    const nestedListed = await getJson(fixture, `/sessions/${rootId}/subagents?${nestedWindow}`);
    expect(nestedListed.status).toBe(200);
    const nestedItems = itemsOf(nestedListed.body);
    expect(nestedItems.map((item) => item.name)).toEqual(["g1"]);
    expect(nestedItems[0]).toMatchObject({
      path: ["tn", "g1"],
      parentRef: expectedRef(rootId, "child-nest"),
    });

    const fallback = await createFixture();
    await addAttempt(fallback, { sessionId: "root-fallback", status: "running", startedAt: BASE_MS });
    await writeSessionLog(fallback.dshHome, "root-fallback", [
      sessionHeader("root-fallback"),
      ev("subagent/catalog", 1, BASE_MS + 100, { version: 3, childId: "fb-header", mode: "continuable", label: "hdr", name: "fh" }),
      ev("subagent/catalog", 2, BASE_MS + 200, { version: 3, childId: "fb-event", mode: "continuable", label: "evt", name: "fe" }),
      ev("subagent/catalog", 3, BASE_MS + 300, { version: 3, childId: "fb-catalog", mode: "continuable", label: "cat", name: "fc" }),
      { type: "subagent/catalog", seq: 4, data: { version: 3, childId: "fb-none", mode: "continuable", label: "none", name: "fn" } },
    ]);
    await writeSessionLog(fallback.dshHome, "fb-header", [
      childHeader("fb-header", "root-fallback", { createdAt: BASE_MS + 2000 }),
      descriptorEvent(0, BASE_MS + 1500),
      turnStart(1, BASE_MS + 1600, 1),
      turnEnd(2, BASE_MS + 1700, 1, "completed"),
    ]);
    await writeSessionLog(fallback.dshHome, "fb-event", [
      childHeader("fb-event", "root-fallback", { createdAt: undefined }),
      descriptorEvent(0, BASE_MS + 3000),
      turnStart(1, BASE_MS + 3100, 1),
      turnEnd(2, BASE_MS + 3200, 1, "completed"),
    ]);
    await writeSessionLog(fallback.dshHome, "fb-catalog", [
      childHeader("fb-catalog", "root-fallback", { createdAt: undefined }),
      { type: "subagent/descriptor", seq: 0, data: { version: 3, mode: "continuable", provider: "spawn", label: "cat", agentProvider: "p", agentModel: "m" } },
    ]);
    await writeSessionLog(fallback.dshHome, "fb-none", [
      childHeader("fb-none", "root-fallback", { createdAt: undefined }),
      { type: "subagent/descriptor", seq: 0, data: { version: 3, mode: "continuable", provider: "spawn", label: "none" } },
    ]);
    const fbListed = await getJson(fallback, "/sessions/root-fallback/subagents");
    expect(fbListed.status).toBe(200);
    const fbItems = itemsOf(fbListed.body);
    expect(findByName(fbItems, "fh").createdAt).toBe(new Date(BASE_MS + 2000).toISOString());
    expect(findByName(fbItems, "fe").createdAt).toBe(new Date(BASE_MS + 3000).toISOString());
    expect(findByName(fbItems, "fc").createdAt).toBe(new Date(BASE_MS + 300).toISOString());
    expect(findByName(fbItems, "fn").createdAt).toBeNull();
    expect(findByName(fbItems, "fn").state).toBe("unknown");
    const fbWindowQuery = new URLSearchParams({ createdAfter: new Date(BASE_MS).toISOString() }).toString();
    const fbWindowed = await getJson(fallback, `/sessions/root-fallback/subagents?${fbWindowQuery}`);
    expect(itemsOf(fbWindowed.body).map((item) => item.name)).toEqual(["fh", "fe", "fc"]);
  });

  test("TC-SUB-002 详情事件：投影白名单/顺序seq/工具配对/截断/output/usage/error/分页", async () => {
    const fixture = await createFixture();
    const rootId = "root-detail";
    await addAttempt(fixture, { sessionId: rootId, status: "running", startedAt: BASE_MS - 10_000 });
    const rootLines: unknown[] = [
      sessionHeader(rootId),
      catalogEvent(1, BASE_MS + 10, { childId: "child-detail", name: "d1", label: "详情子代理", childCreatedAt: BASE_MS + 1000 }),
      catalogEvent(2, BASE_MS + 20, { childId: "child-big", name: "d2", label: "大字段", childCreatedAt: BASE_MS + 2000 }),
      catalogEvent(3, BASE_MS + 30, { childId: "child-no-output", name: "d3", label: "无输出", childCreatedAt: BASE_MS + 3000 }),
      catalogEvent(4, BASE_MS + 40, { childId: "child-notice-error", name: "d4", label: "通知失败", childCreatedAt: BASE_MS + 4000 }),
      inboxSettledEvent(5, BASE_MS + 5000, [{ childId: "child-notice-error", stopReason: "error" }]),
    ];
    await writeSessionLog(fixture.dshHome, rootId, rootLines);

    const detailLines: unknown[] = [childHeader("child-detail", rootId, { createdAt: BASE_MS - 1000 })];
    let seq = 0;
    const time = (offset: number) => BASE_MS + offset;
    detailLines.push(descriptorEvent(seq++, time(0), {
      label: "详情子代理",
      provider: "spawn",
      agentProvider: "provider-d",
      agentModel: "model-d",
    }));
    detailLines.push(ev("system/message", seq++, time(10), { text: "SYSTEM_PROMPT_SECRET" }));
    detailLines.push(ev("request/header", seq++, time(20), { secret: "HEADER_SECRET" }));
    detailLines.push(ev("agent/inbox/spliced", seq++, time(30), {
      inserted: [{ source: { kind: "subagent-settled", senderSessionId: "someone-else", stopReason: "completed" }, content: [{ type: "text", text: "INBOX_SECRET" }] }],
    }));
    detailLines.push(ev("step/start", seq++, time(40), { turn: 1, step: 1 }));
    detailLines.push(ev("turn/start", seq++, time(50), { turn: 1, extra: "SECRET_DATA" }));
    detailLines.push(userMessageEvent(seq++, time(60), "hello user"));
    detailLines.push(userMessageEvent(seq++, time(70), [{ type: "image", url: "secret-img" }]));
    detailLines.push(assistantMessageEvent(seq++, time(80), {
      turn: 1,
      step: 1,
      reasoning: "thinking...",
      text: "answer one",
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, cacheReadTokens: 2 },
      toolCall: { id: "inline-call", name: "ignored-inline", arguments: "{}" },
    }));
    detailLines.push(toolCallEvent(seq++, time(90), {
      turn: 1,
      step: 1,
      callId: "c1",
      name: "bash",
      arguments: JSON.stringify({
        command: "ls",
        sessionId: "SECRET_SESSION",
        nested: { childId: "SECRET_CHILD", keep: "ok" },
        arr: [{ attemptId: "SECRET_ATTEMPT", rootSessionId: "SECRET_ROOT" }],
      }),
    }));
    detailLines.push(toolResultEvent(seq++, time(100), { callId: "c1", content: [{ type: "text", text: "result text" }] }));
    detailLines.push(toolCallEvent(seq++, time(110), { callId: "c2", name: "write", arguments: "not-json {" }));
    detailLines.push(toolResultEvent(seq++, time(120), {
      callId: "c2",
      isError: true,
      content: [{ type: "text", text: "err-ish" }],
      error: { name: "ToolError", code: "E_TOOL", reason: "tool failed because auth" },
    }));
    detailLines.push(toolCallEvent(seq++, time(125), { callId: "c4", name: "bash", arguments: "{}" }));
    detailLines.push(toolResultEvent(seq++, time(128), { callId: "c4", content: [{ type: "text", text: "second bash" }] }));
    detailLines.push(toolCallEvent(seq++, time(130), { callId: "c3", name: "big", arguments: "a".repeat(5000) }));
    detailLines.push(toolResultEvent(seq++, time(135), { callId: "c3", content: [{ type: "image", url: "no-text" }] }));
    detailLines.push(assistantMessageEvent(seq++, time(150), { usage: { inputTokens: 20, outputTokens: 6, totalTokens: 26, cacheReadTokens: 4 } }));
    detailLines.push(assistantMessageEvent(seq++, time(160), { text: "   " }));
    detailLines.push(ev("assistant/attempt", seq++, time(170), {
      turn: 1,
      step: 1,
      stream: [{ type: "finish", reason: { kind: "error", error: { code: "AUTH2", message: "attempt failed msg" } } }],
    }));
    detailLines.push(ev("assistant/attempt", seq++, time(180), {
      turn: 1,
      step: 1,
      stream: [{ type: "finish", reason: { kind: "completed" } }],
    }));
    detailLines.push(turnEnd(seq++, time(190), 1, "completed"));
    await writeSessionLog(fixture.dshHome, "child-detail", detailLines);

    await writeSessionLog(fixture.dshHome, "child-big", [
      childHeader("child-big", rootId, { createdAt: BASE_MS + 2000 }),
      descriptorEvent(0, BASE_MS + 2000, { label: "大字段" }),
      turnStart(1, BASE_MS + 2100, 1),
      userMessageEvent(2, BASE_MS + 2200, "你".repeat(6000)),
      assistantMessageEvent(3, BASE_MS + 2300, { text: "a".repeat(17000) }),
      assistantMessageEvent(4, BASE_MS + 2400, { reasoning: "思".repeat(6000) }),
      toolCallEvent(5, BASE_MS + 2500, { callId: "big-call", name: "tool-big", arguments: JSON.stringify({ payload: "b".repeat(5000) }) }),
      toolResultEvent(6, BASE_MS + 2600, { callId: "big-call", content: [{ type: "text", text: "c".repeat(17000) }] }),
      ev("assistant/attempt", 7, BASE_MS + 2700, {
        stream: [{ type: "error", error: { code: "ATT", message: "e".repeat(5000) } }],
      }),
      turnEnd(8, BASE_MS + 2800, 1, "error", { code: "BIG", message: "m".repeat(5000) }),
    ]);
    await writeSessionLog(fixture.dshHome, "child-no-output", [
      childHeader("child-no-output", rootId, { createdAt: BASE_MS + 3000 }),
      descriptorEvent(0, BASE_MS + 3000, { label: "无输出" }),
      turnStart(1, BASE_MS + 3100, 1),
      turnEnd(2, BASE_MS + 3200, 1, "completed"),
    ]);
    await writeSessionLog(fixture.dshHome, "child-notice-error", [
      childHeader("child-notice-error", rootId, { createdAt: BASE_MS + 4000 }),
      descriptorEvent(0, BASE_MS + 4000, { label: "通知失败" }),
      turnStart(1, BASE_MS + 4100, 1),
    ]);

    const detailRef = expectedRef(rootId, "child-detail");
    const detail = await getJson(fixture, `/sessions/${rootId}/subagents/${detailRef}`);
    expect(detail.status).toBe(200);
    const detailBody = detail.body;
    const events = eventsOf(detailBody);
    expect(events.map((item) => item.event)).toEqual([
      "turn_start",
      "user_message",
      "user_message",
      "agent_thought_chunk",
      "agent_message_chunk",
      "usage_update",
      "tool_call",
      "tool_call_update",
      "tool_call",
      "tool_call_update",
      "tool_call",
      "tool_call_update",
      "tool_call",
      "tool_call_update",
      "usage_update",
      "agent_message_chunk",
      "assistant_attempt",
      "turn_end",
    ]);
    expect(events.map((item) => item.kind)).toEqual([
      "phase",
      "message",
      "message",
      "thought",
      "message",
      "usage",
      "tool_call",
      "tool_result",
      "tool_call",
      "tool_result",
      "tool_call",
      "tool_result",
      "tool_call",
      "tool_result",
      "usage",
      "message",
      "error",
      "phase",
    ]);
    expect(events.map((item) => item.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18]);
    expect(events[0]).toMatchObject({
      ts: new Date(time(50)).toISOString(),
      message: "turn 1 started",
      data: { turn: 1 },
    });
    expect(Object.keys(events[0]?.data as Record<string, unknown>)).toEqual(["turn"]);
    expect(events[1]).toMatchObject({
      message: "hello user",
      truncated: false,
      originalBytes: 10,
    });
    expect("data" in (events[1] ?? {})).toBe(false);
    expect(events[2]).toMatchObject({ message: "[非文本消息]", truncated: false, originalBytes: 0 });
    expect(events[3]).toMatchObject({ message: "thinking...", truncated: false, originalBytes: 11 });
    expect(events[4]).toMatchObject({ message: "answer one", truncated: false, originalBytes: 10 });
    expect(events[5]).toMatchObject({
      message: "usage: total 15",
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, cacheReadTokens: 2 },
    });
    const c1Call = events[6];
    expect(c1Call).toMatchObject({
      message: "tool call: bash",
      toolCallId: "c1",
      tool: {
        name: "bash",
        status: "in_progress",
        input: { command: "ls", nested: { keep: "ok" }, arr: [{}] },
      },
      truncated: false,
      data: { turn: 1, step: 1 },
    });
    expect(c1Call?.originalBytes).toBeGreaterThan(0);
    expect(events[7]).toMatchObject({
      message: "tool bash: completed",
      toolCallId: "c1",
      tool: { name: "bash", status: "completed", output: "result text" },
      truncated: false,
      originalBytes: 11,
    });
    expect(events[8]).toMatchObject({
      message: "tool call: write",
      toolCallId: "c2",
      tool: { name: "write", status: "in_progress", input: "not-json {" },
      truncated: false,
    });
    expect(events[9]).toMatchObject({
      message: "tool write: failed",
      toolCallId: "c2",
      tool: { name: "write", status: "failed", output: "err-ish" },
      error: { code: "E_TOOL", message: "tool failed because auth", truncated: false, originalBytes: 24 },
    });
    expect(events[10]).toMatchObject({ toolCallId: "c4", tool: { name: "bash", status: "in_progress" } });
    expect(events[11]).toMatchObject({ toolCallId: "c4", message: "tool bash: completed", tool: { name: "bash", status: "completed", output: "second bash" } });
    const bigCall = events[12];
    expect(bigCall).toMatchObject({ message: "tool call: big", toolCallId: "c3", truncated: true, originalBytes: 5000 });
    expect(typeof (bigCall?.tool as Record<string, unknown>).input).toBe("string");
    expect(Buffer.byteLength(String((bigCall?.tool as Record<string, unknown>).input), "utf8")).toBe(4096);
    const bigResult = events[13];
    expect(bigResult).toMatchObject({ message: "tool big: completed", toolCallId: "c3" });
    expect("output" in ((bigResult?.tool ?? {}) as Record<string, unknown>)).toBe(false);
    expect("truncated" in (bigResult ?? {})).toBe(false);
    expect(events[14]).toMatchObject({
      message: "usage: total 26",
      usage: { inputTokens: 20, outputTokens: 6, totalTokens: 26, cacheReadTokens: 4 },
    });
    expect(events[15]).toMatchObject({ message: "   ", truncated: false, originalBytes: 3 });
    const attemptRow = events[16];
    expect(attemptRow).toMatchObject({
      message: "assistant attempt failed",
      data: { turn: 1, step: 1 },
      error: { code: "AUTH2", message: "attempt failed msg", truncated: false, originalBytes: 18 },
    });
    expect(events[17]).toMatchObject({
      message: "turn 1 ended: completed",
      stopReason: "completed",
      data: { turn: 1 },
    });
    expect(detailBody.subagent).toMatchObject({ name: "d1", state: "completed", endReason: "completed" });
    expect(detailBody.output).toEqual({ text: "answer one", truncated: false, originalBytes: 10 });
    expect(detailBody.error).toBeNull();
    expect(detailBody.usage).toEqual({ inputTokens: 30, outputTokens: 11, totalTokens: 41, cacheReadTokens: 6 });
    expect(detailBody.eventCount).toBe(18);
    expect(detailBody.eventsTruncated).toBe(false);
    expect(detail.text).not.toContain("SYSTEM_PROMPT_SECRET");
    expect(detail.text).not.toContain("HEADER_SECRET");
    expect(detail.text).not.toContain("INBOX_SECRET");
    expect(detail.text).not.toContain("SECRET_SESSION");
    expect(detail.text).not.toContain("SECRET_CHILD");
    expect(detail.text).not.toContain("SECRET_ATTEMPT");
    expect(detail.text).not.toContain("SECRET_ROOT");
    expect(detail.text).not.toContain("SECRET_DATA");
    expect(detail.text).not.toContain("replay-state-secret");
    expect(detail.text).not.toContain("stream-secret");
    expect(detail.text).not.toContain("sender-secret");
    expect(detail.text).not.toContain("child-detail");
    expect(detail.text).not.toContain("/secret/");
    expect(detail.text).not.toContain(fixture.dshHome);
    for (const forbidden of ["\"sessionId\"", "\"attemptId\"", "\"childId\"", "\"rootSessionId\"", "\"replayState\"", "\"source\""]) {
      expect(detail.text).not.toContain(forbidden);
    }

    const page1 = await getJson(fixture, `/sessions/${rootId}/subagents/${detailRef}?limit=4`);
    expect(page1.status).toBe(200);
    expect(eventsOf(page1.body).map((item) => item.seq)).toEqual([1, 2, 3, 4]);
    expect(page1.body.events).toMatchObject({ nextCursor: "4" });
    const page2 = await getJson(fixture, `/sessions/${rootId}/subagents/${detailRef}?limit=4&cursor=4`);
    expect(eventsOf(page2.body).map((item) => item.seq)).toEqual([5, 6, 7, 8]);
    expect(page2.body.events).toMatchObject({ nextCursor: "8" });
    const page3 = await getJson(fixture, `/sessions/${rootId}/subagents/${detailRef}?limit=4&cursor=8`);
    expect(eventsOf(page3.body).map((item) => item.seq)).toEqual([9, 10, 11, 12]);
    const page4 = await getJson(fixture, `/sessions/${rootId}/subagents/${detailRef}?limit=4&cursor=12`);
    expect(eventsOf(page4.body).map((item) => item.seq)).toEqual([13, 14, 15, 16]);
    const page5 = await getJson(fixture, `/sessions/${rootId}/subagents/${detailRef}?limit=4&cursor=16`);
    expect(eventsOf(page5.body).map((item) => item.seq)).toEqual([17, 18]);
    expect("nextCursor" in ((page5.body.events ?? {}) as Record<string, unknown>)).toBe(false);
    const endPage = await getJson(fixture, `/sessions/${rootId}/subagents/${detailRef}?cursor=18`);
    expect(eventsOf(endPage.body)).toEqual([]);
    expect("nextCursor" in ((endPage.body.events ?? {}) as Record<string, unknown>)).toBe(false);
    const zeroPage = await getJson(fixture, `/sessions/${rootId}/subagents/${detailRef}?cursor=0&limit=2`);
    expect(eventsOf(zeroPage.body).map((item) => item.seq)).toEqual([1, 2]);
    const badCursor = await getJson(fixture, `/sessions/${rootId}/subagents/${detailRef}?cursor=abc`);
    expect(badCursor.status).toBe(400);
    expect(badCursor.body.error).toMatchObject({ code: "validation_error", details: { field: "cursor" } });
    const badCursorNeg = await getJson(fixture, `/sessions/${rootId}/subagents/${detailRef}?cursor=-1`);
    expect(badCursorNeg.status).toBe(400);
    const badLimit = await getJson(fixture, `/sessions/${rootId}/subagents/${detailRef}?limit=201`);
    expect(badLimit.status).toBe(400);
    expect(badLimit.body.error).toMatchObject({ details: { field: "limit" } });
    const zeroLimit = await getJson(fixture, `/sessions/${rootId}/subagents/${detailRef}?limit=0`);
    expect(zeroLimit.status).toBe(400);

    const bigRef = expectedRef(rootId, "child-big");
    const big = await getJson(fixture, `/sessions/${rootId}/subagents/${bigRef}`);
    expect(big.status).toBe(200);
    const bigEvents = eventsOf(big.body);
    const bigUser = bigEvents.find((item) => item.event === "user_message");
    expect(bigUser).toMatchObject({ truncated: true, originalBytes: 18000 });
    expect(Buffer.byteLength(String(bigUser?.message), "utf8")).toBeLessThanOrEqual(16384);
    expect(String(bigUser?.message).length).toBe(5461);
    expect(String(bigUser?.message)).not.toContain("\uFFFD");
    const bigMessage = bigEvents.find((item) => item.event === "agent_message_chunk" && item.kind === "message");
    expect(bigMessage).toMatchObject({ truncated: true, originalBytes: 17000 });
    expect(Buffer.byteLength(String(bigMessage?.message), "utf8")).toBe(16384);
    const bigThought = bigEvents.find((item) => item.kind === "thought");
    expect(bigThought).toMatchObject({ truncated: true, originalBytes: 18000 });
    expect(Buffer.byteLength(String(bigThought?.message), "utf8")).toBe(16383);
    const bigToolCall = bigEvents.find((item) => item.event === "tool_call");
    const expectedBigArgBytes = Buffer.byteLength(JSON.stringify({ payload: "b".repeat(5000) }), "utf8");
    expect(bigToolCall).toMatchObject({ truncated: true, originalBytes: expectedBigArgBytes });
    expect(Buffer.byteLength(String((bigToolCall?.tool as Record<string, unknown>).input), "utf8")).toBe(4096);
    const bigToolResult = bigEvents.find((item) => item.event === "tool_call_update");
    expect(bigToolResult).toMatchObject({ truncated: true, originalBytes: 17000 });
    expect(Buffer.byteLength(String((bigToolResult?.tool as Record<string, unknown>).output), "utf8")).toBe(16384);
    const bigAttempt = bigEvents.find((item) => item.event === "assistant_attempt");
    expect(bigAttempt).toMatchObject({ error: { code: "ATT", truncated: true, originalBytes: 5000 } });
    expect(Buffer.byteLength(String((bigAttempt?.error as Record<string, unknown>).message), "utf8")).toBe(4096);
    expect(big.body.output).toMatchObject({ truncated: true, originalBytes: 17000 });
    expect(Buffer.byteLength(String((big.body.output as Record<string, unknown>).text), "utf8")).toBe(16384);
    expect(big.body.subagent).toMatchObject({ state: "failed", endReason: "error" });
    expect(big.body.error).toMatchObject({
      kind: "error",
      code: "BIG",
      truncated: true,
      originalBytes: 5000,
    });
    expect(Buffer.byteLength(String((big.body.error as Record<string, unknown>).message), "utf8")).toBe(4096);
    const bigTurnEnd = bigEvents.find((item) => item.event === "turn_end");
    expect(bigTurnEnd).toMatchObject({
      stopReason: "error",
      error: { code: "BIG", truncated: true, originalBytes: 5000 },
    });

    const noOutput = await getJson(fixture, `/sessions/${rootId}/subagents/${expectedRef(rootId, "child-no-output")}`);
    expect(noOutput.status).toBe(200);
    expect(noOutput.body.output).toBeNull();
    expect(noOutput.body.usage).toBeNull();
    expect(noOutput.body.error).toBeNull();
    expect(noOutput.body.subagent).toMatchObject({ state: "completed" });

    const noticeError = await getJson(fixture, `/sessions/${rootId}/subagents/${expectedRef(rootId, "child-notice-error")}`);
    expect(noticeError.status).toBe(200);
    expect(noticeError.body.subagent).toMatchObject({
      state: "failed",
      endReason: "error",
      finishedAt: new Date(BASE_MS + 5000).toISOString(),
    });
    expect(noticeError.body.error).toEqual({ kind: "error", code: null, message: null, truncated: false, originalBytes: null });

    const listPage1 = await getJson(fixture, `/sessions/${rootId}/subagents?limit=2`);
    expect(listPage1.status).toBe(200);
    expect(listPage1.body.truncated).toBe(false);
    expect(itemsOf(listPage1.body).map((item) => item.name)).toEqual(["d1", "d2"]);
    const nextCursor = listPage1.body.nextCursor;
    expect(typeof nextCursor).toBe("string");
    const listPage2 = await getJson(fixture, `/sessions/${rootId}/subagents?limit=2&cursor=${encodeURIComponent(String(nextCursor))}`);
    expect(itemsOf(listPage2.body).map((item) => item.name)).toEqual(["d3", "d4"]);
    expect("nextCursor" in listPage2.body).toBe(false);
    const listEnd = await getJson(fixture, `/sessions/${rootId}/subagents?cursor=${encodeListCursor(4)}`);
    expect(itemsOf(listEnd.body)).toEqual([]);
    expect("nextCursor" in listEnd.body).toBe(false);
    const listBadCursor = await getJson(fixture, `/sessions/${rootId}/subagents?cursor=not-a-cursor`);
    expect(listBadCursor.status).toBe(400);
    expect(listBadCursor.body.error).toMatchObject({ code: "validation_error", details: { field: "cursor" } });
  });

  test("TC-SUB-003 能力与降级：能力声明、dshHome 缺失、无 catalog、缺 descriptor/external/one-shot/unknown、非活跃根", async () => {
    const capabilityOn = pollExtraCapabilities(makeObserverConfig({ workspaceFilesEnabled: true }), true);
    expect(capabilityOn).toEqual(["workspace-files", "file-preview-images", SUBAGENT_OBSERVABILITY_CAPABILITY]);
    const capabilityOff = pollExtraCapabilities(makeObserverConfig({ workspaceFilesEnabled: false }), true);
    expect(capabilityOff).toEqual(["file-preview-images", SUBAGENT_OBSERVABILITY_CAPABILITY]);
    expect(pollExtraCapabilities(makeObserverConfig({ workspaceFilesEnabled: true }), false)).toEqual([]);
    expect(SUBAGENT_OBSERVABILITY_CAPABILITY).toBe("subagent-observability");

    const noDsh = await createFixture({ dshHome: false });
    await addAttempt(noDsh, { sessionId: "root-nodsh" });
    const noDshList = await getJson(noDsh, "/sessions/root-nodsh/subagents");
    expect(noDshList.status).toBe(503);
    expect(noDshList.body.error).toMatchObject({ code: "service_unavailable" });
    expect(noDshList.text).not.toContain(noDsh.root);
    const noDshDetail = await getJson(noDsh, `/sessions/root-nodsh/subagents/${"sa_" + "A".repeat(22)}`);
    expect(noDshDetail.status).toBe(503);
    expect(noDshDetail.body.error).toMatchObject({ code: "service_unavailable" });

    const empty = await createFixture();
    await addAttempt(empty, { sessionId: "root-empty" });
    await writeSessionLog(empty.dshHome, "root-empty", [
      sessionHeader("root-empty"),
      ev("system/message", 0, BASE_MS, { text: "only system" }),
      ev("turn/start", 1, BASE_MS + 10, { turn: 1 }),
    ]);
    const emptyList = await getJson(empty, "/sessions/root-empty/subagents");
    expect(emptyList.status).toBe(200);
    expect(emptyList.body).toEqual({ items: [], truncated: false });
    const emptyDetail = await getJson(empty, `/sessions/root-empty/subagents/${"sa_" + "A".repeat(22)}`);
    expect(emptyDetail.status).toBe(404);
    expect(emptyDetail.body.error).toMatchObject({ code: "subagent_not_found" });
    const health = await getJson(empty, "/health");
    expect(health.status).toBe(200);
    expect(health.body.observabilityVersion).toBe("2026-11-18.1");
    expect(health.text).not.toContain("dshHome");

    const degrade = await createFixture();
    const rootId = "root-degrade";
    await addAttempt(degrade, { sessionId: rootId, status: "running", startedAt: BASE_MS - 10_000 });
    await writeSessionLog(degrade.dshHome, rootId, [
      sessionHeader(rootId),
      catalogEvent(1, BASE_MS + 10, { childId: "no-desc", name: "nd", label: "目录标签", childCreatedAt: BASE_MS + 1000 }),
      catalogEvent(2, BASE_MS + 20, { childId: "no-desc-no-source", name: "ns", label: "无源", mode: "one-shot", childCreatedAt: BASE_MS + 2000 }),
      catalogEvent(3, BASE_MS + 30, { childId: "desc-label", childCreatedAt: BASE_MS + 3000 }),
      catalogEvent(4, BASE_MS + 40, { childId: "unknown-mode", name: "um", label: "未知模式", mode: "mystery", childCreatedAt: BASE_MS + 4000 }),
      catalogEvent(5, BASE_MS + 50, { childId: "external-1", name: "ex1", label: "外部有通知", mode: "external", childCreatedAt: BASE_MS + 5000 }),
      catalogEvent(6, BASE_MS + 60, { childId: "external-2", name: "ex2", label: "外部无通知", mode: "external", childCreatedAt: BASE_MS + 6000 }),
      inboxSettledEvent(7, BASE_MS + 7000, [{ childId: "external-1", stopReason: "completed" }]),
    ]);
    await writeSessionLog(degrade.dshHome, "no-desc", [
      childHeader("no-desc", rootId, { createdAt: BASE_MS + 1000 }),
      turnStart(0, BASE_MS + 1100, 1),
      assistantMessageEvent(1, BASE_MS + 1200, { text: "from source", provider: "provider-src", model: "model-src" }),
      turnEnd(2, BASE_MS + 1300, 1, "completed"),
    ]);
    await writeSessionLog(degrade.dshHome, "no-desc-no-source", [
      childHeader("no-desc-no-source", rootId, { createdAt: BASE_MS + 2000 }),
      turnStart(0, BASE_MS + 2100, 1),
      turnEnd(1, BASE_MS + 2200, 1, "completed"),
    ]);
    await writeSessionLog(degrade.dshHome, "desc-label", [
      childHeader("desc-label", rootId, { createdAt: BASE_MS + 3000 }),
      descriptorEvent(0, BASE_MS + 3100, { label: "descriptor 标签", provider: "fork", agentProvider: "p-d", agentModel: "m-d" }),
      turnStart(1, BASE_MS + 3200, 1),
      turnEnd(2, BASE_MS + 3300, 1, "completed"),
    ]);
    await writeSessionLog(degrade.dshHome, "unknown-mode", [
      childHeader("unknown-mode", rootId, { createdAt: BASE_MS + 4000 }),
      descriptorEvent(0, BASE_MS + 4100, { label: "未知模式" }),
      turnStart(1, BASE_MS + 4200, 1),
      turnEnd(2, BASE_MS + 4300, 1, "completed"),
    ]);
    const degraded = await getJson(degrade, `/sessions/${rootId}/subagents`);
    expect(degraded.status).toBe(200);
    const items = itemsOf(degraded.body);
    expect(items.map((item) => item.name)).toEqual(["nd", "ns", "descriptor 标签", "um", "ex1", "ex2"]);
    expect(findByName(items, "nd")).toMatchObject({
      label: "目录标签",
      mode: "continuable",
      provider: null,
      agentProvider: "provider-src",
      agentModel: "model-src",
      reasoningEffort: null,
      availability: "available",
      state: "completed",
    });
    expect(findByName(items, "ns")).toMatchObject({
      label: "无源",
      mode: "one-shot",
      provider: null,
      agentProvider: null,
      agentModel: null,
      availability: "available",
      state: "completed",
    });
    const descLabel = findByName(items, "descriptor 标签");
    expect(descLabel).toMatchObject({
      name: "descriptor 标签",
      label: "descriptor 标签",
      path: ["descriptor 标签"],
      provider: "fork",
      agentProvider: "p-d",
      agentModel: "m-d",
    });
    expect(findByName(items, "um")).toMatchObject({ mode: "unknown", availability: "available", state: "completed" });
    expect(findByName(items, "ex1")).toMatchObject({
      mode: "external",
      availability: "external",
      provider: "external",
      state: "completed",
      endReason: "completed",
      finishedAt: new Date(BASE_MS + 7000).toISOString(),
      startedAt: null,
      lastEventAt: new Date(BASE_MS + 7000).toISOString(),
      turnCount: 0,
    });
    expect(findByName(items, "ex2")).toMatchObject({
      mode: "external",
      availability: "external",
      provider: "external",
      state: "unknown",
      endReason: null,
      finishedAt: null,
      lastEventAt: null,
    });
    const externalDetail = await getJson(degrade, `/sessions/${rootId}/subagents/${expectedRef(rootId, "external-1")}`);
    expect(externalDetail.status).toBe(410);
    expect(externalDetail.body.error).toMatchObject({
      code: "subagent_gone",
      details: { reason: "external_mode" },
    });

    const noActive = await createFixture({ sessionActive: false });
    await addAttempt(noActive, { sessionId: "root-no-active", status: "running", startedAt: BASE_MS });
    await writeSessionLog(noActive.dshHome, "root-no-active", [
      sessionHeader("root-no-active"),
      catalogEvent(0, BASE_MS + 10, { childId: "open-child", name: "op", childCreatedAt: BASE_MS + 1000 }),
    ]);
    await writeSessionLog(noActive.dshHome, "open-child", [
      childHeader("open-child", "root-no-active", { createdAt: BASE_MS + 1000 }),
      descriptorEvent(0, BASE_MS + 1000),
      turnStart(1, BASE_MS + 1100, 1),
    ]);
    const noActiveList = await getJson(noActive, "/sessions/root-no-active/subagents");
    expect(noActiveList.status).toBe(200);
    expect(findByName(itemsOf(noActiveList.body), "op")).toMatchObject({
      state: "interrupted",
      endReason: null,
      finishedAt: null,
    });
  });

  test("TC-SUB-004 异常与安全：根/子错误码、torn tail、header 校验、环/深/数截断、参数校验、405/401、内部键剥离", async () => {
    const missing = await createFixture();
    await addAttempt(missing, { sessionId: "root-missing" });
    const missingList = await getJson(missing, "/sessions/root-missing/subagents");
    expect(missingList.status).toBe(410);
    expect(missingList.body.error).toMatchObject({ code: "observation_gone" });
    expect(missingList.text).not.toContain("root-missing");
    expect(missingList.text).not.toContain(missing.dshHome);
    const missingDetail = await getJson(missing, `/sessions/root-missing/subagents/${"sa_" + "A".repeat(22)}`);
    expect(missingDetail.status).toBe(410);
    expect(missingDetail.body.error).toMatchObject({ code: "observation_gone" });

    const corruptRoot = await createFixture();
    await addAttempt(corruptRoot, { sessionId: "root-corrupt" });
    await writeSessionLog(corruptRoot.dshHome, "root-corrupt", [
      sessionHeader("root-corrupt"),
      ev("system/message", 0, BASE_MS, { text: "x" }),
    ], { corruptFrame: 1 });
    const corruptRootList = await getJson(corruptRoot, "/sessions/root-corrupt/subagents");
    expect(corruptRootList.status).toBe(422);
    expect(corruptRootList.body.error).toMatchObject({
      code: "subagent_unreadable",
      details: { scope: "root", reason: "corrupt_log" },
    });
    const corruptRootDetail = await getJson(corruptRoot, `/sessions/root-corrupt/subagents/${"sa_" + "A".repeat(22)}`);
    expect(corruptRootDetail.status).toBe(422);
    expect(corruptRootDetail.body.error).toMatchObject({ details: { scope: "root", reason: "corrupt_log" } });

    const unsupportedRoot = await createFixture();
    await addAttempt(unsupportedRoot, { sessionId: "root-unsupported" });
    await writeSessionLog(unsupportedRoot.dshHome, "root-unsupported", [
      sessionHeader("root-unsupported", { version: 5 }),
    ]);
    const unsupportedRootList = await getJson(unsupportedRoot, "/sessions/root-unsupported/subagents");
    expect(unsupportedRootList.status).toBe(422);
    expect(unsupportedRootList.body.error).toMatchObject({
      code: "subagent_unreadable",
      details: { scope: "root", reason: "unsupported_format" },
    });

    const limitFixture = await createFixture();
    await addAttempt(limitFixture, { sessionId: "root-limit" });
    await writeSessionLog(limitFixture.dshHome, "root-limit", [
      sessionHeader("root-limit"),
      catalogEvent(0, BASE_MS + 10, { childId: "limit-child", name: "lc", label: "limit", childCreatedAt: BASE_MS + 1000 }),
    ]);
    await writeSessionLog(limitFixture.dshHome, "limit-child", [
      childHeader("limit-child", "root-limit", { createdAt: BASE_MS + 1000 }),
      descriptorEvent(0, BASE_MS + 1000),
      userMessageEvent(1, BASE_MS + 1100, "x".repeat(3000)),
      turnEnd(2, BASE_MS + 1200, 1, "completed"),
    ]);
    const rootTooLargeError = await captureObserverError(() =>
      listSubagents(limitFixture.deps, "root-limit", new URLSearchParams(), {
        cache: new SubagentLogCache(),
        readerOptions: { maxDecompressedBytes: 10 },
      }),
    );
    expect(rootTooLargeError.status).toBe(422);
    expect(rootTooLargeError.code).toBe("subagent_unreadable");
    expect(rootTooLargeError.details).toEqual({ scope: "root", reason: "too_large" });
    const limiterOptions = {
      cache: new SubagentLogCache(),
      readerOptions: { maxDecompressedBytes: 500 },
    };
    const limitedList = await listSubagents(limitFixture.deps, "root-limit", new URLSearchParams(), limiterOptions);
    expect(limitedList.items).toHaveLength(1);
    expect(limitedList.items[0]).toMatchObject({ availability: "unsupported", state: "unknown" });
    const limitedDetailError = await captureObserverError(() =>
      getSubagent(limitFixture.deps, "root-limit", expectedRef("root-limit", "limit-child"), new URLSearchParams(), limiterOptions),
    );
    expect(limitedDetailError.status).toBe(422);
    expect(limitedDetailError.details).toEqual({ scope: "subagent", reason: "too_large" });

    const missingChild = await createFixture();
    await addAttempt(missingChild, { sessionId: "root-child-missing", status: "running", startedAt: BASE_MS - 10_000 });
    await writeSessionLog(missingChild.dshHome, "root-child-missing", [
      sessionHeader("root-child-missing"),
      catalogEvent(0, BASE_MS + 10, { childId: "missing-child-1", name: "m1", label: "缺失", childCreatedAt: BASE_MS + 1000 }),
      catalogEvent(1, BASE_MS + 20, { childId: "missing-child-2", name: "m2", label: "缺失有通知", childCreatedAt: BASE_MS + 2000 }),
      catalogEvent(2, BASE_MS + 30, { childId: "external-child", name: "ex", label: "外部", mode: "external", childCreatedAt: BASE_MS + 3000 }),
      inboxSettledEvent(3, BASE_MS + 4000, [{ childId: "missing-child-2", stopReason: "completed" }]),
    ]);
    const missingListed = await getJson(missingChild, "/sessions/root-child-missing/subagents");
    expect(missingListed.status).toBe(200);
    const missingItems = itemsOf(missingListed.body);
    expect(findByName(missingItems, "m1")).toMatchObject({ availability: "missing", state: "unknown", finishedAt: null });
    expect(findByName(missingItems, "m2")).toMatchObject({
      availability: "missing",
      state: "completed",
      endReason: "completed",
      finishedAt: new Date(BASE_MS + 4000).toISOString(),
    });
    expect(findByName(missingItems, "ex")).toMatchObject({ availability: "external", state: "unknown" });
    const m1Detail = await getJson(missingChild, `/sessions/root-child-missing/subagents/${expectedRef("root-child-missing", "missing-child-1")}`);
    expect(m1Detail.status).toBe(410);
    expect(m1Detail.body.error).toMatchObject({ code: "subagent_gone", details: { reason: "log_missing" } });
    expect(m1Detail.text).not.toContain("missing-child-1");
    const exDetail = await getJson(missingChild, `/sessions/root-child-missing/subagents/${expectedRef("root-child-missing", "external-child")}`);
    expect(exDetail.status).toBe(410);
    expect(exDetail.body.error).toMatchObject({ code: "subagent_gone", details: { reason: "external_mode" } });

    const badChildFixture = await createFixture();
    await addAttempt(badChildFixture, { sessionId: "root-bad-child" });
    await writeSessionLog(badChildFixture.dshHome, "root-bad-child", [
      sessionHeader("root-bad-child"),
      catalogEvent(0, BASE_MS + 10, { childId: "bad-child", name: "bad", childCreatedAt: BASE_MS + 1000 }),
      catalogEvent(1, BASE_MS + 20, { childId: "good-child", name: "good", childCreatedAt: BASE_MS + 2000 }),
      catalogEvent(2, BASE_MS + 30, { childId: "unsupported-child", name: "unsup", childCreatedAt: BASE_MS + 3000 }),
    ]);
    await writeSessionLog(badChildFixture.dshHome, "bad-child", [
      childHeader("bad-child", "root-bad-child", { createdAt: BASE_MS + 1000 }),
      descriptorEvent(0, BASE_MS + 1000),
      turnStart(1, BASE_MS + 1100, 1),
      turnEnd(2, BASE_MS + 1200, 1, "completed"),
    ], { corruptFrame: 1 });
    await writeSessionLog(badChildFixture.dshHome, "good-child", [
      childHeader("good-child", "root-bad-child", { createdAt: BASE_MS + 2000 }),
      descriptorEvent(0, BASE_MS + 2000),
      turnStart(1, BASE_MS + 2100, 1),
      turnEnd(2, BASE_MS + 2200, 1, "completed"),
    ]);
    await writeSessionLog(badChildFixture.dshHome, "unsupported-child", [
      childHeader("unsupported-child", "root-bad-child", { version: 5 }),
    ]);
    const badListed = await getJson(badChildFixture, "/sessions/root-bad-child/subagents");
    expect(badListed.status).toBe(200);
    const badItems = itemsOf(badListed.body);
    expect(findByName(badItems, "bad")).toMatchObject({ availability: "corrupt", state: "unknown" });
    expect(findByName(badItems, "good")).toMatchObject({ availability: "available", state: "completed" });
    expect(findByName(badItems, "unsup")).toMatchObject({ availability: "unsupported", state: "unknown" });
    const badDetail = await getJson(badChildFixture, `/sessions/root-bad-child/subagents/${expectedRef("root-bad-child", "bad-child")}`);
    expect(badDetail.status).toBe(422);
    expect(badDetail.body.error).toMatchObject({ code: "subagent_unreadable", details: { scope: "subagent", reason: "corrupt_log" } });
    const unsupDetail = await getJson(badChildFixture, `/sessions/root-bad-child/subagents/${expectedRef("root-bad-child", "unsupported-child")}`);
    expect(unsupDetail.status).toBe(422);
    expect(unsupDetail.body.error).toMatchObject({ code: "subagent_unreadable", details: { scope: "subagent", reason: "unsupported_format" } });

    const torn = await createFixture();
    await addAttempt(torn, { sessionId: "root-torn", status: "running", startedAt: BASE_MS - 5000 });
    torn.active.add("root-torn");
    await writeSessionLog(torn.dshHome, "root-torn", [
      sessionHeader("root-torn"),
      catalogEvent(0, BASE_MS + 10, { childId: "torn-child", name: "torn", label: "半写", childCreatedAt: BASE_MS + 1000 }),
      catalogEvent(1, BASE_MS + 20, { childId: "torn-ghost", name: "ghost", label: "撕裂目录", childCreatedAt: BASE_MS + 2000 }),
    ], { truncateTailBytes: 15 });
    await writeSessionLog(torn.dshHome, "torn-child", [
      childHeader("torn-child", "root-torn", { createdAt: BASE_MS + 1000 }),
      descriptorEvent(0, BASE_MS + 1000),
      turnStart(1, BASE_MS + 1100, 1),
      turnEnd(2, BASE_MS + 1200, 1, "completed"),
    ], { truncateTailBytes: 15 });
    const tornListed = await getJson(torn, "/sessions/root-torn/subagents");
    expect(tornListed.status).toBe(200);
    const tornItems = itemsOf(tornListed.body);
    expect(tornItems.map((item) => item.name)).toEqual(["torn"]);
    expect(tornItems[0]).toMatchObject({
      availability: "available",
      state: "active",
      finishedAt: null,
      endReason: null,
    });
    const tornDetail = await getJson(torn, `/sessions/root-torn/subagents/${expectedRef("root-torn", "torn-child")}`);
    expect(tornDetail.status).toBe(200);
    expect(eventsOf(tornDetail.body).map((item) => item.event)).toEqual(["turn_start"]);

    const untrusted = await createFixture();
    await addAttempt(untrusted, { sessionId: "root-untrusted", status: "running", startedAt: BASE_MS - 10_000 });
    await writeSessionLog(untrusted.dshHome, "root-untrusted", [
      sessionHeader("root-untrusted"),
      catalogEvent(0, BASE_MS + 10, { childId: "wrong-parent", name: "wp", childCreatedAt: BASE_MS + 1000 }),
      catalogEvent(1, BASE_MS + 20, { childId: "wrong-origin", name: "wo", childCreatedAt: BASE_MS + 2000 }),
      catalogEvent(2, BASE_MS + 30, { childId: "wrong-id", name: "wi", childCreatedAt: BASE_MS + 3000 }),
    ]);
    await writeSessionLog(untrusted.dshHome, "wrong-parent", [
      childHeader("wrong-parent", "other-root", { createdAt: BASE_MS + 1000 }),
      descriptorEvent(0, BASE_MS + 1000),
      turnStart(1, BASE_MS + 1100, 1),
      turnEnd(2, BASE_MS + 1200, 1, "completed"),
      catalogEvent(3, BASE_MS + 1300, { childId: "ghost-grandchild", name: "ghost", childCreatedAt: BASE_MS + 1400 }),
    ]);
    await writeSessionLog(untrusted.dshHome, "ghost-grandchild", [
      childHeader("ghost-grandchild", "wrong-parent", { createdAt: BASE_MS + 1400 }),
      descriptorEvent(0, BASE_MS + 1400),
      turnStart(1, BASE_MS + 1500, 1),
      turnEnd(2, BASE_MS + 1600, 1, "completed"),
    ]);
    await writeSessionLog(untrusted.dshHome, "wrong-origin", [
      childHeader("wrong-origin", "root-untrusted", { createdAt: BASE_MS + 2000, origin: "fork" }),
      descriptorEvent(0, BASE_MS + 2000),
      turnStart(1, BASE_MS + 2100, 1),
      turnEnd(2, BASE_MS + 2200, 1, "completed"),
    ]);
    await writeSessionLog(untrusted.dshHome, "wrong-id", [
      childHeader("different-id", "root-untrusted", { createdAt: BASE_MS + 3000 }),
      descriptorEvent(0, BASE_MS + 3000),
      turnStart(1, BASE_MS + 3100, 1),
      turnEnd(2, BASE_MS + 3200, 1, "completed"),
    ]);
    const untrustedListed = await getJson(untrusted, "/sessions/root-untrusted/subagents");
    expect(untrustedListed.status).toBe(200);
    const untrustedItems = itemsOf(untrustedListed.body);
    expect(untrustedItems.map((item) => item.name)).toEqual(["wp", "wo", "wi"]);
    for (const item of untrustedItems) {
      expect(item).toMatchObject({ availability: "missing", state: "unknown" });
    }
    const untrustedDetail = await getJson(untrusted, `/sessions/root-untrusted/subagents/${expectedRef("root-untrusted", "wrong-parent")}`);
    expect(untrustedDetail.status).toBe(410);
    expect(untrustedDetail.body.error).toMatchObject({ code: "subagent_gone", details: { reason: "log_missing" } });

    const graph = await createFixture();
    await addAttempt(graph, { sessionId: "root-cycle" });
    await writeSessionLog(graph.dshHome, "root-cycle", [
      sessionHeader("root-cycle"),
      catalogEvent(0, BASE_MS + 10, { childId: "cycle-a", name: "a", childCreatedAt: BASE_MS + 1000 }),
      catalogEvent(1, BASE_MS + 20, { childId: "cycle-a", name: "a-dup", childCreatedAt: BASE_MS + 1000 }),
    ]);
    await writeSessionLog(graph.dshHome, "cycle-a", [
      childHeader("cycle-a", "root-cycle", { createdAt: BASE_MS + 1000 }),
      descriptorEvent(0, BASE_MS + 1000),
      turnStart(1, BASE_MS + 1100, 1),
      turnEnd(2, BASE_MS + 1200, 1, "completed"),
      catalogEvent(3, BASE_MS + 1300, { childId: "cycle-b", name: "b", childCreatedAt: BASE_MS + 1400 }),
    ]);
    await writeSessionLog(graph.dshHome, "cycle-b", [
      childHeader("cycle-b", "cycle-a", { createdAt: BASE_MS + 1400 }),
      descriptorEvent(0, BASE_MS + 1400),
      turnStart(1, BASE_MS + 1500, 1),
      turnEnd(2, BASE_MS + 1600, 1, "completed"),
      catalogEvent(3, BASE_MS + 1700, { childId: "cycle-a", name: "a", childCreatedAt: BASE_MS + 1000 }),
      catalogEvent(4, BASE_MS + 1710, { childId: "root-cycle", name: "root", childCreatedAt: BASE_MS + 1000 }),
    ]);
    const cycleListed = await getJson(graph, "/sessions/root-cycle/subagents");
    expect(cycleListed.status).toBe(200);
    expect(itemsOf(cycleListed.body).map((item) => item.name)).toEqual(["a", "b"]);
    expect(cycleListed.body.truncated).toBe(false);

    await addAttempt(graph, { sessionId: "root-deep" });
    await writeSessionLog(graph.dshHome, "root-deep", [
      sessionHeader("root-deep"),
      catalogEvent(0, BASE_MS + 10, { childId: "deep-1", name: "d1", childCreatedAt: BASE_MS + 1000 }),
    ]);
    for (let index = 1; index <= 9; index += 1) {
      const parentId = index === 1 ? "root-deep" : `deep-${index - 1}`;
      const lines: unknown[] = [
        childHeader(`deep-${index}`, parentId, { createdAt: BASE_MS + 1000 + index }),
        descriptorEvent(0, BASE_MS + 1000 + index),
        turnStart(1, BASE_MS + 1100 + index, 1),
        turnEnd(2, BASE_MS + 1200 + index, 1, "completed"),
      ];
      if (index < 9) {
        lines.push(catalogEvent(3, BASE_MS + 1300 + index, {
          childId: `deep-${index + 1}`,
          name: `d${index + 1}`,
          childCreatedAt: BASE_MS + 1000 + index + 1,
        }));
      }
      await writeSessionLog(graph.dshHome, `deep-${index}`, lines);
    }
    const deepListed = await getJson(graph, "/sessions/root-deep/subagents");
    expect(deepListed.status).toBe(200);
    const deepItems = itemsOf(deepListed.body);
    expect(deepItems.map((item) => item.name)).toEqual(["d1", "d2", "d3", "d4", "d5", "d6", "d7", "d8"]);
    expect(deepItems.map((item) => item.depth)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(deepListed.body.truncated).toBe(true);

    await addAttempt(graph, { sessionId: "root-count" });
    const countRootLines: unknown[] = [sessionHeader("root-count")];
    for (let index = 1; index <= 501; index += 1) {
      countRootLines.push(catalogEvent(index - 1, BASE_MS + index, {
        childId: `count-${index}`,
        name: `c${index}`,
        mode: "external",
        childCreatedAt: BASE_MS + index,
      }));
    }
    await writeSessionLog(graph.dshHome, "root-count", countRootLines);
    const countedItems: Array<Record<string, unknown>> = [];
    let countCursor: string | undefined;
    let countTruncated = false;
    for (let page = 0; page < 5; page += 1) {
      const query = new URLSearchParams({ limit: "200" });
      if (countCursor !== undefined) query.set("cursor", countCursor);
      const response = await getJson(graph, `/sessions/root-count/subagents?${query.toString()}`);
      expect(response.status).toBe(200);
      countedItems.push(...itemsOf(response.body));
      countTruncated = response.body.truncated === true;
      const next = response.body.nextCursor;
      countCursor = typeof next === "string" ? next : undefined;
      if (countCursor === undefined) break;
    }
    expect(countedItems).toHaveLength(500);
    expect(countedItems.map((item) => item.name)).toEqual(Array.from({ length: 500 }, (_, index) => `c${index + 1}`));
    expect(countTruncated).toBe(true);

    const httpFixture = await createFixture();
    await addAttempt(httpFixture, { sessionId: "root-http", status: "running", startedAt: BASE_MS - 10_000 });
    await writeSessionLog(httpFixture.dshHome, "root-http", [
      sessionHeader("root-http"),
      catalogEvent(0, BASE_MS + 10, { childId: "strip-child", name: "strip", label: "strip", childCreatedAt: BASE_MS + 1000 }),
    ]);
    await writeSessionLog(httpFixture.dshHome, "strip-child", [
      childHeader("strip-child", "root-http", { createdAt: BASE_MS + 1000 }),
      descriptorEvent(0, BASE_MS + 1000),
      turnStart(1, BASE_MS + 1100, 1),
      toolCallEvent(2, BASE_MS + 1200, {
        callId: "strip-call",
        name: "bash",
        arguments: JSON.stringify({ sessionId: "S1", nested: { childId: "C1", keep: "v" }, arr: [{ attemptId: "A1", rootSessionId: "R1" }] }),
      }),
      toolResultEvent(3, BASE_MS + 1300, { callId: "strip-call", content: [{ type: "text", text: "ok" }] }),
      turnEnd(4, BASE_MS + 1400, 1, "completed"),
    ]);
    const stripDetail = await getJson(httpFixture, `/sessions/root-http/subagents/${expectedRef("root-http", "strip-child")}`);
    expect(stripDetail.status).toBe(200);
    for (const forbidden of ["\"sessionId\"", "\"attemptId\"", "\"childId\"", "\"rootSessionId\"", "S1", "C1", "A1", "R1"]) {
      expect(stripDetail.text).not.toContain(forbidden);
    }
    const stripEvents = eventsOf(stripDetail.body);
    const stripCall = stripEvents.find((item) => item.event === "tool_call");
    expect((stripCall?.tool as Record<string, unknown>).input).toEqual({ nested: { keep: "v" }, arr: [{}] });

    const invalidSession = await getJson(httpFixture, "/sessions/bad!id/subagents");
    expect(invalidSession.status).toBe(400);
    expect(invalidSession.body.error).toMatchObject({ code: "validation_error", details: { field: "sessionId" } });
    const longSession = await getJson(httpFixture, `/sessions/${"a".repeat(129)}/subagents`);
    expect(longSession.status).toBe(400);
    expect(longSession.body.error).toMatchObject({ details: { field: "sessionId" } });
    const dotSession = await captureObserverError(() => listSubagents(httpFixture.deps, ".", new URLSearchParams()));
    expect(dotSession.status).toBe(400);
    expect(dotSession.details).toEqual({ field: "sessionId" });
    const dotDotSession = await captureObserverError(() => listSubagents(httpFixture.deps, "..", new URLSearchParams()));
    expect(dotDotSession.status).toBe(400);
    expect(dotDotSession.details).toEqual({ field: "sessionId" });

    const badRefs = ["not-a-ref", `SA_${"A".repeat(22)}`, `sa_${"A".repeat(21)}`, `sa_${"A".repeat(23)}`];
    for (const badRef of badRefs) {
      const response = await getJson(httpFixture, `/sessions/root-http/subagents/${encodeURIComponent(badRef)}`);
      expect(response.status).toBe(400);
      expect(response.body.error).toMatchObject({ code: "validation_error", details: { field: "subagentRef" } });
    }
    const badTimeParams: Array<[string, string]> = [
      ["createdAfter=not-a-date", "createdAfter"],
      ["createdBefore=2026-13-99T00:00:00Z", "createdBefore"],
      ["createdAfter=2026-12-28T00:00:00Z&createdBefore=2026-12-27T00:00:00Z", "createdBefore"],
      ["createdAfter=2026-12-27T00:00:00Z&createdBefore=2026-12-27T00:00:00Z", "createdBefore"],
    ];
    for (const [query, field] of badTimeParams) {
      const response = await getJson(httpFixture, `/sessions/root-http/subagents?${query}`);
      expect(response.status).toBe(400);
      expect(response.body.error).toMatchObject({ code: "validation_error", details: { field } });
    }
    for (const limit of ["0", "201", "abc", "1.5"]) {
      const response = await getJson(httpFixture, `/sessions/root-http/subagents?limit=${limit}`);
      expect(response.status).toBe(400);
      expect(response.body.error).toMatchObject({ details: { field: "limit" } });
    }
    const validTime = await getJson(
      httpFixture,
      `/sessions/root-http/subagents?createdAfter=${encodeURIComponent("2026-12-27T21:00:00.000Z")}&createdBefore=${encodeURIComponent("2026-12-27T23:00:00.000Z")}&limit=1`,
    );
    expect(validTime.status).toBe(200);
    expect(itemsOf(validTime.body)).toHaveLength(1);
    const validationHelpers = () => {
      validateSessionId("valid-session");
      validateSubagentRef("sa_ABCDEFGHIJKLMNOPQRSTUV");
      expect(() => validateSessionId("a".repeat(129))).toThrow();
      expect(() => parseSubagentQuery(new URLSearchParams({ cursor: "bad" }), "list")).toThrow();
    };
    validationHelpers();
    const parsedQuery = parseSubagentQuery(new URLSearchParams({ createdAfter: "2026-12-27T00:00:00Z", limit: "2" }), "list");
    expect(parsedQuery.limit).toBe(2);
    expect(parsedQuery.createdAfterMs).toBe(Date.parse("2026-12-27T00:00:00Z"));

    const postList = await requestJson(httpFixture, "/sessions/root-http/subagents", "POST");
    expect(postList.status).toBe(405);
    expect(postList.body.error).toMatchObject({ code: "method_not_allowed" });
    const postDetail = await requestJson(httpFixture, `/sessions/root-http/subagents/${expectedRef("root-http", "strip-child")}`, "POST");
    expect(postDetail.status).toBe(405);
    expect(postDetail.body.error).toMatchObject({ code: "method_not_allowed" });

    const secured = await createFixture({ token: "secret-token" });
    await addAttempt(secured, { sessionId: "root-auth" });
    await writeSessionLog(secured.dshHome, "root-auth", [sessionHeader("root-auth")]);
    const noAuth = await getJson(secured, "/sessions/root-auth/subagents");
    expect(noAuth.status).toBe(401);
    expect(noAuth.body.error).toMatchObject({ code: "unauthorized" });
    const wrongAuth = await requestJson(secured, "/sessions/root-auth/subagents", "GET", { authorization: "Bearer wrong" });
    expect(wrongAuth.status).toBe(401);
    const okAuth = await requestJson(secured, "/sessions/root-auth/subagents", "GET", { authorization: "Bearer secret-token" });
    expect(okAuth.status).toBe(200);
    const noAuthDetail = await getJson(secured, `/sessions/root-auth/subagents/${"sa_" + "A".repeat(22)}`);
    expect(noAuthDetail.status).toBe(401);
  });
});
