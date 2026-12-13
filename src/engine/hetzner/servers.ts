import { hetznerApi } from "./api.ts";
import { isNotFoundError } from "../../shared/errors.ts";

function log(context: string, ...args: unknown[]) {
  console.log(`[${new Date().toISOString()}] [hetzner:${context}]`, ...args);
}

export type HetznerServer = {
  id: number;
  status: string;
  public_net: { ipv4: { ip: string }; ipv6: { ip: string } };
  private_net?: Array<{ network: number; ip: string }>;
  name: string;
};
type WithServer = { server: HetznerServer };

export async function createServer(opts: {
  name: string;
  server_type: string;
  location: string;
  ssh_key_name: string;
  network_id: number;
  user_data: string;
}): Promise<HetznerServer> {
  const body: Record<string, unknown> = {
    name: opts.name,
    server_type: opts.server_type,
    location: opts.location,
    image: "docker-ce",
    ssh_keys: [opts.ssh_key_name],
    labels: { managed_by: "open-cli-deployment" },
    user_data: opts.user_data,
    // Attached at create time, so the private IPv4 is known from the start.
    networks: [opts.network_id],
  };
  const data = await hetznerApi("/servers", {
    method: "POST",
    body: JSON.stringify(body),
  }) as unknown as WithServer;
  return data.server;
}

export async function getHetznerServer(serverId: string): Promise<HetznerServer> {
  const data = await hetznerApi(`/servers/${serverId}`) as unknown as WithServer;
  return data.server;
}

/** Poll Hetzner API until server status is "running" (i.e. VM has booted). */
export async function waitForServerRunning(
  serverId: string | number,
  onStatus?: (msg: string) => void,
) {
  const maxAttempts = 90;
  const interval = 2_000; // 2s — Hetzner status transitions are fast
  log("wait-running", `Waiting for server ${serverId} to reach "running" status...`);
  for (let i = 0; i < maxAttempts; i++) {
    const server = await getHetznerServer(String(serverId));
    if (server.status === "running") {
      log("wait-running", `Server ${serverId} is running after ${i * 2}s`);
      onStatus?.("Server is running");
      return;
    }
    log("wait-running", `Server ${serverId} status: ${server.status} (attempt ${i + 1})`);
    onStatus?.(`Waiting for server to boot... (${server.status})`);
    await Bun.sleep(interval);
  }
  throw new Error("Server failed to boot — try creating a new server");
}

export async function deleteHetznerServer(serverId: string) {
  try {
    await hetznerApi(`/servers/${serverId}`, { method: "DELETE" });
  } catch (error) {
    if (!isNotFoundError(error)) throw error;
  }
}

export async function listHetznerServers(): Promise<HetznerServer[]> {
  const data = await hetznerApi(
    "/servers?label_selector=managed_by%3Dopen-cli-deployment&per_page=50"
  ) as unknown as { servers: HetznerServer[] };
  return data.servers;
}
