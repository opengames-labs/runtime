import { randomUUID } from "node:crypto";
import type { ReadinessCheckStatus } from "@opengames-labs/protocol";
import Fastify, { type FastifyBaseLogger, type FastifyInstance } from "fastify";
import { serializerCompiler, validatorCompiler } from "fastify-type-provider-zod";
import type { Logger } from "pino";
import { loadConfig, type RuntimeConfig } from "../config/index.ts";
import { type GameServerBackends, GameServerHost } from "../features/game-server/index.ts";
import { healthFeature } from "../features/health/index.ts";
import {
  createValkeyRegistryStore,
  type RegistryStore,
  RuntimeRegistry,
} from "../features/registry/index.ts";
import { createValkeyClient, type ValkeyConnection } from "../shared/valkey/index.ts";
import { registerErrorHandlers } from "./error-handler.ts";
import { RuntimeLifecycle, type RuntimeState } from "./lifecycle.ts";
import { createLogger } from "./logger.ts";

export interface CreateRuntimeOptions {
  config?: RuntimeConfig | undefined;
  valkey?: ValkeyConnection | undefined;
  registryStore?: RegistryStore | undefined;
  gameServerBackends?: GameServerBackends | undefined;
}

export interface RuntimeServer {
  readonly config: RuntimeConfig;
  readonly logger: Logger;
  readonly server: FastifyInstance;
  readonly gameServer: GameServerHost;
  readonly state: RuntimeState;
  readonly processId: string | undefined;
  readonly endpoint: string | undefined;
  start(): Promise<void>;
  close(): Promise<void>;
}

export async function createRuntime(options: CreateRuntimeOptions = {}): Promise<RuntimeServer> {
  const config = options.config ?? loadConfig();

  const logger = createLogger(config);
  const fastifyLogger: FastifyBaseLogger = logger;

  const valkey =
    options.valkey ??
    (config.valkeyUrl
      ? createValkeyClient(config.valkeyUrl, {
          onError: (error) => {
            logger.error({ err: error }, "Unexpected Valkey client error");
          },
        })
      : undefined);

  const gameServer = new GameServerHost({
    host: config.host,
    port: config.gamePort,
    maxRooms: config.maxRooms,
    logger,
    valkeyUrl: options.gameServerBackends ? undefined : config.valkeyUrl,
    backends: options.gameServerBackends,
  });

  const registryStore =
    options.registryStore ?? (valkey ? createValkeyRegistryStore(valkey.client) : undefined);

  const registry = registryStore
    ? new RuntimeRegistry({
        store: registryStore,
        logger,
        getActiveRooms: () => gameServer.activeRoomCount,
      })
    : undefined;

  const server = Fastify({
    loggerInstance: fastifyLogger,
    genReqId: () => `req_${randomUUID()}`,
  });

  const teardown = async (): Promise<void> => {
    const errors: unknown[] = [];

    if (registry) {
      try {
        await registry.unregister();
      } catch (err) {
        errors.push(err);
      }
    }

    try {
      await gameServer.close();
    } catch (err) {
      errors.push(err);
    }

    if (valkey) {
      try {
        await valkey.close();
      } catch (err) {
        errors.push(err);
      }
    }

    try {
      await server.close();
    } catch (err) {
      errors.push(err);
    }

    if (errors.length > 0) {
      throw errors[0];
    }
  };

  try {
    server.setValidatorCompiler(validatorCompiler);
    server.setSerializerCompiler(serializerCompiler);

    registerErrorHandlers(server);

    const hasReadinessChecks = Boolean(valkey || registry);
    const checkReadiness = hasReadinessChecks
      ? async () => {
          const checks: Record<string, ReadinessCheckStatus> = {};
          if (valkey) {
            checks.valkey = (await valkey.checkHealth()) ? "ok" : "unavailable";
          }
          if (registry) {
            checks.registry = registry.isHealthy ? "ok" : "unavailable";
          }
          const ready = Object.values(checks).every((status) => status === "ok");
          return { ready, checks };
        }
      : undefined;

    const lifecycle = new RuntimeLifecycle({
      drainTimeoutMs: config.drainTimeoutMs,
      forceDrainTimeoutMs: config.forceDrainTimeoutMs,
      logger,
      checkReadiness,
      drainHooks: {
        gracefulDrain: async (signal) => {
          await registry?.markDraining();
          await gameServer.beginGracefulDrain(signal);
        },
        forceDrain: async (signal) => {
          await gameServer.forceDrain(signal);
        },
      },
      teardown,
    });

    await server.register(healthFeature, {
      checkReadiness: () => lifecycle.checkReadiness(),
    });

    let resolvedEndpoint: string | undefined;

    return {
      config,
      logger,
      server,
      gameServer,
      get state() {
        return lifecycle.state;
      },
      get processId() {
        return gameServer.processId;
      },
      get endpoint() {
        return resolvedEndpoint;
      },
      start: () =>
        lifecycle.start(async (signal) => {
          await server.listen({ host: config.host, port: config.port });
          if (signal.aborted) {
            throw signal.reason ?? new Error("Runtime start aborted");
          }

          if (valkey) {
            await valkey.connect();
            if (signal.aborted) {
              throw signal.reason ?? new Error("Runtime start aborted");
            }
          }

          const { processId, port } = await gameServer.start(signal);
          resolvedEndpoint = config.internalEndpoint ?? `http://127.0.0.1:${port}`;

          if (signal.aborted) {
            throw signal.reason ?? new Error("Runtime start aborted");
          }

          if (registry) {
            await registry.register(processId, resolvedEndpoint);
          }
        }),
      close: () => lifecycle.shutdown(),
    };
  } catch (error) {
    await teardown().catch(() => {});
    throw error;
  }
}
