import { describe, expect, it, vi } from "vitest";
import { DrainTimeoutError, RuntimeLifecycle } from "./lifecycle.ts";
import { createLogger } from "./logger.ts";

function createTestLifecycle(
  overrides: Partial<ConstructorParameters<typeof RuntimeLifecycle>[0]> = {},
) {
  return new RuntimeLifecycle({
    drainTimeoutMs: 50,
    forceDrainTimeoutMs: 50,
    logger: createLogger({ nodeEnv: "test", logLevel: "silent" }),
    teardown: async () => {},
    ...overrides,
  });
}

describe("RuntimeLifecycle", () => {
  it("transitions starting -> ready on start() and rejects duplicate start() calls", async () => {
    const lifecycle = createTestLifecycle();

    expect(lifecycle.state).toBe("starting");
    expect(await lifecycle.checkReadiness()).toEqual({ ready: false });

    await lifecycle.start(async () => {});

    expect(lifecycle.state).toBe("ready");
    expect(await lifecycle.checkReadiness()).toEqual({ ready: true });

    await expect(lifecycle.start(async () => {})).rejects.toThrow(
      'Cannot start runtime from state "ready"',
    );
    expect(lifecycle.state).toBe("ready");
  });

  it("runs teardown and transitions to stopped when start() fails", async () => {
    const teardown = vi.fn(async () => {});
    const lifecycle = createTestLifecycle({ teardown });

    await expect(
      lifecycle.start(async () => {
        throw new Error("port in use");
      }),
    ).rejects.toThrow("port in use");

    expect(teardown).toHaveBeenCalledTimes(1);
    expect(lifecycle.state).toBe("stopped");
  });

  it("delegates readiness checks once ready and degrades safely if a probe throws", async () => {
    let valkeyState: "unavailable" | "ok" | "throw" = "unavailable";
    const lifecycle = createTestLifecycle({
      checkReadiness: async () => {
        if (valkeyState === "throw") {
          throw new Error("connection reset");
        }
        return {
          ready: valkeyState === "ok",
          checks: { valkey: valkeyState },
        };
      },
    });

    expect(await lifecycle.checkReadiness()).toEqual({ ready: false });

    await lifecycle.start(async () => {});
    expect(await lifecycle.checkReadiness()).toEqual({
      ready: false,
      checks: { valkey: "unavailable" },
    });

    valkeyState = "ok";
    expect(await lifecycle.checkReadiness()).toEqual({
      ready: true,
      checks: { valkey: "ok" },
    });

    valkeyState = "throw";
    expect(await lifecycle.checkReadiness()).toEqual({ ready: false });
  });

  it("runs gracefulDrain once, skips forceDrain on clean completion, and is idempotent", async () => {
    const observedStates: string[] = [];
    const forceDrain = vi.fn(async () => {});
    const teardown = vi.fn(async () => {
      observedStates.push(`teardown:${lifecycle.state}`);
    });
    const gracefulDrain = vi.fn(async (signal: AbortSignal) => {
      observedStates.push(`graceful:${lifecycle.state}`);
      expect(signal.aborted).toBe(false);
      expect(await lifecycle.checkReadiness()).toEqual({ ready: false });
    });

    const lifecycle = createTestLifecycle({
      teardown,
      drainHooks: { gracefulDrain, forceDrain },
    });
    await lifecycle.start(async () => {});

    await Promise.all([lifecycle.shutdown(), lifecycle.shutdown()]);

    expect(gracefulDrain).toHaveBeenCalledTimes(1);
    expect(forceDrain).not.toHaveBeenCalled();
    expect(teardown).toHaveBeenCalledTimes(1);
    expect(observedStates).toEqual(["graceful:draining", "teardown:stopping"]);
    expect(lifecycle.state).toBe("stopped");
  });

  it("aborts gracefulDrain on timeout, escalates to forceDrain in stopping state, and resolves cleanly", async () => {
    let gracefulSignal: AbortSignal | undefined;
    let forceSignal: AbortSignal | undefined;
    let stateDuringForceDrain: string | undefined;

    const teardown = vi.fn(async () => {});
    const lifecycle = createTestLifecycle({
      drainTimeoutMs: 30,
      forceDrainTimeoutMs: 50,
      teardown,
      drainHooks: {
        gracefulDrain: (signal) => {
          gracefulSignal = signal;
          return new Promise<void>((_resolve, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          });
        },
        forceDrain: async (signal) => {
          forceSignal = signal;
          stateDuringForceDrain = lifecycle.state;
        },
      },
    });
    await lifecycle.start(async () => {});

    await expect(lifecycle.shutdown()).resolves.toBeUndefined();

    expect(gracefulSignal?.aborted).toBe(true);
    expect(gracefulSignal?.reason).toBeInstanceOf(DrainTimeoutError);
    expect(forceSignal?.aborted).toBe(false);
    expect(stateDuringForceDrain).toBe("stopping");
    expect(teardown).toHaveBeenCalledTimes(1);
    expect(lifecycle.state).toBe("stopped");
  });

  it("rejects with DrainTimeoutError when gracefulDrain times out and no forceDrain is registered", async () => {
    const teardown = vi.fn(async () => {});
    const lifecycle = createTestLifecycle({
      drainTimeoutMs: 25,
      teardown,
      drainHooks: {
        gracefulDrain: () => new Promise(() => {}),
      },
    });
    await lifecycle.start(async () => {});

    await expect(lifecycle.shutdown()).rejects.toThrow("Graceful drain timed out after 25ms");
    expect(teardown).toHaveBeenCalledTimes(1);
    expect(lifecycle.state).toBe("stopped");
  });

  it("runs forceDrain to flush snapshots when gracefulDrain throws, then propagates the original error", async () => {
    const forceDrain = vi.fn(async () => {
      expect(lifecycle.state).toBe("stopping");
    });
    const teardown = vi.fn(async () => {});

    const lifecycle = createTestLifecycle({
      teardown,
      drainHooks: {
        gracefulDrain: async () => {
          throw new Error("room drain error");
        },
        forceDrain,
      },
    });
    await lifecycle.start(async () => {});

    await expect(lifecycle.shutdown()).rejects.toThrow("room drain error");
    expect(forceDrain).toHaveBeenCalledTimes(1);
    expect(teardown).toHaveBeenCalledTimes(1);
    expect(lifecycle.state).toBe("stopped");
  });

  it("aborts and rejects when forceDrain exceeds forceDrainTimeoutMs", async () => {
    let forceSignal: AbortSignal | undefined;
    const teardown = vi.fn(async () => {});

    const lifecycle = createTestLifecycle({
      drainTimeoutMs: 25,
      forceDrainTimeoutMs: 25,
      teardown,
      drainHooks: {
        gracefulDrain: () => new Promise(() => {}),
        forceDrain: (signal) => {
          forceSignal = signal;
          return new Promise(() => {});
        },
      },
    });
    await lifecycle.start(async () => {});

    await expect(lifecycle.shutdown()).rejects.toThrow("Force drain timed out after 25ms");
    expect(forceSignal?.aborted).toBe(true);
    expect(forceSignal?.reason).toBeInstanceOf(DrainTimeoutError);
    expect(teardown).toHaveBeenCalledTimes(1);
    expect(lifecycle.state).toBe("stopped");
  });

  it("skips workload drain hooks when shutdown() is called before the runtime becomes ready", async () => {
    const gracefulDrain = vi.fn(async () => {});
    const forceDrain = vi.fn(async () => {});
    const teardown = vi.fn(async () => {
      expect(lifecycle.state).toBe("stopping");
    });

    const lifecycle = createTestLifecycle({
      teardown,
      drainHooks: { gracefulDrain, forceDrain },
    });

    await lifecycle.shutdown();

    expect(gracefulDrain).not.toHaveBeenCalled();
    expect(forceDrain).not.toHaveBeenCalled();
    expect(teardown).toHaveBeenCalledTimes(1);
    expect(lifecycle.state).toBe("stopped");
  });

  it("aborts in-flight start(), waits for startup to unwind before teardown, and never flips to ready", async () => {
    const events: string[] = [];
    let finishStart!: () => void;
    let startSignal: AbortSignal | undefined;
    const lifecycle = createTestLifecycle({
      teardown: async () => {
        events.push(`teardown:${lifecycle.state}`);
      },
    });

    const startPromise = lifecycle.start(
      (signal) =>
        new Promise<void>((resolve) => {
          startSignal = signal;
          finishStart = () => {
            events.push("start-finished");
            resolve();
          };
        }),
    );

    const shutdownPromise = lifecycle.shutdown();

    expect(startSignal?.aborted).toBe(true);
    expect(events).toEqual([]);

    finishStart();

    await Promise.all([startPromise, shutdownPromise]);
    expect(events).toEqual(["start-finished", "teardown:stopping"]);
    expect(lifecycle.state).toBe("stopped");
  });

  it("returns not ready if shutdown begins while an async readiness check is in flight", async () => {
    let resolveProbe!: () => void;
    const lifecycle = createTestLifecycle({
      checkReadiness: () =>
        new Promise((resolve) => {
          resolveProbe = () => resolve({ ready: true, checks: { valkey: "ok" } });
        }),
    });
    await lifecycle.start(async () => {});

    const probePromise = lifecycle.checkReadiness();
    const shutdownPromise = lifecycle.shutdown();
    resolveProbe();

    expect(await probePromise).toEqual({ ready: false });
    await shutdownPromise;
  });

  it("forces ready to false when any dependency check reports unavailable", async () => {
    const lifecycle = createTestLifecycle({
      checkReadiness: async () => ({
        ready: true,
        checks: { valkey: "ok", plugins: "unavailable" },
      }),
    });
    await lifecycle.start(async () => {});

    expect(await lifecycle.checkReadiness()).toEqual({
      ready: false,
      checks: { valkey: "ok", plugins: "unavailable" },
    });
  });

  it("runs forceDrain when configured without gracefulDrain", async () => {
    const events: string[] = [];
    const lifecycle = createTestLifecycle({
      teardown: async () => {
        events.push(`teardown:${lifecycle.state}`);
      },
      drainHooks: {
        forceDrain: async () => {
          events.push(`force:${lifecycle.state}`);
        },
      },
    });
    await lifecycle.start(async () => {});

    await lifecycle.shutdown();

    expect(events).toEqual(["force:stopping", "teardown:stopping"]);
    expect(lifecycle.state).toBe("stopped");
  });

  it("logs secondary teardown errors without losing the primary drain error", async () => {
    const logger = createLogger({ nodeEnv: "test", logLevel: "silent" });
    const errorSpy = vi.spyOn(logger, "error");
    const lifecycle = createTestLifecycle({
      logger,
      teardown: async () => {
        throw new Error("teardown failure");
      },
      drainHooks: {
        gracefulDrain: async () => {
          throw new Error("drain failure");
        },
      },
    });
    await lifecycle.start(async () => {});

    await expect(lifecycle.shutdown()).rejects.toThrow("drain failure");

    expect(errorSpy).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.any(Error) }),
      "Teardown failed after drain error",
    );
    expect(lifecycle.state).toBe("stopped");
  });
});
