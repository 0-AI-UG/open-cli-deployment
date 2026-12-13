<div align="center">

# Open CLI Deployment

**Deploy containers to your own servers with one command.**

[![CI](https://github.com/0-AI-UG/open-cli-deployment/actions/workflows/ci.yml/badge.svg)](https://github.com/0-AI-UG/open-cli-deployment/actions/workflows/ci.yml)
[![Latest release](https://img.shields.io/github/v/release/0-AI-UG/open-cli-deployment)](https://github.com/0-AI-UG/open-cli-deployment/releases/latest)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Container](https://img.shields.io/badge/container-GHCR-blue)](https://github.com/orgs/0-AI-UG/packages/container/package/open-cli-deployment)

</div>

Open CLI Deployment (OCD) is a self-hosted deployment platform. Describe an app in
a small JSON file, run `ocd deploy`, and OCD builds or pulls the image, starts it
on your servers, sets up HTTPS routing, and checks that it is healthy. A web panel
shows what is running; the `ocd` CLI changes it.

<p align="center">
  <img src="docs/screenshots/demo.gif" alt="Adding a server with ocd servers add, deploying an app to it with ocd deploy, and both servers in the OCD panel" width="900">
</p>
<p align="center"><sub>Recorded with the real CLI and panel on demo data; the server work is simulated and sped up.</sub></p>

## Features

- **Your infrastructure.** Use Debian or Ubuntu servers from any provider or your
  own hardware, or let OCD rent them in your Hetzner Cloud project.
- **Build from Git or use any image.** Dockerfiles build on your own build server;
  prebuilt images from any OCI registry need no build setup.
- **Configuration in your repository.** One manifest per app, or a stack manifest
  for several apps that depend on each other.
- **Immutable releases.** Every deployment is pinned to an image digest and kept in
  the history, so you can return to an earlier version.
- **Day-two operations.** Logs, shells, file copies, moves between servers, and
  recovery of failed operations from the CLI.
- **Optional GitHub integration.** Deploy on push, and run GitHub Actions on your
  own servers.

## Requirements

| | |
| --- | --- |
| **A server** | Debian or Ubuntu with root SSH access, or a Hetzner Cloud API token with read and write access so OCD can rent one. |
| **A domain** | A hostname for the panel, such as `panel.example.com`, at any DNS provider. |
| **Your machine** | macOS or Linux (x64 or arm64). Docker is needed once, for `ocd bootstrap`. |

## Quick start

**1. Install the CLI**

```sh
curl -fsSL https://github.com/0-AI-UG/open-cli-deployment/releases/latest/download/install.sh | sh
```

**2. Create your panel**

```sh
ocd bootstrap --host=203.0.113.10 --domain=panel.example.com   # on a server you have
ocd bootstrap --domain=panel.example.com                       # on a new Hetzner server
```

The second form creates one server and one volume, which Hetzner bills to you. OCD
prints the DNS record to create and waits for it. It then opens the browser so you
can create your account and passkey, and logs the CLI in.

**3. Deploy an app**

```sh
mkdir hello && cd hello
ocd init --image=traefik/whoami --port=80
ocd deploy
```

`ocd deploy` prints the app's URL. Until you set a default app domain, that is a
`nip.io` address with a self-signed certificate, so the browser shows a warning.

**4. Add more servers**

```sh
ocd servers add 203.0.113.20 --routing-address=10.0.0.3   # one you have
ocd servers create --type=cx23 --location=nbg1            # a new one at Hetzner
```

The routing address is where your other servers reach this one, usually its private
network, WireGuard, or Tailscale address. OCD installs Docker and manages the
server's firewall.

See [Getting started](docs/getting-started.md) for app domains, building from a
Dockerfile, upgrades, and removing everything again.

## Configuration

`ocd init` writes a `.ocd-deploy.json` like this one, which builds from Git:

```json
{
  "$schema": 1,
  "name": "Example API",
  "build": {
    "repository": "https://github.com/example/example-api.git",
    "branch": "main",
    "dockerfile": "Dockerfile",
    "context": ".",
    "image_repository": "ghcr.io/example/example-api",
    "webhook": false
  },
  "suggested_app_name": "example-api",
  "container_port": 3000,
  "domain": "api.example.com",
  "placement": { "server-1": 1 },
  "health_check": { "path": "/healthz" },
  "environment": "production",
  "env": {
    "NODE_ENV": "production",
    "DATABASE_URL": { "from": "environment.DATABASE_URL" }
  },
  "volume": null
}
```

Secrets stay out of the file: `env` refers to values stored with `ocd envs set`.
The [app manifest](src/cli/skill/assets/docs/app-manifest.md) and
[stack manifest](src/cli/skill/assets/docs/stack-manifest.md) references list every
field.

## How it works

```
 git push / ocd deploy
          │
          ▼
 ┌─────────────────┐   build    ┌──────────────┐   pull by digest   ┌──────────────────┐
 │   OCD panel     │ ─────────▶ │ OCI registry │ ─────────────────▶ │   Your servers   │
 │ desired state,  │  BuildKit  └──────────────┘                    │ Docker + Traefik │
 │ secrets, history│ ──────────── reconcile over SSH ─────────────▶ │ private network  │
 └─────────────────┘                                                └──────────────────┘
```

The panel stores the desired state, encrypted credentials, and deployment history.
Its engine builds images, provisions infrastructure, and keeps the containers on
your servers in line with the manifests over SSH.

## Documentation

- [Getting started](docs/getting-started.md)
- [CLI reference](src/cli/skill/assets/docs/cli-reference.md)
- [All guides](docs/README.md): networking, storage, CI runners, backups, recovery

Coding agents can use the same documentation as a skill:
`ocd skill install --agent <agent>`.

## Project status

OCD runs its maintainers' production workloads but is pre-1.0: manifests and CLI
flags can change between minor releases. Read the
[release notes](https://github.com/0-AI-UG/open-cli-deployment/releases) before
upgrading.

## Contributing

Bug reports and pull requests are welcome. [CONTRIBUTING.md](CONTRIBUTING.md) covers
the setup; `bun run dev:demo` starts the panel with demo data and no cloud account.
Report security issues as described in [SECURITY.md](SECURITY.md), not in a public
issue.

## License

[MIT](LICENSE)
