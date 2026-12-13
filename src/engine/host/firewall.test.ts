import { expect, test } from "bun:test";
import { confirmScript, removeFirewallScript, renderHostFirewall, stageScript } from "./firewall.ts";

const fleetAddresses = ["203.0.113.2", "10.0.0.2", "203.0.113.1", "10.0.0.1", "10.0.0.1", ""];

test("drops by default and opens base services, the fleet and declared ports", () => {
  const ruleset = renderHostFirewall({
    fleetAddresses,
    publicPorts: [{ protocol: "udp", port: "49160-49999", description: "turn 49160-49999/udp" }],
  });
  expect(ruleset).toContain("hook input priority filter; policy drop;");
  expect(ruleset).toContain("tcp dport { 22, 80, 443 } accept");
  expect(ruleset).toContain("elements = { 10.0.0.1, 10.0.0.2, 203.0.113.1, 203.0.113.2 }");
  expect(ruleset).toContain('udp dport 49160-49999 accept comment "turn 49160-49999/udp"');
});

test("ports Docker publishes are reachable from the fleet only", () => {
  const forward = renderHostFirewall({ fleetAddresses, publicPorts: [] }).split("chain forward")[1];
  expect(forward.indexOf("ct status dnat ip saddr @fleet accept")).toBeGreaterThan(-1);
  expect(forward.indexOf("ct status dnat drop")).toBeGreaterThan(forward.indexOf("ct status dnat ip saddr @fleet accept"));
});

test("replaces only OCD's own table", () => {
  const ruleset = renderHostFirewall({ fleetAddresses, publicPorts: [] });
  expect(ruleset.startsWith("table inet ocd-firewall\ndelete table inet ocd-firewall\n")).toBe(true);
  expect(ruleset).not.toContain("flush ruleset");
});

test("refuses a ruleset without valid fleet addresses", () => {
  expect(() => renderHostFirewall({ fleetAddresses: [], publicPorts: [] })).toThrow("at least one");
  expect(() => renderHostFirewall({ fleetAddresses: ["10.0.0.1; drop"], publicPorts: [] })).toThrow("Invalid fleet address");
});

test("scripts are valid shell and arm the rollback before loading new rules", () => {
  for (const script of [stageScript(), confirmScript(), removeFirewallScript()]) {
    expect(Bun.spawnSync(["sh", "-n"], { stdin: Buffer.from(script) }).exitCode).toBe(0);
  }
  const stage = stageScript();
  expect(stage.indexOf("systemd-run")).toBeLessThan(stage.lastIndexOf("nft -f /etc/ocd/firewall.nft.next"));
});
