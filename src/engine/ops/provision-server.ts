import * as db from "../../shared/db.ts";
import { createHetznerServer, findHetznerServer, hetzner } from "../hetzner/index.ts";
import type { CloudServer } from "../hetzner/types.ts";
import { isNotFoundError } from "../../shared/errors.ts";
import { captureHostKey, waitForSsh } from "../../shared/remote/index.ts";
import { hostSteps } from "./_hosts.ts";
import { registerOp } from "./registry.ts";
import { FatalProbeError, type OpKindDefinition, type Step } from "../types.ts";

/** Rent a server from Hetzner and bring it into the fleet. Everything after
 * `connect` is shared with servers the operator adds. */
type ProvisionInput = {
  serverType: string;
  location: string;
  name?: string;
};

type InsertRowOut = { serverId: number; serverName: string };

type CreateCloudOut = { providerId: string; ipv4: string };

function operationServerName(input: ProvisionInput, opId: number): string {
  return input.name || `ocd-server-op${opId}`;
}

function recordCloudServer(serverId: number, server: CloudServer): CreateCloudOut {
  db.updateServer(serverId, {
    provider_id: server.providerId,
    ipv4: server.ipv4,
    ipv6: server.ipv6,
    routing_address: server.routingAddress,
    status: "provisioning",
  });
  return { providerId: server.providerId, ipv4: server.ipv4 };
}

const insertServerRow: Step<ProvisionInput, InsertRowOut> = {
  name: "insert_server_row",
  label: "Create server row",
  async run(ctx) {
    const serverName = operationServerName(ctx.input, ctx.opId);
    const existing = db.getServers().find((server) => server.name === serverName);
    if (existing) {
      // Only an unfinished placeholder is ours to reuse. Adopting a live
      // server here would delete it if this operation compensates.
      if (existing.status !== "creating") throw new Error(`A server named ${serverName} already exists`);
      return { serverId: existing.id, serverName };
    }
    const row = db.insertServer({
      name: serverName,
      provider_id: "",
      ipv4: "",
      ipv6: "",
      type: ctx.input.serverType,
      location: ctx.input.location,
      status: "creating",
    });
    return { serverId: row.id, serverName: row.name };
  },
  async compensate(_ctx, out) {
    if (!out?.serverId) return;
    db.deleteServer(out.serverId);
  },
  async probeCompensated(_ctx, out) {
    return !out?.serverId || !db.getServer(out.serverId);
  },
};

const createCloudServer: Step<ProvisionInput, CreateCloudOut> = {
  name: "create_cloud_server",
  label: "Create Hetzner server",
  async probe(_ctx, prior) {
    const row = prior["insert_server_row"] as InsertRowOut;
    try {
      const existing = await findHetznerServer(row.serverName);
      return existing ? recordCloudServer(row.serverId, existing) : null;
    } catch (cause) {
      throw new FatalProbeError(
        `Could not determine whether Hetzner server ${row.serverName} already exists`,
        { cause },
      );
    }
  },
  async run(ctx, prior) {
    const row = prior["insert_server_row"] as InsertRowOut;

    // Idempotent replay: the server was created and recorded already.
    const current = db.getServer(row.serverId);
    if (current?.provider_id) return { providerId: current.provider_id, ipv4: current.ipv4 };

    // Defend direct callers as well as the step runner. The runner probes
    // before run, but a second lookup here closes the gap if a create request
    // completed while the first lookup was in flight.
    const existing = await findHetznerServer(row.serverName);
    if (existing) {
      ctx.log(`Adopted Hetzner server ${row.serverName} (${existing.ipv4})`);
      return recordCloudServer(row.serverId, existing);
    }

    const created = await createHetznerServer({
      name: row.serverName,
      serverType: ctx.input.serverType,
      location: ctx.input.location,
    });
    ctx.log(`Server created: ${row.serverName} (${created.ipv4})`);
    return recordCloudServer(row.serverId, created);
  },
  async compensate(_ctx, out) {
    if (!out?.providerId) return;
    // Deleting the cloud server is a real teardown — swallowing a failure would
    // leak a billable server behind a clean `compensated`. Delete is
    // idempotent (an already-gone server is success), but any other failure
    // must PROPAGATE so it surfaces as `compensation_failed`.
    try {
      await hetzner.deleteServer(out.providerId);
    } catch (err) {
      if (!isNotFoundError(err)) throw err;
    }
  },
  async probeCompensated(_ctx, out) {
    if (!out?.providerId) return true;
    try {
      await hetzner.getServer(out.providerId);
      return false; // still exists — compensate must run
    } catch (err) {
      // Only a definitive not-found means "already deleted". A transient error
      // (5xx / rate-limit / network) must NOT skip the delete, or we'd leak the
      // server — fall through to run compensate, which tolerates not-found.
      return isNotFoundError(err);
    }
  },
};

const connect: Step<ProvisionInput, { ok: true }> = {
  name: "connect",
  label: "Wait for boot and connect",
  async run(ctx, prior) {
    const cloud = prior["create_cloud_server"] as CreateCloudOut;
    const row = prior["insert_server_row"] as InsertRowOut;
    await hetzner.waitForRunning(cloud.providerId, (msg) => ctx.log(msg));
    await waitForSsh(cloud.ipv4, (msg) => ctx.log(msg));
    const hostKey = await captureHostKey(cloud.ipv4);
    if (!hostKey) throw new Error(`Could not read the SSH host key of ${cloud.ipv4}`);
    db.updateServerHostKey(row.serverId, hostKey);
    return { ok: true };
  },
};

const provisionServerOp: OpKindDefinition<ProvisionInput> = {
  kind: "provision_server",
  label: "Provision server",
  resourceKeys: () => ["create-server"],
  steps: [insertServerRow, createCloudServer, connect, ...hostSteps],
};

registerOp(provisionServerOp as OpKindDefinition<any>);

export default provisionServerOp;
export type { ProvisionInput };
