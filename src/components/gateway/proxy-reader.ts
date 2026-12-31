import * as net from "node:net";
import { abortReason, ProxyTransportError, type SchedulerProxyConfig } from "./proxy-types.ts";

const MAX_PROXY_HEAD_BYTES = 16384;

/**
 * 代理握手阶段的原始字节读取器：固定长度/定界符读取，带超时由 `AbortSignal`
 * 控制；SOCKS5 定长读取阶段 EOF/close 一律 `proxy_unreachable`，HTTP CONNECT
 * 响应头阶段已收到部分字节后 EOF 为 `proxy_protocol_error`（响应不完整）。
 */
export class ProxySocketReader {
  buf: Buffer = Buffer.alloc(0);
  ended = false;
  error: Error | null = null;
  #waiters: Array<() => void> = [];
  readonly #sock: net.Socket;
  readonly #proxy: SchedulerProxyConfig;

  constructor(sock: net.Socket, proxy: SchedulerProxyConfig) {
    this.#sock = sock;
    this.#proxy = proxy;
    sock.on("data", this.onData);
    sock.on("error", this.onError);
    sock.on("close", this.onClose);
  }

  onData = (chunk: Buffer): void => {
    this.buf = Buffer.concat([this.buf, chunk]);
    this.#wake();
  };

  onError = (error: Error): void => {
    this.error = error;
    this.#wake();
  };

  onClose = (): void => {
    this.ended = true;
    this.#wake();
  };

  #wake(): void {
    const waiting = this.#waiters;
    this.#waiters = [];
    for (const notify of waiting) notify();
  }

  #unreachable(error: Error): ProxyTransportError {
    const code = (error as NodeJS.ErrnoException).code;
    return new ProxyTransportError("proxy_unreachable", this.#proxy, typeof code === "string" ? code : "连接被代理关闭");
  }

  waitForChange(signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.reject(abortReason(signal));
    const self = this;
    return new Promise<void>((resolve, reject) => {
      function abort(): void {
        self.#waiters = self.#waiters.filter((item) => item !== done);
        reject(abortReason(signal));
      }
      function done(): void {
        signal.removeEventListener("abort", abort);
        resolve();
      }
      this.#waiters.push(done);
      signal.addEventListener("abort", abort, { once: true });
    });
  }

  async readExactly(n: number, signal: AbortSignal): Promise<Buffer> {
    while (this.buf.length < n) {
      if (signal.aborted) throw abortReason(signal);
      if (this.error !== null) throw this.#unreachable(this.error);
      if (this.ended) throw new ProxyTransportError("proxy_unreachable", this.#proxy, "连接被代理关闭");
      await this.waitForChange(signal);
    }
    const out = this.buf.subarray(0, n);
    this.buf = this.buf.subarray(n);
    return out;
  }

  async readUntil(delimiter: Buffer, signal: AbortSignal): Promise<Buffer> {
    for (;;) {
      const index = this.buf.indexOf(delimiter);
      if (index >= 0) {
        const out = this.buf.subarray(0, index + delimiter.length);
        this.buf = this.buf.subarray(index + delimiter.length);
        return out;
      }
      if (this.buf.length > MAX_PROXY_HEAD_BYTES) {
        throw new ProxyTransportError("proxy_protocol_error", this.#proxy, "响应头过大");
      }
      if (signal.aborted) throw abortReason(signal);
      if (this.error !== null) throw this.#unreachable(this.error);
      if (this.ended) {
        if (this.buf.length > 0) throw new ProxyTransportError("proxy_protocol_error", this.#proxy, "响应不完整");
        throw new ProxyTransportError("proxy_unreachable", this.#proxy, "连接被代理关闭");
      }
      await this.waitForChange(signal);
    }
  }

  detach(): void {
    this.#sock.off("data", this.onData);
    this.#sock.off("error", this.onError);
    this.#sock.off("close", this.onClose);
  }
}
