import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildServerGcScript, buildServerPruneSteps, parseDockerSize } from "./prune.ts";

describe("buildServerGcScript", () => {
  test("inventories and executes under one transaction with protected ancestors and refs", () => {
    const script = buildServerGcScript({
      activeAppNames: ["api"],
      protectedImageRefs: ["ghcr.io/acme/ocd:sha-abc123"],
      activeOperationIds: [42, 77],
      buildCacheKeepStorage: "1GB",
      execute: true,
    });

    expect(script).toContain("all_containers=$(docker ps -aq --no-trunc)");
    expect(script).toContain("category=reclaimable-foreign");
    expect(script).toContain("category=reclaimable-ocd");
    expect(script).toContain("ghcr.io/acme/ocd:sha-abc123");
    expect(script).toContain("/home/deploy/.ocd-image-pulls");
    expect(script).toContain("-mmin -60");
    expect(script).toContain('printf \'%b\\n\' "$protected_images"');
    expect(script).toContain("awk '$1 != \"<none>\"");
    expect(script).toContain('{{if .Config.Labels}}{{index .Config.Labels "ocd.managed"}}{{end}}');
    expect(script).toContain('\\"($active_pattern):latest\\"');
    expect(script).toContain("docker image rm $remove_refs");
    expect(script).not.toContain("docker image rm -f");
    expect(script).toContain("find /home/deploy/apps");
    expect(script).toContain("active_operations=' 42 77 '");
    expect(script).toContain("docker builder prune -af --keep-storage 1GB");
    expect(script).toContain("docker buildx prune --builder");
    expect(script).toContain("OCD_SPACE");
    expect(Bun.spawnSync({ cmd: ["bash", "-n"], stdin: new Blob([script]) }).exitCode).toBe(0);
  });

  test("inspects images through Docker's typed ID field", () => {
    // `.Id` makes the Docker CLI retry the template on raw JSON, which fails on Docker 29
    // for images without labels ("map has no entry for key Labels") and aborted the inventory.
    const script = buildServerGcScript({ activeAppNames: ["api"], protectedImageRefs: ["ghcr.io/acme/ocd:sha-abc123"], execute: false });
    expect(script).toContain("docker image inspect --format '{{.ID}}|{{.Size}}|");
    expect(script).not.toContain("{{.Id}}");
  });

  test("executes against Docker in batched calls and removes only unused images", () => {
    const dir = mkdtempSync(join(tmpdir(), "ocd-gc-"));
    const sha = (c: string) => `sha256:${c.repeat(64)}`;
    // id|size|tags (comma)|managed
    writeFileSync(join(dir, "images"), [
      `${sha("a")}|100|api:latest|true`,          // current app image, used by running container
      `${sha("b")}|200|api:old,api:older|true`,   // unused OCD image with two tags
      `${sha("c")}|300||`,                        // unlabeled dangling foreign image (Docker 29 case)
      `${sha("d")}|400|tool:1|`,                  // used by a stopped container
      `${sha("e")}|500|ghcr.io/acme/ocd:sha-1|`,  // protected deployment artifact
      `${sha("f")}|600|other:latest|`,            // unused foreign image with one tag
      `${sha("g")}|700||`,                        // pulled by digest only: no tag, one repo digest
      `${sha("h")}|800|||r1@sha256:1,r2@sha256:2`, // no tag, digests from two repositories
    ].join("\n") + "\n");
    writeFileSync(join(dir, "containers"), `c1 ${sha("a")} running\nc2 ${sha("d")} exited\n`);
    writeFileSync(join(dir, "calls"), "");
    writeFileSync(join(dir, "docker"), `#!/bin/bash
S="${dir}"; echo "$*" >> "$S/calls"
img() { cat "$S/images"; }
case "$*" in
  "ps -q --no-trunc") awk '$3=="running"{print $1}' "$S/containers" ;;
  "ps -aq --no-trunc") awk '{print $1}' "$S/containers" ;;
  "inspect --format {{.ID}} {{.Image}} "*) shift 3; for c in "$@"; do awk -v c="$c" '$1==c{print $1" "$2}' "$S/containers"; done ;;
  "image ls -aq --no-trunc") img | cut -d'|' -f1 ;;
  "image ls --no-trunc --format {{.Tag}} {{.ID}}") img | awk -F'|' '{n=split($3,t,","); if(n==0) print "<none> "$1; for(i=1;i<=n;i++) print "tag "$1}' ;;
  "image ls --no-trunc --format {{.Repository}}:{{.Tag}} {{.ID}}") img | awk -F'|' '{n=split($3,t,","); if(n==0) print "repo:<none> "$1; for(i=1;i<=n;i++) print t[i]" "$1}' ;;
  "image inspect --format {{range .RepoDigests}}{{println .}}{{end}} "*) shift 3; for id in "$@"; do img | awk -F'|' -v id="$id" '$1==id{n=split($5,d,","); for(i=1;i<=n;i++) print d[i]}'; done ;;
  "image inspect --format {{.ID}} "*) img | awk -F'|' -v r="$5" '{n=split($3,t,","); for(i=1;i<=n;i++) if(t[i]==r) print $1}' | grep . ;;
  "image inspect --format "*) shift 4; for id in "$@"; do img | awk -F'|' -v id="$id" '$1==id{n=split($3,t,","); j="["; for(i=1;i<=n;i++) j=j (i>1?",":"") "\\""t[i]"\\""; j=j"]"; if(n==0) j="null"; print $1"|"$2"|"j"|"$4}'; done ;;
  "image rm "*) shift 2; rc=0; for x in "$@"; do
      if grep -q "^$x|" "$S/images"; then
        tags=$(grep "^$x|" "$S/images" | cut -d'|' -f3)
        if awk -v x="$x" '$2==x' "$S/containers" | grep -q .; then rc=1; continue; fi
        case "$tags" in *,*) rc=1; continue ;; esac
        case "$(grep "^$x|" "$S/images" | cut -d'|' -f5)" in *,*) rc=1; continue ;; esac
        grep -v "^$x|" "$S/images" > "$S/i2"; mv "$S/i2" "$S/images"
      elif case "$x" in *@*) true ;; *) false ;; esac; then
        line=$(img | awk -F'|' -v r="$x" '{n=split($5,d,","); for(i=1;i<=n;i++) if(d[i]==r) print}')
        [ -n "$line" ] || { rc=1; continue; }
        id=\${line%%|*}; rest=$(echo "$line" | cut -d'|' -f5 | tr ',' '\\n' | grep -vx "$x" | paste -sd, -)
        if [ -z "$rest" ]; then grep -v "^$id|" "$S/images" > "$S/i2"; else awk -F'|' -v OFS='|' -v id="$id" -v d="$rest" '$1==id{$5=d}1' "$S/images" > "$S/i2"; fi; mv "$S/i2" "$S/images"
      else
        line=$(img | awk -F'|' -v r="$x" '{n=split($3,t,","); for(i=1;i<=n;i++) if(t[i]==r) print}')
        [ -n "$line" ] || { rc=1; continue; }
        id=\${line%%|*}; tags=$(echo "$line" | cut -d'|' -f3 | tr ',' '\\n' | grep -vx "$x" | paste -sd, -)
        if [ -z "$tags" ] && awk -v x="$id" '$2==x' "$S/containers" | grep -q .; then rc=1; continue; fi
        awk -F'|' -v OFS='|' -v id="$id" -v t="$tags" '$1==id{$3=t}1' "$S/images" > "$S/i2"; mv "$S/i2" "$S/images"
      fi; done; exit $rc ;;
  *) exit 0 ;;
esac
`);
    writeFileSync(join(dir, "df"), "#!/bin/sh\necho Avail; echo 1000\n");
    chmodSync(join(dir, "docker"), 0o755);
    chmodSync(join(dir, "df"), 0o755);

    const script = buildServerGcScript({
      activeAppNames: ["api"],
      protectedImageRefs: ["ghcr.io/acme/ocd:sha-1"],
      execute: true,
    });
    const run = Bun.spawnSync({ cmd: ["sh", "-c", script], env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } });
    const out = run.stdout.toString();
    expect(run.stderr.toString()).toBe("");
    expect(run.exitCode).toBe(0);
    const category = (c: string) => out.match(new RegExp(`OCD_GC\\t(\\S+)\\t${sha(c)}`))?.[1];
    expect([category("a"), category("b"), category("c"), category("d"), category("e"), category("f")])
      .toEqual(["running", "reclaimable-ocd", "reclaimable-foreign", "stopped", "protected", "reclaimable-foreign"]);
    expect(out).toContain(`OCD_REMOVED\t${sha("b")}`);
    expect(out).toContain(`OCD_REMOVED\t${sha("c")}`);
    expect(out).toContain(`OCD_REMOVED\t${sha("f")}`);
    expect(out).toContain(`OCD_REMOVED\t${sha("g")}`);
    expect(out).toContain(`OCD_REMOVED\t${sha("h")}`);
    expect(out).not.toContain("OCD_SKIPPED");
    const remaining = readFileSync(join(dir, "images"), "utf8");
    expect(remaining).toContain(sha("a"));
    expect(remaining).toContain(sha("d"));
    expect(remaining).toContain(sha("e"));
    expect(remaining).not.toContain(sha("b"));
    // Batched: one inspect for all images however many exist.
    const calls = readFileSync(join(dir, "calls"), "utf8").split("\n");
    expect(calls.filter((c) => c.startsWith("image inspect --format {{.ID}}|")).length).toBe(1);
    rmSync(dir, { recursive: true, force: true });
  });

  test("dry-run does not contain removal or prune commands", () => {
    const script = buildServerGcScript({ activeAppNames: ["api"], execute: false });
    expect(script).not.toContain("docker image rm");
    expect(script).not.toContain("docker builder prune");
    expect(script).not.toContain("find /home/deploy/apps");
    expect(script).toContain("docker image ls");
  });

  test("fails closed for an unsafe protection name", () => {
    expect(() => buildServerGcScript({ activeAppNames: ["api; docker image prune -af"], execute: true })).toThrow(
      "Unsafe Docker name",
    );
  });

  test("fails closed for an unsafe explicit image reference", () => {
    expect(() => buildServerGcScript({
      activeAppNames: [],
      protectedImageRefs: ["valid:tag'; docker image prune -af"],
      execute: true,
    })).toThrow("Unsafe Docker image reference");
  });

  test("fails closed for an unsafe active operation id", () => {
    expect(() => buildServerGcScript({
      activeAppNames: [],
      activeOperationIds: [-1],
      execute: true,
    })).toThrow("Unsafe active operation ID");
  });
});

describe("parseDockerSize", () => {
  test("parses Docker decimal and binary size formats", () => {
    expect(parseDockerSize("1.35GB (90%)")).toBe(1_350_000_000);
    expect(parseDockerSize("512MiB")).toBe(512 * 1024 * 1024);
    expect(parseDockerSize("0B (0%)")).toBe(0);
    expect(parseDockerSize("unknown")).toBeNull();
  });
});

describe("buildServerPruneSteps", () => {
  test("protects DB-backed stopped containers and removes only untracked stopped managed containers", () => {
    const script = buildServerPruneSteps({
      activeAppNames: ["api"],
      protectedContainerNames: ["api-r2", "postgres"],
    }).join("; ");

    expect(script).toContain("created|exited|dead");
    expect(script).toContain('case "$name" in api-r2|postgres)');
    expect(script).toContain('*) docker container rm -f "$name"');
    expect(script).toContain('case "$repo" in api)');
    expect(script).toContain('case "$tag" in latest)');
    expect(script).toContain('docker ps -aq --filter ancestor="$ref"');
    expect(script).toContain("reference=ocd-managed/*:*");
    expect(script).toContain(".ocd-image-pulls");
    expect(script).toContain("-mmin -60");
    expect(script).toContain('docker ps -aq --filter ancestor="$id"');
    expect(script).not.toContain("docker container prune");
    expect(script).not.toContain("docker image prune");
  });

  test("never races releases or deletes operator-owned stopped resources with broad maintenance prune", () => {
    const script = buildServerPruneSteps({ activeAppNames: [] }).join("; ");
    expect(script).not.toContain("docker container prune");
    expect(script).not.toContain("docker image prune");
  });

  test("retains the current and one previous registry-built panel image", () => {
    const script = buildServerPruneSteps({ panelContainerName: "ocd-panel" }).join("; ");

    expect(script).toContain("docker inspect --format '{{.Config.Image}}' ocd-panel");
    expect(script).toContain('previous_kept=0');
    expect(script).toContain('if [ "$previous_kept" = "0" ]');
    expect(script).toContain('docker image rm "$ref"');
  });

  test("removes orphan containers before attempting stale image removal", () => {
    const steps = buildServerPruneSteps({ activeAppNames: ["api"] });
    expect(steps[0]).toContain("docker container rm");
    expect(steps[1]).toContain("ocd-managed");
    expect(steps[2]).toContain("docker image rm");
  });

  test("trims cache only during disk pressure", () => {
    expect(buildServerPruneSteps({ underPressure: false }).join("; ")).not.toContain("docker builder prune");
    const script = buildServerPruneSteps({ underPressure: true }).join("; ");
    expect(script).toContain("docker builder prune -af --keep-storage 1GB");
    expect(script).toContain("docker buildx prune --builder");
  });
});
