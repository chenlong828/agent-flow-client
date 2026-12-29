/** DSH 主会话 token 用量测试夹具：真实 v4 会话日志（zstd/明文）与投影缓存形态。 */

import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { constants, zstdCompressSync } from "node:zlib";

export type DshFixtureEvent = {
  type: string;
  seq: number;
  time: number;
  data?: unknown;
};

export const FIXTURE_BASE_MS = Date.parse("2026-12-27T22:00:00.000Z");

export function sessionHeader(
  sessionId: string,
  options: { createdAt?: number; parentSession?: string; origin?: string } = {},
): Record<string, unknown> {
  return {
    type: "session",
    version: 4,
    id: sessionId,
    createdAt: options.createdAt ?? FIXTURE_BASE_MS,
    ...(options.parentSession === undefined ? {} : { parentSession: options.parentSession }),
    ...(options.origin === undefined ? {} : { origin: options.origin }),
    ...(options.parentSession === undefined ? {} : { delegationDepth: 1 }),
  };
}

export function dshEvent(type: string, seq: number, time: number, data?: unknown): DshFixtureEvent {
  return data === undefined ? { type, seq, time } : { type, seq, time, data };
}

export function assistantUsageEvent(seq: number, time: number, usage: unknown): DshFixtureEvent {
  return dshEvent("assistant/message", seq, time, {
    content: [{ type: "text", text: "done" }],
    usage,
  });
}

export function realStepUsage(input: number, output: number, cacheRead: number, total: number): Record<string, number> {
  return { inputTokens: input, outputTokens: output, totalTokens: total, cacheReadTokens: cacheRead };
}

/** 写完整 v4 会话日志（默认逐行 zstd 帧，与真实 DSH 样本一致；`plain` 写 `session.v4.jsonl`）。 */
export async function writeDshSessionLog(
  dshHome: string,
  sessionId: string,
  events: readonly DshFixtureEvent[],
  options: { plain?: boolean; project?: string; header?: Record<string, unknown>; createdAt?: number } = {},
): Promise<string> {
  const dir = join(dshHome, "sessions", options.project ?? "project-a", sessionId);
  await mkdir(dir, { recursive: true });
  const header = options.header ?? sessionHeader(sessionId, { createdAt: options.createdAt ?? FIXTURE_BASE_MS });
  const lines = [JSON.stringify(header), ...events.map((event) => JSON.stringify(event))];
  if (options.plain === true) {
    const path = join(dir, "session.v4.jsonl");
    await writeFile(path, `${lines.join("\n")}\n`, "utf8");
    return path;
  }
  const frames = lines.map((line) =>
    zstdCompressSync(Buffer.from(`${line}\n`, "utf8"), { params: { [constants.ZSTD_c_checksumFlag]: 1 } }),
  );
  const path = join(dir, "session.v4.jsonl.zstd");
  await writeFile(path, Buffer.concat(frames));
  return path;
}

/** 写投影缓存 `storages/session_projcache/sessions/<sessionId>.json`（真实结构子集）。 */
export async function writeProjcacheTotals(
  dshHome: string,
  sessionId: string,
  totals: Record<string, number> | null,
): Promise<string> {
  const dir = join(dshHome, "storages", "session_projcache", "sessions");
  await mkdir(dir, { recursive: true });
  const payload = totals === null
    ? { version: 7, record: { rows: {} } }
    : { version: 7, record: { rows: { tokenUsage: { ver: 2, seq: 71, val: { totals } } } } };
  const path = join(dir, `${sessionId}.json`);
  await writeFile(path, JSON.stringify(payload), "utf8");
  return path;
}

/** 真实样本的单轮多 step 事件序列（长度与字段形态取自 `session_projcache`/会话日志样本）。 */
export function realSampleTurn(startSeq: number, startTime: number): DshFixtureEvent[] {
  const steps = [
    realStepUsage(1296, 279, 6016, 7591),
    realStepUsage(16321, 167, 6016, 22504),
    realStepUsage(15752, 236, 7552, 23540),
  ];
  const events: DshFixtureEvent[] = [
    dshEvent("permission/preset", startSeq, startTime, { mode: "workspace-write" }),
    dshEvent("turn/start", startSeq + 1, startTime + 10, { turn: 1 }),
  ];
  let seq = startSeq + 2;
  let time = startTime + 20;
  for (const usage of steps) {
    events.push(dshEvent("step/start", seq, time));
    events.push(assistantUsageEvent(seq + 1, time + 50, usage));
    events.push(dshEvent("step/end", seq + 2, time + 60));
    seq += 3;
    time += 100;
  }
  events.push(dshEvent("turn/end", seq, time, { reason: { kind: "completed" } }));
  return events;
}
