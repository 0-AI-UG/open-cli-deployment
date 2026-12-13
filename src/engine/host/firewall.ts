/**
 * The host firewall: one nftables table per server, owned completely by OCD.
 *
 * It runs on the server itself, so every server is protected the same way
 * wherever it is rented. Inbound traffic is dropped unless it is
 *   - SSH, HTTP(S) or ICMP,
 *   - from another fleet server (replica ports, health checks, mesh tunnels),
 *   - from a local container, or
 *   - a public port declared by an app placed on this server.
 *
 * Docker publishes ports by DNAT, which bypasses the input hook. The forward
 * chain therefore limits published ports to fleet servers as well.
 */
import { isIPv4 } from "node:net";
import { sshExec, sshExecWithStdin } from "./ssh.ts";
import type { PublicPortRule } from "../../shared/public-ports.ts";

const DIR = "/etc/ocd";
export const FIREWALL_PATH = `${DIR}/firewall.nft`;
const STAGED_PATH = `${FIREWALL_PATH}.next`;
const UNIT = "ocd-firewall.service";
const UNIT_PATH = `/etc/systemd/system/${UNIT}`;
const ROLLBACK = "ocd-firewall-rollback";
/** How long a new ruleset may stay unconfirmed before the server reverts it. */
const ROLLBACK_SECONDS = 60;
const TABLE = "inet ocd-firewall";

const FROM_CONTAINERS = ['iifname "docker0"', 'iifname "br-*"'];

/** Render the complete ruleset. Deterministic, so equal input compares equal.
 * The add/delete prologue makes loading it an atomic replacement. */
export function renderHostFirewall(opts: {
  /** Every address fleet servers connect from, this server's own included. */
  fleetAddresses: string[];
  publicPorts: PublicPortRule[];
}): string {
  const fleet = [...new Set(opts.fleetAddresses.filter(Boolean))].sort();
  if (fleet.length === 0) throw new Error("The host firewall needs at least one fleet address");
  const invalid = fleet.find((address) => !isIPv4(address));
  if (invalid) throw new Error(`Invalid fleet address: ${invalid}`);
  const publicPorts = opts.publicPorts.map((rule) =>
    `${rule.protocol} dport ${rule.port} accept comment "${rule.description.replace(/[^\w./ -]/g, "")}"`);
  return `table ${TABLE}
delete table ${TABLE}
table ${TABLE} {
  set fleet {
    type ipv4_addr
    elements = { ${fleet.join(", ")} }
  }
  chain input {
    type filter hook input priority filter; policy drop;
    ct state established,related accept
    iifname "lo" accept
${FROM_CONTAINERS.map((match) => `    ${match} accept`).join("\n")}
    meta l4proto { icmp, ipv6-icmp } accept
    udp sport 67 udp dport 68 accept comment "DHCP"
    udp sport 547 udp dport 546 accept comment "DHCPv6"
    tcp dport { 22, 80, 443 } accept
    ip saddr @fleet accept
${publicPorts.map((rule) => `    ${rule}\n`).join("")}  }
  chain forward {
    type filter hook forward priority filter - 1; policy accept;
    ct state established,related accept
${FROM_CONTAINERS.map((match) => `    ${match} accept`).join("\n")}
    ct status dnat ip saddr @fleet accept
    ct status dnat drop
  }
}
`;
}

/** Loads the firewall before the network comes up, on every boot. */
export function firewallSystemdUnit(): string {
  return `[Unit]
Description=OCD host firewall
DefaultDependencies=no
Wants=network-pre.target
Before=network-pre.target shutdown.target
Conflicts=shutdown.target
ConditionPathExists=${FIREWALL_PATH}

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/sbin/nft -f ${FIREWALL_PATH}

[Install]
WantedBy=sysinit.target
`;
}

/**
 * Load the ruleset read from stdin. An unchanged ruleset is loaded again to
 * repair manual edits. A changed one goes live with a timer armed that
 * restores the previous rules unless `confirmScript` cancels it.
 */
export function stageScript(): string {
  const rollback = `if [ -f ${FIREWALL_PATH} ]; then /usr/sbin/nft -f ${FIREWALL_PATH}; else /usr/sbin/nft delete table ${TABLE}; fi`;
  return `set -eu
command -v nft >/dev/null || { echo "nftables is not installed" >&2; exit 1; }
mkdir -p ${DIR}
cat > ${STAGED_PATH}
nft -c -f ${STAGED_PATH}
cat > ${UNIT_PATH}.next <<'OCD_FIREWALL_UNIT'
${firewallSystemdUnit()}OCD_FIREWALL_UNIT
if cmp -s ${UNIT_PATH}.next ${UNIT_PATH}; then rm -f ${UNIT_PATH}.next; else mv ${UNIT_PATH}.next ${UNIT_PATH}; systemctl daemon-reload; fi
systemctl is-enabled --quiet ${UNIT} || systemctl enable --quiet ${UNIT}
if cmp -s ${STAGED_PATH} ${FIREWALL_PATH}; then
  nft -f ${FIREWALL_PATH}
  rm -f ${STAGED_PATH}
  echo unchanged
  exit 0
fi
systemctl stop ${ROLLBACK}.timer 2>/dev/null || true
systemctl reset-failed ${ROLLBACK}.service 2>/dev/null || true
systemd-run --quiet --collect --unit=${ROLLBACK} --on-active=${ROLLBACK_SECONDS} --timer-property=AccuracySec=1s /bin/sh -c '${rollback}'
nft -f ${STAGED_PATH} || { systemctl stop ${ROLLBACK}.timer; exit 1; }
echo staged`;
}

/** Keep the staged ruleset. Must run over a new connection: reaching the
 * server again is the proof that the new rules do not lock OCD out. */
export function confirmScript(): string {
  return `set -eu
systemctl is-active --quiet ${ROLLBACK}.timer || { echo "the new firewall was rolled back before it could be confirmed" >&2; exit 1; }
systemctl stop ${ROLLBACK}.timer
mv ${STAGED_PATH} ${FIREWALL_PATH}`;
}

export async function applyHostFirewall(
  server: { ipv4: string; ssh_host_key: string },
  ruleset: string,
): Promise<"unchanged" | "applied"> {
  const hostKey = server.ssh_host_key || undefined;
  const staged = await sshExecWithStdin(server.ipv4, stageScript(), ruleset, hostKey);
  if (staged.exitCode !== 0) throw new Error(staged.stderr.trim() || `firewall update exited ${staged.exitCode}`);
  if (staged.stdout.trim() === "unchanged") return "unchanged";
  const confirmed = await sshExec(server.ipv4, confirmScript(), hostKey);
  if (confirmed.exitCode !== 0) {
    throw new Error(
      `Could not confirm the new firewall; the server restores the previous one within ${ROLLBACK_SECONDS}s: ` +
        (confirmed.stderr.trim() || `exit ${confirmed.exitCode}`),
    );
  }
  return "applied";
}

/** Shell that removes the firewall from a server leaving the fleet. */
export function removeFirewallScript(): string {
  return `systemctl disable --quiet ${UNIT} 2>/dev/null || true
rm -f ${UNIT_PATH} ${FIREWALL_PATH} ${STAGED_PATH}
nft delete table ${TABLE} 2>/dev/null || true`;
}
