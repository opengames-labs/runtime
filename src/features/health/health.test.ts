import { healthResponseSchema, readinessResponseSchema } from "@opengames-labs/protocol";
import Fastify, { type FastifyInstance } from "fastify";
import { serializerCompiler, validatorCompiler } from "fastify-type-provider-zod";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../../config/index.ts";
import { createRuntime, type RuntimeServer } from "../../runtime/create-runtime.ts";
import { healthFeature } from "./index.ts";

describe("health feature", () => {
  const runtimes: RuntimeServer[] = [];
  const servers: FastifyInstance[] = [];

  afterEach(async () => {
    while (runtimes.length > 0) {
      const instance = runtimes.pop();
      if (instance) {
        await instance.close().catch(() => {});
      }
    }
    while (servers.length > 0) {
      const server = servers.pop();
      if (server) {
        await server.close().catch(() => {});
      }
    }
  });

  it("serves GET /healthz as 200 and flips GET /readyz from 503 to 200 on start()", async () => {
    const runtime = await createRuntime({
      config: {
        ...loadConfig({ NODE_ENV: "test" }),
        host: "127.0.0.1",
        port: 0,
        gamePort: 0,
      },
    });
    runtimes.push(runtime);

    const startingHealth = await runtime.server.inject({ method: "GET", url: "/healthz" });
    expect(startingHealth.statusCode).toBe(200);
    expect(healthResponseSchema.parse(startingHealth.json())).toEqual({ status: "ok" });

    const startingReady = await runtime.server.inject({ method: "GET", url: "/readyz" });
    expect(startingReady.statusCode).toBe(503);
    expect(readinessResponseSchema.parse(startingReady.json())).toEqual({
      status: "not_ready",
    });

    await runtime.start();
    const readyResponse = await runtime.server.inject({ method: "GET", url: "/readyz" });
    expect(readyResponse.statusCode).toBe(200);
    expect(readinessResponseSchema.parse(readyResponse.json())).toEqual({ status: "ok" });
  });

  it("serves GET /readyz with 200 when ready and 503 when a dependency is unavailable", async () => {
    let pluginsLoaded = false;
    const app = Fastify({ logger: false });
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    await app.register(healthFeature, {
      checkReadiness: async () => ({
        ready: pluginsLoaded,
        checks: { plugins: pluginsLoaded ? "ok" : "unavailable" },
      }),
    });
    servers.push(app);

    const degraded = await app.inject({ method: "GET", url: "/readyz" });
    expect(degraded.statusCode).toBe(503);
    expect(readinessResponseSchema.parse(degraded.json())).toEqual({
      status: "not_ready",
      checks: { plugins: "unavailable" },
    });

    pluginsLoaded = true;
    const healthy = await app.inject({ method: "GET", url: "/readyz" });
    expect(healthy.statusCode).toBe(200);
    expect(readinessResponseSchema.parse(healthy.json())).toEqual({
      status: "ok",
      checks: { plugins: "ok" },
    });
  });
});
