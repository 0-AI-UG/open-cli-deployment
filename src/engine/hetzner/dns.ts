import { hetznerApi } from "./api.ts";

// A records in a Hetzner DNS zone. Every record OCD creates is labelled with
// the panel and the app it belongs to. A record without that label belongs to
// someone else and is never changed or deleted.

export type DnsOwner = { panel: string; app: string };
export type OwnedRecord = { domain: string; app: string; values: string[] };

type RRSet = { name: string; labels?: Record<string, string>; records: Array<{ value: string }> };

const MANAGED_BY = "open-cli-deployment";
/** Hetzner limits a label value to 63 characters. */
const labelValue = (value: string) => value.slice(0, 63).replace(/[^a-z0-9]+$/i, "");

const recordName = (domain: string, zone: string) => domain === zone ? "@" : domain.slice(0, -(zone.length + 1));
const rrsetsPath = (zone: string) => `/zones/${encodeURIComponent(zone)}/rrsets`;
const aRecordPath = (domain: string, zone: string) =>
  `${rrsetsPath(zone)}/${encodeURIComponent(recordName(domain, zone))}/A`;

/** The zone in the connected Hetzner project that `domain` belongs to. */
export async function findDnsZone(domain: string): Promise<string | null> {
  const labels = domain.split(".");
  for (let start = 0; start <= labels.length - 2; start++) {
    const name = labels.slice(start).join(".");
    const { zones } = await hetznerApi(`/zones?name=${encodeURIComponent(name)}&mode=primary`);
    if (zones?.length > 0) return name;
  }
  return null;
}

/** Point `domain` at `ipv4`. "foreign" means a record OCD did not create is in the way; it is left alone. */
export async function putAppRecord(
  opts: { zone: string; domain: string; ipv4: string; owner: DnsOwner },
): Promise<"created" | "updated" | "unchanged" | "foreign"> {
  const name = recordName(opts.domain, opts.zone);
  // Listed instead of fetched: an absent record is an empty list, so a failed
  // request can never be mistaken for one.
  const { rrsets } = await hetznerApi(`${rrsetsPath(opts.zone)}?name=${encodeURIComponent(name)}&type=A`) as { rrsets: RRSet[] };
  const existing = rrsets.find((rrset) => rrset.name === name);
  const records = [{ value: opts.ipv4 }];
  if (!existing) {
    await hetznerApi(rrsetsPath(opts.zone), {
      method: "POST",
      body: JSON.stringify({
        name,
        type: "A",
        ttl: 300,
        records,
        labels: { managed_by: MANAGED_BY, ocd_panel: labelValue(opts.owner.panel), ocd_app: labelValue(opts.owner.app) },
      }),
    });
    return "created";
  }
  if (existing.labels?.managed_by !== MANAGED_BY || existing.labels.ocd_panel !== labelValue(opts.owner.panel)) return "foreign";
  if (existing.records.length === 1 && existing.records[0]!.value === opts.ipv4) return "unchanged";
  await hetznerApi(`${aRecordPath(opts.domain, opts.zone)}/actions/set_records`, { method: "POST", body: JSON.stringify({ records }) });
  return "updated";
}

/** Every record this panel created in the zone. */
export async function listOwnedRecords(zone: string, panel: string): Promise<OwnedRecord[]> {
  const selector = encodeURIComponent(`managed_by=${MANAGED_BY},ocd_panel=${labelValue(panel)}`);
  const owned: OwnedRecord[] = [];
  for (let page: number | null = 1; page; ) {
    const data = await hetznerApi(`${rrsetsPath(zone)}?type=A&label_selector=${selector}&per_page=50&page=${page}`);
    for (const rrset of data.rrsets as RRSet[]) {
      owned.push({
        domain: rrset.name === "@" ? zone : `${rrset.name}.${zone}`,
        app: rrset.labels?.ocd_app ?? "",
        values: rrset.records.map((record) => record.value),
      });
    }
    page = data.meta?.pagination?.next_page ?? null;
  }
  return owned;
}

/** Only for records from listOwnedRecords. */
export async function deleteOwnedRecord(zone: string, domain: string): Promise<void> {
  await hetznerApi(aRecordPath(domain, zone), { method: "DELETE" });
}
