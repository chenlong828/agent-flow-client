import { isIP } from "node:net";
import { ConfigError } from "./config-error.ts";
import { readString, type RawTable } from "./config.ts";
import type { AppConfig } from "./config.ts";
import { isValidClientId, resolveClientIdentity } from "./client-identity.ts";

const PROTOCOL_VERSION = "2026-11-07.1";
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "[::1]", "localhost"]);
const PROXY_KEYS = new Set(["enabled", "type", "host", "port", "username", "password"]);
const PROXY_CONNECT_KEYS = ["type", "host", "port", "username", "password"] as const;
const PROXY_HOST_FORBIDDEN = /[\s\u0000-\u001f\u007f/\\@?#[\]]/;
const PROXY_AUTH_CONTROL = /[\u0000-\u001f\u007f]/;
const PROXY_HOST_ERROR =
  "[scheduler.proxy].host 必须是 1–255 个字符的主机名或 IP，且不能含空白、控制字符或 / \\\\ @ ? # [ ]";

function parseSchedulerUrl(
  rawUrl: string,
  allowInsecureHttp: boolean,
): { url: URL; loopback: boolean; insecureHttp: boolean } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new ConfigError("config_invalid", `[scheduler].url 不是合法 URL：${rawUrl}`, 2);
  }
  const loopback = LOOPBACK_HOSTS.has(parsed.hostname);
  const insecureHttp = parsed.protocol === "http:" && !loopback;
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && (loopback || allowInsecureHttp))) {
    throw new ConfigError(
      "scheduler_insecure_url",
      "scheduler.url 必须 HTTPS（http 仅允许 loopback）；受控内网可显式设 [scheduler].allow_insecure_http = true",
      2,
    );
  }
  return { url: parsed, loopback, insecureHttp };
}

function nonEmpty(value: string | undefined): string | undefined {
  return value !== undefined && value.trim() !== "" ? value : undefined;
}

/** 地址来源：`AF_SCHEDULER_URL` > `[scheduler].url`。 */
function schedulerUrl(table: RawTable, env: Record<string, string | undefined>): string | undefined {
  return nonEmpty(env.AF_SCHEDULER_URL) ?? readString(table, "url", "[scheduler].url");
}

function schedulerToken(
  table: RawTable,
  env: Record<string, string | undefined>,
): Pick<AppConfig["scheduler"], "token" | "tokenSource"> {
  const configToken = readString(table, "token", "[scheduler].token");
  const envToken = nonEmpty(env.AF_SCHEDULER_TOKEN);
  if (envToken !== undefined) return { token: envToken, tokenSource: "env" };
  if (configToken !== undefined) return { token: configToken, tokenSource: "config" };
  return { token: null, tokenSource: "none" };
}

/** `[scheduler].allow_unauthenticated` 只接受布尔值；缺省 false。 */
function allowUnauthenticatedOf(table: RawTable): boolean {
  return booleanOf(table, "allow_unauthenticated");
}

/** `[scheduler].allow_insecure_http` 只接受布尔值；缺省 false；不豁免 token 校验。 */
function allowInsecureHttpOf(table: RawTable): boolean {
  return booleanOf(table, "allow_insecure_http");
}

function booleanOf(table: RawTable, key: "allow_unauthenticated" | "allow_insecure_http"): boolean {
  const value = table[key];
  if (value === undefined) return false;
  if (typeof value !== "boolean") {
    throw new ConfigError("config_invalid", `[scheduler].${key} 必须是布尔值`, 2);
  }
  return value;
}

/** 客户端身份（`AF_CLIENT_ID` > 配置 > hostname），并校验合法性。 */
function identityOf(
  table: RawTable,
  env: Record<string, string | undefined>,
  hostname: string,
): Pick<AppConfig["scheduler"], "clientId" | "clientIdSource" | "clientAddress"> {
  const identity = resolveClientIdentity({
    env,
    configId: readString(table, "client_id", "[scheduler].client_id"),
    hostname,
  });
  if (!isValidClientId(identity.clientId)) {
    throw new ConfigError(
      "config_invalid",
      `[scheduler].client_id（来源 ${identity.clientIdSource}）必须是 1–64 个不含空白/控制字符的字符串：${JSON.stringify(identity.clientId)}`,
      2,
    );
  }
  return identity;
}

function isTable(value: unknown): value is RawTable {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateProxyHost(value: unknown): string {
  if (typeof value !== "string" || value.length < 1 || value.length > 255) {
    throw new ConfigError("config_invalid", PROXY_HOST_ERROR, 2);
  }
  if (PROXY_HOST_FORBIDDEN.test(value)) throw new ConfigError("config_invalid", PROXY_HOST_ERROR, 2);
  if (value.includes(":") && isIP(value) !== 6) throw new ConfigError("config_invalid", PROXY_HOST_ERROR, 2);
  return value;
}

function validateProxyPort(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 65535) {
    throw new ConfigError("config_invalid", "[scheduler.proxy].port 必须是 1..65535 的整数", 2);
  }
  return value;
}

function validateProxyCredential(value: unknown, key: "username" | "password"): string | null {
  if (value === undefined) return null;
  if (typeof value !== "string") {
    throw new ConfigError("config_invalid", `[scheduler.proxy].${key} 必须是字符串`, 2);
  }
  if (value === "") return null;
  const bytes = Buffer.byteLength(value, "utf8");
  if (bytes < 1 || bytes > 255 || PROXY_AUTH_CONTROL.test(value)) {
    throw new ConfigError("config_invalid", `[scheduler.proxy].${key} 必须是 1–255 字节且不含控制字符`, 2);
  }
  return value;
}

/** `[scheduler.proxy]`：未知键先拒绝；`enabled=false` 显式直连；空表/仅 enabled=true 直连。 */
function resolveSchedulerProxy(table: RawTable): AppConfig["scheduler"]["proxy"] {
  const raw = table.proxy;
  if (raw === undefined) return null;
  if (!isTable(raw)) throw new ConfigError("config_invalid", "[scheduler.proxy] 必须是表", 2);
  for (const key of Object.keys(raw)) {
    if (!PROXY_KEYS.has(key)) throw new ConfigError("config_invalid", `[scheduler.proxy] 不支持字段 ${key}`, 2);
  }
  const enabled = raw.enabled;
  if (enabled !== undefined) {
    if (typeof enabled !== "boolean") {
      throw new ConfigError("config_invalid", "[scheduler.proxy].enabled 必须是布尔值", 2);
    }
    if (!enabled) return null;
  }
  const hasAny = PROXY_CONNECT_KEYS.some((key) => raw[key] !== undefined);
  if (!hasAny) return null;
  const type = raw.type;
  if (type !== "socks5" && type !== "http") {
    throw new ConfigError("config_invalid", "[scheduler.proxy].type 只能是 socks5 或 http", 2);
  }
  const host = validateProxyHost(raw.host);
  const port = validateProxyPort(raw.port);
  const username = validateProxyCredential(raw.username, "username");
  const password = validateProxyCredential(raw.password, "password");
  if ((username === null) !== (password === null)) {
    throw new ConfigError("config_invalid", "[scheduler.proxy] 的 username 与 password 必须同时配置或同时留空", 2);
  }
  return Object.freeze({ type, host, port, username, password });
}

/** doctor/启动日志共用的脱敏代理摘要（不输出用户名/口令）。 */
export function schedulerProxyDetail(proxy: AppConfig["scheduler"]["proxy"]): string {
  if (proxy === null) return "未配置（直连）";
  const auth = proxy.username !== null && proxy.password !== null ? "已配置认证" : "无认证";
  return `${proxy.type} ${proxy.host}:${proxy.port}（${auth}）`;
}

export function resolveScheduler(
  table: RawTable,
  env: Record<string, string | undefined>,
  hostname: string,
): AppConfig["scheduler"] {
  const rawUrl = schedulerUrl(table, env);
  const { token, tokenSource } = schedulerToken(table, env);
  const allowUnauthenticated = allowUnauthenticatedOf(table);
  const allowInsecureHttp = allowInsecureHttpOf(table);
  const identity = identityOf(table, env, hostname);
  // 无论 [scheduler].url 是否配置都校验 [scheduler.proxy]；非法即退出 2。
  const proxy = resolveSchedulerProxy(table);

  if (rawUrl === undefined) {
    if (token !== null) throw new ConfigError("config_invalid", "[scheduler].token 已配置但 [scheduler].url 为空", 2);
    return {
      url: null,
      token: null,
      tokenSource: "none",
      ...identity,
      allowUnauthenticated,
      allowInsecureHttp,
      insecureHttp: false,
      proxy,
      protocolVersion: PROTOCOL_VERSION,
    };
  }

  const { url: parsed, loopback, insecureHttp } = parseSchedulerUrl(rawUrl, allowInsecureHttp);
  if (token === null && !loopback && !allowUnauthenticated) {
    throw new ConfigError(
      "scheduler_token_missing",
      "非 loopback 的 scheduler 必须配置 token（AF_SCHEDULER_TOKEN 或 [scheduler].token），或在开发期设 [scheduler].allow_unauthenticated = true 走 X-Client-Id 自报身份",
      2,
    );
  }
  return {
    url: parsed.toString().replace(/\/$/, ""),
    token,
    tokenSource,
    ...identity,
    allowUnauthenticated,
    allowInsecureHttp,
    insecureHttp,
    proxy,
    protocolVersion: PROTOCOL_VERSION,
  };
}
