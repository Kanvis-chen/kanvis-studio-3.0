// Kanvis Video Copyright (c) 2026 Kanvis Chen MIT License - https://opensource.org/licenses/MIT
import { describe, expect, it } from "vitest";

import { evaluateEditability } from "../src/editability-harness.js";
import type { EditableLayer, VisualArtifact } from "../src/artifact.js";
import type { VisualHyperProject } from "../src/model.js";

function baseProject(overrides: Partial<Pick<VisualHyperProject, "assets" | "captions" | "settings">> = {}) {
  return {
    assets: [],
    captions: [],
    settings: { width: 1080, height: 1920, fps: 30, durationMs: 10_000, style: "short-video" as const },
    ...overrides,
  };
}

function baseArtifact(layers: EditableLayer[], durationFrames = 300, width = 1080, height = 1920): Pick<VisualArtifact, "canvas" | "editableLayers"> {
  return {
    canvas: { width, height, fps: 30, durationFrames },
    editableLayers: layers,
  };
}

function makeLayer(partial: Partial<EditableLayer> & { id: string; kind: EditableLayer["kind"] }): EditableLayer {
  return {
    startFrame: 0,
    durationFrames: 90,
    x: 60,
    y: 120,
    width: 960,
    height: 180,
    rotation: 0,
    opacity: 1,
    visible: true,
    locked: false,
    deleted: false,
    allowedEdits: ["startFrame", "durationFrames", "x", "y", "width", "height", "opacity", "visible", "locked", "text", "motionProps"],
    ...partial,
  };
}

describe("four-layer editability harness", () => {
  it("flags flat single-video deliverables in strict mode and warns in warn mode", () => {
    const project = baseProject({
      assets: [{ id: "a-flat", kind: "video", name: "flat.mp4", relativePath: "assets/flat.mp4", mimeType: "video/mp4", role: "deliverable_video_9x16" }],
    });
    const artifact = baseArtifact([makeLayer({ id: "v1", kind: "video", assetId: "a-flat", durationFrames: 290, x: 0, y: 0, width: 1080, height: 1920 })]);

    const warnReport = evaluateEditability(project, artifact, { mode: "warn" });
    expect(warnReport.passed).toBe(true);
    expect(warnReport.issues.some((i) => i.code === "HARNESS_FLAT_DELIVERABLE")).toBe(true);

    const strictReport = evaluateEditability(project, artifact, { mode: "strict" });
    expect(strictReport.passed).toBe(false);
    expect(strictReport.issues.some((i) => i.code === "HARNESS_FLAT_DELIVERABLE" && i.severity === "error")).toBe(true);
    expect(strictReport.metrics.bakedLayerRatio).toBe(1);
  });

  it("blocks baked motion_card assets unless allowBakedMedia is true", () => {
    const blockedProject = baseProject({
      assets: [{ id: "mc1", kind: "video", name: "card.webm", relativePath: "assets/card.webm", mimeType: "video/webm", role: "motion_card" }],
    });
    const artifact = baseArtifact([
      makeLayer({ id: "host", kind: "video", assetId: "aroll", durationFrames: 200 }),
      makeLayer({ id: "card", kind: "video", assetId: "mc1", durationFrames: 90 }),
      makeLayer({ id: "cap", kind: "caption", text: "你好", durationFrames: 60 }),
    ]);

    const blocked = evaluateEditability(blockedProject, artifact, { mode: "strict" });
    expect(blocked.passed).toBe(false);
    expect(blocked.issues.some((i) => i.code === "HARNESS_BAKED_MOTION")).toBe(true);

    const allowedProject = baseProject({
      assets: [{ id: "mc1", kind: "video", name: "card.webm", relativePath: "assets/card.webm", mimeType: "video/webm", role: "motion_card", allowBakedMedia: true }],
    });
    const allowed = evaluateEditability(allowedProject, artifact, { mode: "strict" });
    expect(allowed.passed).toBe(true);
    expect(allowed.issues.some((i) => i.code === "HARNESS_BAKED_MOTION")).toBe(false);
  });

  it("allows BYO Remotion motion-component with _runtime and _propsSchema", () => {
    const artifact = baseArtifact([
      makeLayer({
        id: "rem1",
        kind: "motion-component",
        componentId: "ExternalHero",
        motionProps: { _runtime: "remotion-tsx", _propsSchema: { title: { type: "text", label: "标题" } }, title: "Hello" },
      }),
      makeLayer({ id: "cap", kind: "caption", text: "正文", durationFrames: 60 }),
    ]);
    const report = evaluateEditability(baseProject(), artifact, { mode: "strict" });
    expect(report.passed).toBe(true);
    expect(report.metrics.motionParamEditableRatio).toBe(1);
    expect(report.metrics.captionEditableRatio).toBe(1);
  });

  it("detects out-of-bounds layers, duplicate IDs, and caption safe-area/overlap warnings", () => {
    const artifact = baseArtifact([
      makeLayer({ id: "dup", kind: "text", startFrame: 250, durationFrames: 100 }),
      makeLayer({ id: "dup", kind: "text", startFrame: 0, durationFrames: 60 }),
      makeLayer({ id: "c1", kind: "caption", text: "第一句", startFrame: 0, durationFrames: 90, x: 10, width: 1060 }),
      makeLayer({ id: "c2", kind: "caption", text: "第二句", startFrame: 60, durationFrames: 90, x: 80, width: 900 }),
    ], 300);

    const report = evaluateEditability(baseProject(), artifact, { mode: "strict" });
    expect(report.passed).toBe(false);
    expect(report.issues.some((i) => i.code === "HARNESS_DUPLICATE_LAYER_ID")).toBe(true);
    expect(report.issues.some((i) => i.code === "HARNESS_LAYER_OUT_OF_BOUNDS")).toBe(true);
    expect(report.issues.filter((i) => i.code === "HARNESS_CAPTION_OVERFLOW").length).toBeGreaterThanOrEqual(2);
  });

  it("reports HARNESS_LOW_EDITABILITY when captions are locked", () => {
    const artifact = baseArtifact([
      makeLayer({ id: "c1", kind: "caption", text: "锁定1", locked: true, allowedEdits: ["startFrame"] }),
      makeLayer({ id: "c2", kind: "caption", text: "锁定2", locked: true, allowedEdits: ["startFrame"] }),
    ]);
    const report = evaluateEditability(baseProject(), artifact, { mode: "strict", minCaptionEditableRatio: 0.5 });
    expect(report.passed).toBe(false);
    expect(report.metrics.captionEditableRatio).toBe(0);
    expect(report.issues.some((i) => i.code === "HARNESS_LOW_EDITABILITY")).toBe(true);
  });
});
