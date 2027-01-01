import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StubScheduler } from "../support/stub-scheduler.ts";
import type { TaskRequest, TaskResult } from "../../src/components/executor/types.ts";

const fakeAcp = join(import.meta.dir, "../fixtures/fake-acp.mjs");
const repoRoot = join(import.meta.dir, "../..");

async function fixture(extraEnv: Record<string, string> = {}) {
  const runDir = await mkdtemp(join(tmpdir(), "afc-resume-prompt-"));
  const container = join(runDir, "workspace");
  await mkdir(container, { recursive: true });
  const promptLog = join(runDir, "prompts.jsonl");
  const resumeLog = join(runDir, "resume.log");
  const stub = new StubScheduler({ token: "stub-token" });
  await writeFile(
    join(runDir, ".config"),
    `[acp]\ndsh_home = "${join(runDir, "dsh-home")}"\npermission = "allow"\n[state]\nroot = "${join(runDir, "state")}"\n[logging]\nlevel = "info"\n[scheduler]\nurl = "${stub.url}"\ntoken = "stub-token"\n`,
  );
  const env = {
    ...process.env,
    DSH_BIN: fakeAcp,
    AF_NODE_BIN: process.execPath,
    FAKE_ACP_RESUME_LOG: resumeLog,
    FAKE_ACP_PROMPT_LOG: promptLog,
    ...extraEnv,
  } as Record<string, string>;
  delete (env as Record<string, string | undefined>).DSH_HOME;
  const child = Bun.spawn(
    [process.execPath, "src/cli.ts", "serve", "--config", join(runDir, ".config")],
    { cwd: repoRoot, env, stdout: "pipe", stderr: "pipe" },
  );
  return { runDir, container, promptLog, resumeLog, stub, child };
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate()) && Date.now() < deadline) await Bun.sleep(25);
}

function task(id: string, container: string, overrides: Partial<TaskRequest> = {}): TaskRequest {
  return {
    taskId: id,
    instanceId: "01930000-0000-7000-8000-0000000009b0",
    nodeId: "design-1",
    attempt: 1,
    prompt: "implement something",
    workspacePath: container,
    taskSpacePath: join(container, ".agent-flow", "task", id),
    timeoutMs: 30_000,
    skillSet: { digest: "sha256:d", packages: [] },
    ...overrides,
  };
}

async function readPromptLog(path: string): Promise<Array<{ sessionId: string; text: string }>> {
  const raw = await readFile(path, "utf8").catch(() => "");
  return raw
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as { sessionId: string; text: string });
}

async function stop(child: { exited: Promise<number> }, stub: StubScheduler): Promise<void> {
  stub.setStop(true);
  expect(await child.exited).toBe(0);
  stub.server.stop(true);
}

describe("REQ-0115 client 续跑提示词端到端（wire → executor → session/prompt）", () => {
  test("非空提示词发送固定模板且不重复原任务提示词；空白/缺省继续原 task.prompt", async () => {
    const { runDir, container, promptLog, resumeLog, stub, child } = await fixture();

    stub.enqueueTask(task("resume-a", container, { prompt: "FIRST" }));
    await waitFor(() => stub.results().length >= 1);
    const first = stub.results()[0] as TaskResult;
    expect(first.status).toBe("succeeded");
    const sessionId = first.sessionId as string;

    stub.enqueueTask(
      task("resume-b", container, {
        attempt: 2,
        prompt: "[专家]\n原任务提示词不得重复",
        resumeSessionId: sessionId,
        resumePrompt: "  补充要求\n第二行  ",
      }),
    );
    await waitFor(() => stub.results().length >= 2);
    const second = stub.results()[1] as TaskResult;
    expect(second.status).toBe("succeeded");
    expect(second.sessionId).toBe(sessionId);

    stub.enqueueTask(
      task("resume-c", container, {
        attempt: 3,
        prompt: "ANSWER: 默认继续",
        resumeSessionId: sessionId,
        resumePrompt: "   \n  ",
      }),
    );
    await waitFor(() => stub.results().length >= 3);
    const third = stub.results()[2] as TaskResult;
    expect(third.status).toBe("succeeded");

    const template = [
      "[agent-flow工作流任务·续跑]",
      `本次任务执行相关记录的 task-space：${join(container, ".agent-flow", "task", "resume-b")}`,
      "[人工续跑提示]",
      "补充要求\n第二行",
    ].join("\n");
    expect(await readPromptLog(promptLog)).toEqual([
      { sessionId, text: "FIRST" },
      { sessionId, text: template },
      { sessionId, text: "ANSWER: 默认继续" },
    ]);
    expect((await readFile(resumeLog, "utf8")).trim().split("\n")).toEqual([sessionId, sessionId]);

    await Bun.sleep(150);
    const clientLog = await readFile(join(runDir, "state", "logs", "client.jsonl"), "utf8");
    // 提示词原文不写入无关运行日志（仅 observation/session 日志与下发 wire）。
    expect(clientLog).not.toContain("补充要求");
    expect(clientLog).not.toContain("[人工续跑提示]");

    await stop(child, stub);
  }, 40_000);
});

describe("REQ-0115 client 外部中断结果端到端（runtime → result → serve 上报）", () => {
  test("截图式 401 网关认证失败上报 failed + runtime + external_gateway_auth_failed", async () => {
    const message =
      'Internal error: turn failed: 401: {"cause":"Full authentication is required to access this resource","code":"authentication_failed","httpStatus":401,"type":"authentication_error"}';
    const { container, stub, child } = await fixture({
      FAKE_ACP_PROMPT_ERROR: JSON.stringify({ code: -32603, message }),
    });
    stub.enqueueTask(task("external-1", container, { prompt: "HELLO" }));
    await waitFor(() => stub.results().length >= 1);
    const result = stub.results()[0] as TaskResult;
    expect(result.status).toBe("failed");
    expect(result.error).toEqual({
      class: "runtime",
      code: "external_gateway_auth_failed",
      message: `-32603: ${message}`,
    });
    expect(typeof result.sessionId).toBe("string");
    await stop(child, stub);
  }, 40_000);

  test("未命中分类清单的 turn failed 400 仍上报 prompt_failed（默认终止）", async () => {
    const message = 'Internal error: turn failed: 400: {"code":"invalid_request_error"}';
    const { container, stub, child } = await fixture({
      FAKE_ACP_PROMPT_ERROR: JSON.stringify({ code: -32603, message }),
    });
    stub.enqueueTask(task("external-400", container, { prompt: "HELLO" }));
    await waitFor(() => stub.results().length >= 1);
    const result = stub.results()[0] as TaskResult;
    expect(result.status).toBe("failed");
    expect(result.error).toEqual({
      class: "runtime",
      code: "prompt_failed",
      message: `-32603: ${message}`,
    });
    await stop(child, stub);
  }, 40_000);

  test("task.prompt 超 1 MiB 仍按既有 payload_too_large 失败（不进入执行）", async () => {
    const { container, promptLog, stub, child } = await fixture();
    stub.enqueueTask(task("too-large", container, { prompt: "a".repeat(1024 * 1024 + 1) }));
    await waitFor(() => stub.results().length >= 1);
    const result = stub.results()[0] as TaskResult;
    expect(result.status).toBe("failed");
    expect(result.error).toEqual({
      class: "scheduler",
      code: "payload_too_large",
      message: "prompt 超过 1048576 字节",
    });
    expect(await readPromptLog(promptLog)).toEqual([]);
    await stop(child, stub);
  }, 40_000);
});
