import { RedisDriver } from "@colyseus/redis-driver";
import { RedisPresence } from "@colyseus/redis-presence";
import { Redis } from "ioredis";
import { closeRedisClient, VALKEY_ROOMS_PREFIX } from "./client.ts";

const CONNECTION_TIMEOUT_MS = 5_000;

type PresenceCallback = (...args: unknown[]) => void;

/**
 * RedisPresence scoped to a key and pub/sub channel prefix so Colyseus room
 * coordination stays strictly within the `og:rooms:*` Valkey ACL namespace.
 */
export class NamespacedRedisPresence extends RedisPresence {
  private readonly channelPrefix: string;

  constructor(client: Redis, channelPrefix = VALKEY_ROOMS_PREFIX) {
    super(client);
    this.channelPrefix = channelPrefix;
  }

  override subscribe(topic: string, callback: PresenceCallback): Promise<this> {
    return super.subscribe(`${this.channelPrefix}${topic}`, callback);
  }

  override unsubscribe(topic: string, callback?: PresenceCallback): Promise<this> {
    return super.unsubscribe(`${this.channelPrefix}${topic}`, callback);
  }

  override publish(topic: string, data: unknown): Promise<void> {
    return super.publish(`${this.channelPrefix}${topic}`, data);
  }

  override async channels(pattern = "*"): Promise<string[]> {
    const rawChannels = await super.channels(`${this.channelPrefix}${pattern}`);
    return rawChannels.map((channel) =>
      channel.startsWith(this.channelPrefix) ? channel.slice(this.channelPrefix.length) : channel,
    );
  }

  override shutdown(): void {
    void closeRedisClient(this.sub);
    void closeRedisClient(this.pub);
  }
}

export interface ColyseusValkeyBackends {
  readonly presence: NamespacedRedisPresence;
  readonly driver: RedisDriver;
}

export function createColyseusValkeyBackends(url: string): ColyseusValkeyBackends {
  const createScopedRedis = () =>
    new Redis(url, {
      connectTimeout: CONNECTION_TIMEOUT_MS,
      keyPrefix: VALKEY_ROOMS_PREFIX,
    });

  // RedisPresence and RedisDriver attach their own error listeners routed through Colyseus's logger.
  const presenceClient = createScopedRedis();
  const driverClient = createScopedRedis();
  const driver = new RedisDriver(driverClient);
  driver.shutdown = () => closeRedisClient(driverClient);

  return {
    presence: new NamespacedRedisPresence(presenceClient, VALKEY_ROOMS_PREFIX),
    driver,
  };
}
