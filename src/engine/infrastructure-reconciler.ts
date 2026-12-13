import * as db from "../shared/db.ts";
import { isNotFoundError } from "../shared/errors.ts";
import { isAttachedTo, requireStorageDriver } from "./storage/index.ts";
import { tryAcquire, release, NON_OP_HOLDER } from "./scheduler.ts";
import { probeHost } from "./host/probe.ts";

function log(context: string, ...args: unknown[]): void {
  console.log(`[${new Date().toISOString()}] [infra-reconciler:${context}]`, ...args);
}

async function withLock(keys: string[], kind: string, work: () => Promise<void>): Promise<void> {
  const lock = tryAcquire(keys, NON_OP_HOLDER, kind);
  if (!lock.ok) return;
  try { await work(); } finally { release(keys); }
}

/** Consecutive failed probes, 30 seconds apart, before a server counts as
 * down. Long enough to ride out a reboot of Docker or a dropped connection. */
const UNAVAILABLE_AFTER = 4;

/**
 * Probe every server in service and record whether it can run apps. A server
 * that stays down is taken out of service until a probe succeeds again; its
 * apps are never moved.
 *
 * Deliberately takes no server lock: a probe changes nothing on the server,
 * and waiting for busy locks would leave exactly the busy servers unobserved.
 */
export async function reconcileServers(): Promise<void> {
  const inService = (status: string) => status === "ready" || status === "unavailable";
  await Promise.all(db.getServers().filter((server) => inService(server.status)).map(async (snapshot) => {
    const problem = await probeHost(snapshot);
    const server = db.getServer(snapshot.id);
    if (!server || !inService(server.status)) return;
    const failures = db.recordServerProbe(server.id, problem === null);
    if (problem === null) {
      if (server.status === "unavailable") {
        log("server", `${server.name}: available again`);
        db.updateServerStatus(server.id, "ready");
      }
      return;
    }
    log("server", `${server.name}: probe ${failures} failed: ${problem}`);
    if (failures < UNAVAILABLE_AFTER) return;
    db.updateServerStatus(server.id, "unavailable");
    for (const replica of db.getReplicasByServer(server.id)) {
      if (replica.status !== "paused") db.updateReplicaStatus(replica.id, "unhealthy");
    }
  }));
}

type VolumeOwner = {
  key: string;
  volumeId: string;
  driverId: string;
  serverId: number;
  hostMountPath: string;
  blockName: string;
  markDegraded: (reason: string) => void;
};

function activeVolumeOwners(): VolumeOwner[] {
  const owners: VolumeOwner[] = [];
  for (const app of db.getApps()) {
    const replicas = db.getReplicas(app.id);
    const replica = replicas.find((candidate) =>
      candidate.status === "running" && db.getServer(candidate.server_id)?.status === "ready"
    ) ?? replicas.find((candidate) => db.getServer(candidate.server_id)?.status === "ready") ?? replicas[0];
    if (!app.volume_id || !app.volume_mount || !replica || app.deletion_requested_at) continue;
    owners.push({
      key: `app:${app.id}`,
      volumeId: app.volume_id,
      driverId: app.volume_driver,
      serverId: replica.server_id,
      hostMountPath: app.volume_mount.split(":")[0],
      blockName: `app-${app.id}`,
      markDegraded: (reason) => {
        const wasUnhealthy = db.getApp(app.id)?.status === "unhealthy";
        db.updateAppStatus(app.id, "unhealthy");
        if (!wasUnhealthy) db.appendDeployLog(app.id, `[volume] ${reason}`);
      },
    });
  }
  const panel = db.getPanel();
  if (panel?.volume_id && panel.volume_mount) {
    owners.push({
      key: `server:${panel.server_id}`,
      volumeId: panel.volume_id,
      driverId: panel.volume_driver,
      serverId: panel.server_id,
      hostMountPath: panel.volume_mount.split(":")[0],
      blockName: "panel",
      markDegraded: (reason) => log("volume", `panel: ${reason}`),
    });
  }
  return owners;
}

/** Repair unambiguous active-volume drift. A detached desired volume may be
 * reattached to its recorded host; a volume attached elsewhere is never moved
 * automatically and is surfaced as degraded instead. */
export async function reconcileActiveVolumes(): Promise<void> {
  for (const owner of activeVolumeOwners()) {
    const keys = [owner.key, `server:${owner.serverId}`, `volume:${owner.volumeId}`];
    try {
      await withLock([...new Set(keys)], "reconcile:volume", async () => {
        const server = db.getServer(owner.serverId);
        if (!server || server.status !== "ready") return;
        const driver = requireStorageDriver(owner.driverId);
        let volume;
        try {
          volume = await driver.inspect(owner.volumeId, server);
        } catch (error) {
          owner.markDegraded(
            isNotFoundError(error)
              ? `volume ${owner.volumeId} is missing`
              : `volume inspection failed: ${error}`,
          );
          return;
        }
        if (volume.attachment && !isAttachedTo(volume, server.id)) {
          owner.markDegraded(`volume ${owner.volumeId} is attached to unexpected server ${volume.attachment.label}`);
          return;
        }
        if (!volume.attachment) await driver.attach(owner.volumeId, server);
        await driver.ensureMount({
          server,
          volumeId: owner.volumeId,
          hostPath: owner.hostMountPath,
          blockName: owner.blockName,
        });
      });
    } catch (error) {
      owner.markDegraded(`volume reconciliation failed: ${error}`);
    }
  }
}
