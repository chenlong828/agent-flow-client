import * as net from "node:net";
import * as tls from "node:tls";
import {
  abortReason,
  basicProxyAuth,
  proxyCredentials,
  ProxyTransportError,
  type ProxyCredentials,
  type ProxyFetchTls,
  type SchedulerProxyConfig,
  type TargetAddress,
} from "./proxy-types.ts";
import { ProxySocketReader } from "./proxy-reader.ts";
import { finishTunnel } from "./proxy-socket.ts";

/** SOCKS5（RFC 1928 CONNECT + RFC 1929 认证）握手后保留隧道 socket。 */
export async function socks5Handshake(
  sock: net.Socket,
  proxy: SchedulerProxyConfig,
  target: TargetAddress,
  signal: AbortSignal,
): Promise<void> {
  const reader = new ProxySocketReader(sock, proxy);
  const credentials = proxyCredentials(proxy);
  await socksNegotiate(sock, reader, proxy, credentials, signal);
  await socksConnectRequest(sock, reader, proxy, target, signal);
  finishTunnel(sock, reader);
}

async function socksNegotiate(
  sock: net.Socket,
  reader: ProxySocketReader,
  proxy: SchedulerProxyConfig,
  credentials: ProxyCredentials | null,
  signal: AbortSignal,
): Promise<void> {
  sock.write(Buffer.from(credentials !== null ? [0x05, 0x01, 0x02] : [0x05, 0x01, 0x00]));
  const greeting = await reader.readExactly(2, signal);
  if (greeting[0] !== 0x05) throw new ProxyTransportError("proxy_protocol_error", proxy, "SOCKS5 版本非法");
  const method = greeting[1];
  if (method === 0xff) throw new ProxyTransportError("proxy_auth_failed", proxy, "SOCKS5 未接受认证方式");
  if (method === 0x02) {
    if (credentials === null) throw new ProxyTransportError("proxy_auth_failed", proxy, "代理要求用户名/密码认证");
    await socksAuthenticate(sock, reader, proxy, credentials, signal);
    return;
  }
  if (method !== 0x00 || credentials !== null) {
    throw new ProxyTransportError("proxy_protocol_error", proxy, "SOCKS5 返回不支持的认证方式");
  }
}

async function socksAuthenticate(
  sock: net.Socket,
  reader: ProxySocketReader,
  proxy: SchedulerProxyConfig,
  credentials: ProxyCredentials,
  signal: AbortSignal,
): Promise<void> {
  const user = Buffer.from(credentials.username, "utf8");
  const pass = Buffer.from(credentials.password, "utf8");
  sock.write(Buffer.concat([Buffer.from([0x01, user.length]), user, Buffer.from([pass.length]), pass]));
  const reply = await reader.readExactly(2, signal);
  if (reply[0] !== 0x01) throw new ProxyTransportError("proxy_protocol_error", proxy, "SOCKS5 认证响应非法");
  if (reply[1] !== 0x00) throw new ProxyTransportError("proxy_auth_failed", proxy, "SOCKS5 用户名/密码错误");
}

async function socksConnectRequest(
  sock: net.Socket,
  reader: ProxySocketReader,
  proxy: SchedulerProxyConfig,
  target: TargetAddress,
  signal: AbortSignal,
): Promise<void> {
  const portBytes = Buffer.from([(target.port >> 8) & 0xff, target.port & 0xff]);
  const ipVersion = net.isIP(target.host);
  let address: Buffer;
  if (ipVersion === 4) {
    address = Buffer.concat([Buffer.from([0x01]), parseIpv4(target.host), portBytes]);
  } else if (ipVersion === 6) {
    address = Buffer.concat([Buffer.from([0x04]), expandIpv6(target.host), portBytes]);
  } else {
    const hostBytes = Buffer.from(target.host, "utf8");
    if (hostBytes.length > 255) throw new ProxyTransportError("proxy_protocol_error", proxy, "目标主机名过长");
    address = Buffer.concat([Buffer.from([0x03, hostBytes.length]), hostBytes, portBytes]);
  }
  sock.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), address]));
  const head = await reader.readExactly(4, signal);
  if (head[0] !== 0x05) throw new ProxyTransportError("proxy_protocol_error", proxy, "SOCKS5 响应版本非法");
  const reply = head[1];
  await consumeReplyAddress(reader, head[3], proxy, signal);
  if (reply !== 0x00) throw new ProxyTransportError("proxy_connect_failed", proxy, `REP=${String(reply)}`);
}

async function consumeReplyAddress(
  reader: ProxySocketReader,
  atyp: number | undefined,
  proxy: SchedulerProxyConfig,
  signal: AbortSignal,
): Promise<void> {
  if (atyp === 0x01) {
    await reader.readExactly(6, signal);
    return;
  }
  if (atyp === 0x04) {
    await reader.readExactly(18, signal);
    return;
  }
  if (atyp === 0x03) {
    const length = await reader.readExactly(1, signal);
    await reader.readExactly((length[0] ?? 0) + 2, signal);
    return;
  }
  throw new ProxyTransportError("proxy_protocol_error", proxy, "SOCKS5 地址类型非法");
}

function parseIpv4(host: string): Buffer {
  return Buffer.from(host.split(".").map((part) => Number(part)));
}

function expandIpv6(host: string): Buffer {
  const sections = host.split("::");
  const left = sections.at(0);
  const right = sections.at(1);
  const head = left === undefined || left === "" ? [] : left.split(":");
  const tail = right === undefined || right === "" ? [] : right.split(":");
  const fill = Math.max(0, 8 - head.length - tail.length);
  const groups = [...head, ...Array<string>(fill).fill("0"), ...tail];
  const out = Buffer.alloc(16);
  for (let index = 0; index < 8; index += 1) {
    const group = groups[index] ?? "0";
    out.writeUInt16BE(Number.parseInt(group, 16), index * 2);
  }
  return out;
}

/** HTTP 代理 HTTPS 目标：`CONNECT <authority> HTTP/1.1` + 可选 Basic 认证。 */
export async function httpConnectHandshake(
  sock: net.Socket,
  proxy: SchedulerProxyConfig,
  target: TargetAddress,
  signal: AbortSignal,
): Promise<void> {
  const reader = new ProxySocketReader(sock, proxy);
  const authority = formatAuthority(target);
  const lines = [`CONNECT ${authority} HTTP/1.1`, `Host: ${authority}`, "Proxy-Connection: Keep-Alive"];
  const auth = basicProxyAuth(proxy);
  if (auth !== null) lines.push(`Proxy-Authorization: ${auth}`);
  sock.write(Buffer.from(`${lines.join("\r\n")}\r\n\r\n`, "latin1"));
  const raw = await reader.readUntil(Buffer.from("\r\n\r\n"), signal);
  const statusLine = raw.toString("latin1").split("\r\n")[0] ?? "";
  const match = /^HTTP\/1\.[01] (\d{3}) /.exec(statusLine);
  if (match === null) throw new ProxyTransportError("proxy_protocol_error", proxy, "HTTP 代理响应行非法");
  const status = Number(match[1]);
  if (status === 407) throw new ProxyTransportError("proxy_auth_failed", proxy, "HTTP 407");
  if (status < 200 || status >= 300) throw new ProxyTransportError("proxy_connect_failed", proxy, `HTTP ${String(status)}`);
  finishTunnel(sock, reader);
}

function formatAuthority(target: TargetAddress): string {
  return net.isIP(target.host) === 6 ? `[${target.host}]:${target.port}` : `${target.host}:${target.port}`;
}

/** 在已建立隧道 socket 上做目标 TLS：默认系统 CA + 主机名校验；域名发 SNI、IP 不发。 */
export async function wrapTls(
  raw: net.Socket,
  targetHost: string,
  tlsOptions: ProxyFetchTls | undefined,
  signal: AbortSignal,
): Promise<tls.TLSSocket> {
  if (signal.aborted) {
    raw.destroy();
    throw abortReason(signal);
  }
  return await new Promise<tls.TLSSocket>((resolve, reject) => {
    const options: tls.ConnectionOptions = {
      socket: raw,
      host: targetHost,
      ...(net.isIP(targetHost) === 0 ? { servername: targetHost } : {}),
      ...(tlsOptions?.ca === undefined ? {} : { ca: tlsOptions.ca }),
      rejectUnauthorized: tlsOptions?.rejectUnauthorized ?? true,
    };
    const tlsSocket = tls.connect(options);
    function cleanup(): void {
      tlsSocket.off("secureConnect", onSecure);
      tlsSocket.off("error", onError);
      signal.removeEventListener("abort", onAbort);
    }
    function onSecure(): void {
      cleanup();
      tlsSocket.on("error", ignoreTlsError);
      resolve(tlsSocket);
    }
    function onError(error: Error): void {
      cleanup();
      raw.destroy();
      reject(error);
    }
    function onAbort(): void {
      cleanup();
      raw.destroy();
      reject(abortReason(signal));
    }
    tlsSocket.once("secureConnect", onSecure);
    tlsSocket.once("error", onError);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function ignoreTlsError(): void {
  // 握手成功后由 http.request/响应流接管错误；保留空监听避免切换窗口内未处理 error 崩溃。
}
