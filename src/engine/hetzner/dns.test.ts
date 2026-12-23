import { useTempDataDir } from "../../shared/test-helpers.ts";
useTempDataDir();

import { beforeEach, describe, expect, mock, test } from "bun:test";
import { FakeHetznerDns } from "./fake-dns.test-helper.ts";

const fake = new FakeHetznerDns();
mock.module("./api.ts", () => ({ hetznerApi: fake.api }));
const { deleteOwnedRecord, findDnsZone, listOwnedRecords, putAppRecord } = await import("./dns.ts");

const owner = { panel: "panel.example.com", app: "docs" };
const put = (domain: string, ipv4 = "203.0.113.10", by = owner) =>
  putAppRecord({ zone: "example.com", domain, ipv4, owner: by });

beforeEach(() => fake.reset("example.com"));

describe("findDnsZone", () => {
  test("finds the zone of a domain and of a deeper name", async () => {
    expect(await findDnsZone("example.com")).toBe("example.com");
    expect(await findDnsZone("apps.eu.example.com")).toBe("example.com");
  });

  test("prefers the most specific zone", async () => {
    fake.zones.set("apps.example.com", new Map());
    expect(await findDnsZone("x.apps.example.com")).toBe("apps.example.com");
  });

  test("reports a domain outside the project as absent, and a failed request as an error", async () => {
    expect(await findDnsZone("example.org")).toBeNull();
    fake.fail = "Rate limit exceeded";
    expect(findDnsZone("example.com")).rejects.toThrow("Rate limit exceeded");
  });
});

describe("putAppRecord", () => {
  test("creates a labelled record once", async () => {
    expect(await put("docs.example.com")).toBe("created");
    expect(await put("docs.example.com")).toBe("unchanged");
    expect(fake.record("example.com", "docs")).toEqual({
      name: "docs",
      ttl: 300,
      records: [{ value: "203.0.113.10" }],
      labels: { managed_by: "open-cli-deployment", ocd_panel: "panel.example.com", ocd_app: "docs" },
    });
  });

  test("uses @ for the zone itself", async () => {
    await put("example.com");
    expect(fake.record("example.com", "@")?.records).toEqual([{ value: "203.0.113.10" }]);
  });

  test("moves its own record to a new address", async () => {
    await put("docs.example.com");
    expect(await put("docs.example.com", "203.0.113.20")).toBe("updated");
    expect(fake.record("example.com", "docs")?.records).toEqual([{ value: "203.0.113.20" }]);
  });

  test("never touches a record it did not create, not even one of another panel", async () => {
    fake.add("example.com", "docs", "198.51.100.8");
    expect(await put("docs.example.com")).toBe("foreign");
    expect(fake.record("example.com", "docs")?.records).toEqual([{ value: "198.51.100.8" }]);

    await put("api.example.com", "198.51.100.9", { panel: "other.example.com", app: "api" });
    expect(await put("api.example.com")).toBe("foreign");
    expect(fake.record("example.com", "api")?.records).toEqual([{ value: "198.51.100.9" }]);
  });

  test("a failed lookup creates nothing", async () => {
    fake.fail = "Hetzner is experiencing issues";
    expect(put("docs.example.com")).rejects.toThrow("experiencing issues");
    fake.fail = null;
    expect(fake.record("example.com", "docs")).toBeUndefined();
  });
});

test("lists this panel's records over several pages and deletes one", async () => {
  fake.add("example.com", "mail", "198.51.100.8");
  await put("other.example.com", "203.0.113.10", { panel: "other.example.com", app: "other" });
  for (let index = 0; index < 60; index++) await put(`app-${index}.example.com`, "203.0.113.10", { ...owner, app: `app-${index}` });

  const owned = await listOwnedRecords("example.com", owner.panel);
  expect(owned).toHaveLength(60);
  expect(owned[0]).toEqual({ domain: "app-0.example.com", app: "app-0", values: ["203.0.113.10"] });

  await deleteOwnedRecord("example.com", "app-0.example.com");
  expect(await listOwnedRecords("example.com", owner.panel)).toHaveLength(59);
  expect(fake.record("example.com", "mail")).toBeDefined();
});
