import * as db from "../../shared/db.ts";
import type { ServerRow } from "../../shared/db.ts";
import { sshExec } from "../../shared/remote/index.ts";
import { hostSteps } from "./_hosts.ts";
import { registerOp } from "./registry.ts";
import type { ServerAddPlan } from "../../shared/server-provisioning.ts";
import type { OpKindDefinition, Step } from "../types.ts";

/** Add a server the operator already runs. The address, routing address and
 * host key come from the operator's own verified SSH session. */
type AddServerInput = ServerAddPlan;

const insertServerRow: Step<AddServerInput, { serverId: number }> = {
  name: "insert_server_row",
  label: "Connect to the server",
  async run(ctx) {
    const { name, ipv4, routingAddress, sshHostKey } = ctx.input;
    const existing = db.getServers().find((server) => server.ipv4 === ipv4);
    if (existing) {
      // Replay after a crash; the route rejects addresses already in use.
      if (existing.name === name && existing.status === "provisioning") return { serverId: existing.id };
      throw new Error(`${ipv4} is already server ${existing.name}`);
    }
    const probe = await sshExec(ipv4, "true", sshHostKey);
    if (probe.exitCode !== 0) throw new Error(`The panel cannot reach root@${ipv4} over SSH: ${probe.stderr.trim()}`);
    const server = db.insertServer({
      name, ipv4, ipv6: "", provider_id: "", type: "", location: "",
      status: "provisioning", routing_address: routingAddress,
    });
    db.updateServerHostKey(server.id, sshHostKey);
    return { serverId: server.id };
  },
  async compensate(_ctx, out) {
    if (out) db.deleteServer(out.serverId);
  },
  async probeCompensated(_ctx, out) {
    return !out || !db.getServer(out.serverId);
  },
};

/** Apps only reach each other when every pair of servers can connect over
 * their routing addresses, so refuse a server that is not on that network. */
const checkRoutes: Step<AddServerInput, { ok: true }> = {
  name: "check_routes",
  label: "Check the route to every other server",
  async run(_ctx, prior) {
    const { serverId } = prior["insert_server_row"] as { serverId: number };
    const added = db.getServer(serverId)!;
    const peers = db.getServers().filter((server) => server.status === "ready" && server.id !== serverId);
    const connect = async (from: ServerRow, to: ServerRow) => {
      const result = await sshExec(
        from.ipv4,
        `timeout 5 bash -c '</dev/tcp/${to.routing_address}/22' 2>/dev/null`,
        from.ssh_host_key || undefined,
      );
      return result.exitCode === 0 ? null : `${from.name} cannot reach ${to.name} at ${to.routing_address}`;
    };
    const problems = (await Promise.all(peers.flatMap((peer) => [connect(peer, added), connect(added, peer)]))).filter(Boolean);
    if (problems.length > 0) {
      throw new Error(`${problems.join("; ")}. Put all servers on one private network (the provider's, WireGuard or Tailscale)`);
    }
    return { ok: true };
  },
};

const addServerOp: OpKindDefinition<AddServerInput> = {
  kind: "add_server",
  label: "Add server",
  resourceKeys: () => ["create-server"],
  steps: [insertServerRow, checkRoutes, ...hostSteps],
};

registerOp(addServerOp as OpKindDefinition<any>);

export default addServerOp;
