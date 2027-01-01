import { describe, expect, test } from "bun:test";
import { assemble, classify, mapStopReason, truncate } from "../../../src/components/result/result.ts";
import type { SessionOutcome } from "../../../src/components/executor/ports.ts";

const outcome = (overrides: Partial<SessionOutcome> = {}): SessionOutcome => ({
  sessionId: "s-1",
  finalText: "OK",
  stopReason: "end_turn",
  usage: { inputTokens: 1, outputTokens: 2 },
  ...overrides,
});

describe("错误分类", () => {
  test("映射表覆盖资产/运行时/调度器/超时", () => {
    expect(classify({ code: "download_failed", message: "" })).toEqual({ class: "asset", code: "download_failed" });
    for (const code of ["input_fetch_failed", "input_checksum_mismatch", "input_path_invalid"]) {
      expect(classify({ code, message: "" })).toEqual({ class: "asset", code });
    }
    expect(classify({ code: "prompt_failed", message: "" })).toEqual({ class: "runtime", code: "prompt_failed" });
    expect(classify({ code: "task_not_found", message: "" })).toEqual({ class: "scheduler", code: "task_not_found" });
    expect(classify({ code: "idle_timeout", message: "" })).toEqual({ class: "timeout", code: "idle_timeout" });
    expect(classify({ code: "weird", message: "" })).toEqual({ class: "internal", code: "weird" });
  });
});

describe("外部可续跑中断结果（REQ-0115）", () => {
  test("三个外部码映射为 runtime，不改变既有错误类别", () => {
    for (const code of [
      "external_gateway_auth_failed",
      "external_upstream_unavailable",
      "external_network_failed",
    ]) {
      expect(classify({ code, message: "x" })).toEqual({ class: "runtime", code });
    }
    // 未列入清单/未知错误码保持既有默认 internal 分类。
    expect(classify({ code: "external_unknown_failed", message: "x" })).toEqual({
      class: "internal",
      code: "external_unknown_failed",
    });
  });

  test("assemble 输出 failed + runtime + 外部码，保留原错误消息", () => {
    const message =
      '-32603: Internal error: turn failed: 401: {"cause":"Full authentication is required to access this resource","code":"authentication_failed","httpStatus":401,"type":"authentication_error"}';
    const result = assemble(
      outcome({
        finalText: "partial",
        stopReason: null,
        error: { code: "external_gateway_auth_failed", message, class: "runtime" },
      }),
      { taskId: "t-ext", attempt: 2, maxResultBytes: 1024 },
    );
    expect(result.status).toBe("failed");
    expect(result.stopReason).toBeNull();
    expect(result.error).toEqual({
      class: "runtime",
      code: "external_gateway_auth_failed",
      message,
    });
    expect(result.error?.message).toContain("Full authentication is required to access this resource");
  });

  test("旧 timeout / prompt_failed / cancelled 回归不变", () => {
    const promptFailed = assemble(
      outcome({ error: { code: "prompt_failed", message: "boom", class: "runtime" } }),
      { taskId: "t-pf", attempt: 1, maxResultBytes: 1024 },
    );
    expect(promptFailed.status).toBe("failed");
    expect(promptFailed.error).toEqual({ class: "runtime", code: "prompt_failed", message: "boom" });

    for (const [code, expectedStatus] of [
      ["timeout", "timeout"],
      ["prompt_timeout", "timeout"],
      ["idle_timeout", "timeout"],
    ] as const) {
      const timeout = assemble(
        outcome({ error: { code, message: "超时", class: "timeout" } }),
        { taskId: "t-to", attempt: 1, maxResultBytes: 1024 },
      );
      expect(timeout.status).toBe(expectedStatus);
      expect(timeout.error).toEqual({ class: "timeout", code, message: "超时" });
    }

    const cancelled = assemble(
      outcome({ error: { code: "cancelled", message: "任务被取消", class: "cancelled" } }),
      { taskId: "t-c", attempt: 1, maxResultBytes: 1024 },
    );
    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.error).toEqual({ class: "cancelled", code: "cancelled", message: "任务被取消" });
  });
});

describe("UTF-8 截断", () => {
  test("刚好等于上限不截断", () => {
    expect(truncate("abc", 3)).toEqual({ text: "abc", truncated: false });
  });

  test("超上限按码点截断，含标记不超限", () => {
    const result = truncate("a".repeat(30), 20);
    expect(result.truncated).toBe(true);
    expect(Buffer.byteLength(result.text, "utf8")).toBeLessThanOrEqual(20);
    expect(result.text.endsWith("…[truncated]")).toBe(true);
  });

  test("上限小于标记字节返回空串", () => {
    expect(truncate("abcdefghijk", 10)).toEqual({ text: "", truncated: true });
  });
});

describe("TaskResult 组装", () => {
  test("成功：taskId/attempt/status/usage", () => {
    const result = assemble(outcome(), { taskId: "t-1", attempt: 2, maxResultBytes: 1024 });
    expect(result).toMatchObject({
      taskId: "t-1",
      attempt: 2,
      status: "succeeded",
      sessionId: "s-1",
      message: "OK",
      truncated: false,
      stopReason: "end_turn",
      usage: { inputTokens: 1, outputTokens: 2 },
      error: null,
    });
    expect("retryable" in (result.error ?? {})).toBe(false);
  });

  test("失败/取消/超时", () => {
    const failed = assemble(outcome({ finalText: "partial", error: { code: "prompt_failed", message: "boom", class: "runtime" } }), {
      taskId: "t-1",
      attempt: 1,
      maxResultBytes: 1024,
    });
    expect(failed.status).toBe("failed");
    expect(failed.stopReason).toBeNull();
    expect(failed.message).toBe("partial");
    expect(failed.error).toEqual({ class: "runtime", code: "prompt_failed", message: "boom" });

    const cancelled = assemble(outcome({ finalText: "", error: { code: "cancelled", message: "c", class: "cancelled" } }), { taskId: "t", attempt: 1, maxResultBytes: 1024 });
    expect(cancelled.status).toBe("cancelled");
    const timeout = assemble(outcome({ finalText: "", error: { code: "idle_timeout", message: "i", class: "timeout" } }), { taskId: "t", attempt: 1, maxResultBytes: 1024 });
    expect(timeout.status).toBe("timeout");
    expect(timeout.error?.class).toBe("timeout");
  });

  test("未知 stopReason 原样保留", () => {
    expect(mapStopReason("weird")).toEqual({ value: "weird", unknown: true });
  });
});
