import type { ObserverDeps } from "./http-types.ts";
import { ObserverError } from "./http-types.ts";
import { binary, json } from "./http.ts";

const MAX_BODY_BYTES = 8192;

/** 工作区文件面 W-01–W-04；文件操作由 CMP-workspace-files 提供。 */
export async function routeWorkspace(
  deps: ObserverDeps,
  request: Request,
  url: URL,
  segments: string[],
): Promise<Response> {
  if (!deps.config.workspaceFilesEnabled) {
    throw new ObserverError(403, "workspace_files_disabled", "工作区文件面未启用");
  }
  const port = deps.workspaceFiles;
  if (port === undefined) throw new ObserverError(500, "internal", "工作区文件面未装配");
  switch (segments.slice(1).join("/")) {
    case "files": {
      requireMethod(request, "GET");
      const path = url.searchParams.get("path");
      return json(await port.listDirectory(path === null ? {} : { path }));
    }
    case "files/content": {
      requireMethod(request, "GET");
      const path = url.searchParams.get("path");
      if (path === null) throw new ObserverError(400, "validation_error", "path 必填");
      return json(await port.readFile({ path }));
    }
    case "files/raw": {
      requireMethod(request, "GET");
      const path = url.searchParams.get("path");
      if (path === null) throw new ObserverError(400, "validation_error", "path 必填");
      const image = await port.readImage({ path });
      return binary(image.bytes, image.mediaType);
    }
    case "directories": {
      requireMethod(request, "POST");
      return json(await port.createDirectory({ path: await readDirectoryPath(request) }), 201);
    }
    default:
      throw new ObserverError(404, "not_found", "路径不存在");
  }
}

function requireMethod(request: Request, method: "GET" | "POST"): void {
  if (request.method !== method) throw new ObserverError(405, "method_not_allowed", `只支持 ${method}`);
}

async function readDirectoryPath(request: Request): Promise<string> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    throw new ObserverError(413, "payload_too_large", "请求体过大");
  }
  const text = await request.text();
  if (Buffer.byteLength(text, "utf8") > MAX_BODY_BYTES) {
    throw new ObserverError(413, "payload_too_large", "请求体过大");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ObserverError(400, "validation_error", "请求体不是合法 JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new ObserverError(400, "validation_error", "请求体必须是对象");
  }
  const path = (parsed as Record<string, unknown>).path;
  if (typeof path !== "string") throw new ObserverError(400, "validation_error", "path 必填");
  return path;
}
