import type { ServerRow } from "../../shared/db.ts";
import type { StorageDriver } from "./contracts.ts";
import { hetznerVolumeStorage } from "./hetzner-volume.ts";
import { localDirectoryStorage } from "./local-directory.ts";

/** In order of preference: a server gets the first driver that supports it.
 * The server's own disk works everywhere, so it comes last. */
const drivers: StorageDriver[] = [hetznerVolumeStorage, localDirectoryStorage];

export function requireStorageDriver(id: string): StorageDriver {
  const driver = drivers.find((candidate) => candidate.id === id);
  if (!driver) throw new Error(`Unknown storage driver: ${id || "(empty)"}`);
  return driver;
}

/** The driver for a new volume on a server: the requested one, or the best the
 * server supports. */
export function storageDriverFor(server: ServerRow, requestedId?: string): StorageDriver {
  if (!requestedId) return drivers.find((driver) => driver.supports(server))!;
  const driver = requireStorageDriver(requestedId);
  if (!driver.supports(server)) throw new Error(`${driver.name} storage (${driver.id}) is not available on server ${server.name}`);
  return driver;
}

export function storageDrivers(): readonly StorageDriver[] {
  return drivers;
}

export { isAttachedTo } from "./contracts.ts";
export type { StorageDriver, StorageVolume } from "./contracts.ts";
