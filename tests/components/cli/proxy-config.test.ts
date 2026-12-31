import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigError, loadConfig } from "../../../src/components/cli/config.ts";
import { collectDoctorChecks } from "../../../src/components/cli/doctor-checks.ts";
import { schedulerProxyDetail } from "../../../src/components/cli/scheduler.ts";
import { main } from "../../../src/components/cli/main.ts";

const PROXY_USER = "proxy-user-placeholder";
const PROXY_PASS = "proxy-pass-placeholder";
const HOST_ERROR =
  "[scheduler.proxy].host 必须是 1–255 个字符的主机名或 IP，且不能含空白、控制字符或 / \\\\ @ ? # [ ]";

async function fixture(config?: string): Promise<{ runDir: string; homeDir: string }> {
  const base = await mkdtemp(join(tmpdir(), "afc-proxy-config-"));
  const runDir = join(base, "app");
  const homeDir = join(base, "home");
  await mkdir(runDir, { recursive: true });
  await mkdir(homeDir, { recursive: true });
  if (config !== undefined) await writeFile(join(runDir, ".config"), config);
  return { runDir, homeDir };
}

async function expectProxyConfigError(content: string, message: string): Promise<void> {
  const { runDir, homeDir } = await fixture(content);
  const error = await loadConfig({ runDir, env: {}, homeDir }).catch((caught: unknown) => caught);
  expect(error instanceof ConfigError).toBe(true);
  expect((error as ConfigError).code).toBe("config_invalid");
  expect((error as ConfigError).exitCode).toBe(2);
  expect((error as ConfigError).message).toBe(message);
}

async function runCli(
  argv: string[],
  options: { runDir: string; env?: Record<string, string | undefined> },
): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(argv, {
    env: options.env ?? {},
    execPath: join(options.runDir, "agent-flow-client"),
    moduleDir: join(options.runDir, "src"),
    io: { out: (message) => out.push(message), err: (message) => err.push(message) },
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

describe("TC-CLT-PROXY-1 默认直连与显式关闭", () => {
  test("TC-CLT-PROXY-1 无表/空表/仅 enabled=true/enabled=false 均直连", async () => {
    const cases = [
      "",
      `[scheduler]\nurl = "http://127.0.0.1:3100"\n`,
      `[scheduler.proxy]\n`,
      `[scheduler.proxy]\nenabled = true\n`,
      `[scheduler.proxy]\nenabled = false\ntype = "bad"\nhost = "a/b"\nport = 0\n`,
    ];
    for (const content of cases) {
      const { runDir, homeDir } = await fixture(content);
      const config = await loadConfig({ runDir, env: {}, homeDir });
      expect(config.scheduler.proxy).toBeNull();
      expect(schedulerProxyDetail(config.scheduler.proxy)).toBe("未配置（直连）");
    }
  });
});

describe("TC-CLT-PROXY-2 合法代理配置解析", () => {
  test("TC-CLT-PROXY-2 socks5/http、认证、域名/IPv6、空白口令保留与冻结", async () => {
    const cases: Array<{
      name: string;
      content: string;
      expected: { type: "socks5" | "http"; host: string; port: number; username: string | null; password: string | null };
    }> = [
      {
        name: "socks5 无认证",
        content: `[scheduler]\nurl = "http://127.0.0.1:3100"\n[scheduler.proxy]\ntype = "socks5"\nhost = "127.0.0.1"\nport = 1080\n`,
        expected: { type: "socks5", host: "127.0.0.1", port: 1080, username: null, password: null },
      },
      {
        name: "http 认证与域名/口令空白保留",
        content: `[scheduler.proxy]\ntype = "http"\nhost = "Proxy.Example.COM"\nport = 8080\nusername = "${PROXY_USER}"\npassword = " ${PROXY_PASS} "\n`,
        expected: { type: "http", host: "Proxy.Example.COM", port: 8080, username: PROXY_USER, password: ` ${PROXY_PASS} ` },
      },
      {
        name: "socks5 IPv6 裸地址与端口上界",
        content: `[scheduler.proxy]\ntype = "socks5"\nhost = "::1"\nport = 65535\n`,
        expected: { type: "socks5", host: "::1", port: 65535, username: null, password: null },
      },
      {
        name: "空字符串认证视为未配置",
        content: `[scheduler.proxy]\ntype = "http"\nhost = "127.0.0.1"\nport = 1\nusername = ""\npassword = ""\n`,
        expected: { type: "http", host: "127.0.0.1", port: 1, username: null, password: null },
      },
      {
        name: "localhost 与端口下界",
        content: `[scheduler.proxy]\ntype = "socks5"\nhost = "localhost"\nport = 1\nusername = "${PROXY_USER}"\npassword = "${PROXY_PASS}"\n`,
        expected: { type: "socks5", host: "localhost", port: 1, username: PROXY_USER, password: PROXY_PASS },
      },
    ];
    for (const item of cases) {
      const { runDir, homeDir } = await fixture(item.content);
      const config = await loadConfig({ runDir, env: {}, homeDir });
      expect({ name: item.name, proxy: config.scheduler.proxy }).toEqual({ name: item.name, proxy: item.expected });
      expect(Object.isFrozen(config.scheduler.proxy)).toBe(true);
    }
  });

  test("TC-CLT-PROXY-3 scheduler.url 为空时仍解析合法代理", async () => {
    const { runDir, homeDir } = await fixture(`[scheduler.proxy]\ntype = "http"\nhost = "127.0.0.1"\nport = 3128\n`);
    const config = await loadConfig({ runDir, env: {}, homeDir });
    expect(config.scheduler.url).toBeNull();
    expect(config.scheduler.proxy).toEqual({ type: "http", host: "127.0.0.1", port: 3128, username: null, password: null });
  });
});

describe("TC-CLT-PROXY-4 环境变量边界", () => {
  test("TC-CLT-PROXY-4 不读取 HTTP_PROXY 等代理变量、无 AF_* 代理覆盖", async () => {
    const env = {
      HTTP_PROXY: "http://127.0.0.1:9999",
      HTTPS_PROXY: "http://127.0.0.1:9999",
      ALL_PROXY: "socks5://127.0.0.1:9999",
      NO_PROXY: "*",
      AF_SCHEDULER_PROXY: "http://127.0.0.1:9999",
      AF_SCHEDULER_URL: "http://127.0.0.1:3101",
    };
    const { runDir, homeDir } = await fixture(`[scheduler]\nurl = "http://127.0.0.1:3100"\n`);
    const config = await loadConfig({ runDir, env, homeDir });
    expect(config.scheduler.url).toBe("http://127.0.0.1:3101");
    expect(config.scheduler.proxy).toBeNull();

    await writeFile(
      join(runDir, ".config"),
      `[scheduler]\nurl = "http://127.0.0.1:3100"\n[scheduler.proxy]\ntype = "http"\nhost = "10.0.0.5"\nport = 3128\n`,
    );
    const withProxy = await loadConfig({ runDir, env, homeDir });
    expect(withProxy.scheduler.proxy).toEqual({ type: "http", host: "10.0.0.5", port: 3128, username: null, password: null });
  });
});

describe("TC-CLT-PROXY-5 非法代理结构与未知字段", () => {
  test("TC-CLT-PROXY-5 非表、未知键、enabled 非布尔", async () => {
    const cases: Array<[string, string]> = [
      [`[scheduler]\nproxy = "socks5://127.0.0.1:1080"\n`, "[scheduler.proxy] 必须是表"],
      [`[scheduler.proxy]\nurl = "socks5://127.0.0.1:1080"\n`, "[scheduler.proxy] 不支持字段 url"],
      [
        `[scheduler.proxy]\ntype = "socks5"\nhost = "127.0.0.1"\nport = 1080\nfoo = 1\n`,
        "[scheduler.proxy] 不支持字段 foo",
      ],
      [`[scheduler.proxy]\nenabled = false\nfoo = 1\n`, "[scheduler.proxy] 不支持字段 foo"],
      [`[scheduler.proxy]\nenabled = "true"\n`, "[scheduler.proxy].enabled 必须是布尔值"],
      [`[scheduler.proxy]\nenabled = 1\n`, "[scheduler.proxy].enabled 必须是布尔值"],
    ];
    for (const [content, message] of cases) await expectProxyConfigError(content, message);
  });
});

describe("TC-CLT-PROXY-6 非法 type", () => {
  test("TC-CLT-PROXY-6 缺失/大小写/未知/非字符串均拒绝", async () => {
    const cases = [
      `[scheduler.proxy]\nhost = "127.0.0.1"\nport = 1080\n`,
      `[scheduler.proxy]\ntype = "SOCKS5"\nhost = "127.0.0.1"\nport = 1080\n`,
      `[scheduler.proxy]\ntype = "socks4"\nhost = "127.0.0.1"\nport = 1080\n`,
      `[scheduler.proxy]\ntype = 5\nhost = "127.0.0.1"\nport = 1080\n`,
      `[scheduler.proxy]\ntype = ["socks5"]\nhost = "127.0.0.1"\nport = 1080\n`,
    ];
    for (const content of cases) await expectProxyConfigError(content, "[scheduler.proxy].type 只能是 socks5 或 http");
  });
});

describe("TC-CLT-PROXY-7 非法 host", () => {
  test("TC-CLT-PROXY-7 缺失、空白、非法字符、方括号/伪 IPv6、超长与非字符串", async () => {
    const cases = [
      `[scheduler.proxy]\ntype = "socks5"\nport = 1080\n`,
      `[scheduler.proxy]\ntype = "socks5"\nhost = 123\nport = 1080\n`,
      `[scheduler.proxy]\ntype = "socks5"\nhost = ""\nport = 1080\n`,
      `[scheduler.proxy]\ntype = "socks5"\nhost = " "\nport = 1080\n`,
      `[scheduler.proxy]\ntype = "socks5"\nhost = "127.0.0.1 "\nport = 1080\n`,
      `[scheduler.proxy]\ntype = "socks5"\nhost = "a b"\nport = 1080\n`,
      `[scheduler.proxy]\ntype = "socks5"\nhost = "a/b"\nport = 1080\n`,
      `[scheduler.proxy]\ntype = "socks5"\nhost = "a\\\\b"\nport = 1080\n`,
      `[scheduler.proxy]\ntype = "socks5"\nhost = "a@b"\nport = 1080\n`,
      `[scheduler.proxy]\ntype = "socks5"\nhost = "a?b"\nport = 1080\n`,
      `[scheduler.proxy]\ntype = "socks5"\nhost = "a#b"\nport = 1080\n`,
      `[scheduler.proxy]\ntype = "socks5"\nhost = "[::1]"\nport = 1080\n`,
      `[scheduler.proxy]\ntype = "socks5"\nhost = "a:b"\nport = 1080\n`,
      `[scheduler.proxy]\ntype = "socks5"\nhost = "${"a".repeat(256)}"\nport = 1080\n`,
      `[scheduler.proxy]\ntype = "socks5"\nhost = "a\\u0001b"\nport = 1080\n`,
    ];
    for (const content of cases) await expectProxyConfigError(content, HOST_ERROR);
  });
});

describe("TC-CLT-PROXY-8 非法 port", () => {
  test("TC-CLT-PROXY-8 缺失/字符串/浮点/布尔/越界均拒绝", async () => {
    const cases = [
      `[scheduler.proxy]\ntype = "socks5"\nhost = "127.0.0.1"\n`,
      `[scheduler.proxy]\ntype = "socks5"\nhost = "127.0.0.1"\nport = "1080"\n`,
      `[scheduler.proxy]\ntype = "socks5"\nhost = "127.0.0.1"\nport = 0\n`,
      `[scheduler.proxy]\ntype = "socks5"\nhost = "127.0.0.1"\nport = 65536\n`,
      `[scheduler.proxy]\ntype = "socks5"\nhost = "127.0.0.1"\nport = -1\n`,
      `[scheduler.proxy]\ntype = "socks5"\nhost = "127.0.0.1"\nport = 1080.5\n`,
      `[scheduler.proxy]\ntype = "socks5"\nhost = "127.0.0.1"\nport = true\n`,
      `[scheduler.proxy]\ntype = "socks5"\nhost = "127.0.0.1"\nport = [1080]\n`,
    ];
    for (const content of cases) {
      await expectProxyConfigError(content, "[scheduler.proxy].port 必须是 1..65535 的整数");
    }
  });
});

describe("TC-CLT-PROXY-9 认证字段校验与配对", () => {
  test("TC-CLT-PROXY-9 类型、长度（UTF-8 字节）、控制字符与配对", async () => {
    const base = `[scheduler.proxy]\ntype = "http"\nhost = "127.0.0.1"\nport = 8080\n`;
    const cases: Array<[string, string]> = [
      [`${base}username = 123\n`, "[scheduler.proxy].username 必须是字符串"],
      [`${base}password = false\n`, "[scheduler.proxy].password 必须是字符串"],
      [`${base}username = "${"a".repeat(256)}"\npassword = "p"\n`, "[scheduler.proxy].username 必须是 1–255 字节且不含控制字符"],
      [`${base}username = "u\\u0001"\npassword = "p"\n`, "[scheduler.proxy].username 必须是 1–255 字节且不含控制字符"],
      [`${base}username = "u"\npassword = "${"a".repeat(256)}"\n`, "[scheduler.proxy].password 必须是 1–255 字节且不含控制字符"],
      [`${base}username = "u"\npassword = "p\\u007f"\n`, "[scheduler.proxy].password 必须是 1–255 字节且不含控制字符"],
      [`${base}username = "u"\npassword = "${"é".repeat(128)}"\n`, "[scheduler.proxy].password 必须是 1–255 字节且不含控制字符"],
      [`${base}username = "${PROXY_USER}"\n`, "[scheduler.proxy] 的 username 与 password 必须同时配置或同时留空"],
      [`${base}password = "${PROXY_PASS}"\n`, "[scheduler.proxy] 的 username 与 password 必须同时配置或同时留空"],
      [`${base}username = ""\npassword = "${PROXY_PASS}"\n`, "[scheduler.proxy] 的 username 与 password 必须同时配置或同时留空"],
      [`${base}username = "${PROXY_USER}"\npassword = ""\n`, "[scheduler.proxy] 的 username 与 password 必须同时配置或同时留空"],
    ];
    for (const [content, message] of cases) await expectProxyConfigError(content, message);

    const leaked = await fixture(
      `[scheduler.proxy]\ntype = "http"\nhost = "127.0.0.1"\nport = 70000\nusername = "${PROXY_USER}"\npassword = "${PROXY_PASS}"\n`,
    );
    const error = await loadConfig({ runDir: leaked.runDir, env: {}, homeDir: leaked.homeDir }).catch(
      (caught: unknown) => caught,
    );
    expect((error as ConfigError).message).toBe("[scheduler.proxy].port 必须是 1..65535 的整数");
    expect((error as ConfigError).message).not.toContain(PROXY_USER);
    expect((error as ConfigError).message).not.toContain(PROXY_PASS);
  });
});

describe("TC-CLT-PROXY-10 url 缺失时仍校验代理", () => {
  test("TC-CLT-PROXY-10 无 scheduler.url 时非法代理仍 config_invalid/2", async () => {
    await expectProxyConfigError(
      `[scheduler.proxy]\ntype = "bad"\nhost = "127.0.0.1"\nport = 1080\n`,
      "[scheduler.proxy].type 只能是 socks5 或 http",
    );
    await expectProxyConfigError(
      `[scheduler.proxy]\ntype = "socks5"\nhost = "127.0.0.1"\nport = 70000\n`,
      "[scheduler.proxy].port 必须是 1..65535 的整数",
    );
  });
});

describe("TC-CLT-PROXY-11 doctor 代理检查与脱敏", () => {
  test("TC-CLT-PROXY-11 doctor 检查项、人性化/JSON 输出与生效配置行", async () => {
    const { runDir, homeDir } = await fixture();
    const config = await loadConfig({ runDir, env: {}, homeDir });
    const checks = await collectDoctorChecks({ config, env: {} });
    const proxyCheck = checks.find((check) => check.id === "scheduler.proxy");
    expect(proxyCheck).toEqual({
      id: "scheduler.proxy",
      title: "调度器代理",
      status: "pass",
      detail: "未配置（直连）",
    });
    expect(proxyCheck === undefined ? [] : Object.keys(proxyCheck).sort()).toEqual(["detail", "id", "status", "title"]);

    const bin = join(runDir, "fake-dsh");
    await writeFile(bin, "#!/bin/sh\necho 0.2.2-alpha.2\n", { mode: 0o755 });
    await writeFile(
      join(runDir, ".config"),
      `[scheduler]\nurl = "http://127.0.0.1:3100"\n[scheduler.proxy]\ntype = "socks5"\nhost = "127.0.0.1"\nport = 1080\nusername = "${PROXY_USER}"\npassword = "${PROXY_PASS}"\n`,
    );
    const env = { DSH_BIN: bin, HUNDSUN_PUBLIC_API_KEY: "test-key" };
    const human = await runCli(["doctor"], { runDir, env });
    expect(human.code).toBe(0);
    expect(human.out).toContain("[PASS] scheduler.proxy");
    expect(human.out).toContain("socks5 127.0.0.1:1080（已配置认证）");
    expect(human.out).toContain("proxy=socks5 127.0.0.1:1080（已配置认证）");
    expect(human.out).not.toContain(PROXY_USER);
    expect(human.out).not.toContain(PROXY_PASS);

    await writeFile(
      join(runDir, ".config"),
      `[scheduler]\nurl = "http://127.0.0.1:3100"\n[scheduler.proxy]\ntype = "http"\nhost = "Proxy.Example.COM"\nport = 8080\n`,
    );
    const noAuth = await runCli(["doctor", "--json"], { runDir, env });
    expect(noAuth.code).toBe(0);
    const lines = noAuth.out.split("\n");
    const report = JSON.parse(lines.slice(lines.findIndex((line) => line.startsWith("{"))).join("\n")) as {
      checks: Array<{ id: string; status: string; detail: string; title: string }>;
    };
    expect(report.checks.find((check) => check.id === "scheduler.proxy")).toEqual({
      id: "scheduler.proxy",
      title: "调度器代理",
      status: "pass",
      detail: "http Proxy.Example.COM:8080（无认证）",
    });
  });
});

describe("TC-CLT-PROXY-12 CLI 拒绝非法代理配置", () => {
  test("TC-CLT-PROXY-12 启动前 config_invalid/2 且不泄露凭据", async () => {
    const { runDir, homeDir } = await fixture(
      `[scheduler]\nurl = "http://127.0.0.1:3100"\n[scheduler.proxy]\ntype = "socks5"\nhost = "127.0.0.1"\nport = 70000\nusername = "${PROXY_USER}"\npassword = "${PROXY_PASS}"\n`,
    );
    const result = await runCli(["doctor"], { runDir: runDir, env: {} });
    expect(result.code).toBe(2);
    expect(result.err).toContain("配置错误（config_invalid）：[scheduler.proxy].port 必须是 1..65535 的整数");
    expect(result.err).not.toContain(PROXY_USER);
    expect(result.err).not.toContain(PROXY_PASS);
    expect(result.out).toBe("");

    const serve = await runCli(["serve"], { runDir, env: {} });
    expect(serve.code).toBe(2);
    expect(serve.err).toContain("配置错误（config_invalid）：[scheduler.proxy].port 必须是 1..65535 的整数");
  });
});
