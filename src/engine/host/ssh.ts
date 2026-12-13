import { writeFileSync, unlinkSync, existsSync, readFileSync, mkdirSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import { SSH_DIR } from "../../shared/paths.ts";

function log(context: string, ...args: unknown[]) {
  console.log(`[${new Date().toISOString()}] [host:${context}]`, ...args);
}

const sshDir = SSH_DIR;

export async function getOrCreateLocalKeyPair(): Promise<{ publicKey: string; privateKeyPath: string }> {
  mkdirSync(sshDir, { recursive: true });
  const keyPath = path.join(sshDir, "id_ed25519");
  const pubPath = keyPath + ".pub";

  if (!existsSync(keyPath)) {
    log("ssh-key", `Generating new Ed25519 key at ${keyPath}`);
    const proc = Bun.spawn(
      ["ssh-keygen", "-t", "ed25519", "-f", keyPath, "-N", "", "-C", "open-cli-deployment"],
      { stdout: "pipe", stderr: "pipe" }
    );
    await proc.exited;
    log("ssh-key", "Key generated");
  } else {
    log("ssh-key", `Using existing key at ${keyPath}`);
  }

  const publicKey = readFileSync(pubPath, "utf-8").trim();
  return { publicKey, privateKeyPath: keyPath };
}

/** Use an existing keypair instead of generating one. */
export function installLocalKeyPair(privateKey: string, publicKey: string): void {
  mkdirSync(sshDir, { recursive: true });
  const keyPath = path.join(sshDir, "id_ed25519");
  writeFileSync(keyPath, `${privateKey.trim()}\n`, { mode: 0o600 });
  writeFileSync(`${keyPath}.pub`, `${publicKey.trim()}\n`);
}

export function getSshKeyPath(): string {
  return path.join(sshDir, "id_ed25519");
}

/**
 * Write host key to a temp known_hosts file (caller must unlink on cleanup).
 * Returns the known_hosts path + StrictHostKeyChecking value.
 */
export function writeKnownHostsTmp(ip: string, hostKey?: string): { knownHostsFile: string; strictHostKeyChecking: string; tmpPath: string | null } {
  if (!hostKey) {
    return { knownHostsFile: "/dev/null", strictHostKeyChecking: "no", tmpPath: null };
  }
  const tmpPath = `${tmpdir()}/ocd-known-hosts-${ip.replace(/\./g, "-")}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  writeFileSync(tmpPath, hostKey);
  return { knownHostsFile: tmpPath, strictHostKeyChecking: "yes", tmpPath };
}

/**
 * Build the ssh CLI args list. If `interactive` is true, use -tt (force PTY)
 * and drop BatchMode. If `command` is undefined, an interactive login shell
 * is opened.
 */
export function buildSshArgs(opts: {
  ip: string;
  command?: string;
  hostKey?: string;
  interactive?: boolean;
  user?: string;
  port?: number;
}): { args: string[]; tmpKnownHostsPath: string | null } {
  const keyPath = getSshKeyPath();
  const { knownHostsFile, strictHostKeyChecking, tmpPath } = writeKnownHostsTmp(opts.ip, opts.hostKey);
  const user = opts.user || "root";

  const args: string[] = [
    "ssh",
    "-i", keyPath,
    "-o", `StrictHostKeyChecking=${strictHostKeyChecking}`,
    "-o", `UserKnownHostsFile=${knownHostsFile}`,
    "-o", "ConnectTimeout=10",
  ];
  if (opts.port && opts.port !== 22) args.push("-p", String(opts.port));
  if (opts.interactive) {
    args.push("-tt");
    // Detect dead connections (no keepalive response for 30s * 3 = 90s)
    // so a hung session exits cleanly instead of silently ignoring input.
    args.push("-o", "ServerAliveInterval=30");
    args.push("-o", "ServerAliveCountMax=3");
  } else {
    args.push("-o", "BatchMode=yes");
  }
  args.push(`${user}@${opts.ip}`);
  if (opts.command !== undefined) args.push(opts.command);
  return { args, tmpKnownHostsPath: tmpPath };
}

/**
 * Build a useful error message from a failed command, appending the last
 * few lines of stderr (or stdout if stderr is empty) so the real cause
 * surfaces instead of a generic "check your config" hint.
 */
export function describeFailure(
  hint: string,
  result: { stdout: string; stderr: string; exitCode: number },
): string {
  const raw = (result.stderr.trim() || result.stdout.trim());
  const detail = raw
    ? raw.split("\n").slice(-3).join(" | ").slice(0, 400)
    : `exit ${result.exitCode}`;
  return `${hint}: ${detail}`;
}

export async function sshExec(
  ip: string,
  command: string,
  hostKey?: string,
  connection?: { user?: string; port?: number },
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const shortCmd = command.length > 120 ? command.slice(0, 120) + "..." : command;
  log("ssh", `Exec on ${ip}: ${shortCmd}`);
  const start = Date.now();

  const { args, tmpKnownHostsPath } = buildSshArgs({
    ip, command, hostKey, interactive: false,
    user: connection?.user,
    port: connection?.port,
  });

  try {
    const proc = Bun.spawn(
      args,
      { stdout: "pipe", stderr: "pipe" }
    );
    const [stdout, stderr] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    const exitCode = await proc.exited;
    const elapsed = Date.now() - start;
    if (exitCode !== 0) {
      log("ssh", `command exited non-zero (exit=${exitCode}) in ${elapsed}ms: ${stderr.trim().slice(0, 200)}`);
    } else {
      log("ssh", `OK in ${elapsed}ms (stdout=${stdout.trim().length} bytes)`);
    }
    return { stdout, stderr, exitCode };
  } finally {
    if (tmpKnownHostsPath) {
      try { unlinkSync(tmpKnownHostsPath); } catch { /* cleanup, file may already be gone */ }
    }
  }
}

/** Execute a remote command while supplying opaque bytes over stdin. The
 * payload is deliberately never interpolated into, or logged with, the SSH
 * command. Use this for passwords/tokens consumed by `--password-stdin`. */
export async function sshExecWithStdin(
  ip: string,
  command: string,
  stdin: string,
  hostKey?: string,
  options: { user?: string; port?: number } = {},
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const shortCmd = command.length > 120 ? command.slice(0, 120) + "..." : command;
  log("ssh", `Exec with private stdin on ${ip}: ${shortCmd}`);
  const { args, tmpKnownHostsPath } = buildSshArgs({ ip, command, hostKey, interactive: false, ...options });
  try {
    const proc = Bun.spawn(args, { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    proc.stdin.write(stdin);
    proc.stdin.end();
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (exitCode !== 0) {
      log("ssh", `private-stdin command exited non-zero (exit=${exitCode}): ${stderr.trim().slice(0, 200)}`);
    }
    return { stdout, stderr, exitCode };
  } finally {
    if (tmpKnownHostsPath) {
      try { unlinkSync(tmpKnownHostsPath); } catch { /* cleanup */ }
    }
  }
}

/**
 * SSH execution that forwards stdout/stderr incrementally. Long Docker builds
 * use this instead of buffering the whole command until exit, so operation
 * followers see cache/build progress and a heartbeat even during quiet stages.
 */
export async function sshExecStreaming(
  ip: string,
  command: string,
  opts: {
    hostKey?: string;
    signal?: AbortSignal;
    timeoutMs?: number;
    onLine?: (line: string, source: "stdout" | "stderr") => void;
    onHeartbeat?: (elapsedMs: number, outputLines: number) => void;
    heartbeatMs?: number;
  } = {},
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const shortCmd = command.length > 120 ? command.slice(0, 120) + "..." : command;
  log("ssh", `Streaming exec on ${ip}: ${shortCmd}`);
  const started = Date.now();
  const { args, tmpKnownHostsPath } = buildSshArgs({
    ip,
    command,
    hostKey: opts.hostKey,
    interactive: false,
  });
  const proc = Bun.spawn(args, { stdout: "pipe", stderr: "pipe" });
  let abortMessage = "";
  const terminate = (message: string) => {
    if (abortMessage) return;
    abortMessage = message;
    try { proc.kill(); } catch { /* process already exited */ }
  };
  const onAbort = () => terminate("SSH command aborted");
  if (opts.signal?.aborted) onAbort();
  else opts.signal?.addEventListener("abort", onAbort, { once: true });
  const timeout = opts.timeoutMs
    ? setTimeout(() => terminate(`SSH command timed out after ${opts.timeoutMs}ms`), opts.timeoutMs)
    : null;
  let outputLines = 0;
  const MAX_CAPTURE = 1024 * 1024;

  async function consume(
    stream: ReadableStream<Uint8Array>,
    source: "stdout" | "stderr",
  ): Promise<string> {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let pending = "";
    let captured = "";
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      const chunk = decoder.decode(value, { stream: true });
      if (captured.length < MAX_CAPTURE) captured += chunk.slice(0, MAX_CAPTURE - captured.length);
      pending += chunk;
      const lines = pending.split(/\r?\n/);
      pending = lines.pop() || "";
      for (const line of lines) {
        outputLines++;
        opts.onLine?.(line, source);
      }
    }
    pending += decoder.decode();
    if (pending) {
      outputLines++;
      opts.onLine?.(pending, source);
    }
    return captured;
  }

  const heartbeat = setInterval(
    () => opts.onHeartbeat?.(Date.now() - started, outputLines),
    opts.heartbeatMs ?? 30_000,
  );
  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      consume(proc.stdout, "stdout"),
      consume(proc.stderr, "stderr"),
      proc.exited,
    ]);
    if (abortMessage) throw new Error(abortMessage);
    return { stdout, stderr, exitCode };
  } finally {
    clearInterval(heartbeat);
    if (timeout) clearTimeout(timeout);
    opts.signal?.removeEventListener("abort", onAbort);
    if (tmpKnownHostsPath) {
      try { unlinkSync(tmpKnownHostsPath); } catch { /* cleanup */ }
    }
  }
}

export async function captureHostKey(ip: string): Promise<string> {
  log("ssh", `Capturing host key for ${ip}`);
  const proc = Bun.spawn(
    ["ssh-keyscan", "-t", "ed25519", ip],
    { stdout: "pipe", stderr: "pipe" }
  );
  const stdout = await new Response(proc.stdout).text();
  await proc.exited;
  const hostKey = stdout.trim();
  if (!hostKey) {
    log("ssh", `Warning: no host key captured for ${ip}`);
  } else {
    log("ssh", `Host key captured for ${ip}: ${hostKey.slice(0, 60)}...`);
  }
  return hostKey;
}

/** Wait until a booting server accepts SSH logins (up to 5 minutes). */
export async function waitForSsh(ip: string, onStatus?: (msg: string) => void): Promise<void> {
  let lastError = "";
  for (let attempt = 0; attempt < 60; attempt++) {
    const result = await sshExec(ip, "true");
    if (result.exitCode === 0) return;
    lastError = result.stderr.trim();
    if (attempt % 6 === 0) onStatus?.(`Waiting for SSH on ${ip}...`);
    await Bun.sleep(5_000);
  }
  throw new Error(`${ip} did not accept SSH within 5 minutes: ${lastError}`);
}
