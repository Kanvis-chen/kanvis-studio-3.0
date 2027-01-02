import { Flag, HelpCircle, Maximize2, MessageSquarePlus, Pause, Play, Sparkles, Volume2, VolumeX, X, Zap } from "lucide-react";
import { useEffect, useRef, useState, type MouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { Rnd } from "react-rnd";

import { getMotionCatalogItem, renderMotionComponentSvg, type Asset, type Caption, type EditableLayer, type EditableLayerPatch, type ReviewThread, type VisualArtifact } from "@visualhyper/core";

import { getStageEffectType, isStageEffectLayer, readMagnifierProps, readTilt3dProps, type MagnifierProps } from "../stage-effects";
import { assignOverlayTrackSlots, partitionVisualTrackLayers } from "./ArtifactTimeline";
import { hasTextDraftChanged, isTextEditCancelShortcut, isTextEditSaveShortcut } from "./text-editing";
import { resolveMediaAssetUrl } from "../sse-bus";
import { resolveTrackControls, useEditorStore } from "../store";

export type LayerPreviewDraft = {
  sequence: number;
  layerId: string;
  patch: EditableLayerPatch;
};

const MOTION_PRIMARY_TEXT_KEYS = ["title", "headline", "text", "quote"] as const;

export function extractMotionPrimaryText(layer: Pick<EditableLayer, "text" | "motionProps" | "name" | "componentId">): string {
  const mp = (layer.motionProps ?? {}) as Record<string, unknown>;
  for (const key of MOTION_PRIMARY_TEXT_KEYS) {
    if (typeof mp[key] === "string" && mp[key].trim().length > 0) return mp[key];
  }
  if (typeof layer.text === "string" && layer.text.trim().length > 0) return layer.text;
  const item = getMotionCatalogItem(layer.componentId);
  const defTitle = item?.defaultProps?.title;
  if (typeof defTitle === "string" && defTitle.trim().length > 0) return defTitle;
  return layer.name ?? "";
}

export function buildMotionTextPatch(
  layer: Pick<EditableLayer, "kind" | "text" | "motionProps" | "allowedEdits">,
  nextText: string,
): EditableLayerPatch {
  if (layer.kind !== "motion-component") {
    return { text: nextText };
  }
  const currentProps = { ...(layer.motionProps ?? {}) } as Record<string, unknown>;
  const existingKey = MOTION_PRIMARY_TEXT_KEYS.find((key) => typeof currentProps[key] === "string") ?? "title";
  const nextProps = { ...currentProps, [existingKey]: nextText };
  const patch: EditableLayerPatch = {};
  if (layer.allowedEdits.includes("motionProps")) {
    patch.motionProps = nextProps;
  }
  if (layer.allowedEdits.includes("text")) {
    patch.text = nextText;
  }
  if (!Object.keys(patch).length) {
    patch.motionProps = nextProps;
  }
  return patch;
}

export function ArtifactCanvas({
  artifact,
  assets,
  videoSrc,
  previewUrl,
  selectedLayerId,
  selectedLayerIds,
  onSelect,
  onSelectMany,
  onCommit,
  currentFrame,
  playing,
  previewDraft,
  captions,
  onCaptionCommit,
  onTimeChange,
  onPlayingChange,
  // M4 任务 4：hover 预览帧（来自时间线标尺 hover）。非 null 时，预览 iframe/video 临时 SEEK
  // 到该帧且强制暂停；null 时恢复到 currentFrame。播放头位置不受影响（剪映语义：hover 预览
  // 不移动播放头，离开标尺自动回到当前帧）。
  hoverPreviewFrame,
  aspectRatio = "16:9",
  onAspectChange,
  onToggleShortcuts,
  codeReplayActive = false,
  onToggleCodeReplay,
  onOpenFullShowcase,
  onLayerInteract,
  overlaySlot,
  hideControls = false,
  externalMuted,
  externalPlaybackSpeed,
  annotateMode = false,
  onToggleAnnotateMode,
  reviewThreads = [],
  pendingReviewCount = 0,
  onCreatePinReview,
  onOpenReviewList,
  onSelectReviewPin,
}: {
  artifact: VisualArtifact;
  assets: Asset[];
  videoSrc: string | null;
  previewUrl: string;
  selectedLayerId: string;
  selectedLayerIds: string[];
  onSelect: (layerId: string) => void;
  onSelectMany: (layerIds: string[]) => void;
  onCommit: (layerId: string, patch: EditableLayerPatch) => Promise<boolean>;
  currentFrame: number;
  playing: boolean;
  previewDraft: LayerPreviewDraft | null;
  captions: Caption[];
  onCaptionCommit: (captionId: string, text: string) => Promise<boolean>;
  onTimeChange: (frame: number) => void;
  onPlayingChange: (playing: boolean) => void;
  hoverPreviewFrame?: number | null;
  aspectRatio?: string;
  onAspectChange?: (aspect: "original" | "16:9" | "9:16" | "3:4" | "4:3" | "1:1") => void;
  onToggleShortcuts?: () => void;
  codeReplayActive?: boolean;
  onToggleCodeReplay?: () => void;
  onOpenFullShowcase?: () => void;
  onLayerInteract?: (layerId: string) => void;
  overlaySlot?: ReactNode;
  hideControls?: boolean;
  externalMuted?: boolean;
  externalPlaybackSpeed?: number;
  annotateMode?: boolean;
  onToggleAnnotateMode?: () => void;
  reviewThreads?: ReviewThread[];
  pendingReviewCount?: number;
  onCreatePinReview?: (input: { startFrame: number; pinX: number; pinY: number; text: string }) => Promise<void>;
  onOpenReviewList?: () => void;
  onSelectReviewPin?: (thread: ReviewThread) => void;
}) {
  const shellRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const blurBgVideoRef = useRef<HTMLVideoElement>(null);
  const previewRef = useRef<HTMLIFrameElement>(null);
  const previewAudioRef = useRef<HTMLVideoElement>(null);
  const previewAudioStarting = useRef(false);
  // 借鉴 OpenCut preview-viewport.tsx：独立视口尺寸 + Fit 基准倍率 + 用户缩放倍数 + 放大平移偏移
  const [viewportSize, setViewportSize] = useState<{ width: number; height: number }>({ width: 960, height: 540 });
  const [viewportZoom, setViewportZoom] = useState<number>(1);
  const [panOffset, setPanOffset] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const panDragRef = useRef<{ startX: number; startY: number; origX: number; origY: number } | null>(null);
  const [muted, setMuted] = useState(false);
  const resolvedMuted = externalMuted !== undefined ? externalMuted : muted;
  const [audioBlocked, setAudioBlocked] = useState(false);
  const [previewAudioSrc, setPreviewAudioSrc] = useState("");
  // Preview bridge 版本协商：0=未知，3=支持 transition/effects
  // iframe 加载后通过 BRIDGE_READY/PONG 上报版本，UI 侧据此判断能力
  const [bridgeVersion, setBridgeVersion] = useState(0);
  const [marquee, setMarquee] = useState<{ x0: number; y0: number; x1: number; y1: number } | null>(null);
  const [pendingPin, setPendingPin] = useState<{ pinX: number; pinY: number; frame: number } | null>(null);
  const [pinText, setPinText] = useState("");
  const [pinSaving, setPinSaving] = useState(false);
  const [useAssetVideoFallback, setUseAssetVideoFallback] = useState(false);
  const canvas = artifact.canvas;
  // M4 任务 4：hover 预览帧优先于 currentFrame。预览 iframe/video SEEK 到该帧；
  // 播放头位置（currentFrame）不受影响，hover 离开后回到 currentFrame。
  const effectiveFrame = playing ? currentFrame : (hoverPreviewFrame ?? currentFrame);
  // SRT 导入提交后的 project 更新可能与外层 artifact 刷新交错。直接订阅项目字幕，
  // 在父组件传入的快照尚未刷新时仍可立即显示当前字幕；两者一致时优先用显式 prop。
  const storeCaptions = useEditorStore((store) => store.project.captions);
  const captionSource = captions.length ? captions : storeCaptions;
  const captionTimeMs = canvas ? effectiveFrame / canvas.fps * 1_000 : -1;
  const activeCaption = canvas
    ? captionSource.find((caption) => captionTimeMs >= Number(caption.startMs) && captionTimeMs < Number(caption.endMs))
    : undefined;
  // 严格 guard：previewUrl 必须为有效 http(s) URL 才允许计算 origin 并 postMessage
  const safePreviewUrl = previewUrl && /^https?:\/\//.test(previewUrl) ? previewUrl : "";
  const previewOrigin = safePreviewUrl ? new URL(safePreviewUrl).origin : "*";
  // 轨道控件状态（mute/hide/solo）与 SpaceCut 衬底/倍速：从全局 store 读取
  const trackControls = useEditorStore((store) => store.trackControls);
  const storePlaybackSpeed = useEditorStore((store) => store.playbackSpeed);
  const playbackSpeed = externalPlaybackSpeed !== undefined ? externalPlaybackSpeed : storePlaybackSpeed;
  const setPlaybackSpeed = useEditorStore((store) => store.setPlaybackSpeed);
  const canvasBackdrop = useEditorStore((store) => store.canvasBackdrop);
  const canvasBackdropCustomUrl = useEditorStore((store) => store.canvasBackdropCustomUrl);
  const canvasRoundedPadding = useEditorStore((store) => store.canvasRoundedPadding);
  const videoPadding = useEditorStore((store) => store.videoPadding);
  const videoRadius = useEditorStore((store) => store.videoRadius);
  const videoShadow = useEditorStore((store) => store.videoShadow);
  const canvasFillMode = useEditorStore((store) => store.canvasFillMode);
  const effectiveFillMode: "cover" | "blur" | "backdrop" | "contain" = canvasFillMode;
  const hasStageBackdrop = canvasBackdrop !== "solid-dark" || Boolean(canvasBackdropCustomUrl);
  const useFramedCard = hasStageBackdrop || videoPadding > 0 || videoRadius > 0;
  const stageElRef = useRef<HTMLDivElement>(null);
  // 实时读取当前帧生效的分段特效（来自时间轴「特效」轨，离开片段自动平滑恢复）
  const activeStageFxLayers = artifact.editableLayers.filter((layer) => {
    if (layer.deleted || !layer.visible) return false;
    if (!isStageEffectLayer(layer)) return false;
    if (resolveTrackControls(layer.id, layer.kind, trackControls).hidden) return false;
    return effectiveFrame >= layer.startFrame && effectiveFrame < layer.startFrame + layer.durationFrames;
  });
  const activeTiltLayer = [...activeStageFxLayers].reverse().find((l) => getStageEffectType(l) === "tilt3d");
  const activeTilt = activeTiltLayer ? readTilt3dProps(activeTiltLayer) : null;
  const is3dTiltActive = Boolean(activeTilt && (Math.abs(activeTilt.rotateX) > 0.1 || Math.abs(activeTilt.rotateY) > 0.1));
  const activeMagnifierLayers = activeStageFxLayers.filter((l) => getStageEffectType(l) === "magnifier");
  const anyAudioMuted = artifact.editableLayers.some((layer) => !layer.deleted && layer.kind === "audio" && resolveTrackControls(layer.id, layer.kind, trackControls).muted);
  const nonDeletedAudioLayers = artifact.editableLayers.filter((layer) => !layer.deleted && layer.kind === "audio");
  const allAudioSilent = nonDeletedAudioLayers.length > 0 && nonDeletedAudioLayers.every((layer) => (
    !layer.visible
    || (layer.volume !== undefined && layer.volume <= 0.001)
    || resolveTrackControls(layer.id, layer.kind, trackControls).muted
  ));
  const nonDeletedLayers = artifact.editableLayers.filter((layer) => !layer.deleted);
  const { main: mainVisualLayers, overlay: overlayVisualLayers, cam: camVisualLayers } = partitionVisualTrackLayers(nonDeletedLayers, canvas);
  const mainVisualIdSet = new Set(mainVisualLayers.map((layer) => layer.id));
  const camVisualIdSet = new Set(camVisualLayers.map((layer) => layer.id));
  const overlaySlotMap = assignOverlayTrackSlots(overlayVisualLayers);

  const baseUnderlayLayer = videoSrc && canvas
    ? mainVisualLayers.find((layer) => layer.kind === "video" && layer.startFrame === 0 && !(parseFloat(String(layer.borderRadius ?? "0")) > 0) && layer.width >= canvas.width && layer.height >= canvas.height)
    : undefined;
  const baseUnderlayLayerId = baseUnderlayLayer?.id;
  const primaryVideoLayer = mainVisualLayers.find((layer) => layer.kind === "video" && layer.startFrame === 0)
    ?? mainVisualLayers.find((layer) => layer.kind === "video");
  const fallbackAssetVideoSrc = baseUnderlayLayer?.assetId
    ? resolveMediaAssetUrl(baseUnderlayLayer.assetId)
    : null;
  const basePosterAssetId = baseUnderlayLayer?.assetId ?? primaryVideoLayer?.assetId;
  const basePosterUrl = basePosterAssetId
    ? `/api/assets/thumb?id=${encodeURIComponent(basePosterAssetId)}`
    : undefined;
  const resolvedVideoSrc = useAssetVideoFallback && fallbackAssetVideoSrc ? fallbackAssetVideoSrc : videoSrc;
  const activeMainVideoLayer = mainVisualLayers.find((layer) => (
    layer.kind === "video"
    && effectiveFrame >= layer.startFrame
    && effectiveFrame < layer.startFrame + layer.durationFrames
  ));
  const baseUnderlayTarget = activeMainVideoLayer ?? baseUnderlayLayer ?? primaryVideoLayer;
  const baseUnderlayDisabled = Boolean(
    baseUnderlayTarget
    && (!baseUnderlayTarget.visible || resolveTrackControls(baseUnderlayTarget.id, baseUnderlayTarget.kind, trackControls).hidden),
  );
  const baseUnderlayMuted = Boolean(
    baseUnderlayDisabled
    || (baseUnderlayTarget
      && ((baseUnderlayTarget.volume !== undefined && baseUnderlayTarget.volume <= 0.001)
        || resolveTrackControls(baseUnderlayTarget.id, baseUnderlayTarget.kind, trackControls).muted))
    || (baseUnderlayLayer
      && ((baseUnderlayLayer.volume !== undefined && baseUnderlayLayer.volume <= 0.001)
        || resolveTrackControls(baseUnderlayLayer.id, baseUnderlayLayer.kind, trackControls).muted)),
  );
  const hasDedicatedAudioTrack = nonDeletedAudioLayers.length > 0;
  const baseVideoAudioMuted = Boolean(resolvedMuted || baseUnderlayMuted || hasDedicatedAudioTrack);
  const previewAudioMuted = Boolean(resolvedMuted || baseUnderlayMuted || allAudioSilent || hasDedicatedAudioTrack || (nonDeletedAudioLayers.length === 1 && anyAudioMuted));
  const activeImportedAudio = artifact.editableLayers.filter((layer) => !layer.deleted && layer.visible && layer.assetId
    && effectiveFrame >= layer.startFrame && effectiveFrame < layer.startFrame + layer.durationFrames)
    .map((layer) => ({ layer, asset: assets.find((asset) => asset.id === layer.assetId) }))
    .filter((entry): entry is { layer: EditableLayer; asset: Asset } => Boolean(entry.asset) && entry.asset!.kind === "audio");
  const activeBackdropBlur = artifact.editableLayers.reduce((maxBlur, layer) => {
    if (layer.deleted || !layer.visible || layer.kind !== "motion-component") return maxBlur;
    if (effectiveFrame < layer.startFrame || effectiveFrame >= layer.startFrame + layer.durationFrames) return maxBlur;
    const blur = Number((layer.motionProps as Record<string, unknown> | undefined)?.backdropBlur ?? 0);
    return Number.isFinite(blur) && blur > maxBlur ? blur : maxBlur;
  }, 0);

  // 借鉴 OpenCut preview-viewport.tsx：独立监听视口区（不含底部播放条），确定性计算 Fit 倍率与缩放居中
  useEffect(() => {
    const vp = viewportRef.current;
    if (!vp) return;
    const measure = () => {
      setViewportSize({ width: Math.max(160, vp.clientWidth), height: Math.max(120, vp.clientHeight) });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(vp);
    return () => observer.disconnect();
  }, []);

  // 画幅分辨率变化（横屏 ↔ 竖屏 ↔ 3:4）时，像 OpenCut 一样自动恢复 Fit 适配并回正平移
  useEffect(() => {
    setViewportZoom(1);
    setPanOffset({ x: 0, y: 0 });
  }, [canvas?.width, canvas?.height]);

  const padX = 28;
  const padY = 24;
  const fitScale = canvas
    ? Math.max(
        0.05,
        Math.min(
          Math.max(40, viewportSize.width - padX) / Math.max(1, canvas.width),
          Math.max(40, viewportSize.height - padY) / Math.max(1, canvas.height),
        ),
      )
    : 1;
  const scale = fitScale * viewportZoom;
  const isAtFit = Math.abs(viewportZoom - 1) < 0.01;
  const zoomPercent = Math.round(scale * 100);
  const canPanViewport = viewportZoom > 1.01;

  useEffect(() => {
    const vp = viewportRef.current;
    if (!vp) return;
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      const factor = event.deltaY > 0 ? 0.9 : 1.1;
      setViewportZoom((prev) => {
        const next = Math.max(0.25, Math.min(4, prev * factor));
        if (next <= 1.01) setPanOffset({ x: 0, y: 0 });
        return next;
      });
    };
    vp.addEventListener("wheel", onWheel, { passive: false });
    return () => vp.removeEventListener("wheel", onWheel);
  }, []);

  useEffect(() => {
    setUseAssetVideoFallback(false);
  }, [videoSrc, artifact.artifactId]);

  const paintInitialVideoFrame = (el: HTMLVideoElement | null) => {
    if (!el || !canvas) return;
    const target = effectiveFrame / canvas.fps;
    // Windows Electron (Media Foundation) 对 0 -> 0.001s 的子帧 seek 偶发忽略导致首帧黑屏，
    // 轻拨至 0.04s（<= 0.08s 同步容差）可稳定触发首帧解码与画面合成。
    const desired = target <= 0.001 && Number.isFinite(el.duration) && el.duration > 0.1 ? 0.04 : target;
    try {
      if (Math.abs(el.currentTime - desired) > 0.005 || el.readyState < 2) {
        el.currentTime = desired;
      }
    } catch {
      /* ignore seek before metadata */
    }
  };

  useEffect(() => {
    const video = videoRef.current;
    if (video && video.readyState >= 1) {
      paintInitialVideoFrame(video);
    }
    const bgVideo = blurBgVideoRef.current;
    if (bgVideo && bgVideo.readyState >= 1) {
      paintInitialVideoFrame(bgVideo);
    }
  }, [resolvedVideoSrc, canvas?.width, canvas?.height]);

  useEffect(() => {
    const time = canvas ? effectiveFrame / canvas.fps : 0;
    const video = videoRef.current;
    if (video && canvas && Math.abs(video.currentTime - time) > .08) video.currentTime = time;
    const bgVideo = blurBgVideoRef.current;
    if (bgVideo && canvas && Math.abs(bgVideo.currentTime - time) > .08) bgVideo.currentTime = time;
  }, [canvas, effectiveFrame]);

  useEffect(() => {
    if (videoRef.current) videoRef.current.playbackRate = playbackSpeed;
    if (blurBgVideoRef.current) blurBgVideoRef.current.playbackRate = playbackSpeed;
  }, [playbackSpeed]);

  useEffect(() => {
    if (videoRef.current) {
      videoRef.current.muted = baseVideoAudioMuted;
    }
  }, [baseVideoAudioMuted]);

  // 组件卸载时立即暂停所有预览音视频，防止切页/关闭残留声音
  useEffect(() => {
    return () => {
      try { videoRef.current?.pause(); } catch { /* ignore */ }
      try { blurBgVideoRef.current?.pause(); } catch { /* ignore */ }
      try { previewAudioRef.current?.pause(); } catch { /* ignore */ }
      const nodes = shellRef.current?.querySelectorAll<HTMLMediaElement>(".kanvis-imported-media") ?? [];
      nodes.forEach((el) => {
        try { el.pause(); } catch { /* ignore */ }
      });
    };
  }, []);

  useEffect(() => {
    const video = videoRef.current;
    const bgVideo = blurBgVideoRef.current;
    if (!video) return;
    if (playing) {
      void video.play().catch(() => onPlayingChange(false));
      if (bgVideo) void bgVideo.play().catch(() => undefined);
    } else {
      video.pause();
      if (bgVideo) bgVideo.pause();
    }
  }, [onPlayingChange, playing, effectiveFillMode]);
  useEffect(() => {
    setPreviewAudioSrc("");
    setBridgeVersion(0);
    if (!safePreviewUrl) return;
    const receive = (event: MessageEvent) => {
      if (event.source !== previewRef.current?.contentWindow || event.origin !== previewOrigin) return;
      const message = event.data as { type?: unknown; audioSrc?: unknown; bridgeVersion?: unknown } | null;
      if (!message) return;
      // 版本协商：BRIDGE_READY（iframe 主动上报）和 PONG（响应 PING）
      if ((message.type === "KANVIS_PREVIEW_BRIDGE_READY" || message.type === "KANVIS_PREVIEW_PONG") && typeof message.bridgeVersion === "number") {
        setBridgeVersion(message.bridgeVersion);
      }
      if (message.type !== "KANVIS_PREVIEW_MEDIA" || typeof message.audioSrc !== "string") return;
      setAudioBlocked(false);
      setPreviewAudioSrc(resolvePreviewMediaUrl(safePreviewUrl, message.audioSrc));
    };
    window.addEventListener("message", receive);
    // 主动探测 bridge 版本（iframe 可能已加载，PING 触发 PONG 响应）
    previewRef.current?.contentWindow?.postMessage({ type: "KANVIS_PREVIEW_PING" }, previewOrigin);
    previewRef.current?.contentWindow?.postMessage({ type: "KANVIS_PREVIEW_DISCOVER_MEDIA" }, previewOrigin);
    return () => window.removeEventListener("message", receive);
  }, [previewOrigin, safePreviewUrl]);
  // 版本协商结果：bridgeVersion < 3 时不支持转场/特效预览，输出开发警告
  useEffect(() => {
    if (bridgeVersion > 0 && bridgeVersion < 3) {
      console.warn(`[Kanvis] Preview bridge v${bridgeVersion} 不支持转场/特效实时预览，请刷新预览或更新 HyperFrames 引擎。`);
    }
  }, [bridgeVersion]);
  useEffect(() => {
    const audio = previewAudioRef.current;
    if (!audio || !canvas) return;
    const time = currentFrame / canvas.fps;
    audio.muted = previewAudioMuted;
    if (Math.abs(audio.currentTime - time) > (playing ? .22 : .04)) audio.currentTime = time;
    if (!playing) { previewAudioStarting.current = false; audio.pause(); return; }
    if (audio.paused && !previewAudioStarting.current && !audioBlocked) {
      previewAudioStarting.current = true;
      void audio.play().then(() => { previewAudioStarting.current = false; setAudioBlocked(false); }).catch((error: unknown) => {
        previewAudioStarting.current = false;
        console.warn("KANVIS_PREVIEW_AUDIO_PLAY_FAILED", error);
        setAudioBlocked(true);
      });
    }
  }, [audioBlocked, canvas, currentFrame, playing, previewAudioMuted, previewAudioSrc]);
  useEffect(() => {
    if (!safePreviewUrl || !canvas) return;
    // M4 任务 4：hover 预览帧优先。effectiveFrame = hoverPreviewFrame ?? currentFrame，
    // hover 时 iframe SEEK 到 hover 帧（playing 由 EditorShell 在 onHoverPreview 中置 false）。
    previewRef.current?.contentWindow?.postMessage({ type: "KANVIS_PREVIEW_SEEK", time: effectiveFrame / canvas.fps, playing, muted: previewAudioMuted }, previewOrigin);
  }, [canvas, effectiveFrame, playing, previewAudioMuted, previewOrigin, safePreviewUrl]);
  useEffect(() => {
    if (!canvas) return;
    const media = shellRef.current?.querySelectorAll<HTMLMediaElement>(".kanvis-imported-media") ?? [];
    const driftLimit = playing ? Math.max(0.35, 0.25 * playbackSpeed) : 0.04;
    media.forEach((element) => {
      const startFrame = Number(element.dataset.startFrame ?? 0);
      const durationFrames = Math.max(1, Number(element.dataset.durationFrames ?? 1));
      const mediaStartFrame = Number(element.dataset.mediaStartFrame ?? 0);
      const baseVolume = Math.max(0, Math.min(2, Number(element.dataset.volume ?? 1)));
      const fadeInMs = Math.max(0, Number(element.dataset.fadeInMs ?? 0));
      const fadeOutMs = Math.max(0, Number(element.dataset.fadeOutMs ?? 0));
      const layerMuted = element.dataset.layerMuted === "1";

      const elapsedMs = Math.max(0, ((effectiveFrame - startFrame) / canvas.fps) * 1000);
      const totalMs = (durationFrames / canvas.fps) * 1000;
      const remainMs = Math.max(0, totalMs - elapsedMs);
      let gain = baseVolume;
      if (fadeInMs > 0 && elapsedMs < fadeInMs) gain *= Math.max(0, elapsedMs / fadeInMs);
      if (fadeOutMs > 0 && remainMs < fadeOutMs) gain *= Math.max(0, remainMs / fadeOutMs);

      const target = Math.max(0, (effectiveFrame - startFrame + mediaStartFrame) / canvas.fps);
      if (!element.seeking && Math.abs(element.currentTime - target) > driftLimit) {
        try { element.currentTime = target; } catch {}
      }
      if (Math.abs(element.playbackRate - playbackSpeed) > 0.001) {
        try { element.playbackRate = playbackSpeed; } catch {}
      }
      const nextVol = Math.max(0, Math.min(1, gain));
      if (Math.abs(element.volume - nextVol) > 0.005) element.volume = nextVol;
      const nextMuted = resolvedMuted || layerMuted || gain <= 0.001;
      if (element.muted !== nextMuted) element.muted = nextMuted;
      if (playing) {
        if (element.paused) void element.play().catch(() => undefined);
      } else if (!element.paused) {
        element.pause();
      }
    });
  }, [activeImportedAudio, canvas, effectiveFrame, playbackSpeed, playing, resolvedMuted, trackControls]);
  useEffect(() => {
    if (!safePreviewUrl) return;
    previewRef.current?.contentWindow?.postMessage({ type: "KANVIS_PREVIEW_SYNC_LAYERS", layers: artifact.editableLayers }, previewOrigin);
  }, [artifact.editRevision, artifact.editableLayers, previewOrigin, safePreviewUrl]);
  // B3 修复:把 UI 层的 trackControls(hidden/muted)同步给 preview iframe，
  // 不然小眼睛在 UI 上变了但 engine 里的元素不会消失
  useEffect(() => {
    if (!safePreviewUrl) return;
    const serialized: Record<string, { hidden: boolean; muted: boolean }> = {};
    artifact.editableLayers.forEach((layer) => {
      const resolved = resolveTrackControls(layer.id, layer.kind, trackControls);
      if (resolved.hidden || resolved.muted) serialized[layer.id] = resolved;
    });
    previewRef.current?.contentWindow?.postMessage({ type: "KANVIS_PREVIEW_SYNC_TRACK_CONTROLS", trackControls: serialized }, previewOrigin);
  }, [artifact.editableLayers, previewOrigin, safePreviewUrl, trackControls]);
  useEffect(() => {
    if (!safePreviewUrl || !previewDraft) return;
    previewRef.current?.contentWindow?.postMessage({
      type: "KANVIS_PREVIEW_LAYER_DRAFT",
      layer: { id: previewDraft.layerId, ...previewDraft.patch },
    }, previewOrigin);
  }, [previewDraft, previewOrigin, safePreviewUrl]);

  if (!canvas) return <div className="artifact-canvas-empty">该视频没有声明可编辑画布。</div>;
  const stagePoint = (event: ReactPointerEvent<HTMLDivElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    return { x: (event.clientX - rect.left) / scale, y: (event.clientY - rect.top) / scale };
  };
  const finishMarquee = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!marquee) return;
    const point = stagePoint(event);
    const left = Math.min(marquee.x0, point.x), right = Math.max(marquee.x0, point.x);
    const top = Math.min(marquee.y0, point.y), bottom = Math.max(marquee.y0, point.y);
    if (right - left < 4 && bottom - top < 4) onSelectMany([]);
    else onSelectMany(artifact.editableLayers.filter((layer) => !layer.deleted && layer.visible && currentFrame >= layer.startFrame && currentFrame < layer.startFrame + layer.durationFrames && layer.x < right && layer.x + layer.width > left && layer.y < bottom && layer.y + layer.height > top).map((layer) => layer.id));
    setMarquee(null);
    try { event.currentTarget.releasePointerCapture(event.pointerId); } catch { /* already released */ }
  };
  const togglePlayback = () => {
    if (safePreviewUrl) {
      const nextPlaying = !playing;
      const audio = previewAudioRef.current;
      if (audio) {
        audio.currentTime = currentFrame / canvas.fps;
        if (nextPlaying && audio.paused) {
          previewAudioStarting.current = true;
          audio.muted = muted;
          void audio.play().then(() => { previewAudioStarting.current = false; setAudioBlocked(false); }).catch((error: unknown) => {
            previewAudioStarting.current = false;
            console.warn("KANVIS_PREVIEW_AUDIO_PLAY_FAILED", error);
            setAudioBlocked(true);
          });
        } else if (!nextPlaying) { previewAudioStarting.current = false; audio.pause(); }
      }
      previewRef.current?.contentWindow?.postMessage({ type: "KANVIS_PREVIEW_SEEK", time: currentFrame / canvas.fps, playing: nextPlaying, muted }, previewOrigin);
      onPlayingChange(nextPlaying);
      return;
    }
    const video = videoRef.current;
    if (!video) {
      onPlayingChange(!playing);
      return;
    }
    if (video.paused) {
      void video.play().then(() => onPlayingChange(true)).catch(() => onPlayingChange(false));
    } else {
      video.pause();
      onPlayingChange(false);
    }
  };
  const toggleAudio = () => {
    const audio = previewAudioRef.current;
    if (audioBlocked && !muted && audio) {
      previewAudioStarting.current = true;
      audio.muted = false;
      void audio.play().then(() => { previewAudioStarting.current = false; setAudioBlocked(false); }).catch((error: unknown) => {
        previewAudioStarting.current = false;
        console.warn("KANVIS_PREVIEW_AUDIO_PLAY_FAILED", error);
        setAudioBlocked(true);
      });
      return;
    }
    const nextMuted = !muted;
    setMuted(nextMuted);
    if (audio) audio.muted = nextMuted;
  };
  const cycleSpeed = () => {
    const steps = [1, 1.25, 1.5, 2];
    const idx = steps.findIndex((s) => Math.abs(s - playbackSpeed) < 0.05);
    setPlaybackSpeed(steps[(idx + 1) % steps.length] ?? 1);
  };
  const submitPendingPin = async () => {
    const text = pinText.trim();
    if (!pendingPin || !text || pinSaving || !onCreatePinReview) return;
    setPinSaving(true);
    try {
      await onCreatePinReview({
        startFrame: pendingPin.frame,
        pinX: pendingPin.pinX,
        pinY: pendingPin.pinY,
        text,
      });
      setPinText("");
      setPendingPin(null);
    } finally {
      setPinSaving(false);
    }
  };
  const visiblePins = reviewThreads
    .map((thread, idx) => ({ thread, index: idx + 1 }))
    .filter(({ thread }) => {
      if (thread.pinX === undefined || thread.pinY === undefined) return false;
      const start = thread.startFrame;
      const end = thread.endFrame ?? start;
      const margin = Math.round(canvas.fps * 2.5);
      return effectiveFrame >= start - margin && effectiveFrame <= end + margin;
    });
  return (
    <div className={`artifact-canvas-shell ${annotateMode ? "is-annotate-mode" : ""}`} ref={shellRef}>
      {/* 两段式架构第 1 行：纯净深色工作区视口，画布背景（3:4/9:16/16:9）直接渲染在画布内部 */}
      <div
        ref={viewportRef}
        className={`sc-viewport-area ${canPanViewport ? "can-pan" : ""}`}
        onPointerDown={(event) => {
          if (event.button === 1 && canPanViewport) {
            event.preventDefault();
            panDragRef.current = { startX: event.clientX, startY: event.clientY, origX: panOffset.x, origY: panOffset.y };
            event.currentTarget.setPointerCapture(event.pointerId);
          }
        }}
        onPointerMove={(event) => {
          const pd = panDragRef.current;
          if (!pd) return;
          setPanOffset({ x: pd.origX + (event.clientX - pd.startX), y: pd.origY + (event.clientY - pd.startY) });
        }}
        onPointerUp={(event) => {
          if (!panDragRef.current) return;
          panDragRef.current = null;
          try { event.currentTarget.releasePointerCapture(event.pointerId); } catch { /* ignore */ }
        }}
        onPointerCancel={(event) => {
          panDragRef.current = null;
          try { event.currentTarget.releasePointerCapture(event.pointerId); } catch { /* ignore */ }
        }}
      >
      <div
        ref={stageElRef}
        className={`artifact-canvas-stage backdrop-${canvasBackdrop} ${is3dTiltActive ? "is-3d-tilted" : ""} ${is3dTiltActive && activeTilt?.glossRim ? "has-gloss-rim" : ""}`}
        onPointerDown={(event) => {
          if (annotateMode) return;
          if (event.target !== event.currentTarget && !(event.target as HTMLElement).classList.contains("artifact-canvas-dim")) return;
          const point = stagePoint(event);
          setMarquee({ x0: point.x, y0: point.y, x1: point.x, y1: point.y });
          try { event.currentTarget.setPointerCapture(event.pointerId); } catch { /* ignore */ }
        }}
        onPointerMove={(event) => { if (!marquee) return; const point = stagePoint(event); setMarquee((current) => current ? { ...current, x1: point.x, y1: point.y } : null); }}
        onPointerUp={finishMarquee}
        onPointerCancel={(event) => {
          setMarquee(null);
          try { event.currentTarget.releasePointerCapture(event.pointerId); } catch { /* ignore */ }
        }}
        style={{
          width: canvas.width,
          height: canvas.height,
          ...(canvasBackdrop === "custom-image" && canvasBackdropCustomUrl
            ? { backgroundImage: `url("${canvasBackdropCustomUrl}")`, backgroundSize: "cover", backgroundPosition: "center" }
            : {}),
          transform: is3dTiltActive && activeTilt
            ? `translate(calc(-50% + ${panOffset.x}px), calc(-50% + ${panOffset.y}px)) perspective(${activeTilt.perspective}px) scale(${scale * activeTilt.scale}) rotateX(${activeTilt.rotateX}deg) rotateY(${activeTilt.rotateY}deg)`
            : `translate(calc(-50% + ${panOffset.x}px), calc(-50% + ${panOffset.y}px)) scale(${scale})`,
          ...(is3dTiltActive && activeTilt && activeTilt.radius > 0 ? { borderRadius: `${activeTilt.radius}px` } : {}),
          ...(is3dTiltActive && activeTilt?.shadow ? { boxShadow: "0 46px 110px rgba(0, 0, 0, 0.72), 0 18px 40px rgba(0, 0, 0, 0.45), 0 0 0 1px rgba(255, 255, 255, 0.18)" } : {}),
        }}
      >
        {/* 互斥渲染：safePreviewUrl（实时引擎 iframe，http 已校验）优先，videoSrc（成片播放 video）兜底。
         * 关键：即使 prop 为空字符串也不能挂元素——<video src=""> 会让浏览器解析为相对路径，
         * 发起 /api/artifact-output?index=0 这种无效请求并以 ERR_ABORTED 结束。
         */}
        {safePreviewUrl ? (
          <iframe
            allow="autoplay"
            className="artifact-canvas-video artifact-live-composition"
            onLoad={() => {
              previewRef.current?.contentWindow?.postMessage({ type: "KANVIS_PREVIEW_DISCOVER_MEDIA" }, previewOrigin);
              previewRef.current?.contentWindow?.postMessage({ type: "KANVIS_PREVIEW_SYNC_LAYERS", layers: artifact.editableLayers }, previewOrigin);
              previewRef.current?.contentWindow?.postMessage({ type: "KANVIS_PREVIEW_SEEK", time: currentFrame / canvas.fps, playing, muted }, previewOrigin);
              if (previewDraft) previewRef.current?.contentWindow?.postMessage({ type: "KANVIS_PREVIEW_LAYER_DRAFT", layer: { id: previewDraft.layerId, ...previewDraft.patch } }, previewOrigin);
            }}
            ref={previewRef}
            src={safePreviewUrl}
            title="HyperFrames 实时特效画布"
          />
        ) : null}
        {/* 竖屏/3:4 模糊背景填充层：保留原片完整宽度同时消除上下死黑边 */}
        {effectiveFillMode === "blur" && !baseUnderlayDisabled && resolvedVideoSrc && (resolvedVideoSrc.startsWith("http") || resolvedVideoSrc.startsWith("/api/")) ? (
          <video
            aria-hidden="true"
            className="kanvis-blur-underlay"
            controls={false}
            muted
            onLoadedMetadata={(event) => paintInitialVideoFrame(event.currentTarget)}
            playsInline
            preload="metadata"
            ref={blurBgVideoRef}
            src={resolvedVideoSrc}
          />
        ) : null}
        {/* 口播底片：画布背景在底层，原视频按边距/圆角/投影居中浮在画布内 */}
        {resolvedVideoSrc && (resolvedVideoSrc.startsWith("http") || resolvedVideoSrc.startsWith("/api/")) ? (
          useFramedCard ? (
            <div
              className="kanvis-framed-video-wrap"
              style={{ padding: `${videoPadding}px` }}
            >
              <video
                className="kanvis-framed-video-el"
                controls={false}
                muted={baseVideoAudioMuted}
                onEnded={() => onPlayingChange(false)}
                onError={() => {
                  if (!useAssetVideoFallback && fallbackAssetVideoSrc) setUseAssetVideoFallback(true);
                }}
                onLoadedMetadata={(event) => paintInitialVideoFrame(event.currentTarget)}
                onPause={() => onPlayingChange(false)}
                onPlay={() => onPlayingChange(true)}
                onTimeUpdate={(event) => { if (!safePreviewUrl) onTimeChange(Math.round(event.currentTarget.currentTime * canvas.fps)); }}
                playsInline
                poster={basePosterUrl}
                preload="metadata"
                ref={videoRef}
                src={resolvedVideoSrc}
                style={{
                  borderRadius: `${videoRadius}px`,
                  boxShadow: videoShadow
                    ? "0 28px 72px rgba(0, 0, 0, 0.52), 0 8px 24px rgba(0, 0, 0, 0.32), 0 0 0 1px rgba(255, 255, 255, 0.12)"
                    : "none",
                  ...(baseUnderlayDisabled ? { opacity: 0 } : {}),
                  ...(activeBackdropBlur > 0 ? { filter: `blur(${activeBackdropBlur}px)`, transform: "scale(1.02)" } : {}),
                }}
              />
            </div>
          ) : (
            <video
              className={safePreviewUrl ? "kanvis-base-underlay" : "artifact-canvas-video"}
              controls={false}
              muted={baseVideoAudioMuted}
              onEnded={() => onPlayingChange(false)}
              onError={() => {
                if (!useAssetVideoFallback && fallbackAssetVideoSrc) setUseAssetVideoFallback(true);
              }}
              onLoadedMetadata={(event) => paintInitialVideoFrame(event.currentTarget)}
              onPause={() => onPlayingChange(false)}
              onPlay={() => onPlayingChange(true)}
              onTimeUpdate={(event) => { if (!safePreviewUrl) onTimeChange(Math.round(event.currentTarget.currentTime * canvas.fps)); }}
              playsInline
              poster={basePosterUrl}
              preload="metadata"
              ref={videoRef}
              src={resolvedVideoSrc}
              style={{
                objectFit: effectiveFillMode === "cover" ? "cover" : "contain",
                objectPosition: effectiveFillMode === "cover" ? "50% 25%" : "50% 50%",
                background: effectiveFillMode === "blur" ? "transparent" : undefined,
                ...(baseUnderlayDisabled ? { opacity: 0 } : {}),
                ...(activeBackdropBlur > 0 ? { filter: `blur(${activeBackdropBlur}px)`, transform: "scale(1.03)" } : {}),
              }}
            />
          )
        ) : null}
        {/* previewAudioSrc 同样禁止空字符串挂载；http/https 同源或本引擎相对路径才允许 */}
        {previewAudioSrc && (previewAudioSrc.startsWith("http") || previewAudioSrc.startsWith("/")) ? (
          <video aria-hidden="true" className="artifact-preview-audio-source" muted={previewAudioMuted} playsInline preload="metadata" ref={previewAudioRef} src={previewAudioSrc} />
        ) : null}
        {activeImportedAudio.map(({ layer, asset }) => (
          <audio
            className="kanvis-imported-media"
            data-duration-frames={layer.durationFrames}
            data-fade-in-ms={layer.fadeInMs ?? 0}
            data-fade-out-ms={layer.fadeOutMs ?? 0}
            data-layer-muted={resolveTrackControls(layer.id, layer.kind, trackControls).muted ? "1" : "0"}
            data-media-start-frame={layer.mediaStartFrame ?? 0}
            data-start-frame={layer.startFrame}
            data-volume={layer.volume ?? 1}
            key={layer.id}
            preload="metadata"
            src={resolveMediaAssetUrl(asset.id)}
          />
        ))}
        <div className="artifact-canvas-dim" />
        {(() => {
          const activeRenderItems = artifact.editableLayers
            .map((layer, orderIndex) => ({ layer, orderIndex }))
            .filter(({ layer }) => !layer.deleted && layer.visible
              && !isStageEffectLayer(layer)
              && !resolveTrackControls(layer.id, layer.kind, trackControls).hidden
              && layer.allowedEdits.some((property) => ["x", "y", "width", "height", "rotation", "opacity", "visible", "locked", "text", "motionProps"].includes(property))
              && effectiveFrame >= layer.startFrame
              && effectiveFrame < layer.startFrame + layer.durationFrames)
            .map(({ layer, orderIndex }) => {
              const overlaySlot = overlaySlotMap.get(layer.id);
              const isStageMotion = layer.kind === "motion-component"
                && (layer.motionProps as Record<string, unknown> | undefined)?._trackRole === "stage";
              const zIndex = layer.id === baseUnderlayLayerId
                ? 2
                : mainVisualIdSet.has(layer.id)
                  ? 5 + (orderIndex % 5)
                  : isStageMotion
                    ? 15 + (orderIndex % 5)
                    : overlaySlot !== undefined
                      ? 20 + overlaySlot * 10 + (orderIndex % 5)
                      : camVisualIdSet.has(layer.id)
                        ? (layer.kind === "image" ? 125 : 120) + (orderIndex % 5)
                        : layer.kind === "caption"
                          ? 150 + (orderIndex % 10)
                          : 130 + (orderIndex % 10);
              return { layer, orderIndex, zIndex };
            });

          // 播放时跳过被上层真正不透明的全屏视频完全遮挡的底层视频解码，减少并发硬件解码负载；
          // 但绝不将带 Alpha 透明通道的 .webm / .mov / 抠像 / 前景叠加视频误判为不透明遮挡层！
          let maxOpaqueFullFrameVideoZ = -1;
          if (playing) {
            for (const item of activeRenderItems) {
              const l = item.layer;
              if (
                l.kind === "video"
                && l.x <= 0
                && l.y <= 0
                && l.width >= canvas.width
                && l.height >= canvas.height
                && l.opacity >= 0.99
                && !(parseFloat(String(l.borderRadius ?? "0")) > 0)
              ) {
                const itemAsset = l.assetId ? assets.find((a) => a.id === l.assetId) : undefined;
                if (!isVideoAssetPotentiallyTransparent(itemAsset) && item.zIndex > maxOpaqueFullFrameVideoZ) {
                  maxOpaqueFullFrameVideoZ = item.zIndex;
                }
              }
            }
          }

          return activeRenderItems.map(({ layer, zIndex }) => {
            const occludedVideo = playing && layer.kind === "video" && maxOpaqueFullFrameVideoZ > zIndex;
            const layerAsset = (layer.id === baseUnderlayLayerId || occludedVideo)
              ? undefined
              : (layer.assetId ? assets.find((asset) => asset.id === layer.assetId) : undefined);
            return (
          <LayerBox
            key={layer.id}
            layer={layer}
            asset={layerAsset}
            isPrimaryFullFrame={Boolean(layer.id === primaryVideoLayer?.id && !(parseFloat(String(layer.borderRadius ?? "0")) > 0))}
            canvasFillMode={effectiveFillMode}
            videoPadding={useFramedCard ? videoPadding : 0}
            videoRadius={useFramedCard ? videoRadius : 0}
            videoShadow={useFramedCard ? videoShadow : false}
            zIndex={zIndex}
            currentFrame={effectiveFrame}
            playing={playing}
            playbackSpeed={playbackSpeed}
            fps={canvas.fps}
            scale={scale}
            isLiveEngine={Boolean(safePreviewUrl)}
            selected={layer.id === selectedLayerId}
            activeCaption={layer.kind === "caption" ? activeCaption : undefined}
            onSelect={() => {
              onLayerInteract?.(layer.id);
              onSelect(layer.id);
            }}
            onDraft={(patch) => previewRef.current?.contentWindow?.postMessage({ type: "KANVIS_PREVIEW_LAYER_DRAFT", layer: { id: layer.id, ...patch } }, previewOrigin)}
            onCommit={(patch) => onCommit(layer.id, patch)}
            onCaptionDraft={(caption) => previewRef.current?.contentWindow?.postMessage({ type: "KANVIS_PREVIEW_CAPTION_DRAFT", caption }, previewOrigin)}
            onCaptionCommit={onCaptionCommit}
            onBeginCaptionEdit={() => {
              onLayerInteract?.(layer.id);
              onPlayingChange(false);
            }}
          />
            );
          });
        })()}
        {marquee ? <div className="artifact-canvas-marquee" style={{ left: Math.min(marquee.x0, marquee.x1), top: Math.min(marquee.y0, marquee.y1), width: Math.abs(marquee.x1 - marquee.x0), height: Math.abs(marquee.y1 - marquee.y0) }}><span>{selectedLayerIds.length ? `${selectedLayerIds.length} 个已选` : "框选图层"}</span></div> : null}
        {/* 分段局部放大镜特效（仅在当前帧命中「特效」轨对应片段时渲染，支持画布直接拖拽定位与缩放） */}
        {activeMagnifierLayers.map((fxLayer) => {
          const magProps = readMagnifierProps(fxLayer);
          return (
            <MagnifierLensOverlay
              key={fxLayer.id}
              layer={fxLayer}
              props={magProps}
              selected={fxLayer.id === selectedLayerId}
              canvasWidth={canvas.width}
              canvasHeight={canvas.height}
              scale={scale * (is3dTiltActive && activeTilt ? activeTilt.scale : 1)}
              stageElRef={stageElRef}
              videoRef={videoRef}
              effectiveFrame={effectiveFrame}
              playing={playing}
              onSelect={() => {
                onLayerInteract?.(fxLayer.id);
                onSelect(fxLayer.id);
              }}
              onCommitProps={(nextPatch) => {
                const nextMotionProps = { ...(fxLayer.motionProps ?? {}), ...nextPatch };
                void onCommit(fxLayer.id, { motionProps: nextMotionProps });
              }}
            />
          );
        })}
        {/* 画面 AI 审片标注点击捕获层（开启批注模式后点击任意位置落点） */}
        {annotateMode ? (
          <div
            className="sc-annotate-capture-layer"
            onPointerDown={(event) => {
              event.stopPropagation();
              const rect = event.currentTarget.getBoundingClientRect();
              const pinX = Math.max(0.02, Math.min(0.98, (event.clientX - rect.left) / Math.max(1, rect.width)));
              const pinY = Math.max(0.04, Math.min(0.96, (event.clientY - rect.top) / Math.max(1, rect.height)));
              onPlayingChange(false);
              setPendingPin({ pinX, pinY, frame: effectiveFrame });
              setPinText("");
            }}
          />
        ) : null}
        {/* 已保存的画面审片批注点 */}
        {visiblePins.map(({ thread, index }) => {
          const latestMsg = [...thread.messages].reverse().find((m) => m.role === "user")?.text ?? "";
          return (
            <button
              key={thread.id}
              type="button"
              className={`sc-canvas-pin status-${thread.status}`}
              style={{
                left: `${(thread.pinX ?? 0.5) * 100}%`,
                top: `${(thread.pinY ?? 0.5) * 100}%`,
                transform: `translate(-50%, -50%) scale(${1 / Math.max(0.25, scale)})`,
              }}
              title={`#${index} (${formatPlaybackTime(thread.startFrame / canvas.fps)}) ${latestMsg}`}
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                onSelectReviewPin?.(thread);
              }}
            >
              <span>{index}</span>
              <em className="sc-canvas-pin-tip">{latestMsg.slice(0, 22)}{latestMsg.length > 22 ? "…" : ""}</em>
            </button>
          );
        })}
        {/* 当前正在填写的落点批注气泡 */}
        {pendingPin ? (
          <div
            className="sc-pin-composer-anchor"
            style={{
              left: `${pendingPin.pinX * 100}%`,
              top: `${pendingPin.pinY * 100}%`,
              transform: `translate(-50%, -50%) scale(${1 / Math.max(0.25, scale)})`,
            }}
            onPointerDown={(e) => e.stopPropagation()}
          >
            <div className="sc-canvas-pin is-draft"><span>+</span></div>
            <div className={`sc-pin-popover ${pendingPin.pinX > 0.62 ? "align-left" : ""} ${pendingPin.pinY > 0.64 ? "align-top" : ""}`}>
              <div className="sc-pin-popover-head">
                <strong>📍 画面批注 · {formatPlaybackTime(pendingPin.frame / canvas.fps)}</strong>
                <button type="button" onClick={() => setPendingPin(null)} aria-label="取消标注"><X size={13} /></button>
              </div>
              <div className="sc-pin-quick-chips">
                {["这里换个更高级的动效卡", "这段文案改一下", "位置挡脸，挪到右上角", "删掉这一段废话"].map((chip) => (
                  <button
                    key={chip}
                    type="button"
                    onClick={() => setPinText((prev) => (prev ? `${prev}；${chip}` : chip))}
                  >
                    {chip}
                  </button>
                ))}
              </div>
              <textarea
                autoFocus
                rows={2}
                placeholder="直接写大白话修改要求，Enter 记下后可继续标下一处…"
                value={pinText}
                onChange={(e) => setPinText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing) return;
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    void submitPendingPin();
                  } else if (e.key === "Escape") {
                    e.preventDefault();
                    setPendingPin(null);
                  }
                }}
              />
              <div className="sc-pin-popover-actions">
                <span>位置 ({Math.round(pendingPin.pinX * 100)}%, {Math.round(pendingPin.pinY * 100)}%)</span>
                <button type="button" className="sc-pin-save-btn" disabled={!pinText.trim() || pinSaving} onClick={() => void submitPendingPin()}>
                  <MessageSquarePlus size={12} /> {pinSaving ? "保存中…" : "记下标注"}
                </button>
              </div>
            </div>
          </div>
        ) : null}
      </div>
      {annotateMode ? (
        <div className="sc-annotate-banner">
          <span>📍 <strong>画面批注模式</strong>：点击画面任意位置打点写意见（可连续标多个点），标完去右侧 AI 栏一键改片子</span>
          {onOpenReviewList ? (
            <button type="button" className="sc-annotate-banner-btn" onClick={onOpenReviewList}>
              查看清单 ({reviewThreads.length})
            </button>
          ) : null}
          {onToggleAnnotateMode ? (
            <button type="button" className="sc-annotate-banner-btn is-exit" onClick={() => { setPendingPin(null); onToggleAnnotateMode(); }}>
              完成退出
            </button>
          ) : null}
        </div>
      ) : null}
      {overlaySlot}
      </div>
      {/* OpenCut 两段式架构第 2 行：独立底部播放与视口工具栏 */}
      {!hideControls ? (
      <div className="artifact-playback-controls sc-transport-bar">
        <div className="sc-transport-left">
          <span className="sc-timecode">{formatPlaybackTime(currentFrame / canvas.fps)} / {formatPlaybackTime(canvas.durationFrames / canvas.fps)}</span>
          {onAspectChange ? (
            <select
              aria-label="画布比例"
              className="sc-aspect-select"
              value={aspectRatio}
              onChange={(event) => onAspectChange(event.target.value as "original" | "16:9" | "9:16" | "3:4" | "4:3" | "1:1")}
            >
              <option value="original">原画</option>
              <option value="16:9">16:9</option>
              <option value="9:16">9:16</option>
              <option value="3:4">3:4</option>
              <option value="4:3">4:3</option>
              <option value="1:1">1:1</option>
            </select>
          ) : null}
          {onToggleAnnotateMode ? (
            <button
              aria-label="画面 AI 审片标注"
              className={`sc-review-pill ${annotateMode ? "is-active" : ""}`}
              onClick={onToggleAnnotateMode}
              title="开启画布点选批注：在画面上连续标多个修改点，再到右侧 AI 对话一键提交改片子"
              type="button"
            >
              <Flag size={12} />
              <span>{annotateMode ? "退出批注" : "画布批注"}</span>
              {pendingReviewCount > 0 ? <b className="sc-pill-count">{pendingReviewCount}</b> : null}
            </button>
          ) : null}
        </div>
        <div className="sc-transport-center">
          <button aria-label={playing ? "暂停预览" : "播放预览"} className="sc-play-btn" onClick={togglePlayback} title="播放 / 暂停 (Space)" type="button">
            {playing ? <Pause size={16} /> : <Play size={16} />}
          </button>
        </div>
        <div className="sc-transport-right">
          {onToggleCodeReplay ? (
            <div className="sc-code-replay-group">
              <button
                aria-label={codeReplayActive ? "停止原位回放" : "播放原位回放"}
                className={`sc-code-replay-pill ${codeReplayActive ? "is-active" : ""}`}
                onClick={onToggleCodeReplay}
                title="工作台内原位回放：实时代码流 + 激光弧线逐轨构建字幕与动效（点击任意元素随时接管编辑）"
                type="button"
              >
                <Sparkles size={13} />
                <span>{codeReplayActive ? "停止回放" : "原位回放"}</span>
              </button>
            </div>
          ) : null}
          <select
            aria-label="画布视口缩放"
            className="sc-viewport-zoom-select"
            title="切换画布预览缩放（Ctrl+滚轮可无级缩放，放大后按住鼠标中键平移）"
            value={isAtFit ? "fit" : String(zoomPercent)}
            onChange={(event) => {
              const v = event.target.value;
              if (v === "fit") {
                setViewportZoom(1);
                setPanOffset({ x: 0, y: 0 });
              } else {
                const pct = Number(v);
                if (Number.isFinite(pct) && pct > 0 && fitScale > 0) {
                  setViewportZoom(Math.max(0.25, Math.min(4, (pct / 100) / fitScale)));
                }
              }
            }}
          >
            <option value="fit">适配</option>
            {!isAtFit && ![25, 50, 75, 100, 150, 200].includes(zoomPercent) ? (
              <option value={String(zoomPercent)}>{zoomPercent}%</option>
            ) : null}
            <option value="25">25%</option>
            <option value="50">50%</option>
            <option value="75">75%</option>
            <option value="100">100%</option>
            <option value="150">150%</option>
            <option value="200">200%</option>
          </select>
          <button aria-label="切换播放倍速" className="sc-speed-pill" onClick={cycleSpeed} title="点击切换倍速 (1.0x / 1.25x / 1.5x / 2.0x)" type="button">
            {playbackSpeed % 1 === 0 ? `${playbackSpeed}.0x` : `${playbackSpeed}x`}
          </button>
          <button aria-label={audioBlocked && !resolvedMuted ? "启用声音" : resolvedMuted ? "打开声音" : "静音"} className="sc-icon-btn" onClick={toggleAudio} title="静音 / 取消静音 (M)" type="button">
            {resolvedMuted || audioBlocked ? <VolumeX size={15} /> : <Volume2 size={15} />}
          </button>
          {onToggleShortcuts ? (
            <button aria-label="快捷键帮助" className="sc-icon-btn" onClick={onToggleShortcuts} title="查看快捷键" type="button">
              <HelpCircle size={15} />
            </button>
          ) : null}
          <button aria-label="全屏预览" className="sc-icon-btn" onClick={() => void shellRef.current?.requestFullscreen()} title="全屏预览 (F)" type="button">
            <Maximize2 size={15} />
          </button>
        </div>
      </div>
      ) : null}
    </div>
  );
}

export function resolvePreviewMediaUrl(previewUrl: string, candidate: string) {
  try {
    const base = new URL(previewUrl);
    const resolved = new URL(candidate, base);
    return resolved.origin === base.origin && ["http:", "https:"].includes(resolved.protocol) ? resolved.href : "";
  } catch { return ""; }
}

export function activeCaptionAtFrame(captions: Caption[], currentFrame: number, fps: number): Caption | undefined {
  if (!Number.isFinite(currentFrame) || !Number.isFinite(fps) || fps <= 0) return undefined;
  const timeMs = currentFrame / fps * 1_000;
  return captions.find((caption) => timeMs >= caption.startMs && timeMs < caption.endMs);
}

function formatPlaybackTime(seconds: number) {
  const safe = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
  const minutes = Math.floor(safe / 60);
  const rest = (safe % 60).toFixed(1).padStart(4, "0");
  return `${minutes}:${rest}`;
}

function LayerBox({ layer, asset, isPrimaryFullFrame = false, canvasFillMode = "contain", videoPadding = 0, videoRadius = 0, videoShadow = false, zIndex, currentFrame, playing, playbackSpeed = 1, fps, scale, isLiveEngine, selected, activeCaption, onSelect, onDraft, onCommit, onCaptionDraft, onCaptionCommit, onBeginCaptionEdit }: {
  layer: EditableLayer;
  asset?: Asset | undefined;
  isPrimaryFullFrame?: boolean;
  canvasFillMode?: "cover" | "blur" | "backdrop" | "contain";
  videoPadding?: number;
  videoRadius?: number;
  videoShadow?: boolean;
  zIndex: number;
  currentFrame: number;
  playing: boolean;
  playbackSpeed?: number;
  fps: number;
  scale: number;
  isLiveEngine: boolean;
  selected: boolean;
  activeCaption?: Caption | undefined;
  onSelect: () => void;
  onDraft: (patch: EditableLayerPatch) => void;
  onCommit: (patch: EditableLayerPatch) => Promise<boolean>;
  onCaptionDraft: (caption: Pick<Caption, "id" | "text">) => void;
  onCaptionCommit: (captionId: string, text: string) => Promise<boolean>;
  onBeginCaptionEdit: () => void;
}) {
  const [draft, setDraft] = useState({ x: layer.x, y: layer.y, width: layer.width, height: layer.height });
  const [editingText, setEditingText] = useState(false);
  const initialLayerText = layer.kind === "motion-component" ? extractMotionPrimaryText(layer) : (layer.text ?? "");
  const [textDraft, setTextDraft] = useState(initialLayerText);
  const [editingCaptionId, setEditingCaptionId] = useState<string | null>(null);
  const [captionDraft, setCaptionDraft] = useState("");
  const [savingText, setSavingText] = useState(false);
  const editorRef = useRef<HTMLDivElement>(null);
  const textAreaRef = useRef<HTMLTextAreaElement>(null);
  const savingTextRef = useRef(false);
  const textDraftRef = useRef(initialLayerText);
  const originalTextRef = useRef(initialLayerText);
  const editingTextRef = useRef(false);
  const editingCaptionIdRef = useRef<string | null>(null);
  const captionDraftRef = useRef("");
  const originalCaptionTextRef = useRef("");
  const onDraftRef = useRef(onDraft);
  const onCaptionDraftRef = useRef(onCaptionDraft);
  const interacting = useRef(false);
  onDraftRef.current = onDraft;
  onCaptionDraftRef.current = onCaptionDraft;
  useEffect(() => {
    if (!interacting.current) setDraft({ x: layer.x, y: layer.y, width: layer.width, height: layer.height });
  }, [layer.height, layer.width, layer.x, layer.y]);
  useEffect(() => {
    if (editingTextRef.current) return;
    const next = layer.kind === "motion-component" ? extractMotionPrimaryText(layer) : (layer.text ?? "");
    originalTextRef.current = next;
    textDraftRef.current = next;
    setTextDraft(next);
  }, [layer.kind, layer.motionProps, layer.text]);
  useEffect(() => {
    if (!editingText && !editingCaptionId) return;
    const editor = textAreaRef.current;
    if (!editor) return;
    editor.focus();
    const end = editor.value.length;
    editor.setSelectionRange(end, end);
  }, [editingCaptionId, editingText]);
  useEffect(() => () => {
    if (editingTextRef.current) onDraftRef.current(buildMotionTextPatch(layer, originalTextRef.current));
    if (editingCaptionIdRef.current) onCaptionDraftRef.current({ id: editingCaptionIdRef.current, text: originalCaptionTextRef.current });
  }, []);
  const canMove = !layer.locked && layer.allowedEdits.includes("x") && layer.allowedEdits.includes("y");
  const canResize = !layer.locked && layer.allowedEdits.includes("width") && layer.allowedEdits.includes("height");
  const canEditMotionText = !layer.locked && layer.kind === "motion-component" && (layer.allowedEdits.includes("motionProps") || layer.allowedEdits.includes("text"));
  const canEditText = canEditMotionText || (!layer.locked && typeof layer.text === "string" && layer.allowedEdits.includes("text"));
  const canEditCaption = !layer.locked && layer.kind === "caption" && Boolean(activeCaption);
  const beginTextEdit = () => {
    if (!canEditText) return;
    onBeginCaptionEdit();
    onSelect();
    const seed = layer.kind === "motion-component" ? extractMotionPrimaryText(layer) : (layer.text ?? "");
    originalTextRef.current = seed;
    textDraftRef.current = seed;
    setTextDraft(seed);
    editingTextRef.current = true;
    setEditingText(true);
  };
  const beginCaptionEdit = () => {
    if (!canEditCaption || !activeCaption) return;
    onBeginCaptionEdit();
    onSelect();
    originalCaptionTextRef.current = activeCaption.text;
    captionDraftRef.current = activeCaption.text;
    setCaptionDraft(activeCaption.text);
    editingCaptionIdRef.current = activeCaption.id;
    setEditingCaptionId(activeCaption.id);
  };
  const cancelTextEdit = () => {
    if (savingTextRef.current) return;
    editingTextRef.current = false;
    setEditingText(false);
    setSavingText(false);
    textDraftRef.current = originalTextRef.current;
    setTextDraft(originalTextRef.current);
    onDraft(buildMotionTextPatch(layer, originalTextRef.current));
  };
  const cancelCaptionEdit = () => {
    const id = editingCaptionIdRef.current;
    if (!id || savingTextRef.current) return;
    editingCaptionIdRef.current = null;
    setEditingCaptionId(null);
    setSavingText(false);
    captionDraftRef.current = originalCaptionTextRef.current;
    setCaptionDraft(originalCaptionTextRef.current);
    onCaptionDraft({ id, text: originalCaptionTextRef.current });
  };
  const saveTextEdit = async () => {
    if (savingTextRef.current) return;
    const next = textDraftRef.current;
    if (!hasTextDraftChanged(originalTextRef.current, next)) {
      cancelTextEdit();
      return;
    }
    savingTextRef.current = true;
    setSavingText(true);
    const saved = await onCommit(buildMotionTextPatch(layer, next));
    savingTextRef.current = false;
    setSavingText(false);
    if (!saved) return;
    originalTextRef.current = next;
    editingTextRef.current = false;
    setEditingText(false);
  };
  const saveCaptionEdit = async () => {
    const id = editingCaptionIdRef.current;
    if (!id || savingTextRef.current) return;
    const next = captionDraftRef.current;
    if (!hasTextDraftChanged(originalCaptionTextRef.current, next)) {
      cancelCaptionEdit();
      return;
    }
    savingTextRef.current = true;
    setSavingText(true);
    const saved = await onCaptionCommit(id, next);
    savingTextRef.current = false;
    setSavingText(false);
    if (!saved) return;
    originalCaptionTextRef.current = next;
    editingCaptionIdRef.current = null;
    setEditingCaptionId(null);
  };
  const editing = editingText || Boolean(editingCaptionId);
  useEffect(() => {
    if (!editing) return;
    const saveWhenClickingOutside = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && editorRef.current?.contains(target)) return;
      if (editingCaptionIdRef.current) void saveCaptionEdit();
      else if (editingTextRef.current) void saveTextEdit();
    };
    window.addEventListener("pointerdown", saveWhenClickingOutside, true);
    return () => window.removeEventListener("pointerdown", saveWhenClickingOutside, true);
  }, [captionDraft, editing, textDraft]);
  return (
    <Rnd
      bounds="parent"
      className={`artifact-layer-box kind-${layer.kind} ${selected ? "selected" : ""} ${layer.locked ? "locked" : ""} ${canEditText || canEditCaption ? "text-editable" : ""} ${editing ? "text-editing" : ""}`}
      data-layer-id={layer.id}
      {...(selected ? {
        resizeHandleClasses: {
          topLeft: "kanvis-rnd-handle corner tl",
          topRight: "kanvis-rnd-handle corner tr",
          bottomLeft: "kanvis-rnd-handle corner bl",
          bottomRight: "kanvis-rnd-handle corner br",
          top: "kanvis-rnd-handle edge top",
          bottom: "kanvis-rnd-handle edge bottom",
          left: "kanvis-rnd-handle edge left",
          right: "kanvis-rnd-handle edge right",
        },
      } : {})}
      disableDragging={!canMove || editing}
      enableResizing={canResize && selected && !editing}
      onClick={onSelect}
      onDoubleClick={(event: MouseEvent) => { event.stopPropagation(); if (canEditCaption) beginCaptionEdit(); else beginTextEdit(); }}
      onDrag={(_event, data) => { setDraft((value) => ({ ...value, x: data.x, y: data.y })); onDraft({ x: data.x, y: data.y }); }}
      onDragStart={() => { interacting.current = true; onSelect(); }}
      onDragStop={(_event, data) => { interacting.current = false; setDraft((value) => ({ ...value, x: data.x, y: data.y })); onCommit({ x: Math.round(data.x), y: Math.round(data.y) }); }}
      onResize={(_event, _direction, element, _delta, position) => { const next = { x: position.x, y: position.y, width: element.offsetWidth, height: element.offsetHeight }; setDraft(next); onDraft(next); }}
      onResizeStart={() => { interacting.current = true; onSelect(); }}
      onResizeStop={(_event, _direction, element, _delta, position) => { interacting.current = false; setDraft({ x: position.x, y: position.y, width: element.offsetWidth, height: element.offsetHeight }); onCommit({
        x: Math.round(position.x),
        y: Math.round(position.y),
        width: Math.round(element.offsetWidth),
        height: Math.round(element.offsetHeight),
      }); }}
      position={{ x: draft.x, y: draft.y }}
      scale={scale}
      size={{ width: draft.width, height: draft.height }}
      style={{ zIndex: editing ? 220 : zIndex }}
    >
      {!editing && (layer.kind === "caption" || layer.kind === "motion-component") && !layer.locked ? (
        <div className="artifact-layer-hover-badge">双击改字 · 拖拽移位</div>
      ) : null}
      {editing ? <div className="artifact-layer-inline-editor" onDoubleClick={(event) => event.stopPropagation()} onPointerDown={(event) => event.stopPropagation()} ref={editorRef}>
        <div className="artifact-layer-inline-heading"><strong>{editingCaptionId ? "编辑当前字幕" : layer.kind === "motion-component" ? "编辑动效卡主文案" : "编辑画面文字"}</strong><span>回车立即生效</span></div>
        <textarea
          aria-label={editingCaptionId ? `修改当前字幕：${originalCaptionTextRef.current}` : `修改${layer.name ?? layer.id}文案`}
          disabled={savingText}
          onChange={(event) => {
            const next = event.target.value;
            if (editingCaptionId) {
              captionDraftRef.current = next;
              setCaptionDraft(next);
              onCaptionDraft({ id: editingCaptionId, text: next });
            } else {
              textDraftRef.current = next;
              setTextDraft(next);
              onDraft(buildMotionTextPatch(layer, next));
            }
          }}
          onKeyDown={(event) => {
            const key = { key: event.key, ctrlKey: event.ctrlKey, metaKey: event.metaKey, shiftKey: event.shiftKey, isComposing: event.nativeEvent.isComposing };
            if (isTextEditCancelShortcut(key)) { event.preventDefault(); if (editingCaptionId) cancelCaptionEdit(); else cancelTextEdit(); }
            else if (isTextEditSaveShortcut(key)) { event.preventDefault(); if (editingCaptionId) void saveCaptionEdit(); else void saveTextEdit(); }
          }}
          onBlur={() => requestAnimationFrame(() => {
            if (editorRef.current?.contains(document.activeElement)) return;
            if (editingCaptionIdRef.current) void saveCaptionEdit();
            else if (editingTextRef.current) void saveTextEdit();
          })}
          ref={textAreaRef}
          value={editingCaptionId ? captionDraft : textDraft}
        />
        <div className="artifact-layer-inline-actions"><span>Enter 或点击空白处完成 · Shift+Enter 换行 · Esc 取消</span><button disabled={savingText} onClick={editingCaptionId ? cancelCaptionEdit : cancelTextEdit} type="button">取消</button><button className="primary" disabled={savingText} onClick={() => editingCaptionId ? void saveCaptionEdit() : void saveTextEdit()} type="button">{savingText ? "保存中…" : "完成"}</button></div>
      </div> : (layer.kind === "motion-component" && (Boolean(getMotionCatalogItem(layer.componentId)) || (layer.motionProps as Record<string, unknown> | undefined)?._runtime === "remotion-tsx")) ? <MotionComponentPreview layer={layer} currentFrame={currentFrame} fps={fps} playing={playing} playbackSpeed={playbackSpeed} /> : (layer.kind === "video" && asset) ? <LayerVideoPreview layer={layer} asset={asset} isPrimaryFullFrame={isPrimaryFullFrame} canvasFillMode={canvasFillMode} videoPadding={videoPadding} videoRadius={videoRadius} videoShadow={videoShadow} currentFrame={currentFrame} playing={playing} playbackSpeed={playbackSpeed} fps={fps} /> : (layer.kind === "image" && asset) ? (
        <img
          alt={asset.name}
          className="kanvis-layer-media"
          src={`/api/assets/file?id=${encodeURIComponent(asset.id)}`}
          style={{
            borderRadius: layer.borderRadius,
            objectFit: layer.objectFit ?? "cover",
            objectPosition: layer.objectPosition ?? "50% 50%",
            opacity: layer.opacity,
          }}
        />
      ) : (layer.kind === "caption" && activeCaption && !isLiveEngine) ? (
        <div className="kanvis-live-caption-wrap">
          <div
            className="kanvis-live-caption-box"
            style={{
              fontFamily: layer.textStyle?.fontFamily,
              fontSize: layer.textStyle?.fontSize,
              fontWeight: layer.textStyle?.fontWeight,
              color: layer.textStyle?.color,
              backgroundColor: layer.textStyle?.backgroundColor,
              textAlign: layer.textStyle?.textAlign,
            }}
          >
            {activeCaption.text}
          </div>
        </div>
      ) : isLiveEngine ? (
        selected ? (
          <div className="artifact-layer-floating-tag">
            {layer.name ?? layer.id}
            {canEditCaption || canEditText ? " · 双击改字 / 拖拽移位" : canMove ? " · 拖拽移位" : ""}
          </div>
        ) : null
      ) : selected ? (
        <div className="artifact-layer-floating-tag">
          {layer.name ?? layer.id} (切换实时预览可编辑原片特效)
        </div>
      ) : null}
    </Rnd>
  );
}

function LayerVideoPreview({ layer, asset, isPrimaryFullFrame = false, canvasFillMode = "contain", videoPadding = 0, videoRadius = 0, videoShadow = false, currentFrame, playing, playbackSpeed = 1, fps }: { layer: EditableLayer; asset: Asset; isPrimaryFullFrame?: boolean; canvasFillMode?: "cover" | "blur" | "backdrop" | "contain"; videoPadding?: number; videoRadius?: number; videoShadow?: boolean; currentFrame: number; playing: boolean; playbackSpeed?: number; fps: number }) {
  const ref = useRef<HTMLVideoElement>(null);
  const bgRef = useRef<HTMLVideoElement>(null);
  const playPendingRef = useRef<WeakSet<HTMLVideoElement>>(new WeakSet());
  const src = resolveMediaAssetUrl(asset.id);
  const useFramed = isPrimaryFullFrame && (videoPadding > 0 || videoRadius > 0);
  const useBlurBg = isPrimaryFullFrame && !useFramed && canvasFillMode === "blur";
  const resolvedObjectFit = isPrimaryFullFrame
    ? (canvasFillMode === "cover" ? "cover" : "contain")
    : (layer.objectFit ?? "cover");
  const resolvedObjectPos = isPrimaryFullFrame
    ? (canvasFillMode === "cover" ? "50% 45%" : "50% 50%")
    : (layer.objectPosition ?? "50% 50%");

  // 片段卸载或切镜时立即释放 Chromium 媒体管线与 HTTP/1.1 连接，避免切换多段视频后连接池泄漏
  useEffect(() => {
    const el = ref.current;
    const bgEl = bgRef.current;
    return () => {
      [el, bgEl].forEach((node) => {
        if (!node) return;
        try {
          node.pause();
          node.removeAttribute("src");
          node.load();
        } catch {
          /* ignore */
        }
      });
    };
  }, [src]);

  useEffect(() => {
    const rawTarget = Math.max(0, (currentFrame - layer.startFrame + (layer.mediaStartFrame ?? 0)) / Math.max(1, fps));
    const syncEl = (el: HTMLVideoElement | null) => {
      if (!el) return;
      if (Math.abs(el.playbackRate - playbackSpeed) > 0.001) {
        try { el.playbackRate = playbackSpeed; } catch {}
      }
      const clamped = Number.isFinite(el.duration) && el.duration > 0 ? Math.min(Math.max(0, el.duration - 0.04), rawTarget) : rawTarget;
      const desired = !playing && clamped <= 0.001 && Number.isFinite(el.duration) && el.duration > 0.1 ? 0.04 : clamped;
      const driftLimit = playing ? Math.max(0.45, 0.32 * playbackSpeed) : 0.05;
      if (!el.seeking && (Math.abs(el.currentTime - desired) > driftLimit || (!playing && el.readyState < 2 && desired > 0))) {
        try { el.currentTime = desired; } catch {}
      }
      if (playing) {
        if (el.paused && !playPendingRef.current.has(el)) {
          playPendingRef.current.add(el);
          void el.play()
            .catch(() => undefined)
            .finally(() => { playPendingRef.current.delete(el); });
        }
      } else if (!el.paused) {
        el.pause();
      }
    };
    const el = ref.current;
    const bgEl = bgRef.current;
    const onElMeta = () => syncEl(el);
    const onBgMeta = () => syncEl(bgEl);
    if (el) {
      if (el.readyState >= 1) syncEl(el);
      else el.addEventListener("loadedmetadata", onElMeta, { once: true });
    }
    if (bgEl) {
      if (bgEl.readyState >= 1) syncEl(bgEl);
      else bgEl.addEventListener("loadedmetadata", onBgMeta, { once: true });
    }
    return () => {
      el?.removeEventListener("loadedmetadata", onElMeta);
      bgEl?.removeEventListener("loadedmetadata", onBgMeta);
    };
  }, [currentFrame, fps, layer.mediaStartFrame, layer.startFrame, playbackSpeed, playing, src, useBlurBg]);

  const thumbUrl = `/api/assets/thumb?id=${encodeURIComponent(asset.id)}`;

  if (useFramed) {
    return (
      <div className="kanvis-framed-video-wrap" style={{ padding: `${videoPadding}px` }}>
        <video
          className="kanvis-framed-video-el"
          muted
          playsInline
          poster={thumbUrl}
          preload="metadata"
          ref={ref}
          src={src}
          style={{
            borderRadius: `${videoRadius}px`,
            opacity: layer.opacity,
            boxShadow: videoShadow
              ? "0 28px 72px rgba(0, 0, 0, 0.52), 0 8px 24px rgba(0, 0, 0, 0.32), 0 0 0 1px rgba(255, 255, 255, 0.12)"
              : "none",
          }}
        />
      </div>
    );
  }

  const hasFrame = parseFloat(String(layer.borderRadius ?? "0")) > 0 && !asset.mimeType?.includes("webm");
  return (
    <div style={{ position: "relative", width: "100%", height: "100%", overflow: "hidden", borderRadius: layer.borderRadius }}>
      {useBlurBg ? (
        <video
          aria-hidden="true"
          className="kanvis-blur-underlay"
          muted
          playsInline
          preload="metadata"
          ref={bgRef}
          src={src}
        />
      ) : null}
      <video
        className="kanvis-layer-media"
        muted
        playsInline
        poster={thumbUrl}
        preload="metadata"
        ref={ref}
        src={src}
        style={{
          position: "relative",
          zIndex: 1,
          background: "transparent",
          borderRadius: layer.borderRadius,
          objectFit: resolvedObjectFit,
          objectPosition: resolvedObjectPos,
          opacity: layer.opacity,
          boxShadow: hasFrame ? "0 18px 46px rgba(15, 23, 42, 0.24)" : "none",
        }}
      />
    </div>
  );
}

function RemotionLayerPreview({
  layer,
  currentFrame,
  fps,
  playing,
  playbackSpeed,
}: {
  layer: EditableLayer;
  currentFrame: number;
  fps: number;
  playing: boolean;
  playbackSpeed: number;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const mp = (layer.motionProps ?? {}) as Record<string, unknown>;
  const renderedAssetId = typeof mp._renderedAssetId === "string" ? mp._renderedAssetId : "";
  const renderedStillAssetId = typeof mp._renderedStillAssetId === "string" ? mp._renderedStillAssetId : "";
  const isDirty = Boolean(mp._dirty);
  const useVideo = Boolean(renderedAssetId && (!isDirty || !renderedStillAssetId));
  const localFrame = Math.max(0, currentFrame - layer.startFrame);
  const videoSrc = useVideo ? resolveMediaAssetUrl(renderedAssetId) : "";

  useEffect(() => {
    if (!useVideo) return;
    const el = videoRef.current;
    if (!el) return;
    const sync = () => {
      if (Math.abs(el.playbackRate - playbackSpeed) > 0.001) {
        try { el.playbackRate = playbackSpeed; } catch { /* ignore */ }
      }
      const rawSec = localFrame / Math.max(1, fps);
      const clamped = Number.isFinite(el.duration) && el.duration > 0
        ? Math.min(Math.max(0, el.duration - 0.04), rawSec)
        : rawSec;
      const driftLimit = playing ? Math.max(0.4, 0.28 * playbackSpeed) : 0.05;
      if (!el.seeking && Math.abs(el.currentTime - clamped) > driftLimit) {
        try { el.currentTime = clamped; } catch { /* ignore */ }
      }
      if (playing && el.paused && clamped < (Number.isFinite(el.duration) ? el.duration - 0.06 : Number.POSITIVE_INFINITY)) {
        void el.play().catch(() => undefined);
      } else if (!playing && !el.paused) {
        el.pause();
      }
    };
    if (el.readyState >= 1) sync();
    else el.addEventListener("loadedmetadata", sync, { once: true });
    return () => {
      el.removeEventListener("loadedmetadata", sync);
    };
  }, [fps, localFrame, playbackSpeed, playing, useVideo, videoSrc]);

  useEffect(() => {
    const el = videoRef.current;
    return () => {
      if (!el) return;
      try {
        el.pause();
        el.removeAttribute("src");
        el.load();
      } catch { /* ignore */ }
    };
  }, [videoSrc]);

  return (
    <div className="kanvis-motion-component-svg kanvis-remotion-host-layer">
      {useVideo ? (
        <video
          ref={videoRef}
          className="kanvis-layer-media"
          src={videoSrc}
          muted
          playsInline
          preload="metadata"
          style={{ objectFit: "contain", opacity: layer.opacity }}
        />
      ) : renderedStillAssetId ? (
        <img
          alt={layer.name ?? layer.componentId ?? "Remotion preview"}
          className="kanvis-layer-media"
          src={`/api/assets/file?id=${encodeURIComponent(renderedStillAssetId)}`}
          style={{ objectFit: "contain", opacity: layer.opacity }}
        />
      ) : (
        <div className="kanvis-remotion-placeholder">
          <Sparkles size={22} />
          <strong>{layer.name ?? layer.componentId ?? "Remotion 动效"}</strong>
          <span>Remotion 动效未渲染，请在左侧动效面板点击刷新</span>
        </div>
      )}
      {isDirty ? <span className="kanvis-remotion-dirty-badge">待刷新</span> : null}
    </div>
  );
}

function MotionComponentPreview({
  layer,
  currentFrame,
  fps,
  playing = false,
  playbackSpeed = 1,
}: {
  layer: EditableLayer;
  currentFrame: number;
  fps: number;
  playing?: boolean;
  playbackSpeed?: number;
}) {
  const mp = (layer.motionProps ?? {}) as Record<string, unknown>;
  if (mp._runtime === "remotion-tsx") {
    return (
      <RemotionLayerPreview
        layer={layer}
        currentFrame={currentFrame}
        fps={fps}
        playing={playing}
        playbackSpeed={playbackSpeed}
      />
    );
  }
  const localFrame = Math.max(0, currentFrame - layer.startFrame);
  const markup = renderMotionComponentSvg({ componentId: layer.componentId ?? "TitleReveal", props: { ...mp, fps, backgroundOpacity: layer.backgroundOpacity ?? .82 }, frame: localFrame, width: layer.width, height: layer.height });
  return <div className="kanvis-motion-component-svg" dangerouslySetInnerHTML={{ __html: markup }} />;
}

/** 实时像素放大镜镜头（绑定时间轴「特效」轨分段，拖拽流畅预览，松手提交并支持 Ctrl+Z 撤销） */
function MagnifierLensOverlay({
  layer,
  props,
  selected,
  canvasWidth,
  canvasHeight,
  scale,
  stageElRef,
  videoRef,
  effectiveFrame,
  playing,
  onSelect,
  onCommitProps,
}: {
  layer: EditableLayer;
  props: MagnifierProps;
  selected: boolean;
  canvasWidth: number;
  canvasHeight: number;
  scale: number;
  stageElRef: React.RefObject<HTMLDivElement | null>;
  videoRef: React.RefObject<HTMLVideoElement | null>;
  effectiveFrame: number;
  playing: boolean;
  onSelect: () => void;
  onCommitProps: (patch: Partial<MagnifierProps>) => void;
}) {
  const lensCanvasRef = useRef<HTMLCanvasElement>(null);
  const [liveGeo, setLiveGeo] = useState<{ x: number; y: number; size: number } | null>(null);
  const liveGeoRef = useRef<{ x: number; y: number; size: number } | null>(null);
  const dragRef = useRef<{ mode: "move" | "resize"; startClientX: number; startClientY: number; startX: number; startY: number; startSize: number } | null>(null);

  const curX = liveGeo ? liveGeo.x : props.x;
  const curY = liveGeo ? liveGeo.y : props.y;
  const curSize = liveGeo ? liveGeo.size : props.size;
  const w = props.shape === "rounded" ? Math.round(curSize * 1.38) : curSize;
  const h = curSize;
  const left = Math.round(curX * canvasWidth - w / 2);
  const top = Math.round(curY * canvasHeight - h / 2);

  useEffect(() => {
    let rafId = 0;
    const draw = () => {
      const cvs = lensCanvasRef.current;
      const stageEl = stageElRef.current;
      if (!cvs || !stageEl) return;
      const ctx = cvs.getContext("2d");
      if (!ctx) return;

      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const targetW = Math.max(60, Math.round(w * dpr));
      const targetH = Math.max(60, Math.round(h * dpr));
      if (cvs.width !== targetW || cvs.height !== targetH) {
        cvs.width = targetW;
        cvs.height = targetH;
      }

      ctx.clearRect(0, 0, targetW, targetH);
      ctx.fillStyle = "#141416";
      ctx.fillRect(0, 0, targetW, targetH);

      let sourceVideo: HTMLVideoElement | null = videoRef.current;
      if (!sourceVideo || sourceVideo.readyState < 2 || sourceVideo.videoWidth === 0) {
        const candidates = Array.from(stageEl.querySelectorAll("video")) as HTMLVideoElement[];
        sourceVideo = candidates.find((v) => v.readyState >= 2 && v.videoWidth > 0 && !v.classList.contains("artifact-preview-audio-source")) ?? null;
      }

      const cx = curX * canvasWidth;
      const cy = curY * canvasHeight;
      const sampleW = w / Math.max(1.1, props.zoom);
      const sampleH = h / Math.max(1.1, props.zoom);

      if (sourceVideo && sourceVideo.videoWidth > 0 && sourceVideo.videoHeight > 0) {
        const vw = sourceVideo.videoWidth;
        const vh = sourceVideo.videoHeight;
        // 精确计算 object-fit (contain/cover) 映射到画布上的真实视频矩形，解决竖屏黑边模式下放大镜偏移问题
        const fit = (window.getComputedStyle(sourceVideo).objectFit || "contain").toLowerCase();
        const vidAspect = vw / vh;
        const canvasAspect = canvasWidth / Math.max(1, canvasHeight);
        let drawW = canvasWidth;
        let drawH = canvasHeight;
        let drawX = 0;
        let drawY = 0;
        if (fit === "cover") {
          if (vidAspect > canvasAspect) {
            drawH = canvasHeight;
            drawW = canvasHeight * vidAspect;
            drawX = (canvasWidth - drawW) / 2;
          } else {
            drawW = canvasWidth;
            drawH = canvasWidth / vidAspect;
            drawY = (canvasHeight - drawH) / 2;
          }
        } else if (fit !== "fill") {
          if (vidAspect > canvasAspect) {
            drawW = canvasWidth;
            drawH = canvasWidth / vidAspect;
            drawY = (canvasHeight - drawH) / 2;
          } else {
            drawH = canvasHeight;
            drawW = canvasHeight * vidAspect;
            drawX = (canvasWidth - drawW) / 2;
          }
        }
        const sx = ((cx - sampleW / 2 - drawX) / Math.max(1, drawW)) * vw;
        const sy = ((cy - sampleH / 2 - drawY) / Math.max(1, drawH)) * vh;
        const sw = (sampleW / Math.max(1, drawW)) * vw;
        const sh = (sampleH / Math.max(1, drawH)) * vh;
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = "high";
        try {
          ctx.drawImage(sourceVideo, sx, sy, sw, sh, 0, 0, targetW, targetH);
        } catch {
          /* ignore */
        }
      } else {
        const firstImg = stageEl.querySelector("img.kanvis-layer-media") as HTMLImageElement | null;
        if (firstImg && firstImg.complete && firstImg.naturalWidth > 0) {
          const iw = firstImg.naturalWidth;
          const ih = firstImg.naturalHeight;
          const sx = ((cx - sampleW / 2) / canvasWidth) * iw;
          const sy = ((cy - sampleH / 2) / canvasHeight) * ih;
          const sw = (sampleW / canvasWidth) * iw;
          const sh = (sampleH / canvasHeight) * ih;
          try {
            ctx.drawImage(firstImg, sx, sy, sw, sh, 0, 0, targetW, targetH);
          } catch { /* ignore */ }
        }
      }

      const grad = ctx.createLinearGradient(0, 0, 0, targetH);
      grad.addColorStop(0, "rgba(255,255,255,0.16)");
      grad.addColorStop(0.26, "rgba(255,255,255,0.03)");
      grad.addColorStop(0.5, "rgba(255,255,255,0)");
      grad.addColorStop(1, "rgba(0,0,0,0.14)");
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, targetW, targetH);

      if (playing) {
        rafId = requestAnimationFrame(draw);
      }
    };

    draw();
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
    };
  }, [canvasHeight, canvasWidth, curX, curY, effectiveFrame, h, playing, props.zoom, stageElRef, videoRef, w]);

  useEffect(() => {
    const cancelOnBlur = () => {
      if (!dragRef.current) return;
      dragRef.current = null;
      liveGeoRef.current = null;
      setLiveGeo(null);
    };
    window.addEventListener("blur", cancelOnBlur);
    return () => window.removeEventListener("blur", cancelOnBlur);
  }, []);

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>, mode: "move" | "resize") => {
    if (layer.locked) return;
    event.stopPropagation();
    onSelect();
    dragRef.current = {
      mode,
      startClientX: event.clientX,
      startClientY: event.clientY,
      startX: curX,
      startY: curY,
      startSize: curSize,
    };
    try { event.currentTarget.setPointerCapture(event.pointerId); } catch { /* ignore */ }
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    if (!d) return;
    event.stopPropagation();
    const safeScale = Math.max(0.15, scale);
    const dx = (event.clientX - d.startClientX) / safeScale;
    const dy = (event.clientY - d.startClientY) / safeScale;
    if (d.mode === "move") {
      const nextX = Number(Math.max(0.04, Math.min(0.96, d.startX + dx / Math.max(1, canvasWidth))).toFixed(4));
      const nextY = Number(Math.max(0.04, Math.min(0.96, d.startY + dy / Math.max(1, canvasHeight))).toFixed(4));
      const next = { x: nextX, y: nextY, size: d.startSize };
      liveGeoRef.current = next;
      setLiveGeo(next);
    } else {
      const nextSize = Math.round(Math.max(140, Math.min(540, d.startSize + Math.max(dx, dy) * 1.4)));
      const next = { x: d.startX, y: d.startY, size: nextSize };
      liveGeoRef.current = next;
      setLiveGeo(next);
    }
  };

  const handlePointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!dragRef.current) return;
    event.stopPropagation();
    dragRef.current = null;
    try { event.currentTarget.releasePointerCapture(event.pointerId); } catch { /* ignore */ }
    const committed = liveGeoRef.current;
    liveGeoRef.current = null;
    setLiveGeo(null);
    if (committed) {
      onCommitProps(committed);
    }
  };

  const handlePointerCancel = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!dragRef.current) return;
    event.stopPropagation();
    dragRef.current = null;
    try { event.currentTarget.releasePointerCapture(event.pointerId); } catch { /* ignore */ }
    liveGeoRef.current = null;
    setLiveGeo(null);
  };

  const borderRadius = props.shape === "circle" ? "9999px" : "24px";
  const spotlightShadow = props.spotlightDim > 0.01
    ? `0 0 0 4000px rgba(0, 0, 0, ${props.spotlightDim.toFixed(2)}), 0 26px 70px rgba(0, 0, 0, 0.66)`
    : "0 24px 64px rgba(0, 0, 0, 0.58)";

  return (
    <div
      className={`sc-magnifier-lens style-${props.borderStyle} ${selected ? "is-selected" : ""}`}
      style={{
        left,
        top,
        width: w,
        height: h,
        borderRadius,
        boxShadow: spotlightShadow,
      }}
      onPointerDown={(e) => handlePointerDown(e, "move")}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerCancel}
      title="拖拽移动放大镜焦点；拖动右下角调节镜面尺寸"
    >
      <canvas ref={lensCanvasRef} className="sc-magnifier-canvas" style={{ borderRadius }} />
      <div
        className="sc-magnifier-badge"
        style={{ transform: `scale(${Math.min(2.4, 1 / Math.max(0.35, scale))})` }}
      >
        🔍 {props.zoom.toFixed(1)}x
      </div>
      <div
        className="sc-magnifier-resize"
        style={{ transform: `scale(${Math.min(2.4, 1 / Math.max(0.35, scale))})` }}
        onPointerDown={(e) => handlePointerDown(e, "resize")}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerCancel}
        title="拖拽调节放大镜大小"
      />
    </div>
  );
}

export function isVideoAssetPotentiallyTransparent(
  asset?: Pick<Asset, "relativePath" | "name" | "mimeType"> | null,
): boolean {
  if (!asset) return false;
  const ref = `${asset.relativePath ?? ""} ${asset.name ?? ""} ${asset.mimeType ?? ""}`.toLowerCase();
  return /\.(webm|mov)\b|video\/webm|video\/quicktime|alpha|matte|transparent|抠像|透明|overlay|brandoverlay/i.test(ref);
}
