import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createObserverHandler } from "../../../src/components/observer/server.ts";
import { FileAttemptStore } from "../../../src/components/observer/attempt-store.ts";
import { SessionRichHub } from "../../../src/components/observer/rich-hub.ts";
import type { ObserverConfig, ObserverDeps } from "../../../src/components/observer/http-types.ts";
import { WorkspaceFileReader } from "../../../src/components/workspace/files.ts";
import { AbsoluteWorkspaceFiles } from "../../../src/components/workspace-files/files.ts";
import { MAX_PREVIEW_IMAGE_BYTES } from "../../../src/components/shared/image.ts";

const IMAGE_FIXTURES = join(import.meta.dir, "../../fixtures/image-preview");
const IMAGES: [string, string][] = [
  ["pixel.png", "image/png"],
  ["pixel.jpg", "image/jpeg"],
  ["pixel.gif", "image/gif"],
  ["pixel.webp", "image/webp"],
  ["pixel.bmp", "image/bmp"],
  ["pixel.avif", "image/avif"],
];
const roots: string[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function fixtureBytes(name: string): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await Bun.file(join(IMAGE_FIXTURES, name)).arrayBuffer());
}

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

async function setup(overrides: Partial<ObserverConfig> = {}, run: { goneAt?: string } = {}) {
  const root = await mkdtemp(join(tmpdir(), "afc-image-http-"));
  roots.push(root);
  const workspace = join(root, "workspace");
  const taskSpace = join(root, "task-space");
  await mkdir(workspace);
  await mkdir(taskSpace);
  const runId = "run-img";
  const deps: ObserverDeps = {
    config: makeConfig(overrides),
    stateRoot: root,
    attempts: new FileAttemptStore({ stateRoot: root }),
    rich: new SessionRichHub(),
    runs: {
      get: async (id) =>
        id === runId
          ? { runId, workspacePath: workspace, taskSpacePath: taskSpace, ...(run.goneAt === undefined ? {} : { goneAt: run.goneAt }) }
          : null,
    },
    files: new WorkspaceFileReader(),
    workspaceFiles: new AbsoluteWorkspaceFiles({ home: () => root }),
    archive: { resolve: async () => null },
  };
  return { root, workspace, taskSpace, runId, handler: createObserverHandler(deps) };
}

function runUrl(runId: string, query: Record<string, string> = {}): string {
  const search = new URLSearchParams(query).toString();
  return `http://x/api/v1/observability/runs/${runId}/files/raw${search === "" ? "" : `?${search}`}`;
}

function workspaceUrl(query: Record<string, string> = {}): string {
  const search = new URLSearchParams(query).toString();
  return `http://x/api/v1/observability/workspace/files/raw${search === "" ? "" : `?${search}`}`;
}

async function oversizeBytes(base: Uint8Array): Promise<Buffer> {
  return Buffer.concat([base, Buffer.alloc(MAX_PREVIEW_IMAGE_BYTES + 1 - base.length)]);
}

describe("图片原始字节 HTTP", () => {
  test("TC-IMG-101 O-12 六种图片、响应头与 workspace 根", async () => {
    const { workspace, taskSpace, runId, handler } = await setup();
    for (const [name, mediaType] of IMAGES) {
      const bytes = await fixtureBytes(name);
      await writeFile(join(taskSpace, name), bytes);
      const response = await handler(new Request(runUrl(runId, { path: name })));
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe(mediaType);
      expect(response.headers.get("content-length")).toBe(String(bytes.byteLength));
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      expect(response.headers.get("content-disposition")).toBeNull();
      expect(response.headers.get("etag")).toBeNull();
      expect(response.headers.get("accept-ranges")).toBeNull();
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
    }

    const bytes = await fixtureBytes("pixel.gif");
    await writeFile(join(workspace, "anim.gif"), bytes);
    const fromWorkspace = await handler(new Request(runUrl(runId, { root: "workspace", path: "anim.gif" })));
    expect(fromWorkspace.status).toBe(200);
    expect(fromWorkspace.headers.get("content-type")).toBe("image/gif");
    expect(new Uint8Array(await fromWorkspace.arrayBuffer())).toEqual(bytes);
  });

  test("TC-IMG-102 W-04 六种图片、响应头与符号链接", async () => {
    const { root, handler } = await setup();
    for (const [name, mediaType] of IMAGES) {
      const bytes = await fixtureBytes(name);
      await writeFile(join(root, name), bytes);
      const response = await handler(new Request(workspaceUrl({ path: join(root, name) })));
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe(mediaType);
      expect(response.headers.get("content-length")).toBe(String(bytes.byteLength));
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      expect(response.headers.get("content-disposition")).toBeNull();
      expect(response.headers.get("etag")).toBeNull();
      expect(response.headers.get("accept-ranges")).toBeNull();
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
    }

    await symlink(join(root, "pixel.png"), join(root, "link.png"));
    const linked = await handler(new Request(workspaceUrl({ path: join(root, "link.png") })));
    expect(linked.status).toBe(200);
    expect(linked.headers.get("content-type")).toBe("image/png");
  });

  test("TC-IMG-103 O-12 错误、details 与 run 状态", async () => {
    const { taskSpace, runId, handler } = await setup();
    await writeFile(join(taskSpace, "not-image.png"), await fixtureBytes("not-image.png"));
    await mkdir(join(taskSpace, "dir"));
    const base = await fixtureBytes("pixel.png");
    await writeFile(join(taskSpace, "oversize.png"), await oversizeBytes(base));

    const wrong = await handler(new Request(runUrl(runId, { path: "not-image.png" })));
    expect(wrong.status).toBe(415);
    expect(await wrong.json()).toMatchObject({
      error: { code: "unsupported_file", details: { reason: "unsupported_image_format" } },
    });

    const directory = await handler(new Request(runUrl(runId, { path: "dir" })));
    expect(directory.status).toBe(415);
    const directoryBody = await directory.json();
    expect(directoryBody).toMatchObject({ error: { code: "unsupported_file" } });
    expect(directoryBody.error.details).toBeUndefined();

    const tooLarge = await handler(new Request(runUrl(runId, { path: "oversize.png" })));
    expect(tooLarge.status).toBe(413);
    expect(await tooLarge.json()).toMatchObject({
      error: { code: "payload_too_large", details: { limit: "preview_image_bytes", maxBytes: MAX_PREVIEW_IMAGE_BYTES } },
    });

    const missing = await handler(new Request(runUrl(runId, { path: "missing.png" })));
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({ error: { code: "file_not_found" } });

    const escape = await handler(new Request(runUrl(runId, { path: "../secret.png" })));
    expect(escape.status).toBe(400);
    expect(await escape.json()).toMatchObject({ error: { code: "path_escape" } });

    const missingPath = await handler(new Request(runUrl(runId)));
    expect(missingPath.status).toBe(400);
    expect(await missingPath.json()).toMatchObject({ error: { code: "validation_error" } });

    const badRoot = await handler(new Request(runUrl(runId, { root: "bad", path: "a.png" })));
    expect(badRoot.status).toBe(400);

    const unknownRun = await handler(new Request(runUrl("nope", { path: "a.png" })));
    expect(unknownRun.status).toBe(404);
    expect(await unknownRun.json()).toMatchObject({ error: { code: "run_not_found" } });

    const gone = await setup({}, { goneAt: "2026-12-23T00:00:00.000Z" });
    const goneResponse = await gone.handler(new Request(runUrl(gone.runId, { path: "a.png" })));
    expect(goneResponse.status).toBe(410);
    expect(await goneResponse.json()).toMatchObject({ error: { code: "run_gone" } });
  });

  test("TC-IMG-104 W-04 错误、details、关闭行为与 O-12 独立性", async () => {
    const { root, taskSpace, runId, handler } = await setup();
    await writeFile(join(root, "not-image.png"), await fixtureBytes("not-image.png"));
    await mkdir(join(root, "dir"));
    await writeFile(join(root, "oversize.png"), await oversizeBytes(await fixtureBytes("pixel.png")));

    const wrong = await handler(new Request(workspaceUrl({ path: join(root, "not-image.png") })));
    expect(wrong.status).toBe(415);
    expect(await wrong.json()).toMatchObject({
      error: { code: "unsupported_file", details: { reason: "unsupported_image_format" } },
    });

    const directory = await handler(new Request(workspaceUrl({ path: join(root, "dir") })));
    expect(directory.status).toBe(415);
    expect(await directory.json()).toMatchObject({ error: { code: "unsupported_file" } });

    const tooLarge = await handler(new Request(workspaceUrl({ path: join(root, "oversize.png") })));
    expect(tooLarge.status).toBe(413);
    expect(await tooLarge.json()).toMatchObject({
      error: { code: "payload_too_large", details: { limit: "preview_image_bytes", maxBytes: MAX_PREVIEW_IMAGE_BYTES } },
    });

    const relative = await handler(new Request(workspaceUrl({ path: "relative.png" })));
    expect(relative.status).toBe(400);
    expect(await relative.json()).toMatchObject({ error: { code: "validation_error" } });

    const missing = await handler(new Request(workspaceUrl({ path: join(root, "missing.png") })));
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({ error: { code: "file_not_found" } });

    const missingPath = await handler(new Request(workspaceUrl()));
    expect(missingPath.status).toBe(400);

    const disabled = await setup({ workspaceFilesEnabled: false });
    const disabledW04 = await disabled.handler(new Request(workspaceUrl({ path: join(disabled.root, "pixel.png") })));
    expect(disabledW04.status).toBe(403);
    expect(await disabledW04.json()).toMatchObject({ error: { code: "workspace_files_disabled" } });
    await writeFile(join(disabled.taskSpace, "pixel.png"), await fixtureBytes("pixel.png"));
    const stillO12 = await disabled.handler(new Request(runUrl(disabled.runId, { path: "pixel.png" })));
    expect(stillO12.status).toBe(200);
    expect(stillO12.headers.get("content-type")).toBe("image/png");
  });

  test("TC-IMG-106 O-12/W-04 权限不足返回 403", async () => {
    if (process.getuid?.() === 0) return;
    const { root, taskSpace, runId, handler } = await setup();
    const taskSpaceFile = join(taskSpace, "locked.png");
    const workspaceFile = join(root, "locked.png");
    await writeFile(taskSpaceFile, await fixtureBytes("pixel.png"));
    await writeFile(workspaceFile, await fixtureBytes("pixel.png"));
    await chmod(taskSpaceFile, 0o000);
    await chmod(workspaceFile, 0o000);
    try {
      const o12 = await handler(new Request(runUrl(runId, { path: "locked.png" })));
      expect(o12.status).toBe(403);
      expect(await o12.json()).toMatchObject({ error: { code: "file_permission_denied" } });
      const w04 = await handler(new Request(workspaceUrl({ path: workspaceFile })));
      expect(w04.status).toBe(403);
      expect(await w04.json()).toMatchObject({ error: { code: "file_permission_denied" } });
    } finally {
      await chmod(taskSpaceFile, 0o600);
      await chmod(workspaceFile, 0o600);
    }
  });

  test("TC-IMG-105 方法、鉴权与未知路径", async () => {
    const { root, taskSpace, runId, handler } = await setup();
    await writeFile(join(taskSpace, "pixel.png"), await fixtureBytes("pixel.png"));
    await writeFile(join(root, "pixel.png"), await fixtureBytes("pixel.png"));

    const postO12 = await handler(new Request(runUrl(runId, { path: "pixel.png" }), { method: "POST" }));
    expect(postO12.status).toBe(405);
    const postW04 = await handler(new Request(workspaceUrl({ path: join(root, "pixel.png") }), { method: "POST" }));
    expect(postW04.status).toBe(405);
    const unknownO12 = await handler(new Request("http://x/api/v1/observability/runs/run-img/files/nope"));
    expect(unknownO12.status).toBe(404);
    const unknownW04 = await handler(new Request("http://x/api/v1/observability/workspace/files/nope"));
    expect(unknownW04.status).toBe(404);

    const secured = await setup({ token: "secret" });
    const noAuth = await secured.handler(new Request(runUrl(secured.runId, { path: "pixel.png" })));
    expect(noAuth.status).toBe(401);
    const wrongAuth = await secured.handler(
      new Request(runUrl(secured.runId, { path: "pixel.png" }), { headers: { authorization: "Bearer wrong" } }),
    );
    expect(wrongAuth.status).toBe(401);
    await writeFile(join(secured.taskSpace, "pixel.png"), await fixtureBytes("pixel.png"));
    const authorized = await secured.handler(
      new Request(runUrl(secured.runId, { path: "pixel.png" }), { headers: { authorization: "Bearer secret" } }),
    );
    expect(authorized.status).toBe(200);
  });
});
