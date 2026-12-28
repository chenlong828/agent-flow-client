/** O-13/O-14 参数校验与分页游标（subagent-observability-v1 §4.2）：非法一律 400 validation_error。 */

import { ObserverError } from "./http-types.ts";
import { isSafeSessionId } from "./subagent-utils.ts";

export type SubagentQueryParams = {
  createdAfterMs: number | null;
  createdBeforeMs: number | null;
  limit: number;
  listCursorOffset: number;
  detailCursorSeq: number;
};

const SUBAGENT_REF_PATTERN = /^sa_[A-Za-z0-9_-]{22}$/;
const ISO_TIME_PATTERN = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2}))?$/;
const CURSOR_TOKEN_PATTERN = /^[A-Za-z0-9_-]+$/;
const LIST_CURSOR_PATTERN = /^sa-list:(\d+)$/;

function throwInvalid(field: string): never {
  throw new ObserverError(400, "validation_error", "参数非法", { field });
}

export function validateSessionId(sessionId: string): void {
  if (!isSafeSessionId(sessionId)) throwInvalid("sessionId");
}

export function validateSubagentRef(subagentRef: string): void {
  if (!SUBAGENT_REF_PATTERN.test(subagentRef)) throwInvalid("subagentRef");
}

export function encodeListCursor(offset: number): string {
  return Buffer.from(`sa-list:${offset}`, "utf8").toString("base64url");
}

function decodeListCursor(raw: string): number | null {
  if (!CURSOR_TOKEN_PATTERN.test(raw)) return null;
  const text = Buffer.from(raw, "base64url").toString("utf8");
  const match = LIST_CURSOR_PATTERN.exec(text);
  if (match === null) return null;
  const value = Number(match[1] ?? "");
  if (!Number.isSafeInteger(value) || value < 0) return null;
  return value;
}

function parseListCursor(raw: string): number {
  const value = decodeListCursor(raw);
  if (value === null) throwInvalid("cursor");
  return value;
}

function parseDetailCursor(raw: string): number {
  if (!/^\d+$/.test(raw)) throwInvalid("cursor");
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) throwInvalid("cursor");
  return value;
}

function parseTimeBound(searchParams: URLSearchParams, name: "createdAfter" | "createdBefore"): number | null {
  const raw = searchParams.get(name);
  if (raw === null) return null;
  if (!ISO_TIME_PATTERN.test(raw)) throwInvalid(name);
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) throwInvalid(name);
  return ms;
}

function parseLimit(searchParams: URLSearchParams): number {
  const raw = searchParams.get("limit");
  if (raw === null) return 100;
  if (!/^\d+$/.test(raw)) throwInvalid("limit");
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 200) throwInvalid("limit");
  return value;
}

export function parseSubagentQuery(searchParams: URLSearchParams, mode: "list" | "detail"): SubagentQueryParams {
  const createdAfterMs = parseTimeBound(searchParams, "createdAfter");
  const createdBeforeMs = parseTimeBound(searchParams, "createdBefore");
  if (createdAfterMs !== null && createdBeforeMs !== null && createdAfterMs >= createdBeforeMs) {
    throwInvalid("createdBefore");
  }
  const limit = parseLimit(searchParams);
  const cursorRaw = searchParams.get("cursor");
  let listCursorOffset = 0;
  let detailCursorSeq = 0;
  if (mode === "list") {
    if (cursorRaw !== null) listCursorOffset = parseListCursor(cursorRaw);
  } else if (cursorRaw !== null) {
    detailCursorSeq = parseDetailCursor(cursorRaw);
  }
  return { createdAfterMs, createdBeforeMs, limit, listCursorOffset, detailCursorSeq };
}
