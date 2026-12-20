import { describe, expect, test } from "bun:test";
import { WorkspaceFilesError } from "../../../src/components/workspace-files/errors.ts";
import { ensureAbsolutePath } from "../../../src/components/workspace-files/paths.ts";

function errorOf(value: unknown): WorkspaceFilesError {
  try {
    ensureAbsolutePath(value);
  } catch (error) {
    if (error instanceof WorkspaceFilesError) return error;
    throw error;
  }
  throw new Error("预期路径校验失败");
}

describe("工作区文件路径校验", () => {
  test("合法路径：根、普通路径、空格、反斜杠与 1024 长度", () => {
    expect(ensureAbsolutePath("/")).toBe("/");
    expect(ensureAbsolutePath("/Users/alice/projects")).toBe("/Users/alice/projects");
    expect(ensureAbsolutePath("/tmp/with space")).toBe("/tmp/with space");
    expect(ensureAbsolutePath("/tmp/a\\b")).toBe("/tmp/a\\b");
    expect(ensureAbsolutePath(`/${"a".repeat(1023)}`).length).toBe(1024);
  });

  test.each([
    ["空串", ""],
    ["相对路径", "relative/path"],
    ["不以斜杠开头", "tmp/a"],
    ["尾斜杠", "/tmp/a/"],
    ["重复斜杠", "/tmp//a"],
    ["点段", "/tmp/./a"],
    ["父段", "/tmp/../a"],
    ["NUL", "/tmp/a\u0000b"],
    ["换行", "/tmp/a\nb"],
    ["DEL", "/tmp/a\u007fb"],
    ["超长", `/${"a".repeat(1024)}`],
  ])("拒绝非法路径：%s", (_label, value) => {
    const error = errorOf(value);
    expect(error.status).toBe(400);
    expect(error.code).toBe("validation_error");
  });

  test("非字符串拒绝", () => {
    expect(errorOf(null).code).toBe("validation_error");
    expect(errorOf(123).code).toBe("validation_error");
  });
});
