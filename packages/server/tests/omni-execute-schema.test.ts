import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { startPanelServer } from "../src/panel-server.js";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("POST /api/omni/execute approvalMode schema & plan-only guard", () => {
  it("accepts approvalMode (plan/standard/full) without 400 unrecognized_keys and blocks mutating slash cmds in plan mode", async () => {
    const projectDir = await mkdtemp(path.join(os.tmpdir(), "kanvis-omni-approval-"));
    tempDirs.push(projectDir);

    const server = await startPanelServer({ projectDir, host: "127.0.0.1", port: 0 });
    try {
      const origin = new URL(server.runtime.url).origin;
      const postOmni = (body: Record<string, unknown>) =>
        fetch(`${origin}/api/omni/execute`, {
          method: "POST",
          headers: { "content-type": "application/json", origin },
          body: JSON.stringify(body),
        });

      // 1. approvalMode="plan" must pass strict schema and block mutating slash command
      const planRes = await postOmni({
        message: "/ratio 9:16",
        source: "copilot",
        reasoningEffort: "xhigh",
        approvalMode: "plan",
      });
      expect(planRes.status).toBe(200);
      const planJson = await planRes.json() as { ok: boolean; reply: string; executed: string[] };
      expect(planJson.ok).toBe(true);
      expect(planJson.executed).toEqual([]);
      expect(planJson.reply).toContain("只提方案");

      // 2. approvalMode="standard" must pass strict schema and execute /ratio
      const stdRes = await postOmni({
        message: "/ratio 9:16",
        source: "copilot",
        reasoningEffort: "medium",
        approvalMode: "standard",
      });
      expect(stdRes.status).toBe(200);
      const stdJson = await stdRes.json() as { ok: boolean; executed: string[] };
      expect(stdJson.ok).toBe(true);
      expect(stdJson.executed.length).toBeGreaterThan(0);

      // 3. approvalMode="full" must pass strict schema
      const fullRes = await postOmni({
        message: "/ratio 16:9",
        source: "copilot",
        approvalMode: "full",
      });
      expect(fullRes.status).toBe(200);

      // 4. Unexpected unknown keys are still rejected by .strict()
      const badRes = await postOmni({
        message: "/undo",
        unexpectedField: true,
      });
      expect(badRes.status).toBe(400);
    } finally {
      await server.close();
    }
  });
});
