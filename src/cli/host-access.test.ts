import { expect, test } from "bun:test";
import { chooseRoutingAddress } from "./commands/bootstrap.ts";
import { parseAuthorizeOutput } from "./host-access.ts";

test("reads the host key and lists private addresses first", () => {
  expect(parseAuthorizeOutput("203.0.113.9", "motd noise\nhostname Box\nhostkey ssh-ed25519 AAAA\naddress 203.0.113.9\naddress 100.64.0.9\n")).toEqual({
    hostname: "box",
    sshHostKey: "203.0.113.9 ssh-ed25519 AAAA",
    addresses: ["100.64.0.9", "203.0.113.9"],
  });
  expect(() => parseAuthorizeOutput("203.0.113.9", "hostname box")).toThrow("host key");
});

test("the panel's routing address is only guessed when there is one sensible choice", () => {
  expect(chooseRoutingAddress("", ["10.0.0.2", "203.0.113.9"], "203.0.113.9")).toBe("10.0.0.2");
  expect(chooseRoutingAddress("", ["203.0.113.9"], "203.0.113.9")).toBe("203.0.113.9");
  expect(() => chooseRoutingAddress("", ["10.0.0.2", "100.64.0.9"], "203.0.113.9")).toThrow("--routing-address");
  expect(() => chooseRoutingAddress("10.0.0.3", ["10.0.0.2"], "203.0.113.9")).toThrow("not configured");
});
