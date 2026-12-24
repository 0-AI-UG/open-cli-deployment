# Getting started

This guide goes from an empty server to a running app.

## 1. Choose a server

**A server you have.** It needs Debian or Ubuntu, a public IPv4 address, and SSH
access as root or a user with passwordless sudo. Use a server for OCD alone: OCD
manages its firewall and disables SSH password login.

**A new Hetzner server.** In the [Hetzner Cloud console](https://console.hetzner.cloud/), create a project for
OCD, then open **Security → API tokens** and create a token with **Read & Write**
access. Use a separate project so OCD's resources stay apart from others.

## 2. Create the panel

Docker must be running on your machine. It runs the installer once and is not
needed afterwards.

```sh
ocd bootstrap --domain=panel.example.com --app-domain=apps.example.com
```

To use a server you have, add `--host=<ip>`. If you plan to add more servers, also
pass `--routing-address=<ip>`, the panel server's address on the private network
they share; it cannot be changed later. See
[Servers](../src/cli/skill/assets/docs/servers.md).

OCD asks for anything you leave out. The Hetzner token is read from `HETZNER_API_TOKEN` or
prompted for without being shown. By default a rented panel gets a `cx23` server in
`nbg1` and a 10 GB volume; see `ocd bootstrap --help` to change that.

While the server is set up, create the DNS records at your provider:

| Record | Points at |
| --- | --- |
| `panel.example.com` (A) | The server IP that bootstrap prints |
| `*.apps.example.com` (A) | The same IP, for your apps |

Bootstrap waits up to 15 minutes for the panel record. If your DNS provider offers
a proxy, turn it off for these records. Then finish the account and passkey setup
in the browser; the CLI logs in afterwards.

If bootstrap fails, it removes the server and volume it created; on your own server
it removes the panel but leaves Docker and the firewall. It refuses to run when the
server or Hetzner project already has an OCD panel.

### Without a domain

Leave out `--domain` and the panel uses a `nip.io` address with a self-signed
certificate. Setup requires a passkey, and Chrome and other Chromium browsers do not
allow passkeys on such a site, so use a domain whenever you can.

## 3. Deploy a prebuilt image

```sh
mkdir hello && cd hello
ocd init --image=traefik/whoami --port=80
ocd doctor
ocd deploy
```

`ocd init` places the app on your only server, or asks which one to use. The app
gets `<name>.<base domain>`, unless the manifest sets `domain`: a full hostname, or a
name such as `"shop"` under the default base domain. Create one wildcard record, such
as `*.apps.example.com`, pointing at the panel, and every app under it works.
`ocd domains` lists the base domains and adds more.

## 4. Build from a Dockerfile

Builds run on a server of their own, separate from your apps, and are pushed to an
OCI registry you choose:

```sh
ocd servers create --type=cx23 --location=nbg1 --name=build-1   # or: ocd servers add
ocd runners install --server=build-1
ocd registry login ghcr.io/your-name --username=your-name
ocd source login github.com   # private repositories only
```

Then, in a Git repository with a Dockerfile and a pushed commit:

```sh
ocd init
ocd deploy
```

OCD builds the current commit from the remote, so push before you deploy. To deploy
on every push, see
[Build workers and webhooks](../src/cli/skill/assets/docs/build-workers-and-webhooks.md).

## Use another machine

Install the CLI there and run `ocd login https://panel.example.com`.

## Upgrade

Open **Settings → Panel** and choose **Redeploy latest main**. The panel is briefly
unavailable and returns to the previous version if the new one does not start. This
installs the current `main` branch, which can be newer than the latest release. Then
run the install command again to update the CLI.

Set up [panel backups](panel-protection.md) before you rely on OCD.

## Remove everything

Delete your apps with `ocd delete <app>` and other servers with
`ocd servers delete <name>`. The panel cannot delete itself: reinstall its
server, or remove the server, volume, network, and SSH key in the Hetzner console.
Anything left there keeps being billed.
