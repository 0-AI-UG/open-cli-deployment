/** Open a URL in the default browser. Best-effort: headless hosts have no
 * opener, and Bun.spawn throws for a missing executable, so callers must always
 * print the URL as well. */
export function openBrowser(url: string): void {
  const command = process.platform === "win32" ? ["cmd", "/c", "start", "", url]
    : process.platform === "darwin" ? ["open", url]
    : ["xdg-open", url];
  try {
    Bun.spawn(command, { stdout: "ignore", stderr: "ignore" });
  } catch { /* the URL is already on screen */ }
}
