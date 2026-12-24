import { expect, test } from "bun:test";
import { joinDomain, splitDomain } from "./base-domains.ts";

test("splits a hostname at its most specific base domain", () => {
  const bases = ["example.com", "apps.example.com"];
  expect(splitDomain("a.example.com", bases)).toEqual({ base: "example.com", subdomain: "a" });
  expect(splitDomain("A.apps.example.com", bases)).toEqual({ base: "apps.example.com", subdomain: "a" });
  expect(splitDomain("example.com", bases)).toEqual({ base: "example.com", subdomain: "" });
  expect(splitDomain("notexample.com", bases)).toBeNull();
  expect(joinDomain("a", "example.com")).toBe("a.example.com");
  expect(joinDomain("", "example.com")).toBe("example.com");
});
