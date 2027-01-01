import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AcpRuntime } from "../../../src/components/runtime/runtime.ts";
import { RuntimeState } from "../../../src/components/runtime/runtime-state.ts";
import type { InstanceHandle } from "../../../src/components/executor/ports.ts";

const fakeAcp = join(import.meta.dir, "../../../tests/fixtures/fake-acp.mjs");

async function fixture(
  permission: "allow" | "deny" = "allow",
  extraEnv: Record<string, string> = {},
): Promise<{
  runtime: AcpRuntime;
  handle: InstanceHandle;
  cwd: string;
  pidFile: string;
  home: string;
}> {
  const base = await mkdtemp(join(tmpdir(), "afc-runtime-"));
  const cwd = join(base, "container");
  const home = join(base, "home");
  const pidFile = join(base, "child.pid");
  await Bun.write(join(cwd, ".keep"), "");
  const runtime = new AcpRuntime({
    command: { command: process.execPath, args: [fakeAcp] },
    env: { ...process.env, FAKE_ACP_PID_FILE: pidFile, ...extraEnv },
    permission,
  });
  const handle = await runtime.ensureInstance({ instanceId: "i-1", dshHome: home, containerRoot: cwd });
  return { runtime, handle, cwd, pidFile, home };
}

async function alive(pid: number): Promise<boolean> {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("ACP 会话", () => {
  test("建 session、prompt、累积文本与 usage", async () => {
    const { runtime, handle, cwd } = await fixture();
    const session = await runtime.newSession(handle, cwd);
    const outcome = await runtime.prompt(session, "HELLO", { signal: new AbortController().signal, timeoutMs: 5000 });
    expect(outcome.finalText).toContain("OK-HELLO");
    expect(outcome.stopReason).toBe("end_turn");
    expect(outcome.usage).toEqual({ inputTokens: 3, outputTokens: 2 });
    expect(outcome.error).toBeUndefined();
    await runtime.closeSession(session);
    await runtime.shutdownInstance(handle, "graceful");
  });

  test("resumeSession：close 之后续跑同一 session（§5.5 前置）", async () => {
    const { runtime, handle, cwd } = await fixture();
    const session = await runtime.newSession(handle, cwd);
    await runtime.prompt(session, "A", { signal: new AbortController().signal, timeoutMs: 5000 });
    await runtime.closeSession(session);
    const resumed = await runtime.resumeSession(handle, session.sessionId, cwd);
    expect(resumed.sessionId).toBe(session.sessionId);
    const outcome = await runtime.prompt(resumed, "B", { signal: new AbortController().signal, timeoutMs: 5000 });
    expect(outcome.finalText).toContain("OK-B");
    expect(outcome.error).toBeUndefined();
    await runtime.shutdownInstance(handle, "graceful");
  });

  test("hasActiveSession 只读反映 session 登记与实例连接", async () => {
    const { runtime, handle, cwd } = await fixture();
    expect(runtime.hasActiveSession("missing-session")).toBe(false);
    const session = await runtime.newSession(handle, cwd);
    expect(runtime.hasActiveSession(session.sessionId)).toBe(true);
    await runtime.closeSession(session);
    expect(runtime.hasActiveSession(session.sessionId)).toBe(false);
    const second = await runtime.resumeSession(handle, session.sessionId, cwd);
    expect(runtime.hasActiveSession(second.sessionId)).toBe(true);
    await runtime.shutdownInstance(handle, "force");
    expect(runtime.hasActiveSession(second.sessionId)).toBe(false);
  });

  test("closeSession 幂等（第二次忽略 unknown session）", async () => {
    const { runtime, handle, cwd } = await fixture();
    const session = await runtime.newSession(handle, cwd);
    await runtime.closeSession(session);
    await runtime.closeSession(session);
    await runtime.shutdownInstance(handle, "graceful");
  });

  test("进程崩溃时 prompt 返回 process_exited，重启后可用", async () => {
    const { runtime, handle, cwd } = await fixture();
    const session = await runtime.newSession(handle, cwd);
    const outcome = await runtime.prompt(session, "CRASH", { signal: new AbortController().signal, timeoutMs: 5000 });
    expect(outcome.error?.code).toBe("process_exited");
    expect(outcome.error?.class).toBe("runtime");

    const again = await runtime.ensureInstance({ instanceId: "i-1", dshHome: join(cwd, "..", "home"), containerRoot: cwd });
    const fresh = await runtime.newSession(again, cwd);
    const ok = await runtime.prompt(fresh, "AGAIN", { signal: new AbortController().signal, timeoutMs: 5000 });
    expect(ok.finalText).toContain("OK-AGAIN");
    await runtime.shutdownInstance(again, "graceful");
  });
});

describe("外部可续跑中断分类（REQ-0115）", () => {
  async function promptErrorOutcome(error: { code?: number; message: string; data?: unknown }) {
    const { runtime, handle, cwd } = await fixture("allow", {
      FAKE_ACP_PROMPT_ERROR: JSON.stringify({ code: error.code ?? -32603, message: error.message, ...(error.data === undefined ? {} : { data: error.data }) }),
    });
    const session = await runtime.newSession(handle, cwd);
    const outcome = await runtime.prompt(session, "HELLO", { signal: new AbortController().signal, timeoutMs: 5000 });
    await runtime.shutdownInstance(handle, "force");
    return outcome;
  }

  test("截图式 401 网关认证失败信封 → external_gateway_auth_failed（保留原消息）", async () => {
    const message =
      'Internal error: turn failed: 401: {"cause":"Full authentication is required to access this resource","code":"authentication_failed","httpStatus":401,"message":"Authentication required","type":"authentication_error"}';
    const outcome = await promptErrorOutcome({ message });
    expect(outcome.error).toEqual({
      code: "external_gateway_auth_failed",
      message: `-32603: ${message}`,
      class: "runtime",
    });
  });

  test("结构化 error.data 优先（message 无信封）→ 外部码", async () => {
    const outcome = await promptErrorOutcome({
      message: "Internal error",
      data: { upstream: { httpStatus: 401, code: "authentication_failed", type: "authentication_error" } },
    });
    expect(outcome.error).toEqual({
      code: "external_gateway_auth_failed",
      message: "-32603: Internal error",
      class: "runtime",
    });
  });

  test("403/429/5xx/408 映射 external_gateway_auth_failed 或 external_upstream_unavailable", async () => {
    const cases: Array<[string, string]> = [
      ['Internal error: turn failed: 403: {"type":"permission_error"}', "external_gateway_auth_failed"],
      ['Internal error: turn failed: 429: {"type":"rate_limit_error"}', "external_upstream_unavailable"],
      ['Internal error: turn failed: 503: {"code":"service_unavailable"}', "external_upstream_unavailable"],
      ['Internal error: turn failed: 504: {}', "external_upstream_unavailable"],
      ['Internal error: turn failed: 500: {"code":"api_error"}', "external_upstream_unavailable"],
      ['Internal error: turn failed: 408: {}', "external_upstream_unavailable"],
    ];
    for (const [message, expected] of cases) {
      const outcome = await promptErrorOutcome({ message });
      expect(outcome.error).toEqual({ code: expected, message: `-32603: ${message}`, class: "runtime" });
    }
  });

  test("网络错误信封 → external_network_failed", async () => {
    for (const message of [
      "Internal error: turn failed: fetch failed",
      "Internal error: turn failed: connect ECONNREFUSED 127.0.0.1:443",
      "Internal error: turn failed: request failed: ECONNRESET",
      "Internal error: turn failed: UND_ERR_CONNECT_TIMEOUT",
      "Internal error: turn failed: Network Error",
    ]) {
      const outcome = await promptErrorOutcome({ message });
      expect(outcome.error).toEqual({ code: "external_network_failed", message: `-32603: ${message}`, class: "runtime" });
    }
  });

  test("未命中清单/非法信封/非信封文本保持 prompt_failed（默认终止）", async () => {
    for (const error of [
      { message: 'Internal error: turn failed: 400: {"code":"invalid_request_error"}' },
      { message: "401 unauthorized from tool output" },
      { message: "Internal error: turn failed: 401: {not-json" },
      { message: 'Internal error: turn failed: 401: {"httpStatus":500,"code":"authentication_failed"}' },
      { message: "Internal error", data: { httpStatus: "401", code: 401 } },
      { message: "unknown upstream problem" },
    ]) {
      const outcome = await promptErrorOutcome(error);
      expect(outcome.error).toEqual({
        code: "prompt_failed",
        message: `-32603: ${error.message}`,
        class: "runtime",
      });
    }
  });

  test("session/new 错误不归外部可续跑（来源限制）", async () => {
    const externalMessage = 'Internal error: turn failed: 401: {"code":"authentication_failed","httpStatus":401}';
    const { runtime, handle, cwd } = await fixture("allow", {
      FAKE_ACP_NEW_SESSION_ERROR: JSON.stringify({
        code: -32603,
        message: externalMessage,
        data: { upstream: { httpStatus: 401, code: "authentication_failed" } },
      }),
    });
    const caught = (await runtime.newSession(handle, cwd).catch((error: unknown) => error)) as {
      code?: string;
      message?: string;
    };
    expect(caught.code).toBe("prompt_failed");
    expect(caught.message).toBe(`-32603: ${externalMessage}`);
    await runtime.shutdownInstance(handle, "force");
  });
});

describe("取消与超时", () => {
  test("cancel 立即结束 prompt 并回收进程组与子进程", async () => {
    const { runtime, handle, cwd, pidFile } = await fixture();
    const session = await runtime.newSession(handle, cwd);
    const pending = runtime.prompt(session, "SLOW", { signal: new AbortController().signal, timeoutMs: 30_000 });
    await Bun.sleep(100);
    const childPid = Number((await readFile(pidFile, "utf8")).trim());
    expect(await alive(childPid)).toBe(true);

    await runtime.cancel(session);
    const outcome = await pending;
    expect(outcome.error?.code).toBe("cancelled");
    expect(await alive(handle.pid)).toBe(false);
    expect(await alive(childPid)).toBe(false);
  });

  test("prompt 超时返回 timeout 并回收进程", async () => {
    const { runtime, handle, cwd } = await fixture();
    const session = await runtime.newSession(handle, cwd);
    const started = Date.now();
    const outcome = await runtime.prompt(session, "SLOW", { signal: new AbortController().signal, timeoutMs: 150 });
    expect(outcome.error?.code).toBe("timeout");
    expect(Date.now() - started).toBeLessThan(3000);
    expect(await alive(handle.pid)).toBe(false);
  });
});

describe("权限策略", () => {
  test("allow 选择 allow_once，deny 返回 cancelled", async () => {
    for (const [permission, expected] of [["allow", "ALLOWED"], ["deny", "DENIED"]] as const) {
      const { runtime, handle, cwd } = await fixture(permission);
      const session = await runtime.newSession(handle, cwd);
      const outcome = await runtime.prompt(session, "PERMISSION", { signal: new AbortController().signal, timeoutMs: 5000 });
      expect(outcome.finalText).toContain(expected);
      await runtime.shutdownInstance(handle, "force");
    }
  });
});

describe("resume 失败诊断", () => {
  test("message 带 sessionId / cwd / mcpServers，错误码仍是 protocol_error", async () => {
    const { runtime, handle, cwd } = await fixture();
    const error = (await runtime.resumeSession(handle, "s-missing", cwd, {
      mcpServers: [{ name: "agentflow", command: "/bin/bun", args: ["/srv/x.ts"], env: [] }],
    }).catch((caught: unknown) => caught)) as { code?: string; message?: string };
    expect(error.code).toBe("protocol_error");
    expect(error.message).toContain("sessionId=s-missing");
    expect(error.message).toContain(`cwd=${cwd}`);
    expect(error.message).toContain("mcpServers=1");
    await runtime.shutdownInstance(handle, "graceful");
  });
});

describe("usage_update 归一", () => {
  test("只有 used/size 时为 null；新可选字段按有限非负整数归一", () => {
    const state = new RuntimeState();
    state.addSession({ sessionId: "s-usage", instanceId: "i-1" });
    state.applyNotification("session/update", {
      sessionId: "s-usage",
      update: { sessionUpdate: "usage_update", used: 512, size: 1000000 },
    });
    expect(state.session("s-usage").usage).toBeNull();

    state.applyNotification("session/update", {
      sessionId: "s-usage",
      update: {
        sessionUpdate: "usage_update",
        inputTokens: 3,
        outputTokens: 2,
        cacheReadTokens: 8,
        cacheWriteTokens: 1,
        totalTokens: 14,
      },
    });
    expect(state.session("s-usage").usage).toEqual({
      inputTokens: 3,
      outputTokens: 2,
      cacheReadTokens: 8,
      cacheWriteTokens: 1,
      totalTokens: 14,
    });

    state.applyNotification("session/update", {
      sessionId: "s-usage",
      update: { sessionUpdate: "usage_update", inputTokens: -1, outputTokens: 1.5, used: 1, size: 2 },
    });
    expect(state.session("s-usage").usage).toBeNull();
  });
});
