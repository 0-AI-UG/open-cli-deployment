import { hetznerApi } from "./api.ts";
import * as db from "../../shared/db.ts";

function log(context: string, ...args: unknown[]) {
  console.log(`[${new Date().toISOString()}] [hetzner:${context}]`, ...args);
}

const NETWORK_NAME = "ocd-net";
const NETWORK_IP_RANGE = "10.0.0.0/16";
const SUBNET_IP_RANGE = "10.0.0.0/24";
const NETWORK_ZONE = "eu-central";

type HetznerNetwork = {
  id: number;
  name: string;
  ip_range: string;
  subnets?: Array<{
    type: string;
    ip_range: string;
    network_zone: string;
  }>;
  servers?: number[];
};

type WithNetwork = { network: HetznerNetwork };

/**
 * Ensure the shared `ocd-net` private network exists. Idempotent — returns
 * the network id whether it already existed or was just created. The network
 * has a single /24 subnet in the `eu-central` zone, which covers every
 * Hetzner Cloud location we use today (nbg1, fsn1, hel1). Additional zones
 * would need their own subnet via `add_subnet` — out of scope for now.
 */
export async function ensureNetwork(): Promise<{ id: number; ipRange: string }> {
  const list = (await hetznerApi(
    `/networks?name=${encodeURIComponent(NETWORK_NAME)}`,
  )) as unknown as { networks: HetznerNetwork[] };

  if (list.networks && list.networks.length > 0) {
    const net = list.networks[0];
    log("network", `Using existing network: id=${net.id} range=${net.ip_range}`);
    return { id: net.id, ipRange: net.ip_range };
  }

  log("network", `Creating private network ${NETWORK_NAME} (${NETWORK_IP_RANGE})...`);
  const data = (await hetznerApi("/networks", {
    method: "POST",
    body: JSON.stringify({
      name: NETWORK_NAME,
      ip_range: NETWORK_IP_RANGE,
      subnets: [
        {
          type: "cloud",
          ip_range: SUBNET_IP_RANGE,
          network_zone: NETWORK_ZONE,
        },
      ],
      labels: { managed_by: "open-cli-deployment" },
    }),
  })) as unknown as WithNetwork;
  log("network", `Network created: id=${data.network.id}`);
  return { id: data.network.id, ipRange: data.network.ip_range };
}

/** The network id, remembered in the `network_id` setting. */
export async function ensureNetworkId(): Promise<number> {
  const stored = Number(db.getSettings().network_id);
  if (stored) return stored;
  const { id } = await ensureNetwork();
  db.saveSetting("network_id", String(id));
  return id;
}
