// Kanvis Video Copyright (c) 2026 Kanvis Chen MIT License - https://opensource.org/licenses/MIT
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";

import { evaluateEditability } from "@visualhyper/core";
import { ArtifactStore, ProjectStore } from "@visualhyper/server";

import { createVisualHyperMcpServer } from "../src/server.js";

const dirs: string[] = [];
const savedEnv = {
  defaultProjectsDir: process.env.KANVIS_DEFAULT_PROJECTS_DIR,
  desktopStoreFile: process.env.KANVIS_DESKTOP_STORE_FILE,
  skipLaunch: process.env.KANVIS_SKIP_DESKTOP_LAUNCH,
};

afterEach(async () => {
  if (savedEnv.defaultProjectsDir === undefined) delete process.env.KANVIS_DEFAULT_PROJECTS_DIR;
  else process.env.KANVIS_DEFAULT_PROJECTS_DIR = savedEnv.defaultProjectsDir;
  if (savedEnv.desktopStoreFile === undefined) delete process.env.KANVIS_DESKTOP_STORE_FILE;
  else process.env.KANVIS_DESKTOP_STORE_FILE = savedEnv.desktopStoreFile;
  if (savedEnv.skipLaunch === undefined) delete process.env.KANVIS_SKIP_DESKTOP_LAUNCH;
  else process.env.KANVIS_SKIP_DESKTOP_LAUNCH = savedEnv.skipLaunch;
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

describe("External Agent Stdio MCP end-to-end editable draft workflow", () => {
  it("creates a blank editable draft in defaultProjectsDir, ingests assets, builds multi-track layers & SRT captions, registers in desktop recents, and passes strict 4-layer Harness", async () => {
    const sandbox = await mkdtemp(path.join(tmpdir(), "kanvis-mcp-draft-e2e-"));
    dirs.push(sandbox);
    const draftBoxDir = path.join(sandbox, "Kanvis剪辑工程");
    const desktopStoreFile = path.join(sandbox, "kanvis-desktop.json");
    process.env.KANVIS_DEFAULT_PROJECTS_DIR = draftBoxDir;
    process.env.KANVIS_DESKTOP_STORE_FILE = desktopStoreFile;
    process.env.KANVIS_SKIP_DESKTOP_LAUNCH = "1";

    const server = createVisualHyperMcpServer();
    const client = new Client({ name: "external-agent-e2e", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      // 1. Inspect capabilities without projectDir to discover defaultProjectsDir
      const capsRes = await client.callTool({ name: "kanvis_get_capabilities", arguments: {} });
      const caps = capsRes.structuredContent as Record<string, unknown>;
      expect(caps.defaultProjectsDir).toBe(path.resolve(draftBoxDir));
      expect((caps.remotionCli as { bundled: boolean }).bundled).toBe(false);

      // 2. Create blank editable draft with projectDir omitted -> auto-places in defaultProjectsDir & registers recents
      const createRes = await client.callTool({
        name: "create_visualhyper_project",
        arguments: {
          title: "AI测试可编辑口播草稿",
          aspect: "9:16",
          fps: 30,
          durationSec: 10,
          blank: true,
          openWorkbench: false,
        },
      });
      const created = createRes.structuredContent as {
        projectDir: string;
        editRevision: number;
        registeredInRecents: boolean;
        project: { captions: unknown[]; scenes: unknown[]; settings: { width: number; height: number } };
        artifact: { canvas: { width: number; height: number; durationFrames: number }; editableLayers: unknown[] };
      };
      expect(created.projectDir.startsWith(path.resolve(draftBoxDir))).toBe(true);
      expect(created.registeredInRecents).toBe(true);
      expect(created.editRevision).toBe(1);
      expect(created.project.captions).toHaveLength(0);
      expect(created.project.scenes).toHaveLength(0);
      expect(created.artifact.canvas).toMatchObject({ width: 1080, height: 1920, durationFrames: 300 });

      const desktopStore = JSON.parse(await readFile(desktopStoreFile, "utf8")) as { recentProjects?: string[] };
      expect(desktopStore.recentProjects?.[0]).toBe(created.projectDir);

      // 3. Ingest local host A-roll video and 3:4 cover by path (no Base64)
      const mediaDir = await mkdtemp(path.join(tmpdir(), "kanvis-mcp-media-"));
      dirs.push(mediaDir);
      const videoFile = path.join(mediaDir, "host_aroll.mp4");
      const coverFile = path.join(mediaDir, "cover_3x4.png");
      await writeFile(videoFile, Buffer.from("dummy-video-bytes"));
      await writeFile(coverFile, Buffer.from("dummy-cover-bytes"));

      const ingVid = await client.callTool({
        name: "kanvis_ingest_asset",
        arguments: { projectDir: created.projectDir, sourcePath: videoFile, role: "host_aroll" },
      });
      const vidAssetId = ((ingVid.structuredContent as { asset: { id: string } }).asset).id;
      await client.callTool({
        name: "kanvis_ingest_asset",
        arguments: { projectDir: created.projectDir, sourcePath: coverFile, role: "cover_3x4" },
      });

      // 4. Batch add editable tracks: host A-roll + 2 InkPress parametric motion cards (exceeding 300f to verify autoExtendCanvas)
      const layersPayload = [
        {
          id: "layer-host-main",
          name: "主口播画面",
          kind: "video",
          assetId: vidAssetId,
          startFrame: 0,
          durationFrames: 360,
          x: 0,
          y: 0,
          width: 1080,
          height: 1920,
          rotation: 0,
          opacity: 1,
          visible: true,
          locked: false,
        },
        {
          id: "layer-ink-title",
          name: "开场暖纸标题卡",
          kind: "motion-component",
          componentId: "InkPressTitle",
          text: "3 分钟看懂多轨可编辑剪辑",
          motionProps: { kicker: "EP 01", title: "3 分钟看懂多轨可编辑剪辑", subtitle: "每一层都能随时改字和调时间线", accentColor: "#c2410c" },
          startFrame: 0,
          durationFrames: 120,
          x: 90,
          y: 220,
          width: 900,
          height: 360,
          rotation: 0,
          opacity: 1,
          visible: true,
          locked: false,
        },
        {
          id: "layer-ink-num",
          name: "核心数据卡",
          kind: "motion-component",
          componentId: "InkPressBigNumber",
          text: "10X 提效",
          motionProps: { title: "剪辑提效倍数", value: "10", unit: "X", subtitle: "字幕、动效、人像全分轨", accentColor: "#c2410c" },
          startFrame: 150,
          durationFrames: 150,
          x: 90,
          y: 280,
          width: 900,
          height: 360,
          rotation: 0,
          opacity: 1,
          visible: true,
          locked: false,
        },
      ];

      // 4a. Dry-run first (must not persist or increment editRevision)
      const dryBatch = await client.callTool({
        name: "kanvis_batch_add_layers",
        arguments: {
          projectDir: created.projectDir,
          baseRevision: 1,
          dryRun: true,
          layers: layersPayload,
        },
      });
      expect((dryBatch.structuredContent as { dryRun: boolean; currentEditRevision: number }).dryRun).toBe(true);
      expect((dryBatch.structuredContent as { currentEditRevision: number }).currentEditRevision).toBe(1);

      // 4b. Persist batch layers
      const realBatch = await client.callTool({
        name: "kanvis_batch_add_layers",
        arguments: {
          projectDir: created.projectDir,
          baseRevision: 1,
          layers: layersPayload,
        },
      });
      const batchResult = realBatch.structuredContent as { projectedEditRevision: number; addedLayerIds: string[] };
      expect(batchResult.addedLayerIds).toEqual(["layer-host-main", "layer-ink-title", "layer-ink-num"]);
      expect(batchResult.projectedEditRevision).toBeGreaterThan(1);

      // 5. Batch set SRT captions (syncs project.captions + safe-area editable caption layers)
      const srtText = [
        "1",
        "00:00:00,000 --> 00:00:03,000",
        "大家好，今天演示外部 Agent 自动生成可编辑草稿。",
        "",
        "2",
        "00:00:03,100 --> 00:00:06,500",
        "人像底片、动效卡片和字幕全部分轨独立可改。",
        "",
        "3",
        "00:00:06,600 --> 00:00:10,000",
        "打开工作台即可双击改字或拖动时间轴。",
      ].join("\n");

      const capRes = await client.callTool({
        name: "kanvis_set_captions",
        arguments: {
          projectDir: created.projectDir,
          srt: srtText,
          replace: true,
        },
      });
      const capOut = capRes.structuredContent as { captionCount: number; editRevision: number };
      expect(capOut.captionCount).toBe(3);

      // 6. Batch edit a motion card's props and timing atomically
      const editRes = await client.callTool({
        name: "kanvis_batch_edit_layers",
        arguments: {
          projectDir: created.projectDir,
          baseRevision: capOut.editRevision,
          label: "微调开场标题文案与时长",
          operations: [
            {
              type: "update_layer",
              layerId: "layer-ink-title",
              patch: {
                durationFrames: 135,
                motionProps: { kicker: "EP 01", title: "全自动多轨可编辑草稿", subtitle: "随时双击改字", accentColor: "#c2410c" },
              },
            },
          ],
        },
      });
      expect(editRes.isError).toBeUndefined();

      // 7. Verify persisted project & artifact pass strict 4-layer Editability Harness with 100% editability
      const store = await ProjectStore.open(created.projectDir);
      const artifactStore = new ArtifactStore(created.projectDir);
      const finalProject = await store.load();
      const finalArtifact = await artifactStore.load();
      expect(finalArtifact).not.toBeNull();
      expect(finalArtifact!.artifact.canvas?.durationFrames).toBeGreaterThanOrEqual(360);
      expect(finalProject.captions).toHaveLength(3);

      const strictReport = evaluateEditability(finalProject, finalArtifact!.artifact, { mode: "strict" });
      expect(strictReport.passed).toBe(true);
      expect(strictReport.issues).toHaveLength(0);
      expect(strictReport.metrics.captionEditableRatio).toBe(1);
      expect(strictReport.metrics.motionParamEditableRatio).toBe(1);
      expect(strictReport.metrics.bakedLayerRatio).toBe(0);
    } finally {
      await client.close();
      await server.close();
    }
  });
});
