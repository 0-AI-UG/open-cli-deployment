// Panel lifecycle — bootstrap + self-redeploy for the hosted panel.
//
// The panel is deliberately NOT an apps-table row. It lives in its own
// `panel` singleton table so the regular app deploy/redeploy/scale/lifecycle
// code paths never see it.
//
// Two entry points:
//   - bootstrapPanel(): run once from auto-deploy (headless bootstrap in a
//     local Docker container). Provisions a server and compatible volume,
//     pulls the panel artifact, hands off a snapshot of the bootstrap DB to
//     the server's volume, then starts the hosted container.
//   - redeployPanel(): run from inside the hosted panel when the operator
//     releases a new immutable image. Dispatches a detached replacement on the
//     host via systemd-run so the panel can kill and replace itself without
//     SSH blocking. All DB writes happen BEFORE dispatch so they land even
//     if the panel container is destroyed seconds later.
import { Resolver, resolve4 } from "node:dns/promises";
import * as db from "../../shared/db.ts";
import { createHetznerServer, hetzner } from "../hetzner/index.ts";
import { syncHostFirewalls } from "../host-firewalls.ts";
import { probeHost } from "../host/probe.ts";
import { setUpHost } from "../host/setup.ts";
import {
  sshExec, waitForSsh, captureHostKey, ensureOcdNetwork, removeContainer,
  pullImmutableImageAndRun, healthCheck, getContainerLogs,
} from "../../shared/remote/index.ts";
import { deployTraefikPanelSite, installTraefikOn } from "../scale/traefik-manager.ts";
import { handoffDbToVolume } from "./self-deploy.ts";
import { dockerLoginRegistry } from "../../shared/remote/index.ts";
import { resolveRegistryCredentialsForImage } from "../registry-config.ts";
import { DEFAULT_LOG_MAX_FILES, DEFAULT_LOG_MAX_SIZE } from "../../shared/remote/index.ts";
import { requireStorageDriver, storageDriverFor } from "../storage/index.ts";

/** Normal panel use stays below 400 MiB; the backup streams its archive, so 1 GiB leaves ample headroom. */
export const PANEL_MEMORY_LIMIT_MB = 1024;

type ProgressFn = (step: string, detail: string) => void;

function log(context: string, ...args: any[]) {
  console.log(`[${new Date().toISOString()}] [panel:${context}]`, ...args);
}

/** Best-effort check that `domain` has an A record pointing at `ip`. Public
 * resolvers are asked too: the local one may have cached the missing record. */
async function checkDnsResolves(domain: string, ip: string): Promise<boolean> {
  const publicResolver = new Resolver({ timeout: 3000, tries: 1 });
  publicResolver.setServers(["1.1.1.1", "8.8.8.8"]);
  const answers = await Promise.allSettled([resolve4(domain), publicResolver.resolve4(domain)]);
  return answers.some((answer) => answer.status === "fulfilled" && answer.value.includes(ip));
}

const DNS_POLL_MS = 10_000;
const DNS_WAIT_POLLS = 90; // 15 minutes

/**
 * Hold bootstrap until the operator's A record is live. Traefik requests the
 * certificate as soon as the panel route exists, and a failed first attempt is
 * not reliably repeated, so the record must come first. Gives up after 15
 * minutes; the panel is then installed anyway and reported as unreachable.
 */
export async function waitForDns(
  domain: string,
  ip: string,
  onProgress: ProgressFn,
  deps: { check?: typeof checkDnsResolves; sleep?: (ms: number) => Promise<unknown> } = {},
): Promise<boolean> {
  const check = deps.check ?? checkDnsResolves;
  const sleep = deps.sleep ?? Bun.sleep;
  for (let poll = 0; poll < DNS_WAIT_POLLS; poll++) {
    if (await check(domain, ip)) {
      onProgress("dns", `${domain} points at ${ip}`);
      return true;
    }
    if (poll % 6 === 0) onProgress("dns", `Waiting for DNS: create an A record  ${domain} → ${ip}`);
    await sleep(DNS_POLL_MS);
  }
  onProgress("dns", "DNS is still not pointing at the server; continuing without it");
  return false;
}

/**
 * Poll https://domain until it responds (any non-5xx status counts as "up").
 * Best-effort: returns false after `attempts` failures rather than throwing,
 * since a not-yet-issued cert or unpropagated DNS is expected, not fatal.
 */
async function waitForHttps(domain: string, attempts: number): Promise<boolean> {
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetch(`https://${domain}/`, {
        method: "HEAD",
        signal: AbortSignal.timeout(5000),
      });
      if (res.status < 500) return true;
    } catch {
      // DNS/cert not ready yet — retry.
    }
    if (i < attempts - 1) await new Promise((r) => setTimeout(r, 5000));
  }
  return false;
}

export type PanelServer =
  | { kind: "rented"; type: string; location: string }
  | { kind: "existing"; ipv4: string; routingAddress: string; sshHostKey: string };

type DbServer = NonNullable<ReturnType<typeof db.getServer>>;

/** Rent the panel's server. `undo` is registered as soon as it can cost money. */
async function rentPanelServer(
  appName: string,
  spec: Extract<PanelServer, { kind: "rented" }>,
  onProgress: ProgressFn,
  onRented: (ipv4: string, undo: () => Promise<void>) => void,
): Promise<DbServer> {
  // The bootstrap DB is ephemeral, so it cannot know about a panel a previous
  // run created. Ask Hetzner rather than silently renting a second server.
  onProgress("server", "Checking for an existing panel server...");
  const existing = (await hetzner.listServers()).find((server) => server.name.startsWith(`ocd-${appName}-`));
  if (existing) {
    throw new Error(
      `A panel server already exists (${existing.name} @ ${existing.ipv4}). ` +
        `Delete it in the Hetzner console before re-running bootstrap.`,
    );
  }
  onProgress("server", "Creating server...");
  const name = `ocd-${appName}-${Date.now()}`;
  const created = await createHetznerServer({ name, serverType: spec.type, location: spec.location });
  onRented(created.ipv4, () => hetzner.deleteServer(created.providerId));
  onProgress("server", `Server created: ${created.ipv4}`);
  const row = db.insertServer({
    name,
    provider_id: created.providerId,
    ipv4: created.ipv4,
    ipv6: created.ipv6,
    routing_address: created.routingAddress,
    type: spec.type,
    location: spec.location,
    status: "provisioning",
  });
  onProgress("provision", "Waiting for server to boot...");
  await hetzner.waitForRunning(created.providerId, (msg) => onProgress("provision", msg));
  await waitForSsh(created.ipv4, (msg) => onProgress("provision", msg));
  const hostKey = await captureHostKey(created.ipv4);
  if (!hostKey) throw new Error("Could not read the server's SSH host key");
  db.updateServerHostKey(row.id, hostKey);
  return db.getServer(row.id)!;
}

/** Use a server the operator already runs, unless it already holds a panel. */
async function adoptPanelServer(
  appName: string,
  spec: Extract<PanelServer, { kind: "existing" }>,
  onProgress: ProgressFn,
): Promise<DbServer> {
  onProgress("server", `Connecting to ${spec.ipv4}...`);
  const check = await sshExec(
    spec.ipv4,
    `if docker inspect ${appName} >/dev/null 2>&1 || [ -e /var/lib/ocd/volumes/ocd-${appName}-data ]; then echo "this server already has an OCD panel or its data" >&2; exit 1; fi`,
    spec.sshHostKey,
  );
  if (check.exitCode !== 0) throw new Error(`Cannot use ${spec.ipv4}: ${check.stderr.trim()}`);
  const row = db.insertServer({
    name: appName, provider_id: "", ipv4: spec.ipv4, ipv6: "", type: "", location: "",
    routing_address: spec.routingAddress, status: "provisioning",
  });
  db.updateServerHostKey(row.id, spec.sshHostKey);
  return db.getServer(row.id)!;
}

export type BootstrapPanelOpts = {
  appName: string;
  /** Public domain. When omitted, a `<server-ip>.nip.io` domain is derived
   *  after the server is created and served with a self-signed cert. */
  domain?: string;
  /** Exact immutable panel artifact. */
  imageRef: string;
  containerPort: number;
  envVars: Record<string, string>;
  /** Where the panel runs: a server to rent from Hetzner, or the operator's own. */
  server: PanelServer;
  volumeSize: number;
  volumePath: string;
};

/**
 * Provision infrastructure for the hosted panel and hand off the bootstrap
 * DB to it. Must be called from the local bootstrap panel (the Docker
 * container started by the one-liner install). On success, the managed
 * server is running the panel image with the bootstrap DB loaded; the
 * bootstrap can exit.
 */
export async function bootstrapPanel(
  opts: BootstrapPanelOpts,
  onProgress: ProgressFn,
): Promise<{
  ok: boolean;
  error?: string;
  domain?: string;
  serverIp?: string;
  dnsResolved?: boolean;
  internalTls?: boolean;
}> {
  const t0 = Date.now();
  // Resolved below: either the caller-supplied domain, or a `<ip>.nip.io`
  // derived once the server (and its IP) exists.
  let domain = opts.domain;
  log("start", `Bootstrapping panel ${opts.appName} → ${domain ?? "<ip>.nip.io (auto)"}`);

  if (!opts.envVars.JWT_SECRET) {
    return { ok: false, error: "bootstrapPanel requires env_vars.JWT_SECRET" };
  }
  if (!opts.volumeSize || opts.volumeSize <= 0) {
    return { ok: false, error: "bootstrapPanel requires a persistent volume" };
  }
  if (!/^[a-z0-9.-]+(?::[0-9]+)?\/[a-z0-9._/-]+@sha256:[a-f0-9]{64}$/i.test(opts.imageRef)) {
    return { ok: false, error: "bootstrapPanel requires an immutable image_ref digest" };
  }
  if (db.getPanel()) {
    return { ok: false, error: "Panel already bootstrapped in this DB" };
  }

  // Rollback state
  let undoServer: (() => Promise<void>) | undefined;
  let server: DbServer | undefined;
  let volumeId: string | undefined;
  let volumeDriverId: string | undefined;

  try {
    // 1. Get a server that answers SSH with a pinned host key.
    // The record is announced as soon as the address is known, so it can
    // propagate during setup.
    const announce = (ipv4: string) => {
      if (opts.domain) onProgress("dns", `Create an A record at your DNS provider: ${opts.domain} → ${ipv4}`);
    };
    if (opts.server.kind === "rented") {
      server = await rentPanelServer(opts.appName, opts.server, onProgress, (ipv4, undo) => {
        undoServer = undo;
        announce(ipv4);
      });
    } else {
      server = await adoptPanelServer(opts.appName, opts.server, onProgress);
      announce(server.ipv4);
    }
    const serverIp = server.ipv4;
    const hostKey = server.ssh_host_key;

    // No domain supplied → use a self-resolving <ip>.nip.io domain with
    // Traefik's default (self-signed) certificate; the browser warns.
    if (!domain) {
      domain = `${serverIp.replace(/\./g, "-")}.nip.io`;
      onProgress("server", `No domain supplied — using ${domain} (self-signed TLS)`);
    }

    // 2. Turn it into an OCD host. Nothing from here on knows its origin.
    onProgress("provision", "Installing Docker and hardening the server...");
    await setUpHost(server, (line) => onProgress("provision", line));
    await ensureOcdNetwork(serverIp, hostKey);
    const problem = await probeHost(server);
    if (problem) throw new Error(`The server is not usable: ${problem}`);
    await syncHostFirewalls({ requiredServerIds: [server.id] });
    db.updateServerStatus(server.id, "ready");
    const readyServer = db.getServer(server.id)!;

    // 3. DNS is always operator-owned. OCD reports the record to create and
    //    waits for it, but never mutates DNS.
    if (opts.domain) await waitForDns(opts.domain, serverIp, onProgress);

    // 4. Create + mount volume
    onProgress("artifact", `Creating persistent storage...`);
    const storage = storageDriverFor(readyServer);
    volumeDriverId = storage.id;
    const vol = await storage.create({
      server: readyServer,
      name: `ocd-${opts.appName}-data`,
      sizeGb: opts.volumeSize,
    });
    volumeId = vol.id;
    const hostMountPath = vol.hostPath;
    await storage.ensureMount({
      server: readyServer,
      volumeId,
      hostPath: hostMountPath,
      blockName: "panel",
    });
    const volumeMount = `${hostMountPath}:${opts.volumePath}`;
    onProgress("artifact", `Volume ready (${volumeMount})`);

    // 5. Insert panel row in the BOOTSTRAP DB. Deliberately optimistic:
    //    status=running, an initial panel_deployment row. The snapshot we
    //    take in step 6 captures this, so the hosted instance boots already
    //    knowing who it is. If the subsequent pull/health-check fails we
    //    roll back below and the volume (with snapshot) is destroyed.
    const hostPort = 3001;
    db.insertPanel({
      server_id: server.id,
      name: opts.appName,
      domain: domain,
      image_ref: opts.imageRef,
      container_port: opts.containerPort,
      host_port: hostPort,
      volume_id: volumeId,
      volume_driver: storage.id,
      volume_mount: volumeMount,
      env_vars: JSON.stringify(opts.envVars),
      status: "running",
    });
    db.insertPanelDeployment({
      image_tag: opts.imageRef,
      git_commit: "",
      status: "deployed",
      source: "bootstrap",
    });
    db.appendPanelDeployLog(`[bootstrap] Panel deployed to ${domain}`);

    // 6. Handoff: snapshot bootstrap DB onto the mounted volume BEFORE the
    //    hosted container starts (so it opens the handed-off DB on first
    //    boot rather than a fresh one).
    onProgress("artifact", "Handing off DB to hosted volume...");
    await handoffDbToVolume({
      serverIp,
      hostKey: hostKey,
      hostMountPath,
    });

    // 7. Pull exact external image + run container.
    onProgress("artifact", `Pulling ${opts.imageRef}...`);
    await pullImmutableImageAndRun(
      serverIp,
      {
        name: opts.appName,
        imageRef: opts.imageRef,
        port: opts.containerPort,
        hostPort,
        envVars: opts.envVars,
        volumeMount,
      },
      (line) => onProgress("artifact", line),
    );

    // 8. Ingress + TLS: write the panel's own Traefik vhost (panel.yml).
    // The file is owned by bootstrap and never rewritten by app syncs.
    // Every public domain uses HTTP-01. DNS must point at the panel before
    // Let's Encrypt can issue its certificate.
    onProgress("ingress", `Configuring reverse proxy for ${domain}...`);
    const useInternalTls = domain.endsWith(".nip.io");
    // Traefik runs on the panel server only; install it before the vhost.
    onProgress("ingress", "Installing Traefik on the panel server...");
    await installTraefikOn(serverIp, hostKey);
    await deployTraefikPanelSite(
      serverIp,
      domain,
      hostPort,
      hostKey,
    );

    // 9. Health check. The panel container binds to 127.0.0.1 (pull helper
    // default), and the host Traefik reaches it via localhost, so we probe
    // the same address here.
    onProgress("health", "Checking panel health...");
    const health = await healthCheck(
      serverIp,
      opts.appName,
      "127.0.0.1",
      hostPort,
      5,
      hostKey,
    );
    if (!health.healthy) {
      throw new Error(`Panel health check failed: ${health.error || "unknown"}`);
    }

    // 10. Public reachability. The health check above only proves the container
    //     is up on the server's loopback — it says nothing about whether the
    //     operator can actually reach https://domain. For a real domain, Traefik
    //     cannot issue a Let's Encrypt cert until DNS points at the server, so
    //     verify that here and report it honestly instead of claiming success
    //     the operator can't act on. (.nip.io uses an internal cert and needs
    //     no public DNS, so it's considered reachable by construction.)
    let dnsResolved = useInternalTls;
    if (!useInternalTls) {
      onProgress("verify", "Verifying DNS points at the server...");
      dnsResolved = await checkDnsResolves(domain, serverIp);
      if (dnsResolved) {
        onProgress("verify", "DNS resolves; waiting for TLS certificate...");
        const httpsOk = await waitForHttps(domain, 6);
        if (!httpsOk) {
          onProgress(
            "verify",
            "TLS not ready yet — it will be issued automatically once the domain is reachable.",
          );
        }
      } else {
        onProgress(
          "verify",
          `${domain} does not resolve to ${serverIp} yet — create a DNS A record to finish.`,
        );
      }
    }

    log(
      "done",
      `Panel bootstrapped in ${((Date.now() - t0) / 1000).toFixed(1)}s → https://${domain}`,
    );
    onProgress("done", `Panel deployed: https://${domain}`);
    return {
      ok: true,
      domain: domain,
      serverIp,
      dnsResolved,
      internalTls: useInternalTls,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log("error", `Bootstrap failed: ${msg}`);
    onProgress("error", msg);

    // Rollback
    if (server && volumeId && volumeDriverId) {
      try {
        await removeContainer(server.ipv4, opts.appName, server.ssh_host_key);
        await requireStorageDriver(volumeDriverId).delete(volumeId, server);
      } catch (e) {
        log("error", `Rollback: failed to delete volume ${volumeId}: ${e}`);
      }
    }
    if (undoServer) {
      try {
        await undoServer();
      } catch (e) {
        log("error", `Rollback: failed to delete the rented server: ${e}`);
      }
    }
    // Cascades to the panel row via FK ON DELETE CASCADE.
    if (server) db.deleteServer(server.id);

    return { ok: false, error: msg };
  }
}

/**
 * Build the detached release script for a panel self-update. The image has
 * already been built by external CI and is identified by an immutable digest.
 * A short pull retry handles transient registry/network failures while the
 * current container keeps serving.
 */
export function buildPanelReleaseScript(opts: {
  containerName: string;
  /** Immutable OCI registry reference. */
  image: string;
  hostPort: number;
  containerPort: number;
  envFilePath: string;
  /** "-v src:dst" or "". */
  volumeFlag: string;
  /** Persistent panel data path used for the release snapshot. */
  volumeHostPath: string;
  /** "DOCKER_CONFIG=<dir> " (trailing space) or "" for anonymous pulls. */
  registryEnvPrefix: string;
  /** Ephemeral DOCKER_CONFIG dir to remove when done, or "". */
  registryConfigDir: string;
  pullRetries: number;
  pullSleepSeconds: number;
  /** How many times to poll /api/health before declaring the new container bad
   *  and rolling back. Polls are 2s apart. */
  healthRetries?: number;
}): string {
  const {
    containerName, image, hostPort, containerPort, envFilePath,
    volumeFlag, registryEnvPrefix, registryConfigDir, pullRetries, pullSleepSeconds,
  } = opts;
  const healthRetries = opts.healthRetries ?? 30;
  const cleanup = registryConfigDir
    ? `su - deploy -c "rm -rf ${registryConfigDir}" 2>/dev/null || true`
    : `true`;
  // Without a ceiling one runaway panel task exhausts the host and takes Traefik and every app on it down;
  // with it, the kernel restarts only the panel container.
  const logFlags = `--log-opt max-size=${DEFAULT_LOG_MAX_SIZE} --log-opt max-file=${DEFAULT_LOG_MAX_FILES} --memory ${PANEL_MEMORY_LIMIT_MB}m --memory-swap ${PANEL_MEMORY_LIMIT_MB}m`;
  const snapshotLines = [
    // Stop the sole writer before copying SQLite and its WAL. The snapshot is
    // on the same persistent volume and is only removed after a healthy swap.
    `if [ -n "$PREV_IMAGE" ] && ! docker stop ${containerName} >/dev/null 2>&1; then`,
    `  echo "[panel-redeploy] could not stop previous container; leaving it running"`,
    `  ${cleanup}`,
    `  exit 1`,
    `fi`,
    `DB_DIR=${opts.volumeHostPath}`,
    `DB_SNAPSHOT=$(mktemp -d "$DB_DIR/.ocd-release-XXXXXX") || { docker start ${containerName} >/dev/null 2>&1 || true; exit 1; }`,
    `if [ ! -f "$DB_DIR/deploy.db" ]; then`,
    `  echo "[panel-redeploy] database missing; restarting previous container"`,
    `  rmdir "$DB_SNAPSHOT"`,
    `  docker start ${containerName} >/dev/null 2>&1 || true`,
    `  exit 1`,
    `fi`,
    `for file in deploy.db deploy.db-wal deploy.db-shm; do`,
    `  if [ -f "$DB_DIR/$file" ] && ! cp -p "$DB_DIR/$file" "$DB_SNAPSHOT/$file"; then`,
    `    echo "[panel-redeploy] database snapshot failed; restarting previous container"`,
    `    rm -rf -- "$DB_SNAPSHOT"`,
    `    docker start ${containerName} >/dev/null 2>&1 || true`,
    `    exit 1`,
    `  fi`,
    `done`,
    `sync`,
  ];
  // NB: no `set -e` — a failed pull attempt must not abort the retry loop.
  return [
    `#!/usr/bin/env bash`,
    `set -uo pipefail`,
    `pull_ok=0`,
    `for i in $(seq 1 ${pullRetries}); do`,
    `  if su - deploy -c "${registryEnvPrefix}docker pull ${image}"; then pull_ok=1; break; fi`,
    `  echo "[panel-redeploy] ${image} not ready (attempt $i/${pullRetries}); retrying in ${pullSleepSeconds}s"`,
    `  sleep ${pullSleepSeconds}`,
    `done`,
    `if [ "$pull_ok" != "1" ]; then`,
    `  echo "[panel-redeploy] giving up: ${image} never became available; leaving current container running"`,
    `  ${cleanup}`,
    `  exit 1`,
    `fi`,
    // Remember what is serving right now. If the new image cannot boot — a schema
    // mismatch, a config error — we put this exact image back, because
    // `docker rm -f` below has already destroyed the only running copy and
    // `--restart unless-stopped` would otherwise crash-loop the panel forever.
    `PREV_IMAGE=$(docker inspect --format '{{.Config.Image}}' ${containerName} 2>/dev/null || echo "")`,
    `echo "[panel-redeploy] current image: ${"$"}{PREV_IMAGE:-none}"`,
    ...snapshotLines,
    // Swap on the SAME loopback port that Traefik's panel.yml already targets.
    `docker rm -f ${containerName} 2>/dev/null || true`,
    `su - deploy -c "docker run -d --name ${containerName} --restart unless-stopped ${logFlags} -p 127.0.0.1:${hostPort}:${containerPort} --env-file ${envFilePath} ${volumeFlag} ${image}"`,
    // Health gate. A container that exits immediately never answers /api/health,
    // so this catches both a crash-loop and a process that starts but is unwell.
    `healthy=0`,
    `for i in $(seq 1 ${healthRetries}); do`,
    `  if curl -fsS -m 3 http://127.0.0.1:${hostPort}/api/health >/dev/null 2>&1; then healthy=1; break; fi`,
    `  sleep 2`,
    `done`,
    `if [ "$healthy" = "1" ]; then`,
    `  echo "[panel-redeploy] new image healthy"`,
    `  if [ -n "$DB_SNAPSHOT" ]; then rm -rf -- "$DB_SNAPSHOT"; fi`,
    `  ${cleanup}`,
    `  exit 0`,
    `fi`,
    `echo "[panel-redeploy] ${image} failed health check after $((${healthRetries} * 2))s"`,
    `docker logs --tail 50 ${containerName} 2>&1 | sed 's/^/[panel-redeploy][failed] /' || true`,
    `if [ -z "$PREV_IMAGE" ] || [ "$PREV_IMAGE" = "${image}" ]; then`,
    `  echo "[panel-redeploy] no distinct previous image to roll back to; leaving it running"`,
    `  ${cleanup}`,
    `  exit 1`,
    `fi`,
    `echo "[panel-redeploy] rolling back to $PREV_IMAGE"`,
    `docker rm -f ${containerName} 2>/dev/null || true`,
    `if docker inspect ${containerName} >/dev/null 2>&1; then`,
    `  echo "[panel-redeploy] could not stop failed container; database snapshot retained at $DB_SNAPSHOT"`,
    `  ${cleanup}`,
    `  exit 1`,
    `fi`,
    `if [ -n "$DB_SNAPSHOT" ]; then`,
    `  for file in deploy.db deploy.db-wal deploy.db-shm; do rm -f -- "$DB_DIR/$file"; done`,
    `  for file in deploy.db deploy.db-wal deploy.db-shm; do`,
    `    if [ -f "$DB_SNAPSHOT/$file" ] && ! cp -p "$DB_SNAPSHOT/$file" "$DB_DIR/$file"; then`,
    `      echo "[panel-redeploy] database restore failed; snapshot retained at $DB_SNAPSHOT"`,
    `      ${cleanup}`,
    `      exit 1`,
    `    fi`,
    `  done`,
    `  sync`,
    `  rm -rf -- "$DB_SNAPSHOT"`,
    `fi`,
    `su - deploy -c "docker run -d --name ${containerName} --restart unless-stopped ${logFlags} -p 127.0.0.1:${hostPort}:${containerPort} --env-file ${envFilePath} ${volumeFlag} $PREV_IMAGE"`,
    `${cleanup}`,
    `exit 1`,
  ].join("\n");
}

/**
 * Redeploy the hosted panel. This is called by the panel on itself, so
 * doing the replacement inline would `docker rm -f` our own container
 * and the new container would never start. Instead we dispatch the replacement
 * as a transient systemd unit on the host via SSH (truly fire-and-forget
 * with no lingering stdio fds for SSH to wait on) and return immediately.
 *
 * CRITICAL: All DB writes (status, deploy_log, panel_deployments) happen
 * BEFORE the SSH dispatch call. If we wrote them after, they would race
 * the `docker rm -f` in the release script — the panel container would be
 * killed before the writes landed, and the hosted instance would come back
 * with status="deploying" forever and no deployment_history entry. Put
 * writes first, dispatch last.
 */
export async function redeployPanel(
  onProgress: ProgressFn,
  opts: { image: string; source?: string; commit?: string },
): Promise<{ ok: boolean; error?: string }> {
  const source = opts.source ?? "manual";
  log("redeploy", `Redeploy requested (source=${source})`);

  const panel = db.getPanel();
  if (!panel) {
    return { ok: false, error: "Panel is not configured in this DB" };
  }
  const volumeHostPath = panel.volume_mount?.split(":")[0] || "";
  if (!volumeHostPath) {
    return { ok: false, error: "Panel release requires a persistent data mount" };
  }
  const server = db.getServer(panel.server_id);
  if (!server) {
    return { ok: false, error: "Panel server not found" };
  }
  const hostKey = server.ssh_host_key || undefined;
  let pendingRegistryConfigDir = "";

  try {
    const image = opts.image.trim();
    if (!/^[a-z0-9.-]+(?::[0-9]+)?\/[a-z0-9._/-]+@sha256:[a-f0-9]{64}$/i.test(image)) {
      return { ok: false, error: "Panel release requires an immutable image digest" };
    }

    // Use only the fleet's explicitly configured OCI pull credentials. Public
    // registries remain anonymous; linked GitHub accounts are identity only.
    let registryEnvPrefix = "";
    let registryConfigDir = "";
    const credentials = await resolveRegistryCredentialsForImage(image);
    if (credentials.username && credentials.password) {
      const auth = await dockerLoginRegistry(
        server.ipv4,
        image,
        credentials.username,
        credentials.password,
        hostKey,
      );
      registryEnvPrefix = auth.envPrefix;
      registryConfigDir = auth.dockerConfig;
      pendingRegistryConfigDir = auth.dockerConfig;
    }

    // === All persistent state updates FIRST, before the dispatch SSH call ===
    onProgress("artifact", "Recording panel release in DB...");
    db.appendPanelDeployLog(
      `[redeploy ${new Date().toISOString()}] ${source} redeploy dispatched (pull ${image})`,
    );
    db.insertPanelDeployment({
      image_tag: image,
      git_commit: opts.commit || "",
      status: "deployed",
      source,
    });
    // Optimistic: the new container will reach running state via the
    // detached replacement below. Nothing else updates panel.status, so write
    // "running" now while we still have a live DB handle.
    db.updatePanelStatus("running");

    // === Build the detached release script ===
    const appDir = `/home/deploy/apps/${panel.name}`;
    const envFilePath = `${appDir}/.env.deploy`;
    const volumeFlag = panel.volume_mount ? `-v ${panel.volume_mount}` : "";
    const pullRetries = 3;
    const pullSleepSeconds = 10;
    const releaseScript = buildPanelReleaseScript({
      containerName: panel.name,
      image,
      hostPort: panel.host_port,
      containerPort: panel.container_port,
      envFilePath,
      volumeFlag,
      volumeHostPath,
      registryEnvPrefix,
      registryConfigDir,
      pullRetries,
      pullSleepSeconds,
    });

    // === Dispatch via systemd-run (true detach) ===
    // systemd-run --no-block starts a transient unit and returns immediately;
    // the unit is owned by systemd, not the SSH session, so `sshExec` does
    // not wait on the release's lifetime.
    const unitName = `ocd-panel-redeploy-${Date.now()}`;
    const dispatch = [
      `set -e`,
      `cat > /tmp/${unitName}.sh <<'OCD_PANEL_EOF'`,
      releaseScript,
      `OCD_PANEL_EOF`,
      `chmod +x /tmp/${unitName}.sh`,
      `systemd-run --unit=${unitName} --no-block --collect --property=StandardOutput=file:/tmp/${unitName}.log --property=StandardError=file:/tmp/${unitName}.log /bin/bash /tmp/${unitName}.sh`,
      `echo dispatched=${unitName}`,
    ].join("\n");

    onProgress("dispatch", "Dispatching detached release via systemd-run...");
    const result = await sshExec(server.ipv4, dispatch, hostKey);
    if (result.exitCode !== 0) {
      // The DB writes already happened; roll back panel_deployments so the
      // history doesn't lie.
      throw new Error(`systemd-run dispatch failed: ${result.stderr || result.stdout}`);
    }
    // The detached script now owns credential cleanup.
    pendingRegistryConfigDir = "";

    log("redeploy", `Dispatched as systemd unit ${unitName}`);
    onProgress(
      "done",
      "Panel release dispatched; the page will become unavailable briefly and then return on the new image.",
    );
    return { ok: true };
  } catch (err) {
    if (pendingRegistryConfigDir) {
      await sshExec(
        server.ipv4,
        `su - deploy -c "rm -rf ${pendingRegistryConfigDir}"`,
        hostKey,
      ).catch(() => {});
    }
    const msg = err instanceof Error ? err.message : String(err);
    log("error", `Redeploy failed: ${msg}`);
    db.updatePanelStatus("error");
    db.appendPanelDeployLog(`[redeploy error] ${msg}`);
    return { ok: false, error: msg };
  }
}

/**
 * Fetch the last N lines of container logs from the hosted panel container.
 */
export async function getPanelContainerLogs(tail = 200): Promise<string> {
  const panel = db.getPanel();
  if (!panel) return "";
  const server = db.getServer(panel.server_id);
  if (!server) return "";
  return getContainerLogs(
    server.ipv4,
    panel.name,
    tail,
    server.ssh_host_key || undefined,
  );
}
