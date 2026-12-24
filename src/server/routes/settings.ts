import { corsHeaders } from "../lib/cors.ts";
import { requireAuthenticated } from "../lib/permissions.ts";
import { handleError } from "../lib/utils.ts";
import * as db from "../../shared/db.ts";
import { parseBaseDomains, splitDomain } from "../../shared/base-domains.ts";
import { getHetznerToken, HETZNER_API_TOKEN, secretStore, maskToken } from "../../shared/secret-store.ts";
import { hetzner } from "../../engine/hetzner/index.ts";
import {
  getS3Credentials,
  isS3Endpoint,
  isS3Region,
  S3_ACCESS_KEY,
  S3_ENDPOINT,
  S3_REGION,
  S3_SECRET_KEY,
  listBuckets,
} from "../../engine/object-storage/s3.ts";

const isMasked = (value: string) => value === "****" || value.includes("...");
const S3_SETTING_KEYS = new Set([S3_ENDPOINT, S3_REGION, S3_ACCESS_KEY, S3_SECRET_KEY]);

const PLAIN_SETTING_KEYS = new Set([
  "oci_artifact_ref",
  "oci_registry_username",
  "github_build_username",
  "github_build_host",
]);

export async function handleGetSettings(request: Request): Promise<Response> {
  try {
    await requireAuthenticated(request);
    const s = db.getSettings();
    const registryPassword = await secretStore.get("oci_registry_password");
    const githubBuildToken = await secretStore.get("github_build_token");
    const hetznerToken = await getHetznerToken();
    const s3AccessKey = await secretStore.get(S3_ACCESS_KEY);
    const s3SecretKey = await secretStore.get(S3_SECRET_KEY);
    return Response.json(
      {
        hetzner_api_token: maskToken(hetznerToken),
        hetzner_configured: !!hetznerToken,
        s3_endpoint: s[S3_ENDPOINT] ?? "",
        s3_region: s[S3_REGION] ?? "",
        s3_access_key: maskToken(s3AccessKey ?? ""),
        s3_secret_key: maskToken(s3SecretKey ?? ""),
        s3_configured: !!await getS3Credentials(),
        base_domains: db.getBaseDomains(),
        oci_artifact_ref: s.oci_artifact_ref ?? "",
        oci_registry_username: s.oci_registry_username ?? "",
        oci_registry_password: maskToken(registryPassword ?? ""),
        github_build_username: s.github_build_username ?? "",
        github_build_host: s.github_build_host ?? "",
        github_build_token: maskToken(githubBuildToken ?? ""),
        require_2fa: (s.require_2fa ?? "1") === "1",
      },
      { headers: corsHeaders },
    );
  } catch (error) {
    return handleError(error);
  }
}

export async function handleSaveSettings(request: Request): Promise<Response> {
  try {
    await requireAuthenticated(request);
    const settings = await request.json() as Record<string, unknown>;

    if ([...S3_SETTING_KEYS].some((key) => Object.hasOwn(settings, key))) {
      const error = await saveObjectStorage(settings);
      if (error) return Response.json({ error }, { status: 400, headers: corsHeaders });
    }

    for (const [key, rawValue] of Object.entries(settings)) {
      if (S3_SETTING_KEYS.has(key)) continue;
      if (key === "require_2fa") {
        db.saveSetting(key, rawValue ? "1" : "0");
        continue;
      }
      if (key === "base_domains") {
        const error = saveBaseDomains(rawValue);
        if (error) return Response.json({ error }, { status: 400, headers: corsHeaders });
        continue;
      }
      const value = String(rawValue ?? "");
      if (key === "oci_artifact_ref" && value &&
          !/^[a-z0-9.-]+(?::[0-9]+)?\/[a-z0-9._/-]+(?::[A-Za-z0-9._-]+)?$/i.test(value)) {
        return Response.json(
          { error: `${key} must be an OCI repository reference` },
          { status: 400, headers: corsHeaders },
        );
      }
      if (key === "github_build_username" && value && !/^[^\s]{1,100}$/.test(value)) {
        return Response.json(
          { error: "github_build_username must be a single non-whitespace token" },
          { status: 400, headers: corsHeaders },
        );
      }
      if (key === "hetzner_api_token") {
        if (isMasked(value)) continue;
        if (value) {
          const validation = hetzner.validateToken(value);
          if (!validation.valid) {
            return Response.json(
              { error: `Hetzner API token: ${validation.error}` },
              { status: 400, headers: corsHeaders },
            );
          }
          await hetzner.verifyToken(value);
          await secretStore.set(HETZNER_API_TOKEN, value);
        } else {
          await secretStore.delete(HETZNER_API_TOKEN);
        }
      } else if (key === "oci_registry_password" || key === "github_build_token") {
        if (value.includes("...") || value === "****") continue;
        if (value) await secretStore.set(key, value);
        else await secretStore.delete(key);
      } else if (PLAIN_SETTING_KEYS.has(key)) {
        db.saveSetting(key, value);
      } else {
        return Response.json(
          { error: `Unknown setting: ${key}` },
          { status: 400, headers: corsHeaders },
        );
      }
    }

    return Response.json({ ok: true }, { headers: corsHeaders });
  } catch (error) {
    return handleError(error);
  }
}

/** Save the base domains. One that an app still uses cannot be removed.
 *  Returns an error message, or null on success. */
function saveBaseDomains(input: unknown): string | null {
  const current = db.getBaseDomains();
  let next: string[];
  try {
    next = parseBaseDomains(input);
  } catch (error) {
    return (error as Error).message;
  }
  const orphan = db.getApps().find((app) =>
    app.public && app.domain && splitDomain(app.domain, current) && !splitDomain(app.domain, next));
  if (orphan) return `${splitDomain(orphan.domain, current)!.base} is still used by app ${orphan.name} (${orphan.domain})`;
  db.saveBaseDomains(next);
  return null;
}

/** Save the S3 connection, verifying a changed one by listing buckets. Clearing
 *  both keys disconnects it. Returns an error message, or null on success. */
async function saveObjectStorage(settings: Record<string, unknown>): Promise<string | null> {
  const stored = db.getSettings();
  const current = {
    accessKey: await secretStore.get(S3_ACCESS_KEY) ?? "",
    secretKey: await secretStore.get(S3_SECRET_KEY) ?? "",
    endpoint: stored[S3_ENDPOINT] ?? "",
    region: stored[S3_REGION] ?? "",
  };
  const submitted = (key: string, existing: string) => {
    const value = String(settings[key] ?? existing).trim();
    return isMasked(value) ? existing : value;
  };
  const next = {
    accessKey: submitted(S3_ACCESS_KEY, current.accessKey),
    secretKey: submitted(S3_SECRET_KEY, current.secretKey),
    endpoint: submitted(S3_ENDPOINT, current.endpoint),
    region: submitted(S3_REGION, current.region),
  };
  if (!!next.accessKey !== !!next.secretKey) return "Both the S3 access key and secret key are required";
  if (next.endpoint) {
    if (!isS3Endpoint(next.endpoint)) return "s3_endpoint must be an https URL without a path, for example https://s3.example.com";
    next.endpoint = new URL(next.endpoint).origin;
  }
  if (next.region && !isS3Region(next.region)) return "s3_region may contain only lowercase letters, digits and hyphens";
  if (next.accessKey) {
    if (!next.endpoint || !next.region) return "The S3 endpoint and region are required";
    if (JSON.stringify(next) !== JSON.stringify(current)) {
      try {
        await listBuckets(next);
      } catch (error) {
        return error instanceof Error ? error.message : "Could not verify the S3 credentials";
      }
    }
    await secretStore.set(S3_ACCESS_KEY, next.accessKey);
    await secretStore.set(S3_SECRET_KEY, next.secretKey);
  } else {
    await secretStore.delete(S3_ACCESS_KEY);
    await secretStore.delete(S3_SECRET_KEY);
  }
  db.saveSetting(S3_ENDPOINT, next.endpoint);
  db.saveSetting(S3_REGION, next.region);
  return null;
}
