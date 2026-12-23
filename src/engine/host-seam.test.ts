import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

/**
 * OCD runs on hosts: anything with root SSH, Docker and a routable address.
 * Hetzner is one way to rent a host or a volume or to host a DNS zone, and only
 * these files may know about it. Before adding one, ask whether the code could depend on a host
 * property or a storage driver instead.
 */
const MAY_CALL_HETZNER = [
  "src/engine/app-dns.ts", // optional automatic DNS records
  "src/engine/auto-deploy.ts", // checks the bootstrap token
  "src/engine/costs.ts",
  "src/engine/deploy/panel.ts", // rents the panel's server
  "src/engine/ops/destroy-server.ts",
  "src/engine/ops/provision-server.ts",
  "src/engine/storage/hetzner-volume.ts",
  "src/server/routes/settings.ts", // checks the saved token and finds the DNS zone
];
const MAY_READ_PROVIDER_ID = [
  "src/engine/costs.ts",
  "src/engine/deploy/panel.ts",
  "src/engine/ops/add-server.ts", // stores it as empty
  "src/engine/ops/destroy-server.ts",
  "src/engine/ops/provision-server.ts",
  "src/engine/storage/hetzner-volume.ts",
  "src/server/routes/servers.ts", // strips it from responses
];

const root = path.join(import.meta.dir, "../..");
const sources = [...new Bun.Glob("src/**/*.{ts,tsx}").scanSync(root)]
  .filter((file) => !/\.test\.tsx?$|^src\/(integration|engine\/hetzner|shared\/db|web\/dist)\//.test(file) &&
    file !== "src/shared/test-helpers.ts")
  .map((file) => ({ file, text: readFileSync(path.join(root, file), "utf8") }));
const matching = (pattern: RegExp) => sources.filter(({ text }) => pattern.test(text)).map(({ file }) => file).sort();

test("only server rental, the Hetzner volume driver and automatic DNS call the Hetzner API", () => {
  expect(matching(/from "[^"]*\/hetzner\/[^"]*"|import\("[^"]*\/hetzner\//)).toEqual(MAY_CALL_HETZNER);
});

test("no other code asks which provider a server came from", () => {
  expect(matching(/\bprovider_id\b|getServerByProviderId/)).toEqual(MAY_READ_PROVIDER_ID);
});
