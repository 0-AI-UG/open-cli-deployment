import { sshExecStreaming } from "./ssh.ts";

/**
 * Turns a fresh Debian or Ubuntu server into an OCD host. Runs over SSH as
 * root, for servers OCD created and servers the operator added alike, and is
 * safe to run again. Traefik is not installed here: it runs on the panel
 * server only, and the panel bootstrap installs it.
 */
export function hostSetupScript(): string {
  return `set -eu
export DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=a

. /etc/os-release
case "$ID" in
  ubuntu|debian) ;;
  *) echo "OCD supports Debian and Ubuntu servers, not $ID" >&2; exit 1 ;;
esac
case "$(uname -m)" in
  x86_64|aarch64) ;;
  *) echo "OCD supports x86-64 and ARM64 servers, not $(uname -m)" >&2; exit 1 ;;
esac
if command -v ufw >/dev/null && ufw status | grep -q '^Status: active'; then
  echo "ufw is active. OCD manages the server's firewall itself; run 'ufw disable' and retry" >&2
  exit 1
fi

# A new cloud server may still be running its own first-boot setup.
if command -v cloud-init >/dev/null; then cloud-init status --wait >/dev/null 2>&1 || true; fi

# Unattended upgrades hold the apt locks on a fresh install.
wait_for_apt() {
  for _ in $(seq 1 60); do
    if ! command -v fuser >/dev/null || ! fuser /var/lib/dpkg/lock /var/lib/dpkg/lock-frontend /var/lib/apt/lists/lock /var/cache/apt/archives/lock >/dev/null 2>&1; then return 0; fi
    echo "Waiting for another package installation to finish..."
    sleep 5
  done
  echo "apt is still locked after 5 minutes" >&2
  return 1
}

wait_for_apt
apt-get update -qq
wait_for_apt
apt-get install -y -qq ca-certificates curl fail2ban nftables rsync unattended-upgrades >/dev/null

if ! command -v docker >/dev/null; then
  echo "Installing Docker..."
  wait_for_apt
  curl -fsSL https://get.docker.com -o /tmp/ocd-get-docker.sh
  sh /tmp/ocd-get-docker.sh >/dev/null
  rm -f /tmp/ocd-get-docker.sh
fi
systemctl enable --now docker >/dev/null 2>&1
docker --version

# Containers are managed as this user.
id deploy >/dev/null 2>&1 || useradd -m -s /bin/bash deploy
usermod -aG docker deploy

# SSH accepts keys only.
sed -i 's/^#\\?PermitRootLogin.*/PermitRootLogin prohibit-password/' /etc/ssh/sshd_config
sed -i 's/^#\\?PasswordAuthentication.*/PasswordAuthentication no/' /etc/ssh/sshd_config
sed -i 's/^#\\?MaxAuthTries.*/MaxAuthTries 3/' /etc/ssh/sshd_config
systemctl reload ssh 2>/dev/null || systemctl reload sshd

cat > /etc/fail2ban/jail.d/ocd.local <<'F2B'
[sshd]
enabled = true
port = ssh
filter = sshd
maxretry = 5
bantime = 3600
findtime = 600
F2B
systemctl enable fail2ban >/dev/null 2>&1
systemctl restart fail2ban

cat > /etc/apt/apt.conf.d/20auto-upgrades <<'AUTOUPGRADE'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
AUTOUPGRADE
systemctl enable unattended-upgrades >/dev/null 2>&1

# Bound host logs so they cannot consume the space apps need. The maintenance
# controller re-applies this drop-in.
mkdir -p /etc/systemd/journald.conf.d
cat > /etc/systemd/journald.conf.d/60-ocd-retention.conf <<'JOURNALD'
[Journal]
SystemMaxUse=500M
SystemKeepFree=1G
RuntimeMaxUse=100M
MaxRetentionSec=7day
JOURNALD
systemctl restart systemd-journald
`;
}

const SETUP_TIMEOUT_MS = 15 * 60_000;

export async function setUpHost(
  server: { ipv4: string; ssh_host_key: string },
  onLine: (line: string) => void,
): Promise<void> {
  const result = await sshExecStreaming(server.ipv4, hostSetupScript(), {
    hostKey: server.ssh_host_key || undefined,
    timeoutMs: SETUP_TIMEOUT_MS,
    onLine: (line) => { if (line.trim()) onLine(line); },
  });
  if (result.exitCode !== 0) {
    throw new Error(`Server setup failed: ${result.stderr.trim().split("\n").slice(-3).join(" | ") || `exit ${result.exitCode}`}`);
  }
}
