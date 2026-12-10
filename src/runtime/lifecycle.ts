import type { Logger } from "pino";
import type { HealthFeatureOptions } from "../features/health/index.ts";

export type RuntimeState = "starting" | "ready" | "draining" | "stopping" | "stopped";

export type ReadinessChecker = NonNullable<HealthFeatureOptions["checkReadiness"]>;
export type ReadinessResult = Awaited<ReturnType<ReadinessChecker>>;

export interface DrainHooks {
  /** Graceful window (`DRAIN_TIMEOUT_MS`): let active games finish or pause/reconnect. */
  gracefulDrain?: (signal: AbortSignal) => Promise<void>;
  /** Forced stop (`FORCE_DRAIN_TIMEOUT_MS`): close remaining rooms and flush snapshots. */
  forceDrain?: (signal: AbortSignal) => Promise<void>;
}

export interface RuntimeLifecycleOptions {
  drainTimeoutMs: number;
  forceDrainTimeoutMs: number;
  logger: Logger;
  teardown: () => Promise<void>;
  checkReadiness?: ReadinessChecker | undefined;
  drainHooks?: DrainHooks | undefined;
}

export class DrainTimeoutError extends Error {
  readonly phase: "graceful" | "force";
  readonly timeoutMs: number;

  constructor(phase: "graceful" | "force", timeoutMs: number) {
    super(`${phase === "graceful" ? "Graceful" : "Force"} drain timed out after ${timeoutMs}ms`);
    this.name = "DrainTimeoutError";
    this.phase = phase;
    this.timeoutMs = timeoutMs;
  }
}

async function runWithTimeout(
  phase: "graceful" | "force",
  timeoutMs: number,
  fn: (signal: AbortSignal) => Promise<void>,
): Promise<void> {
  const controller = new AbortController();
  const timeoutError = new DrainTimeoutError(phase, timeoutMs);
  let timer: NodeJS.Timeout | undefined;

  const task = Promise.resolve().then(() => fn(controller.signal));
  // Prevent unhandled rejection if the timeout wins and the aborted task rejects later.
  task.catch(() => {});

  try {
    await Promise.race([
      task,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort(timeoutError);
          reject(timeoutError);
        }, timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export class RuntimeLifecycle {
  private currentState: RuntimeState = "starting";
  private startWorkPromise?: Promise<void> | undefined;
  private startAbortController?: AbortController | undefined;
  private shutdownPromise?: Promise<void> | undefined;
  private readonly options: RuntimeLifecycleOptions;

  constructor(options: RuntimeLifecycleOptions) {
    this.options = options;
  }

  get state(): RuntimeState {
    return this.currentState;
  }

  async start(startWork: (signal: AbortSignal) => Promise<void>): Promise<void> {
    if (this.currentState !== "starting") {
      throw new Error(`Cannot start runtime from state "${this.currentState}"`);
    }
    if (this.startWorkPromise) {
      throw new Error("Runtime start is already in progress");
    }

    const controller = new AbortController();
    this.startAbortController = controller;

    const work = (async () => startWork(controller.signal))();
    this.startWorkPromise = work;
    // Prevent unhandled rejection if shutdown() awaits work after start() already rejected.
    work.catch(() => {});

    try {
      await work;
    } catch (error) {
      this.startAbortController = undefined;
      await this.shutdown().catch(() => {});
      throw error;
    }

    this.startAbortController = undefined;
    if (this.currentState === "starting") {
      this.currentState = "ready";
      this.options.logger.info("OpenGames Runtime is ready");
    }
  }

  async checkReadiness(): Promise<ReadinessResult> {
    if (this.currentState !== "ready") {
      return { ready: false };
    }
    if (!this.options.checkReadiness) {
      return { ready: true };
    }

    try {
      const result = await this.options.checkReadiness();
      if (this.currentState !== "ready") {
        return { ready: false };
      }

      const checksHealthy = result.checks
        ? Object.values(result.checks).every((status) => status === "ok")
        : true;
      const ready = result.ready && checksHealthy;

      return result.checks ? { ready, checks: result.checks } : { ready };
    } catch (err) {
      this.options.logger.warn({ err }, "Readiness probe failed");
      return { ready: false };
    }
  }

  shutdown(): Promise<void> {
    if (this.shutdownPromise) {
      return this.shutdownPromise;
    }

    const wasReady = this.currentState === "ready";
    const hasGracefulDrain = Boolean(this.options.drainHooks?.gracefulDrain);

    // Flip out of ready synchronously so /readyz immediately returns 503.
    this.currentState = wasReady && hasGracefulDrain ? "draining" : "stopping";
    this.startAbortController?.abort(new Error("Runtime shutdown requested during startup"));
    this.shutdownPromise = this.runShutdown(wasReady);
    return this.shutdownPromise;
  }

  private async runShutdown(wasReady: boolean): Promise<void> {
    if (this.startWorkPromise) {
      try {
        await this.startWorkPromise;
      } catch {
        // Startup error is already surfaced to the start() caller.
      }
    }

    let shutdownError = wasReady ? await this.drain() : undefined;
    this.currentState = "stopping";

    try {
      await this.options.teardown();
    } catch (err) {
      if (shutdownError === undefined) {
        shutdownError = err;
      } else {
        this.options.logger.error({ err }, "Teardown failed after drain error");
      }
    } finally {
      this.currentState = "stopped";
      if (shutdownError === undefined) {
        this.options.logger.info("OpenGames Runtime stopped");
      } else {
        this.options.logger.warn("OpenGames Runtime stopped with errors");
      }
    }

    if (shutdownError !== undefined) {
      throw shutdownError;
    }
  }

  private async drain(): Promise<unknown> {
    const { drainHooks, drainTimeoutMs, forceDrainTimeoutMs, logger } = this.options;
    const gracefulDrain = drainHooks?.gracefulDrain;
    const forceDrain = drainHooks?.forceDrain;

    if (!gracefulDrain) {
      if (!forceDrain) {
        return undefined;
      }
      logger.info({ forceDrainTimeoutMs }, "Force draining active workloads");
      return this.runForceDrain(forceDrain, forceDrainTimeoutMs);
    }

    logger.info({ drainTimeoutMs }, "Draining active workloads");

    try {
      await runWithTimeout("graceful", drainTimeoutMs, gracefulDrain);
      return undefined;
    } catch (gracefulError) {
      this.currentState = "stopping";
      const timedOut = gracefulError instanceof DrainTimeoutError;

      if (!forceDrain) {
        return gracefulError;
      }

      logger.warn({ err: gracefulError, forceDrainTimeoutMs }, "Escalating to force drain");

      const forceError = await this.runForceDrain(forceDrain, forceDrainTimeoutMs);
      if (forceError !== undefined) {
        return forceError;
      }
      // A graceful timeout followed by a clean force drain is a normal planned shutdown.
      return timedOut ? undefined : gracefulError;
    }
  }

  private async runForceDrain(
    forceDrain: (signal: AbortSignal) => Promise<void>,
    forceDrainTimeoutMs: number,
  ): Promise<unknown> {
    try {
      await runWithTimeout("force", forceDrainTimeoutMs, forceDrain);
      return undefined;
    } catch (forceError) {
      return forceError;
    }
  }
}
