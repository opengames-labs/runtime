import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "./index.ts";

const VALID_DEV_ENV: NodeJS.ProcessEnv = {
  VALKEY_URL: "redis://localhost:6379",
};

describe("loadConfig", () => {
  it("applies sensible defaults in development when required backing vars are provided", () => {
    const config = loadConfig(VALID_DEV_ENV);

    expect(config.nodeEnv).toBe("development");
    expect(config.host).toBe("0.0.0.0");
    expect(config.port).toBe(6491);
    expect(config.gamePort).toBe(6492);
    expect(config.logLevel).toBe("info");
    expect(config.valkeyUrl).toBe("redis://localhost:6379");
    expect(config.internalEndpoint).toBeUndefined();
    expect(config.maxRooms).toBe(100);
    expect(config.pluginCacheDir).toBe(resolve(tmpdir(), "opengames-runtime-cache"));
    expect(config.runtimeApiBaseUrl).toBeUndefined();
    expect(config.runtimeApiToken).toBeUndefined();
    expect(config.runtimeApiTimeoutMs).toBe(30000);
    expect(config.drainTimeoutMs).toBe(300000);
    expect(config.forceDrainTimeoutMs).toBe(60000);
  });

  it("allows omitting VALKEY_URL and INTERNAL_ENDPOINT in test environment", () => {
    const config = loadConfig({ NODE_ENV: "test" });

    expect(config.nodeEnv).toBe("test");
    expect(config.logLevel).toBe("silent");
    expect(config.valkeyUrl).toBeUndefined();
    expect(config.internalEndpoint).toBeUndefined();
    expect(config.maxRooms).toBe(100);
  });

  it("treats empty and whitespace-only env vars as unset and trims surrounding spaces", () => {
    const config = loadConfig({
      NODE_ENV: "  ",
      HOST: "   ",
      PORT: "",
      GAME_PORT: " 6495 ",
      LOG_LEVEL: "",
      VALKEY_URL: " rediss://valkey.internal:6380 ",
      INTERNAL_ENDPOINT: " http://10.0.0.5:6495/ ",
      MAX_ROOMS: " 250 ",
      PLUGIN_CACHE_DIR: "  ",
      DRAIN_TIMEOUT_MS: "",
      FORCE_DRAIN_TIMEOUT_MS: "",
    });

    expect(config.nodeEnv).toBe("development");
    expect(config.host).toBe("0.0.0.0");
    expect(config.port).toBe(6491);
    expect(config.gamePort).toBe(6495);
    expect(config.logLevel).toBe("info");
    expect(config.valkeyUrl).toBe("rediss://valkey.internal:6380");
    expect(config.internalEndpoint).toBe("http://10.0.0.5:6495");
    expect(config.maxRooms).toBe(250);
    expect(config.drainTimeoutMs).toBe(300000);
    expect(config.forceDrainTimeoutMs).toBe(60000);
  });

  it("defaults LOG_LEVEL to silent in test environment unless explicitly overridden", () => {
    expect(loadConfig({ NODE_ENV: "test" }).logLevel).toBe("silent");
    expect(loadConfig({ NODE_ENV: "test", LOG_LEVEL: "debug" }).logLevel).toBe("debug");
  });

  it("resolves explicit PLUGIN_CACHE_DIR paths", () => {
    const config = loadConfig({
      ...VALID_DEV_ENV,
      PLUGIN_CACHE_DIR: "/var/cache/opengames-runtime",
    });
    expect(config.pluginCacheDir).toBe(resolve("/var/cache/opengames-runtime"));
  });

  it("requires VALKEY_URL in development and both VALKEY_URL and INTERNAL_ENDPOINT in production", () => {
    let devError: unknown;
    try {
      loadConfig({});
    } catch (error) {
      devError = error;
    }

    expect(devError).toBeInstanceOf(ConfigError);
    expect((devError as ConfigError).issues).toEqual([
      { envVar: "VALKEY_URL", message: "Required" },
    ]);

    let prodError: unknown;
    try {
      loadConfig({ NODE_ENV: "production" });
    } catch (error) {
      prodError = error;
    }

    expect(prodError).toBeInstanceOf(ConfigError);
    expect((prodError as ConfigError).issues).toEqual([
      { envVar: "VALKEY_URL", message: "Required" },
      { envVar: "INTERNAL_ENDPOINT", message: "Required in production" },
      { envVar: "RUNTIME_API_BASE_URL", message: "Required in production" },
      { envVar: "RUNTIME_API_TOKEN", message: "Required in production" },
    ]);
  });

  it("accepts paired Runtime API credentials in production", () => {
    const config = loadConfig({
      NODE_ENV: "production",
      VALKEY_URL: "redis://localhost:6379",
      INTERNAL_ENDPOINT: "http://10.0.0.5:6492",
      RUNTIME_API_BASE_URL: "http://opengames.internal:8080/",
      RUNTIME_API_TOKEN: "t".repeat(32),
    });

    expect(config.runtimeApiBaseUrl).toBe("http://opengames.internal:8080");
    expect(config.runtimeApiToken).toBe("t".repeat(32));
    expect(config.runtimeApiTimeoutMs).toBe(30000);
  });

  it("requires both Runtime API credentials to be set together", () => {
    let caught: unknown;
    try {
      loadConfig({ NODE_ENV: "test", RUNTIME_API_BASE_URL: "http://opengames.internal" });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ConfigError);
    expect((caught as ConfigError).issues).toEqual([
      {
        envVar: "RUNTIME_API_TOKEN",
        message: "Required when the other Runtime API credential is set",
      },
    ]);

    expect(() => loadConfig({ NODE_ENV: "test", RUNTIME_API_TOKEN: "t".repeat(32) })).toThrow(
      ConfigError,
    );
  });

  it("rejects malformed Runtime API credentials and timeouts", () => {
    let caught: unknown;
    try {
      loadConfig({
        NODE_ENV: "test",
        RUNTIME_API_BASE_URL: "http://opengames.internal/matchmake",
        RUNTIME_API_TOKEN: "t".repeat(32),
        RUNTIME_API_TIMEOUT_MS: "50",
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ConfigError);
    expect((caught as ConfigError).issues.map((issue) => issue.envVar)).toEqual([
      "RUNTIME_API_BASE_URL",
      "RUNTIME_API_TIMEOUT_MS",
    ]);

    expect(() => loadConfig({ NODE_ENV: "test", RUNTIME_API_TOKEN: "short" })).toThrow(ConfigError);
  });

  it("accepts default-port and uppercase INTERNAL_ENDPOINT origins and normalizes them", () => {
    expect(
      loadConfig({ NODE_ENV: "test", INTERNAL_ENDPOINT: "http://10.0.0.5:80" }).internalEndpoint,
    ).toBe("http://10.0.0.5");
    expect(
      loadConfig({ NODE_ENV: "test", INTERNAL_ENDPOINT: "https://RUNTIME.INTERNAL:443/" })
        .internalEndpoint,
    ).toBe("https://runtime.internal");
  });

  it("rejects non-redis VALKEY_URL and non-origin or credentialed INTERNAL_ENDPOINT values", () => {
    let caught: unknown;
    try {
      loadConfig({
        NODE_ENV: "test",
        VALKEY_URL: "http://localhost:6379",
        INTERNAL_ENDPOINT: "http://10.0.0.5:6492/matchmake",
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ConfigError);
    expect((caught as ConfigError).issues.map((issue) => issue.envVar)).toEqual([
      "VALKEY_URL",
      "INTERNAL_ENDPOINT",
    ]);

    expect(() =>
      loadConfig({ NODE_ENV: "test", INTERNAL_ENDPOINT: "http://user:pass@10.0.0.5:6492" }),
    ).toThrow(ConfigError);
  });

  it("throws ConfigError naming PORT when PORT is not a valid port number", () => {
    let caught: unknown;
    try {
      loadConfig({ ...VALID_DEV_ENV, PORT: "abc" });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ConfigError);
    const configError = caught as ConfigError;
    expect(configError.issues).toHaveLength(1);
    expect(configError.issues[0]?.envVar).toBe("PORT");
    expect(configError.message).toContain("PORT:");
    expect(configError.message).not.toContain("port:");
  });

  it("throws ConfigError when GAME_PORT collides with PORT", () => {
    let caught: unknown;
    try {
      loadConfig({ ...VALID_DEV_ENV, PORT: "6491", GAME_PORT: "6491" });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ConfigError);
    const configError = caught as ConfigError;
    expect(configError.issues).toEqual([{ envVar: "GAME_PORT", message: "Must differ from PORT" }]);
  });

  it("collects all invalid environment variables in a single ConfigError", () => {
    let caught: unknown;
    try {
      loadConfig({
        ...VALID_DEV_ENV,
        PORT: "99999",
        LOG_LEVEL: "verbose",
        MAX_ROOMS: "0",
        DRAIN_TIMEOUT_MS: "50",
        FORCE_DRAIN_TIMEOUT_MS: "50",
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ConfigError);
    const configError = caught as ConfigError;
    expect(configError.issues.map((issue) => issue.envVar)).toEqual([
      "PORT",
      "LOG_LEVEL",
      "MAX_ROOMS",
      "DRAIN_TIMEOUT_MS",
      "FORCE_DRAIN_TIMEOUT_MS",
    ]);
  });
});
