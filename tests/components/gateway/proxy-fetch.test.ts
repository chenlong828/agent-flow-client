import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  createProxyFetch,
  ProxyTransportError,
  type SchedulerProxyConfig,
} from "../../../src/components/gateway/proxy-fetch.ts";
import {
  binaryPatternByte,
  makeRecorded,
  sha256Hex,
  startHttpProxy,
  startHttpTarget,
  startHttpsTarget,
  startSocks5,
  unusedPort,
  type HttpProxyOptions,
  type ProxyStub,
  type Recorded,
  type SocksOptions,
  type TargetStub,
} from "../../support/proxy-stubs.ts";

const TEST_CA = readFileSync(new URL("../../fixtures/proxy/test-cert.pem", import.meta.url), "utf8");
const TEST_LOCALHOST_CA = readFileSync(new URL("../../fixtures/proxy/test-localhost-cert.pem", import.meta.url), "utf8");
const USER = "proxy-user-placeholder";
const PASS = "proxy-pass-placeholder";
const WRONG_PASS = "wrong-pass-placeholder";
const TARGET_TOKEN = "target-secret-token";
const BASIC = `Basic ${Buffer.from(`${USER}:${PASS}`, "utf8").toString("base64")}`;

type TargetEcho = {
  method: string;
  url: string;
  headers: Record<string, string>;
  bodyLen: number;
  sha256: string;
};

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

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) await Bun.sleep(10);
}

function proxyOf(type: "socks5" | "http", port: number, auth: boolean): SchedulerProxyConfig {
  return {
    type,
    host: "127.0.0.1",
    port,
    username: auth ? USER : null,
    password: auth ? PASS : null,
  };
}

async function startProxy(
  type: "socks5" | "http",
  options: SocksOptions | HttpProxyOptions = {},
): Promise<ProxyStub> {
  if (type === "socks5") return track(await startSocks5(options as SocksOptions));
  return track(await startHttpProxy(options as HttpProxyOptions));
}

function authMessageChecks(error: unknown): void {
  const message = (error as Error).message;
  expect(message).not.toContain(USER);
  expect(message).not.toContain(PASS);
  expect(message).not.toContain(WRONG_PASS);
  expect(message).not.toContain(BASIC);
  expect(message).not.toContain(Buffer.from(`${USER}:${PASS}`).toString("base64"));
}

describe("TC-CLT-PROXY-13 HTTP 目标经两类代理", () => {
  test("TC-CLT-PROXY-13 SOCKS5/HTTP × 无认证/认证：方法/头/二进制 body 与认证隔离", async () => {
    for (const type of ["socks5", "http"] as const) {
      for (const withAuth of [false, true]) {
        const targetRec = makeRecorded();
        const target = track(startHttpTarget(targetRec));
        const stub = await startProxy(
          type,
          withAuth ? { auth: { username: USER, password: PASS } } : {},
        );
        const proxyFetch = createProxyFetch(proxyOf(type, stub.port, withAuth));
        const tag = `${type}-${String(withAuth)}`;
        const body = new Uint8Array([0, 1, 254, 255]);
        const response = await proxyFetch(`${target.url}/echo?tag=${tag}`, {
          method: "POST",
          headers: { "X-Custom": "custom-value", Authorization: `Bearer ${TARGET_TOKEN}` },
          body,
        });
        expect(response.status).toBe(200);
        const echo = JSON.parse(await response.text()) as TargetEcho;
        expect(echo.method).toBe("POST");
        expect(echo.url).toBe(`/echo?tag=${tag}`);
        expect(echo.headers["x-custom"]).toBe("custom-value");
        expect(echo.headers.authorization).toBe(`Bearer ${TARGET_TOKEN}`);
        expect(echo.headers.host).toBe(`127.0.0.1:${new URL(target.url).port}`);
        expect(echo.headers["proxy-authorization"]).toBeUndefined();
        expect(echo.bodyLen).toBe(4);
        expect(echo.sha256).toBe(sha256Hex(body));
        expect(targetRec.targetRequests).toHaveLength(1);
        expect(stub.rec.proxyConnections).toBe(1);
        const targetPort = Number(new URL(target.url).port);
        if (type === "socks5") {
          const entry = stub.rec.socks[0];
          expect(entry?.greetings).toEqual([withAuth ? [2] : [0]]);
          expect(entry?.cmds).toEqual([{ cmd: 1, atyp: 1, host: "127.0.0.1", port: targetPort }]);
          expect(entry?.auths).toEqual(withAuth ? [{ user: USER, pass: PASS }] : []);
          expect(stub.rec.proxyRequests).toEqual([]);
        } else {
          expect(stub.rec.proxyRequests).toHaveLength(1);
          expect(stub.rec.proxyRequests[0]?.line).toBe(
            `POST http://127.0.0.1:${targetPort}/echo?tag=${tag} HTTP/1.1`,
          );
          expect(stub.rec.proxyRequests[0]?.headers["proxy-authorization"]).toBe(withAuth ? BASIC : undefined);
        }
      }
    }
  });
});

describe("TC-CLT-PROXY-14 HTTPS 目标经两类代理", () => {
  test("TC-CLT-PROXY-14 CONNECT/SOCKS5：SNI、认证隔离、IP 无 SNI 与 CA 注入", async () => {
    for (const type of ["socks5", "http"] as const) {
      const targetRec = makeRecorded();
      const target = track(await startHttpsTarget(targetRec));
      const stub = await startProxy(type, { auth: { username: USER, password: PASS } });
      const proxyFetch = createProxyFetch(proxyOf(type, stub.port, true), { ca: TEST_CA });
      const payload = JSON.stringify({ secure: true });
      const response = await proxyFetch(`https://localhost:${target.port}/secure?x=1`, {
        method: "POST",
        headers: { Authorization: `Bearer ${TARGET_TOKEN}`, "Content-Type": "application/json" },
        body: payload,
      });
      expect(response.status).toBe(200);
      const echo = JSON.parse(await response.text()) as TargetEcho;
      expect(echo.method).toBe("POST");
      expect(echo.url).toBe("/secure?x=1");
      expect(echo.headers.authorization).toBe(`Bearer ${TARGET_TOKEN}`);
      expect(echo.headers["proxy-authorization"]).toBeUndefined();
      expect(echo.sha256).toBe(sha256Hex(new TextEncoder().encode(payload)));
      expect(targetRec.tlsServernames).toEqual(["localhost"]);
      if (type === "socks5") {
        expect(stub.rec.socks[0]?.cmds).toEqual([{ cmd: 1, atyp: 3, host: "localhost", port: target.port }]);
        expect(stub.rec.socks[0]?.auths).toEqual([{ user: USER, pass: PASS }]);
        expect(stub.rec.connectTargets).toEqual([]);
      } else {
        expect(stub.rec.connectTargets).toHaveLength(1);
        expect(stub.rec.connectTargets[0]?.raw).toBe(`localhost:${target.port}`);
        expect(stub.rec.connectTargets[0]?.headers["proxy-authorization"]).toBe(BASIC);
        expect(stub.rec.connectTargets[0]?.headers.authorization).toBeUndefined();
        expect(JSON.stringify(stub.rec.connectTargets[0]?.headers)).not.toContain(TARGET_TOKEN);
        expect(stub.rec.proxyRequests).toEqual([]);
      }
    }

    const ipRec = makeRecorded();
    const ipTarget = track(await startHttpsTarget(ipRec));
    const ipProxy = await startProxy("socks5");
    const ipFetch = createProxyFetch(proxyOf("socks5", ipProxy.port, false), { ca: TEST_CA });
    const ipResponse = await ipFetch(`https://127.0.0.1:${ipTarget.port}/ip`);
    expect(ipResponse.status).toBe(200);
    expect(ipRec.tlsServernames).toEqual([]);
    expect(ipProxy.rec.socks[0]?.cmds).toEqual([{ cmd: 1, atyp: 1, host: "127.0.0.1", port: ipTarget.port }]);
  });
});

describe("TC-CLT-PROXY-15 目标 TLS 校验失败", () => {
  test("TC-CLT-PROXY-15 自签与主机名不匹配原样抛出，不归类为代理错误", async () => {
    const targetRec = makeRecorded();
    const target = track(await startHttpsTarget(targetRec));
    const stub = await startProxy("socks5");
    const selfSigned = await createProxyFetch(proxyOf("socks5", stub.port, false))(
      `https://localhost:${target.port}/secure`,
    ).catch((caught: unknown) => caught);
    expect(selfSigned instanceof ProxyTransportError).toBe(false);
    const selfSignedCode = String((selfSigned as { code?: string }).code ?? (selfSigned as Error).message);
    expect(selfSignedCode).toMatch(/SELF_SIGNED|self.?signed/i);
    expect(stub.rec.socks[0]?.replies).toEqual([0]);
    expect(targetRec.targetRequests).toEqual([]);

    const strictRec = makeRecorded();
    const strictTarget = track(
      await startHttpsTarget(strictRec, { cert: "test-localhost-cert.pem", key: "test-localhost-key.pem" }),
    );
    const strictProxy = await startProxy("socks5");
    const mismatch = await createProxyFetch(proxyOf("socks5", strictProxy.port, false), { ca: TEST_LOCALHOST_CA })(
      `https://127.0.0.1:${strictTarget.port}/secure`,
    ).catch((caught: unknown) => caught);
    expect(mismatch instanceof ProxyTransportError).toBe(false);
    const mismatchCode = String((mismatch as { code?: string }).code ?? (mismatch as Error).message);
    expect(mismatchCode).toMatch(/ALTNAME|altnames/i);
    expect(strictRec.targetRequests).toEqual([]);
  });
});

describe("TC-CLT-PROXY-16 方法/HEAD/多值响应头/IPv6 目标", () => {
  test("TC-CLT-PROXY-16 PUT/PATCH/DELETE/HEAD、set-cookie 与 IPv6 ATYP/CONNECT authority", async () => {
    const targetRec = makeRecorded();
    const target = track(startHttpTarget(targetRec));
    const stub = await startProxy("socks5");
    const proxyFetch = createProxyFetch(proxyOf("socks5", stub.port, false));
    for (const method of ["PUT", "PATCH", "DELETE"]) {
      const response = await proxyFetch(`${target.url}/echo?method=${method}`, { method, body: `body-${method}` });
      const echo = JSON.parse(await response.text()) as TargetEcho;
      expect(echo.method).toBe(method);
      expect(echo.sha256).toBe(sha256Hex(new TextEncoder().encode(`body-${method}`)));
    }
    const head = await proxyFetch(`${target.url}/echo`, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");

    const cookies = await proxyFetch(`${target.url}/cookies`);
    expect(cookies.status).toBe(200);
    expect(cookies.headers.getSetCookie()).toEqual(["a=1; Path=/", "b=2; Path=/"]);

    const ipv6Socks = await startProxy("socks5", { mode: "reject-connect" });
    const ipv6Error = await createProxyFetch(proxyOf("socks5", ipv6Socks.port, false))("http://[::1]:8080/echo").catch(
      (caught: unknown) => caught,
    );
    expect(ipv6Error instanceof ProxyTransportError).toBe(true);
    expect((ipv6Error as ProxyTransportError).stage).toBe("proxy_connect_failed");
    expect(ipv6Socks.rec.socks[0]?.cmds).toEqual([{ cmd: 1, atyp: 4, host: "0:0:0:0:0:0:0:1", port: 8080 }]);

    const ipv6Http = await startProxy("http", { mode: "reject-403" });
    const ipv6ConnectError = await createProxyFetch(proxyOf("http", ipv6Http.port, false))("https://[::1]:8443/").catch(
      (caught: unknown) => caught,
    );
    expect(ipv6ConnectError instanceof ProxyTransportError).toBe(true);
    expect((ipv6ConnectError as ProxyTransportError).detail).toBe("HTTP 403");
    expect(ipv6Http.rec.connectTargets[0]?.raw).toBe("[::1]:8443");
  });
});

describe("TC-CLT-PROXY-17 SOCKS5 失败分类", () => {
  test("TC-CLT-PROXY-17 认证/CONNECT/协议/关闭/不可达错误与脱敏", async () => {
    const cases: Array<{
      name: string;
      options: SocksOptions;
      credentials: { username: string; password: string } | null;
      stage: ProxyTransportError["stage"];
      detail: string;
    }> = [
      {
        name: "无凭据但代理要求认证",
        options: { auth: { username: USER, password: PASS } },
        credentials: null,
        stage: "proxy_auth_failed",
        detail: "SOCKS5 未接受认证方式",
      },
      {
        name: "密码错误",
        options: { auth: { username: USER, password: PASS } },
        credentials: { username: USER, password: WRONG_PASS },
        stage: "proxy_auth_failed",
        detail: "SOCKS5 用户名/密码错误",
      },
      {
        name: "认证状态拒绝",
        options: { mode: "reject-auth", auth: { username: USER, password: PASS } },
        credentials: { username: USER, password: PASS },
        stage: "proxy_auth_failed",
        detail: "SOCKS5 用户名/密码错误",
      },
      {
        name: "服务端选择未提供的认证方式",
        options: { mode: "select-auth" },
        credentials: null,
        stage: "proxy_auth_failed",
        detail: "代理要求用户名/密码认证",
      },
      {
        name: "问候响应非法",
        options: { mode: "malformed" },
        credentials: null,
        stage: "proxy_protocol_error",
        detail: "SOCKS5 版本非法",
      },
      {
        name: "认证响应版本非法",
        options: { mode: "malformed-auth-reply", auth: { username: USER, password: PASS } },
        credentials: { username: USER, password: PASS },
        stage: "proxy_protocol_error",
        detail: "SOCKS5 认证响应非法",
      },
      {
        name: "回复版本非法",
        options: { mode: "malformed-reply" },
        credentials: null,
        stage: "proxy_protocol_error",
        detail: "SOCKS5 响应版本非法",
      },
      {
        name: "回复地址类型非法",
        options: { mode: "malformed-atyp" },
        credentials: null,
        stage: "proxy_protocol_error",
        detail: "SOCKS5 地址类型非法",
      },
      {
        name: "CONNECT 拒绝",
        options: { mode: "reject-connect" },
        credentials: null,
        stage: "proxy_connect_failed",
        detail: "REP=2",
      },
      {
        name: "代理提前关闭",
        options: { mode: "close" },
        credentials: null,
        stage: "proxy_unreachable",
        detail: "连接被代理关闭",
      },
      {
        name: "问候 0xFF",
        options: { mode: "greet-0xff" },
        credentials: null,
        stage: "proxy_auth_failed",
        detail: "SOCKS5 未接受认证方式",
      },
    ];
    for (const item of cases) {
      const stub = await startProxy("socks5", item.options);
      const proxy: SchedulerProxyConfig = {
        type: "socks5",
        host: "127.0.0.1",
        port: stub.port,
        username: item.credentials?.username ?? null,
        password: item.credentials?.password ?? null,
      };
      const error = await createProxyFetch(proxy)("http://127.0.0.1:18080/echo").catch((caught: unknown) => caught);
      expect({ name: item.name, isProxyError: error instanceof ProxyTransportError }).toEqual({
        name: item.name,
        isProxyError: true,
      });
      const proxyError = error as ProxyTransportError;
      expect({ name: item.name, stage: proxyError.stage, detail: proxyError.detail }).toEqual({
        name: item.name,
        stage: item.stage,
        detail: item.detail,
      });
      expect(proxyError.proxyType).toBe("socks5");
      expect(proxyError.proxyHost).toBe("127.0.0.1");
      expect(proxyError.proxyPort).toBe(stub.port);
      expect(proxyError.message).toContain(`socks5 127.0.0.1:${stub.port}`);
      expect(proxyError.message).toContain(item.detail);
      authMessageChecks(error);
    }

    const deadPort = await unusedPort();
    const unreachable = await createProxyFetch({
      type: "socks5",
      host: "127.0.0.1",
      port: deadPort,
      username: null,
      password: null,
    })("http://127.0.0.1:18080/echo").catch((caught: unknown) => caught);
    expect(unreachable instanceof ProxyTransportError).toBe(true);
    expect((unreachable as ProxyTransportError).stage).toBe("proxy_unreachable");
    expect((unreachable as ProxyTransportError).detail ?? "").toMatch(/ECONNREFUSED|连接被代理关闭/);
    expect((unreachable as ProxyTransportError).message).toContain(`代理不可达（socks5 127.0.0.1:${deadPort}`);
  });
});

describe("TC-CLT-PROXY-18 HTTP 代理失败分类与明文转发边界", () => {
  test("TC-CLT-PROXY-18 CONNECT 失败分类（认证/拒绝/非法响应/不完整/关闭/不可达）", async () => {
    const cases: Array<{
      name: string;
      options: HttpProxyOptions;
      credentials: boolean;
      stage: ProxyTransportError["stage"];
      detail: string;
    }> = [
      {
        name: "认证缺失",
        options: { auth: { username: USER, password: PASS } },
        credentials: false,
        stage: "proxy_auth_failed",
        detail: "HTTP 407",
      },
      {
        name: "认证错误",
        options: { auth: { username: USER, password: PASS } },
        credentials: true,
        stage: "proxy_auth_failed",
        detail: "HTTP 407",
      },
      {
        name: "强制 407",
        options: { mode: "reject-407" },
        credentials: false,
        stage: "proxy_auth_failed",
        detail: "HTTP 407",
      },
      {
        name: "CONNECT 403",
        options: { mode: "reject-403" },
        credentials: false,
        stage: "proxy_connect_failed",
        detail: "HTTP 403",
      },
      {
        name: "CONNECT 502",
        options: { mode: "reject-502" },
        credentials: false,
        stage: "proxy_connect_failed",
        detail: "HTTP 502",
      },
      {
        name: "响应行非法",
        options: { mode: "malformed" },
        credentials: false,
        stage: "proxy_protocol_error",
        detail: "HTTP 代理响应行非法",
      },
      {
        name: "无字节关闭",
        options: { mode: "close" },
        credentials: false,
        stage: "proxy_unreachable",
        detail: "连接被代理关闭",
      },
      {
        name: "部分响应后关闭",
        options: { mode: "partial-close" },
        credentials: false,
        stage: "proxy_protocol_error",
        detail: "响应不完整",
      },
    ];
    for (const item of cases) {
      const stub = await startProxy("http", item.options);
      const proxy: SchedulerProxyConfig = {
        type: "http",
        host: "127.0.0.1",
        port: stub.port,
        username: item.credentials ? USER : null,
        password: item.credentials ? WRONG_PASS : null,
      };
      const error = await createProxyFetch(proxy)("https://target.example/secure").catch((caught: unknown) => caught);
      expect({ name: item.name, isProxyError: error instanceof ProxyTransportError }).toEqual({
        name: item.name,
        isProxyError: true,
      });
      const proxyError = error as ProxyTransportError;
      expect({ name: item.name, stage: proxyError.stage, detail: proxyError.detail }).toEqual({
        name: item.name,
        stage: item.stage,
        detail: item.detail,
      });
      expect(proxyError.proxyType).toBe("http");
      expect(proxyError.message).toContain(`http 127.0.0.1:${stub.port}`);
      authMessageChecks(error);
    }

    const deadPort = await unusedPort();
    const unreachable = await createProxyFetch({
      type: "http",
      host: "127.0.0.1",
      port: deadPort,
      username: USER,
      password: PASS,
    })("https://target.example/secure").catch((caught: unknown) => caught);
    expect(unreachable instanceof ProxyTransportError).toBe(true);
    expect((unreachable as ProxyTransportError).stage).toBe("proxy_unreachable");
    authMessageChecks(unreachable);
  });

  test("TC-CLT-PROXY-32 明文 HTTP：407 认证失败、403/502 透传、非法/关闭/超时 Abort", async () => {
    const authStub = await startProxy("http", { auth: { username: USER, password: PASS } });
    const authError = await createProxyFetch({
      type: "http",
      host: "127.0.0.1",
      port: authStub.port,
      username: USER,
      password: WRONG_PASS,
    })("http://target.example/echo").catch((caught: unknown) => caught);
    expect(authError instanceof ProxyTransportError).toBe(true);
    expect((authError as ProxyTransportError).stage).toBe("proxy_auth_failed");
    expect((authError as ProxyTransportError).detail).toBe("HTTP 407");
    expect(authStub.rec.proxyRequests[0]?.headers["proxy-authorization"]).toContain("Basic ");
    authMessageChecks(authError);

    for (const [mode, status] of [
      ["reject-403", 403],
      ["reject-502", 502],
    ] as const) {
      const stub = await startProxy("http", { mode });
      const response = await createProxyFetch(proxyOf("http", stub.port, false))("http://target.example/echo");
      expect({ mode, status: response.status }).toEqual({ mode, status });
    }

    const malformedStub = await startProxy("http", { mode: "malformed" });
    const malformedError = await createProxyFetch(proxyOf("http", malformedStub.port, false))(
      "http://target.example/echo",
    ).catch((caught: unknown) => caught);
    expect(malformedError instanceof ProxyTransportError).toBe(true);
    expect((malformedError as ProxyTransportError).stage).toBe("proxy_protocol_error");
    expect((malformedError as ProxyTransportError).detail ?? "").toMatch(/^HPE_/);

    const closeStub = await startProxy("http", { mode: "close" });
    const closeError = await createProxyFetch(proxyOf("http", closeStub.port, false))(
      "http://target.example/echo",
    ).catch((caught: unknown) => caught);
    expect(closeError instanceof ProxyTransportError).toBe(true);
    expect((closeError as ProxyTransportError).stage).toBe("proxy_unreachable");

    const stallStub = await startProxy("http", { mode: "stall" });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("client-timeout")), 40);
    const stallError = await createProxyFetch(proxyOf("http", stallStub.port, false))("http://target.example/echo", {
      signal: controller.signal,
    }).catch((caught: unknown) => caught);
    clearTimeout(timer);
    expect(stallError).not.toBeInstanceOf(ProxyTransportError);
    expect((stallError as Error).message).toBe("client-timeout");
    await waitFor(() => stallStub.rec.openConnections === 0);
    expect(stallStub.rec.openConnections).toBe(0);
  });
});

describe("TC-CLT-PROXY-19 超时/Abort 与流取消", () => {
  test("TC-CLT-PROXY-19 握手/连接/响应前 Abort、预取消与流读取 Abort/cancel", async () => {
    const socksStub = await startProxy("socks5", { mode: "stall" });
    const controllerA = new AbortController();
    const timerA = setTimeout(() => controllerA.abort(new Error("handshake-timeout")), 30);
    const startedA = Date.now();
    const socksError = await createProxyFetch(proxyOf("socks5", socksStub.port, false))("http://127.0.0.1:18080/", {
      signal: controllerA.signal,
    }).catch((caught: unknown) => caught);
    clearTimeout(timerA);
    expect((socksError as Error).message).toBe("handshake-timeout");
    expect(Date.now() - startedA).toBeLessThan(1500);
    await waitFor(() => socksStub.rec.openConnections === 0);
    expect(socksStub.rec.openConnections).toBe(0);

    const httpStub = await startProxy("http", { mode: "stall" });
    const controllerB = new AbortController();
    const timerB = setTimeout(() => controllerB.abort(new Error("connect-abort")), 30);
    const connectError = await createProxyFetch(proxyOf("http", httpStub.port, false))(
      "https://target.example/secure",
      { signal: controllerB.signal },
    ).catch((caught: unknown) => caught);
    clearTimeout(timerB);
    expect((connectError as Error).message).toBe("connect-abort");
    await waitFor(() => httpStub.rec.openConnections === 0);
    expect(httpStub.rec.openConnections).toBe(0);

    const preController = new AbortController();
    preController.abort(new Error("pre-aborted"));
    const freshProxy = makeRecorded();
    const freshTarget = track(startHttpTarget(freshProxy));
    const socksOk = await startProxy("socks5");
    const preError = await createProxyFetch(proxyOf("socks5", socksOk.port, false))(`${freshTarget.url}/echo`, {
      signal: preController.signal,
    }).catch((caught: unknown) => caught);
    expect((preError as Error).message).toBe("pre-aborted");
    expect(socksOk.rec.proxyConnections).toBe(0);
    expect(freshProxy.targetRequests).toEqual([]);

    const rec = makeRecorded();
    const target = track(startHttpTarget(rec));
    for (const type of ["socks5", "http"] as const) {
      const stub = await startProxy(type);
      const proxyFetch = createProxyFetch(proxyOf(type, stub.port, false));
      const controller = new AbortController();
      const response = await proxyFetch(`${target.url}/stream?n=200&delay=15`, { signal: controller.signal });
      const body = response.body;
      expect(body === null).toBe(false);
      if (body === null) continue;
      const reader = body.getReader();
      const first = await reader.read();
      expect(first.done).toBe(false);
      controller.abort(new Error("body-abort"));
      const abortError = await reader.read().then(() => null, (caught: unknown) => caught);
      expect(abortError instanceof Error).toBe(true);
      const abortMessage = (abortError as Error).message;
      expect(abortMessage === "body-abort" || (abortError as Error).name === "AbortError").toBe(true);
      await waitFor(() => stub.rec.openConnections === 0);
      expect(stub.rec.openConnections).toBe(0);

      const cancelStub = await startProxy(type);
      const cancelFetch = createProxyFetch(proxyOf(type, cancelStub.port, false));
      const cancelResponse = await cancelFetch(`${target.url}/stream?n=1000&delay=5`);
      const cancelBody = cancelResponse.body;
      expect(cancelBody === null).toBe(false);
      if (cancelBody === null) continue;
      const cancelReader = cancelBody.getReader();
      const firstChunk = await cancelReader.read();
      expect(firstChunk.done).toBe(false);
      await cancelReader.cancel();
      const afterCancel = await cancelReader.read();
      expect(afterCancel.done).toBe(true);
      await waitFor(() => cancelStub.rec.openConnections === 0);
      expect(cancelStub.rec.openConnections).toBe(0);
    }
  });
});

describe("TC-CLT-PROXY-20 二进制/大响应/流式", () => {
  test("TC-CLT-PROXY-20 两类协议 2MiB 二进制与分块流原样转发", async () => {
    const size = 2 * 1024 * 1024;
    const targetRec = makeRecorded();
    const target = track(startHttpTarget(targetRec));
    for (const type of ["socks5", "http"] as const) {
      const stub = await startProxy(type);
      const proxyFetch = createProxyFetch(proxyOf(type, stub.port, false));
      const binary = await proxyFetch(`${target.url}/binary?size=${size}`);
      expect(binary.status).toBe(200);
      expect(binary.headers.get("content-type")).toBe("application/octet-stream");
      const bytes = new Uint8Array(await binary.arrayBuffer());
      expect(bytes.byteLength).toBe(size);
      expect(bytes[0]).toBe(binaryPatternByte(0));
      expect(bytes[Math.floor(size / 2)]).toBe(binaryPatternByte(Math.floor(size / 2)));
      expect(bytes[size - 1]).toBe(binaryPatternByte(size - 1));
      const lastRecord = targetRec.targetRequests[targetRec.targetRequests.length - 1];
      expect(lastRecord?.sha256).toBe(sha256Hex(bytes));

      const stream = await proxyFetch(`${target.url}/stream?n=4&delay=5`);
      expect(stream.status).toBe(200);
      expect(stream.headers.get("x-stream")).toBe("1");
      expect(await stream.text()).toBe("chunk-0;chunk-1;chunk-2;chunk-3;");
    }
  });
});

describe("TC-CLT-PROXY-21 并发隔离", () => {
  test("TC-CLT-PROXY-21 两类代理 × 两目标 × 并行请求不串用", async () => {
    const recA = makeRecorded();
    const recB = makeRecorded();
    const targetA = track(startHttpTarget(recA));
    const targetB = track(startHttpTarget(recB));
    const socksStub = await startProxy("socks5");
    const httpStub = await startProxy("http");
    const fetchA = createProxyFetch(proxyOf("socks5", socksStub.port, false));
    const fetchB = createProxyFetch(proxyOf("http", httpStub.port, false));
    const tags = ["A1", "B1", "A2", "B2"];
    const responses = await Promise.all(
      tags.map(async (tag) => {
        const url = tag.startsWith("A") ? `${targetA.url}/echo?tag=${tag}` : `${targetB.url}/echo?tag=${tag}`;
        const response = await (tag.startsWith("A") ? fetchA : fetchB)(url);
        return JSON.parse(await response.text()) as TargetEcho;
      }),
    );
    expect(responses.map((item) => item.url).sort()).toEqual(tags.map((tag) => `/echo?tag=${tag}`).sort());
    expect(socksStub.rec.proxyConnections).toBe(2);
    expect(httpStub.rec.proxyConnections).toBe(2);
    expect(recA.targetRequests.map((item) => item.url).sort()).toEqual(["/echo?tag=A1", "/echo?tag=A2"]);
    expect(recB.targetRequests.map((item) => item.url).sort()).toEqual(["/echo?tag=B1", "/echo?tag=B2"]);
    expect(httpStub.rec.proxyRequests.map((item) => item.line.split(" ")[1]).sort()).toEqual(
      [`${targetB.url}/echo?tag=B1`, `${targetB.url}/echo?tag=B2`].sort(),
    );
  });
});

describe("TC-CLT-PROXY-22 目标 URL 校验", () => {
  test("TC-CLT-PROXY-22 拒绝 userinfo/hash/非 http(s) 且不连接代理", async () => {
    const stub = await startProxy("socks5", { mode: "stall" });
    const proxyFetch = createProxyFetch(proxyOf("socks5", stub.port, false));
    const urlErrors = [
      [`http://${USER}:${PASS}@127.0.0.1:1/echo`, "目标 URL 不允许包含 userinfo"],
      ["http://127.0.0.1:1/echo#frag", "目标 URL 不允许包含 hash"],
      ["ftp://127.0.0.1:1/echo", "不支持的 URL 协议：ftp:"],
    ] as const;
    for (const [url, expected] of urlErrors) {
      const error = await proxyFetch(url).catch((caught: unknown) => caught);
      expect(error instanceof TypeError).toBe(true);
      expect((error as Error).message).toBe(expected);
      expect((error as Error).message).not.toContain(USER);
      expect((error as Error).message).not.toContain(PASS);
    }
    expect(stub.rec.proxyConnections).toBe(0);
  });
});
