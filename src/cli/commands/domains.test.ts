import { expect, test } from "bun:test";
import { changeBaseDomains } from "./domains.ts";
import { domainReadiness } from "./doctor.ts";
import type { BaseDomainStatus } from "../../shared/base-domains.ts";

test("adds, reorders and removes base domains", () => {
  const current = ["example.com", "example.net"];
  expect(changeBaseDomains(current, "add", "*.Apps.example.org")).toEqual([...current, "apps.example.org"]);
  expect(changeBaseDomains(current, "add", "example.org", true)).toEqual(["example.org", ...current]);
  expect(changeBaseDomains(current, "default", "example.net")).toEqual(["example.net", "example.com"]);
  expect(changeBaseDomains(current, "remove", "example.com")).toEqual(["example.net"]);
  expect(() => changeBaseDomains(current, "add", "example.com")).toThrow("already");
  expect(() => changeBaseDomains(current, "remove", "example.org")).toThrow("not a base domain");
});

const base = (domain: string, status: "correct" | "pending"): BaseDomainStatus => ({
  domain, apps: [],
  wildcard: { status, record: { type: "A", name: `*.${domain}`, value: "203.0.113.1" }, observedValues: [], message: "" },
});

test("doctor checks the address a manifest leads to", () => {
  const bases = [base("example.com", "correct"), base("example.net", "pending")];
  const apps = [{ name: "taken", domain: "taken.example.com" }, { name: "kept", domain: "old.example.org" }];
  const check = (name: string, domain?: string, isPublic?: boolean) =>
    domainReadiness([{ name, domain, public: isPublic }], apps, bases)[0];
  expect(check("web")).toEqual({ status: "ready", detail: "web.example.com" });
  expect(check("web", "shop")).toEqual({ status: "ready", detail: "shop.example.com" });
  expect(check("kept")).toEqual({ status: "ready", detail: "old.example.org" });
  expect(check("web", "shop.example.net")).toMatchObject({ status: "missing", detail: "shop.example.net needs a DNS record: *.example.net A 203.0.113.1" });
  expect(check("web", "taken")).toMatchObject({ status: "blocked" });
  expect(check("web", "a.other.org")).toMatchObject({ status: "blocked", action: { command: "ocd domains add other.org" } });
  expect(check("worker", undefined, false)).toBeUndefined();
  expect(domainReadiness([{ name: "web", domain: "shop" }], [], [])[0]).toMatchObject({ status: "blocked" });
});
