import { randomSuffix, useTempDataDir } from "../shared/test-helpers.ts";
useTempDataDir();

import { beforeEach, describe, expect, mock, test } from "bun:test";
import { FakeHetznerDns } from "./hetzner/fake-dns.test-helper.ts";

const IP = "203.0.113.10";
const fake = new FakeHetznerDns();
/** Checks of the name servers until a new record shows up. */
let publishedAfter = 0;
let silentServer = false;

mock.module("./hetzner/api.ts", () => ({ hetznerApi: fake.api }));
mock.module("./scale/traefik-manager.ts", () => ({ getPanelIngressIpv4: () => IP }));
mock.module("node:dns/promises", () => ({
  resolveNs: async () => ["ns1.example.net", "ns2.example.net"],
  resolve4: async (host: string) => [host.startsWith("ns1") ? "192.0.2.1" : "192.0.2.2"],
  Resolver: class {
    server = "";
    setServers([server]: string[]) { this.server = server!; }
    async resolve4(domain: string) {
      if (silentServer && this.server === "192.0.2.2") throw Object.assign(new Error("timeout"), { code: "ETIMEOUT" });
      const record = fake.record("example.com", domain.replace(/\.example\.com$/, ""));
      // The second server is the slow one.
      if (!record || (this.server === "192.0.2.2" && publishedAfter-- > 0)) {
        throw Object.assign(new Error("no such name"), { code: "ENOTFOUND" });
      }
      return record.records.map(({ value }) => value);
    }
  },
}));

import * as db from "../shared/db.ts";
import { release, tryAcquire } from "./scheduler.ts";
const { isManagedDomain, provideAppDns, reconcileManagedDns } = await import("./app-dns.ts");

const image = `ghcr.io/ocd/test@sha256:${"0123456789abcdef".repeat(4)}`;
const makeApp = (name: string, domain = `${name}.example.com`, isPublic = true) =>
  db.insertApp({ name, domain, image_ref: image, container_port: 3000, env_vars: "{}", public: isPublic });
const names = () => [...fake.zones.get("example.com")!.keys()].sort();

let lines: string[] = [];
let sleeps = 0;
const provide = (name: string, domain = `${name}.example.com`) =>
  provideAppDns({ name, domain }, (line) => lines.push(line), { sleep: async () => { sleeps++; } });

beforeEach(() => {
  fake.reset("example.com");
  publishedAfter = 0;
  silentServer = false;
  lines = [];
  sleeps = 0;
  for (const app of db.getApps()) db.deleteApp(app.id);
  db.deletePanel();
  const server = db.insertServer({
    name: `panel-${randomSuffix()}`, provider_id: randomSuffix(), ipv4: IP, ipv6: "", type: "cx23", location: "nbg1", status: "ready",
  });
  db.insertPanel({
    server_id: server.id, name: "ocd-panel", domain: "ocd.example.com", image_ref: image, container_port: 3000, host_port: 3001,
  });
  db.saveSetting("default_domain_suffix", "example.com");
  db.saveSetting("managed_dns_zone", "example.com");
});

test("manages only the app domain, and nothing until it is turned on", () => {
  expect(isManagedDomain("xyz.example.com")).toBe(true);
  expect(isManagedDomain("XYZ.Example.com")).toBe(true);
  expect(isManagedDomain("notexample.com")).toBe(false);
  expect(isManagedDomain("")).toBe(false);
  db.saveSetting("default_domain_suffix", "apps.example.com");
  expect(isManagedDomain("www.example.com")).toBe(false);
  expect(isManagedDomain("xyz.apps.example.com")).toBe(true);
  db.saveSetting("managed_dns_zone", "");
  expect(isManagedDomain("xyz.apps.example.com")).toBe(false);
});

describe("provideAppDns", () => {
  test("returns only once every name server answers with the new record", async () => {
    publishedAfter = 3;
    await provide("xyz");
    expect(fake.record("example.com", "xyz")?.records).toEqual([{ value: IP }]);
    expect(sleeps).toBe(3);
    expect(lines).toEqual([`Created A record xyz.example.com → ${IP}`]);
  });

  test("does not wait for a name server that never responds", async () => {
    silentServer = true;
    await provide("xyz");
    expect(sleeps).toBe(0);
  });

  test("gives up waiting instead of blocking the deploy", async () => {
    publishedAfter = Infinity;
    await provide("xyz");
    expect(lines.at(-1)).toMatch(/not published yet/);
  });

  test("an existing record costs one request and no wait", async () => {
    await provide("xyz");
    fake.calls = [];
    await provide("xyz");
    expect(fake.calls).toHaveLength(1);
    expect(lines).toHaveLength(1);
  });

  test("leaves someone else's record alone and says so", async () => {
    fake.add("example.com", "xyz", "198.51.100.8");
    await provide("xyz");
    expect(fake.record("example.com", "xyz")?.records).toEqual([{ value: "198.51.100.8" }]);
    expect(lines).toEqual(["xyz.example.com already has an A record that OCD did not create; leaving it unchanged"]);
  });

  test("a failing API never fails the deploy", async () => {
    fake.fail = "Invalid API token — update it in Settings";
    await provide("xyz");
    expect(lines[0]).toMatch(/Could not create the A record for xyz\.example\.com: Invalid API token/);
  });

  test("makes no request when it is off or the domain is elsewhere", async () => {
    await provide("xyz", "www.example.org");
    await provide("xyz", "");
    db.saveSetting("managed_dns_zone", "");
    await provide("xyz");
    expect(fake.calls).toEqual([]);
  });
});

describe("reconcileManagedDns", () => {
  test("removes the record of a deleted app and keeps everything else", async () => {
    fake.add("example.com", "mail", "198.51.100.8");
    makeApp("kept");
    const gone = makeApp("gone");
    await provide("kept");
    await provide("gone");
    await reconcileManagedDns();
    expect(names()).toEqual(["gone", "kept", "mail"]);

    db.deleteApp(gone.id);
    await reconcileManagedDns();
    expect(names()).toEqual(["kept", "mail"]);
  });

  test("removes the record of an app that became private or is being deleted", async () => {
    const app = makeApp("leaving");
    makeApp("hidden", "", false);
    await provide("leaving");
    await provide("hidden");
    db.markAppDeletionRequested(app.id);
    await reconcileManagedDns();
    expect(names()).toEqual([]);
  });

  test("after a domain change only the new record stays, and not before the operation ends", async () => {
    const app = makeApp("web", "old.example.com");
    await provide("web", "old.example.com");
    const keys = [`app:${app.id}`];
    expect(tryAcquire(keys, 7, "apply_app_config").ok).toBe(true);
    await provide("web", "new.example.com");
    await reconcileManagedDns();
    expect(names()).toEqual(["new", "old"]);

    db.updateAppDomain(app.id, "new.example.com");
    release(keys);
    await reconcileManagedDns();
    expect(names()).toEqual(["new"]);
  });

  test("creates a missing record and corrects its own outdated one", async () => {
    makeApp("missing");
    makeApp("moved");
    await provide("moved");
    fake.record("example.com", "moved")!.records = [{ value: "203.0.113.99" }];
    await reconcileManagedDns();
    expect(fake.record("example.com", "missing")?.records).toEqual([{ value: IP }]);
    expect(fake.record("example.com", "moved")?.records).toEqual([{ value: IP }]);
  });

  test("a failed listing deletes nothing", async () => {
    await provide("orphan");
    fake.fail = "Hetzner is experiencing issues";
    expect(reconcileManagedDns()).rejects.toThrow("experiencing issues");
    expect(names()).toEqual(["orphan"]);
  });

  test("does nothing while it is off", async () => {
    await provide("orphan");
    db.saveSetting("managed_dns_zone", "");
    fake.calls = [];
    await reconcileManagedDns();
    expect(fake.calls).toEqual([]);
  });
});
