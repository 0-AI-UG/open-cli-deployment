import * as db from "../../shared/db.ts";
import type { ServerRow } from "../../shared/db.ts";
import { ensureOcdNetwork } from "../../shared/remote/index.ts";
import { syncHostFirewalls } from "../host-firewalls.ts";
import { probeHost } from "../host/probe.ts";
import { setUpHost } from "../host/setup.ts";
import type { Step } from "../types.ts";

// Shared by every operation that brings a server into the fleet. They start
// from a server row that answers SSH with a pinned host key, and do not know
// where the server came from.

function serverFrom(prior: Record<string, unknown>): ServerRow {
  const { serverId } = prior["insert_server_row"] as { serverId: number };
  const server = db.getServer(serverId);
  if (!server) throw new Error("Server row disappeared during setup");
  return server;
}

const setUp: Step<any, { ok: true }> = {
  name: "set_up_host",
  label: "Install Docker and harden the server",
  async run(ctx, prior) {
    const server = serverFrom(prior);
    await setUpHost(server, (line) => ctx.log(line));
    await ensureOcdNetwork(server.ipv4, server.ssh_host_key || undefined);
    const problem = await probeHost(server);
    if (problem) throw new Error(`${server.name} is not usable: ${problem}`);
    return { ok: true };
  },
};

/** Also opens the rest of the fleet to the new server. */
const applyFirewall: Step<any, { ok: true }> = {
  name: "apply_firewall",
  label: "Apply the host firewall",
  async run(_ctx, prior) {
    await syncHostFirewalls({ requiredServerIds: [serverFrom(prior).id] });
    return { ok: true };
  },
};

const markReady: Step<any, { serverId: number }> = {
  name: "mark_ready",
  label: "Mark ready",
  async run(ctx, prior) {
    const server = serverFrom(prior);
    db.updateServerStatus(server.id, "ready");
    ctx.log(`Server ${server.name} ready`);
    return { serverId: server.id };
  },
};

export const hostSteps = [setUp, applyFirewall, markReady];
