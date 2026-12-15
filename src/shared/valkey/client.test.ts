import { describe, expect, it, vi } from "vitest";
import { createValkeyConnection, type ValkeyClientLike } from "./client.ts";

function createFakeClient(overrides: Partial<ValkeyClientLike> = {}): ValkeyClientLike {
  return {
    status: "ready",
    connect: vi.fn(async () => {}),
    ping: vi.fn(async () => "PONG"),
    quit: vi.fn(async () => "OK"),
    disconnect: vi.fn(),
    ...overrides,
  };
}

describe("createValkeyConnection", () => {
  it("connects only when client status is wait", async () => {
    const waitingClient = createFakeClient({ status: "wait" });
    const waitingConn = createValkeyConnection(waitingClient);
    await waitingConn.connect();
    expect(waitingClient.connect).toHaveBeenCalledTimes(1);

    const readyClient = createFakeClient({ status: "ready" });
    const readyConn = createValkeyConnection(readyClient);
    await readyConn.connect();
    expect(readyClient.connect).not.toHaveBeenCalled();
  });

  it("returns true from checkHealth when ping responds with PONG", async () => {
    const conn = createValkeyConnection(createFakeClient());
    expect(await conn.checkHealth()).toBe(true);
  });

  it("returns false from checkHealth when ping throws or times out", async () => {
    const failingConn = createValkeyConnection(
      createFakeClient({
        ping: vi.fn(async () => {
          throw new Error("ECONNREFUSED");
        }),
      }),
    );
    expect(await failingConn.checkHealth()).toBe(false);

    const hangingConn = createValkeyConnection(
      createFakeClient({
        ping: vi.fn(() => new Promise<string>(() => {})),
      }),
      { healthCheckTimeoutMs: 20 },
    );
    expect(await hangingConn.checkHealth()).toBe(false);
  });

  it("disconnects immediately when closing an unconnected client", async () => {
    const client = createFakeClient({ status: "wait" });
    const conn = createValkeyConnection(client);

    await conn.close();

    expect(client.disconnect).toHaveBeenCalledTimes(1);
    expect(client.quit).not.toHaveBeenCalled();
  });

  it("falls back to disconnect when quit fails", async () => {
    const client = createFakeClient({
      status: "ready",
      quit: vi.fn(async () => {
        throw new Error("socket closed");
      }),
    });
    const conn = createValkeyConnection(client);

    await conn.close();

    expect(client.quit).toHaveBeenCalledTimes(1);
    expect(client.disconnect).toHaveBeenCalledTimes(1);
  });

  it("is a no-op when already ended", async () => {
    const client = createFakeClient({ status: "end" });
    const conn = createValkeyConnection(client);

    await conn.close();

    expect(client.quit).not.toHaveBeenCalled();
    expect(client.disconnect).not.toHaveBeenCalled();
  });
});
