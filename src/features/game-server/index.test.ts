import { Agent, createServer, request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import {
  CloseCode,
  LocalDriver,
  LocalPresence,
  matchMaker,
  Room,
  requestFromIPC,
} from "@colyseus/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLogger } from "../../runtime/logger.ts";
import { GameServerHost } from "./index.ts";

class TestMatchRoom extends Room {
  override autoDispose = false;
  onBeforeShutdownSpy?: (() => void) | undefined;

  override async onCreate(options: {
    label?: string;
    createDelayMs?: number;
    failCreate?: boolean;
    onBeforeShutdown?: () => void;
  }): Promise<void> {
    if (options.createDelayMs) {
      await new Promise((resolve) => setTimeout(resolve, options.createDelayMs));
    }
    if (options.failCreate) {
      throw new Error("boom in onCreate");
    }
    this.setMetadata({ label: options.label ?? "default" });
    this.onBeforeShutdownSpy = options.onBeforeShutdown;
  }

  override onBeforeShutdown(): void {
    this.onBeforeShutdownSpy?.();
    super.onBeforeShutdown();
  }
}

const silentLogger = createLogger({ nodeEnv: "test", logLevel: "silent" });

async function postMatchmake(
  port: number,
  method: string,
  roomName: string,
  body: Record<string, unknown> = {},
) {
  const response = await fetch(`http://127.0.0.1:${port}/matchmake/${method}/${roomName}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const payload = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: response.status, payload };
}

function connectToSeat(port: number, processId: string, roomId: string, sessionId: string) {
  return new Promise<WebSocket>((resolve, reject) => {
    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/${processId}/${roomId}?sessionId=${sessionId}`,
    );
    ws.addEventListener("open", () => resolve(ws), { once: true });
    ws.addEventListener("error", () => reject(new Error("WebSocket connection failed")), {
      once: true,
    });
  });
}

describe("GameServerHost", () => {
  const hosts: GameServerHost[] = [];
  const sockets: WebSocket[] = [];

  afterEach(async () => {
    while (sockets.length > 0) {
      const ws = sockets.pop();
      if (ws && ws.readyState !== WebSocket.CLOSED) {
        ws.close();
      }
    }
    while (hosts.length > 0) {
      const host = hosts.pop();
      if (host) {
        await host.close().catch(() => {});
      }
    }
  });

  function createHost(overrides: Partial<ConstructorParameters<typeof GameServerHost>[0]> = {}) {
    const host = new GameServerHost({
      host: "127.0.0.1",
      port: 0,
      maxRooms: 10,
      logger: silentLogger,
      ...overrides,
    });
    hosts.push(host);
    return host;
  }

  it("hosts multiple concurrent rooms in one process and exposes them via shared driver discovery", async () => {
    const sharedDriver = new LocalDriver();
    const sharedPresence = new LocalPresence();
    const host = createHost({
      backends: { presence: sharedPresence, driver: sharedDriver },
    });

    host.defineRoom("test_match", TestMatchRoom);
    const { processId, port } = await host.start();

    expect(processId).toBe(matchMaker.processId);
    expect(port).toBeGreaterThan(0);

    const first = await postMatchmake(port, "create", "test_match", { label: "alpha" });
    const second = await postMatchmake(port, "create", "test_match", { label: "beta" });

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(host.activeRoomCount).toBe(2);

    const firstRoomId = String(first.payload.roomId);
    const secondRoomId = String(second.payload.roomId);
    expect(firstRoomId).not.toBe(secondRoomId);
    expect(first.payload.processId).toBe(processId);
    expect(second.payload.processId).toBe(processId);

    const discovered = await sharedDriver.query({ name: "test_match" });
    expect(discovered.map((room) => room.roomId).sort()).toEqual(
      [firstRoomId, secondRoomId].sort(),
    );
    expect(discovered.every((room) => room.processId === processId)).toBe(true);

    const ws1 = await connectToSeat(port, processId, firstRoomId, String(first.payload.sessionId));
    const ws2 = await connectToSeat(
      port,
      processId,
      secondRoomId,
      String(second.payload.sessionId),
    );
    sockets.push(ws1, ws2);

    expect(ws1.readyState).toBe(WebSocket.OPEN);
    expect(ws2.readyState).toBe(WebSocket.OPEN);
  });

  it("enforces maxRooms capacity limit even under concurrent create bursts", async () => {
    const host = createHost({ maxRooms: 2 });
    host.defineRoom("capped_room", TestMatchRoom, { createDelayMs: 25 });
    const { port } = await host.start();

    const results = await Promise.all([
      postMatchmake(port, "create", "capped_room"),
      postMatchmake(port, "create", "capped_room"),
      postMatchmake(port, "create", "capped_room"),
      postMatchmake(port, "create", "capped_room"),
    ]);

    expect(results.filter((res) => res.status === 200)).toHaveLength(2);
    expect(results.filter((res) => res.status === 503)).toHaveLength(2);
    expect(host.activeRoomCount).toBe(2);
  });

  it("coalesces concurrent joinOrCreate calls at maxRooms capacity and releases slots on failed onCreate", async () => {
    const host = createHost({ maxRooms: 1 });
    host.defineRoom("coalesced_room", TestMatchRoom, { createDelayMs: 25 });
    const { port } = await host.start();

    // A failed onCreate must release its reserved slot so the room limit is not leaked.
    const failed = await postMatchmake(port, "create", "coalesced_room", { failCreate: true });
    expect(failed.status).toBeGreaterThanOrEqual(500);
    expect(host.activeRoomCount).toBe(0);

    // Two concurrent joinOrCreate requests at maxRooms=1 should coalesce into one room.
    const [first, second] = await Promise.all([
      postMatchmake(port, "joinOrCreate", "coalesced_room"),
      postMatchmake(port, "joinOrCreate", "coalesced_room"),
    ]);

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(first.payload.roomId).toBe(second.payload.roomId);
    expect(host.activeRoomCount).toBe(1);
  });

  it("stops new joins, locks active rooms, keeps process healthcheck alive, and resolves graceful drain once rooms finish", async () => {
    const sharedPresence = new LocalPresence();
    const sharedDriver = new LocalDriver();
    const host = createHost({
      backends: { presence: sharedPresence, driver: sharedDriver },
    });
    host.defineRoom("drain_room", TestMatchRoom);
    const { processId, port } = await host.start();

    const created = await postMatchmake(port, "create", "drain_room");
    expect(created.status).toBe(200);
    const roomId = String(created.payload.roomId);
    const room = matchMaker.getLocalRoomById(roomId);
    expect(room).toBeDefined();

    const controller = new AbortController();
    const drainPromise = host.beginGracefulDrain(controller.signal);

    // Give beginGracefulDrain a tick to exclude the process and lock rooms.
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(room?.locked).toBe(true);
    expect((await postMatchmake(port, "create", "drain_room")).status).toBe(503);
    expect((await postMatchmake(port, "joinById", roomId)).status).toBe(503);
    // Process IPC healthcheck stays responsive during drain so peer replicas do not sweep active rooms.
    expect(await requestFromIPC(sharedPresence, `p:${processId}`, "healthcheck", [])).toBe(true);

    // Finish the active match naturally.
    await room?.disconnect();

    await expect(drainPromise).resolves.toBeUndefined();
    expect(host.activeRoomCount).toBe(0);
  });

  it("escalates to forceDrain, invokes room onBeforeShutdown, disconnects clients, and cleans driver entries", async () => {
    const sharedDriver = new LocalDriver();
    const sharedPresence = new LocalPresence();
    const host = createHost({
      backends: { presence: sharedPresence, driver: sharedDriver },
    });

    const onBeforeShutdownSpy = vi.fn();
    host.defineRoom("force_room", TestMatchRoom, { onBeforeShutdown: onBeforeShutdownSpy });
    const { processId, port } = await host.start();

    const created = await postMatchmake(port, "create", "force_room");
    const roomId = String(created.payload.roomId);
    const ws = await connectToSeat(port, processId, roomId, String(created.payload.sessionId));
    sockets.push(ws);

    const closedCode = new Promise<number>((resolve) => {
      ws.addEventListener("close", (event) => resolve(event.code), { once: true });
    });

    const gracefulController = new AbortController();
    const gracefulPromise = host.beginGracefulDrain(gracefulController.signal);
    gracefulController.abort(new Error("graceful timeout"));
    await expect(gracefulPromise).rejects.toThrow("graceful timeout");

    const forceController = new AbortController();
    await expect(host.forceDrain(forceController.signal)).resolves.toBeUndefined();

    expect(onBeforeShutdownSpy).toHaveBeenCalledTimes(1);
    expect(await closedCode).toBe(CloseCode.SERVER_SHUTDOWN);
    expect(host.activeRoomCount).toBe(0);
    expect(await sharedDriver.query({ name: "force_room" })).toEqual([]);
  });

  it("rejects start() cleanly and shuts down matchMaker when the game port is already in use", async () => {
    const blocker = createServer();
    await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", resolve));
    const occupiedPort = (blocker.address() as AddressInfo).port;

    try {
      const host = createHost({ port: occupiedPort });
      await expect(host.start()).rejects.toThrow(/EADDRINUSE/);
      expect(matchMaker.state).toBe(matchMaker.MatchMakerState.SHUTTING_DOWN);
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });

  it("closes idle keep-alive HTTP connections when close() runs", async () => {
    const host = createHost();
    host.defineRoom("keepalive_room", TestMatchRoom);
    const { port } = await host.start();

    const agent = new Agent({ keepAlive: true });
    let socketClosed = false;

    try {
      await new Promise<void>((resolve, reject) => {
        const req = httpRequest(
          {
            host: "127.0.0.1",
            port,
            path: "/matchmake/create/keepalive_room",
            method: "POST",
            headers: { "content-type": "application/json", connection: "keep-alive" },
            agent,
          },
          (res) => {
            res.socket.once("close", () => {
              socketClosed = true;
            });
            res.resume();
            res.once("end", resolve);
          },
        );
        req.once("error", reject);
        req.end("{}");
      });

      await host.close();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(socketClosed).toBe(true);
    } finally {
      agent.destroy();
    }
  });

  it("waits for an in-flight onCreate() during graceful drain and locks the room once created", async () => {
    let releaseCreate!: () => void;
    let createStarted!: () => void;
    const createStartedPromise = new Promise<void>((resolve) => {
      createStarted = resolve;
    });

    class SlowCreateRoom extends Room {
      override autoDispose = false;

      override async onCreate(): Promise<void> {
        createStarted();
        await new Promise<void>((resolve) => {
          releaseCreate = resolve;
        });
      }
    }

    const host = createHost();
    host.defineRoom("slow_create_room", SlowCreateRoom);
    const { port } = await host.start();

    const createPromise = postMatchmake(port, "create", "slow_create_room");
    await createStartedPromise;

    let drainResolved = false;
    const drainPromise = host.beginGracefulDrain(new AbortController().signal).then(() => {
      drainResolved = true;
    });

    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(drainResolved).toBe(false);

    releaseCreate();
    const created = await createPromise;
    expect(created.status).toBe(200);

    const room = matchMaker.getLocalRoomById(String(created.payload.roomId));
    expect(room?.locked).toBe(true);
    expect(drainResolved).toBe(false);

    await room?.disconnect();
    await drainPromise;
    expect(drainResolved).toBe(true);
  });

  it("rejects defineRoom() calls after close()", async () => {
    const host = createHost();
    await host.close();

    expect(() => host.defineRoom("late_room", TestMatchRoom)).toThrow(
      "Cannot define rooms on a closed GameServerHost",
    );
  });
});
