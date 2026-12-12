import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exposedPort, httpsRemote, imageName, slug } from "./init.ts";

const main = join(import.meta.dir, "../main.ts");
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function workspace(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ocd-init-")));
  dirs.push(dir);
  return dir;
}

function ocd(cwd: string, ...args: string[]) {
  const env = { ...process.env, XDG_CONFIG_HOME: join(cwd, ".config"), OCD_TOKEN: "", OCD_PANEL_URL: "" };
  const result = Bun.spawnSync([process.execPath, main, ...args], { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  return { code: result.exitCode, output: result.stdout.toString() + result.stderr.toString() };
}

const read = (dir: string) => JSON.parse(readFileSync(join(dir, ".ocd-deploy.json"), "utf8"));

test("normalizes Git remotes to credential-free HTTPS URLs", () => {
  for (const remote of [
    "git@github.com:acme/api.git",
    "https://github.com/acme/api",
    "https://user:token@github.com/acme/api.git",
    "ssh://git@github.com:22/acme/api.git",
  ]) expect(httpsRemote(remote)).toBe("https://github.com/acme/api.git");
  expect(httpsRemote("/srv/git/api.git")).toBeNull();
  expect(httpsRemote("")).toBeNull();
});

test("derives names and ports", () => {
  expect(imageName("docker.io/library/nginx:alpine")).toBe("nginx");
  expect(imageName("registry.example.com:5000/team/api@sha256:abc")).toBe("api");
  expect(slug("My_App (v2)")).toBe("my-app-v2");
  expect(exposedPort("FROM node\nEXPOSE 9229\nFROM nginx\nexpose 8080/tcp\n")).toBe(8080);
  expect(exposedPort("FROM node\nEXPOSE $PORT\n")).toBeNull();
});

test("writes a valid image manifest outside a Git checkout and never overwrites it", () => {
  const dir = workspace();
  const created = ocd(dir, "init", "--image=nginx:alpine", "--port=80", "--server=server-1");
  expect(created).toMatchObject({ code: 0 });
  expect(read(dir)).toMatchObject({ name: "nginx", image: "nginx:alpine", container_port: 80, placement: { "server-1": 1 } });
  expect(ocd(dir, "manifest", "validate").code).toBe(0);
  const again = ocd(dir, "init", "--image=caddy", "--port=80", "--server=server-1");
  expect(again.code).toBe(1);
  expect(again.output).toContain("already exists");
  expect(read(dir).name).toBe("nginx");
});

test("describes a build from the Dockerfile and origin remote", () => {
  const dir = workspace();
  const git = (...args: string[]) => Bun.spawnSync(["git", "-C", dir, ...args]);
  git("init", "-b", "trunk");
  git("remote", "add", "origin", "git@github.com:Acme/api.git");
  writeFileSync(join(dir, "Dockerfile"), "FROM nginx\nEXPOSE 8080\n");
  expect(ocd(dir, "init", "--name=api", "--server=server-1")).toMatchObject({ code: 0 });
  expect(read(dir)).toMatchObject({
    container_port: 8080,
    build: { repository: "https://github.com/Acme/api.git", branch: "trunk", dockerfile: "Dockerfile", context: ".", image_repository: "ghcr.io/acme/api" },
  });
});

test("names the missing option instead of waiting for a terminal", () => {
  const result = ocd(workspace(), "init", "--image=nginx");
  expect(result.code).toBe(1);
  expect(result.output).toContain("--port is required");
});
