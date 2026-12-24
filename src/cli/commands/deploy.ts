import { get, getApps, post, type App } from "../api.ts";
import { describeDns } from "./app.ts";
import { followOp } from "../ops.ts";
import { BOLD, DIM, GREEN, RED, RESET, YELLOW } from "../format.ts";
import {
  manifestRepoLocation,
  readManifest,
  manifestHash,
  localGitCommit,
} from "../manifest.ts";
import { withWebConfirmation } from "../confirm.ts";
import { parseCliArgs } from "../args.ts";
import { ensureBuildReadiness } from "../deploy-readiness.ts";

interface Environment {
  id: number;
  name: string;
  env_vars?: Array<{ key: string }>;
}

async function resolveEnvironment(name: string): Promise<Environment> {
  const list = await get<Environment[]>("/api/environments");
  const lower = name.toLowerCase();
  const env = list.find((e) => e.name.toLowerCase() === lower);
  if (env) return env;

  console.error(`Environment not found: ${name}`);
  console.error(`Available: ${list.map((e) => e.name).join(", ") || "(none)"}`);
  process.exit(1);
}

async function parseFlags(args: string[]): Promise<{
  manifestPath: string;
  appName?: string;
  help: boolean;
  dryRun: boolean;
  configOnly: boolean;
  allowUnknown: boolean;
  commit?: string;
}> {
  const parsed = parseCliArgs(args, {
    app: { type: "string" },
    help: { type: "boolean", aliases: ["h"] },
    "dry-run": { type: "boolean" },
    "config-only": { type: "boolean" },
    "allow-unknown": { type: "boolean" },
    commit: { type: "string" },
  }, { maxPositionals: 1 });
  const manifestPath = parsed.positionals[0] || ".ocd-deploy.json";
  const appName = parsed.flags.app as string | undefined;
  const commit = parsed.flags.commit as string | undefined;
  if (commit !== undefined && !/^[a-f0-9]{7,64}$/i.test(commit)) {
    throw new Error("--commit must contain 7-64 hexadecimal characters");
  }
  return {
    manifestPath, appName, commit,
    help: parsed.flags.help === true,
    dryRun: parsed.flags["dry-run"] === true,
    configOnly: parsed.flags["config-only"] === true,
    allowUnknown: parsed.flags["allow-unknown"] === true,
  };
}

/** Builds need the exact commit. For prebuilt images it is provenance only, so a
 * manifest outside Git (or in a repository without commits) is fine. */
function sourceRevision(manifestPath: string, required: boolean): string | undefined {
  try {
    return localGitCommit(manifestPath);
  } catch (error) {
    if (required) throw error;
    return undefined;
  }
}

/** A freshly deployed app, for its public address and DNS state. */
async function deployedApp(appName: string): Promise<App | undefined> {
  return (await getApps().catch(() => [])).find((candidate) => candidate.name === appName);
}

export async function deploy(args: string[]): Promise<void> {
  if (args[0] === "stack") {
    const { stackUp } = await import("./stack.ts");
    await stackUp(args.slice(1));
    return;
  }

  const { manifestPath, appName, help, dryRun, configOnly, allowUnknown, commit } = await parseFlags(args);

  if (help) {
    console.error(`${BOLD}Usage:${RESET} ocd deploy [manifest] [options]

Deploys the manifest's declared source. OCD either builds the current Git
commit and pushes it to build.image_repository, or resolves a prebuilt image
reference. The runtime always receives an immutable registry digest.

The manifest env map defines exactly which runtime variables are injected.
References read existing values; manage those separately with ocd envs set.
Omitting environment detaches the app's environment.

The manifest's placement declares exactly which servers run the app and how
many replicas each runs; OCD never picks servers. Move an existing app with
ocd move <app> --to <server>.

${BOLD}Arguments:${RESET}
  [manifest]                 Path to manifest (default: .ocd-deploy.json)

${BOLD}Subcommands:${RESET}
  stack [manifest]           Deploy a multi-app stack (default: ocd-stack.json)
                             See \`ocd deploy stack --help\`.

${BOLD}Options:${RESET}
  --app=<name>               Apply to an explicit existing app.
  --commit=<sha>             Record the source revision as deployment provenance
  --dry-run                  Show the desired-configuration diff without applying or deploying
  --config-only              Apply config; runtime changes reuse the current image
  --allow-unknown            Warn about unknown manifest keys instead of failing`);
    process.exit(0);
  }

  const location = manifestRepoLocation(manifestPath);
  const manifest = readManifest(location.fullPath, { allowUnknown });
  const sourceCommit = commit ?? sourceRevision(location.fullPath, !!manifest.build);
  if (manifest.build) {
    console.log(`${DIM}Build:${RESET}    ${manifest.build.repository}#${sourceCommit!.slice(0, 12)}`);
  }
  console.log(`${DIM}Image:${RESET}    ${manifest.image ?? manifest.build?.image_repository}`);
  console.log(`${DIM}Manifest:${RESET} ${location.path} ${BOLD}(${manifest.name})${RESET}`);

  const name = appName || manifest.suggested_app_name ||
    (manifest.image ?? manifest.build!.image_repository).split("/").pop()!.split("@")[0].split(":")[0];
  const port = manifest.container_port ?? 3000;
  const environment = typeof manifest.environment === "string"
    ? await resolveEnvironment(manifest.environment)
    : null;
  if (environment) console.log(`${DIM}Env:${RESET}      ${environment.name}`);

  const healthMode = manifest.health_check?.mode ??
    (manifest.health_check?.enabled === false ? "container" : "http");

  const body = {
    apply_mode: "manifest" as const,
    app_name: name,
    delivery_source: manifest.build ? "build" as const : "image" as const,
    container_port: port,
    domain: manifest.domain,
    image_ref: manifest.image,
    build: manifest.build,
    git_commit: sourceCommit,
    env: manifest.env ?? {},
    outputs: manifest.outputs ?? {},
    storage: manifest.storage,
    notifications: manifest.notifications,
    environment_id: environment?.id ?? null,
    public: manifest.public ?? true,
    memory_mb: manifest.memory_mb ?? 0,
    cpu_limit: manifest.cpu_limit ?? 0,
    command: manifest.command ?? [],
    cap_add: manifest.cap_add ?? [],
    public_ports: manifest.public_ports ?? [],
    health_check: healthMode === "http",
    health_check_mode: healthMode,
    health_check_path: healthMode === "http" ? (manifest.health_check?.path ?? "") : "",
    health_check_command: manifest.health_check?.command ?? "",
    health_check_file: manifest.health_check?.file ?? "",
    health_check_max_age_seconds: manifest.health_check?.max_age_seconds ?? 0,
    health_check_expected_statuses: manifest.health_check?.expected_statuses ?? [200],
    internal_protocol: manifest.internal_protocol ?? "http",
    rate_limit_rps: manifest.rate_limit_rps ?? 0,
    compress: manifest.compress ?? false,
    placement: manifest.placement,
    volume_id: manifest.volume?.id ?? "",
    volume_driver: manifest.volume?.driver,
    volume_size: manifest.volume?.size ?? 0,
    volume_path: manifest.volume?.path ?? "/data",
    manifest_path: location.path,
    manifest_hash: manifestHash(location.fullPath),
  };

  const existingApps = await get<Array<{ id: number; name: string; environment_id?: number | null; config_revision?: number }>>("/api/apps");
  const existingApp = existingApps.find((a) => a.name === body.app_name);
  if (dryRun) {
    const existing = existingApp;
    if (!existing) {
      await post("/api/apps/deploy", { ...body, dry_run: true });
      console.log(`\n${GREEN}Would create ${BOLD}${body.app_name}${RESET} from ${manifestPath}.`);
      return;
    }
    const preview = await post<{
      changes: Array<{ field: string; before: unknown; after: unknown }>;
      current_config_revision: number;
    }>("/api/apps/deploy", { ...body, dry_run: true });
    console.log(`\nConfiguration revision ${preview.current_config_revision}:`);
    if (preview.changes.length === 0) {
      console.log(`  ${DIM}No configuration changes.${RESET}`);
    } else {
      for (const change of preview.changes) {
        console.log(`  ${change.field}: ${JSON.stringify(change.before)} → ${JSON.stringify(change.after)}`);
      }
    }
    console.log(`\n${DIM}No changes applied; no code deployed.${RESET}`);
    return;
  }

  if (configOnly) {
    const existing = existingApp;
    if (!existing) {
      console.error(`${RED}Cannot apply configuration only: app "${body.app_name}" does not exist.${RESET}`);
      process.exit(1);
    }
    const applied = await post<{
      changes: Array<{ field: string; before: unknown; after: unknown }>;
      config_revision: number;
      op_id: number;
      rollout?: "control" | "runtime";
      pending_rollout?: boolean;
    }>("/api/apps/deploy", { ...body, deploy: false });
    const result = await followOp(applied.op_id);
    if (!result.ok) {
      console.error(`\n${RED}Manifest reconciliation failed: ${result.error || "unknown error"}${RESET}`);
      process.exit(1);
    }
    console.log(`\n${GREEN}Configuration applied.${RESET} Revision ${applied.config_revision}.`);
    for (const change of applied.changes) {
      console.log(`  ${change.field}: ${JSON.stringify(change.before)} → ${JSON.stringify(change.after)}`);
    }
    if (applied.rollout === "runtime") {
      console.log(`${DIM}Containers were recreated from the existing immutable image.${RESET}`);
    } else {
      console.log(`${DIM}No container rollout was required.${RESET}`);
    }
    return;
  }

  if (manifest.build && !configOnly) {
    await ensureBuildReadiness(manifest.build.repository, manifest.build.image_repository);
  }

  console.log(`\nDeploying ${BOLD}${body.app_name}${RESET}...`);

  const { op_id, changes } = await withWebConfirmation((headers) =>
    post<{
      op_id: number;
      changes?: Array<{ field: string; before: unknown; after: unknown }>;
    }>("/api/apps/deploy", body, headers)
  );
  if (changes?.length) {
    console.log(`${DIM}Applied configuration:${RESET}`);
    for (const change of changes) {
      console.log(`  ${change.field}: ${JSON.stringify(change.before)} → ${JSON.stringify(change.after)}`);
    }
  }

  const result = await followOp(op_id);
  if (result.ok) {
    const app = await deployedApp(body.app_name);
    const url = app?.public && app.domain ? `https://${app.domain}` : null;
    console.log(`\n${GREEN}Deploy complete!${RESET}${url ? ` ${BOLD}${url}${RESET}` : ""}`);
    const dns = app?.dns_instruction?.status;
    if (dns === "pending" || dns === "conflicting") console.log(`${YELLOW}DNS ${describeDns(app!)}${RESET}`);
  } else {
    console.error(`\n${RED}Deploy failed: ${result.error || "unknown error"}${RESET}`);
    process.exit(1);
  }
}
