import { get, put } from "../api.ts";
import { parseCliArgs } from "../args.ts";
import { parseBaseDomains, type BaseDomainStatus } from "../../shared/base-domains.ts";
import { BOLD, DIM, GREEN, RESET, YELLOW, table } from "../format.ts";

const USAGE = `${BOLD}Usage:${RESET} ocd domains <command>

Base domains are the domains apps can live under. Each needs one wildcard A
record at your DNS provider; OCD routes every app under it. The first one is
the default for apps whose manifest does not choose.

  ls                          List base domains, their wildcard record and apps
  add <domain> [--default]    Add a base domain
  default <domain>            Make a base domain the default
  remove <domain>             Remove a base domain that no app uses

Change one app with ${BOLD}ocd app domain <app> <name>${RESET}, or set ${BOLD}domain${RESET} in its manifest.`;

export const getBaseDomains = () => get<BaseDomainStatus[]>("/api/base-domains");

/** Print the wildcard records that are missing or point elsewhere. */
export function printMissingWildcards(bases: BaseDomainStatus[]): void {
  for (const { wildcard } of bases) {
    if (wildcard.status === "correct") continue;
    if (!wildcard.record) console.log(`${YELLOW}${wildcard.message}${RESET}`);
    else console.log(`${YELLOW}DNS:${RESET} ${wildcard.record.name}  A  ${wildcard.record.value}  ${DIM}${wildcard.message}${RESET}`);
  }
}

/** The new order of base domains after one command. */
export function changeBaseDomains(current: string[], command: "add" | "default" | "remove", input: string, makeDefault = false): string[] {
  const [domain] = parseBaseDomains([input]);
  const known = current.includes(domain!);
  if (command === "add") {
    if (known) throw new Error(`${domain} is already a base domain`);
    return makeDefault ? [domain!, ...current] : [...current, domain!];
  }
  if (!known) throw new Error(`${domain} is not a base domain. Configured: ${current.join(", ") || "none"}`);
  const rest = current.filter((entry) => entry !== domain);
  return command === "default" ? [domain!, ...rest] : rest;
}

export async function domains(args: string[]): Promise<void> {
  const { positionals, flags } = parseCliArgs(args, {
    default: { type: "boolean" },
    help: { type: "boolean", aliases: ["h"] },
  }, { maxPositionals: 2 });
  const [command = "ls", domain] = positionals;
  if (flags.help || command === "help") return void console.log(USAGE);
  if (flags.default && command !== "add") throw new Error("--default only applies to `ocd domains add`");

  if (command === "ls" || command === "list") {
    if (domain) throw new Error(`Unexpected argument: ${domain}`);
    const bases = await getBaseDomains();
    if (bases.length === 0) {
      console.log(`No base domains. Add one with ${BOLD}ocd domains add apps.example.com${RESET}`);
      return;
    }
    table(["DOMAIN", "DEFAULT", "WILDCARD", "APPS"], bases.map((base, index) => [
      base.domain,
      index === 0 ? "yes" : "",
      base.wildcard.status === "correct" ? "set" : base.wildcard.status === "conflicting" ? "points elsewhere" : "missing",
      base.apps.join(", ") || "-",
    ]));
    printMissingWildcards(bases);
    return;
  }
  if (command !== "add" && command !== "default" && command !== "remove") throw new Error(`Unknown domains command: ${command}`);
  if (!domain) throw new Error(`Usage: ocd domains ${command} <domain>`);
  const { base_domains } = await get<{ base_domains: string[] }>("/api/settings");
  const next = changeBaseDomains(base_domains, command, domain, flags.default === true);
  await put("/api/settings", { base_domains: next });
  console.log(`${GREEN}Base domains:${RESET} ${next.map((entry, index) => index === 0 ? `${entry} (default)` : entry).join(", ") || "none"}`);
  if (command === "add") {
    const added = next.find((entry) => !base_domains.includes(entry));
    printMissingWildcards((await getBaseDomains()).filter((base) => base.domain === added));
  }
}
