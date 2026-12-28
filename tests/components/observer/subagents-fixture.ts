/** Subagent 观测测试夹具：临时 DSH home + 尝试存储 + zstd 多帧/明文日志 + HTTP handler。 */

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { constants, zstdCompressSync } from "node:zlib";
import { FileAttemptStore } from "../../../src/components/observer/attempt-store.ts";
import { SessionRichHub } from "../../../src/components/observer/rich-hub.ts";
import { createObserverHandler } from "../../../src/components/observer/server.ts";
import type { ObserverConfig, ObserverDeps } from "../../../src/components/observer/http-types.ts";
import { WorkspaceFileReader } from "../../../src/components/workspace/files.ts";

export const BASE_MS = Date.parse("2026-12-27T22:00:00.000Z");
export const ZSTD_SUFFIX = "session.v4.jsonl.zstd";
export const PLAIN_SUFFIX = "session.v4.jsonl";

const roots: string[] = [];

export type Fixture = {
  root: string;
  stateRoot: string;
  dshHome: string;
  attempts: FileAttemptStore;
  deps: ObserverDeps;
  handler: (request: Request) => Promise<Response>;
  active: Set<string>;
};

export function makeObserverConfig(overrides: Partial<ObserverConfig> = {}): ObserverConfig {
  return {
    enabled: true,
    required: false,
    bind: "127.0.0.1",
    port: 0,
    advertiseUrl: "http://127.0.0.1:17890/api/v1/observability",
    token: null,
    maxStreams: 20,
    rawEnabled: true,
    richStreamEnabled: true,
    workspaceFilesEnabled: false,
    retentionDays: 7,
    maxBytes: 1024 * 1024,
    maxAttemptEventBytes: 1024 * 1024,
    ...overrides,
  };
}

export async function createFixture(options: {
  dshHome?: boolean;
  sessionActive?: boolean;
  token?: string;
} = {}): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), "afc-subagents-"));
  roots.push(root);
  const stateRoot = join(root, "state");
  const dshHome = join(root, "dsh");
  await mkdir(stateRoot, { recursive: true });
  await mkdir(join(dshHome, "sessions"), { recursive: true });
  const attempts = new FileAttemptStore({ stateRoot });
  const active = new Set<string>();
  const deps: ObserverDeps = {
    config: makeObserverConfig(options.token === undefined ? {} : { token: options.token }),
    stateRoot,
    attempts,
    rich: new SessionRichHub(),
    runs: { get: async () => null },
    files: new WorkspaceFileReader(),
    archive: { resolve: async () => null },
    ...(options.dshHome === false ? {} : { dshHome }),
    ...(options.sessionActive === false ? {} : { sessionActive: (sessionId) => active.has(sessionId) }),
  };
  return { root, stateRoot, dshHome, attempts, deps, handler: createObserverHandler(deps), active };
}

export async function cleanupFixtures(): Promise<void> {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
}

export async function addAttempt(
  fixture: Fixture,
  input: { sessionId: string; status?: "running" | "completed" | "failed" | "interrupted"; startedAt?: number; nodeId?: string },
): Promise<string> {
  const startedAt = new Date(input.startedAt ?? BASE_MS - 10_000).toISOString();
  const attempt = await fixture.attempts.create({
    taskId: `task-${input.sessionId}`,
    attemptNo: 1,
    instanceId: "i-1",
    nodeId: input.nodeId ?? "n1",
    startedAt,
  });
  await fixture.attempts.update(attempt.attemptId, {
    sessionId: input.sessionId,
    ...(input.status === undefined ? {} : { status: input.status }),
  });
  return attempt.attemptId;
}

export async function writeSessionLog(
  dshHome: string,
  sessionId: string,
  lines: readonly unknown[],
  options: {
    plain?: boolean;
    project?: string;
    truncateTailBytes?: number;
    corruptFrame?: number;
    checksum?: boolean;
    singleFrame?: boolean;
  } = {},
): Promise<string> {
  const dir = join(dshHome, "sessions", options.project ?? "project-a", sessionId);
  await mkdir(dir, { recursive: true });
  if (options.plain === true) {
    const path = join(dir, PLAIN_SUFFIX);
    const text = `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`;
    await writeFile(path, text, "utf8");
    return path;
  }
  const params: Record<string, number> = {};
  if (options.checksum !== false) params[constants.ZSTD_c_checksumFlag] = 1;
  const frames: Buffer[] = [];
  if (options.singleFrame === true) {
    const data = Buffer.from(lines.map((line) => `${JSON.stringify(line)}\n`).join(""), "utf8");
    frames.push(zstdCompressSync(data, { params }));
  } else {
    for (const line of lines) {
      const data = Buffer.from(`${JSON.stringify(line)}\n`, "utf8");
      frames.push(zstdCompressSync(data, { params }));
    }
  }
  if (options.corruptFrame !== undefined) {
    const frame = frames[options.corruptFrame];
    if (frame !== undefined && frame.length > 0) {
      const copy = Buffer.from(frame);
      copy[copy.length - 1] = (copy[copy.length - 1] ?? 0) ^ 0xff;
      frames[options.corruptFrame] = copy;
    }
  }
  let bytes = Buffer.concat(frames);
  if (options.truncateTailBytes !== undefined && options.truncateTailBytes > 0) {
    bytes = bytes.subarray(0, Math.max(0, bytes.length - options.truncateTailBytes));
  }
  const path = join(dir, ZSTD_SUFFIX);
  await writeFile(path, bytes);
  return path;
}

export function parseJsonBody(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

export async function getJson(
  fixture: Fixture,
  path: string,
): Promise<{ status: number; body: Record<string, unknown>; text: string }> {
  const response = await fixture.handler(new Request(`http://x/api/v1/observability${path}`));
  const text = await response.text();
  let parsed: unknown = {};
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = {};
  }
  return { status: response.status, body: parseJsonBody(parsed), text };
}

export async function requestJson(
  fixture: Fixture,
  path: string,
  method: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: Record<string, unknown>; text: string }> {
  const response = await fixture.handler(
    new Request(`http://x/api/v1/observability${path}`, { method, headers }),
  );
  const text = await response.text();
  let parsed: unknown = {};
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = {};
  }
  return { status: response.status, body: parseJsonBody(parsed), text };
}

export function sessionHeader(id: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: "session",
    version: 4,
    id,
    createdAt: BASE_MS - 60_000,
    cwd: "/secret/root/cwd",
    isSeeded: false,
    delegationDepth: 0,
    ...extra,
  };
}

export function childHeader(id: string, parentSession: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: "session",
    version: 4,
    id,
    createdAt: BASE_MS - 5_000,
    cwd: "/secret/child/cwd",
    parentSession,
    isSeeded: false,
    origin: "subagent",
    delegationDepth: 1,
    ...extra,
  };
}

export function ev(type: string, seq: number, time: number, data: Record<string, unknown> = {}): Record<string, unknown> {
  return { type, seq, time, data };
}

export function catalogEvent(
  seq: number,
  time: number,
  child: {
    childId: string;
    name?: string;
    label?: string;
    mode?: string;
    childCreatedAt?: number;
    version?: number;
  },
): Record<string, unknown> {
  return ev("subagent/catalog", seq, time, {
    version: child.version ?? 3,
    childId: child.childId,
    childCreatedAt: child.childCreatedAt,
    mode: child.mode ?? "continuable",
    label: child.label,
    name: child.name,
  });
}

export function descriptorEvent(
  seq: number,
  time: number,
  options: {
    mode?: string;
    provider?: string;
    label?: string;
    agentProvider?: string;
    agentModel?: string;
    agentReasoningEffort?: string;
  } = {},
): Record<string, unknown> {
  return ev("subagent/descriptor", seq, time, {
    version: 3,
    mode: options.mode ?? "continuable",
    provider: options.provider ?? "spawn",
    label: options.label,
    agentProvider: options.agentProvider ?? "provider-x",
    agentModel: options.agentModel ?? "model-y",
    agentReasoningEffort: options.agentReasoningEffort,
  });
}

export function turnStart(seq: number, time: number, turn: number): Record<string, unknown> {
  return ev("turn/start", seq, time, { turn });
}

export function turnEnd(
  seq: number,
  time: number,
  turn: number,
  reasonKind: string,
  error?: { code?: string; message?: string },
): Record<string, unknown> {
  return ev("turn/end", seq, time, {
    turn,
    reason: { kind: reasonKind, ...(error === undefined ? {} : { error }) },
  });
}

export function userMessageEvent(
  seq: number,
  time: number,
  content: string | Array<Record<string, unknown>>,
): Record<string, unknown> {
  const blocks = typeof content === "string" ? [{ type: "text", text: content }] : content;
  return ev("user/message", seq, time, { content: blocks, source: { kind: "user", senderSessionId: "sender-secret" } });
}

export function assistantMessageEvent(
  seq: number,
  time: number,
  options: {
    turn?: number;
    step?: number;
    reasoning?: string;
    text?: string;
    usage?: Record<string, number> | null;
    toolCall?: { id: string; name: string; arguments: string };
    provider?: string;
    model?: string;
  } = {},
): Record<string, unknown> {
  const content: Array<Record<string, unknown>> = [];
  if (options.reasoning !== undefined) content.push({ type: "reasoning", text: options.reasoning });
  if (options.text !== undefined) content.push({ type: "text", text: options.text });
  if (options.toolCall !== undefined) content.push({ type: "tool-call", ...options.toolCall });
  const data: Record<string, unknown> = {
    turn: options.turn ?? 1,
    step: options.step ?? 1,
    message: {
      role: "assistant",
      content,
      source: {
        kind: "model",
        provider: options.provider ?? "provider-x",
        model: options.model ?? "model-y",
        replayState: { secret: "replay-state-secret" },
      },
    },
    stream: [{ type: "secret-stream-chunk", text: "stream-secret" }],
  };
  if (options.usage !== undefined && options.usage !== null) data.usage = options.usage;
  return ev("assistant/message", seq, time, data);
}

export function toolCallEvent(
  seq: number,
  time: number,
  input: { turn?: number; step?: number; callId: string; name: string; arguments: string },
): Record<string, unknown> {
  return ev("tool/call", seq, time, {
    turn: input.turn ?? 1,
    step: input.step ?? 1,
    callId: input.callId,
    name: input.name,
    arguments: input.arguments,
  });
}

export function toolResultEvent(
  seq: number,
  time: number,
  input: {
    turn?: number;
    step?: number;
    callId?: string;
    content?: Array<Record<string, unknown>>;
    isError?: boolean;
    error?: { name?: string; code?: string; reason?: string; message?: string };
  },
): Record<string, unknown> {
  const data: Record<string, unknown> = {
    turn: input.turn ?? 1,
    step: input.step ?? 1,
    message: {
      role: "tool",
      id: `tool-msg-${seq}`,
      toolCallId: input.callId,
      source: { kind: "tool", callId: input.callId },
      content: input.content ?? [{ type: "text", text: "tool output" }],
      ...(input.isError === undefined ? {} : { isError: input.isError }),
    },
  };
  if (input.error !== undefined) data.error = input.error;
  return ev("tool/result", seq, time, data);
}

export function inboxSettledEvent(
  seq: number,
  time: number,
  entries: Array<{ childId: string; stopReason?: string }>,
): Record<string, unknown> {
  return ev("agent/inbox/spliced", seq, time, {
    inserted: entries.map((entry, index) => ({
      content: [{ type: "text", text: `settled-secret-${index}` }],
      source: {
        kind: "subagent-settled",
        form: "notice",
        summary: "settled",
        senderSessionId: entry.childId,
        ...(entry.stopReason === undefined ? {} : { stopReason: entry.stopReason }),
      },
      role: "user",
      id: `notice-${seq}-${index}`,
    })),
  });
}

