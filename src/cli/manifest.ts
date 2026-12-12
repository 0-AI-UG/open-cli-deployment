import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, relative, resolve } from "node:path";
import { RED, RESET } from "./format.ts";
import type { DeployManifest } from "../shared/rpc.ts";
import { validateDeployManifest } from "../shared/manifest-validate.ts";

/** Stable provenance for the exact manifest bytes the caller applied. */
export function manifestHash(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

export function findRepositoryRoot(path: string): string | null {
  const result = Bun.spawnSync(["git", "-C", dirname(resolve(path)), "rev-parse", "--show-toplevel"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const root = result.stdout.toString().trim();
  return result.exitCode === 0 && root ? root : null;
}

function repositoryRoot(path: string): string {
  const root = findRepositoryRoot(path);
  if (!root) throw new Error("OCD build manifests must be inside a Git checkout");
  return root;
}

/** Resolve a local manifest relative to the repository checkout root. Prebuilt
 * image manifests need no checkout, so outside one the manifest's own directory
 * is the root; builds still fail in localGitCommit(). */
export function manifestRepoLocation(path: string): { path: string; dir: string; fullPath: string; repoRoot: string } {
  const fullPath = resolve(path);
  const repoRoot = findRepositoryRoot(fullPath) ?? dirname(fullPath);
  const repoPath = relative(repoRoot, fullPath).replaceAll("\\", "/");
  const dir = relative(repoRoot, dirname(fullPath)).replaceAll("\\", "/");
  if (repoPath.startsWith("../")) throw new Error("Manifest is outside its Git checkout");
  return { path: repoPath, dir: dir === "." ? "" : dir, fullPath, repoRoot };
}

/** Resolve the exact local checkout revision used for an OCD build request. */
export function localGitCommit(path = process.cwd()): string {
  const root = repositoryRoot(path);
  const result = Bun.spawnSync(["git", "rev-parse", "HEAD"], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
  });
  const commit = result.stdout.toString().trim();
  if (result.exitCode !== 0 || !/^[0-9a-f]{40,64}$/i.test(commit)) {
    throw new Error("OCD builds require a Git checkout; could not resolve the current commit");
  }
  return commit;
}

/** Read + JSON.parse a `.ocd-deploy.json` manifest, exiting on error. */
export function readManifest(path: string, options: { allowUnknown?: boolean } = {}): DeployManifest {
  let manifest: DeployManifest;
  try {
    const raw = readFileSync(path, "utf-8");
    manifest = JSON.parse(raw) as DeployManifest;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      console.error(`${RED}Manifest not found: ${path}${RESET}`);
    } else {
      console.error(`${RED}Failed to read manifest: ${err instanceof Error ? err.message : err}${RESET}`);
    }
    process.exit(1);
  }
  // Schema-validate right after parse so a malformed manifest fails fast with a
  // clear, field-level error before it ever reaches the deploy engine. Covers
  // both single-app `ocd deploy` and every stack child manifest (`ocd stack up`
  // calls readManifest per app entry).
  try {
    validateDeployManifest(manifest, path, options);
  } catch (err) {
    console.error(`${RED}${err instanceof Error ? err.message : err}${RESET}`);
    process.exit(1);
  }
  return manifest;
}
