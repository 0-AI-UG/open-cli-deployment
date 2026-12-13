// Headless panel bootstrap: when OCD_AUTO_DEPLOY is set, read a config,
// run bootstrapPanel, stream progress to stdout, and exit. Used by the
// Docker one-liner so the operator never has to open a browser on the
// local (bootstrap) instance.
import { readFileSync } from "fs";
import * as db from "../shared/db.ts";
import { HETZNER_API_TOKEN, secretStore } from "../shared/secret-store.ts";
import { hetzner } from "./hetzner/index.ts";
import { bootstrapPanel } from "./deploy/panel.ts";
import { installLocalKeyPair } from "./host/ssh.ts";

export type AutoDeployConfig = {
  /** Rent the panel's server from Hetzner. Absent when `host` is given. */
  hetzner_api_token?: string;
  /** Install the panel on a server the operator already has. */
  host?: {
    ipv4: string;
    routing_address: string;
    ssh_host_key: string;
    /** Keypair `ocd bootstrap` created and authorized on the server. */
    ssh_private_key: string;
    ssh_public_key: string;
  };
  panel_image_ref: string;
  /**
   * Public domain for the panel. Optional: when omitted, bootstrap derives a
   * `<server-ip>.nip.io` domain after the server is created and serves it with
   * a self-signed (Traefik default) cert — no DNS setup or real domain needed.
   */
  domain?: string;
  server_type?: string;
  server_location?: string;
  default_domain_suffix?: string;
  app_name?: string;
  volume_size?: number;
};

function log(...args: unknown[]) {
  console.log("[auto-deploy]", ...args);
}

/**
 * Parse OCD_AUTO_DEPLOY. Accepts either inline JSON (value starts with "{")
 * or a path to a JSON file.
 */
export function loadAutoDeployConfig(raw: string): AutoDeployConfig {
  const trimmed = raw.trim();
  const jsonText = trimmed.startsWith("{")
    ? trimmed
    : (log(`Reading config from file: ${trimmed}`), readFileSync(trimmed, "utf-8"));

  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch (err) {
    throw new Error(`OCD_AUTO_DEPLOY is not valid JSON: ${(err as Error).message}`);
  }

  const cfg = parsed as Record<string, unknown>;
  const tokenEnv = typeof cfg.hetzner_api_token_env === "string"
    ? cfg.hetzner_api_token_env
    : "HETZNER_API_TOKEN";
  const token = typeof cfg.hetzner_api_token === "string"
    ? cfg.hetzner_api_token
    : process.env[tokenEnv];
  if (!token && !cfg.host) {
    throw new Error(`auto-deploy requires ${tokenEnv}; keep Hetzner credentials out of panel.json`);
  }
  if (typeof cfg.panel_image_ref !== "string" ||
      !/^[a-z0-9.-]+(?::[0-9]+)?\/[a-z0-9._/-]+@sha256:[a-f0-9]{64}$/i.test(cfg.panel_image_ref)) {
    throw new Error("auto-deploy config missing immutable field: panel_image_ref");
  }
  // `domain` is optional (omit it for a self-signed <ip>.nip.io panel), but if
  // present it must be a string.
  if (cfg.domain !== undefined && typeof cfg.domain !== "string") {
    throw new Error("auto-deploy config field 'domain' must be a string");
  }
  if (cfg.host !== undefined) {
    const host = cfg.host as Record<string, unknown>;
    for (const field of ["ipv4", "routing_address", "ssh_host_key", "ssh_private_key", "ssh_public_key"]) {
      if (typeof host?.[field] !== "string" || !host[field]) throw new Error(`auto-deploy config missing field: host.${field}`);
    }
  }
  return { ...cfg, ...(token ? { hetzner_api_token: token } : {}) } as unknown as AutoDeployConfig;
}

export async function runAutoDeploy(
  config: AutoDeployConfig,
): Promise<{ ok: boolean; error?: string }> {
  log(
    `Starting headless panel bootstrap for ${config.domain ?? "an auto-assigned <ip>.nip.io domain"}`,
  );

  // Fail fast on a bad token, before anything is provisioned.
  if (config.hetzner_api_token) {
    const validation = hetzner.validateToken(config.hetzner_api_token);
    if (!validation.valid) {
      const error = `Invalid Hetzner API token: ${validation.error}`;
      log(`✗ ${error}`);
      return { ok: false, error };
    }
    try {
      log("Verifying Hetzner token...");
      await hetzner.verifyToken(config.hetzner_api_token);
    } catch (err) {
      const error = (err as Error).message;
      log(`✗ Hetzner token verification failed: ${error}`);
      return { ok: false, error };
    }
  }

  // Generate the JWT secret FIRST, then export it into the environment
  // BEFORE touching secretStore. secret-store derives its AES-GCM key from
  // process.env.JWT_SECRET via HKDF, so this guarantees the secrets
  // we're about to encrypt can be decrypted by the hosted instance (which
  // will run with the same JWT_SECRET). No re-encryption dance required.
  const jwtSecret =
    crypto.randomUUID().replace(/-/g, "") + crypto.randomUUID().replace(/-/g, "");
  process.env.JWT_SECRET = jwtSecret;

  if (config.hetzner_api_token) await secretStore.set(HETZNER_API_TOKEN, config.hetzner_api_token);
  if (config.host) installLocalKeyPair(config.host.ssh_private_key, config.host.ssh_public_key);
  if (config.default_domain_suffix) {
    db.saveSetting("default_domain_suffix", config.default_domain_suffix);
  }

  const result = await bootstrapPanel(
    {
      appName: config.app_name || "ocd-panel",
      domain: config.domain,
      imageRef: config.panel_image_ref,
      containerPort: 3001,
      envVars: {
        NODE_ENV: "production",
        OCD_DATA_DIR: "/app/data",
        PORT: "3001",
        JWT_SECRET: jwtSecret,
      },
      server: config.host
        ? {
          kind: "existing",
          ipv4: config.host.ipv4,
          routingAddress: config.host.routing_address,
          sshHostKey: config.host.ssh_host_key,
        }
        : { kind: "rented", type: config.server_type || "cx23", location: config.server_location || "nbg1" },
      volumeSize: config.volume_size ?? 10,
      volumePath: "/app/data",
    },
    (step, detail) => console.log(`[${step}] ${detail}`),
  );

  if (result.ok) {
    log(`✓ Panel deployed to https://${result.domain}`);
    log(`  Server IP: ${result.serverIp}`);
    if (result.internalTls) {
      log("  This domain uses a self-signed certificate (.nip.io) — your");
      log("  browser will warn on first visit; that's expected.");
      log(`  Open https://${result.domain} and finish setup to create the first user account.`);
    } else if (result.dnsResolved) {
      log(`  Open https://${result.domain} and finish setup to create the first user account.`);
    } else {
      log("  ⚠ DNS is not pointing at the server yet, so the site won't load");
      log("    and no TLS certificate can be issued until you fix that.");
      log(`      Create a DNS A record:  ${result.domain}  →  ${result.serverIp}`);
      log("    TLS is then issued automatically once DNS propagates (usually");
      log(`    a few minutes). Then open https://${result.domain} to create the first user account.`);
    }
  } else {
    log(`✗ Bootstrap failed: ${result.error}`);
  }
  return { ok: result.ok, error: result.error };
}
