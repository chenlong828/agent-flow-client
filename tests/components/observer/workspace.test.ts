import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createObserverHandler } from "../../../src/components/observer/server.ts";
import { FileAttemptStore } from "../../../src/components/observer/attempt-store.ts";
import { SessionRichHub } from "../../../src/components/observer/rich-hub.ts";
import type { ObserverConfig, ObserverDeps } from "../../../src/components/observer/http-types.ts";
import { WorkspaceFileReader } from "../../../src/components/workspace/files.ts";
import { AbsoluteWorkspaceFiles } from "../../../src/components/workspace-files/files.ts";

const roots: string[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

function makeConfig(overrides: Partial<ObserverConfig> = {}): ObserverConfig {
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
    workspaceFilesEnabled: true,
    retentionDays: 7,
    maxBytes: 1024 * 1024,
    maxAttemptEventBytes: 1024 * 1024,
    ...overrides,
  };
}

async function setup(overrides: Partial<ObserverConfig> = {}) {
  const root = await mkdtemp(join(tmpdir(), "afc-workspace-http-"));
  roots.push(root);
  const config = makeConfig(overrides);
  const deps: ObserverDeps = {
    config,
    stateRoot: root,
    attempts: new FileAttemptStore({ stateRoot: root }),
    rich: new SessionRichHub(),
    runs: { get: async () => null },
    files: new WorkspaceFileReader(),
    workspaceFiles: new AbsoluteWorkspaceFiles({ home: () => root }),
    archive: { resolve: async () => null },
  };
  return { root, deps, handler: createObserverHandler(deps) };
}

function workspaceUrl(path: string, query: Record<string, string> = {}): string {
  const search = new URLSearchParams(query).toString();
  return `http://x/api/v1/observability/workspace${path}${search === "" ? "" : `?${search}`}`;
}

function jsonRequest(url: string, method: string, body: unknown, token?: string): Request {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (token !== undefined) headers.authorization = `Bearer ${token}`;
  return new Request(url, { method, headers, body: JSON.stringify(body) });
}

describe("工作区文件面 HTTP", () => {
  test("TC-WSF-101 列目录、读文本、建目录与 health", async () => {
    const { root, handler } = await setup();
    const sample = join(root, "sample");
    await mkdir(sample);
    await writeFile(join(sample, "a.txt"), "hi");

    const listing = await handler(
      new Request(workspaceUrl("/files", { path: sample })),
    );
    expect(listing.status).toBe(200);
    expect(await listing.json()).toMatchObject({
      home: root,
      path: sample,
      truncated: false,
      entries: [{ name: "a.txt", type: "file", sizeBytes: 2 }],
    });

    const content = await handler(
      new Request(workspaceUrl("/files/content", { path: join(sample, "a.txt") })),
    );
    expect(content.status).toBe(200);
    expect(await content.json()).toMatchObject({
      path: join(sample, "a.txt"),
      name: "a.txt",
      sizeBytes: 2,
      content: "hi",
      encoding: "utf-8",
      binary: false,
      truncated: false,
    });

    const createdPath = join(root, "created");
    const created = await handler(jsonRequest(workspaceUrl("/directories"), "POST", { path: createdPath }));
    expect(created.status).toBe(201);
    expect(await created.json()).toEqual({ path: createdPath });

    const again = await handler(jsonRequest(workspaceUrl("/directories"), "POST", { path: createdPath }));
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ error: { code: "path_exists" } });

    const health = await handler(new Request("http://x/api/v1/observability/health"));
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ workspaceFilesEnabled: true });
  });

  test("TC-WSF-102 默认 home、二进制与参数错误", async () => {
    const { root, handler } = await setup();
    await writeFile(join(root, "data.bin"), Buffer.from([0xff, 0xfe]));
    await mkdir(join(root, "dir"));

    const home = await handler(new Request(workspaceUrl("/files")));
    expect(home.status).toBe(200);
    expect(await home.json()).toMatchObject({ home: root, path: root });

    const binary = await handler(new Request(workspaceUrl("/files/content", { path: join(root, "data.bin") })));
    expect(binary.status).toBe(200);
    expect(await binary.json()).toMatchObject({ content: null, encoding: null, binary: true });

    const directory = await handler(new Request(workspaceUrl("/files/content", { path: join(root, "dir") })));
    expect(directory.status).toBe(415);
    expect(await directory.json()).toMatchObject({ error: { code: "unsupported_file" } });

    const missingPath = await handler(new Request(workspaceUrl("/files/content")));
    expect(missingPath.status).toBe(400);
    expect(await missingPath.json()).toMatchObject({ error: { code: "validation_error" } });

    const relative = await handler(new Request(workspaceUrl("/files", { path: "relative" })));
    expect(relative.status).toBe(400);
    const empty = await handler(new Request(workspaceUrl("/files", { path: "" })));
    expect(empty.status).toBe(400);
  });

  test("TC-WSF-103 关闭、鉴权、方法与未知路径", async () => {
    const disabled = await setup({ workspaceFilesEnabled: false });
    const off = await disabled.handler(new Request(workspaceUrl("/files")));
    expect(off.status).toBe(403);
    expect(await off.json()).toMatchObject({ error: { code: "workspace_files_disabled" } });

    const secured = await setup({ token: "secret" });
    const missing = await secured.handler(new Request(workspaceUrl("/files")));
    expect(missing.status).toBe(401);
    const wrong = await secured.handler(
      new Request(workspaceUrl("/files"), { headers: { authorization: "Bearer wrong" } }),
    );
    expect(wrong.status).toBe(401);
    const ok = await secured.handler(
      new Request(workspaceUrl("/files"), { headers: { authorization: "Bearer secret" } }),
    );
    expect(ok.status).toBe(200);

    const getDirectories = await secured.handler(
      new Request(workspaceUrl("/directories"), { headers: { authorization: "Bearer secret" } }),
    );
    expect(getDirectories.status).toBe(405);
    const postFiles = await secured.handler(
      jsonRequest(workspaceUrl("/files"), "POST", {}, "secret"),
    );
    expect(postFiles.status).toBe(405);
    const unknown = await secured.handler(
      new Request(workspaceUrl("/unknown"), { headers: { authorization: "Bearer secret" } }),
    );
    expect(unknown.status).toBe(404);
    const outsideBase = await secured.handler(
      new Request("http://x/workspace/files", { headers: { authorization: "Bearer secret" } }),
    );
    expect(outsideBase.status).toBe(404);

    const { handler } = await setup();
    const postAttempts = await handler(jsonRequest("http://x/api/v1/observability/attempts", "POST", {}));
    expect(postAttempts.status).toBe(405);
  });

  test("TC-WSF-104 POST 请求体边界", async () => {
    const { root, handler } = await setup();
    const url = workspaceUrl("/directories");

    const invalidJson = await handler(new Request(url, { method: "POST", body: "{" }));
    expect(invalidJson.status).toBe(400);
    expect(await invalidJson.json()).toMatchObject({ error: { code: "validation_error" } });

    const missing = await handler(jsonRequest(url, "POST", {}));
    expect(missing.status).toBe(400);
    const wrongType = await handler(jsonRequest(url, "POST", { path: 123 }));
    expect(wrongType.status).toBe(400);
    const array = await handler(jsonRequest(url, "POST", []));
    expect(array.status).toBe(400);

    const large = await handler(new Request(url, { method: "POST", body: JSON.stringify({ path: `/${"x".repeat(9000)}` }) }));
    expect(large.status).toBe(413);
    expect(await large.json()).toMatchObject({ error: { code: "payload_too_large" } });

    const created = await handler(jsonRequest(url, "POST", { path: join(root, "with-extra"), extra: true }));
    expect(created.status).toBe(201);
  });
});
