import { beforeEach, describe, expect, mock, test } from "bun:test";

const commands: string[] = [];
let checkExit = 0;
let historyExit = 0;
let logins = 0;
let checkOptions: any;
mock.module("../shared/remote/index.ts", () => ({
  asUser: (command: string) => command,
  sshExec: async (_ip: string, command: string) => ({
    exitCode: 0, stderr: "", stdout: command.includes("containerimage.digest") ? "sha256:" + "b".repeat(64) : "",
  }),
  sshExecWithStdin: async () => ({ exitCode: 0, stderr: "", stdout: "" }),
  sshExecStreaming: async (_ip: string, command: string, options: any) => {
    commands.push(command);
    if (command.includes("OCD_BUILD_COMMIT=")) {
      checkOptions = options;
      return { exitCode: checkExit, stdout: "", stderr: "" };
    }
    return { exitCode: command.includes("--unshallow") ? historyExit : 0, stdout: "", stderr: "" };
  },
  dockerLoginRegistry: async () => {
    logins++;
    return { envPrefix: "", cleanup: async () => {} };
  },
}));
const { buildCommitOnWorker } = await import("./build-worker.ts");

const check = { command: ["bash", "tooling/ci/check.sh", "literal; no shell expansion"], timeout_seconds: 123 };
const target = { name: "api", dockerfile: "Dockerfile", context: ".", imageRepository: "example.com/acme/api" };
const input = {
  server: { ipv4: "203.0.113.1" } as any,
  operationId: 42, repository: "https://example.com/repo.git", commit: "a".repeat(40),
  registryUsername: "ci", registryPassword: "inert-fixture",
};
beforeEach(() => { commands.length = 0; checkExit = 0; historyExit = 0; logins = 0; checkOptions = undefined; });

describe("native worker checks gate every image", () => {
  test("failure prevents registry login and image publication", async () => {
    checkExit = 7;
    await expect(buildCommitOnWorker({ ...input, targets: [{ ...target, checks: check }] }))
      .rejects.toThrow("Native build checks failed");
    expect(logins).toBe(0);
    expect(commands.some(command => command.includes("docker buildx build"))).toBe(false);
  });

  test("shared stack checks run once before all images, with exact commit and bounded timeout", async () => {
    const result = await buildCommitOnWorker({ ...input, targets: [
      { ...target, checks: check },
      { ...target, name: "worker", dockerfile: "Worker.Dockerfile", checks: check },
    ] });
    const checks = commands.filter(command => command.includes("OCD_BUILD_COMMIT="));
    expect(checks).toHaveLength(1);
    expect(checks[0]).toContain("flock -n -E 75");
    expect(checks[0]).toContain("echo $$ >");
    expect(checks[0]).toContain("OCD_BUILD_COMMIT=");
    expect(checks[0]).toContain(input.commit);
    expect(checks[0]).toContain("literal; no shell expansion");
    expect(checkOptions.timeoutMs).toBe(123000);
    expect(commands.findIndex(command => command.includes("--unshallow"))).toBeLessThan(commands.indexOf(checks[0]));
    expect(commands.indexOf(checks[0])).toBeLessThan(commands.findIndex(command => command.includes("docker buildx build")));
    expect(result.refs.size).toBe(2);
  });

  test("history failure stops before tests or images instead of silently scanning one commit", async () => {
    historyExit = 1;
    await expect(buildCommitOnWorker({ ...input, targets: [{ ...target, checks: check }] }))
      .rejects.toThrow("Could not prepare full history");
    expect(commands.some(command => command.includes("OCD_BUILD_COMMIT="))).toBe(false);
    expect(logins).toBe(0);
  });

  test("existing manifests without native checks retain their build behavior", async () => {
    await buildCommitOnWorker({ ...input, targets: [target] });
    expect(commands.some(command => command.includes("--unshallow"))).toBe(false);
    expect(commands.some(command => command.includes("OCD_BUILD_COMMIT="))).toBe(false);
    expect(commands.some(command => command.includes("docker buildx build"))).toBe(true);
  });

  test("invalid commands and timeouts are rejected", async () => {
    for (const checks of [{ command: [] }, { command: ["bash"], timeout_seconds: 7201 }]) {
      await expect(buildCommitOnWorker({ ...input, targets: [{ ...target, checks }] })).rejects.toThrow();
    }
    expect(logins).toBe(0);
  });
});
