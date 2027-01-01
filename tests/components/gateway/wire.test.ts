import { describe, expect, test } from "bun:test";
import { parsePollResponse } from "../../../src/components/gateway/wire.ts";
import { assertInputDownloadPath, parseRunInputs } from "../../../src/components/gateway/run-input-wire.ts";
import { GatewayError } from "../../../src/components/gateway/errors.ts";
import { reviewConfirmationContract, reviewVerdictContract } from "../../support/signal-contract.ts";

function pollBody(task: Record<string, unknown>) {
  return {
    tasks: [task],
    stop: false,
    cancelInstances: [],
    nextPollAfterMs: 0,
  };
}

const baseTask = {
  taskId: "t-1",
  instanceId: "i-1",
  nodeId: "n-1",
  attempt: 1,
  prompt: "HELLO",
  workspacePath: "/tmp/ws",
  taskSpacePath: "/tmp/ws/.agent-flow/task/t-1",
  timeoutMs: 1000,
  skillSet: { digest: "sha256:d", packages: [] },
};

describe("P-01 结果信号解析（C-13）", () => {
  test("resultSignal 透传为契约对象", () => {
    const response = parsePollResponse(pollBody({ ...baseTask, resultSignal: reviewVerdictContract }));
    expect(response.tasks[0]?.resultSignal).toMatchObject({
      version: 1,
      kind: "review_verdict",
      required: true,
    });
    expect(response.tasks[0]?.resultSignal?.schema.required).toEqual(["verdict", "reason"]);
  });

  test("无 resultSignal 时字段缺省（旧 orchestrator 兼容）", () => {
    const response = parsePollResponse(pollBody(baseTask));
    expect(response.tasks[0]?.resultSignal).toBeUndefined();
  });

  test("形状不合法的 resultSignal 被忽略而不是让整批任务失败", () => {
    const response = parsePollResponse(pollBody({ ...baseTask, resultSignal: { version: "1", kind: 2 } }));
    expect(response.tasks[0]?.resultSignal).toBeUndefined();
  });

  test("review 任务同时带 resultSignal 与 confirmation：两个契约都解析进 TaskRequest", () => {
    const response = parsePollResponse(
      pollBody({ ...baseTask, resultSignal: reviewVerdictContract, confirmation: reviewConfirmationContract }),
    );
    expect(response.tasks[0]?.resultSignal?.kind).toBe("review_verdict");
    expect(response.tasks[0]?.confirmation).toMatchObject({ version: 1, kind: "confirmation_request", required: false });
    expect(response.tasks[0]?.confirmation?.schema.required).toEqual(["question"]);
  });

  test("没有 confirmation 时字段缺省（旧 orchestrator 兼容）", () => {
    const response = parsePollResponse(pollBody({ ...baseTask, resultSignal: reviewVerdictContract }));
    expect(response.tasks[0]?.confirmation).toBeUndefined();
  });

  test("空的 confirmation 对象视为不存在，不报协议错", () => {
    const response = parsePollResponse(pollBody({ ...baseTask, confirmation: {} }));
    expect(response.tasks[0]?.confirmation).toBeUndefined();
  });
});

describe("REQ-0115 续跑提示词解析（wire）", () => {
  test("合法字符串透传并 trim（保留内部换行与空白）", () => {
    const response = parsePollResponse(
      pollBody({ ...baseTask, resumeSessionId: "s-1", resumePrompt: "  第一行\n  第二行  " }),
    );
    expect(response.tasks[0]?.resumeSessionId).toBe("s-1");
    expect(response.tasks[0]?.resumePrompt).toBe("第一行\n  第二行");
  });

  test("缺省/空串/纯空白不携带字段（旧调度器与默认继续语义兼容）", () => {
    for (const value of [undefined, "", "   ", "\n\t  \n"]) {
      const task = value === undefined ? baseTask : { ...baseTask, resumePrompt: value };
      const response = parsePollResponse(pollBody(task));
      expect("resumePrompt" in (response.tasks[0] as object)).toBe(false);
    }
  });

  test("无 resumeSessionId 时字段仍按同一规则解析并携带", () => {
    const response = parsePollResponse(pollBody({ ...baseTask, resumePrompt: "提示" }));
    expect(response.tasks[0]?.resumeSessionId).toBeUndefined();
    expect(response.tasks[0]?.resumePrompt).toBe("提示");
  });

  test("非字符串 → protocol_error（固定消息）", () => {
    for (const bad of [null, 1, true, {}, []]) {
      let caught: unknown;
      try {
        parsePollResponse(pollBody({ ...baseTask, resumePrompt: bad }));
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(GatewayError);
      expect((caught as GatewayError).code).toBe("protocol_error");
      expect((caught as GatewayError).message).toBe("调度器响应字段非法：resumePrompt");
    }
  });

  test("trim 后 UTF-8 字节上限 16384：边界通过，超 1 字节拒绝（含多字节字符与外围空白）", () => {
    const exact = "a".repeat(16384);
    const accepted = parsePollResponse(pollBody({ ...baseTask, resumePrompt: `  ${exact}  ` }));
    expect(accepted.tasks[0]?.resumePrompt).toBe(exact);

    const tooLong = "a".repeat(16385);
    expect(() => parsePollResponse(pollBody({ ...baseTask, resumePrompt: tooLong }))).toThrow(GatewayError);

    const unicodeOk = "你".repeat(5461); // 16383 字节
    expect(parsePollResponse(pollBody({ ...baseTask, resumePrompt: unicodeOk })).tasks[0]?.resumePrompt).toBe(unicodeOk);
    const unicodeTooLong = "你".repeat(5462); // 16386 字节
    let caught: unknown;
    try {
      parsePollResponse(pollBody({ ...baseTask, resumePrompt: unicodeTooLong }));
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(GatewayError);
    expect((caught as GatewayError).code).toBe("protocol_error");
    expect((caught as GatewayError).message).toContain("resumePrompt");
  });
});

describe("EXE-06 初始资料解析", () => {
  const runId = "run-1";
  const sha = "a".repeat(64);
  const item = (overrides: Record<string, unknown> = {}) => ({
    inputId: "in-1",
    name: "01-界面截图.png",
    mediaType: "image/png",
    sizeBytes: 3,
    sha256: sha,
    downloadPath: `/runs/${runId}/inputs/in-1`,
    ...overrides,
  });

  test("合法列表逐字段透传", () => {
    const refs = parseRunInputs({ items: [item()] }, runId);
    expect(refs).toEqual([
      {
        inputId: "in-1",
        name: "01-界面截图.png",
        mediaType: "image/png",
        sizeBytes: 3,
        sha256: sha,
        downloadPath: `/runs/${runId}/inputs/in-1`,
      },
    ]);
  });

  test("空列表合法", () => {
    expect(parseRunInputs({ items: [] }, runId)).toEqual([]);
  });

  test("7 类媒体类型闭集全部接受（4 图片 + md/zip/octet-stream）", () => {
    const mediaTypes = [
      "image/png",
      "image/jpeg",
      "image/webp",
      "image/gif",
      "text/markdown",
      "application/zip",
      "application/octet-stream",
    ] as const;
    const refs = parseRunInputs(
      { items: mediaTypes.map((mediaType, index) => item({ inputId: `in-${index}`, mediaType, downloadPath: `/runs/${runId}/inputs/in-${index}` })) },
      runId,
    );
    expect(refs.map((ref) => ref.mediaType)).toEqual([...mediaTypes]);
  });

  test("未知、空值、大小写或带参数/相似前缀的 mediaType：protocol_error（严格拒绝）", () => {
    for (const bad of [
      "",
      "application/pdf",
      "image/svg+xml",
      "IMAGE/PNG",
      "image/png; charset=utf-8",
      "text/markdown; charset=utf-8",
      "application/x-zip-compressed",
      "text/plain",
    ]) {
      let caught: unknown;
      try {
        parseRunInputs({ items: [item({ mediaType: bad })] }, runId);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(GatewayError);
      expect((caught as GatewayError).code).toBe("protocol_error");
      expect((caught as GatewayError).message).toBe(`初始资料类型不受支持：${bad}`);
    }
  });

  test("mediaType 缺失或非字符串：protocol_error（同一拒绝文案）", () => {
    for (const bad of [undefined, null, 1, {}]) {
      let caught: unknown;
      try {
        parseRunInputs({ items: [item({ mediaType: bad })] }, runId);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(GatewayError);
      expect((caught as GatewayError).code).toBe("protocol_error");
      expect((caught as GatewayError).message.startsWith("初始资料类型不受支持：")).toBe(true);
    }
  });

  test("downloadPath 指向别的 run 或别的 input：protocol_error", () => {
    expect(() => parseRunInputs({ items: [item({ downloadPath: "/runs/other/inputs/in-1" })] }, runId)).toThrow(
      /不匹配/,
    );
    expect(() => parseRunInputs({ items: [item({ downloadPath: `/runs/${runId}/inputs/in-9` })] }, runId)).toThrow(
      /不匹配/,
    );
  });

  test("非法类型、摘要、大小：protocol_error", () => {
    expect(() => parseRunInputs({ items: [item({ mediaType: "application/pdf" })] }, runId)).toThrow(
      /类型不受支持/,
    );
    expect(() => parseRunInputs({ items: [item({ sha256: "ABC" })] }, runId)).toThrow(/摘要非法/);
    expect(() => parseRunInputs({ items: [item({ sizeBytes: 0 })] }, runId)).toThrow(/大小非法/);
    expect(() => parseRunInputs({ items: [item({ sizeBytes: 1.5 })] }, runId)).toThrow(/大小非法/);
  });

  test("下载路径拒绝穿越、绝对 URL 与多余路径段", () => {
    expect(() => assertInputDownloadPath("/runs/r/inputs/../../etc/passwd")).toThrow(/下载路径非法/);
    expect(() => assertInputDownloadPath("http://evil.example/runs/r/inputs/i")).toThrow(/下载路径非法/);
    expect(() => assertInputDownloadPath("/runs/r/inputs/i/extra")).toThrow(/下载路径非法/);
    expect(() => assertInputDownloadPath("/skill-packages/p")).toThrow(/下载路径非法/);
    expect(() => assertInputDownloadPath("/runs/r/inputs/i", { runId: "r", inputId: "i" })).not.toThrow();
    expect(() => assertInputDownloadPath("/runs/r/inputs/i", { inputId: "x" })).toThrow(/不匹配/);
  });
});
