import * as net from "node:net";
import {
  abortReason,
  proxyCredentials,
  type ProxyFetch,
  type ProxyFetchTls,
  type SchedulerProxyConfig,
  type TargetAddress,
} from "./proxy-types.ts";
import { connectProxy, mapHandshakeError } from "./proxy-socket.ts";
import { httpConnectHandshake, socks5Handshake, wrapTls } from "./proxy-handshake.ts";
import { issueNodeRequest } from "./proxy-request.ts";

export type {
  ProxyFetch,
  ProxyFetchInit,
  ProxyFetchTls,
  ProxyErrorStage,
  SchedulerProxyConfig,
} from "./proxy-types.ts";
export { ProxyTransportError } from "./proxy-types.ts";

function assertTargetUrl(url: URL): void {
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new TypeError(`不支持的 URL 协议：${url.protocol}`);
  }
  if (url.username !== "" || url.password !== "") throw new TypeError("目标 URL 不允许包含 userinfo");
  if (url.hash !== "") throw new TypeError("目标 URL 不允许包含 hash");
}

function connectHostOf(url: URL): TargetAddress {
  const rawHost = url.hostname;
  const host = rawHost.startsWith("[") && rawHost.endsWith("]") ? rawHost.slice(1, -1) : rawHost;
  const port = url.port !== "" ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
  return { host, port };
}

function assertSocksCredentials(proxy: SchedulerProxyConfig): void {
  if (proxy.type !== "socks5") return;
  const credentials = proxyCredentials(proxy);
  if (credentials === null) return;
  for (const value of [credentials.username, credentials.password]) {
    if (Buffer.byteLength(value, "utf8") > 255 || /[\u0000-\u001f\u007f]/.test(value)) {
      throw new TypeError("SOCKS5 用户名与密码必须是 1–255 字节且不含控制字符");
    }
  }
}

async function establishTunnel(
  proxy: SchedulerProxyConfig,
  target: TargetAddress,
  protocol: string,
  tlsOptions: ProxyFetchTls | undefined,
  signal: AbortSignal,
): Promise<net.Socket> {
  const raw = await connectProxy(proxy, signal);
  const onAbortRaw = (): void => {
    raw.destroy(abortReason(signal));
  };
  signal.addEventListener("abort", onAbortRaw, { once: true });
  try {
    if (proxy.type === "socks5") await socks5Handshake(raw, proxy, target, signal);
    else await httpConnectHandshake(raw, proxy, target, signal);
  } catch (error) {
    signal.removeEventListener("abort", onAbortRaw);
    raw.destroy();
    throw mapHandshakeError(proxy, error, signal);
  }
  if (protocol !== "https:") {
    signal.removeEventListener("abort", onAbortRaw);
    return raw;
  }
  try {
    const secure = await wrapTls(raw, target.host, tlsOptions, signal);
    signal.removeEventListener("abort", onAbortRaw);
    return secure;
  } catch (error) {
    signal.removeEventListener("abort", onAbortRaw);
    throw error;
  }
}

/**
 * 创建经 SOCKS5 或 HTTP 代理的统一 `fetch` 兼容实现（T1 §4.1）。
 *
 * - 每个请求新建到代理的连接；无模块级可变连接/配置状态，可并发调用。
 * - 超时由调用方 `AbortSignal` 控制；不内置默认超时，不跟随重定向。
 * - 默认校验目标 TLS 证书/主机名；`tls` 仅测试/内部工厂注入测试 CA 使用。
 */
export function createProxyFetch(proxy: SchedulerProxyConfig, tls?: ProxyFetchTls): ProxyFetch {
  assertSocksCredentials(proxy);
  return async function proxyFetch(input, init = {}) {
    const targetUrl = typeof input === "string" ? new URL(input) : input;
    assertTargetUrl(targetUrl);
    const signal = init.signal ?? new AbortController().signal;
    if (signal.aborted) throw abortReason(signal);
    const target = connectHostOf(targetUrl);
    if (proxy.type === "http" && targetUrl.protocol === "http:") {
      return await issueNodeRequest({ proxy, targetUrl, init, signal, viaProxyPlain: true });
    }
    const socket = await establishTunnel(proxy, target, targetUrl.protocol, tls, signal);
    const onAbortSocket = (): void => {
      socket.destroy(abortReason(signal));
    };
    signal.addEventListener("abort", onAbortSocket, { once: true });
    try {
      return await issueNodeRequest({ proxy, targetUrl, init, signal, createConnection: () => socket });
    } finally {
      signal.removeEventListener("abort", onAbortSocket);
    }
  };
}
