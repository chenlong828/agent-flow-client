import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { GatewayError, transportError, type GatewayErrorCode } from "../../../src/components/gateway/errors.ts";
import { HttpScheduler } from "../../../src/components/gateway/gateway.ts";
import { HttpTransport } from "../../../src/components/gateway/transport.ts";
import { withRetry } from "../../../src/components/gateway/retry.ts";
import {
  createProxyFetch,
  ProxyTransportError,
  type SchedulerProxyConfig,
} from "../../../src/components/gateway/proxy-fetch.ts";
import type { TaskResult } from "../../../src/components/executor/types.ts";
import { StubScheduler } from "../../support/stub-scheduler.ts";
import {
  makeRecorded,
  startHttpProxy,
  startHttpsTarget,
  startSocks5,
  unusedPort,
  type HttpProxyOptions,
  type ProxyStub,
  type SocksOptions,
} from "../../support/proxy-stubs.ts";

const TEST_CA = readFileSync(new URL("../../fixtures/proxy/test-cert.pem", import.meta.url), "utf8");
const USER = "proxy-user-placeholder";
const PASS = "proxy-pass-placeholder";
const WRONG_PASS = "wrong-pass-placeholder";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const close = cleanups.pop();
    if (close !== undefined) await close();
  }
});

function track<T extends { close: () => Promise<void> }>(resource: T): T {
  cleanups.push(() => resource.close());
  return resource;
}

async function startProxy(
  type: "socks5" | "http",
  options: SocksOptions | HttpProxyOptions = {},
): Promise<ProxyStub> {
  if (type === "socks5") return track(await startSocks5(options as SocksOptions));
  return track(await startHttpProxy(options as HttpProxyOptions));
}

function basicAuthHeader(): string {
  return `Basic ${Buffer.from(`${USER}:${PASS}`, "utf8").toString("base64")}`;
}

const POLL_BODY = { capacity: { free: 0 }, running: [], finished: [] };
const TASK_RESULT: TaskResult = {
  taskId: "task-1",
  attempt: 1,
  status: "succeeded",
  message: "ok",
  truncated: false,
  stopReason: null,
  usage: null,
  error: null,
};

describe("TC-CLT-PROXY-23 默认直连", () => {
  test("TC-CLT-PROXY-23 未配置与 proxy=null 直连不经过代理桩", async () => {
    const stub = new StubScheduler({ token: "t" });
    cleanups.push(() => stub.close());
    const proxyStub = await startProxy("http");
    const direct = new HttpTransport({ baseUrl: stub.url, token: "t" });
    await direct.post("/poll", POLL_BODY, 1000);
    const explicitNull = new HttpTransport({ baseUrl: stub.url, token: "t", proxy: null });
    await explicitNull.post("/poll", POLL_BODY, 1000);
    expect(stub.requests.map((request) => `${request.method} ${request.path}`)).toEqual([
      "POST /api/v1/executor/poll",
      "POST /api/v1/executor/poll",
    ]);
    expect(proxyStub.rec.proxyConnections).toBe(0);
  });
});

describe("TC-CLT-PROXY-24 gateway 全部出站请求经代理", () => {
  test("TC-CLT-PROXY-24 两类协议覆盖 7 类请求与全部 HttpTransport 方法", async () => {
    for (const type of ["socks5", "http"] as const) {
      const stub = new StubScheduler({ token: "t" });
      cleanups.push(() => stub.close());
      const stubPort = Number(new URL(stub.url).port);
      const proxyStub = await startProxy(type, { auth: { username: USER, password: PASS } });
      let factoryCalls = 0;
      const captured: SchedulerProxyConfig[] = [];
      const proxyConfig: SchedulerProxyConfig = {
        type,
        host: "127.0.0.1",
        port: proxyStub.port,
        username: USER,
        password: PASS,
      };
      const transport = new HttpTransport({
        baseUrl: stub.url,
        token: "t",
        clientId: "proxy-client",
        proxy: proxyConfig,
        proxyFetchFactory: (proxy) => {
          factoryCalls += 1;
          captured.push(proxy);
          return createProxyFetch(proxy);
        },
      });
      const scheduler = new HttpScheduler({ transport });
      const poll = await scheduler.poll({ capacity: { free: 1 }, running: [], finished: [] });
      expect(poll.stop).toBe(false);

      const runInputBytes = new Uint8Array([9, 8, 7, 6]);
      stub.setRunInputs("run-1", [
        { inputId: "in-1", name: "a.png", mediaType: "image/png", bytes: runInputBytes },
      ]);
      const inputs = await scheduler.listRunInputs("run-1");
      expect(inputs).toHaveLength(1);
      const firstInput = inputs[0];
      if (firstInput === undefined) throw new Error("缺少初始资料");
      const downloaded = await scheduler.downloadRunInput(firstInput);
      expect([...downloaded]).toEqual([...runInputBytes]);

      const logBytes = new Uint8Array(gzipSync(new TextEncoder().encode('{"event":"x"}\n')));
      const logAck = await scheduler.uploadSessionLog({ taskId: "task-1", attempt: 1, payload: logBytes });
      expect(logAck.stored).toBe("created");
      const ack = await scheduler.reportResult(TASK_RESULT);
      expect(ack.accepted).toBe(true);

      const pkgBytes = new Uint8Array([1, 2, 3, 4, 5]);
      const pkgSha = createHash("sha256").update(pkgBytes).digest("hex");
      stub.setPackage(pkgBytes, '"etag-1"', pkgSha);
      const pkg = await scheduler.downloadPackage({
        packageId: "pkg-1",
        name: "",
        version: "",
        digest: pkgSha,
        sizeBytes: 5,
        downloadUrl: "",
      });
      expect(pkg).toEqual({ bytes: pkgBytes, notModified: false, sha256: pkgSha });
      const notModified = await scheduler.downloadPackage({
        packageId: "pkg-1",
        name: "",
        version: "",
        digest: pkgSha,
        sizeBytes: 5,
        downloadUrl: "",
        etag: '"etag-1"',
      });
      expect(notModified).toEqual({ notModified: true });

      const archiveBytes = new Uint8Array([4, 3, 2, 1]);
      const archiveAck = await scheduler.uploadArchive({ runId: "run-1", payload: archiveBytes });
      expect(archiveAck.stored).toBe("created");

      expect(stub.requests.map((request) => `${request.method} ${request.path}`)).toEqual([
        "POST /api/v1/executor/poll",
        "GET /api/v1/executor/runs/run-1/inputs",
        "GET /api/v1/executor/runs/run-1/inputs/in-1",
        "POST /api/v1/executor/tasks/task-1/session-log",
        "POST /api/v1/executor/tasks/task-1/result",
        "GET /api/v1/executor/skill-packages/pkg-1",
        "GET /api/v1/executor/skill-packages/pkg-1",
        "POST /api/v1/executor/runs/run-1/archive",
      ]);
      expect(stub.requests[3]?.headers["content-encoding"]).toBe("gzip");
      expect(stub.requests[4]?.headers.authorization).toBe("Bearer t");
      expect(stub.requests[4]?.headers["x-client-id"]).toBe("proxy-client");
      expect(stub.requests.every((request) => request.headers.authorization === "Bearer t")).toBe(true);
      expect(stub.requests.every((request) => request.headers["proxy-authorization"] === undefined)).toBe(true);
      expect(proxyStub.rec.proxyConnections).toBe(8);
      expect(factoryCalls).toBe(1);
      expect(captured).toEqual([proxyConfig]);
      if (type === "socks5") {
        expect(proxyStub.rec.socks).toHaveLength(8);
        for (const entry of proxyStub.rec.socks) {
          expect(entry.greetings).toEqual([[2]]);
          expect(entry.auths).toEqual([{ user: USER, pass: PASS }]);
          expect(entry.cmds).toEqual([{ cmd: 1, atyp: 1, host: "127.0.0.1", port: stubPort }]);
        }
      } else {
        expect(proxyStub.rec.proxyRequests).toHaveLength(8);
        for (const record of proxyStub.rec.proxyRequests) {
          expect(record.line).toMatch(new RegExp(`^[A-Z]+ http://127\\.0\\.0\\.1:${stubPort}/api/v1/executor/`));
          expect(record.headers["proxy-authorization"]).toBe(basicAuthHeader());
        }
      }
    }
  });
});

describe("TC-CLT-PROXY-25 fetchImpl 注入边界", () => {
  test("TC-CLT-PROXY-25 fetchImpl 优先于代理且不创建代理连接，调用形态保持", async () => {
    const proxyStub = await startProxy("socks5", { mode: "stall" });
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    let factoryCalls = 0;
    const fakeFetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      return Response.json({
        tasks: [],
        stop: false,
        cancelInstances: [],
        archiveRequests: [],
        nextPollAfterMs: 10,
      });
    }) as typeof fetch;
    const transport = new HttpTransport({
      baseUrl: "http://127.0.0.1:39999",
      token: "t",
      proxy: { type: "socks5", host: "127.0.0.1", port: proxyStub.port, username: null, password: null },
      proxyFetchFactory: () => {
        factoryCalls += 1;
        return createProxyFetch({
          type: "socks5",
          host: "127.0.0.1",
          port: proxyStub.port,
          username: null,
          password: null,
        });
      },
      fetchImpl: fakeFetch,
    });
    const response = await transport.post("/poll", POLL_BODY, 1000);
    expect(response.status).toBe(200);
    expect(factoryCalls).toBe(0);
    expect(proxyStub.rec.proxyConnections).toBe(0);
    expect(calls[0]?.url).toBe("http://127.0.0.1:39999/api/v1/executor/poll");
    expect(calls[0]?.init?.method).toBe("POST");
    expect(calls[0]?.init?.body).toBe(JSON.stringify(POLL_BODY));
    const headers = calls[0]?.init?.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer t");
    expect(calls[0]?.init?.signal instanceof AbortSignal).toBe(true);

    const getResponse = await transport.get("/runs/r1/inputs", 1000);
    expect(getResponse.status).toBe(200);
    expect(calls[1]?.url).toBe("http://127.0.0.1:39999/api/v1/executor/runs/r1/inputs");
    expect(calls[1]?.init?.method).toBe("GET");
    expect(calls[1]?.init?.body).toBeUndefined();
  });
});

describe("TC-CLT-PROXY-26 HTTPS 目标经 HttpTransport 代理", () => {
  test("TC-CLT-PROXY-26 两类协议 + proxyFetchFactory 注入测试 CA 成功", async () => {
    for (const type of ["socks5", "http"] as const) {
      const rec = makeRecorded();
      const target = track(await startHttpsTarget(rec));
      const proxyStub = await startProxy(type, { auth: { username: USER, password: PASS } });
      const transport = new HttpTransport({
        baseUrl: `https://localhost:${target.port}`,
        token: "t",
        proxy: {
          type,
          host: "127.0.0.1",
          port: proxyStub.port,
          username: USER,
          password: PASS,
        },
        proxyFetchFactory: (proxy) => createProxyFetch(proxy, { ca: TEST_CA }),
      });
      const result = await transport.post("/echo?tls=1", { ok: true }, 2000);
      expect(result.status).toBe(200);
      const echo = result.body as {
        method: string;
        url: string;
        headers: Record<string, string>;
        sha256: string;
      };
      expect(echo.method).toBe("POST");
      expect(echo.url).toBe("/api/v1/executor/echo?tls=1");
      expect(echo.headers.authorization).toBe("Bearer t");
      expect(echo.headers["proxy-authorization"]).toBeUndefined();
      expect(rec.tlsServernames).toEqual(["localhost"]);
      expect(rec.targetRequests).toHaveLength(1);
      expect(proxyStub.rec.proxyConnections).toBe(1);
    }
  });
});

describe("TC-CLT-PROXY-27 失败映射与不静默回退", () => {
  test("TC-CLT-PROXY-27 代理失败映射 GatewayError 且不回退直连（stub 目标请求数 0）", async () => {
    const stub = new StubScheduler({ token: "t" });
    cleanups.push(() => stub.close());

    const run = async (input: {
      proxyType: "socks5" | "http";
      proxyOptions?: SocksOptions | HttpProxyOptions;
      port?: number;
      username?: string | null;
      password?: string | null;
      timeoutMs?: number;
    }): Promise<{ error: GatewayError; proxyStub: ProxyStub | null }> => {
      let proxyStub: ProxyStub | null = null;
      let port = input.port ?? 0;
      if (port === 0) {
        proxyStub = await startProxy(input.proxyType, input.proxyOptions ?? {});
        port = proxyStub.port;
      }
      const transport = new HttpTransport({
        baseUrl: stub.url,
        token: "t",
        proxy: {
          type: input.proxyType,
          host: "127.0.0.1",
          port,
          username: input.username ?? null,
          password: input.password ?? null,
        },
      });
      const error = await transport
        .post("/poll", POLL_BODY, input.timeoutMs ?? 1000)
        .catch((caught: unknown) => caught);
      expect(error instanceof GatewayError).toBe(true);
      return { error: error as GatewayError, proxyStub };
    };

    const rejectConnect = await run({ proxyType: "socks5", proxyOptions: { mode: "reject-connect" } });
    const rejectPort = rejectConnect.proxyStub?.port ?? 0;
    expect({
      code: rejectConnect.error.code,
      message: rejectConnect.error.message,
      status: rejectConnect.error.status,
      retryable: rejectConnect.error.retryable,
      terminal: rejectConnect.error.terminal,
    }).toEqual({
      code: "proxy_connect_failed",
      message: `代理拒绝了目标连接（socks5 127.0.0.1:${rejectPort}，REP=2）`,
      status: null,
      retryable: true,
      terminal: false,
    });
    expect(rejectConnect.proxyStub?.rec.proxyConnections).toBe(1);

    const sockAuth = await run({
      proxyType: "socks5",
      proxyOptions: { auth: { username: USER, password: PASS } },
      username: USER,
      password: WRONG_PASS,
    });
    const sockAuthPort = sockAuth.proxyStub?.port ?? 0;
    expect({
      code: sockAuth.error.code,
      message: sockAuth.error.message,
      status: sockAuth.error.status,
      retryable: sockAuth.error.retryable,
      terminal: sockAuth.error.terminal,
    }).toEqual({
      code: "proxy_auth_failed",
      message: `代理认证失败（socks5 127.0.0.1:${sockAuthPort}，SOCKS5 用户名/密码错误）`,
      status: null,
      retryable: false,
      terminal: true,
    });
    expect(sockAuth.error.message).not.toContain(USER);
    expect(sockAuth.error.message).not.toContain(PASS);
    expect(sockAuth.error.message).not.toContain(WRONG_PASS);

    const httpAuth = await run({
      proxyType: "http",
      proxyOptions: { auth: { username: USER, password: PASS } },
      username: USER,
      password: WRONG_PASS,
    });
    const httpAuthPort = httpAuth.proxyStub?.port ?? 0;
    expect({
      code: httpAuth.error.code,
      message: httpAuth.error.message,
      retryable: httpAuth.error.retryable,
      terminal: httpAuth.error.terminal,
    }).toEqual({
      code: "proxy_auth_failed",
      message: `代理认证失败（http 127.0.0.1:${httpAuthPort}，HTTP 407）`,
      retryable: false,
      terminal: true,
    });

    const protocol = await run({ proxyType: "socks5", proxyOptions: { mode: "malformed" } });
    const protocolPort = protocol.proxyStub?.port ?? 0;
    expect({
      code: protocol.error.code,
      message: protocol.error.message,
      retryable: protocol.error.retryable,
      terminal: protocol.error.terminal,
    }).toEqual({
      code: "proxy_protocol_error",
      message: `代理返回了非法响应（socks5 127.0.0.1:${protocolPort}，SOCKS5 版本非法）`,
      retryable: false,
      terminal: false,
    });

    const deadPort = await unusedPort();
    const unreachable = await run({ proxyType: "socks5", port: deadPort });
    expect({
      code: unreachable.error.code,
      status: unreachable.error.status,
      retryable: unreachable.error.retryable,
      terminal: unreachable.error.terminal,
    }).toEqual({
      code: "proxy_unreachable",
      status: null,
      retryable: true,
      terminal: false,
    });
    expect(unreachable.error.message).toMatch(
      new RegExp(`^代理不可达（socks5 127\\.0\\.0\\.1:${deadPort}，(ECONNREFUSED|ENOTFOUND|连接被代理关闭)）$`),
    );

    const startedAt = Date.now();
    const stalled = await run({ proxyType: "http", proxyOptions: { mode: "stall" }, timeoutMs: 40 });
    expect({
      code: stalled.error.code,
      message: stalled.error.message,
      status: stalled.error.status,
      retryable: stalled.error.retryable,
      terminal: stalled.error.terminal,
    }).toEqual({
      code: "timeout",
      message: "请求超时",
      status: null,
      retryable: true,
      terminal: false,
    });
    expect(Date.now() - startedAt).toBeLessThan(1500);
    expect(stalled.proxyStub?.rec.proxyConnections).toBe(1);

    const plain403 = await run({ proxyType: "http", proxyOptions: { mode: "reject-403" } });
    expect({
      code: plain403.error.code,
      message: plain403.error.message,
      status: plain403.error.status,
    }).toEqual({
      code: "unreachable",
      message: "调度器返回 HTTP 403",
      status: 403,
    });

    // 所有失败都不静默回退直连：目标调度器桩从未收到请求。
    expect(stub.requests).toEqual([]);

    const httpsRec = makeRecorded();
    const httpsTarget = track(await startHttpsTarget(httpsRec));
    const connectProxyStub = await startProxy("http", { mode: "reject-403" });
    const httpsTransport = new HttpTransport({
      baseUrl: `https://localhost:${httpsTarget.port}`,
      token: "t",
      proxy: {
        type: "http",
        host: "127.0.0.1",
        port: connectProxyStub.port,
        username: null,
        password: null,
      },
    });
    const connectError = await httpsTransport
      .post("/poll", POLL_BODY, 1000)
      .catch((caught: unknown) => caught);
    expect(connectError instanceof GatewayError).toBe(true);
    expect({
      code: (connectError as GatewayError).code,
      message: (connectError as GatewayError).message,
      status: (connectError as GatewayError).status,
    }).toEqual({
      code: "proxy_connect_failed",
      message: `代理拒绝了目标连接（http 127.0.0.1:${connectProxyStub.port}，HTTP 403）`,
      status: null,
    });
    expect(connectProxyStub.rec.connectTargets[0]?.raw).toBe(`localhost:${httpsTarget.port}`);
    expect(httpsRec.targetRequests).toEqual([]);

    const tlsRec = makeRecorded();
    const tlsTarget = track(await startHttpsTarget(tlsRec));
    const tlsProxyStub = await startProxy("socks5");
    const tlsTransport = new HttpTransport({
      baseUrl: `https://localhost:${tlsTarget.port}`,
      token: "t",
      proxy: {
        type: "socks5",
        host: "127.0.0.1",
        port: tlsProxyStub.port,
        username: null,
        password: null,
      },
    });
    const tlsError = await tlsTransport.post("/poll", POLL_BODY, 1000).catch((caught: unknown) => caught);
    expect(tlsError instanceof GatewayError).toBe(true);
    expect((tlsError as GatewayError).code).toBe("unreachable");
    expect((tlsError as GatewayError).message.startsWith("调度器不可达：")).toBe(true);
    expect((tlsError as GatewayError).status).toBeNull();
    expect(tlsProxyStub.rec.socks[0]?.replies).toEqual([0]);
    expect(tlsRec.targetRequests).toEqual([]);
  });
});

describe("TC-CLT-PROXY-28 错误模板、映射与重试策略", () => {
  test("TC-CLT-PROXY-28 ProxyTransportError 模板、transportError、retryable/terminal 与 withRetry", async () => {
    const proxy: SchedulerProxyConfig = {
      type: "http",
      host: "127.0.0.1",
      port: 8080,
      username: USER,
      password: PASS,
    };
    const templates: Array<[ProxyTransportError["stage"], string | undefined, string]> = [
      ["proxy_unreachable", "ECONNREFUSED", "代理不可达（http 127.0.0.1:8080，ECONNREFUSED）"],
      ["proxy_auth_failed", "HTTP 407", "代理认证失败（http 127.0.0.1:8080，HTTP 407）"],
      ["proxy_connect_failed", "REP=2", "代理拒绝了目标连接（http 127.0.0.1:8080，REP=2）"],
      ["proxy_protocol_error", undefined, "代理返回了非法响应（http 127.0.0.1:8080）"],
      ["proxy_protocol_error", "", "代理返回了非法响应（http 127.0.0.1:8080）"],
    ];
    for (const [stage, detail, message] of templates) {
      const error = new ProxyTransportError(stage, proxy, detail);
      expect(error.name).toBe("ProxyTransportError");
      expect(error.stage).toBe(stage);
      expect(error.proxyType).toBe("http");
      expect(error.proxyHost).toBe("127.0.0.1");
      expect(error.proxyPort).toBe(8080);
      expect(error.detail).toBe(detail);
      expect(error.message).toBe(message);
      expect(JSON.stringify(error)).not.toContain(USER);
      expect(JSON.stringify(error)).not.toContain(PASS);
    }

    const existing = new GatewayError("unauthorized", "no", { status: 401 });
    expect(transportError(existing, true)).toBe(existing);
    const timedOut = transportError(new Error("x"), true);
    expect({ code: timedOut.code, message: timedOut.message }).toEqual({ code: "timeout", message: "请求超时" });
    const abortError = new Error("aborted");
    abortError.name = "AbortError";
    const aborted = transportError(abortError, false);
    expect({ code: aborted.code, message: aborted.message }).toEqual({ code: "timeout", message: "请求超时" });

    const proxyFailure = new ProxyTransportError("proxy_auth_failed", proxy, "HTTP 407");
    const mapped = transportError(proxyFailure, false);
    expect({ code: mapped.code, message: mapped.message, status: mapped.status }).toEqual({
      code: "proxy_auth_failed",
      message: "代理认证失败（http 127.0.0.1:8080，HTTP 407）",
      status: null,
    });
    expect(transportError(proxyFailure, true).code).toBe("timeout");
    const generic = transportError(new Error("boom"), false);
    expect({ code: generic.code, message: generic.message, status: generic.status }).toEqual({
      code: "unreachable",
      message: "调度器不可达：boom",
      status: null,
    });

    const flags: Array<[GatewayErrorCode, boolean, boolean]> = [
      ["proxy_unreachable", true, false],
      ["proxy_connect_failed", true, false],
      ["proxy_auth_failed", false, true],
      ["proxy_protocol_error", false, false],
    ];
    for (const [code, retryable, terminal] of flags) {
      const error = new GatewayError(code, "msg");
      expect({ code, retryable: error.retryable, terminal: error.terminal, logMissing: error.logMissing }).toEqual({
        code,
        retryable,
        terminal,
        logMissing: false,
      });
    }

    let authAttempts = 0;
    await expect(
      withRetry(
        async () => {
          authAttempts += 1;
          throw new GatewayError("proxy_auth_failed", "auth");
        },
        { baseMs: 1, sleep: async () => undefined },
      ),
    ).rejects.toMatchObject({ code: "proxy_auth_failed" });
    expect(authAttempts).toBe(1);

    let protocolAttempts = 0;
    await expect(
      withRetry(
        async () => {
          protocolAttempts += 1;
          throw new GatewayError("proxy_protocol_error", "protocol");
        },
        { baseMs: 1, sleep: async () => undefined },
      ),
    ).rejects.toMatchObject({ code: "proxy_protocol_error" });
    expect(protocolAttempts).toBe(1);

    let unreachableAttempts = 0;
    await expect(
      withRetry(
        async () => {
          unreachableAttempts += 1;
          throw new GatewayError("proxy_unreachable", "unreachable");
        },
        { baseMs: 1, sleep: async () => undefined },
      ),
    ).rejects.toMatchObject({ code: "proxy_unreachable" });
    expect(unreachableAttempts).toBe(3);

    let connectAttempts = 0;
    const retried = await withRetry(
      async () => {
        connectAttempts += 1;
        if (connectAttempts < 2) throw new GatewayError("proxy_connect_failed", "connect");
        return "ok";
      },
      { baseMs: 1, sleep: async () => undefined },
    );
    expect(retried).toBe("ok");
    expect(connectAttempts).toBe(2);
  });
});
