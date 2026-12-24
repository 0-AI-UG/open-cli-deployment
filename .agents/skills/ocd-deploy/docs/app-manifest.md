# App Manifest

The default `.ocd-deploy.json` is complete desired configuration for one app.
Unknown fields are rejected by default.

## Example

```json
{
  "$schema": 1,
  "name": "API",
  "suggested_app_name": "api",
  "build": {
    "repository": "https://git.example.com/team/product.git",
    "branch": "main",
    "dockerfile": "apps/api/Dockerfile",
    "context": ".",
    "image_repository": "registry.example.com/team/api",
    "webhook": false
  },
  "container_port": 3000,
  "environment": "production",
  "env": { "DATABASE_URL": { "from": "environment.DATABASE_URL" } },
  "domain": "api.example.com",
  "public": true,
  "placement": { "server-2": 1, "server-3": 1 },
  "health_check": { "mode": "http", "path": "/health", "expected_statuses": [200] },
  "volume": null
}
```

## Placement

`placement` is required. It maps server names (as shown by `ocd servers`, or a
numeric server ID) to the number of replicas that server runs, for example
`{"server-2": 1}` or `{"server-2": 1, "server-3": 1}`. OCD runs exactly
this; it never picks servers or replica counts. Apps with a `volume` must be
placed on exactly one server with one replica. See
[Placement](scaling-storage-and-placement.md#placement).

## Image source

Declare exactly one of `build` or `image`.

`image` is one OCI image-reference string, including Docker Hub shorthand such
as `postgres:17-alpine`. OCD resolves tags to a registry digest before changing
desired state and always runs the immutable digest.

For source builds, `build` contains:

- `repository`: HTTPS Git URL. Public or accessible with the configured
  read-only Git checkout token.
- `branch`: webhook branch, default `main`.
- `dockerfile`: safe repository-relative Dockerfile path.
- `context`: safe repository-relative Docker build context.
- `image_repository`: OCI repository where OCD pushes the build, without a tag
  or digest.
- `platform`: optional `linux/amd64`; this is the only supported runtime ABI.
- `cache`: optional boolean; `false` disables registry-backed BuildKit cache.
- `webhook`: whether signed push delivery is enabled, default `true`. The
  current push-webhook protocol integration is GitHub; use `false` with other
  Git providers and deploy exact commits through the CLI.

Paths must not be absolute, contain `..`, or use backslashes. Credentials never
belong in this object.

## Native build checks

A build can declare checks that execute on the OCD build server without
GitHub Actions:

    "checks": {
      "command": ["bash", "tooling/ci/ocd-check.sh"],
      "timeout_seconds": 3600
    }

Checks run at the exact requested commit before registry login, image builds,
or publication, including when unchanged image inputs can be reused. Identical
commands/timeouts shared by stack members execute once. A failure or timeout
fails the operation and prevents its rollout. The default timeout is 1800
seconds; the allowed range is 1–7200 seconds.

OCD prepares complete Git history, uses the existing build-host lock, streams
output into operation logs, and passes OCD_BUILD_COMMIT and
OCD_BUILD_OPERATION_ID. Commands are argv arrays, not shell snippets.
Credentials never belong in these arguments. The command runs as the build user and can control Docker on the host.\nEnable it only for mutually trusted repositories, never untrusted forks.

Check scripts must clean up their resources. Label temporary Docker containers
and networks io.ocd.operation=$OCD_BUILD_OPERATION_ID so OCD also removes them
after cancellation or timeout. Do not label production resources.
iOS checks still require a separate Mac with Xcode.

## Other top-level fields

`$schema`, `$llm`, `name`, `description`, `icon`, `build`, `image`,
`container_port`, `env`, `outputs`, `storage`, `command`, `cap_add`,
`environment`, required `volume` (`null` for none),
`suggested_app_name`, `domain`, `placement`, `public`, `memory_mb`,
`cpu_limit`, `health_check`, `internal_protocol`, `rate_limit_rps`,
`compress`, and `public_ports` retain their normal complete-desired-state
semantics.

The `env` object maps variable names to literal strings or `{ "from":
"environment.KEY" }` / `{ "from": "apps.MEMBER.outputs.KEY" }` references.
Only mapped values are delivered; missing references fail deployment. No values
are generated or written to shared environments during deployment.

The `outputs` map defines `{ "template": "...", "secret": true }` values for
stack consumers. Templates accept `{app.host}`, `{app.port}`, and `{env.KEY}`.
Secrets propagate from referenced values; mark other sensitive outputs with
`secret: true`. See [Environments and secrets](environments-and-secrets.md).

Primary volumes are grow-only. Omission of `environment` detaches a standalone
app; stack members inherit their stack selection. Explicit `null` detaches.
`domain` is a full hostname under a base domain (`"shop.example.com"`), or a name
under the default base domain (`"shop"`). A new app without one gets its app name.
Omission retains an existing app's value; an empty string clears it. Changing it
only updates routing.

## Public ports

Most apps need only HTTP(S) through panel ingress and private access on the
fleet network. A service that must be reachable on its own ports from the
internet, such as a TURN relay or a game server, declares `public_ports`:

```json
{
  "name": "TURN relay",
  "image": "coturn/coturn:4.7.0",
  "container_port": 3478,
  "public": false,
  "placement": { "turn-1": 1 },
  "health_check": { "mode": "container" },
  "volume": null,
  "public_ports": [
    { "port": 3478, "protocol": "udp" },
    { "port": 3478, "protocol": "tcp" },
    { "port": "49160-49999", "protocol": "udp" }
  ]
}
```

Each entry is `{ "port", "protocol" }`: `port` is an integer or an inclusive
`"start-end"` range, `protocol` is `tcp` or `udp`. Declaring any public port
changes how the app runs:

- The container runs on its server's host network (`--network host`): it binds
  its ports on the server itself and nothing is published through Docker, so
  large UDP ranges cost nothing extra. The app's private name
  `<app>.ocd.internal` still reaches it on `container_port`.
- OCD opens exactly the declared ports to the internet, on IPv4 and IPv6, in
  that server's firewall, and closes them when the entry, the app, or the server's placement
  goes away. Every other port stays closed.
- Each placed server runs exactly one replica (`placement` values of `1`); a
  port can be held by one app per server, and a deploy that overlaps another
  app's ports on a shared server fails before anything changes.
- `health_check.mode` must be `container`, `exec`, or `heartbeat`; the HTTP
  probe needs a published port.
- Releases replace the container in place (stop, then start), so the ports
  are briefly unavailable during a rollout.
- Ports OCD uses itself are refused: TCP 22, 80, 443, and TCP 10000-20199
  (replica ports, the VIP proxy, and internal ingress).

Every app container gets `OCD_PUBLIC_IPV4`, the public IPv4 of the server it
runs on (an `env` entry with the same name wins), so a relay can advertise its
own address. `ocd app show` and the panel list the ports and the servers'
addresses; point DNS at those addresses yourself. `ocd doctor` checks a
manifest's ports against the apps already placed on its servers.

## Object storage bindings

`storage` maps binding names to `{ bucket, prefix, permissions, generation? }` in
OCD's object storage connection. Permissions are `read`
(GET/HEAD), `write` (PUT), `delete`, and `list`. Prefix is explicit: use `""` for
bucket root or a relative prefix ending in `/`. Bucket creation is separate.

OCD creates a private token per app binding. `primary` injects `OCD_STORAGE_TOKEN`
and `OCD_STORAGE_URL`; `media` injects `OCD_MEDIA_STORAGE_TOKEN` and
`OCD_MEDIA_STORAGE_URL`. Values are injected independently of the env map and are
read-only. Use the OCD storage client, not a standard S3 SDK with this token.
Increment `generation` to rotate. Old grants are retired after replicas attest
to the new configuration. Removing `storage` removes the app's bindings.

## Notifications

`notifications` declares private topics on OCD's managed ntfy service:

```json
{
  "notifications": {
    "primary": { "permissions": ["publish"], "generation": 0 }
  }
}
```

Enable shared ntfy and app access in Settings → Panel first. OCD injects
`OCD_NTFY_URL`, `OCD_NTFY_TOPIC`, and `OCD_NTFY_TOKEN`; named bindings use
`OCD_<NAME>_NTFY_*`. Permissions are `publish` and/or `subscribe`. Apps can use `OcdNtfyClient.fromEnv(process.env)`
from the local `@0-ai-ug/ocd-ntfy-client` package (`packages/ntfy-client`) to
publish, or `subscribe(signal)` to stream
JSON events; pass a binding name to `fromEnv` for named bindings. In a Bun app
with this repository checked out nearby, install it with
`bun add file:../open-cli-deployment/packages/ntfy-client` (adjust the path);
independent build repositories must vendor the source until it is published.
The native ntfy
API also works with the injected bearer token. These are managed topic-scoped
grants; there is no separate manual notification grant/revoke CLI.
Each app has isolated topics. Increment `generation`
to rotate credentials; old credentials retire after rollout attestation.
Removing `notifications` removes the bindings. Settings → Panel → Shared notifications configures
personal platform alerts independently of application messages.

`build.inputs` optionally declares the complete literal repository-relative files
and directories consumed by a Dockerfile. OCD fingerprints their Git tree entries,
the Dockerfile and Docker ignore rules, recipe, platform and repository. An
unchanged fingerprint reuses a registry-verified immutable digest across commits;
missing cached artifacts build normally. Include every COPY/bind source and update
this list when adding inputs. Omit it to always invoke BuildKit; `cache: false`
disables reuse too. Input tags are transport only, never runtime image identity.
