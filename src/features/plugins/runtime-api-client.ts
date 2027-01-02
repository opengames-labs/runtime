import {
  apiErrorEnvelopeSchema,
  OpenGamesError,
  type RuntimeGameEntry,
  runtimeGamesResponseSchema,
} from "@opengames-labs/protocol";

const GAMES_PATH = "/internal/runtime/v1/games";
const BUNDLE_PATH_PREFIX = "/internal/runtime/v1/bundles/";
const DEFAULT_TIMEOUT_MS = 30_000;

/** Bundle discovery and download surface the plugin loader consumes. */
export interface PluginBundleSource {
  listActiveGames(signal?: AbortSignal): Promise<RuntimeGameEntry[]>;
  downloadServerBundle(
    entry: RuntimeGameEntry,
    signal?: AbortSignal,
  ): Promise<ReadableStream<Uint8Array>>;
}

export interface RuntimeApiClientOptions {
  /** App origin serving the internal Runtime API. */
  baseUrl: string;
  /** Shared Runtime API bearer token provisioned by App. */
  token: string;
  /** Runtime process id sent via `X-Runtime-Process-Id`. */
  processId: string;
  fetch?: typeof globalThis.fetch | undefined;
  /** Per-request timeout in milliseconds (default: 30000). */
  timeoutMs?: number | undefined;
}

async function toOpenGamesError(response: Response, path: string): Promise<OpenGamesError> {
  const body: unknown = await response.json().catch(() => null);
  const parsed = apiErrorEnvelopeSchema.safeParse(body);

  if (parsed.success) {
    return OpenGamesError.fromEnvelope(parsed.data, response.status);
  }

  const code = response.status >= 500 ? "SERVICE_UNAVAILABLE" : "BAD_REQUEST";
  return new OpenGamesError(
    code,
    `Runtime API request to ${path} failed with status ${response.status} and no error envelope.`,
  );
}

/**
 * Authenticated HTTP client for App's internal Runtime API. Discovers active
 * game versions and streams their verified server bundles without ever
 * touching the database or object storage directly.
 */
export class RuntimeApiClient implements PluginBundleSource {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly processId: string;
  private readonly doFetch: typeof globalThis.fetch;
  private readonly timeoutMs: number;

  constructor(options: RuntimeApiClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.token = options.token;
    this.processId = options.processId;
    this.doFetch = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  async listActiveGames(signal?: AbortSignal): Promise<RuntimeGameEntry[]> {
    const response = await this.send(GAMES_PATH, signal);
    const body: unknown = await response.json().catch(() => {
      throw new OpenGamesError("INTERNAL_ERROR", "Runtime API games response is not valid JSON.");
    });

    const parsed = runtimeGamesResponseSchema.safeParse(body);
    if (!parsed.success) {
      throw new OpenGamesError(
        "INTERNAL_ERROR",
        "Runtime API games response failed schema validation.",
        { details: { issues: parsed.error.issues } },
      );
    }

    return parsed.data.games;
  }

  async downloadServerBundle(
    entry: RuntimeGameEntry,
    signal?: AbortSignal,
  ): Promise<ReadableStream<Uint8Array>> {
    const path = this.resolveBundlePath(entry);
    const response = await this.send(path, signal);

    if (!response.body) {
      throw new OpenGamesError(
        "SERVICE_UNAVAILABLE",
        `Runtime API returned an empty bundle body for ${entry.sha256}.`,
      );
    }

    return response.body;
  }

  private resolveBundlePath(entry: RuntimeGameEntry): string {
    const expected = `${BUNDLE_PATH_PREFIX}${entry.sha256}`;
    if (entry.bundlePath !== expected) {
      throw new OpenGamesError(
        "BAD_REQUEST",
        `Refusing bundle path ${entry.bundlePath} for ${entry.sha256}: must be ${expected}.`,
        { details: { gameId: entry.gameId } },
      );
    }
    return entry.bundlePath;
  }

  private async send(path: string, signal?: AbortSignal): Promise<Response> {
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const requestSignal = signal ? AbortSignal.any([timeout, signal]) : timeout;

    let response: Response;
    try {
      response = await this.doFetch(`${this.baseUrl}${path}`, {
        method: "GET",
        headers: {
          authorization: `Bearer ${this.token}`,
          "x-runtime-process-id": this.processId,
        },
        signal: requestSignal,
      });
    } catch (error) {
      if (error instanceof DOMException && error.name === "TimeoutError") {
        throw new OpenGamesError(
          "REQUEST_TIMEOUT",
          `Runtime API request to ${path} timed out after ${this.timeoutMs}ms.`,
          { cause: error },
        );
      }
      throw new OpenGamesError("SERVICE_UNAVAILABLE", `Runtime API request to ${path} failed.`, {
        cause: error,
      });
    }

    if (!response.ok) {
      throw await toOpenGamesError(response, path);
    }

    return response;
  }
}
