// Kanvis Video Copyright (c) 2026 Kanvis Chen MIT License - https://opensource.org/licenses/MIT
/** Timeline interaction model adapted from OpenCut Classic (MIT).
 * Upstream: https://github.com/OpenCut-app/opencut-classic
 * Copyright 2025-2026 OpenCut.
 */
import { MARKER_PAINT, type Caption, type CutSuggestion, type EditableLayer, type EditableLayerPatch, type ReviewThread, type TimelineMarker, type VisualArtifact } from "@visualhyper/core";
import { Captions, Crosshair, Eye, EyeOff, Film, Hand, Magnet, Maximize, Mic, Minus, MousePointer2, PictureInPicture2, Plus, Redo2, Scissors, Sparkles, SplitSquareHorizontal, Trash2, Undo2, UserRound, Volume2, VolumeX, Wand2 } from "lucide-react";
import { Fragment, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from "react";

import { getStageEffectType, isStageEffectLayer, readMagnifierProps } from "../stage-effects";
import { resolveTrackControls, useEditorStore } from "../store";

const BASE_PIXELS_PER_SECOND = 22;
const MIN_ZOOM = 0.35;
const MAX_ZOOM = 5;
const MIN_DURATION_FRAMES = 3;
const DRAG_THRESHOLD_PX = 4;

type DragMode = "move" | "trim-start" | "trim-end";
type Draft = { id: string; startFrame: number; durationFrames: number };
type CaptionDraft = { id: string; startMs: number; endMs: number };
type Interaction =
  | { kind: "layer"; mode: DragMode; layer: EditableLayer; originX: number; originY: number; moved: boolean; pointerId: number; target: Element }
  | { kind: "caption"; mode: "trim-start" | "trim-end"; caption: Caption; originX: number; originY: number; moved: boolean; pointerId: number; target: Element }
  | null;

/**
 * Assign clips to the earliest lane which is free at their start frame.
 *
 * This is deliberately a small, deterministic interval-partitioning routine:
 * one visual row is no longer a pile of overlapping cards.  It implements the
 * same editor interaction principle as Overlay Studio without borrowing its
 * source or its presentation code.
 */
export function packTimelineLanes<T extends { startFrame: number; durationFrames: number }>(items: T[]): T[][] {
  const lanes: T[][] = [];
  for (const item of [...items].sort((a, b) => a.startFrame - b.startFrame || a.durationFrames - b.durationFrames)) {
    const lane = lanes.find((candidate) => {
      const last = candidate[candidate.length - 1];
      return !last || last.startFrame + last.durationFrames <= item.startFrame;
    });
    if (lane) lane.push(item);
    else lanes.push([item]);
  }
  return lanes;
}

function formatTime(seconds: number, showFrames = false, fps = 30) {
  const minutes = Math.floor(seconds / 60);
  const secs = Math.floor(seconds % 60);
  if (showFrames) {
    const frame = Math.floor((seconds % 1) * fps);
    return `${minutes}:${secs.toString().padStart(2, "0")}:${frame.toString().padStart(2, "0")}`;
  }
  const rest = seconds - minutes * 60;
  return `${minutes}:${rest.toFixed(rest < 10 ? 1 : 0).padStart(rest < 10 ? 4 : 2, "0")}`;
}

function snapFrame(frame: number, fps: number, disabled: boolean) {
  if (disabled) return Math.round(frame);
  const interval = Math.max(1, Math.round(fps / 2));
  return Math.round(frame / interval) * interval;
}

export function clipPreviewFrame(layer: Pick<EditableLayer, "startFrame" | "durationFrames">, fps: number) {
  const entranceOffset = Math.min(Math.max(0, layer.durationFrames - 1), Math.max(1, Math.round(fps * .5)));
  return layer.startFrame + entranceOffset;
}

export function timelineSeekFrame(pointerRatio: number, durationFrames: number) {
  return Math.round(Math.max(0, Math.min(1, pointerRatio)) * Math.max(0, durationFrames - 1));
}

/**
 * M2 spec 4.2.5：收集吸附点。返回当前播放头 + 所有可见片段的起止帧。
 * 纯函数（无副作用），便于单测。拖拽开始时调用一次，拖拽中用 findNearestSnap 查找最近点。
 */
export function collectSnapPoints(
  layers: Array<Pick<EditableLayer, "startFrame" | "durationFrames" | "deleted">>,
  currentFrame: number,
): number[] {
  const points = new Set<number>();
  points.add(0);
  points.add(currentFrame);
  for (const layer of layers) {
    if (layer.deleted) continue;
    points.add(layer.startFrame);
    points.add(layer.startFrame + layer.durationFrames);
  }
  return Array.from(points).sort((a, b) => a - b);
}

/** 查找最近吸附点；threshold 帧以内吸附，否则返回 null。 */
export function findNearestSnap(
  frame: number,
  snapPoints: number[],
  threshold: number,
): number | null {
  let nearest: number | null = null;
  let minDelta = Infinity;
  for (const point of snapPoints) {
    const delta = Math.abs(point - frame);
    if (delta <= threshold && delta < minDelta) {
      nearest = point;
      minDelta = delta;
    }
  }
  return nearest;
}

export function captionStartFrame(caption: { startMs: number }, fps: number) {
  return Math.max(0, Math.round(caption.startMs * fps / 1_000));
}

export type CaptionClipLayout<T> = {
  item: T;
  left: number;
  width: number;
  density: "full" | "compact" | "micro";
};

export type CaptionGroupLayout<T> = {
  id: string;
  captions: T[];
  startMs: number;
  endMs: number;
  left: number;
  width: number;
  previewText: string;
};

/**
 * 计算单条字幕片段在时间轴上的精确位置与宽度：
 * 严格保证 left + width <= next.left，杜绝缩小时互相重叠叠字。
 */
export function layoutCaptionClips<T extends { id: string; startMs: number; endMs: number }>(
  items: readonly T[],
  pxPerMs: number,
): Array<CaptionClipLayout<T>> {
  if (!items.length || !Number.isFinite(pxPerMs) || pxPerMs <= 0) return [];
  const sorted = [...items].sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  return sorted.map((item, idx) => {
    const left = Math.max(0, item.startMs * pxPerMs);
    const rawWidth = Math.max(0, (item.endMs - item.startMs) * pxPerMs);
    const next = sorted[idx + 1];
    const nextLeft = next ? Math.max(0, next.startMs * pxPerMs) : Infinity;
    const gap = rawWidth >= 26 ? 2 : rawWidth >= 9 ? 1 : 0;
    const availToNext = Number.isFinite(nextLeft) ? Math.max(0, nextLeft - left) : Infinity;
    const maxWidth = Number.isFinite(availToNext)
      ? (availToNext > gap + 1 ? availToNext - gap : availToNext)
      : Math.max(2, rawWidth);
    const desiredWidth = Math.max(2, rawWidth - gap);
    const width = Math.max(0, Math.min(desiredWidth, maxWidth));
    const density: "full" | "compact" | "micro" = width >= 44 ? "full" : width >= 22 ? "compact" : "micro";
    return { item, left, width, density };
  });
}

/**
 * 字幕时间轴自适应 LOD：
 * - 常规缩放（中位宽度 >= 34px）：展示独立可编辑字幕块，且零重叠；
 * - 缩小全览（中位宽度 < 34px 且条数 >= 6）：按真实停顿自动聚合为清爽连续字幕段落条，
 *   点击定位、双击自动放大展开单句，彻底告别缩小后挤成一团。
 */
export function resolveCaptionTimelineLayout<T extends { id: string; startMs: number; endMs: number; text: string }>(
  items: readonly T[],
  pxPerMs: number,
  options?: { forceIndividual?: boolean; pauseGapMs?: number },
):
  | { mode: "individual"; items: Array<CaptionClipLayout<T>> }
  | { mode: "grouped"; groups: Array<CaptionGroupLayout<T>> } {
  const individual = layoutCaptionClips(items, pxPerMs);
  if (!individual.length || options?.forceIndividual || individual.length < 6) {
    return { mode: "individual", items: individual };
  }
  const widths = individual.map((x) => x.width).sort((a, b) => a - b);
  const medianWidth = widths[Math.floor(widths.length / 2)] ?? 0;
  if (medianWidth >= 34) {
    return { mode: "individual", items: individual };
  }

  const pauseGapMs = options?.pauseGapMs ?? 1_400;
  const rawGroups: Array<{ captions: T[]; startMs: number; endMs: number }> = [];
  for (const { item } of individual) {
    const prev = rawGroups[rawGroups.length - 1];
    const msGap = prev ? item.startMs - prev.endMs : Infinity;
    const pxGap = msGap * pxPerMs;
    if (prev && msGap <= pauseGapMs && pxGap <= 18) {
      prev.captions.push(item);
      prev.endMs = Math.max(prev.endMs, item.endMs);
    } else {
      rawGroups.push({ captions: [item], startMs: item.startMs, endMs: item.endMs });
    }
  }

  const groups: Array<CaptionGroupLayout<T>> = rawGroups.map((g, idx) => {
    const left = Math.max(0, g.startMs * pxPerMs);
    const rawWidth = Math.max(8, (g.endMs - g.startMs) * pxPerMs);
    const next = rawGroups[idx + 1];
    const nextLeft = next ? Math.max(0, next.startMs * pxPerMs) : Infinity;
    const gap = 2;
    const maxWidth = Number.isFinite(nextLeft) && nextLeft > left
      ? Math.max(4, nextLeft - left - gap)
      : rawWidth;
    const width = Math.max(4, Math.min(rawWidth - gap, maxWidth));
    const firstText = (g.captions[0]?.text ?? "").trim();
    return {
      id: `cap-group-${g.captions[0]!.id}`,
      captions: g.captions,
      startMs: g.startMs,
      endMs: g.endMs,
      left,
      width,
      previewText: firstText,
    };
  });
  return { mode: "grouped", groups };
}

export function canSplitCaptionAtMs(caption: Pick<Caption, "endMs" | "startMs">, timeMs: number) {
  return Number.isInteger(timeMs) && timeMs > caption.startMs && timeMs < caption.endMs;
}

export function canSplitLayerAtFrame(layer: Pick<EditableLayer, "allowedEdits" | "durationFrames" | "locked" | "startFrame">, frame: number) {
  return Number.isInteger(frame)
    && !layer.locked
    && layer.allowedEdits.includes("startFrame")
    && layer.allowedEdits.includes("durationFrames")
    && frame > layer.startFrame
    && frame < layer.startFrame + layer.durationFrames;
}

export function timelineShortcutAction(input: {
  key: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  repeat?: boolean;
}, layer: Pick<EditableLayer, "allowedEdits" | "deleted" | "durationFrames" | "locked" | "startFrame">, currentFrame: number) {
  if (input.repeat || layer.deleted) return null;
  if ((input.ctrlKey || input.metaKey) && input.key.toLowerCase() === "b" && canSplitLayerAtFrame(layer, currentFrame)) return "split" as const;
  if ((input.key === "Delete" || input.key === "Backspace") && !layer.locked) return "delete" as const;
  if (input.key === "ArrowLeft") return "seek-left" as const;
  if (input.key === "ArrowRight") return "seek-right" as const;
  return null;
}

// M2 任务 2：音频波形（CSS 模拟，spec 4.2）。确定性 PRNG（mulberry32）从 seed 派生，
// 保证同一片段波形稳定；输出 SVG data-URI 作为 background-image，零额外 DOM 节点
// （吸取 M1 帧刻度 1770 节点的教训）。SVG 用 viewBox + preserveAspectRatio="none" 拉伸填满片段。
const waveformCache = new Map<string, string>();
export function audioWaveformBg(seed: string): string {
  const cached = waveformCache.get(seed);
  if (cached) return cached;
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) { h ^= seed.charCodeAt(i); h = Math.imul(h, 16777619); }
  let s = h >>> 0;
  const rand = () => {
    s |= 0; s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const N = 44;
  const bw = 100 / N;
  let rects = "";
  for (let i = 0; i < N; i++) {
    const pct = 30 + rand() * 50; // 30%-80% 高度
    const y = (100 - pct) / 2;
    rects += `<rect x="${(i * bw).toFixed(2)}" y="${y.toFixed(2)}" width="${(bw * 0.5).toFixed(2)}" height="${pct.toFixed(2)}" rx="0.4" fill="rgba(225,205,255,0.55)"/>`;
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" preserveAspectRatio="none">${rects}</svg>`;
  const uri = `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
  waveformCache.set(seed, uri);
  return uri;
}

// M2 任务 7：时间码解析（spec 4.3.9，纯函数可单测）。返回帧序号或 null（解析失败）。
// 支持格式：
//   "30"        → 30 秒
//   "1:30"      → 1 分 30 秒
//   "120f"      → 120 帧（按当前 fps 直译）
//   "1:05:12"   → 分:秒:帧（与现有 m:ss:FF 显示格式对齐）
//   "00:01:05:10" → 时:分:秒:帧
export function parseTimecodeInput(input: string, fps: number): number | null {
  const raw = input.trim();
  if (!raw) return null;
  // 帧后缀：Nf / N fr / N frames
  const frameMatch = raw.match(/^(\d+(?:\.\d+)?)\s*f(?:rames?)?$/i);
  if (frameMatch) {
    const f = Number(frameMatch[1]);
    return Number.isFinite(f) ? Math.max(0, Math.round(f)) : null;
  }
  const parts = raw.split(":").map((part) => part.trim());
  if (parts.length < 1 || parts.length > 4) return null;
  if (parts.some((part) => part === "" || !/^\d+(?:\.\d+)?$/.test(part))) return null;
  const nums = parts.map(Number);
  let seconds: number;
  if (nums.length === 1) {
    seconds = nums[0] ?? 0;
  } else if (nums.length === 2) {
    seconds = (nums[0] ?? 0) * 60 + (nums[1] ?? 0);
  } else if (nums.length === 3) {
    // 分:秒:帧（与 m:ss:FF 显示对齐）
    seconds = ((nums[0] ?? 0) * 60 + (nums[1] ?? 0)) + (nums[2] ?? 0) / fps;
  } else {
    // 时:分:秒:帧
    seconds = (nums[0] ?? 0) * 3600 + (nums[1] ?? 0) * 60 + (nums[2] ?? 0) + (nums[3] ?? 0) / fps;
  }
  if (!Number.isFinite(seconds) || seconds < 0) return null;
  return Math.max(0, Math.round(seconds * fps));
}

const OVERLAY_BROLL_HINT_RE = /broll|b-roll|录屏|截图|演示|实测|实操|demo|screen|wechat|微信|设置|日志|授权|幻灯片|ppt|网页|界面|弹窗/i;
const CAMERA_PIP_HINT_RE = /人像|摄像头|自拍|webcam|camera|\bcam\b|face|portrait|数字人|avatar/i;
const PRIMARY_VIDEO_HINT_RE = /^v1\b|主视频|主画面|口播底片|\bmain\b/i;

export function resolveNonOverlappingMainStart(
  desiredStartFrame: number,
  durationFrames: number,
  existingClips: ReadonlyArray<{ id?: string; startFrame: number; durationFrames: number }>,
  excludeLayerId?: string,
): number {
  const safeDur = Math.max(1, Math.round(durationFrames));
  const others = existingClips
    .filter((c) => !excludeLayerId || c.id !== excludeLayerId)
    .map((c) => ({ start: Math.max(0, c.startFrame), end: Math.max(0, c.startFrame + c.durationFrames) }))
    .sort((a, b) => a.start - b.start || a.end - b.end);
  if (others.length === 0) return 0;
  let candidate = Math.max(0, Math.round(desiredStartFrame));
  for (const clip of others) {
    if (candidate + safeDur <= clip.start) break;
    if (candidate < clip.end) {
      candidate = clip.end;
    }
  }
  return candidate;
}

export function readOverlayTrackSlot(layer: Pick<EditableLayer, "motionProps">): number | null {
  const raw = Number((layer.motionProps as Record<string, unknown> | undefined)?.trackSlot);
  return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : null;
}

function intervalsOverlap(aStart: number, aDur: number, bStart: number, bDur: number): boolean {
  const aEnd = aStart + Math.max(1, aDur);
  const bEnd = bStart + Math.max(1, bDur);
  return aStart < bEnd && bStart < aEnd;
}

export function assignOverlayTrackSlots(
  overlayLayers: ReadonlyArray<Pick<EditableLayer, "id" | "startFrame" | "durationFrames" | "motionProps">>,
): Map<string, number> {
  const slotMap = new Map<string, number>();
  const buckets = new Map<number, Array<{ startFrame: number; durationFrames: number }>>();
  const isSlotFree = (slot: number, startFrame: number, durationFrames: number): boolean => {
    const list = buckets.get(slot);
    if (!list) return true;
    return !list.some((item) => intervalsOverlap(startFrame, durationFrames, item.startFrame, item.durationFrames));
  };
  const occupy = (id: string, slot: number, startFrame: number, durationFrames: number) => {
    slotMap.set(id, slot);
    const list = buckets.get(slot) ?? [];
    list.push({ startFrame, durationFrames });
    buckets.set(slot, list);
  };

  const explicit = overlayLayers
    .map((l) => ({ layer: l, slot: readOverlayTrackSlot(l) }))
    .filter((entry): entry is { layer: typeof overlayLayers[number]; slot: number } => entry.slot !== null)
    .sort((a, b) => a.slot - b.slot || a.layer.startFrame - b.layer.startFrame || a.layer.id.localeCompare(b.layer.id));

  for (const { layer, slot } of explicit) {
    let target = slot;
    while (!isSlotFree(target, layer.startFrame, layer.durationFrames)) target += 1;
    occupy(layer.id, target, layer.startFrame, layer.durationFrames);
  }

  const implicit = overlayLayers
    .filter((l) => readOverlayTrackSlot(l) === null)
    .sort((a, b) => a.startFrame - b.startFrame || a.durationFrames - b.durationFrames || a.id.localeCompare(b.id));

  for (const layer of implicit) {
    let target = 1;
    while (!isSlotFree(target, layer.startFrame, layer.durationFrames)) target += 1;
    occupy(layer.id, target, layer.startFrame, layer.durationFrames);
  }

  return slotMap;
}

export function findFreeOverlayTrackSlot(
  startFrame: number,
  durationFrames: number,
  overlayLayers: ReadonlyArray<Pick<EditableLayer, "id" | "startFrame" | "durationFrames" | "motionProps">>,
  slotMap: ReadonlyMap<string, number>,
  preferredSlot = 1,
  excludeLayerId?: string,
): number {
  const safeStart = Math.max(0, Math.round(startFrame));
  const safeDur = Math.max(1, Math.round(durationFrames));
  let slot = Math.max(1, Math.floor(preferredSlot));
  while (true) {
    const conflict = overlayLayers.some((l) => (
      l.id !== excludeLayerId
      && (slotMap.get(l.id) ?? readOverlayTrackSlot(l) ?? 1) === slot
      && intervalsOverlap(safeStart, safeDur, l.startFrame, l.durationFrames)
    ));
    if (!conflict) return slot;
    slot += 1;
  }
}

export function buildOverlayTrackGroups<T extends Pick<EditableLayer, "id" | "startFrame" | "durationFrames" | "motionProps">>(
  overlayLayers: readonly T[],
): {
  slotMap: Map<string, number>;
  maxSlot: number;
  groups: Array<{ slot: number; displayIndex: number; layers: T[] }>;
} {
  const slotMap = assignOverlayTrackSlots(overlayLayers);
  const bySlot = new Map<number, T[]>();
  let maxSlot = 0;
  for (const layer of overlayLayers) {
    const slot = slotMap.get(layer.id) ?? 1;
    if (slot > maxSlot) maxSlot = slot;
    const list = bySlot.get(slot) ?? [];
    list.push(layer);
    bySlot.set(slot, list);
  }
  const sortedAsc = Array.from(bySlot.keys()).sort((a, b) => a - b);
  const ascendingGroups = sortedAsc.map((slot, idx) => ({
    slot,
    displayIndex: idx + 1,
    layers: (bySlot.get(slot) ?? []).sort((a, b) => a.startFrame - b.startFrame || a.id.localeCompare(b.id)),
  }));
  // 时间轴从上到下渲染：最高画中画轨在最上方，画中画 1 紧贴主画面上方
  return {
    slotMap,
    maxSlot,
    groups: ascendingGroups.reverse(),
  };
}

/** 音频多轨分组：从上到下递增（音频 1 -> 音频 2 -> 音频 3），与主画面下方的常见 NLE 布局一致 */
export function buildAudioTrackGroups<T extends Pick<EditableLayer, "id" | "startFrame" | "durationFrames" | "motionProps">>(
  audioLayers: readonly T[],
): {
  slotMap: Map<string, number>;
  maxSlot: number;
  groups: Array<{ slot: number; displayIndex: number; layers: T[] }>;
} {
  const slotMap = assignOverlayTrackSlots(audioLayers);
  const bySlot = new Map<number, T[]>();
  let maxSlot = 0;
  for (const layer of audioLayers) {
    const slot = slotMap.get(layer.id) ?? 1;
    if (slot > maxSlot) maxSlot = slot;
    const list = bySlot.get(slot) ?? [];
    list.push(layer);
    bySlot.set(slot, list);
  }
  const sortedAsc = Array.from(bySlot.keys()).sort((a, b) => a - b);
  return {
    slotMap,
    maxSlot,
    groups: sortedAsc.map((slot, idx) => ({
      slot,
      displayIndex: idx + 1,
      layers: (bySlot.get(slot) ?? []).sort((a, b) => a.startFrame - b.startFrame || a.id.localeCompare(b.id)),
    })),
  };
}

export function reorderMainTrackClips(
  draggedLayerId: string,
  desiredStartFrame: number,
  mainLayers: ReadonlyArray<Pick<EditableLayer, "id" | "startFrame" | "durationFrames">>,
): Array<{ id: string; startFrame: number }> {
  const dragged = mainLayers.find((l) => l.id === draggedLayerId);
  if (!dragged) return [];
  const safeStart = Math.max(0, Math.round(desiredStartFrame));
  const others = mainLayers
    .filter((l) => l.id !== draggedLayerId)
    .sort((a, b) => a.startFrame - b.startFrame || a.id.localeCompare(b.id));
  const hasCollision = others.some((o) => intervalsOverlap(safeStart, dragged.durationFrames, o.startFrame, o.durationFrames));
  if (!hasCollision) {
    return safeStart !== dragged.startFrame ? [{ id: dragged.id, startFrame: safeStart }] : [];
  }
  const movingLeft = safeStart < dragged.startFrame;
  const movingRight = safeStart > dragged.startFrame;
  const draggedEnd = safeStart + dragged.durationFrames;
  const draggedCenter = safeStart + dragged.durationFrames / 2;
  const ordered: Array<Pick<EditableLayer, "id" | "startFrame" | "durationFrames">> = [];
  let inserted = false;
  for (const clip of others) {
    const clipCenter = clip.startFrame + clip.durationFrames / 2;
    const shouldInsertBefore = movingLeft
      ? safeStart < clipCenter
      : movingRight
        ? draggedEnd <= clipCenter
        : draggedCenter < clipCenter;
    if (!inserted && shouldInsertBefore) {
      ordered.push(dragged);
      inserted = true;
    }
    ordered.push(clip);
  }
  if (!inserted) ordered.push(dragged);

  const earliest = Math.max(0, Math.min(...mainLayers.map((l) => l.startFrame)));
  let cursor = earliest;
  const changes: Array<{ id: string; startFrame: number }> = [];
  for (const clip of ordered) {
    if (clip.startFrame !== cursor) {
      changes.push({ id: clip.id, startFrame: cursor });
    }
    cursor += Math.max(1, clip.durationFrames);
  }
  return changes;
}

export function classifyVisualTrackLayer(
  layer: Pick<EditableLayer, "id" | "name" | "kind" | "width" | "height" | "borderRadius" | "motionProps">,
  canvas?: { width: number; height: number } | null,
): "main" | "overlay" | "cam" {
  const trackRole = (layer.motionProps as Record<string, unknown> | undefined)?._trackRole;
  // 0. 显式标记为人像轨（含双轨录屏与拖入人像轨的数字人/自拍片段），无论切圆形/圆角/全屏永远稳居「人像」轨，不跳回主画面
  if (trackRole === "cam" || /^layer-cam-/i.test(layer.id)) return "cam";
  if (trackRole === "main") return "main";
  // 0.5 明确标记了 trackSlot 或 overlay/pip 前缀的图层永远独立置于画中画叠加轨，即使全屏铺满也不挤入主画面
  if (readOverlayTrackSlot(layer) !== null || /^layer-(overlay|pip)-/i.test(layer.id)) return "overlay";
  const radius = parseFloat(String(layer.borderRadius ?? "0"));
  const isCircle = String(layer.borderRadius ?? "").includes("%") ? radius >= 45 : radius >= 100;
  const text = `${layer.name ?? ""} ${layer.id}`.toLowerCase();
  const isFullFrame = Boolean(
    canvas
    && canvas.width > 0
    && canvas.height > 0
    && layer.width >= canvas.width * 0.85
    && layer.height >= canvas.height * 0.85
    && (!Number.isFinite(radius) || radius <= 0),
  );

  // 1. 全屏底片（如 V1 纯净数字人口播底片 / 录屏主视频 / 手机拍摄主素材）归入「主画面」
  if (isFullFrame) return "main";

  // 2. 明确为 B-roll / 录屏演示 / 实操截图的叠加素材，归入「画中画」而非「人像」
  if (OVERLAY_BROLL_HINT_RE.test(text)) return "overlay";

  // 3. 圆形窗口或明确标记人像/摄像头的非全屏图层，归入「人像」
  if (isCircle || CAMERA_PIP_HINT_RE.test(text)) return "cam";

  // 4. 其余带圆角或非全屏的叠加视频/图片，归入「画中画」
  if ((Number.isFinite(radius) && radius > 0) || (canvas && layer.width < canvas.width * 0.85 && layer.height < canvas.height * 0.85)) {
    return "overlay";
  }

  return "main";
}

export function partitionVisualTrackLayers(
  layers: EditableLayer[],
  canvas?: { width: number; height: number } | null,
): { main: EditableLayer[]; overlay: EditableLayer[]; cam: EditableLayer[] } {
  const main: EditableLayer[] = [];
  const overlay: EditableLayer[] = [];
  const cam: EditableLayer[] = [];
  for (const layer of layers) {
    if (layer.kind !== "video" && layer.kind !== "image") continue;
    const bucket = classifyVisualTrackLayer(layer, canvas);
    if (bucket === "cam") cam.push(layer);
    else if (bucket === "overlay") overlay.push(layer);
    else main.push(layer);
  }
  // 主轨兜底：若用户把主视频(V1/口播底片)临时缩成圆角小窗导致主画面为空，仍将其锚定回「主画面」主轴
  // （显式锁在人像轨的 _trackRole === "cam" / layer-cam-* 不被抽走）
  if (main.length === 0) {
    const isExplicitCam = (l: EditableLayer) => (
      (l.motionProps as Record<string, unknown> | undefined)?._trackRole === "cam"
      || /^layer-cam-/i.test(l.id)
    );
    const videoPool = [...cam, ...overlay].filter((l) => l.kind === "video" && !isExplicitCam(l));
    if (videoPool.length > 0) {
      const preferred = videoPool.find((l) => PRIMARY_VIDEO_HINT_RE.test(`${l.name ?? ""} ${l.id}`));
      const primary = preferred ?? [...videoPool].sort((a, b) => b.durationFrames - a.durationFrames || a.startFrame - b.startFrame)[0]!;
      main.push(primary);
      const ci = cam.findIndex((l) => l.id === primary.id);
      if (ci >= 0) cam.splice(ci, 1);
      const oi = overlay.findIndex((l) => l.id === primary.id);
      if (oi >= 0) overlay.splice(oi, 1);
    }
  }
  return { main, overlay, cam };
}

export type DraggedMediaAsset = {
  id: string;
  name: string;
  kind: "video" | "image" | "audio";
  durationMs?: number | undefined;
};

export function ArtifactTimeline({ artifact, selectedLayerIds, currentFrame, onSelectLayers, onSelectCaption, onUserInteract, onSeek, onCommit, onSplit, onDelete, onExtractAudio, onPurifyAudio, onTranscribeSubtitles, onDropAsset, draggingAsset, onAssetDragEnd, playing, onPlayingChange, onHoverPreview, replayRevealSet, freshLayerId, markers = [], onToggleMarker, onRemoveMarker, onToggleDisable, onCopyAttributes, onOpenPasteAttributes, canPasteAttributes, cutSuggestions = [], reviewThreads = [], draftReviewRange = null, onSelectReviewThread, canUndo = false, canRedo = false, onUndo, onRedo }: {
  artifact: VisualArtifact;
  // M1 多选（spec 4.3.2）：选中图层用数组表达，支持框选 / Ctrl 点选 / Shift 连续选。
  // 数组最后一个 = 最近选中 = 主选（剪映语义），供单选语义场景（分割/ripple/Inspector 高亮）使用。
  selectedLayerIds: string[];
  currentFrame: number;
  onSelectLayers: (ids: string[]) => void;
  onSelectCaption?: (captionId: string | null) => void;
  onUserInteract?: () => void;
  onSeek: (frame: number) => void;
  onCommit: (layerId: string, patch: EditableLayerPatch) => void;
  onSplit: (layerId: string, splitFrame: number) => Promise<boolean>;
  onDelete: (layerId: string) => Promise<boolean>;
  onExtractAudio?: (layerId: string) => void;
  onPurifyAudio?: (layerId: string, preset: "standard" | "studio_voice" | "vocal_crystal" | "vocal_isolate") => void;
  onTranscribeSubtitles?: (layerId: string) => void;
  onDropAsset?: (input: { asset: DraggedMediaAsset; target: "main" | "overlay" | "cam" | "audio"; startFrame: number; requestedFrame: number; trackSlot?: number }) => void;
  draggingAsset?: DraggedMediaAsset | null;
  onAssetDragEnd?: () => void;
  // M3 H9：播放中开始拖拽 → 自动暂停。EditorShell 传入 playing + onPlayingChange(setPlaying)。
  playing?: boolean;
  onPlayingChange?: (playing: boolean) => void;
  // M4 任务 4：hover 预览帧桥接口（默认关闭：不传则不派发，避免无监听者时频繁 postMessage）。
  onHoverPreview?: (frame: number | null) => void;
  replayRevealSet?: ReadonlySet<string> | null;
  freshLayerId?: string | null;
  markers?: TimelineMarker[];
  onToggleMarker?: (frame?: number) => void;
  onRemoveMarker?: (id: string) => void;
  onToggleDisable?: (layerId: string) => void;
  onCopyAttributes?: (layerId: string) => void;
  onOpenPasteAttributes?: () => void;
  canPasteAttributes?: boolean;
  cutSuggestions?: CutSuggestion[];
  reviewThreads?: ReviewThread[];
  draftReviewRange?: { startFrame: number; endFrame?: number } | null;
  onSelectReviewThread?: (thread: ReviewThread) => void;
  canUndo?: boolean;
  canRedo?: boolean;
  onUndo?: () => void;
  onRedo?: () => void;
}) {
  const canvas = artifact.canvas;
  // 剪映默认折叠模式：仅保留 4 条大轨道（特效/字幕/画面/音频），不再提供专业轨道切换
  // 轨道高度档位：compact=28px, standard=36px, comfortable=48px
  const [trackHeightMode, setTrackHeightMode] = useState<"compact" | "standard" | "comfortable">("standard");
  const trackHeight = trackHeightMode === "compact" ? 28 : trackHeightMode === "comfortable" ? 48 : 36;
  // M2 spec 4.5：zoom 迁移至 store（timelineZoom），跨组件持久化；
  // selectedCaptionId 仍保留本地 useState 以兼容现有单选消费者，但同时镜像到 store.selectedCaptionIds。
  const timelineZoom = useEditorStore((store) => store.timelineZoom);
  const setTimelineZoom = useEditorStore((store) => store.setTimelineZoom);
  const zoom = timelineZoom;
  const setZoom = setTimelineZoom;
  const snapEnabled = useEditorStore((store) => store.snapEnabled);
  const toggleSnap = useEditorStore((store) => store.toggleSnap);
  const timelineHeight = useEditorStore((store) => store.timelineHeight);
  const setTimelineHeight = useEditorStore((store) => store.setTimelineHeight);
  const trackHeaderWidth = useEditorStore((store) => store.trackHeaderWidth);
  const setTrackHeaderWidth = useEditorStore((store) => store.setTrackHeaderWidth);
  const isHandToolActive = useEditorStore((store) => store.isHandToolActive);
  const setHandToolActive = useEditorStore((store) => store.setHandToolActive);
  const timelineTool = useEditorStore((store) => store.timelineTool);
  const setTimelineTool = useEditorStore((store) => store.setTimelineTool);
  const hoverPreviewEnabled = useEditorStore((store) => store.hoverPreviewEnabled);
  const toggleHoverPreviewEnabled = useEditorStore((store) => store.toggleHoverPreviewEnabled);
  const [hoverGuideFrame, setHoverGuideFrame] = useState<number | null>(null);
  const [dropTarget, setDropTarget] = useState<{ trackId: string; frame: number; adjusted: boolean; label: string } | null>(null);
  const [draggingOverlayId, setDraggingOverlayId] = useState<string | null>(null);
  const [draggingAudioId, setDraggingAudioId] = useState<string | null>(null);
  const [dragOverlayTargetTrackId, setDragOverlayTargetTrackId] = useState<string | null>(null);
  const dragOverlayTargetSlotRef = useRef<number | null>(null);
  const dragAudioTargetSlotRef = useRef<number | null>(null);
  const shouldShowHoverGuide = timelineTool === "split" || hoverPreviewEnabled;
  const clearHoverGuide = () => {
    setHoverGuideFrame(null);
    onHoverPreview?.(null);
  };
  const playbackSpeed = useEditorStore((store) => store.playbackSpeed);
  const setPlaybackSpeed = useEditorStore((store) => store.setPlaybackSpeed);
  const manualScrollOverride = useEditorStore((store) => store.manualScrollOverride);
  const setManualScrollOverride = useEditorStore((store) => store.setManualScrollOverride);
  const selectedCaptionIdsFromStore = useEditorStore((store) => store.selectedCaptionIds);
  const setSelectedCaptionIdsInStore = useEditorStore((store) => store.setSelectedCaptions);
  const [draft, setDraft] = useState<Draft | null>(null);
  const draftRef = useRef<Draft | null>(null);
  const [captionTimingDraft, setCaptionTimingDraft] = useState<CaptionDraft | null>(null);
  const captionTimingDraftRef = useRef<CaptionDraft | null>(null);
  const [selectedCaptionId, setSelectedCaptionId] = useState<string | null>(null);
  // 同步本地 selectedCaptionId 到 store（用于跨组件多选语义）
  useEffect(() => {
    if (selectedCaptionId && !selectedCaptionIdsFromStore.includes(selectedCaptionId)) {
      setSelectedCaptionIdsInStore([selectedCaptionId]);
    } else if (!selectedCaptionId && selectedCaptionIdsFromStore.length) {
      setSelectedCaptionIdsInStore([]);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedCaptionId]);
  // M2 spec 4.2.5：吸附视觉提示线。collectSnapPoints 在拖拽开始时计算一次，
  // 拖拽中根据当前 draft.startFrame 找最近吸附点；snapLine 状态控制竖线显示。
  const [snapLine, setSnapLine] = useState<{ frame: number; label: string } | null>(null);
  // M2 spec 4.2.6：拖拽幽灵预览。draft 表示目标位置，原位置保留显示；
  // 当拖拽激活时，渲染半透明副本跟随 draft，原片段仍占位。
  const [dragGhost, setDragGhost] = useState<{ layerId: string; left: number; width: number } | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const rulerRef = useRef<HTMLDivElement>(null);
  const interaction = useRef<Interaction>(null);
  // 标尺/播放头刮擦状态（G5）：按下后进入连续 seek，松手结束
  const [scrubbing, setScrubbing] = useState(false);
  // M1 多选（spec 4.3.2）：主选 = 数组最后一个（最近选中，剪映语义）
  const primaryLayerId = selectedLayerIds.length ? selectedLayerIds[selectedLayerIds.length - 1] : "";
  // 框选（marquee）状态：拖拽中的矩形（client 坐标）。用 marqueeing 布尔 + marqueeRef
  // 让 window 监听只在开始/结束时挂载一次，而不是每次 move 重建。
  const contentRef = useRef<HTMLDivElement>(null);
  const labelsRef = useRef<HTMLDivElement>(null);
  const [marquee, setMarquee] = useState<{ x0: number; y0: number; x1: number; y1: number } | null>(null);
  const [marqueeing, setMarqueeing] = useState(false);
  const marqueeRef = useRef<{ x0: number; y0: number; x1: number; y1: number } | null>(null);
  const marqueeMovedRef = useRef(false);
  // M2 任务 7：时间码点击输入（spec 4.3.9）。点击读数切换为输入框，回车跳转、Esc 取消（H18 第一层）。
  const [editingTime, setEditingTime] = useState(false);
  const [timeDraft, setTimeDraft] = useState("");
  const timeInputRef = useRef<HTMLInputElement>(null);
  // 拖拽性能地基（spec 4.3.10 / task 2）：pointermove 写入 ref，rAF 合并 setState，每帧最多渲染 1 次
  // M2 同步：pendingSnapRef/pendingGhostRef 同走 rAF，避免吸附线/幽灵预览卡顿
  const rafRef = useRef<number | null>(null);
  const pendingDraftRef = useRef<Draft | null>(null);
  const pendingCaptionRef = useRef<CaptionDraft | null>(null);
  const pendingSnapRef = useRef<{ frame: number; label: string } | null>(null);
  const pendingGhostRef = useRef<{ layerId: string; left: number; width: number } | null>(null);
  // M3 H17：区分程序化滚动（follow effect 的 scrollTo）与用户手动滚动。
  // 程序化滚动前置 true，onScroll 命中后清零；命中时若仍为 false 即用户触发 → setManualScrollOverride(true)。
  const programmaticScrollRef = useRef(false);
  // M3 H15：拖拽/框选时指针进入视口左右边缘 20px 内，rAF 持续按 delta 滚动 scrollLeft。
  // edgeScrollDeltaRef 由各 move handler 写入（含方向与深度比例的 px/帧 delta；0 = 不在边缘），
  // edgeLoop（滚动 effect 内）每帧读取并应用，指针静止在边缘时仍持续滚动直到拖拽结束。
  const edgeScrollDeltaRef = useRef(0);
  const edgeScrollRafRef = useRef<number | null>(null);
  // M4 任务 3：拖拽时间码 tooltip。pendingTooltipRef 走主 rAF（与 draft/snap/ghost 同帧），
  // 渲染为 fixed 跟随光标的小卡片，显示当前 move/trim 起止时间码。
  const pendingTooltipRef = useRef<{ x: number; y: number; text: string } | null>(null);
  const [dragTooltip, setDragTooltip] = useState<{ x: number; y: number; text: string } | null>(null);
  // M3 H17：监听 playing 由 false→true（用户重新播放），清掉 manualScrollOverride 恢复跟随。
  const prevPlayingRef = useRef(false);
  // 右键上下文菜单（与剪映一致：在时间轴上右键即出 分割 / 删除 / 锁定 / 编辑）
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number; kind: "layer" | "caption"; id: string } | null>(null);
  useEffect(() => {
    if (!ctxMenu) return;
    const onDown = () => setCtxMenu(null);
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") setCtxMenu(null); };
    const onBlur = () => setCtxMenu(null);
    window.addEventListener("pointerdown", onDown);
    window.addEventListener("keydown", onKey);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("pointerdown", onDown);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("blur", onBlur);
    };
  }, [ctxMenu]);

  // 切回选择模式 / 关闭悬停线 / 开始播放 / 刮擦 / 框选 / 右键菜单 / 抓手模式 / 窗口失焦时立即清空跟随线
  useEffect(() => {
    if (!shouldShowHoverGuide || playing || scrubbing || marqueeing || ctxMenu || isHandToolActive) {
      setHoverGuideFrame(null);
      onHoverPreview?.(null);
    }
  }, [ctxMenu, isHandToolActive, marqueeing, onHoverPreview, playing, scrubbing, shouldShowHoverGuide]);

  useEffect(() => {
    const onBlur = () => {
      setHoverGuideFrame(null);
      onHoverPreview?.(null);
    };
    window.addEventListener("blur", onBlur);
    return () => window.removeEventListener("blur", onBlur);
  }, [onHoverPreview]);

  // G10: 中键拖拽平移时间线（剪映语义：中键按住拖动 = 平移；H 键切换手形工具模式）
  const panningRef = useRef(false);
  const panStartRef = useRef<{ x: number; y: number; scrollLeft: number; scrollTop: number } | null>(null);
  const panCaptureRef = useRef<{ target: Element; pointerId: number } | null>(null);

  // 中键按下 → 进入平移拖拽
  function handleMiddleButtonDown(event: ReactPointerEvent) {
    if (event.button !== 1) return;
    event.preventDefault();
    event.stopPropagation();
    const scroll = scrollRef.current;
    if (!scroll) return;
    clearHoverGuide();
    panningRef.current = true;
    panStartRef.current = {
      x: event.clientX,
      y: event.clientY,
      scrollLeft: scroll.scrollLeft,
      scrollTop: scroll.scrollTop,
    };
    panCaptureRef.current = { target: event.currentTarget as Element, pointerId: event.pointerId };
    try { (event.currentTarget as Element).setPointerCapture(event.pointerId); } catch { /* ignore */ }
  }

  // 中键/抓手平移：全局 pointermove/pointerup/pointercancel/blur 监听
  useEffect(() => {
    function onPointerMove(event: PointerEvent) {
      if (!panningRef.current) return;
      const start = panStartRef.current;
      const scroll = scrollRef.current;
      if (!start || !scroll) return;
      scroll.scrollLeft = start.scrollLeft - (event.clientX - start.x);
      scroll.scrollTop = start.scrollTop - (event.clientY - start.y);
    }
    function stopPan() {
      if (!panningRef.current && !panCaptureRef.current) return;
      panningRef.current = false;
      panStartRef.current = null;
      const cap = panCaptureRef.current;
      panCaptureRef.current = null;
      if (cap) {
        try { cap.target.releasePointerCapture(cap.pointerId); } catch { /* ignore */ }
      }
    }
    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", stopPan);
    window.addEventListener("pointercancel", stopPan);
    window.addEventListener("blur", stopPan);
    return () => {
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", stopPan);
      window.removeEventListener("pointercancel", stopPan);
      window.removeEventListener("blur", stopPan);
    };
  }, []);

  // H 键手形工具模式下，左键拖拽也走平移（而非框选）
  function handleHandToolPointerDown(event: ReactPointerEvent) {
    if (!isHandToolActive || event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    const scroll = scrollRef.current;
    if (!scroll) return;
    clearHoverGuide();
    panningRef.current = true;
    panStartRef.current = {
      x: event.clientX,
      y: event.clientY,
      scrollLeft: scroll.scrollLeft,
      scrollTop: scroll.scrollTop,
    };
    panCaptureRef.current = { target: event.currentTarget as Element, pointerId: event.pointerId };
    try { (event.currentTarget as Element).setPointerCapture(event.pointerId); } catch { /* ignore */ }
  }
  function openContextMenu(event: ReactMouseEvent, kind: "layer" | "caption", id: string) {
    event.preventDefault();
    event.stopPropagation();
    clearHoverGuide();
    setCtxMenu({ x: event.clientX, y: event.clientY, kind, id });
  }
  // M2 任务 7：时间码输入确认（回车 / blur）。解析失败静默取消，不跳转。
  function commitTimeInput() {
    if (!canvas) { setEditingTime(false); setTimeDraft(""); return; }
    const frame = parseTimecodeInput(timeDraft, fps);
    if (frame !== null) onSeek(Math.max(0, Math.min(canvas.durationFrames - 1, frame)));
    setEditingTime(false);
    setTimeDraft("");
  }
  useEffect(() => { if (editingTime) timeInputRef.current?.focus(); }, [editingTime]);
  const canEditTiming = (layer: EditableLayer) => !layer.locked && layer.allowedEdits.includes("startFrame") && layer.allowedEdits.includes("durationFrames");
  const fps = canvas?.fps ?? 30;
  const durationSeconds = canvas ? canvas.durationFrames / fps : 0;
  const width = Math.max(960, durationSeconds * BASE_PIXELS_PER_SECOND * zoom);
  const pxPerFrame = width / Math.max(1, canvas?.durationFrames ?? 1);
  const pxPerMs = pxPerFrame * fps / 1000;
  const tickSeconds = zoom < .65 ? 20 : zoom < 1.4 ? 10 : zoom < 2.8 ? 5 : 2;
  const visibleLayers = artifact.editableLayers.filter((layer) => !layer.deleted);
  const { main: mainVideoLayers, overlay: overlayLayers, cam: camLayers } = partitionVisualTrackLayers(visibleLayers, canvas);
  const { slotMap: overlaySlotMap, maxSlot: maxOverlaySlot, groups: overlayTrackGroups } = useMemo(
    () => buildOverlayTrackGroups(overlayLayers),
    [overlayLayers],
  );
  const stageEffectLayers = visibleLayers.filter((layer) => isStageEffectLayer(layer));
  const zoomEffectLayers = visibleLayers.filter((layer) => !["caption", "video", "audio", "image"].includes(layer.kind) && !isStageEffectLayer(layer));
  const captionLayers = visibleLayers.filter((layer) => layer.kind === "caption");
  const audioLayers = useMemo(() => visibleLayers.filter((layer) => layer.kind === "audio"), [visibleLayers]);
  const { slotMap: audioSlotMap, maxSlot: maxAudioSlot, groups: audioTrackGroups } = useMemo(
    () => buildAudioTrackGroups(audioLayers),
    [audioLayers],
  );

  // 语义化轨道（从上到下严格对齐画布前后遮挡层级）：
  // 字幕 → 特效(3D倾斜/放大镜分段) → 动效 → 画中画 N ... 画中画 1（每条独立单行，上轨盖下轨）→ (人像按需) → 主画面(主轴) → 音频
  type TrackRow = {
    id: string;
    category: "video" | "fx" | "zoom" | "overlay" | "audio" | "caption" | "cam";
    label: string;
    layers: EditableLayer[];
    lanes: EditableLayer[][];
    count: number;
    kindHint: "visual" | "audio";
    accent: string;
    trackSlot?: number;
    isPrimary?: boolean;
    compactWhenEmpty?: boolean;
    laneStep: number;
    rowHeight: number;
  };
  function isTrackHidden(track: TrackRow): boolean {
    if (track.category === "caption" && track.layers.length === 0) return false;
    return track.layers.some((layer) => {
      const state = trackControls[layer.id];
      return state?.hidden ?? false;
    });
  }
  function isTrackMuted(track: TrackRow): boolean {
    if (track.category !== "audio") return false;
    return track.layers.some((layer) => {
      const state = trackControls[layer.id];
      return state?.muted ?? false;
    });
  }
  function toggleTrackHidden(track: TrackRow, event: ReactMouseEvent) {
    event.stopPropagation();
    event.preventDefault();
    const anyHidden = isTrackHidden(track);
    track.layers.forEach((layer) => {
      setTrackControl(layer.id, "hidden", !anyHidden, layer.kind);
    });
  }
  function toggleTrackMute(track: TrackRow, event: ReactMouseEvent) {
    event.stopPropagation();
    event.preventDefault();
    const anyMuted = isTrackMuted(track);
    track.layers.forEach((layer) => {
      setTrackControl(layer.id, "muted", !anyMuted, "audio");
    });
  }
  const project = useEditorStore((store) => store.project);
  const commitProject = useEditorStore((store) => store.commit);
  const setPlayheadMs = useEditorStore((store) => store.setPlayhead);
  const setSelection = useEditorStore((store) => store.setSelection);
  const trackControls = useEditorStore((store) => store.trackControls);
  const setTrackControl = useEditorStore((store) => store.setTrackControl);
  const pushToast = useEditorStore((store) => store.pushToast);
  const captions = project?.captions ?? [];
  const projectDurationMs = project?.settings.durationMs ?? Math.round((canvas?.durationFrames ?? 1) / fps * 1_000);

  const makeTrackRow = (spec: {
    id: string;
    category: TrackRow["category"];
    label: string;
    layers: EditableLayer[];
    count?: number;
    kindHint: "visual" | "audio";
    accent: string;
    trackSlot?: number;
    isPrimary?: boolean;
    compactWhenEmpty?: boolean;
    singleLane?: boolean;
  }): TrackRow => {
    const count = spec.count ?? spec.layers.length;
    const isCaptionWithTimed = spec.category === "caption" && captions.length > 0;
    const lanes = isCaptionWithTimed
      ? []
      : spec.singleLane
        ? (spec.layers.length > 0 ? [[...spec.layers].sort((a, b) => a.startFrame - b.startFrame)] : [])
        : packTimelineLanes(spec.layers);
    const laneCount = Math.max(1, lanes.length);
    const isAuxThin = spec.category === "caption" || spec.category === "fx" || spec.category === "zoom" || spec.category === "audio" || spec.category === "overlay";
    const laneStep = spec.isPrimary
      ? Math.max(46, trackHeight + 12)
      : isAuxThin
        ? 28
        : 34;
    const rowHeight = count === 0 && spec.compactWhenEmpty
      ? 24
      : laneCount > 1
        ? laneCount * laneStep + 8
        : spec.isPrimary
          ? Math.max(52, trackHeight + 16)
          : isAuxThin
            ? 32
            : 36;
    return {
      ...spec,
      count,
      lanes,
      laneStep,
      rowHeight,
    };
  };

  const showNewOverlayDropRow = Boolean(
    (draggingAsset && (draggingAsset.kind === "video" || draggingAsset.kind === "image"))
    || draggingOverlayId,
  );
  const showNewAudioDropRow = Boolean(
    (draggingAsset && draggingAsset.kind === "audio")
    || draggingAudioId,
  );

  const trackRows: TrackRow[] = [
    makeTrackRow({
      id: "subtitles",
      category: "caption",
      label: "字幕",
      layers: captionLayers,
      count: captions.length > 0 ? captions.length : captionLayers.length,
      kindHint: "visual",
      accent: "#f59e0b",
      compactWhenEmpty: true,
    }),
    makeTrackRow({
      id: "stage-effects",
      category: "fx",
      label: "特效",
      layers: stageEffectLayers,
      kindHint: "visual",
      accent: "#a855f7",
      compactWhenEmpty: true,
    }),
    makeTrackRow({
      id: "zoom-focus",
      category: "zoom",
      label: "动效",
      layers: zoomEffectLayers,
      kindHint: "visual",
      accent: "#38bdf8",
      compactWhenEmpty: true,
    }),
    ...(showNewOverlayDropRow
      ? [makeTrackRow({
          id: "new-overlay-drop",
          category: "overlay",
          label: `＋ 画中画 ${overlayTrackGroups.length + 1}`,
          layers: [],
          kindHint: "visual",
          accent: "#22d3ee",
          trackSlot: maxOverlaySlot + 1,
          singleLane: true,
        })]
      : []),
    ...overlayTrackGroups.map((group) => makeTrackRow({
      id: `overlay-pip-${group.slot}`,
      category: "overlay",
      label: `画中画 ${group.displayIndex}`,
      layers: group.layers,
      kindHint: "visual",
      accent: "#06b6d4",
      trackSlot: group.slot,
      singleLane: true,
    })),
    makeTrackRow({
      id: "camera-pip",
      category: "cam",
      label: "人像",
      layers: camLayers,
      kindHint: "visual",
      accent: "#10b981",
      compactWhenEmpty: true,
    }),
    makeTrackRow({
      id: "main-video",
      category: "video",
      label: "主画面",
      layers: mainVideoLayers,
      kindHint: "visual",
      accent: "#3b82f6",
      isPrimary: true,
      singleLane: true,
    }),
    ...(audioTrackGroups.length === 0
      ? [makeTrackRow({
          id: "audio-mic",
          category: "audio",
          label: "音频",
          layers: [],
          kindHint: "audio",
          accent: "#22c55e",
          trackSlot: 1,
          compactWhenEmpty: true,
          singleLane: true,
        })]
      : audioTrackGroups.map((group) => makeTrackRow({
          id: `audio-track-${group.slot}`,
          category: "audio",
          label: `音频 ${group.displayIndex}`,
          layers: group.layers,
          kindHint: "audio",
          accent: "#22c55e",
          trackSlot: group.slot,
          singleLane: true,
        }))),
    ...(showNewAudioDropRow
      ? [makeTrackRow({
          id: "new-audio-drop",
          category: "audio",
          label: `＋ 音频 ${audioTrackGroups.length + 1}`,
          layers: [],
          kindHint: "audio",
          accent: "#4ade80",
          trackSlot: maxAudioSlot + 1,
          singleLane: true,
        })]
      : []),
  ];

  const selectedTrackId = useMemo(() => {
    if (selectedCaptionId) return "subtitles";
    const primaryLayerId = selectedLayerIds[selectedLayerIds.length - 1];
    return primaryLayerId ? trackRows.find((track) => track.layers.some((layer) => layer.id === primaryLayerId))?.id ?? null : null;
  }, [selectedCaptionId, selectedLayerIds, trackRows]);

  useEffect(() => {
    if (selectedCaptionId && !captions.some((caption) => caption.id === selectedCaptionId)) setSelectedCaptionId(null);
  }, [captions, selectedCaptionId]);

  // Caption inline edit state: rendered as a sibling textarea (not nested inside button).
  const [editingCaptionId, setEditingCaptionId] = useState<string | null>(null);
  const [captionDraft, setCaptionDraft] = useState("");
  const [captionSaving, setCaptionSaving] = useState(false);
  const [captionSaveError, setCaptionSaveError] = useState("");
  const captionEditorRef = useRef<HTMLTextAreaElement>(null);

  const saveCaptionEdit = async (): Promise<boolean> => {
    if (!editingCaptionId || captionSaving) return false;
    const caption = captions.find((item) => item.id === editingCaptionId);
    if (!caption || caption.text === captionDraft) {
      setEditingCaptionId(null);
      setCaptionSaveError("");
      return true;
    }
    setCaptionSaving(true);
    setCaptionSaveError("");
    const saved = await commitProject([{ type: "caption.update", captionId: editingCaptionId, text: captionDraft }], "修改字幕");
    setCaptionSaving(false);
    if (!saved) {
      setCaptionSaveError("字幕保存失败，请保留当前文字并重试。");
      return false;
    }
    setEditingCaptionId(null);
    return true;
  };
  const startCaptionEdit = async (captionId: string, text: string) => {
    if (editingCaptionId && editingCaptionId !== captionId && !await saveCaptionEdit()) return;
    setEditingCaptionId(captionId);
    setCaptionDraft(text);
    setCaptionSaveError("");
  };
  const cancelCaptionEdit = () => { if (!captionSaving) { setEditingCaptionId(null); setCaptionSaveError(""); } };
  const onCaptionEditorKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); void saveCaptionEdit(); }
    else if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); cancelCaptionEdit(); }
  };

  useEffect(() => {
    if (!editingCaptionId) return;
    const editor = captionEditorRef.current;
    if (!editor) return;
    editor.focus();
    const end = editor.value.length;
    editor.setSelectionRange(end, end);
  }, [editingCaptionId]);

  // Exit caption edit when clicking outside the textarea (capture phase).
  useEffect(() => {
    if (!editingCaptionId) return;
    const onDown = (event: PointerEvent) => {
      const target = event.target as Element | null;
      if (!target) return;
      if (!target.closest(".timeline-caption-editor") && !target.closest(".caption-clip")) {
        void saveCaptionEdit();
      }
    };
    window.addEventListener("pointerdown", onDown, true);
    return () => window.removeEventListener("pointerdown", onDown, true);
  }, [editingCaptionId, captionDraft, captions]);

  const ticks = useMemo(() => Array.from({ length: Math.ceil(durationSeconds / tickSeconds) + 1 }, (_, index) => index * tickSeconds), [durationSeconds, tickSeconds]);
  const showFrameTicks = zoom >= 2.8;
  // 拖拽性能地基（spec 4.3.10 / task 2.3）：帧刻度改为 CSS repeating-linear-gradient 背景，
  // 零 DOM 节点（原方案在 2.8x 缩放下 60s@30fps 生成约 1770 个 <i> 节点，是缩放卡顿主因）。
  const frameTicksCss = useMemo(() => {
    if (!showFrameTicks) return null;
    const period = Math.max(1, pxPerFrame);
    return (
      <div
        aria-hidden="true"
        className="timeline-frame-ticks"
        style={{ backgroundImage: `repeating-linear-gradient(to right, rgba(255,255,255,0.16) 0, rgba(255,255,255,0.16) 1px, transparent 1px, transparent ${period}px)` }}
      />
    );
  }, [showFrameTicks, pxPerFrame]);

  useEffect(() => {
    // 拖拽性能地基（spec 4.3.10）：rAF 合并高频 pointermove 的 setState，每帧最多渲染 1 次。
    // M2 spec 4.2.5/4.2.6 同步：rAF 内同步更新 snapLine/dragGhost，避免节流导致吸附提示卡顿。
    function scheduleRender() {
      if (rafRef.current !== null) return;
      rafRef.current = requestAnimationFrame(() => {
        rafRef.current = null;
        if (pendingDraftRef.current) setDraft(pendingDraftRef.current);
        if (pendingCaptionRef.current) setCaptionTimingDraft(pendingCaptionRef.current);
        // 同步吸附线 + 幽灵预览 + 拖拽时间码 tooltip（同一帧渲染）
        const snap = pendingSnapRef.current;
        setSnapLine(snap);
        const ghost = pendingGhostRef.current;
        setDragGhost(ghost);
        const tip = pendingTooltipRef.current;
        setDragTooltip(tip);
      });
    }
    // M2 spec 4.2.5：吸附点缓存（拖拽开始时计算一次，拖拽中只查找最近点）。
    // 拖拽过程中其他图层不会动，无需每次重新计算。
    let snapPointsCache: number[] = [];
    const snapThreshold = Math.max(2, Math.round(fps * 0.08)); // ~80ms 或最少 2 帧
    function updateSnapAndGhost(active: NonNullable<Interaction>, nextDraft: Draft | null) {
      // 吸附线（仅在图层 move 模式生效，且 snapEnabled=true 且非 Alt 关闭）
      if (nextDraft && active.kind === "layer" && active.mode === "move" && snapEnabled) {
        const snap = findNearestSnap(nextDraft.startFrame, snapPointsCache, snapThreshold);
        if (snap !== null && snap !== nextDraft.startFrame) {
          // 应用吸附：把 startFrame 吸附到 snap 点
          nextDraft = { ...nextDraft, startFrame: snap };
          pendingSnapRef.current = { frame: snap, label: formatTime(snap / fps) };
        } else {
          pendingSnapRef.current = null;
        }
      } else {
        pendingSnapRef.current = null;
      }
      // 幽灵预览（图层 move 模式 + 拖拽已开始移动）
      if (nextDraft && active.kind === "layer" && active.mode === "move" && active.moved) {
        pendingGhostRef.current = {
          layerId: nextDraft.id,
          left: nextDraft.startFrame * pxPerFrame,
          width: Math.max(12, nextDraft.durationFrames * pxPerFrame),
        };
      } else {
        pendingGhostRef.current = null;
      }
    }
    function move(event: PointerEvent) {
      const active = interaction.current;
      if (!active || !canvas) return;
      const dx = event.clientX - active.originX;
      const dy = event.clientY - active.originY;
      if (!active.moved && Math.abs(dx) < DRAG_THRESHOLD_PX && Math.abs(dy) < DRAG_THRESHOLD_PX) return;
      if (!active.moved) {
        active.moved = true;
        if (active.kind === "layer") {
          onSelectLayers([active.layer.id]);
          if (active.mode === "move" && overlaySlotMap.has(active.layer.id)) {
            setDraggingOverlayId(active.layer.id);
            const curSlot = overlaySlotMap.get(active.layer.id) ?? 1;
            dragOverlayTargetSlotRef.current = curSlot;
            setDragOverlayTargetTrackId(`overlay-pip-${curSlot}`);
          } else if (active.mode === "move" && audioSlotMap.has(active.layer.id)) {
            setDraggingAudioId(active.layer.id);
            const curSlot = audioSlotMap.get(active.layer.id) ?? 1;
            dragAudioTargetSlotRef.current = curSlot;
            setDragOverlayTargetTrackId(`audio-track-${curSlot}`);
          }
          // 拖拽开始时计算吸附点缓存（包含除自己外的所有可见图层）
          snapPointsCache = collectSnapPoints(
            visibleLayers.filter((l) => l.id !== active.layer.id),
            currentFrame,
          );
        }
      }
      if (active.kind === "caption") {
        const frameMs = 1_000 / fps;
        const rawDeltaMs = dx / Math.max(pxPerMs, Number.EPSILON);
        const deltaMs = event.altKey ? Math.round(rawDeltaMs) : Math.round(Math.round(rawDeltaMs / frameMs) * frameMs);
        const minimumMs = Math.max(1, Math.round(frameMs));
        const { caption, mode } = active;
        const next = mode === "trim-start"
          ? { id: caption.id, startMs: Math.max(0, Math.min(caption.endMs - minimumMs, caption.startMs + deltaMs)), endMs: caption.endMs }
          : { id: caption.id, startMs: caption.startMs, endMs: Math.max(caption.startMs + minimumMs, Math.min(projectDurationMs, caption.endMs + deltaMs)) };
        captionTimingDraftRef.current = next;
        pendingCaptionRef.current = next;
        scheduleRender();
      } else {
        // M2 spec 4.2.5：Alt 关闭吸附（与剪映一致）。原 snapFrame 函数仅在帧级别吸附，
        // 现改为先计算 deltaFrames，再由 updateSnapAndGhost 做最近邻吸附。
        const rawDeltaFrames = Math.round(dx / pxPerFrame);
        const deltaFrames = event.altKey ? rawDeltaFrames : snapFrame(rawDeltaFrames, fps, false);
        const { layer, mode } = active;
        let nextDraft: Draft | null = null;
        if (mode === "move") {
          // 自由预览目标位置：主画面松手时自动重排不重叠，画中画松手时自动按轨号/上浮防重叠
          const desiredStart = Math.max(0, Math.min(canvas.durationFrames - layer.durationFrames, layer.startFrame + deltaFrames));
          nextDraft = { id: layer.id, startFrame: desiredStart, durationFrames: layer.durationFrames };

          // 画中画片段支持上下跨轨拖拽（画中画 1 <-> 画中画 2 <-> ＋ 新画面轨）
          if (overlaySlotMap.has(layer.id) && contentRef.current) {
            const rows = Array.from(contentRef.current.querySelectorAll<HTMLElement>("[data-track-id]"));
            const overlayRows = rows.filter((el) => el.dataset.trackCategory === "overlay");
            let matchedRow: HTMLElement | null = null;
            for (const row of overlayRows) {
              const r = row.getBoundingClientRect();
              if (event.clientY >= r.top && event.clientY <= r.bottom) {
                matchedRow = row;
                break;
              }
            }
            if (!matchedRow && overlayRows.length > 0) {
              const topRect = overlayRows[0]!.getBoundingClientRect();
              if (event.clientY < topRect.top) matchedRow = overlayRows[0]!;
            }
            if (matchedRow) {
              const slotNum = Number(matchedRow.dataset.trackSlot);
              if (Number.isFinite(slotNum) && slotNum >= 1) {
                dragOverlayTargetSlotRef.current = Math.floor(slotNum);
                setDragOverlayTargetTrackId(matchedRow.dataset.trackId ?? null);
              }
            }
          } else if (audioSlotMap.has(layer.id) && contentRef.current) {
            // 音频片段支持上下跨轨拖拽（音频 1 <-> 音频 2 <-> ＋ 新音频轨）
            const rows = Array.from(contentRef.current.querySelectorAll<HTMLElement>("[data-track-id]"));
            const audioRows = rows.filter((el) => el.dataset.trackCategory === "audio");
            let matchedRow: HTMLElement | null = null;
            for (const row of audioRows) {
              const r = row.getBoundingClientRect();
              if (event.clientY >= r.top && event.clientY <= r.bottom) {
                matchedRow = row;
                break;
              }
            }
            if (!matchedRow && audioRows.length > 0) {
              const bottomRect = audioRows[audioRows.length - 1]!.getBoundingClientRect();
              if (event.clientY > bottomRect.bottom) matchedRow = audioRows[audioRows.length - 1]!;
            }
            if (matchedRow) {
              const slotNum = Number(matchedRow.dataset.trackSlot);
              if (Number.isFinite(slotNum) && slotNum >= 1) {
                dragAudioTargetSlotRef.current = Math.floor(slotNum);
                setDragOverlayTargetTrackId(matchedRow.dataset.trackId ?? null);
              }
            }
          }
        } else if (mode === "trim-start") {
          const mediaMinimumStart = ["video", "audio"].includes(layer.kind) ? layer.startFrame - (layer.mediaStartFrame ?? 0) : 0;
          const nextStart = Math.max(0, mediaMinimumStart, Math.min(layer.startFrame + layer.durationFrames - MIN_DURATION_FRAMES, layer.startFrame + deltaFrames));
          nextDraft = { id: layer.id, startFrame: nextStart, durationFrames: layer.durationFrames + layer.startFrame - nextStart };
        } else {
          const nextDuration = Math.max(MIN_DURATION_FRAMES, Math.min(canvas.durationFrames - layer.startFrame, layer.durationFrames + deltaFrames));
          nextDraft = { id: layer.id, startFrame: layer.startFrame, durationFrames: nextDuration };
        }
        updateSnapAndGhost(active, nextDraft);
        draftRef.current = nextDraft; pendingDraftRef.current = nextDraft; scheduleRender();
      }
      // M3 H15：拖拽到视口左右边缘 20px 内 → rAF 持续按深度比例滚动（指针静止也滚，直到松手）
      {
        const sc = scrollRef.current;
        if (sc) {
          const sr = sc.getBoundingClientRect();
          const distLeft = event.clientX - sr.left;
          const distRight = sr.right - event.clientX;
          if (distLeft < EDGE_ZONE) {
            edgeScrollDeltaRef.current = -EDGE_MAX_SPEED * (1 - distLeft / EDGE_ZONE);
            startEdgeScrollRef.current?.();
          } else if (distRight < EDGE_ZONE) {
            edgeScrollDeltaRef.current = EDGE_MAX_SPEED * (1 - distRight / EDGE_ZONE);
            startEdgeScrollRef.current?.();
          } else {
            edgeScrollDeltaRef.current = 0;
          }
        }
      }
      // M4 任务 3：拖拽时间码 tooltip（跟随光标，显示当前 move/trim 起止时间码与目标画中画轨）
      {
        let text = "";
        if (active.kind === "caption") {
          const c = captionTimingDraftRef.current;
          if (c) text = active.mode === "trim-start" ? `◀ ${formatTime(c.startMs / 1_000)}` : `▶ ${formatTime(c.endMs / 1_000)}`;
        } else {
          const d = draftRef.current;
          if (d) {
            if (active.mode === "move" && overlaySlotMap.has(active.layer.id)) {
              const targetSlot = dragOverlayTargetSlotRef.current ?? (overlaySlotMap.get(active.layer.id) ?? 1);
              const matchedGroup = overlayTrackGroups.find((g) => g.slot === targetSlot);
              const trackTag = matchedGroup ? `画中画 ${matchedGroup.displayIndex}` : `＋ 画中画 ${overlayTrackGroups.length + 1}`;
              text = `${trackTag} · → ${formatTime(d.startFrame / fps)}`;
            } else if (active.mode === "move" && audioSlotMap.has(active.layer.id)) {
              const targetSlot = dragAudioTargetSlotRef.current ?? (audioSlotMap.get(active.layer.id) ?? 1);
              const matchedGroup = audioTrackGroups.find((g) => g.slot === targetSlot);
              const trackTag = matchedGroup ? `音频 ${matchedGroup.displayIndex}` : `＋ 音频 ${audioTrackGroups.length + 1}`;
              text = `${trackTag} · → ${formatTime(d.startFrame / fps)}`;
            } else {
              text = active.mode === "move"
                ? `→ ${formatTime(d.startFrame / fps)}`
                : active.mode === "trim-start"
                  ? `◀ ${formatTime(d.startFrame / fps)}`
                  : `▶ ${formatTime((d.startFrame + d.durationFrames) / fps)}`;
            }
          }
        }
        if (text) pendingTooltipRef.current = { x: event.clientX, y: event.clientY, text };
        else pendingTooltipRef.current = null;
      }
    }
    function finishDrag(shouldCommit: boolean) {
      const active = interaction.current;
      if (!active) return;
      if (shouldCommit && active.moved) {
        if (active.kind === "caption") {
          const latest = captionTimingDraftRef.current;
          if (latest) void commitProject([{ type: "caption.updateTiming", captionId: latest.id, startMs: latest.startMs, endMs: latest.endMs }], "裁剪字幕");
        } else {
          const latest = draftRef.current;
          if (latest) {
            const isMainMove = active.mode === "move" && mainVideoLayers.some((l) => l.id === latest.id);
            const isOverlayMove = active.mode === "move" && overlaySlotMap.has(latest.id);
            const isAudioMove = active.mode === "move" && audioSlotMap.has(latest.id);
            if (isMainMove) {
              const reordered = reorderMainTrackClips(latest.id, latest.startFrame, mainVideoLayers);
              for (const item of reordered) {
                onCommit(item.id, { startFrame: item.startFrame });
              }
            } else if (isOverlayMove) {
              const curSlot = overlaySlotMap.get(latest.id) ?? 1;
              const preferredSlot = dragOverlayTargetSlotRef.current ?? curSlot;
              const finalSlot = findFreeOverlayTrackSlot(
                latest.startFrame,
                latest.durationFrames,
                overlayLayers,
                overlaySlotMap,
                preferredSlot,
                latest.id,
              );
              const prevSlot = readOverlayTrackSlot(active.layer);
              const patch: EditableLayerPatch = {
                startFrame: latest.startFrame,
                durationFrames: latest.durationFrames,
              };
              if (finalSlot !== prevSlot || finalSlot !== curSlot) {
                patch.motionProps = { ...(active.layer.motionProps ?? {}), trackSlot: finalSlot };
              }
              onCommit(latest.id, patch);
              if (finalSlot !== preferredSlot) {
                pushToast(`该时间段已有画面，已自动上浮至画中画 ${finalSlot}`, "info");
              }
            } else if (isAudioMove) {
              const curSlot = audioSlotMap.get(latest.id) ?? 1;
              const preferredSlot = dragAudioTargetSlotRef.current ?? curSlot;
              const finalSlot = findFreeOverlayTrackSlot(
                latest.startFrame,
                latest.durationFrames,
                audioLayers,
                audioSlotMap,
                preferredSlot,
                latest.id,
              );
              const prevSlot = readOverlayTrackSlot(active.layer);
              const patch: EditableLayerPatch = {
                startFrame: latest.startFrame,
                durationFrames: latest.durationFrames,
              };
              if (finalSlot !== prevSlot || finalSlot !== curSlot) {
                patch.motionProps = { ...(active.layer.motionProps ?? {}), trackSlot: finalSlot };
              }
              onCommit(latest.id, patch);
              if (finalSlot !== preferredSlot) {
                pushToast(`该时间段已有音频，已自动移至音频 ${finalSlot}`, "info");
              }
            } else {
              onCommit(latest.id, { startFrame: latest.startFrame, durationFrames: latest.durationFrames });
            }
          }
        }
      }
      try { active.target.releasePointerCapture(active.pointerId); } catch { /* already released */ }
      interaction.current = null;
      draftRef.current = null;
      setDraft(null);
      captionTimingDraftRef.current = null;
      setCaptionTimingDraft(null);
      setDraggingOverlayId(null);
      setDraggingAudioId(null);
      setDragOverlayTargetTrackId(null);
      dragOverlayTargetSlotRef.current = null;
      dragAudioTargetSlotRef.current = null;
      // 清理吸附线 + 幽灵预览 + 拖拽 tooltip + 边缘滚动
      setSnapLine(null);
      setDragGhost(null);
      setDragTooltip(null);
      pendingSnapRef.current = null;
      pendingGhostRef.current = null;
      pendingTooltipRef.current = null;
      edgeScrollDeltaRef.current = 0;
    }
    const end = () => finishDrag(true);
    const cancel = () => finishDrag(false);
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", cancel);
    window.addEventListener("blur", cancel);
    return () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", end);
      window.removeEventListener("pointercancel", cancel);
      window.removeEventListener("blur", cancel);
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    };
  }, [audioLayers, audioSlotMap, audioTrackGroups, canvas, commitProject, currentFrame, fps, mainVideoLayers, onCommit, onSelectLayers, overlayLayers, overlaySlotMap, overlayTrackGroups, projectDurationMs, pxPerFrame, pxPerMs, snapEnabled, visibleLayers]);

  // Esc 优先级链：时间码输入 > 字幕编辑 > 框选 > 右键菜单 > 清空多选 > 清空单选
  useEffect(() => {
    function handleEsc(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      // 0. 剪映 B 键分割模式 / H 键抓手平移模式 → Esc 先切回 A 选择工具并清除悬停线
      if (timelineTool === "split" || isHandToolActive) {
        setTimelineTool("select");
        setHandToolActive(false);
        clearHoverGuide();
        return;
      }
      // 1. 时间码输入
      if (editingTime) {
        setEditingTime(false);
        setTimeDraft("");
        return;
      }
      // 2. 字幕编辑
      if (editingCaptionId) {
        cancelCaptionEdit();
        return;
      }
      // 3. 框选（marquee）
      if (marqueeing || marquee) {
        setMarqueeing(false);
        setMarquee(null);
        marqueeRef.current = null;
        return;
      }
      // 4. 右键菜单
      if (ctxMenu) {
        setCtxMenu(null);
        return;
      }
      // 5. 清空多选
      if (selectedLayerIds.length > 1) {
        onSelectLayers([]);
        return;
      }
      // 6. 清空单选
      if (selectedLayerIds.length === 1 || selectedCaptionId) {
        onSelectLayers([]);
        setSelectedCaptionId(null);
        return;
      }
    }
    window.addEventListener("keydown", handleEsc, true);
    return () => window.removeEventListener("keydown", handleEsc, true);
  }, [editingTime, editingCaptionId, marqueeing, marquee, ctxMenu, selectedLayerIds, selectedCaptionId, onSelectLayers, cancelCaptionEdit, timelineTool, setTimelineTool, isHandToolActive, setHandToolActive]);

  const selectedCaption = captions.find((caption) => caption.id === selectedCaptionId);
  const selectedLayer = selectedCaption ? undefined : visibleLayers.find((layer) => layer.id === primaryLayerId);

  function frameFromClientX(clientX: number): number {
    const ruler = rulerRef.current;
    if (!ruler || !canvas) return currentFrame;
    const rect = ruler.getBoundingClientRect();
    const ratio = (clientX - rect.left) / Math.max(1, rect.width);
    let target = timelineSeekFrame(ratio, canvas.durationFrames);
    // 磁吸开启时，若鼠标非常接近播放头（<= 6px），直接吸附到播放头
    if (snapEnabled && Math.abs(target - currentFrame) * pxPerFrame <= 6) {
      target = currentFrame;
    }
    return target;
  }

  /** 剪映同款智能分割：有选中片段/字幕就切选中的；未选中任何片段时自动切播放头压着的主画面（或顶层）片段 */
  async function splitSmartAtFrame(frame: number): Promise<void> {
    const ms = Math.round((frame / Math.max(1, fps)) * 1_000);
    if (selectedCaption && canSplitCaptionAtMs(selectedCaption, ms)) {
      await splitCaption(selectedCaption, ms);
      return;
    }
    if (selectedLayerIds.length > 0) {
      let splitCount = 0;
      for (const id of selectedLayerIds) {
        const candidate = visibleLayers.find((l) => l.id === id);
        if (candidate && canSplitLayerAtFrame(candidate, frame)) {
          await onSplit(candidate.id, frame);
          splitCount += 1;
        }
      }
      if (splitCount > 0) return;
    }
    // 未选中片段（或选中片段不在播放头下）→ 自动匹配播放头压着的主画面视频，其次任意可见可切片段
    const fallbackTarget = mainVideoLayers.find((l) => canSplitLayerAtFrame(l, frame))
      ?? visibleLayers.find((l) => canSplitLayerAtFrame(l, frame));
    if (fallbackTarget) {
      await onSplit(fallbackTarget.id, frame);
      return;
    }
    const capUnder = captions.find((c) => canSplitCaptionAtMs(c, ms));
    if (capUnder) {
      await splitCaption(capUnder, ms);
      return;
    }
    pushToast("播放头未落在可分割片段内部", "info");
  }

  /** 剪映 Ctrl+Shift+B：一刀分割播放头穿过的全部未锁定轨道（含字幕） */
  async function splitAllTracksAtFrame(frame: number): Promise<void> {
    const ms = Math.round((frame / Math.max(1, fps)) * 1_000);
    const layerTargets = visibleLayers.filter((l) => canSplitLayerAtFrame(l, frame));
    const capTarget = captions.find((c) => canSplitCaptionAtMs(c, ms));
    if (!layerTargets.length && !capTarget) {
      pushToast("当前播放头处没有可分割的轨道片段", "info");
      return;
    }
    for (const layer of layerTargets) {
      await onSplit(layer.id, frame);
    }
    if (capTarget) {
      await splitCaption(capTarget, ms);
    }
    pushToast(`已分割播放头处 ${layerTargets.length + (capTarget ? 1 : 0)} 个片段`, "success");
  }

  /** 剪映 Q / W 精剪神键：向左删除（裁掉播放头左侧）或向右删除（裁掉播放头右侧） */
  function trimSideAtPlayhead(side: "left" | "right"): void {
    const target = (selectedLayer && canSplitLayerAtFrame(selectedLayer, currentFrame) ? selectedLayer : null)
      ?? mainVideoLayers.find((l) => canSplitLayerAtFrame(l, currentFrame))
      ?? visibleLayers.find((l) => canSplitLayerAtFrame(l, currentFrame));
    if (!target) {
      pushToast(`请将播放头放在片段内部再按 ${side === "left" ? "Q 向左裁切" : "W 向右裁切"}`, "info");
      return;
    }
    if (side === "left") {
      const delta = currentFrame - target.startFrame;
      const nextDuration = Math.max(MIN_DURATION_FRAMES, target.durationFrames - delta);
      const nextMediaStart = ["video", "audio"].includes(target.kind)
        ? (target.mediaStartFrame ?? 0) + delta
        : target.mediaStartFrame;
      onCommit(target.id, {
        startFrame: currentFrame,
        durationFrames: nextDuration,
        ...(nextMediaStart !== undefined ? { mediaStartFrame: nextMediaStart } : {}),
      });
      pushToast(`已向左裁切至 ${formatTime(currentFrame / fps)}（Q）`, "info");
    } else {
      const nextDuration = Math.max(MIN_DURATION_FRAMES, currentFrame - target.startFrame);
      onCommit(target.id, { durationFrames: nextDuration });
      pushToast(`已向右裁切至 ${formatTime(currentFrame / fps)}（W）`, "info");
    }
  }

  /** 剪映 ↑ / ↓：跳转到上一个或下一个片段切点 */
  function jumpToAdjacentCut(direction: -1 | 1): void {
    if (!canvas) return;
    const pts = new Set<number>([0, Math.max(0, canvas.durationFrames - 1)]);
    for (const l of visibleLayers) {
      pts.add(l.startFrame);
      pts.add(Math.min(canvas.durationFrames - 1, l.startFrame + l.durationFrames));
    }
    for (const c of captions) {
      pts.add(captionStartFrame(c, fps));
    }
    const sorted = Array.from(pts).sort((a, b) => a - b);
    if (direction < 0) {
      const prev = [...sorted].reverse().find((p) => p < currentFrame - 1);
      onSeek(prev ?? 0);
    } else {
      const next = sorted.find((p) => p > currentFrame + 1);
      onSeek(next ?? Math.max(0, canvas.durationFrames - 1));
    }
  }

  async function rippleDelete(layerId: string): Promise<boolean> {
    // 真正的波纹删除（G3 / spec 4.3.3）：删除图层后，把 startFrame 在它之后的所有
    // 未删除图层（跨轨道全局前移，与剪映波纹删除语义一致）按 duration 前移，
    // 合拢空隙。locked 或缺少 startFrame 编辑权限的图层跳过并汇总提示。
    const target = artifact.editableLayers.find((layer) => layer.id === layerId && !layer.deleted);
    if (!target) return false;
    const startFrame = target.startFrame;
    const duration = target.durationFrames;
    const deleted = await onDelete(layerId);
    if (!deleted) return false;
    let moved = 0;
    let skipped = 0;
    const subsequent = artifact.editableLayers
      .filter((layer) => !layer.deleted && layer.id !== layerId && layer.startFrame > startFrame)
      .sort((a, b) => a.startFrame - b.startFrame);
    for (const layer of subsequent) {
      if (layer.locked || !layer.allowedEdits.includes("startFrame")) {
        skipped += 1;
        continue;
      }
      const nextStart = Math.max(0, layer.startFrame - duration);
      await onCommit(layer.id, { startFrame: nextStart });
      moved += 1;
    }
    // M2 任务 10：字幕联动前移。caption 走 project 级 operations，一次性批量合并为单个
    // HistoryEntry（天然单步 undo，与 spec 4.3.3 的妥协说明一致）。仅平移完全处于被删
    // 片段之后的字幕，避免与仍在播放区内的字幕错位。
    const gapMs = (duration / fps) * 1000;
    const gapEndMs = ((startFrame + duration) / fps) * 1000;
    const shiftedCaptions = captions
      .filter((caption) => caption.startMs >= gapEndMs)
      .map((caption) => ({ type: "caption.updateTiming" as const, captionId: caption.id, startMs: caption.startMs - gapMs, endMs: caption.endMs - gapMs }));
    if (shiftedCaptions.length) await commitProject(shiftedCaptions, "波纹删除-字幕联动前移");
    // 播放头若在被删片段之后，同步前移以保持指向同一内容
    if (currentFrame > startFrame + duration) onSeek(currentFrame - duration);
    if (moved > 0 || skipped > 0) {
      pushToast(
        skipped > 0
          ? `已前移 ${moved} 个片段，${skipped} 个因锁定或权限跳过`
          : `已前移 ${moved} 个片段`,
        "success",
      );
    }
    return true;
  }

  // 播放时自动跟随滚动，保持播放头在视口 40% 位置（JianYing jog 模式）
  // M3 H17：播放中用户手动平移 → manualScrollOverride=true，跟随让位；重新播放 → 恢复跟随（见下方 effect）。
  // 程序化滚动前置 programmaticScrollRef=true，避免 onScroll 误判为用户滚动。
  useEffect(() => {
    if (!canvas) return;
    if (manualScrollOverride) return;
    const scroll = scrollRef.current;
    if (!scroll) return;
    const playheadX = currentFrame * pxPerFrame;
    const viewport = scroll.clientWidth;
    const currentLeft = scroll.scrollLeft;
    // 仅在播放头接近视口边缘（左侧 10% 或右侧 90%）时才滚动，避免手动浏览时被打断
    if (playheadX < currentLeft + viewport * 0.1 || playheadX > currentLeft + viewport * 0.9) {
      const targetLeft = playheadX - viewport * 0.4;
      programmaticScrollRef.current = true;
      scroll.scrollTo({ left: Math.max(0, targetLeft), behavior: "auto" });
    }
  }, [canvas, currentFrame, pxPerFrame, manualScrollOverride]);

  // M3 H17：playing 由 false→true（用户重新按下播放）→ 清掉 manualScrollOverride 恢复跟随。
  useEffect(() => {
    if (playing && !prevPlayingRef.current) setManualScrollOverride(false);
    prevPlayingRef.current = Boolean(playing);
  }, [playing, setManualScrollOverride]);

  // M3 H17 + H15：滚动容器监听。
  // - onScroll：非程序化滚动即用户手动平移 → setManualScrollOverride(true)（播放中跟随让位）。
  // - 边缘自动滚动（H15）：拖拽/框选进行中且指针在左右 20px 边缘内时，rAF 持续按 delta 滚动。
  //   move handler 计算 delta（含方向+深度比例）写入 edgeScrollDeltaRef，edgeLoop 每帧应用。
  //   指针静止在边缘时 edgeLoop 仍持续滚动，直到拖拽结束。
  const EDGE_ZONE = 20;
  const EDGE_MAX_SPEED = 16;
  const startEdgeScrollRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const scroller = el;
    function onScroll() {
      // 垂直滚动同步：轨道头跟随内容区滚动
      if (labelsRef.current && labelsRef.current.scrollTop !== scroller.scrollTop) {
        labelsRef.current.scrollTop = scroller.scrollTop;
      }
      if (programmaticScrollRef.current) {
        programmaticScrollRef.current = false;
        return;
      }
      // 用户手动滚动 → 让位自动跟随（H17）
      if (!manualScrollOverride) setManualScrollOverride(true);
    }
    function edgeLoop() {
      edgeScrollRafRef.current = null;
      const node = scrollRef.current;
      if (!node) return;
      const delta = edgeScrollDeltaRef.current;
      if (delta !== 0) node.scrollLeft += delta;
      // 仅在拖拽/框选进行中持续滚动
      if (interaction.current || marqueeing) {
        edgeScrollRafRef.current = requestAnimationFrame(edgeLoop);
      }
    }
    // 启动边缘滚动的入口：由各 move handler 在指针进入边缘时调用（通过 ref 暴露，避免 window 污染）
    startEdgeScrollRef.current = () => {
      if (edgeScrollRafRef.current === null) {
        edgeScrollRafRef.current = requestAnimationFrame(edgeLoop);
      }
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      el.removeEventListener("scroll", onScroll);
      if (edgeScrollRafRef.current !== null) cancelAnimationFrame(edgeScrollRafRef.current);
      startEdgeScrollRef.current = null;
    };
  }, [manualScrollOverride, marqueeing, setManualScrollOverride]);

  useEffect(() => {
    const onShortcut = (event: Event) => {
      const action = (event as CustomEvent<string>).detail;
      if (action === "zoom-in") setZoom((value) => Math.min(MAX_ZOOM, value * 1.35));
      else if (action === "zoom-out") setZoom((value) => Math.max(MIN_ZOOM, value / 1.35));
      else if (action === "zoom-fit") { setZoom(MIN_ZOOM); scrollRef.current?.scrollTo({ left: 0 }); }
      // M3 spec 4.3 任务 6：接通 select-all 死快捷键。选中所有未锁定、未删除的图层。
      else if (action === "select-all") {
        const allIds = visibleLayers.filter((l) => !l.locked).map((l) => l.id);
        if (allIds.length) {
          onSelectLayers(allIds);
          setSelectedCaptionId(null);
        }
      }
      // 波纹删除作用于主选图层（多选中以最后一个为准）；锁定图层跳过。
      else if (action === "ripple-delete" && selectedLayer && !selectedLayer.locked) void rippleDelete(selectedLayer.id);
      else if (action === "split-at-playhead") void splitSmartAtFrame(currentFrame);
      else if (action === "split-all-tracks") void splitAllTracksAtFrame(currentFrame);
      else if (action === "trim-left") trimSideAtPlayhead("left");
      else if (action === "trim-right") trimSideAtPlayhead("right");
      else if (action === "jump-prev-cut") jumpToAdjacentCut(-1);
      else if (action === "jump-next-cut") jumpToAdjacentCut(1);
      else if (action === "delete-selected") {
        if (selectedCaption) {
          void commitProject([{ type: "caption.delete", captionId: selectedCaption.id }], "删除字幕");
          setSelectedCaptionId(null);
        } else if (selectedLayerIds.length) {
          for (const id of selectedLayerIds) {
            const candidate = visibleLayers.find((layer) => layer.id === id && !layer.locked);
            if (candidate) void onDelete(id);
          }
        }
      }
    };
    window.addEventListener("kanvis:shortcut", onShortcut);
    return () => window.removeEventListener("kanvis:shortcut", onShortcut);
  }, [selectedLayer, selectedCaption, selectedLayerIds, visibleLayers, onSelectLayers, currentFrame, captions, fps]);

  // G5: 标尺/播放头刮擦——按下即 seek 并进入连续刮擦，move 持续 seek，松手结束
  useEffect(() => {
    if (!scrubbing) return;
    function move(event: PointerEvent) {
      const ruler = rulerRef.current;
      if (!ruler || !canvas) return;
      const rect = ruler.getBoundingClientRect();
      const ratio = (event.clientX - rect.left) / rect.width;
      onSeek(timelineSeekFrame(ratio, canvas.durationFrames));
    }
    function up() { setScrubbing(false); }
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
    window.addEventListener("blur", up);
    return () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      window.removeEventListener("blur", up);
    };
  }, [canvas, onSeek, scrubbing]);

  // G1: 滚轮缩放（以鼠标位置为锚点）+ Shift+滚轮横向滚动
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    function onWheel(event: WheelEvent) {
      const node = scrollRef.current;
      if (!node) return;
      if (event.ctrlKey || event.metaKey) {
        event.preventDefault();
        const rect = node.getBoundingClientRect();
        const viewportX = event.clientX - rect.left;
        const contentX = viewportX + node.scrollLeft;
        const timeAtMouse = contentX / (BASE_PIXELS_PER_SECOND * zoom);
        const next = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, event.deltaY < 0 ? zoom * 1.15 : zoom / 1.15));
        setZoom(next);
        node.scrollLeft = timeAtMouse * (BASE_PIXELS_PER_SECOND * next) - viewportX;
      } else if (event.shiftKey) {
        event.preventDefault();
        node.scrollLeft += event.deltaY;
      }
    }
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [zoom]);

  // M1 框选（spec 4.3.2）：marqueeing 期间挂 window 监听，松手结算；未移动则视为点击空白取消选择（H4）
  useEffect(() => {
    if (!marqueeing) return;
    function move(event: PointerEvent) {
      const m = marqueeRef.current;
      if (!m) return;
      if (Math.abs(event.clientX - m.x0) > 3 || Math.abs(event.clientY - m.y0) > 3) marqueeMovedRef.current = true;
      m.x1 = event.clientX;
      m.y1 = event.clientY;
      setMarquee({ ...m });
      // M3 H15：框选到视口左右边缘 → 持续滚动（与片段拖拽同套 edgeScroll 机制）
      {
        const sc = scrollRef.current;
        if (sc) {
          const sr = sc.getBoundingClientRect();
          const distLeft = event.clientX - sr.left;
          const distRight = sr.right - event.clientX;
          if (distLeft < EDGE_ZONE) {
            edgeScrollDeltaRef.current = -EDGE_MAX_SPEED * (1 - distLeft / EDGE_ZONE);
            startEdgeScrollRef.current?.();
          } else if (distRight < EDGE_ZONE) {
            edgeScrollDeltaRef.current = EDGE_MAX_SPEED * (1 - distRight / EDGE_ZONE);
            startEdgeScrollRef.current?.();
          } else {
            edgeScrollDeltaRef.current = 0;
          }
        }
      }
    }
    function up(event: PointerEvent) {
      const m = marqueeRef.current;
      marqueeRef.current = null;
      setMarqueeing(false);
      setMarquee(null);
      edgeScrollDeltaRef.current = 0;
      if (!m) return;
      if (!marqueeMovedRef.current) {
        // 剪映直觉：单击轨道空白处直接把播放头定位到点击位置，并清空选中
        if (canvas) {
          onPlayingChange?.(false);
          onSeek(frameFromClientX(event.clientX));
        }
        onSelectLayers([]);
        setSelectedCaptionId(null);
        return;
      }
      finalizeMarquee(m, event.shiftKey);
    }
    function cancel() {
      marqueeRef.current = null;
      setMarqueeing(false);
      setMarquee(null);
      edgeScrollDeltaRef.current = 0;
    }
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancel);
    window.addEventListener("blur", cancel);
    return () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cancel);
      window.removeEventListener("blur", cancel);
    };
  }, [marqueeing, onSelectLayers]);

  if (!canvas) return null;
  const editingCaption = captions.find((caption) => caption.id === editingCaptionId);
  const splitTimeMs = Math.round(currentFrame / fps * 1_000);
  const canSplitAnyAtPlayhead = Boolean(
    (selectedCaption && canSplitCaptionAtMs(selectedCaption, splitTimeMs))
    || (selectedLayer && canSplitLayerAtFrame(selectedLayer, currentFrame))
    || visibleLayers.some((l) => canSplitLayerAtFrame(l, currentFrame))
    || captions.some((c) => canSplitCaptionAtMs(c, splitTimeMs)),
  );
  const canSplitSelected = canSplitAnyAtPlayhead;
  // M1 多选（spec 4.3.2）：Shift 点击 = 以主选为锚点，按时间序连续选中到目标图层之间的所有图层
  function rangeSelectLayers(targetId: string): string[] {
    const anchor = primaryLayerId;
    if (!anchor || anchor === targetId) return [targetId];
    const ordered = [...visibleLayers].sort((a, b) => a.startFrame - b.startFrame);
    const anchorLayer = ordered.find((layer) => layer.id === anchor);
    const targetLayer = ordered.find((layer) => layer.id === targetId);
    if (!anchorLayer || !targetLayer) return [targetId];
    const lo = Math.min(anchorLayer.startFrame, targetLayer.startFrame);
    const hi = Math.max(anchorLayer.startFrame, targetLayer.startFrame);
    return ordered.filter((layer) => layer.startFrame >= lo && layer.startFrame <= hi).map((layer) => layer.id);
  }

  // M1 框选（spec 4.3.2）：在空白轨道区域按下并拖拽画矩形，命中（相交判定，非全包）的片段入选。
  function startMarquee(event: ReactPointerEvent) {
    if (event.button !== 0 || timelineTool === "split" || isHandToolActive) return;
    const target = event.target as Element;
    // 片段 / 播放头 / 标尺 / 裁切手柄上的按下交给各自的拖拽逻辑，不触发框选
    if (target.closest(".artifact-track-clip") || target.closest(".timeline-playhead") || target.closest(".timeline-ruler") || target.closest(".timeline-trim-handle")) return;
    event.preventDefault();
    const rect = { x0: event.clientX, y0: event.clientY, x1: event.clientX, y1: event.clientY };
    marqueeRef.current = rect;
    marqueeMovedRef.current = false;
    setMarquee(rect);
    setMarqueeing(true);
  }

  // 框选结束：按矩形与片段 DOM 的相交判定收集命中图层（字幕最佳努力单选）
  function finalizeMarquee(rect: { x0: number; y0: number; x1: number; y1: number }, additive: boolean) {
    const content = contentRef.current;
    if (!content) return;
    const rx0 = Math.min(rect.x0, rect.x1);
    const rx1 = Math.max(rect.x0, rect.x1);
    const ry0 = Math.min(rect.y0, rect.y1);
    const ry1 = Math.max(rect.y0, rect.y1);
    const layerIds: string[] = [];
    const captionIds: string[] = [];
    content.querySelectorAll<HTMLElement>("[data-layer-id],[data-caption-id]").forEach((el) => {
      const r = el.getBoundingClientRect();
      if (r.right >= rx0 && r.left <= rx1 && r.bottom >= ry0 && r.top <= ry1) {
        const lid = el.getAttribute("data-layer-id");
        const cid = el.getAttribute("data-caption-id");
        if (lid) layerIds.push(lid);
        else if (cid) captionIds.push(cid);
      }
    });
    if (layerIds.length) {
      // 框选图层 = 进入图层选择语义，清空字幕单选（与 clip 点击行为一致）
      setSelectedCaptionId(null);
      onSelectLayers(additive ? Array.from(new Set([...selectedLayerIds, ...layerIds])) : layerIds);
    } else if (captionIds.length) {
      setSelectedCaptionId(captionIds[0] ?? null);
    }
  }

  function startScrub(event: ReactPointerEvent) {
    event.preventDefault();
    event.stopPropagation();
    clearHoverGuide();
    const ruler = rulerRef.current;
    if (ruler && canvas) {
      const rect = ruler.getBoundingClientRect();
      const ratio = (event.clientX - rect.left) / rect.width;
      onSeek(timelineSeekFrame(ratio, canvas.durationFrames));
    }
    setScrubbing(true);
  }
  function startDrag(event: ReactPointerEvent, layer: EditableLayer, mode: DragMode) {
    if (timelineTool === "split" || isHandToolActive) return;
    if (!canEditTiming(layer)) return;
    event.stopPropagation();
    onUserInteract?.();
    clearHoverGuide();
    // Do not preventDefault — setPointerCapture + touchAction:'none' on the clip handles the rest.
    try { event.currentTarget.setPointerCapture(event.pointerId); } catch { /* ignore */ }
    // M3 H9：播放中开始拖拽 → 先自动暂停再执行（剪映语义，避免拖拽与播放争抢帧）。
    onPlayingChange?.(false);
    setSelectedCaptionId(null);
    draftRef.current = null;
    interaction.current = { kind: "layer", mode, layer, originX: event.clientX, originY: event.clientY, moved: false, pointerId: event.pointerId, target: event.currentTarget as Element };
  }

  function startCaptionDrag(event: ReactPointerEvent, caption: Caption, mode: "trim-start" | "trim-end") {
    if (timelineTool === "split" || isHandToolActive) return;
    event.preventDefault();
    event.stopPropagation();
    onUserInteract?.();
    clearHoverGuide();
    try { event.currentTarget.setPointerCapture(event.pointerId); } catch { /* ignore */ }
    // M3 H9：播放中开始裁剪字幕 → 先自动暂停。
    onPlayingChange?.(false);
    setSelectedCaptionId(caption.id);
    onSelectCaption?.(caption.id);
    setSelection(caption.sceneId);
    captionTimingDraftRef.current = null;
    interaction.current = { kind: "caption", mode, caption, originX: event.clientX, originY: event.clientY, moved: false, pointerId: event.pointerId, target: event.currentTarget as Element };
  }

  async function splitCaption(caption: Caption, atMs: number): Promise<boolean> {
    if (!canSplitCaptionAtMs(caption, atMs)) return false;
    const rightCaptionId = `caption-split-${crypto.randomUUID()}`;
    const saved = await commitProject([{ type: "caption.split", captionId: caption.id, rightCaptionId, splitMs: atMs }], "分割字幕");
    if (saved) setSelectedCaptionId(rightCaptionId);
    return saved;
  }

  function renderClip(layer: EditableLayer, trackCategory: TrackRow["category"], laneIndex = 0, laneStep = 34, multiLane = false, nextStartFrame?: number) {
    // M2 spec 4.2.6：拖拽幽灵预览——被拖图层保持原位置（dragGhost 表示目标位置）。
    // trim 模式仍走实时 draft（修改原片段宽度，体验更直观）；只有 move 走幽灵预览。
    const isGhostTarget = dragGhost?.layerId === layer.id;
    const value = (isGhostTarget ? layer : (draft?.id === layer.id ? draft : layer));
    const isSelected = selectedLayerIds.includes(layer.id);
    const canEdit = canEditTiming(layer);
    const left = value.startFrame * pxPerFrame;
    const rawClipWidth = Math.max(2, value.durationFrames * pxPerFrame);
    const gap = rawClipWidth >= 18 ? 3 : rawClipWidth >= 8 ? 1 : 0;
    const maxClipWidth = typeof nextStartFrame === "number" && nextStartFrame > value.startFrame
      ? Math.max(2, (nextStartFrame - value.startFrame) * pxPerFrame - gap)
      : Infinity;
    const separatedWidth = Math.max(2, Math.min(Math.max(4, rawClipWidth - gap), maxClipWidth));
    const resolved = resolveTrackControls(layer.id, layer.kind, trackControls);
    const isHidden = resolved.hidden;
    const isMuted = resolved.muted;
    const showDurationBadge = separatedWidth >= 78;
    const isUnrevealed = Boolean(replayRevealSet && !replayRevealSet.has(layer.id));
    const isFreshBuilt = freshLayerId === layer.id;
    const clipStyle: React.CSSProperties = {
      left,
      width: separatedWidth,
      touchAction: "none",
      userSelect: "none",
      ...(multiLane ? { top: 4 + laneIndex * laneStep, height: Math.max(22, laneStep - 6), bottom: "auto" } : {}),
    };
    const fxType = getStageEffectType(layer);
    const clipToneClass = layer.kind === "audio"
      ? "clip-tone-audio"
      : layer.kind === "caption"
        ? "clip-tone-caption"
        : fxType === "tilt3d"
          ? "clip-tone-fx-tilt"
          : fxType === "magnifier"
            ? "clip-tone-fx-mag"
            : layer.kind === "motion-graphic" || layer.kind === "motion-component" || layer.kind === "text" || layer.kind === "shape"
              ? "clip-tone-motion"
              : trackCategory === "cam"
                ? "clip-tone-cam"
                : trackCategory === "overlay"
                  ? "clip-tone-overlay"
                  : "clip-tone-video";
    if (layer.kind === "audio") {
      clipStyle.backgroundImage = audioWaveformBg(layer.id);
    }
    if (isGhostTarget) {
      // 原位置降透明度（仍占位），让 dragGhost 透出在上方
      clipStyle.opacity = 0.4;
      clipStyle.pointerEvents = "none";
    }
    const baseName = layer.name ?? layer.componentId ?? layer.text ?? layer.id;
    const volPct = layer.volume !== undefined ? Math.round(layer.volume * 100) : 100;
    const volBadge = layer.kind === "audio" && volPct !== 100 ? ` · ${volPct === 0 ? "静音" : `${volPct}%`}` : "";
    const displayLabel = fxType === "tilt3d"
      ? `📐 ${baseName}`
      : fxType === "magnifier"
        ? `🔍 ${baseName} · ${readMagnifierProps(layer).zoom.toFixed(1)}x`
        : layer.kind === "motion-component" || layer.kind === "motion-graphic"
      ? `✦ ${baseName}`
      : layer.kind === "audio"
        ? `🎵 ${baseName}${volBadge}`
        : trackCategory === "overlay"
          ? `${layer.kind === "image" ? "🖼️" : "🎬"} ${baseName}`
          : trackCategory === "cam"
            ? `🧑 ${baseName}`
            : trackCategory === "video"
              ? `🎞️ ${baseName}${layer.volume === 0 ? " (已分离音频)" : ""}`
              : baseName;
    return (
      <>
        <div
          className={`artifact-track-clip ${clipToneClass} ${layer.kind === "image" ? "kind-image" : ""} ${isSelected ? "active" : ""} ${layer.locked ? "locked" : ""} ${!layer.visible ? "is-disabled" : ""} ${isHidden ? "is-hidden" : ""} ${isMuted ? "is-muted" : ""} ${isGhostTarget ? "is-ghost-source" : ""} ${isUnrevealed ? "is-unrevealed-build" : ""} ${isFreshBuilt ? "is-fresh-built" : ""}`}
          key={layer.id}
          data-layer-id={layer.id}
          onClick={(event) => {
            if (isHandToolActive) return;
            onUserInteract?.();
            // 剪映 B 键分割工具模式：点击片段即在光标位置精准一刀切开
            if (timelineTool === "split") {
              event.stopPropagation();
              const clickFrame = frameFromClientX(event.clientX);
              onSeek(clickFrame);
              if (canSplitLayerAtFrame(layer, clickFrame)) {
                void onSplit(layer.id, clickFrame);
              } else {
                pushToast("请点击片段内部区域进行分割", "info");
              }
              return;
            }
            setSelectedCaptionId(null);
            onSelectCaption?.(null);
            // 剪映 A 选择模式：点击片段仅选中，绝不把播放头拽回片段开头！
            if (event.ctrlKey || event.metaKey) {
              onSelectLayers(selectedLayerIds.includes(layer.id) ? selectedLayerIds.filter((id) => id !== layer.id) : [...selectedLayerIds, layer.id]);
            } else if (event.shiftKey) {
              onSelectLayers(rangeSelectLayers(layer.id));
            } else {
              onSelectLayers([layer.id]);
            }
          }}
          onPointerDown={(event) => startDrag(event, layer, "move")}
          onContextMenu={(event) => openContextMenu(event, "layer", layer.id)}
          role="button"
          tabIndex={0}
          style={clipStyle}
          title={`${baseName} · ${formatTime(value.startFrame / fps)} (${(value.durationFrames / fps).toFixed(1)}s)${!layer.visible ? " · 已停用 (Shift+E)" : ""}${isHidden ? " · 已隐藏" : ""}${isMuted ? " · 已静音" : ""}`}
        >
          {canEdit ? <div className="timeline-trim-handle start" onPointerDown={(event) => startDrag(event, layer, "trim-start")} role="button" aria-label="裁切起点" /> : null}
          {separatedWidth >= 22 ? <span className="clip-dot" aria-hidden="true" /> : null}
          <span className="clip-label">{displayLabel}</span>
          {showDurationBadge ? <small>{(value.durationFrames / fps).toFixed(1)}s</small> : null}
          {layer.locked ? <span className="clip-lock" aria-hidden="true">🔒</span> : null}
          {canEdit ? <div className="timeline-trim-handle end" onPointerDown={(event) => startDrag(event, layer, "trim-end")} role="button" aria-label="裁切终点" /> : null}
        </div>
        {isGhostTarget && dragGhost ? (
          <div
            className={`artifact-track-clip drag-ghost ${layer.kind === "image" ? "kind-image" : ""} ${isSelected ? "active" : ""}`}
            aria-hidden="true"
            style={{ left: dragGhost.left, width: dragGhost.width, touchAction: "none" }}
          >
            <span className="clip-label">{displayLabel}</span>
            {showDurationBadge ? <small>{(value.durationFrames / fps).toFixed(1)}s</small> : null}
          </div>
        ) : null}
      </>
    );
  }

  function renderCaptionClips() {
    const playheadMs = (currentFrame / Math.max(1, fps)) * 1_000;
    const effectiveCaptions = captions.map((caption) => (
      captionTimingDraft?.id === caption.id
        ? { ...caption, startMs: captionTimingDraft.startMs, endMs: captionTimingDraft.endMs }
        : caption
    ));
    const layout = resolveCaptionTimelineLayout(effectiveCaptions, pxPerMs, {
      forceIndividual: Boolean(editingCaptionId || captionTimingDraft),
    });

    if (layout.mode === "grouped") {
      return layout.groups.map((group) => {
        const hasSelected = group.captions.some((c) => c.id === selectedCaptionId);
        const isUnrevealed = Boolean(replayRevealSet && group.startMs > playheadMs);
        const pickCaptionByClick = (event: ReactMouseEvent<HTMLDivElement>) => {
          const rect = event.currentTarget.getBoundingClientRect();
          const offsetPx = Math.max(0, event.clientX - rect.left);
          const clickedMs = (group.left + offsetPx) / Math.max(pxPerMs, Number.EPSILON);
          return group.captions.find((c) => clickedMs >= c.startMs && clickedMs <= c.endMs)
            ?? group.captions.reduce((best, cur) => (
              Math.abs((cur.startMs + cur.endMs) / 2 - clickedMs) < Math.abs((best.startMs + best.endMs) / 2 - clickedMs)
                ? cur
                : best
            ), group.captions[0]!);
        };
        const label = group.width >= 150
          ? `字幕 · ${group.captions.length} 句 · ${group.previewText}`
          : group.width >= 72
            ? `字幕 · ${group.captions.length} 句`
            : `${group.captions.length}句`;
        return (
          <div
            key={group.id}
            className={`artifact-track-clip caption-clip caption-group-clip ${hasSelected ? "active" : ""} ${isUnrevealed ? "is-unrevealed-build" : ""}`}
            role="button"
            tabIndex={0}
            style={{ left: group.left, width: group.width, touchAction: "none", userSelect: "none" }}
            title={`字幕段落（共 ${group.captions.length} 句 · ${formatTime(group.startMs / 1000)} – ${formatTime(group.endMs / 1000)}）\n单击定位单句，双击放大时间轴展开逐句编辑`}
            onClick={(event) => {
              if (isHandToolActive) return;
              if (timelineTool === "split") {
                event.stopPropagation();
                pushToast("当前为聚合字幕条，请双击展开后再点击单句分割", "info");
                return;
              }
              onUserInteract?.();
              const targetCap = pickCaptionByClick(event);
              setSelectedCaptionId(targetCap.id);
              onSelectCaption?.(targetCap.id);
              setSelection(targetCap.sceneId);
              setPlayheadMs(targetCap.startMs);
              onSeek(captionStartFrame(targetCap, fps));
            }}
            onDoubleClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              onUserInteract?.();
              const targetCap = pickCaptionByClick(event);
              const nextZoom = Math.max(2.2, zoom);
              setZoom(nextZoom);
              setSelectedCaptionId(targetCap.id);
              onSelectCaption?.(targetCap.id);
              onSeek(captionStartFrame(targetCap, fps));
              const scrollEl = scrollRef.current;
              if (scrollEl) {
                const targetPxPerSec = BASE_PIXELS_PER_SECOND * nextZoom;
                const centerX = (targetCap.startMs / 1000) * targetPxPerSec;
                requestAnimationFrame(() => {
                  scrollEl.scrollLeft = Math.max(0, centerX - scrollEl.clientWidth * 0.35);
                });
              }
            }}
          >
            <span className="clip-dot" aria-hidden="true" />
            <span className="caption-group-text">{label}</span>
          </div>
        );
      });
    }

    return layout.items.map(({ item: value, left: captionLeft, width: captionWidth, density }) => {
      const caption = captions.find((c) => c.id === value.id) ?? value;
      const isEditing = editingCaptionId === caption.id;
      const isSelected = selectedCaptionId === caption.id;
      const isUnrevealed = Boolean(replayRevealSet && value.startMs > playheadMs);
      const isFreshBuilt = Boolean(replayRevealSet && value.startMs <= playheadMs && playheadMs - value.startMs <= 900);
      const showHandles = density !== "micro";
      return (
        <div
          className={`artifact-track-clip caption-clip is-${density}-caption ${isEditing ? "is-editing" : ""} ${isSelected ? "active" : ""} ${isUnrevealed ? "is-unrevealed-build" : ""} ${isFreshBuilt ? "is-fresh-built" : ""}`}
          key={caption.id}
          data-caption-id={caption.id}
          onClick={(event) => {
            if (isHandToolActive) return;
            onUserInteract?.();
            if (timelineTool === "split") {
              event.stopPropagation();
              const clickFrame = frameFromClientX(event.clientX);
              const clickMs = Math.round((clickFrame / Math.max(1, fps)) * 1_000);
              onSeek(clickFrame);
              if (canSplitCaptionAtMs(caption, clickMs)) {
                void splitCaption(caption, clickMs);
              }
              return;
            }
            setSelectedCaptionId(caption.id);
            onSelectCaption?.(caption.id);
            setSelection(caption.sceneId);
          }}
          onContextMenu={(event) => openContextMenu(event, "caption", caption.id)}
          onDoubleClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            onUserInteract?.();
            void startCaptionEdit(caption.id, caption.text);
          }}
          role="button"
          tabIndex={0}
          style={{ left: captionLeft, width: captionWidth, touchAction: "none", userSelect: isEditing ? "auto" : "none" }}
          title={`${caption.text} · ${formatTime(value.startMs / 1000)} – ${formatTime(value.endMs / 1000)}`}
        >
          {showHandles ? (
            <div className="timeline-trim-handle start" onPointerDown={(event) => startCaptionDrag(event, caption, "trim-start")} role="button" aria-label="裁切字幕起点" />
          ) : null}
          {density === "full" ? <span className="clip-dot" aria-hidden="true" /> : null}
          {density !== "micro" ? <span className="caption-text">{caption.text}</span> : null}
          {showHandles ? (
            <div className="timeline-trim-handle end" onPointerDown={(event) => startCaptionDrag(event, caption, "trim-end")} role="button" aria-label="裁切字幕终点" />
          ) : null}
        </div>
      );
    });
  }

  function assetDurationFrames(asset: DraggedMediaAsset): number {
    if (asset.kind === "image") return Math.round(fps * 5);
    return asset.durationMs && asset.durationMs > 0
      ? Math.max(30, Math.round((asset.durationMs / 1000) * fps))
      : Math.round(fps * 8);
  }

  function resolveAssetDropPlan(
    track: TrackRow,
    asset: DraggedMediaAsset | null,
    clientX: number,
  ): {
    target: "main" | "overlay" | "cam" | "audio";
    startFrame: number;
    requestedFrame: number;
    trackSlot?: number;
    adjusted: boolean;
    label: string;
  } {
    const requestedFrame = frameFromClientX(clientX);
    const dur = asset ? assetDurationFrames(asset) : Math.round(fps * 5);
    if (asset?.kind === "audio" || track.category === "audio") {
      const preferredSlot = track.id === "new-audio-drop"
        ? maxAudioSlot + 1
        : (track.trackSlot ?? 1);
      const resolvedSlot = findFreeOverlayTrackSlot(requestedFrame, dur, audioLayers, audioSlotMap, preferredSlot);
      const adjusted = resolvedSlot !== preferredSlot;
      const matchedGroup = audioTrackGroups.find((g) => g.slot === resolvedSlot);
      const displayNum = matchedGroup ? matchedGroup.displayIndex : audioTrackGroups.length + (resolvedSlot - maxAudioSlot);
      return {
        target: "audio",
        startFrame: requestedFrame,
        requestedFrame,
        trackSlot: resolvedSlot,
        adjusted,
        label: adjusted
          ? `下移至音频 ${displayNum} · ${formatTime(requestedFrame / fps)}`
          : `音频 ${displayNum} · ${formatTime(requestedFrame / fps)}`,
      };
    }
    if (track.id === "camera-pip" || track.category === "cam") {
      return {
        target: "cam",
        startFrame: requestedFrame,
        requestedFrame,
        adjusted: false,
        label: `人像轨 ${formatTime(requestedFrame / fps)}`,
      };
    }
    if (track.id === "main-video") {
      const safeStart = resolveNonOverlappingMainStart(requestedFrame, dur, mainVideoLayers);
      const adjusted = safeStart !== requestedFrame;
      return {
        target: "main",
        startFrame: safeStart,
        requestedFrame,
        adjusted,
        label: adjusted ? `顺延接末尾 ${formatTime(safeStart / fps)}` : `主画面 ${formatTime(safeStart / fps)}`,
      };
    }
    const preferredSlot = track.id === "new-overlay-drop"
      ? maxOverlaySlot + 1
      : (track.trackSlot ?? 1);
    const resolvedSlot = findFreeOverlayTrackSlot(requestedFrame, dur, overlayLayers, overlaySlotMap, preferredSlot);
    const adjusted = resolvedSlot !== preferredSlot;
    const matchedGroup = overlayTrackGroups.find((g) => g.slot === resolvedSlot);
    const displayNum = matchedGroup ? matchedGroup.displayIndex : overlayTrackGroups.length + (resolvedSlot - maxOverlaySlot);
    return {
      target: "overlay",
      startFrame: requestedFrame,
      requestedFrame,
      trackSlot: resolvedSlot,
      adjusted,
      label: adjusted
        ? `上浮至画中画 ${displayNum} · ${formatTime(requestedFrame / fps)}`
        : `画中画 ${displayNum} · ${formatTime(requestedFrame / fps)}`,
    };
  }

  function extractDroppedAsset(event: React.DragEvent): DraggedMediaAsset | null {
    try {
      const raw = event.dataTransfer.getData("application/x-kanvis-asset");
      if (raw) {
        const parsed = JSON.parse(raw) as DraggedMediaAsset;
        if (parsed && typeof parsed.id === "string" && ["video", "image", "audio"].includes(parsed.kind)) {
          return parsed;
        }
      }
    } catch { /* ignore */ }
    return draggingAsset ?? null;
  }

  function handleTrackDragOver(event: React.DragEvent, track: TrackRow) {
    const hasAssetType = event.dataTransfer.types.includes("application/x-kanvis-asset") || Boolean(draggingAsset);
    if (!hasAssetType || !onDropAsset) return;
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = "copy";
    const plan = resolveAssetDropPlan(track, draggingAsset ?? null, event.clientX);
    const effectiveTrackId = plan.target === "audio"
      ? (audioTrackGroups.some((g) => g.slot === plan.trackSlot)
        ? `audio-track-${plan.trackSlot}`
        : (audioTrackGroups.length === 0 ? "audio-mic" : "new-audio-drop"))
      : plan.target === "cam"
        ? "camera-pip"
        : plan.target === "main"
          ? "main-video"
          : (overlayTrackGroups.some((g) => g.slot === plan.trackSlot) ? `overlay-pip-${plan.trackSlot}` : "new-overlay-drop");
    setDropTarget((cur) => (
      cur && cur.trackId === effectiveTrackId && cur.frame === plan.startFrame && cur.adjusted === plan.adjusted && cur.label === plan.label
        ? cur
        : { trackId: effectiveTrackId, frame: plan.startFrame, adjusted: plan.adjusted, label: plan.label }
    ));
  }

  function handleTrackDrop(event: React.DragEvent, track: TrackRow) {
    const asset = extractDroppedAsset(event);
    setDropTarget(null);
    if (!asset || !onDropAsset) {
      onAssetDragEnd?.();
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    const plan = resolveAssetDropPlan(track, asset, event.clientX);
    onDropAsset({
      asset,
      target: plan.target,
      startFrame: plan.startFrame,
      requestedFrame: plan.requestedFrame,
      ...(plan.trackSlot !== undefined ? { trackSlot: plan.trackSlot } : {}),
    });
    onAssetDragEnd?.();
  }

  return <section className="artifact-layer-timeline panel-surface is-compact sc-timeline" style={{ height: timelineHeight }}>
    <header className="sc-timeline-toolbar">
      <div className="sc-tl-left">
        <div className="sc-tl-tool-group" role="group" aria-label="剪辑工具切换">
          <button
            aria-label="选择工具"
            className={`sc-tl-btn ${timelineTool === "select" && !isHandToolActive ? "is-active" : ""}`}
            onClick={() => { setTimelineTool("select"); setHandToolActive(false); }}
            title="选择工具 (A)：点选、拖拽与裁切片段"
            type="button"
          >
            <MousePointer2 size={12} />
            <span>选择</span>
          </button>
          <button
            aria-label="分割工具"
            className={`sc-tl-btn is-split-tool ${timelineTool === "split" ? "is-active" : ""}`}
            onClick={() => setTimelineTool(timelineTool === "split" ? "select" : "split")}
            title="分割工具 (B)：鼠标变成剃刀分割线，点哪儿切哪儿（按 A 或 Esc 退出）"
            type="button"
          >
            <Scissors size={12} />
            <span>分割模式</span>
          </button>
          <button
            aria-label="抓手平移工具"
            className={`sc-tl-btn ${isHandToolActive ? "is-active" : ""}`}
            onClick={() => setHandToolActive(!isHandToolActive)}
            title="抓手工具 (H)：左键拖动画布时间轴（再点或按 A / Esc 退出）"
            type="button"
          >
            <Hand size={12} />
            <span>抓手</span>
          </button>
        </div>
        <span className="sc-tl-sep" />
        <button aria-label="撤销" className="sc-tl-btn" disabled={!canUndo} onClick={() => onUndo?.()} title="撤销 (Ctrl+Z)" type="button"><Undo2 size={13} /><span>撤销</span></button>
        <button aria-label="重做" className="sc-tl-btn" disabled={!canRedo} onClick={() => onRedo?.()} title="重做 (Ctrl+Shift+Z)" type="button"><Redo2 size={13} /><span>重做</span></button>
        <span className="sc-tl-sep" />
        <button aria-label="在播放头处分割" className="sc-tl-btn" disabled={!canSplitSelected} onClick={() => void splitSmartAtFrame(currentFrame)} title="在播放头处分割当前/主轨片段 (Ctrl+B)" type="button"><Scissors size={13} /><span>分割</span></button>
        <button aria-label="分割全部轨道" className="sc-tl-btn" disabled={!canSplitSelected} onClick={() => void splitAllTracksAtFrame(currentFrame)} title="一刀分割播放头处全部轨道 (Ctrl+Shift+B)" type="button"><SplitSquareHorizontal size={13} /><span>全轨分割</span></button>
        <button aria-label="删除选中片段" className="sc-tl-btn" disabled={(selectedCaption ? false : (!selectedLayer || selectedLayer.locked))} onClick={() => { if (selectedCaption) { void commitProject([{ type: "caption.delete", captionId: selectedCaption.id }], "删除字幕"); setSelectedCaptionId(null); } else if (selectedLayerIds.length) { selectedLayerIds.forEach((id) => { const candidate = visibleLayers.find((layer) => layer.id === id && !layer.deleted); if (candidate && !candidate.locked) void onDelete(id); }); } }} title={selectedCaption ? "删除字幕 (Delete)" : "删除片段 (Delete · 波纹删除 Shift+Delete)"} type="button"><Trash2 size={13} /><span>删除</span></button>
      </div>
      <div className="sc-tl-right">
        <button
          aria-label="悬停参考线开关"
          className={`sc-tl-btn ${hoverPreviewEnabled ? "is-active" : ""}`}
          onClick={() => {
            const next = !hoverPreviewEnabled;
            toggleHoverPreviewEnabled();
            if (!next) clearHoverGuide();
          }}
          title="选择模式下开启 / 关闭鼠标悬停参考线与预览联动（默认关闭；分割模式 B 下始终显示红线）"
          type="button"
        >
          <Crosshair size={12} />
          <span>悬停线</span>
        </button>
        <button
          aria-label="自动磁吸开关"
          className={`sc-tl-btn ${snapEnabled ? "is-active" : ""}`}
          onClick={() => toggleSnap()}
          title="开启 / 关闭自动磁吸对齐 (N)"
          type="button"
        >
          <Magnet size={12} />
          <span>磁吸</span>
        </button>
        <button aria-label="自适应全览" className="sc-tl-btn" onClick={() => { setZoom(MIN_ZOOM); scrollRef.current?.scrollTo({ left: 0 }); }} title="自适应全览时间轴 (Shift+Z)" type="button"><Maximize size={12} /><span>全览</span></button>
        <button aria-label="缩小时间轴" className="timeline-zoom-btn" onClick={() => setZoom((value) => Math.max(MIN_ZOOM, value / 1.35))} title="缩小时间轴 (Ctrl+-)" type="button"><Minus size={12} /></button>
        <input aria-label="时间轴缩放" className="timeline-zoom-slider" max={MAX_ZOOM} min={MIN_ZOOM} step={0.01} type="range" value={zoom} onChange={(event) => setZoom(Number(event.target.value))} />
        <button aria-label="放大时间轴" className="timeline-zoom-btn" onClick={() => setZoom((value) => Math.min(MAX_ZOOM, value * 1.35))} title="放大时间轴 (Ctrl++)" type="button"><Plus size={12} /></button>
      </div>
    </header>
    {editingCaption ? <div className="timeline-caption-editor" role="group" aria-label="字幕编辑器">
      <div className="timeline-caption-editor-heading"><span><strong>编辑字幕</strong><small>{formatTime(editingCaption.startMs / 1_000)} – {formatTime(editingCaption.endMs / 1_000)}</small></span><em>输入内容会实时显示在预览画面</em></div>
      <textarea
        aria-label={`编辑字幕：${editingCaption.text}`}
        disabled={captionSaving}
        onChange={(event) => setCaptionDraft(event.target.value)}
        onKeyDown={onCaptionEditorKeyDown}
        ref={captionEditorRef}
        rows={2}
        value={captionDraft}
      />
      <div className="timeline-caption-editor-actions"><span>{captionSaveError || "Enter 完成 · Shift+Enter 换行 · 点击空白处自动保存 · Esc 取消"}</span><button disabled={captionSaving} onClick={cancelCaptionEdit} type="button">取消</button><button className="primary" disabled={captionSaving} onClick={() => void saveCaptionEdit()} type="button">{captionSaving ? "保存中…" : "完成"}</button></div>
    </div> : null}
    <div className="artifact-layer-timeline-body" style={{ gridTemplateColumns: `${trackHeaderWidth}px 4px minmax(0,1fr)` }}>
      {/* 折叠模式 · 唯一面板：4 条大轨道头（剪映默认），每条带组级眼睛/锁/音量控件 */}
      <div className="artifact-track-labels artifact-track-labels-compact" ref={labelsRef} style={{ "--track-height": `${trackHeight + 16}px` } as React.CSSProperties}>
        <div className="timeline-ruler-spacer" />
        {trackRows.map((track) => {
          const TrackIcon = track.category === "video" ? Film : track.category === "fx" ? Wand2 : track.category === "zoom" ? Sparkles : track.category === "overlay" ? PictureInPicture2 : track.category === "audio" ? Mic : track.category === "caption" ? Captions : UserRound;
          const hidden = isTrackHidden(track);
          const muted = isTrackMuted(track);
          const hasLayers = track.count > 0;
          const isSelected = selectedTrackId === track.id;
          return (
            <div
              key={track.id}
              className={`compact-track-header cat-${track.category} ${hasLayers ? "has-content" : "empty"} ${isSelected ? "is-selected" : ""} ${track.isPrimary ? "is-primary-track" : ""} ${!hasLayers && track.compactWhenEmpty ? "is-empty-compact" : ""}`}
              style={{
                "--track-accent": track.accent,
                height: track.rowHeight,
                minHeight: track.rowHeight,
              } as React.CSSProperties}
            >
              <TrackIcon className="compact-track-icon" size={13} style={{ flex: "none" }} />
              <span className="compact-track-label">
                {track.label}
                {track.lanes.length > 1 ? <em className="track-lane-badge">×{track.lanes.length}</em> : null}
              </span>
              <div className="compact-track-group-controls" role="group" aria-label={`${track.label}轨道控件`}>
                {track.category === "audio" ? (
                  <button
                    aria-label={muted ? "取消静音音频轨" : "静音音频轨"}
                    className={`track-control-btn group-btn ${muted ? "active" : ""}`}
                    onClick={(e) => toggleTrackMute(track, e)}
                    onPointerDown={(e) => e.stopPropagation()}
                    title={muted ? "取消静音" : "静音轨道"}
                    type="button"
                  >{muted ? <VolumeX size={11} /> : <Volume2 size={11} />}</button>
                ) : (
                  <button
                    aria-label={hidden ? `显示${track.label}` : `隐藏${track.label}`}
                    className={`track-control-btn group-btn ${hidden ? "active" : ""}`}
                    onClick={(e) => toggleTrackHidden(track, e)}
                    onPointerDown={(e) => e.stopPropagation()}
                    title={hidden ? "显示轨道" : "隐藏轨道"}
                    type="button"
                  >{hidden ? <EyeOff size={11} /> : <Eye size={11} />}</button>
                )}
              </div>
            </div>
          );
        })}
      </div>
      <div className="timeline-header-resizer"
        onPointerDown={(event) => {
          event.preventDefault();
          event.stopPropagation();
          const target = event.currentTarget;
          const pid = event.pointerId;
          const startX = event.clientX;
          const startWidth = trackHeaderWidth;
          try { target.setPointerCapture(pid); } catch { /* ignore */ }
          const onMove = (e: PointerEvent) => { setTrackHeaderWidth(startWidth + (e.clientX - startX)); };
          const onEnd = () => {
            try { target.releasePointerCapture(pid); } catch { /* ignore */ }
            window.removeEventListener("pointermove", onMove);
            window.removeEventListener("pointerup", onEnd);
            window.removeEventListener("pointercancel", onEnd);
            window.removeEventListener("blur", onEnd);
          };
          window.addEventListener("pointermove", onMove);
          window.addEventListener("pointerup", onEnd);
          window.addEventListener("pointercancel", onEnd);
          window.addEventListener("blur", onEnd);
        }}
        role="separator"
        aria-orientation="vertical"
        aria-label="拖拽调整轨道头宽度"
        tabIndex={-1}
      />
      <div className="artifact-track-scroll" ref={scrollRef} onPointerDown={handleMiddleButtonDown}>
        <div
          className={`artifact-track-content artifact-track-content-compact ${isHandToolActive ? "is-hand-tool" : ""} ${timelineTool === "split" ? "is-split-mode" : ""}`}
          style={{ width }}
          ref={contentRef}
          onPointerMove={(event) => {
            if (!shouldShowHoverGuide || playing || scrubbing || marqueeing || panningRef.current || interaction.current || ctxMenu || !canvas || isHandToolActive) {
              if (hoverGuideFrame !== null) setHoverGuideFrame(null);
              return;
            }
            const target = event.target as Element;
            if (target.closest(".timeline-context-menu")) return;
            const hoverFrame = frameFromClientX(event.clientX);
            setHoverGuideFrame(hoverFrame);
            if (onHoverPreview) onHoverPreview(hoverFrame);
          }}
          onPointerLeave={() => {
            clearHoverGuide();
          }}
          onPointerDown={(event) => {
            // 手形工具模式下左键走平移；分割工具模式下点击空白直接定位播放头；选择模式走框选/单击定位
            if (isHandToolActive && event.button === 0) {
              handleHandToolPointerDown(event);
            } else if (timelineTool === "split" && event.button === 0) {
              const target = event.target as Element;
              if (!target.closest(".artifact-track-clip") && !target.closest(".timeline-playhead") && !target.closest(".timeline-ruler")) {
                onPlayingChange?.(false);
                onSeek(frameFromClientX(event.clientX));
              }
            } else {
              startMarquee(event);
            }
          }}
        >
          {/* 刻度 ruler：去除 <i> 元素，避免 font-icon 库污染字符集导致乱码
           * 刻度竖线改用 div.tick-line（纯 CSS，不依赖任何字体）
           * 时间码文字 <small> 显式指定安全字体链（Inter / PingFang SC / Microsoft YaHei）
           */}
          <div
            className="timeline-ruler"
            ref={rulerRef}
            onPointerDown={startScrub}
            onPointerMove={(event) => {
              if (!shouldShowHoverGuide || playing || scrubbing || interaction.current || ctxMenu || !canvas || isHandToolActive) return;
              const hoverFrame = frameFromClientX(event.clientX);
              setHoverGuideFrame(hoverFrame);
              if (onHoverPreview) onHoverPreview(hoverFrame);
            }}
            onPointerLeave={() => { clearHoverGuide(); }}
          >
            {frameTicksCss}
            {ticks.map((time) => {
              const left = time * fps * pxPerFrame;
              return (
                <div key={time} className="timeline-tick" style={{ left }}>
                  <div className="timeline-tick-line" aria-hidden="true" />
                  <small className="timeline-tick-text" style={{ fontFamily: "Inter, \"PingFang SC\", \"Microsoft YaHei\", system-ui, sans-serif", fontSize: 10, color: "#94a3b8", letterSpacing: 0 }}>
                    {formatTime(time, showFrameTicks, fps)}
                  </small>
                </div>
              );
            })}
            {markers.map((marker) => {
              const left = marker.frame * pxPerFrame;
              const paint = MARKER_PAINT[marker.color] ?? MARKER_PAINT.yellow;
              return (
                <button
                  key={marker.id}
                  type="button"
                  className="timeline-marker-pin"
                  style={{ left, "--marker-color": paint } as React.CSSProperties}
                  title={`${marker.name || "标记"} · ${formatTime(marker.frame / fps)}（点击跳转 · 右键删除）`}
                  onPointerDown={(e) => { e.stopPropagation(); onSeek(marker.frame); }}
                  onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); onRemoveMarker?.(marker.id); }}
                >
                  <span className="timeline-marker-head" />
                </button>
              );
            })}
            {reviewThreads.map((thread, idx) => {
              const left = thread.startFrame * pxPerFrame;
              const spanFrames = thread.endFrame && thread.endFrame > thread.startFrame ? thread.endFrame - thread.startFrame : Math.max(8, Math.round(fps * 0.4));
              const pillW = Math.max(10, spanFrames * pxPerFrame);
              const latest = [...thread.messages].reverse().find((m) => m.role === "user")?.text ?? "审片标注";
              return (
                <button
                  key={thread.id}
                  type="button"
                  className={`timeline-review-pill status-${thread.status}`}
                  style={{ left, width: pillW }}
                  title={`#${idx + 1} 审片批注 (${formatTime(thread.startFrame / fps)})：${latest}`}
                  onPointerDown={(e) => {
                    e.stopPropagation();
                    onSeek(thread.startFrame);
                    onSelectReviewThread?.(thread);
                  }}
                />
              );
            })}
            {draftReviewRange ? (
              <div
                className="timeline-review-draft"
                style={{
                  left: draftReviewRange.startFrame * pxPerFrame,
                  width: Math.max(10, ((draftReviewRange.endFrame ?? draftReviewRange.startFrame + Math.round(fps)) - draftReviewRange.startFrame) * pxPerFrame),
                }}
              />
            ) : null}
          </div>
          {cutSuggestions.map((cut) => {
            const left = cut.startFrame * pxPerFrame;
            const spanW = Math.max(4, (cut.endFrame - cut.startFrame) * pxPerFrame);
            return (
              <div
                key={cut.id}
                className={`timeline-cut-overlay ${cut.selected ? "is-selected" : "is-skipped"}`}
                style={{ left, width: spanW }}
                title={`${cut.selected ? "[建议删除] " : "[已取消] "}${cut.reason}（点击跳转）`}
                onPointerDown={(e) => { e.stopPropagation(); onSeek(cut.startFrame); }}
              />
            );
          })}
          {shouldShowHoverGuide && hoverGuideFrame !== null && !scrubbing && !playing && !marqueeing && !ctxMenu && !isHandToolActive ? (
            <div
              className={`timeline-hover-line ${timelineTool === "split" ? "is-split-mode" : ""}`}
              style={{ left: hoverGuideFrame * pxPerFrame }}
              aria-hidden="true"
            >
              {timelineTool === "split" ? <span className="timeline-hover-razor-badge">✂</span> : null}
            </div>
          ) : null}
          <div className="timeline-playhead" style={{ left: currentFrame * pxPerFrame }}>
            <span className="timeline-playhead-grip" onPointerDown={startScrub} role="button" aria-label="拖动播放头" />
            <div className="timeline-playhead-line" onPointerDown={startScrub} />
          </div>
          {snapLine ? (
            <div className="timeline-snap-line" style={{ left: snapLine.frame * pxPerFrame }} aria-hidden="true">
              <span className="timeline-snap-tooltip">{snapLine.label}</span>
            </div>
          ) : null}
          {dragTooltip ? (
            <div className="timeline-drag-tooltip" style={{ left: dragTooltip.x + 14, top: dragTooltip.y - 22 }} aria-hidden="true">{dragTooltip.text}</div>
          ) : null}
          {dropTarget ? (
            <div
              className={`timeline-drop-caret ${dropTarget.adjusted ? "is-adjusted" : ""}`}
              style={{ left: dropTarget.frame * pxPerFrame }}
              aria-hidden="true"
            >
              <span>{dropTarget.label}</span>
            </div>
          ) : null}
          {/* 语义化轨道：字幕 / 特效 / 动效 / 画中画 N..1（每条独立单行，上轨盖下轨）/ (人像) / 主画面 / 音频 */}
          {trackRows.map((track) => {
            const laneClass = track.category === "zoom" || track.category === "fx"
              ? "effect-lane"
              : track.category === "caption"
              ? "caption-lane"
              : track.category === "audio"
              ? "audio-lane"
              : "media-lane";
            const accent = track.accent;
            const isMultiLane = track.lanes.length > 1;
            const isEmptyCompact = track.count === 0 && Boolean(track.compactWhenEmpty);
            const isNewOverlayRow = track.id === "new-overlay-drop";
            const isNewAudioRow = track.id === "new-audio-drop";
            const isRowDropTarget = dropTarget?.trackId === track.id || dragOverlayTargetTrackId === track.id;
            return (
              <div
                key={track.id}
                data-track-id={track.id}
                data-track-category={track.category}
                data-track-slot={track.trackSlot ?? ""}
                className={`artifact-track-row artifact-track-row-compact cat-${track.category} ${laneClass} ${track.isPrimary ? "is-primary-track" : ""} ${isEmptyCompact ? "is-empty-compact" : ""} ${isNewOverlayRow ? "is-new-overlay-drop-row" : ""} ${isNewAudioRow ? "is-new-audio-drop-row" : ""} ${isRowDropTarget ? "is-drop-target" : ""}`}
                style={{
                  height: track.rowHeight,
                  position: "relative",
                  "--track-accent": accent,
                } as React.CSSProperties}
                onDragOver={(e) => handleTrackDragOver(e, track)}
                onDragLeave={(e) => {
                  if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
                  setDropTarget((cur) => (cur?.trackId === track.id ? null : cur));
                }}
                onDrop={(e) => handleTrackDrop(e, track)}
              >
                {isNewOverlayRow ? (
                  <div className="timeline-new-track-hint">＋ 松手放入独立新画面轨（画中画 {overlayTrackGroups.length + 1} · 默认铺满可自由缩放）</div>
                ) : isNewAudioRow ? (
                  <div className="timeline-new-track-hint">＋ 松手放入独立新音频轨（音频 {audioTrackGroups.length + 1} · 互不重叠）</div>
                ) : track.id === "camera-pip" && track.count === 0 && draggingAsset && draggingAsset.kind !== "audio" ? (
                  <div className="timeline-new-track-hint">＋ 松手放入专属人像轨（支持圆形 / 圆角 / 全屏自由切换）</div>
                ) : track.category === "caption" ? (
                  captions.length > 0
                    ? renderCaptionClips()
                    : track.lanes.flatMap((lane, laneIdx) => lane.map((layer, clipIdx) => <Fragment key={layer.id}>{renderClip(layer, track.category, laneIdx, track.laneStep, isMultiLane, lane[clipIdx + 1]?.startFrame)}</Fragment>))
                ) : (
                  track.lanes.flatMap((lane, laneIdx) => lane.map((layer, clipIdx) => <Fragment key={layer.id}>{renderClip(layer, track.category, laneIdx, track.laneStep, isMultiLane, lane[clipIdx + 1]?.startFrame)}</Fragment>))
                )}
              </div>
            );
          })}
          {marquee ? (() => {
            const cr = contentRef.current?.getBoundingClientRect();
            if (!cr) return null;
            const left = Math.min(marquee.x0, marquee.x1) - cr.left;
            const top = Math.min(marquee.y0, marquee.y1) - cr.top;
            const width = Math.abs(marquee.x1 - marquee.x0);
            const height = Math.abs(marquee.y1 - marquee.y0);
            return <div className="timeline-marquee" style={{ left, top, width, height }} aria-hidden="true" />;
          })() : null}
        </div>
      </div>
    </div>
    <div
      className="timeline-height-resizer"
      onPointerDown={(event) => {
        event.preventDefault();
        event.stopPropagation();
        const target = event.currentTarget;
        const pid = event.pointerId;
        const startY = event.clientY;
        const startHeight = timelineHeight;
        try { target.setPointerCapture(pid); } catch { /* ignore */ }
        const onMove = (e: PointerEvent) => {
          setTimelineHeight(startHeight - (e.clientY - startY));
        };
        const onEnd = () => {
          try { target.releasePointerCapture(pid); } catch { /* ignore */ }
          window.removeEventListener("pointermove", onMove);
          window.removeEventListener("pointerup", onEnd);
          window.removeEventListener("pointercancel", onEnd);
          window.removeEventListener("blur", onEnd);
        };
        window.addEventListener("pointermove", onMove);
        window.addEventListener("pointerup", onEnd);
        window.addEventListener("pointercancel", onEnd);
        window.addEventListener("blur", onEnd);
      }}
      role="separator"
      aria-orientation="horizontal"
      aria-label="拖拽调整时间线高度"
      tabIndex={-1}
    />
    {ctxMenu ? (() => {
      const isCaption = ctxMenu.kind === "caption";
      const layerItem = isCaption ? undefined : visibleLayers.find((l) => l.id === ctxMenu.id);
      const capItem = isCaption ? captions.find((c) => c.id === ctxMenu.id) : undefined;
      const canSplit = isCaption ? (capItem ? canSplitCaptionAtMs(capItem, splitTimeMs) : false) : (layerItem ? canSplitLayerAtFrame(layerItem, currentFrame) : false);
      // H8: 右键菜单在视口边缘时自动翻转，避免被窗口截断
      const menuLeft = ctxMenu.x + 170 > window.innerWidth ? Math.max(8, ctxMenu.x - 170) : ctxMenu.x;
      const menuTop = ctxMenu.y + 240 > window.innerHeight ? Math.max(8, ctxMenu.y - 240) : ctxMenu.y;
      return (
        <div className="timeline-context-menu" role="menu" style={{ left: menuLeft, top: menuTop }}>
          <button type="button" disabled={!canSplit} onPointerDown={(event) => { event.stopPropagation(); setCtxMenu(null); if (isCaption && capItem) void splitCaption(capItem, splitTimeMs); else if (layerItem) void onSplit(layerItem.id, currentFrame); }}>{isCaption ? "分割字幕" : "分割片段"}</button>
          <button type="button" disabled={isCaption ? false : (layerItem?.locked ?? true)} onPointerDown={(event) => { event.stopPropagation(); setCtxMenu(null); if (isCaption && capItem) { void commitProject([{ type: "caption.delete", captionId: capItem.id }], "删除字幕"); setSelectedCaptionId(null); } else if (layerItem) void onDelete(layerItem.id); }}>{isCaption ? "删除字幕" : "删除片段"}</button>
          {!isCaption && (layerItem?.kind === "video" || layerItem?.kind === "audio") && onTranscribeSubtitles ? (
            <button type="button" onPointerDown={(event) => { event.stopPropagation(); setCtxMenu(null); onTranscribeSubtitles(layerItem.id); }}>💬 识别字幕（本地离线 AI）</button>
          ) : null}
          {!isCaption && layerItem?.kind === "video" && onExtractAudio ? <button type="button" onPointerDown={(event) => { event.stopPropagation(); setCtxMenu(null); onExtractAudio(layerItem.id); }}>{layerItem.volume === 0 ? "🎵 定位已分离音轨" : "🎵 分离音频到音轨"}</button> : null}
          {!isCaption && (layerItem?.kind === "audio" || layerItem?.kind === "video") && onPurifyAudio ? (
            <>
              <button type="button" onPointerDown={(event) => { event.stopPropagation(); setCtxMenu(null); onPurifyAudio(layerItem.id, "vocal_isolate"); }}>🎙️ AI 仅保留主讲人声（去旁人/小孩/杂音）</button>
              <button type="button" onPointerDown={(event) => { event.stopPropagation(); setCtxMenu(null); onPurifyAudio(layerItem.id, "studio_voice"); }}>✨ 一键人声降噪（-16 LUFS）</button>
            </>
          ) : null}
          {!isCaption && layerItem?.kind === "audio" ? (
            <button type="button" onPointerDown={(event) => { event.stopPropagation(); setCtxMenu(null); void onCommit(layerItem.id, { volume: 1 }); }}>🔊 重置音量为 100%</button>
          ) : null}
          {!isCaption && layerItem ? <button type="button" disabled={layerItem.locked} onPointerDown={(event) => { event.stopPropagation(); setCtxMenu(null); onToggleDisable?.(layerItem.id); }}>{layerItem.visible ? "停用片段 (V)" : "启用片段 (V)"}</button> : null}
          {!isCaption && layerItem ? <button type="button" onPointerDown={(event) => { event.stopPropagation(); setCtxMenu(null); void onCommit(layerItem.id, { locked: !layerItem.locked }); }}>{layerItem.locked ? "解锁片段" : "锁定片段"}</button> : null}
          {!isCaption && layerItem && onCopyAttributes ? <button type="button" onPointerDown={(event) => { event.stopPropagation(); setCtxMenu(null); onCopyAttributes(layerItem.id); }}>复制属性 (Ctrl+Shift+C)</button> : null}
          {!isCaption && layerItem && onOpenPasteAttributes ? <button type="button" disabled={!canPasteAttributes} onPointerDown={(event) => { event.stopPropagation(); setCtxMenu(null); onOpenPasteAttributes(); }}>选择性粘贴属性 (Ctrl+Shift+V)</button> : null}
          {isCaption && capItem ? <button type="button" onPointerDown={(event) => { event.stopPropagation(); setCtxMenu(null); void startCaptionEdit(capItem.id, capItem.text); }}>编辑字幕</button> : null}
          {onToggleMarker ? <button type="button" onPointerDown={(event) => { event.stopPropagation(); setCtxMenu(null); onToggleMarker(currentFrame); }}>在此处添加/移除标记 (M)</button> : null}
          <div className="timeline-context-divider" />
          <button type="button" onPointerDown={(event) => { event.stopPropagation(); setCtxMenu(null); onSelectLayers(visibleLayers.filter((l) => !l.locked).map((l) => l.id)); }}>全选片段</button>
          <button type="button" disabled={!selectedLayerIds.length && !selectedCaptionId} onPointerDown={(event) => { event.stopPropagation(); setCtxMenu(null); onSelectLayers([]); setSelectedCaptionId(null); }}>取消全选</button>
          <button type="button" onPointerDown={(event) => { event.stopPropagation(); setCtxMenu(null); toggleSnap(); }}>{snapEnabled ? "关闭吸附" : "开启吸附"}</button>
        </div>
      );
    })() : null}
  </section>;
}
