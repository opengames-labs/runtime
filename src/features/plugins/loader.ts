import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  createReadStream,
  existsSync,
  mkdirSync,
  openSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { ReadableStream as NodeWebReadableStream } from "node:stream/web";
import { pathToFileURL } from "node:url";
import { type RuntimeGameEntry, SDK_API_MAJOR } from "@opengames-labs/protocol";
import type { Logger } from "pino";
import type { RoomConstructor } from "../game-server/index.ts";
import {
  gameServerPluginExportSchema,
  type PluginContext,
  pluginRoomsResultSchema,
} from "./contract.ts";
import type { PluginBundleSource } from "./runtime-api-client.ts";

export type PluginRejectReason =
  | "UNSUPPORTED_SDK_MAJOR"
  | "DIGEST_MISMATCH"
  | "DOWNLOAD_FAILED"
  | "IMPORT_FAILED"
  | "INVALID_PLUGIN"
  | "REGISTER_FAILED";

/** Minimal plugin loader surface the composition root depends on (DI seam). */
export interface PluginLoaderLike {
  loadAll(signal?: AbortSignal): Promise<PluginLoadSummary>;
  readonly loadedDigests: readonly string[];
}

export interface LoadedPluginInfo {
  readonly sourceId: string;
  readonly gameId: string;
  readonly version: string;
  readonly sha256: string;
  readonly roomNames: readonly string[];
  readonly fromCache: boolean;
}

export interface RejectedPluginInfo {
  readonly sourceId: string;
  readonly gameId: string;
  readonly version: string;
  readonly sha256: string;
  readonly reason: PluginRejectReason;
  readonly message: string;
}

export interface PluginLoadSummary {
  readonly loaded: readonly LoadedPluginInfo[];
  readonly rejected: readonly RejectedPluginInfo[];
}

/** Room registration surface of the GameServerHost the loader drives. */
export interface RoomRegistrar {
  defineRoom(
    name: string,
    roomClass: RoomConstructor,
    defaultOptions?: Record<string, unknown>,
  ): unknown;
}

export interface PluginLoaderOptions {
  client: PluginBundleSource;
  registrar: RoomRegistrar;
  /** Ephemeral writable directory for verified bundles (read-only rootfs safe). */
  cacheDir: string;
  runtimeApi: { baseUrl: string; token: string; processId: string };
  logger: Logger;
  /** SDK API major this Runtime supports (default: protocol SDK_API_MAJOR). */
  sdkApiMajor?: number | undefined;
  /** Injectable module import for tests (default: dynamic ESM import). */
  importModule?: ((specifier: string) => Promise<unknown>) | undefined;
}

type LoadResult =
  { status: "loaded"; info: LoadedPluginInfo } | { status: "rejected"; info: RejectedPluginInfo };

class BundleDigestMismatchError extends Error {}

async function hashFileSha256(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk as Buffer);
  }
  return hash.digest("hex");
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Loads active game server bundles from App's Runtime API with integrity
 * verification and registers their room factories.
 *
 * For each active game entry the loader:
 * 1. rejects entries whose declared SDK API major it does not support,
 * 2. downloads the bundle into the ephemeral cache directory while hashing it
 *    and rejects SHA-256 mismatches before the module is ever imported,
 * 3. re-verifies previously cached bundles before reusing them,
 * 4. structurally validates the module's default export against the
 *    `@opengames-labs/server-sdk` v1 plugin contract, and
 * 5. registers the returned room factories with the game server host.
 *
 * A rejected game never blocks the others: failures are isolated per entry and
 * reported in the load summary. `loadAll` is idempotent per bundle digest and
 * touches only the ephemeral cache directory, so the Runtime keeps working on
 * a read-only root filesystem.
 */
export class PluginLoader {
  private readonly options: PluginLoaderOptions;
  private readonly sdkApiMajor: number;
  private readonly loadedDigestSet = new Set<string>();
  private readonly registeredRoomNames = new Set<string>();

  constructor(options: PluginLoaderOptions) {
    this.options = options;
    this.sdkApiMajor = options.sdkApiMajor ?? SDK_API_MAJOR;
  }

  /** SHA-256 digests of all successfully loaded game bundles. */
  get loadedDigests(): readonly string[] {
    return [...this.loadedDigestSet];
  }

  async loadAll(signal?: AbortSignal): Promise<PluginLoadSummary> {
    const entries = await this.options.client.listActiveGames(signal);
    mkdirSync(this.options.cacheDir, { recursive: true });

    const loaded: LoadedPluginInfo[] = [];
    const rejected: RejectedPluginInfo[] = [];

    for (const entry of entries) {
      if (signal?.aborted) {
        throw signal.reason ?? new Error("Plugin loading aborted");
      }

      if (this.loadedDigestSet.has(entry.sha256)) {
        this.options.logger.debug(
          { sha256: entry.sha256, gameId: entry.gameId },
          "Skipping duplicate active game bundle digest",
        );
        continue;
      }

      const result = await this.loadOne(entry, signal);
      if (result.status === "loaded") {
        loaded.push(result.info);
      } else {
        rejected.push(result.info);
      }
    }

    return { loaded, rejected };
  }

  private async loadOne(entry: RuntimeGameEntry, signal?: AbortSignal): Promise<LoadResult> {
    const game = {
      sourceId: entry.sourceId,
      gameId: entry.gameId,
      version: entry.version,
      sha256: entry.sha256,
    };

    const reject = (reason: PluginRejectReason, message: string): LoadResult => {
      this.options.logger.error({ reason, message, game }, "Rejected game server plugin");
      return {
        status: "rejected",
        info: { ...game, reason, message },
      };
    };

    if (entry.sdkApiMajor !== this.sdkApiMajor) {
      return reject(
        "UNSUPPORTED_SDK_MAJOR",
        `Declares SDK API major ${entry.sdkApiMajor}, Runtime supports ${this.sdkApiMajor}.`,
      );
    }

    let bundleFile: string;
    let fromCache: boolean;
    try {
      ({ file: bundleFile, fromCache } = await this.acquireBundle(entry, signal));
    } catch (error) {
      return reject(
        error instanceof BundleDigestMismatchError ? "DIGEST_MISMATCH" : "DOWNLOAD_FAILED",
        errorMessage(error),
      );
    }

    let registerRooms: (context: PluginContext) => unknown;
    try {
      registerRooms = await this.importAndValidate(entry, bundleFile);
    } catch (error) {
      return reject(
        error instanceof PluginContractError ? error.reason : "IMPORT_FAILED",
        errorMessage(error),
      );
    }

    let rooms: {
      name: string;
      roomClass: RoomConstructor;
      defaultOptions?: Record<string, unknown>;
    }[];
    try {
      rooms = await this.invokeRegisterRooms(entry, registerRooms);
    } catch (error) {
      return reject(
        error instanceof PluginContractError ? error.reason : "REGISTER_FAILED",
        errorMessage(error),
      );
    }

    const roomNames = this.registerRooms(entry, rooms);
    if (roomNames.length === 0) {
      return reject(
        "INVALID_PLUGIN",
        "registerRooms returned no rooms that could be registered (empty or colliding names).",
      );
    }

    this.loadedDigestSet.add(entry.sha256);
    this.options.logger.info({ game, roomNames, fromCache }, "Loaded game server plugin");

    return {
      status: "loaded",
      info: { ...game, roomNames, fromCache },
    };
  }

  private async acquireBundle(
    entry: RuntimeGameEntry,
    signal?: AbortSignal,
  ): Promise<{ file: string; fromCache: boolean }> {
    // .mjs pins ESM semantics regardless of the surrounding filesystem.
    const target = join(this.options.cacheDir, `${entry.sha256}.mjs`);

    if (existsSync(target)) {
      const cachedDigest = await hashFileSha256(target);
      if (cachedDigest === entry.sha256) {
        return { file: target, fromCache: true };
      }
      this.options.logger.warn(
        { sha256: entry.sha256, gameId: entry.gameId },
        "Cached plugin bundle failed integrity check; re-downloading",
      );
      rmSync(target, { force: true });
    }

    const stream = await this.options.client.downloadServerBundle(entry, signal);
    const tempPath = join(this.options.cacheDir, `.${entry.sha256}.${randomUUID()}.tmp`);
    const hash = createHash("sha256");
    const fd = openSync(tempPath, "wx", 0o600);

    try {
      for await (const chunk of Readable.fromWeb(
        stream as unknown as NodeWebReadableStream<Uint8Array>,
      )) {
        hash.update(chunk);
        writeSync(fd, chunk);
      }
    } catch (error) {
      closeSync(fd);
      rmSync(tempPath, { force: true });
      throw error;
    }

    closeSync(fd);

    const digest = hash.digest("hex");
    if (digest !== entry.sha256) {
      rmSync(tempPath, { force: true });
      throw new BundleDigestMismatchError(
        `Downloaded bundle digest ${digest} does not match expected ${entry.sha256}.`,
      );
    }

    renameSync(tempPath, target);
    return { file: target, fromCache: false };
  }

  private async importAndValidate(
    entry: RuntimeGameEntry,
    bundleFile: string,
  ): Promise<(context: PluginContext) => unknown> {
    const importModule =
      this.options.importModule ?? ((specifier: string) => import(specifier) as Promise<unknown>);

    let moduleNamespace: unknown;
    try {
      moduleNamespace = await importModule(pathToFileURL(bundleFile).href);
    } catch (error) {
      throw new PluginImportError(errorMessage(error));
    }

    const pluginExport = (moduleNamespace as { default?: unknown } | null)?.default;
    const parsed = gameServerPluginExportSchema.safeParse(pluginExport);
    if (!parsed.success) {
      throw new PluginContractError(
        "INVALID_PLUGIN",
        `Bundle for ${entry.gameId} does not export a @opengames-labs/server-sdk v1 plugin.`,
      );
    }

    if (parsed.data.sdkApiMajor !== this.sdkApiMajor) {
      throw new PluginContractError(
        "UNSUPPORTED_SDK_MAJOR",
        `Bundle default export declares SDK API major ${parsed.data.sdkApiMajor}, Runtime supports ${this.sdkApiMajor}.`,
      );
    }

    return parsed.data.registerRooms;
  }

  private async invokeRegisterRooms(
    entry: RuntimeGameEntry,
    registerRooms: (context: PluginContext) => unknown,
  ) {
    let roomsResult: unknown;
    try {
      roomsResult = await registerRooms({
        game: {
          sourceId: entry.sourceId,
          gameId: entry.gameId,
          version: entry.version,
          sha256: entry.sha256,
          sdkApiMajor: entry.sdkApiMajor,
        },
        runtimeApi: this.options.runtimeApi,
      });
    } catch (error) {
      throw new PluginContractError("REGISTER_FAILED", errorMessage(error));
    }

    const parsed = pluginRoomsResultSchema.safeParse(roomsResult);
    if (!parsed.success) {
      throw new PluginContractError(
        "INVALID_PLUGIN",
        `registerRooms for ${entry.gameId} returned an invalid rooms map.`,
      );
    }

    return Object.entries(parsed.data.rooms).map(([name, registration]) => ({
      name,
      roomClass: registration.roomClass,
      defaultOptions: registration.defaultOptions,
    }));
  }

  private registerRooms(
    entry: RuntimeGameEntry,
    rooms: { name: string; roomClass: RoomConstructor; defaultOptions?: Record<string, unknown> }[],
  ): string[] {
    const roomNames: string[] = [];

    for (const room of rooms) {
      if (this.registeredRoomNames.has(room.name)) {
        this.options.logger.warn(
          { roomName: room.name, gameId: entry.gameId },
          "Skipping room name already registered by another game plugin",
        );
        continue;
      }

      this.options.registrar.defineRoom(room.name, room.roomClass, room.defaultOptions);
      this.registeredRoomNames.add(room.name);
      roomNames.push(room.name);
    }

    return roomNames;
  }
}

class PluginImportError extends Error {}

class PluginContractError extends Error {
  constructor(
    readonly reason: PluginRejectReason,
    message: string,
  ) {
    super(message);
  }
}
