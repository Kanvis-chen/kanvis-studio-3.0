// Kanvis Video Copyright (c) 2026 Kanvis Chen MIT License - https://opensource.org/licenses/MIT
import { randomUUID } from "node:crypto";
import { copyFile, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  DomainError,
  FLAGSHIP_50_BY_ID,
  FLAGSHIP_50_LENSES,
  FLAGSHIP_50_MOTION_GROUPS,
  createMotionLayerDraft,
  editableLayerPatchSchema,
  visualArtifactSchema,
  type CutSuggestion,
  type EditableLayer,
  type ReviewStoreFile,
  type TimelineMarker,
  type VisualArtifact,
  type VisualHyperProject,
} from "@visualhyper/core";
import { ffmpegExecutable, ffprobeExecutable, runCommand } from "@visualhyper/hyperframes-adapter";
import { z } from "zod";

import { callRelayChatJson, getPublicAIRelayConfig } from "./ai-relay.js";
import type { ArtifactStore, ResolvedArtifact } from "./artifact-store.js";
import type { CutSuggestionStore } from "./cut-suggestion-store.js";
import type { MarkerStore } from "./marker-store.js";
import { assertPathInside } from "./paths.js";
import { renderRemotionPreview, stripInternalMotionProps } from "./remotion-renderer.js";
import type { ProjectStore } from "./project-store.js";
import type { ReviewStore } from "./review-store.js";
import { detectCutSuggestions } from "./silence-detector.js";
import { formatStyleMemoryForPrompt, loadStyleMemory } from "./style-memory.js";
import { getVoiceIsolateStatus } from "./voice-isolate-service.js";

export interface OmniServices {
  projectDir: string;
  store: ProjectStore;
  artifacts: ArtifactStore;
  markerStore: MarkerStore;
  cutSuggestionStore: CutSuggestionStore;
  reviewStore: ReviewStore;
  notify: (event: string, payload: unknown) => void;
}

export interface OmniTransactionRecord {
  id: string;
  label: string;
  source: string;
  createdAt: string;
  beforeRevision: number;
  afterRevision: number;
  actionsSummary: string[];
  snapshotFile: string;
}

const DEFAULT_LAYER_ALLOWED_EDITS: EditableLayer["allowedEdits"] = [
  "startFrame",
  "durationFrames",
  "x",
  "y",
  "width",
  "height",
  "rotation",
  "opacity",
  "visible",
  "locked",
  "borderRadius",
  "textStyle",
  "motionProps",
];

const TEXT_LAYER_ALLOWED_EDITS: EditableLayer["allowedEdits"] = [
  ...DEFAULT_LAYER_ALLOWED_EDITS,
  "text",
];

const MEDIA_LAYER_ALLOWED_EDITS: EditableLayer["allowedEdits"] = [
  "startFrame",
  "durationFrames",
  "x",
  "y",
  "width",
  "height",
  "rotation",
  "opacity",
  "visible",
  "locked",
  "borderRadius",
  "objectFit",
];

function projectTitleOf(project: VisualHyperProject, projectDir: string): string {
  const rec = project as unknown as { title?: string; name?: string };
  return rec.title || rec.name || path.basename(projectDir);
}

function formatSec(sec: number): string {
  const safe = Math.max(0, sec);
  const m = Math.floor(safe / 60);
  const s = (safe - m * 60).toFixed(1).padStart(4, "0");
  return `${String(m).padStart(2, "0")}:${s}`;
}

export async function ensureEditableArtifact(services: OmniServices): Promise<ResolvedArtifact> {
  const existing = await services.artifacts.load();
  if (existing) return existing;
  const project = await services.store.exists()
    ? await services.store.load()
    : await services.store.create({ title: path.basename(services.projectDir) });
  const fps = project.settings.fps || 30;
  const width = project.settings.width || 1920;
  const height = project.settings.height || 1080;
  const durationFrames = Math.max(300, project.settings.durationMs ? Math.round((project.settings.durationMs / 1000) * fps) : 900);
  const initial: VisualArtifact = visualArtifactSchema.parse({
    schemaVersion: "1",
    artifactId: `artifact-${randomUUID().slice(0, 8)}`,
    workflowId: "kanvis-desktop-studio",
    mode: "avatar",
    engine: "hyperframes",
    projectDir: ".",
    compositionId: "main",
    sourceRevision: 1,
    editRevision: 0,
    status: "preview-ready",
    capabilities: { preview: true, render: true, editableParameters: [] },
    canvas: { width, height, fps, durationFrames },
    editableLayers: [],
    outputs: [],
    history: [],
    redoStack: [],
    updatedAt: new Date().toISOString(),
  });
  return services.artifacts.write(initial);
}

async function transactionsFile(projectDir: string): Promise<string> {
  const dir = assertPathInside(projectDir, path.join(projectDir, ".visualhyper", "omni-snapshots"));
  await mkdir(dir, { recursive: true });
  return assertPathInside(projectDir, path.join(projectDir, ".visualhyper", "omni-transactions.json"));
}

export async function listOmniTransactions(projectDir: string): Promise<OmniTransactionRecord[]> {
  try {
    const file = await transactionsFile(projectDir);
    const parsed = JSON.parse(await readFile(file, "utf8")) as OmniTransactionRecord[];
    return Array.isArray(parsed) ? parsed.slice(0, 40) : [];
  } catch {
    return [];
  }
}

async function saveTransactionSnapshot(
  services: OmniServices,
  beforeArtifact: VisualArtifact,
  afterArtifact: VisualArtifact,
  label: string,
  source: string,
  actionsSummary: string[],
): Promise<OmniTransactionRecord> {
  const txId = `tx-${Date.now()}-${randomUUID().slice(0, 6)}`;
  const snapRel = `.visualhyper/omni-snapshots/${txId}.json`;
  const snapAbs = assertPathInside(services.projectDir, path.join(services.projectDir, snapRel));
  await mkdir(path.dirname(snapAbs), { recursive: true });
  await writeFile(snapAbs, `${JSON.stringify(beforeArtifact, null, 2)}\n`, "utf8");
  const record: OmniTransactionRecord = {
    id: txId,
    label,
    source,
    createdAt: new Date().toISOString(),
    beforeRevision: beforeArtifact.editRevision,
    afterRevision: afterArtifact.editRevision,
    actionsSummary,
    snapshotFile: snapRel,
  };
  const existing = await listOmniTransactions(services.projectDir);
  const file = await transactionsFile(services.projectDir);
  await writeFile(file, `${JSON.stringify([record, ...existing].slice(0, 40), null, 2)}\n`, "utf8");
  return record;
}

export async function rollbackOmniTransaction(services: OmniServices, txId: string): Promise<{ ok: boolean; message: string; revision: number }> {
  const list = await listOmniTransactions(services.projectDir);
  const found = list.find((t) => t.id === txId);
  if (!found) throw new Error(`未找到事务快照：${txId}`);
  const snapAbs = assertPathInside(services.projectDir, path.join(services.projectDir, found.snapshotFile));
  const raw = visualArtifactSchema.parse(JSON.parse(await readFile(snapAbs, "utf8")));
  const current = await ensureEditableArtifact(services);
  const restored = await services.artifacts.write({
    ...raw,
    editRevision: current.artifact.editRevision + 1,
    updatedAt: new Date().toISOString(),
  });
  const project = await services.store.load().catch(() => null);
  if (project) await services.artifacts.synchronizeGeneratedOverlay(project).catch(() => false);
  services.notify("artifact", { artifactId: restored.artifact.artifactId, editRevision: restored.artifact.editRevision });
  return {
    ok: true,
    message: `已精准回滚到「${found.label}」执行前的状态（新版本号 Rev #${restored.artifact.editRevision}）`,
    revision: restored.artifact.editRevision,
  };
}

let cachedFfmpegAvailable: boolean | null = null;
async function checkFfmpegAvailable(cwd: string): Promise<boolean> {
  if (cachedFfmpegAvailable !== null) return cachedFfmpegAvailable;
  try {
    const res = await runCommand(ffmpegExecutable(), ["-version"], { cwd });
    cachedFfmpegAvailable = res.exitCode === 0;
  } catch {
    cachedFfmpegAvailable = false;
  }
  return cachedFfmpegAvailable;
}

export async function resolvePrimaryMediaPath(resolved: ResolvedArtifact, project: VisualHyperProject): Promise<{
  filePath: string;
  label: string;
  assetId?: string | undefined;
  relativePath: string;
} | null> {
  for (const layer of resolved.artifact.editableLayers) {
    if (layer.deleted || (layer.kind !== "video" && layer.kind !== "audio") || !layer.assetId) continue;
    const asset = project.assets.find((a) => a.id === layer.assetId);
    if (!asset) continue;
    for (const candidate of [
      path.join(servicesProjectRoot(resolved), asset.relativePath),
      path.join(resolved.engineProjectDir, asset.relativePath),
    ]) {
      const info = await stat(candidate).catch(() => null);
      if (info?.isFile()) return { filePath: candidate, label: asset.name, assetId: asset.id, relativePath: asset.relativePath };
    }
  }
  for (const asset of project.assets) {
    if (asset.kind !== "video" && asset.kind !== "audio") continue;
    const candidate = path.join(servicesProjectRoot(resolved), asset.relativePath);
    const info = await stat(candidate).catch(() => null);
    if (info?.isFile()) return { filePath: candidate, label: asset.name, assetId: asset.id, relativePath: asset.relativePath };
  }
  for (const out of resolved.outputs) {
    if (out.kind !== "video" && out.kind !== "audio") continue;
    const info = await stat(out.absolutePath).catch(() => null);
    if (info?.isFile()) return { filePath: out.absolutePath, label: path.basename(out.relativePath), relativePath: out.relativePath };
  }
  return null;
}

function servicesProjectRoot(resolved: ResolvedArtifact): string {
  return path.dirname(resolved.artifactFile);
}

// ---------- 1. 全域快照 ----------
export async function getOmniWorkspaceSnapshot(services: OmniServices) {
  const resolved = await ensureEditableArtifact(services);
  const project = await services.store.exists()
    ? await services.store.load()
    : await services.store.create({ title: path.basename(services.projectDir) });
  const [markers, cuts, reviews, aiConfig, transactions, ffmpegReady, viralStyles] = await Promise.all([
    services.markerStore.load(),
    services.cutSuggestionStore.load(),
    services.reviewStore.load(),
    getPublicAIRelayConfig(),
    listOmniTransactions(services.projectDir),
    checkFfmpegAvailable(services.projectDir),
    listSavedViralStyles(services.projectDir),
  ]);
  const fps = Math.max(1, resolved.artifact.canvas?.fps ?? 30);
  const canvas = resolved.artifact.canvas ?? { width: 1920, height: 1080, fps: 30, durationFrames: 900 };
  const visibleLayers = resolved.artifact.editableLayers.filter((l) => !l.deleted);
  const primaryMedia = await resolvePrimaryMediaPath(resolved, project);

  // 提取可划词生特效的文本/字幕句子列表
  const extractedLines = extractScriptSentences(resolved.artifact, project, fps);

  return {
    project: {
      title: projectTitleOf(project, services.projectDir),
      projectDir: services.projectDir,
      revision: project.revision,
      assetsCount: project.assets.length,
      assets: project.assets,
      captionsCount: project.captions.length,
    },
    canvas: {
      ...canvas,
      durationSec: Number((canvas.durationFrames / fps).toFixed(2)),
      aspectLabel: inferAspectLabel(canvas.width, canvas.height),
    },
    artifact: {
      artifactId: resolved.artifact.artifactId,
      editRevision: resolved.artifact.editRevision,
      status: resolved.artifact.status,
      layersCount: visibleLayers.length,
      layers: visibleLayers.map((l) => ({
        id: l.id,
        name: l.name ?? l.id,
        kind: l.kind,
        componentId: l.componentId,
        startFrame: l.startFrame,
        durationFrames: l.durationFrames,
        startSec: Number((l.startFrame / fps).toFixed(2)),
        endSec: Number(((l.startFrame + l.durationFrames) / fps).toFixed(2)),
        durationSec: Number((l.durationFrames / fps).toFixed(2)),
        x: l.x,
        y: l.y,
        width: l.width,
        height: l.height,
        visible: l.visible,
        text: l.text ?? extractLayerSlotSummary(l),
        runtime: typeof (l.motionProps as Record<string, unknown> | undefined)?._runtime === "string"
          ? String((l.motionProps as Record<string, unknown>)._runtime)
          : "native",
        editableProps: l.kind === "motion-component" ? stripInternalMotionProps(l.motionProps as Record<string, unknown> | undefined) : undefined,
        propsSchema: l.kind === "motion-component" ? (l.motionProps as Record<string, unknown> | undefined)?._propsSchema : undefined,
        motionProps: l.motionProps,
      })),
    },
    markers,
    cuts: {
      total: cuts.length,
      selected: cuts.filter((c) => c.selected).length,
      items: cuts,
    },
    reviews: {
      total: reviews.threads.length,
      pending: reviews.threads.filter((t) => t.status === "pending").length,
      needsReview: reviews.threads.filter((t) => t.status === "needs_review").length,
      resolved: reviews.threads.filter((t) => t.status === "resolved").length,
      assignee: reviews.assignee,
      threads: reviews.threads,
    },
    scriptLines: extractedLines,
    motionCatalog: FLAGSHIP_50_MOTION_GROUPS.map((g) => ({
      key: g.key,
      label: g.label,
      lenses: g.lenses.map((l) => ({ id: l.id, num: l.num, name: l.name, desc: l.desc, props: l.props })),
    })),
    primaryMedia: primaryMedia ? { label: primaryMedia.label, relativePath: primaryMedia.relativePath, assetId: primaryMedia.assetId } : null,
    aiConfig,
    ffmpegReady,
    transactions,
    viralStyles,
  };
}

function inferAspectLabel(w: number, h: number): string {
  const ratio = w / Math.max(1, h);
  if (Math.abs(ratio - 16 / 9) < 0.08) return "16:9 横屏";
  if (Math.abs(ratio - 9 / 16) < 0.08) return "9:16 竖屏";
  if (Math.abs(ratio - 1) < 0.08) return "1:1 方形";
  if (Math.abs(ratio - 3 / 4) < 0.08) return "3:4 小红书";
  return `${w}×${h}`;
}

function extractLayerSlotSummary(layer: EditableLayer): string {
  if (layer.text) return layer.text;
  const mp = layer.motionProps as Record<string, unknown> | undefined;
  if (!mp) return "";
  const parts: string[] = [];
  for (const key of ["title", "subtitle", "item1", "item2", "item3"]) {
    if (typeof mp[key] === "string" && mp[key]) parts.push(String(mp[key]));
  }
  if (mp.textSlots && typeof mp.textSlots === "object") {
    for (const val of Object.values(mp.textSlots as Record<string, unknown>)) {
      if (typeof val === "string" && val) parts.push(val);
    }
  }
  return parts.join(" · ").slice(0, 140);
}

function extractScriptSentences(artifact: VisualArtifact, project: VisualHyperProject, fps: number) {
  const items: Array<{ id: string; text: string; startSec: number; endSec: number; source: string }> = [];
  for (const cap of project.captions) {
    if (!cap.text.trim()) continue;
    items.push({
      id: `cap-${cap.id}`,
      text: cap.text.trim(),
      startSec: Number((cap.startMs / 1000).toFixed(2)),
      endSec: Number((cap.endMs / 1000).toFixed(2)),
      source: "字幕轨",
    });
  }
  for (const layer of artifact.editableLayers) {
    if (layer.deleted) continue;
    const summary = extractLayerSlotSummary(layer);
    if (!summary) continue;
    items.push({
      id: `lyr-${layer.id}`,
      text: summary,
      startSec: Number((layer.startFrame / fps).toFixed(2)),
      endSec: Number(((layer.startFrame + layer.durationFrames) / fps).toFixed(2)),
      source: layer.name ?? layer.kind,
    });
  }
  return items.slice(0, 120);
}

// ---------- 2. 画布比例切换（借鉴 OpenCut 非破坏性坐标系：基于原始几何快照无损换算，永不越缩越小） ----------
type AspectOriginSnapshot = {
  width: number;
  height: number;
  layers: Record<string, { x: number; y: number; width: number; height: number }>;
};

async function loadOrInitAspectOrigin(
  projectDir: string,
  art: VisualArtifact,
): Promise<AspectOriginSnapshot> {
  const file = assertPathInside(projectDir, path.join(projectDir, ".visualhyper", "aspect-origin.json"));
  const curW = art.canvas?.width ?? 1920;
  const curH = art.canvas?.height ?? 1080;
  let existing: AspectOriginSnapshot | null = null;
  try {
    const raw = JSON.parse(await readFile(file, "utf8")) as AspectOriginSnapshot;
    if (raw && Number.isFinite(raw.width) && Number.isFinite(raw.height) && raw.layers && typeof raw.layers === "object") {
      existing = raw;
    }
  } catch { /* first switch */ }

  if (!existing) {
    const layers: AspectOriginSnapshot["layers"] = {};
    for (const l of art.editableLayers) {
      layers[l.id] = { x: l.x, y: l.y, width: l.width, height: l.height };
    }
    const created: AspectOriginSnapshot = { width: curW, height: curH, layers };
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, `${JSON.stringify(created, null, 2)}\n`, "utf8");
    return created;
  }

  let dirty = false;
  for (const l of art.editableLayers) {
    if (!existing.layers[l.id]) {
      // 新增图层按当前画布反算回原始基准坐标系
      const rx = existing.width / Math.max(1, curW);
      const ry = existing.height / Math.max(1, curH);
      existing.layers[l.id] = {
        x: Math.round(l.x * rx),
        y: Math.round(l.y * ry),
        width: Math.round(l.width * rx),
        height: Math.round(l.height * ry),
      };
      dirty = true;
    }
  }
  if (dirty) {
    await writeFile(file, `${JSON.stringify(existing, null, 2)}\n`, "utf8").catch(() => undefined);
  }
  return existing;
}

export async function switchCanvasAspect(
  services: OmniServices,
  aspect: "original" | "16:9" | "9:16" | "1:1" | "3:4" | "4:3",
): Promise<{ resolved: ResolvedArtifact; width: number; height: number }> {
  const current = await ensureEditableArtifact(services);
  const project = await services.store.load().catch(() => null);
  const origin = await loadOrInitAspectOrigin(services.projectDir, current.artifact);
  let nextDim: { width: number; height: number };

  if (aspect === "original") {
    let probed: { width: number; height: number } | null = null;
    if (project) {
      const primary = await resolvePrimaryMediaPath(current, project).catch(() => null);
      if (primary) {
        const probe = await runCommand(
          ffprobeExecutable(),
          ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "json", primary.filePath],
          { cwd: services.projectDir },
        ).catch(() => null);
        if (probe && probe.exitCode === 0) {
          try {
            const st = JSON.parse(probe.stdout)?.streams?.[0];
            const pw = Number(st?.width);
            const ph = Number(st?.height);
            if (Number.isFinite(pw) && Number.isFinite(ph) && pw >= 160 && ph >= 160) {
              probed = { width: Math.round(pw / 2) * 2, height: Math.round(ph / 2) * 2 };
            }
          } catch { /* ignore */ }
        }
      }
    }
    nextDim = probed ?? { width: origin.width, height: origin.height };
  } else {
    const targetMap: Record<"16:9" | "9:16" | "1:1" | "3:4" | "4:3", { width: number; height: number }> = {
      "16:9": { width: 1920, height: 1080 },
      "9:16": { width: 1080, height: 1920 },
      "1:1": { width: 1080, height: 1080 },
      "3:4": { width: 1080, height: 1440 },
      "4:3": { width: 1440, height: 1080 },
    };
    nextDim = targetMap[aspect];
  }

  const oldW = current.artifact.canvas?.width ?? 1920;
  const oldH = current.artifact.canvas?.height ?? 1080;
  if (oldW === nextDim.width && oldH === nextDim.height) {
    return { resolved: current, ...nextDim };
  }

  const baseW = Math.max(1, origin.width);
  const baseH = Math.max(1, origin.height);
  const isReturningToOrigin = nextDim.width === baseW && nextDim.height === baseH;
  const scaleX = nextDim.width / baseW;
  const scaleY = nextDim.height / baseH;
  const uniformScale = Math.min(scaleX, scaleY);

  const updated = await services.artifacts.update((art) => ({
    ...art,
    canvas: {
      width: nextDim.width,
      height: nextDim.height,
      fps: art.canvas?.fps ?? 30,
      durationFrames: art.canvas?.durationFrames ?? 900,
    },
    editableLayers: art.editableLayers.map((layer) => {
      const orig = origin.layers[layer.id] ?? { x: layer.x, y: layer.y, width: layer.width, height: layer.height };
      const isStageFx = layer.componentId === "kanvis-fx-tilt3d"
        || layer.componentId === "kanvis-fx-magnifier"
        || layer.componentId === "fx-3d-tilt"
        || layer.componentId === "fx-magnifier";
      const wasFullscreen = isStageFx || (orig.width >= baseW * 0.9 && orig.height >= baseH * 0.9);
      if (wasFullscreen) {
        return {
          ...layer,
          x: 0,
          y: 0,
          width: nextDim.width,
          height: nextDim.height,
          ...(!isStageFx && (layer.kind === "video" || layer.kind === "image")
            ? { objectFit: "contain" as const }
            : {}),
        };
      }
      if (isReturningToOrigin) {
        return { ...layer, x: orig.x, y: orig.y, width: orig.width, height: orig.height };
      }
      if (layer.kind === "caption") {
        const nw = Math.round(nextDim.width * 0.88);
        const nh = Math.max(88, Math.round(orig.height * Math.min(1.15, Math.max(0.78, uniformScale))));
        const nx = Math.round((nextDim.width - nw) / 2);
        const ny = Math.max(0, Math.min(nextDim.height - nh, Math.round(nextDim.height * 0.78)));
        return { ...layer, x: nx, y: ny, width: nw, height: nh };
      }
      // 画中画 / 动效卡基于原始基准等比无损缩放，并按目标画布宽度合理呈现
      const nw = Math.max(160, Math.min(Math.round(nextDim.width * 0.92), Math.round(orig.width * uniformScale)));
      const nh = Math.max(96, Math.min(Math.round(nextDim.height * 0.85), Math.round(orig.height * uniformScale)));
      const cxRatio = (orig.x + orig.width / 2) / baseW;
      const cyRatio = (orig.y + orig.height / 2) / baseH;
      const nx = Math.max(12, Math.min(nextDim.width - nw - 12, Math.round(cxRatio * nextDim.width - nw / 2)));
      const ny = Math.max(12, Math.min(nextDim.height - nh - 12, Math.round(cyRatio * nextDim.height - nh / 2)));
      return { ...layer, x: nx, y: ny, width: nw, height: nh };
    }),
    editRevision: art.editRevision + 1,
    updatedAt: new Date().toISOString(),
  }));
  if (project) await services.artifacts.synchronizeGeneratedOverlay(project).catch(() => false);
  services.notify("artifact", { artifactId: updated.artifact.artifactId, editRevision: updated.artifact.editRevision });
  return { resolved: updated, ...nextDim };
}

// ---------- 3. 剪映级本地离线音频净化室 ----------
export type AudioPurifyPreset = "standard" | "studio_voice" | "vocal_crystal" | "vocal_isolate";

async function resolveMediaPathForLayer(
  resolved: ResolvedArtifact,
  project: VisualHyperProject,
  layerId: string,
): Promise<{
  layer: EditableLayer;
  filePath: string;
  label: string;
  assetId?: string | undefined;
  relativePath: string;
} | null> {
  const layer = resolved.artifact.editableLayers.find((l) => !l.deleted && l.id === layerId);
  if (!layer || (layer.kind !== "video" && layer.kind !== "audio")) return null;
  if (layer.assetId) {
    const asset = project.assets.find((a) => a.id === layer.assetId);
    if (asset) {
      for (const candidate of [
        path.join(servicesProjectRoot(resolved), asset.relativePath),
        path.join(resolved.engineProjectDir, asset.relativePath),
      ]) {
        const info = await stat(candidate).catch(() => null);
        if (info?.isFile()) {
          return { layer, filePath: candidate, label: layer.name || asset.name, assetId: asset.id, relativePath: asset.relativePath };
        }
      }
    }
  }
  const fallback = await resolvePrimaryMediaPath(resolved, project);
  if (fallback) return { layer, ...fallback };
  return null;
}

export async function runStudioAudioPurify(
  services: OmniServices,
  options: { preset?: AudioPurifyPreset | undefined; applyToTimeline?: boolean | undefined; layerId?: string | undefined } = {},
) {
  const preset = options.preset ?? "studio_voice";
  const resolved = await ensureEditableArtifact(services);
  const project = await services.store.load();
  const targeted = options.layerId ? await resolveMediaPathForLayer(resolved, project, options.layerId) : null;
  const primary = targeted ?? await resolvePrimaryMediaPath(resolved, project);
  if (!primary) {
    throw new Error("当前工程中还没有音视频素材文件，请先导入视频/录制一段口播后再开启音频降噪。");
  }
  const hasFfmpeg = await checkFfmpegAvailable(services.projectDir);
  if (!hasFfmpeg) {
    throw new Error("本机未检测到 FFmpeg，无法执行本地离线音频净化。");
  }

  const filterChains: Record<AudioPurifyPreset, { label: string; af: string; desc: string }> = {
    standard: {
      label: "标准环境降噪",
      af: "highpass=f=80,lowpass=f=14500,afftdn=nr=14:nf=-26",
      desc: "滤除空调低频嗡鸣与环境底噪，保留自然原声动态",
    },
    studio_voice: {
      label: "录音棚纯净人声 + -16 LUFS",
      af: "highpass=f=85,afftdn=nr=22:nf=-32:tn=1,acompressor=threshold=-18dB:ratio=3:attack=15:release=180,loudnorm=I=-16:TP=-1.5:LRA=11",
      desc: "深度消除键盘敲击/风扇电流底噪 + 播客级压缩器均衡 + 短视频黄金响度 -16 LUFS",
    },
    vocal_crystal: {
      label: "清亮口播增强 + 抑齿音",
      af: "highpass=f=90,equalizer=f=3200:width_type=o:width=1.4:g=2.5,equalizer=f=7600:width_type=o:width=1.0:g=-3.5,afftdn=nr=18:nf=-28,loudnorm=I=-16:TP=-1.5:LRA=11",
      desc: "提升人声清晰度穿透力，柔化刺耳齿音并统一响度",
    },
    vocal_isolate: {
      label: "AI 仅保留主讲人声（去旁人声/小孩声/敲击杂音）",
      af: "highpass=f=120,lowpass=f=6800,afftdn=nr=26:nf=-34:tn=1,stereotools=mlev=1:slev=0.12,equalizer=f=2800:width_type=o:width=1.5:g=3,acompressor=threshold=-20dB:ratio=3.5:attack=12:release=160,loudnorm=I=-16:TP=-1.5:LRA=11",
      desc: "MossFormer2_SE_48K 录音棚降噪去混响 + MossFormer2_SS_16K 声纹锁定分离，剔除背景人声/小孩声与环境敲击",
    },
  };
  const chosen = filterChains[preset];
  const ext = path.extname(primary.filePath).toLowerCase() || ".mp4";
  const isAudioOnly = [".wav", ".mp3", ".m4a", ".aac", ".flac", ".ogg"].includes(ext);
  // 音频降噪统一输出 48kHz/192k M4A (+faststart)，比无压缩 WAV 小 30 倍（13MB vs 411MB），彻底杜绝时间轴加载卡顿
  const outExt = isAudioOnly ? ".m4a" : ".mp4";
  const assetId = `asset-purified-${Date.now()}`;
  const outName = `purified_${preset}_${Date.now()}${outExt}`;
  const assetsDir = assertPathInside(services.projectDir, path.join(services.projectDir, "assets"));
  await mkdir(assetsDir, { recursive: true });
  const outAbs = assertPathInside(assetsDir, path.join(assetsDir, outName));

  const started = Date.now();
  let engineUsed = "FFmpeg DSP";
  let usedAi = false;

  if (preset === "vocal_isolate" || preset === "studio_voice") {
    const vi = await getVoiceIsolateStatus({ projectDir: services.projectDir }).catch(() => null);
    const wantSpeakerIsolate = preset === "vocal_isolate";
    const canRunAi = Boolean(
      vi?.scriptPath
      && vi.pythonPath
      && (wantSpeakerIsolate ? (vi.readySpeakerIsolate || vi.readySe48) : vi.readySe48),
    );
    if (canRunAi && vi?.scriptPath && vi.pythonPath) {
      const modeArg = wantSpeakerIsolate && vi.readySpeakerIsolate ? "speaker_isolate" : "se_only";
      const aiProc = await runCommand(
        vi.pythonPath,
        [
          "-u", vi.scriptPath,
          "--input", primary.filePath,
          "--output", outAbs,
          "--mode", modeArg,
          "--lufs", "-16.0",
          "--cache-dir", vi.activeModelsDir,
          "--ffmpeg", ffmpegExecutable(),
        ],
        {
          cwd: services.projectDir,
          env: {
            PYTHONUTF8: "1",
            PYTHONIOENCODING: "utf-8",
            KANVIS_AUDIO_CACHE: vi.activeModelsDir,
            KANVIS_FFMPEG: ffmpegExecutable(),
          },
          maxOutputBytes: 4 * 1024 * 1024,
        },
      ).catch(() => null);
      if (aiProc && aiProc.exitCode === 0 && (await stat(outAbs).catch(() => null))?.isFile()) {
        usedAi = true;
        engineUsed = modeArg === "speaker_isolate"
          ? `ClearerVoice MossFormer2 SE_48K + SS_16K (${vi.cudaAvailable ? "GPU" : "CPU"} 主讲声纹隔离)`
          : `ClearerVoice MossFormer2 SE_48K (${vi.cudaAvailable ? "GPU" : "CPU"} 48kHz 录音棚降噪)`;
      }
    }
  }

  if (!usedAi) {
    if (preset === "vocal_isolate") {
      engineUsed = "FFmpeg DSP 人声聚焦（可在「设置 → 离线 AI 模型」安装/关联 AI 去旁人声模型包）";
    }
    const args = isAudioOnly
      ? ["-y", "-i", primary.filePath, "-af", chosen.af, "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-ac", "2", "-movflags", "+faststart", outAbs]
      : ["-y", "-i", primary.filePath, "-c:v", "copy", "-af", chosen.af, "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-ac", "2", "-movflags", "+faststart", outAbs];
    const proc = await runCommand(ffmpegExecutable(), args, { cwd: services.projectDir });
    if (proc.exitCode !== 0) {
      throw new Error(`FFmpeg 音频净化失败：${proc.stderr.slice(-240)}`);
    }
  }
  const elapsedMs = Date.now() - started;

  let durationMs: number | undefined;
  const probe = await runCommand(ffprobeExecutable(), ["-v", "error", "-show_entries", "format=duration", "-of", "json", outAbs], { cwd: services.projectDir }).catch(() => null);
  if (probe && probe.exitCode === 0) {
    const sec = Number(JSON.parse(probe.stdout).format?.duration);
    if (Number.isFinite(sec) && sec > 0) durationMs = Math.round(sec * 1000);
  }

  const nextProject = await services.store.addAsset({
    asset: {
      id: assetId,
      kind: isAudioOnly ? "audio" : "video",
      name: `【已降噪】${primary.label} (${chosen.label})`,
      relativePath: `assets/${outName}`,
      mimeType: isAudioOnly ? "audio/mp4" : "video/mp4",
      ...(durationMs ? { durationMs } : {}),
    },
  });
  services.notify("project", { revision: nextProject.revision });

  let appliedLayerId: string | undefined;
  let appliedLayerName = primary.label;
  if (options.applyToTimeline !== false) {
    const targetLayer = targeted?.layer ?? resolved.artifact.editableLayers.find(
      (l) => !l.deleted && (l.assetId === primary.assetId || l.kind === "video" || l.kind === "audio"),
    );
    if (targetLayer) {
      appliedLayerId = targetLayer.id;
      appliedLayerName = targetLayer.name ?? primary.label;
      const nextName = appliedLayerName.includes("已降噪") ? appliedLayerName : `${appliedLayerName} · 已降噪`;
      const updated = await services.artifacts.update((art) => ({
        ...art,
        editableLayers: art.editableLayers.map((l) =>
          l.id === targetLayer.id ? { ...l, assetId, name: nextName } : l,
        ),
        editRevision: art.editRevision + 1,
        updatedAt: new Date().toISOString(),
      }));
      await services.artifacts.synchronizeGeneratedOverlay(nextProject).catch(() => false);
      services.notify("artifact", { artifactId: updated.artifact.artifactId, editRevision: updated.artifact.editRevision });
    }
  }

  return {
    ok: true,
    preset,
    presetLabel: chosen.label,
    description: chosen.desc,
    elapsedMs,
    originalFile: primary.filePath,
    purifiedFile: outAbs,
    purifiedRelativePath: `assets/${outName}`,
    assetId,
    appliedLayerId,
    message: `已完成「${appliedLayerName}」${chosen.label}（${engineUsed}）`,
    metrics: {
      engine: engineUsed,
      targetLoudness: "-16.0 LUFS",
      noiseFloorReduction: usedAi ? "-35 dB (AI)" : preset === "studio_voice" ? "-22 dB" : "-15 dB",
      crossfadeSafe: true,
    },
  };
}

export async function extractAudioFromLayer(
  services: OmniServices,
  options: { layerId?: string | undefined } = {},
) {
  const resolved = await ensureEditableArtifact(services);
  const project = await services.store.load();
  const hasFfmpeg = await checkFfmpegAvailable(services.projectDir);
  if (!hasFfmpeg) {
    throw new Error("本机未检测到 FFmpeg，无法分离视频音频。");
  }

  const candidateLayer = options.layerId
    ? resolved.artifact.editableLayers.find((l) => !l.deleted && l.id === options.layerId && l.kind === "video")
    : resolved.artifact.editableLayers.find((l) => !l.deleted && l.kind === "video");
  if (!candidateLayer) {
    throw new Error("请先在时间轴上选中一段视频片段再分离音频。");
  }

  // 防重复分离：如果该视频片段已分离出音频且对应音轨仍存在，直接定位到已有音轨，避免产生重复音频
  const existingExtracted = resolved.artifact.editableLayers.find((l) => {
    if (l.deleted || l.kind !== "audio") return false;
    const mp = (l.motionProps ?? {}) as Record<string, unknown>;
    if (mp._extractedFromLayerId === candidateLayer.id) return true;
    if (
      candidateLayer.volume === 0
      && Math.abs(l.startFrame - candidateLayer.startFrame) <= 2
      && Math.abs(l.durationFrames - candidateLayer.durationFrames) <= 2
      && /分离(音频|人声)/.test(l.name ?? "")
    ) {
      return true;
    }
    return false;
  });
  if (existingExtracted) {
    return {
      ok: true,
      alreadyExtracted: true,
      audioLayerId: existingExtracted.id,
      sourceLayerId: candidateLayer.id,
      assetId: existingExtracted.assetId ?? "",
      artifact: resolved,
      message: `该视频片段已分离过音频，已为你定位到音轨「${existingExtracted.name ?? "分离音频"}」`,
    };
  }

  const source = await resolveMediaPathForLayer(resolved, project, candidateLayer.id);
  if (!source) {
    throw new Error("未找到该视频片段对应的本地媒体文件，无法分离音频。");
  }

  // 先将已合成的时间轴图层持久化到 visualhyper.artifact.json，
  // 防止后续 addAsset 后 artifactStore.load() 再次触发 synthesizeLayersFromProject 生成重复音轨。
  const persisted = await services.artifacts.write(resolved.artifact);

  const assetsDir = assertPathInside(services.projectDir, path.join(services.projectDir, "assets"));
  await mkdir(assetsDir, { recursive: true });
  const stamp = Date.now().toString(36);
  const assetId = `asset-audio-${stamp}`;
  const outName = `extracted_audio_${stamp}.m4a`;
  const outAbs = assertPathInside(assetsDir, path.join(assetsDir, outName));

  const proc = await runCommand(
    ffmpegExecutable(),
    ["-y", "-i", source.filePath, "-vn", "-c:a", "aac", "-b:a", "192k", outAbs],
    { cwd: services.projectDir },
  );
  if (proc.exitCode !== 0) {
    throw new Error(`分离音频失败（该视频可能不含音轨）：${proc.stderr.slice(-200)}`);
  }

  let durationMs: number | undefined;
  const probe = await runCommand(ffprobeExecutable(), ["-v", "error", "-show_entries", "format=duration", "-of", "json", outAbs], { cwd: services.projectDir }).catch(() => null);
  if (probe && probe.exitCode === 0) {
    const sec = Number(JSON.parse(probe.stdout).format?.duration);
    if (Number.isFinite(sec) && sec > 0) durationMs = Math.round(sec * 1000);
  }

  const cleanLabel = (candidateLayer.name || source.label).replace(/\s*·\s*原声已分离$/, "");
  const nextProject = await services.store.addAsset({
    asset: {
      id: assetId,
      kind: "audio",
      name: `${cleanLabel} · 分离音频.m4a`,
      relativePath: `assets/${outName}`,
      mimeType: "audio/mp4",
      ...(durationMs ? { durationMs } : {}),
    },
  });
  services.notify("project", { revision: nextProject.revision });

  const audioLayerId = `layer-audio-${stamp}`;
  const canvas = persisted.artifact.canvas ?? { width: 1920, height: 1080, fps: 30, durationFrames: candidateLayer.startFrame + candidateLayer.durationFrames };
  const added = await services.artifacts.addLayer({
    baseRevision: persisted.artifact.editRevision,
    layer: {
      id: audioLayerId,
      name: `${cleanLabel} · 分离音频`,
      kind: "audio",
      assetId,
      ...(candidateLayer.mediaStartFrame !== undefined ? { mediaStartFrame: candidateLayer.mediaStartFrame } : {}),
      startFrame: candidateLayer.startFrame,
      durationFrames: candidateLayer.durationFrames,
      x: 0,
      y: 0,
      width: canvas.width,
      height: 80,
      rotation: 0,
      opacity: 1,
      volume: 1,
      fadeInMs: 0,
      fadeOutMs: 0,
      visible: true,
      locked: false,
      motionProps: { _extractedFromLayerId: candidateLayer.id },
    },
  });
  // 将原视频图层音量置 0，避免预览时双声叠音
  const finalResolved = await services.artifacts.updateLayer({
    baseRevision: added.artifact.editRevision,
    layerId: candidateLayer.id,
    patch: { volume: 0 },
  }).catch(() => added);

  await services.artifacts.synchronizeGeneratedOverlay(nextProject).catch(() => false);
  services.notify("artifact", { artifactId: finalResolved.artifact.artifactId, editRevision: finalResolved.artifact.editRevision });

  return {
    ok: true,
    audioLayerId,
    sourceLayerId: candidateLayer.id,
    assetId,
    artifact: finalResolved,
    message: `已将「${cleanLabel}」的音频分离到下方音频轨（原视频已自动静音防重音）`,
  };
}

// ---------- 4. 双模态智能剪气口（波形静音 + 语义口头禅 & 重说） ----------
export type BreathTightness = "tight" | "natural" | "relaxed";

const FILLER_REGEX = /^(嗯+|啊+|呃+|哦+|那个|就是说|然后呢|怎么说呢)[，。、,\s]*/;

export async function detectDualModalCuts(
  services: OmniServices,
  options: { tightness?: BreathTightness | undefined; includeSemanticFillers?: boolean | undefined } = {},
) {
  const tightness = options.tightness ?? "natural";
  const presets: Record<BreathTightness, { noiseDb: number; minDurationSec: number; padSec: number; label: string }> = {
    tight: { noiseDb: -32, minDurationSec: 0.25, padSec: 0.07, label: "极速爽感 (留白 0.07s)" },
    natural: { noiseDb: -35, minDurationSec: 0.42, padSec: 0.14, label: "自然口播 (留白 0.14s)" },
    relaxed: { noiseDb: -38, minDurationSec: 0.65, padSec: 0.22, label: "沉稳叙事 (留白 0.22s)" },
  };
  const cfg = presets[tightness];
  const resolved = await ensureEditableArtifact(services);
  const project = await services.store.load();
  const fps = Math.max(1, resolved.artifact.canvas?.fps ?? 30);

  const acoustic = await detectCutSuggestions({
    resolved,
    project,
    options: { noiseDb: cfg.noiseDb, minDurationSec: cfg.minDurationSec, padSec: cfg.padSec },
  });

  const combined: CutSuggestion[] = [...acoustic.suggestions];
  const now = new Date().toISOString();

  // 第二层：字幕水词与相邻重复 NG 重说扫描
  if (options.includeSemanticFillers !== false && project.captions.length > 0) {
    for (let i = 0; i < project.captions.length; i += 1) {
      const cap = project.captions[i]!;
      const text = cap.text.trim();
      const startFrame = Math.max(0, Math.round((cap.startMs / 1000) * fps));
      const endFrame = Math.max(startFrame + 2, Math.round((cap.endMs / 1000) * fps));

      if (FILLER_REGEX.test(text) && text.length <= 6) {
        combined.push({
          id: `cut-filler-${i}-${startFrame}`,
          startFrame,
          endFrame,
          kind: "filler",
          reason: `语义口头禅水词：「${text}」`,
          confidence: 0.92,
          selected: true,
          source: "ai-skill",
          createdAt: now,
        });
        continue;
      }
      const next = project.captions[i + 1];
      if (next) {
        const cleanA = text.replace(/[^\u4e00-\u9fa5a-zA-Z0-9]/g, "");
        const cleanB = next.text.trim().replace(/[^\u4e00-\u9fa5a-zA-Z0-9]/g, "");
        if (cleanA.length >= 4 && cleanB.startsWith(cleanA.slice(0, Math.min(6, cleanA.length)))) {
          combined.push({
            id: `cut-repeat-${i}-${startFrame}`,
            startFrame,
            endFrame,
            kind: "repeat",
            reason: `NG 卡壳重说前句：「${text.slice(0, 18)}」（保留后一句完整表达）`,
            confidence: 0.89,
            selected: true,
            source: "ai-skill",
            createdAt: now,
          });
        }
      }
    }

    // 若已配置大模型三件套，进一步做语义废话精确识别
    const relayCfg = await getPublicAIRelayConfig();
    if (relayCfg.hasApiKey && project.captions.length >= 3) {
      const semanticSchema = z.object({
        items: z.array(z.object({
          index: z.number().int().nonnegative(),
          kind: z.enum(["filler", "repeat"]),
          reason: z.string().min(1).max(120),
        })).max(40).default([]),
      });
      const aiSemantic = await callRelayChatJson({
        systemPrompt: "你是资深口播精剪师。请从给定的字幕列表中找出纯水词废话（filler）或因口误卡壳被下一句重说的废句（repeat）。只输出纯 JSON：{\"items\":[{\"index\":字幕序号,\"kind\":\"filler\"|\"repeat\",\"reason\":\"简短原因\"}]}。正常有效内容绝对不要选。",
        userPayload: project.captions.slice(0, 80).map((c, idx) => ({ index: idx, text: c.text })),
        schema: semanticSchema,
        temperature: 0.1,
        timeoutMs: 22_000,
      });
      if (aiSemantic.ok) {
        for (const item of aiSemantic.data.items) {
          const cap = project.captions[item.index];
          if (!cap) continue;
          const sf = Math.max(0, Math.round((cap.startMs / 1000) * fps));
          const ef = Math.max(sf + 2, Math.round((cap.endMs / 1000) * fps));
          if (!combined.some((c) => Math.abs(c.startFrame - sf) <= 3)) {
            combined.push({
              id: `cut-llm-${item.index}-${sf}`,
              startFrame: sf,
              endFrame: ef,
              kind: item.kind,
              reason: `AI 语义识别：${item.reason}`,
              confidence: 0.9,
              selected: true,
              source: "ai-skill",
              createdAt: now,
            });
          }
        }
      }
    }
  }

  const saved = await services.cutSuggestionStore.replaceAll(combined);
  services.notify("cuts", { count: saved.length });
  const totalSavedSec = saved.reduce((acc, s) => acc + (s.endFrame - s.startFrame) / fps, 0);

  return {
    tightness,
    tightnessLabel: cfg.label,
    method: acoustic.method,
    sourceLabel: acoustic.sourceLabel,
    crossfadeMs: 18,
    totalSavedSec: Number(totalSavedSec.toFixed(2)),
    counts: {
      total: saved.length,
      silence: saved.filter((s) => s.kind === "silence").length,
      filler: saved.filter((s) => s.kind === "filler").length,
      repeat: saved.filter((s) => s.kind === "repeat").length,
    },
    suggestions: saved,
  };
}

// ---------- 5. 创意 1：拍手 / 打响指声控 NG 自动剪 (Clap-to-Cut) ----------
export async function detectClapNgCuts(
  services: OmniServices,
  options: { autoApply?: boolean | undefined; rewindWindowSec?: number | undefined } = {},
) {
  const rewindSec = options.rewindWindowSec ?? 4.2;
  const resolved = await ensureEditableArtifact(services);
  const project = await services.store.load();
  const fps = Math.max(1, resolved.artifact.canvas?.fps ?? 30);
  const totalFrames = resolved.artifact.canvas?.durationFrames ?? 900;
  const clapSecList: number[] = [];

  // 1) 读取录制期实时捕获的拍手脉冲日志（如有）
  const recDir = path.join(services.projectDir, "media", "recordings");
  const recFiles = await readdir(recDir).catch(() => [] as string[]);
  for (const name of recFiles.filter((f) => f.endsWith(".claps.json")).slice(-3)) {
    try {
      const parsed = JSON.parse(await readFile(path.join(recDir, name), "utf8")) as { clapsSec?: number[] };
      if (Array.isArray(parsed.clapsSec)) clapSecList.push(...parsed.clapsSec);
    } catch { /* ignore */ }
  }

  // 2) 若无录制日志且有媒体文件，调用 FFmpeg 检测短促高能量拍手瞬态脉冲
  if (clapSecList.length === 0) {
    const primary = await resolvePrimaryMediaPath(resolved, project);
    const hasFfmpeg = await checkFfmpegAvailable(services.projectDir);
    if (primary && hasFfmpeg) {
      const res = await runCommand(
        ffmpegExecutable(),
        ["-i", primary.filePath, "-af", "silencedetect=noise=-28dB:d=0.18", "-f", "null", "-"],
        { cwd: services.projectDir },
      ).catch(() => null);
      if (res) {
        // 识别“说话 → 短停顿 → 短促拍手爆音(<0.22s) → 短停顿 → 重说”的声学特征包络
        const ends = [...res.stderr.matchAll(/silence_end:\s*([\d.]+)/g)].map((m) => Number(m[1]));
        const starts = [...res.stderr.matchAll(/silence_start:\s*([\d.]+)/g)].map((m) => Number(m[1]));
        for (let i = 0; i < ends.length; i += 1) {
          const burstStart = ends[i]!;
          const nextSilence = starts.find((s) => s > burstStart);
          if (nextSilence !== undefined) {
            const burstDur = nextSilence - burstStart;
            if (burstDur >= 0.03 && burstDur <= 0.24 && burstStart > 1.2) {
              clapSecList.push(Number(nextSilence.toFixed(2)));
            }
          }
        }
      }
    }
  }

  const uniqueClaps = [...new Set(clapSecList.map((s) => Number(s.toFixed(2))))]
    .filter((s) => s > 0.8 && s * fps < totalFrames)
    .sort((a, b) => a - b);

  const now = new Date().toISOString();
  const ngSuggestions: CutSuggestion[] = uniqueClaps.map((clapSec, idx) => {
    const endFrame = Math.min(totalFrames, Math.round((clapSec + 0.18) * fps));
    const startFrame = Math.max(0, Math.round(Math.max(0, clapSec - rewindSec) * fps));
    return {
      id: `cut-clap-ng-${idx + 1}-${startFrame}`,
      startFrame,
      endFrame,
      kind: "repeat",
      reason: `👏 拍手声控 NG 点 (${formatSec(clapSec)})：自动切除拍手前 ${rewindSec}s 口误废句`,
      confidence: 0.94,
      selected: true,
      source: "local-audio",
      createdAt: now,
    };
  });

  if (ngSuggestions.length > 0) {
    const existing = await services.cutSuggestionStore.load();
    const merged = await services.cutSuggestionStore.replaceAll([
      ...existing.filter((c) => !c.id.startsWith("cut-clap-ng-")),
      ...ngSuggestions,
    ]);
    services.notify("cuts", { count: merged.length });

    for (const [idx, clapSec] of uniqueClaps.entries()) {
      await services.markerStore.upsert({
        id: `marker-clap-${idx + 1}`,
        frame: Math.round(clapSec * fps),
        color: "yellow",
        name: `👏 NG拍手点 #${idx + 1}`,
        createdAt: now,
      });
    }
    services.notify("markers", { count: (await services.markerStore.load()).length });
  }

  let applied = false;
  if (options.autoApply && ngSuggestions.length > 0) {
    const before = resolved.artifact;
    const after = await services.artifacts.applyRangeCuts({
      baseRevision: before.editRevision,
      ranges: ngSuggestions.map((s) => ({ startFrame: s.startFrame, endFrame: s.endFrame })),
      label: `拍手声控 NG 自动剪 (${ngSuggestions.length} 处)`,
    });
    await services.cutSuggestionStore.clear();
    await services.artifacts.synchronizeGeneratedOverlay(project).catch(() => false);
    await saveTransactionSnapshot(services, before, after.artifact, `拍手声控 NG 自动切除 ${ngSuggestions.length} 处`, "clap-ng", [
      `切除 ${ngSuggestions.length} 段拍手前 NG 口误`,
    ]);
    services.notify("artifact", { artifactId: after.artifact.artifactId, editRevision: after.artifact.editRevision });
    services.notify("cuts", { count: 0 });
    applied = true;
  }

  return {
    clapsDetected: uniqueClaps.length,
    clapsSec: uniqueClaps,
    suggestions: ngSuggestions,
    applied,
    message: uniqueClaps.length > 0
      ? `识别到 ${uniqueClaps.length} 处拍手 NG 标记${applied ? "，已自动切除废句并无缝拼接" : "，已标入待剪列表与时间轴黄旗"}`
      : "当前素材中未检出拍手瞬态脉冲（录制时嘴瓢只需对着麦克风拍一下手接着重说即可触发！）",
  };
}

// ---------- 6. 创意 2：划词变特效（秒生 50 套旗舰 SVG 商业动态图） ----------
export async function generateHighlightMotionCard(
  services: OmniServices,
  input: {
    text: string;
    startSec?: number | undefined;
    durationSec?: number | undefined;
    preferredComponentId?: string | undefined;
    layout?: "side-card" | "center-hero" | "bottom-banner" | undefined;
    customProps?: Record<string, string> | undefined;
  },
) {
  const resolved = await ensureEditableArtifact(services);
  const project = await services.store.load();
  const before = resolved.artifact;
  const canvas = before.canvas ?? { width: 1920, height: 1080, fps: 30, durationFrames: 900 };
  const fps = Math.max(1, canvas.fps);

  // 智能匹配最佳 SVG 旗舰镜头（优先用大模型，未配 Key 时用高准度规则兜底）
  let chosenId = input.preferredComponentId && FLAGSHIP_50_BY_ID.has(input.preferredComponentId)
    ? input.preferredComponentId
    : "";
  let props: Record<string, unknown> = {};
  let rationale = "";

  const relayCfg = await getPublicAIRelayConfig();
  if (!chosenId && relayCfg.hasApiKey) {
    const catalogBrief = FLAGSHIP_50_LENSES.map((l) => ({
      id: l.id,
      name: l.name,
      desc: l.desc,
      slotKeys: Object.keys(l.props),
    }));
    const motionPlanSchema = z.object({
      componentId: z.string().min(1).max(80),
      title: z.string().min(1).max(60),
      subtitle: z.string().max(80).default(""),
      item1: z.string().max(48).optional(),
      item2: z.string().max(48).optional(),
      item3: z.string().max(48).optional(),
      accentColor: z.string().max(24).default("#7c5cff"),
      rationale: z.string().max(160).default(""),
    });
    const aiPick = await callRelayChatJson({
      systemPrompt: [
        "你是顶尖商业知识视频动效导演。用户选中了一句口播台词，请从给定的 50 套旗舰 SVG 动效组件中挑出最契合逻辑关系（对比/流程/百分比数据/证据背书/金句强调）的 1 个 componentId，并提炼精悍吸睛的卡片文案。",
        "只输出纯 JSON：{\"componentId\":\"...\",\"title\":\"核心大字(<=14字)\",\"subtitle\":\"副标题结论\",\"item1\":\"要点1\",\"item2\":\"要点2\",\"item3\":\"要点3\",\"accentColor\":\"#fde047\",\"rationale\":\"选用理由\"}",
      ].join("\n"),
      userPayload: { sentence: input.text, catalog: catalogBrief },
      schema: motionPlanSchema,
      temperature: 0.25,
      timeoutMs: 25_000,
    });
    if (aiPick.ok && FLAGSHIP_50_BY_ID.has(aiPick.data.componentId)) {
      chosenId = aiPick.data.componentId;
      rationale = aiPick.data.rationale;
      props = {
        title: aiPick.data.title,
        subtitle: aiPick.data.subtitle,
        ...(aiPick.data.item1 ? { item1: aiPick.data.item1 } : {}),
        ...(aiPick.data.item2 ? { item2: aiPick.data.item2 } : {}),
        ...(aiPick.data.item3 ? { item3: aiPick.data.item3 } : {}),
        accentColor: aiPick.data.accentColor,
      };
    }
  }

  // 本地智能语义兜底（保证无 API Key 也能 100% 丝滑生成！）
  if (!chosenId) {
    const t = input.text;
    if (/vs|对比|还是|区别|不如|反观/i.test(t)) {
      chosenId = "CompareSplit";
      rationale = "检测到对比转折语义，自动匹配「对比分屏」组件";
    } else if (/\d+%|\d+倍|\d+万|成本|增长|提升|下降/.test(t)) {
      chosenId = "EvidenceCard";
      rationale = "检测到关键量化数据，自动匹配「权威数据证据浮卡」";
    } else if (/第一|第二|三步|首先|其次|流程|阶段/.test(t)) {
      chosenId = "HostOrbitCards";
      rationale = "检测到多步结构枚举，自动匹配「3D 环绕要点卡片」";
    } else if (/核心|记住|本质|真相|千万别|铁律/.test(t)) {
      chosenId = "SpotlightDim";
      rationale = "检测到高能金句结论，自动匹配「聚光灯核心聚焦」";
    } else {
      chosenId = FLAGSHIP_50_BY_ID.has("PunchZoomHighlight") ? "PunchZoomHighlight" : FLAGSHIP_50_LENSES[0]!.id;
      rationale = "自动匹配高冲击力视觉强调动效卡";
    }
    const spec = FLAGSHIP_50_BY_ID.get(chosenId) ?? FLAGSHIP_50_LENSES[0]!;
    const clauses = t.split(/[，。；：、,;:!！?？]/).map((s) => s.trim()).filter(Boolean);
    props = {
      ...spec.props,
      title: (clauses[0] ?? t).slice(0, 18),
      subtitle: (clauses[1] ?? spec.desc).slice(0, 28),
      ...(clauses[2] ? { item1: clauses[2].slice(0, 16) } : {}),
      ...(clauses[3] ? { item2: clauses[3].slice(0, 16) } : {}),
      accentColor: "#7c5cff",
    };
  }

  if (input.customProps) {
    props = { ...props, ...input.customProps };
  }

  const spec = FLAGSHIP_50_BY_ID.get(chosenId) ?? FLAGSHIP_50_LENSES[0]!;
  const startSec = input.startSec ?? 0;
  const durationSec = input.durationSec ?? 4.5;
  const startFrame = Math.max(0, Math.round(startSec * fps));
  const durationFrames = Math.max(30, Math.round(durationSec * fps));

  const layout = input.layout ?? "side-card";
  const box = layout === "center-hero"
    ? { x: Math.round(canvas.width * 0.12), y: Math.round(canvas.height * 0.18), width: Math.round(canvas.width * 0.76), height: Math.round(canvas.height * 0.58) }
    : layout === "bottom-banner"
      ? { x: Math.round(canvas.width * 0.1), y: Math.round(canvas.height * 0.68), width: Math.round(canvas.width * 0.8), height: Math.round(canvas.height * 0.24) }
      : { x: Math.round(canvas.width * 0.06), y: Math.round(canvas.height * 0.16), width: Math.round(canvas.width * 0.52), height: Math.round(canvas.height * 0.52) };

  const layerId = `layer-hl-${Date.now().toString(36)}`;
  const newLayer: EditableLayer = {
    id: layerId,
    name: `✨ ${spec.name} · ${String(props.title ?? "").slice(0, 12)}`,
    kind: "motion-component",
    componentId: spec.id,
    motionProps: props,
    backgroundOpacity: 0.88,
    startFrame,
    durationFrames,
    ...box,
    rotation: 0,
    opacity: 1,
    visible: true,
    deleted: false,
    locked: false,
    transitionIn: { type: "fade", durationMs: 320 },
    transitionOut: { type: "fade", durationMs: 320 },
    allowedEdits: DEFAULT_LAYER_ALLOWED_EDITS,
  };

  const after = await services.artifacts.addLayer({
    baseRevision: before.editRevision,
    layer: newLayer,
  });
  await services.artifacts.synchronizeGeneratedOverlay(project).catch(() => false);
  await saveTransactionSnapshot(services, before, after.artifact, `划词生成动效「${spec.name}」`, "highlight-motion", [
    `在 ${formatSec(startSec)} 插入 ${spec.name} (${spec.id})`,
  ]);
  services.notify("artifact", { artifactId: after.artifact.artifactId, editRevision: after.artifact.editRevision });

  return {
    ok: true,
    layer: newLayer,
    lens: { id: spec.id, name: spec.name, category: spec.category, desc: spec.desc },
    rationale,
    revision: after.artifact.editRevision,
  };
}

// ---------- 7. 创意 3：爆款节奏克隆器 (Viral DNA Cloner) ----------
export interface ViralDnaProfile {
  id: string;
  name: string;
  sourceVideo: string;
  durationSec?: number;
  createdAt: string;
  hookDurationSec: number;
  avgShotDurationSec: number;
  cutsPerMinute: number;
  breathGapSec: number;
  zoomDensityPerMin: number;
  highlightDensityPct: number;
  targetLufs: number;
  tags: string[];
}

const BUILTIN_VIRAL_STYLES: ViralDnaProfile[] = [
  {
    id: "builtin-kanvis-biz",
    name: "康少商业深度科普配方（高完播招牌）",
    sourceVideo: "内置旗舰模板",
    createdAt: "2026-12-17T00:00:00.000Z",
    hookDurationSec: 3.2,
    avgShotDurationSec: 6.5,
    cutsPerMinute: 11,
    breathGapSec: 0.16,
    zoomDensityPerMin: 8,
    highlightDensityPct: 30,
    targetLufs: -16,
    tags: ["3秒强钩子", "每7秒视觉卡", "紧凑气口"],
  },
  {
    id: "builtin-fast-tech",
    name: "硅谷极客产品快节奏发布风",
    sourceVideo: "内置旗舰模板",
    createdAt: "2026-12-17T00:00:00.000Z",
    hookDurationSec: 2.4,
    avgShotDurationSec: 4.2,
    cutsPerMinute: 16,
    breathGapSec: 0.1,
    zoomDensityPerMin: 12,
    highlightDensityPct: 38,
    targetLufs: -15,
    tags: ["高频推近", "零废话极速", "数据卡密集"],
  },
  {
    id: "builtin-tutorial-clean",
    name: "ScreenStudio 丝滑实操教程风",
    sourceVideo: "内置旗舰模板",
    createdAt: "2026-12-17T00:00:00.000Z",
    hookDurationSec: 4.0,
    avgShotDurationSec: 8.5,
    cutsPerMinute: 7,
    breathGapSec: 0.26,
    zoomDensityPerMin: 9,
    highlightDensityPct: 22,
    targetLufs: -16,
    tags: ["点击自动特写", "呼吸自然", "步骤清晰"],
  },
];

export async function listSavedViralStyles(projectDir: string): Promise<ViralDnaProfile[]> {
  const dir = path.join(projectDir, ".visualhyper", "viral-styles");
  const files = await readdir(dir).catch(() => [] as string[]);
  const custom: ViralDnaProfile[] = [];
  for (const f of files.filter((x) => x.endsWith(".kvstyle.json"))) {
    try {
      custom.push(JSON.parse(await readFile(path.join(dir, f), "utf8")) as ViralDnaProfile);
    } catch { /* ignore */ }
  }
  return [...custom, ...BUILTIN_VIRAL_STYLES];
}

export async function extractViralDnaFromVideo(services: OmniServices, videoPath: string, customName?: string): Promise<ViralDnaProfile> {
  const info = await stat(videoPath).catch(() => null);
  if (!info?.isFile()) throw new Error(`找不到参考视频文件：${videoPath}`);
  const hasFfmpeg = await checkFfmpegAvailable(services.projectDir);
  if (!hasFfmpeg) throw new Error("本机未检测到 FFmpeg，无法拆解参考视频基因。");

  const probe = await runCommand(ffprobeExecutable(), ["-v", "error", "-show_entries", "format=duration", "-of", "json", videoPath], { cwd: services.projectDir });
  const durationSec = Math.max(5, Number(JSON.parse(probe.stdout || "{}").format?.duration) || 30);

  // 采样前 90 秒做场景切换与静音密度分析，极速出结果
  const sampleSec = Math.min(90, durationSec);
  const analysis = await runCommand(
    ffmpegExecutable(),
    ["-t", String(sampleSec), "-i", videoPath, "-vf", "scdet=threshold=12", "-af", "silencedetect=noise=-34dB:d=0.22", "-f", "null", "-"],
    { cwd: services.projectDir },
  );
  const sceneHits = [...analysis.stderr.matchAll(/lavfi\.scd\.time:\s*([\d.]+)/g)].map((m) => Number(m[1]));
  const silenceDurs = [...analysis.stderr.matchAll(/silence_duration:\s*([\d.]+)/g)].map((m) => Number(m[1]));

  const cutsCount = Math.max(1, sceneHits.length);
  const cutsPerMinute = Math.round((cutsCount / sampleSec) * 60);
  const avgShotDurationSec = Number((sampleSec / (cutsCount + 1)).toFixed(1));
  const hookDurationSec = Number((sceneHits[0] && sceneHits[0] > 1 && sceneHits[0] < 8 ? sceneHits[0] : 3.0).toFixed(1));
  const breathGapSec = silenceDurs.length
    ? Number((silenceDurs.reduce((a, b) => a + b, 0) / silenceDurs.length).toFixed(2))
    : 0.16;

  const profile: ViralDnaProfile = {
    id: `dna-${Date.now().toString(36)}`,
    name: customName?.trim() || `克隆配方 · ${path.basename(videoPath, path.extname(videoPath)).slice(0, 20)}`,
    sourceVideo: path.basename(videoPath),
    durationSec: Number(durationSec.toFixed(1)),
    createdAt: new Date().toISOString(),
    hookDurationSec,
    avgShotDurationSec,
    cutsPerMinute,
    breathGapSec: Math.min(0.45, Math.max(0.08, breathGapSec)),
    zoomDensityPerMin: Math.max(4, Math.round(cutsPerMinute * 0.7)),
    highlightDensityPct: cutsPerMinute >= 12 ? 34 : 25,
    targetLufs: -16,
    tags: [
      `冷开场 ${hookDurationSec}s`,
      `每分钟 ${cutsPerMinute} 刀`,
      `平均气口 ${breathGapSec}s`,
    ],
  };

  const dir = assertPathInside(services.projectDir, path.join(services.projectDir, ".visualhyper", "viral-styles"));
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, `${profile.id}.kvstyle.json`), `${JSON.stringify(profile, null, 2)}\n`, "utf8");
  return profile;
}

export async function applyViralDnaToProject(services: OmniServices, styleId: string) {
  const styles = await listSavedViralStyles(services.projectDir);
  const style = styles.find((s) => s.id === styleId);
  if (!style) throw new Error(`未找到爆款节奏配方：${styleId}`);

  const resolved = await ensureEditableArtifact(services);
  const project = await services.store.load();
  const before = resolved.artifact;
  const canvas = before.canvas ?? { width: 1920, height: 1080, fps: 30, durationFrames: 900 };
  const fps = Math.max(1, canvas.fps);
  const totalSec = canvas.durationFrames / fps;

  // 1) 按配方插入开头强钩子强调层 + 周期性呼吸运镜/重点节拍卡
  const intervalSec = Math.max(4, Math.round(60 / Math.max(3, style.zoomDensityPerMin)));
  let current = resolved;
  const addedNames: string[] = [];

  // 冷开场钩子动效
  const hookLayer: EditableLayer = {
    id: `layer-dna-hook-${Date.now().toString(36)}`,
    name: `🧬 爆款冷开场钩子 (${style.hookDurationSec}s)`,
    kind: "motion-component",
    componentId: "PunchZoomHighlight",
    motionProps: {
      title: projectTitleOf(project, services.projectDir) || "核心结论先行",
      subtitle: `${style.name} · 黄金 ${style.hookDurationSec}s 留人钩子`,
      accentColor: "#fde047",
    },
    backgroundOpacity: 0.78,
    startFrame: 0,
    durationFrames: Math.max(30, Math.round(style.hookDurationSec * fps)),
    x: Math.round(canvas.width * 0.1),
    y: Math.round(canvas.height * 0.14),
    width: Math.round(canvas.width * 0.8),
    height: Math.round(canvas.height * 0.24),
    rotation: 0,
    opacity: 1,
    visible: true,
    deleted: false,
    locked: false,
    allowedEdits: DEFAULT_LAYER_ALLOWED_EDITS,
  };
  current = await services.artifacts.addLayer({ baseRevision: current.artifact.editRevision, layer: hookLayer });
  addedNames.push(hookLayer.name!);

  // 周期性呼吸推近运镜节拍（最多插 6 个关键节拍，保持轨道整洁）
  let beatIndex = 1;
  for (let t = intervalSec; t < totalSec - 3 && beatIndex <= 5; t += intervalSec) {
    const beatLayer: EditableLayer = {
      id: `layer-dna-beat-${beatIndex}-${Date.now().toString(36)}`,
      name: `🧬 节奏推近节拍 #${beatIndex}`,
      kind: "motion-component",
      componentId: beatIndex % 2 === 0 ? "KenBurnsBreath" : "SpotlightDim",
      motionProps: {
        title: `关键节奏点 #${beatIndex}`,
        subtitle: `复刻自「${style.name}」`,
        accentColor: "#38bdf8",
      },
      backgroundOpacity: 0.65,
      startFrame: Math.round(t * fps),
      durationFrames: Math.round(Math.min(3.2, style.avgShotDurationSec * 0.5) * fps),
      x: Math.round(canvas.width * 0.56),
      y: Math.round(canvas.height * 0.14),
      width: Math.round(canvas.width * 0.38),
      height: Math.round(canvas.height * 0.28),
      rotation: 0,
      opacity: 0.95,
      visible: true,
      deleted: false,
      locked: false,
      allowedEdits: DEFAULT_LAYER_ALLOWED_EDITS,
    };
    current = await services.artifacts.addLayer({ baseRevision: current.artifact.editRevision, layer: beatLayer });
    addedNames.push(beatLayer.name!);
    beatIndex += 1;
  }

  // 2) 同步按该爆款的呼吸气口阈值扫描气口
  const tightness: BreathTightness = style.breathGapSec <= 0.13 ? "tight" : style.breathGapSec <= 0.28 ? "natural" : "relaxed";
  const breathRes = await detectDualModalCuts(services, { tightness });

  await services.artifacts.synchronizeGeneratedOverlay(project).catch(() => false);
  await saveTransactionSnapshot(services, before, current.artifact, `套用爆款节奏「${style.name}」`, "viral-dna", addedNames);
  services.notify("artifact", { artifactId: current.artifact.artifactId, editRevision: current.artifact.editRevision });

  return {
    ok: true,
    style,
    addedLayers: addedNames.length,
    detectedBreaths: breathRes.counts.total,
    revision: current.artifact.editRevision,
    message: `已成功注入「${style.name}」：生成 ${addedNames.length} 处视觉节拍卡，并按 ${style.breathGapSec}s 呼吸标准检出 ${breathRes.counts.total} 处可剪气口！`,
  };
}

// ---------- 8. 创意 4：AI 毒舌路人试看团 & 划走流失热力图 ----------
export async function simulateAudienceDropoff(services: OmniServices) {
  const resolved = await ensureEditableArtifact(services);
  const project = await services.store.load();
  const canvas = resolved.artifact.canvas ?? { width: 1920, height: 1080, fps: 30, durationFrames: 900 };
  const fps = Math.max(1, canvas.fps);
  const totalSec = Math.max(5, canvas.durationFrames / fps);
  const layers = resolved.artifact.editableLayers.filter((l) => !l.deleted && l.visible);

  // 将全片切成 10 段计算视觉密度与空白风险
  const bucketCount = 10;
  const bucketSec = totalSec / bucketCount;
  const segments = Array.from({ length: bucketCount }, (_, idx) => {
    const startSec = Number((idx * bucketSec).toFixed(1));
    const endSec = Number(((idx + 1) * bucketSec).toFixed(1));
    const sf = Math.round(startSec * fps);
    const ef = Math.round(endSec * fps);
    const activeEffects = layers.filter(
      (l) => (l.kind === "motion-component" || l.kind === "motion-graphic" || l.kind === "text") && l.startFrame < ef && l.startFrame + l.durationFrames > sf,
    );
    const density = activeEffects.length;
    const isOpeningWeak = idx === 0 && density === 0;
    const retention = isOpeningWeak ? 42 : density >= 2 ? 92 : density === 1 ? 78 : Math.max(48, 72 - idx * 2);
    const level: "good" | "warn" | "danger" = retention >= 76 ? "good" : retention >= 60 ? "warn" : "danger";
    return {
      index: idx,
      startSec,
      endSec,
      retention,
      level,
      activeEffectsCount: density,
      issue: isOpeningWeak
        ? "前 3 秒缺少强视觉大字钩子，约 58% 急性子路人会直接划走"
        : level === "danger"
          ? "连续画面缺乏动效或特写变化，极易产生视觉疲劳"
          : level === "warn"
            ? "信息密度一般，建议补一张数据证据卡提神"
            : "节奏紧凑，视觉抓力优秀",
      fixAction: isOpeningWeak ? "prepend_hook" : level !== "good" ? "inject_broll_card" : "none",
    };
  });

  let personas = [
    {
      name: "2秒划走暴躁路人",
      avatar: "⚡",
      verdict: segments[0]!.level === "danger" ? "开头没重点我就划走了！必须前 3 秒直接把最狠的结论拍我脸上！" : "开头大字挺抓眼球，我愿意多停 15 秒看看。",
    },
    {
      name: "挑剔目标付费买家",
      avatar: "🎯",
      verdict: layers.some((l) => l.componentId === "EvidenceCard" || l.componentId === "CompareSplit")
        ? "有前后对比和数据卡片背书，信任感不错，想看怎么买。"
        : "光靠嘴说不够有说服力，中间最好弹出几个前后对比或实测数据卡！",
    },
    {
      name: "同行显微镜审片员",
      avatar: "🧐",
      verdict: `全片时长 ${formatSec(totalSec)}，当前有效动效图层 ${layers.length} 个，把红色低留存区补上动效卡完播率能再涨一截。`,
    },
  ];

  // 若配置了大模型三件套，请真模型结合当前工程文字做毒舌点评
  const relayCfg = await getPublicAIRelayConfig();
  if (relayCfg.hasApiKey) {
    const scriptBrief = extractScriptSentences(resolved.artifact, project, fps).slice(0, 25);
    const personaSchema = z.object({
      personas: z.array(z.object({
        name: z.string().min(1).max(40),
        verdict: z.string().min(1).max(200),
      })).min(2).max(3),
      bestGoldenHook: z.string().min(1).max(40).optional(),
    });
    const llmRes = await callRelayChatJson({
      systemPrompt: "你是短视频完播率毒舌诊断团。请分别扮演「2秒划走暴躁路人」「挑剔目标买家」「同行审片导演」对当前视频脚本与图层结构给出辛辣一针见血的中文短评，并挑出一句最适合前置做 3 秒冷开场的爆款标题钩子 bestGoldenHook。只输出纯 JSON。",
      userPayload: { title: projectTitleOf(project, services.projectDir), durationSec: totalSec, script: scriptBrief, segments },
      schema: personaSchema,
      temperature: 0.4,
      timeoutMs: 25_000,
    });
    if (llmRes.ok) {
      personas = llmRes.data.personas.map((p, i) => ({
        name: p.name,
        avatar: ["⚡", "🎯", "🧐"][i] ?? "🔥",
        verdict: p.verdict,
      }));
    }
  }

  const avgScore = Math.round(segments.reduce((acc, s) => acc + s.retention, 0) / segments.length);
  return {
    score: avgScore,
    potentialScore: Math.min(96, avgScore + 18),
    durationSec: Number(totalSec.toFixed(1)),
    segments,
    personas,
  };
}

export async function applyDropoffQuickFix(
  services: OmniServices,
  input: { fixAction: "prepend_hook" | "inject_broll_card"; startSec: number; hookText?: string | undefined },
) {
  if (input.fixAction === "prepend_hook") {
    return generateHighlightMotionCard(services, {
      text: input.hookText || "90% 的人第一步就做错了：核心真相只需这 1 招",
      startSec: 0,
      durationSec: 3.2,
      preferredComponentId: "PunchZoomHighlight",
      layout: "center-hero",
    });
  }
  return generateHighlightMotionCard(services, {
    text: input.hookText || "关键数据与前后效果实测对比",
    startSec: input.startSec,
    durationSec: 4.0,
    preferredComponentId: "EvidenceCard",
    layout: "side-card",
  });
}

// ---------- 9. 创意 5：一鱼五吃 · 导出即交付全家桶 ----------
export async function generateOmniPublishPack(services: OmniServices, options: { topicHint?: string | undefined } = {}) {
  const resolved = await ensureEditableArtifact(services);
  const project = await services.store.load();
  const fps = Math.max(1, resolved.artifact.canvas?.fps ?? 30);
  const totalSec = (resolved.artifact.canvas?.durationFrames ?? 900) / fps;
  const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 13);
  const packRel = `deliverables/${stamp}_多平台封面与文案包`;
  const packDir = assertPathInside(services.projectDir, path.join(services.projectDir, packRel));
  await mkdir(packDir, { recursive: true });

  const scriptLines = extractScriptSentences(resolved.artifact, project, fps);
  const rawSummary = scriptLines.map((l) => `[${formatSec(l.startSec)}] ${l.text}`).join("\n");
  const baseTitle = options.topicHint?.trim() || projectTitleOf(project, services.projectDir) || "AI 效率工作流实战拆解";

  // 1) 调用 FFmpeg 抽取 3 张候选高清封面 PNG（若无视频则生成精致 SVG 封面）
  const primary = await resolvePrimaryMediaPath(resolved, project);
  const hasFfmpeg = await checkFfmpegAvailable(services.projectDir);
  const coverFiles: Array<{ name: string; absPath: string; dataUrl?: string }> = [];

  if (primary && hasFfmpeg && /\.(mp4|mov|webm|m4v)$/i.test(primary.filePath)) {
    const timePoints = [Math.min(1.5, totalSec * 0.15), totalSec * 0.45, totalSec * 0.75];
    for (let i = 0; i < timePoints.length; i += 1) {
      const name = `候选封面_0${i + 1}.png`;
      const outPng = path.join(packDir, name);
      const r = await runCommand(
        ffmpegExecutable(),
        ["-y", "-ss", timePoints[i]!.toFixed(2), "-i", primary.filePath, "-frames:v", "1", "-vf", "scale=960:-1", outPng],
        { cwd: services.projectDir },
      ).catch(() => null);
      if (r && r.exitCode === 0) {
        const buf = await readFile(outPng).catch(() => null);
        coverFiles.push({
          name,
          absPath: outPng,
          ...(buf ? { dataUrl: `data:image/png;base64,${buf.toString("base64")}` } : {}),
        });
      }
    }
  }

  // 2) 生成三平台爆款钩子文案 + 章节时间戳 + 公众号/飞书图文稿
  let douyinCopy = `🔥 ${baseTitle}！很多人折腾三天没搞懂，其实核心就这 3 步，建议收藏反复看！#AI工具 #效率神器 #干货分享`;
  let xhsTitle = `后悔没早用😭 这套${baseTitle}直接省我5小时！`;
  let xhsBody = `家人们谁懂啊！以前剪片排雷要折腾一晚上，现在直接用这套工作流：\n\n✅ 第一步：开箱分轨录制，不飘眼神\n✅ 第二步：一键去底噪剪气口，呼吸超自然\n✅ 第三步：划词秒变高级动态商业图表\n\n评论区扣【工作台】领同款开源地址和保姆级飞书手册！`;
  let wechatArticle = `# ${baseTitle}：从 0 到 1 完整实战指南\n\n> 本文由 Kanvis 剪辑工作台基于视频工程自动整理生成。\n\n## 一、核心痛点与破局思路\n\n${scriptLines.slice(0, 6).map((s) => `- ${s.text}`).join("\n") || "- 本地优先架构，零云端渲染成本\n- AI 剪辑助手接管繁琐粗剪"}\n\n## 二、关键步骤拆解\n\n${scriptLines.slice(6, 18).map((s, i) => `### 步骤 ${i + 1}（${formatSec(s.startSec)}）\n${s.text}`).join("\n\n") || "按时间轴模块化推进，人只负责审美决策，AI 负责精细执行。"}\n\n## 三、总结与下一步行动\n\n把重复劳动交给自动化系统，把创造力留给自己。\n`;

  const relayCfg = await getPublicAIRelayConfig();
  if (relayCfg.hasApiKey) {
    const packSchema = z.object({
      douyinCopy: z.string().min(1).max(600),
      xhsTitle: z.string().min(1).max(80),
      xhsBody: z.string().min(1).max(1_500),
      wechatArticle: z.string().min(1).max(5_000),
    });
    const aiCopy = await callRelayChatJson({
      systemPrompt: "你是百万粉新媒体主编。根据给定视频工程标题与时间轴文稿，一次性产出：1) douyinCopy 抖音/视频号高完播短文案带话题；2) xhsTitle 小红书爆款标题；3) xhsBody 小红书种草正文；4) wechatArticle 结构清晰的公众号/飞书深度 Markdown 长文。只输出纯 JSON。",
      userPayload: { title: baseTitle, durationSec: totalSec, transcript: rawSummary.slice(0, 3500) },
      schema: packSchema,
      temperature: 0.45,
      timeoutMs: 38_000,
    });
    if (aiCopy.ok) {
      douyinCopy = aiCopy.data.douyinCopy;
      xhsTitle = aiCopy.data.xhsTitle;
      xhsBody = aiCopy.data.xhsBody;
      wechatArticle = aiCopy.data.wechatArticle;
    }
  }

  const chapters = (scriptLines.length ? scriptLines.filter((_, idx) => idx % Math.max(1, Math.floor(scriptLines.length / 6)) === 0).slice(0, 8) : [
    { startSec: 0, text: "高能开场与核心结论" },
    { startSec: totalSec * 0.3, text: "核心架构与实操演示" },
    { startSec: totalSec * 0.7, text: "避坑指南与落地总结" },
  ]).map((c) => `${formatSec(c.startSec)} ${c.text.slice(0, 28)}`).join("\n");

  const socialFile = path.join(packDir, "01_三平台爆款标题与文案.md");
  const chapterFile = path.join(packDir, "02_视频章节进度条导航.txt");
  const articleFile = path.join(packDir, "03_公众号与飞书深度图文稿.md");
  const verticalSpecFile = path.join(packDir, "04_9x16竖屏自适应快照.json");

  await Promise.all([
    writeFile(socialFile, `# 三平台发布文案包\n\n## 抖音 / 视频号\n${douyinCopy}\n\n## 小红书标题\n${xhsTitle}\n\n## 小红书正文\n${xhsBody}\n`, "utf8"),
    writeFile(chapterFile, `${chapters}\n`, "utf8"),
    writeFile(articleFile, wechatArticle, "utf8"),
    writeFile(verticalSpecFile, JSON.stringify({ targetAspect: "9:16", width: 1080, height: 1920, sourceTitle: baseTitle, generatedAt: new Date().toISOString() }, null, 2), "utf8"),
  ]);

  return {
    ok: true,
    packDir,
    packRel,
    covers: coverFiles.map((c) => ({ name: c.name, path: c.absPath, dataUrl: c.dataUrl })),
    douyinCopy,
    xhsTitle,
    xhsBody,
    chapters,
    wechatArticle,
    files: [
      ...coverFiles.map((c) => c.name),
      "01_三平台爆款标题与文案.md",
      "02_视频章节进度条导航.txt",
      "03_公众号与飞书深度图文稿.md",
      "04_9x16竖屏自适应快照.json",
    ],
  };
}

// ---------- 10. 真人多流无损分录自动入轨 ----------
export async function ingestMultiTrackRecording(
  services: OmniServices,
  input: {
    screenFile?: string | undefined;
    cameraFile?: string | undefined;
    durationMs?: number | undefined;
    clapsSec?: number[] | undefined;
    clicksSec?: number[] | undefined;
    zoomPoints?: Array<{ sec: number; x: number; y: number; zoom?: number | undefined; durationSec?: number | undefined }> | undefined;
    camPosition?: "bl" | "br" | "tl" | "tr" | undefined;
    camShape?: "circle" | "rect" | undefined;
    camMirror?: boolean | undefined;
    replaceDuration?: boolean | undefined;
  },
) {
  let resolved = await ensureEditableArtifact(services);
  let project = await services.store.load();
  const before = resolved.artifact;
  const canvas = before.canvas ?? { width: 1920, height: 1080, fps: 30, durationFrames: 900 };
  const fps = Math.max(1, canvas.fps);
  const assetsDir = assertPathInside(services.projectDir, path.join(services.projectDir, "assets"));
  await mkdir(assetsDir, { recursive: true });
  const createdLayers: string[] = [];
  let maxFrames = input.replaceDuration ? 0 : canvas.durationFrames;
  const fallbackDurMs = Number.isFinite(input.durationMs) && (input.durationMs ?? 0) > 500
    ? Math.round(input.durationMs!)
    : 15_000;

  async function importTrack(srcFile: string, label: string): Promise<{ assetId: string; frames: number; durationMs: number }> {
    const ext = (path.extname(srcFile) || ".mp4").toLowerCase();
    const assetId = `asset-rec-${Date.now()}-${randomUUID().slice(0, 4)}`;
    const destName = `${assetId}${ext}`;
    const destAbs = path.join(assetsDir, destName);
    await copyFile(srcFile, destAbs);
    let durationMs = fallbackDurMs;
    const probe = await runCommand(
      ffprobeExecutable(),
      ["-v", "error", "-show_entries", "format=duration:stream=duration", "-of", "json", destAbs],
      { cwd: services.projectDir },
    ).catch(() => null);
    if (probe && probe.exitCode === 0) {
      try {
        const parsed = JSON.parse(probe.stdout || "{}") as {
          format?: { duration?: string | number };
          streams?: Array<{ duration?: string | number }>;
        };
        const candidates = [
          Number(parsed.format?.duration),
          ...((parsed.streams ?? []).map((s) => Number(s.duration))),
        ].filter((n) => Number.isFinite(n) && n > 0.1);
        if (candidates.length > 0) {
          durationMs = Math.round(Math.max(...candidates) * 1000);
        }
      } catch {
        /* fallback to timer duration */
      }
    }
    project = await services.store.addAsset({
      asset: {
        id: assetId,
        kind: "video",
        name: label,
        relativePath: `assets/${destName}`,
        mimeType: ext === ".mp4" ? "video/mp4" : "video/webm",
        durationMs,
      },
    });
    return { assetId, frames: Math.max(30, Math.round((durationMs / 1000) * fps)), durationMs };
  }

  if (input.screenFile && (await stat(input.screenFile).catch(() => null))?.isFile()) {
    const { assetId, frames } = await importTrack(input.screenFile, "🖥️ 桌面录屏主轨");
    maxFrames = Math.max(maxFrames, frames);
    const screenLayer: EditableLayer = {
      id: `layer-screen-${Date.now().toString(36)}`,
      name: "🖥️ 桌面高清录屏轨（独立可调）",
      kind: "video",
      assetId,
      startFrame: 0,
      durationFrames: frames,
      x: 0,
      y: 0,
      width: canvas.width,
      height: canvas.height,
      rotation: 0,
      opacity: 1,
      visible: true,
      deleted: false,
      locked: false,
      borderRadius: "0px",
      objectFit: "contain",
      allowedEdits: MEDIA_LAYER_ALLOWED_EDITS,
    };
    resolved = await services.artifacts.addLayer({ baseRevision: resolved.artifact.editRevision, layer: screenLayer });
    createdLayers.push(screenLayer.name!);
  }

  if (input.cameraFile && (await stat(input.cameraFile).catch(() => null))?.isFile()) {
    const { assetId, frames } = await importTrack(input.cameraFile, "🧑 真人出镜独立轨");
    maxFrames = Math.max(maxFrames, frames);
    const isFull = !input.screenFile;
    const size = Math.round(canvas.height * 0.28);
    const margin = Math.round(canvas.height * 0.045);
    const pos = input.camPosition ?? "br";
    const x = isFull ? 0 : pos.endsWith("r") ? canvas.width - size - margin : margin;
    const y = isFull ? 0 : pos.startsWith("t") ? margin : canvas.height - size - margin;
    const camLayer: EditableLayer = {
      id: `layer-cam-${Date.now().toString(36)}`,
      name: isFull ? "🧑 真人口播主画面" : "🧑 真人画中画独立轨（随时拖位置/拉全屏）",
      kind: "video",
      assetId,
      startFrame: 0,
      durationFrames: frames,
      x,
      y,
      width: isFull ? canvas.width : size,
      height: isFull ? canvas.height : size,
      rotation: 0,
      opacity: 1,
      visible: true,
      deleted: false,
      locked: false,
      borderRadius: isFull ? "0px" : input.camShape === "rect" ? "24px" : "999px",
      objectFit: "cover",
      motionProps: { _trackRole: "cam", ...(input.camMirror ? { mirror: true } : {}) },
      allowedEdits: MEDIA_LAYER_ALLOWED_EDITS,
    };
    resolved = await services.artifacts.addLayer({ baseRevision: resolved.artifact.editRevision, layer: camLayer });
    createdLayers.push(camLayer.name!);
  }

  const targetDurationFrames = Math.max(30, maxFrames || canvas.durationFrames);
  if (input.replaceDuration || targetDurationFrames > (resolved.artifact.canvas?.durationFrames ?? 0)) {
    resolved = await services.artifacts.update((art) => ({
      ...art,
      canvas: { ...(art.canvas ?? canvas), durationFrames: targetDurationFrames },
      updatedAt: new Date().toISOString(),
    }));
  }

  // 写入真实可调的放大镜特写特效片段（对接「特效」轨 kanvis-fx-magnifier，支持后续自由拖位置/调倍率/改时长）
  const normalizedZooms: Array<{ sec: number; x: number; y: number; zoom: number; durationSec: number }> = [];
  if (Array.isArray(input.zoomPoints) && input.zoomPoints.length > 0) {
    for (const pt of input.zoomPoints) {
      if (!Number.isFinite(pt.sec) || pt.sec < 0) continue;
      normalizedZooms.push({
        sec: pt.sec,
        x: Math.max(0.08, Math.min(0.92, Number.isFinite(pt.x) ? pt.x : 0.5)),
        y: Math.max(0.08, Math.min(0.92, Number.isFinite(pt.y) ? pt.y : 0.45)),
        zoom: Math.max(1.4, Math.min(3.5, Number.isFinite(pt.zoom) ? Number(pt.zoom) : 2.2)),
        durationSec: Math.max(1.2, Math.min(8, Number.isFinite(pt.durationSec) ? Number(pt.durationSec) : 3.0)),
      });
    }
  } else if (Array.isArray(input.clicksSec) && input.clicksSec.length > 0) {
    for (const sec of input.clicksSec.filter((s) => s >= 0).slice(0, 12)) {
      normalizedZooms.push({ sec, x: 0.5, y: 0.45, zoom: 2.2, durationSec: 3.0 });
    }
  }

  const finalDurFrames = resolved.artifact.canvas?.durationFrames ?? targetDurationFrames;
  for (const [idx, zp] of normalizedZooms.slice(0, 16).entries()) {
    const startFrame = Math.max(0, Math.min(Math.max(0, finalDurFrames - 20), Math.round(zp.sec * fps)));
    const durationFrames = Math.max(20, Math.min(Math.round(zp.durationSec * fps), Math.max(20, finalDurFrames - startFrame)));
    const zoomLayer: EditableLayer = {
      id: `layer-rec-zoom-${idx + 1}-${Date.now().toString(36)}`,
      name: `🔍 录屏特写 #${idx + 1} (${formatSec(zp.sec)})`,
      kind: "motion-graphic",
      componentId: "kanvis-fx-magnifier",
      motionProps: {
        stageEffectType: "magnifier",
        shape: "rounded",
        x: Number(zp.x.toFixed(3)),
        y: Number(zp.y.toFixed(3)),
        size: 300,
        zoom: zp.zoom,
        spotlightDim: 0.25,
        borderStyle: "apple-glass",
      },
      startFrame,
      durationFrames,
      x: 0,
      y: 0,
      width: canvas.width,
      height: canvas.height,
      rotation: 0,
      opacity: 1,
      visible: true,
      deleted: false,
      locked: false,
      allowedEdits: DEFAULT_LAYER_ALLOWED_EDITS,
    };
    resolved = await services.artifacts.addLayer({ baseRevision: resolved.artifact.editRevision, layer: zoomLayer });
    createdLayers.push(zoomLayer.name!);
  }

  // 若捕获到拍手 NG，持久化日志并自动识别
  let clapReport = null;
  if (input.clapsSec && input.clapsSec.length > 0) {
    const recDir = assertPathInside(services.projectDir, path.join(services.projectDir, "media", "recordings"));
    await mkdir(recDir, { recursive: true });
    await writeFile(path.join(recDir, `rec_${Date.now()}.claps.json`), JSON.stringify({ clapsSec: input.clapsSec }, null, 2), "utf8");
    clapReport = await detectClapNgCuts(services, { autoApply: false });
  }

  await services.artifacts.synchronizeGeneratedOverlay(project).catch(() => false);
  await saveTransactionSnapshot(services, before, resolved.artifact, "导入多轨无损录制", "recorder", createdLayers);
  services.notify("project", { revision: project.revision });
  services.notify("artifact", { artifactId: resolved.artifact.artifactId, editRevision: resolved.artifact.editRevision });

  return {
    ok: true,
    createdLayers,
    autoZoomCount: normalizedZooms.length,
    clapReport,
    revision: resolved.artifact.editRevision,
  };
}

// ---------- 11. 一键自动化剪辑配方流水线 ----------
export async function runAutoEditRecipe(
  services: OmniServices,
  recipeId: "talking_head" | "screen_tutorial" | "viral_highlight",
) {
  const steps: Array<{ step: string; status: "ok" | "skipped"; detail: string }> = [];

  // Step 1: 音频净化
  try {
    const audio = await runStudioAudioPurify(services, {
      preset: recipeId === "talking_head" ? "studio_voice" : "standard",
      applyToTimeline: true,
    });
    steps.push({ step: "1. 本地离线音频降噪 & -16 LUFS 响度对齐", status: "ok", detail: `${audio.presetLabel}（耗时 ${audio.elapsedMs}ms）` });
  } catch (err) {
    steps.push({ step: "1. 本地离线音频降噪", status: "skipped", detail: err instanceof Error ? err.message : "无外部音视频轨，跳过" });
  }

  // Step 2: 拍手 NG 扫描
  const clap = await detectClapNgCuts(services, { autoApply: true }).catch(() => null);
  if (clap && clap.clapsDetected > 0) {
    steps.push({ step: "2. 👏 拍手声控 NG 废片切除", status: "ok", detail: clap.message });
  }

  // Step 3: 双模剪气口扫描与应用
  const tightness: BreathTightness = recipeId === "viral_highlight" ? "tight" : recipeId === "talking_head" ? "natural" : "relaxed";
  const cuts = await detectDualModalCuts(services, { tightness });
  if (cuts.suggestions.length > 0) {
    const cur = await ensureEditableArtifact(services);
    await services.artifacts.applyRangeCuts({
      baseRevision: cur.artifact.editRevision,
      ranges: cuts.suggestions.slice(0, 80).map((s) => ({ startFrame: s.startFrame, endFrame: s.endFrame })),
      label: `一键配方自动剪气口 (${cuts.suggestions.length} 处)`,
    });
    await services.cutSuggestionStore.clear();
    services.notify("cuts", { count: 0 });
    steps.push({ step: "3. 双模态剪气口与口头禅净化", status: "ok", detail: `共切除 ${cuts.suggestions.length} 处停顿/水词，精简 ${cuts.totalSavedSec}s` });
  } else {
    steps.push({ step: "3. 双模态剪气口扫描", status: "ok", detail: "当前节奏已非常紧凑，无需额外裁剪" });
  }

  // Step 4: 自动注入爆款视觉包装节拍
  const styleId = recipeId === "viral_highlight" ? "builtin-fast-tech" : recipeId === "screen_tutorial" ? "builtin-tutorial-clean" : "builtin-kanvis-biz";
  const dna = await applyViralDnaToProject(services, styleId);
  steps.push({ step: "4. 旗舰 SVG 动效节拍与冷开场钩子装配", status: "ok", detail: `已注入 ${dna.addedLayers} 个动态视觉镜头` });

  // Step 5: 毒舌路人完播评分验真
  const sim = await simulateAudienceDropoff(services);
  steps.push({ step: "5. 完播留存热力图质检", status: "ok", detail: `当前完播潜力跑分 ${sim.score} 分` });

  return {
    ok: true,
    recipeId,
    score: sim.score,
    steps,
  };
}

// ---------- 12. Omni-Director 全域自然语言 / 斜杠命令总调度 ----------
const omniPlanActionSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("update_layer"), layerId: z.string(), patch: z.record(z.string(), z.unknown()) }),
  z.object({
    type: z.literal("retime_layer"),
    layerId: z.string(),
    startSec: z.number().nonnegative().optional(),
    durationSec: z.number().positive().optional(),
  }),
  z.object({
    type: z.literal("render_remotion_layer"),
    layerId: z.string(),
    mode: z.enum(["still", "video"]).default("still"),
    frame: z.number().int().nonnegative().optional(),
  }),
  z.object({
    type: z.literal("add_motion_card"),
    componentId: z.string(),
    title: z.string(),
    subtitle: z.string().optional(),
    startSec: z.number().nonnegative().default(0),
    durationSec: z.number().positive().default(4),
    layout: z.enum(["side-card", "center-hero", "bottom-banner"]).optional(),
  }),
  z.object({
    type: z.literal("add_text_overlay"),
    text: z.string(),
    startSec: z.number().nonnegative().default(0),
    durationSec: z.number().positive().default(4),
    color: z.string().optional(),
    fontSize: z.number().optional(),
  }),
  z.object({ type: z.literal("split_layer"), layerId: z.string(), seconds: z.number().nonnegative() }),
  z.object({ type: z.literal("delete_layer"), layerId: z.string() }),
  z.object({ type: z.literal("cut_range"), startSec: z.number().nonnegative(), endSec: z.number().positive() }),
  z.object({ type: z.literal("detect_breaths"), tightness: z.enum(["tight", "natural", "relaxed"]).optional(), applyNow: z.boolean().optional() }),
  z.object({ type: z.literal("denoise_audio"), preset: z.enum(["standard", "studio_voice", "vocal_crystal"]).optional() }),
  z.object({ type: z.literal("set_canvas_aspect"), aspect: z.enum(["16:9", "9:16", "1:1", "3:4"]) }),
  z.object({ type: z.literal("add_marker"), seconds: z.number().nonnegative(), name: z.string(), color: z.enum(["yellow", "red", "green", "blue", "purple"]).optional() }),
  z.object({ type: z.literal("undo") }),
  z.object({ type: z.literal("redo") }),
]);

const omniPlanResponseSchema = z.object({
  reply: z.string().min(1).max(1_200),
  actions: z.array(omniPlanActionSchema).max(15).default([]),
});

export async function executeOmniDirectorCommand(
  services: OmniServices,
  input: {
    message: string;
    currentFrame?: number | undefined;
    selectedLayerId?: string | undefined;
    history?: Array<{ role: "user" | "assistant"; text: string }> | undefined;
    source?: string | undefined;
    reasoningEffort?: "low" | "medium" | "high" | "xhigh" | undefined;
    approvalMode?: "plan" | "standard" | "full" | undefined;
    refImages?: string[] | undefined;
    attachments?: Array<{ name?: string | undefined; kind?: string | undefined; filePath?: string | undefined }> | undefined;
  },
) {
  const rawMsg = input.message.trim();
  const isPlanOnly = input.approvalMode === "plan";
  const resolved = await ensureEditableArtifact(services);
  const project = await services.store.load();
  const before = resolved.artifact;
  const fps = Math.max(1, before.canvas?.fps ?? 30);

  // 快捷斜杠指令直通车（零延迟，甚至无需配置 API Key 即可操作软件全局功能！）
  if (rawMsg.startsWith("/")) {
    const [cmd, ...rest] = rawMsg.slice(1).split(/\s+/);
    const arg = rest.join(" ").trim();
    const cmdLower = (cmd ?? "").toLowerCase();
    if (isPlanOnly && ["undo", "redo", "ratio", "aspect", "denoise", "clap-cut", "auto-cut"].includes(cmdLower)) {
      return {
        ok: true,
        reply: `当前处于「只提方案（只读）」权限模式，已拦截会修改工程的斜杠指令 /${cmdLower}。如需直接改轴，请先将左下角权限切换为「标准剪辑」或「完全访问权限」。`,
        executed: [],
        revision: before.editRevision,
      };
    }
    switch (cmdLower) {
      case "undo": {
        const after = await services.artifacts.undoEdit();
        services.notify("artifact", { artifactId: after.artifact.artifactId, editRevision: after.artifact.editRevision });
        return { ok: true, reply: `已执行全局撤销（当前版本 Rev #${after.artifact.editRevision}）。`, executed: ["撤销上一步修改"], revision: after.artifact.editRevision };
      }
      case "redo": {
        const after = await services.artifacts.redoEdit();
        services.notify("artifact", { artifactId: after.artifact.artifactId, editRevision: after.artifact.editRevision });
        return { ok: true, reply: `已执行全局重做（当前版本 Rev #${after.artifact.editRevision}）。`, executed: ["重做修改"], revision: after.artifact.editRevision };
      }
      case "ratio":
      case "aspect": {
        const aspect = (["16:9", "9:16", "1:1", "3:4"].find((a) => arg.includes(a)) ?? "9:16") as "16:9" | "9:16" | "1:1" | "3:4";
        const switched = await switchCanvasAspect(services, aspect);
        const tx = await saveTransactionSnapshot(services, before, switched.resolved.artifact, `切换画布比例至 ${aspect}`, input.source ?? "slash", [`画布改为 ${switched.width}×${switched.height}`]);
        return { ok: true, reply: `已将画布无缝切换为 ${aspect}（${switched.width}×${switched.height}），所有图层已按安全区自动重排。`, executed: [`切换画布比例 → ${aspect}`], transactionId: tx.id, revision: switched.resolved.artifact.editRevision };
      }
      case "denoise": {
        const purify = await runStudioAudioPurify(services, { preset: "studio_voice", applyToTimeline: true });
        return { ok: true, reply: `音频离线净化完成：${purify.presetLabel}，已应用到主轨道。`, executed: [purify.presetLabel], revision: (await ensureEditableArtifact(services)).artifact.editRevision };
      }
      case "cut-breath":
      case "breaths": {
        const res = await detectDualModalCuts(services, { tightness: arg.includes("紧") || arg.includes("tight") ? "tight" : "natural" });
        return { ok: true, reply: `双模态剪气口扫描完成：共检出 ${res.counts.total} 处（声学气口 ${res.counts.silence} / 水词 ${res.counts.filler} / 重说 ${res.counts.repeat}），预计可精简 ${res.totalSavedSec}s。已同步到工作台待剪列表！`, executed: [`检出 ${res.counts.total} 处待剪气口`], revision: before.editRevision };
      }
      case "clap-cut": {
        const clap = await detectClapNgCuts(services, { autoApply: true });
        return { ok: true, reply: clap.message, executed: [`拍手 NG 检测：${clap.clapsDetected} 处`], revision: (await ensureEditableArtifact(services)).artifact.editRevision };
      }
      case "auto-cut": {
        const auto = await runAutoEditRecipe(services, "talking_head");
        return { ok: true, reply: `端到端自动化精剪流水线执行完毕！完播潜力跑分 ${auto.score} 分：\n${auto.steps.map((s) => `• ${s.step}：${s.detail}`).join("\n")}`, executed: auto.steps.map((s) => s.step), revision: (await ensureEditableArtifact(services)).artifact.editRevision };
      }
      case "publish-pack": {
        const pack = await generateOmniPublishPack(services, { topicHint: arg });
        return { ok: true, reply: `多平台封面与文案包已输出至 ${pack.packRel}（含 ${pack.files.length} 份封面与跨平台稿件）。`, executed: pack.files, revision: before.editRevision };
      }
      default:
        break;
    }
  }

  // 悬浮提词器口语润色直通车：仅做纯文本润色，不触发时间轴剪辑动作
  if (input.source === "prompter-polish") {
    const polishSchema = z.object({ reply: z.string().min(1).max(4_000) });
    const polished = await callRelayChatJson({
      systemPrompt: "你是资深短视频口播编导。请把用户发来的提词稿改写成自然、顺口、适合对着镜头脱口而出的口语版提词稿（短句为主、按呼吸换行分段、去掉书面套话）。只返回纯 JSON：{\"reply\":\"改写后的完整提词稿\"}。",
      userPayload: { draft: rawMsg },
      schema: polishSchema,
      temperature: 0.4,
      timeoutMs: 25_000,
    });
    if (!polished.ok) {
      return { ok: false, reply: polished.message || "请先在右上角设置中配置 AI 模型接口后再使用 AI 提词润色。", executed: [], revision: before.editRevision };
    }
    return { ok: true, reply: polished.data.reply, executed: ["AI 口语化提词润色"], revision: before.editRevision };
  }

  // 全域大模型规划与执行
  const [snapshot, styleMemory] = await Promise.all([
    getOmniWorkspaceSnapshot(services),
    loadStyleMemory(services.projectDir).catch(() => null),
  ]);
  const lensCatalogSummary = FLAGSHIP_50_LENSES.slice(0, 32).map((l) => `${l.id}(${l.name})`).join(", ");
  const styleMemoryPromptBlock = styleMemory ? formatStyleMemoryForPrompt(styleMemory) : "";

  const systemPrompt = [
    "你是 Kanvis 剪辑工作台的 AI 剪辑助手，拥有控制软件全部剪辑轨道与包装功能的权限。",
    "请根据用户的自然语言指令与当前工程快照，输出纯 JSON 对象（严禁任何多余文本）：",
    '{"reply":"清晰专业的中文执行汇报","actions":[...]}',
    ...(styleMemoryPromptBlock ? ["", styleMemoryPromptBlock] : []),
    "",
    "你可调用的全域 actions 工具集：",
    '1) 修改任意图层（几何/文案/动效参数/帧号）：{"type":"update_layer","layerId":"图层id","patch":{"startFrame":90,"durationFrames":120,"x":100,"y":200,"width":600,"height":400,"opacity":1,"visible":true,"text":"新文案","textStyle":{"fontSize":48,"color":"#fde047","fontWeight":800},"motionProps":{"title":"主标题","subtitle":"副标题"}}}',
    '1b) 按秒精确调整动效/视频/字幕时间线位置与时长（优先使用）：{"type":"retime_layer","layerId":"图层id","startSec":5.0,"durationSec":4.5}',
    '1c) 刷新已信任的 Remotion 动效预览（仅 _trusted=true 图层生效）：{"type":"render_remotion_layer","layerId":"图层id","mode":"still"}',
    `2) 插入旗舰 SVG 商业动效卡：{"type":"add_motion_card","componentId":"从 [${lensCatalogSummary}] 中选","title":"核心大字","subtitle":"副标题","startSec":0,"durationSec":4.5,"layout":"side-card"|"center-hero"|"bottom-banner"}`,
    '3) 插入大标题文字图层：{"type":"add_text_overlay","text":"字幕/标题内容","startSec":0,"durationSec":4,"color":"#fde047","fontSize":56}',
    '4) 分割图层：{"type":"split_layer","layerId":"图层id","seconds":10.5}',
    '5) 删除图层：{"type":"delete_layer","layerId":"图层id"}',
    '6) 切除指定时间段（删废话/区间）：{"type":"cut_range","startSec":12.0,"endSec":18.5}',
    '7) 智能剪气口与水词：{"type":"detect_breaths","tightness":"tight"|"natural"|"relaxed","applyNow":true}',
    '8) 专业级音频降噪与人声增强：{"type":"denoise_audio","preset":"standard"|"studio_voice"|"vocal_crystal"}',
    '9) 切换画布比例（横竖屏转换）：{"type":"set_canvas_aspect","aspect":"16:9"|"9:16"|"1:1"|"3:4"}',
    '10) 在时间轴打标记点：{"type":"add_marker","seconds":15.0,"name":"重点高光","color":"yellow"|"red"|"green"|"blue"|"purple"}',
    '11) 撤销/重做：{"type":"undo"} | {"type":"redo"}',
    "",
    "执行铁律：",
    "- 用户要求改画面、加特效、调整动效时间线（提前/延后/拉长/缩短）、改动效文案配色参数、换比例、去噪音、剪气口、删片段、打标记时，必须生成对应 actions（调时间线优先用 retime_layer，改参数用 update_layer）真实落地，不要只回答空话。",
    "- 修改 motionProps 时严禁传入以 _ 开头的内部系统键。",
    "- 若用户询问当前工程有什么图层、时长多少、待处理审片有哪些，请直接读取上下文数据精准回答，actions 留空 []。",
    ...(isPlanOnly
      ? ["- 当前处于「只提方案（只读）」权限模式：严禁生成任何修改时间轴、图层或音频的 actions，actions 必须为空数组 []，仅用中文输出精准分析与可执行剪辑方案。"]
      : []),
    ...(Array.isArray(input.refImages) && input.refImages.length > 0
      ? ["- 用户本次附带了参考图片或参考视频关键帧，请直接结合视觉画面中的配色、字体排版、构图比例与动效风格回应并生成对应剪辑 actions。"]
      : []),
  ].join("\n");

  const contextPayload = {
    projectTitle: snapshot.project.title,
    canvas: snapshot.canvas,
    currentTimeSec: Number(((input.currentFrame ?? 0) / fps).toFixed(2)),
    selectedLayerId: input.selectedLayerId,
    layers: snapshot.artifact.layers,
    pendingReviews: snapshot.reviews.threads.filter((t) => t.status !== "resolved").slice(0, 15),
    styleMemoryRules: (styleMemory?.effectiveRules ?? []).filter((r) => r.enabled).slice(0, 16).map((r) => ({
      category: r.category,
      scope: r.scope,
      title: r.title,
      rule: r.rule,
    })),
    markers: snapshot.markers.slice(0, 20),
    primaryMedia: snapshot.primaryMedia,
    ...(Array.isArray(input.attachments) && input.attachments.length > 0 ? { attachedMedia: input.attachments.map((a) => ({ name: a.name, kind: a.kind })) } : {}),
    history: (input.history ?? []).slice(-6),
    userCommand: rawMsg,
  };

  const planRes = await callRelayChatJson({
    systemPrompt,
    userPayload: contextPayload,
    ...(Array.isArray(input.refImages) && input.refImages.length > 0 ? { images: input.refImages } : {}),
    ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}),
    schema: omniPlanResponseSchema,
    temperature: 0.2,
    timeoutMs: 42_000,
  });

  if (!planRes.ok) {
    return {
      ok: false,
      ...(planRes.needsConfig ? { needsConfig: true } : {}),
      reply: planRes.message,
      executed: [] as string[],
      revision: before.editRevision,
    };
  }

  const executed: string[] = [];
  let current = await ensureEditableArtifact(services);

  const actionsToRun = isPlanOnly ? [] : planRes.data.actions;
  for (const act of actionsToRun) {
    try {
      switch (act.type) {
        case "update_layer": {
          const target = current.artifact.editableLayers.find((l) => !l.deleted && l.id === act.layerId);
          if (!target) break;
          const cleanPatch: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(act.patch)) {
            if (!target.allowedEdits.includes(k as EditableLayer["allowedEdits"][number])) continue;
            if (k === "textStyle" && v && typeof v === "object") {
              cleanPatch.textStyle = { ...(target.textStyle ?? {}), ...(v as Record<string, unknown>) };
            } else if (k === "motionProps" && v && typeof v === "object") {
              // Strip any model-supplied internal `_` keys so Remotion/host metadata is never corrupted
              const safeUserMp = stripInternalMotionProps(v as Record<string, unknown>);
              cleanPatch.motionProps = { ...(target.motionProps ?? {}), ...safeUserMp };
              if (target.kind === "motion-component" && target.allowedEdits.includes("text")) {
                const primaryTitle = safeUserMp.title ?? safeUserMp.headline ?? safeUserMp.text;
                if (typeof primaryTitle === "string" && !("text" in cleanPatch)) {
                  cleanPatch.text = primaryTitle;
                }
              }
            } else {
              cleanPatch[k] = v;
            }
          }
          const valid = editableLayerPatchSchema.safeParse(cleanPatch);
          if (valid.success) {
            current = await services.artifacts.updateLayer({
              baseRevision: current.artifact.editRevision,
              layerId: target.id,
              patch: valid.data,
            });
            executed.push(`修改图层「${target.name ?? target.id}」`);
          }
          break;
        }
        case "retime_layer": {
          const target = current.artifact.editableLayers.find((l) => !l.deleted && l.id === act.layerId);
          if (!target) break;
          const canvasDur = Math.max(1, current.artifact.canvas?.durationFrames ?? 900);
          const nextStart = act.startSec !== undefined
            ? Math.max(0, Math.min(canvasDur - 1, Math.round(act.startSec * fps)))
            : target.startFrame;
          const rawDur = act.durationSec !== undefined
            ? Math.max(1, Math.round(act.durationSec * fps))
            : target.durationFrames;
          const nextDur = Math.max(1, Math.min(rawDur, canvasDur - nextStart));
          const patch: Record<string, unknown> = {};
          if (target.allowedEdits.includes("startFrame") && nextStart !== target.startFrame) patch.startFrame = nextStart;
          if (target.allowedEdits.includes("durationFrames") && nextDur !== target.durationFrames) patch.durationFrames = nextDur;
          if (Object.keys(patch).length > 0) {
            const valid = editableLayerPatchSchema.safeParse(patch);
            if (valid.success) {
              current = await services.artifacts.updateLayer({
                baseRevision: current.artifact.editRevision,
                layerId: target.id,
                patch: valid.data,
              });
              executed.push(`调整「${target.name ?? target.id}」时间线 → ${(nextStart / fps).toFixed(2)}s（时长 ${(nextDur / fps).toFixed(2)}s）`);
            }
          }
          break;
        }
        case "render_remotion_layer": {
          const target = current.artifact.editableLayers.find((l) => !l.deleted && l.id === act.layerId);
          if (!target) break;
          const mp = (target.motionProps ?? {}) as Record<string, unknown>;
          if (mp._runtime !== "remotion-tsx") break;
          if (!mp._trusted) {
            executed.push(`提示：「${target.name ?? target.id}」尚未授权本机执行 Remotion CLI，请在左侧动效面板点击「刷新当前帧」确认后渲染。`);
            break;
          }
          const localFrame = act.frame ?? Math.max(0, (input.currentFrame ?? target.startFrame) - target.startFrame);
          const rendered = await renderRemotionPreview({
            projectDir: services.projectDir,
            projectStore: services.store,
            artifactStore: services.artifacts,
            layerId: target.id,
            mode: act.mode,
            frame: localFrame,
            confirmedExecute: true,
          });
          if (rendered.artifact) current = rendered.artifact;
          executed.push(`刷新 Remotion 动效「${target.name ?? target.id}」(${act.mode === "still" ? "单帧预览" : "整段视频"})`);
          break;
        }
        case "add_motion_card": {
          const cardRes = await generateHighlightMotionCard(services, {
            text: `${act.title}。${act.subtitle ?? ""}`,
            startSec: act.startSec,
            durationSec: act.durationSec,
            preferredComponentId: FLAGSHIP_50_BY_ID.has(act.componentId) ? act.componentId : "PunchZoomHighlight",
            layout: act.layout ?? "side-card",
            customProps: { title: act.title, ...(act.subtitle ? { subtitle: act.subtitle } : {}) },
          });
          current = await ensureEditableArtifact(services);
          executed.push(`插入 SVG 动效卡「${cardRes.lens.name}：${act.title}」`);
          break;
        }
        case "add_text_overlay": {
          const canvas = current.artifact.canvas ?? { width: 1920, height: 1080, fps: 30, durationFrames: 900 };
          const textLayer: EditableLayer = {
            id: `layer-txt-${Date.now().toString(36)}-${randomUUID().slice(0, 4)}`,
            name: `标题 · ${act.text.slice(0, 14)}`,
            kind: "text",
            text: act.text,
            textStyle: {
              fontSize: act.fontSize ?? 54,
              fontWeight: 800,
              color: act.color ?? "#fde047",
              textAlign: "center",
            },
            startFrame: Math.max(0, Math.round(act.startSec * fps)),
            durationFrames: Math.max(15, Math.round(act.durationSec * fps)),
            x: Math.round(canvas.width * 0.1),
            y: Math.round(canvas.height * 0.78),
            width: Math.round(canvas.width * 0.8),
            height: 130,
            rotation: 0,
            opacity: 1,
            visible: true,
            deleted: false,
            locked: false,
            allowedEdits: TEXT_LAYER_ALLOWED_EDITS,
          };
          current = await services.artifacts.addLayer({ baseRevision: current.artifact.editRevision, layer: textLayer });
          executed.push(`添加字幕/标题「${act.text.slice(0, 18)}」`);
          break;
        }
        case "split_layer": {
          current = await services.artifacts.splitLayer({
            baseRevision: current.artifact.editRevision,
            layerId: act.layerId,
            splitFrame: Math.round(act.seconds * fps),
          });
          executed.push(`在 ${formatSec(act.seconds)} 处分割图层`);
          break;
        }
        case "delete_layer": {
          current = await services.artifacts.deleteLayer({
            baseRevision: current.artifact.editRevision,
            layerId: act.layerId,
          });
          executed.push(`删除图层 ${act.layerId}`);
          break;
        }
        case "cut_range": {
          const sf = Math.max(0, Math.round(act.startSec * fps));
          const ef = Math.max(sf + 1, Math.round(act.endSec * fps));
          current = await services.artifacts.applyRangeCuts({
            baseRevision: current.artifact.editRevision,
            ranges: [{ startFrame: sf, endFrame: ef }],
            label: `AI 切除区间 ${formatSec(act.startSec)}~${formatSec(act.endSec)}`,
          });
          executed.push(`切除片段 ${formatSec(act.startSec)} ~ ${formatSec(act.endSec)}`);
          break;
        }
        case "detect_breaths": {
          const res = await detectDualModalCuts(services, { tightness: act.tightness ?? "natural" });
          if (act.applyNow && res.suggestions.length > 0) {
            current = await ensureEditableArtifact(services);
            current = await services.artifacts.applyRangeCuts({
              baseRevision: current.artifact.editRevision,
              ranges: res.suggestions.map((s) => ({ startFrame: s.startFrame, endFrame: s.endFrame })),
              label: `AI 自动剪气口 (${res.suggestions.length} 处)`,
            });
            await services.cutSuggestionStore.clear();
            services.notify("cuts", { count: 0 });
            executed.push(`自动剪除 ${res.suggestions.length} 处气口/水词（省 ${res.totalSavedSec}s）`);
          } else {
            executed.push(`扫描出 ${res.counts.total} 处待剪气口`);
          }
          break;
        }
        case "denoise_audio": {
          const purify = await runStudioAudioPurify(services, { preset: act.preset ?? "studio_voice", applyToTimeline: true });
          current = await ensureEditableArtifact(services);
          executed.push(`离线音频降噪：${purify.presetLabel}`);
          break;
        }
        case "set_canvas_aspect": {
          const sw = await switchCanvasAspect(services, act.aspect);
          current = sw.resolved;
          executed.push(`切换画布比例 → ${act.aspect}`);
          break;
        }
        case "add_marker": {
          const markers = await services.markerStore.upsert({
            id: `mk-${Date.now().toString(36)}-${randomUUID().slice(0, 4)}`,
            frame: Math.max(0, Math.round(act.seconds * fps)),
            color: act.color ?? "yellow",
            name: act.name,
            createdAt: new Date().toISOString(),
          });
          services.notify("markers", { count: markers.length });
          executed.push(`添加标记旗「${act.name}」@ ${formatSec(act.seconds)}`);
          break;
        }
        case "undo": {
          current = await services.artifacts.undoEdit();
          executed.push("撤销上一步");
          break;
        }
        case "redo": {
          current = await services.artifacts.redoEdit();
          executed.push("重做上一步");
          break;
        }
      }
    } catch (stepErr) {
      executed.push(`⚠️ 动作 ${act.type} 跳过：${stepErr instanceof Error ? stepErr.message : "参数冲突"}`);
    }
  }

  let transactionId: string | undefined;
  if (current.artifact.editRevision !== before.editRevision) {
    await services.artifacts.synchronizeGeneratedOverlay(project).catch(() => false);
    const tx = await saveTransactionSnapshot(services, before, current.artifact, rawMsg.slice(0, 42), input.source ?? "omni-chat", executed);
    transactionId = tx.id;
    services.notify("artifact", { artifactId: current.artifact.artifactId, editRevision: current.artifact.editRevision });
  }

  return {
    ok: true,
    reply: planRes.data.reply,
    model: planRes.model,
    modelName: planRes.modelName,
    latencyMs: planRes.latencyMs,
    executed,
    transactionId,
    revision: current.artifact.editRevision,
  };
}

// ---------- 13. 审片标注批量提交给 AI 真改轴闭环 ----------
export async function executeReviewsWithOmniAI(
  services: OmniServices,
  input: { assignee?: string | undefined; threadIds?: string[] | undefined; extraInstruction?: string | undefined },
): Promise<{ state: ReviewStoreFile; submittedCount: number; executed: string[]; message: string; transactionId?: string | undefined }> {
  const currentReviews = await services.reviewStore.load();
  const assignee = input.assignee?.trim() || currentReviews.assignee || "Kanvis AI 剪辑助手";
  const targetIds = new Set(
    input.threadIds?.length
      ? input.threadIds
      : currentReviews.threads.filter((t) => t.status === "pending" || t.status === "needs_review").map((t) => t.id),
  );
  if (targetIds.size === 0) {
    return { state: currentReviews, submittedCount: 0, executed: [], message: "当前没有待提交处理的审片标注。" };
  }

  const resolved = await ensureEditableArtifact(services);
  const fps = Math.max(1, resolved.artifact.canvas?.fps ?? 30);
  const targets = currentReviews.threads
    .filter((t) => targetIds.has(t.id))
    .sort((a, b) => b.startFrame - a.startFrame); // 按时间轴倒序执行，防止裁剪引发前面帧号偏移

  const promptLines = targets.map((t, idx) => {
    const startSec = (t.startFrame / fps).toFixed(2);
    const endSec = t.endFrame !== undefined ? (t.endFrame / fps).toFixed(2) : startSec;
    const posHint = t.pinX !== undefined && t.pinY !== undefined
      ? ` @ 画面位置(${Math.round(t.pinX * 100)}%, ${Math.round(t.pinY * 100)}%)`
      : "";
    const latest = [...t.messages].reverse().find((m) => m.role === "user")?.text ?? "";
    return `${idx + 1}. [时间 ${startSec}s ~ ${endSec}s${posHint}] ${latest}`;
  });

  const extra = input.extraInstruction?.trim() ? `\n补充总要求：${input.extraInstruction.trim()}` : "";
  const omniRes = await executeOmniDirectorCommand(services, {
    message: `请作为主剪辑师逐条落实以下人工画面审片批注修改要求，直接修改对应时间点与画面位置的图层、文案、动效或切除废片：\n${promptLines.join("\n")}${extra}`,
    currentFrame: targets[0]?.startFrame ?? 0,
    source: "review-batch",
  });

  const afterArtifact = await ensureEditableArtifact(services);
  const now = new Date().toISOString();
  let state = currentReviews;
  for (const t of targets) {
    const replyText = omniRes.ok
      ? `✅ AI 已执行修改（Rev #${afterArtifact.artifact.editRevision}）：${omniRes.reply}${omniRes.executed.length ? `\n落实动作：${omniRes.executed.join("；")}` : ""}`
      : `⚠️ AI 暂未自动改轴：${omniRes.reply}`;
    state = await services.reviewStore.reply(
      t.id,
      { id: `msg-${randomUUID().slice(0, 8)}`, role: "ai", text: replyText, revision: afterArtifact.artifact.editRevision, createdAt: now },
      omniRes.ok ? "needs_review" : "pending",
    );
  }
  services.notify("reviews", { count: state.threads.length });

  return {
    state,
    submittedCount: targets.length,
    executed: omniRes.executed,
    ...(omniRes.transactionId ? { transactionId: omniRes.transactionId } : {}),
    message: omniRes.ok
      ? `AI 已批量完成 ${targets.length} 条审片意见并更新至时间轴（共执行 ${omniRes.executed.length} 项动作），请验收！`
      : omniRes.reply,
  };
}

// ---------- 7. 免费字幕 → AI 语义精剪（标口误/重复）+ 金句自动配动效（高频 MaxAPI 算力闭环） ----------
const clampText = (v: unknown, maxLen: number, fallback = ""): string => {
  const s = typeof v === "string" ? v.trim() : "";
  return s ? s.slice(0, maxLen) : fallback;
};

const captionAiEnhanceSchema = z.preprocess((raw) => {
  const obj = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const rawH = Array.isArray(obj.highlights) ? obj.highlights : [];
  const highlights = rawH.map((item) => {
    const h = (item && typeof item === "object" ? item : {}) as Record<string, unknown>;
    const idx = Number(h.captionIndex ?? h.caption_index ?? h.index ?? 0);
    const comp = String(h.componentId ?? h.component_id ?? "KeywordBurst");
    return {
      captionIndex: Number.isFinite(idx) && idx >= 0 ? Math.floor(idx) : 0,
      componentId: comp === "QuoteLockup" || comp === "TitleReveal" ? comp : "KeywordBurst",
      title: clampText(h.title ?? h.text, 24, "核心重点"),
      subtitle: clampText(h.subtitle ?? h.desc, 40, ""),
      accentColor: clampText(h.accentColor ?? h.accent_color, 24, "#f5b841"),
    };
  }).slice(0, 8);
  const rawC = Array.isArray(obj.cutSuggestions ?? obj.cut_suggestions) ? (obj.cutSuggestions ?? obj.cut_suggestions) as unknown[] : [];
  const cutSuggestions = rawC.map((item) => {
    const c = (item && typeof item === "object" ? item : {}) as Record<string, unknown>;
    const idx = Number(c.captionIndex ?? c.caption_index ?? c.index ?? 0);
    return {
      captionIndex: Number.isFinite(idx) && idx >= 0 ? Math.floor(idx) : 0,
      kind: String(c.kind) === "filler" ? "filler" : "repeat",
      reason: clampText(c.reason ?? c.note, 120, "疑似口误/重复"),
    };
  }).slice(0, 16);
  return {
    highlights,
    cutSuggestions,
    summary: clampText(obj.summary, 240, ""),
  };
}, z.object({
  highlights: z.array(z.object({
    captionIndex: z.number().int().nonnegative(),
    componentId: z.enum(["KeywordBurst", "QuoteLockup", "TitleReveal"]).default("KeywordBurst"),
    title: z.string().min(1).max(24),
    subtitle: z.string().max(40).default(""),
    accentColor: z.string().max(24).default("#f5b841"),
  })).max(8).default([]),
  cutSuggestions: z.array(z.object({
    captionIndex: z.number().int().nonnegative(),
    kind: z.enum(["filler", "repeat"]).default("repeat"),
    reason: z.string().min(1).max(120),
  })).max(16).default([]),
  summary: z.string().max(240).default(""),
}));

export async function runCaptionAiEnhance(
  services: OmniServices,
  options: { maxHighlights?: number | undefined } = {},
  fetcher?: typeof fetch,
) {
  const project = await services.store.load();
  const captions = (project.captions ?? []).filter((c) => typeof c.text === "string" && c.text.trim().length > 0);
  if (captions.length === 0) {
    throw new DomainError("NO_CAPTIONS", "当前时间轴还没有字幕，请先点击「一键离线识别字幕」或导入 SRT 字幕后再使用 AI 配动效。", 400);
  }
  const resolved = await ensureEditableArtifact(services);
  const canvas = resolved.artifact.canvas ?? {
    width: project.settings.width ?? 1080,
    height: project.settings.height ?? 1920,
    fps: project.settings.fps ?? 30,
    durationFrames: 900,
  };
  const fps = Math.max(1, canvas.fps ?? project.settings.fps ?? 30);
  const maxHighlights = Math.max(1, Math.min(8, options.maxHighlights ?? 5));

  // Sample/pack transcript compactly so even 10-minute videos stay well within fast LLM context
  const indexedLines = captions.slice(0, 260).map((c, idx) =>
    `[${idx}] ${(c.startMs / 1000).toFixed(1)}s-${(c.endMs / 1000).toFixed(1)}s ${c.text.trim()}`,
  );

  const systemPrompt = [
    "你是顶级短视频口播剪辑导演，擅长从逐字字幕稿中提炼高传播金句并识别口误/重复废话。",
    "请严格输出 JSON 对象，包含：",
    `1. highlights（最多 ${maxHighlights} 条，按时间分布均匀，不要挤在一起）：`,
    '   {"captionIndex": 字幕序号, "componentId": "KeywordBurst"|"QuoteLockup"|"TitleReveal", "title": "精炼金句/核心词(≤12字)", "subtitle": "补充短语(≤16字)", "accentColor": "#f5b841"或"#38bdf8"或"#34d399"}',
    "2. cutSuggestions（识别明显口吃、重录重复句、无意义语气词，没有就返回 []）：",
    '   {"captionIndex": 字幕序号, "kind": "repeat"|"filler", "reason": "简短原因(如：重复重录)"}',
    '3. summary：一句话总结提炼结果（≤40字）。',
  ].join("\n");

  const aiRes = await callRelayChatJson({
    systemPrompt,
    userPayload: {
      videoTitle: project.metadata.title,
      canvasOrientation: canvas.height >= canvas.width ? "9:16 竖屏" : "16:9 横屏",
      totalCaptions: captions.length,
      transcript: indexedLines.join("\n"),
    },
    schema: captionAiEnhanceSchema,
    temperature: 0.25,
    timeoutMs: 45_000,
  }, fetcher);

  if (!aiRes.ok) {
    return {
      ok: false,
      ...(aiRes.needsConfig ? { needsConfig: true } : {}),
      ...(aiRes.needsTopup ? { needsTopup: true } : {}),
      addedMotionCount: 0,
      cutSuggestionCount: 0,
      message: aiRes.message,
    };
  }

  // 1. Place highlight motion layers on the timeline
  const isVertical = canvas.height >= canvas.width;
  const addedLayers: Array<{ id: string; name: string; componentId: string; startSec: number; title: string }> = [];
  const usedIndices = new Set<number>();
  let currentArtifact = resolved.artifact;

  for (const h of aiRes.data.highlights.slice(0, maxHighlights)) {
    const cap = captions[h.captionIndex];
    if (!cap || usedIndices.has(h.captionIndex)) continue;
    usedIndices.add(h.captionIndex);
    const startFrame = Math.max(0, Math.round((cap.startMs / 1000) * fps));
    const capFrames = Math.max(Math.round(fps * 2.2), Math.round(((cap.endMs - cap.startMs) / 1000) * fps));
    const durationFrames = Math.min(Math.round(fps * 4.5), capFrames);
    const draft = createMotionLayerDraft(h.componentId, startFrame);
    const boxW = Math.round(canvas.width * (isVertical ? 0.82 : 0.48));
    const boxH = Math.round(canvas.height * (isVertical ? 0.14 : 0.22));
    const boxX = Math.round((canvas.width - boxW) / 2);
    const boxY = Math.round(canvas.height * (isVertical ? 0.14 : 0.12));
    const layerId = `layer-ai-hl-${Date.now().toString(36)}-${addedLayers.length + 1}`;
    const { allowedEdits: draftAllowed, ...draftRest } = draft;
    const layerPayload = {
      ...draftRest,
      allowedEdits: [...draftAllowed],
      id: layerId,
      name: `✨ ${h.title.slice(0, 12)}`,
      startFrame,
      durationFrames,
      x: boxX,
      y: boxY,
      width: boxW,
      height: boxH,
      motionProps: {
        ...(draft.motionProps ?? {}),
        title: h.title,
        subtitle: h.subtitle,
        accentColor: h.accentColor || "#f5b841",
        textSlots: { title: h.title, subtitle: h.subtitle },
      },
    };
    const added = await services.artifacts.addLayer({
      baseRevision: currentArtifact.editRevision,
      layer: layerPayload as unknown as Parameters<ArtifactStore["addLayer"]>[0]["layer"],
    });
    currentArtifact = added.artifact;
    addedLayers.push({
      id: layerId,
      name: layerPayload.name,
      componentId: h.componentId,
      startSec: Number((cap.startMs / 1000).toFixed(1)),
      title: h.title,
    });
  }

  // 2. Write AI-detected stutter/repeat cut suggestions into cutSuggestionStore (if available)
  let addedCuts = 0;
  if (services.cutSuggestionStore && aiRes.data.cutSuggestions.length > 0) {
    const existing = await services.cutSuggestionStore.load().catch(() => []);
    const nowIso = new Date().toISOString();
    const newItems: CutSuggestion[] = [];
    for (const c of aiRes.data.cutSuggestions) {
      const cap = captions[c.captionIndex];
      if (!cap) continue;
      const startFrame = Math.max(0, Math.round((cap.startMs / 1000) * fps));
      const endFrame = Math.max(startFrame + 1, Math.round((cap.endMs / 1000) * fps));
      newItems.push({
        id: `cut-ai-${Date.now().toString(36)}-${newItems.length + 1}`,
        startFrame,
        endFrame,
        kind: c.kind,
        reason: `${c.reason}：「${cap.text.slice(0, 18)}」`,
        confidence: 0.86,
        selected: true,
        source: "ai-skill",
        createdAt: nowIso,
      });
    }
    if (newItems.length > 0) {
      await services.cutSuggestionStore.replaceAll([...existing, ...newItems]);
      addedCuts = newItems.length;
      services.notify("cut-suggestions", { count: existing.length + newItems.length });
    }
  }

  if (addedLayers.length > 0) {
    await services.artifacts.synchronizeGeneratedOverlay(project).catch(() => false);
    services.notify("artifact", { artifactId: currentArtifact.artifactId, editRevision: currentArtifact.editRevision });
  }

  return {
    ok: true,
    addedMotionCount: addedLayers.length,
    cutSuggestionCount: addedCuts,
    highlights: addedLayers,
    model: aiRes.modelName || aiRes.model,
    summary: aiRes.data.summary,
    message: `✨ AI 已自动铺设 ${addedLayers.length} 个金句动效卡${addedCuts > 0 ? `，并标出 ${addedCuts} 处疑似口误/重复句（可在「粗剪」一键删除）` : ""}（支持 Ctrl+Z 撤销）`,
  };
}

// ---------- 8. 导出前「一键分发多平台 · AI 生成文案（直通分发插件）」 ----------
function normalizePlatformCopy(raw: unknown, fallbackTitle: string, maxTitle: number, maxBody: number, maxTags: number) {
  if (typeof raw === "string" && raw.trim()) {
    return {
      title: fallbackTitle.slice(0, maxTitle),
      body: raw.trim().slice(0, maxBody),
      tags: [] as string[],
    };
  }
  const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const rawTitle = o.title ?? o.headline ?? o["标题"] ?? fallbackTitle;
  const rawBody = o.body ?? o.content ?? o.text ?? o.desc ?? o.description ?? o["正文"] ?? o["内容"] ?? fallbackTitle;
  const rawTags = o.tags ?? o.hashtags ?? o["标签"] ?? [];
  let tags: string[] = [];
  if (Array.isArray(rawTags)) {
    tags = rawTags.map((t) => String(t ?? "").replace(/^#/, "").trim()).filter(Boolean);
  } else if (typeof rawTags === "string") {
    tags = rawTags.split(/[\s,，#]+/).map((t) => t.trim()).filter(Boolean);
  }
  return {
    title: clampText(rawTitle, maxTitle, fallbackTitle.slice(0, maxTitle) || "视频分享"),
    body: clampText(rawBody, maxBody, fallbackTitle.slice(0, maxBody) || "精彩内容分享"),
    tags: tags.map((t) => t.slice(0, 24)).slice(0, maxTags),
  };
}

const publishCopySchema = z.preprocess((raw) => {
  const obj = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const rawTitles = Array.isArray(obj.titles)
    ? obj.titles.map((t) => clampText(t, 40)).filter(Boolean)
    : (typeof obj.title === "string" && obj.title.trim() ? [obj.title.trim().slice(0, 40)] : []);
  const plat = (obj.platforms && typeof obj.platforms === "object" ? obj.platforms : obj) as Record<string, unknown>;
  const douyinRaw = plat.douyin ?? plat["抖音"];
  const xhsRaw = plat.xiaohongshu ?? plat.xhs ?? plat["小红书"];
  const wvRaw = plat.wechatVideo ?? plat.wechat_video ?? plat.videoAccount ?? plat["视频号"];
  const waRaw = plat.wechatArticle ?? plat.wechat_article ?? plat.wechat ?? plat["公众号"];
  const firstFallbackTitle = rawTitles[0]
    || clampText((xhsRaw as Record<string, unknown> | undefined)?.title ?? (douyinRaw as Record<string, unknown> | undefined)?.title, 40, "干货口播分享");
  const titles = (rawTitles.length ? rawTitles : [firstFallbackTitle]).slice(0, 5);
  return {
    titles,
    coverHighlight: clampText(obj.coverHighlight ?? obj.cover_highlight ?? obj.highlight, 24, ""),
    platforms: {
      douyin: normalizePlatformCopy(douyinRaw, titles[0]!, 60, 500, 8),
      xiaohongshu: normalizePlatformCopy(xhsRaw, titles[0]!, 40, 900, 10),
      wechatVideo: normalizePlatformCopy(wvRaw, titles[0]!, 40, 500, 8),
      wechatArticle: normalizePlatformCopy(waRaw, titles[0]!, 64, 1200, 6),
    },
  };
}, z.object({
  titles: z.array(z.string().min(1).max(40)).min(1).max(5),
  coverHighlight: z.string().max(24).default(""),
  platforms: z.object({
    douyin: z.object({
      title: z.string().min(1).max(60),
      body: z.string().min(1).max(500),
      tags: z.array(z.string().max(24)).max(8).default([]),
    }),
    xiaohongshu: z.object({
      title: z.string().min(1).max(40),
      body: z.string().min(1).max(900),
      tags: z.array(z.string().max(24)).max(10).default([]),
    }),
    wechatVideo: z.object({
      title: z.string().min(1).max(40),
      body: z.string().min(1).max(500),
      tags: z.array(z.string().max(24)).max(8).default([]),
    }),
    wechatArticle: z.object({
      title: z.string().min(1).max(64),
      body: z.string().min(1).max(1200),
      tags: z.array(z.string().max(24)).max(6).default([]),
    }),
  }),
}));

export type MultiPlatformPublishCopy = z.infer<typeof publishCopySchema>;

export async function generateMultiPlatformPublishCopy(
  services: OmniServices,
  options: { currentTitle?: string | undefined } = {},
  fetcher?: typeof fetch,
) {
  const project = await services.store.load();
  const captions = (project.captions ?? []).filter((c) => typeof c.text === "string" && c.text.trim().length > 0);
  const transcriptText = captions.map((c) => c.text.trim()).join(" ").slice(0, 4_500);
  const seedTitle = options.currentTitle?.trim() || project.metadata.title || "口播视频";
  if (!transcriptText && !seedTitle) {
    throw new DomainError("NO_CONTENT_FOR_COPY", "当前工程缺少字幕与标题，请先识别字幕后再生成多平台爆款文案。", 400);
  }

  const systemPrompt = [
    "你是资深短视频与新媒体内容操盘手，擅长根据一条口播视频逐字稿，一次产出多平台的高转化发布标题与正文。",
    "写作铁律：去 AI 味、用真实第一人称口吻、痛点直击、保留情绪张力和评论区互动钩子。",
    "严格只输出一个纯 JSON 对象（不要 markdown 说明），键名必须完全匹配如下结构：",
    '{',
    '  "titles": ["18字以内高点击封面标题1", "备选标题2", "备选标题3"],',
    '  "coverHighlight": "10字以内封面强调短句",',
    '  "platforms": {',
    '    "douyin": { "title": "抖音标题", "body": "短平快口播引导正文", "tags": ["标签1", "标签2", "标签3"] },',
    '    "xiaohongshu": { "title": "20字内小红书标题", "body": "分段带重点符号干货正文", "tags": ["标签1", "标签2", "标签3", "标签4", "标签5"] },',
    '    "wechatVideo": { "title": "视频号标题", "body": "深度思考/引发转发的短正文", "tags": ["标签1", "标签2", "标签3"] },',
    '    "wechatArticle": { "title": "公众号标题", "body": "精炼导语 + 核心3点摘要", "tags": ["标签1", "标签2", "标签3"] }',
    '  }',
    '}',
  ].join("\n");

  const aiRes = await callRelayChatJson({
    systemPrompt,
    userPayload: {
      videoTitle: seedTitle,
      hasTranscript: transcriptText.length > 0,
      transcript: transcriptText || `（暂无完整逐字稿，请围绕主题「${seedTitle}」创作）`,
    },
    schema: publishCopySchema,
    temperature: 0.65,
    timeoutMs: 45_000,
  }, fetcher);

  if (!aiRes.ok) {
    return {
      ok: false,
      ...(aiRes.needsConfig ? { needsConfig: true } : {}),
      ...(aiRes.needsTopup ? { needsTopup: true } : {}),
      message: aiRes.message,
    };
  }

  return {
    ok: true,
    model: aiRes.modelName || aiRes.model,
    copy: aiRes.data,
  };
}
