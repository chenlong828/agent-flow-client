import { describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { VERSION } from "../../../src/version.ts";
import { main } from "../../../src/components/cli/main.ts";
import { loadConfig } from "../../../src/components/cli/config.ts";
import { logInsecureHttpWarning } from "../../../src/components/cli/serve.ts";
import type { Logger } from "../../../src/components/observability/logger.ts";

type Result = { code: number; out: string; err: string };

async function run(argv: string[], options: { runDir?: string; env?: Record<string, string | undefined> } = {}): Promise<Result> {
  const out: string[] = [];
  const err: string[] = [];
  const runDir = options.runDir ?? (await mkdtemp(join(tmpdir(), "afc-cli-")));
  const code = await main(argv, {
    env: options.env ?? {},
    execPath: join(runDir, "agent-flow-client"),
    moduleDir: join(runDir, "src"),
    io: { out: (message) => out.push(message), err: (message) => err.push(message) },
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

describe("cli 命令面", () => {
  test("--version 打印版本", async () => {
    const result = await run(["--version"]);
    expect(result.code).toBe(0);
    expect(result.out).toBe(VERSION);
  });

  test("version --json 输出协议与基线", async () => {
    const result = await run(["version", "--json"]);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.out)).toEqual({
      client: VERSION,
      acpProtocol: 1,
      dshBaseline: "0.2.2-alpha.2",
    });
  });

  test("--help 打印命令", async () => {
    const result = await run(["--help"]);
    expect(result.code).toBe(0);
    expect(result.out).toContain("serve");
    expect(result.out).toContain("doctor");
  });

  test("未知命令返回 2", async () => {
    const result = await run(["nope"]);
    expect(result.code).toBe(2);
    expect(result.err).toContain("未知命令");
  });

  test("未知选项返回 2", async () => {
    const result = await run(["run", "--nope", "x"]);
    expect(result.code).toBe(2);
    expect(result.err).toContain("未知选项");
  });

  test("serve 缺 scheduler.url 时返回 2 并提示", async () => {
    const result = await run(["serve"]);
    expect(result.code).toBe(2);
    expect(result.err).toContain("[scheduler].url");
  });

  test("run 缺 --request 返回 2", async () => {
    const result = await run(["run"]);
    expect(result.code).toBe(2);
    expect(result.err).toContain("--request");
  });

  test("run 缺 DSH 入口时返回 4 且不产生 stdout 结果", async () => {
    const runDir = await mkdtemp(join(tmpdir(), "afc-run-"));
    const request = {
      taskId: "01930000-0000-7000-8000-000000000001",
      instanceId: "01930000-0000-7000-8000-000000000002",
      nodeId: "01930000-0000-7000-8000-000000000003",
      attempt: 1,
      workspacePath: join(runDir, "workspace"),
      prompt: "Reply with exactly: OK",
      timeoutMs: 60000,
      skillSet: { digest: "sha256:abc", packages: [] },
    };
    const file = join(runDir, "request.json");
    await writeFile(file, JSON.stringify(request));
    const result = await run(["run", "--request", file], { runDir });
    expect(result.code).toBe(4);
    expect(result.err).toContain("DSH 入口");
    expect(result.out).toBe("");
  });

  test("run 请求文件非法返回 2", async () => {
    const runDir = await mkdtemp(join(tmpdir(), "afc-run-"));
    const file = join(runDir, "request.json");
    await writeFile(file, JSON.stringify({ taskId: "x" }));
    const result = await run(["run", "--request", file], { runDir });
    expect(result.code).toBe(2);
    expect(result.err).toContain("请求文件错误");
  });

  test("doctor 全部可判定项通过时退出 0", async () => {
    const runDir = await mkdtemp(join(tmpdir(), "afc-doc-"));
    const bin = join(runDir, "fake-dsh");
    await writeFile(bin, "#!/bin/sh\necho 0.2.2-alpha.2\n", { mode: 0o755 });
    const result = await run(["doctor"], {
      runDir,
      env: { DSH_BIN: bin, HUNDSUN_PUBLIC_API_KEY: "test-key" },
    });
    expect(result.code).toBe(0);
    expect(result.out).toContain("[PASS] config.dsh_home");
    expect(result.out).toContain("[PASS] auth.credentials");
    expect(result.out).toContain("[PASS] dsh.version");
    expect(result.out).toContain("scheduler.connectivity");
  });

  test("doctor --workspace 识别超项目形态并告警未初始化子模块", async () => {
    const runDir = await mkdtemp(join(tmpdir(), "afc-doc-"));
    const bin = join(runDir, "fake-dsh");
    await writeFile(bin, "#!/bin/sh\necho 0.2.2-alpha.2\n", { mode: 0o755 });
    const workspace = join(runDir, "workspace");
    await mkdir(join(workspace, ".git"), { recursive: true });
    await writeFile(join(workspace, ".gitmodules"), `[submodule "uumail"]\n\tpath = uumail\n`);
    await mkdir(join(workspace, "uumail"));
    const result = await run(["doctor", "--workspace", workspace], {
      runDir,
      env: { DSH_BIN: bin, HUNDSUN_PUBLIC_API_KEY: "test-key" },
    });
    expect(result.code).toBe(0);
    expect(result.out).toContain("[PASS] workspace.container");
    expect(result.out).toContain("layout=superproject");
    expect(result.out).toContain("[WARN] workspace.submodules");
    expect(result.out).toContain("子模块未初始化：uumail（目录为空）");
  });

  test("doctor 报告自报身份的取值、来源与开发期提示", async () => {
    const runDir = await mkdtemp(join(tmpdir(), "afc-doc-"));
    const bin = join(runDir, "fake-dsh");
    await writeFile(bin, "#!/bin/sh\necho 0.2.2-alpha.2\n", { mode: 0o755 });
    const result = await run(["doctor"], {
      runDir,
      env: { DSH_BIN: bin, HUNDSUN_PUBLIC_API_KEY: "test-key", AF_CLIENT_ID: "dev-node-01" },
    });
    expect(result.code).toBe(0);
    expect(result.out).toContain("[PASS] scheduler.client_id");
    expect(result.out).toContain("dev-node-01（来源 env）");
    expect(result.out).toContain("[WARN] scheduler.identity");
    expect(result.out).toContain("X-Client-Id 自报身份");

    await writeFile(
      join(runDir, ".config"),
      `[scheduler]\nurl = "https://sched.example.com"\ntoken = "t"\nclient_id = "node-7"\n`,
    );
    const withToken = await run(["doctor"], {
      runDir,
      env: { DSH_BIN: bin, HUNDSUN_PUBLIC_API_KEY: "test-key" },
    });
    expect(withToken.out).toContain("[PASS] scheduler.client_id");
    expect(withToken.out).toContain("node-7（来源 config）");
    expect(withToken.out).toContain("[PASS] scheduler.identity");
  });

  test("doctor --json 只输出 JSON 报告", async () => {
    const runDir = await mkdtemp(join(tmpdir(), "afc-doc-"));
    const bin = join(runDir, "fake-dsh");
    await writeFile(bin, "#!/bin/sh\necho 0.2.2-alpha.2\n", { mode: 0o755 });
    const result = await run(["doctor", "--json"], {
      runDir,
      env: { DSH_BIN: bin, HUNDSUN_PUBLIC_API_KEY: "test-key" },
    });
    expect(result.code).toBe(0);
    const lines = result.out.split("\n");
    const start = lines.findIndex((line) => line.startsWith("{"));
    const report = JSON.parse(lines.slice(start).join("\n"));
    expect(report.summary.fail).toBe(0);
    expect(report.checks.some((check: { id: string }) => check.id === "dsh.binary")).toBe(true);
  });

  test("doctor 缺 DSH 返回 4", async () => {
    const runDir = await mkdtemp(join(tmpdir(), "afc-doc-"));
    const result = await run(["doctor"], {
      runDir,
      env: { DSH_BIN: join(runDir, "missing"), HUNDSUN_PUBLIC_API_KEY: "test-key" },
    });
    expect(result.code).toBe(4);
    expect(result.out).toContain("[FAIL] dsh.binary");
  });

  test("doctor 缺凭据返回 3", async () => {
    const runDir = await mkdtemp(join(tmpdir(), "afc-doc-"));
    const bin = join(runDir, "fake-dsh");
    await writeFile(bin, "#!/bin/sh\necho 0.2.2-alpha.2\n", { mode: 0o755 });
    const result = await run(["doctor"], { runDir, env: { DSH_BIN: bin } });
    expect(result.code).toBe(3);
    expect(result.out).toContain("[FAIL] auth.credentials");
  });
});

describe("受控内网 HTTP 的 doctor 与 serve 告警", () => {
  test("serve 启动告警：非 loopback 明文 HTTP 输出一条 warn 且不含 token；loopback 不告警", async () => {
    const runDir = await mkdtemp(join(tmpdir(), "afc-warn-"));
    const homeDir = join(runDir, "home");
    await mkdir(homeDir, { recursive: true });
    await writeFile(
      join(runDir, ".config"),
      `[scheduler]\nurl = "http://10.20.43.132:3101"\ntoken = "node-token"\nallow_insecure_http = true\n`,
    );
    const config = await loadConfig({ runDir, env: {}, homeDir, hostname: "gpu-dev-01" });
    const records: Array<{ level: string; event: string; msg?: string }> = [];
    const logger: Logger = { log: (record) => records.push(record), child: () => logger };
    logInsecureHttpWarning(logger, config);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ level: "warn", event: "scheduler.insecure_http" });
    expect(records[0]?.msg).toContain("http://10.20.43.132:3101");
    expect(records[0]?.msg).toContain("受控内网");
    expect(records[0]?.msg).not.toContain("node-token");

    await writeFile(join(runDir, ".config"), `[scheduler]\nurl = "http://127.0.0.1:3101"\n`);
    const loopback = await loadConfig({ runDir, env: {}, homeDir, hostname: "gpu-dev-01" });
    logInsecureHttpWarning(logger, loopback);
    expect(records).toHaveLength(1);
  });

  test("doctor 非 loopback 明文 HTTP 输出 warn 且退出码不变", async () => {
    const runDir = await mkdtemp(join(tmpdir(), "afc-doc-insecure-"));
    const bin = join(runDir, "fake-dsh");
    await writeFile(bin, "#!/bin/sh\necho 0.2.2-alpha.2\n", { mode: 0o755 });
    await writeFile(
      join(runDir, ".config"),
      `[scheduler]\nurl = "http://10.20.43.132:3101"\ntoken = "node-token"\nallow_insecure_http = true\n`,
    );
    const env = { DSH_BIN: bin, HUNDSUN_PUBLIC_API_KEY: "test-key" };
    const result = await run(["doctor"], { runDir, env });
    expect(result.code).toBe(0);
    expect(result.out).toContain("[WARN] scheduler.insecure_http");
    expect(result.out).toContain("http://10.20.43.132:3101");
    expect(result.out).toContain("受控内网");
    expect(result.out).not.toContain("node-token");
    expect(result.out).toContain("[PASS] scheduler.token");
    expect(result.out).toContain("[PASS] scheduler.identity");

    const json = await run(["doctor", "--json"], { runDir, env });
    expect(json.code).toBe(0);
    const lines = json.out.split("\n");
    const report = JSON.parse(lines.slice(lines.findIndex((line) => line.startsWith("{"))).join("\n"));
    const check = report.checks.find((item: { id: string }) => item.id === "scheduler.insecure_http");
    expect(check).toMatchObject({ status: "warn", title: "调度器明文 HTTP" });
    expect(check.detail).toContain("Bearer/token 明文传输");
    expect(report.exitCode).toBe(0);
  });

  test("doctor scheduler.insecure_http：未开启或开关开启但沿用 HTTPS 均为 pass", async () => {
    const runDir = await mkdtemp(join(tmpdir(), "afc-doc-insecure-"));
    const bin = join(runDir, "fake-dsh");
    await writeFile(bin, "#!/bin/sh\necho 0.2.2-alpha.2\n", { mode: 0o755 });
    const env = { DSH_BIN: bin, HUNDSUN_PUBLIC_API_KEY: "test-key" };
    const plain = await run(["doctor"], { runDir, env });
    expect(plain.code).toBe(0);
    expect(plain.out).toContain("[PASS] scheduler.insecure_http");
    expect(plain.out).toContain("未开启");

    await writeFile(
      join(runDir, ".config"),
      `[scheduler]\nurl = "https://sched.example.com"\ntoken = "t"\nallow_insecure_http = true\n`,
    );
    const notApplicable = await run(["doctor"], { runDir, env });
    expect(notApplicable.code).toBe(0);
    expect(notApplicable.out).toContain("[PASS] scheduler.insecure_http");
    expect(notApplicable.out).toContain("当前 URL 不适用");
  });
});
