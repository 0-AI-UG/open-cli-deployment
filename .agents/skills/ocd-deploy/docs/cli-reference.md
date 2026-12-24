# CLI Quick Reference

This is a task-oriented command map. Run `ocd <command> --help` for every flag
and alias supported by that command.

## Setup

```text
ocd bootstrap [--domain=HOSTNAME] [--app-domain=DOMAIN] [--image=REF] [--no-open]
    --host=IP [--user=USER] [--routing-address=IP]                    # your server
    [--server-type=TYPE] [--location=LOCATION] [--volume-size=GB]     # new at Hetzner
ocd login <panel-url>
ocd init [--image=REF] [--name=NAME] [--port=PORT] [--server=NAME]
    [--domain=NAME] [--image-repository=REF] [--force]
```

`bootstrap` creates a panel on your own server (`--host`) or a new Hetzner server, and needs a running local
Docker. Use a real `--domain`: without one the panel has a self-signed certificate,
on which Chromium browsers refuse the required passkey. `init` writes a starter
`.ocd-deploy.json` for the current directory and deploys nothing.

## Build and delivery

```text
ocd deploy [manifest] [--dry-run] [--config-only] [--app=EXISTING_APP]
    [--commit=sha] [--allow-unknown]
ocd deploy stack [manifest] [--only=web,worker] [--with-dependents]
    [--changed | --all] [--config-only] [--commit=sha]
ocd release <app> --image <repository@sha256:digest>
    [--commit <sha>] [--idempotency-key <key>]
```

Normal deploys apply complete manifest configuration. A build manifest builds
the exact commit on an OCD worker; an image manifest resolves its prebuilt
reference without a worker. `release` is artifact-only and preserves stored
configuration.

## Readiness and build connections

```text
ocd doctor [manifest]
ocd registry <status|login|logout>
ocd source <status|login|logout>
```

Registry credentials are repository-namespace scoped; private source tokens are
host scoped. Public repositories need no source connection. Registry and source
connections are provider-neutral; GitHub is one supported choice rather than a
required account.

## Build infrastructure

```text
ocd runners ls
ocd runners install --server=<name|id> [--name=X]
ocd runners sources
ocd runners webhook-secret <source-id>
ocd runners remove <name|id>
```

Build workers need no GitHub registration. A successful build-manifest deploy
creates a repository source; configure its printed HMAC URL/secret as a GitHub
push webhook.

## App and operations

```text
ocd apps
ocd app show <app> [--storage]
ocd app domain <app> [name-or-hostname]
ocd app deployments <app>
ocd app replicas <app>
ocd app metrics <app> [--since=SEC]
ocd app availability <app>
ocd app events <app>
ocd app reload-env <app> --force
ocd app redeploy <app>
ocd app ip-blocks <app>
ocd app block-ip <app> <ip-or-cidr>...
ocd app unblock-ip <app> <ip-or-cidr>...
ocd logs <app> [--tail=N]
ocd restart <app>
ocd pause <app>
ocd unpause <app>
ocd move <app> --to <server> [--from <server>]
ocd ops [--app=<app>]
ocd ops <id>
ocd ops logs <id> [--tail N] [--since TIME|CURSOR] [--child NAME|ID]
    [--phase STEP] [--follow]
ocd ops cancel <id>
ocd ops retry <id>
ocd ops finalize <id> [--status=auto|done|failed]
```

## Environments and infrastructure

```text
ocd envs <list|show|create|copy|rename|set|generate|unset|deleted|restore|remove|purge>
ocd envs generate <environment> <KEY> [--type=password|username]
ocd domains [ls]
ocd domains add <domain> [--default]
ocd domains default <domain>
ocd domains remove <domain>
ocd servers
ocd servers show <name|id> [--storage]
ocd servers diagnose <name|id>
ocd servers add <ip> --routing-address=<ip> [--name=X] [--user=root]
ocd servers create --type=X --location=X
ocd servers delete <name|id>
ocd servers refresh
ocd servers metrics [name|id] [--since=N]
ocd stack <ls|status|logs|member-logs>
ocd delete <app>
ocd delete stack <name>
ocd resources <ls|volume|volumes|delete>
ocd volumes <list|show|audit|ls|cat|delete>
ocd buckets <list|create|delete>
ocd storage-readers <list|create|revoke>
ocd ssh
ocd cp <app|server>:/absolute/path <local-path> [--force] [--server] [--replica=ID]
```

`ocd cp` streams one regular file from an app container or server to the local
machine. It writes through a temporary file, verifies the received byte count,
and refuses to replace an existing destination unless `--force` is supplied.
Remote-to-local copies only are supported.

`ocd domains` manages the base domains apps live under and shows each one's
wildcard record. OCD never changes DNS itself; create the record once at any DNS
provider.

Buckets live at the S3 endpoint configured in Settings → Infrastructure. Bucket creation and deletion require browser approval;
deletion refuses non-empty buckets and never recursively removes objects.

`ocd volumes` lists block volumes; local directories appear in
`ocd servers show <name|id> --storage` and `ocd app show <app> --storage`.
Declare app-owned object access with manifest `storage` bindings. OCD creates
and injects the scoped token during deployment. Use `ocd storage-readers create`
for external read-only consumers such as a CDN. See
[Environments and secrets](environments-and-secrets.md).

## CI runners

`ocd ci connect github --app-id=ID --installation-id=ID --private-key-file=PATH`
connects a GitHub App. `ocd ci install --server=NAME --repository=OWNER/REPO`
reserves a server. Add `--share-builds` to reuse an existing build worker, or
use `--organization=ORG --runner-group=ID` for selected private repositories. Use `ocd ci ls`, `ocd ci status`, and
`ocd ci <drain|resume|retry|remove> <name|id>` for lifecycle management.
`ocd ci checks SOURCE_ID [--file=POLICY.json]` reads or updates deployment gates.
See [CI runners](ci-runners.md) for setup, policies, and trust requirements.
