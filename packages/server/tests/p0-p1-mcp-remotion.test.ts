// Kanvis Video Copyright (c) 2026 Kanvis Chen MIT License - https://opensource.org/licenses/MIT
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { ArtifactStore } from "../src/artifact-store.js";
import { EXTERNAL_MCP_PATH, handleExternalMcpRequest } from "../src/external-mcp.js";
import { ProjectStore } from "../src/project-store.js";
import {
  computeRemotionPropsHash,
  importRemotionCompositionToProject,
  renderRemotionPreview,
  resolveLocalRemotionBin,
} from "../src/remotion-renderer.js";
import type { PreviewManager } from "../src/preview-manager.js";
import type { RenderJobManager } from "../src/render-job-manager.js";

const dirs: string[] = [];
const prevToken = process.env.KANVIS_MCP_TOKEN;
const prevBin = process.env.KANVIS_REMOTION_BIN;

afterEach(async () => {
  if (prevToken === undefined) delete process.env.KANVIS_MCP_TOKEN;
  else process.env.KANVIS_MCP_TOKEN = prevToken;
  if (prevBin === undefined) delete process.env.KANVIS_REMOTION_BIN;
  else process.env.KANVIS_REMOTION_BIN = prevBin;
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

async function setupProjectWithArtifact() {
  const projectDir = await mkdtemp(path.join(tmpdir(), "kanvis-p0p1-proj-"));
  dirs.push(projectDir);
  const store = await ProjectStore.open(projectDir);
  await store.create({ title: "P0P1 测试工程" });
  const artifacts = new ArtifactStore(store.projectDir);
  await artifacts.write({
    schemaVersion: "1",
    artifactId: "art-p0p1",
    workflowId: "kanvis-desktop-studio",
    mode: "avatar",
    engine: "hyperframes",
    projectDir: ".",
    compositionId: "main",
    sourceRevision: 1,
    editRevision: 1,
    status: "preview-ready",
    capabilities: { preview: true, render: true, editableParameters: [] },
    canvas: { width: 1080, height: 1920, fps: 30, durationFrames: 300 },
    editableLayers: [],
    outputs: [],
    history: [],
    redoStack: [],
    updatedAt: new Date().toISOString(),
  });
  return { projectDir: store.projectDir, store, artifacts };
}

async function setupRemotionSource() {
  const srcDir = await mkdtemp(path.join(tmpdir(), "kanvis-p0p1-rem-"));
  dirs.push(srcDir);
  await mkdir(path.join(srcDir, "src"), { recursive: true });
  await writeFile(path.join(srcDir, "package.json"), JSON.stringify({ dependencies: { remotion: "4.0.540" } }));
  await writeFile(path.join(srcDir, "src", "index.ts"), 'import { registerRoot } from "remotion"; registerRoot(() => null);');
  await writeFile(
    path.join(srcDir, "src", "Root.tsx"),
    '<Composition id="DemoCard" component={DemoCard} durationInFrames={90} fps={30} width={1080} height={600} defaultProps={{ title: "初始标题" }} />',
  );
  return srcDir;
}

describe("BYO Remotion propsHash, cache, CLI guard & concurrency", () => {
  it("computes stable _propsHash ignoring _ keys and object key ordering", () => {
    const h1 = computeRemotionPropsHash({
      sourceHash: "abc123",
      componentId: "Demo",
      compositionId: "Demo",
      width: 1080,
      height: 600,
      durationFrames: 90,
      transparent: true,
      props: { a: 1, b: { y: 2, x: 3 }, _dirty: true, _renderedAssetId: "old" },
    });
    const h2 = computeRemotionPropsHash({
      sourceHash: "abc123",
      componentId: "Demo",
      compositionId: "Demo",
      width: 1080,
      height: 600,
      durationFrames: 90,
      transparent: true,
      props: { b: { x: 3, y: 2 }, a: 1, _dirty: false, _renderedAssetId: "new" },
    });
    expect(h1).toBe(h2);
    expect(h1).toHaveLength(16);
  });

  it("refuses npx --yes fallback and throws REMOTION_CLI_NOT_FOUND when local CLI is absent", async () => {
    delete process.env.KANVIS_REMOTION_BIN;
    const srcDir = await setupRemotionSource();
    expect(() => resolveLocalRemotionBin(srcDir)).toThrowError(/未检测到本机 Remotion CLI/);
  });

  it("caches rendered outputs and rejects concurrent renders on the same layerId with 409", async () => {
    const { projectDir, store, artifacts } = await setupProjectWithArtifact();
    const srcDir = await setupRemotionSource();
    const imported = await importRemotionCompositionToProject({
      projectDir,
      artifactStore: artifacts,
      sourceDir: srcDir,
      compositionId: "DemoCard",
      transparent: true,
    });

    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });

    const slowRunner = async (_cmd: string, args: string[]) => {
      calls += 1;
      const outFile = args[3]!;
      await gate;
      await writeFile(outFile, Buffer.alloc(128, 1));
      return { exitCode: 0, stdout: "ok", stderr: "" };
    };

    const firstPromise = renderRemotionPreview({
      projectDir,
      projectStore: store,
      artifactStore: artifacts,
      layerId: imported.layerId,
      mode: "video",
      transparent: true,
      confirmedExecute: true,
      cliRunner: slowRunner,
    });

    await new Promise((r) => setTimeout(r, 20));

    await expect(
      renderRemotionPreview({
        projectDir,
        projectStore: store,
        artifactStore: artifacts,
        layerId: imported.layerId,
        mode: "video",
        transparent: true,
        confirmedExecute: true,
        cliRunner: slowRunner,
      }),
    ).rejects.toMatchObject({ code: "RENDER_IN_PROGRESS", statusCode: 409 });

    release();
    const first = await firstPromise;
    expect(first.cached).toBe(false);
    expect(calls).toBe(1);

    const second = await renderRemotionPreview({
      projectDir,
      projectStore: store,
      artifactStore: artifacts,
      layerId: imported.layerId,
      mode: "video",
      transparent: true,
      confirmedExecute: true,
      cliRunner: slowRunner,
    });
    expect(second.cached).toBe(true);
    expect(second.assetId).toBe(first.assetId);
    expect(calls).toBe(1);

    const afterUpdate = await artifacts.updateLayer({
      baseRevision: second.artifact!.artifact.editRevision,
      layerId: imported.layerId,
      patch: { motionProps: { ...second.artifact!.artifact.editableLayers[0]!.motionProps, title: "改字后" } },
    });
    expect((afterUpdate.artifact.editableLayers[0]!.motionProps as Record<string, unknown>)._dirty).toBe(true);

    // Regression: synchronizeGeneratedOverlay must never leak _sourceDir into index.html or draw fake SVG for remotion-tsx
    await artifacts.synchronizeGeneratedOverlay(await store.load());
    const { readFile } = await import("node:fs/promises");
    const overlayHtml = await readFile(path.join(projectDir, "index.html"), "utf8");
    expect(overlayHtml).not.toContain("_sourceDir");
    expect(overlayHtml).not.toContain(srcDir);
    expect(overlayHtml).not.toContain(`data-component-id="DemoCard"`);
  });

  it("injects NODE_PATH pointing to sourceDir/node_modules when invoking Remotion CLI", async () => {
    const { projectDir, store, artifacts } = await setupProjectWithArtifact();
    const srcDir = await setupRemotionSource();
    await mkdir(path.join(srcDir, "node_modules"), { recursive: true });
    const imported = await importRemotionCompositionToProject({
      projectDir,
      artifactStore: artifacts,
      sourceDir: srcDir,
      compositionId: "DemoCard",
      transparent: false,
    });

    let capturedNodePath = "";
    const envRunner = async (_cmd: string, args: string[], opts: { cwd: string; env?: NodeJS.ProcessEnv | undefined }) => {
      capturedNodePath = String(opts.env?.NODE_PATH ?? "");
      const outFile = args[3]!;
      await writeFile(outFile, Buffer.alloc(64, 2));
      return { exitCode: 0, stdout: "ok", stderr: "" };
    };

    const res = await renderRemotionPreview({
      projectDir,
      projectStore: store,
      artifactStore: artifacts,
      layerId: imported.layerId,
      mode: "still",
      frame: 5,
      confirmedExecute: true,
      cliRunner: envRunner,
    });
    expect(res.mode).toBe("still");
    expect(capturedNodePath).toContain("node_modules");
  });
});

describe("external MCP P1 tools and dryRun", () => {
  it("supports capabilities, motion catalog, assets, ingest dedup, stage publish bundle, and dryRun", async () => {
    process.env.KANVIS_MCP_TOKEN = "test-mcp-token-xyz";
    const { projectDir, store, artifacts } = await setupProjectWithArtifact();
    const loopbackHost = "127.0.0.1";
    let boundUrl = "";

    const server = http.createServer((req, res) => {
      void handleExternalMcpRequest(req, res, {
        projectStore: store,
        artifactStore: artifacts,
        previewManager: { current: () => null, start: async () => { throw new Error("unused"); }, stop: async () => undefined } as unknown as PreviewManager,
        renderJobManager: { start: async () => { throw new Error("unused"); } } as unknown as RenderJobManager,
        panelUrl: boundUrl,
      });
    });

    await new Promise<void>((resolve) => server.listen(0, loopbackHost, resolve));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    boundUrl = `http://${loopbackHost}:${port}/`;

    const callTool = async (name: string, args: Record<string, unknown> = {}) => {
      const resp = await fetch(`${boundUrl.slice(0, -1)}${EXTERNAL_MCP_PATH}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer test-mcp-token-xyz",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      });
      return resp.json() as Promise<{ result: { isError?: boolean; structuredContent: Record<string, unknown>; content: Array<{ text: string }> } }>;
    };

    try {
      const caps = await callTool("kanvis_get_capabilities");
      expect(caps.result.isError).toBeUndefined();
      expect(caps.result.structuredContent).toMatchObject({
        appVersion: "1.0.14",
        remotionCli: { bundled: false },
      });

      const catalog = await callTool("kanvis_list_motion_catalog");
      expect((catalog.result.structuredContent.builtIn as Array<{ id: string }>).some((c) => c.id === "InkPressTitle")).toBe(true);

      // Verify dryRun on kanvis_apply_operations does not persist or bump project revision
      const projBeforeDry = await store.load();
      const dryOp = await callTool("kanvis_apply_operations", {
        baseRevision: projBeforeDry.revision,
        dryRun: true,
        operations: [
          { type: "caption.delete", captionId: "caption-01" },
          { type: "caption.delete", captionId: "caption-02" },
          { type: "caption.delete", captionId: "caption-03" },
        ],
      });
      expect(dryOp.result.structuredContent.dryRun).toBe(true);
      expect(dryOp.result.structuredContent.currentRevision).toBe(projBeforeDry.revision);
      expect((await store.load()).revision).toBe(projBeforeDry.revision);

      // Remove factory placeholder captions so the project has zero captions before flat-deliverable dryRun
      await store.apply({
        baseRevision: projBeforeDry.revision,
        operations: [
          { type: "caption.delete", captionId: "caption-01" },
          { type: "caption.delete", captionId: "caption-02" },
          { type: "caption.delete", captionId: "caption-03" },
        ],
      });

      // Test dryRun on kanvis_add_layer before assets exist (so ArtifactStore does not synthesize extra layers)
      const dry = await callTool("kanvis_add_layer", {
        baseRevision: 1,
        dryRun: true,
        layer: {
          id: "dry-flat",
          kind: "video",
          startFrame: 0,
          durationFrames: 300,
          x: 0,
          y: 0,
          width: 1080,
          height: 1920,
          rotation: 0,
          opacity: 1,
          visible: true,
          locked: false,
        },
      });
      expect(dry.result.structuredContent.dryRun).toBe(true);
      expect(dry.result.structuredContent.currentEditRevision).toBe(1);
      expect((dry.result.structuredContent.editabilityReport as { issues: Array<{ code: string }> }).issues.some((i) => i.code === "HARNESS_FLAT_DELIVERABLE")).toBe(true);
      expect((await artifacts.load())?.artifact.editRevision).toBe(1);

      const extDir = await mkdtemp(path.join(tmpdir(), "kanvis-ext-media-"));
      dirs.push(extDir);
      const fakeVideo = path.join(extDir, "demo.mp4");
      const fakeCover = path.join(extDir, "cover34.png");
      await writeFile(fakeVideo, Buffer.from("fake-mp4-bytes"));
      await writeFile(fakeCover, Buffer.from("fake-png-bytes"));

      const ing1 = await callTool("kanvis_ingest_asset", { sourcePath: fakeVideo, role: "deliverable_video_9x16" });
      expect(ing1.result.structuredContent.deduplicated).toBe(false);
      const ing2 = await callTool("kanvis_ingest_asset", { sourcePath: fakeVideo, role: "deliverable_video_9x16" });
      expect(ing2.result.structuredContent.deduplicated).toBe(true);
      const cov = await callTool("kanvis_ingest_asset", { sourcePath: fakeCover, role: "cover_3x4" });
      const coverId = (cov.result.structuredContent.asset as { id: string }).id;

      const listAssets = await callTool("kanvis_list_assets");
      expect((listAssets.result.structuredContent.assets as unknown[]).length).toBe(2);

      const staged = await callTool("kanvis_stage_publish_bundle", {
        videoPath: fakeVideo,
        cover3x4AssetId: coverId,
        platforms: ["xiaohongshu", "douyin"],
        title: "测试发布标题",
        tags: ["AI剪辑", "效率"],
      });
      expect(staged.result.isError).toBeUndefined();
      expect(staged.result.structuredContent.bundle).toMatchObject({
        title: "测试发布标题",
        tags: "AI剪辑 效率",
        platforms: ["xiaohongshu", "douyin"],
      });
      expect(projectDir).toBeTruthy();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
