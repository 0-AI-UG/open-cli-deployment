import { useTempDataDir } from "../../shared/test-helpers.ts";
useTempDataDir();

import { beforeEach, expect, mock, test } from "bun:test";

const syncAppIngress = mock(async () => {});
mock.module("../scale/traefik-manager.ts", () => ({ syncAppIngress }));

import * as db from "../../shared/db.ts";
const { default: op } = await import("./set-app-domain.ts");

const makeApp = (name: string, domain: string, isPublic = true) =>
  db.insertApp({ name, domain, image_ref: `ghcr.io/ocd/test@sha256:${"0".repeat(64)}`, container_port: 80, env_vars: "{}", public: isPublic });
const run = (appId: number, domain: string) =>
  op.steps[0]!.run({ input: { appId, domain }, log: () => {}, triggeredBy: "" } as any, {});

beforeEach(() => {
  for (const app of db.getApps()) db.deleteApp(app.id);
  db.saveBaseDomains(["example.com", "example.net"]);
  syncAppIngress.mockClear();
});

test("moves an app to another base domain and updates ingress", async () => {
  const app = makeApp("web", "web.example.com");
  await run(app.id, "shop.example.net");
  expect(db.getApp(app.id)!.domain).toBe("shop.example.net");
  expect(syncAppIngress).toHaveBeenCalledWith(app.id);
});

test("refuses hostnames outside the base domains or used by another app", async () => {
  const app = makeApp("web", "web.example.com");
  makeApp("other", "taken.example.com");
  await expect(run(app.id, "web.example.org")).rejects.toThrow("not under a base domain");
  await expect(run(app.id, "taken.example.com")).rejects.toThrow("already used by app other");
  await expect(run(makeApp("private", "", false).id, "p.example.com")).rejects.toThrow("Private apps");
  expect(db.getApp(app.id)!.domain).toBe("web.example.com");
  expect(syncAppIngress).not.toHaveBeenCalled();
});
