import { WorkspaceFilesError } from "./errors.ts";

type Operation = "read" | "create";

/** 把文件系统错误归一为稳定错误码；未知错误不携带路径信息。 */
export function mapFsError(error: unknown, operation: Operation, path: string): WorkspaceFilesError {
  const code = errnoCode(error);
  const mapped = operation === "create" ? createErrorForCode(code, path) : readErrorForCode(code, path);
  return mapped ?? new WorkspaceFilesError(500, "internal", "工作区文件操作失败");
}

function errnoCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

function readErrorForCode(code: string | undefined, path: string): WorkspaceFilesError | null {
  switch (code) {
    case "ENOENT":
    case "ENOTDIR":
    case "ELOOP":
      return new WorkspaceFilesError(404, "file_not_found", `文件不存在：${path}`);
    case "EACCES":
    case "EPERM":
      return new WorkspaceFilesError(403, "file_permission_denied", `无权限读取：${path}`);
    case "EISDIR":
      return new WorkspaceFilesError(415, "unsupported_file", `不支持的文件类型：${path}`);
    case "ENAMETOOLONG":
      return new WorkspaceFilesError(400, "validation_error", "路径过长");
    default:
      return null;
  }
}

function createErrorForCode(code: string | undefined, path: string): WorkspaceFilesError | null {
  switch (code) {
    case "ENOENT":
    case "ENOTDIR":
    case "ELOOP":
      return new WorkspaceFilesError(404, "parent_not_found", `父目录不存在：${path}`);
    case "EEXIST":
      return new WorkspaceFilesError(409, "path_exists", `目录已存在：${path}`);
    case "EACCES":
    case "EPERM":
    case "EROFS":
      return new WorkspaceFilesError(403, "file_permission_denied", `无权限创建目录：${path}`);
    case "ENAMETOOLONG":
      return new WorkspaceFilesError(400, "validation_error", "路径过长");
    default:
      return null;
  }
}
