import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { validateManifestFile } from "./manifest.ts";
import { validateDeployManifest } from "../../shared/manifest-validate.ts";

let dir = "";
afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); dir = ""; });

describe("manifest validate", () => {
  test("recursively validates every stack child", () => {
    dir = mkdtempSync(join(tmpdir(), "ocd-manifest-"));
    const build = {
      repository: "https://github.com/ocd/test",
      branch: "main",
      dockerfile: "Dockerfile",
      context: ".",
      image_repository: "ghcr.io/ocd/test",
      webhook: true,
    };
    writeFileSync(join(dir, "web.json"), JSON.stringify({
      name: "web",
      build,
      container_port: 3000,
      volume: null,
      placement: { "server-2": 1 },
    }));
    writeFileSync(join(dir, "worker.json"), JSON.stringify({
      name: "worker",
      build: { ...build, image_repository: "ghcr.io/ocd/worker" },
      container_port: 3000,
      volume: null,
      placement: { "server-2": 1 },
      typo: true,
    }));
    const stack = join(dir, "ocd-stack.json");
    writeFileSync(stack, JSON.stringify({
      name: "site", apps: { web: { manifest: "web.json" }, worker: { manifest: "worker.json" } },
    }));
    expect(() => validateManifestFile(stack)).toThrow(/Stack app worker.*typo: unknown key/s);
    expect(validateManifestFile(stack, { allowUnknown: true })).toEqual({ kind: "stack", childCount: 2 });
  });
});

test("the README example is a valid manifest", () => {
  const readme = readFileSync(join(import.meta.dir, "../../../README.md"), "utf8");
  const example = readme.match(/```json\n([\s\S]*?)```/)?.[1];
  expect(() => validateDeployManifest(JSON.parse(example!), "README.md")).not.toThrow();
});
