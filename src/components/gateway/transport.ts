import { GatewayError, mapHttpError, transportError } from "./errors.ts";
import { createProxyFetch, type ProxyFetch, type SchedulerProxyConfig } from "./proxy-fetch.ts";

export type TransportOptions = {
  baseUrl: string;
  token: string | null;
  /** 开发期自报身份（`X-Client-Id`）；有 token 时两者共存，服务端优先 Bearer。 */
  clientId?: string | null;
  /** 可选接入地址（`X-Client-Address`），仅供服务端展示。 */
  clientAddress?: string | null;
  /** 观测面 URL（`X-Observability-Url`）；仅 enabled 时设置。 */
  observabilityUrl?: string | null;
  fetchImpl?: typeof fetch;
  /** 调度器代理配置；未配置为 `null`/缺省时保持原直连路径。 */
  proxy?: SchedulerProxyConfig | null;
  /** 测试注入的代理 fetcher 工厂；生产组合根不传，缺省使用 `createProxyFetch(proxy)`。 */
  proxyFetchFactory?: (proxy: SchedulerProxyConfig) => ProxyFetch;
};

type TransportFetch = (
  url: string,
  init: { method: "GET" | "POST"; headers: Record<string, string>; body?: string | Uint8Array; signal: AbortSignal },
) => Promise<Response>;

export type HttpResult = {
  status: number;
  body: unknown;
  bytes: Uint8Array | null;
};

const BASE_PATH = "/api/v1/executor";
const PROTOCOL_HEADER = "X-Executor-Protocol";
const PROTOCOL_VERSION = "3";

/** HTTP 传输（CMP-gateway）：公共头、超时、错误归一；不重试。 */
export class HttpTransport {
  readonly #options: TransportOptions;
  #proxyFetcher: ProxyFetch | undefined;

  constructor(options: TransportOptions) {
    this.#options = options;
  }

  /**
   * 网络选择优先级（T1 §4.2.3）：`fetchImpl`（整层网络替换，不应用代理）>
   * 已配置代理（`proxyFetchFactory`/`createProxyFetch`）> 原生直连 `fetch`。
   */
  #fetcher(): TransportFetch {
    const options = this.#options;
    const fetchImpl = options.fetchImpl;
    if (fetchImpl !== undefined) {
      return (url, init) => fetchImpl(url, { method: init.method, headers: init.headers, body: init.body as BodyInit, signal: init.signal });
    }
    const proxy = options.proxy ?? null;
    if (proxy !== null) {
      const existing = this.#proxyFetcher;
      let fetcher: ProxyFetch;
      if (existing !== undefined) {
        fetcher = existing;
      } else {
        fetcher = options.proxyFetchFactory !== undefined ? options.proxyFetchFactory(proxy) : createProxyFetch(proxy);
        this.#proxyFetcher = fetcher;
      }
      return (url, init) => fetcher(url, init);
    }
    return (url, init) => fetch(url, { method: init.method, headers: init.headers, body: init.body as BodyInit, signal: init.signal });
  }

  async post(path: string, body: unknown, timeoutMs: number, headers: Record<string, string> = {}): Promise<HttpResult> {
    return await this.#request("POST", path, { body, timeoutMs, headers });
  }

  async get(path: string, timeoutMs: number, headers: Record<string, string> = {}): Promise<HttpResult> {
    return await this.#request("GET", path, { timeoutMs, headers });
  }

  async getBytes(path: string, timeoutMs: number, headers: Record<string, string> = {}): Promise<HttpResult> {
    return await this.#request("GET", path, { timeoutMs, headers, binary: true });
  }

  async postBytes(path: string, bytes: Uint8Array, timeoutMs: number, headers: Record<string, string> = {}): Promise<HttpResult> {
    return await this.#request("POST", path, { timeoutMs, headers, raw: bytes });
  }

  get baseUrl(): string {
    return this.#options.baseUrl;
  }

  get token(): string | null {
    return this.#options.token;
  }

  /** 公共头层：协议、请求 id、鉴权与开发期身份；可选请求头最后合并。 */
  #headers(extraHeaders: Record<string, string>, hasBody: boolean): Record<string, string> {
    const headers: Record<string, string> = {
      [PROTOCOL_HEADER]: PROTOCOL_VERSION,
      "X-Request-Id": crypto.randomUUID(),
      ...extraHeaders,
    };
    const { token, clientId, clientAddress, observabilityUrl } = this.#options;
    if (token !== null) headers.Authorization = `Bearer ${token}`;
    if (clientId !== undefined && clientId !== null) headers["X-Client-Id"] = clientId;
    if (clientAddress !== undefined && clientAddress !== null) headers["X-Client-Address"] = clientAddress;
    if (observabilityUrl !== undefined && observabilityUrl !== null && observabilityUrl !== "") headers["X-Observability-Url"] = observabilityUrl;
    if (hasBody) headers["Content-Type"] = "application/json; charset=utf-8";
    return headers;
  }

  async #request(
    method: "GET" | "POST",
    path: string,
    options: { body?: unknown; timeoutMs: number; headers?: Record<string, string>; binary?: boolean; raw?: Uint8Array },
  ): Promise<HttpResult> {
    const { body, timeoutMs, headers: extraHeaders = {}, binary = false } = options;
    const url = `${this.#options.baseUrl}${BASE_PATH}${path}`;
    const headers = this.#headers(extraHeaders, body !== undefined);
    const payload = options.raw ?? (body === undefined ? undefined : JSON.stringify(body));

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error("timeout"));
    }, timeoutMs);

    try {
      const response = await this.#fetcher()(url, {
        method,
        headers,
        body: payload,
        signal: controller.signal,
      });
      if (binary && response.status === 304) return { status: 304, body: null, bytes: null };
      if (binary && response.ok) {
        const bytes = new Uint8Array(await response.arrayBuffer());
        return { status: response.status, body: null, bytes };
      }
      const text = await response.text();
      let parsed: unknown = null;
      if (text !== "") {
        try {
          parsed = JSON.parse(text);
        } catch {
          if (response.ok) throw new GatewayError("protocol_error", "响应不是合法 JSON");
        }
      }
      if (!response.ok) throw mapHttpError(response.status, parsed, path);
      return { status: response.status, body: parsed, bytes: null };
    } catch (error) {
      throw transportError(error, timedOut);
    } finally {
      clearTimeout(timer);
    }
  }
}
