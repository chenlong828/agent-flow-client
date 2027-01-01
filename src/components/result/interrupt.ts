/**
 * 外部可续跑中断分类（REQ-0115 / T1-result §2.2）。
 *
 * 单一可扩展规则表：优先读取 ACP JSON-RPC 错误的结构化 `data` 对象层；没有可核验的
 * 结构化字段时，才用受限的 `turn failed` 消息信封兜底。未命中、未知、字段非法或来源不是
 * `session/prompt` 时一律返回 `null`（调用方保持既有 `prompt_failed`/failed 终态）。
 *
 * 新增可续跑类别：在 `EXTERNAL_INTERRUPT_RULES` 增加一条结构化字段条件，并同步 orchestrator
 * 外部码清单/UI 标签/测试/文档；默认分支永远终止，不做通用文案模糊匹配。
 */

export const EXTERNAL_INTERRUPT_CODES = [
  "external_gateway_auth_failed",
  "external_upstream_unavailable",
  "external_network_failed",
] as const;

export type ExternalInterruptCode = (typeof EXTERNAL_INTERRUPT_CODES)[number];

export const AUTH_FAILURE_HTTP_STATUSES: readonly number[] = [401, 403];
export const AUTH_FAILURE_CODES: readonly string[] = [
  "authentication_failed",
  "invalid_api_key",
  "unauthorized",
  "permission_denied",
];
export const AUTH_FAILURE_TYPES: readonly string[] = ["authentication_error", "permission_error"];

export const UPSTREAM_FAILURE_HTTP_STATUSES: readonly number[] = [408, 429];
export const UPSTREAM_FAILURE_CODES: readonly string[] = [
  "rate_limit_exceeded",
  "overloaded",
  "service_unavailable",
  "api_error",
  "upstream_error",
  "server_error",
  "internal_server_error",
];
export const UPSTREAM_FAILURE_TYPES: readonly string[] = [
  "rate_limit_error",
  "api_error",
  "overloaded_error",
  "server_error",
];

/** 网络错误尾段允许的独立 token（词边界）。 */
export const NETWORK_ERROR_TOKENS: readonly string[] = [
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EPIPE",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_SOCKET",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
];

/** 网络错误尾段允许的精确短句（trim + 忽略大小写后整段相等）。 */
export const NETWORK_ERROR_PHRASES: readonly string[] = ["fetch failed", "socket hang up", "network error"];

/** 从结构化对象层/受限信封提取出的可核验字段（只认这三个来源字段）。 */
export type StructuredFailureFields = {
  readonly httpStatuses: readonly number[];
  readonly statuses: readonly number[];
  readonly codes: readonly string[];
  readonly types: readonly string[];
};

/**
 * 一条外部可续跑规则：字段集合任一命中即产出对应 `error.code`。
 * `matchNetworkText` 用于第 3 条网络码/短句（结构化 code/type 或受限尾段）。
 */
export type ExternalInterruptRule = {
  readonly code: ExternalInterruptCode;
  readonly httpStatuses?: readonly number[];
  readonly httpStatusRange?: { readonly min: number; readonly max: number };
  readonly codes?: readonly string[];
  readonly types?: readonly string[];
  readonly matchNetworkText?: boolean;
};

/** 按优先级排列的唯一规则表（2.2.1：认证失败 → 上游不可用 → 网络失败）。 */
export const EXTERNAL_INTERRUPT_RULES: readonly ExternalInterruptRule[] = [
  {
    code: "external_gateway_auth_failed",
    httpStatuses: AUTH_FAILURE_HTTP_STATUSES,
    codes: AUTH_FAILURE_CODES,
    types: AUTH_FAILURE_TYPES,
  },
  {
    code: "external_upstream_unavailable",
    httpStatuses: UPSTREAM_FAILURE_HTTP_STATUSES,
    httpStatusRange: { min: 500, max: 599 },
    codes: UPSTREAM_FAILURE_CODES,
    types: UPSTREAM_FAILURE_TYPES,
  },
  {
    code: "external_network_failed",
    matchNetworkText: true,
  },
];

const HTTP_JSON_ENVELOPES: readonly RegExp[] = [
  /^(?:-?\d+:\s*)?Internal error:\s*turn failed:\s*(\d{3}):\s*(\{.*\})$/,
  /^(?:-?\d+:\s*)?turn failed:\s*(\d{3}):\s*(\{.*\})$/,
];

const NETWORK_ENVELOPE = /^(?:-?\d+:\s*)?(?:Internal error:\s*)?turn failed:\s*(.+)$/;

const NETWORK_TOKEN_PATTERN = new RegExp(`\\b(?:${NETWORK_ERROR_TOKENS.join("|")})\\b`);

const MAX_DATA_LAYERS = 4;

type MutableFields = {
  httpStatuses: number[];
  statuses: number[];
  codes: string[];
  types: string[];
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidHttpStatus(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 599;
}

function collectFields(source: Record<string, unknown>, target: MutableFields): void {
  if (isValidHttpStatus(source.httpStatus)) target.httpStatuses.push(source.httpStatus);
  if (isValidHttpStatus(source.status)) target.statuses.push(source.status);
  if (typeof source.code === "string" && source.code !== "") target.codes.push(source.code);
  if (typeof source.type === "string" && source.type !== "") target.types.push(source.type);
}

function hasFields(fields: MutableFields): boolean {
  return (
    fields.httpStatuses.length > 0 ||
    fields.statuses.length > 0 ||
    fields.codes.length > 0 ||
    fields.types.length > 0
  );
}

/** 在 `data` 及其嵌套对象层（如 `upstream`/`details`）中查找可核验的结构化字段。 */
function extractStructuredFields(data: unknown): MutableFields | null {
  if (!isPlainObject(data)) return null;
  const fields: MutableFields = { httpStatuses: [], statuses: [], codes: [], types: [] };
  const seen = new Set<object>();
  const queue: Array<{ value: Record<string, unknown>; depth: number }> = [{ value: data, depth: 0 }];
  while (queue.length > 0) {
    const current = queue.shift() as { value: Record<string, unknown>; depth: number };
    if (seen.has(current.value)) continue;
    seen.add(current.value);
    collectFields(current.value, fields);
    if (current.depth >= MAX_DATA_LAYERS) continue;
    for (const nested of Object.values(current.value)) {
      if (isPlainObject(nested) && !seen.has(nested)) {
        queue.push({ value: nested, depth: current.depth + 1 });
      }
    }
  }
  return hasFields(fields) ? fields : null;
}

/** 网络码/短句匹配：独立 token（词边界）或整段精确短句。 */
export function matchesNetworkFailureText(text: string): boolean {
  if (NETWORK_TOKEN_PATTERN.test(text)) return true;
  const normalized = text.trim().toLowerCase();
  return NETWORK_ERROR_PHRASES.includes(normalized);
}

function matchRule(rule: ExternalInterruptRule, fields: StructuredFailureFields): boolean {
  const statuses = [...fields.httpStatuses, ...fields.statuses];
  if (rule.httpStatuses !== undefined && statuses.some((status) => rule.httpStatuses?.includes(status) === true)) {
    return true;
  }
  if (rule.httpStatusRange !== undefined) {
    const range = rule.httpStatusRange;
    if (statuses.some((status) => status >= range.min && status <= range.max)) return true;
  }
  if (rule.codes !== undefined && fields.codes.some((code) => rule.codes?.includes(code) === true)) return true;
  if (rule.types !== undefined && fields.types.some((type) => rule.types?.includes(type) === true)) return true;
  if (rule.matchNetworkText === true) {
    if ([...fields.codes, ...fields.types].some((value) => matchesNetworkFailureText(value))) return true;
  }
  return false;
}

/** 按规则表优先级映射结构化字段；未命中返回 null（默认终止）。 */
export function matchExternalInterruptFields(fields: StructuredFailureFields): ExternalInterruptCode | null {
  for (const rule of EXTERNAL_INTERRUPT_RULES) {
    if (matchRule(rule, fields)) return rule.code;
  }
  return null;
}

/**
 * 受限 `turn failed: <httpStatus>: <json>` 信封解析。
 * 返回 `matched=false` 表示消息不是该信封；`matched=true, code=null` 表示信封命中但 JSON 非法、
 * 字段不合法或内联状态码与 JSON 状态冲突，必须终止分类（不得再退化到网络信封）。
 */
function classifyHttpEnvelope(message: string): { matched: boolean; code: ExternalInterruptCode | null } {
  for (const pattern of HTTP_JSON_ENVELOPES) {
    const match = pattern.exec(message);
    if (match === null) continue;
    const inlineStatus = Number(match[1]);
    if (!isValidHttpStatus(inlineStatus)) return { matched: true, code: null };
    let body: unknown;
    try {
      body = JSON.parse(match[2] as string);
    } catch {
      return { matched: true, code: null };
    }
    if (!isPlainObject(body)) return { matched: true, code: null };
    for (const key of ["httpStatus", "status"] as const) {
      const value = body[key];
      if (isValidHttpStatus(value) && value !== inlineStatus) return { matched: true, code: null };
    }
    const fields: MutableFields = { httpStatuses: [inlineStatus], statuses: [], codes: [], types: [] };
    collectFields(body, fields);
    return { matched: true, code: matchExternalInterruptFields(fields) };
  }
  return { matched: false, code: null };
}

function classifyNetworkEnvelope(message: string): ExternalInterruptCode | null {
  const match = NETWORK_ENVELOPE.exec(message);
  if (match === null) return null;
  return matchesNetworkFailureText(match[1] as string) ? "external_network_failed" : null;
}

/**
 * 分类 `session/prompt` 失败（T1 §2.2）：
 * 1. 结构化 `data` 对象层有可核验字段时，以结构化字段为准（未命中即终止，不回退信封）；
 * 2. 否则尝试受限 HTTP JSON 信封（解析失败/状态冲突即终止）；
 * 3. 否则尝试受限网络错误信封；
 * 4. 其余一律返回 null。
 */
export function classifyPromptFailure(message: string, data?: unknown): ExternalInterruptCode | null {
  const structured = extractStructuredFields(data);
  if (structured !== null) return matchExternalInterruptFields(structured);
  const envelope = classifyHttpEnvelope(message);
  if (envelope.matched) return envelope.code;
  return classifyNetworkEnvelope(message);
}
