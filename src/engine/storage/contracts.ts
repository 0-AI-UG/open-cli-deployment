import type { ServerRow } from "../../shared/db.ts";

export type StorageVolume = {
  id: string;
  name: string;
  sizeGb: number;
  location: string;
  /** Where the volume is attached, or null when it is detached. */
  attachment: VolumeAttachment | null;
  hostPath: string;
};

export type VolumeAttachment = {
  /** The OCD server, or null when the volume is attached to a machine OCD does
   * not manage. */
  serverId: number | null;
  /** Server name for messages. */
  label: string;
};

export function isAttachedTo(volume: StorageVolume, serverId: number): boolean {
  return volume.attachment?.serverId === serverId;
}

export interface StorageDriver {
  readonly id: string;
  readonly name: string;
  /** Whether volumes can move to another server. */
  readonly portable: boolean;
  /** Whether `list` knows every volume, including ones OCD lost track of. */
  readonly listable: boolean;
  /** Whether this driver can create volumes on the server. */
  supports(server: ServerRow): boolean;
  /** Why the volume cannot be attached to the server, or null when it can. */
  attachError(volume: StorageVolume, server: ServerRow): string | null;
  create(input: { server: ServerRow; name: string; sizeGb: number }): Promise<StorageVolume>;
  inspect(volumeId: string, server?: ServerRow): Promise<StorageVolume>;
  list(server?: ServerRow): Promise<StorageVolume[]>;
  attach(volumeId: string, server: ServerRow): Promise<void>;
  detach(volumeId: string, server?: ServerRow): Promise<void>;
  resize(volumeId: string, sizeGb: number, server?: ServerRow): Promise<void>;
  rename(volumeId: string, name: string, server?: ServerRow): Promise<void>;
  delete(volumeId: string, server?: ServerRow): Promise<void>;
  ensureMount(input: {
    server: ServerRow;
    volumeId: string;
    hostPath: string;
    blockName: string;
  }): Promise<void>;
  removeMount(input: {
    server: ServerRow;
    volumeId: string;
    hostPath: string;
    blockName: string;
  }): Promise<void>;
}
