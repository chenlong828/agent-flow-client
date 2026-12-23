import { afterEach, describe, expect, test } from "bun:test";
import { lstat, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkspaceFilesError } from "../../../src/components/workspace-files/errors.ts";
import { AbsoluteWorkspaceFiles } from "../../../src/components/workspace-files/files.ts";
import { MAX_PREVIEW_IMAGE_BYTES, type PreviewImageMediaType } from "../../../src/components/shared/image.ts";

const IMAGE_FIXTURES = join(import.meta.dir, "../../fixtures/image-preview");

const MAX_CONTENT_BYTES = 1048576;
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const roots: string[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function tempRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "afc-workspace-files-"));
  roots.push(root);
  return root;
}

async function rejectionOf(promise: Promise<unknown>): Promise<WorkspaceFilesError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof WorkspaceFilesError) return error;
    throw error;
  }
  throw new Error("预期操作失败");
}

async function createFiles(dir: string, count: number): Promise<void> {
  const batchSize = 100;
  for (let start = 0; start < count; start += batchSize) {
    const batch: Promise<void>[] = [];
    for (let index = start; index < Math.min(count, start + batchSize); index += 1) {
      batch.push(writeFile(join(dir, `file-${String(index).padStart(4, "0")}.txt`), ""));
    }
    await Promise.all(batch);
  }
}

describe("工作区文件面：列目录", () => {
  test("TC-WSF-001 类型、大小、时间、排序、home 与跟随符号链接目录", async () => {
    const root = await tempRoot();
    await mkdir(join(root, "alpha"));
    await mkdir(join(root, "zeta"));
    await writeFile(join(root, "b.txt"), "hello");
    await writeFile(join(root, "alpha", "inside.txt"), "x");
    await symlink("alpha", join(root, "link"));
    const files = new AbsoluteWorkspaceFiles({ home: () => root });

    const listing = await files.listDirectory({});
    expect(listing.home).toBe(root);
    expect(listing.path).toBe(root);
    expect(listing.truncated).toBe(false);
    expect(listing.entries.map((entry) => entry.name)).toEqual(["alpha", "zeta", "b.txt", "link"]);
    expect(listing.entries.find((entry) => entry.name === "b.txt")).toMatchObject({
      type: "file",
      sizeBytes: 5,
    });
    expect(listing.entries.find((entry) => entry.name === "alpha")).toMatchObject({
      type: "dir",
      sizeBytes: null,
    });
    expect(listing.entries.find((entry) => entry.name === "link")).toMatchObject({
      type: "symlink",
      sizeBytes: null,
    });
    for (const entry of listing.entries) expect(entry.modifiedAt).toMatch(ISO_UTC);

    const followed = await files.listDirectory({ path: join(root, "link") });
    expect(followed.path).toBe(join(root, "link"));
    expect(followed.entries.map((entry) => entry.name)).toEqual(["inside.txt"]);

    const notDirectory = await rejectionOf(files.listDirectory({ path: join(root, "b.txt") }));
    expect(notDirectory.status).toBe(415);
    expect(notDirectory.code).toBe("unsupported_file");

    const missing = await rejectionOf(files.listDirectory({ path: join(root, "missing") }));
    expect(missing.status).toBe(404);
    expect(missing.code).toBe("file_not_found");
  });

  test("TC-WSF-002 2000 条上限与 truncated", async () => {
    const root = await tempRoot();
    const many = join(root, "many");
    await mkdir(many);
    await createFiles(many, 2000);
    const files = new AbsoluteWorkspaceFiles();

    const full = await files.listDirectory({ path: many });
    expect(full.entries).toHaveLength(2000);
    expect(full.truncated).toBe(false);
    expect(full.entries.at(0)?.name).toBe("file-0000.txt");
    expect(full.entries.at(-1)?.name).toBe("file-1999.txt");

    await writeFile(join(many, "file-2000.txt"), "");
    const capped = await files.listDirectory({ path: many });
    expect(capped.entries).toHaveLength(2000);
    expect(capped.truncated).toBe(true);
  });
});

describe("工作区文件面：读文本", () => {
  test("TC-WSF-003 文本字段、空文件、二进制与 NUL", async () => {
    const root = await tempRoot();
    await writeFile(join(root, "note.txt"), "# hi\n");
    await writeFile(join(root, "empty.txt"), "");
    await writeFile(join(root, "bad.bin"), Buffer.from([0xff, 0xfe, 0x00]));
    await writeFile(join(root, "nul.bin"), Buffer.from([0x41, 0x00, 0x42]));
    const files = new AbsoluteWorkspaceFiles();

    const text = await files.readFile({ path: join(root, "note.txt") });
    expect(text.path).toBe(join(root, "note.txt"));
    expect(text.name).toBe("note.txt");
    expect(text.sizeBytes).toBe(5);
    expect(text.modifiedAt).toMatch(ISO_UTC);
    expect(text.content).toBe("# hi\n");
    expect(text.encoding).toBe("utf-8");
    expect(text.binary).toBe(false);
    expect(text.truncated).toBe(false);

    const empty = await files.readFile({ path: join(root, "empty.txt") });
    expect(empty).toMatchObject({ content: "", sizeBytes: 0, binary: false, truncated: false });

    const binary = await files.readFile({ path: join(root, "bad.bin") });
    expect(binary).toMatchObject({
      sizeBytes: 3,
      content: null,
      encoding: null,
      binary: true,
      truncated: false,
    });
    const nul = await files.readFile({ path: join(root, "nul.bin") });
    expect(nul).toMatchObject({ content: null, encoding: null, binary: true });
  });

  test("TC-WSF-004 1 MiB 截断与 UTF-8 字符边界", async () => {
    const root = await tempRoot();
    await writeFile(join(root, "big.txt"), Buffer.concat([Buffer.alloc(MAX_CONTENT_BYTES, "a"), Buffer.from("b")]));
    await writeFile(
      join(root, "boundary.txt"),
      Buffer.concat([Buffer.alloc(MAX_CONTENT_BYTES - 1, "a"), Buffer.from("é")]),
    );
    const files = new AbsoluteWorkspaceFiles();

    const big = await files.readFile({ path: join(root, "big.txt") });
    expect(big.sizeBytes).toBe(MAX_CONTENT_BYTES + 1);
    expect(big.truncated).toBe(true);
    expect(big.binary).toBe(false);
    expect(big.content?.length).toBe(MAX_CONTENT_BYTES);

    const boundary = await files.readFile({ path: join(root, "boundary.txt") });
    expect(boundary.sizeBytes).toBe(MAX_CONTENT_BYTES + 1);
    expect(boundary.truncated).toBe(true);
    expect(boundary.binary).toBe(false);
    expect(boundary.content?.length).toBe(MAX_CONTENT_BYTES - 1);
    expect(boundary.content?.includes("\uFFFD")).toBe(false);
  });

  test("TC-WSF-005 符号链接、缺失与非普通文件", async () => {
    const root = await tempRoot();
    await writeFile(join(root, "target.txt"), "target");
    await mkdir(join(root, "dir"));
    await symlink("target.txt", join(root, "link-file"));
    await symlink("dir", join(root, "link-dir"));
    await symlink("missing.txt", join(root, "broken"));
    await symlink("loop", join(root, "loop"));
    const files = new AbsoluteWorkspaceFiles();

    const linked = await files.readFile({ path: join(root, "link-file") });
    expect(linked.name).toBe("link-file");
    expect(linked.content).toBe("target");

    const linkedDir = await rejectionOf(files.readFile({ path: join(root, "link-dir") }));
    expect(linkedDir.code).toBe("unsupported_file");
    const directory = await rejectionOf(files.readFile({ path: join(root, "dir") }));
    expect(directory.code).toBe("unsupported_file");
    const broken = await rejectionOf(files.readFile({ path: join(root, "broken") }));
    expect(broken.status).toBe(404);
    const loop = await rejectionOf(files.readFile({ path: join(root, "loop") }));
    expect(loop.status).toBe(404);
    const missing = await rejectionOf(files.readFile({ path: join(root, "missing.txt") }));
    expect(missing.status).toBe(404);
  });
});

async function fixtureBytes(name: string): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await Bun.file(join(IMAGE_FIXTURES, name)).arrayBuffer());
}

describe("工作区文件面：读图片", () => {
  test("TC-IMG-004 六种图片、魔数伪装与符号链接", async () => {
    const root = await tempRoot();
    const files = new AbsoluteWorkspaceFiles();
    const expected: [string, PreviewImageMediaType][] = [
      ["pixel.png", "image/png"],
      ["pixel.jpg", "image/jpeg"],
      ["pixel.gif", "image/gif"],
      ["pixel.webp", "image/webp"],
      ["pixel.bmp", "image/bmp"],
      ["pixel.avif", "image/avif"],
    ];
    for (const [name, mediaType] of expected) {
      const bytes = await fixtureBytes(name);
      await writeFile(join(root, name), bytes);
      const result = await files.readImage({ path: join(root, name) });
      expect(result.mediaType).toBe(mediaType);
      expect(new Uint8Array(result.bytes)).toEqual(bytes);
    }

    await writeFile(join(root, "not-image.png"), await fixtureBytes("not-image.png"));
    const wrong = await rejectionOf(files.readImage({ path: join(root, "not-image.png") }));
    expect(wrong.status).toBe(415);
    expect(wrong.code).toBe("unsupported_file");
    expect(wrong.details).toEqual({ reason: "unsupported_image_format" });

    await mkdir(join(root, "dir"));
    const directory = await rejectionOf(files.readImage({ path: join(root, "dir") }));
    expect(directory.status).toBe(415);
    expect(directory.code).toBe("unsupported_file");
    expect(directory.details).toBeUndefined();

    await symlink(join(root, "pixel.png"), join(root, "link.png"));
    const linked = await files.readImage({ path: join(root, "link.png") });
    expect(linked.mediaType).toBe("image/png");

    await symlink("missing.png", join(root, "broken.png"));
    const broken = await rejectionOf(files.readImage({ path: join(root, "broken.png") }));
    expect(broken.status).toBe(404);
    expect(broken.code).toBe("file_not_found");

    const missing = await rejectionOf(files.readImage({ path: join(root, "missing.png") }));
    expect(missing.status).toBe(404);
    expect(missing.code).toBe("file_not_found");
  });

  test("TC-IMG-005 恰好 8 MiB 通过，超过 1 字节返回 413", async () => {
    const root = await tempRoot();
    const files = new AbsoluteWorkspaceFiles();
    const base = await fixtureBytes("pixel.png");
    const exact = Buffer.concat([base, Buffer.alloc(MAX_PREVIEW_IMAGE_BYTES - base.length)]);
    await writeFile(join(root, "exact.png"), exact);
    const result = await files.readImage({ path: join(root, "exact.png") });
    expect(result.mediaType).toBe("image/png");
    expect(result.bytes.byteLength).toBe(MAX_PREVIEW_IMAGE_BYTES);

    await writeFile(join(root, "oversize.png"), Buffer.concat([exact, Buffer.from([0])]));
    const tooLarge = await rejectionOf(files.readImage({ path: join(root, "oversize.png") }));
    expect(tooLarge.status).toBe(413);
    expect(tooLarge.code).toBe("payload_too_large");
    expect(tooLarge.details).toEqual({ limit: "preview_image_bytes", maxBytes: MAX_PREVIEW_IMAGE_BYTES });
  });
});

describe("工作区文件面：创建目录", () => {
  test("TC-WSF-006 成功、已存在、父目录缺失/非目录、不递归、符号链接父路径", async () => {
    const root = await tempRoot();
    const files = new AbsoluteWorkspaceFiles();
    const created = join(root, "created");
    await expect(files.createDirectory({ path: created })).resolves.toEqual({ path: created });
    expect((await lstat(created)).isDirectory()).toBe(true);

    const exists = await rejectionOf(files.createDirectory({ path: created }));
    expect(exists.status).toBe(409);
    expect(exists.code).toBe("path_exists");

    await writeFile(join(root, "file.txt"), "x");
    const existsAsFile = await rejectionOf(files.createDirectory({ path: join(root, "file.txt") }));
    expect(existsAsFile.code).toBe("path_exists");

    const missingParent = await rejectionOf(files.createDirectory({ path: join(root, "missing", "child") }));
    expect(missingParent.status).toBe(404);
    expect(missingParent.code).toBe("parent_not_found");
    expect(await lstat(join(root, "missing")).catch(() => null)).toBeNull();

    const parentIsFile = await rejectionOf(files.createDirectory({ path: join(root, "file.txt", "child") }));
    expect(parentIsFile.code).toBe("parent_not_found");

    await symlink("created", join(root, "link-created"));
    const existsAsLink = await rejectionOf(files.createDirectory({ path: join(root, "link-created") }));
    expect(existsAsLink.code).toBe("path_exists");

    await mkdir(join(root, "real-parent"));
    await symlink("real-parent", join(root, "link-parent"));
    const throughLink = join(root, "link-parent", "child");
    await expect(files.createDirectory({ path: throughLink })).resolves.toEqual({ path: throughLink });
    expect((await lstat(join(root, "real-parent", "child"))).isDirectory()).toBe(true);

    const invalid = await rejectionOf(files.createDirectory({ path: "relative" }));
    expect(invalid.code).toBe("validation_error");
  });
});
