/** DSH v4 会话日志只读读取（subagent-observability-v1 §2.1/§4.6）：不写 DSH home、不依赖 zstd CLI。 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { zstdDecompressSync } from "node:zlib";
import { asFiniteNumber, asNonEmptyString, asRecord } from "./subagent-utils.ts";

export const DSH_SESSION_ZSTD_FILE = "session.v4.jsonl.zstd";
export const DSH_SESSION_PLAIN_FILE = "session.v4.jsonl";
export const MAX_COMPRESSED_BYTES = 16 * 1024 * 1024;
export const MAX_DECOMPRESSED_BYTES = 32 * 1024 * 1024;
export const MAX_CACHE_ENTRIES = 128;
export const MAX_CACHE_BYTES = 64 * 1024 * 1024;

export type SubagentLogFailureReason = "missing" | "corrupt_log" | "unsupported_format" | "too_large";
export type DshLogEvent = { type?: unknown; seq?: unknown; time?: unknown; data?: unknown };
export type DshSessionHeader = {
  id: string;
  version: number;
  createdAt: number | null;
  parentSession: string | null;
  origin: string | null;
  delegationDepth: number | null;
};
export type DshLogFingerprint = { sessionId: string; sizeBytes: number; mtimeMs: number };
export type ReadDshSessionOptions = { maxCompressedBytes?: number; maxDecompressedBytes?: number };

type DshSessionReadOk = {
  ok: true;
  header: DshSessionHeader;
  events: DshLogEvent[];
  fingerprint: DshLogFingerprint;
  compressedBytes: number;
  decompressedBytes: number;
};
export type DshSessionReadResult = DshSessionReadOk | { ok: false; reason: SubagentLogFailureReason };

type LocatedSessionFile = { path: string; compressed: boolean };
type SourceLimits = { maxCompressed: number; maxDecompressed: number };

type CacheEntry = {
  key: string;
  namespace: string;
  sessionId: string;
  value: DshSessionReadOk;
  weight: number;
};

const ZSTD_MAGIC = 0xfd2fb528;
const SKIPPABLE_MAGIC_MASK = 0xfffffff0;
const SKIPPABLE_MAGIC = 0x184d2a50;
const FCS_SIZES = [0, 2, 4, 8];
const DICT_SIZES = [0, 1, 2, 4];

function cacheKey(namespace: string, fingerprint: DshLogFingerprint): string {
  return `${namespace}\0${fingerprint.sessionId}\0${fingerprint.sizeBytes}\0${fingerprint.mtimeMs}`;
}

/** 进程内解析结果缓存：键含 dshHome+sessionId+size+mtime，LRU，≤128 条。 */
export class SubagentLogCache {
  readonly #maxEntries: number;
  readonly #maxBytes: number;
  readonly #entries = new Map<string, CacheEntry>();
  #totalBytes = 0;

  constructor(options: { maxEntries?: number; maxBytes?: number } = {}) {
    this.#maxEntries = options.maxEntries ?? MAX_CACHE_ENTRIES;
    this.#maxBytes = options.maxBytes ?? MAX_CACHE_BYTES;
  }

  get(namespace: string, fingerprint: DshLogFingerprint): DshSessionReadOk | null {
    const key = cacheKey(namespace, fingerprint);
    const entry = this.#entries.get(key);
    if (entry === undefined) return null;
    this.#entries.delete(key);
    this.#entries.set(key, entry);
    return entry.value;
  }

  set(namespace: string, fingerprint: DshLogFingerprint, value: DshSessionReadOk): void {
    const key = cacheKey(namespace, fingerprint);
    for (const [existingKey, existing] of this.#entries) {
      if (existing.namespace !== namespace || existing.sessionId !== fingerprint.sessionId) continue;
      this.#entries.delete(existingKey);
      this.#totalBytes -= existing.weight;
    }
    const weight = Math.max(1, value.decompressedBytes);
    this.#entries.set(key, { key, namespace, sessionId: fingerprint.sessionId, value, weight });
    this.#totalBytes += weight;
    this.#trim();
  }

  invalidate(namespace: string, sessionId: string): void {
    for (const [existingKey, existing] of this.#entries) {
      if (existing.namespace !== namespace || existing.sessionId !== sessionId) continue;
      this.#entries.delete(existingKey);
      this.#totalBytes -= existing.weight;
    }
  }

  size(): number {
    return this.#entries.size;
  }

  #trim(): void {
    while (this.#entries.size > this.#maxEntries || (this.#totalBytes > this.#maxBytes && this.#entries.size > 1)) {
      const first = this.#entries.keys().next();
      if (first.done === true) return;
      const entry = this.#entries.get(first.value);
      this.#entries.delete(first.value);
      if (entry !== undefined) this.#totalBytes -= entry.weight;
    }
  }
}

function isExistingFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function locateSessionFile(dshHome: string, sessionId: string): LocatedSessionFile | null {
  const sessionsRoot = join(dshHome, "sessions");
  let entries;
  try {
    entries = readdirSync(sessionsRoot, { withFileTypes: true });
  } catch {
    return null;
  }
  const projects: string[] = [];
  for (const entry of entries) {
    if (entry.isDirectory()) projects.push(entry.name);
  }
  projects.sort();
  for (const project of projects) {
    const base = join(sessionsRoot, project, sessionId);
    const zstdPath = join(base, DSH_SESSION_ZSTD_FILE);
    if (isExistingFile(zstdPath)) return { path: zstdPath, compressed: true };
    const plainPath = join(base, DSH_SESSION_PLAIN_FILE);
    if (isExistingFile(plainPath)) return { path: plainPath, compressed: false };
  }
  return null;
}

function isNotFound(error: unknown): boolean {
  const record = asRecord(error);
  return record?.code === "ENOENT" || record?.code === "ENOTDIR";
}

function parseFrameHeader(
  bytes: Uint8Array,
  start: number,
): { end: number; skip: boolean; blocksStart: number; hasChecksum: boolean } | "torn" | "corrupt" {
  const remaining = bytes.length - start;
  if (remaining < 4) return "torn";
  const view = new DataView(bytes.buffer, bytes.byteOffset + start, remaining);
  const magic = view.getUint32(0, true);
  if ((magic & SKIPPABLE_MAGIC_MASK) === SKIPPABLE_MAGIC) {
    if (remaining < 8) return "torn";
    const end = start + 8 + view.getUint32(4, true);
    return end > bytes.length ? "torn" : { end, skip: true, blocksStart: end, hasChecksum: false };
  }
  if (magic !== ZSTD_MAGIC) return "corrupt";
  if (remaining < 5) return "torn";
  const descriptor = view.getUint8(4);
  if ((descriptor & 0x08) !== 0) return "corrupt";
  const fcsFlag = descriptor >> 6;
  const singleSegment = (descriptor & 0x20) !== 0;
  const hasChecksum = (descriptor & 0x04) !== 0;
  const dictSize = DICT_SIZES[descriptor & 0x03] ?? 0;
  let fcsSize = FCS_SIZES[fcsFlag] ?? 0;
  if (fcsFlag === 0 && singleSegment) fcsSize = 1;
  const blocksStart = start + 5 + (singleSegment ? 0 : 1) + dictSize + fcsSize;
  if (blocksStart > bytes.length) return "torn";
  return { end: 0, skip: false, blocksStart, hasChecksum };
}

function scanFrameEnd(bytes: Uint8Array, start: number): { end: number; skip: boolean } | "torn" | "corrupt" {
  const header = parseFrameHeader(bytes, start);
  if (header === "torn" || header === "corrupt") return header;
  if (header.skip) return { end: header.end, skip: true };
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let position = header.blocksStart;
  while (true) {
    if (position + 3 > bytes.length) return "torn";
    const blockHeader = view.getUint8(position) | (view.getUint8(position + 1) << 8) | (view.getUint8(position + 2) << 16);
    position += 3;
    const last = (blockHeader & 1) === 1;
    const blockType = (blockHeader >> 1) & 3;
    const blockSize = blockHeader >> 3;
    if (blockType === 3) return "corrupt";
    position += blockType === 1 ? 1 : blockSize;
    if (position > bytes.length) return "torn";
    if (last) break;
  }
  if (header.hasChecksum) {
    position += 4;
    if (position > bytes.length) return "torn";
  }
  return { end: position, skip: false };
}

function isTooLargeError(error: unknown): boolean {
  const record = asRecord(error);
  if (record?.code === "ERR_BUFFER_TOO_LARGE") return true;
  return error instanceof Error && /larger than/.test(error.message);
}

function decodeZstd(
  bytes: Uint8Array,
  maxDecompressedBytes: number,
): { ok: true; buffer: Buffer } | { ok: false; reason: "corrupt_log" | "too_large" } {
  const chunks: Buffer[] = [];
  let total = 0;
  let position = 0;
  while (position < bytes.length) {
    const scan = scanFrameEnd(bytes, position);
    if (scan === "torn") break;
    if (scan === "corrupt") return { ok: false, reason: "corrupt_log" };
    if (!scan.skip) {
      const frame = bytes.subarray(position, scan.end);
      let out: Uint8Array;
      try {
        out = zstdDecompressSync(frame, { maxOutputLength: Math.max(0, maxDecompressedBytes - total) });
      } catch (error) {
        if (isTooLargeError(error)) return { ok: false, reason: "too_large" };
        return { ok: false, reason: "corrupt_log" };
      }
      total += out.byteLength;
      chunks.push(Buffer.from(out));
    }
    position = scan.end;
  }
  if (total > maxDecompressedBytes) return { ok: false, reason: "too_large" };
  if (chunks.length === 1) {
    const only = chunks[0];
    return { ok: true, buffer: only ?? Buffer.alloc(0) };
  }
  return { ok: true, buffer: Buffer.concat(chunks, total) };
}

type ParsedLog = { ok: true; header: DshSessionHeader; events: DshLogEvent[] } | { ok: false; reason: SubagentLogFailureReason };

function parseHeaderObject(value: unknown): DshSessionHeader | "corrupt_log" | "unsupported_format" {
  const record = asRecord(value);
  if (record === null) return "unsupported_format";
  if (record.type !== "session") return "unsupported_format";
  if (record.version !== 4) return "unsupported_format";
  const id = asNonEmptyString(record.id);
  if (id === null) return "corrupt_log";
  return {
    id,
    version: 4,
    createdAt: asFiniteNumber(record.createdAt),
    parentSession: asNonEmptyString(record.parentSession),
    origin: asNonEmptyString(record.origin),
    delegationDepth: asFiniteNumber(record.delegationDepth),
  };
}

function parseLogBytes(buffer: Buffer): ParsedLog {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
  } catch {
    return { ok: false, reason: "corrupt_log" };
  }
  const lines = text.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  if (lines.length === 0) return { ok: false, reason: "corrupt_log" };
  let headerValue: unknown;
  try {
    headerValue = JSON.parse(lines[0] ?? "");
  } catch {
    return { ok: false, reason: "corrupt_log" };
  }
  const header = parseHeaderObject(headerValue);
  if (header === "corrupt_log" || header === "unsupported_format") return { ok: false, reason: header };
  const events: DshLogEvent[] = [];
  for (let index = 1; index < lines.length; index += 1) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(lines[index] ?? "");
    } catch {
      return { ok: false, reason: "corrupt_log" };
    }
    const record = asRecord(parsed);
    if (record === null || typeof record.type !== "string") return { ok: false, reason: "corrupt_log" };
    events.push(record);
  }
  return { ok: true, header, events };
}

function failRead(
  cache: SubagentLogCache | undefined,
  dshHome: string,
  sessionId: string,
  reason: SubagentLogFailureReason,
): DshSessionReadResult {
  cache?.invalidate(dshHome, sessionId);
  return { ok: false, reason };
}

function resolveLimits(options: ReadDshSessionOptions): SourceLimits {
  return {
    maxCompressed: options.maxCompressedBytes ?? MAX_COMPRESSED_BYTES,
    maxDecompressed: options.maxDecompressedBytes ?? MAX_DECOMPRESSED_BYTES,
  };
}

function readLocatedBytes(
  located: LocatedSessionFile,
  dshHome: string,
  sessionId: string,
  cache: SubagentLogCache | undefined,
  limits: SourceLimits,
): { ok: true; bytes: Buffer; fingerprint: DshLogFingerprint } | { ok: false; reason: SubagentLogFailureReason } {
  let info;
  try {
    info = statSync(located.path);
  } catch (error) {
    if (isNotFound(error)) return { ok: false, reason: "missing" };
    throw new Error("dsh_log_unreadable");
  }
  const fingerprint: DshLogFingerprint = { sessionId, sizeBytes: info.size, mtimeMs: info.mtimeMs };
  const cached = cache?.get(dshHome, fingerprint);
  if (cached !== undefined && cached !== null) {
    return { ok: true, bytes: Buffer.alloc(0), fingerprint };
  }
  const sizeLimit = located.compressed ? limits.maxCompressed : limits.maxDecompressed;
  if (info.size > sizeLimit) return { ok: false, reason: "too_large" };
  let bytes: Buffer;
  try {
    bytes = readFileSync(located.path);
  } catch (error) {
    if (isNotFound(error)) return { ok: false, reason: "missing" };
    throw new Error("dsh_log_unreadable");
  }
  if (bytes.byteLength > sizeLimit) return { ok: false, reason: "too_large" };
  return { ok: true, bytes, fingerprint };
}

export function readDshSessionLog(
  dshHome: string,
  sessionId: string,
  options: ReadDshSessionOptions = {},
  cache?: SubagentLogCache,
): DshSessionReadResult {
  const limits = resolveLimits(options);
  const located = locateSessionFile(dshHome, sessionId);
  if (located === null) return failRead(cache, dshHome, sessionId, "missing");
  const source = readLocatedBytes(located, dshHome, sessionId, cache, limits);
  if (!source.ok) return failRead(cache, dshHome, sessionId, source.reason);
  if (source.bytes.byteLength === 0) {
    const cached = cache?.get(dshHome, source.fingerprint);
    if (cached !== undefined && cached !== null) return cached;
  }
  let buffer: Buffer;
  if (located.compressed) {
    const decoded = decodeZstd(source.bytes, limits.maxDecompressed);
    if (!decoded.ok) return failRead(cache, dshHome, sessionId, decoded.reason);
    buffer = decoded.buffer;
  } else {
    buffer = source.bytes;
  }
  if (buffer.byteLength > limits.maxDecompressed) return failRead(cache, dshHome, sessionId, "too_large");
  const parsed = parseLogBytes(buffer);
  if (!parsed.ok) return failRead(cache, dshHome, sessionId, parsed.reason);
  const result: DshSessionReadOk = {
    ok: true,
    header: parsed.header,
    events: parsed.events,
    fingerprint: source.fingerprint,
    compressedBytes: source.bytes.byteLength,
    decompressedBytes: buffer.byteLength,
  };
  cache?.set(dshHome, source.fingerprint, result);
  return result;
}
