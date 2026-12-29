import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeExecutor } from "../../../src/components/executor/executor.ts";
import type { TaskRequest } from "../../../src/components/executor/types.ts";
import type { TokenUsagePort } from "../../../src/components/executor/ports.ts";
import { DshSessionUsageReader } from "../../../src/components/runtime/dsh-usage.ts";
import { FakeAssets, FakeRuntime, FakeSessionLogs, FakeWorkspace, MemoryJournal } from "./fakes.ts";
import {
  assistantUsageEvent,
  dshEvent,
  FIXTURE_BASE_MS,
  realSampleTurn,
  realStepUsage,
  writeDshSessionLog,
} from "../runtime/dsh-usage-fixture.ts";

const roots: string[] = [];

async function makeHome(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "afc-exec-usage-"));
  roots.push(root);
  return root;
}

function task(overrides: Partial<TaskRequest> = {}): TaskRequest {
  return {
    taskId: "task-usage",
    instanceId: "instance-1",
    nodeId: "node-1",
    attempt: 1,
    prompt: "HELLO",
    workspacePath: "/tmp/afc-v2-container",
    taskSpacePath: "/tmp/afc-v2-container/.agent-flow/task/task-1",
    timeoutMs: 5000,
    skillSet: { digest: "sha256:d", packages: [] },
    ...overrides,
  };
}

async function setup(options: { dshHome?: string; tokenUsage?: TokenUsagePort | null } = {}) {
  const home = options.dshHome ?? await makeHome();
  const runtime = new FakeRuntime();
  const journal = new MemoryJournal();
  const tokenUsage = options.tokenUsage === null
    ? undefined
    : options.tokenUsage ?? new DshSessionUsageReader({ flushWaitMs: 0 });
  const executor = new NodeExecutor({
    runtime,
    workspace: new FakeWorkspace(),
    assets: new FakeAssets(),
    sessionLogs: new FakeSessionLogs(),
    journal,
    dshHome: home,
    ...(tokenUsage === undefined ? {} : { tokenUsage }),
    maxResultBytes: 1024,
    now: () => new Date("2026-11-10T00:00:00.000Z"),
  });
  return { home, runtime, journal, executor };
}

function turnEvents(turn: number, input: number, output: number, cacheRead: number): ReturnType<typeof dshEvent>[] {
  const base = FIXTURE_BASE_MS + turn * 1000;
  return [
    dshEvent("turn/start", turn * 10, base, { turn }),
    assistantUsageEvent(turn * 10 + 1, base + 1, realStepUsage(input, output, cacheRead, input + output + cacheRead)),
    dshEvent("turn/end", turn * 10 + 2, base + 2, { reason: { kind: "completed" } }),
  ];
}

const signal = () => new AbortController().signal;

afterAll(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true });
});

describe("执行结果 usage 采集与兼容", () => {
  test("成功任务：TaskResult 与 journal 携带本次主会话用量，其余字段不变", async () => {
    const { home, runtime, journal, executor } = await setup();
    runtime.onPrompt = async (session) => {
      await writeDshSessionLog(home, session.sessionId, realSampleTurn(4, FIXTURE_BASE_MS + 100));
    };
    const result = await executor.executeTask(task(), { signal: signal() });
    expect(result.status).toBe("succeeded");
    expect(result.message).toBe("OK");
    expect(result.stopReason).toBe("end_turn");
    expect(result.truncated).toBe(false);
    expect(result.error).toBeNull();
    const expected = { inputTokens: 33369, outputTokens: 682, cacheReadTokens: 19584, totalTokens: 53635 };
    expect(result.usage).toEqual(expected);
    const latest = journal.records.at(-1);
    expect(latest?.state).toBe("settled");
    expect(latest?.result?.usage).toEqual(expected);
    expect(latest?.result?.message).toBe("OK");
    expect(latest?.result?.status).toBe("succeeded");
  });

  test("旧协议兼容：无 DSH 数据时保留旧 input/output；无 usage 保持 null", async () => {
    const { runtime, executor } = await setup();
    runtime.usage = { inputTokens: 3, outputTokens: 2 };
    const legacy = await executor.executeTask(task({ taskId: "task-legacy" }), { signal: signal() });
    expect(legacy.status).toBe("succeeded");
    expect(legacy.usage).toEqual({ inputTokens: 3, outputTokens: 2 });

    runtime.usage = null;
    const empty = await executor.executeTask(task({ taskId: "task-empty" }), { signal: signal() });
    expect(empty.status).toBe("succeeded");
    expect(empty.usage).toBeNull();
  });

  test("无 DSH home / 非 DSH 夹具：降级 null 且不影响任务结果", async () => {
    const home = await makeHome();
    const { runtime, journal, executor } = await setup({ dshHome: join(home, "no-such-dsh-home") });
    runtime.finalText = "OK-NO-DSH";
    const result = await executor.executeTask(task({ taskId: "task-no-dsh" }), { signal: signal() });
    expect(result.status).toBe("succeeded");
    expect(result.message).toBe("OK-NO-DSH");
    expect(result.error).toBeNull();
    expect(result.usage).toBeNull();
    expect(journal.states).toEqual(["received", "running", "settled"]);
  });

  test("采集端口抛异常被吞掉：任务状态/结果/推进不变", async () => {
    const broken: TokenUsagePort = {
      snapshot: async () => {
        throw new Error("snapshot boom");
      },
      collect: async () => {
        throw new Error("collect boom");
      },
    };
    const { runtime, journal, executor } = await setup({ tokenUsage: broken });
    runtime.usage = { inputTokens: 4, outputTokens: 5 };
    const result = await executor.executeTask(task({ taskId: "task-broken-port" }), { signal: signal() });
    expect(result.status).toBe("succeeded");
    expect(result.message).toBe("OK");
    expect(result.usage).toEqual({ inputTokens: 4, outputTokens: 5 });
    expect(journal.states).toEqual(["received", "running", "settled"]);
  });

  test("失败任务：保留失败语义并可携带已采集 usage", async () => {
    const { home, runtime, executor } = await setup();
    runtime.behavior = "fail";
    runtime.onPrompt = async (session) => {
      await writeDshSessionLog(home, session.sessionId, [
        ...turnEvents(1, 20, 10, 30).slice(0, 2),
        dshEvent("turn/end", 3, FIXTURE_BASE_MS + 3, { reason: { kind: "error", error: { code: "model_error" } } }),
      ]);
    };
    const result = await executor.executeTask(task({ taskId: "task-fail" }), { signal: signal() });
    expect(result.status).toBe("failed");
    expect(result.error).toMatchObject({ class: "runtime", code: "prompt_failed" });
    expect(result.message).toBe("");
    expect(result.usage).toEqual({ inputTokens: 20, outputTokens: 10, cacheReadTokens: 30, totalTokens: 60 });
  });

  test("超时任务：保留 timeout 语义并可携带已采集 usage", async () => {
    const { home, runtime, executor } = await setup();
    runtime.behavior = "timeout";
    runtime.onPrompt = async (session) => {
      await writeDshSessionLog(home, session.sessionId, turnEvents(1, 11, 7, 3).slice(0, 2));
    };
    const result = await executor.executeTask(task({ taskId: "task-timeout" }), { signal: signal() });
    expect(result.status).toBe("timeout");
    expect(result.error).toMatchObject({ class: "timeout", code: "timeout" });
    expect(result.usage).toEqual({ inputTokens: 11, outputTokens: 7, cacheReadTokens: 3, totalTokens: 21 });
  });

  test("取消任务：保留 cancelled 语义并可携带已采集 usage", async () => {
    const { home, runtime, executor } = await setup();
    runtime.behavior = "hang";
    runtime.onPrompt = async (session) => {
      await writeDshSessionLog(home, session.sessionId, [
        dshEvent("turn/start", 1, FIXTURE_BASE_MS, { turn: 1 }),
        assistantUsageEvent(2, FIXTURE_BASE_MS + 1, realStepUsage(9, 6, 2, 17)),
      ]);
    };
    const pending = executor.executeTask(task({ taskId: "task-cancel" }), { signal: signal() });
    await Bun.sleep(20);
    await executor.cancelInstance("instance-1");
    const result = await pending;
    expect(result.status).toBe("cancelled");
    expect(result.error).toMatchObject({ class: "cancelled", code: "cancelled" });
    expect(result.usage).toEqual({ inputTokens: 9, outputTokens: 6, cacheReadTokens: 2, totalTokens: 17 });
  });

  test("续跑同一 session 的新 attempt：只上报本次 prompt 新增", async () => {
    const { home, runtime, executor } = await setup();
    const events: ReturnType<typeof dshEvent>[] = [];
    runtime.onPrompt = async (session, text) => {
      const turn = text === "ONE" ? 1 : 2;
      const next = turn === 1 ? turnEvents(1, 100, 50, 20) : turnEvents(2, 10, 5, 2);
      events.push(...next);
      await writeDshSessionLog(home, session.sessionId, events);
    };
    const first = await executor.executeTask(task({ taskId: "task-resume", attempt: 1, prompt: "ONE" }), { signal: signal() });
    expect(first.usage).toEqual({ inputTokens: 100, outputTokens: 50, cacheReadTokens: 20, totalTokens: 170 });

    const second = await executor.executeTask(
      task({ taskId: "task-resume", attempt: 2, prompt: "TWO", resumeSessionId: "s-1" }),
      { signal: signal() },
    );
    expect(second.status).toBe("succeeded");
    expect(second.usage).toEqual({ inputTokens: 10, outputTokens: 5, cacheReadTokens: 2, totalTokens: 17 });
  });

  test("未注入采集端口：保持原有行为（不额外读取 DSH）", async () => {
    const { runtime, executor } = await setup({ tokenUsage: null });
    runtime.usage = { inputTokens: 3, outputTokens: 2 };
    const result = await executor.executeTask(task({ taskId: "task-no-port" }), { signal: signal() });
    expect(result.usage).toEqual({ inputTokens: 3, outputTokens: 2 });
  });
});
