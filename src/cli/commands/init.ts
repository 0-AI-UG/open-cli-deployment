import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { get } from "../api.ts";
import { parseCliArgs, positiveIntegerFlag } from "../args.ts";
import { loadConfig } from "../config.ts";
import { BOLD, DIM, GREEN, RESET } from "../format.ts";
import { findRepositoryRoot } from "../manifest.ts";
import { promptLine } from "../prompt.ts";
import { validateDeployManifest } from "../../shared/manifest-validate.ts";

const MANIFEST = ".ocd-deploy.json";

const schema = {
  image: { type: "string" as const },
  name: { type: "string" as const },
  port: { type: "string" as const },
  server: { type: "string" as const },
  domain: { type: "string" as const },
  "image-repository": { type: "string" as const },
  force: { type: "boolean" as const },
  help: { type: "boolean" as const, aliases: ["h"] },
};

function usage(): void {
  console.log(`${BOLD}Usage:${RESET} ocd init [options]

Writes a starter ${MANIFEST} for the current directory. With a Dockerfile and an
origin remote it describes a build; otherwise pass a prebuilt image. Nothing is
deployed. Anything that cannot be detected is asked for, or must be passed as an
option when there is no terminal.

${BOLD}Options:${RESET}
  --image=REF               Deploy a prebuilt image instead of building one
  --name=NAME               App name (default: directory or image name)
  --port=PORT               Port the container listens on (default: Dockerfile EXPOSE)
  --server=NAME             Server to run on (default: the only server on the panel)
  --domain=NAME             Public address: a name under the default base domain, or
                            a full hostname (default: the app name)
  --image-repository=REF    Where OCD pushes builds (default: the connected registry)
  --force                   Replace an existing ${MANIFEST}`);
}

/** App names are DNS labels: they become `<app>.ocd.internal`. */
export function slug(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 63).replace(/-+$/, "");
}

/** `docker.io/library/nginx:alpine@sha256:…` → `nginx` */
export function imageName(image: string): string {
  return image.split("@")[0]!.split("/").pop()!.split(":")[0]!;
}

/** Rewrite an SSH or HTTPS remote to the credential-free HTTPS URL OCD clones. */
export function httpsRemote(remote: string): string | null {
  const match = remote.trim().match(/^(?:https?:\/\/(?:[^@/]+@)?|ssh:\/\/(?:[^@/]+@)?|(?:[^@/]+@))([A-Za-z0-9.-]+)(?::\d+(?=\/))?[:/](.+?)(?:\.git)?\/?$/);
  return match ? `https://${match[1]}/${match[2]}.git` : null;
}

/** The final stage's port, when a Dockerfile declares one literally. */
export function exposedPort(dockerfile: string): number | null {
  const stage = dockerfile.split(/^\s*FROM\s/im).pop()!;
  const match = stage.match(/^\s*EXPOSE\s+(\d+)/im);
  return match ? Number(match[1]) : null;
}

function git(root: string, ...args: string[]): string {
  const result = Bun.spawnSync(["git", "-C", root, ...args], { stdout: "pipe", stderr: "ignore" });
  return result.exitCode === 0 ? result.stdout.toString().trim() : "";
}

async function ask(flag: string, question: string, fallback = ""): Promise<string> {
  if (!process.stdin.isTTY) {
    if (fallback) return fallback;
    throw new Error(`--${flag} is required`);
  }
  const answer = await promptLine(fallback ? `${question} [${fallback}]: ` : `${question}: `) || fallback;
  if (!answer) throw new Error(`--${flag} is required`);
  return answer;
}

async function chooseServer(loggedIn: boolean): Promise<string> {
  if (!loggedIn) return ask("server", "Server name (see `ocd servers`)");
  const servers = await get<Array<{ name: string }>>("/api/servers");
  if (servers.length === 0) throw new Error("The panel has no servers. Add yours with `ocd servers add <ip>`, or rent one from Hetzner with `ocd servers create`");
  if (servers.length === 1) return servers[0]!.name;
  console.log(`${DIM}Servers:${RESET} ${servers.map((server) => server.name).join(", ")}`);
  const name = await ask("server", "Server to run on");
  if (!servers.some((server) => server.name === name)) throw new Error(`Server not found: ${name}`);
  return name;
}

/** The connected registry namespace, or the one that belongs to the Git host. */
async function defaultImageRepository(loggedIn: boolean, repository: string, name: string): Promise<string> {
  if (loggedIn) {
    const { registry } = await get<{ registry: { connected: boolean; scope: string } }>("/api/connections");
    if (registry.connected) return `${registry.scope}/${name}`;
  }
  const url = new URL(repository);
  const path = url.pathname.slice(1).replace(/\.git$/, "").toLowerCase();
  if (url.hostname === "github.com") return `ghcr.io/${path}`;
  if (url.hostname === "gitlab.com") return `registry.gitlab.com/${path}`;
  return "";
}

export async function init(args: string[]): Promise<void> {
  const { flags } = parseCliArgs(args, schema, { maxPositionals: 0 });
  if (flags.help) return usage();
  const text = (name: string) => (typeof flags[name] === "string" ? (flags[name] as string).trim() : "");
  const port = positiveIntegerFlag(flags.port, "port", { max: 65_535 });

  const path = resolve(MANIFEST);
  if (existsSync(path) && !flags.force) throw new Error(`${MANIFEST} already exists. Edit it, or pass --force to replace it`);

  const directory = dirname(path);
  const root = findRepositoryRoot(path);
  const repository = root ? httpsRemote(git(root, "remote", "get-url", "origin")) : null;
  const dockerfile = join(directory, "Dockerfile");
  const builds = !text("image") && !!root && !!repository && existsSync(dockerfile);

  const image = builds ? "" : text("image") || await ask("image", "No Dockerfile with a Git remote found. Prebuilt image to deploy (for example nginx:alpine)");
  const name = slug(text("name") || (builds ? basename(directory) : imageName(image)));
  if (!name) throw new Error("--name must contain a letter or digit");

  const config = loadConfig();
  const loggedIn = !!(config?.token || process.env.OCD_TOKEN);

  let source: Record<string, unknown> = { image };
  if (builds) {
    const context = relative(root!, directory).replaceAll("\\", "/");
    source = {
      build: {
        repository: repository!,
        branch: git(root!, "branch", "--show-current") || "main",
        dockerfile: context ? `${context}/Dockerfile` : "Dockerfile",
        context: context || ".",
        image_repository: text("image-repository") ||
          await defaultImageRepository(loggedIn, repository!, name) ||
          await ask("image-repository", "Image repository to push builds to (for example registry.example.com/team/app)"),
        webhook: false,
      },
    };
  }

  const exposed = builds ? exposedPort(readFileSync(dockerfile, "utf8")) : null;
  const manifest = {
    $schema: 1,
    name,
    ...source,
    suggested_app_name: name,
    container_port: port ?? exposed ?? Number(await ask("port", "Port the container listens on")),
    placement: { [text("server") || await chooseServer(loggedIn)]: 1 },
    ...(text("domain") ? { domain: text("domain") } : {}),
    health_check: { path: "/" },
    volume: null,
  };
  validateDeployManifest(manifest, MANIFEST);

  writeFileSync(path, `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`${GREEN}Created ${MANIFEST}${RESET} for ${BOLD}${name}${RESET}`);
  console.log(`${DIM}Check it with${RESET} ocd doctor${DIM}, then run${RESET} ocd deploy`);
}
