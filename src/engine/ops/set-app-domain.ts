import * as db from "../../shared/db.ts";
import { assertDomainUsable } from "../../shared/app-config.ts";
import { enqueueOperation } from "../../shared/db/operations.ts";
import { ntfyApp } from "../../shared/ntfy.ts";
import { syncAppIngress } from "../scale/traefik-manager.ts";
import { registerOp } from "./registry.ts";
import type { OpKindDefinition } from "../types.ts";

type SetAppDomainInput = { appId: number; domain: string };

/** Move an app to another hostname. Only routing changes, so containers keep running. */
const op: OpKindDefinition<SetAppDomainInput> = {
  kind: "set_app_domain",
  label: "Change app domain",
  resourceKeys: (input) => [`app:${input.appId}`],
  steps: [{
    name: "set_domain",
    label: "Update domain and ingress",
    async run(ctx) {
      const { appId, domain } = ctx.input;
      const app = db.getApp(appId);
      if (!app) throw new Error("App not found");
      if (!app.public) throw new Error("Private apps cannot have a public domain");
      if (app.domain !== domain) {
        assertDomainUsable(app.name, domain);
        db.updateAppDomain(appId, domain);
        db.appendDeployLog(appId, `[config] domain changed from ${app.domain} to ${domain}`);
        ctx.log(`${app.domain} → ${domain}`);
      }
      await syncAppIngress(appId);
      // The ntfy server is configured with its own public address.
      if (ntfyApp()?.id === appId) {
        enqueueOperation({ kind: "configure_ntfy", resourceKeys: ["service:ntfy"], input: {}, trigger: "ui", triggeredBy: ctx.triggeredBy });
      }
      return { domain };
    },
  }],
};

registerOp(op as OpKindDefinition<any>);
export default op;
