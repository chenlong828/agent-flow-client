import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StubScheduler } from "../support/stub-scheduler.ts";
import { startHttpProxy, startSocks5, type ProxyStub } from "../support/proxy-stubs.ts";

const fakeAcp = join(import.meta.dir, "../fixtures/fake-acp.mjs");
const repoRoot = join(import.meta.dir, "../..");
const USER = "proxy-user-placeholder";
const PASS = "proxy-pass-placeholder";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    if (cleanup !== undefined) await cleanup();
  }
});

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate()) && Date.now() < deadline) await Bun.sleep(25);
}

describe("TC-CLT-PROXY-29 serve 配置文件代理端到端", () => {
  test("TC-CLT-PROXY-29 子进程 serve 经 SOCKS5/HTTP 代理轮询且 serve.started 脱敏", async () => {
    for (const type of ["socks5", "http"] as const) {
      const stub = new StubScheduler({ token: "stub-token" });
      cleanups.push(() => stub.close());
      const proxyStub: ProxyStub =
        type === "socks5"
          ? await startSocks5({ auth: { username: USER, password: PASS } })
          : await startHttpProxy({ auth: { username: USER, password: PASS } });
      cleanups.push(() => proxyStub.close());
      const stubPort = Number(new URL(stub.url).port);
      const runDir = await mkdtemp(join(tmpdir(), `afc-serve-proxy-${type}-`));
      const configPath = join(runDir, ".config");
      await writeFile(
        configPath,
        `[acp]\ndsh_home = "${join(runDir, "dsh-home")}"\npermission = "deny"\n[state]\nroot = "${join(runDir, "state")}"\n[logging]\nlevel = "info"\n[scheduler]\nurl = "${stub.url}"\ntoken = "stub-token"\nclient_id = "proxy-e2e"\n[scheduler.proxy]\ntype = "${type}"\nhost = "127.0.0.1"\nport = ${proxyStub.port}\nusername = "${USER}"\npassword = "${PASS}"\n[observability.http]\nenabled = false\n`,
      );
      const env = {
        ...process.env,
        DSH_BIN: fakeAcp,
        AF_NODE_BIN: process.execPath,
      } as Record<string, string | undefined>;
      delete env.DSH_HOME;
      const child = Bun.spawn([process.execPath, "src/cli.ts", "serve", "--config", configPath], {
        cwd: repoRoot,
        env,
        stdout: "pipe",
        stderr: "pipe",
      });
      cleanups.push(() => {
        if (child.exitCode === null) child.kill("SIGKILL");
      });

      await waitFor(() => stub.requests.some((request) => request.path === "/api/v1/executor/poll"));
      expect(stub.requests.some((request) => request.path === "/api/v1/executor/poll")).toBe(true);
      expect(stub.requests.every((request) => request.headers.authorization === "Bearer stub-token")).toBe(true);
      expect(stub.requests.every((request) => request.headers["proxy-authorization"] === undefined)).toBe(true);
      expect(proxyStub.rec.proxyConnections > 0).toBe(true);

      if (type === "socks5") {
        const sawTarget = proxyStub.rec.socks.some((entry) =>
          entry.cmds.some((cmd) => cmd.host === "127.0.0.1" && cmd.port === stubPort),
        );
        const sawAuth = proxyStub.rec.socks.some((entry) =>
          entry.auths.some((auth) => auth.user === USER && auth.pass === PASS),
        );
        expect(sawTarget).toBe(true);
        expect(sawAuth).toBe(true);
      } else {
        const expectedBasic = `Basic ${Buffer.from(`${USER}:${PASS}`, "utf8").toString("base64")}`;
        expect(
          proxyStub.rec.proxyRequests.some((item) =>
            item.line.startsWith(`POST http://127.0.0.1:${stubPort}/api/v1/executor/poll`),
          ),
        ).toBe(true);
        expect(proxyStub.rec.proxyRequests.some((item) => item.headers["proxy-authorization"] === expectedBasic)).toBe(
          true,
        );
      }

      stub.setStop(true);
      const exitCode = await Promise.race([child.exited, Bun.sleep(15_000).then(() => -1)]);
      if (exitCode !== 0) {
        const stderr = await new Response(child.stderr).text().catch(() => "");
        console.error(`serve proxy e2e failed (${type}): ${stderr}`);
      }
      expect(exitCode).toBe(0);
      await Bun.sleep(120);
      const log = await readFile(join(runDir, "state", "logs", "client.jsonl"), "utf8");
      const records = log
        .split("\n")
        .filter((line) => line.trim() !== "")
        .map((line) => JSON.parse(line) as { event: string; msg?: string });
      const started = records.find((record) => record.event === "serve.started");
      const detail = JSON.parse(started?.msg ?? "{}") as Record<string, unknown>;
      expect(detail.schedulerProxy).toEqual({
        type,
        host: "127.0.0.1",
        port: proxyStub.port,
        auth: true,
      });
      expect(log).not.toContain(USER);
      expect(log).not.toContain(PASS);
      expect(log).not.toContain(Buffer.from(`${USER}:${PASS}`, "utf8").toString("base64"));
    }
  }, 45_000);

  test("TC-CLT-PROXY-30 代理认证失败 terminal 退出 3 且不静默回退直连", async () => {
    const stub = new StubScheduler({ token: "stub-token" });
    cleanups.push(() => stub.close());
    const wrongPass = "wrong-pass-placeholder";
    const proxyStub = await startSocks5({ auth: { username: USER, password: PASS } });
    cleanups.push(() => proxyStub.close());
    const runDir = await mkdtemp(join(tmpdir(), "afc-serve-proxy-authfail-"));
    const configPath = join(runDir, ".config");
    await writeFile(
      configPath,
      `[acp]\ndsh_home = "${join(runDir, "dsh-home")}"\npermission = "deny"\n[state]\nroot = "${join(runDir, "state")}"\n[logging]\nlevel = "info"\n[scheduler]\nurl = "${stub.url}"\ntoken = "stub-token"\nclient_id = "proxy-e2e"\n[scheduler.proxy]\ntype = "socks5"\nhost = "127.0.0.1"\nport = ${proxyStub.port}\nusername = "${USER}"\npassword = "${wrongPass}"\n[observability.http]\nenabled = false\n`,
    );
    const env = {
      ...process.env,
      DSH_BIN: fakeAcp,
      AF_NODE_BIN: process.execPath,
    } as Record<string, string | undefined>;
    delete env.DSH_HOME;
    const child = Bun.spawn([process.execPath, "src/cli.ts", "serve", "--config", configPath], {
      cwd: repoRoot,
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    cleanups.push(() => {
      if (child.exitCode === null) child.kill("SIGKILL");
    });
    const exitCode = await Promise.race([child.exited, Bun.sleep(15_000).then(() => -1)]);
    if (exitCode !== 3) {
      const stderr = await new Response(child.stderr).text().catch(() => "");
      console.error(`serve proxy auth failure e2e unexpected exit=${String(exitCode)}: ${stderr}`);
    }
    expect(exitCode).toBe(3);
    expect(stub.requests).toEqual([]);
    expect(proxyStub.rec.proxyConnections).toBeGreaterThan(0);
    expect(proxyStub.rec.socks.some((entry) => entry.auths.some((auth) => auth.user === USER))).toBe(true);
    await Bun.sleep(100);
    const log = await readFile(join(runDir, "state", "logs", "client.jsonl"), "utf8").catch(() => "");
    expect(log).not.toContain(USER);
    expect(log).not.toContain(PASS);
    expect(log).not.toContain(wrongPass);
  }, 20_000);
});
