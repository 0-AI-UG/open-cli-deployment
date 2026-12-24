import * as db from "../../shared/db.ts";
import { assertDomainUsable } from "../../shared/app-config.ts";
import { expandDomain, splitDomain } from "../../shared/base-domains.ts";
import { validateDomain } from "../../shared/validate.ts";
import { observeBaseDomain } from "../../engine/dns-reconciler.ts";
import { corsHeaders } from "../lib/cors.ts";
import { requireAuthenticated } from "../lib/permissions.ts";
import { handleError } from "../lib/utils.ts";
import { enqueue } from "../ipc/enqueue.ts";

/** The base domains in order (the first is the default), each with its wildcard
 *  record as observed in DNS and the apps that use it. */
export async function handleGetBaseDomains(request: Request): Promise<Response> {
  try {
    await requireAuthenticated(request);
    const bases = db.getBaseDomains();
    const apps = db.getApps().filter((app) => app.public && app.domain);
    return Response.json(await Promise.all(bases.map(async (domain) => ({
      domain,
      apps: apps.filter((app) => splitDomain(app.domain, bases)?.base === domain).map((app) => app.name),
      wildcard: await observeBaseDomain(domain),
    }))), { headers: corsHeaders });
  } catch (error) {
    return handleError(error);
  }
}

export async function handleSetAppDomain(request: Request, appId: number): Promise<Response> {
  const fail = (error: string, status = 400) => Response.json({ error }, { status, headers: corsHeaders });
  try {
    const actor = await requireAuthenticated(request);
    const app = db.getApp(appId);
    if (!app) return fail("App not found", 404);
    if (!app.public) return fail("Private apps cannot have a public domain");
    const body = await request.json().catch(() => null) as { domain?: unknown } | null;
    let domain: string;
    try {
      const result = validateDomain(expandDomain(String(body?.domain ?? ""), db.getBaseDomains()));
      if (!result.valid) return fail(result.error);
      domain = result.value;
      assertDomainUsable(app.name, domain);
    } catch (error) {
      return fail((error as Error).message);
    }
    const { opId } = enqueue({
      kind: "set_app_domain",
      resourceKeys: [`app:${app.id}`],
      input: { appId: app.id, domain },
      trigger: actor.client === "cli" ? "cli" : "ui",
      triggeredBy: actor.userId,
    });
    return Response.json({ op_id: opId, domain }, { status: 202, headers: corsHeaders });
  } catch (error) {
    return handleError(error);
  }
}
