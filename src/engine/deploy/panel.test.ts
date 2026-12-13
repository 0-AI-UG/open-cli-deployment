// Set tmp data dir BEFORE importing anything that transitively loads db.ts.
import { tmpdir } from "os";
import { mkdtempSync } from "fs";
import path from "path";
process.env.OCD_DATA_DIR = mkdtempSync(path.join(tmpdir(), "ocd-panel-test-"));

import { describe, test, expect } from "bun:test";
import { buildPanelReleaseScript, waitForDns } from "./panel.ts";

describe("waitForDns", () => {
  const run = async (check: () => Promise<boolean>) => {
    const progress: string[] = [];
    let slept = 0;
    const ready = await waitForDns("panel.example.com", "203.0.113.10", (_step, detail) => progress.push(detail), {
      check, sleep: async (ms) => { slept += ms; },
    });
    return { ready, slept, progress };
  };

  test("continues as soon as the record is live", async () => {
    let calls = 0;
    const result = await run(async () => ++calls === 3);
    expect(result).toMatchObject({ ready: true, slept: 20_000 });
    expect(result.progress[0]).toContain("create an A record  panel.example.com → 203.0.113.10");
  });

  test("gives up after 15 minutes instead of failing the bootstrap", async () => {
    expect(await run(async () => false)).toMatchObject({ ready: false, slept: 15 * 60_000 });
  });
});

describe("buildPanelReleaseScript", () => {
  const base = {
    containerName: "ocd-panel",
    image: "ghcr.io/0-ai-ug/open-cli-deployment@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    hostPort: 3001,
    containerPort: 3001,
    envFilePath: "/home/deploy/apps/ocd-panel/.env.deploy",
    volumeFlag: "-v /mnt/data:/app/data",
    volumeHostPath: "/mnt/data",
    registryEnvPrefix: "DOCKER_CONFIG=/home/deploy/.docker-ocd-xyz ",
    registryConfigDir: "/home/deploy/.docker-ocd-xyz",
    pullRetries: 90,
    pullSleepSeconds: 20,
  };

  test("pulls the prebuilt image and no longer runs docker build", () => {
    const script = buildPanelReleaseScript(base);
    expect(script).toContain("docker pull ghcr.io/0-ai-ug/open-cli-deployment@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef");
    // The whole point of the change: never build on the panel's own host.
    expect(script).not.toContain("docker build");
    // And no longer git-pulls the source tree.
    expect(script).not.toContain("git pull");
  });

  test("runs the new container on the same loopback port Traefik targets", () => {
    const script = buildPanelReleaseScript(base);
    expect(script).toContain(
      "docker run -d --name ocd-panel --restart unless-stopped --log-opt max-size=20m --log-opt max-file=3 --memory 1024m --memory-swap 1024m -p 127.0.0.1:3001:3001 --env-file /home/deploy/apps/ocd-panel/.env.deploy -v /mnt/data:/app/data ghcr.io/0-ai-ug/open-cli-deployment@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    );
    // Old container is removed only after a successful pull (pull-then-swap).
    expect(script).toContain("docker rm -f ocd-panel");
  });

  // A bad migration shipped in a new image took the panel down for ~25 minutes:
  // the swap does `docker rm -f` before starting the replacement, so when the
  // replacement could not boot there was nothing left to serve, and
  // `--restart unless-stopped` crash-looped it forever. The panel also
  // redeploys itself via its own webhook, so once it is down it cannot deploy
  // the fix — recovery required manual SSH. Hence: health-gate the swap and put
  // the previous image back automatically.
  describe("health gate and rollback", () => {
    test("captures the running image before destroying the container", () => {
      const script = buildPanelReleaseScript(base);
      const capture = script.indexOf("PREV_IMAGE=$(docker inspect");
      const destroy = script.indexOf("docker rm -f ocd-panel");
      expect(capture).toBeGreaterThan(-1);
      // Order matters: once the container is gone, its image is unknowable.
      expect(capture).toBeLessThan(destroy);
    });

    test("polls /api/health on the loopback port after the swap", () => {
      const script = buildPanelReleaseScript(base);
      expect(script).toContain("curl -fsS -m 3 http://127.0.0.1:3001/api/health");
    });

    test("restarts the previous image when the new one never becomes healthy", () => {
      const script = buildPanelReleaseScript(base);
      expect(script).toContain('docker run -d --name ocd-panel --restart unless-stopped --log-opt max-size=20m --log-opt max-file=3 --memory 1024m --memory-swap 1024m -p 127.0.0.1:3001:3001 --env-file /home/deploy/apps/ocd-panel/.env.deploy -v /mnt/data:/app/data $PREV_IMAGE');
      expect(script).toContain("rolling back to $PREV_IMAGE");
    });

    test("dumps the failed container's logs so the cause is in the deploy output", () => {
      const script = buildPanelReleaseScript(base);
      expect(script).toContain("docker logs --tail 50 ocd-panel");
    });

    test("does not roll back onto the same image it just failed to start", () => {
      const script = buildPanelReleaseScript(base);
      // A first-ever deploy, or a redeploy of the identical tag, has no distinct
      // previous image — rolling back would just reproduce the failure.
      expect(script).toContain('[ -z "$PREV_IMAGE" ] || [ "$PREV_IMAGE" = "ghcr.io/0-ai-ug/open-cli-deployment@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef" ]');
    });

    test("exits non-zero when it had to roll back, so the deploy is recorded as failed", () => {
      const script = buildPanelReleaseScript(base);
      const lines = script.trim().split("\n");
      expect(lines[lines.length - 1]).toBe("exit 1");
      expect(script).toContain("exit 0");
    });

    test("health retries are configurable", () => {
      const script = buildPanelReleaseScript({ ...base, healthRetries: 5 });
      expect(script).toContain("for i in $(seq 1 5); do");
    });
  });

  test("snapshots the stopped database and restores it before starting the previous image", () => {
    const script = buildPanelReleaseScript({ ...base, volumeHostPath: "/mnt/ocd-ocd-panel-data" });
    const stop = script.indexOf('! docker stop ocd-panel');
    const copy = script.indexOf('cp -p "$DB_DIR/$file" "$DB_SNAPSHOT/$file"');
    const swap = script.indexOf('docker rm -f ocd-panel');
    const restore = script.indexOf('cp -p "$DB_SNAPSHOT/$file" "$DB_DIR/$file"');
    const rollback = script.lastIndexOf(' $PREV_IMAGE"');
    expect(stop).toBeGreaterThan(-1);
    expect(copy).toBeGreaterThan(stop);
    expect(swap).toBeGreaterThan(copy);
    expect(restore).toBeGreaterThan(swap);
    expect(rollback).toBeGreaterThan(restore);
    expect(script).toContain('deploy.db deploy.db-wal deploy.db-shm');
    expect(script).toContain('database restore failed; snapshot retained');
  });

  test("caps panel container logs on both forward and rollback runs", () => {
    const script = buildPanelReleaseScript(base);
    expect(script.match(/--log-opt max-size=20m/g)?.length).toBe(2);
    expect(script.match(/--log-opt max-file=3/g)?.length).toBe(2);
    // The rollback container keeps the same memory ceiling as the new one.
    expect(script.match(/--memory 1024m --memory-swap 1024m/g)?.length).toBe(2);
  });

  test("emits syntactically valid bash with a database snapshot", async () => {
    const script = buildPanelReleaseScript({
      ...base,
      volumeHostPath: "/mnt/ocd-ocd-panel-data",
    });
    const proc = Bun.spawn(["bash", "-n"], { stdin: "pipe", stderr: "pipe" });
    proc.stdin.write(script);
    proc.stdin.end();
    const exit = await proc.exited;
    const stderr = await new Response(proc.stderr).text();
    expect(stderr).toBe("");
    expect(exit).toBe(0);
  });


  test("retries the pull the requested number of times and gives up cleanly", () => {
    const script = buildPanelReleaseScript(base);
    expect(script).toContain("for i in $(seq 1 90); do");
    expect(script).toContain("sleep 20");
    expect(script).toContain("leaving current container running");
    // Uses the ephemeral registry creds for the pull...
    expect(script).toContain("DOCKER_CONFIG=/home/deploy/.docker-ocd-xyz docker pull");
    // ...and removes the credential dir when done.
    expect(script).toContain("rm -rf /home/deploy/.docker-ocd-xyz");
  });

  test("omits registry auth wiring for an anonymous pull", () => {
    const script = buildPanelReleaseScript({ ...base, registryEnvPrefix: "", registryConfigDir: "" });
    expect(script).toContain("su - deploy -c \"docker pull ghcr.io/0-ai-ug/open-cli-deployment@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\"");
    expect(script).not.toContain("DOCKER_CONFIG=");
    expect(script).not.toContain("rm -rf /home/deploy/.docker-ocd-");
  });
});
