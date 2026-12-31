import { ExitCode } from "./exit-codes.ts";
import type { AppConfig } from "./config.ts";
import type { CliIo } from "./main.ts";
import { composeForServe, type ServeDeps } from "./serve-compose.ts";
import { createContext, stop, type ServeContext } from "./serve-context.ts";
import { pollLoop } from "./serve-loops.ts";
import { SIGNAL_SUPPORTED_KINDS } from "../signal/contract.ts";
import type { Logger } from "../observability/logger.ts";

/** 非 loopback 明文 HTTP 调度器启动告警；内容不含 token（受控内网显式开启）。 */
export function logInsecureHttpWarning(logger: Logger, config: AppConfig): void {
  if (!config.scheduler.insecureHttp || config.scheduler.url === null) return;
  logger.log({
    level: "warn",
    event: "scheduler.insecure_http",
    msg: `调度器使用非 loopback 明文 HTTP：${config.scheduler.url}（Bearer/token 明文传输，仅限受控内网）`,
  });
}

/** `serve` 主循环（v2）：一条 poll 长轮询兼领取与判活。 */
export class ServeRunner {
  readonly #ctx: ServeContext;

  constructor(deps: ServeDeps) {
    this.#ctx = createContext(deps);
  }

  attachSignals(): void {
    process.on("SIGINT", () => stop(this.#ctx, ExitCode.sigint));
    process.on("SIGTERM", () => stop(this.#ctx, ExitCode.sigterm));
  }

  async run(): Promise<number> {
    await this.#bootstrap();
    await pollLoop(this.#ctx);
    // 收口：等待在飞任务结算/上报（最多 5s），再回收实例进程。
    await Promise.race([
      Promise.allSettled([...this.#ctx.inflight]),
      new Promise((resolve) => setTimeout(resolve, 5000)),
    ]);
    await this.#ctx.deps.executor.shutdownInstances().catch(() => undefined);
    this.#ctx.deps.observer?.cleanup();
    this.#ctx.deps.observer?.handle.stop();
    return this.#ctx.stopCode ?? ExitCode.ok;
  }

  async #bootstrap(): Promise<void> {
    const { store, runtime, logger, config, signals } = this.#ctx.deps;
    for (const orphan of await store.listOrphans()) {
      await runtime.reapOrphan(orphan).catch(() => false);
      await store.clearOrphan(orphan.pid);
    }
    for (const record of await store.settled()) {
      if (record.result === undefined) continue;
      this.#ctx.finished.set(record.taskId, { result: record.result, finishedAt: record.ts });
    }
    const removed = await signals.cleanup(config.signal.retentionDays).catch(() => 0);
    if (removed > 0) logger.log({ level: "info", event: "signal.cleanup", msg: `removed=${removed}` });
    logInsecureHttpWarning(logger, config);
    const proxy = config.scheduler.proxy;
    logger.log({
      level: "info",
      event: "serve.started",
      msg: JSON.stringify({
        maxConcurrent: config.capacity.maxConcurrent,
        settled: this.#ctx.finished.size,
        schedulerUrl: config.scheduler.url,
        schedulerProxy:
          proxy === null
            ? null
            : { type: proxy.type, host: proxy.host, port: proxy.port, auth: proxy.username !== null && proxy.password !== null },
        clientId: config.scheduler.clientId,
        stateRoot: config.state.root,
        dshHome: config.acp.dshHome,
        signalKinds: [...SIGNAL_SUPPORTED_KINDS],
      }),
    });
  }
}

export async function serveCommand(config: AppConfig, env: Record<string, string | undefined>, io: CliIo): Promise<number> {
  let deps: ServeDeps;
  try {
    deps = await composeForServe(config, env, io);
  } catch (error) {
    io.err(`serve 装配失败：${(error as Error).message}`);
    return ExitCode.runtime;
  }
  const runner = new ServeRunner(deps);
  runner.attachSignals();
  return await runner.run();
}
