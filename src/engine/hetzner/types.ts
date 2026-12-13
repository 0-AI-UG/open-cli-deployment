// --- Normalized Hetzner resource types ---

export type CloudServer = {
  providerId: string;
  name: string;
  ipv4: string;
  ipv6: string;
  /** IPv4 on the OCD private network; empty when not attached to it. */
  routingAddress: string;
  status: string;
};

export type VolumeInfo = {
  providerId: string;
  name: string;
  sizeGb: number;
  location: string;
  serverId: string | null;
};
