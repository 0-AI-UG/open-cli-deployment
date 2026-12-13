import { expect, test } from "bun:test";
import { hostSetupScript } from "./setup.ts";

test("host setup is valid shell and bounds journal growth", () => {
  const script = hostSetupScript();
  expect(Bun.spawnSync(["sh", "-n"], { stdin: Buffer.from(script) }).exitCode).toBe(0);
  for (const limit of ["SystemMaxUse=500M", "SystemKeepFree=1G", "RuntimeMaxUse=100M", "MaxRetentionSec=7day"]) {
    expect(script).toContain(limit);
  }
});
