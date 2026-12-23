import type { AppConfig } from "./config.ts";

export const WORKSPACE_FILES_CAPABILITY = "workspace-files";
export const FILE_PREVIEW_IMAGES_CAPABILITY = "file-preview-images";

/** poll 的可选能力 token：观测 HTTP 启动成功即声明图片预览；工作区文件面仍按开关声明。 */
export function pollExtraCapabilities(
  observability: AppConfig["observability"],
  httpStarted: boolean,
): string[] {
  if (!httpStarted) return [];
  const capabilities: string[] = [];
  if (observability.workspaceFilesEnabled) capabilities.push(WORKSPACE_FILES_CAPABILITY);
  capabilities.push(FILE_PREVIEW_IMAGES_CAPABILITY);
  return capabilities;
}
