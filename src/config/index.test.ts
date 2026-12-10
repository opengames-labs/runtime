import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "./index.ts";

describe("loadConfig", () => {
  it("applies sensible defaults when env is empty", () => {
    const config = loadConfig({});

    expect(config.nodeEnv).toBe("development");
    expect(config.host).toBe("0.0.0.0");
    expect(config.port).toBe(6491);
    expect(config.gamePort).toBe(6492);
    expect(config.logLevel).toBe("info");
    expect(config.pluginCacheDir).toBe(resolve(tmpdir(), "opengames-runtime-cache"));
    expect(config.drainTimeoutMs).toBe(300000);
    expect(config.forceDrainTimeoutMs).toBe(60000);
  });

  it("treats empty and whitespace-only env vars as unset and trims surrounding spaces", () => {
    const config = loadConfig({
      NODE_ENV: "  ",
      HOST: "   ",
      PORT: "",
      GAME_PORT: " 6495 ",
      LOG_LEVEL: "",
      PLUGIN_CACHE_DIR: "  ",
      DRAIN_TIMEOUT_MS: "",
      FORCE_DRAIN_TIMEOUT_MS: "",
    });

    expect(config.nodeEnv).toBe("development");
    expect(config.host).toBe("0.0.0.0");
    expect(config.port).toBe(6491);
    expect(config.gamePort).toBe(6495);
    expect(config.logLevel).toBe("info");
    expect(config.drainTimeoutMs).toBe(300000);
    expect(config.forceDrainTimeoutMs).toBe(60000);
  });

  it("defaults LOG_LEVEL to silent in test environment unless explicitly overridden", () => {
    expect(loadConfig({ NODE_ENV: "test" }).logLevel).toBe("silent");
    expect(loadConfig({ NODE_ENV: "test", LOG_LEVEL: "debug" }).logLevel).toBe("debug");
  });

  it("resolves explicit PLUGIN_CACHE_DIR paths", () => {
    const config = loadConfig({ PLUGIN_CACHE_DIR: "/var/cache/opengames-runtime" });
    expect(config.pluginCacheDir).toBe(resolve("/var/cache/opengames-runtime"));
  });

  it("throws ConfigError naming PORT when PORT is not a valid port number", () => {
    let caught: unknown;
    try {
      loadConfig({ PORT: "abc" });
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
      loadConfig({ PORT: "6491", GAME_PORT: "6491" });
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
        PORT: "99999",
        LOG_LEVEL: "verbose",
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
      "DRAIN_TIMEOUT_MS",
      "FORCE_DRAIN_TIMEOUT_MS",
    ]);
  });
});
