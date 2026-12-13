import * as db from "../../shared/db.ts";
import { hetzner } from "../hetzner/index.ts";
import { ensureVolumeBindMount, removeVolumeBindMount } from "../hetzner/host-mounts.ts";
import type { VolumeInfo } from "../hetzner/types.ts";
import type { StorageDriver, StorageVolume } from "./contracts.ts";

/** Translates Hetzner's server id into the OCD server, so no caller has to. */
function toStorageVolume(volume: VolumeInfo): StorageVolume {
  const server = volume.serverId ? db.getServerByProviderId(volume.serverId) : null;
  return {
    id: volume.providerId,
    name: volume.name,
    sizeGb: volume.sizeGb,
    location: volume.location,
    attachment: volume.serverId
      ? { serverId: server?.id ?? null, label: server?.name ?? `Hetzner server ${volume.serverId}` }
      : null,
    hostPath: `/mnt/vol-${volume.providerId}`,
  };
}

export const hetznerVolumeStorage: StorageDriver = {
  id: "hetzner-block",
  name: "Hetzner volume",
  portable: true,
  listable: true,

  supports: (server) => !!server.provider_id,

  attachError(volume, server) {
    if (!server.provider_id) return `Hetzner volumes only attach to Hetzner servers, and ${server.name} is not one`;
    if (volume.location && volume.location !== server.location) {
      return `volume is in ${volume.location} but server is in ${server.location}`;
    }
    return null;
  },

  async create({ server, name, sizeGb }) {
    const volume = await hetzner.volumes.create({
      name,
      sizeGb,
      serverId: server.provider_id,
      location: server.location,
    });
    return {
      id: volume.providerId,
      name,
      sizeGb,
      location: server.location,
      attachment: { serverId: server.id, label: server.name },
      hostPath: `/mnt/${name}`,
    };
  },
  async inspect(volumeId) {
    return toStorageVolume(await hetzner.volumes.get(volumeId));
  },
  async list() {
    return (await hetzner.volumes.list()).map(toStorageVolume);
  },
  async attach(volumeId, server) {
    await hetzner.volumes.attach(volumeId, server.provider_id);
  },
  async detach(volumeId) {
    await hetzner.volumes.detach(volumeId);
  },
  async resize(volumeId, sizeGb) {
    await hetzner.volumes.resize(volumeId, sizeGb);
  },
  async rename(volumeId, name) {
    await hetzner.volumes.rename(volumeId, name);
  },
  async delete(volumeId) {
    await hetzner.volumes.delete(volumeId);
  },
  async ensureMount({ server, volumeId, hostPath, blockName }) {
    // Hetzner block devices can take a moment to appear after attachment.
    await Bun.sleep(3000);
    await ensureVolumeBindMount({
      serverIp: server.ipv4,
      hostKey: server.ssh_host_key || undefined,
      hetznerVolumeId: volumeId,
      hostMountPath: hostPath,
      blockName,
    });
  },
  async removeMount({ server, hostPath, blockName }) {
    await removeVolumeBindMount({
      serverIp: server.ipv4,
      hostKey: server.ssh_host_key || undefined,
      hostMountPath: hostPath,
      blockName,
    });
  },
};
