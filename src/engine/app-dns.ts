import { Resolver, resolve4, resolveNs } from "node:dns/promises";
import * as db from "../shared/db.ts";
import { deleteOwnedRecord, listOwnedRecords, putAppRecord } from "./hetzner/dns.ts";
import { getPanelIngressIpv4 } from "./scale/traefik-manager.ts";
import { NON_OP_HOLDER, release, tryAcquire } from "./scheduler.ts";

/**
 * Optional automatic DNS. When an administrator turns it on, OCD creates the A
 * record of every public app under the default app domain, and deletes it again
 * when no app uses it. Everything outside that domain, and every record OCD did
 * not create, stays the operator's.
 */

/** The verified Hetzner zone OCD may write to. Empty means DNS is manual. */
export const MANAGED_DNS_ZONE = "managed_dns_zone";

const within = (domain: string, parent: string) => domain === parent || domain.endsWith(`.${parent}`);

function managedZoneFor(domain: string): string | null {
  const { [MANAGED_DNS_ZONE]: zone, default_domain_suffix: suffix } = db.getSettings();
  return zone && suffix && within(domain, suffix) && within(domain, zone) ? zone : null;
}

export const isManagedDomain = (domain: string): boolean => managedZoneFor(domain.toLowerCase()) !== null;

/**
 * What each of the zone's own name servers answers for a managed domain. Any
 * other resolver may remember for an hour that a new name did not exist.
 * Servers that do not respond are left out; null when none did, or when the
 * domain is not managed.
 */
export async function publishedRecords(domain: string): Promise<string[][] | null> {
  const zone = managedZoneFor(domain.toLowerCase());
  if (!zone) return null;
  try {
    const servers = (await Promise.all((await resolveNs(zone)).map((ns) => resolve4(ns).catch(() => [])))).flat();
    const answers = await Promise.all(servers.map(async (server) => {
      const resolver = new Resolver({ timeout: 3000, tries: 1 });
      resolver.setServers([server]);
      return resolver.resolve4(domain).catch((error: NodeJS.ErrnoException) =>
        ["ENOTFOUND", "ENODATA"].includes(error.code ?? "") ? [] : null);
    }));
    const responding = answers.filter((answer) => answer !== null);
    return responding.length > 0 ? responding : null;
  } catch {
    return null;
  }
}

const WAIT_POLLS = 30;
const WAIT_MS = 2000;

/**
 * Create the A record for an app's domain and wait until it is published.
 * Traefik asks for the certificate as soon as the route exists and does not
 * reliably repeat a failed attempt, so call this before the route can appear.
 * Never throws: without the record the app still runs, and the panel shows
 * what is missing.
 */
export async function provideAppDns(
  app: { name: string; domain: string },
  log: (line: string) => void,
  opts: { wait?: boolean; sleep?: (ms: number) => Promise<unknown> } = {},
): Promise<void> {
  const { wait = true, sleep = Bun.sleep } = opts;
  const domain = app.domain.toLowerCase();
  const zone = managedZoneFor(domain);
  const panel = db.getPanel();
  const ipv4 = getPanelIngressIpv4();
  if (!zone || !panel || !ipv4) return;
  try {
    const result = await putAppRecord({ zone, domain, ipv4, owner: { panel: panel.domain, app: app.name } });
    if (result === "foreign") {
      log(`${domain} already has an A record that OCD did not create; leaving it unchanged`);
      return;
    }
    if (result === "unchanged") return;
    log(`${result === "created" ? "Created" : "Updated"} A record ${domain} → ${ipv4}`);
    if (!wait) return;
    for (let poll = 0; poll < WAIT_POLLS; poll++) {
      if ((await publishedRecords(domain))?.every((values) => values.includes(ipv4))) return;
      await sleep(WAIT_MS);
    }
    log(`${domain} is not published yet; its certificate may take longer`);
  } catch (error) {
    log(`Could not create the A record for ${domain}: ${error instanceof Error ? error.message : error}`);
  }
}

/**
 * Converge the zone: records of removed or renamed apps disappear, missing
 * ones come back. A record is only deleted while no operation holds its app,
 * because a config change creates the new record before it saves the domain.
 */
export async function reconcileManagedDns(): Promise<void> {
  const zone = db.getSettings()[MANAGED_DNS_ZONE];
  const panel = db.getPanel();
  const ipv4 = getPanelIngressIpv4();
  if (!zone || !panel || !ipv4) return;

  const log = (line: string) => console.log(`[dns:managed] ${line}`);
  const owned = await listOwnedRecords(zone, panel.domain);
  const publicApps = () => db.getApps().filter((app) => app.public && app.domain && !app.deletion_requested_at);

  for (const record of owned) {
    const app = db.getAppByName(record.app);
    const keys = app ? [`app:${app.id}`] : [];
    if (!tryAcquire(keys, NON_OP_HOLDER, "reconcile:dns").ok) continue;
    try {
      if (publicApps().some((candidate) => candidate.domain.toLowerCase() === record.domain)) continue;
      await deleteOwnedRecord(zone, record.domain);
      log(`Deleted A record ${record.domain}; no app uses it`);
    } finally {
      release(keys);
    }
  }

  const correct = new Set(owned.filter(({ values }) => values.length === 1 && values[0] === ipv4).map(({ domain }) => domain));
  for (const app of publicApps()) {
    if (correct.has(app.domain.toLowerCase()) || app.public_endpoint_status === "ready") continue;
    await provideAppDns(app, log, { wait: false });
  }
}
