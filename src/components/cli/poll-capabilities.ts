import type { AppConfig } from "./config.ts";

export const WORKSPACE_FILES_CAPABILITY = "workspace-files";
export const FILE_PREVIEW_IMAGES_CAPABILITY = "file-preview-images";
export const SUBAGENT_OBSERVABILITY_CAPABILITY = "subagent-observability";

/**
 * poll 的观测相关额外能力 token：观测 HTTP 启动成功即声明图片预览与子代理观测；工作区文件面仍按开关声明。
 * 固定前缀 `run-inputs,run-input-attachments` 由 CMP-gateway 声明，此处不重复追加。
 */
export function pollExtraCapabilities(
  observability: AppConfig["observability"],
  httpStarted: boolean,
): string[] {
  if (!httpStarted) return [];
  const capabilities: string[] = [];
  if (observability.workspaceFilesEnabled) capabilities.push(WORKSPACE_FILES_CAPABILITY);
  capabilities.push(FILE_PREVIEW_IMAGES_CAPABILITY);
  capabilities.push(SUBAGENT_OBSERVABILITY_CAPABILITY);
  return capabilities;
}
