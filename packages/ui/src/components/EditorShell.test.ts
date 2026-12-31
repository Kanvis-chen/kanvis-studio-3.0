import { describe, expect, it } from "vitest";

import { artifactStatusText, buildLiveCodeEntries, extractEditableMotionFields } from "./EditorShell";

describe("artifact status text", () => {
  it("distinguishes a stale previous export from the current editable preview", () => {
    expect(artifactStatusText({ status: "preview-ready", outputs: [{ kind: "video", relativePath: "old.mp4" }] })).toBe("有修改待导出");
    expect(artifactStatusText({ status: "preview-ready", outputs: [] })).toBe("可以预览");
    expect(artifactStatusText({ status: "rendered", outputs: [{ kind: "video", relativePath: "new.mp4" }] })).toBe("已完成");
  });
});

describe("extractEditableMotionFields", () => {
  it("maps motionProps into human-readable string, array, and color fields", () => {
    const fields = extractEditableMotionFields({
      componentId: "StepFlow",
      text: "三步跑通",
      motionProps: {
        title: "三步跑通微信自动化",
        subtitle: "自然语言即可执行",
        steps: ["第一步", "第二步"],
        accentColor: "#38bdf8",
        fps: 30,
      },
    });
    expect(fields.find((f) => f.key === "title")).toMatchObject({ kind: "string", label: "主标题", value: "三步跑通微信自动化" });
    expect(fields.find((f) => f.key === "subtitle")).toMatchObject({ kind: "string", label: "副标题" });
    expect(fields.find((f) => f.key === "steps")).toMatchObject({ kind: "array", label: "步骤列表", items: ["第一步", "第二步"] });
    expect(fields.find((f) => f.key === "accentColor")).toMatchObject({ kind: "color", label: "主题强调色", value: "#38bdf8" });
    expect(fields.some((f) => f.key === "fps")).toBe(false);
  });
});

describe("buildLiveCodeEntries", () => {
  it("merges layer steps and timed captions in chronological order", () => {
    const entries = buildLiveCodeEntries(
      {
        schemaVersion: "1",
        artifactId: "demo",
        workflowId: "kanvis-ai-autoedit",
        mode: "avatar",
        engine: "hyperframes",
        projectDir: ".",
        compositionId: "main",
        sourceRevision: 1,
        editRevision: 1,
        status: "preview-ready",
        capabilities: { preview: true, render: true, editableParameters: [] },
        canvas: { width: 1920, height: 1080, fps: 30, durationFrames: 600 },
        editableLayers: [
          {
            id: "fx-1",
            name: "开场卡片",
            kind: "motion-component",
            componentId: "StepFlow",
            startFrame: 120,
            durationFrames: 90,
            x: 0,
            y: 0,
            width: 800,
            height: 200,
            rotation: 0,
            opacity: 1,
            visible: true,
            deleted: false,
            locked: false,
            allowedEdits: ["motionProps"],
          },
        ],
        outputs: [],
        history: [],
        redoStack: [],
        updatedAt: "2026-12-17T00:00:00.000Z",
      },
      [
        { id: "c1", sceneId: "s1", startMs: 1000, endMs: 3000, text: "现在 AI 已经能直接帮你操控微信了" },
      ],
    );
    expect(entries).toHaveLength(2);
    expect(entries[0]?.code).toContain("captions.add(");
    expect(entries[1]?.code).toContain('card.mount("StepFlow"');
  });
});
