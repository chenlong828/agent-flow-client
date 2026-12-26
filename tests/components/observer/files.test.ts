import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkspaceFileReader, RunFileError } from "../../../src/components/workspace/files.ts";
import { MAX_PREVIEW_IMAGE_BYTES } from "../../../src/components/shared/image.ts";

const IMAGE_FIXTURES = join(import.meta.dir, "../../fixtures/image-preview");
const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function fixtureBytes(name: string): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await Bun.file(join(IMAGE_FIXTURES, name)).arrayBuffer());
}

async function setup() {
  const root = await mkdtemp(join(tmpdir(), "afc-files-"));
  roots.push(root);
  await mkdir(join(root, "reports"));
  await writeFile(join(root, "reports", "a.md"), "# hello\n");
  await writeFile(join(root, "binary.bin"), Buffer.from([0xff, 0xfe, 0x00]));
  return root;
}

describe("运行文件读取", () => {
  test("列表目录优先、截断标记", async () => {
    const root = await setup();
    const reader = new WorkspaceFileReader();
    const result = await reader.list({ root: "task-space", rootPath: root, path: "", limit: 10 });
    expect(result.entries.map((item) => item.name)).toEqual(["reports", "binary.bin"]);
    expect(result.entries[0]?.type).toBe("dir");
    expect(result.truncated).toBe(false);
  });

  test("读取文本；二进制只给元数据", async () => {
    const root = await setup();
    const reader = new WorkspaceFileReader();
    const text = await reader.read({ root: "task-space", rootPath: root, path: "reports/a.md", maxBytes: 1024 });
    expect(text).toMatchObject({ content: "# hello\n", encoding: "utf-8", binary: false, truncated: false });
    const binary = await reader.read({ root: "task-space", rootPath: root, path: "binary.bin", maxBytes: 1024 });
    expect(binary).toMatchObject({ content: null, encoding: null, binary: true });
  });

  test("路径逃逸/目录读取拒绝", async () => {
    const root = await setup();
    const reader = new WorkspaceFileReader();
    await expect(reader.read({ root: "task-space", rootPath: root, path: "../etc/passwd", maxBytes: 10 })).rejects.toBeInstanceOf(RunFileError);
    await expect(reader.read({ root: "task-space", rootPath: root, path: "reports", maxBytes: 10 })).rejects.toMatchObject({ code: "unsupported_file" });
  });

  test("TC-IMG-006 run 文件图片读取与路径/类型错误", async () => {
    const root = await setup();
    const reader = new WorkspaceFileReader();
    const bytes = await fixtureBytes("pixel.png");
    await writeFile(join(root, "reports", "chart.png"), bytes);
    const result = await reader.readImage({ root: "task-space", rootPath: root, path: "reports/chart.png" });
    expect(result.mediaType).toBe("image/png");
    expect(new Uint8Array(result.bytes)).toEqual(bytes);

    await writeFile(join(root, "fake.png"), "plain text");
    await expect(reader.readImage({ root: "task-space", rootPath: root, path: "fake.png" })).rejects.toMatchObject({
      status: 415,
      code: "unsupported_file",
      details: { reason: "unsupported_image_format" },
    });
    await expect(reader.readImage({ root: "task-space", rootPath: root, path: "reports" })).rejects.toMatchObject({
      status: 415,
      code: "unsupported_file",
    });

    await symlink(join(root, "reports", "chart.png"), join(root, "link.png"));
    await expect(reader.readImage({ root: "task-space", rootPath: root, path: "link.png" })).rejects.toMatchObject({
      status: 415,
      code: "unsupported_file",
    });

    const outside = await mkdtemp(join(tmpdir(), "afc-outside-"));
    roots.push(outside);
    await writeFile(join(outside, "secret.png"), bytes);
    await symlink(outside, join(root, "escape"));
    await expect(reader.readImage({ root: "task-space", rootPath: root, path: "escape/secret.png" })).rejects.toMatchObject({
      status: 400,
      code: "path_escape",
    });

    await expect(reader.readImage({ root: "task-space", rootPath: root, path: "../etc/passwd" })).rejects.toMatchObject({
      status: 400,
      code: "path_escape",
    });
    await expect(reader.readImage({ root: "task-space", rootPath: root, path: "/etc/passwd" })).rejects.toMatchObject({
      status: 400,
      code: "path_escape",
    });
    await expect(reader.readImage({ root: "task-space", rootPath: root, path: "missing.png" })).rejects.toMatchObject({
      status: 404,
      code: "file_not_found",
    });
  });

  test("TC-IMG-007 run 图片恰好 8 MiB 通过，超过 1 字节返回 413", async () => {
    const root = await setup();
    const reader = new WorkspaceFileReader();
    const base = await fixtureBytes("pixel.png");
    const exact = Buffer.concat([base, Buffer.alloc(MAX_PREVIEW_IMAGE_BYTES - base.length)]);
    await writeFile(join(root, "exact.png"), exact);
    const result = await reader.readImage({ root: "task-space", rootPath: root, path: "exact.png" });
    expect(result.mediaType).toBe("image/png");
    expect(result.bytes.byteLength).toBe(MAX_PREVIEW_IMAGE_BYTES);

    await writeFile(join(root, "oversize.png"), Buffer.concat([exact, Buffer.from([0])]));
    await expect(reader.readImage({ root: "task-space", rootPath: root, path: "oversize.png" })).rejects.toMatchObject({
      status: 413,
      code: "payload_too_large",
      details: { limit: "preview_image_bytes", maxBytes: MAX_PREVIEW_IMAGE_BYTES },
    });
  });

  test("超过 1 MiB 截断", async () => {
    const root = await setup();
    await writeFile(join(root, "big.txt"), "a".repeat(2 * 1024 * 1024));
    const reader = new WorkspaceFileReader();
    const result = await reader.read({ root: "task-space", rootPath: root, path: "big.txt", maxBytes: 1048576 });
    expect(result.truncated).toBe(true);
    expect(result.content?.length).toBe(1048576);
  });
});
