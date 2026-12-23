import type { PreviewImageMediaType } from "../shared/image.ts";

export function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" },
  });
}

/** 图片原始字节响应：类型只接受白名单图片 MIME，字节数即 `content-length`。 */
export function binary(body: Uint8Array<ArrayBuffer>, contentType: PreviewImageMediaType): Response {
  return new Response(body, {
    headers: {
      "content-type": contentType,
      "content-length": String(body.byteLength),
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

export function errorResponse(error: unknown): Response {
  const status = typeof (error as { status?: unknown }).status === "number" ? (error as { status: number }).status : 500;
  const code = typeof (error as { code?: unknown }).code === "string" ? (error as { code: string }).code : "internal";
  const message = error instanceof Error ? error.message : "internal error";
  const details = errorDetails(error);
  return json({ error: { code, message, ...(details === undefined ? {} : { details }) } }, status);
}

function errorDetails(error: unknown): Record<string, unknown> | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const details = (error as { details?: unknown }).details;
  if (typeof details !== "object" || details === null || Array.isArray(details)) return undefined;
  return details as Record<string, unknown>;
}

export function sse(body: ReadableStream): Response {
  return new Response(body, {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    },
  });
}

export function sseEnded(status: string, finishedAt: string | null): Response {
  const body = `event: end\ndata: ${JSON.stringify({ status, finishedAt })}\n\n`;
  return new Response(body, { headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store" } });
}
