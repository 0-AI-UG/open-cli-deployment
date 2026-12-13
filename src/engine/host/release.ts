import { getOrCreateLocalKeyPair, sshExec } from "./ssh.ts";
import { removeFirewallScript } from "./firewall.ts";

/** Undo what OCD keeps running on a server that leaves the fleet but is not
 * deleted. Docker and the operator's own data stay. Removing the panel's key
 * comes last, so a failure before it can be retried. */
export async function releaseHost(server: { ipv4: string; ssh_host_key: string }): Promise<void> {
  const { publicKey } = await getOrCreateLocalKeyPair();
  const keyBody = publicKey.split(/\s+/)[1];
  if (!keyBody || !/^[A-Za-z0-9+/=]+$/.test(keyBody)) throw new Error("The panel's SSH public key is malformed");
  const result = await sshExec(server.ipv4, `set -eu
systemctl disable --now ocd-proxy 2>/dev/null || true
rm -rf /etc/systemd/system/ocd-proxy.service /etc/ocd-proxy /usr/local/bin/ocd-proxy
nft delete table ip ocd-proxy 2>/dev/null || true
ip route del local 10.96.0.0/16 dev lo 2>/dev/null || true
sed -i '/^# BEGIN ocd-internal$/,/^# END ocd-internal$/d' /etc/hosts
${removeFirewallScript()}
systemctl daemon-reload
sed -i '\\#${keyBody}#d' /root/.ssh/authorized_keys`, server.ssh_host_key || undefined);
  if (result.exitCode !== 0) throw new Error(result.stderr.trim() || `exit ${result.exitCode}`);
}
