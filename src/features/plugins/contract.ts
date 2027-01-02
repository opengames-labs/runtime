import { z } from "zod";
import type { RoomConstructor } from "../game-server/index.ts";

/**
 * Structural validation for the default export of a game server bundle.
 *
 * This mirrors the `@opengames-labs/server-sdk` v1 plugin contract
 * (`definePlugin`). The Runtime intentionally re-validates the export instead
 * of trusting the SDK the bundle was built with: the loader is the trust
 * boundary and must never import or register rooms from a module whose export
 * does not match the contract it supports.
 */

export const roomNameSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(
    /^[a-zA-Z0-9][a-zA-Z0-9:_-]*$/,
    "Must start with an alphanumeric character and contain only letters, digits, ':', '_', or '-'",
  );

const roomClassSchema = z.custom<RoomConstructor>(
  (value) => typeof value === "function",
  "Must be a room class (constructor function)",
);

export const roomRegistrationSchema = z.object({
  roomClass: roomClassSchema,
  defaultOptions: z.record(z.string(), z.unknown()).optional(),
});

export type RoomRegistrationExport = z.infer<typeof roomRegistrationSchema>;

export const pluginRoomsResultSchema = z
  .object({
    rooms: z.record(roomNameSchema, roomRegistrationSchema),
  })
  .refine((value) => Object.keys(value.rooms).length > 0, "Plugin must register at least one room");

export type PluginRoomsResult = z.infer<typeof pluginRoomsResultSchema>;

const registerRoomsSchema = z.custom<(context: PluginContext) => unknown>(
  (value) => typeof value === "function",
  "Must be a function",
);

export const gameServerPluginExportSchema = z.object({
  sdkApiMajor: z.int().positive(),
  registerRooms: registerRoomsSchema,
});

export type GameServerPluginExport = z.infer<typeof gameServerPluginExportSchema>;

/** Runtime API credentials the host hands to each plugin's `registerRooms`. */
export interface PluginRuntimeApiConfig {
  readonly baseUrl: string;
  readonly token: string;
  readonly processId: string;
}

/** Game identity bound to exactly one installed bundle digest. */
export interface PluginGameContext {
  readonly sourceId: string;
  readonly gameId: string;
  readonly version: string;
  readonly sha256: string;
  readonly sdkApiMajor: number;
}

/** Context passed into a plugin's `registerRooms(context)`. */
export interface PluginContext {
  readonly game: PluginGameContext;
  readonly runtimeApi: PluginRuntimeApiConfig;
}
