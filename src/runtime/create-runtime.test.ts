import { matchMaker, Room } from "@colyseus/core";
import {
  apiErrorEnvelopeSchema,
  OpenGamesError,
  readinessResponseSchema,
} from "@opengames-labs/protocol";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { loadConfig, type RuntimeConfig } from "../config/index.ts";
import {
  type RegistryStore,
  runtimeRegistryEntrySchema,
  runtimeRegistryKey,
} from "../features/registry/index.ts";
import { createValkeyConnection, type ValkeyClientLike } from "../shared/valkey/index.ts";
import { type CreateRuntimeOptions, createRuntime, type RuntimeServer } from "./create-runtime.ts";

class DrainTestRoom extends Room {
  override autoDispose = false;
}

function createTestConfig(overrides: Partial<RuntimeConfig> = {}): RuntimeConfig {
  return {
    ...loadConfig({ NODE_ENV: "test" }),
    host: "127.0.0.1",
    port: 0,
    gamePort: 0,
    ...overrides,
  };
}

function createMemoryRegistryStore() {
  const entries = new Map<string, { ttlSeconds: number; value: string }>();
  const store: RegistryStore = {
    setEx: vi.fn(async (key, ttlSeconds, value) => {
      entries.set(key, { ttlSeconds, value });
    }),
    del: vi.fn(async (key) => {
      entries.delete(key);
    }),
  };
  return { store, entries };
}

function createFakeValkey(healthy = () => true) {
  let status = "wait";
  const client: ValkeyClientLike = {
    get status() {
      return status;
    },
    connect: vi.fn(async () => {
      status = "ready";
    }),
    ping: vi.fn(async () => {
      if (!healthy()) {
        throw new Error("valkey unavailable");
      }
      return "PONG";
    }),
    quit: vi.fn(async () => {
      status = "end";
      return "OK";
    }),
    disconnect: vi.fn(() => {
      status = "end";
    }),
  };
  return createValkeyConnection(client);
}

describe("createRuntime", () => {
  const runtimes: RuntimeServer[] = [];

  afterEach(async () => {
    vi.unstubAllEnvs();
    while (runtimes.length > 0) {
      const instance = runtimes.pop();
      if (instance) {
        await instance.close().catch(() => {});
      }
    }
  });

  async function createTestRuntime(
    configOverrides: Partial<RuntimeConfig> = {},
    options: Omit<CreateRuntimeOptions, "config"> = {},
  ) {
    const runtime = await createRuntime({
      config: createTestConfig(configOverrides),
      ...options,
    });
    runtimes.push(runtime);
    return runtime;
  }

  it("ignores ambient process.env when an explicit config is provided", async () => {
    vi.stubEnv("VALKEY_URL", "redis://127.0.0.1:1");
    vi.stubEnv("INTERNAL_ENDPOINT", "http://127.0.0.1:1");

    const runtime = await createTestRuntime();
    await runtime.start();

    const response = await runtime.server.inject({ method: "GET", url: "/readyz" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: "ok" });
  });

  it("returns the canonical 404 error envelope for unknown routes", async () => {
    const runtime = await createTestRuntime();
    const response = await runtime.server.inject({ method: "GET", url: "/does-not-exist" });

    expect(response.statusCode).toBe(404);
    const body = apiErrorEnvelopeSchema.parse(response.json());
    expect(body.error.code).toBe("NOT_FOUND");
    expect(body.error.requestId).toMatch(/^req_/);
  });

  it("maps OpenGamesError instances into the canonical error envelope", async () => {
    const runtime = await createTestRuntime();
    runtime.server.get("/test/conflict", async () => {
      throw new OpenGamesError("POOL_NOT_READY", "Runtime pool is still initializing.", {
        details: { expectedRevision: 3 },
      });
    });

    const response = await runtime.server.inject({ method: "GET", url: "/test/conflict" });

    expect(response.statusCode).toBe(409);
    const body = apiErrorEnvelopeSchema.parse(response.json());
    expect(body.error.code).toBe("POOL_NOT_READY");
    expect(body.error.details).toEqual({ expectedRevision: 3 });
  });

  it("maps Zod schema validation failures to 400 VALIDATION_ERROR", async () => {
    const runtime = await createTestRuntime();
    runtime.server.withTypeProvider<ZodTypeProvider>().post(
      "/test/validate",
      {
        schema: {
          body: z.object({ revision: z.number().int().positive() }),
        },
      },
      async () => ({ ok: true }),
    );

    const response = await runtime.server.inject({
      method: "POST",
      url: "/test/validate",
      payload: { revision: -1 },
    });

    expect(response.statusCode).toBe(400);
    const body = apiErrorEnvelopeSchema.parse(response.json());
    expect(body.error.code).toBe("VALIDATION_ERROR");
    expect(Array.isArray(body.error.details?.issues)).toBe(true);
  });

  it("masks unexpected 500 error details so secrets and stack traces never leak", async () => {
    const runtime = await createTestRuntime();
    runtime.server.get("/test/boom", async () => {
      throw new Error("secret_runtime_token_leak");
    });

    const response = await runtime.server.inject({ method: "GET", url: "/test/boom" });

    expect(response.statusCode).toBe(500);
    const body = apiErrorEnvelopeSchema.parse(response.json());
    expect(body.error.code).toBe("INTERNAL_ERROR");
    expect(body.error.message).not.toContain("secret_runtime_token_leak");
    expect(body.error.details).toBeUndefined();
  });

  it("maps 415 unsupported media type to UNSUPPORTED_MEDIA_TYPE instead of INTERNAL_ERROR", async () => {
    const runtime = await createTestRuntime();
    runtime.server.post("/test/json", async () => ({ ok: true }));

    const response = await runtime.server.inject({
      method: "POST",
      url: "/test/json",
      headers: { "content-type": "application/xml" },
      payload: "<root />",
    });

    expect(response.statusCode).toBe(415);
    const body = apiErrorEnvelopeSchema.parse(response.json());
    expect(body.error.code).toBe("UNSUPPORTED_MEDIA_TYPE");
  });

  it("maps malformed JSON request bodies to 400 BAD_REQUEST", async () => {
    const runtime = await createTestRuntime();
    runtime.server.post("/test/json", async () => ({ ok: true }));

    const response = await runtime.server.inject({
      method: "POST",
      url: "/test/json",
      headers: { "content-type": "application/json" },
      payload: "{invalid json",
    });

    expect(response.statusCode).toBe(400);
    const body = apiErrorEnvelopeSchema.parse(response.json());
    expect(body.error.code).toBe("BAD_REQUEST");
  });

  it("maps unmapped 4xx statuses to BAD_REQUEST instead of INTERNAL_ERROR", async () => {
    const runtime = await createTestRuntime();
    runtime.server.get("/test/unmapped-4xx", async () => {
      const error = Object.assign(new Error("Precondition required."), { statusCode: 428 });
      throw error;
    });

    const response = await runtime.server.inject({ method: "GET", url: "/test/unmapped-4xx" });

    expect(response.statusCode).toBe(428);
    const body = apiErrorEnvelopeSchema.parse(response.json());
    expect(body.error.code).toBe("BAD_REQUEST");
  });

  it("transitions starting -> ready -> stopped through start() and idempotent close()", async () => {
    const runtime = await createTestRuntime();

    expect(runtime.state).toBe("starting");
    await runtime.start();
    expect(runtime.state).toBe("ready");
    expect(runtime.processId).toBe(matchMaker.processId);
    expect(runtime.endpoint).toBe(`http://127.0.0.1:${runtime.gameServer.port}`);

    await Promise.all([runtime.close(), runtime.close()]);
    expect(runtime.state).toBe("stopped");
  });

  it("registers its internal endpoint, reports Valkey and registry checks, and drains active rooms cleanly", async () => {
    let valkeyHealthy = true;
    const valkey = createFakeValkey(() => valkeyHealthy);
    const { store, entries } = createMemoryRegistryStore();

    const runtime = await createTestRuntime(
      { internalEndpoint: "http://10.0.0.12:6492" },
      { valkey: valkey as CreateRuntimeOptions["valkey"], registryStore: store },
    );
    runtime.gameServer.defineRoom("runtime_drain_room", DrainTestRoom);

    await runtime.start();

    const processId = runtime.processId ?? "";
    expect(processId.length).toBeGreaterThan(0);

    const key = runtimeRegistryKey(processId);
    const initialEntry = runtimeRegistryEntrySchema.parse(
      JSON.parse(entries.get(key)?.value ?? "{}"),
    );
    expect(initialEntry).toMatchObject({
      processId,
      endpoint: "http://10.0.0.12:6492",
      loadedDigests: [],
      draining: false,
      activeRooms: 0,
    });

    const readyResponse = await runtime.server.inject({ method: "GET", url: "/readyz" });
    expect(readyResponse.statusCode).toBe(200);
    expect(readinessResponseSchema.parse(readyResponse.json())).toEqual({
      status: "ok",
      checks: { valkey: "ok", registry: "ok" },
    });

    // Degrading Valkey flips readiness to 503 while still in ready state.
    valkeyHealthy = false;
    const degradedResponse = await runtime.server.inject({ method: "GET", url: "/readyz" });
    expect(degradedResponse.statusCode).toBe(503);
    expect(readinessResponseSchema.parse(degradedResponse.json())).toEqual({
      status: "not_ready",
      checks: { valkey: "unavailable", registry: "ok" },
    });
    valkeyHealthy = true;

    // Create an active room, then trigger graceful shutdown.
    const createRes = await fetch(
      `http://127.0.0.1:${runtime.gameServer.port}/matchmake/create/runtime_drain_room`,
      { method: "POST", headers: { "content-type": "application/json" }, body: "{}" },
    );
    expect(createRes.status).toBe(200);
    const created = (await createRes.json()) as { roomId: string };
    expect(runtime.gameServer.activeRoomCount).toBe(1);

    const closePromise = runtime.close();

    // Readiness flips off immediately while draining.
    expect(runtime.state).toBe("draining");
    const drainingReady = await runtime.server.inject({ method: "GET", url: "/readyz" });
    expect(drainingReady.statusCode).toBe(503);

    await new Promise((resolve) => setTimeout(resolve, 10));

    const drainingEntry = runtimeRegistryEntrySchema.parse(
      JSON.parse(entries.get(key)?.value ?? "{}"),
    );
    expect(drainingEntry.draining).toBe(true);
    expect(drainingEntry.activeRooms).toBe(1);

    // New joins are rejected during drain.
    const rejectedJoin = await fetch(
      `http://127.0.0.1:${runtime.gameServer.port}/matchmake/create/runtime_drain_room`,
      { method: "POST", headers: { "content-type": "application/json" }, body: "{}" },
    );
    expect(rejectedJoin.status).toBe(503);

    // Complete the active match so graceful drain finishes and removes the registry key.
    await matchMaker.getLocalRoomById(created.roomId)?.disconnect();
    await closePromise;

    expect(runtime.state).toBe("stopped");
    expect(entries.has(key)).toBe(false);
  });

  it("loads game plugins from the App Runtime API before registering with Valkey", async () => {
    const { store, entries } = createMemoryRegistryStore();
    const loadAll = vi.fn(async () => ({
      loaded: [
        {
          sourceId: "cat-official",
          gameId: "grid-duel",
          version: "1.2.0",
          sha256: "a".repeat(64),
          roomNames: ["grid-duel"],
          fromCache: false,
        },
      ],
      rejected: [],
    }));
    const pluginLoader = { loadAll, loadedDigests: ["a".repeat(64)] };

    const runtime = await createTestRuntime(
      {
        runtimeApiBaseUrl: "http://opengames.internal",
        runtimeApiToken: "t".repeat(32),
      },
      {
        registryStore: store,
        pluginLoaderFactory: (processId) => {
          expect(typeof processId).toBe("string");
          expect(processId.length).toBeGreaterThan(0);
          return pluginLoader;
        },
      },
    );

    await runtime.start();

    expect(loadAll).toHaveBeenCalledTimes(1);

    const key = runtimeRegistryKey(runtime.processId ?? "");
    const entry = runtimeRegistryEntrySchema.parse(JSON.parse(entries.get(key)?.value ?? "{}"));
    expect(entry.loadedDigests).toEqual(["a".repeat(64)]);

    const readyResponse = await runtime.server.inject({ method: "GET", url: "/readyz" });
    expect(readyResponse.statusCode).toBe(200);
  });

  it("rejects duplicate start() calls without closing the running server", async () => {
    const runtime = await createTestRuntime();

    await runtime.start();
    await expect(runtime.start()).rejects.toThrow('Cannot start runtime from state "ready"');
    expect(runtime.state).toBe("ready");

    const response = await runtime.server.inject({ method: "GET", url: "/readyz" });
    expect(response.statusCode).toBe(200);
  });

  it("marks stopped cleanly if close() is called before start()", async () => {
    const runtime = await createTestRuntime();

    await runtime.close();
    expect(runtime.state).toBe("stopped");
  });

  it("closes the HTTP server even if valkey.close() throws during teardown", async () => {
    const valkey = createFakeValkey();
    const { store } = createMemoryRegistryStore();
    vi.spyOn(valkey, "close").mockRejectedValueOnce(new Error("valkey close failure"));

    const runtime = await createTestRuntime(
      {},
      { valkey: valkey as CreateRuntimeOptions["valkey"], registryStore: store },
    );
    const serverCloseSpy = vi.spyOn(runtime.server, "close");

    await runtime.start();
    await expect(runtime.close()).rejects.toThrow("valkey close failure");

    expect(serverCloseSpy).toHaveBeenCalledTimes(1);
    expect(runtime.state).toBe("stopped");
  });
});
