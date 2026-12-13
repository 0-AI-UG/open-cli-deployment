import { useTempDataDir, makeFakeHetzner, randomSuffix } from "../../shared/test-helpers.ts";
useTempDataDir();

import { beforeEach, describe, expect, mock, test } from "bun:test";

const compute = makeFakeHetzner();
mock.module("../hetzner/index.ts", () => ({
  hetzner: compute,
  createHetznerServer: (opts: { name: string; serverType: string; location: string }) =>
    compute.createServer({ ...opts, sshKeyName: "key" }),
  findHetznerServer: async (name: string) =>
    (await compute.listServers()).find((server) => server.name === name) ?? null,
}));

import * as db from "../../shared/db.ts";
import provisionServerOp from "./provision-server.ts";

function ctx(input: Record<string, unknown>, opId = 73) {
  return {
    opId,
    kind: "provision_server",
    input,
    trigger: "ui",
    triggeredBy: "",
    parentId: null,
    attempt: 1,
    isCancelRequested: () => false,
    log: () => {},
    park: () => {},
    unpark: () => {},
  } as any;
}

function step(name: string) {
  const found = provisionServerOp.steps.find((candidate) => candidate.name === name);
  if (!found) throw new Error(`step ${name} not found`);
  return found;
}

beforeEach(() => {
  compute._mocks.createServer.mockClear();
  compute._mocks.getServer.mockClear();
  compute.listServers = async () => [];
});

describe("provision_server crash identity", () => {
  test("uses an operation-derived name and reuses its placeholder row", async () => {
    const input = { serverType: "cx22", location: "fsn1" };
    const first = await step("insert_server_row").run(ctx(input), {} as any) as any;
    const second = await step("insert_server_row").run(ctx(input), {} as any) as any;
    expect(first.serverName).toBe("ocd-server-op73");
    expect(second).toEqual(first);
    expect(db.getServers().filter((server) => server.name === first.serverName)).toHaveLength(1);
  });

  test("adopts a provider server created before the DB provider id was saved", async () => {
    const serverName = `adopt-${randomSuffix()}`;
    const row = db.insertServer({
      name: serverName,
      provider_id: "",
      ipv4: "",
      ipv6: "",
      type: "cx22",
      location: "fsn1",
      status: "creating",
    });
    compute.listServers = async () => [{
      providerId: "h-adopted",
      name: serverName,
      ipv4: "10.0.0.9",
      ipv6: "",
      status: "running",
      routingAddress: "10.1.0.9",
    }];

    const out = await step("create_cloud_server").probe!(
      ctx({ serverType: "cx22", location: "fsn1", name: serverName }),
      { insert_server_row: { serverId: row.id, serverName } },
    ) as any;

    expect(out.providerId).toBe("h-adopted");
    expect(db.getServer(row.id)).toMatchObject({
      provider_id: "h-adopted",
      ipv4: "10.0.0.9",
      routing_address: "10.1.0.9",
      status: "provisioning",
    });
    expect(compute._mocks.createServer).not.toHaveBeenCalled();
  });

  test("does not create when provider identity cannot be listed", async () => {
    const serverName = `unknown-${randomSuffix()}`;
    const row = db.insertServer({
      name: serverName,
      provider_id: "",
      ipv4: "",
      ipv6: "",
      type: "cx22",
      location: "fsn1",
      status: "creating",
    });
    compute.listServers = async () => { throw new Error("provider unavailable"); };
    await expect(step("create_cloud_server").run(
      ctx({ serverType: "cx22", location: "fsn1", name: serverName }),
      {
        insert_server_row: { serverId: row.id, serverName },
      },
    )).rejects.toThrow("provider unavailable");
    expect(compute._mocks.createServer).not.toHaveBeenCalled();
  });

  test("never takes over a live server with the same name", async () => {
    const name = `live-${randomSuffix()}`;
    db.insertServer({ name, provider_id: "h-live", ipv4: "203.0.113.5", ipv6: "", type: "cx22", location: "fsn1", status: "ready" });
    await expect(step("insert_server_row").run(ctx({ serverType: "cx22", location: "fsn1", name }), {} as any))
      .rejects.toThrow("already exists");
  });
});
