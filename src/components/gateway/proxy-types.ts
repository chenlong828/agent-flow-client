/** 调度器代理配置（T1 §4.1.1/§4.2.1）；未配置代理时为 `null`。 */
export type SchedulerProxyConfig = {
  type: "socks5" | "http";
  host: string;
  port: number;
  username: string | null;
  password: string | null;
};

/** 代理传输错误阶段（T1 §4.1.3）；与 `GatewayErrorCode` 同名映射。 */
export type ProxyErrorStage =
  | "proxy_unreachable"
  | "proxy_auth_failed"
  | "proxy_connect_failed"
  | "proxy_protocol_error";

/** 仅测试/内部工厂注入测试 CA 使用，不来自 `AppConfig`、不提供生产关闭校验的能力。 */
export type ProxyFetchTls = { ca?: string; rejectUnauthorized?: boolean };

export type ProxyFetchInit = {
  method?: string;
  headers?: HeadersInit;
  body?: string | Uint8Array | ArrayBuffer | ArrayBufferView | null;
  signal?: AbortSignal;
};

export type ProxyFetch = (input: string | URL, init?: ProxyFetchInit) => Promise<Response>;

const STAGE_MESSAGE: Record<ProxyErrorStage, string> = {
  proxy_unreachable: "代理不可达",
  proxy_auth_failed: "代理认证失败",
  proxy_connect_failed: "代理拒绝了目标连接",
  proxy_protocol_error: "代理返回了非法响应",
};

/**
 * 代理传输失败（T1 §4.1.3）：message 只含 `type host:port` 与脱敏 `detail`，
 * 不含用户名/口令/`Proxy-Authorization`。
 */
export class ProxyTransportError extends Error {
  readonly stage: ProxyErrorStage;
  readonly proxyType: "socks5" | "http";
  readonly proxyHost: string;
  readonly proxyPort: number;
  readonly detail?: string;

  constructor(stage: ProxyErrorStage, proxy: SchedulerProxyConfig, detail?: string) {
    const label = `${proxy.type} ${proxy.host}:${proxy.port}`;
    const tail = detail === undefined || detail === "" ? "" : `，${detail}`;
    super(`${STAGE_MESSAGE[stage]}（${label}${tail}）`);
    this.name = "ProxyTransportError";
    this.stage = stage;
    this.proxyType = proxy.type;
    this.proxyHost = proxy.host;
    this.proxyPort = proxy.port;
    this.detail = detail;
  }
}

/** 调用方 AbortSignal 触发时的统一拒绝原因（T1 §4.1.2）。 */
export function abortReason(signal: AbortSignal): Error {
  const reason = signal.reason as unknown;
  if (reason instanceof Error) return reason;
  const error = new Error("The operation was aborted");
  error.name = "AbortError";
  return error;
}

export type ProxyCredentials = { username: string; password: string };

/** 用户名/口令均为非空字符串时才视为配置了认证。 */
export function proxyCredentials(proxy: SchedulerProxyConfig): ProxyCredentials | null {
  if (proxy.username === null || proxy.username === "" || proxy.password === null || proxy.password === "") {
    return null;
  }
  return { username: proxy.username, password: proxy.password };
}

/** `Proxy-Authorization: Basic ...`；未配置认证时返回 `null`。 */
export function basicProxyAuth(proxy: SchedulerProxyConfig): string | null {
  const credentials = proxyCredentials(proxy);
  if (credentials === null) return null;
  const encoded = Buffer.from(`${credentials.username}:${credentials.password}`, "utf8").toString("base64");
  return `Basic ${encoded}`;
}

export type TargetAddress = { host: string; port: number };
