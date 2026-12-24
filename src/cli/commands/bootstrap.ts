import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseCliArgs, positiveIntegerFlag } from "../args.ts";
import { openBrowser } from "../browser.ts";
import { panelFetcher, savePanelUrl, usesSelfSignedTls } from "../config.ts";
import { BOLD, DIM, GREEN, RESET, YELLOW } from "../format.ts";
import { promptHidden, promptLine } from "../prompt.ts";
import { authorizeHost, isPrivateAddress } from "../host-access.ts";
import { VERSION } from "../version.ts";
import { login } from "./login.ts";
import { doctor } from "./doctor.ts";

const DEFAULT_IMAGE = `ghcr.io/0-ai-ug/open-cli-deployment:${VERSION === "dev" ? "latest" : VERSION}`;

type BootstrapConfig = {
  panel_image_ref: string;
  domain?: string;
  base_domains?: string[];
  server_type?: string;
  server_location?: string;
  volume_size?: number;
  host?: { ipv4: string; routing_address: string; ssh_host_key: string; ssh_private_key: string; ssh_public_key: string };
};

const schema = {
  host: { type: "string" as const },
  user: { type: "string" as const },
  "routing-address": { type: "string" as const },
  domain: { type: "string" as const },
  "app-domain": { type: "string" as const },
  "server-type": { type: "string" as const },
  location: { type: "string" as const },
  "volume-size": { type: "string" as const },
  image: { type: "string" as const },
  "no-open": { type: "boolean" as const },
};

function stringFlag(flags: Record<string, boolean | string | string[]>, name: string): string {
  const value = flags[name];
  return typeof value === "string" ? value.trim() : "";
}

function usage(): void {
  console.log(`${BOLD}Usage:${RESET} ocd bootstrap [options]

Interactively create a panel, on your own server or on a new Hetzner server.
This command does not require an existing panel login.

${BOLD}On your own server${RESET} (Debian or Ubuntu):
  --host=IP                 Server to install the panel on, reached with your SSH
  --user=USER               SSH user with root or passwordless sudo (default: root)
  --routing-address=IP      Address your other servers will reach it at
                            (default: its private address, if it has exactly one)

${BOLD}On a new Hetzner server${RESET} (without --host):
  --server-type=TYPE        Server type (default: cx23)
  --location=LOCATION       Location (default: nbg1)
  --volume-size=GB          Panel volume size (default: 10)
The API token is read from HETZNER_API_TOKEN, or prompted for.

${BOLD}Options:${RESET}
  --domain=HOSTNAME         Panel hostname (recommended); omit for a self-signed
                            nip.io address, which Chromium browsers cannot set up
  --app-domain=DOMAIN       Base domain for apps, for example apps.example.com
  --image=REF               Bootstrap image tag or digest
  --no-open                 Do not open the setup page after deployment

Requires Docker on this machine, only while the installer runs. Without a
terminal, unset options use their defaults.`);
}

async function capture(command: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const child = Bun.spawn(command, { stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, stdout, stderr };
}

async function runStreaming(command: string[], env?: Record<string, string>): Promise<{ code: number; output: string }> {
  console.log(`${DIM}$ ${command.join(" ")}${RESET}`);
  const child = Bun.spawn(command, {
    stdout: "pipe",
    stderr: "pipe",
    stdin: "inherit",
    env: env ? { ...Bun.env, ...env } : undefined,
  });
  let output = "";
  const pump = async (stream: ReadableStream<Uint8Array>, target: "stdout" | "stderr") => {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const text = decoder.decode(value, { stream: true });
      output += text;
      (target === "stdout" ? globalThis.process.stdout : globalThis.process.stderr).write(text);
    }
  };
  const [, , code] = await Promise.all([pump(child.stdout, "stdout"), pump(child.stderr, "stderr"), child.exited]);
  return { code, output };
}

async function requireDocker(): Promise<void> {
  if (!Bun.which("docker")) {
    throw new Error("Docker is required to run the one-time installer. Install it from https://docs.docker.com/get-docker/ and retry");
  }
  const info = await capture(["docker", "info", "--format", "{{.ServerVersion}}"]);
  if (info.code !== 0) throw new Error("Docker is installed but not running. Start Docker and retry");
}

/** Optional settings are only asked for interactively; scripts and CI get the
 * documented default instead of a prompt nobody can answer. */
async function optionalSetting(value: string, question: string): Promise<string> {
  return value || (process.stdin.isTTY ? promptLine(question) : "");
}

async function resolveImage(image: string): Promise<string> {
  const pulled = await runStreaming(["docker", "pull", image]);
  if (pulled.code !== 0) throw new Error(`Unable to pull bootstrap image ${image}`);
  if (image.includes("@sha256:")) return image;
  const inspected = await capture(["docker", "image", "inspect", image, "--format", "{{index .RepoDigests 0}}"]);
  const digest = inspected.stdout.trim();
  if (inspected.code !== 0 || !digest.includes("@sha256:")) {
    throw new Error(`Docker did not return an immutable digest for ${image}`);
  }
  return digest;
}

async function waitForBrowserSetup(panelUrl: string, insecureTls: boolean): Promise<void> {
  const fetchPanel = panelFetcher(insecureTls);
  const deadline = Date.now() + 30 * 60 * 1000;
  let lastMessage = 0;
  let accountCreated = false;
  console.log(`${DIM}Waiting for first-user and passkey setup…${RESET}`);
  while (Date.now() < deadline) {
    try {
      const response = await fetchPanel(`${panelUrl}/api/setup/status`, {
        signal: AbortSignal.timeout(5_000),
      });
      if (response.ok) {
        const status = await response.json() as { setupComplete?: boolean; authenticationReady?: boolean };
        if (status.authenticationReady) return;
        if (status.setupComplete && !accountCreated) {
          accountCreated = true;
          console.log(`${GREEN}First user created.${RESET} Waiting for passkey registration…`);
        }
      }
    } catch {
      // DNS propagation and certificate issuance can legitimately take a few minutes.
    }
    if (Date.now() - lastMessage >= 30_000) {
      console.log(`${DIM}Still waiting at ${panelUrl}; finish setup in the browser.${RESET}`);
      lastMessage = Date.now();
    }
    await Bun.sleep(2_000);
  }
  throw new Error(`Timed out waiting for browser setup. The panel is running: finish setup at ${panelUrl}, then run: ocd login ${panelUrl}`);
}

/** A keypair only the new panel will hold; the operator's own key stays private. */
async function createPanelKeyPair(): Promise<{ privateKey: string; publicKey: string }> {
  const dir = mkdtempSync(join(tmpdir(), "ocd-key-"));
  try {
    const path = join(dir, "id_ed25519");
    const result = await capture(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-C", "open-cli-deployment", "-f", path]);
    if (result.code !== 0) throw new Error(`ssh-keygen failed: ${result.stderr.trim()}`);
    return { privateKey: readFileSync(path, "utf8"), publicKey: readFileSync(`${path}.pub`, "utf8").trim() };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function chooseRoutingAddress(requested: string, addresses: string[], ip: string): string {
  const has = `The server has: ${addresses.join(", ")}`;
  if (requested) {
    if (!addresses.includes(requested)) throw new Error(`--routing-address ${requested} is not configured on the server. ${has}`);
    return requested;
  }
  const privateAddresses = addresses.filter(isPrivateAddress);
  if (privateAddresses.length === 1) return privateAddresses[0];
  if (privateAddresses.length === 0 && addresses.includes(ip)) return ip;
  throw new Error(`Choose the address your other servers will use with --routing-address. ${has}`);
}

async function prepareHost(ip: string, user: string, routingAddress: string): Promise<NonNullable<BootstrapConfig["host"]>> {
  const keys = await createPanelKeyPair();
  const host = await authorizeHost(ip, user, keys.publicKey);
  return {
    ipv4: ip,
    routing_address: chooseRoutingAddress(routingAddress, host.addresses, ip),
    ssh_host_key: host.sshHostKey,
    ssh_private_key: keys.privateKey,
    ssh_public_key: keys.publicKey,
  };
}

export async function bootstrap(args: string[]): Promise<void> {
  if (args.includes("--help") || args.includes("-h")) return usage();
  const { flags } = parseCliArgs(args, schema, { maxPositionals: 0 });
  const hostIp = stringFlag(flags, "host");
  const rentOnly = ["server-type", "location", "volume-size"].filter((name) => hostIp && flags[name] !== undefined);
  const hostOnly = ["user", "routing-address"].filter((name) => !hostIp && flags[name] !== undefined);
  if (rentOnly.length) throw new Error(`--${rentOnly[0]} applies to a new Hetzner server and cannot be combined with --host`);
  if (hostOnly.length) throw new Error(`--${hostOnly[0]} requires --host`);
  const serverType = stringFlag(flags, "server-type") || "cx23";
  const location = stringFlag(flags, "location") || "nbg1";
  const volumeSize = positiveIntegerFlag(flags["volume-size"], "volume-size", { defaultValue: 10 })!;
  await requireDocker();

  if (hostIp) console.log(`This installs the panel on ${BOLD}${hostIp}${RESET}, disables SSH password login there and takes over its firewall.\n`);
  else console.log(`This creates a ${BOLD}${serverType}${RESET} server and a ${BOLD}${volumeSize} GB${RESET} volume in ${BOLD}${location}${RESET}, billed to your Hetzner account.\n`);
  const domain = await optionalSetting(stringFlag(flags, "domain"), "Panel domain, for example panel.example.com: ");
  if (!domain) {
    console.log(`${YELLOW}Without a domain the panel uses a self-signed certificate.${RESET} Chrome and other Chromium browsers
refuse to register the required passkey on such a site, so setup needs a browser that allows it.
Use a (sub)domain you control if you can.`);
    if (process.stdin.isTTY && !/^y(es)?$/i.test(await promptLine("Continue without a domain? [y/N] "))) {
      throw new Error("Cancelled; nothing was created");
    }
  }
  const appDomain = await optionalSetting(stringFlag(flags, "app-domain"), "Base domain for apps, for example apps.example.com (optional): ");
  if (!hostIp && !process.env.HETZNER_API_TOKEN) {
    const token = process.stdin.isTTY ? await promptHidden("Hetzner API token (read & write): ") : "";
    if (!token) throw new Error("HETZNER_API_TOKEN is required");
    process.env.HETZNER_API_TOKEN = token;
  }

  const imageRef = await resolveImage(stringFlag(flags, "image") || DEFAULT_IMAGE);
  const host = hostIp
    ? await prepareHost(hostIp, stringFlag(flags, "user") || "root", stringFlag(flags, "routing-address"))
    : undefined;
  const generatedDir = mkdtempSync(join(tmpdir(), "ocd-bootstrap-"));
  const configPath = join(generatedDir, "panel.json");
  try {
    const config: BootstrapConfig = {
      panel_image_ref: imageRef,
      ...(domain ? { domain } : {}),
      ...(appDomain ? { base_domains: [appDomain] } : {}),
      ...(host ? { host } : { server_type: serverType, server_location: location, volume_size: volumeSize }),
    };
    const expectedUrl = domain ? `https://${domain}` : "";

    writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });

    console.log(`\n${BOLD}Bootstrapping OCD panel${RESET}`);
    const dockerArgs = [
      "docker", "run", "--rm", "-v", `${configPath}:/config.json:ro`,
      "-e", "OCD_AUTO_DEPLOY=/config.json", ...(host ? [] : ["-e", "HETZNER_API_TOKEN"]), imageRef,
    ];

    const result = await runStreaming(dockerArgs);
    if (result.code !== 0) throw new Error("Panel bootstrap failed; review the output above");
    const deployed = result.output.match(/Panel deployed (?:to|:) https:\/\/([^\s]+)/)?.[1];
    const panelUrl = deployed ? `https://${deployed}` : expectedUrl;
    if (!panelUrl) throw new Error("Bootstrap succeeded but did not report the panel URL");
    const insecureTls = usesSelfSignedTls(panelUrl);
    console.log(`\n${GREEN}Panel bootstrap completed.${RESET}`);
    savePanelUrl(panelUrl, insecureTls);
    console.log(`Finish first-user and passkey setup at ${BOLD}${panelUrl}${RESET}`);
    if (!flags["no-open"]) openBrowser(panelUrl);
    await waitForBrowserSetup(panelUrl, insecureTls);
    console.log(`${GREEN}Browser setup complete.${RESET} Starting CLI authentication…`);
    await login([panelUrl], { insecureTls });
    await doctor([]);
    console.log(`\n${BOLD}Deploy your first app${RESET}\n  ocd init      Create a manifest for this directory\n  ocd deploy    Deploy it`);
  } finally {
    rmSync(generatedDir, { recursive: true, force: true });
  }
}
