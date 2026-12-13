import { expect, test } from "bun:test";
import { parseServerAddPlan, parseServerAddResourceId, serverAddResourceId } from "./server-provisioning.ts";

const plan = { name: "home-1", ipv4: "203.0.113.9", routingAddress: "100.64.0.9", sshHostKey: "203.0.113.9 ssh-ed25519 AAAAC3Nza+/=" };

test("a server approval round-trips and covers the host key", () => {
  expect(parseServerAddResourceId(serverAddResourceId(plan))).toEqual(plan);
  expect(serverAddResourceId({ ...plan, sshHostKey: "203.0.113.9 ssh-ed25519 OTHER" })).not.toBe(serverAddResourceId(plan));
  expect(parseServerAddResourceId("nonsense")).toBeNull();
});

test("rejects servers OCD could not route to or verify", () => {
  for (const bad of [
    { name: "Bad Name" }, { ipv4: "example.com" }, { routingAddress: "" }, { routingAddress: "127.0.0.1" },
    { routingAddress: "10.96.0.4" }, { sshHostKey: "198.51.100.1 ssh-ed25519 AAAA" }, { sshHostKey: `${plan.sshHostKey}\nextra` },
  ]) expect(parseServerAddPlan({ ...plan, ...bad })).toHaveProperty("error");
});
