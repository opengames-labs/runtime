import { AsyncLocalStorage } from "node:async_hooks";
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { format } from "node:util";
import {
  CloseCode,
  LocalDriver,
  LocalPresence,
  matchMaker,
  type Presence,
  type RegisteredHandler,
  type Room,
  Server,
  ServerError,
  unregisterRoomDefinitions,
} from "@colyseus/core";
import { WebSocketTransport } from "@colyseus/ws-transport";
import type { Logger } from "pino";
import { createColyseusValkeyBackends } from "../../shared/valkey/index.ts";

const DEFAULT_MAX_PAYLOAD_BYTES = 65_536;
const DEFAULT_PING_INTERVAL_MS = 30_000;
const DEFAULT_PING_MAX_RETRIES = 2;
const SHUTDOWN_STEP_TIMEOUT_MS = 2_000;
const NEW_JOIN_METHODS = new Set(["create", "joinOrCreate", "join", "joinById"]);

// biome-ignore lint/suspicious/noExplicitAny: Colyseus Room subclasses declare varied constructor signatures.
export type RoomConstructor<TRoom extends Room = Room> = new (...args: any[]) => TRoom;

export interface GameServerBackends {
  readonly presence: Presence;
  readonly driver: matchMaker.MatchMakerDriver;
}

export interface GameServerHostOptions {
  host: string;
  port: number;
  maxRooms: number;
  logger: Logger;
  valkeyUrl?: string | undefined;
  backends?: GameServerBackends | undefined;
  maxPayloadBytes?: number | undefined;
  pingIntervalMs?: number | undefined;
}

function createColyseusLogger(logger: Logger) {
  const log = (level: "trace" | "debug" | "info" | "warn" | "error", args: unknown[]): void => {
    logger[level]({ component: "colyseus" }, format(...args));
  };

  return {
    trace: (...args: unknown[]) => log("trace", args),
    debug: (...args: unknown[]) => log("debug", args),
    info: (...args: unknown[]) => log("info", args),
    warn: (...args: unknown[]) => log("warn", args),
    error: (...args: unknown[]) => log("error", args),
  };
}

function waitForAbort(signal: AbortSignal): Promise<never> {
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new Error("Aborted"));
  }
  return new Promise<never>((_, reject) => {
    signal.addEventListener(
      "abort",
      () => {
        reject(signal.reason ?? new Error("Aborted"));
      },
      { once: true },
    );
  });
}

async function withTimeout<T>(task: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  task.catch(() => {});

  try {
    return await Promise.race([
      task,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function shutdownTransportAndHttpServer(
  transport: WebSocketTransport | undefined,
  httpServer: HttpServer | undefined,
): Promise<void> {
  // Capture the close listener before transport.shutdown() calls server.close(),
  // which synchronously flips httpServer.listening to false.
  const closePromise = httpServer?.listening
    ? new Promise<void>((resolve) => {
        httpServer.once("close", resolve);
      })
    : undefined;

  transport?.shutdown();
  if (httpServer?.listening) {
    httpServer.close();
  }
  httpServer?.closeIdleConnections?.();

  if (!closePromise) {
    return;
  }

  try {
    await withTimeout(closePromise, SHUTDOWN_STEP_TIMEOUT_MS, "Game HTTP server close timed out");
  } catch (err) {
    httpServer?.closeAllConnections?.();
    throw err;
  }
}

export class GameServerHost {
  private readonly options: GameServerHostOptions;
  private readonly activeRooms = new Map<string, Room>();
  private readonly registeredRoomNames = new Set<string>();
  private readonly drainWaiters = new Set<() => void>();
  private readonly createSlotContext = new AsyncLocalStorage<{ reserved: boolean }>();

  private httpServer?: HttpServer | undefined;
  private transport?: WebSocketTransport | undefined;
  private presence?: Presence | undefined;
  private driver?: matchMaker.MatchMakerDriver | undefined;
  private originalInvokeMethod?: typeof matchMaker.controller.invokeMethod | undefined;

  private boundPort?: number | undefined;
  private ownedProcessId?: string | undefined;
  private pendingRoomCreations = 0;
  private started = false;
  private draining = false;
  private closed = false;

  constructor(options: GameServerHostOptions) {
    this.options = options;
  }

  get processId(): string | undefined {
    return this.ownedProcessId;
  }

  get port(): number {
    return this.boundPort ?? this.options.port;
  }

  get activeRoomCount(): number {
    return this.activeRooms.size;
  }

  get isDraining(): boolean {
    return this.draining;
  }

  defineRoom<TRoom extends Room>(
    name: string,
    roomClass: RoomConstructor<TRoom>,
    defaultOptions?: Record<string, unknown>,
  ): RegisteredHandler<TRoom> {
    if (this.closed) {
      throw new Error("Cannot define rooms on a closed GameServerHost");
    }

    const handler = matchMaker.defineRoomType(name, roomClass, defaultOptions);

    this.registeredRoomNames.add(name);

    handler.on("create", (room: Room) => {
      const slot = this.createSlotContext.getStore();
      if (slot?.reserved) {
        slot.reserved = false;
        this.pendingRoomCreations--;
      }
      this.activeRooms.set(room.roomId, room);
      if (this.draining) {
        void Promise.resolve(room.lock()).catch(() => {});
      }
    });

    handler.on("dispose", (room: Room) => {
      this.activeRooms.delete(room.roomId);
      if (this.hasNoActiveOrPendingRooms()) {
        this.notifyDrainWaiters();
      }
    });

    return handler;
  }

  async start(signal?: AbortSignal): Promise<{ processId: string; port: number }> {
    if (this.started) {
      throw new Error("GameServerHost is already started");
    }
    if (this.closed) {
      throw new Error("Cannot start a closed GameServerHost");
    }
    if (signal?.aborted) {
      throw signal.reason ?? new Error("GameServerHost start aborted");
    }

    const backends = this.createBackends();
    this.presence = backends.presence;
    this.driver = backends.driver;

    const httpServer = createServer();
    this.httpServer = httpServer;

    const transport = new WebSocketTransport({
      server: httpServer,
      maxPayload: this.options.maxPayloadBytes ?? DEFAULT_MAX_PAYLOAD_BYTES,
      pingInterval: this.options.pingIntervalMs ?? DEFAULT_PING_INTERVAL_MS,
      pingMaxRetries: DEFAULT_PING_MAX_RETRIES,
    });
    this.transport = transport;

    const colyseusServer = new Server({
      transport,
      presence: backends.presence,
      driver: backends.driver,
      // App selects the target replica via og:routing:runtime:*, so rooms always spawn locally.
      // Checking maxRooms here runs after joinOrCreate coalescing and transfers the slot to activeRooms on create.
      selectProcessIdToCreateRoom: async () => {
        if (this.activeRooms.size + this.pendingRoomCreations >= this.options.maxRooms) {
          throw new ServerError(503, "Runtime has reached maximum concurrent room capacity.");
        }
        const slot = this.createSlotContext.getStore();
        if (slot && !slot.reserved) {
          slot.reserved = true;
          this.pendingRoomCreations++;
        }
        return matchMaker.processId;
      },
      gracefullyShutdown: false,
      greet: false,
      logger: createColyseusLogger(this.options.logger),
    });

    this.installMatchmakingGuard();

    try {
      await new Promise<void>((resolve, reject) => {
        const onListenError = (err: Error) => {
          reject(err);
        };
        httpServer.once("error", onListenError);

        colyseusServer
          .listen(this.options.port, this.options.host)
          .then(() => {
            httpServer.off("error", onListenError);
            resolve();
          })
          .catch((err: unknown) => {
            httpServer.off("error", onListenError);
            reject(err);
          });
      });

      const address = httpServer.address();
      if (!address || typeof address === "string") {
        throw new Error("GameServerHost failed to resolve bound TCP address");
      }

      this.boundPort = (address as AddressInfo).port;
      this.ownedProcessId = matchMaker.processId;
      this.started = true;

      if (signal?.aborted) {
        throw signal.reason ?? new Error("GameServerHost start aborted");
      }

      this.options.logger.info(
        {
          processId: this.ownedProcessId,
          host: this.options.host,
          port: this.boundPort,
          maxRooms: this.options.maxRooms,
        },
        "Colyseus game server host listening",
      );

      return { processId: this.ownedProcessId, port: this.boundPort };
    } catch (error) {
      await this.close().catch(() => {});
      throw error;
    }
  }

  async beginGracefulDrain(signal: AbortSignal): Promise<void> {
    this.draining = true;

    if (!this.started || !this.ownedProcessId) {
      return;
    }

    try {
      await matchMaker.stats.excludeProcess(this.ownedProcessId);
    } catch (err) {
      this.options.logger.warn(
        { err },
        "Failed to exclude draining process from matchmaking stats",
      );
    }
    matchMaker.stats.clearAutoPersistInterval();

    // Keep p:<processId> subscribed until teardown so other replicas' health checks succeed
    // if stats.persist() fires when players leave or rooms finish during graceful drain.

    // Lock active rooms so no new players join while existing matches finish or reconnect.
    await Promise.allSettled([...this.activeRooms.values()].map((room) => room.lock()));

    if (this.hasNoActiveOrPendingRooms()) {
      return;
    }

    this.options.logger.info(
      {
        activeRooms: this.activeRooms.size,
        pendingRooms: this.pendingRoomCreations,
        processId: this.ownedProcessId,
      },
      "Waiting for active rooms to finish during graceful drain",
    );

    await Promise.race([this.waitForZeroRooms(), waitForAbort(signal)]);
  }

  async forceDrain(signal: AbortSignal): Promise<void> {
    this.draining = true;

    if (!this.started) {
      return;
    }

    this.options.logger.warn(
      { activeRooms: this.activeRooms.size, processId: this.ownedProcessId },
      "Force draining remaining active rooms",
    );

    if (matchMaker.state === matchMaker.MatchMakerState.SHUTTING_DOWN) {
      await Promise.race([
        Promise.allSettled(matchMaker.disconnectAll(CloseCode.SERVER_SHUTDOWN)),
        waitForAbort(signal),
      ]);
      return;
    }

    const shutdownTask = matchMaker.gracefullyShutdown();
    shutdownTask.catch(() => {});

    await Promise.race([shutdownTask, waitForAbort(signal)]);
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.draining = true;
    this.notifyDrainWaiters();

    this.restoreMatchmakingGuard();

    const errors: unknown[] = [];
    const needsMatchMakerShutdown =
      this.started || matchMaker.state === matchMaker.MatchMakerState.READY;

    if (needsMatchMakerShutdown && matchMaker.state !== matchMaker.MatchMakerState.SHUTTING_DOWN) {
      try {
        await withTimeout(
          matchMaker.gracefullyShutdown(),
          SHUTDOWN_STEP_TIMEOUT_MS,
          "Colyseus matchMaker shutdown timed out",
        );
      } catch (err) {
        errors.push(err);
      }
    } else if (this.started) {
      try {
        await withTimeout(
          Promise.allSettled(matchMaker.disconnectAll(CloseCode.SERVER_SHUTDOWN)),
          SHUTDOWN_STEP_TIMEOUT_MS,
          "Colyseus room disconnect timed out",
        );
      } catch (err) {
        errors.push(err);
      }
      if (this.ownedProcessId && this.driver?.cleanup) {
        try {
          await withTimeout(
            Promise.resolve(this.driver.cleanup(this.ownedProcessId)),
            SHUTDOWN_STEP_TIMEOUT_MS,
            "Colyseus driver cleanup timed out",
          );
        } catch (err) {
          errors.push(err);
        }
      }
    }

    if (this.transport || this.httpServer) {
      try {
        await shutdownTransportAndHttpServer(this.transport, this.httpServer);
      } catch (err) {
        errors.push(err);
      }
    }

    if (this.presence) {
      try {
        this.presence.shutdown();
      } catch (err) {
        errors.push(err);
      }
    }

    if (this.driver?.shutdown) {
      try {
        await withTimeout(
          Promise.resolve(this.driver.shutdown()),
          SHUTDOWN_STEP_TIMEOUT_MS,
          "Colyseus driver shutdown timed out",
        );
      } catch (err) {
        errors.push(err);
      }
    }

    if (this.registeredRoomNames.size > 0) {
      unregisterRoomDefinitions(this.registeredRoomNames);
      this.registeredRoomNames.clear();
    }

    this.activeRooms.clear();
    this.pendingRoomCreations = 0;
    this.transport = undefined;
    this.httpServer = undefined;
    this.presence = undefined;
    this.driver = undefined;
    this.started = false;

    if (errors.length > 0) {
      throw errors[0];
    }
  }

  private createBackends(): GameServerBackends {
    if (this.options.backends) {
      return this.options.backends;
    }

    if (this.options.valkeyUrl) {
      return createColyseusValkeyBackends(this.options.valkeyUrl);
    }

    return {
      presence: new LocalPresence(),
      driver: new LocalDriver(),
    };
  }

  private installMatchmakingGuard(): void {
    if (this.originalInvokeMethod) {
      return;
    }

    const original = matchMaker.controller.invokeMethod.bind(matchMaker.controller);
    this.originalInvokeMethod = matchMaker.controller.invokeMethod;

    matchMaker.controller.invokeMethod = async (method, roomName, clientOptions, authOptions) => {
      if (this.draining && NEW_JOIN_METHODS.has(method)) {
        throw new ServerError(503, "Runtime is draining and not accepting new joins.");
      }

      const slot = { reserved: false };
      try {
        return await this.createSlotContext.run(slot, () =>
          original(method, roomName, clientOptions, authOptions),
        );
      } finally {
        if (slot.reserved) {
          slot.reserved = false;
          this.pendingRoomCreations--;
          if (this.hasNoActiveOrPendingRooms()) {
            this.notifyDrainWaiters();
          }
        }
      }
    };
  }

  private restoreMatchmakingGuard(): void {
    if (this.originalInvokeMethod) {
      matchMaker.controller.invokeMethod = this.originalInvokeMethod;
      this.originalInvokeMethod = undefined;
    }
  }

  private hasNoActiveOrPendingRooms(): boolean {
    return this.activeRooms.size === 0 && this.pendingRoomCreations === 0;
  }

  private waitForZeroRooms(): Promise<void> {
    if (this.hasNoActiveOrPendingRooms()) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.drainWaiters.add(resolve);
    });
  }

  private notifyDrainWaiters(): void {
    for (const resolve of this.drainWaiters) {
      resolve();
    }
    this.drainWaiters.clear();
  }
}
