// Kanvis Video Copyright (c) 2026 Kanvis Chen MIT License - https://opensource.org/licenses/MIT
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { cp, mkdir, readdir, readFile, realpath, rm, stat, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import ts from "typescript";
import { z } from "zod";

import { DomainError, type EditableLayer, type VisualArtifact } from "@visualhyper/core";
import { runCommand } from "@visualhyper/hyperframes-adapter";

import { callRelayChatJson } from "./ai-relay.js";
import type { ArtifactStore, ResolvedArtifact } from "./artifact-store.js";
import { assertPathInside } from "./paths.js";
import type { ProjectStore } from "./project-store.js";
import {
  detectLocalRemotionCli,
  inspectRemotionProject,
  type RemotionProtocolTimelineItem,
} from "./remotion-intake.js";

export type RemotionPropsHashInput = {
  sourceHash: string;
  componentId?: string | undefined;
  compositionId?: string | undefined;
  width: number;
  height: number;
  durationFrames: number;
  transparent: boolean;
  props: Record<string, unknown>;
};

export function stripInternalMotionProps(motionProps: Record<string, unknown> | undefined | null): Record<string, unknown> {
  if (!motionProps || typeof motionProps !== "object") return {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(motionProps)) {
    if (k.startsWith("_")) continue;
    out[k] = v;
  }
  return out;
}

function canonicalize(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => canonicalize(item));
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    if (key.startsWith("_")) continue;
    const v = (value as Record<string, unknown>)[key];
    if (v !== undefined) sorted[key] = canonicalize(v);
  }
  return sorted;
}

export function computeRemotionPropsHash(input: RemotionPropsHashInput): string {
  const payload = {
    sourceHash: String(input.sourceHash || ""),
    componentId: String(input.componentId || ""),
    compositionId: String(input.compositionId || ""),
    width: Math.round(Number(input.width) || 0),
    height: Math.round(Number(input.height) || 0),
    durationFrames: Math.round(Number(input.durationFrames) || 0),
    transparent: Boolean(input.transparent),
    props: canonicalize(stripInternalMotionProps(input.props)),
  };
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex").slice(0, 16);
}

/**
 * Recompute `_propsHash` and `_dirty` for `remotion-tsx` layers whenever layer dimensions,
 * duration, or non-`_` motionProps change. Used inside ArtifactStore so UI, internal AI, and MCP
 * all share identical dirty tracking.
 */
export function syncRemotionLayerDirtyState(layer: EditableLayer): EditableLayer {
  const mp = layer.motionProps as Record<string, unknown> | undefined;
  if (layer.kind !== "motion-component" || !mp || mp._runtime !== "remotion-tsx") return layer;
  const propsHash = computeRemotionPropsHash({
    sourceHash: String(mp._sourceHash ?? ""),
    componentId: layer.componentId,
    compositionId: typeof mp._compositionId === "string" ? mp._compositionId : layer.componentId,
    width: layer.width,
    height: layer.height,
    durationFrames: layer.durationFrames,
    transparent: Boolean(mp._transparent),
    props: mp,
  });
  const renderedPropsHash = typeof mp._renderedPropsHash === "string" ? mp._renderedPropsHash : "";
  const renderedAssetId = typeof mp._renderedAssetId === "string" ? mp._renderedAssetId : "";
  const dirty = propsHash !== renderedPropsHash || !renderedAssetId;
  if (mp._propsHash === propsHash && mp._dirty === dirty) return layer;
  return {
    ...layer,
    motionProps: {
      ...mp,
      _propsHash: propsHash,
      _dirty: dirty,
    },
  };
}

export function syncArtifactRemotionDirtyState(artifact: VisualArtifact): VisualArtifact {
  let changed = false;
  const nextLayers = artifact.editableLayers.map((layer) => {
    const synced = syncRemotionLayerDirtyState(layer);
    if (synced !== layer) changed = true;
    return synced;
  });
  return changed ? { ...artifact, editableLayers: nextLayers } : artifact;
}

/**
 * Strict BYO Remotion CLI resolution: NEVER falls back to `npx --yes` auto-download.
 */
export function resolveLocalRemotionBin(sourceDir: string): string {
  const { localRemotionBin } = detectLocalRemotionCli(sourceDir);
  if (!localRemotionBin) {
    throw new DomainError(
      "REMOTION_CLI_NOT_FOUND",
      "未检测到本机 Remotion CLI。Kanvis 不捆绑 Remotion 运行时，请先在您的 Remotion 工程目录执行 `npm install`，或配置环境变量 KANVIS_REMOTION_BIN。",
    );
  }
  return localRemotionBin;
}

type RemotionCacheEntry = {
  cacheKey: string;
  propsHash: string;
  mode: "video" | "still";
  transparent: boolean;
  frame?: number;
  assetId: string;
  relativePath: string;
  mimeType: string;
  createdAt: string;
};

type RemotionCacheIndex = {
  entries: Record<string, RemotionCacheEntry>;
};

const activeLayerRenders = new Map<string, AbortController>();

async function loadCacheIndex(projectDir: string): Promise<{ indexFile: string; index: RemotionCacheIndex }> {
  const cacheDir = assertPathInside(projectDir, path.join(projectDir, ".visualhyper", "remotion-cache"));
  const indexFile = assertPathInside(projectDir, path.join(cacheDir, "index.json"));
  await mkdir(cacheDir, { recursive: true });
  try {
    const parsed = JSON.parse(await readFile(indexFile, "utf8")) as RemotionCacheIndex;
    if (parsed && typeof parsed.entries === "object" && parsed.entries) {
      return { indexFile, index: parsed };
    }
  } catch { /* fresh index */ }
  return { indexFile, index: { entries: {} } };
}

async function saveCacheIndex(indexFile: string, index: RemotionCacheIndex): Promise<void> {
  await mkdir(path.dirname(indexFile), { recursive: true });
  await writeFile(indexFile, `${JSON.stringify(index, null, 2)}\n`, "utf8");
}

export async function importRemotionCompositionToProject(input: {
  projectDir: string;
  artifactStore: ArtifactStore;
  sourceDir: string;
  entryPoint?: string | undefined;
  compositionId?: string | undefined;
  startFrame?: number | undefined;
  durationFrames?: number | undefined;
  transparent?: boolean | undefined;
}): Promise<{
  artifact: ResolvedArtifact;
  layerId: string;
  level: "native" | "hosted" | "media";
  sourceHash: string;
  compositionId: string;
  entryPoint: string;
  editable: string[];
}> {
  const inspection = await inspectRemotionProject(input.sourceDir);
  const comp = input.compositionId
    ? inspection.components.find((c) => c.id === input.compositionId)
    : inspection.components[0];
  if (!comp) {
    throw new DomainError("REMOTION_COMPOSITION_NOT_FOUND", "未找到可导入的 Remotion <Composition>。");
  }
  const entryPoint = input.entryPoint ?? inspection.entryPoints[0] ?? comp.sourceFile ?? "src/index.ts";
  const resolvedSourceDir = await realpath(path.resolve(input.sourceDir));
  const packagesDir = assertPathInside(input.projectDir, path.join(input.projectDir, ".visualhyper", "remotion-packages"));
  const packageDir = assertPathInside(packagesDir, path.join(packagesDir, inspection.sourceHash));
  await mkdir(packagesDir, { recursive: true });
  if (!existsSync(packageDir)) {
    await cp(resolvedSourceDir, packageDir, {
      recursive: true,
      filter: (source) => !source.split(path.sep).some((part) => part === "node_modules" || part === ".git" || part === "dist"),
    });
  }
  await writeFile(path.join(packageDir, "kanvis.manifest.json"), JSON.stringify({ importedAt: new Date().toISOString(), sourceDir: resolvedSourceDir, inspection }, null, 2), "utf8");

  const initial = await input.artifactStore.load();
  if (!initial?.artifact.canvas) throw new DomainError("ARTIFACT_CANVAS_MISSING", "Kanvis 工程缺少画布。");
  const canvas = initial.artifact.canvas;
  const startFrame = Math.max(0, Math.min(canvas.durationFrames - 1, Math.round(input.startFrame ?? 0)));
  const rawDur = input.durationFrames ?? comp.durationInFrames ?? Math.min(150, canvas.durationFrames);
  const durationFrames = Math.max(1, Math.min(rawDur, canvas.durationFrames - startFrame));
  const width = Math.min(canvas.width, comp.width ?? canvas.width);
  const height = Math.min(canvas.height, comp.height ?? canvas.height);
  const x = Math.round((canvas.width - width) / 2);
  const y = Math.round((canvas.height - height) / 2);
  const transparent = Boolean(input.transparent ?? false);
  const defaultProps = comp.defaultProps ?? {};
  const propsSchema = comp.propsSchema ?? {};
  const propsHash = computeRemotionPropsHash({
    sourceHash: inspection.sourceHash,
    componentId: comp.id,
    compositionId: comp.id,
    width,
    height,
    durationFrames,
    transparent,
    props: defaultProps,
  });

  const layerId = `remotion-comp-${inspection.sourceHash}-${comp.id.toLowerCase().replace(/[^a-z0-9_-]/g, "")}-${Date.now().toString(36).slice(-4)}`;
  const artifact = await input.artifactStore.addLayer({
    baseRevision: initial.artifact.editRevision,
    layer: {
      id: layerId,
      name: `${inspection.sourceName} · ${comp.id}`,
      kind: "motion-component",
      text: String(defaultProps.title ?? defaultProps.headline ?? comp.id),
      startFrame,
      durationFrames,
      x,
      y,
      width,
      height,
      rotation: 0,
      opacity: 1,
      visible: true,
      locked: false,
      componentId: comp.id,
      backgroundOpacity: 0,
      motionProps: {
        ...defaultProps,
        _runtime: "remotion-tsx",
        _sourceHash: inspection.sourceHash,
        _sourceDir: resolvedSourceDir,
        _sourcePackage: `.visualhyper/remotion-packages/${inspection.sourceHash}`,
        _sourceName: inspection.sourceName,
        _entryMode: "composition",
        _entryPoint: entryPoint,
        _compositionId: comp.id,
        _transparent: transparent,
        _propsSchema: propsSchema,
        _propsHash: propsHash,
        _renderedPropsHash: "",
        _renderedAssetId: "",
        _renderedStillAssetId: "",
        _renderedStillFrame: 0,
        _dirty: true,
        _trusted: false,
      },
    },
  });

  return {
    artifact,
    layerId,
    level: inspection.level,
    sourceHash: inspection.sourceHash,
    compositionId: comp.id,
    entryPoint,
    editable: ["source", "timeline", "props", "timing", "position", "size", "opacity"],
  };
}

export async function importRemotionNativeToProject(input: {
  projectDir: string;
  artifactStore: ArtifactStore;
  sourceDir: string;
  compositionId?: string | undefined;
  entryPoint?: string | undefined;
  startFrame?: number | undefined;
  durationFrames?: number | undefined;
  transparent?: boolean | undefined;
}): Promise<{
  artifact: ResolvedArtifact;
  level: "native" | "hosted" | "media";
  sourceHash: string;
  componentCount: number;
  instanceCount: number;
  alreadyImportedCount: number;
  skippedOutOfRangeCount: number;
  editable: string[];
}> {
  const inspection = await inspectRemotionProject(input.sourceDir);
  // Fallback seamlessly to standard <Composition> import when no MOTION_COMPONENTS protocol exists
  if (!inspection.protocolComponents.length && inspection.components.length > 0) {
    const res = await importRemotionCompositionToProject(input);
    return {
      artifact: res.artifact,
      level: res.level,
      sourceHash: res.sourceHash,
      componentCount: inspection.components.length,
      instanceCount: 1,
      alreadyImportedCount: 0,
      skippedOutOfRangeCount: 0,
      editable: res.editable,
    };
  }
  if (!inspection.protocolComponents.length) {
    throw new DomainError("REMOTION_PROTOCOL_REQUIRED", "未找到可安全导入的 MOTION_COMPONENTS 协议或 <Composition> 定义。");
  }

  const resolvedSourceDir = await realpath(path.resolve(input.sourceDir));
  const packagesDir = assertPathInside(input.projectDir, path.join(input.projectDir, ".visualhyper", "remotion-packages"));
  const packageDir = assertPathInside(packagesDir, path.join(packagesDir, inspection.sourceHash));
  await mkdir(packagesDir, { recursive: true });
  if (!existsSync(packageDir)) {
    await cp(resolvedSourceDir, packageDir, {
      recursive: true,
      filter: (source) => !source.split(path.sep).some((part) => part === "node_modules" || part === ".git" || part === "dist"),
    });
  }
  await writeFile(path.join(packageDir, "kanvis.manifest.json"), JSON.stringify({ importedAt: new Date().toISOString(), sourceDir: resolvedSourceDir, inspection }, null, 2), "utf8");

  const initial = await input.artifactStore.load();
  if (!initial?.artifact.canvas) throw new DomainError("ARTIFACT_CANVAS_MISSING", "Kanvis 工程缺少画布。");
  let revision = initial.artifact.editRevision;
  let latest = initial;
  const canvas = initial.artifact.canvas;
  const timeline: RemotionProtocolTimelineItem[] = inspection.protocolTimeline.length
    ? inspection.protocolTimeline
    : inspection.protocolComponents.map((component, index) => ({
      componentId: component.id,
      startFrame: index * 90,
      durationInFrames: component.durationInFrames ?? 90,
    }));
  const inRangeTimeline = timeline.map((instance, sourceIndex) => ({ instance, sourceIndex })).filter(({ instance }) => instance.startFrame < canvas.durationFrames);
  let importedCount = 0;
  let alreadyImportedCount = 0;
  for (const { instance, sourceIndex } of inRangeTimeline) {
    const component = inspection.protocolComponents.find((entry) => entry.id === instance.componentId)!;
    const layerId = `remotion-native-${inspection.sourceHash}-${sourceIndex}`;
    if (latest.artifact.editableLayers.some((layer) => !layer.deleted && layer.id === layerId)) {
      alreadyImportedCount += 1;
      continue;
    }
    const position = instance.position ?? component.defaultPosition ?? { x: 0, y: 0, scale: 1 };
    const bounds = component.bounds ?? { x: 0, y: 0, width: Math.round(canvas.width * 0.7), height: Math.round(canvas.height * 0.2) };
    const startFrame = instance.startFrame;
    const durationFrames = Math.max(1, Math.min(instance.durationInFrames, canvas.durationFrames - startFrame));
    const width = Math.round(bounds.width * position.scale);
    const height = Math.round(bounds.height * position.scale);
    const mergedProps = { ...component.defaultProps, ...(instance.props ?? {}) };
    const transparent = Boolean(input.transparent ?? true);
    const propsHash = computeRemotionPropsHash({
      sourceHash: inspection.sourceHash,
      componentId: component.id,
      compositionId: component.id,
      width,
      height,
      durationFrames,
      transparent,
      props: mergedProps,
    });

    latest = await input.artifactStore.addLayer({
      baseRevision: revision,
      layer: {
        id: layerId,
        name: component.name,
        kind: "motion-component",
        text: String(mergedProps.title ?? component.name),
        startFrame,
        durationFrames,
        x: Math.round(bounds.x + position.x),
        y: Math.round(bounds.y + position.y),
        width,
        height,
        rotation: 0,
        opacity: 1,
        visible: true,
        locked: false,
        componentId: component.id,
        backgroundOpacity: instance.backgroundOpacity ?? 0,
        motionProps: {
          ...mergedProps,
          _propsSchema: component.propsSchema,
          _runtime: "remotion-tsx",
          _sourceHash: inspection.sourceHash,
          _sourceDir: resolvedSourceDir,
          _sourceIndex: sourceIndex,
          _sourcePackage: `.visualhyper/remotion-packages/${inspection.sourceHash}`,
          _sourceName: inspection.sourceName,
          _entryMode: "protocol",
          _entryPoint: component.sourceFile ?? "",
          _compositionId: component.id,
          _transparent: transparent,
          _propsHash: propsHash,
          _renderedPropsHash: "",
          _renderedAssetId: "",
          _renderedStillAssetId: "",
          _renderedStillFrame: 0,
          _dirty: true,
          _trusted: false,
        },
      },
    });
    revision = latest.artifact.editRevision;
    importedCount += 1;
  }
  return {
    artifact: latest,
    level: inspection.level,
    sourceHash: inspection.sourceHash,
    componentCount: inspection.protocolComponents.length,
    instanceCount: importedCount,
    alreadyImportedCount,
    skippedOutOfRangeCount: timeline.length - inRangeTimeline.length,
    editable: ["source", "timeline", "props", "timing", "position", "size", "opacity"],
  };
}

export type RemotionCliRunner = (
  command: string,
  args: string[],
  options: { cwd: string; env?: NodeJS.ProcessEnv | undefined; signal?: AbortSignal | undefined; maxOutputBytes?: number | undefined },
) => Promise<{ exitCode: number; stdout: string; stderr: string }>;

export type RenderRemotionPreviewInput = {
  projectDir: string;
  projectStore: ProjectStore;
  artifactStore: ArtifactStore;
  layerId?: string | undefined;
  sourceDir?: string | undefined;
  componentId?: string | undefined;
  props?: Record<string, unknown> | undefined;
  mode?: "video" | "still" | undefined;
  frame?: number | undefined;
  transparent?: boolean | undefined;
  force?: boolean | undefined;
  confirmedExecute: true;
  signal?: AbortSignal | undefined;
  cliRunner?: RemotionCliRunner | undefined;
  onArtifactUpdated?: ((artifact: ResolvedArtifact) => void) | undefined;
};

export type RenderRemotionPreviewResult = {
  assetId: string;
  outputFile: string;
  componentId: string;
  compositionId: string;
  mode: "video" | "still";
  transparent: boolean;
  frame?: number | undefined;
  propsHash: string;
  cached: boolean;
  runtime: "remotion-tsx";
  rendered: true;
  artifact?: ResolvedArtifact | undefined;
};

export async function renderRemotionPreview(input: RenderRemotionPreviewInput): Promise<RenderRemotionPreviewResult> {
  const mode: "video" | "still" = input.mode ?? "video";
  const current = await input.artifactStore.load();
  if (!current?.artifact.canvas) throw new DomainError("ARTIFACT_CANVAS_MISSING", "Kanvis 工程缺少画布。");
  const canvas = current.artifact.canvas;

  const targetLayer = input.layerId
    ? current.artifact.editableLayers.find((l) => !l.deleted && l.id === input.layerId)
    : undefined;
  if (input.layerId && !targetLayer) {
    throw new DomainError("LAYER_NOT_FOUND", `未找到目标 Remotion 图层：${input.layerId}`);
  }

  const mp = (targetLayer?.motionProps ?? {}) as Record<string, unknown>;
  const sourceDirRaw = input.sourceDir
    ?? (typeof mp._sourceDir === "string" && mp._sourceDir ? mp._sourceDir : undefined)
    ?? (typeof mp._sourcePackage === "string" && mp._sourcePackage ? path.join(input.projectDir, mp._sourcePackage) : undefined);
  if (!sourceDirRaw) {
    throw new DomainError("REMOTION_SOURCE_MISSING", "缺少 Remotion 工程源码目录（sourceDir / _sourceDir）。");
  }

  const entryMode: "composition" | "protocol" = mp._entryMode === "composition"
    ? "composition"
    : mp._entryMode === "protocol"
      ? "protocol"
      : input.componentId
        ? "protocol"
        : "composition";

  const componentId = input.componentId
    ?? targetLayer?.componentId
    ?? (typeof mp._compositionId === "string" ? mp._compositionId : "");
  if (!componentId) {
    throw new DomainError("REMOTION_COMPONENT_MISSING", "缺少 componentId / compositionId。");
  }

  const compositionId = (typeof mp._compositionId === "string" && mp._compositionId) ? mp._compositionId : componentId;
  const transparent = input.transparent !== undefined ? Boolean(input.transparent) : Boolean(mp._transparent);
  const frame = mode === "still" ? Math.max(0, Math.round(input.frame ?? 0)) : undefined;
  const userProps = stripInternalMotionProps(input.props ?? mp);

  const width = Math.max(64, Math.round(targetLayer?.width ?? canvas.width));
  const height = Math.max(64, Math.round(targetLayer?.height ?? canvas.height));
  const durationFrames = Math.max(1, Math.round(targetLayer?.durationFrames ?? canvas.durationFrames));
  const sourceHash = typeof mp._sourceHash === "string" && mp._sourceHash
    ? mp._sourceHash
    : (await inspectRemotionProject(sourceDirRaw)).sourceHash;

  const propsHash = computeRemotionPropsHash({
    sourceHash,
    componentId,
    compositionId,
    width,
    height,
    durationFrames,
    transparent,
    props: userProps,
  });

  const cacheKey = mode === "still"
    ? `${propsHash}-still-f${frame ?? 0}-${transparent ? "alpha" : "opaque"}`
    : `${propsHash}-video-${transparent ? "alpha" : "opaque"}`;

  // Concurrency guard for same layerId
  const lockKey = input.layerId ? `${input.projectDir}::${input.layerId}` : "";
  if (lockKey && activeLayerRenders.has(lockKey)) {
    throw new DomainError("RENDER_IN_PROGRESS", `图层 ${input.layerId} 正在渲染中，请稍候完成后再试。`, 409);
  }

  const controller = new AbortController();
  const onAbort = () => controller.abort();
  input.signal?.addEventListener("abort", onAbort, { once: true });
  if (lockKey) activeLayerRenders.set(lockKey, controller);

  const persistLayerWriteback = async (assetId: string): Promise<ResolvedArtifact | undefined> => {
    if (!input.layerId) return undefined;
    const latest = await input.artifactStore.load();
    const layerNow = latest?.artifact.editableLayers.find((l) => !l.deleted && l.id === input.layerId);
    if (!latest || !layerNow) return undefined;
    const curMp = (layerNow.motionProps ?? {}) as Record<string, unknown>;
    const nextMp: Record<string, unknown> = {
      ...curMp,
      ...userProps,
      _transparent: transparent,
      _propsHash: propsHash,
      _trusted: true,
      ...(mode === "still"
        ? { _renderedStillAssetId: assetId, _renderedStillFrame: frame ?? 0 }
        : { _renderedAssetId: assetId, _renderedPropsHash: propsHash, _dirty: false }),
    };
    const updated = await input.artifactStore.updateLayer({
      baseRevision: latest.artifact.editRevision,
      layerId: input.layerId,
      patch: { motionProps: nextMp },
    });
    input.onArtifactUpdated?.(updated);
    return updated;
  };

  try {
    // 1. Check incremental cache
    const { indexFile, index } = await loadCacheIndex(input.projectDir);
    const cachedEntry = !input.force ? index.entries[cacheKey] : undefined;
    if (cachedEntry) {
      const cachedAbs = assertPathInside(input.projectDir, path.join(input.projectDir, cachedEntry.relativePath));
      const cachedStat = await stat(cachedAbs).catch(() => null);
      if (cachedStat?.isFile() && cachedStat.size > 0) {
        const updatedArtifact = await persistLayerWriteback(cachedEntry.assetId);
        return {
          assetId: cachedEntry.assetId,
          outputFile: cachedAbs,
          componentId,
          compositionId,
          mode,
          transparent,
          ...(frame !== undefined ? { frame } : {}),
          propsHash,
          cached: true,
          runtime: "remotion-tsx",
          rendered: true,
          ...(updatedArtifact ? { artifact: updatedArtifact } : {}),
        };
      }
    }

    // 2. Resolve BYO Remotion CLI (no npx --yes auto-download!)
    const sourceDir = await realpath(path.resolve(sourceDirRaw));
    const remotionBin = input.cliRunner ? (detectLocalRemotionCli(sourceDir).localRemotionBin ?? "remotion") : resolveLocalRemotionBin(sourceDir);
    const runner: RemotionCliRunner = input.cliRunner
      ?? ((cmd, args, opts) => runCommand(cmd, args, {
        cwd: opts.cwd,
        ...(opts.env ? { env: opts.env } : {}),
        ...(opts.signal ? { signal: opts.signal } : {}),
        ...(opts.maxOutputBytes !== undefined ? { maxOutputBytes: opts.maxOutputBytes } : {}),
      }));

    // 3. Prepare entry file & temporary --props JSON
    const assetsDir = assertPathInside(input.projectDir, path.join(input.projectDir, "assets"));
    await mkdir(assetsDir, { recursive: true });
    const ext = mode === "still" ? ".png" : transparent ? ".webm" : ".mp4";
    const mimeType = mode === "still" ? "image/png" : transparent ? "video/webm" : "video/mp4";
    const assetKind = mode === "still" ? "image" : "video";
    const assetId = `asset-remotion-${mode}-${propsHash}-${Date.now().toString(36)}`;
    const relativePath = `assets/${assetId}${ext}`;
    const targetFile = assertPathInside(assetsDir, path.join(assetsDir, `${assetId}${ext}`));

    const tmpBase = os.tmpdir();
    await mkdir(tmpBase, { recursive: true }).catch(() => undefined);
    const propsFile = path.join(tmpBase, `kanvis-remotion-props-${randomUUID()}.json`);
    await writeFile(propsFile, JSON.stringify(userProps), "utf8");

    let entryAbs = "";
    let renderCompositionId = compositionId;
    let tempWrapperFile = "";

    try {
      if (entryMode === "composition") {
        const relEntry = typeof mp._entryPoint === "string" && mp._entryPoint ? mp._entryPoint : "src/index.ts";
        const useCopy = Boolean(mp._usePackageCopy);
        const pkgRel = typeof mp._sourcePackage === "string" && mp._sourcePackage ? mp._sourcePackage : "";
        const pkgEntryCandidate = pkgRel ? path.resolve(input.projectDir, pkgRel, relEntry) : "";
        const origEntryCandidate = path.resolve(sourceDir, relEntry);
        if (useCopy && pkgEntryCandidate && existsSync(pkgEntryCandidate)) {
          entryAbs = await realpath(assertPathInside(input.projectDir, pkgEntryCandidate));
        } else if (existsSync(origEntryCandidate)) {
          entryAbs = await realpath(assertPathInside(sourceDir, origEntryCandidate));
        } else if (pkgEntryCandidate && existsSync(pkgEntryCandidate)) {
          entryAbs = await realpath(assertPathInside(input.projectDir, pkgEntryCandidate));
        } else {
          throw new DomainError("REMOTION_ENTRY_MISSING", `未找到 Remotion 入口文件：${relEntry}`);
        }
      } else {
        // Protocol mode: locate component sourceFile and create wrapper without static defaultProps overriding --props
        const inspection = await inspectRemotionProject(sourceDir);
        const component = inspection.protocolComponents.find((entry) => entry.id === componentId);
        if (!component?.sourceFile) {
          throw new DomainError("REMOTION_COMPONENT_SOURCE_MISSING", "未定位该 TSX 组件的源文件。");
        }
        const sourceFile = await realpath(assertPathInside(sourceDir, path.resolve(sourceDir, component.sourceFile)));
        assertPathInside(sourceDir, sourceFile);
        tempWrapperFile = path.join(sourceDir, `.kanvis-native-preview-${randomUUID()}.tsx`);
        const relativeImport = `./${path.relative(sourceDir, sourceFile).replaceAll("\\", "/").replace(/\.(?:tsx?|jsx?)$/i, "")}`;
        renderCompositionId = "KanvisNativePreview";
        const wrapper = [
          `import React from "react";`,
          `import { Composition, registerRoot } from "remotion";`,
          `import * as Pack from ${JSON.stringify(relativeImport)};`,
          `const item = (Pack.MOTION_COMPONENTS ?? []).find((entry: any) => entry.id === ${JSON.stringify(component.id)});`,
          `if (!item?.component) throw new Error("Kanvis component not found");`,
          `const Comp = (incomingProps: Record<string, unknown>) => React.createElement(item.component, { ...(item.defaultProps ?? {}), ...incomingProps });`,
          `const Root = () => <Composition id=${JSON.stringify(renderCompositionId)} component={Comp} durationInFrames={${durationFrames}} fps={${canvas.fps}} width={${width}} height={${height}} defaultProps={{}} />;`,
          `registerRoot(Root);`,
          ``,
        ].join("\n");
        await writeFile(tempWrapperFile, wrapper, "utf8");
        entryAbs = tempWrapperFile;
      }

      const cliArgs = mode === "still"
        ? [
          "still",
          entryAbs,
          renderCompositionId,
          targetFile,
          `--frame=${frame ?? 0}`,
          `--props=${propsFile}`,
          "--image-format=png",
          "--overwrite",
        ]
        : transparent
          ? [
            "render",
            entryAbs,
            renderCompositionId,
            targetFile,
            `--props=${propsFile}`,
            "--codec=vp9",
            "--pixel-format=yuva420p",
            "--image-format=png",
            "--overwrite",
          ]
          : [
            "render",
            entryAbs,
            renderCompositionId,
            targetFile,
            `--props=${propsFile}`,
            "--codec=h264",
            "--pixel-format=yuv420p",
            "--overwrite",
          ];

      const browserBin = process.env.KANVIS_BROWSER_BIN?.trim();
      if (browserBin && existsSync(browserBin)) {
        cliArgs.push(`--browser-executable=${browserBin}`);
      }

      const sourceNodeModules = path.join(sourceDir, "node_modules");
      const childEnv: NodeJS.ProcessEnv = {};
      if (existsSync(sourceNodeModules)) {
        childEnv.NODE_PATH = process.env.NODE_PATH
          ? `${sourceNodeModules}${path.delimiter}${process.env.NODE_PATH}`
          : sourceNodeModules;
      }

      let spawnCmd = remotionBin;
      let spawnArgs = cliArgs;
      if (!input.cliRunner && process.platform === "win32" && /\.(cmd|bat)$/i.test(remotionBin)) {
        const binDir = path.dirname(remotionBin);
        const jsCandidates = [
          path.resolve(binDir, "..", "@remotion", "cli", "remotion-cli.js"),
          path.resolve(binDir, "..", "@remotion", "cli", "remotion-cli.mjs"),
        ];
        const cliScript = jsCandidates.find((cand) => existsSync(cand));
        if (cliScript) {
          spawnCmd = process.execPath;
          spawnArgs = [cliScript, ...cliArgs];
          childEnv.ELECTRON_RUN_AS_NODE = "1";
        } else {
          spawnCmd = process.env.ComSpec || "cmd.exe";
          spawnArgs = ["/d", "/c", remotionBin, ...cliArgs];
        }
      }

      const hasChildEnv = Object.keys(childEnv).length > 0;
      const result = await runner(spawnCmd, spawnArgs, {
        cwd: sourceDir,
        ...(hasChildEnv ? { env: childEnv } : {}),
        signal: controller.signal,
        maxOutputBytes: 8 * 1024 * 1024,
      });
      if (result.exitCode !== 0) {
        await unlink(targetFile).catch(() => undefined);
        throw new DomainError(
          "REMOTION_NATIVE_RENDER_FAILED",
          `Remotion CLI 渲染失败：${(result.stderr || result.stdout).trim().slice(-2_000)}`,
        );
      }
    } finally {
      await unlink(propsFile).catch(() => undefined);
      if (tempWrapperFile) await unlink(tempWrapperFile).catch(() => undefined);
    }

    await input.projectStore.addAsset({
      asset: {
        id: assetId,
        kind: assetKind,
        name: `${typeof mp._sourceName === "string" && mp._sourceName ? mp._sourceName : path.basename(sourceDir)}-${componentId}-${mode}${ext}`,
        relativePath,
        mimeType,
        role: "motion_card",
        width,
        height,
        ...(mode === "video" ? { durationMs: Math.round((durationFrames / Math.max(1, canvas.fps)) * 1_000), fps: canvas.fps } : {}),
        ...(transparent ? { hasAlpha: true, codec: mode === "video" ? "vp9" : "png" } : { codec: mode === "video" ? "h264" : "png" }),
      },
    });

    index.entries[cacheKey] = {
      cacheKey,
      propsHash,
      mode,
      transparent,
      ...(frame !== undefined ? { frame } : {}),
      assetId,
      relativePath,
      mimeType,
      createdAt: new Date().toISOString(),
    };
    await saveCacheIndex(indexFile, index);

    const updatedArtifact = await persistLayerWriteback(assetId);
    return {
      assetId,
      outputFile: targetFile,
      componentId,
      compositionId,
      mode,
      transparent,
      ...(frame !== undefined ? { frame } : {}),
      propsHash,
      cached: false,
      runtime: "remotion-tsx",
      rendered: true,
      ...(updatedArtifact ? { artifact: updatedArtifact } : {}),
    };
  } finally {
    input.signal?.removeEventListener("abort", onAbort);
    if (lockKey && activeLayerRenders.get(lockKey) === controller) {
      activeLayerRenders.delete(lockKey);
    }
  }
}

function validateTypeScriptSyntax(filePath: string, content: string): string[] {
  const result = ts.transpileModule(content, {
    fileName: filePath,
    reportDiagnostics: true,
    compilerOptions: {
      jsx: ts.JsxEmit.React,
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
    },
  });
  const errors = (result.diagnostics ?? [])
    .filter((d) => d.category === ts.DiagnosticCategory.Error)
    .map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"));
  return errors;
}

/**
 * P2 L3: AI One-Click Prop Extraction.
 * Strictly modifies ONLY the project-local copy inside `.visualhyper/remotion-packages/<hash>`.
 * NEVER touches user's original `_sourceDir`. Auto-rolls back from snapshot on TS/inspect failure.
 */
export async function extractRemotionPropsWithAI(input: {
  projectDir: string;
  artifactStore: ArtifactStore;
  layerId: string;
  onArtifactUpdated?: ((artifact: ResolvedArtifact) => void) | undefined;
}): Promise<{
  ok: boolean;
  layerId: string;
  sourceHash: string;
  propsSchema: Record<string, unknown>;
  modifiedFiles: string[];
  artifact: ResolvedArtifact;
}> {
  const resolved = await input.artifactStore.load();
  const layer = resolved?.artifact.editableLayers.find((l) => !l.deleted && l.id === input.layerId);
  if (!resolved || !layer) throw new DomainError("LAYER_NOT_FOUND", `未找到图层：${input.layerId}`);
  const mp = (layer.motionProps ?? {}) as Record<string, unknown>;
  if (mp._runtime !== "remotion-tsx" || typeof mp._sourcePackage !== "string" || !mp._sourcePackage) {
    throw new DomainError("REMOTION_PACKAGE_MISSING", "当前图层不是已托管的 Remotion 工程副本，无法抽参。");
  }

  const packagesRoot = assertPathInside(input.projectDir, path.join(input.projectDir, ".visualhyper", "remotion-packages"));
  const packageDir = assertPathInside(packagesRoot, path.resolve(input.projectDir, mp._sourcePackage));
  const dirInfo = await stat(packageDir).catch(() => null);
  if (!dirInfo?.isDirectory()) {
    throw new DomainError("REMOTION_PACKAGE_NOT_FOUND", "项目内 Remotion 工程副本不存在。");
  }

  // Collect TS/TSX files inside package copy
  const tsFiles: Array<{ rel: string; abs: string; content: string }> = [];
  async function scan(dir: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === "node_modules" || entry.name === ".git" || entry.name === "dist") continue;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) await scan(abs);
      else if (entry.isFile() && /\.(tsx?|jsx?)$/i.test(entry.name)) {
        const content = await readFile(abs, "utf8");
        tsFiles.push({ rel: path.relative(packageDir, abs).split(path.sep).join("/"), abs, content });
      }
    }
  }
  await scan(packageDir);
  if (tsFiles.length === 0) {
    throw new DomainError("REMOTION_NO_TS_FILES", "副本目录中没有可抽参的 TS/TSX 源文件。");
  }

  const aiRespSchema = z.object({
    files: z.array(z.object({
      path: z.string().min(1),
      content: z.string().min(1),
    }).strict()).min(1).max(10),
    summary: z.string().optional(),
  });

  const aiRes = await callRelayChatJson({
    systemPrompt: [
      "你是资深 Remotion / TypeScript 工程师。",
      "请把给定 Remotion 组件中硬编码的中文文案、核心数字和主题色提取为可编辑参数（在 <Composition> 上提供 defaultProps + Zod schema = z.object({...})，或导出 MOTION_COMPONENTS 与 propsSchema）。",
      "严禁修改业务逻辑结构或破坏现有 import；只输出纯 JSON：{\"files\":[{\"path\":\"相对路径\",\"content\":\"完整修改后的文件内容\"}],\"summary\":\"简短说明\"}。",
    ].join("\n"),
    userPayload: {
      compositionId: mp._compositionId ?? layer.componentId,
      files: tsFiles.slice(0, 6).map((f) => ({ path: f.rel, content: f.content.slice(0, 14_000) })),
    },
    schema: aiRespSchema,
    temperature: 0.15,
    timeoutMs: 45_000,
  });

  if (!aiRes.ok) {
    throw new DomainError("AI_EXTRACT_PROPS_FAILED", aiRes.message || "AI 抽参请求失败，请检查模型配置。");
  }

  // Backup snapshot before mutating packageDir
  const backupDir = assertPathInside(packagesRoot, `${packageDir}.bak-${Date.now()}`);
  await cp(packageDir, backupDir, { recursive: true });

  const modifiedFiles: string[] = [];
  try {
    for (const fileEdit of aiRes.data.files) {
      const targetAbs = assertPathInside(packageDir, path.resolve(packageDir, fileEdit.path));
      const syntaxErrors = validateTypeScriptSyntax(targetAbs, fileEdit.content);
      if (syntaxErrors.length > 0) {
        throw new Error(`文件 ${fileEdit.path} TypeScript 语法检查未通过：${syntaxErrors[0]}`);
      }
      await writeFile(targetAbs, fileEdit.content, "utf8");
      modifiedFiles.push(fileEdit.path);
    }

    const postInspect = await inspectRemotionProject(packageDir);
    const compId = String(mp._compositionId ?? layer.componentId ?? "");
    const matchedComp = postInspect.components.find((c) => c.id === compId) ?? postInspect.components[0];
    const matchedProto = postInspect.protocolComponents.find((c) => c.id === compId) ?? postInspect.protocolComponents[0];
    const nextSchema = (matchedComp?.propsSchema && Object.keys(matchedComp.propsSchema).length > 0)
      ? matchedComp.propsSchema
      : (matchedProto?.propsSchema && Object.keys(matchedProto.propsSchema).length > 0)
        ? matchedProto.propsSchema
        : null;

    if (!nextSchema) {
      throw new Error("抽参后未能静态解析出非空的 propsSchema，已自动回滚副本。");
    }

    const nextDefaults = matchedComp?.defaultProps ?? matchedProto?.defaultProps ?? {};
    const nextMp: Record<string, unknown> = {
      ...nextDefaults,
      ...mp,
      _propsSchema: nextSchema,
      _sourceHash: postInspect.sourceHash,
      _usePackageCopy: true,
      _dirty: true,
    };

    const updated = await input.artifactStore.updateLayer({
      baseRevision: resolved.artifact.editRevision,
      layerId: input.layerId,
      patch: { motionProps: nextMp },
    });
    input.onArtifactUpdated?.(updated);

    // Clean up backup after successful verification
    await rm(backupDir, { recursive: true, force: true }).catch(() => undefined);

    return {
      ok: true,
      layerId: input.layerId,
      sourceHash: postInspect.sourceHash,
      propsSchema: nextSchema,
      modifiedFiles,
      artifact: updated,
    };
  } catch (err) {
    // Auto rollback from snapshot backup
    await rm(packageDir, { recursive: true, force: true }).catch(() => undefined);
    await cp(backupDir, packageDir, { recursive: true }).catch(() => undefined);
    await rm(backupDir, { recursive: true, force: true }).catch(() => undefined);
    throw new DomainError(
      "AI_EXTRACT_PROPS_ROLLED_BACK",
      `AI 抽参未通过校验，已自动恢复副本快照：${err instanceof Error ? err.message : String(err)}`,
    );
  }
}
