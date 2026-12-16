import type { Logger } from "pino";
import { ConfigError, loadConfig, nodeEnvSchema } from "./config/index.ts";
import { createRuntime } from "./runtime/create-runtime.ts";
import { createLogger } from "./runtime/logger.ts";

const SHUTDOWN_SIGNALS: readonly NodeJS.Signals[] = ["SIGINT", "SIGTERM"];

function flushAndExit(logger: Logger, exitCode: number): void {
  logger.flush(() => {
    process.exit(exitCode);
  });
}

async function main(): Promise<void> {
  const config = loadConfig();
  const runtime = await createRuntime({ config });

  let isShuttingDown = false;
  const onSignal = (signal: NodeJS.Signals): void => {
    // Keep listening via process.on so duplicate signals do not trigger default termination mid-drain.
    if (isShuttingDown) {
      return;
    }
    isShuttingDown = true;
    runtime.logger.info({ signal }, "Received shutdown signal, draining OpenGames Runtime");

    void runtime
      .close()
      .then(() => {
        flushAndExit(runtime.logger, 0);
      })
      .catch((error: unknown) => {
        runtime.logger.error({ err: error }, "Error during graceful shutdown");
        flushAndExit(runtime.logger, 1);
      });
  };

  for (const signal of SHUTDOWN_SIGNALS) {
    process.on(signal, onSignal);
  }

  try {
    await runtime.start();
  } catch (error) {
    // Let onSignal own cleanup and exit code if shutdown interrupted startup.
    if (isShuttingDown) {
      return;
    }
    throw error;
  }
}

main().catch((error: unknown) => {
  const nodeEnv = nodeEnvSchema.catch("production").parse(process.env.NODE_ENV);
  const logger = createLogger({ nodeEnv, logLevel: "fatal" });

  if (error instanceof ConfigError) {
    logger.fatal({ issues: error.issues }, error.message);
  } else {
    logger.fatal({ err: error }, "Failed to start OpenGames Runtime");
  }

  flushAndExit(logger, 1);
});
