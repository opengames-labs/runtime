import { Redis } from "ioredis";

export const VALKEY_ROOMS_PREFIX = "og:rooms:";
export const VALKEY_RUNTIME_REGISTRY_PREFIX = "og:routing:runtime:";

const CONNECTION_TIMEOUT_MS = 5_000;
const COMMAND_TIMEOUT_MS = 3_000;
const HEALTH_CHECK_TIMEOUT_MS = 3_000;
const CLOSE_TIMEOUT_MS = 2_000;

export interface ValkeyClientLike {
  readonly status: string;
  connect(): Promise<void>;
  ping(): Promise<string>;
  quit(): Promise<string>;
  disconnect(): void;
}

export interface ValkeyClientOptions {
  onError?: ((error: Error) => void) | undefined;
  healthCheckTimeoutMs?: number | undefined;
}

export interface ValkeyConnection<TClient extends ValkeyClientLike = Redis> {
  readonly client: TClient;
  connect(): Promise<void>;
  checkHealth(): Promise<boolean>;
  close(): Promise<void>;
}

export async function closeRedisClient(
  client: Pick<ValkeyClientLike, "status" | "quit" | "disconnect">,
  timeoutMs = CLOSE_TIMEOUT_MS,
): Promise<void> {
  if (client.status === "end") {
    return;
  }

  if (client.status === "wait") {
    client.disconnect();
    return;
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("Valkey quit timed out")), timeoutMs);
  });

  const quitPromise = client.quit();
  quitPromise.catch(() => {});

  try {
    await Promise.race([quitPromise, timeoutPromise]);
  } catch {
    client.disconnect();
  } finally {
    clearTimeout(timer);
  }
}

export function createValkeyConnection<TClient extends ValkeyClientLike>(
  client: TClient,
  options: Pick<ValkeyClientOptions, "healthCheckTimeoutMs"> = {},
): ValkeyConnection<TClient> {
  const healthCheckTimeoutMs = options.healthCheckTimeoutMs ?? HEALTH_CHECK_TIMEOUT_MS;

  return {
    client,

    async connect(): Promise<void> {
      if (client.status === "wait") {
        await client.connect();
      }
    },

    async checkHealth(): Promise<boolean> {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("Valkey health check timed out")),
          healthCheckTimeoutMs,
        );
      });

      const pingPromise = client.ping();
      // Prevent unhandled rejection if the timeout wins before ping settles.
      pingPromise.catch(() => {});

      try {
        const result = await Promise.race([pingPromise, timeoutPromise]);
        return result === "PONG";
      } catch {
        return false;
      } finally {
        clearTimeout(timer);
      }
    },

    close(): Promise<void> {
      return closeRedisClient(client);
    },
  };
}

export function createValkeyClient(
  url: string,
  options: ValkeyClientOptions = {},
): ValkeyConnection<Redis> {
  const client = new Redis(url, {
    lazyConnect: true,
    connectTimeout: CONNECTION_TIMEOUT_MS,
    commandTimeout: COMMAND_TIMEOUT_MS,
  });

  // Always attach an error listener so transient disconnects never crash the process.
  client.on("error", (error) => {
    options.onError?.(error);
  });

  return createValkeyConnection(client, {
    healthCheckTimeoutMs: options.healthCheckTimeoutMs,
  });
}
