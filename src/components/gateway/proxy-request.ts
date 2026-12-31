import * as http from "node:http";
import * as net from "node:net";
import {
  abortReason,
  basicProxyAuth,
  ProxyTransportError,
  type ProxyFetchInit,
  type SchedulerProxyConfig,
} from "./proxy-types.ts";
import { nodeResponseToFetch } from "./proxy-response.ts";

export type NodeRequestOptions = {
  proxy: SchedulerProxyConfig;
  targetUrl: URL;
  init: ProxyFetchInit;
  signal: AbortSignal;
  createConnection?: () => net.Socket;
  viaProxyPlain?: boolean;
};

function headersToRecord(headers: HeadersInit | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (headers === undefined) return out;
  if (headers instanceof Headers) {
    headers.forEach((value, key) => {
      out[key] = value;
    });
    return out;
  }
  if (Array.isArray(headers)) {
    for (const pair of headers) {
      const key = pair[0];
      const value = pair[1];
      if (key !== undefined && value !== undefined) out[String(key)] = String(value);
    }
    return out;
  }
  for (const [key, value] of Object.entries(headers)) out[key] = value;
  return out;
}

function bodyBytes(body: ProxyFetchInit["body"]): Buffer | undefined {
  if (body === undefined || body === null) return undefined;
  if (typeof body === "string") return Buffer.from(body, "utf8");
  if (body instanceof Uint8Array) return Buffer.from(body);
  if (body instanceof ArrayBuffer) return Buffer.from(new Uint8Array(body));
  if (ArrayBuffer.isView(body)) return Buffer.from(new Uint8Array(body.buffer, body.byteOffset, body.byteLength));
  throw new TypeError("代理传输不支持该请求体类型");
}

function buildRequestHeaders(
  rawHeaders: HeadersInit | undefined,
  targetUrl: URL,
  body: Buffer | undefined,
): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(headersToRecord(rawHeaders))) {
    const lower = key.toLowerCase();
    if (lower === "proxy-authorization" || lower === "host" || lower === "connection") continue;
    if (body !== undefined && lower === "content-length") continue;
    headers[key] = value;
  }
  headers.host = targetUrl.host;
  headers.connection = "close";
  if (body !== undefined) headers["content-length"] = String(body.byteLength);
  return headers;
}

function buildNodeRequestOptions(input: {
  proxy: SchedulerProxyConfig;
  targetUrl: URL;
  headers: Record<string, string>;
  method: string;
  createConnection?: () => net.Socket;
  viaProxyPlain?: boolean;
}): http.RequestOptions {
  if (input.viaProxyPlain === true) {
    const auth = basicProxyAuth(input.proxy);
    const headers = auth === null ? input.headers : { ...input.headers, "proxy-authorization": auth };
    return {
      host: input.proxy.host,
      port: input.proxy.port,
      method: input.method,
      path: input.targetUrl.toString(),
      headers,
      agent: false,
    };
  }
  const requestOptions: http.RequestOptions = {
    method: input.method,
    path: `${input.targetUrl.pathname}${input.targetUrl.search}`,
    headers: input.headers,
  };
  if (input.createConnection !== undefined) {
    requestOptions.createConnection = input.createConnection as http.RequestOptions["createConnection"];
  }
  return requestOptions;
}

function mapProxyRequestError(
  proxy: SchedulerProxyConfig,
  error: unknown,
  signal: AbortSignal,
  viaProxyPlain: boolean,
): unknown {
  if (error instanceof ProxyTransportError) return error;
  if (signal.aborted) return abortReason(signal);
  if (!viaProxyPlain) return error;
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (typeof code === "string" && code.startsWith("HPE_")) {
    return new ProxyTransportError("proxy_protocol_error", proxy, code);
  }
  return new ProxyTransportError("proxy_unreachable", proxy, typeof code === "string" ? code : "连接被代理关闭");
}

/** 发送 HTTP/1.1 请求：明文经 HTTP 代理绝对 URI 转发，或经已建立隧道（SOCKS5/CONNECT）直发目标。 */
export function issueNodeRequest(options: NodeRequestOptions): Promise<Response> {
  const { proxy, targetUrl, init, signal, createConnection, viaProxyPlain } = options;
  const method = (init.method ?? "GET").toUpperCase();
  const body = bodyBytes(init.body);
  const headers = buildRequestHeaders(init.headers, targetUrl, body);
  const requestOptions = buildNodeRequestOptions({ proxy, targetUrl, headers, method, createConnection, viaProxyPlain });
  let created: http.ClientRequest | undefined;
  try {
    created = http.request(requestOptions);
  } catch (error) {
    return Promise.reject(error);
  }
  if (created === undefined) return Promise.reject(new Error("代理请求创建失败"));
  const request = created;
  return new Promise<Response>((resolve, reject) => {
    let settled = false;
    function cleanup(): void {
      signal.removeEventListener("abort", onAbort);
    }
    function onAbort(): void {
      const error = abortReason(signal);
      cleanup();
      if (!settled) {
        settled = true;
        reject(error);
      }
      request.destroy(error);
    }
    function onError(error: Error): void {
      if (settled) return;
      settled = true;
      cleanup();
      reject(mapProxyRequestError(proxy, error, signal, viaProxyPlain === true));
    }
    function onResponse(response: http.IncomingMessage): void {
      if (settled) {
        response.destroy();
        return;
      }
      if (viaProxyPlain === true && response.statusCode === 407) {
        response.resume();
        settled = true;
        cleanup();
        request.destroy();
        reject(new ProxyTransportError("proxy_auth_failed", proxy, "HTTP 407"));
        return;
      }
      settled = true;
      resolve(nodeResponseToFetch(response, request, method, signal, cleanup));
    }
    request.on("response", onResponse);
    request.on("error", onError);
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    if (body === undefined) request.end();
    else request.end(body);
  });
}
