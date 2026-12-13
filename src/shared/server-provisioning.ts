import { isIPv4 } from "node:net";

export type ServerProvisioningPlan = {
  serverType: string;
  location: string;
  reason: string;
};

/** Stable resource identity used to bind browser approval to one exact
 * explicitly requested server (`ocd servers create`). Arrays keep the encoding
 * compact and deterministic. */
export function serverProvisioningResourceId(plan: ServerProvisioningPlan): string {
  return JSON.stringify([plan.serverType, plan.location, plan.reason]);
}

export function parseServerProvisioningResourceId(resourceId: string): ServerProvisioningPlan | null {
  try {
    const parsed = JSON.parse(resourceId) as unknown;
    if (!Array.isArray(parsed) || parsed.length !== 3) return null;
    const [serverType, location, reason] = parsed;
    if (
      typeof serverType !== "string" || !serverType ||
      typeof location !== "string" || !location ||
      typeof reason !== "string" || !reason
    ) return null;
    return { serverType, location, reason };
  } catch {
    return null;
  }
}

export type ServerAddPlan = { name: string; ipv4: string; routingAddress: string; sshHostKey: string };

/** Binds browser approval to one exact machine, its host key included. */
export function serverAddResourceId(plan: ServerAddPlan): string {
  return JSON.stringify([plan.name, plan.ipv4, plan.routingAddress, plan.sshHostKey]);
}

/** Validate a request to add a server. Also parses the approval's resource id,
 * so both sides reject the same input. */
export function parseServerAddPlan(input: unknown): ServerAddPlan | { error: string } {
  const plan = (input ?? {}) as Partial<Record<keyof ServerAddPlan, unknown>>;
  const { name, ipv4, routingAddress, sshHostKey } = plan;
  if (typeof name !== "string" || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(name)) return { error: "name may contain only lowercase letters, digits and hyphens" };
  if (typeof ipv4 !== "string" || !isIPv4(ipv4)) return { error: "ipv4 must be an IPv4 address" };
  if (typeof routingAddress !== "string" || !isRoutable(routingAddress)) {
    return { error: "routing address must be an IPv4 address the other servers can reach, outside 127.0.0.0/8 and 10.96.0.0/16" };
  }
  if (typeof sshHostKey !== "string" || !new RegExp(`^${ipv4.replaceAll(".", "\\.")} ssh-ed25519 [A-Za-z0-9+/=]+$`).test(sshHostKey)) {
    return { error: "sshHostKey must be the server's ed25519 key in known_hosts format" };
  }
  return { name, ipv4, routingAddress, sshHostKey };
}

export function parseServerAddResourceId(resourceId: string): ServerAddPlan | null {
  try {
    const [name, ipv4, routingAddress, sshHostKey] = JSON.parse(resourceId) as unknown[];
    const plan = parseServerAddPlan({ name, ipv4, routingAddress, sshHostKey });
    return "error" in plan ? null : plan;
  } catch {
    return null;
  }
}

/** 10.96.0.0/16 is OCD's virtual app addresses, which end on every host. */
function isRoutable(address: string): boolean {
  return isIPv4(address) && !/^(0\.|127\.|10\.96\.)/.test(address);
}
