import { reconcileNtfyService } from "../ntfy/service.ts";
import { applyAppConfig } from "../../shared/app-config.ts";
import * as db from "../../shared/db.ts";
import type { DeployRequest } from "../../shared/rpc.ts";
import { provideAppDns } from "../app-dns.ts";
import { syncAppIngress } from "../scale/traefik-manager.ts";
import { registerOp } from "./registry.ts";
import type { OpKindDefinition, Step } from "../types.ts";
import { commitManifestDeliverySource } from "../manifest-delivery-source.ts";
import { parsePlacement } from "../../shared/placement.ts";
import { syncHostFirewalls } from "../host-firewalls.ts";

type ApplyAppConfigInput = { appId: number; userId?: string; spec: DeployRequest };

const apply: Step<ApplyAppConfigInput, { changed: string[] }> = {
  name: "apply_config",
  label: "Apply desired configuration",
  async run(ctx) {
    const { app_name: name, domain = "" } = ctx.input.spec;
    await provideAppDns({ name, domain }, (line) => ctx.log(`[dns] ${line}`));
    const changes = await applyAppConfig(ctx.input.appId, ctx.input.spec, {
      userId: ctx.input.userId,
      log: (line) => {
        db.appendDeployLog(ctx.input.appId, `[config] ${line}`);
        ctx.log(line);
      },
    });
    await commitManifestDeliverySource(ctx.input.appId, ctx.input.spec.delivery_source);
    if (Object.keys(ctx.input.spec.notifications ?? {}).length) await reconcileNtfyService(ctx, true);
    await syncAppIngress(ctx.input.appId);
    const changed = changes.map((change) => change.field);
    const app = db.getApp(ctx.input.appId);
    if (changed.includes("public_ports") || (changed.includes("placement") && app && db.appUsesHostNetwork(app))) {
      await syncHostFirewalls({ requiredServerIds: Object.keys(parsePlacement(app?.placement)).map(Number) });
    }
    return { changed };
  },
};

const op: OpKindDefinition<ApplyAppConfigInput> = {
  kind: "apply_app_config",
  label: "Apply app configuration",
  resourceKeys: (input) => [`app:${input.appId}`],
  steps: [apply],
};

registerOp(op as OpKindDefinition<any>);
export default op;
