import { corsHeaders } from "../lib/cors.ts";
import { createTempToken } from "../lib/auth.ts";
import { handleError } from "../lib/utils.ts";
import * as db from "../../shared/db.ts";
import { parseBaseDomains } from "../../shared/base-domains.ts";

export function isSetupComplete(): boolean {
  return db.getUserCount() > 0;
}

export function isSetupAuthenticationReady(): boolean {
  return db.getUsers().some((user) => db.getWebAuthnCredentialCount(user.id) > 0);
}

export async function handleSetupStatus(_request: Request): Promise<Response> {
  return Response.json(
    {
      setupComplete: isSetupComplete(),
      authenticationReady: isSetupAuthenticationReady(),
    },
    { headers: corsHeaders },
  );
}

export async function handleSetupComplete(request: Request): Promise<Response> {
  try {
    if (isSetupComplete()) {
      return Response.json(
        { error: "Setup already completed" },
        { status: 400, headers: corsHeaders },
      );
    }

    const { username, password, base_domain } = await request.json() as Record<string, string>;

    if (!username || !password) {
      return Response.json(
        { error: "Username and password are required" },
        { status: 400, headers: corsHeaders },
      );
    }

    let baseDomains: string[] = [];
    try {
      if (base_domain?.trim()) baseDomains = parseBaseDomains([base_domain]);
    } catch (error) {
      return Response.json({ error: (error as Error).message }, { status: 400, headers: corsHeaders });
    }

    // Create the first user
    const userId = crypto.randomUUID();
    const passwordHash = await Bun.password.hash(password, "bcrypt");
    db.insertUser({ id: userId, username, password_hash: passwordHash });

    // A blank field keeps the domain given to `ocd bootstrap --app-domain`.
    if (baseDomains.length > 0) db.saveBaseDomains(baseDomains);

    // Return temp token for mandatory 2FA setup
    const createdUser = db.getUserById(userId)!;
    const tempToken = await createTempToken(userId, createdUser.token_version);

    return Response.json(
      { tempToken, requires2FASetup: true, user: { id: userId, username } },
      { status: 201, headers: corsHeaders },
    );
  } catch (error) {
    return handleError(error);
  }
}
