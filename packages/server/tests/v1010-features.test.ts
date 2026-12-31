import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { getAsrStatus, saveAsrConfig, segmentCaptionsForShortVideo } from "../src/asr-service.js";
import { ArtifactStore } from "../src/artifact-store.js";
import { buildDiskFullError, exportTimelineCaptions, formatSrtTimestamp, getExportDiskInfo } from "../src/media-export.js";
import { CutSuggestionStore } from "../src/cut-suggestion-store.js";
import { generateMultiPlatformPublishCopy, runCaptionAiEnhance } from "../src/omni-director.js";
import { startPanelServer } from "../src/panel-server.js";
import { ProjectStore } from "../src/project-store.js";

const tempDirs: string[] = [];

afterEach(async () => {
  delete process.env.KANVIS_ASR_CONFIG_DIR;
  delete process.env.KANVIS_ASR_MODELS_DIR;
  delete process.env.KANVIS_WHISPER_CLI;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("v1.0.10 features: deduplicated audio layer, tri-export captions, offline ASR manager", () => {
  it("prevents duplicate synthesized audio layer when addAsset precedes addLayer on an unmaterialized artifact", async () => {
    const projectDir = await mkdtemp(path.join(os.tmpdir(), "kanvis-dedupe-audio-"));
    tempDirs.push(projectDir);

    const store = await ProjectStore.open(projectDir);
    await store.create({ title: "Demo" });
    await store.addAsset({
      asset: { id: "asset-vid-1", kind: "video", name: "demo.mp4", relativePath: "assets/demo.mp4", mimeType: "video/mp4", durationMs: 5000 },
    });

    const artifacts = new ArtifactStore(projectDir);
    await artifacts.write({
      schemaVersion: "1",
      artifactId: "demo",
      workflowId: "kanvis-desktop-studio",
      mode: "footage",
      engine: "hyperframes",
      status: "preview-ready",
      projectDir: ".",
      compositionId: "main",
      sourceRevision: 1,
      editRevision: 0,
      canvas: { width: 1920, height: 1080, fps: 30, durationFrames: 150 },
      editableLayers: [],
      outputs: [],
      capabilities: { preview: true, render: true, editableParameters: [] },
      history: [],
      redoStack: [],
      updatedAt: new Date().toISOString(),
    });

    // Simulate adding an extracted audio asset while artifact on disk still had editableLayers: []
    await store.addAsset({
      asset: { id: "asset-audio-xyz", kind: "audio", name: "demo · 分离音频.m4a", relativePath: "assets/extracted.m4a", mimeType: "audio/mp4", durationMs: 5000 },
    });

    const added = await artifacts.addLayer({
      baseRevision: 0,
      layer: {
        id: "layer-audio-xyz",
        name: "demo · 分离音频",
        kind: "audio",
        assetId: "asset-audio-xyz",
        startFrame: 0,
        durationFrames: 150,
        x: 0,
        y: 0,
        width: 1920,
        height: 80,
        rotation: 0,
        opacity: 1,
        volume: 1,
        fadeInMs: 0,
        fadeOutMs: 0,
        visible: true,
        locked: false,
      },
    });

    const audioLayers = added.artifact.editableLayers.filter((l) => l.kind === "audio" && !l.deleted);
    expect(audioLayers).toHaveLength(1);
    expect(audioLayers[0]?.id).toBe("layer-audio-xyz");
  });

  it("exports SRT and TXT captions cleanly", async () => {
    const projectDir = await mkdtemp(path.join(os.tmpdir(), "kanvis-cap-export-"));
    tempDirs.push(projectDir);

    const store = await ProjectStore.open(projectDir);
    const project = await store.create({ title: "CapDemo", blank: true });
    const sceneId = project.scenes[0]?.id ?? "scene-01";
    const updated = await store.apply({
      baseRevision: project.revision,
      label: "add captions",
      operations: [
        { type: "caption.restore", captionId: "c1", index: 0, caption: { id: "c1", sceneId, text: "第一句字幕", startMs: 0, endMs: 2500 } },
        { type: "caption.restore", captionId: "c2", index: 1, caption: { id: "c2", sceneId, text: "第二句重点", startMs: 2600, endMs: 5200 } },
      ],
    });

    expect(formatSrtTimestamp(62_345)).toBe("00:01:02,345");

    const srt = await exportTimelineCaptions({ projectDir, project: updated, artifact: null, format: "srt", baseName: "test_out" });
    expect(srt.fileName).toBe("test_out.srt");
    expect(srt.captionCount).toBe(2);
    const srtContent = await readFile(srt.absolutePath, "utf8");
    expect(srtContent).toContain("00:00:00,000 --> 00:00:02,500\n第一句字幕");
    expect(srtContent).toContain("00:00:02,600 --> 00:00:05,200\n第二句重点");

    const txt = await exportTimelineCaptions({ projectDir, project: updated, artifact: null, format: "txt", baseName: "test_out" });
    expect(txt.fileName).toBe("test_out.txt");
    const txtContent = await readFile(txt.absolutePath, "utf8");
    expect(txtContent.trim()).toBe("第一句字幕\n第二句重点");

    // Custom outputDir + disk-info check + friendly disk-full error
    const customDir = await mkdtemp(path.join(os.tmpdir(), "kanvis-custom-exp-"));
    tempDirs.push(customDir);
    const customOut = await exportTimelineCaptions({
      projectDir,
      project: updated,
      artifact: null,
      format: "srt",
      baseName: "custom_out",
      outputDir: customDir,
    });
    expect(path.dirname(customOut.absolutePath).toLowerCase()).toBe(path.resolve(customDir).toLowerCase());
    const disk = await getExportDiskInfo(projectDir, customDir);
    expect(disk.isCustom).toBe(true);
    expect(disk.freeBytes).toBeGreaterThanOrEqual(0);
    const fullErr = buildDiskFullError(customDir, 0, 20 * 1024 * 1024);
    expect(fullErr.code).toBe("EXPORT_DISK_FULL");
    expect(fullErr.message).toContain("可用空间不足");
  });

  it("segments Chinese ASR transcripts into crisp short-video cues with timeline offset", () => {
    const cues = segmentCaptionsForShortVideo(
      [{ startMs: 0, endMs: 6000, text: "今天给大家分享一个非常实用的本地离线字幕识别功能，不用联网也能秒出字幕。" }],
      10_000,
      14,
    );
    expect(cues.length).toBeGreaterThanOrEqual(2);
    expect(cues[0]!.startMs).toBe(10_000);
    expect(cues[cues.length - 1]!.endMs).toBe(16_000);
    for (const cue of cues) {
      expect(cue.text.length).toBeLessThanOrEqual(16);
      expect(cue.text.endsWith("。")).toBe(false);
    }

    // Regression: 17-char sentence ending with '?' must NOT split off a standalone "?" cue
    const qCues = segmentCaptionsForShortVideo(
      [
        { startMs: 2060, endMs: 9289, text: "现在是不是觉得连上班都不太稳定了?以前咱们总是说找份工作" },
        { startMs: 9300, endMs: 9500, text: "!" },
      ],
      0,
      16,
    );
    expect(qCues.map((c) => c.text)).toEqual([
      "现在是不是觉得连上班都不太稳定了?",
      "以前咱们总是说找份工作!",
    ]);
  });

  it("discovers local GGML models in managed/custom directories and prioritizes ready models", async () => {
    const cfgDir = await mkdtemp(path.join(os.tmpdir(), "kanvis-asr-cfg-"));
    tempDirs.push(cfgDir);
    const managedDir = path.join(cfgDir, "models", "asr");
    await mkdir(managedDir, { recursive: true });

    // Create a fake GGML binary (>= 20 MB with 'lmgg' magic header) + dummy whisper-cli
    const fakeCli = path.join(cfgDir, "whisper-cli.exe");
    await writeFile(fakeCli, "stub", "utf8");
    const fakeModel = path.join(managedDir, "ggml-small-q5_1.bin");
    const buf = Buffer.alloc(21 * 1024 * 1024, 0);
    buf.write("lmgg", 0, "ascii");
    await writeFile(fakeModel, buf);

    process.env.KANVIS_ASR_CONFIG_DIR = cfgDir;
    process.env.KANVIS_ASR_MODELS_DIR = managedDir;
    process.env.KANVIS_WHISPER_CLI = fakeCli;

    await saveAsrConfig({ modelsDir: managedDir });
    const status = await getAsrStatus({ forceRefreshRuntime: true });
    expect(status.ready).toBe(true);
    const managedHit = status.models.find((m) => m.path.toLowerCase() === fakeModel.toLowerCase());
    expect(managedHit).toBeDefined();
    expect(managedHit?.engine).toBe("whisper-cpp");
    expect(managedHit?.source).toBe("managed");
    expect(managedHit?.ready).toBe(true);
  });

  it("exposes /api/asr/status and /api/export/media at top-level HTTP routes (returning JSON, never HTML)", async () => {
    const projectDir = await mkdtemp(path.join(os.tmpdir(), "kanvis-http-asr-export-"));
    tempDirs.push(projectDir);

    const store = await ProjectStore.open(projectDir);
    const project = await store.create({ title: "HttpTest", blank: true });
    const sceneId = project.scenes[0]?.id ?? "scene-01";
    await store.apply({
      baseRevision: project.revision,
      label: "seed caption",
      operations: [
        { type: "caption.restore", captionId: "c1", index: 0, caption: { id: "c1", sceneId, text: "HTTP 测试字幕", startMs: 0, endMs: 2000 } },
      ],
    });

    const handle = await startPanelServer({ projectDir });
    try {
      const origin = new URL(handle.runtime.url).origin;

      // 1. GET /api/asr/status must return 200 JSON (never index.html)
      const asrRes = await fetch(`${origin}/api/asr/status`);
      expect(asrRes.status).toBe(200);
      expect(asrRes.headers.get("content-type")).toContain("application/json");
      const asrData = await asrRes.json() as { catalog: unknown[]; config: { modelsDir: string } };
      expect(Array.isArray(asrData.catalog)).toBe(true);
      expect(typeof asrData.config.modelsDir).toBe("string");

      // 2. POST /api/export/media (captions SRT) must return 200 JSON and downloadable SRT
      const expRes = await fetch(`${origin}/api/export/media`, {
        method: "POST",
        headers: { origin, "content-type": "application/json" },
        body: JSON.stringify({ includeAudio: false, includeCaptions: true, captionFormat: "srt", baseName: "http_cap" }),
      });
      expect(expRes.status).toBe(200);
      const expData = await expRes.json() as { ok: boolean; outputs: Array<{ fileName: string; kind: string }> };
      expect(expData.ok).toBe(true);
      expect(expData.outputs[0]?.fileName).toBe("http_cap.srt");

      const dlRes = await fetch(`${origin}/api/export/render-file?name=http_cap.srt`);
      expect(dlRes.status).toBe(200);
      const srtBody = await dlRes.text();
      expect(srtBody).toContain("HTTP 测试字幕");

      // 3. GET /api/voice-isolate/status must return 200 JSON with models catalog
      const viRes = await fetch(`${origin}/api/voice-isolate/status`);
      expect(viRes.status).toBe(200);
      expect(viRes.headers.get("content-type")).toContain("application/json");
      const viData = await viRes.json() as { models: Array<{ id: string }>; scriptAvailable: boolean };
      expect(viData.models.map((m) => m.id)).toEqual(["MossFormer2_SE_48K", "MossFormer2_SS_16K"]);
      expect(viData.scriptAvailable).toBe(true);
    } finally {
      await handle.close();
    }
  });

  it("enhances captions with AI highlight motion cards + stutter cuts and generates 4-platform publish copy", async () => {
    const projectDir = await mkdtemp(path.join(os.tmpdir(), "kanvis-ai-growth-"));
    tempDirs.push(projectDir);

    const store = await ProjectStore.open(projectDir);
    const project = await store.create({ title: "上班不稳定怎么办", blank: true });
    const sceneId = project.scenes[0]?.id ?? "scene-01";
    await store.apply({
      baseRevision: project.revision,
      label: "seed captions",
      operations: [
        { type: "caption.restore", captionId: "c1", index: 0, caption: { id: "c1", sceneId, text: "现在是不是觉得连上班都不太稳定了?", startMs: 2000, endMs: 6000 } },
        { type: "caption.restore", captionId: "c2", index: 1, caption: { id: "c2", sceneId, text: "呃那个就是就是说", startMs: 6100, endMs: 7500 } },
        { type: "caption.restore", captionId: "c3", index: 2, caption: { id: "c3", sceneId, text: "打造自己的人生第二曲线才是唯一解", startMs: 7600, endMs: 12000 } },
      ],
    });
    const artifacts = new ArtifactStore(projectDir);
    await artifacts.write({
      schemaVersion: "1",
      artifactId: "ai-growth",
      workflowId: "kanvis-desktop-studio",
      mode: "avatar",
      engine: "hyperframes",
      status: "preview-ready",
      projectDir: ".",
      compositionId: "main",
      sourceRevision: 1,
      editRevision: 0,
      canvas: { width: 1080, height: 1920, fps: 30, durationFrames: 450 },
      editableLayers: [],
      outputs: [],
      capabilities: { preview: true, render: true, editableParameters: [] },
      history: [],
      redoStack: [],
      updatedAt: new Date().toISOString(),
    });
    const cutSuggestionStore = new CutSuggestionStore(projectDir);
    const prevBase = process.env.KANVIS_AI_BASE_URL;
    const prevKey = process.env.KANVIS_AI_API_KEY;
    const prevModel = process.env.KANVIS_AI_MODEL;
    process.env.KANVIS_AI_BASE_URL = "https://mock.maxapi.local/v1";
    process.env.KANVIS_AI_API_KEY = "sk-test-mock-key";
    process.env.KANVIS_AI_MODEL = "gpt-test";

    try {
      const services = {
        projectDir,
        store,
        artifacts,
        cutSuggestionStore,
        notify: () => {},
      };

      const mockEnhanceFetch = (async () => new Response(JSON.stringify({
        choices: [{
          message: {
            content: JSON.stringify({
              highlights: [
                { captionIndex: 2, componentId: "KeywordBurst", title: "人生第二曲线", subtitle: "唯一破局点", accentColor: "#f5b841" },
              ],
              cutSuggestions: [
                { captionIndex: 1, kind: "filler", reason: "口吃填充词" },
              ],
              summary: "提炼 1 条金句并标出 1 处口误",
            }),
          },
        }],
      }), { status: 200, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;

      const enh = await runCaptionAiEnhance(services, { maxHighlights: 3 }, mockEnhanceFetch);
      expect(enh.ok).toBe(true);
      expect(enh.addedMotionCount).toBe(1);
      expect(enh.cutSuggestionCount).toBe(1);
      const afterArt = await artifacts.load();
      const motionLayers = (afterArt?.artifact.editableLayers ?? []).filter((l) => l.kind === "motion-component");
      expect(motionLayers).toHaveLength(1);
      expect(motionLayers[0]?.componentId).toBe("KeywordBurst");
      const savedCuts = await cutSuggestionStore.load();
      expect(savedCuts).toHaveLength(1);
      expect(savedCuts[0]?.kind).toBe("filler");

      const mockCopyFetch = (async () => new Response(JSON.stringify({
        choices: [{
          message: {
            content: JSON.stringify({
              titles: ["上班越来越不稳？早做第二曲线", "别等裁员才后悔！普通人破局法", "35岁前必须建好的第二收入"],
              coverHighlight: "第二曲线才是退路",
              platforms: {
                douyin: { title: "上班不稳怎么办？", body: "真话难听但实用", tags: ["职场", "副业"] },
                xiaohongshu: { title: "普通人的第二曲线指南", body: "1. 先积累可复用资产\n2. 用 AI 放大产能", tags: ["一人公司", "搞钱思路"] },
                wechatVideo: { title: "为什么越来越多人做第二曲线", body: "聊聊真实感受", tags: ["创业思考"] },
                wechatArticle: { title: "当上班不再稳定，普通人如何搭建第二曲线", body: "导语与三步实操", tags: ["个人成长"] },
              },
            }),
          },
        }],
      }), { status: 200, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;

      const pub = await generateMultiPlatformPublishCopy(services, {}, mockCopyFetch);
      expect(pub.ok).toBe(true);
      expect(pub.copy?.titles).toHaveLength(3);
      expect(pub.copy?.platforms.xiaohongshu.tags).toContain("一人公司");
    } finally {
      if (prevBase === undefined) delete process.env.KANVIS_AI_BASE_URL; else process.env.KANVIS_AI_BASE_URL = prevBase;
      if (prevKey === undefined) delete process.env.KANVIS_AI_API_KEY; else process.env.KANVIS_AI_API_KEY = prevKey;
      if (prevModel === undefined) delete process.env.KANVIS_AI_MODEL; else process.env.KANVIS_AI_MODEL = prevModel;
    }
  });
});
