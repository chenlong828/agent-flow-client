import { describe, expect, test } from "bun:test";
import type { AppConfig } from "../../../src/components/cli/config.ts";
import { pollExtraCapabilities } from "../../../src/components/cli/poll-capabilities.ts";

function observability(workspaceFilesEnabled: boolean): AppConfig["observability"] {
  return {
    enabled: true,
    required: false,
    bind: "127.0.0.1",
    port: 0,
    advertiseUrl: "http://127.0.0.1:17890/api/v1/observability",
    token: null,
    maxStreams: 20,
    rawEnabled: true,
    richStreamEnabled: true,
    workspaceFilesEnabled,
    retentionDays: 7,
    maxBytes: 1024 * 1024,
    maxAttemptEventBytes: 1024 * 1024,
  };
}

describe("poll 能力声明", () => {
  test("TC-WSF-110 开启且 HTTP 已启动才声明 workspace-files", () => {
    expect(pollExtraCapabilities(observability(true), true)).toEqual(["workspace-files", "file-preview-images", "subagent-observability"]);
    expect(pollExtraCapabilities(observability(false), true)).toEqual(["file-preview-images", "subagent-observability"]);
    expect(pollExtraCapabilities(observability(true), false)).toEqual([]);
  });

  test("TC-IMG-110 file-preview-images 只在观测 HTTP 启动成功后声明", () => {
    expect(pollExtraCapabilities(observability(true), true)).toEqual(["workspace-files", "file-preview-images", "subagent-observability"]);
    expect(pollExtraCapabilities(observability(false), true)).toEqual(["file-preview-images", "subagent-observability"]);
    expect(pollExtraCapabilities(observability(true), false)).toEqual([]);
    expect(pollExtraCapabilities(observability(false), false)).toEqual([]);
  });
});
