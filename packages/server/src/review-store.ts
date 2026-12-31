import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

import {
  appendReviewMessage,
  normalizeReviewThreads,
  removeReviewThread,
  reviewMessageSchema,
  reviewStoreFileSchema,
  reviewThreadSchema,
  setReviewThreadStatus,
  upsertReviewThread,
  type EditableLayer,
  type ReviewMessage,
  type ReviewStatus,
  type ReviewStoreFile,
  type ReviewThread,
  type VisualArtifact,
  type VisualHyperProject,
} from "@visualhyper/core";

import { assertPathInside } from "./paths.js";

export type ReviewHitLayerSummary = {
  id: string;
  name: string;
  kind: string;
  componentId?: string;
  text?: string;
  assetId?: string;
  startFrame: number;
  endFrame: number;
  x: number;
  y: number;
  width: number;
  height: number;
  hit: boolean;
  distance?: number;
};

export function formatReviewTimecode(frame: number, fps: number): string {
  const safeFps = Math.max(1, Number(fps) || 30);
  const sec = Math.max(0, Number(frame || 0) / safeFps);
  const mins = Math.floor(sec / 60);
  const rem = (sec - mins * 60).toFixed(2).padStart(5, "0");
  return `${mins}:${rem}`;
}

export function findHitLayersAtReview(
  artifact: VisualArtifact | null | undefined,
  frame: number,
  pinX?: number,
  pinY?: number,
): { hitLayers: ReviewHitLayerSummary[]; visibleLayersAtFrame: ReviewHitLayerSummary[] } {
  if (!artifact) return { hitLayers: [], visibleLayersAtFrame: [] };
  const cw = Math.max(1, Number(artifact.canvas?.width) || 1080);
  const ch = Math.max(1, Number(artifact.canvas?.height) || 1920);
  const hasPin = typeof pinX === "number" && Number.isFinite(pinX) && typeof pinY === "number" && Number.isFinite(pinY);
  const px = hasPin ? pinX * cw : 0;
  const py = hasPin ? pinY * ch : 0;

  const layers = (artifact.editableLayers ?? []) as EditableLayer[];
  const visible: ReviewHitLayerSummary[] = [];

  for (const layer of layers) {
    if (layer.deleted || layer.visible === false) continue;
    const start = Math.max(0, Number(layer.startFrame ?? 0));
    const dur = Math.max(1, Number(layer.durationFrames ?? 1));
    const end = start + dur;
    if (frame < start || frame >= end) continue;

    // 推断图层在画布像素坐标系中的矩形框（兼容相对/未填宽高图层）
    const lx = typeof layer.x === "number" && Number.isFinite(layer.x) ? layer.x : 0;
    const ly = typeof layer.y === "number" && Number.isFinite(layer.y) ? layer.y : 0;
    const lw = typeof layer.width === "number" && layer.width > 0 ? layer.width : cw;
    const lh = typeof layer.height === "number" && layer.height > 0 ? layer.height : ch;
    const cx = lx + lw / 2;
    const cy = ly + lh / 2;
    // 给文字/小组件增加 24px 命中容差，点击边缘也能命中
    const pad = layer.kind === "text" || layer.kind === "caption" ? 28 : 14;
    const inside = hasPin
      ? (px >= lx - pad && px <= lx + lw + pad && py >= ly - pad && py <= ly + lh + pad)
      : false;
    const distance = hasPin ? Math.round(Math.hypot(px - cx, py - cy)) : undefined;

    visible.push({
      id: layer.id,
      name: String(layer.name || layer.id),
      kind: String(layer.kind || "video"),
      ...(layer.componentId ? { componentId: layer.componentId } : {}),
      ...(typeof layer.text === "string" && layer.text.trim() ? { text: layer.text.slice(0, 160) } : {}),
      ...(layer.assetId ? { assetId: layer.assetId } : {}),
      startFrame: start,
      endFrame: end,
      x: Math.round(lx),
      y: Math.round(ly),
      width: Math.round(lw),
      height: Math.round(lh),
      hit: inside,
      ...(distance !== undefined ? { distance } : {}),
    });
  }

  // 图层命中优先级：文字/字幕/动效前景优先于全屏背景视频，其次按离红点中心最近排序
  const kindRank = (k: string) => {
    if (k === "text" || k === "caption") return 0;
    if (k === "motion-component" || k === "image") return 1;
    if (k === "video") return 2;
    return 3;
  };
  const hitLayers = visible
    .filter((item) => item.hit)
    .sort((a, b) => kindRank(a.kind) - kindRank(b.kind) || (a.distance ?? 0) - (b.distance ?? 0));

  return { hitLayers, visibleLayersAtFrame: visible };
}

function resolveFfmpegBin(): string {
  const candidates = [
    process.env.KANVIS_FFMPEG_PATH,
    process.env.FFMPEG_PATH,
    "ffmpeg",
  ].filter((v): v is string => Boolean(v && v.trim()));
  return candidates[0] || "ffmpeg";
}

function runFfmpegOnce(args: string[], timeoutMs = 12_000): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(resolveFfmpegBin(), args, { windowsHide: true, timeout: timeoutMs }, (error) => {
      resolve(!error);
    });
  });
}

export async function captureReviewFrameSnapshot(options: {
  projectDir: string;
  project?: VisualHyperProject | null | undefined;
  artifact?: VisualArtifact | null | undefined;
  frame: number;
  pinX?: number | undefined;
  pinY?: number | undefined;
  outFileName: string;
}): Promise<string | null> {
  const { projectDir, project, artifact, frame, pinX, pinY, outFileName } = options;
  if (!artifact || !project) return null;
  const fps = Math.max(1, Number(artifact.canvas?.fps) || 30);
  const layers = (artifact.editableLayers ?? []) as EditableLayer[];
  const activeVisual = layers.find((l) => {
    if (l.deleted || l.visible === false || !l.assetId) return false;
    if (l.kind !== "video" && l.kind !== "image") return false;
    const s = Math.max(0, Number(l.startFrame ?? 0));
    const e = s + Math.max(1, Number(l.durationFrames ?? 1));
    return frame >= s && frame < e;
  }) || layers.find((l) => !l.deleted && l.assetId && (l.kind === "video" || l.kind === "image"));

  if (!activeVisual?.assetId) return null;
  const asset = project.assets.find((a) => a.id === activeVisual.assetId);
  if (!asset?.relativePath) return null;
  const sourcePath = assertPathInside(projectDir, path.join(projectDir, asset.relativePath));
  if (!existsSync(sourcePath)) return null;

  const safeName = outFileName.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 80) || `frame_${frame}`;
  const outPath = assertPathInside(
    projectDir,
    path.join(projectDir, ".visualhyper", "review-snapshots", safeName.endsWith(".png") ? safeName : `${safeName}.png`),
  );
  await mkdir(path.dirname(outPath), { recursive: true });

  const layerStart = Math.max(0, Number(activeVisual.startFrame ?? 0));
  const trimStart = Math.max(0, Number((activeVisual as unknown as { trimStartFrames?: number }).trimStartFrames ?? 0));
  const sourceSec = activeVisual.kind === "image"
    ? 0
    : Math.max(0, (Math.max(0, frame - layerStart) + trimStart) / fps);

  const hasPin = typeof pinX === "number" && Number.isFinite(pinX) && typeof pinY === "number" && Number.isFinite(pinY);
  const clampedX = hasPin ? Math.max(0.02, Math.min(0.98, pinX)) : 0.5;
  const clampedY = hasPin ? Math.max(0.02, Math.min(0.98, pinY)) : 0.5;

  // 在源画面上叠一个醒目红框 + 十字准星，方便外部多模态 Agent 睁眼看清用户点的位置
  const vfParts = ["scale='min(960,iw)':-2"];
  if (hasPin) {
    const rx = clampedX.toFixed(4);
    const ry = clampedY.toFixed(4);
    vfParts.push(
      `drawbox=x=iw*${rx}-24:y=ih*${ry}-24:w=48:h=48:color=red@0.92:t=4`,
      `drawbox=x=iw*${rx}-6:y=ih*${ry}-6:w=12:h=12:color=yellow@0.95:t=fill`,
    );
  }
  const args = activeVisual.kind === "image"
    ? ["-hide_banner", "-loglevel", "error", "-y", "-i", sourcePath, "-vf", vfParts.join(","), "-frames:v", "1", outPath]
    : ["-hide_banner", "-loglevel", "error", "-y", "-ss", sourceSec.toFixed(3), "-i", sourcePath, "-vf", vfParts.join(","), "-frames:v", "1", outPath];

  const ok = await runFfmpegOnce(args);
  return ok && existsSync(outPath) ? outPath : null;
}

export function buildAgentReviewDispatchPrompt(options: {
  items: Array<{
    timecode: string;
    feedback: string;
    pinX?: number | undefined;
    pinY?: number | undefined;
    hitLayerNames?: string[] | undefined;
  }>;
  extraInstruction?: string | undefined;
}): string {
  const { items, extraInstruction } = options;
  const lines = items.map((item, idx) => {
    const pos = typeof item.pinX === "number" && typeof item.pinY === "number"
      ? ` (画面坐标 ${Math.round(item.pinX * 100)}%,${Math.round(item.pinY * 100)}%)`
      : "";
    const hit = item.hitLayerNames?.length ? ` [命中图层: ${item.hitLayerNames.slice(0, 3).join(", ")}]` : "";
    return `${idx + 1}. [${item.timecode}]${pos}${hit} ${item.feedback}`;
  });
  const header = extraInstruction?.trim()
    ? `${extraInstruction.trim()}\n\n`
    : "";
  return [
    `${header}请通过 kanvis-studio MCP 处理当前打开剪辑工程的 ${items.length} 条画布批注：`,
    ...lines,
    "",
    "执行步骤：1) 调用 kanvis_get_canvas_reviews 获取完整批注详情、命中图层 ID 和帧截图路径（可 read_file 看图）；2) 直接调用 kanvis_batch_edit_layers / add_kanvis_layer / kanvis_set_captions 修改时间轴；3) 改完后逐条调用 kanvis_reply_and_resolve_review 回写修改说明，让剪辑软件画布图钉自动变为「已改·待看」。",
  ].join("\n");
}

export class ReviewStore {
  readonly projectDir: string;
  readonly reviewsFile: string;
  private writeQueue: Promise<unknown> = Promise.resolve();

  constructor(projectDir: string) {
    this.projectDir = path.resolve(projectDir);
    this.reviewsFile = assertPathInside(this.projectDir, path.join(this.projectDir, ".visualhyper", "reviews.json"));
  }

  private enqueue<T>(op: () => Promise<T>): Promise<T> {
    const next = this.writeQueue.catch(() => undefined).then(op);
    this.writeQueue = next;
    return next;
  }

  async load(): Promise<ReviewStoreFile> {
    try {
      const raw = await readFile(this.reviewsFile, "utf8");
      const parsed = reviewStoreFileSchema.parse(JSON.parse(raw));
      return { ...parsed, threads: normalizeReviewThreads(parsed.threads) };
    } catch {
      return reviewStoreFileSchema.parse({});
    }
  }

  private async writeNow(data: ReviewStoreFile): Promise<ReviewStoreFile> {
    const payload = reviewStoreFileSchema.parse({
      schemaVersion: "1",
      assignee: data.assignee,
      threads: normalizeReviewThreads(data.threads),
    });
    await mkdir(path.dirname(this.reviewsFile), { recursive: true });
    const temp = `${this.reviewsFile}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(temp, `${JSON.stringify(payload, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
    try {
      await rename(temp, this.reviewsFile);
    } catch (error) {
      await unlink(temp).catch(() => undefined);
      throw error;
    }
    return payload;
  }

  async setAssignee(assignee: string): Promise<ReviewStoreFile> {
    return this.enqueue(async () => {
      const current = await this.load();
      return this.writeNow({ ...current, assignee });
    });
  }

  async upsertThread(threadInput: ReviewThread): Promise<ReviewStoreFile> {
    const thread = reviewThreadSchema.parse(threadInput);
    return this.enqueue(async () => {
      const current = await this.load();
      return this.writeNow({ ...current, threads: upsertReviewThread(current.threads, thread) });
    });
  }

  async reply(threadId: string, messageInput: ReviewMessage, nextStatus?: ReviewStatus): Promise<ReviewStoreFile> {
    const message = reviewMessageSchema.parse(messageInput);
    return this.enqueue(async () => {
      const current = await this.load();
      return this.writeNow({ ...current, threads: appendReviewMessage(current.threads, threadId, message, nextStatus) });
    });
  }

  async setStatus(threadId: string, status: ReviewStatus): Promise<ReviewStoreFile> {
    return this.enqueue(async () => {
      const current = await this.load();
      return this.writeNow({ ...current, threads: setReviewThreadStatus(current.threads, threadId, status) });
    });
  }

  async remove(threadId: string): Promise<ReviewStoreFile> {
    return this.enqueue(async () => {
      const current = await this.load();
      return this.writeNow({ ...current, threads: removeReviewThread(current.threads, threadId) });
    });
  }

  async replaceAll(data: ReviewStoreFile): Promise<ReviewStoreFile> {
    return this.enqueue(async () => this.writeNow(data));
  }
}
