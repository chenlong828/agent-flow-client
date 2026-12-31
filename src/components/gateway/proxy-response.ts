import * as http from "node:http";
import { abortReason } from "./proxy-types.ts";

function bodylessResponse(status: number, method: string): boolean {
  return method === "HEAD" || status === 204 || status === 205 || status === 304;
}

function toFetchHeaders(raw: http.IncomingHttpHeaders): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) headers.append(key, item);
    } else {
      headers.set(key, value);
    }
  }
  return headers;
}

function attachResponseStream(
  res: http.IncomingMessage,
  req: http.ClientRequest,
  controller: ReadableStreamDefaultController<Uint8Array>,
  signal: AbortSignal,
  cleanupSignal: () => void,
): () => void {
  let finished = false;
  function cleanupLocal(): void {
    res.off("data", onData);
    res.off("end", onEnd);
    res.off("error", onError);
    res.off("aborted", onAborted);
    res.off("close", onClose);
    signal.removeEventListener("abort", onAbort);
  }
  function finish(complete: (() => void) | undefined): void {
    if (finished) return;
    finished = true;
    cleanupLocal();
    cleanupSignal();
    if (complete !== undefined) complete();
  }
  function onData(chunk: Buffer): void {
    try {
      controller.enqueue(new Uint8Array(chunk));
    } catch {
      res.destroy();
    }
  }
  function onEnd(): void {
    finish(() => controller.close());
  }
  function onError(error: Error): void {
    finish(() => controller.error(error));
  }
  function onAborted(): void {
    const error = new Error("response aborted");
    error.name = "AbortError";
    finish(() => controller.error(error));
  }
  function onClose(): void {
    if (res.complete) return;
    const error = new Error("response closed before complete");
    finish(() => controller.error(error));
  }
  function onAbort(): void {
    const error = abortReason(signal);
    res.destroy(error);
    req.destroy(error);
    finish(() => controller.error(error));
  }
  res.on("data", onData);
  res.on("end", onEnd);
  res.on("error", onError);
  res.on("aborted", onAborted);
  res.on("close", onClose);
  if (signal.aborted) onAbort();
  else signal.addEventListener("abort", onAbort, { once: true });
  return () => {
    if (finished) return;
    finished = true;
    cleanupLocal();
    cleanupSignal();
  };
}

/** 把 Node IncomingMessage 转为 Fetch Response：流式 body、204/304/HEAD 无 body、不跟随重定向。 */
export function nodeResponseToFetch(
  res: http.IncomingMessage,
  req: http.ClientRequest,
  method: string,
  signal: AbortSignal,
  cleanupSignal: () => void,
): Response {
  const status = res.statusCode ?? 0;
  const headers = toFetchHeaders(res.headers);
  if (bodylessResponse(status, method)) {
    res.resume();
    cleanupSignal();
    return new Response(null, { status, headers });
  }
  let stop: (() => void) | null = null;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      stop = attachResponseStream(res, req, controller, signal, cleanupSignal);
    },
    cancel() {
      if (stop !== null) stop();
      res.destroy();
      req.destroy();
    },
  });
  return new Response(stream, { status, headers });
}
