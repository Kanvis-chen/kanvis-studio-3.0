import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  deleteStyleMemoryRule,
  formatStyleMemoryForPrompt,
  inferStyleCategory,
  loadStyleMemory,
  ProjectStore,
  ReviewStore,
  saveStyleRuleFromReviewThread,
  startPanelServer,
  updateStyleMemoryRule,
  upsertStyleMemoryRule,
} from "../src/index.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  delete process.env.KANVIS_STYLE_MEMORY_DIR;
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("Kanvis Style Memory & review distillation", () => {
  it("infers categories, saves global+project rules, mirrors style-memory.md, and deduplicates review distillation", async () => {
    const memDir = await makeTempDir("kanvis-sm-global-");
    const projDir = await makeTempDir("kanvis-sm-proj-");
    process.env.KANVIS_STYLE_MEMORY_DIR = memDir;

    expect(inferStyleCategory("竖屏字幕字号 52px，重点词金黄色")).toBe("subtitle");
    expect(inferStyleCategory("不要花哨弹跳动效，改极简推进")).toBe("motion");
    expect(inferStyleCategory("背景音乐音量降到 -14dB")).toBe("audio");

    const r1 = await upsertStyleMemoryRule({
      rule: "竖屏口播字幕字号保持 52px，底部留白 ≥ 240px",
      scope: "global",
      projectDir: projDir,
    });
    expect(r1.rule.category).toBe("subtitle");
    expect(r1.deduplicated).toBe(false);

    // Markdown mirror exists and includes the rule
    const mdText = await readFile(path.join(memDir, "style-memory.md"), "utf8");
    expect(mdText).toContain("竖屏口播字幕字号保持 52px");

    // Distill directly from a canvas review thread
    const fakeThread = {
      id: "rev_demo_01",
      startFrame: 150,
      status: "pending" as const,
      createdRevision: 2,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      messages: [
        {
          id: "m1",
          role: "user" as const,
          text: "以后转场不要用花哨弹跳动效，统一用极简科技推拉",
          createdAt: new Date().toISOString(),
        },
      ],
    };
    const r2 = await saveStyleRuleFromReviewThread({ thread: fakeThread, fps: 30, scope: "global", projectDir: projDir });
    expect(r2.rule.source).toBe("review");
    expect(r2.rule.sourceReviewId).toBe("rev_demo_01");
    expect(r2.rule.category).toBe("motion");

    // Re-distilling the same review thread deduplicates cleanly
    const r2Dup = await saveStyleRuleFromReviewThread({ thread: fakeThread, fps: 30, scope: "global", projectDir: projDir });
    expect(r2Dup.deduplicated).toBe(true);
    expect(r2Dup.memory.globalRules.length).toBe(2);

    // Disable one rule and verify prompt block omits disabled rules
    const toggled = await updateStyleMemoryRule({ id: r1.rule.id, scope: "global", enabled: false, projectDir: projDir });
    const prompt = formatStyleMemoryForPrompt(toggled.memory);
    expect(prompt).not.toContain("52px");
    expect(prompt).toContain("极简科技推拉");

    // Delete rule cleanly
    const del = await deleteStyleMemoryRule({ id: r2.rule.id, scope: "global", projectDir: projDir });
    expect(del.deleted).toBe(true);
    const reloaded = await loadStyleMemory(projDir);
    expect(reloaded.globalRules.length).toBe(1);
  });

  it("exposes /api/style-memory CRUD and /api/style-memory/from-review over panel-server HTTP", async () => {
    const memDir = await makeTempDir("kanvis-sm-http-mem-");
    const projDir = await makeTempDir("kanvis-sm-http-proj-");
    process.env.KANVIS_STYLE_MEMORY_DIR = memDir;

    const store = await ProjectStore.open(projDir);
    await store.create({ title: "StyleMemoryTest" });
    const reviews = new ReviewStore(projDir);
    const createdState = await reviews.replaceAll({
      schemaVersion: "1",
      assignee: "Kanvis 内置 AI 剪辑师",
      threads: [
        {
          id: "rev_http_01",
          startFrame: 90,
          status: "pending",
          createdRevision: 1,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          messages: [
            { id: "msg_1", role: "user", text: "封面标题统一白底黑字+蓝黄高亮", createdAt: new Date().toISOString() },
          ],
        },
      ],
    });
    expect(createdState.threads.length).toBe(1);

    const server = await startPanelServer({ projectDir: projDir });
    try {
      const base = server.runtime.url.replace(/\/+$/, "");
      const origin = new URL(base).origin;
      const fromRev = await fetch(`${base}/api/style-memory/from-review`, {
        method: "POST",
        headers: { "content-type": "application/json", origin },
        body: JSON.stringify({ threadId: "rev_http_01", scope: "global" }),
      });
      expect(fromRev.status).toBe(200);
      const fromRevJson = (await fromRev.json()) as { rule: { id: string; category: string; sourceReviewId: string } };
      expect(fromRevJson.rule.category).toBe("cover");
      expect(fromRevJson.rule.sourceReviewId).toBe("rev_http_01");

      const getRes = await fetch(`${base}/api/style-memory`);
      expect(getRes.status).toBe(200);
      const mem = (await getRes.json()) as { effectiveRules: Array<{ id: string; enabled: boolean }> };
      expect(mem.effectiveRules.length).toBe(1);

      const patchRes = await fetch(`${base}/api/style-memory/rules/${encodeURIComponent(fromRevJson.rule.id)}`, {
        method: "PATCH",
        headers: { "content-type": "application/json", origin },
        body: JSON.stringify({ scope: "global", enabled: false }),
      });
      expect(patchRes.status).toBe(200);

      const delRes = await fetch(`${base}/api/style-memory/rules/${encodeURIComponent(fromRevJson.rule.id)}?scope=global`, {
        method: "DELETE",
        headers: { origin },
      });
      expect(delRes.status).toBe(200);
    } finally {
      await server.close();
    }
  });
});
