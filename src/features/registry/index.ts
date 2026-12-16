import { sha256Schema } from "@opengames-labs/protocol";
import type { Redis } from "ioredis";
import type { Logger } from "pino";
import { z } from "zod";
import { VALKEY_RUNTIME_REGISTRY_PREFIX } from "../../shared/valkey/index.ts";

export const DEFAULT_HEARTBEAT_INTERVAL_MS = 10_000;
export const DEFAULT_REGISTRY_TTL_SECONDS = 30;
export const DEFAULT_OPERATION_TIMEOUT_MS = 3_000;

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

export const runtimeRegistryEntrySchema = z.object({
  processId: z.string().min(1),
  endpoint: z.url(),
  loadedDigests: z.array(sha256Schema),
  draining: z.boolean(),
  activeRooms: z.int().nonnegative(),
  updatedAt: z.iso.datetime(),
});

export type RuntimeRegistryEntry = z.infer<typeof runtimeRegistryEntrySchema>;

export interface RegistryStore {
  setEx(key: string, ttlSeconds: number, value: string): Promise<void>;
  del(key: string): Promise<void>;
}

export function createValkeyRegistryStore(client: Redis): RegistryStore {
  return {
    async setEx(key, ttlSeconds, value) {
      await client.setex(key, ttlSeconds, value);
    },
    async del(key) {
      await client.del(key);
    },
  };
}

export function runtimeRegistryKey(processId: string): string {
  return `${VALKEY_RUNTIME_REGISTRY_PREFIX}${processId}`;
}

export interface RuntimeRegistryOptions {
  store: RegistryStore;
  logger: Logger;
  getActiveRooms: () => number;
  getLoadedDigests?: (() => readonly string[]) | undefined;
  heartbeatIntervalMs?: number | undefined;
  ttlSeconds?: number | undefined;
  operationTimeoutMs?: number | undefined;
  now?: (() => Date) | undefined;
}

export class RuntimeRegistry {
  private readonly store: RegistryStore;
  private readonly logger: Logger;
  private readonly getActiveRooms: () => number;
  private readonly getLoadedDigests: () => readonly string[];
  private readonly heartbeatIntervalMs: number;
  private readonly ttlSeconds: number;
  private readonly operationTimeoutMs: number;
  private readonly now: () => Date;

  private processId?: string | undefined;
  private endpoint?: string | undefined;
  private draining = false;
  private registered = false;
  private healthy = false;
  private heartbeatTimer?: ReturnType<typeof setInterval> | undefined;
  private inFlightWrite?: Promise<void> | undefined;

  constructor(options: RuntimeRegistryOptions) {
    this.store = options.store;
    this.logger = options.logger;
    this.getActiveRooms = options.getActiveRooms;
    this.getLoadedDigests = options.getLoadedDigests ?? (() => []);
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    this.ttlSeconds = options.ttlSeconds ?? DEFAULT_REGISTRY_TTL_SECONDS;
    this.operationTimeoutMs = options.operationTimeoutMs ?? DEFAULT_OPERATION_TIMEOUT_MS;
    this.now = options.now ?? (() => new Date());
  }

  get key(): string | undefined {
    return this.processId ? runtimeRegistryKey(this.processId) : undefined;
  }

  get isHealthy(): boolean {
    return this.registered && this.healthy;
  }

  async register(processId: string, endpoint: string): Promise<void> {
    if (this.registered) {
      throw new Error("Runtime registry is already active");
    }

    this.processId = processId;
    this.endpoint = endpoint;
    this.draining = false;

    await this.writeEntry();
    this.registered = true;
    this.healthy = true;

    this.heartbeatTimer = setInterval(() => {
      void this.refresh();
    }, this.heartbeatIntervalMs);
    this.heartbeatTimer.unref();

    this.logger.info(
      {
        key: this.key,
        processId,
        endpoint,
        ttlSeconds: this.ttlSeconds,
        heartbeatIntervalMs: this.heartbeatIntervalMs,
      },
      "Registered runtime process endpoint in Valkey",
    );
  }

  async refresh(): Promise<void> {
    if (!this.registered || this.inFlightWrite) {
      return;
    }

    try {
      await this.writeEntry();
      if (this.registered) {
        this.healthy = true;
      }
    } catch (err) {
      if (this.registered) {
        this.healthy = false;
        this.logger.warn({ err, key: this.key }, "Failed to refresh runtime registry heartbeat");
      }
    }
  }

  async markDraining(): Promise<void> {
    this.draining = true;
    if (!this.registered) {
      return;
    }

    await this.inFlightWrite?.catch(() => {});
    if (!this.registered) {
      return;
    }

    try {
      await this.writeEntry();
      this.logger.info({ key: this.key }, "Marked runtime process as draining in Valkey");
    } catch (err) {
      this.healthy = false;
      this.logger.warn({ err, key: this.key }, "Failed to mark runtime as draining in Valkey");
    }
  }

  async unregister(): Promise<void> {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }

    const wasRegistered = this.registered;
    const key = this.key;
    this.registered = false;
    this.healthy = false;

    // Wait for any active write before deleting so a late heartbeat cannot recreate the key.
    await this.inFlightWrite?.catch(() => {});

    if (!wasRegistered || !key) {
      return;
    }

    try {
      await withTimeout(
        this.store.del(key),
        this.operationTimeoutMs,
        "Runtime registry delete timed out",
      );
      this.logger.info({ key }, "Removed runtime process endpoint from Valkey");
    } catch (err) {
      this.logger.warn({ err, key }, "Failed to remove runtime process endpoint from Valkey");
    }
  }

  private writeEntry(): Promise<void> {
    if (!this.processId || !this.endpoint) {
      throw new Error("Cannot write runtime registry entry before register()");
    }

    const key = runtimeRegistryKey(this.processId);
    const entry = runtimeRegistryEntrySchema.parse({
      processId: this.processId,
      endpoint: this.endpoint,
      loadedDigests: [...this.getLoadedDigests()],
      draining: this.draining,
      activeRooms: this.getActiveRooms(),
      updatedAt: this.now().toISOString(),
    });

    const write = withTimeout(
      this.store.setEx(key, this.ttlSeconds, JSON.stringify(entry)),
      this.operationTimeoutMs,
      "Runtime registry write timed out",
    );
    this.inFlightWrite = write;

    return write.finally(() => {
      if (this.inFlightWrite === write) {
        this.inFlightWrite = undefined;
      }
    });
  }
}
