import { useTempDataDir, randomSuffix } from "../shared/test-helpers.ts";
useTempDataDir();

import { expect, test } from "bun:test";
import * as db from "../shared/db.ts";
import { desiredHostFirewalls } from "./host-firewalls.ts";

let nextAddress = 10;
function server(providerId: string) {
  const host = nextAddress++;
  return db.insertServer({
    name: `srv-${randomSuffix()}`, provider_id: providerId, ipv4: `198.51.100.${host}`, ipv6: "",
    type: "", location: "", status: "ready", routing_address: `10.9.0.${host}`,
  });
}

test("every server gets a firewall, wherever it came from, with its own apps' ports", () => {
  const own = server("");
  const rented = server("2001");
  const turn = db.insertApp({
    name: `turn-${randomSuffix()}`, domain: "", image_ref: `ghcr.io/acme/turn@sha256:${"b".repeat(64)}`,
    container_port: 3478, env_vars: "{}", placement: { [String(own.id)]: 1 },
    public_ports: [{ port: 3478, protocol: "udp" }],
  });

  const rulesets = desiredHostFirewalls([own, rented]);
  expect(rulesets.get(own.id)).toContain("udp dport 3478 accept");
  expect(rulesets.get(rented.id)).not.toContain("3478");
  for (const ruleset of rulesets.values()) {
    for (const address of [own.ipv4, own.routing_address, rented.ipv4, rented.routing_address]) expect(ruleset).toContain(address);
  }
  expect(desiredHostFirewalls([own], [turn.id]).get(own.id)).not.toContain("3478");
});
