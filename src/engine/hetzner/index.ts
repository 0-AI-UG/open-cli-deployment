// Hetzner Cloud, the one provider OCD can rent servers and volumes from. Only
// server creation and deletion, the Hetzner volume driver, pricing, automatic
// DNS records and the API-token setting may use this module; see
// src/engine/host-seam.test.ts.
import { hetznerApi } from "./api.ts";
import {
  createServer,
  getHetznerServer,
  waitForServerRunning,
  deleteHetznerServer,
  listHetznerServers,
  type HetznerServer,
} from "./servers.ts";
import {
  createVolume,
  detachVolume,
  attachVolume,
  resizeVolume,
  renameVolume,
  deleteVolume,
} from "./volumes.ts";
import { ensureNetworkId } from "./networks.ts";
import { getOrCreateLocalKeyPair } from "../host/ssh.ts";
import { validateHetznerToken } from "../../shared/validate.ts";
import type { CloudServer, VolumeInfo } from "./types.ts";

/** hc-utils configures the private network interface and mounts attached
 * volumes. Everything else is set up over SSH, as on any other server. */
const USER_DATA = `#!/bin/bash
export DEBIAN_FRONTEND=noninteractive
apt-get -o DPkg::Lock::Timeout=300 update -qq
apt-get -o DPkg::Lock::Timeout=300 install -y -qq hc-utils
`;

function toCloudServer(server: HetznerServer): CloudServer {
  return {
    providerId: String(server.id),
    name: server.name,
    ipv4: server.public_net.ipv4.ip,
    ipv6: server.public_net.ipv6.ip || "",
    routingAddress: server.private_net?.[0]?.ip ?? "",
    status: server.status,
  };
}

export const hetzner = {
  validateToken(token: string) {
    return validateHetznerToken(token);
  },

  async verifyToken(token: string) {
    const res = await fetch("https://api.hetzner.cloud/v1/server_types?per_page=1", {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (res.ok) return;
    if (res.status === 401) throw new Error("Invalid Hetzner API token");
    throw new Error(`Hetzner API error (${res.status})`);
  },

  async ensureSshKey(name: string, publicKey: string) {
    const existing = (await hetznerApi(
      `/ssh_keys?name=${name}`,
    )) as unknown as {
      ssh_keys: Array<{
        id: number;
        name: string;
        public_key: string;
      }>;
    };
    if (existing.ssh_keys.length > 0) {
      const remote = existing.ssh_keys[0];
      const remoteFp = remote.public_key?.trim().split(/\s+/).slice(0, 2).join(" ");
      const localFp = publicKey.trim().split(/\s+/).slice(0, 2).join(" ");
      if (remoteFp === localFp) {
        return { id: String(remote.id), name: remote.name };
      }
      // Local key differs — replace
      await hetznerApi(`/ssh_keys/${remote.id}`, { method: "DELETE" });
    }
    const data = (await hetznerApi("/ssh_keys", {
      method: "POST",
      body: JSON.stringify({ name, public_key: publicKey }),
    })) as unknown as { ssh_key: { id: number; name: string } };
    return { id: String(data.ssh_key.id), name: data.ssh_key.name };
  },

  async createServer(opts: {
    name: string;
    serverType: string;
    location: string;
    sshKeyName: string;
  }): Promise<CloudServer> {
    return toCloudServer(await createServer({
      name: opts.name,
      server_type: opts.serverType,
      location: opts.location,
      ssh_key_name: opts.sshKeyName,
      network_id: await ensureNetworkId(),
      user_data: USER_DATA,
    }));
  },

  async getServer(providerId: string): Promise<CloudServer> {
    return toCloudServer(await getHetznerServer(providerId));
  },

  async waitForRunning(providerId: string, onStatus?: (msg: string) => void) {
    await waitForServerRunning(providerId, onStatus);
  },

  async deleteServer(providerId: string) {
    await deleteHetznerServer(providerId);
  },

  async listServers(): Promise<CloudServer[]> {
    return (await listHetznerServers()).map(toCloudServer);
  },

  volumes: {
    async create(opts: {
      name: string;
      sizeGb: number;
      serverId: string;
      location: string;
    }) {
      const v = await createVolume({
        name: opts.name,
        size: opts.sizeGb,
        server_id: parseInt(opts.serverId, 10),
        location: opts.location,
      });
      return { providerId: String(v.id), linuxDevice: v.linux_device };
    },
    async get(volumeId: string): Promise<VolumeInfo> {
      const data = await hetznerApi(`/volumes/${volumeId}`) as any;
      const v = data.volume;
      return {
        providerId: String(v.id),
        name: v.name,
        sizeGb: v.size,
        location: v.location?.name ?? "",
        serverId: v.server ? String(v.server) : null,
      };
    },
    async list(): Promise<VolumeInfo[]> {
      const data = await hetznerApi("/volumes?label_selector=managed_by%3Dopen-cli-deployment&per_page=50") as any;
      return (data.volumes ?? []).map((v: any) => ({
        providerId: String(v.id),
        name: v.name,
        sizeGb: v.size,
        location: v.location?.name ?? "",
        serverId: v.server ? String(v.server) : null,
      }));
    },
    async attach(volumeId: string, serverId: string) {
      await attachVolume(volumeId, parseInt(serverId, 10));
    },
    async detach(volumeId: string) {
      await detachVolume(volumeId);
    },
    async resize(volumeId: string, sizeGb: number) {
      await resizeVolume(volumeId, sizeGb);
    },
    async rename(volumeId: string, name: string) {
      await renameVolume(volumeId, name);
    },
    async delete(volumeId: string) {
      await deleteVolume(volumeId);
    },
  },

  async getPricing() {
    try {
      const data = await hetznerApi("/pricing");
      const pricing = data.pricing as any;
      const servers: Record<string, number> = {};
      for (const st of pricing?.server_types ?? []) {
        for (const price of st.prices ?? []) {
          const key = `${st.name}|${price.location}`;
          servers[key] = parseFloat(price.price_monthly?.gross ?? "0");
        }
      }
      const volGross = parseFloat(pricing?.volume?.price_per_gb_month?.gross ?? "");
      const volumePerGbMonth = isNaN(volGross) ? null : volGross;
      return { currency: "EUR", servers, volumePerGbMonth };
    } catch {
      return null;
    }
  },
};

export type Hetzner = typeof hetzner;

/** Create a server OCD can log in to, attached to the private network. */
export async function createHetznerServer(
  opts: { name: string; serverType: string; location: string },
): Promise<CloudServer> {
  const { publicKey } = await getOrCreateLocalKeyPair();
  const sshKey = await hetzner.ensureSshKey("open-cli-deployment", publicKey);
  return hetzner.createServer({ ...opts, sshKeyName: sshKey.name });
}

/** Find a server OCD created by its name. */
export async function findHetznerServer(name: string): Promise<CloudServer | null> {
  return (await hetzner.listServers()).find((server) => server.name === name) ?? null;
}

export type { CloudServer, VolumeInfo } from "./types.ts";
