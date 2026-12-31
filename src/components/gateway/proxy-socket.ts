import * as net from "node:net";
import { abortReason, ProxyTransportError, type SchedulerProxyConfig } from "./proxy-types.ts";
import type { ProxySocketReader } from "./proxy-reader.ts";

const UNREACHABLE_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ENOTFOUND",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ETIMEDOUT",
]);

/** 连接代理 TCP；任何连接失败映射 `proxy_unreachable`（detail 为系统错误码）。 */
export function connectProxy(proxy: SchedulerProxyConfig, signal: AbortSignal): Promise<net.Socket> {
  if (signal.aborted) return Promise.reject(abortReason(signal));
  return new Promise<net.Socket>((resolve, reject) => {
    let settled = false;
    const sock = net.connect(proxy.port, proxy.host);
    function cleanup(): void {
      sock.off("error", onError);
      sock.off("connect", onConnect);
    }
    function finish(done: () => void): void {
      if (settled) return;
      settled = true;
      cleanup();
      signal.removeEventListener("abort", onAbort);
      done();
    }
    function onAbort(): void {
      const error = abortReason(signal);
      sock.destroy();
      finish(() => reject(error));
    }
    function onError(error: Error): void {
      const code = (error as NodeJS.ErrnoException).code;
      sock.destroy();
      finish(() => reject(new ProxyTransportError("proxy_unreachable", proxy, code ?? "连接被代理关闭")));
    }
    function onConnect(): void {
      sock.on("error", ignoreSocketError);
      finish(() => resolve(sock));
    }
    sock.once("connect", onConnect);
    sock.once("error", onError);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function ignoreSocketError(): void {
  // 连接建立后由握手 reader 或 http.request 接管错误；保留空监听避免未处理 error 导致崩溃。
}

/** 握手完成后把额外读到的字节归还 socket（不吞掉响应后的剩余字节）。 */
export function finishTunnel(sock: net.Socket, reader: ProxySocketReader): void {
  const leftover = reader.buf;
  reader.detach();
  if (leftover.length > 0) sock.unshift(leftover);
}

/** 握手阶段异常归类：ProxyTransportError 原样，Abort 返回 abort reason，系统网络错误归代理不可达。 */
export function mapHandshakeError(proxy: SchedulerProxyConfig, error: unknown, signal: AbortSignal): unknown {
  if (error instanceof ProxyTransportError) return error;
  if (signal.aborted) return abortReason(signal);
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (typeof code === "string" && UNREACHABLE_CODES.has(code)) {
    return new ProxyTransportError("proxy_unreachable", proxy, code);
  }
  return error;
}
