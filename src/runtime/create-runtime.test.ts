import { apiErrorEnvelopeSchema, OpenGamesError } from "@opengames-labs/protocol";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { createRuntime, type RuntimeServer } from "./create-runtime.ts";

describe("createRuntime", () => {
  const runtimes: RuntimeServer[] = [];

  afterEach(async () => {
    while (runtimes.length > 0) {
      const instance = runtimes.pop();
      if (instance) {
        await instance.close().catch(() => {});
      }
    }
  });

  async function createTestRuntime(overrides: Parameters<typeof createRuntime>[0] = {}) {
    const runtime = await createRuntime(overrides);
    runtimes.push(runtime);
    return runtime;
  }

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
    const runtime = await createTestRuntime({
      config: { host: "127.0.0.1", port: 0 },
    });

    expect(runtime.state).toBe("starting");
    await runtime.start();
    expect(runtime.state).toBe("ready");

    await Promise.all([runtime.close(), runtime.close()]);
    expect(runtime.state).toBe("stopped");
  });

  it("rejects duplicate start() calls without closing the running server", async () => {
    const runtime = await createTestRuntime({
      config: { host: "127.0.0.1", port: 0 },
    });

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
});
