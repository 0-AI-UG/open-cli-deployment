import { useTempDataDir, seedTestUser } from "../../shared/test-helpers.ts";
useTempDataDir();

import { describe, test, expect, mock, beforeEach } from "bun:test";
import { FakeHetznerDns } from "../../engine/hetzner/fake-dns.test-helper.ts";

// Bypass authentication, keeping the rest of the module real.
const realPermissions = await import("../lib/permissions.ts");
mock.module("../lib/permissions.ts", () => ({
  ...realPermissions,
  // seedTestUser() is idempotent and runs per request, not at module load:
  // other suites wipe the whole `users` table — file order is not ours.
  requireAuthenticated: async () => ({ userId: seedTestUser(), username: "test-user" }),
}));

const fakeHetzner = {
  validateToken: (tok: string) => {
    if (!tok || tok.length < 32) return { valid: false, error: "too short" };
    if (!/^[\x20-\x7e]+$/.test(tok)) return { valid: false, error: "bad chars" };
    return { valid: true, value: tok };
  },
  verifyToken: async () => {},
};
mock.module("../../engine/hetzner/index.ts", () => ({ hetzner: fakeHetzner }));
const fakeDns = new FakeHetznerDns();
mock.module("../../engine/hetzner/api.ts", () => ({ hetznerApi: fakeDns.api }));
const realS3 = await import("../../engine/object-storage/s3.ts");
mock.module("../../engine/object-storage/s3.ts", () => ({
  ...realS3,
  listBuckets: async () => [],
}));

import * as db from "../../shared/db.ts";
import { secretStore } from "../../shared/secret-store.ts";
import {
  handleGetSettings,
  handleSaveSettings,
} from "./settings.ts";

function req(body?: unknown): Request {
  return new Request("http://localhost/api/settings", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

beforeEach(async () => {
  await secretStore.delete("hetzner_api_token");
  await secretStore.delete("s3_access_key");
  await secretStore.delete("s3_secret_key");
  await secretStore.delete("github_build_token");
  await secretStore.delete("oci_registry_password");
});

describe("GitHub build credentials", () => {
  test("persists, masks, and ignores a masked re-submission of the build token", async () => {
    await handleSaveSettings(req({ github_build_token: "ghp_buildtoken123456789" }));
    expect(await secretStore.get("github_build_token")).toBe("ghp_buildtoken123456789");
    const body = await (await handleGetSettings(req())).json() as Record<string, string>;
    expect(body.github_build_token).not.toContain("buildtoken123");
    await handleSaveSettings(req({ github_build_token: body.github_build_token }));
    expect(await secretStore.get("github_build_token")).toBe("ghp_buildtoken123456789");
  });
});

describe("handleSaveSettings: plain db settings", () => {
  test("stores an OCI repository allowlist and masks credentials", async () => {
    const r = await handleSaveSettings(req({
      oci_artifact_ref: "registry.example/ocd/artifacts",
      oci_registry_username: "deployer",
      oci_registry_password: "registry-secret-value",
    }));
    expect(r.status).toBe(200);
    expect(db.getSettings().oci_artifact_ref).toBe("registry.example/ocd/artifacts");
    expect(await secretStore.get("oci_registry_password")).toBe("registry-secret-value");
    const shown = await (await handleGetSettings(req())).json() as Record<string, unknown>;
    expect(shown.oci_registry_password).not.toBe("registry-secret-value");
  });

  test("rejects invalid OCI repository defaults", async () => {
    const r = await handleSaveSettings(req({ oci_artifact_ref: "not-a-repository" }));
    expect(r.status).toBe(400);
  });

  test("saves the default domain suffix", async () => {
    const r = await handleSaveSettings(req({ default_domain_suffix: "apps.example.org" }));
    expect(r.status).toBe(200);
    expect(db.getSettings().default_domain_suffix).toBe("apps.example.org");
  });

  test("rejects the removed automatic-provisioning server defaults", async () => {
    const r = await handleSaveSettings(req({ default_server_type: "cx22" }));
    expect(r.status).toBe(400);
  });

  test("rejects invalid default domain suffixes", async () => {
    const r = await handleSaveSettings(req({ default_domain_suffix: "https://bad.example/path" }));
    expect(r.status).toBe(400);
  });

  describe("automatic DNS records", () => {
    const shown = async () => await (await handleGetSettings(req())).json() as Record<string, unknown>;
    beforeEach(async () => {
      fakeDns.reset("example.org");
      db.saveSetting("default_domain_suffix", "");
      db.saveSetting("managed_dns_zone", "");
      await secretStore.set("hetzner_api_token", "t".repeat(64));
    });

    test("turns on for an app domain inside a zone of the connected project", async () => {
      expect((await shown()).manage_dns).toBe(false);
      const r = await handleSaveSettings(req({ default_domain_suffix: "apps.example.org", manage_dns: true }));
      expect(r.status).toBe(200);
      expect(db.getSettings().managed_dns_zone).toBe("example.org");
      expect((await shown()).manage_dns).toBe(true);

      await handleSaveSettings(req({ manage_dns: false }));
      expect(db.getSettings().managed_dns_zone).toBe("");
      expect(db.getSettings().default_domain_suffix).toBe("apps.example.org");
    });

    test("saves nothing when the zone is missing, unreadable, or there is no token", async () => {
      const refuse = async (message: RegExp) => {
        const r = await handleSaveSettings(req({ default_domain_suffix: "example.net", manage_dns: true }));
        expect(r.status).toBe(400);
        expect((await r.json() as { error: string }).error).toMatch(message);
        expect(db.getSettings().default_domain_suffix).toBe("");
        expect(db.getSettings().managed_dns_zone).toBe("");
      };
      await refuse(/no DNS zone for example\.net/i);
      fakeDns.fail = "Rate limit exceeded";
      await refuse(/could not read the DNS zones: rate limit/i);
      await secretStore.delete("hetzner_api_token");
      await refuse(/need a Hetzner API token/i);
    });

    test("a changed app domain is checked again, and removing the token turns it off", async () => {
      await handleSaveSettings(req({ default_domain_suffix: "example.org", manage_dns: true }));
      const r = await handleSaveSettings(req({ default_domain_suffix: "example.net" }));
      expect(r.status).toBe(400);
      expect(db.getSettings().default_domain_suffix).toBe("example.org");

      await handleSaveSettings(req({ hetzner_api_token: "" }));
      expect((await shown()).manage_dns).toBe(false);
    });

    test("the zone itself cannot be set directly", async () => {
      expect((await handleSaveSettings(req({ managed_dns_zone: "example.org" }))).status).toBe(400);
    });
  });

  test("rejects removed provider and DNS settings instead of persisting them", async () => {
    for (const key of ["provider_token", "compute_provider", "dns_provider", "dns_zone_id", "dns_zone_name", "infrastructure_provisioner", "infrastructure_token", "object_storage_access_key"]) {
      const r = await handleSaveSettings(req({ [key]: "some-value" }));
      expect(r.status).toBe(400);
      expect(db.getSettings()[key]).toBeUndefined();
    }
  });

  test("require_2fa is coerced to '1' / '0' string", async () => {
    await handleSaveSettings(req({ require_2fa: true }));
    expect(db.getSettings().require_2fa).toBe("1");
    await handleSaveSettings(req({ require_2fa: false }));
    expect(db.getSettings().require_2fa).toBe("0");
  });

});

describe("Hetzner settings", () => {
  test("stores a verified API token and masks it", async () => {
    const token = "t".repeat(64);
    expect((await handleSaveSettings(req({ hetzner_api_token: token }))).status).toBe(200);
    expect(await secretStore.get("hetzner_api_token")).toBe(token);
    const body = await (await handleGetSettings(req())).json();
    expect(body.hetzner_configured).toBe(true);
    expect(body.hetzner_api_token).toBe("tttt...tttt");
    expect((await handleSaveSettings(req({ hetzner_api_token: body.hetzner_api_token }))).status).toBe(200);
    expect(await secretStore.get("hetzner_api_token")).toBe(token);
    await handleSaveSettings(req({ hetzner_api_token: "" }));
    expect(await secretStore.get("hetzner_api_token")).toBeNull();
  });

  test("rejects an invalid API token", async () => {
    expect((await handleSaveSettings(req({ hetzner_api_token: "short" }))).status).toBe(400);
    expect(await secretStore.get("hetzner_api_token")).toBeNull();
  });
});

describe("object storage settings", () => {
  const s3 = { s3_endpoint: "https://s3.example.com/", s3_region: "eu-1", s3_access_key: "access-key", s3_secret_key: "secret-key-value" };

  test("stores a connection to any S3 endpoint and keeps it when masked keys are submitted", async () => {
    expect((await handleSaveSettings(req(s3))).status).toBe(200);
    const body = await (await handleGetSettings(req())).json();
    expect(body).toMatchObject({ s3_configured: true, s3_endpoint: "https://s3.example.com", s3_region: "eu-1" });
    expect(body.s3_secret_key).not.toContain(s3.s3_secret_key);
    expect((await handleSaveSettings(req({ s3_access_key: body.s3_access_key, s3_secret_key: body.s3_secret_key }))).status).toBe(200);
    expect(await secretStore.get("s3_secret_key")).toBe(s3.s3_secret_key);
  });

  test("rejects incomplete or malformed connections", async () => {
    for (const bad of [
      { s3_secret_key: "" }, { s3_endpoint: "" }, { s3_region: "" }, { s3_region: "EU West" },
      { s3_endpoint: "http://s3.example.com" }, { s3_endpoint: "https://s3.example.com/bucket" },
    ]) expect((await handleSaveSettings(req({ ...s3, ...bad }))).status).toBe(400);
    expect(await secretStore.get("s3_access_key")).toBeNull();
  });
});
