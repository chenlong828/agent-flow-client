/** Subagent 观测内部共享纯工具：类型收窄、ISO 时间、UTF-8 安全截断、内部键剥离。 */

const INTERNAL_KEY_NAMES = new Set(["sessionId", "attemptId", "childId", "rootSessionId"]);

export type TruncatedText = { text: string; truncated: boolean; originalBytes: number };

export function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

export function asString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

export function asNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

export function asFiniteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function isoOrNull(ms: number | null | undefined): string | null {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return null;
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString();
}

export function eventTimeToIso(value: unknown, fallback: Date): string {
  const ms = asFiniteNumber(value);
  if (ms === null) return fallback.toISOString();
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return fallback.toISOString();
  return date.toISOString();
}

export function truncateUtf8(text: string, maxBytes: number): TruncatedText {
  const originalBytes = Buffer.byteLength(text, "utf8");
  if (originalBytes <= maxBytes) return { text, truncated: false, originalBytes };
  let out = "";
  let used = 0;
  for (const char of text) {
    const bytes = Buffer.byteLength(char, "utf8");
    if (used + bytes > maxBytes) break;
    out += char;
    used += bytes;
  }
  return { text: out, truncated: true, originalBytes };
}

export function stripInternalKeys(value: unknown): unknown {
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const item of value) out.push(stripInternalKeys(item));
    return out;
  }
  const record = asRecord(value);
  if (record === null) return value;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(record)) {
    if (INTERNAL_KEY_NAMES.has(key)) continue;
    out[key] = stripInternalKeys(item);
  }
  return out;
}

export function firstNonNull<T>(...values: Array<T | null | undefined>): T | null {
  for (const value of values) {
    if (value !== null && value !== undefined) return value;
  }
  return null;
}

export function firstFiniteNumber(...values: Array<number | null | undefined>): number | null {
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return null;
}

export function firstEventTimeMs(events: readonly { time?: unknown }[]): number | null {
  for (const event of events) {
    const ms = asFiniteNumber(event.time);
    if (ms !== null) return ms;
  }
  return null;
}

export function isSafeSessionId(value: string): boolean {
  if (value === "." || value === "..") return false;
  return /^[A-Za-z0-9._-]{1,128}$/.test(value);
}
