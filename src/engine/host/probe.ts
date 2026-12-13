import { sshExecStreaming } from "./ssh.ts";

const PROBE_TIMEOUT_MS = 20_000;

/**
 * Whether a server can run apps right now: it answers SSH, its Docker daemon
 * responds, and it still owns the address the fleet routes to. Returns the
 * problem, or null when the server is usable.
 */
export async function probeHost(
  server: { ipv4: string; routing_address: string; ssh_host_key: string },
): Promise<string | null> {
  if (!server.routing_address) return "no routing address";
  try {
    const result = await sshExecStreaming(
      server.ipv4,
      `docker info >/dev/null 2>&1 || { echo "Docker is not running" >&2; exit 1; }
ip -4 -o addr show | awk '{print $4}' | cut -d/ -f1 | grep -qxF ${server.routing_address} || { echo "routing address ${server.routing_address} is not configured on the server" >&2; exit 1; }`,
      { hostKey: server.ssh_host_key || undefined, timeoutMs: PROBE_TIMEOUT_MS },
    );
    return result.exitCode === 0 ? null : result.stderr.trim().split("\n").at(-1) || `exit ${result.exitCode}`;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}
