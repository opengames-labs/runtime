import { EventEmitter } from "node:events";
import { Redis } from "ioredis";
import { describe, expect, it, vi } from "vitest";
import { VALKEY_ROOMS_PREFIX } from "./client.ts";
import { NamespacedRedisPresence } from "./colyseus.ts";

function createMockRedisPair() {
  const pub = Object.create(Redis.prototype) as Redis & EventEmitter;
  const sub = Object.create(Redis.prototype) as Redis & EventEmitter;
  Object.assign(pub, new EventEmitter());
  Object.assign(sub, new EventEmitter());

  const publish = vi.fn(async () => 1);
  const pubsub = vi.fn(async () => [
    `${VALKEY_ROOMS_PREFIX}p:proc1`,
    `${VALKEY_ROOMS_PREFIX}p:proc2`,
  ]);
  const subscribe = vi.fn(async () => 1);
  const unsubscribe = vi.fn(async () => 0);
  const pubQuit = vi.fn(async () => "OK");
  const subQuit = vi.fn(async () => "OK");
  const pubDisconnect = vi.fn();
  const subDisconnect = vi.fn();

  Object.assign(pub, {
    duplicate: vi.fn(() => sub),
    publish,
    pubsub,
    quit: pubQuit,
    disconnect: pubDisconnect,
  });

  Object.assign(sub, {
    subscribe,
    unsubscribe,
    quit: subQuit,
    disconnect: subDisconnect,
  });

  return {
    pub,
    sub,
    publish,
    pubsub,
    subscribe,
    unsubscribe,
    pubQuit,
    subQuit,
    pubDisconnect,
    subDisconnect,
  };
}

describe("NamespacedRedisPresence", () => {
  it("prefixes subscribe, publish, unsubscribe, and strips prefix from channels()", async () => {
    const mocks = createMockRedisPair();
    const presence = new NamespacedRedisPresence(mocks.pub);
    const received: unknown[] = [];
    const listener = (data: unknown) => received.push(data);

    await presence.subscribe("p:proc1", listener);
    expect(mocks.subscribe).toHaveBeenCalledWith(`${VALKEY_ROOMS_PREFIX}p:proc1`);

    mocks.sub.emit("message", `${VALKEY_ROOMS_PREFIX}p:proc1`, JSON.stringify({ ok: true }));
    expect(received).toEqual([{ ok: true }]);

    await presence.publish("p:proc1", { ping: 1 });
    expect(mocks.publish).toHaveBeenCalledWith(
      `${VALKEY_ROOMS_PREFIX}p:proc1`,
      JSON.stringify({ ping: 1 }),
    );

    const channels = await presence.channels("p:*");
    expect(mocks.pubsub).toHaveBeenCalledWith("CHANNELS", `${VALKEY_ROOMS_PREFIX}p:*`);
    expect(channels).toEqual(["p:proc1", "p:proc2"]);

    await presence.unsubscribe("p:proc1", listener);
    expect(mocks.unsubscribe).toHaveBeenCalledWith(`${VALKEY_ROOMS_PREFIX}p:proc1`);
  });

  it("handles quit rejections during shutdown without unhandled rejections", async () => {
    const mocks = createMockRedisPair();
    mocks.pubQuit.mockRejectedValueOnce(new Error("already closed"));
    mocks.subQuit.mockRejectedValueOnce(new Error("already closed"));

    const presence = new NamespacedRedisPresence(mocks.pub);
    presence.shutdown();

    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(mocks.pubDisconnect).toHaveBeenCalledTimes(1);
    expect(mocks.subDisconnect).toHaveBeenCalledTimes(1);
  });
});
