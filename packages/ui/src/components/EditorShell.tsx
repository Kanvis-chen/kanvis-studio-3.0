// Kanvis Video Copyright (c) 2026 Kanvis Chen MIT License - https://opensource.org/licenses/MIT
// SpaceCut-inspired Three-Region Single-Stage Workbench:
//   [48px Icon Rail] + [272px Context Panel (collapsible)] + [70%+ Large Canvas + Transport Bar]
//   + [Bottom Semantic 5-Track Timeline]

import {
  ArrowLeft,
  AudioLines,
  Box,
  Captions,
  Check,
  CheckSquare,
  Circle,
  Code2,
  Expand,
  Film,
  Folder,
  Image as ImageIcon,
  LoaderCircle,
  Maximize2,
  Mic,
  Music,
  Play,
  Plus,
  Scissors,
  Sparkles,
  Square,
  Target,
  Trash2,
  Upload,
  UserRound,
  Video,
  Volume2,
  Wand2,
  X,
  ZoomIn,
  type LucideIcon,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState, type DragEvent } from "react";

import { getMotionCatalogItem, type Caption, type CutSuggestion, type EditableLayer, type EditableLayerPatch, type ReviewStatus, type ReviewStoreFile, type ReviewThread, type TimelineMarker, type VisualArtifact } from "@visualhyper/core";
import { resolveMediaAssetUrl, subscribePanelEvent } from "../sse-bus";

import {
  addArtifactLayer,
  applyCutRanges,
  cancelAsrDownloadApi,
  captionAiEnhanceApi,
  clearCutSuggestions,
  createReviewThread,
  deleteArtifactLayer,
  deleteMarker,
  deleteReviewThread,
  deleteStyleMemoryRuleApi,
  extractAudioFromLayerApi,
  extractRemotionProps,
  getArtifact,
  getAsrStatusApi,
  getReviews,
  getStyleMemory,
  getVoiceIsolateStatusApi,
  importRemotionComposition,
  importRemotionNative,
  inspectRemotionProject,
  isMcpSession,
  listCutSuggestions,
  listMarkers,
  purifyAudioApi,
  redoArtifactEdit,
  renderRemotionNativePreview,
  replyReviewThread,
  saveMarker,
  saveStyleMemoryFromReview,
  saveStyleMemoryRule,
  scanClapNgApi,
  scanRoughCutsDualApi,
  selectAllCutSuggestions,
  splitArtifactLayer,
  submitReviewsToAI,
  switchCanvasAspectApi,
  toggleCutSuggestion,
  transcribeLayerAsrApi,
  undoArtifactEdit,
  updateArtifactLayer,
  updateReviewAssignee,
  updateReviewThreadStatus,
  updateStyleMemoryRuleApi,
  uploadAsset,
  type AsrDownloadStateClient,
  type AsrStatusClient,
  type StyleMemorySnapshotClient,
  type RemotionInspectionClient,
  type ResolvedArtifactClient,
  type VoiceIsolateStatusClient,
} from "../api";
import { parseSrt } from "../srt-import";
import {
  getStageEffectType,
  isStageEffectLayer,
  readMagnifierProps,
  readTilt3dProps,
  STAGE_EFFECT_TEMPLATES,
  STAGE_TILT_PRESETS,
  type MagnifierBorderStyle,
  type MagnifierProps,
  type StageEffectTemplate,
  type Tilt3dPresetId,
  type Tilt3dProps,
} from "../stage-effects";
import { isDesktopHostMode, useEditorStore, type ResourceTab } from "../store";
import { AIShowcaseModal, buildStepsFromArtifact } from "./AIShowcaseOverlay";
import { AsrModelModal } from "./AsrModelModal";
import { LiveAIEditFX } from "./LiveAIEditFX";
import { ArtifactCanvas, type LayerPreviewDraft } from "./ArtifactCanvas";
import {
  ArtifactTimeline,
  assignOverlayTrackSlots,
  classifyVisualTrackLayer,
  findFreeOverlayTrackSlot,
  partitionVisualTrackLayers,
  resolveNonOverlappingMainStart,
  type DraggedMediaAsset,
} from "./ArtifactTimeline";
import { editorShortcutAction, SHORTCUT_HELP_GROUPS, SHORTCUT_LABELS } from "./keyboard-shortcuts";
import { OperationToast } from "./OperationToast";
import { buildPastePatchForLayer, extractCopiedLayerAttrs, PasteAttrsDialog, type AttrGroupId, type CopiedLayerAttrs } from "./PasteAttrsDialog";
import { ReviewPanel } from "./ReviewPanel";

const statusLabels = {
  building: "正在制作",
  "preview-ready": "可以预览",
  rendering: "正在渲染",
  rendered: "已完成",
  failed: "制作失败",
} as const;

type DesktopLicenseSnapshot = {
  activated?: boolean;
  tier?: string;
  devBypass?: boolean;
  canUseBeta?: boolean;
  canUsePro?: boolean;
};

/** 桌面端 Pro 授权门禁：打包版下未激活 PRO 码时呼出原生授权弹窗并拦截操作 */
function isDesktopProLocked(): boolean {
  if (typeof window === "undefined") return false;
  const lic = (window as unknown as { __KANVIS_LICENSE__?: DesktopLicenseSnapshot }).__KANVIS_LICENSE__;
  if (!lic) return false;
  return !(lic.canUsePro || lic.devBypass);
}

function ensureDesktopProLicense(featureName: string): boolean {
  if (typeof window === "undefined") return true;
  const lic = (window as unknown as { __KANVIS_LICENSE__?: DesktopLicenseSnapshot }).__KANVIS_LICENSE__;
  if (!lic) return true;
  if (lic.canUsePro || lic.devBypass) return true;
  window.open(`kanvis://require-pro?feature=${encodeURIComponent(featureName)}`);
  return false;
}

export function artifactStatusText(artifact: Pick<VisualArtifact, "outputs" | "status">): string {
  if (artifact.status === "preview-ready" && artifact.outputs.some((output) => output.kind === "video")) return "有修改待导出";
  return statusLabels[artifact.status];
}

function formatSec(seconds: number): string {
  const safe = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
  const m = Math.floor(safe / 60);
  const s = (safe % 60).toFixed(1).padStart(4, "0");
  return `${m}:${s}`;
}

type RailToolDef = { id: ResourceTab; label: string; icon: LucideIcon };
const RAIL_TOOLS: RailToolDef[] = [
  { id: "media", label: "素材", icon: Folder },
  { id: "roughcut", label: "粗剪", icon: Scissors },
  { id: "camera", label: "人像", icon: UserRound },
  { id: "effects", label: "特效", icon: Wand2 },
  { id: "background", label: "背景", icon: ImageIcon },
  { id: "captions", label: "字幕", icon: Captions },
  { id: "audio", label: "声音", icon: AudioLines },
];

const CAPTION_PRESETS = [
  {
    id: "standard",
    name: "标准白字黑边",
    desc: "清晰耐看，通用口播",
    previewStyle: { color: "#ffffff", background: "rgba(10, 12, 16, 0.72)", border: "1px solid rgba(255,255,255,0.16)" },
    textStyle: { color: "#ffffff", backgroundColor: "rgba(10, 12, 16, 0.72)", fontSize: 44, fontWeight: 700, textAlign: "center" as const },
  },
  {
    id: "highlight",
    name: "黄字重点",
    desc: "强视觉记忆，干货金句",
    previewStyle: { color: "#facc15", background: "rgba(12, 14, 18, 0.8)", border: "1px solid rgba(250,204,21,0.35)" },
    textStyle: { color: "#facc15", backgroundColor: "rgba(12, 14, 18, 0.8)", fontSize: 46, fontWeight: 800, textAlign: "center" as const },
  },
  {
    id: "minimal-bar",
    name: "极简底条",
    desc: "低干扰字幕条，适合教程",
    previewStyle: { color: "#f8fafc", background: "rgba(15, 23, 42, 0.88)", border: "1px solid rgba(255,255,255,0.08)" },
    textStyle: { color: "#f8fafc", backgroundColor: "rgba(15, 23, 42, 0.88)", fontSize: 38, fontWeight: 600, textAlign: "center" as const },
  },
  {
    id: "clean-nobg",
    name: "无背景清爽体",
    desc: "通透纯净，不遮挡画面",
    previewStyle: { color: "#ffffff", background: "transparent", border: "1px dashed rgba(255,255,255,0.22)" },
    textStyle: { color: "#ffffff", backgroundColor: "transparent", fontSize: 42, fontWeight: 700, textAlign: "center" as const },
  },
] as const;

type BackdropPreset = {
  id: string;
  label: string;
  group: "gradient" | "solid";
  swatch: string;
  isLight?: boolean;
};

// 全原创数学渐变与纯色预设（零外部版权图片依赖，商业版可安心使用）
const BACKDROP_PRESETS: readonly BackdropPreset[] = [
  {
    id: "mac-sequoia",
    label: "极光海湾",
    group: "gradient",
    swatch: "radial-gradient(circle at 14% 16%, #38bdf8 0%, transparent 48%), radial-gradient(circle at 86% 18%, #34d399 0%, transparent 50%), radial-gradient(circle at 52% 92%, #fde047 0%, transparent 52%), linear-gradient(135deg, #0284c7 0%, #0d9488 52%, #059669 100%)",
  },
  {
    id: "mac-sonoma",
    label: "暮色霞光",
    group: "gradient",
    swatch: "radial-gradient(circle at 18% 18%, #fb923c 0%, transparent 50%), radial-gradient(circle at 82% 22%, #f43f5e 0%, transparent 50%), radial-gradient(circle at 52% 92%, #60a5fa 0%, transparent 54%), linear-gradient(135deg, #f97316 0%, #db2777 50%, #4f46e5 100%)",
  },
  {
    id: "mac-ventura",
    label: "深海流云",
    group: "gradient",
    swatch: "radial-gradient(circle at 80% 20%, #facc15 0%, transparent 46%), radial-gradient(circle at 68% 42%, #fb7185 0%, transparent 48%), radial-gradient(circle at 22% 76%, #38bdf8 0%, transparent 56%), linear-gradient(135deg, #0ea5e9 0%, #2563eb 52%, #7c3aed 100%)",
  },
  {
    id: "mac-monterey",
    label: "星云紫雾",
    group: "gradient",
    swatch: "radial-gradient(circle at 20% 82%, #f472b6 0%, transparent 52%), radial-gradient(circle at 82% 18%, #c084fc 0%, transparent 52%), radial-gradient(circle at 50% 45%, #38bdf8 0%, transparent 46%), linear-gradient(135deg, #ec4899 0%, #8b5cf6 52%, #4338ca 100%)",
  },
  {
    id: "mac-bigsur",
    label: "虹彩霓光",
    group: "gradient",
    swatch: "radial-gradient(circle at 15% 22%, #fb7185 0%, transparent 48%), radial-gradient(circle at 52% 14%, #fde047 0%, transparent 46%), radial-gradient(circle at 86% 78%, #22d3ee 0%, transparent 52%), linear-gradient(135deg, #f43f5e 0%, #8b5cf6 50%, #06b6d4 100%)",
  },
  {
    id: "apple-prism",
    label: "晴空棱镜",
    group: "gradient",
    isLight: true,
    swatch: "radial-gradient(circle at 16% 20%, #93c5fd 0%, transparent 52%), radial-gradient(circle at 84% 22%, #f9a8d4 0%, transparent 52%), radial-gradient(circle at 52% 86%, #6ee7b7 0%, transparent 54%), linear-gradient(135deg, #e0f2fe 0%, #fae8ff 50%, #fef9c3 100%)",
  },
  {
    id: "apple-peach",
    label: "暖杏柔金",
    group: "gradient",
    isLight: true,
    swatch: "radial-gradient(circle at 18% 20%, #fdba74 0%, transparent 50%), radial-gradient(circle at 84% 26%, #f9a8d4 0%, transparent 52%), radial-gradient(circle at 50% 88%, #a5b4fc 0%, transparent 54%), linear-gradient(135deg, #ffedd5 0%, #fce7f3 50%, #e0e7ff 100%)",
  },
  {
    id: "apple-indigo",
    label: "电光午夜",
    group: "gradient",
    swatch: "radial-gradient(circle at 22% 24%, #818cf8 0%, transparent 50%), radial-gradient(circle at 82% 76%, #22d3ee 0%, transparent 52%), linear-gradient(135deg, #312e81 0%, #4f46e5 52%, #0284c7 100%)",
  },
  {
    id: "solid-dark",
    label: "极简纯黑",
    group: "solid",
    swatch: "#090a0d",
  },
  {
    id: "solid-graphite",
    label: "石墨深灰",
    group: "solid",
    swatch: "#1c1c1e",
  },
  {
    id: "solid-slate",
    label: "冷岩灰蓝",
    group: "solid",
    swatch: "#1e293b",
  },
  {
    id: "solid-ivory",
    label: "柔光象牙白",
    group: "solid",
    isLight: true,
    swatch: "#f4f4f6",
  },
  {
    id: "solid-sand",
    label: "暖沙米白",
    group: "solid",
    isLight: true,
    swatch: "#ede9df",
  },
  {
    id: "solid-navy",
    label: "午夜深蓝",
    group: "solid",
    swatch: "#0f172a",
  },
];

export const MOTION_COLOR_PRESETS = [
  { hex: "#3b82f6", label: "行动蓝" },
  { hex: "#38bdf8", label: "极光青" },
  { hex: "#22c55e", label: "翡翠绿" },
  { hex: "#f59e0b", label: "琥珀橙" },
  { hex: "#facc15", label: "高能黄" },
  { hex: "#a855f7", label: "星云紫" },
  { hex: "#ec4899", label: "霓虹粉" },
  { hex: "#f8fafc", label: "纯净白" },
] as const;

const MOTION_PROP_LABELS: Record<string, string> = {
  title: "主标题",
  headline: "大标题",
  subtitle: "副标题",
  badge: "角标标签",
  value: "核心数值",
  quote: "金句文案",
  text: "正文文案",
  leftTitle: "左侧对比标题",
  rightTitle: "右侧对比标题",
  leftText: "左侧内容",
  rightText: "右侧内容",
  item1: "要点 1",
  item2: "要点 2",
  item3: "要点 3",
  item4: "要点 4",
  item5: "要点 5",
  item6: "要点 6",
  items: "要点清单",
  steps: "步骤列表",
  bullets: "条目列表",
  points: "关键要点",
  accentColor: "主题强调色",
  color: "主色调",
  accent: "强调色",
};

const MOTION_SKIP_KEYS = new Set([
  "fps",
  "backgroundOpacity",
  "backdropBlur",
  "theme",
  "pip",
  "pipX",
  "pipY",
  "pipW",
  "pipH",
  "pipR",
  "pipRadius",
  "layerMode",
  "slots",
  "textSlots",
]);

export type EditableMotionField =
  | { kind: "string"; key: string; label: string; value: string; multiline?: boolean }
  | { kind: "array"; key: string; label: string; items: string[] }
  | { kind: "color"; key: string; label: string; value: string }
  | { kind: "number"; key: string; label: string; value: number; min?: number; max?: number; step?: number }
  | { kind: "boolean"; key: string; label: string; value: boolean }
  | { kind: "select"; key: string; label: string; value: string; options: Array<{ label: string; value: string }> };

type RawSchemaField = {
  type?: string;
  label?: string;
  default?: unknown;
  min?: number;
  max?: number;
  step?: number;
  maxLength?: number;
  options?: Array<string | { label: string; value: string }>;
};

export function extractEditableMotionFields(layer: Pick<EditableLayer, "componentId" | "motionProps" | "text">): EditableMotionField[] {
  const catalog = getMotionCatalogItem(layer.componentId);
  const layerMp = (layer.motionProps ?? {}) as Record<string, unknown>;
  const schemaMap = (catalog?.propsSchema ?? (layerMp._propsSchema as Record<string, RawSchemaField> | undefined) ?? {}) as Record<string, RawSchemaField>;
  const schemaDefaults: Record<string, unknown> = {};
  for (const [k, s] of Object.entries(schemaMap)) {
    if (!k.startsWith("_") && s && s.default !== undefined) schemaDefaults[k] = s.default;
  }
  const merged: Record<string, unknown> = {
    ...(catalog?.defaultProps ?? {}),
    ...schemaDefaults,
    ...layerMp,
  };
  const priority = [
    "title",
    "headline",
    "subtitle",
    "badge",
    "value",
    "quote",
    "text",
    "leftTitle",
    "rightTitle",
    "leftText",
    "rightText",
    "item1",
    "item2",
    "item3",
    "item4",
    "items",
    "steps",
    "bullets",
    "points",
    "accentColor",
    "color",
    "accent",
  ];
  const allKeys = Array.from(new Set([...priority.filter((k) => k in merged || k in schemaMap), ...Object.keys(schemaMap), ...Object.keys(merged)]));
  const fields: EditableMotionField[] = [];
  for (const key of allKeys) {
    if (key.startsWith("_") || MOTION_SKIP_KEYS.has(key)) continue;
    const schema = schemaMap[key];
    const raw = merged[key] ?? schema?.default;
    if (raw === undefined || raw === null) continue;
    const label = MOTION_PROP_LABELS[key] ?? schema?.label ?? key;
    if (schema?.type === "boolean" || typeof raw === "boolean") {
      fields.push({ kind: "boolean", key, label, value: Boolean(raw) });
    } else if (schema?.type === "select" && Array.isArray(schema.options) && schema.options.length > 0) {
      const options = schema.options.map((opt) => typeof opt === "string" ? { label: opt, value: opt } : opt);
      fields.push({ kind: "select", key, label, value: String(raw), options });
    } else if (schema?.type === "number" || typeof raw === "number") {
      const numVal = Number(raw);
      fields.push({
        kind: "number",
        key,
        label,
        value: Number.isFinite(numVal) ? numVal : 0,
        ...(schema?.min !== undefined ? { min: schema.min } : {}),
        ...(schema?.max !== undefined ? { max: schema.max } : {}),
        ...(schema?.step !== undefined ? { step: schema.step } : {}),
      });
    } else if (schema?.type === "color" || key === "accentColor" || key === "color" || key === "accent" || (typeof raw === "string" && /^#[0-9a-f]{3,8}$/i.test(raw.trim()))) {
      fields.push({ kind: "color", key, label, value: String(raw) });
    } else if (Array.isArray(raw) && raw.every((v) => typeof v === "string" || typeof v === "number")) {
      fields.push({ kind: "array", key, label, items: raw.map((v) => String(v)) });
    } else if (typeof raw === "string" || schema?.type === "text") {
      const strVal = String(raw);
      const isMulti = key === "lines" || (schema?.maxLength !== undefined && schema.maxLength > 60) || strVal.length > 26 || strVal.includes("\n");
      fields.push({ kind: "string", key, label, value: strVal, multiline: isMulti });
    }
  }
  if (!fields.some((f) => f.kind === "string")) {
    fields.unshift({ kind: "string", key: "title", label: "主标题", value: layer.text ?? "" });
  }
  return fields;
}

type LiveCodeEntry = {
  id: string;
  startFrame: number;
  timeLabel: string;
  code: string;
  color: string;
  layerId?: string;
  captionId?: string;
  label?: string;
  tag?: string;
  trackId?: string;
  durationSec?: number;
  kind?: string;
};

export function buildLiveCodeEntries(artifact: VisualArtifact, captions: Caption[]): LiveCodeEntry[] {
  const fps = Math.max(1, artifact.canvas?.fps ?? 30);
  const layerMap = new Map(artifact.editableLayers.map((l) => [l.id, l]));
  const layerSteps: LiveCodeEntry[] = buildStepsFromArtifact(artifact)
    .filter((s) => !(s.trackId === "T1" && captions.length > 0))
    .map((step) => {
      const layer = layerMap.get(step.layerId);
      const isCam = Boolean(
        layer
        && ((layer.motionProps as Record<string, unknown> | undefined)?._trackRole === "cam"
          || /^layer-(overlay|pip|cam)-/i.test(layer.id)),
      );
      const kind = layer?.kind ?? (step.trackId === "A1" ? "audio" : step.trackId === "T1" ? "caption" : "video");
      const tag = kind === "motion-component" || kind === "motion-graphic"
        ? "动效师"
        : kind === "caption"
          ? "字幕师"
          : kind === "audio"
            ? "混音师"
            : isCam
              ? "画中画"
              : "主轨剪辑";
      const trackId = kind === "motion-component" || kind === "motion-graphic"
        ? "zoom-focus"
        : kind === "caption"
          ? "subtitles"
          : kind === "audio"
            ? "audio-mic"
            : isCam
              ? "overlay-pip-1"
              : "main-video";
      const color = kind === "motion-component" || kind === "motion-graphic"
        ? "#A78BFA"
        : kind === "caption"
          ? "#FACC15"
          : kind === "audio"
            ? "#4ADE80"
            : isCam
              ? "#22D3EE"
              : "#38BDF8";
      return {
        id: `layer-${step.layerId}`,
        startFrame: step.startFrame,
        timeLabel: `${(step.startFrame / fps).toFixed(1)}s`,
        code: step.code,
        color,
        layerId: step.layerId,
        label: (layer?.name || layer?.text || step.clipLabel || "视频片段").slice(0, 22),
        tag,
        trackId,
        durationSec: layer ? Math.max(0.2, layer.durationFrames / fps) : 2.0,
        kind,
      };
    });

  const captionEntries: LiveCodeEntry[] = captions.map((cap) => {
    const startFrame = Math.max(0, Math.round((cap.startMs / 1000) * fps));
    const cleanText = cap.text.replace(/\s+/g, " ").trim();
    const snippet = cleanText.slice(0, 18);
    return {
      id: `cap-${cap.id}`,
      startFrame,
      timeLabel: `${(cap.startMs / 1000).toFixed(1)}s`,
      code: `captions.add("${snippet}${cleanText.length > 18 ? "…" : ""}")`,
      color: "#FACC15",
      captionId: cap.id,
      label: cleanText.slice(0, 20) || "字幕片段",
      tag: "字幕师",
      trackId: "subtitles",
      durationSec: Math.max(0.3, (cap.endMs - cap.startMs) / 1000),
      kind: "caption",
    };
  });

  return [...layerSteps, ...captionEntries].sort((a, b) => a.startFrame - b.startFrame);
}

function isCameraLikeLayer(layer: EditableLayer, canvasW: number, canvasH: number): boolean {
  if (layer.kind !== "video" && layer.kind !== "image") return false;
  return classifyVisualTrackLayer(layer, { width: canvasW, height: canvasH }) === "cam";
}

export function EditorShell() {
  const project = useEditorStore((state) => state.project);
  const commitProject = useEditorStore((state) => state.commit);
  const loadProject = useEditorStore((state) => state.load);
  const resourceTab = useEditorStore((state) => state.resourceTab);
  const setResourceTab = useEditorStore((state) => state.setResourceTab);
  const leftPanelVisible = useEditorStore((state) => state.leftPanelVisible);
  const toggleLeftPanel = useEditorStore((state) => state.toggleLeftPanel);
  const pushToast = useEditorStore((state) => state.pushToast);

  const [resolved, setResolved] = useState<ResolvedArtifactClient | null>(null);
  const resolvedRef = useRef<ResolvedArtifactClient | null>(null);
  const commitQueue = useRef<Promise<void>>(Promise.resolve());
  const [asrModalOpen, setAsrModalOpen] = useState(false);
  const [asrStatus, setAsrStatus] = useState<AsrStatusClient | null>(null);
  const [asrDownload, setAsrDownload] = useState<AsrDownloadStateClient | null>(null);
  const [asrTranscribeProgress, setAsrTranscribeProgress] = useState<{ status: string; progress: number; message: string } | null>(null);
  const [asrTranscribing, setAsrTranscribing] = useState(false);
  const [captionAiBusy, setCaptionAiBusy] = useState(false);
  const [pendingAsrTarget, setPendingAsrTarget] = useState<{ layerId?: string | undefined; layerName: string } | null>(null);
  const pendingAsrTargetRef = useRef<{ layerId?: string | undefined; layerName: string } | null>(null);
  const [pendingCommits, setPendingCommits] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [selectedLayerIds, setSelectedLayerIds] = useState<string[]>([]);
  const selectedLayerId = selectedLayerIds[selectedLayerIds.length - 1] ?? "";
  const [currentFrame, setCurrentFrame] = useState(0);
  const currentFrameRef = useRef(0);
  const [playing, setPlaying] = useState(false);
  const [hoverPreviewFrame, setHoverPreviewFrame] = useState<number | null>(null);
  const [previewDraft] = useState<LayerPreviewDraft | null>(null);
  const [showShortcuts, setShowShortcuts] = useState(false);
  const [cutSuggestions, setCutSuggestions] = useState<CutSuggestion[]>([]);
  const [markers, setMarkers] = useState<TimelineMarker[]>([]);
  const [reviewState, setReviewState] = useState<ReviewStoreFile>({ schemaVersion: "1", assignee: "Kanvis 内置 AI 剪辑师", threads: [] });
  const [styleMemory, setStyleMemory] = useState<StyleMemorySnapshotClient | null>(null);
  const [annotateMode, setAnnotateMode] = useState(false);
  const [reviewPanelOpen, setReviewPanelOpen] = useState(false);
  const [reviewComposerOpen, setReviewComposerOpen] = useState(false);
  const [draftReviewRange, setDraftReviewRange] = useState<{ startFrame: number; endFrame?: number } | null>(null);
  const [copiedAttrs, setCopiedAttrs] = useState<CopiedLayerAttrs | null>(null);
  const [copiedLayerSnapshot, setCopiedLayerSnapshot] = useState<EditableLayer | null>(null);
  const [pasteDialogOpen, setPasteDialogOpen] = useState(false);
  const [aspectRatio, setAspectRatio] = useState<"original" | "16:9" | "9:16" | "3:4" | "4:3" | "1:1">("16:9");
  const [emptyDragging, setEmptyDragging] = useState(false);
  const [codeReplayActive, setCodeReplayActive] = useState(false);
  const [replayBeamsEnabled, setReplayBeamsEnabled] = useState(true);
  const [replaySpeed, setReplaySpeed] = useState<1 | 2 | 4>(1);
  const [showFullShowcase, setShowFullShowcase] = useState(() => {
    try {
      return new URLSearchParams(window.location.search).get("showcase") === "1";
    } catch {
      return false;
    }
  });
  const [editableHintDismissed, setEditableHintDismissed] = useState(false);
  const [motionInspectorDismissed, setMotionInspectorDismissed] = useState(false);
  const [activeCaptionId, setActiveCaptionId] = useState<string | null>(null);
  const [liveFxTick, setLiveFxTick] = useState(0);
  const [draggingAsset, setDraggingAsset] = useState<DraggedMediaAsset | null>(null);
  const lastFiredLayerRef = useRef<string | null>(null);

  useEffect(() => {
    const clearDrag = () => setDraggingAsset(null);
    window.addEventListener("dragend", clearDrag);
    window.addEventListener("drop", clearDrag);
    return () => {
      window.removeEventListener("dragend", clearDrag);
      window.removeEventListener("drop", clearDrag);
    };
  }, []);

  currentFrameRef.current = currentFrame;

  async function refresh() {
    try {
      const next = await getArtifact();
      resolvedRef.current = next;
      setResolved(next);
      setError("");
      if (next?.artifact.canvas) {
        const { width, height } = next.artifact.canvas;
        const r = width / Math.max(1, height);
        if (Math.abs(r - 9 / 16) < 0.08) setAspectRatio("9:16");
        else if (Math.abs(r - 3 / 4) < 0.08) setAspectRatio("3:4");
        else if (Math.abs(r - 4 / 3) < 0.08) setAspectRatio("4:3");
        else if (Math.abs(r - 1) < 0.08) setAspectRatio("1:1");
        else setAspectRatio("16:9");
      }
      setSelectedLayerIds((current) => {
        const layers = next?.artifact.editableLayers.filter((l) => !l.deleted) ?? [];
        const kept = current.filter((id) => layers.some((l) => l.id === id));
        if (kept.length) return kept;
        return layers[0]?.id ? [layers[0].id] : [];
      });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "加载工程失败");
    } finally {
      setLoading(false);
    }
  }

  async function refreshCutSuggestions() {
    if (isMcpSession()) return;
    try {
      const suggestions = await listCutSuggestions();
      setCutSuggestions(suggestions);
    } catch {
      /* ignore */
    }
  }

  async function refreshMarkers() {
    if (isMcpSession()) return;
    try {
      const list = await listMarkers();
      setMarkers(list);
    } catch {
      /* ignore */
    }
  }

  async function refreshReviews() {
    if (isMcpSession()) return;
    try {
      setReviewState(await getReviews());
    } catch {
      /* ignore */
    }
  }

  async function refreshStyleMemory() {
    if (isMcpSession()) return;
    try {
      setStyleMemory(await getStyleMemory());
    } catch {
      /* ignore */
    }
  }

  function notifyHostReviewsUpdated() {
    try {
      window.open("kanvis://reviews-updated");
    } catch {
      /* ignore */
    }
  }

  useEffect(() => {
    void refresh();
    void refreshCutSuggestions();
    void refreshMarkers();
    void refreshReviews();
    void refreshStyleMemory();
    const onArtifactChanged = () => {
      void refresh();
      void loadProject(true);
      void refreshCutSuggestions();
      void refreshMarkers();
      void refreshReviews();
      void refreshStyleMemory();
    };
    const onOpenShowcase = () => {
      setCodeReplayActive(false);
      setPlaying(false);
      setShowFullShowcase(true);
    };
    const onToggleAnnotate = () => {
      setPlaying(false);
      setAnnotateMode((v) => !v);
    };
    const onSeekFrame = (ev: Event) => {
      const frame = Number((ev as CustomEvent<{ frame?: number }>).detail?.frame);
      if (Number.isFinite(frame) && frame >= 0) {
        setPlaying(false);
        setCurrentFrame(Math.round(frame));
      }
    };
    const onForcePause = () => {
      setPlaying(false);
    };
    window.addEventListener("kanvis:artifact-changed", onArtifactChanged);
    window.addEventListener("kanvis:open-showcase", onOpenShowcase);
    window.addEventListener("kanvis:toggle-annotate", onToggleAnnotate);
    window.addEventListener("kanvis:seek-frame", onSeekFrame);
    window.addEventListener("kanvis:force-pause", onForcePause);

    // 实时订阅共享单例 SSE artifact、asr-download 与 asr-transcribe 事件
    let unsubSse: (() => void) | null = null;
    let unsubAsrSse: (() => void) | null = null;
    let unsubAsrTranscribeSse: (() => void) | null = null;
    if (!isMcpSession() && typeof EventSource !== "undefined") {
      unsubSse = subscribePanelEvent("artifact", (ev) => {
        try {
          const data = JSON.parse(String(ev.data)) as { editRevision?: number };
          const curRev = resolvedRef.current?.artifact.editRevision;
          if (typeof data.editRevision === "number" && curRev !== undefined && data.editRevision <= curRev) {
            return;
          }
        } catch {
          // ignore malformed payload and refresh
        }
        void refresh();
        void loadProject(true);
      });
      unsubAsrSse = subscribePanelEvent("asr-download", (ev) => {
        try {
          const next = JSON.parse(String(ev.data)) as AsrDownloadStateClient;
          setAsrDownload(next);
          if (next.status === "ready") {
            pushToast(next.stage || "离线字幕模型已就绪", "success");
            const pending = pendingAsrTargetRef.current;
            if (pending) {
              pendingAsrTargetRef.current = null;
              setPendingAsrTarget(null);
              void runTranscribeWithReadyModel(pending.layerId, pending.layerName);
            }
          } else if (next.status === "error" && next.error) {
            pushToast(`离线字幕模型下载失败：${next.error}`, "error");
          }
        } catch {
          // ignore malformed payload
        }
      });
      unsubAsrTranscribeSse = subscribePanelEvent("asr-transcribe", (ev) => {
        try {
          const next = JSON.parse(String(ev.data)) as { status: string; progress: number; message: string };
          if (next.status === "done" || next.status === "error" || next.status === "idle") {
            setAsrTranscribeProgress(null);
          } else {
            setAsrTranscribeProgress(next);
          }
        } catch {
          // ignore
        }
      });
    }

    return () => {
      window.removeEventListener("kanvis:artifact-changed", onArtifactChanged);
      window.removeEventListener("kanvis:open-showcase", onOpenShowcase);
      window.removeEventListener("kanvis:toggle-annotate", onToggleAnnotate);
      window.removeEventListener("kanvis:seek-frame", onSeekFrame);
      window.removeEventListener("kanvis:force-pause", onForcePause);
      unsubSse?.();
      unsubAsrSse?.();
      unsubAsrTranscribeSse?.();
    };
  }, []);

  useEffect(() => {
    if (playing) setHoverPreviewFrame(null);
  }, [playing]);

  useEffect(() => {
    const onBlur = () => setHoverPreviewFrame(null);
    window.addEventListener("blur", onBlur);
    return () => window.removeEventListener("blur", onBlur);
  }, []);

  useEffect(() => {
    const onEscGlobal = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (showShortcuts) {
        event.preventDefault();
        setShowShortcuts(false);
        return;
      }
      if (pasteDialogOpen) {
        event.preventDefault();
        setPasteDialogOpen(false);
        return;
      }
      if (annotateMode) {
        event.preventDefault();
        setAnnotateMode(false);
      }
    };
    window.addEventListener("keydown", onEscGlobal);
    return () => window.removeEventListener("keydown", onEscGlobal);
  }, [annotateMode, pasteDialogOpen, showShortcuts]);

  // Playback loop (honors playbackSpeed from store)
  const playbackSpeed = useEditorStore((state) => state.playbackSpeed);
  useEffect(() => {
    if (!playing) return;
    const canvas = resolvedRef.current?.artifact.canvas;
    if (!canvas) return;
    const fps = Math.max(1, canvas.fps);
    const maxFrame = Math.max(0, canvas.durationFrames - 1);
    let lastTs = performance.now();
    let floatFrame = currentFrameRef.current;
    let raf = 0;
    const tick = (now: number) => {
      const dt = Math.min(0.1, Math.max(0, (now - lastTs) / 1000));
      lastTs = now;
      floatFrame += dt * fps * playbackSpeed;
      if (floatFrame >= maxFrame) {
        setCurrentFrame(maxFrame);
        setPlaying(false);
        setCodeReplayActive(false);
        return;
      }
      setCurrentFrame(Math.floor(floatFrame));
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [playing, playbackSpeed]);

  function handoverFromReplay() {
    if (codeReplayActive) {
      setCodeReplayActive(false);
      setPlaying(false);
      window.dispatchEvent(new CustomEvent("kanvis:live-trace-stop"));
    }
    if (!editableHintDismissed) setEditableHintDismissed(true);
  }

  function handleToggleCodeReplay() {
    if (codeReplayActive) {
      setCodeReplayActive(false);
      setPlaying(false);
      window.dispatchEvent(new CustomEvent("kanvis:live-trace-stop"));
      return;
    }
    // 开启代码回放时自动展开左侧面板并将代码流嵌入左侧素材区，完全释放中央预览画布
    setSelectedLayerIds([]);
    setMotionInspectorDismissed(true);
    setReviewPanelOpen(false);
    setEditableHintDismissed(true);
    if (!useEditorStore.getState().leftPanelVisible) toggleLeftPanel();
    useEditorStore.getState().setPlaybackSpeed(1);
    setReplaySpeed(1);
    setCurrentFrame(0);
    lastFiredLayerRef.current = null;
    setCodeReplayActive(true);
    setPlaying(true);
  }

  function handleSelectLayersFromUi(ids: string[], userTriggered = true) {
    setSelectedLayerIds(ids);
    setMotionInspectorDismissed(false);
    if (!userTriggered) return;
    if (ids.length) {
      handoverFromReplay();
      const targetId = ids[ids.length - 1];
      const target = resolvedRef.current?.artifact.editableLayers.find((l) => l.id === targetId && !l.deleted);
      if (target?.kind === "motion-component" || target?.kind === "audio") {
        if (!useEditorStore.getState().leftPanelVisible) toggleLeftPanel();
      } else if (target?.kind === "caption") {
        setResourceTab("captions");
        if (!useEditorStore.getState().leftPanelVisible) toggleLeftPanel();
      }
    }
  }

  function handleSelectCaptionFromTimeline(captionId: string | null) {
    setActiveCaptionId(captionId);
    if (captionId) {
      handoverFromReplay();
      setMotionInspectorDismissed(true);
      setResourceTab("captions");
      if (!useEditorStore.getState().leftPanelVisible) toggleLeftPanel();
    }
  }

  async function handleToggleMarker(frameInput?: number) {
    const targetFrame = frameInput ?? currentFrameRef.current;
    const near = markers.find((m) => Math.abs(m.frame - targetFrame) <= 2);
    try {
      if (near) {
        const next = await deleteMarker(near.id);
        setMarkers(next);
        pushToast("已移除时间轴标记", "info");
      } else {
        const fps = Math.max(1, resolvedRef.current?.artifact.canvas?.fps ?? 30);
        const next = await saveMarker({
          id: `marker-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
          frame: targetFrame,
          name: `标记 ${formatSec(targetFrame / fps)}`,
          color: "yellow",
        });
        setMarkers(next);
        pushToast(`已在 ${formatSec(targetFrame / fps)} 添加标记`, "success");
      }
    } catch (cause) {
      pushToast(cause instanceof Error ? cause.message : "标记操作失败", "error");
    }
  }

  async function handleRemoveMarker(id: string) {
    try {
      setMarkers(await deleteMarker(id));
      pushToast("已删除标记", "info");
    } catch (cause) {
      pushToast(cause instanceof Error ? cause.message : "删除标记失败", "error");
    }
  }

  async function handleToggleDisable(layerId: string, batchIds?: string[]) {
    const layers = resolvedRef.current?.artifact.editableLayers ?? [];
    const target = layers.find((l) => l.id === layerId && !l.deleted);
    if (!target || target.locked) return;
    const nextVisible = !target.visible;
    const ids = (batchIds && batchIds.length > 1 ? batchIds : [layerId]).filter((id) => {
      const item = layers.find((l) => l.id === id && !l.deleted && !l.locked);
      return Boolean(item && item.visible !== nextVisible);
    });
    let changed = 0;
    for (const id of ids) {
      const ok = await commitLayer(id, { visible: nextVisible });
      if (ok) changed += 1;
    }
    if (changed > 0) {
      pushToast(
        nextVisible
          ? (changed > 1 ? `已启用 ${changed} 个片段` : "已启用片段")
          : (changed > 1 ? `已停用 ${changed} 个片段（静音并隐藏）` : "已停用片段（静音并隐藏）"),
        "info",
      );
    }
  }

  function handleCopyAttributes(layerId: string) {
    const target = resolvedRef.current?.artifact.editableLayers.find((l) => l.id === layerId && !l.deleted);
    if (!target) return;
    setCopiedAttrs(extractCopiedLayerAttrs(target));
    pushToast(`已复制「${target.name ?? target.id}」的图层属性`, "success");
  }

  async function handlePasteAttributes(groups: ReadonlySet<AttrGroupId>) {
    if (!copiedAttrs || !groups.size) {
      setPasteDialogOpen(false);
      return;
    }
    const layers = resolvedRef.current?.artifact.editableLayers ?? [];
    let applied = 0;
    for (const id of selectedLayerIds) {
      const target = layers.find((l) => l.id === id && !l.deleted && !l.locked);
      if (!target) continue;
      const patch = buildPastePatchForLayer(target, copiedAttrs, groups);
      if (Object.keys(patch).length > 0) {
        const ok = await commitLayer(id, patch);
        if (ok) applied += 1;
      }
    }
    setPasteDialogOpen(false);
    pushToast(applied > 0 ? `已将属性粘贴到 ${applied} 个图层` : "目标图层不支持所选属性", applied > 0 ? "success" : "info");
  }

  async function handleDuplicateLayer(layerId: string) {
    const target = resolvedRef.current?.artifact.editableLayers.find((l) => l.id === layerId && !l.deleted);
    if (!target) return;
    const fps = resolvedRef.current?.artifact.canvas?.fps ?? 30;
    const total = resolvedRef.current?.artifact.canvas?.durationFrames ?? 900;
    const nextStart = Math.min(Math.max(0, total - target.durationFrames), target.startFrame + Math.min(target.durationFrames, fps));
    await handleAddLayer({
      name: `${target.name ?? target.id} 副本`,
      kind: target.kind === "motion-graphic" ? "motion-component" : target.kind,
      ...(target.text !== undefined ? { text: target.text } : {}),
      ...(target.assetId !== undefined ? { assetId: target.assetId } : {}),
      ...(target.componentId !== undefined ? { componentId: target.componentId } : {}),
      ...(target.motionProps !== undefined ? { motionProps: { ...target.motionProps } } : {}),
      ...(target.textStyle !== undefined ? { textStyle: { ...target.textStyle } } : {}),
      x: target.x + 24,
      y: target.y + 24,
      width: target.width,
      height: target.height,
      startFrame: nextStart,
      durationFrames: target.durationFrames,
    });
  }

  async function handlePasteCopiedLayer() {
    const target = copiedLayerSnapshot;
    if (!target) {
      pushToast("剪贴板为空，请先选中片段按 Ctrl+C 复制", "info");
      return;
    }
    const total = resolvedRef.current?.artifact.canvas?.durationFrames ?? 900;
    const pasteStart = Math.max(0, Math.min(Math.max(0, total - target.durationFrames), currentFrameRef.current));
    await handleAddLayer({
      name: `${target.name ?? target.id} 副本`,
      kind: target.kind,
      ...(target.text !== undefined ? { text: target.text } : {}),
      ...(target.assetId !== undefined ? { assetId: target.assetId } : {}),
      ...(target.componentId !== undefined ? { componentId: target.componentId } : {}),
      ...(target.motionProps !== undefined ? { motionProps: { ...target.motionProps } } : {}),
      ...(target.textStyle !== undefined ? { textStyle: { ...target.textStyle } } : {}),
      x: target.x,
      y: target.y,
      width: target.width,
      height: target.height,
      startFrame: pasteStart,
      durationFrames: target.durationFrames,
    });
  }

  // Global keyboard shortcuts (100% 对齐剪映专业版肌肉记忆 · 单一分发源防双触发)
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      const el = document.activeElement;
      if (el && (el.matches("input,textarea,select,[contenteditable='true']"))) return;
      const action = editorShortcutAction(event);
      if (!action) return;
      if (action === "toggle-playback") {
        event.preventDefault();
        setPlaying((p) => !p);
      } else if (action === "undo") {
        event.preventDefault();
        void runHistory("undo");
      } else if (action === "redo") {
        event.preventDefault();
        void runHistory("redo");
      } else if (action === "rewind-step") {
        event.preventDefault();
        setPlaying(false);
        const fps = resolvedRef.current?.artifact.canvas?.fps ?? 30;
        setCurrentFrame((f) => Math.max(0, f - fps));
      } else if (action === "pause-playback") {
        event.preventDefault();
        setPlaying(false);
        useEditorStore.getState().setPlaybackSpeed(1);
      } else if (action === "cycle-playback-speed") {
        event.preventDefault();
        const cur = useEditorStore.getState().playbackSpeed;
        const next = !playing ? 1 : cur < 1.25 ? 1.25 : cur < 1.5 ? 1.5 : cur < 2 ? 2 : 1;
        useEditorStore.getState().setPlaybackSpeed(next);
        setPlaying(true);
      } else if (action === "seek-prev-frame") {
        event.preventDefault();
        setPlaying(false);
        setCurrentFrame((f) => Math.max(0, f - 1));
      } else if (action === "seek-next-frame") {
        event.preventDefault();
        setPlaying(false);
        const max = Math.max(0, (resolvedRef.current?.artifact.canvas?.durationFrames ?? 1) - 1);
        setCurrentFrame((f) => Math.min(max, f + 1));
      } else if (action === "seek-prev-second") {
        event.preventDefault();
        setPlaying(false);
        const fps = resolvedRef.current?.artifact.canvas?.fps ?? 30;
        setCurrentFrame((f) => Math.max(0, f - fps));
      } else if (action === "seek-next-second") {
        event.preventDefault();
        setPlaying(false);
        const canvas = resolvedRef.current?.artifact.canvas;
        const fps = canvas?.fps ?? 30;
        const max = Math.max(0, (canvas?.durationFrames ?? 1) - 1);
        setCurrentFrame((f) => Math.min(max, f + fps));
      } else if (action === "seek-to-start") {
        event.preventDefault();
        setPlaying(false);
        setCurrentFrame(0);
      } else if (action === "seek-to-end") {
        event.preventDefault();
        setPlaying(false);
        const max = Math.max(0, (resolvedRef.current?.artifact.canvas?.durationFrames ?? 1) - 1);
        setCurrentFrame(max);
      } else if (action === "tool-select") {
        event.preventDefault();
        useEditorStore.getState().setTimelineTool("select");
        useEditorStore.getState().setHandToolActive(false);
      } else if (action === "tool-split") {
        event.preventDefault();
        const cur = useEditorStore.getState().timelineTool;
        const next = cur === "split" ? "select" : "split";
        useEditorStore.getState().setTimelineTool(next);
        pushToast(next === "split" ? "已进入分割模式 (B)：鼠标移到任意片段点击即切，按 A 退出" : "已切回选择模式 (A)", "info");
      } else if (action === "toggle-snap") {
        event.preventDefault();
        useEditorStore.getState().toggleSnap();
        const enabled = useEditorStore.getState().snapEnabled;
        pushToast(enabled ? "已开启自动磁吸 (N)" : "已关闭自动磁吸 (N)", "info");
      } else if (action === "toggle-hand-tool") {
        event.preventDefault();
        const cur = useEditorStore.getState().isHandToolActive;
        useEditorStore.getState().setHandToolActive(!cur);
      } else if (action === "toggle-left-panel") {
        event.preventDefault();
        toggleLeftPanel();
      } else if (action === "deselect-all") {
        event.preventDefault();
        setSelectedLayerIds([]);
        setActiveCaptionId(null);
      } else if (action === "toggle-marker") {
        event.preventDefault();
        void handleToggleMarker(currentFrameRef.current);
      } else if (action === "toggle-disable" && selectedLayerId) {
        event.preventDefault();
        void handleToggleDisable(selectedLayerId, selectedLayerIds);
      } else if (action === "copy-clip" && selectedLayerId) {
        const target = resolvedRef.current?.artifact.editableLayers.find((l) => l.id === selectedLayerId && !l.deleted);
        if (target) {
          event.preventDefault();
          setCopiedLayerSnapshot(target);
          pushToast(`已复制片段「${target.name ?? target.id}」，按 Ctrl+V 粘贴到播放头`, "success");
        }
      } else if (action === "paste-clip" && copiedLayerSnapshot) {
        event.preventDefault();
        void handlePasteCopiedLayer();
      } else if (action === "copy-attributes" && selectedLayerId) {
        event.preventDefault();
        handleCopyAttributes(selectedLayerId);
      } else if (action === "paste-attributes" && copiedAttrs && selectedLayerIds.length > 0) {
        event.preventDefault();
        setPasteDialogOpen(true);
      } else if (action === "duplicate-clip" && selectedLayerId) {
        event.preventDefault();
        void handleDuplicateLayer(selectedLayerId);
      } else if (
        action === "split-at-playhead"
        || action === "split-all-tracks"
        || action === "trim-left"
        || action === "trim-right"
        || action === "delete-selected"
        || action === "jump-prev-cut"
        || action === "jump-next-cut"
        || action === "zoom-in"
        || action === "zoom-out"
        || action === "zoom-fit"
        || action === "select-all"
        || action === "ripple-delete"
      ) {
        event.preventDefault();
        window.dispatchEvent(new CustomEvent("kanvis:shortcut", { detail: action }));
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [copiedAttrs, copiedLayerSnapshot, markers, playing, selectedLayerId, selectedLayerIds]);

  function commitLayer(layerId: string, patch: EditableLayerPatch): Promise<boolean> {
    let saved = false;
    setPendingCommits((c) => c + 1);
    const queued = commitQueue.current.then(async () => {
      const current = resolvedRef.current;
      if (!current) { setPendingCommits((c) => Math.max(0, c - 1)); return; }
      try {
        const next = await updateArtifactLayer(current.artifact.editRevision, layerId, patch);
        resolvedRef.current = next;
        setResolved(next);
        saved = true;
      } catch (cause) {
        pushToast(cause instanceof Error ? cause.message : "修改失败", "error");
        await refresh();
      } finally {
        setPendingCommits((c) => Math.max(0, c - 1));
      }
    });
    commitQueue.current = queued;
    return queued.then(() => saved);
  }

  function splitLayer(layerId: string, splitFrame: number): Promise<boolean> {
    let saved = false;
    setPendingCommits((c) => c + 1);
    const queued = commitQueue.current.then(async () => {
      const current = resolvedRef.current;
      if (!current) { setPendingCommits((c) => Math.max(0, c - 1)); return; }
      try {
        const next = await splitArtifactLayer(current.artifact.editRevision, layerId, splitFrame);
        resolvedRef.current = next;
        setResolved(next);
        saved = true;
      } catch (cause) {
        pushToast(cause instanceof Error ? cause.message : "分割失败", "error");
        await refresh();
      } finally {
        setPendingCommits((c) => Math.max(0, c - 1));
      }
    });
    commitQueue.current = queued;
    return queued.then(() => saved);
  }

  function deleteLayer(layerId: string): Promise<boolean> {
    let saved = false;
    setPendingCommits((c) => c + 1);
    const queued = commitQueue.current.then(async () => {
      const current = resolvedRef.current;
      if (!current) { setPendingCommits((c) => Math.max(0, c - 1)); return; }
      try {
        const next = await deleteArtifactLayer(current.artifact.editRevision, layerId);
        resolvedRef.current = next;
        setResolved(next);
        const remaining = next.artifact.editableLayers.filter((l) => !l.deleted);
        setSelectedLayerIds(remaining[0]?.id ? [remaining[0].id] : []);
        saved = true;
      } catch (cause) {
        pushToast(cause instanceof Error ? cause.message : "删除失败", "error");
        await refresh();
      } finally {
        setPendingCommits((c) => Math.max(0, c - 1));
      }
    });
    commitQueue.current = queued;
    return queued.then(() => saved);
  }

  async function runHistory(direction: "undo" | "redo") {
    const current = resolvedRef.current;
    if (!current) return;
    try {
      const next = direction === "undo"
        ? await undoArtifactEdit()
        : await redoArtifactEdit();
      resolvedRef.current = next;
      setResolved(next);
      pushToast(direction === "undo" ? "已撤销" : "已重做", "info");
    } catch {
      if (direction === "undo") await useEditorStore.getState().undo();
      else await useEditorStore.getState().redo();
    }
  }

  async function handleAddLayer(layer: {
    idPrefix?: string;
    name: string;
    kind: "text" | "video" | "audio" | "image" | "caption" | "shape" | "motion-graphic" | "motion-component";
    text?: string;
    assetId?: string;
    componentId?: string;
    motionProps?: Record<string, unknown>;
    x?: number;
    y?: number;
    width?: number;
    height?: number;
    startFrame?: number;
    durationFrames?: number;
    borderRadius?: number | string;
    objectFit?: "contain" | "cover" | "fill";
    textStyle?: Record<string, unknown>;
    toastMessage?: string;
  }) {
    const current = resolvedRef.current;
    if (!current) return;
    const canvas = current.artifact.canvas;
    const safeStart = Math.max(0, Math.round(layer.startFrame ?? currentFrameRef.current ?? 0));
    const safeDuration = Math.max(15, Math.round(layer.durationFrames ?? 150));
    const payload: Record<string, unknown> = {
      id: `layer-${layer.idPrefix || layer.kind}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      name: (layer.name || "新图层").slice(0, 160),
      kind: layer.kind,
      startFrame: safeStart,
      durationFrames: safeDuration,
      x: Math.round(layer.x ?? 0),
      y: Math.round(layer.y ?? 0),
      width: Math.max(10, Math.round(layer.width ?? canvas?.width ?? 1920)),
      height: Math.max(10, Math.round(layer.height ?? canvas?.height ?? 1080)),
      rotation: 0,
      opacity: 1,
      visible: true,
      locked: false,
    };
    if (layer.assetId) payload.assetId = layer.assetId;
    if (layer.text !== undefined) payload.text = layer.text;
    if (layer.componentId) payload.componentId = layer.componentId;
    if (layer.motionProps) payload.motionProps = layer.motionProps;
    if (layer.textStyle) payload.textStyle = layer.textStyle;
    if (layer.borderRadius !== undefined) {
      payload.borderRadius = typeof layer.borderRadius === "number" ? `${layer.borderRadius}px` : layer.borderRadius;
    }
    if (layer.objectFit) payload.objectFit = layer.objectFit;
    try {
      const next = await addArtifactLayer(current.artifact.editRevision, payload);
      resolvedRef.current = next;
      setResolved(next);
      const newest = next.artifact.editableLayers[next.artifact.editableLayers.length - 1];
      if (newest?.id) setSelectedLayerIds([newest.id]);
      pushToast(layer.toastMessage ?? `已添加到时间轴：${layer.name}`, "success");
    } catch (cause) {
      pushToast(cause instanceof Error ? cause.message : "添加图层失败", "error");
    }
  }

  async function handlePlaceAssetOnTimeline(input: {
    asset: DraggedMediaAsset;
    target: "main" | "overlay" | "cam" | "audio";
    startFrame?: number;
    requestedFrame?: number;
    trackSlot?: number;
    initialShape?: "rounded" | "circle" | "full";
    fullProjectDuration?: boolean;
  }) {
    const current = resolvedRef.current;
    if (!current) return;
    const canvas = current.artifact.canvas;
    const fps = Math.max(1, canvas?.fps ?? 30);
    const canvasW = canvas?.width ?? 1920;
    const canvasH = canvas?.height ?? 1080;
    const cleanName = input.asset.name.replace(/\.[^.]+$/, "");
    const durFrames = input.fullProjectDuration && canvas?.durationFrames && canvas.durationFrames > 0
      ? (input.asset.kind === "image"
        ? canvas.durationFrames
        : (input.asset.durationMs && input.asset.durationMs > 0
          ? Math.max(30, Math.round((input.asset.durationMs / 1000) * fps))
          : canvas.durationFrames))
      : input.asset.kind === "image"
        ? Math.round(fps * 5)
        : input.asset.durationMs && input.asset.durationMs > 0
          ? Math.max(30, Math.round((input.asset.durationMs / 1000) * fps))
          : Math.round(fps * 8);

    const activeLayers = current.artifact.editableLayers.filter((l) => !l.deleted);

    if (input.asset.kind === "audio" || input.target === "audio") {
      const audioStart = Math.max(0, Math.round(input.startFrame ?? currentFrameRef.current ?? 0));
      const audioLayers = activeLayers.filter((l) => l.kind === "audio");
      const audioSlotMap = assignOverlayTrackSlots(audioLayers);
      const preferredSlot = input.trackSlot ?? 1;
      const resolvedSlot = findFreeOverlayTrackSlot(audioStart, durFrames, audioLayers, audioSlotMap, preferredSlot);
      await handleAddLayer({
        name: cleanName,
        kind: "audio",
        assetId: input.asset.id,
        x: 0,
        y: 0,
        width: canvasW,
        height: 80,
        startFrame: audioStart,
        durationFrames: durFrames,
        motionProps: { trackSlot: resolvedSlot },
        toastMessage: `已放入音频 ${resolvedSlot}：${cleanName}`,
      });
      return;
    }

    const { main: mainLayers, overlay: overlayLayers } = partitionVisualTrackLayers(activeLayers, canvas);

    if (input.target === "cam") {
      const camStart = Math.max(0, Math.round(input.fullProjectDuration ? 0 : (input.requestedFrame ?? input.startFrame ?? currentFrameRef.current ?? 0)));
      const shape = input.initialShape ?? "rounded";
      const pad = Math.round(Math.min(canvasW, canvasH) * 0.045);
      const w = shape === "full" ? canvasW : Math.round(canvasW * 0.24);
      const h = shape === "full" ? canvasH : shape === "circle" ? w : Math.round(w * (9 / 16));
      const x = shape === "full" ? 0 : Math.max(pad, canvasW - w - pad);
      const y = shape === "full" ? 0 : Math.max(pad, canvasH - h - pad);
      const borderRadius = shape === "full" ? "0px" : shape === "circle" ? "999px" : "24px";
      await handleAddLayer({
        idPrefix: "cam",
        name: `🧑 ${cleanName}`,
        kind: input.asset.kind,
        assetId: input.asset.id,
        x,
        y,
        width: w,
        height: h,
        startFrame: camStart,
        durationFrames: durFrames,
        borderRadius,
        objectFit: "cover",
        motionProps: { _trackRole: "cam" },
        toastMessage: `已放入专属人像轨：${cleanName}（可随时切换圆形 / 圆角 / 全屏）`,
      });
      return;
    }

    if (input.target === "main") {
      const desired = Math.max(0, Math.round(input.requestedFrame ?? input.startFrame ?? currentFrameRef.current ?? 0));
      const safeStart = resolveNonOverlappingMainStart(desired, durFrames, mainLayers);
      await handleAddLayer({
        name: cleanName,
        kind: input.asset.kind,
        assetId: input.asset.id,
        x: 0,
        y: 0,
        width: canvasW,
        height: canvasH,
        startFrame: safeStart,
        durationFrames: durFrames,
        toastMessage: safeStart !== desired
          ? `主画面已有片段，已顺延接在 ${formatSec(safeStart / fps)}：${cleanName}`
          : `已放入主画面轨：${cleanName}`,
      });
      return;
    }

    // 剪映 / PR 标准 B-roll 画中画模式：默认全屏铺满画布，画布上可直接拉大拉小；自动分配不重叠的独立画中画轨 (1, 2, 3...)
    const overlayStart = Math.max(0, Math.round(input.startFrame ?? currentFrameRef.current ?? 0));
    const slotMap = assignOverlayTrackSlots(overlayLayers);
    const preferredSlot = input.trackSlot ?? 1;
    const resolvedSlot = findFreeOverlayTrackSlot(overlayStart, durFrames, overlayLayers, slotMap, preferredSlot);
    await handleAddLayer({
      idPrefix: "overlay",
      name: cleanName,
      kind: input.asset.kind,
      assetId: input.asset.id,
      x: 0,
      y: 0,
      width: canvasW,
      height: canvasH,
      startFrame: overlayStart,
      durationFrames: durFrames,
      objectFit: "cover",
      motionProps: { trackSlot: resolvedSlot },
      toastMessage: `已放入画中画 ${resolvedSlot}（默认铺满，画布上可拖角缩放）：${cleanName}`,
    });
  }

  async function handleImportFiles(files: FileList | File[]) {
    const list = Array.from(files);
    if (!list.length) return;
    const canvas = resolvedRef.current?.artifact.canvas;
    let importedMediaCount = 0;
    for (const file of list) {
      const ext = file.name.toLowerCase();
      if (ext.endsWith(".srt")) {
        const text = await file.text();
        const sceneId = project.scenes[0]?.id ?? "scene-1";
        const parsed = parseSrt(text, sceneId);
        if (!parsed.length) {
          pushToast("未在 SRT 文件中解析到有效字幕", "error");
          continue;
        }
        const baseIdx = project.captions.length;
        await commitProject(
          parsed.map((item, idx) => ({
            type: "caption.restore" as const,
            captionId: item.id,
            caption: item,
            index: baseIdx + idx,
          })),
          `导入字幕 ${file.name}`,
        );
        // 如果尚未有字幕轨道层，自动加一条字幕层
        const hasCaptionLayer = resolvedRef.current?.artifact.editableLayers.some((l) => !l.deleted && l.kind === "caption");
        if (!hasCaptionLayer && canvas) {
          await handleAddLayer({
            name: "中文字幕",
            kind: "caption",
            x: Math.round(canvas.width * 0.08),
            y: Math.round(canvas.height * 0.8),
            width: Math.round(canvas.width * 0.84),
            height: Math.round(canvas.height * 0.14),
            startFrame: 0,
            durationFrames: canvas.durationFrames,
            textStyle: CAPTION_PRESETS[0].textStyle,
          });
        }
        pushToast(`已导入 ${parsed.length} 条字幕`, "success");
        continue;
      }
      const kind: "video" | "audio" | "image" = file.type.startsWith("audio/") || /\.(mp3|wav|m4a|aac|ogg|flac)$/i.test(ext)
        ? "audio"
        : file.type.startsWith("image/") || /\.(png|jpe?g|webp|gif)$/i.test(ext)
          ? "image"
          : "video";
      try {
        if (file.size >= 100 * 1024 * 1024) {
          const sizeLabel = file.size >= 1024 ** 3
            ? `${(file.size / (1024 ** 3)).toFixed(2)} GB`
            : `${Math.round(file.size / (1024 * 1024))} MB`;
          pushToast(`正在流式导入大素材（${file.name} · ${sizeLabel}），请稍候…`, "info");
        }
        await uploadAsset({ file, kind });
        importedMediaCount += 1;
      } catch (cause) {
        pushToast(`导入失败（${file.name}）：${cause instanceof Error ? cause.message : "未知错误"}`, "error");
      }
    }
    if (importedMediaCount > 0) {
      await loadProject(true);
      setResourceTab("media");
      if (!useEditorStore.getState().leftPanelVisible) toggleLeftPanel();
      pushToast(`已导入 ${importedMediaCount} 个素材到素材库，请拖入下方时间轴（或悬停点 ＋ 接到主画面末尾）`, "success");
    }
  }

  async function handleImportToCameraTrack(files: FileList | File[], fromZero = true) {
    const list = Array.from(files);
    if (!list.length) return;
    for (const file of list) {
      const ext = file.name.toLowerCase();
      const kind: "video" | "image" = file.type.startsWith("image/") || /\.(png|jpe?g|webp|gif)$/i.test(ext)
        ? "image"
        : "video";
      try {
        const uploaded = await uploadAsset({ file, kind });
        await loadProject(true);
        await handlePlaceAssetOnTimeline({
          asset: {
            id: uploaded.asset.id,
            name: uploaded.asset.name || file.name,
            kind,
            durationMs: uploaded.asset.durationMs,
          },
          target: "cam",
          startFrame: fromZero ? 0 : currentFrameRef.current,
          requestedFrame: fromZero ? 0 : currentFrameRef.current,
          fullProjectDuration: fromZero,
          initialShape: "rounded",
        });
      } catch (cause) {
        pushToast(`导入人像失败（${file.name}）：${cause instanceof Error ? cause.message : "未知错误"}`, "error");
      }
    }
  }

  async function handleAspectChange(next: "original" | "16:9" | "9:16" | "3:4" | "4:3" | "1:1") {
    setAspectRatio(next);
    try {
      const res = await switchCanvasAspectApi(next);
      // 切换到竖屏 / 方形画布时，如果当前仍是纯黑无边距，自动叠加清爽背景 + 合适边距与圆角（仿 Capptivo 构图直觉）
      const st = useEditorStore.getState();
      if ((next === "3:4" || next === "9:16" || next === "1:1") && st.canvasBackdrop === "solid-dark" && st.videoPadding === 0) {
        st.setCanvasBackdrop("mac-sonoma");
        st.setVideoPadding(54);
        st.setVideoRadius(22);
      }
      await refresh();
      pushToast(`画布比例已切换为 ${next === "original" ? `原画 (${res.width}×${res.height})` : next}`, "success");
    } catch (cause) {
      pushToast(cause instanceof Error ? cause.message : "切换画幅失败", "error");
    }
  }

  async function commitCaptionText(captionId: string, text: string): Promise<boolean> {
    return commitProject([{ type: "caption.update", captionId, text }], "修改字幕");
  }

  const videoOutputIndex = useMemo(
    () => resolved?.artifact.outputs.findIndex((o) => o.kind === "video") ?? -1,
    [resolved],
  );

  const liveCodeEntries = useMemo(
    () => (resolved ? buildLiveCodeEntries(resolved.artifact, project.captions) : []),
    [resolved, project.captions],
  );

  const { replayRevealSet, freshLayerId } = useMemo(() => {
    if (!codeReplayActive || !resolved) {
      return { replayRevealSet: null as ReadonlySet<string> | null, freshLayerId: null as string | null };
    }
    const fps = Math.max(1, resolved.artifact.canvas?.fps ?? 30);
    const freshWindow = Math.max(14, Math.round(fps * 1.1));
    const revealed = new Set<string>();
    let latestFreshId: string | null = null;
    let latestStart = -1;
    let latestPriority = -1;
    for (const layer of resolved.artifact.editableLayers) {
      if (layer.deleted) continue;
      if (layer.startFrame <= currentFrame) {
        revealed.add(layer.id);
        if (currentFrame - layer.startFrame <= freshWindow) {
          const prio = layer.kind === "motion-component" ? 4 : layer.kind === "video" ? 3 : layer.kind === "caption" ? 2 : 1;
          if (layer.startFrame > latestStart || (layer.startFrame === latestStart && prio > latestPriority)) {
            latestStart = layer.startFrame;
            latestPriority = prio;
            latestFreshId = layer.id;
          }
        }
      }
    }
    return { replayRevealSet: revealed as ReadonlySet<string>, freshLayerId: latestFreshId };
  }, [codeReplayActive, currentFrame, resolved]);

  const activeReplayEntry = useMemo(() => {
    if (!codeReplayActive || liveCodeEntries.length === 0) return null;
    let latest: LiveCodeEntry | null = null;
    for (const entry of liveCodeEntries) {
      if (entry.startFrame <= currentFrame) latest = entry;
      else break;
    }
    return latest;
  }, [codeReplayActive, currentFrame, liveCodeEntries]);

  // 代码建轨回放期间，每切到新一条代码行（含视频/画中画/动效/逐条字幕）即派发双通道轨迹：
  // 1) 激光连线：左栏代码行 → 中间画布对应图层/字幕并微高亮；
  // 2) 仿真鼠标：左栏代码行抓起实体片段卡 → 底部时间轴精准轨道/字幕胶囊落轨。
  useEffect(() => {
    if (!codeReplayActive || !activeReplayEntry) {
      lastFiredLayerRef.current = null;
      return;
    }
    if (activeReplayEntry.id === lastFiredLayerRef.current) return;
    lastFiredLayerRef.current = activeReplayEntry.id;
    setLiveFxTick((t) => t + 1);
    window.dispatchEvent(new CustomEvent("kanvis:live-trace", {
      detail: {
        id: activeReplayEntry.id,
        layerId: activeReplayEntry.layerId,
        captionId: activeReplayEntry.captionId,
        trackId: activeReplayEntry.trackId,
        color: activeReplayEntry.color,
        tag: activeReplayEntry.tag,
        label: activeReplayEntry.label,
        durationSec: activeReplayEntry.durationSec,
        kind: activeReplayEntry.kind,
        dualChannel: true,
      },
    }));
  }, [codeReplayActive, activeReplayEntry]);

  if (loading) {
    return (
      <main className="sc-loading-stage">
        <LoaderCircle className="spin" size={22} />
        <span>正在加载剪辑画布…</span>
      </main>
    );
  }

  if (!resolved) {
    return (
      <main className="sc-loading-stage">
        <Video size={26} />
        <strong>等待工程初始化</strong>
        <span>{error || "请拖入视频素材或点击顶部「录屏」开始。"}</span>
      </main>
    );
  }

  const artifact = resolved.artifact;
  const visibleLayers = artifact.editableLayers.filter((l) => !l.deleted);
  const selectedLayer = visibleLayers.find((l) => l.id === selectedLayerId);
  const pendingReviewCount = reviewState.threads.filter((t) => t.status === "pending" || t.status === "needs_review").length;
  const showReviewPanel = reviewPanelOpen;
  const showStageEffectEditor = Boolean(!showReviewPanel && selectedLayer && isStageEffectLayer(selectedLayer) && !motionInspectorDismissed);
  const showMotionCardEditor = Boolean(!showReviewPanel && !showStageEffectEditor && selectedLayer && selectedLayer.kind === "motion-component" && !motionInspectorDismissed);
  const showAudioClipEditor = Boolean(!showReviewPanel && !showStageEffectEditor && !showMotionCardEditor && selectedLayer && selectedLayer.kind === "audio" && !motionInspectorDismissed);
  const showingClipInspector = showStageEffectEditor || showMotionCardEditor || showAudioClipEditor;
  const hasEditableRichLayers = visibleLayers.some((l) => l.kind === "motion-component" || l.kind === "caption") || project.captions.length > 0;
  const videoSrc = videoOutputIndex >= 0 && !isMcpSession() ? `/api/artifact-output?index=${videoOutputIndex}` : null;
  const canUndo = Boolean(artifact.history.length || project.history.length) || pendingCommits > 0;
  const canRedo = Boolean(artifact.redoStack.length || project.redoStack.length) && pendingCommits === 0;

  async function runTranscribeWithReadyModel(layerId?: string, layerLabel?: string, activeModelName?: string) {
    if (asrTranscribing) return;
    setAsrTranscribing(true);
    try {
      pushToast(`正在离线识别「${layerLabel || "当前片段"}」字幕${activeModelName ? `（${activeModelName}）` : ""}，请稍候…`, "info");
      const res = await transcribeLayerAsrApi({ ...(layerId ? { layerId } : {}), replaceExisting: true });
      await loadProject(true);
      await refresh();
      setResourceTab("captions");
      if (!useEditorStore.getState().leftPanelVisible) toggleLeftPanel();
      pushToast(res.message, "success");
    } catch (cause) {
      const code = (cause as Error & { code?: string })?.code;
      if (code === "NO_LOCAL_ASR_MODEL") {
        const target = { layerId, layerName: layerLabel || "当前片段" };
        pendingAsrTargetRef.current = target;
        setPendingAsrTarget(target);
        setAsrModalOpen(true);
      } else {
        pushToast(cause instanceof Error ? cause.message : "离线识别字幕失败", "error");
      }
    } finally {
      setAsrTranscribing(false);
    }
  }

  async function handleTranscribeSubtitles(layerId?: string) {
    const resolvedLayers = (resolvedRef.current?.artifact.editableLayers ?? []).filter((l) => !l.deleted);
    const chosen = layerId
      ? resolvedLayers.find((l) => l.id === layerId)
      : resolvedLayers.find((l) => l.kind === "audio" && l.visible) ?? resolvedLayers.find((l) => l.kind === "video" && l.visible);
    if (!chosen) {
      pushToast("请先导入视频或音频片段到时间轴再识别字幕", "error");
      return;
    }
    const label = chosen.name || "当前片段";
    try {
      const st = await getAsrStatusApi(false);
      setAsrStatus(st);
      if (st.download.status === "downloading" || st.download.status === "extracting") {
        setAsrDownload(st.download);
        const target = { layerId: chosen.id, layerName: label };
        pendingAsrTargetRef.current = target;
        setPendingAsrTarget(target);
        pushToast(`离线模型正在后台下载（${st.download.progress}%），下完后将自动识别「${label}」字幕`, "info");
        return;
      }
      if (!st.ready) {
        const target = { layerId: chosen.id, layerName: label };
        pendingAsrTargetRef.current = target;
        setPendingAsrTarget(target);
        setAsrModalOpen(true);
        return;
      }
      await runTranscribeWithReadyModel(chosen.id, label, st.activeModel?.name);
    } catch (cause) {
      pushToast(cause instanceof Error ? cause.message : "检测本地字幕模型失败", "error");
    }
  }

  async function handleExtractAudio(layerId?: string) {
    try {
      pushToast("正在用 FFmpeg 分离视频原声到音频轨…", "info");
      const res = await extractAudioFromLayerApi(layerId);
      resolvedRef.current = res.artifact;
      setResolved(res.artifact);
      await loadProject(true);
      setSelectedLayerIds([res.audioLayerId]);
      setMotionInspectorDismissed(false);
      if (!leftPanelVisible) toggleLeftPanel();
      pushToast(res.message, "success");
    } catch (cause) {
      pushToast(cause instanceof Error ? cause.message : "分离音频失败", "error");
    }
  }

  async function handleCaptionAiEnhance() {
    if (captionAiBusy) return;
    if (!ensureDesktopProLicense("AI 金句自动配动效 & 标口误")) return;
    if ((project?.captions ?? []).length === 0) {
      pushToast("当前时间轴还没有字幕，请先点击「一键离线识别字幕（永久免费）」生成字幕。", "info");
      return;
    }
    setCaptionAiBusy(true);
    try {
      pushToast("⚡ AI 正在通读字幕提炼金句动效与疑似口误…", "info");
      const res = await captionAiEnhanceApi(5);
      if (!res.ok) {
        const msg = res.message || "AI 提炼金句失败，请先配置 AI / MaxAPI 接口";
        pushToast(msg, "error");
        if (res.needsTopup) {
          if (isDesktopHostMode()) window.open(`kanvis://open-topup?reason=${encodeURIComponent(msg)}`);
        } else if (res.needsConfig) {
          if (isDesktopHostMode()) window.open(`kanvis://open-ai-settings?reason=${encodeURIComponent(msg)}`);
          else window.dispatchEvent(new CustomEvent("kanvis:open-ai-config"));
        }
        return;
      }
      await refresh();
      await loadProject(true);
      await listCutSuggestions().then(setCutSuggestions).catch(() => undefined);
      pushToast(res.message, "success");
    } catch (cause) {
      pushToast(cause instanceof Error ? cause.message : "AI 金句配动效失败", "error");
    } finally {
      setCaptionAiBusy(false);
    }
  }

  async function handlePurifyAudio(preset: "standard" | "studio_voice" | "vocal_crystal" | "vocal_isolate", layerId?: string) {
    try {
      const label = preset === "vocal_isolate" ? "仅保留人声" : preset === "studio_voice" ? "录音棚人声降噪" : "标准降噪";
      pushToast(`正在离线执行「${label}」处理…`, "info");
      const res = await purifyAudioApi(preset, layerId);
      pushToast(res.message || `音频处理完成：${res.presetLabel ?? label}`, "success");
      await refresh();
      await loadProject(true);
    } catch (cause) {
      pushToast(cause instanceof Error ? cause.message : "音频处理失败", "error");
    }
  }

  const denoiseTargetLayer = selectedLayer && (selectedLayer.kind === "video" || selectedLayer.kind === "audio")
    ? selectedLayer
    : visibleLayers.find((l) => l.kind === "video" || l.kind === "audio");

  return (
    <div className="sc-workbench">
      {/* ── 中部主工作区：48px 图标轨 + 可折叠 272px 上下文面板 + 超大预览画布 ── */}
      <div className="sc-main-area">
        <nav className="sc-icon-rail" aria-label="剪辑工具栏">
          {RAIL_TOOLS.map((tool) => {
            const Icon = tool.icon;
            const active = leftPanelVisible && !showingClipInspector && !showReviewPanel && resourceTab === tool.id;
            return (
              <button
                key={tool.id}
                type="button"
                className={`sc-rail-btn ${active ? "active" : ""}`}
                title={tool.label}
                onClick={() => {
                  if (codeReplayActive) {
                    handoverFromReplay();
                    setResourceTab(tool.id);
                    if (!leftPanelVisible) toggleLeftPanel();
                    return;
                  }
                  if (showReviewPanel) setReviewPanelOpen(false);
                  if (showingClipInspector) {
                    setMotionInspectorDismissed(true);
                    setResourceTab(tool.id);
                    if (!leftPanelVisible) toggleLeftPanel();
                    return;
                  }
                  if (resourceTab === tool.id && leftPanelVisible && !showReviewPanel) {
                    toggleLeftPanel();
                  } else {
                    setResourceTab(tool.id);
                    if (!leftPanelVisible) toggleLeftPanel();
                  }
                }}
              >
                <Icon size={18} />
                <span>{tool.label}</span>
              </button>
            );
          })}
        </nav>

        {leftPanelVisible || codeReplayActive ? (
          <aside className={`sc-context-panel ${codeReplayActive ? "is-code-replay" : ""}`}>
            {codeReplayActive ? (
              <LiveCodeHud
                entries={liveCodeEntries}
                currentFrame={currentFrame}
                totalFrames={Math.max(1, artifact.canvas?.durationFrames ?? 300)}
                replaySpeed={replaySpeed}
                beamsEnabled={replayBeamsEnabled}
                onToggleBeams={() => setReplayBeamsEnabled((v) => !v)}
                onChangeSpeed={(sp) => {
                  setReplaySpeed(sp);
                  useEditorStore.getState().setPlaybackSpeed(sp);
                }}
                onStop={() => {
                  setCodeReplayActive(false);
                  setPlaying(false);
                  window.dispatchEvent(new CustomEvent("kanvis:live-trace-stop"));
                }}
                onOpenFullscreen={() => {
                  setCodeReplayActive(false);
                  setPlaying(false);
                  window.dispatchEvent(new CustomEvent("kanvis:live-trace-stop"));
                  setShowFullShowcase(true);
                }}
                onPickEntry={(entry) => {
                  handoverFromReplay();
                  setCurrentFrame(entry.startFrame);
                  if (entry.layerId) handleSelectLayersFromUi([entry.layerId], true);
                  else if (entry.captionId) handleSelectCaptionFromTimeline(entry.captionId);
                }}
              />
            ) : (
              <>
            {showReviewPanel ? (
              <div className="sc-panel-body sc-review-panel-wrap">
                <div className="sc-panel-head">
                  <button type="button" className="sc-back-btn" onClick={() => setReviewPanelOpen(false)} title="返回原工具面板">
                    <ArrowLeft size={13} />
                    <span>返回</span>
                  </button>
                  <h3 className="sc-motion-head-title">📍 画面审片标注</h3>
                </div>
                <ReviewPanel
                  reviewState={reviewState}
                  fps={artifact.canvas?.fps ?? 30}
                  currentFrame={currentFrame}
                  editRevision={artifact.editRevision}
                  draftRange={draftReviewRange}
                  composerOpen={reviewComposerOpen}
                  onMarkCurrentFrame={() => {
                    setPlaying(false);
                    setDraftReviewRange(null);
                    setReviewComposerOpen(true);
                  }}
                  onMarkIn={() => {
                    setPlaying(false);
                    setDraftReviewRange({ startFrame: currentFrame });
                    setReviewComposerOpen(true);
                  }}
                  onMarkOut={() => {
                    setPlaying(false);
                    setDraftReviewRange((prev) => ({
                      startFrame: prev ? Math.min(prev.startFrame, currentFrame) : currentFrame,
                      endFrame: prev ? Math.max(prev.startFrame, currentFrame) : currentFrame,
                    }));
                    setReviewComposerOpen(true);
                  }}
                  onClearRange={() => setDraftReviewRange(null)}
                  onCloseComposer={() => setReviewComposerOpen(false)}
                  onSeek={(frame) => {
                    setPlaying(false);
                    setCurrentFrame(frame);
                  }}
                  onCreateThread={async (input) => {
                    try {
                      const next = await createReviewThread({ ...input, revision: artifact.editRevision });
                      setReviewState(next);
                      notifyHostReviewsUpdated();
                      pushToast("已记下审片标注，可继续标多处后统一提交给 AI", "success");
                    } catch (cause) {
                      pushToast(cause instanceof Error ? cause.message : "保存标注失败", "error");
                    }
                  }}
                  onReplyThread={async (id, text) => {
                    try {
                      const next = await replyReviewThread({ id, text, revision: artifact.editRevision });
                      setReviewState(next);
                      notifyHostReviewsUpdated();
                    } catch (cause) {
                      pushToast(cause instanceof Error ? cause.message : "追加反馈失败", "error");
                    }
                  }}
                  onSetStatus={async (id, status: ReviewStatus) => {
                    try {
                      const next = await updateReviewThreadStatus(id, status);
                      setReviewState(next);
                      notifyHostReviewsUpdated();
                    } catch (cause) {
                      pushToast(cause instanceof Error ? cause.message : "更新状态失败", "error");
                    }
                  }}
                  onDeleteThread={async (id) => {
                    try {
                      const next = await deleteReviewThread(id);
                      setReviewState(next);
                      notifyHostReviewsUpdated();
                    } catch (cause) {
                      pushToast(cause instanceof Error ? cause.message : "删除标注失败", "error");
                    }
                  }}
                  onChangeAssignee={async (assignee) => {
                    try {
                      setReviewState(await updateReviewAssignee(assignee));
                    } catch (cause) {
                      pushToast(cause instanceof Error ? cause.message : "切换指派人失败", "error");
                    }
                  }}
                  onSubmitToAI={async () => {
                    try {
                      const res = await submitReviewsToAI({ assignee: "Kanvis AI 剪辑师" });
                      setReviewState(res);
                      notifyHostReviewsUpdated();
                      await refresh();
                      await loadProject(true);
                      pushToast(res.message, "success");
                    } catch (cause) {
                      pushToast(cause instanceof Error ? cause.message : "提交 AI 失败", "error");
                    }
                  }}
                  styleMemory={styleMemory}
                  onRememberReview={async (thread) => {
                    try {
                      const res = await saveStyleMemoryFromReview({ threadId: thread.id, scope: "global" });
                      setStyleMemory(res.memory);
                      pushToast(`🧠 已沉淀到创作者审美记忆：「${res.rule.title}」，后续内置 AI 与外部 Agent 将自动遵守`, "success");
                    } catch (cause) {
                      pushToast(cause instanceof Error ? cause.message : "沉淀审美偏好失败", "error");
                    }
                  }}
                  onAddStyleRule={async (input) => {
                    try {
                      const res = await saveStyleMemoryRule(input);
                      setStyleMemory(res.memory);
                      pushToast(`🧠 已保存审美偏好：「${res.rule.title}」`, "success");
                    } catch (cause) {
                      pushToast(cause instanceof Error ? cause.message : "保存审美偏好失败", "error");
                    }
                  }}
                  onToggleStyleRule={async (id, enabled, scope) => {
                    try {
                      const res = await updateStyleMemoryRuleApi(id, { enabled, scope });
                      setStyleMemory(res.memory);
                    } catch (cause) {
                      pushToast(cause instanceof Error ? cause.message : "更新偏好状态失败", "error");
                    }
                  }}
                  onDeleteStyleRule={async (id, scope) => {
                    try {
                      const res = await deleteStyleMemoryRuleApi(id, scope);
                      setStyleMemory(res.memory);
                      pushToast("已删除该条审美偏好", "success");
                    } catch (cause) {
                      pushToast(cause instanceof Error ? cause.message : "删除审美偏好失败", "error");
                    }
                  }}
                />
                {pendingReviewCount > 0 ? (
                  <button
                    type="button"
                    className="sc-btn-primary full"
                    onClick={() => window.open("kanvis://open-reviews-in-ai")}
                  >
                    ✨ 挂载到右侧 AI 对话一起改片子 ({pendingReviewCount})
                  </button>
                ) : null}
              </div>
            ) : null}

            {showStageEffectEditor && selectedLayer ? (
              <StageEffectInspectorPanel
                artifact={artifact}
                layer={selectedLayer}
                onBack={() => {
                  setMotionInspectorDismissed(true);
                  setResourceTab("effects");
                }}
                onCommit={commitLayer}
                onDelete={async (id) => {
                  const ok = await deleteLayer(id);
                  if (ok) {
                    setMotionInspectorDismissed(true);
                    setResourceTab("effects");
                    pushToast("已删除特效片段（Ctrl+Z 可撤销）", "info");
                  }
                }}
              />
            ) : null}

            {showMotionCardEditor && selectedLayer ? (
              <MotionCardContextPanel
                artifact={artifact}
                layer={selectedLayer}
                currentFrame={currentFrame}
                onBack={() => setMotionInspectorDismissed(true)}
                onCommit={commitLayer}
                onArtifactUpdated={(next) => {
                  resolvedRef.current = next;
                  setResolved(next);
                  void loadProject(true);
                }}
                onToast={pushToast}
                onDelete={async (id) => {
                  const ok = await deleteLayer(id);
                  if (ok) {
                    setMotionInspectorDismissed(false);
                    pushToast("已删除动效卡（Ctrl+Z 可撤销）", "info");
                  }
                }}
              />
            ) : null}

            {showAudioClipEditor && selectedLayer ? (
              <AudioClipContextPanel
                layer={selectedLayer}
                onBack={() => setMotionInspectorDismissed(true)}
                onCommit={commitLayer}
                onPurify={(preset) => handlePurifyAudio(preset, selectedLayer.id)}
                onDelete={async (id) => {
                  const ok = await deleteLayer(id);
                  if (ok) {
                    setMotionInspectorDismissed(false);
                    pushToast("已删除音频片段（Ctrl+Z 可撤销）", "info");
                  }
                }}
              />
            ) : null}

            {!showReviewPanel && !showingClipInspector && resourceTab === "media" ? (
              <MediaContextPanel
                artifact={artifact}
                onImportFiles={handleImportFiles}
                onLocateLayer={(layer) => {
                  setPlaying(false);
                  setCurrentFrame(layer.startFrame);
                  handleSelectLayersFromUi([layer.id], true);
                  pushToast(`已定位到轨道片段：${layer.name ?? layer.id}`, "info");
                }}
                onHintDrag={(assetName) => {
                  pushToast(`请直接将「${assetName}」拖入下方主画面或画中画轨道（悬停点 ＋ 可一键接主画面末尾）`, "info");
                }}
                onPlaceAsset={(asset, target) => {
                  const canvas = resolvedRef.current?.artifact.canvas ?? artifact.canvas;
                  const activeLayers = resolvedRef.current?.artifact.editableLayers.filter((l) => !l.deleted) ?? visibleLayers;
                  const { main: mainLayers } = partitionVisualTrackLayers(activeLayers, canvas);
                  const mainEnd = mainLayers.reduce((m, l) => Math.max(m, l.startFrame + l.durationFrames), 0);
                  const startFrame = target === "main" ? mainEnd : currentFrameRef.current;
                  void handlePlaceAssetOnTimeline({
                    asset: {
                      id: asset.id,
                      name: asset.name,
                      kind: asset.kind === "audio" ? "audio" : asset.kind === "image" ? "image" : "video",
                      durationMs: asset.durationMs,
                    },
                    target,
                    startFrame,
                    requestedFrame: startFrame,
                  });
                }}
                onAssetDragStart={(asset) => setDraggingAsset(asset)}
                onAssetDragEnd={() => setDraggingAsset(null)}
                onArtifactUpdated={(next) => {
                  resolvedRef.current = next;
                  setResolved(next);
                  void loadProject(true);
                }}
                onToast={pushToast}
              />
            ) : null}

            {!showReviewPanel && !showingClipInspector && resourceTab === "roughcut" ? (
              <RoughCutContextPanel
                fps={artifact.canvas?.fps ?? 30}
                captions={project.captions}
                suggestions={cutSuggestions}
                onScan={async (tightness, includeFillers) => {
                  try {
                    const res = await scanRoughCutsDualApi({ tightness, includeFillers });
                    let merged = res.suggestions ?? [];
                    if (includeFillers) {
                      const clap = await scanClapNgApi().catch(() => null);
                      if (clap?.suggestions?.length) {
                        const ids = new Set(merged.map((m) => m.id));
                        merged = [...merged, ...clap.suggestions.filter((c) => !ids.has(c.id))];
                      }
                    }
                    setCutSuggestions(merged);
                    pushToast(merged.length ? `已识别 ${merged.length} 处气口/冗余片段，点击 ▶ 可试听确认` : "当前视频节奏紧凑，未发现明显停顿", merged.length ? "success" : "info");
                  } catch (cause) {
                    pushToast(cause instanceof Error ? cause.message : "扫描可剪片段失败", "error");
                  }
                }}
                onToggle={async (id, selected) => {
                  try {
                    setCutSuggestions(await toggleCutSuggestion(id, selected));
                  } catch (cause) {
                    pushToast(cause instanceof Error ? cause.message : "切换状态失败", "error");
                  }
                }}
                onSelectAll={async (selected) => {
                  try {
                    setCutSuggestions(await selectAllCutSuggestions(selected));
                  } catch (cause) {
                    pushToast(cause instanceof Error ? cause.message : "批量勾选失败", "error");
                  }
                }}
                onClear={async () => {
                  try {
                    setCutSuggestions(await clearCutSuggestions());
                  } catch (cause) {
                    pushToast(cause instanceof Error ? cause.message : "清空失败", "error");
                  }
                }}
                onSeek={(frame) => {
                  setPlaying(false);
                  setCurrentFrame(frame);
                }}
                onAudition={(startFrame, endFrame) => {
                  const fps = Math.max(1, artifact.canvas?.fps ?? 30);
                  const preRoll = Math.max(0, startFrame - Math.round(fps * 0.45));
                  setCurrentFrame(preRoll);
                  setPlaying(true);
                  const playMs = Math.min(3200, Math.max(1200, Math.round(((endFrame - preRoll) / fps) * 1000) + 550));
                  window.setTimeout(() => setPlaying(false), playMs);
                }}
                onApply={async () => {
                  const selected = cutSuggestions.filter((s) => s.selected);
                  if (!selected.length) return;
                  try {
                    const res = await applyCutRanges({
                      baseRevision: artifact.editRevision,
                      ranges: selected.map((s) => ({ startFrame: s.startFrame, endFrame: s.endFrame })),
                      label: `智能剪气口 ${selected.length} 处`,
                    });
                    resolvedRef.current = res.artifact;
                    setResolved(res.artifact);
                    setCutSuggestions([]);
                    await loadProject(true);
                    pushToast(`已波纹切除 ${res.appliedCount} 处气口/冗余，字幕与后续轨道已自动前移对齐（Ctrl+Z 可撤销）`, "success");
                  } catch (cause) {
                    pushToast(cause instanceof Error ? cause.message : "执行粗剪失败", "error");
                  }
                }}
              />
            ) : null}

            {!showReviewPanel && !showingClipInspector && resourceTab === "camera" ? (
              <CameraContextPanel
                artifact={artifact}
                assets={project.assets}
                selectedLayer={selectedLayer}
                currentFrame={currentFrame}
                onSelectLayer={(id) => setSelectedLayerIds([id])}
                onSeekFrame={(frame) => {
                  setPlaying(false);
                  setCurrentFrame(frame);
                }}
                onCommit={commitLayer}
                onBatchCommit={async (updates) => {
                  for (const u of updates) {
                    await commitLayer(u.layerId, u.patch);
                  }
                  pushToast(`已将当前人像样式同步到全部 ${updates.length} 个人像片段`, "success");
                }}
                onSplitLayer={async (layerId, frame) => {
                  const ok = await splitLayer(layerId, frame);
                  if (ok) pushToast("已在当前播放头切开片段，现在可分别设为圆形 / 正方形 / 长方形 / 全屏", "success");
                }}
                onImportCamFiles={(files, fromZero) => void handleImportToCameraTrack(files, fromZero)}
                onPlaceAssetToCam={(asset, fromZero) => void handlePlaceAssetOnTimeline({
                  asset: {
                    id: asset.id,
                    name: asset.name,
                    kind: asset.kind === "image" ? "image" : "video",
                    durationMs: asset.durationMs,
                  },
                  target: "cam",
                  startFrame: fromZero ? 0 : currentFrameRef.current,
                  requestedFrame: fromZero ? 0 : currentFrameRef.current,
                  fullProjectDuration: fromZero,
                  initialShape: "circle",
                })}
              />
            ) : null}

            {!showReviewPanel && !showingClipInspector && resourceTab === "effects" ? (
              <EffectsLibraryPanel
                artifact={artifact}
                onAddTemplate={async (tpl) => {
                  if (tpl.tier === "pro" && !ensureDesktopProLicense(`高阶特效：${tpl.name}`)) {
                    pushToast(`「${tpl.name}」为 Pro 专业版能力，请激活 Pro 码解锁`, "info");
                    return;
                  }
                  const canvas = artifact.canvas;
                  const fps = Math.max(1, canvas?.fps ?? 30);
                  const maxFrames = Math.max(30, canvas?.durationFrames ?? 300);
                  const desiredDur = Math.round(fps * tpl.defaultDurationSec);
                  const clampedStart = Math.max(0, Math.min(maxFrames - 15, Math.round(currentFrame)));
                  const clampedDur = Math.max(15, Math.min(desiredDur, maxFrames - clampedStart));
                  if (tpl.effectType === "tilt3d") {
                    const st = useEditorStore.getState();
                    if (st.canvasBackdrop === "solid-dark") {
                      st.setCanvasBackdrop("mac-sequoia");
                    }
                    if (!st.canvasRoundedPadding) {
                      st.setCanvasRoundedPadding(true);
                    }
                  }
                  setMotionInspectorDismissed(false);
                  await handleAddLayer({
                    name: tpl.name,
                    kind: "motion-graphic",
                    componentId: tpl.componentId,
                    motionProps: { ...tpl.motionProps },
                    x: 0,
                    y: 0,
                    width: canvas?.width ?? 1920,
                    height: canvas?.height ?? 1080,
                    startFrame: clampedStart,
                    durationFrames: clampedDur,
                  });
                }}
                onLocateLayer={(fxLayer) => {
                  setPlaying(false);
                  setCurrentFrame(fxLayer.startFrame + Math.min(15, Math.floor(fxLayer.durationFrames / 2)));
                  setMotionInspectorDismissed(false);
                  handleSelectLayersFromUi([fxLayer.id], true);
                }}
              />
            ) : null}

            {!showReviewPanel && !showingClipInspector && resourceTab === "background" ? (
              <BackgroundContextPanel />
            ) : null}

            {!showReviewPanel && !showingClipInspector && resourceTab === "captions" ? (
              <CaptionsContextPanel
                artifact={artifact}
                currentFrame={currentFrame}
                activeCaptionId={activeCaptionId}
                asrBusy={asrTranscribing}
                captionAiBusy={captionAiBusy}
                asrStatus={asrStatus}
                onRefreshAsrStatus={() => void getAsrStatusApi(false).then(setAsrStatus).catch(() => undefined)}
                onImportSrt={handleImportFiles}
                onRecognizeSubtitles={() => void handleTranscribeSubtitles(denoiseTargetLayer?.id)}
                onCaptionAiEnhance={() => void handleCaptionAiEnhance()}
                onOpenAsrModels={() => {
                  pendingAsrTargetRef.current = null;
                  setPendingAsrTarget(null);
                  setAsrModalOpen(true);
                }}
                onSeekMs={(ms) => {
                  const fps = artifact.canvas?.fps ?? 30;
                  setPlaying(false);
                  setCurrentFrame(Math.max(0, Math.round((ms / 1000) * fps)));
                }}
                onEditCaption={commitCaptionText}
                onApplyPreset={async (preset) => {
                  const capLayer = visibleLayers.find((l) => l.kind === "caption");
                  if (capLayer) {
                    await commitLayer(capLayer.id, { textStyle: preset.textStyle });
                    pushToast(`已套用字幕风格：${preset.name}`, "success");
                  } else if (artifact.canvas) {
                    await handleAddLayer({
                      name: "中文字幕",
                      kind: "caption",
                      x: Math.round(artifact.canvas.width * 0.08),
                      y: Math.round(artifact.canvas.height * 0.8),
                      width: Math.round(artifact.canvas.width * 0.84),
                      height: Math.round(artifact.canvas.height * 0.14),
                      startFrame: 0,
                      durationFrames: artifact.canvas.durationFrames,
                      textStyle: preset.textStyle,
                    });
                  }
                }}
              />
            ) : null}

            {!showReviewPanel && !showingClipInspector && resourceTab === "audio" ? (
              <AudioContextPanel
                targetLayer={denoiseTargetLayer}
                isSelectedTarget={Boolean(selectedLayer && (selectedLayer.kind === "video" || selectedLayer.kind === "audio"))}
                canExtractAudio={Boolean(denoiseTargetLayer?.kind === "video")}
                onImportAudio={handleImportFiles}
                onExtractAudio={() => void handleExtractAudio(denoiseTargetLayer?.kind === "video" ? denoiseTargetLayer.id : undefined)}
                onPurify={(preset) => handlePurifyAudio(preset, denoiseTargetLayer?.id)}
              />
            ) : null}
              </>
            )}
          </aside>
        ) : null}

        {/* ── 右侧超大预览画布 + 紧贴下方的紧凑播放控制条 ── */}
        <section className="sc-stage-column">
          {visibleLayers.length ? (
            <ArtifactCanvas
              artifact={artifact}
              assets={project.assets}
              videoSrc={videoSrc}
              previewUrl=""
              selectedLayerId={selectedLayerId}
              selectedLayerIds={selectedLayerIds}
              onSelect={(id) => handleSelectLayersFromUi(id ? [id] : [], true)}
              onSelectMany={(ids) => handleSelectLayersFromUi(ids, ids.length > 0)}
              onCommit={commitLayer}
              currentFrame={currentFrame}
              playing={playing}
              previewDraft={previewDraft}
              captions={project.captions}
              onCaptionCommit={commitCaptionText}
              onTimeChange={setCurrentFrame}
              onPlayingChange={setPlaying}
              hoverPreviewFrame={hoverPreviewFrame}
              aspectRatio={aspectRatio}
              onAspectChange={(next) => void handleAspectChange(next)}
              onToggleShortcuts={() => setShowShortcuts((v) => !v)}
              codeReplayActive={codeReplayActive}
              onToggleCodeReplay={handleToggleCodeReplay}
              onOpenFullShowcase={() => {
                setCodeReplayActive(false);
                setPlaying(false);
                setHoverPreviewFrame(null);
                setShowFullShowcase(true);
              }}
              onLayerInteract={() => handoverFromReplay()}
              annotateMode={annotateMode}
              onToggleAnnotateMode={() => {
                setPlaying(false);
                setAnnotateMode((prev) => {
                  const next = !prev;
                  if (next) {
                    setEditableHintDismissed(true);
                    pushToast("已开启画面批注：在视频任意位置点击打点写意见（可连续标多处）", "info");
                  }
                  return next;
                });
              }}
              reviewThreads={reviewState.threads}
              pendingReviewCount={pendingReviewCount}
              onCreatePinReview={async (input) => {
                try {
                  const next = await createReviewThread({
                    startFrame: input.startFrame,
                    pinX: input.pinX,
                    pinY: input.pinY,
                    text: input.text,
                    revision: artifact.editRevision,
                  });
                  setReviewState(next);
                  notifyHostReviewsUpdated();
                  pushToast(`已记下第 ${next.threads.length} 条画面批注，可继续标多处或在右侧 AI 栏一键提交改片`, "success");
                } catch (cause) {
                  pushToast(cause instanceof Error ? cause.message : "保存画面批注失败", "error");
                }
              }}
              onOpenReviewList={() => {
                setReviewPanelOpen(true);
                if (!leftPanelVisible) toggleLeftPanel();
              }}
              onSelectReviewPin={(thread: ReviewThread) => {
                setPlaying(false);
                setCurrentFrame(thread.startFrame);
                setReviewPanelOpen(true);
                if (!leftPanelVisible) toggleLeftPanel();
              }}
              overlaySlot={
                !codeReplayActive && hasEditableRichLayers && !editableHintDismissed ? (
                  <div className="sc-editable-hint-bar" role="status">
                    <span>✦ 画面中所有字幕与动效均为真实可编辑图层 —— 单击选中调位置，双击直接改文字</span>
                    <button
                      type="button"
                      className="sc-hint-close"
                      aria-label="收起提示"
                      onClick={() => setEditableHintDismissed(true)}
                    >
                      <X size={12} />
                    </button>
                  </div>
                ) : null
              }
            />
          ) : (
            <div
              className={`sc-empty-canvas ${emptyDragging ? "is-dragging" : ""}`}
              onDragOver={(e) => { e.preventDefault(); setEmptyDragging(true); }}
              onDragLeave={() => setEmptyDragging(false)}
              onDrop={(e) => {
                e.preventDefault();
                setEmptyDragging(false);
                if (e.dataTransfer.files?.length) void handleImportFiles(e.dataTransfer.files);
              }}
            >
              <div className="sc-empty-card">
                <div className="sc-empty-icon"><Film size={28} /></div>
                <h2>开启你的 AI 剪辑工作台</h2>
                <p>支持 MP4 / MOV / WebM / 音频 / SRT 字幕，或直接上传爆款对标视频复刻剪辑节奏</p>
                <div className="sc-empty-actions">
                  <label className="sc-btn-primary">
                    <Upload size={14} />
                    <span>导入本地视频</span>
                    <input
                      type="file"
                      hidden
                      multiple
                      accept="video/*,audio/*,image/*,.flac,.srt"
                      onChange={(e) => {
                        if (e.target.files?.length) void handleImportFiles(e.target.files);
                        e.target.value = "";
                      }}
                    />
                  </label>
                  <button
                    type="button"
                    className="sc-btn-secondary"
                    onClick={() => window.open("kanvis://recorder")}
                  >
                    <span className="rec-red-dot">●</span>
                    <span>开始双轨录屏</span>
                  </button>
                  <button
                    type="button"
                    className="sc-btn-secondary sc-btn-ref"
                    onClick={() => window.open("kanvis://open-ref-video")}
                  >
                    <Target size={14} />
                    <span>上传对标视频让 AI 剪</span>
                  </button>
                </div>
                <button
                  type="button"
                  className="sc-empty-demo-link"
                  onClick={() => window.open("kanvis://open-demo-wechat")}
                >
                  想先看效果？一键打开官方 AI 代码剪辑成片示例 →
                </button>
              </div>
            </div>
          )}
        </section>
      </div>

      {/* ── 底部语义化五轨时间轴 ── */}
      <ArtifactTimeline
        artifact={artifact}
        selectedLayerIds={selectedLayerIds}
        currentFrame={currentFrame}
        onSelectLayers={(ids) => handleSelectLayersFromUi(ids, ids.length > 0)}
        onSelectCaption={handleSelectCaptionFromTimeline}
        onUserInteract={handoverFromReplay}
        onSeek={(frame) => {
          if (codeReplayActive) handoverFromReplay();
          setPlaying(false);
          setCurrentFrame(frame);
        }}
        onCommit={(id, patch) => { void commitLayer(id, patch); }}
        onSplit={splitLayer}
        onDelete={deleteLayer}
        onExtractAudio={(id) => void handleExtractAudio(id)}
        onPurifyAudio={(id, preset) => void handlePurifyAudio(preset, id)}
        onTranscribeSubtitles={(id) => void handleTranscribeSubtitles(id)}
        onDropAsset={(input) => void handlePlaceAssetOnTimeline(input)}
        draggingAsset={draggingAsset}
        onAssetDragEnd={() => setDraggingAsset(null)}
        playing={playing}
        onPlayingChange={setPlaying}
        onHoverPreview={(frame) => setHoverPreviewFrame(playing ? null : frame)}
        replayRevealSet={replayRevealSet}
        freshLayerId={freshLayerId}
        markers={markers}
        onToggleMarker={(frame) => void handleToggleMarker(frame)}
        onRemoveMarker={(id) => void handleRemoveMarker(id)}
        onToggleDisable={(id) => void handleToggleDisable(id)}
        onCopyAttributes={handleCopyAttributes}
        onOpenPasteAttributes={() => {
          if (copiedAttrs && selectedLayerIds.length > 0) setPasteDialogOpen(true);
        }}
        canPasteAttributes={Boolean(copiedAttrs && selectedLayerIds.length > 0)}
        cutSuggestions={cutSuggestions}
        reviewThreads={reviewState.threads}
        draftReviewRange={draftReviewRange}
        onSelectReviewThread={(thread) => {
          setPlaying(false);
          setCurrentFrame(thread.startFrame);
          setReviewPanelOpen(true);
          if (!leftPanelVisible) toggleLeftPanel();
        }}
        canUndo={canUndo}
        canRedo={canRedo}
        onUndo={() => void runHistory("undo")}
        onRedo={() => void runHistory("redo")}
      />

      {/* ── 代码流 → 底部时间轴 实体卡片拖拽 + 霓虹激光弧线建轨特效层 ── */}
      <LiveAIEditFX
        active={!isMcpSession()}
        triggerKey={liveFxTick}
        codeReplayActive={codeReplayActive}
        showBeams={replayBeamsEnabled}
      />

      {/* ── 选择性粘贴图层属性弹窗（右键菜单 / Ctrl+Shift+V） ── */}
      {pasteDialogOpen ? (
        <PasteAttrsDialog
          copied={copiedAttrs}
          targetCount={selectedLayerIds.length}
          onPaste={(groups) => void handlePasteAttributes(groups)}
          onCancel={() => setPasteDialogOpen(false)}
        />
      ) : null}

      {/* ── 全屏沉浸式 AI 代码建轨演示弹窗 ── */}
      {showFullShowcase ? (
        <AIShowcaseModal
          open={showFullShowcase}
          onClose={() => setShowFullShowcase(false)}
          artifact={artifact}
          {...(videoSrc ? { fallbackVideoSrc: videoSrc } : {})}
          onHandoverToManual={(layerId, frame) => {
            setShowFullShowcase(false);
            setCodeReplayActive(false);
            setPlaying(false);
            setCurrentFrame(frame);
            if (layerId) handleSelectLayersFromUi([layerId], true);
          }}
        />
      ) : null}

      {/* ── 本地离线字幕模型管理与首次下载引导弹窗 ── */}
      <AsrModelModal
        open={asrModalOpen}
        pendingLayerName={pendingAsrTarget?.layerName}
        downloadState={asrDownload}
        onClose={() => setAsrModalOpen(false)}
        onStatusUpdated={(next) => setAsrStatus(next)}
        onStartTranscribeNow={pendingAsrTarget ? () => {
          const target = pendingAsrTarget;
          pendingAsrTargetRef.current = null;
          setPendingAsrTarget(null);
          void runTranscribeWithReadyModel(target.layerId, target.layerName);
        } : undefined}
      />

      {/* ── 右下角离线字幕识别实时进度浮条 ── */}
      {asrTranscribing ? (
        <div className="asr-float-toast" role="status">
          <div className="asr-float-head">
            <LoaderCircle size={14} className="spin" />
            <strong>{asrTranscribeProgress?.message || "正在离线识别字幕，请稍候…"}</strong>
            <span>{asrTranscribeProgress?.progress ?? 5}%</span>
          </div>
          <div className="asr-float-bar"><i style={{ width: `${asrTranscribeProgress?.progress ?? 5}%` }} /></div>
        </div>
      ) : null}

      {/* ── 右下角离线字幕模型后台下载进度浮条（不打断剪辑） ── */}
      {asrDownload && (asrDownload.status === "downloading" || asrDownload.status === "extracting") && !asrModalOpen ? (
        <div className="asr-float-toast" role="status">
          <div className="asr-float-head">
            <LoaderCircle size={14} className="spin" />
            <strong>{asrDownload.stage || "后台下载离线字幕模型…"}</strong>
            <span>{asrDownload.progress}%</span>
          </div>
          <div className="asr-float-bar"><i style={{ width: `${asrDownload.progress}%` }} /></div>
          <div className="asr-float-actions">
            <button type="button" onClick={() => setAsrModalOpen(true)}>查看详情</button>
            <button type="button" onClick={() => void cancelAsrDownloadApi()}>取消</button>
          </div>
        </div>
      ) : null}

      {/* ── 快捷键帮助弹窗 ── */}
      {showShortcuts ? (
        <div className="sc-modal-backdrop" onClick={() => setShowShortcuts(false)}>
          <div className="sc-shortcut-modal" onClick={(e) => e.stopPropagation()}>
            <div className="sc-modal-header">
              <strong>键盘快捷键</strong>
              <button type="button" onClick={() => setShowShortcuts(false)}><X size={15} /></button>
            </div>
            <div className="sc-shortcut-grid">
              {SHORTCUT_HELP_GROUPS.map((group) => (
                <div key={group.title} className="sc-shortcut-group">
                  <h4>{group.title}</h4>
                  {group.items.map((item) => (
                    <div key={item.action} className="sc-shortcut-row">
                      <span>{item.label}</span>
                      <kbd>{SHORTCUT_LABELS[item.action] ?? item.action}</kbd>
                    </div>
                  ))}
                </div>
              ))}
            </div>
          </div>
        </div>
      ) : null}

      <OperationToast />
    </div>
  );
}

// ── 1. 剪映级视觉素材库上下文面板（真实缩略图网格 + 已入轨/未入轨徽章 + 分类筛选） ──
function formatAssetDuration(durationMs?: number): string {
  if (!durationMs || durationMs <= 0) return "";
  const totalSec = Math.round(durationMs / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

function VideoAssetThumb({ assetId, name, fileUrl }: { assetId: string; name: string; fileUrl: string }) {
  const [hovering, setHovering] = useState(false);
  const [thumbFailed, setThumbFailed] = useState(false);
  const thumbUrl = `/api/assets/thumb?id=${encodeURIComponent(assetId)}`;
  return (
    <div
      style={{ position: "relative", width: "100%", height: "100%" }}
      onMouseEnter={() => setHovering(true)}
      onMouseLeave={() => setHovering(false)}
    >
      {!thumbFailed ? (
        <img
          src={thumbUrl}
          alt={name}
          loading="lazy"
          draggable={false}
          onError={() => setThumbFailed(true)}
          style={{ width: "100%", height: "100%", objectFit: "cover", display: "block" }}
        />
      ) : (
        <div className="sc-media-audio-cover">
          <Video size={20} />
          <span>视频素材</span>
        </div>
      )}
      {hovering ? (
        <video
          src={fileUrl}
          autoPlay
          loop
          muted
          playsInline
          preload="metadata"
          draggable={false}
          style={{ position: "absolute", inset: 0, width: "100%", height: "100%", objectFit: "cover", display: "block" }}
        />
      ) : null}
    </div>
  );
}

function MediaContextPanel({
  artifact,
  onImportFiles,
  onPlaceAsset,
  onHintDrag,
  onLocateLayer,
  onAssetDragStart,
  onAssetDragEnd,
  onArtifactUpdated,
  onToast,
}: {
  artifact: VisualArtifact;
  onImportFiles: (files: FileList | File[]) => Promise<void>;
  onPlaceAsset: (asset: ReturnType<typeof useEditorStore.getState>["project"]["assets"][number], target: "main" | "overlay" | "audio") => void;
  onHintDrag: (assetName: string) => void;
  onLocateLayer: (layer: EditableLayer) => void;
  onAssetDragStart: (asset: DraggedMediaAsset) => void;
  onAssetDragEnd: () => void;
  onArtifactUpdated?: (next: ResolvedArtifactClient) => void;
  onToast?: (text: string, tone?: "info" | "success" | "error") => void;
}) {
  const assets = useEditorStore((state) => state.project.assets);
  const [dragging, setDragging] = useState(false);
  const [kindFilter, setKindFilter] = useState<"all" | "video" | "image" | "audio">("all");
  const [remotionOpen, setRemotionOpen] = useState(false);
  const [remotionDir, setRemotionDir] = useState("");
  const [remotionBusy, setRemotionBusy] = useState(false);
  const [remotionInspection, setRemotionInspection] = useState<RemotionInspectionClient | null>(null);
  const [remotionCompId, setRemotionCompId] = useState("");
  const [remotionTransparent, setRemotionTransparent] = useState(true);
  const [remotionError, setRemotionError] = useState("");

  const usageByAssetId = useMemo(() => {
    const map = new Map<string, EditableLayer[]>();
    for (const layer of artifact.editableLayers) {
      if (layer.deleted || !layer.assetId) continue;
      const list = map.get(layer.assetId) ?? [];
      list.push(layer);
      map.set(layer.assetId, list);
    }
    return map;
  }, [artifact.editableLayers]);

  const counts = useMemo(() => ({
    all: assets.length,
    video: assets.filter((a) => a.kind === "video").length,
    image: assets.filter((a) => a.kind === "image").length,
    audio: assets.filter((a) => a.kind === "audio").length,
  }), [assets]);

  const filteredAssets = useMemo(
    () => (kindFilter === "all" ? assets : assets.filter((a) => a.kind === kindFilter)),
    [assets, kindFilter],
  );

  const inTrackCount = useMemo(
    () => assets.filter((a) => (usageByAssetId.get(a.id)?.length ?? 0) > 0).length,
    [assets, usageByAssetId],
  );

  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setDragging(false);
    if (e.dataTransfer.files?.length) void onImportFiles(e.dataTransfer.files);
  };

  return (
    <div className="sc-panel-body">
      <div className="sc-panel-head">
        <h3>素材库</h3>
        <span className="sc-head-stat">已入轨 {inTrackCount}/{assets.length}</span>
      </div>
      <label
        className={`sc-dropzone sc-dropzone-compact ${dragging ? "is-dragging" : ""}`}
        onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
        onDragLeave={() => setDragging(false)}
        onDrop={onDrop}
      >
        <Upload size={16} />
        <div>
          <strong>导入或拖入本地素材</strong>
          <span>先入素材库，再拖到主画面 / 画中画轨</span>
        </div>
        <input
          type="file"
          hidden
          multiple
          accept="video/*,audio/*,image/*,.flac,.srt"
          onChange={(e) => {
            if (e.target.files?.length) void onImportFiles(e.target.files);
            e.target.value = "";
          }}
        />
      </label>

      {!isMcpSession() ? (
        <div className="sc-remotion-import-wrap">
          <button
            type="button"
            className={`sc-remotion-import-toggle ${remotionOpen ? "active" : ""}`}
            onClick={() => setRemotionOpen((v) => !v)}
          >
            <Code2 size={13} />
            <span>{remotionOpen ? "收起 Remotion 工程导入" : "导入本机 Remotion 工程 (BYO)"}</span>
          </button>
          {remotionOpen ? (
            <div className="sc-remotion-import-box">
              <small className="sc-remotion-hint">仅扫描与托管工程副本，不捆绑 Remotion 运行时；渲染由你本机 CLI 执行。</small>
              <div className="sc-remotion-row">
                <input
                  type="text"
                  className="sc-motion-input"
                  value={remotionDir}
                  placeholder="粘贴本机 Remotion 目录路径…"
                  onChange={(e) => setRemotionDir(e.target.value)}
                />
                <button
                  type="button"
                  className="sc-remotion-btn"
                  disabled={remotionBusy || !remotionDir.trim()}
                  onClick={async () => {
                    setRemotionBusy(true);
                    setRemotionError("");
                    try {
                      const info = await inspectRemotionProject(remotionDir.trim());
                      setRemotionInspection(info);
                      const firstId = info.protocolComponents[0]?.id ?? info.components[0]?.id ?? "";
                      setRemotionCompId(firstId);
                    } catch (err) {
                      setRemotionInspection(null);
                      setRemotionError(err instanceof Error ? err.message : "扫描 Remotion 工程失败");
                    } finally {
                      setRemotionBusy(false);
                    }
                  }}
                >
                  {remotionBusy ? "扫描中" : "扫描"}
                </button>
              </div>
              {remotionError ? <div className="sc-remotion-err">{remotionError}</div> : null}
              {remotionInspection ? (
                <div className="sc-remotion-result">
                  <div className="sc-remotion-meta">
                    <strong>{remotionInspection.sourceName}</strong>
                    <span>{remotionInspection.level === "hosted" ? "宿主模式" : remotionInspection.level === "native" ? "纯帧原生" : "媒体级"}</span>
                  </div>
                  <small className={remotionInspection.localRemotionBin ? "ok" : "warn"}>
                    {remotionInspection.localRemotionBin ? `已探测 CLI：${remotionInspection.localRemotionBin}` : "未检测到本机 CLI（请先在工程目录 npm install）"}
                  </small>
                  {remotionInspection.components.length > 0 || remotionInspection.protocolComponents.length > 0 ? (
                    <>
                      <select
                        className="sc-motion-select"
                        value={remotionCompId}
                        onChange={(e) => setRemotionCompId(e.target.value)}
                      >
                        {remotionInspection.protocolComponents.map((pc) => (
                          <option key={`p-${pc.id}`} value={pc.id}>[协议] {pc.name} ({pc.id})</option>
                        ))}
                        {remotionInspection.components.map((c) => (
                          <option key={`c-${c.id}`} value={c.id}>[Composition] {c.id}</option>
                        ))}
                      </select>
                      <label className="sc-motion-check">
                        <input
                          type="checkbox"
                          checked={remotionTransparent}
                          onChange={(e) => setRemotionTransparent(e.target.checked)}
                        />
                        <span>透明通道输出 (VP9 Alpha WebM)</span>
                      </label>
                      <button
                        type="button"
                        className="sc-remotion-btn primary full"
                        disabled={remotionBusy}
                        onClick={async () => {
                          setRemotionBusy(true);
                          setRemotionError("");
                          try {
                            const hasProto = remotionInspection.protocolComponents.some((p) => p.id === remotionCompId);
                            const entryPoint = remotionInspection.entryPoints[0];
                            const res = hasProto
                              ? await importRemotionNative(remotionDir.trim(), { compositionId: remotionCompId, transparent: remotionTransparent })
                              : await importRemotionComposition({
                                sourceDir: remotionDir.trim(),
                                ...(remotionCompId ? { compositionId: remotionCompId } : {}),
                                ...(entryPoint ? { entryPoint } : {}),
                                transparent: remotionTransparent,
                              });
                            onArtifactUpdated?.(res.artifact);
                            onToast?.(`已导入 Remotion 动效「${remotionCompId || remotionInspection.sourceName}」`, "success");
                            setRemotionOpen(false);
                          } catch (err) {
                            setRemotionError(err instanceof Error ? err.message : "导入失败");
                          } finally {
                            setRemotionBusy(false);
                          }
                        }}
                      >
                        {remotionBusy ? "导入中…" : "导入到时间轴"}
                      </button>
                    </>
                  ) : (
                    <small className="warn">未发现可导入的 Composition 或 MOTION_COMPONENTS。</small>
                  )}
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      <div className="sc-media-filters" role="tablist" aria-label="素材类型筛选">
        {([
          { id: "all", label: `全部 ${counts.all}` },
          { id: "video", label: `视频 ${counts.video}` },
          { id: "image", label: `图片 ${counts.image}` },
          { id: "audio", label: `音频 ${counts.audio}` },
        ] as const).map((tab) => (
          <button
            key={tab.id}
            type="button"
            className={kindFilter === tab.id ? "active" : ""}
            onClick={() => setKindFilter(tab.id)}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {filteredAssets.length === 0 ? (
        <div className="sc-empty-hint">
          {assets.length === 0
            ? "暂无素材，拖入视频或点击顶部「● 录屏」自动生成"
            : "当前分类下暂无素材"}
        </div>
      ) : (
        <div className="sc-media-grid">
          {filteredAssets.map((asset) => {
            const usedLayers = usageByAssetId.get(asset.id) ?? [];
            const isUsed = usedLayers.length > 0;
            const fileUrl = asset.kind === "video" || asset.kind === "audio"
              ? resolveMediaAssetUrl(asset.id)
              : `/api/assets/file?id=${encodeURIComponent(asset.id)}`;
            const durText = formatAssetDuration(asset.durationMs);
            const dragPayload: DraggedMediaAsset = {
              id: asset.id,
              name: asset.name,
              kind: asset.kind === "audio" ? "audio" : asset.kind === "image" ? "image" : "video",
              durationMs: asset.durationMs,
            };
            return (
              <div
                key={asset.id}
                className={`sc-media-card ${isUsed ? "is-used" : ""}`}
                draggable
                onDragStart={(e) => {
                  try {
                    e.dataTransfer.setData("application/x-kanvis-asset", JSON.stringify(dragPayload));
                    e.dataTransfer.setData("text/plain", asset.name);
                  } catch { /* ignore */ }
                  e.dataTransfer.effectAllowed = "copy";
                  onAssetDragStart(dragPayload);
                }}
                onDragEnd={() => onAssetDragEnd()}
              >
                <div
                  className="sc-media-thumb"
                  role="button"
                  tabIndex={0}
                  title={isUsed
                    ? `${asset.name}（已在时间轴中使用 ${usedLayers.length} 次 · 点击定位，拖拽可叠加到画中画 1/2/3）`
                    : `${asset.name}（拖入主画面顺延接末尾，拖入上方自动进画中画 1/2/3）`}
                  onClick={() => {
                    if (isUsed && usedLayers[0]) onLocateLayer(usedLayers[0]);
                    else onHintDrag(asset.name);
                  }}
                >
                  {asset.kind === "image" ? (
                    <img src={fileUrl} alt={asset.name} loading="lazy" draggable={false} />
                  ) : asset.kind === "video" ? (
                    <VideoAssetThumb assetId={asset.id} name={asset.name} fileUrl={fileUrl} />
                  ) : (
                    <div className="sc-media-audio-cover">
                      <Music size={20} />
                      <span>音频素材</span>
                    </div>
                  )}

                  <span className={`sc-media-status ${isUsed ? "is-in-track" : "is-unused"}`}>
                    {isUsed ? (usedLayers.length > 1 ? `已入轨 ×${usedLayers.length}` : "✓ 已入轨") : "未入轨"}
                  </span>

                  {durText ? <span className="sc-media-dur">{durText}</span> : (
                    <span className="sc-media-dur"><ImageIcon size={10} /></span>
                  )}

                  <button
                    type="button"
                    className="sc-media-add-fab"
                    title={asset.kind === "audio" ? "添加到当前播放头的音频轨" : "一键接到主画面末尾（拖入时间轴上方可进画中画）"}
                    onClick={(e) => {
                      e.stopPropagation();
                      onPlaceAsset(asset, asset.kind === "audio" ? "audio" : "main");
                    }}
                  >
                    <Plus size={13} />
                  </button>
                </div>
                <div className="sc-media-caption" title={asset.name}>
                  {asset.name}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

// ── 2. 剪映级「智能剪气口」上下文面板（文本上下文划红 + 分类筛选 + 试听 + 字幕联动波纹切除） ──
const CUT_KIND_META: Record<CutSuggestion["kind"], { label: string; cls: string }> = {
  silence: { label: "气口停顿", cls: "kind-silence" },
  filler: { label: "语气水词", cls: "kind-filler" },
  repeat: { label: "重说/NG", cls: "kind-repeat" },
  manual: { label: "手动标删", cls: "kind-manual" },
};

function resolveCutContextText(cut: CutSuggestion, fps: number, captions: Caption[]): { before: string; target: string; after: string } | null {
  if (!captions.length) return null;
  const startMs = (cut.startFrame / Math.max(1, fps)) * 1000;
  const endMs = (cut.endFrame / Math.max(1, fps)) * 1000;
  const overlapping = captions.find((c) => c.endMs > startMs && c.startMs < endMs);
  if (overlapping && cut.kind !== "silence") {
    const idx = captions.indexOf(overlapping);
    const prev = idx > 0 ? captions[idx - 1]!.text.slice(-6) : "";
    const next = idx < captions.length - 1 ? captions[idx + 1]!.text.slice(0, 6) : "";
    return { before: prev ? `…${prev}` : "", target: overlapping.text, after: next ? `${next}…` : "" };
  }
  const prevCap = [...captions].reverse().find((c) => c.endMs <= startMs + 250);
  const nextCap = captions.find((c) => c.startMs >= endMs - 250);
  if (!prevCap && !nextCap) return null;
  return {
    before: prevCap ? `…${prevCap.text.slice(-8)}` : "",
    target: `停顿 ${((cut.endFrame - cut.startFrame) / Math.max(1, fps)).toFixed(1)}s`,
    after: nextCap ? `${nextCap.text.slice(0, 8)}…` : "",
  };
}

function RoughCutContextPanel({
  fps,
  captions,
  suggestions,
  onScan,
  onToggle,
  onSelectAll,
  onClear,
  onSeek,
  onAudition,
  onApply,
}: {
  fps: number;
  captions: Caption[];
  suggestions: CutSuggestion[];
  onScan: (tightness: "tight" | "natural" | "relaxed", includeFillers: boolean) => Promise<void>;
  onToggle: (id: string, selected: boolean) => Promise<void>;
  onSelectAll: (selected: boolean) => Promise<void>;
  onClear: () => Promise<void>;
  onSeek: (frame: number) => void;
  onAudition: (startFrame: number, endFrame: number) => void;
  onApply: () => Promise<void>;
}) {
  const [tightness, setTightness] = useState<"tight" | "natural" | "relaxed">("natural");
  const [includeFillers, setIncludeFillers] = useState(true);
  const [kindFilter, setKindFilter] = useState<"all" | "silence" | "filler" | "repeat">("all");
  const [busy, setBusy] = useState(false);

  const selectedItems = useMemo(() => suggestions.filter((s) => s.selected), [suggestions]);
  const selectedCount = selectedItems.length;
  const savedSec = useMemo(
    () => selectedItems.reduce((sum, s) => sum + Math.max(0, s.endFrame - s.startFrame) / Math.max(1, fps), 0),
    [selectedItems, fps],
  );
  const kindCounts = useMemo(() => ({
    all: suggestions.length,
    silence: suggestions.filter((s) => s.kind === "silence").length,
    filler: suggestions.filter((s) => s.kind === "filler").length,
    repeat: suggestions.filter((s) => s.kind === "repeat").length,
  }), [suggestions]);

  const filtered = useMemo(
    () => (kindFilter === "all" ? suggestions : suggestions.filter((s) => s.kind === kindFilter)),
    [suggestions, kindFilter],
  );

  return (
    <div className="sc-panel-body">
      <div className="sc-panel-head">
        <h3>智能剪气口</h3>
        <span className="sc-head-stat">智能波纹粗剪</span>
      </div>

      <div className="sc-subhead">气口留白紧密度</div>
      <div className="sc-seg-3">
        {([
          { id: "tight", label: "紧凑" },
          { id: "natural", label: "自然(推荐)" },
          { id: "relaxed", label: "舒缓" },
        ] as const).map((item) => (
          <button
            key={item.id}
            type="button"
            className={tightness === item.id ? "active" : ""}
            onClick={() => setTightness(item.id)}
          >
            {item.label}
          </button>
        ))}
      </div>

      <label className="sc-check-row">
        <input type="checkbox" checked={includeFillers} onChange={(e) => setIncludeFillers(e.target.checked)} />
        <span>同时识别语气词、重说卡壳与拍手 NG</span>
      </label>

      <button
        type="button"
        className="sc-btn-primary full"
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          try { await onScan(tightness, includeFillers); } finally { setBusy(false); }
        }}
      >
        {busy ? <LoaderCircle size={14} className="spin" /> : <Scissors size={14} />}
        <span>{busy ? "正在识别气口与口误…" : "一键识别气口与废话"}</span>
      </button>

      {suggestions.length > 0 ? (
        <>
          <div className="sc-rough-kpi">
            <div className="sc-rough-kpi-nums">
              <div>
                <small>待切除片段</small>
                <strong>{selectedCount} / {suggestions.length} 处</strong>
              </div>
              <div>
                <small>预计缩短时长</small>
                <strong className="is-accent">-{savedSec.toFixed(1)}s</strong>
              </div>
            </div>
            <div className="sc-rough-kpi-ops">
              <button
                type="button"
                className="sc-link-btn"
                onClick={() => void onSelectAll(selectedCount < suggestions.length)}
              >
                <CheckSquare size={11} /> {selectedCount < suggestions.length ? "全选" : "全不选"}
              </button>
              <button type="button" className="sc-link-btn" onClick={() => void onClear()}>清空</button>
            </div>
          </div>

          <div className="sc-media-filters">
            {([
              { id: "all", label: `全部 ${kindCounts.all}` },
              { id: "silence", label: `气口 ${kindCounts.silence}` },
              { id: "filler", label: `语气词 ${kindCounts.filler}` },
              { id: "repeat", label: `重说 ${kindCounts.repeat}` },
            ] as const).map((f) => (
              <button
                key={f.id}
                type="button"
                className={kindFilter === f.id ? "active" : ""}
                onClick={() => setKindFilter(f.id)}
              >
                {f.label}
              </button>
            ))}
          </div>

          <div className="sc-list sc-rough-list">
            {filtered.map((cut) => {
              const dur = Math.max(0.05, (cut.endFrame - cut.startFrame) / Math.max(1, fps));
              const meta = CUT_KIND_META[cut.kind] ?? CUT_KIND_META.silence;
              const ctx = resolveCutContextText(cut, fps, captions);
              return (
                <div key={cut.id} className={`sc-rough-item ${cut.selected ? "is-selected" : "is-skipped"}`}>
                  <input
                    type="checkbox"
                    checked={cut.selected}
                    onChange={(e) => void onToggle(cut.id, e.target.checked)}
                    aria-label="勾选是否切除该段"
                  />
                  <div className="sc-rough-main" onClick={() => onSeek(Math.max(0, cut.startFrame - Math.round(fps * 0.3)))}>
                    <div className="sc-rough-top">
                      <span className={`sc-rough-tag ${meta.cls}`}>{meta.label}</span>
                      <span className="sc-rough-tc">{formatSec(cut.startFrame / fps)}</span>
                      <b className="sc-rough-delta">-{dur.toFixed(2)}s</b>
                    </div>
                    {ctx ? (
                      <div className="sc-rough-context">
                        {ctx.before ? <span>{ctx.before}</span> : null}
                        <del className="sc-rough-strike">{ctx.target}</del>
                        {ctx.after ? <span>{ctx.after}</span> : null}
                      </div>
                    ) : (
                      <div className="sc-rough-reason">{cut.reason}</div>
                    )}
                  </div>
                  <button
                    type="button"
                    className="sc-rough-play-btn"
                    title="跳到前 0.45 秒试听这一段"
                    onClick={() => onAudition(cut.startFrame, cut.endFrame)}
                  >
                    <Play size={11} />
                  </button>
                </div>
              );
            })}
          </div>

          <button
            type="button"
            className="sc-btn-primary full"
            disabled={selectedCount === 0 || busy}
            onClick={async () => {
              setBusy(true);
              try { await onApply(); } finally { setBusy(false); }
            }}
          >
            <Check size={14} />
            <span>一键剪掉已选 {selectedCount} 处（省 {savedSec.toFixed(1)}s）</span>
          </button>
        </>
      ) : (
        <div className="sc-empty-hint">
          点击「一键识别气口与废话」后，会在下方时间轴标红停顿与口误，并用删除线展示前后口播文字；确认切除后视频、动效与字幕会同步无缝前移，不留黑屏。
        </div>
      )}
    </div>
  );
}

// ── 3. 人像 / 画中画上下文面板（完整适配：圆形/正方形/长方形/全屏 + 圆角滑块 + 大小 + 四角停靠 + 三种拍法） ──────
type CameraShapeMode = "circle" | "square" | "rect" | "full";
type CameraCornerMode = "tl" | "tr" | "bl" | "br";

function CameraContextPanel({
  artifact,
  assets,
  selectedLayer,
  currentFrame,
  onSelectLayer,
  onSeekFrame,
  onCommit,
  onBatchCommit,
  onSplitLayer,
  onImportCamFiles,
  onPlaceAssetToCam,
}: {
  artifact: VisualArtifact;
  assets: Array<{ id: string; name: string; kind: string; durationMs?: number | undefined }>;
  selectedLayer: EditableLayer | undefined;
  currentFrame: number;
  onSelectLayer: (id: string) => void;
  onSeekFrame: (frame: number) => void;
  onCommit: (layerId: string, patch: EditableLayerPatch) => Promise<boolean>;
  onBatchCommit: (updates: Array<{ layerId: string; patch: EditableLayerPatch }>) => Promise<void>;
  onSplitLayer: (layerId: string, splitFrame: number) => Promise<void>;
  onImportCamFiles: (files: FileList | File[], fromZero: boolean) => void;
  onPlaceAssetToCam: (asset: { id: string; name: string; kind: string; durationMs?: number | undefined }, fromZero: boolean) => void;
}) {
  const [pickAssetId, setPickAssetId] = useState("");
  const [placeFromZero, setPlaceFromZero] = useState(true);
  const [rememberedRadius, setRememberedRadius] = useState(24);
  const canvasW = artifact.canvas?.width ?? 1920;
  const canvasH = artifact.canvas?.height ?? 1080;
  const visibleLayers = artifact.editableLayers.filter((l) => !l.deleted);
  const { main: mainVisuals, overlay: overlayVisuals, cam: camOnly } = partitionVisualTrackLayers(visibleLayers, { width: canvasW, height: canvasH });
  const allTargets = [...camOnly, ...overlayVisuals, ...mainVisuals];
  // 优先定位当前播放头处的人像片段，其次是选中的片段，再其次是首个人像片段
  const activePlayheadCam = camOnly.find((l) => currentFrame >= l.startFrame && currentFrame < l.startFrame + l.durationFrames);
  const camLayer = (selectedLayer && allTargets.some((l) => l.id === selectedLayer.id))
    ? selectedLayer
    : (activePlayheadCam ?? camOnly[0] ?? overlayVisuals[0] ?? mainVisuals[0]);

  const targetBucket: "cam" | "overlay" | "main" = !camLayer
    ? "cam"
    : camOnly.some((l) => l.id === camLayer.id)
      ? "cam"
      : overlayVisuals.some((l) => l.id === camLayer.id)
        ? "overlay"
        : "main";
  const isRealCam = targetBucket === "cam";

  const visualAssets = assets.filter((a) => a.kind === "video" || a.kind === "image");
  const effectivePickId = pickAssetId && visualAssets.some((a) => a.id === pickAssetId)
    ? pickAssetId
    : (visualAssets[0]?.id ?? "");

  const radiusRaw = camLayer ? parseFloat(String(camLayer.borderRadius ?? "0")) : 0;
  const radiusNum = Number.isFinite(radiusRaw) ? Math.max(0, Math.round(radiusRaw)) : 0;
  const activeShape: CameraShapeMode = !camLayer
    ? "circle"
    : camLayer.width >= canvasW * 0.92 && camLayer.height >= canvasH * 0.92 && radiusNum <= 0
      ? "full"
      : radiusNum >= 200
        ? "circle"
        : Math.abs(camLayer.width - camLayer.height) <= Math.max(24, camLayer.width * 0.14)
          ? "square"
          : "rect";

  const currentWidthPct = camLayer && activeShape !== "full"
    ? Math.max(12, Math.min(55, Math.round((camLayer.width / canvasW) * 100)))
    : 20;
  const activeSize: "sm" | "md" | "lg" = currentWidthPct <= 17 ? "sm" : currentWidthPct >= 26 ? "lg" : "md";

  const activeCorner: CameraCornerMode = !camLayer
    ? "br"
    : `${camLayer.y + camLayer.height / 2 < canvasH / 2 ? "t" : "b"}${camLayer.x + camLayer.width / 2 < canvasW / 2 ? "l" : "r"}` as CameraCornerMode;

  const sliderRadius = activeShape === "circle"
    ? 80
    : activeShape === "full"
      ? 0
      : Math.min(80, Math.max(0, radiusNum));

  const canSplitAtPlayhead = Boolean(
    camLayer
    && !camLayer.locked
    && currentFrame > camLayer.startFrame + 2
    && currentFrame < camLayer.startFrame + camLayer.durationFrames - 2,
  );

  const ensureLayerVisibleAtPlayhead = (layer: EditableLayer) => {
    if (currentFrame < layer.startFrame || currentFrame >= layer.startFrame + layer.durationFrames) {
      const targetFrame = layer.startFrame + Math.min(15, Math.max(0, Math.floor(layer.durationFrames / 3)));
      onSeekFrame(targetFrame);
    }
  };

  const computeLayoutPatch = (
    layer: EditableLayer,
    opts: {
      shape?: CameraShapeMode;
      widthPct?: number;
      corner?: CameraCornerMode;
      radiusPx?: number;
      promoteToCam?: boolean;
    },
  ): EditableLayerPatch => {
    const shape = opts.shape ?? activeShape;
    const corner = opts.corner ?? activeCorner;
    const keepCamRole = isRealCam || Boolean(opts.promoteToCam);
    const nextMotionProps = keepCamRole
      ? { ...(layer.motionProps ?? {}), _trackRole: "cam" }
      : targetBucket === "main"
        ? { ...(layer.motionProps ?? {}), _trackRole: "main" }
        : undefined;

    if (shape === "full") {
      return {
        x: 0,
        y: 0,
        width: canvasW,
        height: canvasH,
        borderRadius: "0px",
        ...(nextMotionProps ? { motionProps: nextMotionProps } : {}),
      };
    }

    const basePct = opts.widthPct ?? (activeShape === "full" ? (keepCamRole ? 20 : 34) : currentWidthPct);
    const safePct = Math.max(12, Math.min(55, basePct));
    let w = Math.round((canvasW * safePct) / 100);
    let h = shape === "rect" ? Math.round(w * (9 / 16)) : w;
    // 正方形/圆形限制最大高度不超过画布 72%，避免竖屏或超大档位溢出
    const maxH = Math.round(canvasH * 0.72);
    if (h > maxH) {
      h = maxH;
      if (shape === "circle" || shape === "square") w = h;
    }
    const pad = Math.round(Math.min(canvasW, canvasH) * 0.045);
    const x = corner.endsWith("l") ? pad : Math.max(pad, canvasW - w - pad);
    const y = corner.startsWith("t") ? pad : Math.max(pad, canvasH - h - pad);
    const nextRadiusPx = opts.radiusPx !== undefined
      ? Math.max(0, Math.min(80, Math.round(opts.radiusPx)))
      : (radiusNum > 0 && radiusNum < 200 ? radiusNum : rememberedRadius);
    const borderRadius = shape === "circle" ? "999px" : `${nextRadiusPx}px`;

    return {
      x,
      y,
      width: w,
      height: h,
      borderRadius,
      objectFit: "cover",
      ...(nextMotionProps ? { motionProps: nextMotionProps } : {}),
    };
  };

  const applyCameraLayout = (opts: {
    shape?: CameraShapeMode;
    size?: "sm" | "md" | "lg";
    widthPct?: number;
    corner?: CameraCornerMode;
    radiusPx?: number;
    promoteToCam?: boolean;
  }) => {
    if (!camLayer) return;
    onSelectLayer(camLayer.id);
    ensureLayerVisibleAtPlayhead(camLayer);
    if (opts.radiusPx !== undefined && opts.radiusPx < 200) {
      setRememberedRadius(Math.max(0, Math.min(80, Math.round(opts.radiusPx))));
    }
    const keepCamRole = isRealCam || Boolean(opts.promoteToCam);
    const sizeToPct = (sz: "sm" | "md" | "lg") => (
      keepCamRole || targetBucket === "main"
        ? (sz === "sm" ? 15 : sz === "lg" ? 30 : 20)
        : (sz === "sm" ? 30 : sz === "lg" ? 52 : 42)
    );
    const widthPct = opts.widthPct ?? (opts.size ? sizeToPct(opts.size) : undefined);
    const patch = computeLayoutPatch(camLayer, {
      ...(opts.shape !== undefined ? { shape: opts.shape } : {}),
      ...(widthPct !== undefined ? { widthPct } : {}),
      ...(opts.corner !== undefined ? { corner: opts.corner } : {}),
      ...(opts.radiusPx !== undefined ? { radiusPx: opts.radiusPx } : {}),
      ...(opts.promoteToCam !== undefined ? { promoteToCam: opts.promoteToCam } : {}),
    });
    void onCommit(camLayer.id, patch);
  };

  const applyCurrentStyleToAllCam = () => {
    if (!camLayer || camOnly.length <= 1) return;
    const basePatch: EditableLayerPatch = {
      x: camLayer.x,
      y: camLayer.y,
      width: camLayer.width,
      height: camLayer.height,
      borderRadius: camLayer.borderRadius ?? "0px",
      objectFit: camLayer.objectFit ?? "cover",
    };
    const updates = camOnly.map((layer) => ({
      layerId: layer.id,
      patch: {
        ...basePatch,
        motionProps: { ...(layer.motionProps ?? {}), _trackRole: "cam" },
      },
    }));
    void onBatchCommit(updates);
  };

  return (
    <div className="sc-panel-body">
      <div className="sc-panel-head">
        <h3>人像与画面形态</h3>
        <span className="sc-head-stat">
          {camOnly.length > 0 ? `人像轨 ${camOnly.length} 段` : allTargets.length > 0 ? `${allTargets.length} 段画面` : "人像轨空闲"}
        </span>
      </div>

      {/* 添加人像 / 数字人到专属「人像」轨（支持先录屏后加数字人） */}
      <div className="sc-cam-add-box">
        <div className="sc-cam-add-head">
          <span>添加到专属人像轨</span>
          <label className="sc-cam-zero-toggle" title="勾选后从 00:00 铺轨（适合录屏后加整条数字人）；取消则从当前播放头位置放入">
            <input type="checkbox" checked={placeFromZero} onChange={(e) => setPlaceFromZero(e.target.checked)} />
            <span>从 00:00 铺轨</span>
          </label>
        </div>
        <label className="sc-btn-secondary full sc-cam-upload-btn">
          <Upload size={13} />
          <span>导入人像 / 数字人到人像轨</span>
          <input
            type="file"
            hidden
            accept="video/*,image/*,.mp4,.mov,.webm,.png,.jpg,.jpeg"
            onChange={(e) => {
              if (e.target.files?.length) onImportCamFiles(e.target.files, placeFromZero);
              e.target.value = "";
            }}
          />
        </label>
        {visualAssets.length > 0 ? (
          <div className="sc-cam-pick-row">
            <select
              className="sc-motion-input"
              aria-label="从素材库选择人像"
              value={effectivePickId}
              onChange={(e) => setPickAssetId(e.target.value)}
            >
              {visualAssets.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.kind === "image" ? "🖼️ " : "🎬 "}{a.name}
                </option>
              ))}
            </select>
            <button
              type="button"
              className="sc-mini-upload"
              onClick={() => {
                const targetAsset = visualAssets.find((a) => a.id === effectivePickId);
                if (targetAsset) onPlaceAssetToCam(targetAsset, placeFromZero);
              }}
              title="将所选素材直接放入独立人像轨"
            >
              <Plus size={12} /> 入人像轨
            </button>
          </div>
        ) : null}
      </div>

      {camLayer ? (
        <>
          <div className="sc-divider" />

          {allTargets.length > 1 ? (
            <label className="sc-motion-field">
              <span className="sc-motion-label">当前调节片段</span>
              <select
                className="sc-motion-input"
                value={camLayer.id}
                onChange={(e) => {
                  const picked = allTargets.find((x) => x.id === e.target.value);
                  onSelectLayer(e.target.value);
                  if (picked) ensureLayerVisibleAtPlayhead(picked);
                }}
              >
                {allTargets.map((item) => {
                  const tag = camOnly.some((c) => c.id === item.id)
                    ? "🧑 [人像轨] "
                    : overlayVisuals.some((o) => o.id === item.id)
                      ? "🎬 [画中画] "
                      : "🎞️ [主画面] ";
                  return (
                    <option key={item.id} value={item.id}>
                      {tag}{item.name ?? item.id}
                    </option>
                  );
                })}
              </select>
            </label>
          ) : null}

          <div className="sc-cam-target-meta">
            <span className={`sc-cam-track-badge is-${targetBucket}`}>
              {targetBucket === "cam" ? "独立人像轨" : targetBucket === "overlay" ? "画中画轨" : "主画面轨"}
            </span>
            {targetBucket === "main" ? (
              <button
                type="button"
                className="sc-link-btn"
                onClick={() => applyCameraLayout({ shape: activeShape === "full" ? "circle" : activeShape, promoteToCam: true })}
                title="把当前主画面片段移到上层专属人像轨，随时叠在其他画面上切换圆角/全屏"
              >
                移至独立人像轨 →
              </button>
            ) : targetBucket === "cam" && camOnly.length > 1 ? (
              <button
                type="button"
                className="sc-link-btn"
                onClick={applyCurrentStyleToAllCam}
                title="把当前这个小窗的形状、圆角、大小和方位一键同步到人像轨全部片段"
              >
                同步到全部 {camOnly.length} 段 →
              </button>
            ) : (
              <small>切全屏 / 形态不跳轨</small>
            )}
          </div>

          <label className="sc-switch-row">
            <span>{isRealCam ? "显示人像片段" : "显示当前画面片段"}</span>
            <input
              type="checkbox"
              checked={camLayer.visible}
              onChange={(e) => {
                ensureLayerVisibleAtPlayhead(camLayer);
                void onCommit(camLayer.id, { visible: e.target.checked });
              }}
            />
          </label>

          <div className="sc-subhead">画面形态（点击即看实时效果）</div>
          <div className="sc-shape-grid">
            <button type="button" className={activeShape === "circle" ? "active" : ""} onClick={() => applyCameraLayout({ shape: "circle" })}>
              <Circle size={12} /> 圆形
            </button>
            <button type="button" className={activeShape === "square" ? "active" : ""} onClick={() => applyCameraLayout({ shape: "square" })}>
              <Square size={12} /> 正方形
            </button>
            <button type="button" className={activeShape === "rect" ? "active" : ""} onClick={() => applyCameraLayout({ shape: "rect" })}>
              <Film size={12} /> 长方形
            </button>
            <button type="button" className={activeShape === "full" ? "active" : ""} onClick={() => applyCameraLayout({ shape: "full" })}>
              <Maximize2 size={12} /> 全屏
            </button>
          </div>

          <label className="sc-slider-field">
            <span className="sc-slider-row-head">
              <span>圆角弧度</span>
              <b>{activeShape === "circle" ? "正圆" : activeShape === "full" ? "0px" : `${sliderRadius}px`}</b>
            </span>
            <input
              type="range"
              min={0}
              max={80}
              step={2}
              value={sliderRadius}
              onChange={(e) => {
                const nextRad = Number(e.target.value);
                const nextShape: CameraShapeMode = activeShape === "circle"
                  ? "square"
                  : activeShape === "full"
                    ? "rect"
                    : activeShape;
                applyCameraLayout({ shape: nextShape, radiusPx: nextRad });
              }}
            />
          </label>

          <div className="sc-subhead">停靠方位</div>
          <div className="sc-corner-grid">
            {([
              { id: "tl", label: "左上" },
              { id: "tr", label: "右上" },
              { id: "bl", label: "左下" },
              { id: "br", label: "右下" },
            ] as const).map((c) => (
              <button
                key={c.id}
                type="button"
                className={activeShape !== "full" && activeCorner === c.id ? "active" : ""}
                onClick={() => applyCameraLayout({ corner: c.id, shape: activeShape === "full" ? "circle" : activeShape })}
              >
                {c.label}
              </button>
            ))}
          </div>

          <div className="sc-subhead-row">
            <span>窗口大小</span>
            <b>{activeShape === "full" ? "100%" : `${currentWidthPct}%`}</b>
          </div>
          <div className="sc-seg-3">
            {([
              { id: "sm", label: "小" },
              { id: "md", label: "中" },
              { id: "lg", label: "大" },
            ] as const).map((sz) => (
              <button
                key={sz.id}
                type="button"
                className={activeShape !== "full" && activeSize === sz.id ? "active" : ""}
                onClick={() => applyCameraLayout({ size: sz.id, shape: activeShape === "full" ? "circle" : activeShape })}
              >
                {sz.label}
              </button>
            ))}
          </div>
          <input
            className="sc-cam-size-slider"
            aria-label="微调人像窗口大小"
            type="range"
            min={12}
            max={48}
            step={1}
            value={Math.min(48, Math.max(12, currentWidthPct))}
            onChange={(e) => applyCameraLayout({
              widthPct: Number(e.target.value),
              shape: activeShape === "full" ? "rect" : activeShape,
            })}
          />

          <button
            type="button"
            className="sc-btn-secondary full"
            disabled={!canSplitAtPlayhead}
            onClick={() => void onSplitLayer(camLayer.id, Math.round(currentFrame))}
            title={canSplitAtPlayhead ? "把当前片段在播放头位置切成两段，前半段与后半段可分别设为圆形 / 正方形 / 长方形 / 全屏" : "将时间轴播放头移到当前片段中间即可分段切开"}
          >
            <Scissors size={13} />
            <span>在播放头切一刀（分段切形态）</span>
          </button>

          <div className="sc-cam-mode-tip">
            💡 <b>三种拍法都能剪：</b>数字人直出、录屏全轨人像/后加数字人、手机半程后置半程人脸——拖到切换点点「切一刀」，即可前段全屏、后段圆形/方形/长方形小窗。
          </div>
        </>
      ) : (
        <div className="sc-empty-hint">
          把数字人或真人视频直接拖到下方「人像」轨，或点上方按钮导入，即可随时切换圆形 / 正方形 / 长方形 / 圆角 / 大小与四角方位。
        </div>
      )}

      {/* 若选中了非视频/图片的普通图层，仅在底部折叠提供基础透明度 */}
      {selectedLayer && selectedLayer.id !== camLayer?.id ? (
        <details className="sc-advanced-fold">
          <summary>当前选中图层基础调整</summary>
          <div className="sc-fold-inner">
            <label className="sc-slider-field">
              <span>透明度 {Math.round((selectedLayer.opacity ?? 1) * 100)}%</span>
              <input
                type="range"
                min={0.1}
                max={1}
                step={0.05}
                value={selectedLayer.opacity ?? 1}
                onChange={(e) => void onCommit(selectedLayer.id, { opacity: Number(e.target.value) })}
              />
            </label>
          </div>
        </details>
      ) : null}
    </div>
  );
}

// ── 3.5. 剪映风「特效库」面板（点击卡片向时间轴「特效」轨插入分段片段） ───────
function EffectsLibraryPanel({
  artifact,
  onAddTemplate,
  onLocateLayer,
}: {
  artifact: VisualArtifact;
  onAddTemplate: (tpl: StageEffectTemplate) => Promise<void>;
  onLocateLayer: (layer: EditableLayer) => void;
}) {
  const [group, setGroup] = useState<"all" | "tilt3d" | "magnifier">("all");
  const [proUnlocked, setProUnlocked] = useState<boolean>(() => {
    if (typeof window === "undefined") return false;
    const lic = (window as unknown as { __KANVIS_LICENSE__?: DesktopLicenseSnapshot }).__KANVIS_LICENSE__;
    return Boolean(!lic || lic.canUsePro || lic.devBypass);
  });
  useEffect(() => {
    const onLicenseUpdated = (event: Event) => {
      const detail = (event as CustomEvent<DesktopLicenseSnapshot>).detail;
      const lic = detail ?? (window as unknown as { __KANVIS_LICENSE__?: DesktopLicenseSnapshot }).__KANVIS_LICENSE__;
      setProUnlocked(Boolean(!lic || lic.canUsePro || lic.devBypass));
    };
    window.addEventListener("kanvis:license-updated", onLicenseUpdated);
    return () => window.removeEventListener("kanvis:license-updated", onLicenseUpdated);
  }, []);
  const fps = Math.max(1, artifact.canvas?.fps ?? 30);
  const existingFx = artifact.editableLayers.filter((l) => !l.deleted && isStageEffectLayer(l));
  const templates = group === "all"
    ? STAGE_EFFECT_TEMPLATES
    : STAGE_EFFECT_TEMPLATES.filter((t) => t.effectType === group);

  return (
    <div className="sc-panel-body sc-fx-library">
      <div className="sc-panel-head">
        <h3>画面特效</h3>
        <span className="sc-head-stat">添加到特效轨</span>
      </div>

      <div className="sc-seg-3">
        {([
          { id: "all", label: "全部" },
          { id: "tilt3d", label: "3D 倾斜" },
          { id: "magnifier", label: "放大镜" },
        ] as const).map((tab) => (
          <button
            key={tab.id}
            type="button"
            className={group === tab.id ? "active" : ""}
            onClick={() => setGroup(tab.id)}
          >
            {tab.label}
          </button>
        ))}
      </div>

      <div className="sc-fx-card-grid">
        {templates.map((tpl) => (
          <button
            key={tpl.id}
            type="button"
            className={`sc-fx-tile is-${tpl.effectType}`}
            onClick={() => void onAddTemplate(tpl)}
            title={`在当前播放头插入 ${tpl.defaultDurationSec}s「${tpl.name}」到时间轴特效轨`}
          >
            <div className="sc-fx-tile-top">
              <span className="sc-fx-tile-icon">{tpl.effectType === "tilt3d" ? <Box size={15} /> : <ZoomIn size={15} />}</span>
              {tpl.tier === "pro"
                ? <em className={`sc-pro-tag ${proUnlocked ? "is-unlocked" : ""}`}>{proUnlocked ? "Pro ✓" : "Pro"}</em>
                : <span className="sc-free-tag">免费</span>}
            </div>
            <strong>{tpl.name}</strong>
            <small>{tpl.subtitle}</small>
            <span className="sc-fx-tile-plus"><Plus size={12} /> 加到特效轨</span>
          </button>
        ))}
      </div>

      <div className="sc-fx-tip">
        点选卡片即在当前播放头插入 4 秒特效片段，直接在底部「特效」轨拖动位置与拉长缩短时长。
      </div>

      {existingFx.length > 0 ? (
        <div className="sc-fx-applied-wrap">
          <div className="sc-subhead-row">
            <span>已添加特效片段</span>
            <span className="sc-head-stat">{existingFx.length} 段</span>
          </div>
          <div className="sc-fx-applied-list">
            {existingFx.map((fx) => {
              const type = getStageEffectType(fx);
              const sSec = (fx.startFrame / fps).toFixed(1);
              const eSec = ((fx.startFrame + fx.durationFrames) / fps).toFixed(1);
              return (
                <button
                  key={fx.id}
                  type="button"
                  className="sc-fx-applied-row"
                  onClick={() => onLocateLayer(fx)}
                >
                  <span>{type === "tilt3d" ? "📐" : "🔍"} {fx.name ?? fx.id}</span>
                  <small>{sSec}s – {eSec}s</small>
                </button>
              );
            })}
          </div>
        </div>
      ) : null}
    </div>
  );
}

// ── 3.6. 选中「特效」片段时的精修面板（干净清爽，时长全部交给时间轴拖拽） ────────
function StageEffectInspectorPanel({
  artifact,
  layer,
  onBack,
  onCommit,
  onDelete,
}: {
  artifact: VisualArtifact;
  layer: EditableLayer;
  onBack: () => void;
  onCommit: (layerId: string, patch: EditableLayerPatch) => Promise<boolean>;
  onDelete: (layerId: string) => Promise<void>;
}) {
  const fxType = getStageEffectType(layer);
  const fps = Math.max(1, artifact.canvas?.fps ?? 30);
  const startSec = (layer.startFrame / fps).toFixed(1);
  const endSec = ((layer.startFrame + layer.durationFrames) / fps).toFixed(1);
  const durSec = (layer.durationFrames / fps).toFixed(1);

  if (fxType === "tilt3d") {
    const props = readTilt3dProps(layer);
    const updateTilt = (patch: Partial<Tilt3dProps>) => {
      const next: Tilt3dProps = { ...props, ...patch, stageEffectType: "tilt3d" };
      if (patch.preset === undefined && (patch.rotateX !== undefined || patch.rotateY !== undefined || patch.perspective !== undefined)) {
        next.preset = "custom";
      }
      void onCommit(layer.id, { motionProps: { ...(layer.motionProps ?? {}), ...next } });
    };
    const pickPreset = (preset: Exclude<Tilt3dPresetId, "custom">) => {
      const cfg = STAGE_TILT_PRESETS[preset];
      const names: Record<Exclude<Tilt3dPresetId, "custom">, string> = {
        left: "苹果左倾",
        right: "苹果右倾",
        float: "仰视悬浮",
        card: "卡片斜切",
      };
      void onCommit(layer.id, {
        motionProps: { ...(layer.motionProps ?? {}), stageEffectType: "tilt3d", preset, ...cfg },
      });
      void names;
    };

    return (
      <div className="sc-panel-body sc-fx-inspector">
        <div className="sc-panel-head">
          <button type="button" className="sc-back-btn" onClick={onBack}>
            <ArrowLeft size={13} />
            <span>特效库</span>
          </button>
          <button type="button" className="sc-fx-del-btn" onClick={() => void onDelete(layer.id)} title="删除该特效片段">
            <Trash2 size={13} />
          </button>
        </div>

        <div className="sc-fx-clip-banner">
          <strong>📐 {layer.name ?? "3D 倾斜展示"}</strong>
          <span>{startSec}s – {endSec}s（{durSec}s）· 在时间轴拖边缘改时长</span>
        </div>

        <div className="sc-tilt-preset-grid">
          {([
            { id: "left", label: "苹果左倾", sub: "-14°" },
            { id: "right", label: "苹果右倾", sub: "+14°" },
            { id: "float", label: "仰视悬浮", sub: "浮空" },
            { id: "card", label: "卡片斜切", sub: "斜切" },
          ] as const).map((p) => (
            <button
              key={p.id}
              type="button"
              className={`sc-tilt-preset-btn ${props.preset === p.id ? "active" : ""}`}
              onClick={() => pickPreset(p.id)}
            >
              <strong>{p.label}</strong>
              <small>{p.sub}</small>
            </button>
          ))}
        </div>

        <div className="sc-slider-stack">
          <label className="sc-slider-field">
            <span className="sc-slider-row-head"><span>左右倾角 (Y)</span><b>{props.rotateY.toFixed(0)}°</b></span>
            <input type="range" min={-24} max={24} step={1} value={props.rotateY} onChange={(e) => updateTilt({ rotateY: Number(e.target.value) })} />
          </label>
          <label className="sc-slider-field">
            <span className="sc-slider-row-head"><span>俯仰倾角 (X)</span><b>{props.rotateX.toFixed(0)}°</b></span>
            <input type="range" min={-20} max={20} step={1} value={props.rotateX} onChange={(e) => updateTilt({ rotateX: Number(e.target.value) })} />
          </label>
          <label className="sc-slider-field">
            <span className="sc-slider-row-head"><span>透视景深</span><b>{props.perspective}px</b></span>
            <input type="range" min={700} max={2200} step={50} value={props.perspective} onChange={(e) => updateTilt({ perspective: Number(e.target.value) })} />
          </label>
          <label className="sc-slider-field">
            <span className="sc-slider-row-head"><span>画框圆角</span><b>{props.radius}px</b></span>
            <input type="range" min={0} max={36} step={2} value={props.radius} onChange={(e) => updateTilt({ radius: Number(e.target.value) })} />
          </label>
        </div>

        <div className="sc-toggle-stack">
          <label className="sc-switch-row">
            <span>苹果立体投影</span>
            <input type="checkbox" checked={props.shadow} onChange={(e) => updateTilt({ shadow: e.target.checked })} />
          </label>
          <label className="sc-switch-row">
            <span>玻璃高光边框</span>
            <input
              type="checkbox"
              checked={props.glossRim}
              onChange={(e) => updateTilt({ glossRim: e.target.checked })}
            />
          </label>
        </div>
      </div>
    );
  }

  // Magnifier inspector
  const mag = readMagnifierProps(layer);
  const updateMag = (patch: Partial<MagnifierProps>) => {
    const next: MagnifierProps = { ...mag, ...patch, stageEffectType: "magnifier" };
    void onCommit(layer.id, { motionProps: { ...(layer.motionProps ?? {}), ...next } });
  };

  return (
    <div className="sc-panel-body sc-fx-inspector">
      <div className="sc-panel-head">
        <button type="button" className="sc-back-btn" onClick={onBack}>
          <ArrowLeft size={13} />
          <span>特效库</span>
        </button>
        <button type="button" className="sc-fx-del-btn" onClick={() => void onDelete(layer.id)} title="删除该特效片段">
          <Trash2 size={13} />
        </button>
      </div>

      <div className="sc-fx-clip-banner">
        <strong>🔍 {layer.name ?? "局部放大镜"}</strong>
        <span>{startSec}s – {endSec}s（{durSec}s）· 画布拖焦点 / 时间轴拖时长</span>
      </div>

      <div className="sc-subhead-row">
        <span>镜头形状</span>
        <span className="sc-free-tag">免费</span>
      </div>
      <div className="sc-seg-2">
        <button type="button" className={mag.shape === "circle" ? "active" : ""} onClick={() => updateMag({ shape: "circle" })}>
          圆形镜头
        </button>
        <button type="button" className={mag.shape === "rounded" ? "active" : ""} onClick={() => updateMag({ shape: "rounded" })}>
          圆角矩形
        </button>
      </div>

      <div className="sc-slider-stack">
        <label className="sc-slider-field">
          <span className="sc-slider-row-head"><span>放大倍率</span><b>{mag.zoom.toFixed(1)}x</b></span>
          <input type="range" min={1.4} max={4.0} step={0.1} value={mag.zoom} onChange={(e) => updateMag({ zoom: Number(e.target.value) })} />
        </label>
        <label className="sc-slider-field">
          <span className="sc-slider-row-head"><span>镜面尺寸</span><b>{mag.size}px</b></span>
          <input type="range" min={140} max={520} step={10} value={mag.size} onChange={(e) => updateMag({ size: Number(e.target.value) })} />
        </label>
        <label className="sc-slider-field">
          <span className="sc-slider-row-head">
            <span>聚光灯压暗</span>
            <b>{Math.round(mag.spotlightDim * 100)}%</b>
          </span>
          <input
            type="range"
            min={0}
            max={0.72}
            step={0.04}
            value={mag.spotlightDim}
            onChange={(e) => updateMag({ spotlightDim: Number(e.target.value) })}
          />
        </label>
      </div>

      <div className="sc-subhead-row">
        <span>边框材质</span>
        <span className="sc-free-tag">免费</span>
      </div>
      <div className="sc-seg-3">
        {([
          { id: "apple-glass", label: "液态玻璃" },
          { id: "accent-blue", label: "系统蓝" },
          { id: "gold-pro", label: "鎏金" },
        ] as Array<{ id: MagnifierBorderStyle; label: string }>).map((b) => (
          <button
            key={b.id}
            type="button"
            className={mag.borderStyle === b.id ? "active" : ""}
            onClick={() => updateMag({ borderStyle: b.id })}
          >
            {b.label}
          </button>
        ))}
      </div>
    </div>
  );
}

// ── 4. 字幕上下文面板（SRT 导入 + 行内改错字 + 4 套精选预设 + 播放头联动高亮） ──
function CaptionsContextPanel({
  artifact,
  currentFrame,
  activeCaptionId,
  asrBusy = false,
  captionAiBusy = false,
  asrStatus,
  onRefreshAsrStatus,
  onImportSrt,
  onRecognizeSubtitles,
  onCaptionAiEnhance,
  onOpenAsrModels,
  onSeekMs,
  onEditCaption,
  onApplyPreset,
}: {
  artifact: VisualArtifact;
  currentFrame: number;
  activeCaptionId?: string | null;
  asrBusy?: boolean;
  captionAiBusy?: boolean;
  asrStatus?: AsrStatusClient | null;
  onRefreshAsrStatus?: () => void;
  onImportSrt: (files: FileList | File[]) => Promise<void>;
  onRecognizeSubtitles?: () => void;
  onCaptionAiEnhance?: () => void;
  onOpenAsrModels?: () => void;
  onSeekMs: (ms: number) => void;
  onEditCaption: (captionId: string, text: string) => Promise<boolean>;
  onApplyPreset: (preset: (typeof CAPTION_PRESETS)[number]) => Promise<void>;
}) {
  const captions = useEditorStore((state) => state.project.captions);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const rowRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const activeColor = artifact.editableLayers.find((l) => !l.deleted && l.kind === "caption")?.textStyle?.color;
  const fps = Math.max(1, artifact.canvas?.fps ?? 30);
  const playheadMs = (currentFrame / fps) * 1000;
  const highlightedId = activeCaptionId
    ?? captions.find((c) => playheadMs >= c.startMs && playheadMs < c.endMs)?.id
    ?? null;

  useEffect(() => {
    if (!asrStatus) onRefreshAsrStatus?.();
  }, [asrStatus, onRefreshAsrStatus]);

  useEffect(() => {
    if (!highlightedId) return;
    const node = rowRefs.current[highlightedId];
    if (node) node.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [highlightedId]);

  return (
    <div className="sc-panel-body">
      <div className="sc-panel-head">
        <h3>字幕</h3>
        <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
          {onOpenAsrModels ? (
            <button
              type="button"
              className="sc-mini-upload"
              onClick={onOpenAsrModels}
              title={asrStatus?.activeModel ? `当前离线模型：${asrStatus.activeModel.name}` : "管理/扫描/下载本地离线字幕模型"}
            >
              模型位置
            </button>
          ) : null}
          <label className="sc-mini-upload">
            <Upload size={12} /> 导入 SRT
            <input
              type="file"
              hidden
              accept=".srt"
              onChange={(e) => {
                if (e.target.files?.length) void onImportSrt(e.target.files);
                e.target.value = "";
              }}
            />
          </label>
        </div>
      </div>

      {onRecognizeSubtitles ? (
        <div style={{ marginBottom: 10 }}>
          <button
            type="button"
            className="sc-asr-cta-btn"
            style={{ marginBottom: 6 }}
            disabled={asrBusy}
            onClick={onRecognizeSubtitles}
          >
            {asrBusy ? <LoaderCircle size={14} className="spin" /> : <Sparkles size={14} />}
            <span>{asrBusy ? "正在本地离线识别字幕…" : "一键离线识别字幕（永久免费）"}</span>
          </button>
          {onCaptionAiEnhance ? (
            <button
              type="button"
              className="sc-ai-enhance-btn"
              disabled={captionAiBusy || asrBusy}
              onClick={onCaptionAiEnhance}
              title={captions.length === 0
                ? "请先点击上方「一键离线识别字幕」后再自动提炼金句动效"
                : "Pro + MaxAPI 算力：通读已有字幕，自动挑出核心金句铺上动效卡，并把口误重复句标到「粗剪」列表"}
            >
              {captionAiBusy ? <LoaderCircle size={13} className="spin" /> : <Sparkles size={13} />}
              <span>{captionAiBusy ? "AI 正在提炼金句与口误…" : "⚡ AI 金句自动配动效 & 标口误"}</span>
              {isDesktopProLocked() ? <em className="export-pro-pill">Pro</em> : null}
            </button>
          ) : null}
          {onOpenAsrModels ? (
            <button
              type="button"
              onClick={onOpenAsrModels}
              style={{
                width: "100%",
                textAlign: "left",
                padding: "6px 9px",
                borderRadius: 7,
                border: "1px solid rgba(255,255,255,0.09)",
                background: "rgba(255,255,255,0.025)",
                color: "#94a3b8",
                fontSize: 11,
                cursor: "pointer",
                lineHeight: 1.45,
              }}
              title="点击修改模型保存位置、扫描关联本机模型或后台下载"
            >
              {asrStatus?.activeModel ? (
                <>
                  <div style={{ color: "#6ee7b7", fontWeight: 600 }}>✓ 已复用：{asrStatus.activeModel.name}</div>
                  <div style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    位置：{asrStatus.activeModel.path}（点击修改/换模型）
                  </div>
                </>
              ) : (
                <div>尚未配置本地模型 · 点击下载离线包或指定模型目录 →</div>
              )}
            </button>
          ) : null}
        </div>
      ) : null}

      <div className="sc-subhead">字幕预设风格</div>
      <div className="sc-caption-presets">
        {CAPTION_PRESETS.map((preset) => (
          <button
            key={preset.id}
            type="button"
            className={`sc-caption-preset-card ${activeColor === preset.textStyle.color && preset.id !== "clean-nobg" ? "active" : ""}`}
            onClick={() => void onApplyPreset(preset)}
          >
            <span className="sc-caption-sample" style={preset.previewStyle}>示例字幕</span>
            <strong>{preset.name}</strong>
          </button>
        ))}
      </div>

      <div className="sc-subhead">台词列表（点击跳帧，双击改错别字）</div>
      <div className="sc-list">
        {captions.length === 0 ? (
          <div className="sc-empty-hint">暂无字幕，点击上方「导入 SRT」或拖入 .srt 文件</div>
        ) : captions.map((cap) => (
          <div
            key={cap.id}
            ref={(el) => { rowRefs.current[cap.id] = el; }}
            className={`sc-caption-row ${highlightedId === cap.id ? "is-active" : ""}`}
            onClick={() => onSeekMs(cap.startMs)}
          >
            <small>{formatSec(cap.startMs / 1000)}</small>
            {editingId === cap.id ? (
              <input
                autoFocus
                className="sc-caption-inline-input"
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onBlur={() => {
                  if (draft.trim() && draft !== cap.text) void onEditCaption(cap.id, draft.trim());
                  setEditingId(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    if (draft.trim() && draft !== cap.text) void onEditCaption(cap.id, draft.trim());
                    setEditingId(null);
                  } else if (e.key === "Escape") {
                    setEditingId(null);
                  }
                }}
              />
            ) : (
              <span
                className="sc-caption-line-text"
                onDoubleClick={(e) => {
                  e.stopPropagation();
                  setEditingId(cap.id);
                  setDraft(cap.text);
                }}
              >
                {cap.text}
              </span>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

// ── 4.5. 独立「背景 / 外观」上下文面板（借鉴 Capptivo 极简构图：渐变/纯色/自传图 + 视频边距 + 圆角 + 投影） ─
function BackgroundContextPanel() {
  const canvasBackdrop = useEditorStore((state) => state.canvasBackdrop);
  const setCanvasBackdrop = useEditorStore((state) => state.setCanvasBackdrop);
  const canvasBackdropCustomUrl = useEditorStore((state) => state.canvasBackdropCustomUrl);
  const setCanvasBackdropCustomUrl = useEditorStore((state) => state.setCanvasBackdropCustomUrl);
  const videoPadding = useEditorStore((state) => state.videoPadding);
  const setVideoPadding = useEditorStore((state) => state.setVideoPadding);
  const videoRadius = useEditorStore((state) => state.videoRadius);
  const setVideoRadius = useEditorStore((state) => state.setVideoRadius);
  const videoShadow = useEditorStore((state) => state.videoShadow);
  const setVideoShadow = useEditorStore((state) => state.setVideoShadow);
  const [group, setGroup] = useState<"gradient" | "solid">("gradient");

  const visiblePresets = BACKDROP_PRESETS.filter((b) => b.group === group);

  const pickPreset = (bg: BackdropPreset) => {
    setCanvasBackdrop(bg.id);
    if (bg.id !== "solid-dark") {
      if (videoPadding === 0) setVideoPadding(54);
      if (videoRadius === 0) setVideoRadius(22);
    }
  };

  const resetAppearance = () => {
    setCanvasBackdrop("solid-dark");
    setCanvasBackdropCustomUrl(null);
    setVideoPadding(0);
    setVideoRadius(0);
    setVideoShadow(true);
  };

  return (
    <div className="sc-panel-body">
      <div className="sc-panel-head">
        <h3>背景与外观</h3>
        <button type="button" className="sc-link-btn" onClick={resetAppearance} title="恢复无背景原画">
          重置
        </button>
      </div>

      <div className="sc-seg-2">
        <button type="button" className={group === "gradient" ? "active" : ""} onClick={() => setGroup("gradient")}>
          渐变背景
        </button>
        <button type="button" className={group === "solid" ? "active" : ""} onClick={() => setGroup("solid")}>
          纯色背景
        </button>
      </div>

      <div className="sc-backdrop-grid sc-backdrop-grid-apple">
        {visiblePresets.map((bg) => (
          <button
            key={bg.id}
            type="button"
            className={`sc-backdrop-swatch ${bg.isLight ? "is-light" : ""} ${canvasBackdrop === bg.id ? "active" : ""}`}
            style={{ background: bg.swatch }}
            title={bg.label}
            onClick={() => pickPreset(bg)}
          >
            <span className="sc-swatch-mock-win" aria-hidden="true" />
            <span className="sc-swatch-label">{bg.label}</span>
          </button>
        ))}
        <label
          className={`sc-backdrop-swatch sc-backdrop-upload ${canvasBackdrop === "custom-image" ? "active" : ""}`}
          style={canvasBackdropCustomUrl ? { backgroundImage: `url("${canvasBackdropCustomUrl}")`, backgroundSize: "cover", backgroundPosition: "center" } : undefined}
          title="上传本地图片作为画布背景"
        >
          <Plus size={16} />
          <span className="sc-swatch-label">{canvasBackdropCustomUrl ? "换背景图" : "自传图片"}</span>
          <input
            type="file"
            hidden
            accept="image/*"
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (!file) return;
              const reader = new FileReader();
              reader.onload = () => {
                if (typeof reader.result === "string") {
                  setCanvasBackdropCustomUrl(reader.result);
                  if (videoPadding === 0) setVideoPadding(54);
                  if (videoRadius === 0) setVideoRadius(22);
                }
              };
              reader.readAsDataURL(file);
              e.target.value = "";
            }}
          />
        </label>
      </div>

      <div className="sc-divider" />

      <div className="sc-slider-stack">
        <label className="sc-slider-field">
          <span className="sc-slider-row-head"><span>视频边距 (px)</span><b>{videoPadding}px</b></span>
          <input
            type="range"
            min={0}
            max={220}
            step={2}
            value={videoPadding}
            onChange={(e) => setVideoPadding(Number(e.target.value))}
          />
        </label>

        <label className="sc-slider-field">
          <span className="sc-slider-row-head"><span>视频圆角 (px)</span><b>{videoRadius}px</b></span>
          <input
            type="range"
            min={0}
            max={48}
            step={2}
            value={videoRadius}
            onChange={(e) => setVideoRadius(Number(e.target.value))}
          />
        </label>
      </div>

      <label className="sc-switch-row">
        <span>视频立体投影</span>
        <input
          type="checkbox"
          checked={videoShadow}
          onChange={(e) => setVideoShadow(e.target.checked)}
        />
      </label>
    </div>
  );
}

// ── 5. 独立「声音」上下文面板（背景音乐 + 分离音频 + 定向人声净化，与背景彻底拆分） ──
function AudioContextPanel({
  targetLayer,
  isSelectedTarget,
  canExtractAudio,
  onImportAudio,
  onExtractAudio,
  onPurify,
}: {
  targetLayer: EditableLayer | undefined;
  isSelectedTarget: boolean;
  canExtractAudio: boolean;
  onImportAudio: (files: FileList | File[]) => Promise<void>;
  onExtractAudio: () => void;
  onPurify: (preset: "standard" | "studio_voice" | "vocal_crystal" | "vocal_isolate") => Promise<void>;
}) {
  const [audioPreset, setAudioPreset] = useState<"standard" | "studio_voice" | "vocal_isolate">("studio_voice");
  const [busy, setBusy] = useState(false);
  const [viStatus, setViStatus] = useState<VoiceIsolateStatusClient | null>(null);
  const desktopHost = isDesktopHostMode();

  useEffect(() => {
    let alive = true;
    void getVoiceIsolateStatusApi(false).then((st) => { if (alive) setViStatus(st); }).catch(() => undefined);
    return () => { alive = false; };
  }, []);

  return (
    <div className="sc-panel-body">
      <div className="sc-panel-head">
        <h3>声音</h3>
        <label className="sc-mini-upload" title="导入 MP3 / WAV / M4A 背景音乐或音效到音频轨">
          <Music size={12} /> 加音乐
          <input
            type="file"
            hidden
            multiple
            accept="audio/*,.mp3,.wav,.m4a,.aac,.ogg"
            onChange={(e) => {
              if (e.target.files?.length) void onImportAudio(e.target.files);
              e.target.value = "";
            }}
          />
        </label>
      </div>

      <div className="sc-subhead">定向人声处理</div>
      <div className="sc-audio-target-box">
        <small>{isSelectedTarget ? "当前选中目标片段" : "默认目标（点击时间轴片段可切换）"}</small>
        <strong title={targetLayer?.name ?? "未检测到音视频片段"}>
          {targetLayer ? `${targetLayer.kind === "audio" ? "🎵" : "🎞️"} ${targetLayer.name ?? targetLayer.id}` : "暂无可降噪片段"}
        </strong>
      </div>
      <div className="sc-audio-target-box" style={{ display: "flex", flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, overflow: "hidden" }}>
        <div style={{ flex: 1, minWidth: 0, overflow: "hidden" }}>
          <small style={{ display: "block", whiteSpace: "normal", lineHeight: 1.35, color: viStatus === null ? "#94a3b8" : viStatus.readySpeakerIsolate ? "#6ee7b7" : viStatus.readySe48 ? "#93c5fd" : "#94a3b8" }}>
            {viStatus === null
              ? "⏳ 正在检测本机 AI 人声引擎…"
              : viStatus.readySpeakerIsolate
                ? `✅ AI 人声引擎就绪（SE_48K + SS_16K · ${viStatus.cudaAvailable ? "GPU" : "CPU"}）`
                : viStatus.readySe48
                  ? `✅ AI 48kHz 降噪就绪（SE_48K · ${viStatus.cudaAvailable ? "GPU" : "CPU"}）`
                  : "⚪ 未配置 AI 人声模型（自动兜底 FFmpeg）"}
          </small>
          {viStatus?.activeModelsDir ? (
            <div style={{ fontSize: 10.5, color: "#64748b", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={viStatus.activeModelsDir}>
              {viStatus.activeModelsDir}
            </div>
          ) : null}
        </div>
        {desktopHost ? (
          <button
            type="button"
            className="sc-mini-upload"
            style={{ flexShrink: 0 }}
            onClick={() => window.open("kanvis://open-asr-settings")}
            title="打开「设置 → 离线 AI 模型」安装或更改 AI 人声模型位置"
          >
            {viStatus?.readySpeakerIsolate ? "管理目录" : "安装 / 关联"}
          </button>
        ) : null}
      </div>
      <div className="sc-audio-cards">
        <button
          type="button"
          className={`sc-audio-card ${audioPreset === "standard" ? "active" : ""}`}
          onClick={() => setAudioPreset("standard")}
        >
          <Volume2 size={15} />
          <div>
            <strong>标准降噪</strong>
            <small>去除底噪与空调电流声</small>
          </div>
        </button>
        <button
          type="button"
          className={`sc-audio-card ${audioPreset === "studio_voice" ? "active" : ""}`}
          onClick={() => setAudioPreset("studio_voice")}
        >
          <Mic size={15} />
          <div>
            <strong>录音棚人声增强</strong>
            <small>降噪 + 播音质感均衡与 -16 LUFS</small>
          </div>
        </button>
        <button
          type="button"
          className={`sc-audio-card ${audioPreset === "vocal_isolate" ? "active" : ""}`}
          onClick={() => setAudioPreset("vocal_isolate")}
        >
          <AudioLines size={15} />
          <div>
            <strong>AI 仅保留主讲人声（声纹提取）</strong>
            <small>MossFormer2 48kHz 降噪 + 剔除背景小孩/旁人声与敲击杂音</small>
          </div>
        </button>
      </div>
      <button
        type="button"
        className="sc-btn-primary full"
        disabled={busy || !targetLayer}
        onClick={async () => {
          setBusy(true);
          try { await onPurify(audioPreset); } finally { setBusy(false); }
        }}
      >
        <span>{busy ? "正在离线降噪处理…" : isSelectedTarget ? "对选中片段应用降噪" : "对主画面应用降噪"}</span>
      </button>

      {canExtractAudio ? (
        <button
          type="button"
          className="sc-btn-secondary full"
          onClick={onExtractAudio}
          title="把视频内嵌原声分离到下方独立音频轨，方便单独调音量/降噪/淡出"
        >
          <AudioLines size={14} />
          <span>分离视频音频到独立音轨</span>
        </button>
      ) : null}
    </div>
  );
}

// ── 5.5 选中音频片段自动联动编辑面板（音量 + 淡入淡出 + 定向降噪） ───
function AudioClipContextPanel({
  layer,
  onBack,
  onCommit,
  onPurify,
  onDelete,
}: {
  layer: EditableLayer;
  onBack: () => void;
  onCommit: (layerId: string, patch: EditableLayerPatch) => Promise<boolean>;
  onPurify: (preset: "standard" | "studio_voice" | "vocal_crystal" | "vocal_isolate") => Promise<void>;
  onDelete: (layerId: string) => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const volume = layer.volume ?? 1;
  const fadeInSec = Number(((layer.fadeInMs ?? 0) / 1000).toFixed(1));
  const fadeOutSec = Number(((layer.fadeOutMs ?? 0) / 1000).toFixed(1));

  return (
    <div className="sc-panel-body sc-motion-editor">
      <div className="sc-panel-head">
        <button type="button" className="sc-back-btn" onClick={onBack} title="返回工具面板">
          <ArrowLeft size={13} />
          <span>返回</span>
        </button>
        <h3 className="sc-motion-head-title"><Music size={13} /> 编辑当前音频</h3>
      </div>

      <div className="sc-motion-meta-card">
        <strong title={layer.name ?? layer.id}>{layer.name ?? layer.id}</strong>
        <small>独立音频轨片段 · 支持实时调音与定向降噪</small>
      </div>

      <label className="sc-slider-field">
        <span>音量 {Math.round(volume * 100)}%</span>
        <input
          type="range"
          min={0}
          max={1.5}
          step={0.02}
          value={volume}
          onChange={(e) => void onCommit(layer.id, { volume: Number(e.target.value) })}
        />
      </label>

      <div className="sc-seg-3">
        <button type="button" className={Math.abs(volume - 0.18) < 0.04 ? "active" : ""} onClick={() => void onCommit(layer.id, { volume: 0.18 })}>
          BGM 18%
        </button>
        <button type="button" className={Math.abs(volume - 1) < 0.04 ? "active" : ""} onClick={() => void onCommit(layer.id, { volume: 1 })}>
          人声 100%
        </button>
        <button type="button" className={volume <= 0.01 ? "active" : ""} onClick={() => void onCommit(layer.id, { volume: 0 })}>
          静音 0%
        </button>
      </div>

      <label className="sc-slider-field">
        <span>淡入时长 {fadeInSec.toFixed(1)}s</span>
        <input
          type="range"
          min={0}
          max={5}
          step={0.2}
          value={fadeInSec}
          onChange={(e) => void onCommit(layer.id, { fadeInMs: Math.round(Number(e.target.value) * 1000) })}
        />
      </label>

      <label className="sc-slider-field">
        <span>淡出时长 {fadeOutSec.toFixed(1)}s</span>
        <input
          type="range"
          min={0}
          max={5}
          step={0.2}
          value={fadeOutSec}
          onChange={(e) => void onCommit(layer.id, { fadeOutMs: Math.round(Number(e.target.value) * 1000) })}
        />
      </label>

      <button
        type="button"
        className="sc-btn-secondary full"
        onClick={() => void onCommit(layer.id, { fadeInMs: 800, fadeOutMs: 3000 })}
      >
        <span>一键 BGM 淡入 0.8s + 片尾淡出 3s</span>
      </button>

      <div className="sc-divider" />

      <div className="sc-subhead">对此音频人声处理</div>
      <div className="sc-seg-3">
        <button
          type="button"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            try { await onPurify("vocal_isolate"); } finally { setBusy(false); }
          }}
        >
          {busy ? "处理中…" : "仅保留人声"}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            try { await onPurify("studio_voice"); } finally { setBusy(false); }
          }}
        >
          {busy ? "处理中…" : "录音棚降噪"}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            try { await onPurify("standard"); } finally { setBusy(false); }
          }}
        >
          {busy ? "处理中…" : "标准降噪"}
        </button>
      </div>

      <button
        type="button"
        className="sc-btn-danger full"
        onClick={() => void onDelete(layer.id)}
      >
        <Trash2 size={13} />
        <span>删除该音频片段</span>
      </button>
    </div>
  );
}

// ── 6. 选中动效卡自动联动编辑面板（不新增任何商城 Tab） ──────────────
function MotionCardContextPanel({
  artifact,
  layer,
  currentFrame = 0,
  onBack,
  onCommit,
  onArtifactUpdated,
  onToast,
  onDelete,
}: {
  artifact: VisualArtifact;
  layer: EditableLayer;
  currentFrame?: number;
  onBack: () => void;
  onCommit: (layerId: string, patch: EditableLayerPatch) => Promise<boolean>;
  onArtifactUpdated?: (next: ResolvedArtifactClient) => void;
  onToast?: (text: string, tone?: "info" | "success" | "error") => void;
  onDelete: (layerId: string) => Promise<void>;
}) {
  const fps = Math.max(1, artifact.canvas?.fps ?? 30);
  const canvasDurFrames = Math.max(1, artifact.canvas?.durationFrames ?? 900);
  const [localProps, setLocalProps] = useState<Record<string, unknown>>(() => ({ ...(layer.motionProps ?? {}) }));
  const [startSecDraft, setStartSecDraft] = useState<string>(() => (layer.startFrame / fps).toFixed(2));
  const [durSecDraft, setDurSecDraft] = useState<string>(() => (layer.durationFrames / fps).toFixed(2));
  const [renderingMode, setRenderingMode] = useState<"still" | "video" | "extract" | null>(null);
  const [pendingTrustAction, setPendingTrustAction] = useState<"still" | "video" | null>(null);
  const [remotionMsg, setRemotionMsg] = useState("");
  const timerRef = useRef<number | null>(null);
  const latestPropsRef = useRef<Record<string, unknown>>(localProps);

  const isRemotion = localProps._runtime === "remotion-tsx";
  const isDirty = Boolean(localProps._dirty);
  const isTrusted = Boolean(localProps._trusted);
  const isTransparent = Boolean(localProps._transparent);

  useEffect(() => {
    const fresh = { ...(layer.motionProps ?? {}) };
    setLocalProps(fresh);
    latestPropsRef.current = fresh;
  }, [layer.id, layer.motionProps]);

  useEffect(() => {
    setStartSecDraft((layer.startFrame / fps).toFixed(2));
    setDurSecDraft((layer.durationFrames / fps).toFixed(2));
  }, [fps, layer.durationFrames, layer.id, layer.startFrame]);

  useEffect(() => () => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
  }, []);

  const fields = useMemo(
    () => extractEditableMotionFields({ ...layer, motionProps: localProps }),
    [layer, localProps],
  );

  const commitMotionProps = (nextProps: Record<string, unknown>, immediate = false) => {
    const stamped = nextProps._runtime === "remotion-tsx" ? { ...nextProps, _dirty: true } : nextProps;
    setLocalProps(stamped);
    latestPropsRef.current = stamped;
    const run = () => {
      const patch: EditableLayerPatch = { motionProps: stamped };
      const primaryTitle = stamped.title ?? stamped.headline ?? stamped.text ?? stamped.quote;
      if (typeof primaryTitle === "string" && layer.allowedEdits.includes("text")) {
        patch.text = primaryTitle;
      }
      void onCommit(layer.id, patch);
    };
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    if (immediate) {
      run();
    } else {
      timerRef.current = window.setTimeout(run, 260);
    }
  };

  const commitTiming = () => {
    const parsedStart = Number(startSecDraft);
    const parsedDur = Number(durSecDraft);
    const nextStart = Number.isFinite(parsedStart)
      ? Math.max(0, Math.min(canvasDurFrames - 1, Math.round(parsedStart * fps)))
      : layer.startFrame;
    const nextDur = Number.isFinite(parsedDur)
      ? Math.max(1, Math.min(canvasDurFrames - nextStart, Math.round(parsedDur * fps)))
      : layer.durationFrames;
    if (nextStart !== layer.startFrame || nextDur !== layer.durationFrames) {
      void onCommit(layer.id, { startFrame: nextStart, durationFrames: nextDur });
    }
  };

  const runRemotionRender = async (mode: "still" | "video", skipTrustCheck = false) => {
    if (!isTrusted && !skipTrustCheck) {
      setPendingTrustAction(mode);
      return;
    }
    setPendingTrustAction(null);
    setRenderingMode(mode);
    setRemotionMsg("");
    try {
      const localFrame = Math.max(0, currentFrame - layer.startFrame);
      const res = await renderRemotionNativePreview({
        layerId: layer.id,
        mode,
        ...(mode === "still" ? { frame: localFrame } : {}),
        transparent: Boolean(latestPropsRef.current._transparent),
        confirmedExecute: true,
      });
      if (res.artifact) onArtifactUpdated?.(res.artifact);
      const label = mode === "still" ? `已刷新第 ${localFrame} 帧` : "整段视频已重渲";
      setRemotionMsg(res.cached ? `${label}（命中缓存）` : label);
      onToast?.(res.cached ? `${label}（命中缓存）` : label, "success");
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Remotion 渲染失败";
      setRemotionMsg(msg);
      onToast?.(msg, "error");
    } finally {
      setRenderingMode(null);
    }
  };

  const dockTo = (pos: "center" | "tl" | "tr" | "bottom") => {
    const canvasW = artifact.canvas?.width ?? 1920;
    const canvasH = artifact.canvas?.height ?? 1080;
    const padX = Math.round(canvasW * 0.04);
    const padY = Math.round(canvasH * 0.04);
    let x = Math.round((canvasW - layer.width) / 2);
    let y = Math.round((canvasH - layer.height) / 2);
    if (pos === "tl") { x = padX; y = padY; }
    else if (pos === "tr") { x = Math.max(padX, canvasW - layer.width - padX); y = padY; }
    else if (pos === "bottom") { x = Math.round((canvasW - layer.width) / 2); y = Math.max(padY, canvasH - layer.height - Math.round(canvasH * 0.14)); }
    void onCommit(layer.id, { x, y });
  };

  return (
    <div className="sc-panel-body sc-motion-editor">
      <div className="sc-panel-head">
        <button type="button" className="sc-back-btn" onClick={onBack} title="返回原工具面板">
          <ArrowLeft size={13} />
          <span>返回</span>
        </button>
        <h3 className="sc-motion-head-title"><Sparkles size={13} /> {isRemotion ? "Remotion 宿主编辑" : "编辑当前动效卡"}</h3>
      </div>

      <div className="sc-motion-meta-card">
        <strong title={layer.name ?? layer.id}>{layer.name ?? layer.id}</strong>
        <small>{isRemotion ? `BYO-Remotion (${String(localProps._compositionId ?? layer.componentId ?? "")})` : `${layer.componentId ?? "SVG 动效"} · 双击画布也可直接改字`}</small>
      </div>

      {isRemotion ? (
        <div className="sc-remotion-box">
          <div className="sc-remotion-meta">
            <span className={`sc-remotion-badge ${renderingMode ? "is-busy" : isDirty ? "is-dirty" : "is-ok"}`}>
              {renderingMode ? "渲染中…" : isDirty ? "参数已修改，待刷新" : "已同步"}
            </span>
            <label className="sc-motion-check compact">
              <input
                type="checkbox"
                checked={isTransparent}
                onChange={(e) => commitMotionProps({ ...latestPropsRef.current, _transparent: e.target.checked }, true)}
              />
              <span>透明底</span>
            </label>
          </div>
          <div className="sc-remotion-actions">
            <button
              type="button"
              className="sc-remotion-btn"
              disabled={Boolean(renderingMode)}
              onClick={() => void runRemotionRender("still")}
            >
              {renderingMode === "still" ? "刷新中…" : "刷新当前帧"}
            </button>
            <button
              type="button"
              className="sc-remotion-btn primary"
              disabled={Boolean(renderingMode)}
              onClick={() => void runRemotionRender("video")}
            >
              {renderingMode === "video" ? "重渲中…" : "重渲整段"}
            </button>
          </div>
          <button
            type="button"
            className="sc-remotion-btn full"
            disabled={Boolean(renderingMode)}
            onClick={async () => {
              setRenderingMode("extract");
              setRemotionMsg("");
              try {
                const res = await extractRemotionProps(layer.id);
                onArtifactUpdated?.(res.artifact);
                setRemotionMsg(`AI 抽参完成（已更新 ${res.modifiedFiles.length} 个副本文件）`);
                onToast?.("已完成 AI 一键抽参（原工程未被改动）", "success");
              } catch (err) {
                const msg = err instanceof Error ? err.message : "AI 抽参失败";
                setRemotionMsg(msg);
                onToast?.(msg, "error");
              } finally {
                setRenderingMode(null);
              }
            }}
          >
            {renderingMode === "extract" ? "AI 抽参中…" : "✨ AI 一键抽参（仅改工程副本）"}
          </button>
          {pendingTrustAction ? (
            <div className="sc-remotion-trust-confirm">
              <p>首次渲染将调用你本机安装的 Remotion CLI 执行该工程代码；请确认你信任此来源，并自行遵守 Remotion 许可协议。</p>
              <div className="sc-remotion-actions">
                <button type="button" className="sc-remotion-btn primary" onClick={() => void runRemotionRender(pendingTrustAction, true)}>确认执行</button>
                <button type="button" className="sc-remotion-btn" onClick={() => setPendingTrustAction(null)}>取消</button>
              </div>
            </div>
          ) : null}
          {remotionMsg ? <small className="sc-remotion-status">{remotionMsg}</small> : null}
        </div>
      ) : null}

      <div className="sc-time-row">
        <label className="sc-motion-field">
          <span className="sc-motion-label">开始时间 (秒)</span>
          <input
            type="number"
            className="sc-motion-input"
            min={0}
            step={0.1}
            value={startSecDraft}
            onChange={(e) => setStartSecDraft(e.target.value)}
            onBlur={commitTiming}
            onKeyDown={(e) => { if (e.key === "Enter") commitTiming(); }}
          />
        </label>
        <label className="sc-motion-field">
          <span className="sc-motion-label">持续时长 (秒)</span>
          <input
            type="number"
            className="sc-motion-input"
            min={0.1}
            step={0.1}
            value={durSecDraft}
            onChange={(e) => setDurSecDraft(e.target.value)}
            onBlur={commitTiming}
            onKeyDown={(e) => { if (e.key === "Enter") commitTiming(); }}
          />
        </label>
      </div>

      <div className="sc-motion-fields">
        {fields.map((field) => {
          if (field.kind === "color") {
            return (
              <div key={field.key} className="sc-motion-field">
                <span className="sc-motion-label">{field.label}</span>
                <div className="sc-color-dots">
                  {MOTION_COLOR_PRESETS.map((preset) => (
                    <button
                      key={preset.hex}
                      type="button"
                      className={`sc-color-dot ${field.value.toLowerCase() === preset.hex.toLowerCase() ? "active" : ""}`}
                      style={{ background: preset.hex }}
                      title={preset.label}
                      onClick={() => commitMotionProps({ ...latestPropsRef.current, [field.key]: preset.hex }, true)}
                    />
                  ))}
                </div>
              </div>
            );
          }

          if (field.kind === "boolean") {
            return (
              <label key={field.key} className="sc-motion-check">
                <input
                  type="checkbox"
                  checked={field.value}
                  onChange={(e) => commitMotionProps({ ...latestPropsRef.current, [field.key]: e.target.checked }, true)}
                />
                <span>{field.label}</span>
              </label>
            );
          }

          if (field.kind === "select") {
            return (
              <label key={field.key} className="sc-motion-field">
                <span className="sc-motion-label">{field.label}</span>
                <select
                  className="sc-motion-select"
                  value={field.value}
                  onChange={(e) => commitMotionProps({ ...latestPropsRef.current, [field.key]: e.target.value }, true)}
                >
                  {field.options.map((opt) => (
                    <option key={opt.value} value={opt.value}>{opt.label}</option>
                  ))}
                </select>
              </label>
            );
          }

          if (field.kind === "number") {
            return (
              <label key={field.key} className="sc-motion-field">
                <span className="sc-motion-label">{field.label}</span>
                <input
                  type="number"
                  className="sc-motion-input"
                  min={field.min}
                  max={field.max}
                  step={field.step ?? 1}
                  value={field.value}
                  onChange={(e) => commitMotionProps({ ...latestPropsRef.current, [field.key]: Number(e.target.value) })}
                  onBlur={() => commitMotionProps(latestPropsRef.current, true)}
                />
              </label>
            );
          }

          if (field.kind === "array") {
            return (
              <div key={field.key} className="sc-motion-field">
                <span className="sc-motion-label">{field.label}</span>
                <div className="sc-motion-array-list">
                  {field.items.map((itemText, idx) => (
                    <input
                      key={`${field.key}-${idx}`}
                      type="text"
                      className="sc-motion-input"
                      value={itemText}
                      placeholder={`第 ${idx + 1} 项`}
                      onChange={(e) => {
                        const nextArr = [...field.items];
                        nextArr[idx] = e.target.value;
                        commitMotionProps({ ...latestPropsRef.current, [field.key]: nextArr });
                      }}
                      onBlur={() => commitMotionProps(latestPropsRef.current, true)}
                    />
                  ))}
                </div>
              </div>
            );
          }

          return (
            <label key={field.key} className="sc-motion-field">
              <span className="sc-motion-label">{field.label}</span>
              {field.multiline ? (
                <textarea
                  className="sc-motion-textarea"
                  rows={2}
                  value={field.value}
                  onChange={(e) => commitMotionProps({ ...latestPropsRef.current, [field.key]: e.target.value })}
                  onBlur={() => commitMotionProps(latestPropsRef.current, true)}
                />
              ) : (
                <input
                  type="text"
                  className="sc-motion-input"
                  value={field.value}
                  onChange={(e) => commitMotionProps({ ...latestPropsRef.current, [field.key]: e.target.value })}
                  onBlur={() => commitMotionProps(latestPropsRef.current, true)}
                />
              )}
            </label>
          );
        })}
      </div>

      <div className="sc-divider" />

      <div className="sc-subhead">停靠快捷方位</div>
      <div className="sc-dock-grid">
        <button type="button" onClick={() => dockTo("center")}>居中</button>
        <button type="button" onClick={() => dockTo("tl")}>左上</button>
        <button type="button" onClick={() => dockTo("tr")}>右上</button>
        <button type="button" onClick={() => dockTo("bottom")}>底部</button>
      </div>

      <label className="sc-slider-field">
        <span>不透明度 {Math.round((layer.opacity ?? 1) * 100)}%</span>
        <input
          type="range"
          min={0.1}
          max={1}
          step={0.05}
          value={layer.opacity ?? 1}
          onChange={(e) => void onCommit(layer.id, { opacity: Number(e.target.value) })}
        />
      </label>

      <button
        type="button"
        className="sc-btn-danger full"
        onClick={() => void onDelete(layer.id)}
      >
        <Trash2 size={13} />
        <span>删除该动效卡</span>
      </button>
    </div>
  );
}

// ── 7. 嵌入左侧素材库区域的 AI 代码建轨回放面板（中央画布 0 遮挡 + 双通道联动） ──
function LiveCodeHud({
  entries,
  currentFrame,
  totalFrames,
  replaySpeed,
  beamsEnabled,
  onToggleBeams,
  onChangeSpeed,
  onStop,
  onOpenFullscreen,
  onPickEntry,
}: {
  entries: LiveCodeEntry[];
  currentFrame: number;
  totalFrames: number;
  replaySpeed: 1 | 2 | 4;
  beamsEnabled: boolean;
  onToggleBeams: () => void;
  onChangeSpeed: (speed: 1 | 2 | 4) => void;
  onStop: () => void;
  onOpenFullscreen: () => void;
  onPickEntry: (entry: LiveCodeEntry) => void;
}) {
  const listRef = useRef<HTMLDivElement>(null);
  const activeIdx = useMemo(() => {
    let idx = 0;
    for (let i = 0; i < entries.length; i++) {
      if (entries[i]!.startFrame <= currentFrame) idx = i;
      else break;
    }
    return idx;
  }, [currentFrame, entries]);

  useEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const activeNode = list.querySelector<HTMLElement>(".sc-hud-line.is-current");
    if (activeNode) activeNode.scrollIntoView({ block: "nearest", behavior: "auto" });
  }, [activeIdx]);

  const progressPct = Math.max(
    2,
    Math.min(100, Math.round((currentFrame / Math.max(1, totalFrames)) * 100)),
  );
  const completedCount = Math.min(entries.length, activeIdx + 1);
  const activeEntry = entries[activeIdx];

  return (
    <div className="sc-live-code-hud is-docked" aria-label="AI 实时代码建轨回放">
      <div className="sc-hud-head">
        <div className="sc-hud-title">
          <span className="sc-hud-live-dot" />
          <Code2 size={14} />
          <strong>代码建轨回放</strong>
          <span className="sc-hud-counter">{completedCount}/{entries.length}</span>
        </div>
        <div className="sc-hud-actions">
          <button type="button" className="is-takeover" onClick={onStop} title="退出回放并回到素材库手动编辑">
            接管
          </button>
        </div>
      </div>

      {/* 紧凑单行控制条：倍速 + 激光开关 + 全屏直播演示 */}
      <div className="sc-hud-toolbar">
        <div className="sc-hud-speed-group">
          {([1, 2, 4] as const).map((sp) => (
            <button
              key={sp}
              type="button"
              className={replaySpeed === sp ? "is-active" : ""}
              onClick={() => onChangeSpeed(sp)}
              title={`${sp}x 回放速度`}
            >
              {sp}x
            </button>
          ))}
        </div>
        <div className="sc-hud-tool-right">
          <button
            type="button"
            className={`sc-hud-chip-btn ${beamsEnabled ? "is-active" : ""}`}
            onClick={onToggleBeams}
            title={beamsEnabled ? "隐藏画面连线（保留鼠标拖轨）" : "开启画面连线"}
          >
            <Sparkles size={11} />
            <span>画面连线</span>
          </button>
          <button
            type="button"
            className="sc-hud-chip-btn"
            onClick={onOpenFullscreen}
            title="打开全屏直播演示模式"
          >
            <Expand size={11} />
            <span>全屏</span>
          </button>
        </div>
      </div>

      {/* 霓虹全局进度条 + 当前双通道联动状态 */}
      <div className="sc-hud-progress-wrap" aria-label={`回放进度 ${progressPct}%`}>
        <div className="sc-hud-progress-top">
          <span className="sc-hud-channel-hint">
            <i style={{ background: activeEntry?.color || "#38BDF8" }} />
            {activeEntry?.tag ? `${activeEntry.tag} · 连线画面 & 拖入轨道` : "连线画面 & 拖入轨道"}
          </span>
          <span className="sc-hud-progress-pct">{progressPct}%</span>
        </div>
        <div className="sc-hud-progress-track">
          <div className="sc-hud-progress-fill" style={{ width: `${progressPct}%` }} />
        </div>
      </div>

      <div className="sc-hud-list" ref={listRef}>
        {entries.map((entry, idx) => {
          const isCurrent = idx === activeIdx;
          const isDone = idx < activeIdx;
          return (
            <button
              key={entry.id}
              type="button"
              className={`sc-hud-line ${isCurrent ? "is-current" : isDone ? "is-done" : "is-pending"}`}
              onClick={() => onPickEntry(entry)}
              title="点击立刻接管该图层编辑"
            >
              <span className="sc-hud-time">{entry.timeLabel}</span>
              <code style={isCurrent ? { color: entry.color } : undefined}>{entry.code}</code>
              {isCurrent ? (
                <span
                  className="sc-hud-emitter"
                  data-code-origin-active="true"
                  style={{ background: entry.color, boxShadow: `0 0 10px ${entry.color}` }}
                />
              ) : null}
            </button>
          );
        })}
      </div>

      <div className="sc-hud-foot">
        单击任意代码行或画面元素即可随时 0 Token 接管精修，退出后自动恢复素材库
      </div>
    </div>
  );
}
