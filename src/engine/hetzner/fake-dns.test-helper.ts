// An in-memory stand-in for Hetzner's zone API, shaped like
// https://docs.hetzner.cloud/reference/cloud#zone-rrsets.
type RRSet = { name: string; ttl?: number; records: Array<{ value: string }>; labels: Record<string, string> };

export class FakeHetznerDns {
  zones = new Map<string, Map<string, RRSet>>();
  calls: string[] = [];
  /** While set, every request fails with this message. */
  fail: string | null = null;

  reset(zone: string) {
    this.zones = new Map([[zone, new Map()]]);
    this.calls = [];
    this.fail = null;
  }

  add(zone: string, name: string, value: string) {
    this.zones.get(zone)!.set(name, { name, records: [{ value }], labels: {} });
  }

  record(zone: string, name: string) {
    return this.zones.get(zone)!.get(name);
  }

  api = async (path: string, options: RequestInit = {}): Promise<Record<string, any>> => {
    const method = options.method ?? "GET";
    this.calls.push(`${method} ${path}`);
    if (this.fail) throw new Error(this.fail);
    const url = new URL(path, "https://fake");
    const query = url.searchParams;
    const [, , zoneName, , name, type, , action] = url.pathname.split("/").map(decodeURIComponent);
    const body = options.body ? JSON.parse(String(options.body)) : {};
    if (!zoneName) {
      const name = query.get("name")!;
      return { zones: this.zones.has(name) ? [{ name, mode: "primary" }] : [] };
    }
    const zone = this.zones.get(zoneName);
    if (!zone) throw new Error("Resource not found — it may have been deleted");
    if (!name) {
      if (method === "POST") {
        if (zone.has(body.name)) throw new Error("Resource already exists (duplicate name)");
        const { type: _type, ...rrset } = body;
        zone.set(body.name, rrset);
        return { rrset, action: { status: "running" } };
      }
      const selector = (query.get("label_selector") ?? "").split(",").filter(Boolean).map((part) => part.split("="));
      const matching = [...zone.values()].filter((rrset) =>
        (!query.has("name") || rrset.name === query.get("name")) &&
        selector.every(([key, value]) => rrset.labels[key!] === value));
      const page = Number(query.get("page") ?? 1);
      const perPage = Number(query.get("per_page") ?? 25);
      return {
        rrsets: structuredClone(matching.slice((page - 1) * perPage, page * perPage)),
        meta: { pagination: { next_page: matching.length > page * perPage ? page + 1 : null } },
      };
    }
    const rrset = zone.get(name);
    if (!rrset || type !== "A") throw new Error("Resource not found — it may have been deleted");
    if (method === "DELETE") zone.delete(name);
    else if (action === "set_records") rrset.records = body.records;
    else throw new Error(`Unexpected request ${method} ${path}`);
    return { action: { status: "running" } };
  };
}
