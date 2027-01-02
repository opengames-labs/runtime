import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { RuntimeGameEntry } from "@opengames-labs/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { RuntimeApiClient } from "./runtime-api-client.ts";

const TOKEN = "t".repeat(32);
const PROCESS_ID = "proc_1";
const VALID_SHA256 = "a".repeat(64);

interface RecordedRequest {
  method: string;
  url: string;
  headers: IncomingMessage["headers"];
}

interface TestServer {
  url: string;
  requests: RecordedRequest[];
}

const servers: Server[] = [];

async function startServer(
  handler: (request: RecordedRequest, response: ServerResponse) => void,
): Promise<TestServer> {
  const requests: RecordedRequest[] = [];
  const server = createServer((request, response) => {
    const record: RecordedRequest = {
      method: request.method ?? "",
      url: request.url ?? "",
      headers: request.headers,
    };
    requests.push(record);
    handler(record, response);
  });

  servers.push(server);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });

  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests };
}

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop();
    if (server) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
  }
});

function entry(overrides: Partial<RuntimeGameEntry> = {}): RuntimeGameEntry {
  return {
    sourceId: "cat-official",
    gameId: "grid-duel",
    version: "1.2.0",
    sha256: VALID_SHA256,
    sdkApiMajor: 1,
    bundlePath: `/internal/runtime/v1/bundles/${VALID_SHA256}`,
    ...overrides,
  };
}

const gamesBody = {
  games: [
    {
      sourceId: "cat-official",
      gameId: "grid-duel",
      version: "1.2.0",
      sha256: VALID_SHA256,
      sdkApiMajor: 1,
      bundlePath: `/internal/runtime/v1/bundles/${VALID_SHA256}`,
    },
  ],
};

function createClient(
  baseUrl: string,
  overrides: Partial<ConstructorParameters<typeof RuntimeApiClient>[0]> = {},
) {
  return new RuntimeApiClient({
    baseUrl,
    token: TOKEN,
    processId: PROCESS_ID,
    timeoutMs: 5_000,
    ...overrides,
  });
}

describe("RuntimeApiClient", () => {
  it("lists active games with Runtime API auth headers", async () => {
    const server = await startServer((_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(gamesBody));
    });

    const games = await createClient(server.url).listActiveGames();

    expect(games).toEqual(gamesBody.games);
    const request = server.requests[0];
    expect(request?.method).toBe("GET");
    expect(request?.url).toBe("/internal/runtime/v1/games");
    expect(request?.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(request?.headers["x-runtime-process-id"]).toBe(PROCESS_ID);
  });

  it("streams server bundles from the declared bundle path", async () => {
    const bundle = "export default { sdkApiMajor: 1, registerRooms: () => ({ rooms: {} }) };";
    const server = await startServer((_request, response) => {
      response.writeHead(200, { "content-type": "text/javascript; charset=utf-8" });
      response.end(bundle);
    });

    const stream = await createClient(server.url).downloadServerBundle(entry());
    const chunks: Uint8Array[] = [];
    const reader = stream.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      chunks.push(value);
    }

    expect(Buffer.concat(chunks).toString("utf8")).toBe(bundle);
    expect(server.requests[0]?.url).toBe(`/internal/runtime/v1/bundles/${VALID_SHA256}`);
  });

  it("refuses bundle paths that do not reference the entry digest", async () => {
    const server = await startServer((_request, response) => {
      response.writeHead(200);
      response.end("export default {}");
    });

    await expect(
      createClient(server.url).downloadServerBundle(
        entry({ bundlePath: "/internal/runtime/v1/admin/dump" }),
      ),
    ).rejects.toMatchObject({ name: "OpenGamesError", code: "BAD_REQUEST", statusCode: 400 });
    expect(server.requests).toHaveLength(0);
  });

  it("maps canonical error envelopes to OpenGamesError", async () => {
    const server = await startServer((_request, response) => {
      response.writeHead(401, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          error: { code: "RUNTIME_AUTH_INVALID", message: "Invalid Runtime API credentials." },
        }),
      );
    });

    await expect(createClient(server.url).listActiveGames()).rejects.toMatchObject({
      name: "OpenGamesError",
      code: "RUNTIME_AUTH_INVALID",
      statusCode: 401,
    });
  });

  it("rejects games responses that fail schema validation", async () => {
    const server = await startServer((_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ games: [{ gameId: "grid-duel" }] }));
    });

    await expect(createClient(server.url).listActiveGames()).rejects.toMatchObject({
      name: "OpenGamesError",
      code: "INTERNAL_ERROR",
      statusCode: 500,
    });
  });

  it("maps non-envelope upstream failures", async () => {
    const badGateway = await startServer((_request, response) => {
      response.writeHead(502, { "content-type": "text/plain" });
      response.end("bad gateway");
    });
    await expect(createClient(badGateway.url).listActiveGames()).rejects.toMatchObject({
      name: "OpenGamesError",
      code: "SERVICE_UNAVAILABLE",
      statusCode: 503,
    });

    const notFound = await startServer((_request, response) => {
      response.writeHead(404, { "content-type": "text/plain" });
      response.end("missing");
    });
    await expect(createClient(notFound.url).downloadServerBundle(entry())).rejects.toMatchObject({
      name: "OpenGamesError",
      code: "BAD_REQUEST",
      statusCode: 400,
    });
  });

  it("wraps network failures as SERVICE_UNAVAILABLE", async () => {
    const server = await startServer(() => {
      // Intentionally unused: the client targets the server after it closed.
    });
    const url = server.url;
    await new Promise<void>((resolve) => {
      servers.pop()?.close(() => resolve());
    });

    await expect(createClient(url).listActiveGames()).rejects.toMatchObject({
      name: "OpenGamesError",
      code: "SERVICE_UNAVAILABLE",
      statusCode: 503,
    });
  });

  it("maps request timeouts to REQUEST_TIMEOUT", async () => {
    const server = await startServer(() => {
      // Never respond.
    });

    await expect(
      createClient(server.url, { timeoutMs: 150 }).listActiveGames(),
    ).rejects.toMatchObject({
      name: "OpenGamesError",
      code: "REQUEST_TIMEOUT",
      statusCode: 408,
    });
  });
});
