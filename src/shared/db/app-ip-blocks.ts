import { isIP } from "node:net";
import db from "./connection.ts";

function ipv6Groups(address: string): string[] {
  const [head, tail] = address.split("::");
  if (tail === undefined) return head.split(":");
  const leading = head ? head.split(":") : [];
  const trailing = tail ? tail.split(":") : [];
  return [...leading, ...Array(8 - leading.length - trailing.length).fill("0"), ...trailing];
}

function ipv6Address(address: string): string {
  return new URL(`http://[${address}]`).hostname.slice(1, -1);
}

export function normalizeBlockedIp(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const [address, prefixText, ...extra] = input.trim().split("/");
  const version = isIP(address);
  if (!version || address.includes("%") || extra.length) return null;
  const width = version === 4 ? 8 : 16;
  const bits = version === 4 ? 32 : 128;
  const prefix = prefixText === undefined ? bits : Number(prefixText);
  if (prefixText !== undefined && (!/^\d{1,3}$/.test(prefixText) || prefix > bits)) return null;

  const normalized = version === 4 ? address : ipv6Address(address);
  if (prefix === bits) return normalized;

  const groups = version === 4 ? normalized.split(".") : ipv6Groups(normalized);
  const base = version === 4 ? 10 : 16;
  const masked = groups.map((group, index) => {
    const keep = Math.max(0, Math.min(width, prefix - index * width));
    const shift = width - keep;
    return ((parseInt(group, base) >> shift) << shift).toString(base);
  });
  const network = version === 4 ? masked.join(".") : ipv6Address(masked.join(":"));
  return `${network}/${prefix}`;
}

export function getAppIpBlocks(appId: number): string[] {
  return db.query<{ ip: string }, [number]>(
    "SELECT ip FROM app_ip_blocks WHERE app_id = ? ORDER BY ip",
  ).all(appId).map((row) => row.ip);
}

export const setAppIpBlocks = db.transaction((appId: number, ips: string[], blocked: boolean): void => {
  const statement = blocked
    ? db.query("INSERT INTO app_ip_blocks (app_id, ip) VALUES (?, ?) ON CONFLICT DO NOTHING")
    : db.query("DELETE FROM app_ip_blocks WHERE app_id = ? AND ip = ?");
  for (const ip of ips) statement.run(appId, ip);
});
