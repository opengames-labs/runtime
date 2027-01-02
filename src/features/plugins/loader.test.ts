import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RuntimeGameEntry } from "@opengames-labs/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLogger } from "../../runtime/logger.ts";
import type { RoomRegistrar } from "./loader.ts";
import { PluginLoader } from "./loader.ts";

const silentLogger = createLogger({ nodeEnv: "test", logLevel: "silent" });

const cacheDirs: string[] = [];

afterEach(() => {
  while (cacheDirs.length > 0) {
    rmSync(cacheDirs.pop() as string, { recursive: true, force: true });
  }
});

function sha256(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function streamOf(content: string): ReadableStream<Uint8Array> {
  return new Blob([content]).stream();
}

function makeEntry(content: string, overrides: Partial<RuntimeGameEntry> = {}): RuntimeGameEntry {
  return {
    sourceId: "cat-official",
    gameId: "grid-duel",
    version: "1.2.0",
    sha256: sha256(content),
    sdkApiMajor: 1,
    bundlePath: `/internal/runtime/v1/bundles/${sha256(content)}`,
    ...overrides,
  };
}

const VALID_PLUGIN = `
export default {
  sdkApiMajor: 1,
  registerRooms(context) {
    return {
      rooms: {
        "grid-duel": {
          roomClass: class GridDuelRoom { constructor() { this.gameId = context.game.gameId; } },
          defaultOptions: { mode: "duel" },
        },
      },
    };
  },
};
`;

interface RegistrarCall {
  name: string;
  roomClass: unknown;
  defaultOptions: Record<string, unknown> | undefined;
}

function createRegistrar() {
  const calls: RegistrarCall[] = [];
  const registrar: RoomRegistrar = {
    defineRoom: vi.fn((name, roomClass, defaultOptions) => {
      calls.push({ name, roomClass, defaultOptions });
      return {};
    }),
  };
  return { registrar, calls };
}

function createClient(
  entries: RuntimeGameEntry[],
  bundleFor: (entry: RuntimeGameEntry) => ReadableStream<Uint8Array> | Error,
) {
  const downloads = vi.fn(async (entry: RuntimeGameEntry) => {
    const bundle = bundleFor(entry);
    if (bundle instanceof Error) {
      throw bundle;
    }
    return bundle;
  });
  return {
    listActiveGames: vi.fn(async () => entries),
    downloadServerBundle: downloads,
  };
}

function createLoader(
  entries: RuntimeGameEntry[],
  bundleFor: (entry: RuntimeGameEntry) => ReadableStream<Uint8Array> | Error,
) {
  const cacheDir = join(tmpdir(), `opengames-plugin-loader-test-${crypto.randomUUID()}`);
  mkdirSync(cacheDir, { recursive: true });
  cacheDirs.push(cacheDir);

  const client = createClient(entries, bundleFor);
  const { registrar, calls } = createRegistrar();

  const loader = new PluginLoader({
    client,
    registrar,
    cacheDir,
    runtimeApi: { baseUrl: "http://app.internal", token: "t".repeat(32), processId: "proc_1" },
    logger: silentLogger,
  });

  return { loader, cacheDir, client, calls };
}

describe("PluginLoader", () => {
  it("downloads, verifies, imports, and registers a valid plugin", async () => {
    const entry = makeEntry(VALID_PLUGIN);
    const { loader, cacheDir, client, calls } = createLoader([entry], () => streamOf(VALID_PLUGIN));

    const summary = await loader.loadAll();

    expect(summary.loaded).toHaveLength(1);
    expect(summary.loaded[0]).toMatchObject({
      sourceId: "cat-official",
      gameId: "grid-duel",
      version: "1.2.0",
      sha256: entry.sha256,
      roomNames: ["grid-duel"],
      fromCache: false,
    });
    expect(summary.rejected).toHaveLength(0);

    expect(loader.loadedDigests).toEqual([entry.sha256]);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.name).toBe("grid-duel");
    expect(typeof calls[0]?.roomClass).toBe("function");
    expect(calls[0]?.defaultOptions).toEqual({ mode: "duel" });

    // The verified bundle is cached in the ephemeral directory.
    expect(readdirSync(cacheDir)).toEqual([`${entry.sha256}.mjs`]);
    expect(client.downloadServerBundle).toHaveBeenCalledTimes(1);
  });

  it("passes the game and Runtime API context into registerRooms", async () => {
    const content = `
export default {
  sdkApiMajor: 1,
  registerRooms(context) {
    globalThis.__opengamesPluginContext = context;
    return { rooms: { probe: { roomClass: class ProbeRoom {} } } };
  },
};
`;
    const entry = makeEntry(content);
    const { loader } = createLoader([entry], () => streamOf(content));

    await loader.loadAll();

    const context = (globalThis as Record<string, unknown>).__opengamesPluginContext as {
      game: Record<string, unknown>;
      runtimeApi: Record<string, unknown>;
    };
    expect(context.game).toEqual({
      sourceId: "cat-official",
      gameId: "grid-duel",
      version: "1.2.0",
      sha256: entry.sha256,
      sdkApiMajor: 1,
    });
    expect(context.runtimeApi).toEqual({
      baseUrl: "http://app.internal",
      token: "t".repeat(32),
      processId: "proc_1",
    });
    delete (globalThis as Record<string, unknown>).__opengamesPluginContext;
  });

  it("uses cached bundles after re-verification and stays idempotent per digest", async () => {
    const entry = makeEntry(VALID_PLUGIN);
    const { loader, client, calls } = createLoader([entry], () => streamOf(VALID_PLUGIN));

    await loader.loadAll();
    await loader.loadAll();

    // Only the first pass downloads and registers; the digest is already loaded.
    expect(client.downloadServerBundle).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(1);
    expect(loader.loadedDigests).toEqual([entry.sha256]);
  });

  it("re-downloads cached bundles whose digest no longer matches", async () => {
    const entry = makeEntry(VALID_PLUGIN);
    const { loader, cacheDir, client, calls } = createLoader([entry], () => streamOf(VALID_PLUGIN));

    // Corrupt the cache so the re-verification fails.
    writeFileSync(join(cacheDir, `${entry.sha256}.mjs`), "export default { tampered: true };");

    const summary = await loader.loadAll();

    expect(summary.loaded).toHaveLength(1);
    expect(summary.loaded[0]?.fromCache).toBe(false);
    expect(client.downloadServerBundle).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(1);
  });

  it("rejects digest-mismatched bundles without importing or caching them", async () => {
    const entry = makeEntry(VALID_PLUGIN);
    const tampered = VALID_PLUGIN.replace("grid-duel", "evil-room");
    const { loader, cacheDir, client, calls } = createLoader([entry], () => streamOf(tampered));

    const summary = await loader.loadAll();

    expect(summary.loaded).toHaveLength(0);
    expect(summary.rejected).toHaveLength(1);
    expect(summary.rejected[0]).toMatchObject({
      sha256: entry.sha256,
      reason: "DIGEST_MISMATCH",
    });

    // Never imported, never registered, and no leftover temp files in the cache.
    expect(calls).toHaveLength(0);
    expect(readdirSync(cacheDir)).toEqual([]);
    expect(loader.loadedDigests).toEqual([]);
    expect(client.downloadServerBundle).toHaveBeenCalledTimes(1);
  });

  it("rejects entries declaring an unsupported SDK API major before downloading", async () => {
    const entry = makeEntry(VALID_PLUGIN, { sdkApiMajor: 2 });
    const { loader, client, calls } = createLoader([entry], () => streamOf(VALID_PLUGIN));

    const summary = await loader.loadAll();

    expect(summary.rejected[0]).toMatchObject({ reason: "UNSUPPORTED_SDK_MAJOR" });
    expect(client.downloadServerBundle).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);
  });

  it("rejects bundle exports declaring an unsupported SDK API major", async () => {
    const content = VALID_PLUGIN.replace("sdkApiMajor: 1", "sdkApiMajor: 3");
    const entry = makeEntry(content);
    const { loader, calls } = createLoader([entry], () => streamOf(content));

    const summary = await loader.loadAll();

    expect(summary.rejected[0]).toMatchObject({ reason: "UNSUPPORTED_SDK_MAJOR" });
    expect(calls).toHaveLength(0);
  });

  it("rejects bundles without a valid plugin default export", async () => {
    const content = "export const notAPlugin = true;";
    const entry = makeEntry(content);
    const { loader, calls } = createLoader([entry], () => streamOf(content));

    const summary = await loader.loadAll();

    expect(summary.rejected[0]).toMatchObject({ reason: "INVALID_PLUGIN" });
    expect(calls).toHaveLength(0);
  });

  it("rejects syntactically broken bundles as IMPORT_FAILED", async () => {
    const content = "export default { sdkApiMajor: 1,, }";
    const entry = makeEntry(content);
    const { loader, calls } = createLoader([entry], () => streamOf(content));

    const summary = await loader.loadAll();

    expect(summary.rejected[0]).toMatchObject({ reason: "IMPORT_FAILED" });
    expect(calls).toHaveLength(0);
  });

  it("rejects plugins whose registerRooms throws", async () => {
    const content = `
export default {
  sdkApiMajor: 1,
  registerRooms() {
    throw new Error("boom");
  },
};
`;
    const entry = makeEntry(content);
    const { loader, calls } = createLoader([entry], () => streamOf(content));

    const summary = await loader.loadAll();

    expect(summary.rejected[0]).toMatchObject({ reason: "REGISTER_FAILED" });
    expect(calls).toHaveLength(0);
  });

  it("rejects plugins returning an invalid rooms map", async () => {
    for (const rooms of ["{}", "{ rooms: { 'bad name!': { roomClass: class R {} } } }"]) {
      const content = `
export default {
  sdkApiMajor: 1,
  registerRooms() {
    return ${rooms};
  },
};
`;
      const entry = makeEntry(content);
      const { loader, calls } = createLoader([entry], () => streamOf(content));

      const summary = await loader.loadAll();

      expect(summary.rejected[0]).toMatchObject({ reason: "INVALID_PLUGIN" });
      expect(calls).toHaveLength(0);
    }
  });

  it("rejects plugins when bundle download fails", async () => {
    const entry = makeEntry(VALID_PLUGIN);
    const { loader, client, calls } = createLoader([entry], () => new Error("upstream down"));

    const summary = await loader.loadAll();

    expect(summary.rejected[0]).toMatchObject({ reason: "DOWNLOAD_FAILED" });
    expect(client.downloadServerBundle).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(0);
  });

  it("skips room names already registered by another game plugin", async () => {
    const first = makeEntry(VALID_PLUGIN);
    // A distinct bundle for the second game that re-uses the room name
    // "grid-duel" and adds its own clone room.
    const secondPlugin = `
export default {
  sdkApiMajor: 1,
  registerRooms() {
    return {
      rooms: {
        "grid-duel": { roomClass: class CloneRoom {} },
        "grid-duel-clone": { roomClass: class CloneRoom2 {} },
      },
    };
  },
};
`;
    const second = makeEntry(secondPlugin, {
      sourceId: "cat-community",
      gameId: "grid-duel-clone",
      version: "0.9.0",
    });
    const { loader, calls } = createLoader([first, second], (e) =>
      streamOf(e.sha256 === first.sha256 ? VALID_PLUGIN : secondPlugin),
    );

    const summary = await loader.loadAll();

    expect(summary.loaded).toHaveLength(2);
    // The colliding room name is skipped; the clone room is still registered.
    expect(summary.loaded[1]?.roomNames).toEqual(["grid-duel-clone"]);
    expect(calls.map((call) => call.name)).toEqual(["grid-duel", "grid-duel-clone"]);
    expect(loader.loadedDigests).toHaveLength(2);
  });
});
