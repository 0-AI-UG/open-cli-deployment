import { syncAppIngress } from "../../engine/scale/traefik-manager.ts";
import { getApp, getAppIpBlocks, normalizeBlockedIp, setAppIpBlocks } from "../../shared/db.ts";
import { corsHeaders } from "../lib/cors.ts";
import { requireCli } from "../lib/permissions.ts";
import { handleError } from "../lib/utils.ts";

export async function handleAppIpBlocks(request: Request, appId: number): Promise<Response> {
  const headers = corsHeaders;
  try {
    await requireCli(request);
    if (!getApp(appId)) return Response.json({ error: "App not found" }, { status: 404, headers });
    if (request.method === "POST") {
      const body = await request.json().catch(() => null);
      if (!Array.isArray(body?.ips) || body.ips.length === 0 || typeof body.blocked !== "boolean") {
        return Response.json({ error: "Provide at least one address or CIDR range and a blocked boolean" }, { status: 400, headers });
      }
      const ips: string[] = [];
      for (const value of body.ips) {
        const ip = normalizeBlockedIp(value);
        if (!ip) return Response.json({ error: "Invalid IPv4 or IPv6 address or CIDR range" }, { status: 400, headers });
        ips.push(ip);
      }
      setAppIpBlocks(appId, ips, body.blocked);
      await syncAppIngress(appId);
    }
    return Response.json({ blocked_ips: getAppIpBlocks(appId) }, { headers });
  } catch (error) {
    return handleError(error);
  }
}
