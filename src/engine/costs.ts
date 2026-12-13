import type { ServerRow } from "../shared/db.ts";
import { getHetznerToken } from "../shared/secret-store.ts";
import { hetzner } from "./hetzner/index.ts";

/** Monthly prices of what OCD rents. Anything else has no known price (null):
 * OCD cannot know what the operator pays for their own servers. */
export type Costs = {
  currency: string;
  server(server: ServerRow): number | null;
  volume(driverId: string, sizeGb: number): number | null;
};

export async function getCosts(): Promise<Costs> {
  const pricing = await getHetznerToken().catch(() => "") ? await hetzner.getPricing() : null;
  return {
    currency: pricing?.currency ?? "EUR",
    server: (server) => server.provider_id ? pricing?.servers[`${server.type}|${server.location}`] ?? null : null,
    volume: (driverId, sizeGb) => driverId === "hetzner-block" && pricing?.volumePerGbMonth != null
      ? pricing.volumePerGbMonth * sizeGb
      : null,
  };
}
