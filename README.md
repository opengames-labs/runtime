# OpenGames Runtime

OpenGames Runtime: Node.js/Colyseus authoritative game server and plugin loader (`ghcr.io/opengames-labs/runtime`).

Licensed under **AGPL-3.0**.

## Project Structure

```text
runtime/
  .env.example              # Local development environment defaults (copy to .env)
  Containerfile             # Multi-stage non-root OCI image (read-only rootfs compatible)
  src/
    index.ts                # Process entrypoint & graceful SIGINT/SIGTERM drain handler
    config/                 # Zod-validated env config injected via DI (loadConfig)
    runtime/                # Composition root, Pino logger, canonical error handler, lifecycle
    shared/                 # Cross-feature infrastructure (valkey/)
    features/               # Vertical slices for Runtime modules (co-located *.test.ts)
      health/               # GET /healthz & GET /readyz probes on PORT (6491)
      registry/             # Valkey runtime process endpoint registration & heartbeat
      game-server/          # Colyseus multi-room authoritative host on GAME_PORT (6492)
      plugins/              # Dynamic game plugin loader & authenticated App Runtime API client
```

### Architecture & Conventions

- **Dual-port separation:**
  - **Fastify HTTP server (`PORT=6491`):** Serves `/healthz`, `/readyz`, and future runtime HTTP routes without sharing an `http.Server` listener with Colyseus.
  - **Colyseus game transport (`GAME_PORT=6492`):** Dedicated port for Colyseus matchmaking and proxied gameplay WebSockets, backed by Valkey (`og:rooms:*`).
- **Valkey coordination:**
  - `og:rooms:*`: Colyseus Presence and Room Driver keys and pub/sub channels for cross-replica room discovery.
  - `og:routing:runtime:<processId>`: Self-registered internal endpoint (`30s` TTL, refreshed every `10s`, deleted on shutdown) storing `{ processId, endpoint, loadedDigests, draining, activeRooms, updatedAt }`.
- Configuration lives in `src/config/` and is validated once via Zod (`ConfigError` reports exact environment variable names) and injected explicitly via typed options rather than read globally.
- Unit tests are co-located beside the code they verify (`*.test.ts`).
- Cross-repository contracts (including canonical error codes, `OpenGamesError`, error envelopes, and health/readiness schemas) live in `@opengames-labs/protocol` (`opengames-labs/sdk`).
- Runtime never connects directly to PostgreSQL, S3, or external catalog hosts. Downloaded server plugin bundles live only in an ephemeral writable volume (`PLUGIN_CACHE_DIR`).

## Game Plugin Loading

On startup the Runtime fetches the active installed games from App's authenticated internal Runtime API (`RUNTIME_API_BASE_URL` + `RUNTIME_API_TOKEN`) and dynamically loads their server bundles:

1. `GET /internal/runtime/v1/games` lists active game versions with their SHA-256 bundle digest and SDK API major.
2. Entries whose `sdkApiMajor` does not match the Runtime's supported `@opengames-labs/server-sdk` major are rejected before any download.
3. Each bundle is streamed into `PLUGIN_CACHE_DIR` (named `<sha256>.mjs`) while being hashed; a SHA-256 mismatch rejects the game before the module is ever imported. Previously cached bundles are re-hashed before reuse.
4. The module's default export is structurally validated against the `@opengames-labs/server-sdk` v1 plugin contract (`sdkApiMajor`, `registerRooms(context)`), then its room factories are registered with the game server host.
5. Loaded digests are advertised in the Valkey registry entry (`loadedDigests`); rejected games are isolated and logged with a classified reason (`UNSUPPORTED_SDK_MAJOR`, `DIGEST_MISMATCH`, `DOWNLOAD_FAILED`, `IMPORT_FAILED`, `INVALID_PLUGIN`, `REGISTER_FAILED`).

Plugins receive a context containing their game identity and Runtime API credentials, which they use with `@opengames-labs/server-sdk`'s `createRuntimeApiClient` to persist match snapshots, match results, and singleplayer saves. There is no hot reload: activating a new game version requires a controlled drain/restart of Runtime pods.

If the Runtime API is unreachable at startup, startup fails fast (the Runtime would otherwise advertise an empty game set). Individual broken games never block the others.

## Local Development

Reuse the local Valkey instance from `opengames-labs/app`'s `compose.yaml` (`redis://localhost:6379`) so App and Runtime share the same coordination backend locally:

```sh
cp .env.example .env        # Local dev defaults matching app's compose.yaml Valkey (:6379)
pnpm install --frozen-lockfile
pnpm dev                    # Run Runtime with tsx watch (HTTP :6491, Colyseus :6492)
```

## Prerequisites

- Node.js `>= 26`
- `pnpm@12.26.0`

## Commands

```sh
pnpm install --frozen-lockfile
pnpm dev              # Run Runtime in watch mode (tsx watch)
pnpm build            # Compile strict ESM TypeScript into dist/
pnpm start            # Run built server (node dist/index.js)
pnpm typecheck        # Strict TypeScript checks (tsc --noEmit)
pnpm lint             # Biome lint
pnpm format:check     # Biome format verification
pnpm check              # Combined Biome lint + format + import sorting
pnpm test               # Run Vitest suite
pnpm version:bump patch # Bump package version (patch | minor | major | X.Y.Z)
```

## Lifecycle & Shutdown Timing

Runtime transitions monotonically through `starting -> ready -> draining -> stopping -> stopped`:

- `/healthz` returns `200` while the process is alive (`starting`, `ready`, `draining`, `stopping`).
- `/readyz` returns `200` only while `ready` (and dependency probes pass), flipping immediately to `503` on drain so no new rooms are scheduled.
- `DRAIN_TIMEOUT_MS` (default: `300000` / 5 minutes): graceful drain budget where active matches can finish naturally or players can pause and reconnect on another runtime.
- `FORCE_DRAIN_TIMEOUT_MS` (default: `60000` / 60 seconds): forced stop/drain budget applied if graceful drain expires, used to terminate remaining rooms and flush final snapshots before exiting.
- Orchestrator grace periods (such as Kubernetes `terminationGracePeriodSeconds`) must exceed `DRAIN_TIMEOUT_MS + FORCE_DRAIN_TIMEOUT_MS` so force drain can flush snapshots before `SIGKILL`.
- Duplicate `SIGINT`/`SIGTERM` signals received while draining or stopping are ignored until the active shutdown completes.

## Container

Compatible with `runAsNonRoot: true`, `readOnlyRootFilesystem: true`, `allowPrivilegeEscalation: false`, and `capabilities.drop: ["ALL"]` (writable `/tmp` and plugin cache directory supplied via mounted volumes only):

```sh
docker build -f Containerfile -t opengames-runtime .
docker run --rm -p 6491:6491 -p 6492:6492 \
  -e VALKEY_URL=redis://host.docker.internal:6379 \
  -e INTERNAL_ENDPOINT=http://127.0.0.1:6492 \
  --read-only \
  --tmpfs /tmp:rw,noexec,nosuid \
  --tmpfs /var/cache/opengames-runtime:rw,noexec,nosuid,mode=1777 \
  --cap-drop=ALL \
  --security-opt=no-new-privileges:true \
  opengames-runtime
```
