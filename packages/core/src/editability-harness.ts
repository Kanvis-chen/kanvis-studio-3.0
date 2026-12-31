// Kanvis Video Copyright (c) 2026 Kanvis Chen MIT License - https://opensource.org/licenses/MIT
import type { VisualArtifact, EditableLayer } from "./artifact.js";
import type { VisualHyperProject } from "./model.js";
import { getMotionCatalogItem } from "./motion-protocol.js";

export type EditabilityMode = "warn" | "strict";
export type EditabilityGateName = "schema" | "motion_intake" | "timeline_invariant" | "editability";
export type EditabilitySeverity = "error" | "warning";

export type EditabilityIssue = {
  gate: EditabilityGateName;
  code: string;
  severity: EditabilitySeverity;
  layerId?: string | undefined;
  message: string;
  suggestion: string;
};

export type EditabilityMetrics = {
  captionEditableRatio: number;
  motionParamEditableRatio: number;
  bakedLayerRatio: number;
};

export type EditabilityReport = {
  passed: boolean;
  mode: EditabilityMode;
  metrics: EditabilityMetrics;
  issues: EditabilityIssue[];
};

export type EditabilityHarnessOptions = {
  mode?: EditabilityMode | undefined;
  minCaptionEditableRatio?: number | undefined;
  minMotionParamEditableRatio?: number | undefined;
  maxBakedLayerRatio?: number | undefined;
  safeMarginRatio?: number | undefined;
};

function roundRatio(value: number): number {
  return Number(Math.max(0, Math.min(1, value)).toFixed(4));
}

function isEditableMotionLayer(layer: EditableLayer): boolean {
  if (layer.kind !== "motion-component") return false;
  if (getMotionCatalogItem(layer.componentId)) return true;
  const mp = (layer.motionProps ?? {}) as Record<string, unknown>;
  const hasRuntime = typeof mp._runtime === "string" && mp._runtime.trim().length > 0;
  const schema = mp._propsSchema;
  const hasSchema = Boolean(schema && typeof schema === "object" && !Array.isArray(schema) && Object.keys(schema as Record<string, unknown>).length > 0);
  return hasRuntime && hasSchema;
}

export function evaluateEditability(
  project: Pick<VisualHyperProject, "assets" | "captions" | "settings"> | null | undefined,
  artifact: Pick<VisualArtifact, "canvas" | "editableLayers"> | null | undefined,
  options: EditabilityHarnessOptions = {},
): EditabilityReport {
  const mode: EditabilityMode = options.mode ?? "warn";
  const minCaptionEditableRatio = options.minCaptionEditableRatio ?? 0.5;
  const minMotionParamEditableRatio = options.minMotionParamEditableRatio ?? 0.5;
  const maxBakedLayerRatio = options.maxBakedLayerRatio ?? 0.5;
  const safeMarginRatio = options.safeMarginRatio ?? 0.045;

  const issues: EditabilityIssue[] = [];
  const rawLayers = artifact?.editableLayers ?? [];
  const activeLayers = rawLayers.filter((l) => !l.deleted);
  const assetsById = new Map((project?.assets ?? []).map((a) => [a.id, a]));
  const canvas = artifact?.canvas ?? {
    width: project?.settings.width ?? 1920,
    height: project?.settings.height ?? 1080,
    fps: project?.settings.fps ?? 30,
    durationFrames: Math.max(1, Math.round(((project?.settings.durationMs ?? 30_000) / 1000) * (project?.settings.fps ?? 30))),
  };
  const canvasWidth = Math.max(1, canvas.width);
  const canvasDuration = Math.max(1, canvas.durationFrames);

  // ── Gate 1: Schema Gate (HARNESS_FLAT_DELIVERABLE) ──
  const captionCount = (project?.captions?.length ?? 0) + activeLayers.filter((l) => l.kind === "caption").length;
  const videoLayers = activeLayers.filter((l) => l.kind === "video");
  const nonAudioLayers = activeLayers.filter((l) => l.kind !== "audio");
  if (nonAudioLayers.length === 1 && videoLayers.length === 1 && captionCount === 0) {
    const onlyVideo = videoLayers[0]!;
    const coversMost = onlyVideo.durationFrames >= Math.max(1, Math.round(canvasDuration * 0.85));
    const asset = onlyVideo.assetId ? assetsById.get(onlyVideo.assetId) : undefined;
    const isBakedDeliverable = asset?.role === "deliverable_video_9x16" || asset?.role === "deliverable_video_16x9";
    if (coversMost || isBakedDeliverable) {
      issues.push({
        gate: "schema",
        code: "HARNESS_FLAT_DELIVERABLE",
        severity: "error",
        layerId: onlyVideo.id,
        message: "检测到单条拍扁成片视频轨（无字幕轨、无其他可编辑图文/动效层），不能冒充可编辑剪辑工程。",
        suggestion: "请保留底片人声/画面分轨，并通过 caption 轨与 motion-component 动效图层分别挂载字幕和包装卡片。",
      });
    }
  }

  // ── Gate 2: Motion Intake Gate (HARNESS_BAKED_MOTION) ──
  const motionComponents = activeLayers.filter((l) => l.kind === "motion-component");
  let editableMotionCount = 0;
  let bakedMotionCardCount = 0;

  for (const layer of motionComponents) {
    if (isEditableMotionLayer(layer)) {
      editableMotionCount += 1;
    } else {
      issues.push({
        gate: "motion_intake",
        code: "HARNESS_BAKED_MOTION",
        severity: "error",
        layerId: layer.id,
        message: `动效图层「${layer.name ?? layer.id}」未命中内置 MOTION_CATALOG 且缺少完整的 _runtime / _propsSchema 定义。`,
        suggestion: "请使用内置 MOTION_CATALOG 组件，或通过 Remotion 原生/Composition 导入接口写入 _runtime 与 _propsSchema。",
      });
    }
  }

  for (const layer of activeLayers) {
    if (layer.kind !== "video" && layer.kind !== "image") continue;
    const asset = layer.assetId ? assetsById.get(layer.assetId) : undefined;
    if (asset?.role === "motion_card" && !asset.allowBakedMedia) {
      bakedMotionCardCount += 1;
      issues.push({
        gate: "motion_intake",
        code: "HARNESS_BAKED_MOTION",
        severity: "error",
        layerId: layer.id,
        message: `资产「${asset.name}」语义角色为 motion_card，却以黑盒 ${layer.kind} 媒体形式挂载且未声明 allowBakedMedia: true。`,
        suggestion: "请将动效卡片改为可编辑的 motion-component 图层；若确需烘焙视频兜底，请在资产登记时显式设置 allowBakedMedia: true。",
      });
    }
  }

  // ── Gate 3: Timeline Invariant Gate ──
  const seenIds = new Set<string>();
  const captionLayers: EditableLayer[] = [];
  for (const layer of activeLayers) {
    if (seenIds.has(layer.id)) {
      issues.push({
        gate: "timeline_invariant",
        code: "HARNESS_DUPLICATE_LAYER_ID",
        severity: "error",
        layerId: layer.id,
        message: `时间轴存在重复图层 ID：${layer.id}。`,
        suggestion: "请确保每个图层的 id 在当前工程内全局唯一。",
      });
    }
    seenIds.add(layer.id);

    const endFrame = layer.startFrame + layer.durationFrames;
    if (layer.startFrame < 0 || layer.durationFrames <= 0 || endFrame > canvasDuration) {
      issues.push({
        gate: "timeline_invariant",
        code: "HARNESS_LAYER_OUT_OF_BOUNDS",
        severity: "error",
        layerId: layer.id,
        message: `图层「${layer.name ?? layer.id}」时间范围 [${layer.startFrame}, ${endFrame}) 超出画布总时长 [0, ${canvasDuration}]。`,
        suggestion: "请调整图层 startFrame / durationFrames 使其落在画布时长内，或扩展画布 durationFrames。",
      });
    }

    if (layer.mediaStartFrame !== undefined && (!Number.isFinite(layer.mediaStartFrame) || layer.mediaStartFrame < 0)) {
      issues.push({
        gate: "timeline_invariant",
        code: "HARNESS_INVALID_MEDIA_START",
        severity: "error",
        layerId: layer.id,
        message: `图层「${layer.name ?? layer.id}」的 mediaStartFrame (${String(layer.mediaStartFrame)}) 非法。`,
        suggestion: "请将 mediaStartFrame 设为大于等于 0 的整数帧号。",
      });
    }

    if (layer.kind === "caption") {
      captionLayers.push(layer);
      const minSafeX = Math.floor(canvasWidth * safeMarginRatio);
      const maxSafeRight = Math.ceil(canvasWidth * (1 - safeMarginRatio));
      const rightEdge = layer.x + layer.width;
      if (layer.x < minSafeX || rightEdge > maxSafeRight) {
        issues.push({
          gate: "timeline_invariant",
          code: "HARNESS_CAPTION_OVERFLOW",
          severity: "warning",
          layerId: layer.id,
          message: `字幕图层「${layer.name ?? layer.id}」水平范围 [${Math.round(layer.x)}, ${Math.round(rightEdge)}] 超出安全区 [${minSafeX}, ${maxSafeRight}]。`,
          suggestion: `请调整字幕 x 与 width 使其保持在 [${minSafeX}, ${maxSafeRight}] 安全区内，避免在移动端被裁切。`,
        });
      }
    }
  }

  // Check overlapping captions on timeline
  const sortedCaptions = [...captionLayers].sort((a, b) => a.startFrame - b.startFrame);
  for (let i = 1; i < sortedCaptions.length; i += 1) {
    const prev = sortedCaptions[i - 1]!;
    const curr = sortedCaptions[i]!;
    if (curr.startFrame < prev.startFrame + prev.durationFrames) {
      issues.push({
        gate: "timeline_invariant",
        code: "HARNESS_CAPTION_OVERFLOW",
        severity: "warning",
        layerId: curr.id,
        message: `字幕「${curr.name ?? curr.id}」(${curr.startFrame}f) 与前一条字幕「${prev.name ?? prev.id}」(${prev.startFrame + prev.durationFrames}f) 存在时间重叠。`,
        suggestion: "请缩短前一条字幕的 durationFrames 或延后当前字幕的 startFrame 消除重叠。",
      });
    }
  }

  // Also check project.captions overlaps
  const sortedProjCaps = [...(project?.captions ?? [])].sort((a, b) => a.startMs - b.startMs);
  for (let i = 1; i < sortedProjCaps.length; i += 1) {
    const prev = sortedProjCaps[i - 1]!;
    const curr = sortedProjCaps[i]!;
    if (curr.startMs < prev.endMs) {
      issues.push({
        gate: "timeline_invariant",
        code: "HARNESS_CAPTION_OVERFLOW",
        severity: "warning",
        layerId: curr.id,
        message: `项目字幕「${curr.id}」(${curr.startMs}ms) 与前一条字幕「${prev.id}」(${prev.endMs}ms) 时间重叠。`,
        suggestion: "请使用 caption.updateTiming 修正字幕起止毫秒，避免同轨双行叠字。",
      });
    }
  }

  // ── Gate 4: Editability Gate (HARNESS_LOW_EDITABILITY) ──
  const editableCaptionCount = (project?.captions?.length ?? 0) + captionLayers.filter((l) => !l.locked && l.allowedEdits.includes("text")).length;
  const totalCaptionEntries = (project?.captions?.length ?? 0) + captionLayers.length;
  const captionEditableRatio = totalCaptionEntries > 0 ? roundRatio(editableCaptionCount / totalCaptionEntries) : 1;

  const totalMotionCandidates = motionComponents.length + bakedMotionCardCount;
  const motionParamEditableRatio = totalMotionCandidates > 0 ? roundRatio(editableMotionCount / totalMotionCandidates) : 1;

  const visualLayers = activeLayers.filter((l) => l.kind !== "audio");
  const bakedLayersCount = bakedMotionCardCount + activeLayers.filter((l) => {
    if (l.kind !== "video") return false;
    const asset = l.assetId ? assetsById.get(l.assetId) : undefined;
    return asset?.role === "deliverable_video_9x16" || asset?.role === "deliverable_video_16x9";
  }).length;
  const bakedLayerRatio = visualLayers.length > 0 ? roundRatio(bakedLayersCount / visualLayers.length) : 0;

  if (
    (totalCaptionEntries > 0 && captionEditableRatio < minCaptionEditableRatio)
    || (totalMotionCandidates > 0 && motionParamEditableRatio < minMotionParamEditableRatio)
    || bakedLayerRatio > maxBakedLayerRatio
  ) {
    issues.push({
      gate: "editability",
      code: "HARNESS_LOW_EDITABILITY",
      severity: "error",
      message: `工程整体可编辑度未达标（字幕可编辑率 ${(captionEditableRatio * 100).toFixed(0)}%，动效参数可编辑率 ${(motionParamEditableRatio * 100).toFixed(0)}%，黑盒烘焙占比 ${(bakedLayerRatio * 100).toFixed(0)}%）。`,
      suggestion: "请优先使用内置可编辑动效组件或 Remotion 参数化组件，并保持字幕为独立可编辑字幕轨。",
    });
  }

  const hasError = issues.some((issue) => issue.severity === "error");
  const passed = mode === "strict" ? !hasError : true;

  return {
    passed,
    mode,
    metrics: {
      captionEditableRatio,
      motionParamEditableRatio,
      bakedLayerRatio,
    },
    issues,
  };
}
