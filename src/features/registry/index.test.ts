import { afterEach, describe, expect, it, vi } from "vitest";
import { createLogger } from "../../runtime/logger.ts";
import {
  type RegistryStore,
  RuntimeRegistry,
  runtimeRegistryEntrySchema,
  runtimeRegistryKey,
} from "./index.ts";

function createMemoryStore() {
  const values = new Map<string, { ttlSeconds: number; value: string }>();
  const store: RegistryStore = {
    setEx: vi.fn(async (key, ttlSeconds, value) => {
      values.set(key, { ttlSeconds, value });
    }),
    del: vi.fn(async (key) => {
      values.delete(key);
    }),
  };
  return { store, values };
}

const silentLogger = createLogger({ nodeEnv: "test", logLevel: "silent" });
const SAMPLE_DIGEST = "a".repeat(64);

describe("RuntimeRegistry", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("registers the endpoint with TTL, refreshes on heartbeat, updates draining, and deletes on unregister", async () => {
    vi.useFakeTimers();
    const baseTime = new Date("2026-12-14T20:00:00.000Z").getTime();
    vi.setSystemTime(baseTime);

    const { store, values } = createMemoryStore();
    let activeRooms = 2;
    const loadedDigests = [SAMPLE_DIGEST];

    const registry = new RuntimeRegistry({
      store,
      logger: silentLogger,
      getActiveRooms: () => activeRooms,
      getLoadedDigests: () => loadedDigests,
      heartbeatIntervalMs: 10_000,
      ttlSeconds: 30,
    });

    expect(registry.isHealthy).toBe(false);

    await registry.register("proc_1", "http://10.0.0.5:6492");
    expect(registry.isHealthy).toBe(true);
    expect(registry.key).toBe("og:routing:runtime:proc_1");

    const key = runtimeRegistryKey("proc_1");
    const first = values.get(key);
    expect(first?.ttlSeconds).toBe(30);
    expect(runtimeRegistryEntrySchema.parse(JSON.parse(first?.value ?? "{}"))).toEqual({
      processId: "proc_1",
      endpoint: "http://10.0.0.5:6492",
      loadedDigests: [SAMPLE_DIGEST],
      draining: false,
      activeRooms: 2,
      updatedAt: "2026-12-14T20:00:00.000Z",
    });

    activeRooms = 5;
    await vi.advanceTimersByTimeAsync(10_000);
    const refreshed = runtimeRegistryEntrySchema.parse(JSON.parse(values.get(key)?.value ?? "{}"));
    expect(refreshed.activeRooms).toBe(5);
    expect(refreshed.updatedAt).toBe("2026-12-14T20:00:10.000Z");

    await registry.markDraining();
    const drainingEntry = runtimeRegistryEntrySchema.parse(
      JSON.parse(values.get(key)?.value ?? "{}"),
    );
    expect(drainingEntry.draining).toBe(true);

    // Heartbeat continues keeping draining=true while rooms finish.
    activeRooms = 1;
    await vi.advanceTimersByTimeAsync(10_000);
    const drainingHeartbeat = runtimeRegistryEntrySchema.parse(
      JSON.parse(values.get(key)?.value ?? "{}"),
    );
    expect(drainingHeartbeat.draining).toBe(true);
    expect(drainingHeartbeat.activeRooms).toBe(1);

    await registry.unregister();
    expect(registry.isHealthy).toBe(false);
    expect(values.has(key)).toBe(false);

    // No further heartbeats fire after unregister.
    const callsAfterUnregister = vi.mocked(store.setEx).mock.calls.length;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(vi.mocked(store.setEx).mock.calls.length).toBe(callsAfterUnregister);
  });

  it("marks unhealthy when heartbeat fails and recovers on the next successful heartbeat", async () => {
    vi.useFakeTimers();
    const { store } = createMemoryStore();
    const setExMock = vi.mocked(store.setEx);

    const registry = new RuntimeRegistry({
      store,
      logger: silentLogger,
      getActiveRooms: () => 0,
      heartbeatIntervalMs: 10_000,
    });

    await registry.register("proc_2", "http://10.0.0.6:6492");
    expect(registry.isHealthy).toBe(true);

    setExMock.mockRejectedValueOnce(new Error("valkey timeout"));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(registry.isHealthy).toBe(false);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(registry.isHealthy).toBe(true);

    await registry.unregister();
  });

  it("waits for an in-flight heartbeat before deleting the key on unregister", async () => {
    let resolveWrite!: () => void;
    const events: string[] = [];
    const store: RegistryStore = {
      setEx: vi
        .fn<RegistryStore["setEx"]>()
        .mockImplementationOnce(async () => {
          events.push("register");
        })
        .mockImplementationOnce(
          () =>
            new Promise<void>((resolve) => {
              events.push("heartbeat-start");
              resolveWrite = () => {
                events.push("heartbeat-end");
                resolve();
              };
            }),
        ),
      del: vi.fn(async () => {
        events.push("del");
      }),
    };

    const registry = new RuntimeRegistry({
      store,
      logger: silentLogger,
      getActiveRooms: () => 0,
      heartbeatIntervalMs: 60_000,
    });

    await registry.register("proc_3", "http://10.0.0.7:6492");
    const refreshPromise = registry.refresh();
    const unregisterPromise = registry.unregister();

    expect(events).toEqual(["register", "heartbeat-start"]);
    resolveWrite();

    await Promise.all([refreshPromise, unregisterPromise]);
    expect(events).toEqual(["register", "heartbeat-start", "heartbeat-end", "del"]);
  });

  it("times out stalled writes and deletes so heartbeats flip unhealthy and unregister never hangs", async () => {
    vi.useFakeTimers();
    const store: RegistryStore = {
      setEx: vi
        .fn<RegistryStore["setEx"]>()
        .mockResolvedValueOnce(undefined)
        .mockImplementationOnce(() => new Promise(() => {}))
        .mockResolvedValueOnce(undefined),
      del: vi.fn<RegistryStore["del"]>().mockImplementation(() => new Promise(() => {})),
    };

    const registry = new RuntimeRegistry({
      store,
      logger: silentLogger,
      getActiveRooms: () => 0,
      heartbeatIntervalMs: 10_000,
      operationTimeoutMs: 500,
    });

    await registry.register("proc_4", "http://10.0.0.8:6492");
    expect(registry.isHealthy).toBe(true);

    // Heartbeat starts at 10s, hangs, and times out after 500ms.
    await vi.advanceTimersByTimeAsync(10_500);
    expect(registry.isHealthy).toBe(false);

    // Subsequent heartbeat is not blocked by the timed-out write and recovers health.
    await vi.advanceTimersByTimeAsync(9_500);
    expect(registry.isHealthy).toBe(true);

    // Unregister completes promptly even when del() never resolves.
    const unregisterPromise = registry.unregister();
    await vi.advanceTimersByTimeAsync(500);
    await expect(unregisterPromise).resolves.toBeUndefined();
    expect(registry.isHealthy).toBe(false);
  });
});
