import {
  healthResponseSchema,
  type ReadinessCheckStatus,
  readinessResponseSchema,
} from "@opengames-labs/protocol";
import type { FastifyPluginAsync } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";

export interface HealthFeatureOptions {
  checkReadiness?: () => Promise<{
    ready: boolean;
    checks?: Record<string, ReadinessCheckStatus>;
  }>;
}

export const healthFeature: FastifyPluginAsync<HealthFeatureOptions> = async (app, options) => {
  const typedApp = app.withTypeProvider<ZodTypeProvider>();

  typedApp.get(
    "/healthz",
    {
      logLevel: "warn",
      schema: {
        response: {
          200: healthResponseSchema,
        },
      },
    },
    async () => {
      return { status: "ok" as const };
    },
  );

  typedApp.get(
    "/readyz",
    {
      logLevel: "warn",
      schema: {
        response: {
          200: readinessResponseSchema,
          503: readinessResponseSchema,
        },
      },
    },
    async (_request, reply) => {
      if (!options.checkReadiness) {
        return { status: "ok" as const };
      }

      const result = await options.checkReadiness();
      const body = result.checks
        ? {
            status: result.ready ? ("ok" as const) : ("not_ready" as const),
            checks: result.checks,
          }
        : {
            status: result.ready ? ("ok" as const) : ("not_ready" as const),
          };

      return reply.status(result.ready ? 200 : 503).send(body);
    },
  );
};
