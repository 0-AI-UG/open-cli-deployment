import { isIPv4 } from "node:net";

export type AuthorizedHost = {
  hostname: string;
  /** known_hosts line, read over the operator's own verified SSH session. */
  sshHostKey: string;
  /** IPv4 addresses configured on the server, private ones first. */
  addresses: string[];
};

export function isPrivateAddress(address: string): boolean {
  const [a, b] = address.split(".").map(Number);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127); // 100.64.0.0/10: Tailscale
}

/** Runs as root on the server. Prints one `key value` pair per line. */
function authorizeScript(publicKey: string): string {
  return `set -eu
[ "$(id -u)" = 0 ] || { echo "root access is required" >&2; exit 1; }
if sshd -T 2>/dev/null | grep -qi '^permitrootlogin no$'; then
  echo "sshd refuses root logins; set 'PermitRootLogin prohibit-password' in sshd_config and reload ssh" >&2
  exit 1
fi
mkdir -p -m 700 /root/.ssh
touch /root/.ssh/authorized_keys
chmod 600 /root/.ssh/authorized_keys
grep -qxF '${publicKey}' /root/.ssh/authorized_keys || printf '\\n%s\\n' '${publicKey}' >> /root/.ssh/authorized_keys
echo "hostname $(hostname -s)"
echo "hostkey $(cut -d' ' -f1,2 /etc/ssh/ssh_host_ed25519_key.pub)"
ip -4 -o addr show scope global | awk '$2 !~ /^(docker|br-|veth)/ { split($4, a, "/"); print "address " a[1] }'
`;
}

export function parseAuthorizeOutput(ip: string, output: string): AuthorizedHost {
  const values = (key: string) => output.split("\n")
    .filter((line) => line.startsWith(`${key} `)).map((line) => line.slice(key.length + 1).trim());
  const hostKey = values("hostkey")[0];
  if (!/^ssh-ed25519 \S+$/.test(hostKey ?? "")) throw new Error("The server has no ed25519 SSH host key");
  return {
    hostname: (values("hostname")[0] ?? "").toLowerCase(),
    sshHostKey: `${ip} ${hostKey}`,
    addresses: values("address").sort((a, b) => Number(isPrivateAddress(b)) - Number(isPrivateAddress(a))),
  };
}

/** Let the panel's key log in as root, using the operator's own SSH access. */
export async function authorizeHost(ip: string, user: string, publicKey: string): Promise<AuthorizedHost> {
  if (!isIPv4(ip)) throw new Error(`${ip} is not an IPv4 address`);
  if (!/^[a-z_][a-z0-9_-]*$/.test(user)) throw new Error(`Invalid SSH user: ${user}`);
  if (!/^ssh-ed25519 [A-Za-z0-9+/=]+( [\w@.-]+)?$/.test(publicKey)) throw new Error("Unexpected panel public key");
  console.log(`Authorizing the panel's SSH key on ${user}@${ip}…`);
  const child = Bun.spawn(["ssh", `${user}@${ip}`, user === "root" ? "sh -s" : "sudo -n sh -s"], {
    stdin: new Blob([authorizeScript(publicKey)]),
    stdout: "pipe",
    stderr: "inherit",
  });
  const [output, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  if (code !== 0) throw new Error(`Could not set up SSH access on ${user}@${ip}; check that \`ssh ${user}@${ip}\` works${user === "root" ? "" : " and that the user has passwordless sudo"}`);
  return parseAuthorizeOutput(ip, output);
}
