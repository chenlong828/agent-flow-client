import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StubScheduler } from "../support/stub-scheduler.ts";
import type { ExecutorRunInput, TaskRequest } from "../../src/components/executor/types.ts";

const fakeAcp = join(import.meta.dir, "../fixtures/fake-acp.mjs");
const repoRoot = join(import.meta.dir, "../..");

function task(id: string, prompt: string, container: string): TaskRequest {
  return {
    taskId: id,
    instanceId: "01930000-0000-7000-8000-000000000801",
    nodeId: `n-${id}`,
    attempt: 1,
    prompt,
    workspacePath: container,
    taskSpacePath: join(container, ".agent-flow", "task", id),
    timeoutMs: 30_000,
    skillSet: { digest: "sha256:empty", packages: [] },
  };
}

async function fixture(
  options: {
    workspace?: boolean;
    protocol?: string;
    sessionLogLimit?: number;
    token?: string | null;
    clientId?: string;
    observability?: string;
    runInputs?: { inputId: string; name: string; mediaType?: ExecutorRunInput["mediaType"]; bytes: Uint8Array }[];
  } = {},
) {
  const runDir = await mkdtemp(join(tmpdir(), "afc-v3-serve-"));
  const container = join(runDir, "workspace");
  if (options.workspace !== false) await mkdir(container, { recursive: true });
  const token = options.token === undefined ? "stub-token" : options.token;
  const stub = new StubScheduler({ token });
  stub.setProtocol(options.protocol ?? "3");
  if (options.sessionLogLimit !== undefined) stub.setSessionLogLimit(options.sessionLogLimit);
  await writeFile(
    join(runDir, ".config"),
    `[acp]\ndsh_home = "${join(runDir, "dsh-home")}"\npermission = "allow"\n[state]\nroot = "${join(runDir, "state")}"\n[logging]\nlevel = "error"\n[capacity]\nmax_concurrent = 2\n[scheduler]\nurl = "${stub.url}"\n${token === null ? "" : `token = "${token}"\n`}${options.clientId === undefined ? "" : `client_id = "${options.clientId}"\n`}${options.observability ?? ""}`,
  );
  const item = task("01930000-0000-7000-8000-000000000811", "NODE-V3", container);
  if (options.runInputs !== undefined) {
    stub.setRunInputs("run-v3", options.runInputs);
    item.runId = "run-v3";
  }
  stub.enqueueTask(item);
  const env = { ...process.env, DSH_BIN: fakeAcp, AF_NODE_BIN: process.execPath, HUNDSUN_PUBLIC_API_KEY: "k" } as Record<string, string>;
  delete (env as Record<string, string | undefined>).DSH_HOME;
  const child = Bun.spawn(
    [process.execPath, "src/cli.ts", "serve", "--config", join(runDir, ".config"), "--state-root", join(runDir, "state")],
    { cwd: repoRoot, env, stdout: "pipe", stderr: "pipe" },
  );
  return { runDir, container, stub, task: item, child };
}

async function waitFor(predicate: () => boolean, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) await Bun.sleep(25);
}

describe("v3 serve：task-space / 日志 / 归档", () => {
  test("正常任务：建 task-space（不写内容）、日志先于结果", async () => {
    const { container, stub, task, child } = await fixture();
    await waitFor(() => stub.results().length >= 1);
    const result = stub.results()[0]!;
    expect(result.status).toBe("succeeded");
    const space = task.taskSpacePath;
    expect(existsSync(space)).toBe(true);
    expect(existsSync(join(space, "intent.md"))).toBe(false);
    expect(stub.sessionLog(task.taskId, 1)).not.toBeNull();
    const poll = stub.requests.find((request) => request.path.endsWith("/poll"));
    expect(poll?.headers["x-executor-protocol"]).toBe("3");
    stub.setStop(true);
    expect(await child.exited).toBe(0);
    stub.server.stop(true);
  }, 40_000);

  test("早失败（工作区不存在）：上传 0 行空日志后仍可结算", async () => {
    const { stub, task, child } = await fixture({ workspace: false });
    await waitFor(() => stub.results().length >= 1);
    const result = stub.results()[0]!;
    expect(result.status).toBe("failed");
    expect(result.error?.class).toBe("workspace");
    expect(stub.sessionLog(task.taskId, 1)).not.toBeNull();
    stub.setStop(true);
    expect(await child.exited).toBe(0);
    stub.server.stop(true);
  }, 40_000);

  test("日志 413：传空日志并报 failed(session_log_too_large)", async () => {
    const { stub, task, child } = await fixture({ sessionLogLimit: 100 });
    await waitFor(() => stub.results().length >= 1);
    const result = stub.results()[0]!;
    expect(result.status).toBe("failed");
    expect(result.error).toMatchObject({ code: "session_log_too_large", class: "runtime" });
    expect(stub.sessionLog(task.taskId, 1)).not.toBeNull();
    stub.setStop(true);
    expect(await child.exited).toBe(0);
    stub.server.stop(true);
  }, 40_000);

  test("归档：后台打包上传，下一轮 poll 回报 archivedRuns，本地目录保留", async () => {
    const { container, stub, task, child } = await fixture();
    await waitFor(() => stub.results().length >= 1);
    const runId = "01930000-0000-7000-8000-000000000899";
    const space = join(container, ".agent-flow", "task", runId);
    await mkdir(space, { recursive: true });
    await writeFile(join(space, "note.md"), "evidence\n");
    stub.requestArchive({ runId, instanceId: task.instanceId, workspacePath: container, taskSpacePath: space });
    await waitFor(() => stub.archive(runId) !== null);
    expect(stub.archive(runId)).not.toBeNull();
    await waitFor(() => stub.requests.some((request) => Array.isArray(request.body.archivedRuns) && (request.body.archivedRuns as string[]).includes(runId)));
    const confirm = stub.requests.find((request) => Array.isArray(request.body.archivedRuns) && (request.body.archivedRuns as string[]).includes(runId));
    expect(confirm?.body.archivedRuns).toContain(runId);
    expect(existsSync(space)).toBe(true);
    stub.setStop(true);
    expect(await child.exited).toBe(0);
    stub.server.stop(true);
  }, 40_000);

  test("TC-CLT-ENR-1/2 自报身份：无 token 时按 X-Client-Id 全链路执行", async () => {
    const { stub, child } = await fixture({ token: null, clientId: "e2e-node-01" });
    await waitFor(() => stub.results().length >= 1);
    const result = stub.results()[0]!;
    expect(result.status).toBe("succeeded");
    expect(stub.requests.length).toBeGreaterThanOrEqual(3);
    for (const request of stub.requests) {
      expect(request.headers["x-client-id"]).toBe("e2e-node-01");
      expect(request.headers.authorization).toBeUndefined();
    }
    stub.setStop(true);
    expect(await child.exited).toBe(0);
    stub.server.stop(true);
  }, 40_000);

  test("协议 2：被 400 拒绝并以 3 退出", async () => {
    const { stub, child } = await fixture({ protocol: "2" });
    expect(await child.exited).toBe(3);
    stub.server.stop(true);
  }, 30_000);

  test("带 runId 的初始资料：写入 task-space/inputs、只读，poll 声明 run-inputs、图片预览与子代理观测能力", async () => {
    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
    const { stub, task, child } = await fixture({
      runInputs: [{ inputId: "in-1", name: "01-界面截图.png", bytes }],
      observability: "[observability.http]\nport = 0\n",
    });
    await waitFor(() => stub.results().length >= 1);
    expect(stub.results()[0]?.status).toBe("succeeded");
    const file = join(task.taskSpacePath, "inputs", "01-界面截图.png");
    expect(new Uint8Array(await Bun.file(file).arrayBuffer())).toEqual(new Uint8Array(bytes));
    expect((await stat(file)).mode & 0o777).toBe(0o400);
    const poll = stub.requests.find((request) => request.path.endsWith("/poll"));
    expect(poll?.headers["x-executor-capabilities"]).toBe(
      "run-inputs,run-input-attachments,file-preview-images,subagent-observability",
    );
    stub.setStop(true);
    expect(await child.exited).toBe(0);
    stub.server.stop(true);
  }, 40_000);

  test("通用附件：md/zip/octet-stream 按服务端清洗名落盘、保留扩展名/unicode、0400，不执行不解压", async () => {
    const md = new TextEncoder().encode("# 说明\n");
    const zip = new Uint8Array([0x50, 0x4b, 0x03, 0x04, ...new TextEncoder().encode("../escape.txt")]);
    const binary = new Uint8Array([0x00, 0xff, 0x01]);
    const { stub, task, child } = await fixture({
      runInputs: [
        { inputId: "in-md", name: "说明 v2.md", mediaType: "text/markdown", bytes: md },
        { inputId: "in-zip", name: "归档.2026.tar.ZIP", mediaType: "application/zip", bytes: zip },
        { inputId: "in-bin", name: "数据.bin", mediaType: "application/octet-stream", bytes: binary },
      ],
      observability: "[observability.http]\nport = 0\n",
    });
    await waitFor(() => stub.results().length >= 1);
    expect(stub.results()[0]?.status).toBe("succeeded");
    const dir = join(task.taskSpacePath, "inputs");
    const expected: [string, Uint8Array][] = [
      ["说明 v2.md", md],
      ["归档.2026.tar.ZIP", zip],
      ["数据.bin", binary],
    ];
    expect((await readdir(dir)).sort()).toEqual(expected.map(([name]) => name).sort());
    for (const [name, bytes] of expected) {
      const file = join(dir, name);
      expect(new Uint8Array(await Bun.file(file).arrayBuffer())).toEqual(new Uint8Array(bytes));
      expect((await stat(file)).mode & 0o777).toBe(0o400);
    }
    expect(existsSync(join(task.taskSpacePath, "escape.txt"))).toBe(false);
    const poll = stub.requests.find((request) => request.path.endsWith("/poll"));
    expect(poll?.headers["x-executor-capabilities"]).toBe(
      "run-inputs,run-input-attachments,file-preview-images,subagent-observability",
    );
    const downloads = stub.requests
      .filter((request) => request.method === "GET" && request.path.includes("/runs/run-v3/inputs/"))
      .map((request) => request.path);
    expect(downloads.sort()).toEqual([
      "/api/v1/executor/runs/run-v3/inputs/in-bin",
      "/api/v1/executor/runs/run-v3/inputs/in-md",
      "/api/v1/executor/runs/run-v3/inputs/in-zip",
    ]);
    stub.setStop(true);
    expect(await child.exited).toBe(0);
    stub.server.stop(true);
  }, 40_000);

  test("工作区文件面开启且 HTTP 启动后，poll 能力头追加 workspace-files、file-preview-images 与 subagent-observability", async () => {
    const { stub, child } = await fixture({
      observability: "[observability.http]\nport = 0\nworkspace_files_enabled = true\n",
    });
    await waitFor(() => stub.results().length >= 1);
    const poll = stub.requests.find((request) => request.path.endsWith("/poll"));
    expect(poll?.headers["x-executor-capabilities"]).toBe(
      "run-inputs,run-input-attachments,workspace-files,file-preview-images,subagent-observability",
    );
    stub.setStop(true);
    expect(await child.exited).toBe(0);
    stub.server.stop(true);
  }, 40_000);

  test("观测 HTTP 关闭时 poll 不声明 file-preview-images", async () => {
    const { stub, child } = await fixture({
      observability: "[observability.http]\nenabled = false\n",
    });
    await waitFor(() => stub.results().length >= 1);
    const poll = stub.requests.find((request) => request.path.endsWith("/poll"));
    expect(poll?.headers["x-executor-capabilities"]).toBe("run-inputs,run-input-attachments");
    stub.setStop(true);
    expect(await child.exited).toBe(0);
    stub.server.stop(true);
  }, 40_000);
});
