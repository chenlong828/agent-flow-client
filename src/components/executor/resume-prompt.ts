import type { TaskRequest } from "./types.ts";

/** 续跑提示词上限（T1 §5.1/§5.3）：trim 后 UTF-8 字节。 */
export const MAX_RESUME_PROMPT_BYTES = 16384;

/** `resumePrompt` 字段解析结果（wire 与本地请求共用校验口径）。 */
export type ResumePromptParseResult =
  | { kind: "absent" }
  | { kind: "invalid_type" }
  | { kind: "too_large" }
  | { kind: "present"; value: string };

/**
 * 归一解析 `resumePrompt`（T1 §5.3）：
 * - 缺省/空串/纯空白 → `absent`（不携带，走默认继续语义）；
 * - 非字符串（含 null/数字/对象等）→ `invalid_type`；
 * - trim 后 UTF-8 字节超过 16384 → `too_large`；
 * - 否则保留 trim 后的非空字符串。
 */
export function parseResumePromptField(raw: unknown): ResumePromptParseResult {
  if (raw === undefined) return { kind: "absent" };
  if (typeof raw !== "string") return { kind: "invalid_type" };
  const value = raw.trim();
  if (value === "") return { kind: "absent" };
  if (Buffer.byteLength(value, "utf8") > MAX_RESUME_PROMPT_BYTES) return { kind: "too_large" };
  return { kind: "present", value };
}

export type ResumePromptTask = Pick<TaskRequest, "prompt" | "taskSpacePath" | "resumeSessionId" | "resumePrompt">;

/**
 * client 最终发送给 `session/prompt` 的文本（T1 §5.3）：
 * - 续跑同一会话（有 `resumeSessionId`）且 `resumePrompt` 非空时，发送固定续跑模板
 *   （含 task-space 定位与 `[人工续跑提示]`，不含 `[专家]` 块、不重复原 task.prompt）；
 * - 其余情况（无 `resumeSessionId`，或 `resumePrompt` 缺失/空白）原样返回 `task.prompt`，
 *   保持既有超时续跑/回退/确认续跑/普通任务语义。
 */
export function promptForTask(task: ResumePromptTask): string {
  const resumePrompt = task.resumePrompt;
  if (task.resumeSessionId !== undefined && resumePrompt !== undefined && resumePrompt.trim() !== "") {
    return [
      "[agent-flow工作流任务·续跑]",
      `本次任务执行相关记录的 task-space：${task.taskSpacePath}`,
      "[人工续跑提示]",
      resumePrompt,
    ].join("\n");
  }
  return task.prompt;
}
