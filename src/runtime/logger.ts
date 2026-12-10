import { type Logger, type LoggerOptions, pino } from "pino";
import type { RuntimeConfig } from "../config/index.ts";

const REDACTED_LOG_PATHS = [
  "req.headers.authorization",
  "req.headers.cookie",
  'res.headers["set-cookie"]',
];

export function createLogger(config: Pick<RuntimeConfig, "nodeEnv" | "logLevel">): Logger {
  const baseOptions: LoggerOptions = {
    level: config.logLevel,
    redact: {
      paths: REDACTED_LOG_PATHS,
      censor: "[REDACTED]",
    },
  };

  if (config.nodeEnv === "development") {
    return pino({
      ...baseOptions,
      transport: {
        target: "pino-pretty",
        options: {
          colorize: true,
          translateTime: "SYS:standard",
          ignore: "pid,hostname",
        },
      },
    });
  }

  return pino(baseOptions);
}
