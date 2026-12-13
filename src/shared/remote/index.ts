// Provider-agnostic remote server utilities.
// These operate over SSH on any Linux server — they are not tied to any cloud provider.

// SSH & server access
export {
  sshExec,
  sshExecStreaming,
  sshExecWithStdin,
  buildSshArgs,
  writeKnownHostsTmp,
  getSshKeyPath,
  getOrCreateLocalKeyPair,
  captureHostKey,
  waitForSsh,
} from "../../engine/host/ssh.ts";

// SSH PTY (interactive terminal)
export { spawnSshPty, type PtySession } from "../../engine/host/ssh-pty.ts";

// Containers (Docker, health checks)
export {
  pullImmutableImageAndRun,
  pullImmutableImage,
  removeContainer,
  healthCheck,
  containerRunningCheck,
  probeAppHealth,
  markerFreshnessHealthCheck,
  assessMarkerFreshness,
  startAppReplica,
  writeEnvDeployFile,
  getContainerLogs,
  restartContainer,
  pauseContainer,
  unpauseContainer,
  containerExists,
  containerRunning,
  ensureOcdNetwork,
  buildDockerRunArgs,
  pruneServer,
  ensureHostLogPolicy,
} from "../../engine/host/containers.ts";

export { dockerLoginRegistry, type RegistryAuth } from "../../engine/host/registry.ts";
export { asUser, DEFAULT_LOG_MAX_FILES, DEFAULT_LOG_MAX_SIZE } from "../../engine/host/container-common.ts";
export { inspectServerGc, garbageCollectServer } from "../../engine/host/prune.ts";
