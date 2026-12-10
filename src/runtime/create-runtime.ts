import { randomUUID } from "node:crypto";
import Fastify, { type FastifyBaseLogger, type FastifyInstance } from "fastify";
import { serializerCompiler, validatorCompiler } from "fastify-type-provider-zod";
import type { Logger } from "pino";
import { loadConfig, type RuntimeConfig } from "../config/index.ts";
import { healthFeature } from "../features/health/index.ts";
import { registerErrorHandlers } from "./error-handler.ts";
import { RuntimeLifecycle, type RuntimeState } from "./lifecycle.ts";
import { createLogger } from "./logger.ts";

export interface CreateRuntimeOptions {
  config?: Partial<RuntimeConfig>;
}

export interface RuntimeServer {
  readonly config: RuntimeConfig;
  readonly logger: Logger;
  readonly server: FastifyInstance;
  readonly state: RuntimeState;
  start(): Promise<void>;
  close(): Promise<void>;
}

export async function createRuntime(options: CreateRuntimeOptions = {}): Promise<RuntimeServer> {
  const config: RuntimeConfig = {
    ...loadConfig(),
    ...options.config,
  };

  const logger = createLogger(config);
  const fastifyLogger: FastifyBaseLogger = logger;

  const server = Fastify({
    loggerInstance: fastifyLogger,
    genReqId: () => `req_${randomUUID()}`,
  });

  server.setValidatorCompiler(validatorCompiler);
  server.setSerializerCompiler(serializerCompiler);

  registerErrorHandlers(server);

  const lifecycle = new RuntimeLifecycle({
    drainTimeoutMs: config.drainTimeoutMs,
    forceDrainTimeoutMs: config.forceDrainTimeoutMs,
    logger,
    teardown: () => server.close(),
  });

  await server.register(healthFeature, {
    checkReadiness: () => lifecycle.checkReadiness(),
  });

  return {
    config,
    logger,
    server,
    get state() {
      return lifecycle.state;
    },
    start: () =>
      lifecycle.start(async () => {
        await server.listen({ host: config.host, port: config.port });
      }),
    close: () => lifecycle.shutdown(),
  };
}
