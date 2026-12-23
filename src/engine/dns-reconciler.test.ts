import { useTempDataDir, randomSuffix } from "../shared/test-helpers.ts";
useTempDataDir();

import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, mock, test } from "bun:test";

let answers: string[] = [];
let queryError: Error | null = null;
let osAnswers: string[] = [];
let osError: Error | null = null;
let zoneAnswers: string[] = [];
let zoneError: Error | null = null;

mock.module("node:dns/promises", () => ({
  resolve4: mock(async () => { if (queryError) throw queryError; return answers; }),
  lookup: mock(async () => { if (osError) throw osError; return osAnswers.map(address => ({ address, family: 4 })); }),
  resolveNs: mock(async () => ["ns1.example.net"]),
  Resolver: class {
    setServers() {}
    async resolve4() {
      if (zoneError) throw zoneError;
      return zoneAnswers;
    }
  },
}));

import * as db from "../shared/db.ts";
const { reconcileAppDns, reconcilePanelDns } = await import("./dns-reconciler.ts");
const observerSource = readFileSync(new URL("./dns-reconciler.ts", import.meta.url), "utf8");

function makeApp(domain: string, isPublic = true) {
  return db.insertApp({
    name: `dns-${randomSuffix()}`,
    domain,
    image_ref: "ghcr.io/ocd/test@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    container_port: 3000,
    env_vars: "{}",
    public: isPublic,
  });
}

beforeEach(() => {
  answers = [];
  queryError = null;
  osAnswers = [];
  osError = null;
  zoneAnswers = [];
  zoneError = null;
  db.saveSetting("default_domain_suffix", "");
  db.saveSetting("managed_dns_zone", "");
  db.deletePanel();
  const server = db.insertServer({
    name: `dns-panel-${randomSuffix()}`,
    provider_id: `dns-panel-provider-${randomSuffix()}`,
    ipv4: "203.0.113.10",
    ipv6: "",
    type: "cx23",
    location: "nbg1",
    status: "ready",
  });
  db.insertPanel({
    server_id: server.id,
    name: "ocd-panel",
    domain: "panel.example.com",
    image_ref: "ghcr.io/ocd/test@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    container_port: 3000,
    host_port: 3001,
  });
});

function expectNoProviderMutation() {
  expect(observerSource).not.toContain("providers/");
  expect(observerSource).not.toContain("createRecord");
  expect(observerSource).not.toContain("deleteRecord");
}

describe("provider-neutral DNS instructions", () => {
  test("reports a copyable pending instruction without writing DNS", async () => {
    const result = await reconcileAppDns(makeApp("docs.example.com").id);
    expect(result).toMatchObject({
      status: "pending",
      record: { type: "A", name: "docs.example.com", value: "203.0.113.10" },
      observedValues: [],
      ready: false,
    });
    expectNoProviderMutation();
  });

  test("reports correct only when the observed RRSet is the exact target", async () => {
    answers = ["203.0.113.10"];
    const app = makeApp("ready.example.com");
    const result = await reconcileAppDns(app.id);
    expect(result.status).toBe("correct");
    expect(result.ready).toBe(true);
    expect(db.getApp(app.id)?.public_endpoint_status).toBe("ready");
    expectNoProviderMutation();
  });

  test("uses the OS resolver when the DNS query resolver has a stale failure", async () => {
    queryError = Object.assign(new Error("stale negative answer"), { code: "ENOTFOUND" });
    osAnswers = ["203.0.113.10"];
    const result = await reconcileAppDns(makeApp("recovered.example.com").id);
    expect(result.status).toBe("correct");
    expect(result.observedValues).toEqual(["203.0.113.10"]);
  });

  test("reports resolver failures without claiming the record is absent", async () => {
    queryError = Object.assign(new Error("query timed out"), { code: "ETIMEOUT" });
    osError = Object.assign(new Error("lookup timed out"), { code: "ETIMEOUT" });
    const result = await reconcileAppDns(makeApp("timeout.example.com").id);
    expect(result.status).toBe("pending");
    expect(result.message).toContain("DNS lookup failed (ETIMEOUT)");
  });

  test("reports conflicting values and does not replace them", async () => {
    answers = ["198.51.100.8", "203.0.113.10"];
    const result = await reconcileAppDns(makeApp("conflict.example.com").id);
    expect(result.status).toBe("conflicting");
    expect(result.observedValues).toEqual(["198.51.100.8", "203.0.113.10"]);
    expectNoProviderMutation();
  });

  test("private apps have no instruction", async () => {
    const result = await reconcileAppDns(makeApp("private.example.com", false).id);
    expect(result.status).toBe("not_applicable");
    expect(result.record).toBeNull();
    expectNoProviderMutation();
  });

  test("nip.io fallback domains have no manual instruction", async () => {
    const result = await reconcileAppDns(makeApp("app.203.0.113.10.nip.io").id);
    expect(result.status).toBe("not_applicable");
    expect(result.record).toBeNull();
    expectNoProviderMutation();
  });

  describe("with automatic records", () => {
    beforeEach(() => {
      db.saveSetting("default_domain_suffix", "apps.example.com");
      db.saveSetting("managed_dns_zone", "example.com");
      answers = ["203.0.113.10"]; // the name servers below, once they respond
    });

    test("believes the zone's own name servers, not a resolver that remembers the missing name", async () => {
      zoneAnswers = ["203.0.113.10"];
      osError = queryError = null;
      const result = await reconcileAppDns(makeApp("docs.apps.example.com").id);
      expect(result.status).toBe("correct");

      zoneError = Object.assign(new Error("no such name"), { code: "ENOTFOUND" });
      const missing = await reconcileAppDns(makeApp("new.apps.example.com").id);
      expect(missing.status).toBe("pending");
      expect(missing.message).toMatch(/creates this record automatically/i);
    });

    test("falls back to the resolver when no name server responds", async () => {
      zoneError = Object.assign(new Error("query timed out"), { code: "ETIMEOUT" });
      expect((await reconcileAppDns(makeApp("slow.apps.example.com").id)).status).toBe("correct");
    });

    test("keeps the manual instruction outside the app domain", async () => {
      answers = [];
      const result = await reconcileAppDns(makeApp("www.example.com").id);
      expect(result.message).toMatch(/create this record with your DNS provider/i);
    });
  });

  test("deletion intent leaves DNS untouched and gives manual cleanup guidance", async () => {
    const app = makeApp("delete.example.com");
    db.markAppDeletionRequested(app.id);
    const result = await reconcileAppDns(app.id);
    expect(result.status).toBe("not_applicable");
    expect(result.message).toMatch(/delete.*manually/i);
    expectNoProviderMutation();
  });

  test("reports the panel record against its server IP", async () => {
    const server = db.insertServer({
      name: `panel-${randomSuffix()}`,
      provider_id: `provider-${randomSuffix()}`,
      ipv4: "203.0.113.20",
      ipv6: "",
      type: "cx23",
      location: "nbg1",
      status: "ready",
    });
    db.deletePanel();
    db.insertPanel({
      server_id: server.id,
      name: "ocd-panel",
      domain: "panel.example.com",
      image_ref: "ghcr.io/ocd/test@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      container_port: 3000,
      host_port: 3001,
    });

    const result = await reconcilePanelDns();
    expect(result.record).toEqual({ type: "A", name: "panel.example.com", value: "203.0.113.20" });
    expectNoProviderMutation();
    db.deletePanel();
  });

});
