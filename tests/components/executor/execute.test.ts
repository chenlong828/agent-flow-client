import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeExecutor } from "../../../src/components/executor/executor.ts";
import { MAX_RESUME_PROMPT_BYTES, parseResumePromptField, promptForTask } from "../../../src/components/executor/resume-prompt.ts";
import type { ObservationPort } from "../../../src/components/executor/ports.ts";
import type { ExecutorRunInput, TaskRequest } from "../../../src/components/executor/types.ts";
import { WorkspaceError } from "../../../src/components/workspace/errors.ts";
import { FileWorkspace } from "../../../src/components/workspace/workspace.ts";
import { FakeAssets, FakeRunInputs, FakeRuntime, FakeSessionLogs, FakeWorkspace, MemoryJournal } from "./fakes.ts";

function task(overrides: Partial<TaskRequest> = {}): TaskRequest {
  return {
    taskId: "task-1",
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

class CapturingObservation implements ObservationPort {
  prompts: Array<{ attemptId: string; sessionId: string; text: string }> = [];
  async startAttempt(): Promise<string | null> {
    return "attempt-1";
  }
  async session(): Promise<void> {}
  async prompt(attemptId: string, sessionId: string, text: string): Promise<void> {
    this.prompts.push({ attemptId, sessionId, text });
  }
  async observe(): Promise<void> {}
  async permission(): Promise<void> {}
  async settle(): Promise<void> {}
  async archive(): Promise<void> {}
}

function setup(options: { runInputs?: FakeRunInputs; observation?: ObservationPort } = {}) {
  const journal = new MemoryJournal();
  const runtime = new FakeRuntime();
  const workspace = new FakeWorkspace();
  const assets = new FakeAssets();
  const sessionLogs = new FakeSessionLogs();
  const executor = new NodeExecutor({
    runtime,
    workspace,
    assets,
    sessionLogs,
    journal,
    dshHome: "/tmp/afc-home",
    maxResultBytes: 1024,
    now: () => new Date("2026-11-10T00:00:00.000Z"),
    ...(options.runInputs === undefined ? {} : { runInputs: options.runInputs }),
    ...(options.observation === undefined ? {} : { observation: options.observation }),
  });
  return { journal, runtime, assets, workspace, sessionLogs, runInputs: options.runInputs, observation: options.observation, executor };
}

const signal = () => new AbortController().signal;

describe("v2 任务执行", () => {
  test("received → running → settled；技能集来自任务", async () => {
    const { journal, runtime, assets, executor } = setup();
    const result = await executor.executeTask(task(), { signal: signal() });
    expect(result.status).toBe("succeeded");
    expect(result.taskId).toBe("task-1");
    expect(result.attempt).toBe(1);
    expect(journal.states).toEqual(["received", "running", "settled"]);
    expect(runtime.prompts).toEqual(["HELLO"]);
    expect(assets.installed).toEqual(["sha256:d"]);
    expect(runtime.closed).toEqual(["s-1"]);
  });

  test("v3：先建 task-space、再执行；原始事件落会话日志", async () => {
    const { workspace, sessionLogs, executor } = setup();
    await executor.executeTask(task(), { signal: signal() });
    expect(workspace.taskSpaces).toEqual(["/tmp/afc-v2-container/.agent-flow/task/task-1"]);
    expect(sessionLogs.lines).toHaveLength(1);
    expect(JSON.parse(sessionLogs.lines[0] as string)).toMatchObject({ method: "session/update" });
  });

  test("同 taskId 并发只执行一次；不同 taskId 可并发", async () => {
    const { runtime, executor } = setup();
    runtime.behavior = "hang";
    const first = executor.executeTask(task({ taskId: "a-1" }), { signal: signal() });
    const duplicate = executor.executeTask(task({ taskId: "a-1" }), { signal: signal() });
    const other = executor.executeTask(task({ taskId: "a-2" }), { signal: signal() });
    await Bun.sleep(20);
    expect(runtime.prompts).toHaveLength(2);
    await executor.cancelAll();
    await Promise.all([first, duplicate, other]);
  });

  test("技能安装失败不 prompt，结果 asset 类", async () => {
    const { runtime, assets, journal, executor } = setup();
    assets.failWith = { code: "invalid_skill_format", message: "bad" };
    const result = await executor.executeTask(task(), { signal: signal() });
    expect(runtime.prompts).toHaveLength(0);
    expect(result.status).toBe("failed");
    expect(result.error).toMatchObject({ class: "asset", code: "invalid_skill_format" });
    expect(journal.states.at(-1)).toBe("settled");
  });

  test("超时结果 status=timeout", async () => {
    const { runtime, executor } = setup();
    runtime.behavior = "timeout";
    const result = await executor.executeTask(task(), { signal: signal() });
    expect(result.status).toBe("timeout");
    expect(result.error?.class).toBe("timeout");
  });

  test("取消把任务结算为 cancelled", async () => {
    const { runtime, executor } = setup();
    runtime.behavior = "hang";
    const pending = executor.executeTask(task(), { signal: signal() });
    await Bun.sleep(10);
    await executor.cancelInstance("instance-1");
    const result = await pending;
    expect(result.status).toBe("cancelled");
    expect(runtime.cancelled).toHaveLength(1);
  });

  test("结果超 maxResultBytes 截断且可解析", async () => {
    const { runtime, executor } = setup();
    runtime.finalText = "x".repeat(2000);
    const result = await executor.executeTask(task(), { signal: signal() });
    expect(result.truncated).toBe(true);
    expect(Buffer.byteLength(result.message, "utf8")).toBeLessThanOrEqual(1024);
    expect(result.message.endsWith("…[truncated]")).toBe(true);
  });
});


describe("续跑提示词与最终 prompt（REQ-0115 §5.3）", () => {
  test("parseResumePromptField：缺省/空/空白/类型/字节上限", () => {
    expect(parseResumePromptField(undefined)).toEqual({ kind: "absent" });
    expect(parseResumePromptField("")).toEqual({ kind: "absent" });
    expect(parseResumePromptField("  \n\t ")).toEqual({ kind: "absent" });
    expect(parseResumePromptField("  补充\n第二行  ")).toEqual({ kind: "present", value: "补充\n第二行" });
    for (const bad of [null, 1, true, {}, []]) expect(parseResumePromptField(bad)).toEqual({ kind: "invalid_type" });
    expect(parseResumePromptField("a".repeat(MAX_RESUME_PROMPT_BYTES))).toEqual({
      kind: "present",
      value: "a".repeat(MAX_RESUME_PROMPT_BYTES),
    });
    expect(parseResumePromptField("a".repeat(MAX_RESUME_PROMPT_BYTES + 1))).toEqual({ kind: "too_large" });
    // trim 在前：外围空白不计入字节上限；多字节按 UTF-8 计。
    expect(parseResumePromptField(`  ${"你".repeat(5461)}a  `)).toEqual({
      kind: "present",
      value: `${"你".repeat(5461)}a`,
    });
    expect(parseResumePromptField("你".repeat(5462))).toEqual({ kind: "too_large" });
  });

  test("promptForTask：续跑同一 session 且有非空提示词 → 固定模板（不含专家块/原任务提示词）", () => {
    const template = [
      "[agent-flow工作流任务·续跑]",
      "本次任务执行相关记录的 task-space：/tmp/ws/.agent-flow/task/t-1",
      "[人工续跑提示]",
      "继续推进；先检查已有产物",
    ].join("\n");
    const finalPrompt = promptForTask(
      task({
        taskSpacePath: "/tmp/ws/.agent-flow/task/t-1",
        prompt: "[专家]\n原任务提示词与初始资料不得重复",
        resumeSessionId: "s-old",
        resumePrompt: "继续推进；先检查已有产物",
      }),
    );
    expect(finalPrompt).toBe(template);
    expect(finalPrompt).not.toContain("[专家]");
    expect(finalPrompt).not.toContain("原任务提示词");
    expect(finalPrompt.endsWith("\n")).toBe(false);
  });

  test("promptForTask：空白提示词、无提示词、无 resumeSessionId 一律原样 task.prompt", () => {
    const original = "[专家]\n原任务提示词";
    expect(promptForTask(task({ prompt: original }))).toBe(original);
    expect(promptForTask(task({ prompt: original, resumeSessionId: "s-old" }))).toBe(original);
    expect(promptForTask(task({ prompt: original, resumeSessionId: "s-old", resumePrompt: "  \n " }))).toBe(original);
    expect(promptForTask(task({ prompt: original, resumePrompt: "人工提示" }))).toBe(original);
  });

  test("executor：续跑同一 session 发送模板 prompt，并记入 observation 实际展示文本", async () => {
    const observation = new CapturingObservation();
    const { runtime, executor } = setup({ observation });
    const template = [
      "[agent-flow工作流任务·续跑]",
      "本次任务执行相关记录的 task-space：/tmp/afc-v2-container/.agent-flow/task/task-1",
      "[人工续跑提示]",
      "补充要求：只改目标文件",
    ].join("\n");
    const result = await executor.executeTask(
      task({ prompt: "[专家]\n原任务提示词", resumeSessionId: "s-old", resumePrompt: "补充要求：只改目标文件" }),
      { signal: signal() },
    );
    expect(result.status).toBe("succeeded");
    expect(runtime.resumed).toEqual(["s-old"]);
    expect(runtime.prompts).toEqual([template]);
    expect(observation.prompts).toEqual([{ attemptId: "attempt-1", sessionId: "s-old", text: template }]);
  });

  test("executor：续跑但提示词空白/缺省 → 仍发送原 task.prompt（既有超时/确认续跑回归）", async () => {
    const { runtime, executor } = setup();
    await executor.executeTask(task({ prompt: "ANSWER: pass", resumeSessionId: "s-old" }), { signal: signal() });
    await executor.executeTask(
      task({ taskId: "task-2", prompt: "ANSWER: keep", resumeSessionId: "s-old", resumePrompt: "   " }),
      { signal: signal() },
    );
    expect(runtime.resumed).toEqual(["s-old", "s-old"]);
    expect(runtime.prompts).toEqual(["ANSWER: pass", "ANSWER: keep"]);
  });
});

describe("初始资料（EXE-06/07）", () => {
  const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
  const ref = (
    inputId: string,
    name: string,
    bytes: Uint8Array,
    mediaType: ExecutorRunInput["mediaType"] = "image/png",
  ): ExecutorRunInput => ({
    inputId,
    name,
    mediaType,
    sizeBytes: bytes.byteLength,
    sha256: sha256(bytes),
    downloadPath: `/runs/run-1/inputs/${inputId}`,
  });
  const runInputsWith = (items: { ref: ExecutorRunInput; bytes: Uint8Array }[]): FakeRunInputs => {
    const port = new FakeRunInputs();
    port.refs = items.map((item) => item.ref);
    for (const item of items) port.bytes.set(item.ref.inputId, item.bytes);
    return port;
  };
  const withRun = (overrides: Partial<TaskRequest> = {}): TaskRequest => task({ runId: "run-1", ...overrides });

  test("无 runId：不拉取、不建 inputs", async () => {
    const port = runInputsWith([{ ref: ref("in-1", "a.png", new Uint8Array([1])), bytes: new Uint8Array([1]) }]);
    const { workspace, executor } = setup({ runInputs: port });
    const result = await executor.executeTask(task(), { signal: signal() });
    expect(result.status).toBe("succeeded");
    expect(port.listCalls).toEqual([]);
    expect(workspace.inputs.dirs).toEqual([]);
  });

  test("空列表：不建 inputs、照常执行", async () => {
    const port = runInputsWith([]);
    const { workspace, runtime, executor } = setup({ runInputs: port });
    const result = await executor.executeTask(withRun(), { signal: signal() });
    expect(result.status).toBe("succeeded");
    expect(port.listCalls).toEqual(["run-1"]);
    expect(workspace.inputs.dirs).toEqual([]);
    expect(runtime.prompts).toEqual(["HELLO"]);
  });

  test("有资料：建 inputs、逐张写入并校验摘要", async () => {
    const one = new Uint8Array([1, 2, 3]);
    const two = new Uint8Array([4, 5]);
    const port = runInputsWith([
      { ref: ref("in-1", "01-界面截图.png", one), bytes: one },
      { ref: ref("in-2", "02.png", two), bytes: two },
    ]);
    const { workspace, runtime, executor } = setup({ runInputs: port });
    const result = await executor.executeTask(withRun(), { signal: signal() });
    expect(result.status).toBe("succeeded");
    expect(workspace.inputs.dirs).toEqual(["/tmp/afc-v2-container/.agent-flow/task/task-1"]);
    expect(workspace.inputs.writes).toEqual([
      { name: "01-界面截图.png", bytes: 3 },
      { name: "02.png", bytes: 2 },
    ]);
    expect(port.downloadCalls).toEqual(["in-1", "in-2"]);
    expect(runtime.prompts).toHaveLength(1);
  });

  test("已存在且大小相同：跳过下载", async () => {
    const bytes = new Uint8Array([1, 2, 3]);
    const port = runInputsWith([{ ref: ref("in-1", "a.png", bytes), bytes }]);
    const { workspace, executor } = setup({ runInputs: port });
    workspace.inputs.files.set("a.png", { size: 3 });
    const result = await executor.executeTask(withRun(), { signal: signal() });
    expect(result.status).toBe("succeeded");
    expect(port.downloadCalls).toEqual([]);
    expect(workspace.inputs.writes).toEqual([]);
  });

  test("摘要不符：failed(asset) input_checksum_mismatch，不写文件", async () => {
    const expected = new Uint8Array([1, 2, 3]);
    const port = runInputsWith([{ ref: ref("in-1", "a.png", expected), bytes: new Uint8Array([9, 9, 9]) }]);
    const { workspace, runtime, executor } = setup({ runInputs: port });
    const result = await executor.executeTask(withRun(), { signal: signal() });
    expect(result.status).toBe("failed");
    expect(result.error).toMatchObject({ code: "input_checksum_mismatch", class: "asset" });
    expect(workspace.inputs.writes).toEqual([]);
    expect(runtime.prompts).toEqual([]);
  });

  test("下载失败：failed(asset) input_fetch_failed，不建 session", async () => {
    const bytes = new Uint8Array([1]);
    const port = runInputsWith([{ ref: ref("in-1", "a.png", bytes), bytes }]);
    port.downloadError = new Error("boom");
    const { runtime, executor } = setup({ runInputs: port });
    const result = await executor.executeTask(withRun(), { signal: signal() });
    expect(result.status).toBe("failed");
    expect(result.error).toMatchObject({ code: "input_fetch_failed", class: "asset" });
    expect(runtime.prompts).toEqual([]);
  });

  test("列表失败：failed(asset) input_fetch_failed", async () => {
    const port = runInputsWith([]);
    port.listError = new Error("503");
    const { executor } = setup({ runInputs: port });
    const result = await executor.executeTask(withRun(), { signal: signal() });
    expect(result.error).toMatchObject({ code: "input_fetch_failed", class: "asset" });
  });

  test("文件名越界（符号链接/异常名）：failed(asset) input_path_invalid", async () => {
    const bytes = new Uint8Array([1]);
    const port = runInputsWith([{ ref: ref("in-1", "evil.png", bytes), bytes }]);
    const { workspace, executor } = setup({ runInputs: port });
    workspace.inputs.symlinkNames.add("evil.png");
    const result = await executor.executeTask(withRun(), { signal: signal() });
    expect(result.error).toMatchObject({ code: "input_path_invalid", class: "asset" });
  });

  test("通用附件：md/zip/octet-stream 接收落盘，保留多后缀/大写扩展/unicode/无扩展名", async () => {
    const md = new TextEncoder().encode("# 说明\n");
    const zip = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]);
    const binary = new Uint8Array([0x00, 0xff, 0x01]);
    const port = runInputsWith([
      { ref: ref("in-md", "说明 v2.md", md, "text/markdown"), bytes: md },
      { ref: ref("in-zip", "归档.2026.tar.ZIP", zip, "application/zip"), bytes: zip },
      { ref: ref("in-octet", "数据.bin", binary, "application/octet-stream"), bytes: binary },
      { ref: ref("in-noext", "README", binary, "application/octet-stream"), bytes: binary },
    ]);
    const { workspace, runtime, executor } = setup({ runInputs: port });
    const result = await executor.executeTask(withRun(), { signal: signal() });
    expect(result.status).toBe("succeeded");
    expect(workspace.inputs.writes).toEqual([
      { name: "说明 v2.md", bytes: md.byteLength },
      { name: "归档.2026.tar.ZIP", bytes: zip.byteLength },
      { name: "数据.bin", bytes: binary.byteLength },
      { name: "README", bytes: binary.byteLength },
    ]);
    expect(port.downloadCalls).toEqual(["in-md", "in-zip", "in-octet", "in-noext"]);
    expect(runtime.prompts).toHaveLength(1);
  });

  test("大小不符：failed(asset) input_checksum_mismatch，不写文件", async () => {
    const expected = new TextEncoder().encode("abc");
    const port = runInputsWith([
      { ref: ref("in-md", "说明.md", expected, "text/markdown"), bytes: new TextEncoder().encode("abcd") },
    ]);
    const { workspace, runtime, executor } = setup({ runInputs: port });
    const result = await executor.executeTask(withRun(), { signal: signal() });
    expect(result.status).toBe("failed");
    expect(result.error).toMatchObject({ code: "input_checksum_mismatch", class: "asset" });
    expect(workspace.inputs.writes).toEqual([]);
    expect(runtime.prompts).toEqual([]);
  });

  test("附件名安全：路径穿越/隐藏名/分隔符/超长名称一律 input_path_invalid，不落盘", async () => {
    const root = await mkdtemp(join(tmpdir(), "afc-exec-inputs-"));
    const workspaceRoot = join(root, "workspace");
    await mkdir(workspaceRoot, { recursive: true });
    const bytes = new TextEncoder().encode("# hi\n");
    const names = ["../evil.md", ".hidden.zip", "sub/evil.zip", "sub\\evil.md", `${workspaceRoot}/abs.zip`, `${"a".repeat(256)}.md`];
    for (const [index, name] of names.entries()) {
      const taskSpacePath = join(workspaceRoot, ".agent-flow", "task", `task-${index}`);
      const port = runInputsWith([{ ref: ref(`in-${index}`, name, bytes, "text/markdown"), bytes }]);
      const executor = new NodeExecutor({
        runtime: new FakeRuntime(),
        workspace: new FileWorkspace(),
        assets: new FakeAssets(),
        sessionLogs: new FakeSessionLogs(),
        journal: new MemoryJournal(),
        dshHome: "/tmp/afc-home",
        maxResultBytes: 1024,
        runInputs: port,
        now: () => new Date("2026-11-10T00:00:00.000Z"),
      });
      const result = await executor.executeTask(
        task({ taskId: `task-${index}`, workspacePath: workspaceRoot, taskSpacePath, runId: "run-1" }),
        { signal: signal() },
      );
      expect(result.status).toBe("failed");
      expect(result.error).toMatchObject({ code: "input_path_invalid", class: "asset" });
    }
    expect(existsSync(join(root, "evil.md"))).toBe(false);
    expect(existsSync(join(workspaceRoot, "evil.md"))).toBe(false);
  });

  test("磁盘/权限错误原样抛出：归 workspace，不伪装成下载失败", async () => {
    const bytes = new Uint8Array([1]);
    const port = runInputsWith([{ ref: ref("in-1", "a.png", bytes), bytes }]);
    const { workspace, executor } = setup({ runInputs: port });
    workspace.inputs.writeError = new WorkspaceError("permission_denied", "只读");
    const result = await executor.executeTask(withRun(), { signal: signal() });
    expect(result.error).toMatchObject({ code: "permission_denied", class: "workspace" });
  });
});
