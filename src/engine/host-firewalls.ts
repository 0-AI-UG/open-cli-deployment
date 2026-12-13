import * as db from "../shared/db.ts";
import type { ServerRow } from "../shared/db.ts";
import { parsePlacement } from "../shared/placement.ts";
import { publicPortRulesByServer } from "../shared/public-ports.ts";
import { applyHostFirewall, renderHostFirewall } from "./host/firewall.ts";

function log(...args: unknown[]): void {
  console.log(`[${new Date().toISOString()}] [host-firewall]`, ...args);
}

/** The ruleset every given server must hold. Apps listed in `excludeAppIds`
 * count as gone (a failed first deploy compensating). */
export function desiredHostFirewalls(servers: ServerRow[], excludeAppIds: number[] = []): Map<number, string> {
  const excluded = new Set(excludeAppIds);
  const publicPorts = publicPortRulesByServer(db.getApps()
    .filter((app) => !excluded.has(app.id))
    .map((app) => ({
      name: app.name,
      placement: parsePlacement(app.placement),
      public_ports: db.parseAppPublicPorts(app),
    })));
  const fleetAddresses = db.getServers().flatMap((server) => [server.ipv4, server.routing_address]);
  return new Map(servers.map((server) => [
    server.id,
    renderHostFirewall({ fleetAddresses, publicPorts: publicPorts.get(server.id) ?? [] }),
  ]));
}

/**
 * Make every ready server's firewall match the fleet and the declared public
 * ports. Servers are independent: an unreachable one is logged and repaired
 * by the next controller pass. Only a failure on a server in `requiredServerIds`
 * (default: all of them) is thrown, so an operation fails for its own servers
 * and not for an unrelated outage.
 */
export async function syncHostFirewalls(
  opts: { excludeAppIds?: number[]; requiredServerIds?: number[] } = {},
): Promise<void> {
  // One pass at a time: two passes staging on one server would cancel each
  // other's rollback timer.
  const run = queue.then(() => syncOnce(opts));
  queue = run.catch(() => {});
  return run;
}

let queue: Promise<void> = Promise.resolve();

async function syncOnce(opts: { excludeAppIds?: number[]; requiredServerIds?: number[] }): Promise<void> {
  const required = opts.requiredServerIds && new Set(opts.requiredServerIds);
  // A server being provisioned has its firewall applied by its own operation.
  const servers = db.getServers().filter((server) =>
    server.ipv4 && (server.status === "ready" || required?.has(server.id)));
  const failures: string[] = [];
  const rulesets = desiredHostFirewalls(servers, opts.excludeAppIds);
  await Promise.all(servers.map(async (server) => {
    try {
      const outcome = await applyHostFirewall(server, rulesets.get(server.id)!);
      if (outcome === "applied") log(`${server.name}: new rules applied`);
    } catch (error) {
      log(`${server.name}: ${error}`);
      if (!required || required.has(server.id)) {
        failures.push(`${server.name}: ${error instanceof Error ? error.message : error}`);
      }
    }
  }));
  if (failures.length > 0) throw new Error(`Host firewall: ${failures.join("; ")}`);
}
