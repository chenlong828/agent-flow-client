/** 执行面 `TaskUsage` 的共享校验：只保留有限非负整数的已知 token 字段。 */

import type { TaskUsage } from "../executor/types.ts";

export const TASK_USAGE_FIELDS = [
  "inputTokens",
  "outputTokens",
  "cacheReadTokens",
  "cacheWriteTokens",
  "totalTokens",
] as const;

export type TaskUsageField = (typeof TASK_USAGE_FIELDS)[number];

/** 有限非负整数 token 数；NaN/负数/小数/字符串等非法值返回 undefined。 */
export function asTokenCount(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value) || value < 0) return undefined;
  return value;
}

/** 过滤非法/未知字段；对象内至少有一个有效 token 字段才返回，否则 null。 */
export function sanitizeUsage(value: unknown): TaskUsage | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const usage: TaskUsage = {};
  for (const field of TASK_USAGE_FIELDS) {
    const count = asTokenCount(record[field]);
    if (count !== undefined) usage[field] = count;
  }
  return Object.keys(usage).length === 0 ? null : usage;
}
