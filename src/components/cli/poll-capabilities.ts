import type { AppConfig } from "./config.ts";

export const WORKSPACE_FILES_CAPABILITY = "workspace-files";

/** poll 的可选能力 token；只有工作区文件面开启且观测 HTTP 已启动时才声明。 */
export function pollExtraCapabilities(
  observability: AppConfig["observability"],
  httpStarted: boolean,
): string[] {
  return observability.workspaceFilesEnabled && httpStarted ? [WORKSPACE_FILES_CAPABILITY] : [];
}
