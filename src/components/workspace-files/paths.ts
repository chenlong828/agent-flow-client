import { WorkspaceFilesError } from "./errors.ts";

const MAX_PATH_LENGTH = 1024;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

/** 绝对、规范化的 POSIX 路径；与编排侧 ensureWorkspacePath 保持同一口径。 */
export function ensureAbsolutePath(value: unknown): string {
  if (typeof value !== "string") throw invalidPath("路径必须是字符串");
  if (value.length === 0 || value.length > MAX_PATH_LENGTH) throw invalidPath("路径长度必须是 1–1024");
  if (!value.startsWith("/")) throw invalidPath("路径必须是 POSIX 绝对路径");
  if (CONTROL_CHARACTERS.test(value)) throw invalidPath("路径不能包含控制字符");
  if (value === "/") return value;
  if (value.endsWith("/")) throw invalidPath("路径不能以斜杠结尾");
  for (const segment of value.split("/").slice(1)) {
    if (segment === "" || segment === "." || segment === "..") {
      throw invalidPath("路径必须是规范化的绝对路径");
    }
  }
  return value;
}

function invalidPath(message: string): WorkspaceFilesError {
  return new WorkspaceFilesError(400, "validation_error", message);
}
