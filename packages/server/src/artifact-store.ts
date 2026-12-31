// Kanvis Video Copyright (c) 2026 Kanvis Chen MIT License - https://opensource.org/licenses/MIT
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

import {
  addArtifactLayer,
  applyArtifactBatch,
  applyArtifactRangeCuts,
  deleteArtifactLayer,
  DomainError,
  evaluateEditability,
  redoArtifactEdit,
  renderMotionComponentSvg,
  motionSvgRuntimeSource,
  RevisionConflictError,
  splitArtifactLayer,
  undoArtifactEdit,
  updateArtifactLayer,
  updateArtifactParameter,
  visualArtifactSchema,
  visualHyperProjectSchema,
  type ArtifactBatchOperation,
  type CutRange,
  type EditabilityMode,
  type EditabilityReport,
  type EditableLayer,
  type EditableLayerPatch,
  type EditableParameterValue,
  type VisualArtifact,
  type VisualHyperProject,
} from "@visualhyper/core";
import { patchHyperFramesCardTimingHtml, writeLayoutOverrides } from "@visualhyper/hyperframes-adapter";

import { assertPathInside } from "./paths.js";
import { stripInternalMotionProps, syncArtifactRemotionDirtyState } from "./remotion-renderer.js";

const MAX_ARTIFACT_BYTES = 1024 * 1024;
export const DEFAULT_ARTIFACT_FILE = "visualhyper.artifact.json";

const EFFECT_KINDS = new Set<EditableLayer["kind"]>(["motion-graphic", "motion-component", "shape", "text", "caption"]);
const MEDIA_KINDS = new Set<EditableLayer["kind"]>(["video", "audio", "image"]);
const BASE_EDITABLE_PROPS: EditableLayer["allowedEdits"] = ["startFrame", "durationFrames", "x", "y", "width", "height", "rotation", "opacity", "visible", "locked", "borderRadius", "textStyle", "motionProps"];
const TIMING_EDITABLE_PROPS: EditableLayer["allowedEdits"] = ["startFrame", "durationFrames", "visible", "locked"];
const AUDIO_MEDIA_PROPS: EditableLayer["allowedEdits"] = ["startFrame", "durationFrames", "visible", "locked", "volume", "fadeInMs", "fadeOutMs"];
const VISUAL_MEDIA_PROPS: EditableLayer["allowedEdits"] = ["startFrame", "durationFrames", "x", "y", "width", "height", "rotation", "opacity", "visible", "locked", "borderRadius", "objectFit", "volume", "fadeInMs", "fadeOutMs"];
const TEXT_EDITABLE_PROPS: EditableLayer["allowedEdits"] = ["text", "textStyle"];
const GENERATED_OVERLAY_START = "<!-- KANVIS_GENERATED_OVERLAY_START -->";
const GENERATED_OVERLAY_END = "<!-- KANVIS_GENERATED_OVERLAY_END -->";

function escapeHtml(value: unknown): string {
  return String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/**
 * 从 project 数据生成时间线图层（fallback），确保每次打开都有时间线。
 * - scenes → motion-graphic 图层
 * - assets (video/audio) → video/audio 图层
 */
function synthesizeLayersFromProject(artifact: VisualArtifact, project: VisualHyperProject): VisualArtifact {
  if (artifact.editableLayers.length > 0) return artifact;
  const fps = artifact.canvas?.fps ?? project.settings.fps ?? 30;
  const width = artifact.canvas?.width ?? project.settings.width ?? 1920;
  const height = artifact.canvas?.height ?? project.settings.height ?? 1080;
  const skipPlaceholderScenes = artifact.workflowId === "kanvis-desktop-studio" || project.source?.kind === "placeholder";
  const sceneTotalFrames = skipPlaceholderScenes
    ? 0
    : project.scenes.reduce((total, scene) => total + (scene.durationMs ? Math.round(scene.durationMs * fps / 1000) : 0), 0);
  const mediaMaxFrames = project.assets
    .filter((asset) => asset.kind === "video" || asset.kind === "audio")
    .reduce((max, asset) => {
      if (!asset.durationMs) return max;
      return Math.max(max, Math.round(asset.durationMs * fps / 1000));
    }, 0);
  const settingsFrames = project.settings.durationMs ? Math.round(project.settings.durationMs * fps / 1000) : 0;
  // canvas 总帧数：取真实场景总和 / 媒体最大 / 设置时长 三者的最大值，避免任意图层超出 canvas
  const totalDurationFrames = Math.max(sceneTotalFrames, mediaMaxFrames, settingsFrames, fps * 5);

  const layers: EditableLayer[] = [];
  // 从非占位 scenes 生成动画卡图层（桌面端空白新建工程跳过默认占位场景）
  if (!skipPlaceholderScenes) {
    for (const scene of project.scenes) {
      const startFrame = layers.length > 0 ? layers[layers.length - 1]!.startFrame + layers[layers.length - 1]!.durationFrames : 0;
      const sceneDurationFrames = scene.durationMs ? Math.round(scene.durationMs * fps / 1000) : Math.round(totalDurationFrames / Math.max(1, project.scenes.length));
      layers.push({
        id: `layer-${scene.id}`,
        name: scene.name ?? scene.id,
        kind: "motion-graphic",
        startFrame,
        durationFrames: sceneDurationFrames,
        x: 60,
        y: 200,
        width: Math.round(width * 0.5),
        height: Math.round(height * 0.35),
        rotation: 0,
        opacity: 1,
        visible: true,
        deleted: false,
        locked: false,
        transitionIn: { type: "fade", durationMs: 400 },
        transitionOut: { type: "fade", durationMs: 400 },
        allowedEdits: [...BASE_EDITABLE_PROPS],
      });
    }
  }
  // 从 assets 生成真实绑定 assetId 的视频 / 图片 / 音频图层（主视频全画幅居中，第二条视频作画中画）
  let videoIndex = 0;
  for (const asset of project.assets) {
    if (asset.kind !== "video" && asset.kind !== "audio" && asset.kind !== "image") continue;
    const assetDurationFrames = asset.durationMs
      ? Math.min(Math.round(asset.durationMs * fps / 1000), totalDurationFrames)
      : asset.kind === "image"
        ? Math.min(fps * 5, totalDurationFrames)
        : totalDurationFrames;
    if (asset.kind === "video") {
      const isPrimary = videoIndex === 0;
      videoIndex += 1;
      layers.push({
        id: `layer-${asset.id}`,
        name: asset.name,
        kind: "video",
        assetId: asset.id,
        startFrame: 0,
        durationFrames: assetDurationFrames,
        x: isPrimary ? 0 : Math.round(width * 0.62),
        y: isPrimary ? 0 : Math.round(height * 0.58),
        width: isPrimary ? width : Math.round(width * 0.34),
        height: isPrimary ? height : Math.round(height * 0.36),
        rotation: 0,
        opacity: 1,
        visible: true,
        deleted: false,
        locked: false,
        ...(isPrimary ? {} : { borderRadius: "16px" }),
        objectFit: isPrimary ? "contain" : "cover",
        motionProps: { trackSlot: isPrimary ? 0 : 1 },
        allowedEdits: [...VISUAL_MEDIA_PROPS],
      });
    } else if (asset.kind === "image") {
      layers.push({
        id: `layer-${asset.id}`,
        name: asset.name,
        kind: "image",
        assetId: asset.id,
        startFrame: 0,
        durationFrames: assetDurationFrames,
        x: Math.round(width * 0.15),
        y: Math.round(height * 0.15),
        width: Math.round(width * 0.7),
        height: Math.round(height * 0.7),
        rotation: 0,
        opacity: 1,
        visible: true,
        deleted: false,
        locked: false,
        objectFit: "contain",
        motionProps: { trackSlot: 1 },
        allowedEdits: [...VISUAL_MEDIA_PROPS],
      });
    } else {
      layers.push({
        id: `layer-${asset.id}`,
        name: asset.name,
        kind: "audio",
        assetId: asset.id,
        startFrame: 0,
        durationFrames: assetDurationFrames,
        x: 0,
        y: Math.max(0, height - 80),
        width,
        height: 80,
        rotation: 0,
        opacity: 1,
        visible: true,
        deleted: false,
        locked: false,
        allowedEdits: [...AUDIO_MEDIA_PROPS],
      });
    }
  }

  return {
    ...artifact,
    canvas: {
      width,
      height,
      fps,
      durationFrames: Math.max(artifact.canvas?.durationFrames ?? 0, totalDurationFrames),
    },
    editableLayers: layers,
  };
}

function ensureLayerEditability(artifact: VisualArtifact): VisualArtifact {
  let changed = false;
  const layers = artifact.editableLayers.map((layer) => {
    if (layer.locked || (!EFFECT_KINDS.has(layer.kind) && !MEDIA_KINDS.has(layer.kind))) return layer;
    const expectedBase = EFFECT_KINDS.has(layer.kind)
      ? BASE_EDITABLE_PROPS
      : (layer.kind === "video" || layer.kind === "image")
        ? VISUAL_MEDIA_PROPS
        : layer.kind === "audio"
          ? AUDIO_MEDIA_PROPS
          : TIMING_EDITABLE_PROPS;
    const missingBase = expectedBase.filter((prop) => !layer.allowedEdits.includes(prop));
    const ownsText = layer.kind === "text" || layer.kind === "motion-component" || (layer.kind === "caption" && typeof layer.text === "string");
    const needsText = ownsText && !layer.allowedEdits.includes("text");
    const removesSyntheticText = !ownsText && layer.allowedEdits.includes("text");
    if (!missingBase.length && !needsText && !removesSyntheticText) return layer;
    changed = true;
    const nextAllowed = [...new Set([
      ...layer.allowedEdits.filter((property) => property !== "text" || ownsText),
      ...missingBase,
      ...(needsText ? TEXT_EDITABLE_PROPS : []),
    ])] as EditableLayer["allowedEdits"];
    return { ...layer, allowedEdits: nextAllowed };
  });
  if (!changed) return artifact;
  return { ...artifact, editableLayers: layers };
}

export type ResolvedArtifact = {
  artifact: VisualArtifact;
  artifactFile: string;
  engineProjectDir: string;
  outputs: Array<VisualArtifact["outputs"][number] & { absolutePath: string }>;
  /**
   * Set to true when the engine HTML (public/index.html) has been patched
   * because layer timing changed. Front-end should reload preview iframe.
   */
  engineHtmlPatched?: boolean;
  editabilityReport?: EditabilityReport;
};

export class ArtifactStore {
  readonly projectDir: string;
  private writeQueue: Promise<unknown> = Promise.resolve();

  constructor(projectDir: string) {
    this.projectDir = path.resolve(projectDir);
  }

  async load(fileName = DEFAULT_ARTIFACT_FILE): Promise<ResolvedArtifact | null> {
    if (fileName.includes("/") || fileName.includes("\\") || fileName === "." || fileName === "..") {
      throw new Error("Artifact file must be a file name inside the project root.");
    }
    const artifactFile = assertPathInside(this.projectDir, path.join(this.projectDir, fileName));
    const info = await stat(artifactFile).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!info) return null;
    if (!info.isFile()) throw new Error(`Artifact path is not a file: ${artifactFile}`);
    if (info.size > MAX_ARTIFACT_BYTES) throw new Error(`Artifact exceeds ${MAX_ARTIFACT_BYTES} bytes.`);

    let raw = visualArtifactSchema.parse(JSON.parse(await readFile(artifactFile, "utf8")));

    // 如果 editableLayers 为空，仅当项目本身包含真实内容时才尝试从 project.json 生成时间线图层；
    // 桌面端新建空白工程（workflowId === "kanvis-desktop-studio" 且尚无真实素材）必须保持 editableLayers: []，
    // 确保前端空画布引导页（sc-empty-canvas）正常展示。
    if (raw.editableLayers.length === 0) {
      try {
        const projectFile = path.join(this.projectDir, "visualhyper.project.json");
        const projectRaw = JSON.parse(await readFile(projectFile, "utf8"));
        const project = visualHyperProjectSchema.parse(projectRaw);
        const isBlankDesktopProject = raw.workflowId === "kanvis-desktop-studio" && project.assets.length === 0;
        const hasRealProjectContent = !isBlankDesktopProject && (
          project.assets.length > 0
          || project.captions.length > 0
          || project.scenes.length > 1
          || project.scenes.some((scene) => scene.elements.length > 0)
        );
        if (hasRealProjectContent) {
          raw = synthesizeLayersFromProject(raw, project);
        }
      } catch {
        // project.json 不存在或解析失败，保持原样
      }
    }

    const artifact = ensureLayerEditability(raw);
    const engineProjectDir = assertPathInside(
      this.projectDir,
      path.isAbsolute(artifact.projectDir) ? artifact.projectDir : path.join(this.projectDir, artifact.projectDir),
    );
    const outputs = artifact.outputs.map((output) => ({
      ...output,
      absolutePath: assertPathInside(
        this.projectDir,
        path.isAbsolute(output.relativePath)
          ? output.relativePath
          : path.join(engineProjectDir, output.relativePath),
      ),
    }));
    return { artifact, artifactFile, engineProjectDir, outputs };
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const current = this.writeQueue.catch(() => undefined).then(operation);
    this.writeQueue = current;
    return current;
  }

  private async writeNow(artifactInput: VisualArtifact, fileName = DEFAULT_ARTIFACT_FILE): Promise<ResolvedArtifact> {
    const artifact = visualArtifactSchema.parse(artifactInput);
    if (fileName.includes("/") || fileName.includes("\\") || fileName === "." || fileName === "..") {
      throw new Error("Artifact file must be a file name inside the project root.");
    }
    const artifactFile = assertPathInside(this.projectDir, path.join(this.projectDir, fileName));
    await mkdir(path.dirname(artifactFile), { recursive: true });
    const temporary = `${artifactFile}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(temporary, `${JSON.stringify(artifact, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
    try {
      await rename(temporary, artifactFile);
    } catch (error) {
      await unlink(temporary).catch(() => undefined);
      throw error;
    }
    const loaded = await this.load(fileName);
    if (!loaded) throw new Error("Artifact disappeared after write.");
    return loaded;
  }

  async write(artifactInput: VisualArtifact, fileName = DEFAULT_ARTIFACT_FILE): Promise<ResolvedArtifact> {
    return this.enqueue(() => this.writeNow(artifactInput, fileName));
  }

  async update(update: (artifact: VisualArtifact) => VisualArtifact, fileName = DEFAULT_ARTIFACT_FILE): Promise<ResolvedArtifact> {
    return this.enqueue(async () => {
      const current = await this.load(fileName);
      if (!current) throw new Error("No Kanvis artifact is available to update.");
      return this.writeNow(update(current.artifact), fileName);
    });
  }

  async markRenderDirty(): Promise<ResolvedArtifact | null> {
    return this.enqueue(async () => {
      const current = await this.load();
      if (!current) return null;
      if (current.artifact.status !== "rendered" && current.artifact.status !== "failed") return current;
      return this.writeNow({
        ...current.artifact,
        status: "preview-ready",
        error: undefined,
        updatedAt: new Date().toISOString(),
      });
    });
  }

  async setQualityIssueIgnored(input: { baseRevision: number; issueKey: string; ignored: boolean }): Promise<ResolvedArtifact> {
    return this.enqueue(async () => {
      const current = await this.load();
      if (!current) throw new Error("No Kanvis artifact is available to update.");
      if (input.baseRevision !== current.artifact.editRevision) {
        throw new RevisionConflictError(input.baseRevision, current.artifact.editRevision);
      }
      const keys = new Set(current.artifact.ignoredQualityIssues ?? []);
      if (input.ignored) keys.add(input.issueKey);
      else keys.delete(input.issueKey);
      return this.writeNow({
        ...current.artifact,
        ignoredQualityIssues: [...keys],
        editRevision: current.artifact.editRevision + 1,
        updatedAt: new Date().toISOString(),
      });
    });
  }

  async registerMotionPackageVersion(input: { baseRevision: number; name: string; payload: string }): Promise<{ resolved: ResolvedArtifact; versionId: string }> {
    return this.enqueue(async () => {
      const current = await this.load();
      if (!current) throw new Error("No Kanvis artifact is available to update.");
      if (input.baseRevision !== current.artifact.editRevision) throw new RevisionConflictError(input.baseRevision, current.artifact.editRevision);
      const sourceHash = createHash("sha256").update(input.payload).digest("hex").slice(0, 16);
      const existing = (current.artifact.motionPackageVersions ?? []).find((item) => item.sourceHash === sourceHash);
      if (existing) return { resolved: current, versionId: existing.id };
      const versionId = `motion-package-${randomUUID()}`;
      const versions = [...(current.artifact.motionPackageVersions ?? []), { id: versionId, name: input.name, sourceHash, importedAt: new Date().toISOString(), payload: input.payload }].slice(-50);
      const resolved = await this.writeNow({ ...current.artifact, motionPackageVersions: versions, editRevision: current.artifact.editRevision + 1, updatedAt: new Date().toISOString() });
      return { resolved, versionId };
    });
  }

  async updateParameter(input: { baseRevision: number; parameterId: string; value: EditableParameterValue }): Promise<ResolvedArtifact> {
    return this.update((artifact) => updateArtifactParameter({ artifact, ...input }));
  }

  private async writeLayerOverrides(current: ResolvedArtifact, next: VisualArtifact): Promise<void> {
    let writeback = (current.artifact as VisualArtifact & { layoutWriteback?: { relativePath: string } }).layoutWriteback;
    if (!writeback) {
      const declarationFile = assertPathInside(this.projectDir, path.join(this.projectDir, ".visualhyper", "layout-writeback.json"));
      const info = await stat(declarationFile).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      if (info) {
        const declaration = JSON.parse(await readFile(declarationFile, "utf8")) as { artifactId?: unknown; relativePath?: unknown };
        if (declaration.artifactId === current.artifact.artifactId && typeof declaration.relativePath === "string") {
          writeback = { relativePath: declaration.relativePath };
        }
      }
    }
    await writeLayoutOverrides({
      projectDir: current.engineProjectDir,
      target: writeback?.relativePath ?? ".visualhyper/layout-overrides.json",
      editRevision: next.editRevision,
      layers: next.editableLayers,
    });
  }

  /**
   * Patch public/index.html data-start / data-duration on card-host elements
   * so GSAP timeline is rebuilt with new timing when iframe reloads.
   * Only patches layers whose startFrame or durationFrames changed.
   */
  private async patchEngineHtmlForLayerTiming(current: ResolvedArtifact, next: VisualArtifact, synchronizeAll = false): Promise<boolean> {
    if (!next.canvas) return false;
    const fps = next.canvas.fps || 30;
    const before = new Map(current.artifact.editableLayers.map((layer) => [layer.id, layer]));
    const changed: EditableLayer[] = [];
    for (const layer of next.editableLayers) {
      const prev = before.get(layer.id);
      if (!prev) continue;
      if (synchronizeAll || prev.startFrame !== layer.startFrame || prev.durationFrames !== layer.durationFrames) {
        if (layer.id.startsWith("layer-card-")) changed.push(layer);
      }
    }
    if (!changed.length) return false;

    const htmlFile = assertPathInside(this.projectDir, path.join(current.engineProjectDir, "index.html"));
    const info = await stat(htmlFile).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!info || !info.isFile()) return false;

    const html = await readFile(htmlFile, "utf8");
    const patched = patchHyperFramesCardTimingHtml({ html, fps, layers: changed });
    if (patched === html) return false;
    const temporary = `${htmlFile}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(temporary, patched, { encoding: "utf8", flag: "wx" });
    try {
      await rename(temporary, htmlFile);
    } catch (error) {
      await unlink(temporary).catch(() => undefined);
      throw error;
    }
    return true;
  }

  async synchronizeEngineHtmlLayerTiming(): Promise<boolean> {
    return this.enqueue(async () => {
      const current = await this.load();
      if (!current) throw new Error("No Kanvis artifact is available to synchronize.");
      return this.patchEngineHtmlForLayerTiming(current, current.artifact, true);
    });
  }

  async synchronizeGeneratedOverlay(project: VisualHyperProject): Promise<boolean> {
    return this.enqueue(async () => {
      const current = await this.load();
      if (!current?.artifact.canvas) return false;
      const htmlFile = assertPathInside(this.projectDir, path.join(current.engineProjectDir, "index.html"));
      const canvas = current.artifact.canvas;
      const info = await stat(htmlFile).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      let source: string;
      if (!info || !info.isFile()) {
        // 空白新建工程自动补齐标准 HyperFrames index.html，避免导出报 missing index.html
        const durSec = Math.max(1, canvas.durationFrames / Math.max(1, canvas.fps)).toFixed(3);
        source = `<!doctype html>\n<html lang="zh-CN">\n<head>\n<meta charset="utf-8" />\n<style>*{box-sizing:border-box;margin:0;padding:0}html,body{width:${canvas.width}px;height:${canvas.height}px;overflow:hidden;background:#090a0d}#stage{position:relative;width:${canvas.width}px;height:${canvas.height}px;overflow:hidden;background:#090a0d;transform-origin:center center}</style>\n</head>\n<body>\n<div id="stage" data-composition-id="${escapeHtml(current.artifact.compositionId || "main")}" data-fps="${canvas.fps}" data-duration="${durSec}"></div>\n</body>\n</html>\n`;
      } else {
        source = await readFile(htmlFile, "utf8");
      }
      const isStageFx = (l: EditableLayer) => l.kind === "motion-graphic" && (
        l.componentId === "kanvis-fx-tilt3d"
        || l.componentId === "kanvis-fx-magnifier"
        || l.componentId === "fx-3d-tilt"
        || l.componentId === "fx-magnifier"
      );
      const stageFxLayers = current.artifact.editableLayers
        .filter((layer) => !layer.deleted && layer.visible && isStageFx(layer))
        .map((layer) => ({
          id: layer.id,
          componentId: layer.componentId,
          startFrame: layer.startFrame,
          durationFrames: layer.durationFrames,
          motionProps: layer.motionProps ?? {},
        }));
      const generatedLayers = current.artifact.editableLayers.filter((layer) => !layer.deleted && layer.visible && !isStageFx(layer) && (layer.kind === "motion-component" || layer.kind === "caption" || Boolean(layer.assetId))).map(layer => layer.kind === "caption" ? {
        ...layer,
        componentId: "CaptionHighlight",
        backgroundOpacity: 0,
        motionProps: {lines: project.captions.map(caption => `${caption.startMs / 1000 - layer.startFrame / canvas.fps}|${caption.endMs / 1000 - layer.startFrame / canvas.fps}|${caption.text}`).join("\n")},
      } : layer);
      const markup = generatedLayers.map((layer, idx) => {
        const asset = layer.assetId ? project.assets.find((item) => item.id === layer.assetId) : undefined;
        const assetPath = asset ? path.relative(current.engineProjectDir, path.join(this.projectDir, asset.relativePath)).split(path.sep).join("/") : "";
        const trackRole = (layer.motionProps as Record<string, unknown> | undefined)?._trackRole;
        const slotNum = Number((layer.motionProps as Record<string, unknown> | undefined)?.trackSlot);
        const isStageMotion = layer.kind === "motion-component" && trackRole === "stage";
        const isCam = trackRole === "cam" || /^layer-cam-/i.test(layer.id);
        const isOverlayPip = /^layer-(overlay|pip)-/i.test(layer.id);
        const computedZ = layer.kind === "caption"
          ? 980
          : isStageMotion
            ? 840 + (idx % 10)
            : layer.kind === "motion-component"
              ? 940 + (idx % 30)
              : isCam
                ? (layer.kind === "image" ? 920 : 900) + (idx % 15)
                : Number.isFinite(slotNum) && slotNum >= 1
                  ? 850 + Math.min(4, Math.floor(slotNum)) * 10 + (idx % 10)
                  : isOverlayPip
                    ? 880 + (idx % 10)
                    : 820 + (idx % 10);
        const attributes = `id="kanvis-generated-${escapeHtml(layer.id)}" data-kanvis-generated-layer="${escapeHtml(layer.id)}" data-start-frame="${layer.startFrame}" data-duration-frames="${layer.durationFrames}"`;
        const radiusCss = layer.borderRadius ? `border-radius:${escapeHtml(String(layer.borderRadius))};` : "";
        const visualStyle = `position:absolute;z-index:${computedZ};left:${layer.x}px;top:${layer.y}px;width:${layer.width}px;height:${layer.height}px;opacity:${layer.opacity};transform:rotate(${layer.rotation}deg);overflow:hidden;${radiusCss}`;
        const base = `${attributes} style="${visualStyle}"`;
        if (asset?.kind === "image") return `<img ${attributes} src="${escapeHtml(assetPath)}" style="${visualStyle}object-fit:${escapeHtml(layer.objectFit ?? "cover")};" />`;
        if (asset?.kind === "video") return `<video ${attributes} class="clip" data-start="${layer.startFrame / canvas.fps}" data-duration="${layer.durationFrames / canvas.fps}" data-media-start="${(layer.mediaStartFrame ?? 0) / canvas.fps}" style="${visualStyle}object-fit:${escapeHtml(layer.objectFit ?? "cover")};object-position:${escapeHtml(layer.objectPosition ?? "center")};" src="${escapeHtml(assetPath)}" preload="metadata" playsinline muted></video>`;
        if (asset?.kind === "audio") return "";
        const layerMp = (layer.motionProps ?? {}) as Record<string, unknown>;
        if (layerMp._runtime === "remotion-tsx") {
          const renderedId = typeof layerMp._renderedAssetId === "string" ? layerMp._renderedAssetId : "";
          const renderedAsset = renderedId ? project.assets.find((item) => item.id === renderedId) : undefined;
          if (!renderedAsset) return "";
          const renderedPath = path.relative(current.engineProjectDir, path.join(this.projectDir, renderedAsset.relativePath)).split(path.sep).join("/");
          return `<video ${attributes} class="clip" data-start="${layer.startFrame / canvas.fps}" data-duration="${layer.durationFrames / canvas.fps}" data-media-start="0" style="${visualStyle}object-fit:contain;" src="${escapeHtml(renderedPath)}" preload="metadata" playsinline muted></video>`;
        }
        const componentId = layer.componentId ?? "TitleReveal";
        const publicProps = stripInternalMotionProps(layerMp);
        const content = renderMotionComponentSvg({ componentId, props: { ...publicProps, fps: canvas.fps, backgroundOpacity: layer.backgroundOpacity ?? .82 }, frame: 0, width: layer.width, height: layer.height });
        return `<div ${base} data-component-id="${escapeHtml(componentId)}" class="kanvis-generated-motion">${content}</div>`;
      }).join("\n");
      const nativeMotionLayers = generatedLayers.filter((layer) => (layer.motionProps as Record<string, unknown> | undefined)?._runtime !== "remotion-tsx");
      const models = JSON.stringify(nativeMotionLayers.map((layer) => ({
        id: layer.id,
        componentId: layer.componentId ?? "TitleReveal",
        props: { ...stripInternalMotionProps(layer.motionProps as Record<string, unknown> | undefined), fps: canvas.fps, backgroundOpacity: layer.backgroundOpacity ?? .82 },
        width: layer.width,
        height: layer.height,
      }))).replace(/</g, "\\u003c");
      const stageFxJson = JSON.stringify(stageFxLayers).replace(/</g, "\\u003c");
      const runtime = motionSvgRuntimeSource(nativeMotionLayers.map((layer) => layer.componentId ?? "TitleReveal"));
      const block = `${GENERATED_OVERLAY_START}\n<style id="kanvis-generated-overlay-style">.kanvis-generated-motion{box-sizing:border-box;transform-origin:center}.kanvis-generated-motion svg{width:100%;height:100%;display:block}.kanvis-export-mag{position:fixed;z-index:1200;pointer-events:none;overflow:hidden;border:3px solid rgba(255,255,255,.82)}</style>\n${markup}\n<script id="kanvis-generated-overlay-runtime">(()=>{${runtime}
const fps=${canvas.fps};const cw=${canvas.width};const ch=${canvas.height};const models=${models};const fxList=${stageFxJson};
const nodes=models.map(model=>({model,node:document.getElementById('kanvis-generated-'+model.id)}));
const stageEl=document.querySelector('[data-composition-id]')||document.getElementById('stage')||document.body;
const magHost=document.createElement('div');magHost.style.cssText='position:fixed;inset:0;pointer-events:none;z-index:1200';document.body.appendChild(magHost);
const applyStageFx=(frame)=>{
  const activeTilts=fxList.filter(f=>(f.componentId==='kanvis-fx-tilt3d'||f.componentId==='fx-3d-tilt')&&frame>=f.startFrame&&frame<f.startFrame+f.durationFrames);
  const tilt=activeTilts.length?activeTilts[activeTilts.length-1].motionProps:null;
  if(stageEl&&stageEl!==document.body){
    if(tilt){
      const p=Number(tilt.perspective||1350),sc=Number(tilt.scale||0.9),rx=Number(tilt.rotateX||0),ry=Number(tilt.rotateY||0),rad=Number(tilt.radius||18);
      stageEl.style.transform='perspective('+p+'px) scale('+sc+') rotateX('+rx+'deg) rotateY('+ry+'deg)';
      stageEl.style.borderRadius=rad+'px';
      stageEl.style.boxShadow=tilt.shadow?'0 40px 100px rgba(0,0,0,0.7)':'';
    }else{
      stageEl.style.transform='';stageEl.style.borderRadius='';stageEl.style.boxShadow='';
    }
  }
  magHost.innerHTML='';
  const activeMags=fxList.filter(f=>(f.componentId==='kanvis-fx-magnifier'||f.componentId==='fx-magnifier')&&frame>=f.startFrame&&frame<f.startFrame+f.durationFrames);
  if(!activeMags.length)return;
  const srcVid=document.querySelector('video');
  if(!srcVid||srcVid.readyState<2||!srcVid.videoWidth)return;
  activeMags.forEach(f=>{
    const mp=f.motionProps||{};
    const sz=Number(mp.size||280),zm=Number(mp.zoom||2.2),shape=mp.shape==='rounded'?'rounded':'circle';
    const w=shape==='rounded'?Math.round(sz*1.38):sz,h=sz;
    const cx=Number(mp.x||0.5)*cw,cy=Number(mp.y||0.45)*ch;
    const cvs=document.createElement('canvas');cvs.width=w;cvs.height=h;cvs.className='kanvis-export-mag';
    cvs.style.left=Math.round(cx-w/2)+'px';cvs.style.top=Math.round(cy-h/2)+'px';cvs.style.width=w+'px';cvs.style.height=h+'px';
    cvs.style.borderRadius=shape==='circle'?'9999px':'24px';
    const dim=Number(mp.spotlightDim||0);
    cvs.style.boxShadow=dim>0.01?'0 0 0 4000px rgba(0,0,0,'+dim+'),0 24px 64px rgba(0,0,0,0.65)':'0 24px 64px rgba(0,0,0,0.58)';
    const ctx=cvs.getContext('2d');
    if(ctx){
      const sw=(w/Math.max(1.1,zm))/cw*srcVid.videoWidth,sh=(h/Math.max(1.1,zm))/ch*srcVid.videoHeight;
      const sx=(cx/cw)*srcVid.videoWidth-sw/2,sy=(cy/ch)*srcVid.videoHeight-sh/2;
      try{ctx.drawImage(srcVid,sx,sy,sw,sh,0,0,w,h);}catch{}
    }
    magHost.appendChild(cvs);
  });
};
const render=t=>{const curFrame=Math.round(t*fps);nodes.forEach(({model,node})=>{if(!node)return;
const frame=curFrame-Number(node.dataset.startFrame);
const active=frame>=0&&frame<Number(node.dataset.durationFrames);
node.style.visibility=active?'visible':'hidden';
if(active&&node.classList.contains('kanvis-generated-motion'))node.innerHTML=renderMotionComponentSvg({...model,frame});
});applyStageFx(curFrame);};
window.addEventListener('hf-seek',e=>render(Number(e.detail?.time||0)));render(0)})()</script>\n${GENERATED_OVERLAY_END}`;
      const pattern = new RegExp(`${GENERATED_OVERLAY_START}[\\s\\S]*?${GENERATED_OVERLAY_END}`, "g");
      const withoutOld = source.replace(pattern, "");
      const next = withoutOld.replace(/<\/body>/i, `${block}\n</body>`);
      if (info?.isFile() && next === source) return false;
      const temporary = `${htmlFile}.${process.pid}.${Date.now()}.tmp`;
      await writeFile(temporary, next, { encoding: "utf8", flag: "wx" });
      try { await rename(temporary, htmlFile); } catch (error) { await unlink(temporary).catch(() => undefined); throw error; }
      return true;
    });
  }

  private async evaluateOptionalHarness(
    artifact: VisualArtifact,
    harnessMode?: EditabilityMode,
    projectOverride?: VisualHyperProject,
  ): Promise<EditabilityReport | undefined> {
    if (!harnessMode) return undefined;
    let project: VisualHyperProject | null = projectOverride ?? null;
    if (!project) {
      try {
        const raw = JSON.parse(await readFile(path.join(this.projectDir, "visualhyper.project.json"), "utf8"));
        project = visualHyperProjectSchema.parse(raw);
      } catch {
        project = null;
      }
    }
    const report = evaluateEditability(project, artifact, { mode: harnessMode });
    if (harnessMode === "strict" && !report.passed) {
      const firstErr = report.issues.find((i) => i.severity === "error");
      throw new DomainError(
        firstErr?.code ?? "HARNESS_STRICT_BLOCKED",
        firstErr?.message ?? "工程未通过四层可编辑性 Harness 严格校验。",
      );
    }
    return report;
  }

  async updateLayer(input: { baseRevision: number; layerId: string; patch: EditableLayerPatch; harnessMode?: EditabilityMode; project?: VisualHyperProject }): Promise<ResolvedArtifact> {
    return this.enqueue(async () => {
      const current = await this.load();
      if (!current) throw new Error("No Kanvis artifact is available to update.");
      if (input.baseRevision !== current.artifact.editRevision) {
        throw new RevisionConflictError(input.baseRevision, current.artifact.editRevision);
      }
      const next = syncArtifactRemotionDirtyState(updateArtifactLayer({ artifact: current.artifact, baseRevision: input.baseRevision, layerId: input.layerId, patch: input.patch }));
      const editabilityReport = await this.evaluateOptionalHarness(next, input.harnessMode, input.project);
      await this.writeLayerOverrides(current, next);
      await this.patchEngineHtmlForLayerTiming(current, next);
      const result = await this.writeNow(next);
      return {
        ...result,
        engineHtmlPatched: this.didLayerTimingChange(current.artifact, next),
        ...(editabilityReport ? { editabilityReport } : {}),
      };
    });
  }

  async splitLayer(input: { baseRevision: number; layerId: string; splitFrame: number }): Promise<ResolvedArtifact> {
    return this.enqueue(async () => {
      const current = await this.load();
      if (!current) throw new Error("No Kanvis artifact is available to update.");
      if (input.baseRevision !== current.artifact.editRevision) {
        throw new RevisionConflictError(input.baseRevision, current.artifact.editRevision);
      }
      const next = splitArtifactLayer({ artifact: current.artifact, ...input });
      await this.writeLayerOverrides(current, next);
      await this.patchEngineHtmlForLayerTiming(current, next);
      const result = await this.writeNow(next);
      return { ...result, engineHtmlPatched: this.didLayerTimingChange(current.artifact, next) };
    });
  }

  async deleteLayer(input: { baseRevision: number; layerId: string }): Promise<ResolvedArtifact> {
    return this.enqueue(async () => {
      const current = await this.load();
      if (!current) throw new Error("No Kanvis artifact is available to update.");
      if (input.baseRevision !== current.artifact.editRevision) {
        throw new RevisionConflictError(input.baseRevision, current.artifact.editRevision);
      }
      const next = deleteArtifactLayer({ artifact: current.artifact, ...input });
      await this.writeLayerOverrides(current, next);
      const result = await this.writeNow(next);
      return { ...result, engineHtmlPatched: this.didLayerTimingChange(current.artifact, next) };
    });
  }

  async addLayer(input: { baseRevision: number; layer: Parameters<typeof addArtifactLayer>[0]["layer"]; harnessMode?: EditabilityMode; project?: VisualHyperProject }): Promise<ResolvedArtifact> {
    return this.enqueue(async () => {
      const current = await this.load();
      if (!current) throw new Error("No Kanvis artifact is available to update.");
      if (input.baseRevision !== current.artifact.editRevision) {
        throw new RevisionConflictError(input.baseRevision, current.artifact.editRevision);
      }
      // 防御性去重：如果磁盘上 editableLayers 为空而 load() 通过 synthesizeLayersFromProject
      // 临时把刚写入 project.assets 的同一个 assetId 自动合成了一条 `layer-${assetId}`，
      // 在正式 addLayer 前移除那条重复合成层，彻底杜绝一次操作产生两条同源轨道的 Bug。
      const incomingAssetId = typeof input.layer.assetId === "string" && input.layer.assetId ? input.layer.assetId : "";
      const synthId = incomingAssetId ? `layer-${incomingAssetId}` : "";
      const baseArtifact = synthId && input.layer.id !== synthId && current.artifact.editableLayers.some((l) => l.id === synthId && l.assetId === incomingAssetId && l.kind === input.layer.kind)
        ? {
            ...current.artifact,
            editableLayers: current.artifact.editableLayers.filter((l) => l.id !== synthId),
          }
        : current.artifact;
      const next = syncArtifactRemotionDirtyState(addArtifactLayer({ artifact: baseArtifact, baseRevision: input.baseRevision, layer: input.layer }));
      const editabilityReport = await this.evaluateOptionalHarness(next, input.harnessMode, input.project);
      await this.writeLayerOverrides(current, next);
      await this.patchEngineHtmlForLayerTiming(current, next);
      const result = await this.writeNow(next);
      return {
        ...result,
        engineHtmlPatched: this.didLayerTimingChange(current.artifact, next),
        ...(editabilityReport ? { editabilityReport } : {}),
      };
    });
  }

  async applyBatch(input: { baseRevision: number; label?: string | undefined; operations: ArtifactBatchOperation[]; harnessMode?: EditabilityMode; project?: VisualHyperProject }): Promise<ResolvedArtifact> {
    return this.enqueue(async () => {
      const current = await this.load();
      if (!current) throw new Error("No Kanvis artifact is available to update.");
      if (input.baseRevision !== current.artifact.editRevision) {
        throw new RevisionConflictError(input.baseRevision, current.artifact.editRevision);
      }
      const rawNext = applyArtifactBatch({ artifact: current.artifact, baseRevision: input.baseRevision, label: input.label, operations: input.operations });
      if (rawNext === current.artifact) return current;
      const next = syncArtifactRemotionDirtyState(rawNext);
      const editabilityReport = await this.evaluateOptionalHarness(next, input.harnessMode, input.project);
      await this.writeLayerOverrides(current, next);
      await this.patchEngineHtmlForLayerTiming(current, next);
      const result = await this.writeNow(next);
      return {
        ...result,
        engineHtmlPatched: this.didLayerTimingChange(current.artifact, next),
        ...(editabilityReport ? { editabilityReport } : {}),
      };
    });
  }

  async applyRangeCuts(input: { baseRevision: number; ranges: CutRange[]; label?: string | undefined }): Promise<ResolvedArtifact> {
    return this.enqueue(async () => {
      const current = await this.load();
      if (!current) throw new Error("No Kanvis artifact is available to update.");
      if (input.baseRevision !== current.artifact.editRevision) {
        throw new RevisionConflictError(input.baseRevision, current.artifact.editRevision);
      }
      const next = applyArtifactRangeCuts({ artifact: current.artifact, ...input });
      if (next === current.artifact) return current;
      await this.writeLayerOverrides(current, next);
      await this.patchEngineHtmlForLayerTiming(current, next);
      const result = await this.writeNow(next);
      return { ...result, engineHtmlPatched: this.didLayerTimingChange(current.artifact, next) };
    });
  }

  async undoEdit(): Promise<ResolvedArtifact> {
    return this.enqueue(async () => {
      const current = await this.load();
      if (!current) throw new Error("No Kanvis artifact is available to update.");
      const next = undoArtifactEdit(current.artifact);
      if (next.editableLayers.length) await this.writeLayerOverrides(current, next);
      await this.patchEngineHtmlForLayerTiming(current, next);
      const result = await this.writeNow(next);
      return { ...result, engineHtmlPatched: this.didLayerTimingChange(current.artifact, next) };
    });
  }

  async redoEdit(): Promise<ResolvedArtifact> {
    return this.enqueue(async () => {
      const current = await this.load();
      if (!current) throw new Error("No Kanvis artifact is available to update.");
      const next = redoArtifactEdit(current.artifact);
      if (next.editableLayers.length) await this.writeLayerOverrides(current, next);
      await this.patchEngineHtmlForLayerTiming(current, next);
      const result = await this.writeNow(next);
      return { ...result, engineHtmlPatched: this.didLayerTimingChange(current.artifact, next) };
    });
  }

  private didLayerTimingChange(before: VisualArtifact, after: VisualArtifact): boolean {
    const beforeMap = new Map(before.editableLayers.map((layer) => [layer.id, layer]));
    for (const layer of after.editableLayers) {
      const prev = beforeMap.get(layer.id);
      if (!prev) continue;
      if (prev.startFrame !== layer.startFrame || prev.durationFrames !== layer.durationFrames) {
        if (layer.id.startsWith("layer-card-")) return true;
      }
    }
    return false;
  }
}
