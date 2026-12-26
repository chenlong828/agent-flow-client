import { constants, type Stats } from "node:fs";
import { lstat, mkdir, open, opendir, stat, type FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import { join, posix } from "node:path";
import type {
  WorkspaceFileContent,
  WorkspaceFileEntry,
  WorkspaceFileListing,
  WorkspaceFilesPort,
} from "../observer/http-types.ts";
import {
  MAX_PREVIEW_IMAGE_BYTES,
  PREVIEW_IMAGE_TOO_LARGE_DETAILS,
  UNSUPPORTED_IMAGE_FORMAT_DETAILS,
  detectPreviewImageMediaType,
  type PreviewImageFile,
} from "../shared/image.ts";
import { WorkspaceFilesError } from "./errors.ts";
import { mapFsError } from "./fs-errors.ts";
import { ensureAbsolutePath } from "./paths.ts";
import { decodeText } from "./text.ts";

const MAX_ENTRIES = 2000;
const MAX_CONTENT_BYTES = 1048576;

export type WorkspaceFilesOptions = {
  home?: () => string;
};

/** 用户授权的工作区文件面：任意绝对路径列目录/读文本/建一级目录；不做根白名单与容器约束。 */
export class AbsoluteWorkspaceFiles implements WorkspaceFilesPort {
  readonly #home: () => string;

  constructor(options: WorkspaceFilesOptions = {}) {
    this.#home = options.home ?? homedir;
  }

  async listDirectory(input: { path?: string }): Promise<WorkspaceFileListing> {
    const home = this.resolveHome();
    const path = input.path === undefined ? home : ensureAbsolutePath(input.path);
    const info = await statOrThrow(path);
    if (!info.isDirectory()) {
      throw new WorkspaceFilesError(415, "unsupported_file", `不是目录：${path}`);
    }
    const listing = await listEntries(path);
    return { home, path, entries: listing.entries, truncated: listing.truncated };
  }

  async readFile(input: { path: string }): Promise<WorkspaceFileContent> {
    const path = ensureAbsolutePath(input.path);
    const info = await statOrThrow(path);
    if (!info.isFile()) {
      throw new WorkspaceFilesError(415, "unsupported_file", `不是普通文件：${path}`);
    }
    const handle = await openOrThrow(path);
    try {
      const opened = await fstatOrThrow(handle, path);
      if (!opened.isFile()) {
        throw new WorkspaceFilesError(415, "unsupported_file", `不是普通文件：${path}`);
      }
      const body = await readContent(handle, opened, path);
      return {
        path,
        name: posix.basename(path),
        sizeBytes: opened.size,
        modifiedAt: opened.mtime.toISOString(),
        ...body,
      };
    } finally {
      await closeQuietly(handle);
    }
  }

  async readImage(input: { path: string }): Promise<PreviewImageFile> {
    const path = ensureAbsolutePath(input.path);
    const info = await statOrThrow(path);
    if (!info.isFile()) {
      throw new WorkspaceFilesError(415, "unsupported_file", `不是普通文件：${path}`);
    }
    if (info.size > MAX_PREVIEW_IMAGE_BYTES) throw imageTooLarge(path);
    const handle = await openOrThrow(path);
    try {
      const opened = await fstatOrThrow(handle, path);
      if (!opened.isFile()) {
        throw new WorkspaceFilesError(415, "unsupported_file", `不是普通文件：${path}`);
      }
      if (opened.size > MAX_PREVIEW_IMAGE_BYTES) throw imageTooLarge(path);
      const buffer = Buffer.alloc(opened.size);
      try {
        await readFully(handle, buffer);
      } catch (error) {
        throw mapFsError(error, "read", path);
      }
      const mediaType = detectPreviewImageMediaType(buffer);
      if (mediaType === null) {
        throw new WorkspaceFilesError(415, "unsupported_file", `不支持的图片格式：${path}`, UNSUPPORTED_IMAGE_FORMAT_DETAILS);
      }
      return { mediaType, bytes: buffer };
    } finally {
      await closeQuietly(handle);
    }
  }

  async createDirectory(input: { path: string }): Promise<{ path: string }> {
    const path = ensureAbsolutePath(input.path);
    await mkdir(path).catch((error: unknown) => {
      throw mapFsError(error, "create", path);
    });
    return { path };
  }

  private resolveHome(): string {
    try {
      return ensureAbsolutePath(this.#home());
    } catch {
      throw new WorkspaceFilesError(500, "internal", "无法确定运行用户 home");
    }
  }
}

async function statOrThrow(path: string): Promise<Stats> {
  try {
    return await stat(path);
  } catch (error) {
    throw mapFsError(error, "read", path);
  }
}

async function openOrThrow(path: string): Promise<FileHandle> {
  try {
    return await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch (error) {
    throw mapFsError(error, "read", path);
  }
}

async function fstatOrThrow(handle: FileHandle, path: string): Promise<Stats> {
  try {
    return await handle.stat();
  } catch (error) {
    throw mapFsError(error, "read", path);
  }
}

async function closeQuietly(handle: FileHandle): Promise<void> {
  try {
    await handle.close();
  } catch {
    // 关闭失败不覆盖主流程结果
  }
}

async function listEntries(path: string): Promise<{ entries: WorkspaceFileEntry[]; truncated: boolean }> {
  const directory = await opendir(path).catch((error: unknown) => {
    throw mapFsError(error, "read", path);
  });
  const entries: WorkspaceFileEntry[] = [];
  let truncated = false;
  try {
    for await (const item of directory) {
      const child = join(path, item.name);
      const info = await lstat(child).catch(() => null);
      if (info === null) continue;
      entries.push(toEntry(item.name, info));
      if (entries.length > MAX_ENTRIES) {
        truncated = true;
        break;
      }
    }
  } finally {
    try {
      await directory.close();
    } catch {
      // 关闭目录失败不影响已读取的条目
    }
  }
  const visible = entries.slice(0, MAX_ENTRIES);
  visible.sort(compareEntries);
  return { entries: visible, truncated };
}

function toEntry(name: string, info: Stats): WorkspaceFileEntry {
  const type = info.isDirectory()
    ? "dir"
    : info.isFile()
      ? "file"
      : info.isSymbolicLink()
        ? "symlink"
        : "other";
  return {
    name,
    type,
    sizeBytes: info.isFile() ? info.size : null,
    modifiedAt: info.mtime.toISOString(),
  };
}

function compareEntries(left: WorkspaceFileEntry, right: WorkspaceFileEntry): number {
  const leftDir = left.type === "dir" ? 0 : 1;
  const rightDir = right.type === "dir" ? 0 : 1;
  if (leftDir !== rightDir) return leftDir - rightDir;
  if (left.name < right.name) return -1;
  if (left.name > right.name) return 1;
  return 0;
}

async function readContent(
  handle: FileHandle,
  info: Stats,
  path: string,
): Promise<{ content: string | null; encoding: "utf-8" | null; binary: boolean; truncated: boolean }> {
  const length = Math.min(info.size, MAX_CONTENT_BYTES);
  const buffer = Buffer.alloc(length);
  try {
    await readFully(handle, buffer);
  } catch (error) {
    throw mapFsError(error, "read", path);
  }
  const truncated = info.size > MAX_CONTENT_BYTES;
  return { ...decodeText(buffer, truncated), truncated };
}

async function readFully(handle: FileHandle, buffer: Buffer): Promise<void> {
  let offset = 0;
  while (offset < buffer.length) {
    const result = await handle.read(buffer, offset, buffer.length - offset, offset);
    if (result.bytesRead === 0) break;
    offset += result.bytesRead;
  }
}

function imageTooLarge(path: string): WorkspaceFilesError {
  return new WorkspaceFilesError(413, "payload_too_large", `图片超过 8 MiB 上限：${path}`, PREVIEW_IMAGE_TOO_LARGE_DETAILS);
}
