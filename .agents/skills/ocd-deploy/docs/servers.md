# Servers

An OCD server is a Debian or Ubuntu machine, x86-64 or ARM64, that OCD reaches as
root over SSH, that runs Docker, and that has an IPv4 address every other OCD
server can reach. It does not matter where it is hosted. OCD can also rent servers
from Hetzner Cloud for you.

```bash
ocd servers
ocd servers show <name|id>
ocd servers add <ip> --routing-address=<ip> [--name=X] [--user=root]
ocd servers create --type=X --location=X [--name=X]
ocd servers delete <name|id>
```

Adding, creating, and deleting servers are browser-confirmed. Direct SSH remains
available through `ocd ssh`.

## Add a server you have

`ocd servers add` uses your own SSH access once, to authorize the panel's key and
read the server's host key. OCD then installs Docker, disables SSH password login,
and takes over the server's firewall. Requirements:

- SSH on port 22 and root logins with a key (`PermitRootLogin prohibit-password`).
  With `--user`, that user needs passwordless sudo.
- No active `ufw`. OCD manages the firewall itself.
- A network shared with the other servers.

`--routing-address` is this server's address on that network: the provider's
private network, WireGuard, or Tailscale. OCD does not build the network, and it
refuses a server that cannot connect to every other server, in both directions. A
public address works, but traffic between apps on different servers then crosses
the internet unencrypted. The address cannot be changed later, and 10.96.0.0/16 is
reserved for OCD.

Deleting an added server destroys its apps and removes OCD's services, firewall,
and SSH key; the machine and Docker stay. OCD refuses while the server still holds
local volumes, so permanently delete those first.

## Rent a server from Hetzner

`ocd servers create` needs a Hetzner Cloud API token in **Settings →
Infrastructure**. OCD creates the billable server and joins it to a private Hetzner
network. Deleting such a server deletes the machine. A Hetzner network only reaches
Hetzner servers; to mix in others, every server needs a routing address on one
shared network.

## Firewall

OCD owns one nftables table, `inet ocd-firewall`, on every server. Incoming traffic
is dropped except SSH, HTTP, HTTPS, ICMP, traffic from other OCD servers and local
containers, and the `public_ports` of apps placed on that server. Ports Docker
publishes are reachable from OCD servers only. A controller repairs the table every
five minutes, so do not add rules to it; use a table of your own, or
`public_ports`.

When the rules change, the server restores the previous ones after 60 seconds
unless OCD can still connect. A firewall of your provider applies in addition: it
must allow TCP 22, 80, and 443, traffic between the servers, and public ports.

## Liveness

Every 30 seconds OCD checks that each server answers SSH, runs Docker, and still
has its routing address. After four failures it is `unavailable` and its replicas
`unhealthy`, until a check succeeds. OCD does not move apps or delete servers on
its own.

## Volumes

- `local-directory` is a directory under `/var/lib/ocd/volumes` on one server. It
  shares that server's disk and cannot be moved. Servers you add use it by default.
- `hetzner-block` is a Hetzner volume, available on servers OCD rented there. It is
  the default on them, billed separately, and can be moved to another server in the
  same location.

See [Storage](scaling-storage-and-placement.md#storage).

## Object storage

Set the HTTPS endpoint, region, access key, and secret key of any S3-compatible
service in **Settings → Infrastructure**. OCD uses this one connection for buckets,
app storage bindings, external readers, and panel backups. Rotate its keys in place.
After the endpoint or region changes, redeploy apps with storage bindings and
recreate external readers.

## DNS

DNS stays operator-managed. Add base domains with `ocd domains add <domain>`,
then create one wildcard `A` record for each at your DNS provider.

## Dedicated build capacity

Install an OCD BuildKit worker on an empty server explicitly with
`ocd runners install --server=<name>`. OCD then rejects that server in app
placements and prevents its deletion until the worker is removed. See
[Build workers and webhooks](build-workers-and-webhooks.md) for the trust
boundary and commands.
