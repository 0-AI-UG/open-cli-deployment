# Networking and ingress

## Contents

- [Network layers](#network-layers)
- [Private app addressing](#private-app-addressing)
- [Public HTTP routing](#public-http-routing)
- [Internal protocol](#internal-protocol)
- [Health checks](#health-checks)
- [HTTP middleware](#http-middleware)
- [Public ports](#public-ports)
- [Configuration timing](#configuration-timing)

## Network layers

OCD provides three distinct exposure mechanisms:

1. stable private app names on the fleet network;
2. public HTTP/HTTPS domain routing through panel ingress;
3. public TCP/UDP ports on the app's own server, for apps that declare
   `public_ports`.

`public: false` only disables public-domain routing. Private app networking is
separate.

## Private app addressing

Every app receives a fleet-unique virtual IP and stable name:

```text
<app>.ocd.internal
```

OCD keeps `/etc/hosts` and the per-host proxy reconciled across ready servers.
The platform injects:

- `OCD_INTERNAL_URL`
- `OCD_INTERNAL_HOST`
- `OCD_INTERNAL_PORT`

For HTTP-routed apps:

```text
OCD_INTERNAL_URL=http://<app>.ocd.internal
OCD_INTERNAL_HOST=<app>.ocd.internal
OCD_INTERNAL_PORT=80
```

For raw-TCP apps:

```text
OCD_INTERNAL_URL=tcp://<app>.ocd.internal:<container_port>
OCD_INTERNAL_HOST=<app>.ocd.internal
OCD_INTERNAL_PORT=<container_port>
```

A user-defined environment key with the same name wins.

Stack app key `api` publishes its `OCD_INTERNAL_URL` into the stack environment
as `API_URL`.

## Public HTTP routing

With `public: true`, an app receives either:

- the `domain` in its manifest: a full hostname under a base domain, or a name
  without a dot (`"shop"`), which is under the default base domain;
- `<app>.<default base domain>` when base domains are configured;
- a `<app>.<panel-ip>.nip.io` fallback when none are.

List the base domains with `ocd domains` or in Settings → Infrastructure; the first
is the default. Each needs one wildcard `A` record, such as
`*.apps.example.com`, pointing at the panel. OCD then routes every app under it,
so a new app needs no DNS change. An app may also use the base domain itself,
which needs its own `A` record. A wildcard does not cover names below a name
that has a record of its own.

To move an app to another address, change `domain` in its manifest and run
`ocd deploy --config-only`. `ocd app domain <app> <name>` and **Change domain** on
its panel page do the same without the manifest, but a `domain` in the manifest
wins on the next deploy. The containers keep running. `ocd doctor` shows the
address a manifest leads to and any missing DNS record.

OCD never creates, replaces, or deletes DNS records. The panel shows the record
that is missing and its observed status: `pending`, `correct`, or `conflicting`.
Private apps, raw-only endpoints, and `nip.io` fallbacks need none. Public
domains use a Let's Encrypt HTTP-01 certificate per hostname.

Setting `public: false` removes public routing while retaining private access.
OCD reports DNS as not applicable and leaves any existing external record
untouched.

## Internal protocol

`internal_protocol` selects private ingress behavior:

- `http` (default): L7 HTTP routing, portless internal URL, middleware and HTTP
  health checks available;
- `tcp`: raw pass-through to `container_port`, no HTTP middleware/request
  metrics.

Do not set `tcp` merely because a worker has no public endpoint. Set it only
when consumers connect with a raw-TCP protocol. A worker with no listener may
remain HTTP-routed but should disable HTTP health checking, or expose an
appropriate health endpoint.

## Health checks

`health_check.enabled: true` performs a post-deploy HTTP probe. The default path
is `/`. Failure rolls the deployment back.

Setting `health_check.path`:

- requires an absolute, whitespace-free path;
- is valid only for HTTP routing;
- configures the deployment probe;
- enables continuous Traefik health checks so unhealthy replicas leave
  rotation.

`health_check.enabled: false` skips the HTTP response probe but still checks
that the container remains running.

## HTTP middleware

HTTP-routed public apps support:

- per-client rate limiting;
- gzip compression;
- active health-check path.

Rules:

- health paths are invalid for raw TCP;
- rate limit must be `0..1000000`, where zero disables it.

## Public ports

An app with `public_ports` runs on its server's host network and OCD opens
exactly the declared ports in that server's [firewall](servers.md#firewall). Clients connect to the server's public
address directly; nothing passes through the panel. The firewall changes when
the app deploys, moves, changes its ports, or is deleted, and a controller
re-checks every five minutes, repairing drift and closing ports nothing
declares any more. Containers learn the address from `OCD_PUBLIC_IPV4`. See
[App manifest](app-manifest.md#public-ports) for the rules.

## Configuration timing

Ingress-only manifest applications are rendered immediately. Container-injected
values such as `OCD_INTERNAL_URL` update only when a container is recreated.

Examples:

- changing the rate limit or compression can take effect without an image release;
- changing `internal_protocol` resyncs ingress, but recreate the container so
  its `OCD_INTERNAL_*` values match;
- changing `container_port`, environment, memory, or CPU needs a rollout to
  affect running containers.
