import { validateDomain } from "./validate.ts";

/**
 * Every public app lives under one of the administrator's base domains. One
 * wildcard record per base domain points at the panel, and OCD routes each
 * hostname itself. The first base domain is the default. This module is pure so
 * the panel UI can use it too.
 */

/** Validate and normalize a list of base domains; throws on an invalid one. */
export function parseBaseDomains(input: unknown): string[] {
  if (!Array.isArray(input)) throw new Error("base_domains must be a list of domains");
  const domains = input.map((entry) => {
    const domain = String(entry ?? "").trim().toLowerCase().replace(/^\*\./, "").replace(/^\.+|\.+$/g, "");
    if (!validateDomain(domain).valid || !/\.[a-z][a-z0-9-]*$/.test(domain)) {
      throw new Error(`"${entry}" is not a valid base domain, such as apps.example.com`);
    }
    return domain;
  });
  return [...new Set(domains)];
}

/** Split a hostname into its most specific base domain and the rest. The rest
 *  is empty when the app uses the base domain itself. */
export function splitDomain(domain: string, baseDomains: string[]): { base: string; subdomain: string } | null {
  const name = domain.toLowerCase();
  const base = baseDomains
    .filter((candidate) => name === candidate || name.endsWith(`.${candidate}`))
    .sort((a, b) => b.length - a.length)[0];
  if (!base) return null;
  return { base, subdomain: name === base ? "" : name.slice(0, -(base.length + 1)) };
}

/** A base domain with its wildcard record as observed in DNS and the apps using it. */
export type BaseDomainStatus = {
  domain: string;
  apps: string[];
  wildcard: {
    status: "pending" | "correct" | "conflicting" | "not_applicable";
    record: { type: "A"; name: string; value: string } | null;
    observedValues: string[];
    message: string;
  };
};

/** The full hostname for a `domain` from a manifest or command. A name without
 *  a dot is under the default base domain. */
export function expandDomain(domain: string, baseDomains: string[]): string {
  const name = domain.trim().toLowerCase();
  if (!name || name.includes(".")) return name;
  if (!baseDomains[0]) throw new Error(`Domain "${name}" needs a base domain. Add one with \`ocd domains add <domain>\``);
  return `${name}.${baseDomains[0]}`;
}

export const joinDomain = (subdomain: string, base: string): string =>
  subdomain ? `${subdomain}.${base}` : base;
