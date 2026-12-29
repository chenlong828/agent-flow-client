import { describe, expect, test } from "bun:test";
import { assemble } from "../../../src/components/result/result.ts";
import type { SessionOutcome } from "../../../src/components/executor/ports.ts";
import type { TaskUsage } from "../../../src/components/executor/types.ts";

function outcome(overrides: Partial<SessionOutcome> = {}): SessionOutcome {
  return {
    sessionId: "s-1",
    finalText: "OK",
    stopReason: "end_turn",
    usage: null,
    ...overrides,
  };
}

const ctx = { taskId: "t-1", attempt: 1, maxResultBytes: 1024 };

describe("TaskResult.usage 加法扩展与兼容", () => {
  test("原样透传五个 token 字段", () => {
    const usage: TaskUsage = {
      inputTokens: 100,
      outputTokens: 20,
      cacheReadTokens: 30,
      cacheWriteTokens: 5,
      totalTokens: 155,
    };
    const result = assemble(outcome({ usage }), ctx);
    expect(result.usage).toEqual(usage);
  });

  test("旧字段语义不变：仅 input/output 或 null 仍合法", () => {
    expect(assemble(outcome({ usage: { inputTokens: 3, outputTokens: 2 } }), ctx).usage).toEqual({
      inputTokens: 3,
      outputTokens: 2,
    });
    expect(assemble(outcome({ usage: null }), ctx).usage).toBeNull();
    expect(assemble(outcome(), ctx).usage).toBeNull();
  });

  test("非法字段被过滤；整对象无有效字段返回 null", () => {
    const mixed = {
      inputTokens: 1,
      outputTokens: -1,
      cacheReadTokens: 1.5,
      cacheWriteTokens: "3",
      totalTokens: Number.NaN,
      extra: 99,
    } as unknown as TaskUsage;
    expect(assemble(outcome({ usage: mixed }), ctx).usage).toEqual({ inputTokens: 1 });
    const invalid = {
      inputTokens: -1,
      outputTokens: 1.5,
      cacheReadTokens: Number.POSITIVE_INFINITY,
      cacheWriteTokens: "1",
      totalTokens: Number.NaN,
    } as unknown as TaskUsage;
    expect(assemble(outcome({ usage: invalid }), ctx).usage).toBeNull();
    expect(assemble(outcome({ usage: {} as TaskUsage }), ctx).usage).toBeNull();
    expect(assemble(outcome({ usage: [] as unknown as TaskUsage }), ctx).usage).toBeNull();
  });

  test("失败/取消/超时结果同样可携带 usage，状态与错误语义不变", () => {
    const usage: TaskUsage = { inputTokens: 9, outputTokens: 6, cacheReadTokens: 2, totalTokens: 17 };
    const failed = assemble(
      outcome({ finalText: "partial", usage, error: { code: "prompt_failed", message: "boom", class: "runtime" } }),
      ctx,
    );
    expect(failed.status).toBe("failed");
    expect(failed.error).toEqual({ class: "runtime", code: "prompt_failed", message: "boom" });
    expect(failed.message).toBe("partial");
    expect(failed.usage).toEqual(usage);

    const cancelled = assemble(outcome({ usage, error: { code: "cancelled", message: "c", class: "cancelled" } }), ctx);
    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.usage).toEqual(usage);

    const timeout = assemble(outcome({ usage, error: { code: "timeout", message: "t", class: "timeout" } }), ctx);
    expect(timeout.status).toBe("timeout");
    expect(timeout.usage).toEqual(usage);
  });
});
