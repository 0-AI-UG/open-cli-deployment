import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openBrowser } from "../browser.ts";
import { usesSelfSignedTls } from "../config.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

/** Run `ocd bootstrap` without a terminal against a stand-in docker that records
 * the generated config and stops before anything is provisioned. */
function bootstrap(env: Record<string, string>, daemonRunning = true, args: string[] = []) {
  const dir = mkdtempSync(join(tmpdir(), "ocd-bootstrap-test-"));
  dirs.push(dir);
  const docker = join(dir, "docker");
  writeFileSync(docker, `#!/bin/sh
case "$1" in
  info) exit ${daemonRunning ? 0 : 1} ;;
  image) echo "ghcr.io/example/panel@sha256:${"a".repeat(64)}" ;;
  run) cat "\${4%%:/config.json:ro}" > "${dir}/config.json"; exit 1 ;;
esac
`);
  chmodSync(docker, 0o755);
  const result = Bun.spawnSync([process.execPath, join(import.meta.dir, "../main.ts"), "bootstrap", ...args], {
    env: { PATH: `${dir}:/usr/bin:/bin`, HOME: dir, ...env },
    stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  const config = join(dir, "config.json");
  return {
    code: result.exitCode,
    output: result.stdout.toString() + result.stderr.toString(),
    config: existsSync(config) ? JSON.parse(readFileSync(config, "utf8")) : null,
  };
}

test("runs without a terminal using documented defaults", () => {
  const result = bootstrap({ HETZNER_API_TOKEN: "token" }, true, ["--domain=panel.example.com"]);
  expect(result.config).toEqual({
    panel_image_ref: `ghcr.io/example/panel@sha256:${"a".repeat(64)}`,
    domain: "panel.example.com",
    server_type: "cx23",
    server_location: "nbg1",
    volume_size: 10,
  });
  expect(result.code).toBe(1);
  expect(result.output).not.toContain("token\n");
});

test("fails before provisioning when a prerequisite is missing", () => {
  const stopped = bootstrap({ HETZNER_API_TOKEN: "token" }, false);
  expect(stopped).toMatchObject({ code: 1, config: null });
  expect(stopped.output).toContain("Docker is installed but not running");
  const noToken = bootstrap({});
  expect(noToken).toMatchObject({ code: 1, config: null });
  expect(noToken.output).toContain("HETZNER_API_TOKEN is required");
});

test("a host without a browser opener does not abort the caller", () => {
  const path = process.env.PATH;
  process.env.PATH = "/nonexistent";
  try {
    expect(() => openBrowser("https://panel.example.com")).not.toThrow();
  } finally {
    process.env.PATH = path;
  }
});

test("only generated nip.io panels are trusted without a public certificate", () => {
  expect(usesSelfSignedTls("https://203-0-113-10.nip.io")).toBe(true);
  expect(usesSelfSignedTls("https://nip.io.example.com")).toBe(false);
  expect(usesSelfSignedTls("https://panel.example.com")).toBe(false);
});
