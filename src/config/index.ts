import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { z } from "zod";

export const nodeEnvSchema = z.enum(["development", "test", "production"]);

export const logLevelSchema = z.enum([
  "fatal",
  "error",
  "warn",
  "info",
  "debug",
  "trace",
  "silent",
]);

export const valkeyUrlSchema = z.url().refine((value) => {
  const url = new URL(value);
  return url.protocol === "redis:" || url.protocol === "rediss:";
}, "Must be a redis:// or rediss:// connection URL");

function httpOriginSchema(message: string) {
  return z
    .url()
    .refine((value) => {
      const url = new URL(value);
      return (
        (url.protocol === "http:" || url.protocol === "https:") &&
        url.pathname === "/" &&
        !url.search &&
        !url.hash &&
        !url.username &&
        !url.password
      );
    }, message)
    .transform((value) => new URL(value).origin);
}

const internalEndpointSchema = httpOriginSchema(
  "Must be an http(s) origin without path, query, hash, or credentials (e.g. http://10.0.0.5:6492)",
);

const runtimeApiBaseUrlSchema = httpOriginSchema(
  "Must be an http(s) origin without path, query, hash, or credentials (e.g. http://opengames.internal)",
);

const envSchema = z
  .object({
    NODE_ENV: nodeEnvSchema.default("development"),
    HOST: z.string().min(1).default("0.0.0.0"),
    PORT: z.coerce.number().int().min(1).max(65535).default(6491),
    GAME_PORT: z.coerce.number().int().min(1).max(65535).default(6492),
    LOG_LEVEL: logLevelSchema.optional(),
    VALKEY_URL: valkeyUrlSchema.optional(),
    INTERNAL_ENDPOINT: internalEndpointSchema.optional(),
    MAX_ROOMS: z.coerce.number().int().min(1).max(10000).default(100),
    PLUGIN_CACHE_DIR: z.string().min(1).optional(),
    RUNTIME_API_BASE_URL: runtimeApiBaseUrlSchema.optional(),
    RUNTIME_API_TOKEN: z.string().min(32, "Must be at least 32 characters").optional(),
    RUNTIME_API_TIMEOUT_MS: z.coerce.number().int().min(1000).max(300000).default(30000),
    DRAIN_TIMEOUT_MS: z.coerce.number().int().min(1000).max(3600000).default(300000),
    FORCE_DRAIN_TIMEOUT_MS: z.coerce.number().int().min(1000).max(3600000).default(60000),
  })
  .superRefine((data, ctx) => {
    if (data.GAME_PORT === data.PORT) {
      ctx.addIssue({
        code: "custom",
        path: ["GAME_PORT"],
        message: "Must differ from PORT",
      });
    }

    if (data.NODE_ENV !== "test" && !data.VALKEY_URL) {
      ctx.addIssue({
        code: "custom",
        path: ["VALKEY_URL"],
        message: "Required",
      });
    }

    if (data.NODE_ENV === "production" && !data.INTERNAL_ENDPOINT) {
      ctx.addIssue({
        code: "custom",
        path: ["INTERNAL_ENDPOINT"],
        message: "Required in production",
      });
    }

    if (Boolean(data.RUNTIME_API_BASE_URL) !== Boolean(data.RUNTIME_API_TOKEN)) {
      const missing = data.RUNTIME_API_BASE_URL ? "RUNTIME_API_TOKEN" : "RUNTIME_API_BASE_URL";
      ctx.addIssue({
        code: "custom",
        path: [missing],
        message: "Required when the other Runtime API credential is set",
      });
    }

    if (data.NODE_ENV === "production") {
      if (!data.RUNTIME_API_BASE_URL) {
        ctx.addIssue({
          code: "custom",
          path: ["RUNTIME_API_BASE_URL"],
          message: "Required in production",
        });
      }

      if (!data.RUNTIME_API_TOKEN) {
        ctx.addIssue({
          code: "custom",
          path: ["RUNTIME_API_TOKEN"],
          message: "Required in production",
        });
      }
    }
  });

export interface ConfigIssue {
  envVar: string;
  message: string;
}

export class ConfigError extends Error {
  readonly issues: readonly ConfigIssue[];

  constructor(issues: readonly ConfigIssue[], options?: ErrorOptions) {
    const summary = issues.map((issue) => `${issue.envVar}: ${issue.message}`).join(", ");
    super(`Invalid environment configuration (${summary})`, options);
    this.name = "ConfigError";
    this.issues = issues;
  }
}

export interface RuntimeConfig {
  nodeEnv: z.infer<typeof nodeEnvSchema>;
  host: string;
  port: number;
  gamePort: number;
  logLevel: z.infer<typeof logLevelSchema>;
  valkeyUrl?: string | undefined;
  /** Internal HTTP/WS origin registered in Valkey for App proxy routing. Defaults to `http://127.0.0.1:<gamePort>` when unset in dev/test. */
  internalEndpoint?: string | undefined;
  maxRooms: number;
  /** Writable mount used for ephemeral plugin bundles in read-only containers. */
  pluginCacheDir: string;
  /** App origin serving the authenticated internal Runtime API. Required in production. */
  runtimeApiBaseUrl?: string | undefined;
  /** Shared bearer token for App's internal Runtime API. Required in production. */
  runtimeApiToken?: string | undefined;
  /** Per-request timeout for Runtime API calls in milliseconds (default: 30000). */
  runtimeApiTimeoutMs: number;
  drainTimeoutMs: number;
  forceDrainTimeoutMs: number;
}

const DEFAULT_PLUGIN_CACHE_DIR = resolve(tmpdir(), "opengames-runtime-cache");

function normalizeEnv(env: NodeJS.ProcessEnv): Record<string, string | undefined> {
  const normalized: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(env)) {
    const trimmed = value?.trim();
    normalized[key] = trimmed ? trimmed : undefined;
  }
  return normalized;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): RuntimeConfig {
  const result = envSchema.safeParse(normalizeEnv(env));

  if (!result.success) {
    const issues: ConfigIssue[] = result.error.issues.map((issue) => ({
      envVar: issue.path.join(".") || "ENV",
      message: issue.message,
    }));
    throw new ConfigError(issues, { cause: result.error });
  }

  const parsed = result.data;
  const defaultLogLevel = parsed.NODE_ENV === "test" ? "silent" : "info";

  return {
    nodeEnv: parsed.NODE_ENV,
    host: parsed.HOST,
    port: parsed.PORT,
    gamePort: parsed.GAME_PORT,
    logLevel: parsed.LOG_LEVEL ?? defaultLogLevel,
    valkeyUrl: parsed.VALKEY_URL,
    internalEndpoint: parsed.INTERNAL_ENDPOINT,
    maxRooms: parsed.MAX_ROOMS,
    pluginCacheDir: parsed.PLUGIN_CACHE_DIR
      ? resolve(parsed.PLUGIN_CACHE_DIR)
      : DEFAULT_PLUGIN_CACHE_DIR,
    runtimeApiBaseUrl: parsed.RUNTIME_API_BASE_URL,
    runtimeApiToken: parsed.RUNTIME_API_TOKEN,
    runtimeApiTimeoutMs: parsed.RUNTIME_API_TIMEOUT_MS,
    drainTimeoutMs: parsed.DRAIN_TIMEOUT_MS,
    forceDrainTimeoutMs: parsed.FORCE_DRAIN_TIMEOUT_MS,
  };
}
