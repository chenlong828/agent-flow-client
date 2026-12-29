import { describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigError, loadConfig } from "../../../src/components/cli/config.ts";

async function fixture(config?: string): Promise<{ runDir: string; homeDir: string }> {
  const base = await mkdtemp(join(tmpdir(), "afc-config-"));
  const runDir = join(base, "app");
  const homeDir = join(base, "home");
  await mkdir(runDir, { recursive: true });
  await mkdir(homeDir, { recursive: true });
  if (config !== undefined) await writeFile(join(runDir, ".config"), config);
  return { runDir, homeDir };
}

describe("TC-CONFIG-001 默认配置", () => {
  test("TC-CONFIG-001 无 .config、无 env 时用 <runDir>/AF_DSH_HOME 与默认 state", async () => {
    const { runDir, homeDir } = await fixture();
    const config = await loadConfig({ runDir, env: {}, homeDir });
    expect(config.acp.dshHome).toBe(join(runDir, "AF_DSH_HOME"));
    expect(config.acp.dshHomeSource).toBe("default");
    expect(config.acp.permission).toBe("deny");
    expect(config.state.root).toBe(join(runDir, ".agent-flow-client"));
    expect(config.state.source).toBe("default");
    expect(config.logging.level).toBe("info");
    expect(config.capacity.maxConcurrent).toBe(4);
    expect(config.executor.idleTimeoutMs).toBe(0);
    expect(config.acp.sessionNewTimeoutMs).toBe(10000);
    expect(config.acp.sessionNewTimeoutSource).toBe("default");
    expect(config.signal.retentionDays).toBe(7);
    expect(config.signal.source).toBe("default");
    expect(Object.isFrozen(config)).toBe(true);
  });
});

describe("TC-CONFIG-002 配置文件路径", () => {
  test("TC-CONFIG-002 绝对路径与相对路径都解析为绝对配置", async () => {
    const { runDir, homeDir } = await fixture(`
[acp]
dsh_home = "custom-home"
permission = "allow"
[state]
root = "var/state"
[logging]
level = "debug"
[capacity]
max_concurrent = 8
`);
    const config = await loadConfig({ runDir, env: {}, homeDir });
    expect(config.acp.dshHome).toBe(join(runDir, "custom-home"));
    expect(config.acp.dshHomeSource).toBe("config");
    expect(config.acp.permission).toBe("allow");
    expect(config.state.root).toBe(join(runDir, "var/state"));
    expect(config.state.source).toBe("config");
    expect(config.logging.level).toBe("debug");
    expect(config.capacity.maxConcurrent).toBe(8);
    expect(config.capacity.source).toBe("config");
  });

  test("CLI flag 覆盖配置", async () => {
    const { runDir, homeDir } = await fixture(`
[state]
root = "from-config"
[logging]
level = "warn"
`);
    const config = await loadConfig({
      runDir,
      env: {},
      homeDir,
      flags: { stateRoot: "from-flag", logLevel: "error", permission: "allow" },
    });
    expect(config.state.root).toBe(join(runDir, "from-flag"));
    expect(config.state.source).toBe("cli");
    expect(config.logging.level).toBe("error");
    expect(config.acp.permission).toBe("allow");
    expect(config.acp.permissionSource).toBe("cli");
  });
});

describe("TC-CONFIG-003 环境变量覆盖", () => {
  test("TC-CONFIG-003 非空 DSH_HOME 胜出；空值按未设置", async () => {
    const { runDir, homeDir } = await fixture(`
[acp]
dsh_home = "from-config"
`);
    const envHome = join(runDir, "from-env");
    const config = await loadConfig({ runDir, env: { DSH_HOME: envHome }, homeDir });
    expect(config.acp.dshHome).toBe(envHome);
    expect(config.acp.dshHomeSource).toBe("env");

    const empty = await loadConfig({ runDir, env: { DSH_HOME: "   " }, homeDir });
    expect(empty.acp.dshHome).toBe(join(runDir, "from-config"));
    expect(empty.acp.dshHomeSource).toBe("config");
  });

  test("加载后冻结，运行期修改 .config 不切换", async () => {
    const { runDir, homeDir } = await fixture(`
[acp]
dsh_home = "first"
`);
    const config = await loadConfig({ runDir, env: {}, homeDir });
    await writeFile(join(runDir, ".config"), `[acp]\ndsh_home = "second"\n`);
    expect(config.acp.dshHome).toBe(join(runDir, "first"));
    await expect(loadConfig({ runDir, env: {}, homeDir })).resolves.toMatchObject({
      acp: { dshHome: join(runDir, "second") },
    });
  });
});

describe("TC-CONFIG-005 信号相关配置", () => {
  test("session_new_timeout_ms 与 retention_days 来自配置并标注来源", async () => {
    const { runDir, homeDir } = await fixture(`
[acp]
session_new_timeout_ms = 20000
[signal]
retention_days = 3
`);
    const config = await loadConfig({ runDir, env: {}, homeDir });
    expect(config.acp.sessionNewTimeoutMs).toBe(20000);
    expect(config.acp.sessionNewTimeoutSource).toBe("config");
    expect(config.signal.retentionDays).toBe(3);
    expect(config.signal.source).toBe("config");
  });
});

describe("TC-CONFIG-004 非法配置不回退", () => {
  const cases: Array<[string, string, number]> = [
    ["TOML 语法错误", "[acp\n", 2],
    ["dsh_home 为空", `[acp]\ndsh_home = "  "\n`, 2],
    ["dsh_home 类型错误", `[acp]\ndsh_home = 3\n`, 2],
    ["permission 非法", `[acp]\npermission = "maybe"\n`, 2],
    ["logging.level 非法", `[logging]\nlevel = "trace"\n`, 2],
    ["max_concurrent 越界", `[capacity]\nmax_concurrent = 0\n`, 2],
    ["session_new_timeout_ms 越界", `[acp]\nsession_new_timeout_ms = 100\n`, 2],
    ["retention_days 越界", `[signal]\nretention_days = 0\n`, 2],
  ];

  test("TC-CONFIG-004 非法 TOML、空值、类型与越界值一律 config_invalid/2", async () => {
    for (const [name, content, code] of cases) {
      const { runDir, homeDir } = await fixture(content);
      const error = await loadConfig({ runDir, env: {}, homeDir }).catch((caught: unknown) => caught);
      expect({ name, instance: error instanceof ConfigError }).toEqual({ name, instance: true });
      expect({ name, code: (error as ConfigError).code }).toEqual({ name, code: "config_invalid" });
      expect({ name, exitCode: (error as ConfigError).exitCode }).toEqual({ name, exitCode: code });
    }
  });

  test("指向 ~/.dsh 退出 2", async () => {
    const { runDir, homeDir } = await fixture();
    const error = await loadConfig({ runDir, env: { DSH_HOME: join(homeDir, ".dsh") }, homeDir }).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as ConfigError).code).toBe("home_forbidden");
    expect((error as ConfigError).exitCode).toBe(2);
  });

  test("home 是文件退出 4", async () => {
    const { runDir, homeDir } = await fixture();
    const path = join(runDir, "home-is-file");
    await writeFile(path, "x");
    const error = await loadConfig({ runDir, env: { DSH_HOME: path }, homeDir }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as ConfigError).code).toBe("home_create_failed");
    expect((error as ConfigError).exitCode).toBe(4);
  });

  test("state.root 不可写退出 4", async () => {
    const { runDir, homeDir } = await fixture();
    const path = join(runDir, "readonly");
    await mkdir(path);
    await chmod(path, 0o500);
    const error = await loadConfig({ runDir, env: {}, homeDir, flags: { stateRoot: path } }).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as ConfigError).code).toBe("state_root_unwritable");
    expect((error as ConfigError).exitCode).toBe(4);
    await chmod(path, 0o700);
  });
});

describe("S1 scheduler 配置", () => {
  test("https url 与 token 解析；url 归一化去尾斜杠", async () => {
    const { runDir, homeDir } = await fixture(`
[scheduler]
url = "https://sched.example.com/"
token = "t-from-config"
`);
    const config = await loadConfig({ runDir, env: {}, homeDir });
    expect(config.scheduler.url).toBe("https://sched.example.com");
    expect(config.scheduler.token).toBe("t-from-config");
    expect(config.scheduler.tokenSource).toBe("config");
    expect(config.scheduler.protocolVersion).toBe("2026-11-07.1");
  });

  test("AF_SCHEDULER_TOKEN 覆盖配置 token", async () => {
    const { runDir, homeDir } = await fixture(`
[scheduler]
url = "https://sched.example.com"
token = "from-config"
`);
    const config = await loadConfig({ runDir, env: { AF_SCHEDULER_TOKEN: "from-env" }, homeDir });
    expect(config.scheduler.token).toBe("from-env");
    expect(config.scheduler.tokenSource).toBe("env");
  });

  test("loopback 允许 http 且 token 可空", async () => {
    const { runDir, homeDir } = await fixture(`
[scheduler]
url = "http://127.0.0.1:8080"
`);
    const config = await loadConfig({ runDir, env: {}, homeDir });
    expect(config.scheduler.url).toBe("http://127.0.0.1:8080");
    expect(config.scheduler.token).toBeNull();
  });

  test("非 loopback 的 http 退出 2", async () => {
    const { runDir, homeDir } = await fixture(`
[scheduler]
url = "http://sched.example.com"
`);
    const error = await loadConfig({ runDir, env: {}, homeDir }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as ConfigError).code).toBe("scheduler_insecure_url");
    expect((error as ConfigError).exitCode).toBe(2);
  });

  test("非 loopback 缺 token 退出 2", async () => {
    const { runDir, homeDir } = await fixture(`
[scheduler]
url = "https://sched.example.com"
`);
    const error = await loadConfig({ runDir, env: {}, homeDir }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as ConfigError).code).toBe("scheduler_token_missing");
    expect((error as ConfigError).exitCode).toBe(2);
  });

  test("非法 url 退出 2", async () => {
    const { runDir, homeDir } = await fixture(`
[scheduler]
url = "not a url"
token = "t"
`);
    const error = await loadConfig({ runDir, env: {}, homeDir }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as ConfigError).code).toBe("config_invalid");
    expect((error as ConfigError).exitCode).toBe(2);
  });
});

describe("TC-CLT-ENR 自报身份（开发期 X-Client-Id）", () => {
  test("TC-CLT-ENR-1 client_id 优先级：AF_CLIENT_ID > [scheduler].client_id > hostname", async () => {
    const { runDir, homeDir } = await fixture(`
[scheduler]
url = "http://127.0.0.1:3100"
`);
    const fromHostname = await loadConfig({ runDir, env: {}, homeDir, hostname: "dev-mac-01" });
    expect(fromHostname.scheduler.clientId).toBe("dev-mac-01");
    expect(fromHostname.scheduler.clientIdSource).toBe("hostname");
    expect(fromHostname.scheduler.clientAddress).toBe("dev-mac-01");
    expect(fromHostname.scheduler.token).toBeNull();

    await writeFile(join(runDir, ".config"), `[scheduler]\nurl = "http://127.0.0.1:3100"\nclient_id = "from-config"\n`);
    const fromConfig = await loadConfig({ runDir, env: {}, homeDir, hostname: "dev-mac-01" });
    expect(fromConfig.scheduler.clientId).toBe("from-config");
    expect(fromConfig.scheduler.clientIdSource).toBe("config");

    const fromEnv = await loadConfig({ runDir, env: { AF_CLIENT_ID: "from-env" }, homeDir, hostname: "dev-mac-01" });
    expect(fromEnv.scheduler.clientId).toBe("from-env");
    expect(fromEnv.scheduler.clientIdSource).toBe("env");

    const emptyEnv = await loadConfig({ runDir, env: { AF_CLIENT_ID: "  " }, homeDir, hostname: "dev-mac-01" });
    expect(emptyEnv.scheduler.clientId).toBe("from-config");
  });

  test("TC-CLT-ENR-3 空/超长/含空白的 client_id 退出 2，不回退 hostname", async () => {
    const cases: Array<[string, string]> = [
      ["空串", `[scheduler]\nurl = "http://127.0.0.1:3100"\nclient_id = ""\n`],
      ["全空白", `[scheduler]\nurl = "http://127.0.0.1:3100"\nclient_id = "   "\n`],
      ["含空格", `[scheduler]\nurl = "http://127.0.0.1:3100"\nclient_id = "chen long"\n`],
      ["超长", `[scheduler]\nurl = "http://127.0.0.1:3100"\nclient_id = "${"a".repeat(65)}"\n`],
    ];
    for (const [name, content] of cases) {
      const { runDir, homeDir } = await fixture(content);
      const error = await loadConfig({ runDir, env: {}, homeDir, hostname: "dev-mac-01" }).catch((caught: unknown) => caught);
      expect({ name, instance: error instanceof ConfigError }).toEqual({ name, instance: true });
      expect({ name, code: (error as ConfigError).code }).toEqual({ name, code: "config_invalid" });
      expect({ name, exitCode: (error as ConfigError).exitCode }).toEqual({ name, exitCode: 2 });
    }

    const { runDir, homeDir } = await fixture(`[scheduler]\nurl = "http://127.0.0.1:3100"\n`);
    const envError = await loadConfig({ runDir, env: { AF_CLIENT_ID: "a b" }, homeDir, hostname: "dev-mac-01" }).catch(
      (caught: unknown) => caught,
    );
    expect((envError as ConfigError).code).toBe("config_invalid");
    expect((envError as ConfigError).exitCode).toBe(2);
  });

  test("allow_unauthenticated 默认 false 拒绝非 loopback 无 token，true 放行", async () => {
    const { runDir, homeDir } = await fixture(`
[scheduler]
url = "https://sched.example.com"
client_id = "dev-node-01"
`);
    const strict = await loadConfig({ runDir, env: {}, homeDir, hostname: "dev-mac-01" }).catch((caught: unknown) => caught);
    expect(strict).toBeInstanceOf(ConfigError);
    expect((strict as ConfigError).code).toBe("scheduler_token_missing");
    expect((strict as ConfigError).exitCode).toBe(2);

    await writeFile(
      join(runDir, ".config"),
      `[scheduler]\nurl = "https://sched.example.com"\nclient_id = "dev-node-01"\nallow_unauthenticated = true\n`,
    );
    const config = await loadConfig({ runDir, env: {}, homeDir, hostname: "dev-mac-01" });
    expect(config.scheduler.url).toBe("https://sched.example.com");
    expect(config.scheduler.token).toBeNull();
    expect(config.scheduler.allowUnauthenticated).toBe(true);
    expect(config.scheduler.clientId).toBe("dev-node-01");
  });

  test("allow_unauthenticated 非布尔值退出 2", async () => {
    const { runDir, homeDir } = await fixture(`
[scheduler]
url = "http://127.0.0.1:3100"
allow_unauthenticated = "yes"
`);
    const error = await loadConfig({ runDir, env: {}, homeDir, hostname: "dev-mac-01" }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as ConfigError).code).toBe("config_invalid");
    expect((error as ConfigError).exitCode).toBe(2);
  });
});

describe("观测面配置", () => {
  test("默认 loopback、enabled、无 token", async () => {
    const { runDir, homeDir } = await fixture();
    const config = await loadConfig({ runDir, env: {}, homeDir });
    expect(config.observability).toMatchObject({
      enabled: true,
      required: false,
      bind: "127.0.0.1",
      port: 17890,
      token: null,
      maxStreams: 20,
      rawEnabled: true,
      richStreamEnabled: true,
      workspaceFilesEnabled: false,
    });
  });

  test("workspace_files_enabled 默认 false；开启需要 enabled=true", async () => {
    const { runDir, homeDir } = await fixture(`
[observability.http]
workspace_files_enabled = true
`);
    const config = await loadConfig({ runDir, env: {}, homeDir });
    expect(config.observability.workspaceFilesEnabled).toBe(true);

    await writeFile(join(runDir, ".config"), `[observability.http]\nenabled = false\nworkspace_files_enabled = true\n`);
    const error = await loadConfig({ runDir, env: {}, homeDir }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as ConfigError).code).toBe("config_invalid");
    expect((error as ConfigError).exitCode).toBe(2);
  });

  test("非 loopback 无 token 拒绝启动", async () => {
    const { runDir, homeDir } = await fixture(`
[observability.http]
bind = "0.0.0.0"
`);
    const error = await loadConfig({ runDir, env: {}, homeDir }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as ConfigError).code).toBe("observability_insecure");
  });

  test("token 回退 scheduler token；可关闭 rich/raw", async () => {
    const { runDir, homeDir } = await fixture(`
[scheduler]
url = "http://127.0.0.1:3100"
token = "secret"
[observability.http]
bind = "0.0.0.0"
token = ""
raw_enabled = false
rich_stream_enabled = false
`);
    const config = await loadConfig({ runDir, env: {}, homeDir });
    expect(config.observability.token).toBe("secret");
    expect(config.observability.rawEnabled).toBe(false);
    expect(config.observability.richStreamEnabled).toBe(false);
  });
});

describe("TC-CONFIG-006 AF_SCHEDULER_URL 覆盖", () => {
  test("env 优先于配置文件，且仍走同样的校验", async () => {
    const { runDir, homeDir } = await fixture(`[scheduler]\nurl = "http://127.0.0.1:1111"\n`);
    const config = await loadConfig({ runDir, env: { AF_SCHEDULER_URL: "http://127.0.0.1:2222" }, homeDir });
    expect(config.scheduler.url).toBe("http://127.0.0.1:2222");
    const bad = await loadConfig({ runDir, env: { AF_SCHEDULER_URL: "https://example.com" }, homeDir })
      .then(() => null)
      .catch((error: unknown) => error as ConfigError);
    expect(bad?.code).toBe("scheduler_token_missing");
  });
});

describe("受控内网 HTTP 开关 allow_insecure_http", () => {
  test("默认拒绝非 loopback http；错误提示可显式开启开关", async () => {
    const { runDir, homeDir } = await fixture(`
[scheduler]
url = "http://10.20.43.132:3101"
token = "t"
`);
    const error = await loadConfig({ runDir, env: {}, homeDir }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as ConfigError).code).toBe("scheduler_insecure_url");
    expect((error as ConfigError).exitCode).toBe(2);
    expect((error as ConfigError).message).toContain("allow_insecure_http");
  });

  test("显式开启 + token 允许非 loopback http，暴露字段并归一化 URL", async () => {
    const { runDir, homeDir } = await fixture(`
[scheduler]
url = "http://10.20.43.132:3101/"
token = "node-token"
client_id = "gpu-dev-01"
allow_insecure_http = true
`);
    const config = await loadConfig({ runDir, env: {}, homeDir, hostname: "dev-mac-01" });
    expect(config.scheduler.url).toBe("http://10.20.43.132:3101");
    expect(config.scheduler.allowInsecureHttp).toBe(true);
    expect(config.scheduler.insecureHttp).toBe(true);
    expect(config.scheduler.token).toBe("node-token");
    expect(config.scheduler.clientId).toBe("gpu-dev-01");
  });

  test("显式开启但不豁免 token：无 token 仍拒绝；allow_unauthenticated 显式放行", async () => {
    const { runDir, homeDir } = await fixture(`
[scheduler]
url = "http://10.20.43.132:3101"
allow_insecure_http = true
`);
    const missing = await loadConfig({ runDir, env: {}, homeDir }).catch((caught: unknown) => caught);
    expect(missing).toBeInstanceOf(ConfigError);
    expect((missing as ConfigError).code).toBe("scheduler_token_missing");
    expect((missing as ConfigError).exitCode).toBe(2);

    await writeFile(
      join(runDir, ".config"),
      `[scheduler]\nurl = "http://10.20.43.132:3101"\nallow_insecure_http = true\nallow_unauthenticated = true\n`,
    );
    const config = await loadConfig({ runDir, env: {}, homeDir });
    expect(config.scheduler.url).toBe("http://10.20.43.132:3101");
    expect(config.scheduler.token).toBeNull();
    expect(config.scheduler.allowInsecureHttp).toBe(true);
    expect(config.scheduler.allowUnauthenticated).toBe(true);
    expect(config.scheduler.insecureHttp).toBe(true);
  });

  test("非法开关值一律 config_invalid/2 且不落入默认值", async () => {
    const cases: Array<[string, string]> = [
      ["字符串 yes", `allow_insecure_http = "yes"`],
      ["字符串 true", `allow_insecure_http = "true"`],
      ["数字 1", `allow_insecure_http = 1`],
      ["数组", `allow_insecure_http = [true]`],
    ];
    for (const [name, line] of cases) {
      const { runDir, homeDir } = await fixture(`[scheduler]\nurl = "http://127.0.0.1:3100"\n${line}\n`);
      const error = await loadConfig({ runDir, env: {}, homeDir }).catch((caught: unknown) => caught);
      expect({ name, instance: error instanceof ConfigError }).toEqual({ name, instance: true });
      expect({ name, code: (error as ConfigError).code }).toEqual({ name, code: "config_invalid" });
      expect({ name, exitCode: (error as ConfigError).exitCode }).toEqual({ name, exitCode: 2 });
      expect({ name, message: (error as ConfigError).message }).toEqual({
        name,
        message: "[scheduler].allow_insecure_http 必须是布尔值",
      });
    }
  });

  test("AF_SCHEDULER_URL 覆盖同样受开关约束", async () => {
    const { runDir, homeDir } = await fixture(`[scheduler]\nurl = "http://127.0.0.1:3100"\n`);
    const rejected = await loadConfig({
      runDir,
      env: { AF_SCHEDULER_URL: "http://10.20.43.132:3101" },
      homeDir,
    }).catch((caught: unknown) => caught);
    expect(rejected).toBeInstanceOf(ConfigError);
    expect((rejected as ConfigError).code).toBe("scheduler_insecure_url");
    expect((rejected as ConfigError).exitCode).toBe(2);

    await writeFile(
      join(runDir, ".config"),
      `[scheduler]\nurl = "http://127.0.0.1:3100"\nallow_insecure_http = true\n`,
    );
    const missing = await loadConfig({
      runDir,
      env: { AF_SCHEDULER_URL: "http://10.20.43.132:3101" },
      homeDir,
    }).catch((caught: unknown) => caught);
    expect((missing as ConfigError).code).toBe("scheduler_token_missing");

    const allowed = await loadConfig({
      runDir,
      env: { AF_SCHEDULER_URL: "http://10.20.43.132:3101", AF_SCHEDULER_TOKEN: "env-token" },
      homeDir,
    });
    expect(allowed.scheduler.url).toBe("http://10.20.43.132:3101");
    expect(allowed.scheduler.token).toBe("env-token");
    expect(allowed.scheduler.tokenSource).toBe("env");
    expect(allowed.scheduler.insecureHttp).toBe(true);
  });

  test("loopback/HTTPS 既有行为不变，开关 true 也不产生 insecureHttp", async () => {
    const cases: Array<[string, string, boolean, boolean]> = [
      ["loopback http 默认", `url = "http://127.0.0.1:3100"`, false, false],
      ["loopback http 开关 true", `url = "http://localhost:3100"\nallow_insecure_http = true`, true, false],
      ["https 开关 false + token", `url = "https://sched.example.com"\ntoken = "t"`, false, false],
      ["https 开关 true + token", `url = "https://sched.example.com"\ntoken = "t"\nallow_insecure_http = true`, true, false],
    ];
    for (const [name, lines, allow, insecure] of cases) {
      const { runDir, homeDir } = await fixture(`[scheduler]\n${lines}\n`);
      const config = await loadConfig({ runDir, env: {}, homeDir });
      expect({ name, allow: config.scheduler.allowInsecureHttp }).toEqual({ name, allow });
      expect({ name, insecure: config.scheduler.insecureHttp }).toEqual({ name, insecure });
    }
    const { runDir, homeDir } = await fixture(`[scheduler]\nallow_insecure_http = true\n`);
    const noUrl = await loadConfig({ runDir, env: {}, homeDir });
    expect(noUrl.scheduler.url).toBeNull();
    expect(noUrl.scheduler.allowInsecureHttp).toBe(true);
    expect(noUrl.scheduler.insecureHttp).toBe(false);
  });

  test("观测面与开关组合：非 loopback bind 使用 scheduler token 回退", async () => {
    const { runDir, homeDir } = await fixture(`
[scheduler]
url = "http://10.20.43.132:3101"
token = "shared-token"
allow_insecure_http = true
[observability.http]
enabled = true
workspace_files_enabled = true
bind = "0.0.0.0"
port = 17894
advertise_url = "http://10.20.230.48:17894/api/v1/observability"
`);
    const config = await loadConfig({ runDir, env: {}, homeDir });
    expect(config.scheduler.insecureHttp).toBe(true);
    expect(config.observability.bind).toBe("0.0.0.0");
    expect(config.observability.token).toBe("shared-token");
    expect(config.observability.workspaceFilesEnabled).toBe(true);
    expect(config.observability.advertiseUrl).toBe("http://10.20.230.48:17894/api/v1/observability");
  });
});
