import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setupObserver } from "../../../src/components/cli/observer-setup.ts";
import type { AppConfig } from "../../../src/components/cli/config.ts";
import type { Logger } from "../../../src/components/observability/logger.ts";
import {
  BASE_MS,
  catalogEvent,
  childHeader,
  descriptorEvent,
  sessionHeader,
  turnStart,
  writeSessionLog,
} from "../observer/subagents-fixture.ts";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

function config(overrides: Record<string, unknown>): AppConfig {
  return {
    observability: {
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
    },
  } as unknown as AppConfig;
}

const logger = { log: (): undefined => undefined } as unknown as Logger;
const runs = {
  get: async (): Promise<null> => null,
  count: async (): Promise<number> => 0,
  prune: async (): Promise<number> => 0,
};

async function stateRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "afc-observer-setup-"));
  roots.push(root);
  return root;
}

describe("observer setup", () => {
  test("enabled=false 时不记录、不广告 URL", async () => {
    const root = await stateRoot();
    const setup = await setupObserver({ config: config({ enabled: false }), stateRoot: root, runs, logger });
    expect(setup.record).toBe(false);
    expect(setup.observer).toBeUndefined();
    expect(setup.advertiseUrl).toBeUndefined();
  });

  test("bind 失败（required=false）时仍记录事件，但不广告 URL", async () => {
    const blocker = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("busy") });
    const port = blocker.port;
    if (port === undefined) throw new Error("blocker 没有端口");
    const root = await stateRoot();
    const setup = await setupObserver({ config: config({ port }), stateRoot: root, runs, logger });
    expect(setup.observer).toBeUndefined();
    expect(setup.advertiseUrl).toBeUndefined();
    expect(setup.record).toBe(true);
    const attemptId = await setup.recorder.startAttempt({
      taskId: "t1",
      attemptNo: 1,
      instanceId: "i1",
      nodeId: "n1",
      startedAt: "2026-11-17T00:00:00Z",
    });
    expect(attemptId).not.toBeNull();
    expect(await Bun.file(join(root, "observability", "attempts", String(attemptId), "meta.json")).exists()).toBe(true);
    blocker.stop(true);
  });

  test("启动成功时记录并广告 URL", async () => {
    const root = await stateRoot();
    const setup = await setupObserver({ config: config({ port: 0 }), stateRoot: root, runs, logger });
    expect(setup.record).toBe(true);
    expect(setup.observer?.handle.port).toBeGreaterThan(0);
    expect(setup.advertiseUrl).toBe("http://127.0.0.1:17890/api/v1/observability");
    setup.observer?.cleanup();
    setup.observer?.handle.stop();
  });

  test("workspace_files_enabled 时工作区文件面经 HTTP 可访问", async () => {
    const root = await stateRoot();
    const sample = join(root, "sample");
    await mkdir(sample);
    await writeFile(join(sample, "a.txt"), "hi");
    const setup = await setupObserver({
      config: config({ port: 0, workspaceFilesEnabled: true }),
      stateRoot: root,
      runs,
      logger,
    });
    const handle = setup.observer?.handle;
    if (handle === undefined) throw new Error("observer 未启动");
    try {
      const response = await fetch(
        `http://127.0.0.1:${handle.port}/api/v1/observability/workspace/files?path=${encodeURIComponent(sample)}`,
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        path: sample,
        truncated: false,
        entries: [{ name: "a.txt", type: "file", sizeBytes: 2 }],
      });
    } finally {
      setup.observer?.cleanup();
      handle.stop();
    }
  });

  test("注入 dshHome 与 sessionActive：O-13 可读且活跃判定随 sessionActive 变化", async () => {
    const root = await stateRoot();
    const dshHome = join(root, "dsh");
    let active = false;
    const setup = await setupObserver({
      config: config({ port: 0 }),
      stateRoot: root,
      runs,
      logger,
      dshHome,
      sessionActive: (sessionId) => active && sessionId === "sess-setup",
    });
    const handle = setup.observer?.handle;
    if (handle === undefined) throw new Error("observer 未启动");
    try {
      const attempt = await setup.attempts.create({
        taskId: "t-setup",
        attemptNo: 1,
        instanceId: "i-setup",
        nodeId: "n-setup",
        startedAt: new Date(BASE_MS - 10_000).toISOString(),
      });
      await setup.attempts.update(attempt.attemptId, { sessionId: "sess-setup", status: "running" });
      await writeSessionLog(dshHome, "sess-setup", [
        sessionHeader("sess-setup"),
        catalogEvent(0, BASE_MS + 10, { childId: "setup-child", name: "sc", label: "setup", childCreatedAt: BASE_MS + 1000 }),
      ]);
      await writeSessionLog(dshHome, "setup-child", [
        childHeader("setup-child", "sess-setup", { createdAt: BASE_MS + 1000 }),
        descriptorEvent(0, BASE_MS + 1000, { label: "setup" }),
        turnStart(1, BASE_MS + 1100, 1),
      ]);
      const url = `http://127.0.0.1:${handle.port}/api/v1/observability/sessions/sess-setup/subagents`;
      const first = await fetch(url);
      expect(first.status).toBe(200);
      const firstBody = (await first.json()) as { items: Array<Record<string, unknown>> };
      expect(firstBody.items[0]).toMatchObject({ name: "sc", state: "interrupted" });
      active = true;
      const second = await fetch(url);
      expect(second.status).toBe(200);
      const secondBody = (await second.json()) as { items: Array<Record<string, unknown>> };
      expect(secondBody.items[0]).toMatchObject({ name: "sc", state: "active" });
    } finally {
      setup.observer?.cleanup();
      handle.stop();
    }
  });
});
