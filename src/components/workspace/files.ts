import { open, lstat, opendir, realpath, type FileHandle } from "node:fs/promises";
import type { Stats } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { RunFileEntry, RunFilePort, RunFileRoot } from "../observer/http-types.ts";
import {
  MAX_PREVIEW_IMAGE_BYTES,
  PREVIEW_IMAGE_TOO_LARGE_DETAILS,
  UNSUPPORTED_IMAGE_FORMAT_DETAILS,
  detectPreviewImageMediaType,
  type PreviewImageFile,
} from "../shared/image.ts";

export class RunFileError extends Error {
  readonly code: string;
  readonly status: number;
  readonly details?: Record<string, unknown>;

  constructor(status: number, code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "RunFileError";
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

/** CMP-workspace 的只读运行文件访问；调用方只传相对路径，根由 run 注册表提供。 */
export class WorkspaceFileReader implements RunFilePort {
  async list(input: { root: RunFileRoot; rootPath: string; path: string; limit: number }): Promise<{ entries: RunFileEntry[]; truncated: boolean }> {
    const target = await resolveInside(input.rootPath, input.path);
    const info = await lstatOrNull(target);
    if (info === null) throw new RunFileError(404, "file_not_found", `目录不存在：${input.path}`);
    if (!info.isDirectory()) throw new RunFileError(415, "unsupported_file", `不是目录：${input.path}`);
    const real = await realpathOr(target, target);
    if (!inside(real, await realpathOr(input.rootPath, resolve(input.rootPath)))) {
      throw new RunFileError(400, "path_escape", `路径越界：${input.path}`);
    }
    const limit = Math.max(1, Math.min(2000, Math.trunc(input.limit)));
    const entries: RunFileEntry[] = [];
    let truncated = false;
    const directory = await opendir(real).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "EACCES") throw new RunFileError(403, "file_permission_denied", `无读权限：${input.path}`);
      throw error;
    });
    try {
      for await (const item of directory) {
        const child = join(real, item.name);
        const childInfo = await lstatOrNull(child);
        if (childInfo === null) continue;
        entries.push({
          name: item.name,
          type: childInfo.isDirectory() ? "dir" : childInfo.isFile() ? "file" : childInfo.isSymbolicLink() ? "symlink" : "other",
          sizeBytes: childInfo.isFile() ? childInfo.size : null,
          modifiedAt: childInfo.mtime.toISOString(),
        });
        if (entries.length > limit) {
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
    entries.sort((left, right) => {
      const dir = Number(right.type === "dir") - Number(left.type === "dir");
      return dir !== 0 ? dir : left.name.localeCompare(right.name);
    });
    return { entries: entries.slice(0, limit), truncated };
  }

  async read(input: { root: RunFileRoot; rootPath: string; path: string; maxBytes: number }): Promise<{
    name: string;
    sizeBytes: number;
    modifiedAt: string;
    content: string | null;
    encoding: "utf-8" | null;
    binary: boolean;
    truncated: boolean;
  }> {
    const target = await resolveInside(input.rootPath, input.path);
    const info = await lstatOrNull(target);
    if (info === null) throw new RunFileError(404, "file_not_found", `文件不存在：${input.path}`);
    if (info.isDirectory() || info.isSymbolicLink()) {
      throw new RunFileError(415, "unsupported_file", `不是普通文件：${input.path}`);
    }
    if (!info.isFile()) throw new RunFileError(415, "unsupported_file", `不支持的文件类型：${input.path}`);
    const real = await realpathOr(target, target);
    if (!inside(real, await realpathOr(input.rootPath, resolve(input.rootPath)))) {
      throw new RunFileError(400, "path_escape", `符号链接逃逸：${input.path}`);
    }
    const maxBytes = Math.max(1, Math.min(1048576, Math.trunc(input.maxBytes)));
    const handle = await open(real, "r").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "EACCES") throw new RunFileError(403, "file_permission_denied", `无读权限：${input.path}`);
      throw error;
    });
    try {
      const length = Math.min(info.size, maxBytes);
      const buffer = Buffer.alloc(length);
      await handle.read(buffer, 0, length, 0);
      const truncated = info.size > maxBytes;
      try {
        const content = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
        return {
          name: target.split("/").at(-1) ?? "",
          sizeBytes: info.size,
          modifiedAt: info.mtime.toISOString(),
          content,
          encoding: "utf-8",
          binary: false,
          truncated,
        };
      } catch {
        return {
          name: target.split("/").at(-1) ?? "",
          sizeBytes: info.size,
          modifiedAt: info.mtime.toISOString(),
          content: null,
          encoding: null,
          binary: true,
          truncated,
        };
      }
    } finally {
      await handle.close();
    }
  }

  async readImage(input: { root: RunFileRoot; rootPath: string; path: string }): Promise<PreviewImageFile> {
    const target = await resolveInside(input.rootPath, input.path);
    const info = await lstatOrNull(target);
    if (info === null) throw new RunFileError(404, "file_not_found", `文件不存在：${input.path}`);
    if (info.isDirectory() || info.isSymbolicLink()) {
      throw new RunFileError(415, "unsupported_file", `不是普通文件：${input.path}`);
    }
    if (!info.isFile()) throw new RunFileError(415, "unsupported_file", `不支持的文件类型：${input.path}`);
    const real = await realpathOrThrow(target, input.path);
    if (!inside(real, await realpathOr(input.rootPath, resolve(input.rootPath)))) {
      throw new RunFileError(400, "path_escape", `符号链接逃逸：${input.path}`);
    }
    if (info.size > MAX_PREVIEW_IMAGE_BYTES) throw imageTooLarge(input.path);
    const handle = await open(real, "r").catch((error: NodeJS.ErrnoException) => {
      throw mapOpenError(error, input.path);
    });
    try {
      const opened = await handle.stat().catch((error: NodeJS.ErrnoException) => {
        throw mapOpenError(error, input.path);
      });
      if (!opened.isFile()) throw new RunFileError(415, "unsupported_file", `不是普通文件：${input.path}`);
      if (opened.size > MAX_PREVIEW_IMAGE_BYTES) throw imageTooLarge(input.path);
      const buffer = Buffer.alloc(opened.size);
      try {
        await readFully(handle, buffer);
      } catch (error) {
        throw mapOpenError(error as NodeJS.ErrnoException, input.path);
      }
      const mediaType = detectPreviewImageMediaType(buffer);
      if (mediaType === null) {
        throw new RunFileError(415, "unsupported_file", `不支持的图片格式：${input.path}`, UNSUPPORTED_IMAGE_FORMAT_DETAILS);
      }
      return { mediaType, bytes: buffer };
    } finally {
      await handle.close();
    }
  }
}

async function lstatOrNull(path: string): Promise<Stats | null> {
  try {
    return await lstat(path);
  } catch {
    return null;
  }
}

async function realpathOr(path: string, fallback: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    return fallback;
  }
}

async function realpathOrThrow(path: string, display: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    throw mapOpenError(error as NodeJS.ErrnoException, display);
  }
}

async function resolveInside(rootPath: string, relPath: string): Promise<string> {
  if (!isAbsolute(rootPath)) throw new RunFileError(500, "internal", "run 根不是绝对路径");
  assertRelPath(relPath);
  const root = resolve(rootPath);
  const target = resolve(root, relPath === "" ? "." : relPath);
  const rel = relative(root, target);
  if (rel.startsWith("..") || isAbsolute(rel)) throw new RunFileError(400, "path_escape", `路径越界：${relPath}`);
  return target;
}

function assertRelPath(value: string): void {
  if (value === "") return;
  if (value.length > 1024) throw new RunFileError(400, "validation_error", "路径过长");
  if (value.includes("\0") || value.includes("\\")) throw new RunFileError(400, "validation_error", "路径含非法字符");
  if (value.startsWith("/")) throw new RunFileError(400, "path_escape", "不接受绝对路径");
  const parts = value.split("/");
  if (parts.length > 64) throw new RunFileError(400, "validation_error", "路径段过多");
  for (const part of parts) {
    if (part === "" || part === "." || part === "..") throw new RunFileError(400, "path_escape", "路径含非法段");
  }
}

function inside(child: string, parent: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function imageTooLarge(path: string): RunFileError {
  return new RunFileError(413, "payload_too_large", `图片超过 8 MiB 上限：${path}`, PREVIEW_IMAGE_TOO_LARGE_DETAILS);
}

function mapOpenError(error: NodeJS.ErrnoException, path: string): RunFileError {
  switch (error.code) {
    case "EACCES":
    case "EPERM":
      return new RunFileError(403, "file_permission_denied", `无读权限：${path}`);
    case "ENOENT":
    case "ENOTDIR":
    case "ELOOP":
      return new RunFileError(404, "file_not_found", `文件不存在：${path}`);
    case "EISDIR":
      return new RunFileError(415, "unsupported_file", `不是普通文件：${path}`);
    default:
      return new RunFileError(500, "internal", "读取文件失败");
  }
}

async function readFully(handle: FileHandle, buffer: Buffer): Promise<void> {
  let offset = 0;
  while (offset < buffer.length) {
    const result = await handle.read(buffer, offset, buffer.length - offset, offset);
    if (result.bytesRead === 0) break;
    offset += result.bytesRead;
  }
}
