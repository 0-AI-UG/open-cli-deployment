/** WebAuthn reports both a dismissed prompt and a blocked page as NotAllowedError. */
export function passkeyError(error: unknown, action: "registration" | "verification"): string {
  const { name, message } = (error ?? {}) as { name?: string; message?: string };
  if (message && /TLS certificate/i.test(message)) {
    return "This browser does not allow passkeys on a site with a self-signed certificate. Use a panel domain with a trusted certificate, or another browser.";
  }
  if (name === "NotAllowedError") return `Passkey ${action} was cancelled.`;
  return message || `Passkey ${action} failed`;
}
