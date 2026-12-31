import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, stat, statfs, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { deflateSync } from "node:zlib";

import {
  DomainError,
  evaluateEditability,
  renderMotionComponentSvg,
  type EditabilityMode,
  type Job,
  type VisualArtifact,
  type VisualHyperProject,
} from "@visualhyper/core";
import {
  ffmpegExecutable,
  lintHyperFramesProject,
  muxAudioTrack,
  muxMultipleAudioTracks,
  renderHyperFramesProject,
  resolveH264EncoderArgs,
  runCommand,
  transcodeVideo,
  verifyRenderedVideo,
  EXPORT_FORMAT_EXTENSIONS,
  EXPORT_FORMAT_MIME_TYPES,
  type ExportFormat,
  type HyperFramesInspection,
  type VerifiedVideo,
} from "@visualhyper/hyperframes-adapter";

import { ArtifactStore } from "./artifact-store.js";
import { syncProjectCaptionProjection } from "./caption-projection.js";
import { assertPathInside } from "./paths.js";
import { ProjectStore } from "./project-store.js";
import { renderRemotionPreview } from "./remotion-renderer.js";

export type RenderExecutor = {
  inspect: (projectDir: string, signal?: AbortSignal) => Promise<HyperFramesInspection>;
  render: (input: {
    projectDir: string;
    outputFile: string;
    quality: "draft" | "standard" | "high";
    variables?: Record<string, string | number | boolean>;
    signal?: AbortSignal;
    onOutput?: (stream: "stdout" | "stderr", text: string) => void;
    format?: "mp4" | "webm" | "mov";
  }) => Promise<unknown>;
  verify: (filePath: string, signal?: AbortSignal) => Promise<VerifiedVideo>;
  muxAudio?: (input: {
    videoFile: string; audioFile: string; outputFile: string; startMs?: number; durationMs?: number; volume?: number; signal?: AbortSignal;
  }) => Promise<unknown>;
  muxMultipleAudio?: (input: {
    videoFile: string;
    audioSources: Array<{ filePath: string; startMs: number; durationMs: number; volume: number; fadeInMs?: number; fadeOutMs?: number; speed?: number }>;
    outputFile: string;
    totalDurationMs?: number;
    signal?: AbortSignal;
  }) => Promise<unknown>;
  transcode?: (input: {
    sourceFile: string; outputFile: string; format: ExportFormat; signal?: AbortSignal;
  }) => Promise<unknown>;
};

const defaultExecutor: RenderExecutor = {
  inspect: lintHyperFramesProject,
  render: renderHyperFramesProject,
  verify: verifyRenderedVideo,
  muxAudio: muxAudioTrack,
  muxMultipleAudio: muxMultipleAudioTracks,
  transcode: transcodeVideo,
};

type ProjectAudioSource = { filePath: string; startMs: number; durationMs: number; volume: number; fadeInMs?: number; fadeOutMs?: number; speed?: number };

// ── 纯 Node.js 轻量无损圆角 Alpha Mask PNG 生成器（替代极慢的 CPU geq 滤镜，提速 100×）──
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC32_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, "ascii");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function buildRoundedRectMaskPng(width: number, height: number, radius: number): Buffer {
  const w = Math.max(2, Math.round(width));
  const h = Math.max(2, Math.round(height));
  const r = Math.max(1, Math.min(Math.floor(Math.min(w, h) / 2), Math.round(radius)));
  const raw = Buffer.alloc((w + 1) * h);
  for (let y = 0; y < h; y += 1) {
    const rowOff = y * (w + 1);
    raw[rowOff] = 0; // filter type None
    const inCornerY = y < r || y >= h - r;
    if (!inCornerY) {
      raw.fill(255, rowOff + 1, rowOff + 1 + w);
      continue;
    }
    for (let x = 0; x < w; x += 1) {
      if (x >= r && x < w - r) {
        raw[rowOff + 1 + x] = 255;
        continue;
      }
      // 4×4 超采样抗锯齿，边缘丝滑无毛边
      const cx = x < r ? r : (w - r);
      const cy = y < r ? r : (h - r);
      let inside = 0;
      for (let sy = 0; sy < 4; sy += 1) {
        const py = y + (sy + 0.5) / 4;
        const dy = py - cy;
        for (let sx = 0; sx < 4; sx += 1) {
          const px = x + (sx + 0.5) / 4;
          const dx = px - cx;
          if (dx * dx + dy * dy <= r * r) inside += 1;
        }
      }
      raw[rowOff + 1 + x] = Math.round((inside / 16) * 255);
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 0; // grayscale
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    sig,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw, { level: 3 })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function findHeadlessBrowser(): string | null {
  const candidates = [
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    process.env.KANVIS_BROWSER_BIN,
  ].filter((p): p is string => Boolean(p));
  for (const bin of candidates) {
    if (existsSync(bin)) return bin;
  }
  return null;
}

function formatAssTime(sec: number): string {
  const cs = Math.max(0, Math.round(sec * 100));
  const h = Math.floor(cs / 360000);
  const m = Math.floor((cs % 360000) / 6000);
  const s = Math.floor((cs % 6000) / 100);
  const r = cs % 100;
  return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}.${String(r).padStart(2, "0")}`;
}

function escapeAssText(raw: string): string {
  return String(raw ?? "")
    .replace(/\r?\n/g, "\\N")
    .replace(/\{/g, "｛")
    .replace(/\}/g, "｝");
}

export class RenderJobManager {
  private readonly projectStore: ProjectStore;
  private readonly artifactStore: ArtifactStore;
  private readonly executor: RenderExecutor;
  private readonly onJobUpdated?: (job: Job) => void;
  private readonly onArtifactUpdated?: (artifact: VisualArtifact) => void;
  private readonly controllers = new Map<string, AbortController>();
  private readonly runs = new Map<string, Promise<Job>>();
  // 渲染队列：并发 1，排队 N。替代原单实例锁（throw "already running"）。
  private readonly queue: Array<{ jobId: string; run: () => Promise<Job> }> = [];
  private running = false;

  constructor(input: {
    projectStore: ProjectStore;
    artifactStore: ArtifactStore;
    executor?: RenderExecutor;
    onJobUpdated?: (job: Job) => void;
    onArtifactUpdated?: (artifact: VisualArtifact) => void;
  }) {
    this.projectStore = input.projectStore;
    this.artifactStore = input.artifactStore;
    this.executor = input.executor ?? defaultExecutor;
    if (input.onJobUpdated) this.onJobUpdated = input.onJobUpdated;
    if (input.onArtifactUpdated) this.onArtifactUpdated = input.onArtifactUpdated;
  }

  private async saveJob(job: Job): Promise<void> {
    await this.projectStore.upsertJob(job);
    try {
      this.onJobUpdated?.(job);
    } catch {
      /* isolate listener */
    }
  }

  async recover(): Promise<void> {
    await this.projectStore.recoverInterruptedJobs();
    const project = await this.projectStore.load();
    const hasActiveRender = project.jobs.some((job) => job.type === "render" && ["queued", "running"].includes(job.status));
    const resolved = await this.artifactStore.load();
    if (resolved?.artifact.status === "rendering" && !hasActiveRender) {
      await this.artifactStore.update((artifact) => ({ ...artifact, status: "preview-ready", updatedAt: new Date().toISOString() }));
    }
  }

  async start(
    quality: "draft" | "standard" | "high" = "standard",
    format: ExportFormat = "mp4",
    options: { harnessMode?: EditabilityMode | undefined } = {},
  ): Promise<Job> {
    const project = await this.projectStore.load();
    await syncProjectCaptionProjection(this.projectStore.projectDir, project);
    const resolved = await this.artifactStore.load();
    if (!resolved) throw new Error("No Kanvis video project is available to render.");
    if (!resolved.artifact.capabilities.render) throw new Error("This video project does not support rendering.");
    if (!resolved.artifact.compositionId) throw new Error("The video project has no HyperFrames composition id.");
    const harnessMode: EditabilityMode = options.harnessMode ?? "warn";
    const editabilityReport = evaluateEditability(project, resolved.artifact, { mode: harnessMode });
    if (harnessMode === "strict" && !editabilityReport.passed) {
      const firstErr = editabilityReport.issues.find((i) => i.severity === "error");
      throw new DomainError(
        firstErr?.code ?? "HARNESS_STRICT_BLOCKED",
        firstErr?.message ?? "导出前四层可编辑性 Harness 严格校验未通过。",
      );
    }
    await this.artifactStore.synchronizeEngineHtmlLayerTiming();
    await this.artifactStore.synchronizeGeneratedOverlay(project);

    const jobId = `render-${randomUUID()}`;
    // Artifact output paths are resolved relative to the native engine project.
    // Keep renders inside that directory so persisted paths never need `..`.
    const outputDir = assertPathInside(
      this.projectStore.projectDir,
      path.join(resolved.engineProjectDir, ".visualhyper", "renders"),
    );
    await mkdir(outputDir, { recursive: true });
    try {
      const fsInfo = await statfs(outputDir);
      const freeBytes = Number(fsInfo.bavail) * Number(fsInfo.bsize);
      const minVideoBytes = 120 * 1024 * 1024;
      if (freeBytes < minVideoBytes) {
        const drive = path.parse(path.resolve(outputDir)).root || outputDir;
        throw new DomainError(
          "EXPORT_DISK_FULL",
          `工程所在磁盘（${drive}）可用空间不足（仅剩 ${Math.floor(freeBytes / (1024 * 1024))} MB，导出视频至少需要约 120 MB）。请清理空间或在设置中将默认工程目录迁移到其他盘符后重试。`,
          507,
        );
      }
    } catch (err) {
      if (err instanceof DomainError) throw err;
    }
    const stamp = new Date().toISOString().replace(/[-:.]/g, "");
    const ext = EXPORT_FORMAT_EXTENSIONS[format];
    const outputFile = assertPathInside(outputDir, path.join(
      outputDir,
      `${resolved.artifact.artifactId}-e${resolved.artifact.editRevision}-${stamp}-${jobId.slice("render-".length)}${ext}`,
    ));
    const job: Job = {
      id: jobId,
      type: "render",
      status: "queued",
      progress: 0,
      message: this.running ? "排队中（前一个渲染完成后再开始）" : "等待渲染",
      artifactId: resolved.artifact.artifactId,
      outputFile,
      editabilityReport,
    };
    const audioSources = await this.resolveAudioSources(project, resolved.artifact);
    await this.saveJob(job);
    const controller = new AbortController();
    this.controllers.set(jobId, controller);
    const run = () => this.run(job, resolved.artifact, resolved.engineProjectDir, outputFile, quality, format, audioSources, controller)
      .finally(() => {
        this.controllers.delete(jobId);
        this.runs.delete(jobId);
      });
    // 入队（不立即执行），由 drainQueue 调度
    this.queue.push({ jobId, run });
    this.drainQueue();
    return job;
  }

  /**
   * 渲染队列调度器：并发 1。前一个完成后自动启动下一个排队任务。
   * 替代原 throw "A Kanvis render is already running" 的硬阻塞行为。
   */
  private drainQueue(): void {
    if (this.running) return;
    const next = this.queue.shift();
    if (!next) return;
    this.running = true;
    const promise = next.run();
    this.runs.set(next.jobId, promise);
    void promise.finally(() => {
      this.running = false;
      this.drainQueue();
    });
  }

  async wait(jobId: string): Promise<Job | undefined> {
    return this.runs.get(jobId);
  }

  async cancel(jobId: string): Promise<boolean> {
    const queuedIdx = this.queue.findIndex((item) => item.jobId === jobId);
    if (queuedIdx >= 0) {
      this.queue.splice(queuedIdx, 1);
      this.controllers.delete(jobId);
      const proj = await this.projectStore.load().catch(() => null);
      const existing = proj?.jobs.find((j) => j.id === jobId);
      if (existing) {
        await this.saveJob({
          ...existing,
          status: "canceled",
          message: "渲染已取消",
          finishedAt: new Date().toISOString(),
        }).catch(() => undefined);
      }
      return true;
    }
    const controller = this.controllers.get(jobId);
    if (!controller) return false;
    controller.abort(new Error("用户取消了渲染。"));
    return true;
  }

  private async run(
    queued: Job,
    sourceArtifact: VisualArtifact,
    engineProjectDir: string,
    outputFile: string,
    quality: "draft" | "standard" | "high",
    format: ExportFormat,
    audioSources: ProjectAudioSource[],
    controller: AbortController,
  ): Promise<Job> {
    const startedAt = new Date().toISOString();
    let job: Job = { ...queued, status: "running", progress: 0.05, message: "检查 HyperFrames 项目", startedAt };
    const hasAudio = audioSources.length > 0;
    const alphaFormat = format === "webm-alpha" || format === "prores-alpha";
    const hasTranscode = format !== "mp4" && format !== "prores-alpha" && Boolean(this.executor.transcode);
    // 普通格式从 MP4 转码；透明 WebM 必须从保留 Alpha 的 ProRes 4444 中间片转码。
    const intermediateExt = format === "webm-alpha" ? ".mov" : hasTranscode ? ".mp4" : EXPORT_FORMAT_EXTENSIONS[format];
    const finalOutputFile = outputFile;
    const renderOutputFile = hasTranscode
      ? outputFile.replace(/\.[^.]+$/, intermediateExt)
      : outputFile;
    const videoOnlyFile = hasAudio && (this.executor.muxAudio || this.executor.muxMultipleAudio)
      ? path.join(path.dirname(renderOutputFile), `${path.basename(renderOutputFile, path.extname(renderOutputFile))}.video-only${path.extname(renderOutputFile)}`)
      : renderOutputFile;
    let expectedEditRevision = sourceArtifact.editRevision;
    await this.saveJob(job);
    try {
      let usedNativeFfmpeg = false;
      let hyperframesErr: unknown = null;
      const preferFastLocalFfmpeg = !alphaFormat && await this.shouldUseFastLocalFfmpeg(sourceArtifact, engineProjectDir);
      if (preferFastLocalFfmpeg) {
        job = { ...job, progress: 0.12, message: "正在启动显卡加速极速合成引擎…" };
        await this.saveJob(job);
        await this.artifactStore.update((current) => {
          if (current.editRevision !== expectedEditRevision) return current;
          const { error: _previousError, ...withoutError } = current;
          return { ...withoutError, status: "rendering", updatedAt: new Date().toISOString() };
        });
        await this.renderWithLocalFfmpeg({
          sourceArtifact,
          engineProjectDir,
          outputFile: videoOnlyFile,
          quality,
          signal: controller.signal,
          onArtifactRevisionBumped: (nextRev) => {
            if (nextRev > expectedEditRevision) expectedEditRevision = nextRev;
          },
          onProgress: (ratio, msg) => {
            const p = Math.min(0.89, Math.max(0.14, 0.14 + ratio * 0.75));
            job = { ...job, progress: p, message: msg };
            void this.saveJob(job);
          },
        });
        usedNativeFfmpeg = true;
      } else {
        try {
          const inspection = await this.executor.inspect(engineProjectDir, controller.signal);
          if (!inspection.ok) throw new Error("HyperFrames lint、validate 或 inspect 未通过。");
          job = { ...job, progress: 0.18, message: "正在渲染视频" };
          await this.saveJob(job);
          await this.artifactStore.update((current) => {
            if (current.editRevision !== sourceArtifact.editRevision) return current;
            const { error: _previousError, ...withoutError } = current;
            return { ...withoutError, status: "rendering", updatedAt: new Date().toISOString() };
          });
          let persistedProgress = 0.18;
          if (hasAudio && !this.executor.muxAudio && !this.executor.muxMultipleAudio) {
            throw new Error("当前渲染执行器不支持项目音轨合成，已停止导出以避免生成无声视频。");
          }
          await this.executor.render({
            projectDir: engineProjectDir,
            outputFile: videoOnlyFile,
            quality,
            variables: Object.fromEntries(
              sourceArtifact.capabilities.editableParameters
                .filter((parameter) => parameter.value !== null && parameter.type !== "asset")
                .map((parameter) => [parameter.id, parameter.value as string | number | boolean]),
            ),
            signal: controller.signal,
            onOutput: (_stream, text) => {
              const matches = [...text.matchAll(/(\d{1,3}(?:\.\d+)?)\s*%/g)];
              const percent = Number(matches.at(-1)?.[1]);
              if (Number.isFinite(percent)) {
                const progress = Math.min(0.9, 0.18 + percent / 100 * 0.72);
                if (progress - persistedProgress < 0.04) return;
                persistedProgress = progress;
                job = { ...job, progress, message: `正在渲染视频 · ${Math.round(percent)}%` };
                void this.saveJob(job);
                return;
              }
              const frameMatch = text.match(/frame=\s*(\d+)\s*\/\s*(\d+)/);
              if (frameMatch) {
                const current = Number(frameMatch[1]);
                const total = Number(frameMatch[2]);
                if (total > 0 && current <= total) {
                  const ratio = current / total;
                  const progress = Math.min(0.9, 0.18 + ratio * 0.72);
                  if (progress - persistedProgress < 0.04) return;
                  persistedProgress = progress;
                  job = { ...job, progress, message: `正在渲染视频 · 帧 ${current}/${total}` };
                  void this.saveJob(job);
                  return;
                }
              }
              const timeMatch = text.match(/time=\s*(\d{2}):(\d{2}):(\d{2}(?:\.\d+)?)/);
              if (timeMatch) {
                const seconds = Number(timeMatch[1]) * 3600 + Number(timeMatch[2]) * 60 + Number(timeMatch[3]);
                const progress = Math.min(0.88, persistedProgress + 0.02);
                if (progress - persistedProgress < 0.04) return;
                persistedProgress = progress;
                job = { ...job, progress, message: `正在渲染视频 · ${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}` };
                void this.saveJob(job);
              }
            },
            ...(alphaFormat ? { format: "mov" as const } : {}),
          });
          // 强校验产物文件存在且非空，防止外置执行器静默退出导致后续音轨合成报 ENOENT
          const outStat = await stat(videoOnlyFile).catch(() => null);
          if (!outStat?.isFile() || outStat.size < 1024) {
            throw new Error("HyperFrames 未产出有效视频文件，自动切换至内置 FFmpeg 显卡极速合成。");
          }
        } catch (err) {
          hyperframesErr = err;
          if (controller.signal.aborted || alphaFormat) throw err;
          // 干净 Windows 电脑无 npx / Node / HyperFrames 环境，或空白新建工程时，自动切换内置 FFmpeg 本地直出管线
          job = { ...job, progress: 0.2, message: "正在使用内置 FFmpeg 显卡引擎合成导出…" };
          await this.saveJob(job);
          await this.artifactStore.update((current) => {
            if (current.editRevision !== sourceArtifact.editRevision) return current;
            const { error: _previousError, ...withoutError } = current;
            return { ...withoutError, status: "rendering", updatedAt: new Date().toISOString() };
          });
          await this.renderWithLocalFfmpeg({
            sourceArtifact,
            engineProjectDir,
            outputFile: videoOnlyFile,
            quality,
            signal: controller.signal,
            onArtifactRevisionBumped: (nextRev) => {
              if (nextRev > expectedEditRevision) expectedEditRevision = nextRev;
            },
            onProgress: (ratio, msg) => {
              const p = Math.min(0.89, Math.max(0.2, 0.2 + ratio * 0.69));
              job = { ...job, progress: p, message: msg };
              void this.saveJob(job);
            },
          });
          usedNativeFfmpeg = true;
        }
      }
      void hyperframesErr;
      void usedNativeFfmpeg;
      const vidStat = await stat(videoOnlyFile).catch(() => null);
      if (!vidStat?.isFile() || vidStat.size < 1024) {
        throw new Error("视频合成未生成有效文件，请检查工程素材路径后重试。");
      }
      if (hasAudio) {
        job = { ...job, progress: 0.91, message: audioSources.length > 1 ? `正在混音 ${audioSources.length} 条音轨` : "正在合成原声" };
        await this.saveJob(job);
        try {
          if (audioSources.length > 1 && this.executor.muxMultipleAudio) {
            // 多音频轨道：用 amix 混音
            const totalDurationMs = sourceArtifact.canvas
              ? Math.round(sourceArtifact.canvas.durationFrames / sourceArtifact.canvas.fps * 1_000)
              : undefined;
            await this.executor.muxMultipleAudio({
              videoFile: videoOnlyFile,
              audioSources: audioSources.map((src) => ({
                filePath: src.filePath,
                startMs: src.startMs,
                durationMs: src.durationMs,
                volume: src.volume,
                ...(src.fadeInMs !== undefined ? { fadeInMs: src.fadeInMs } : {}),
                ...(src.fadeOutMs !== undefined ? { fadeOutMs: src.fadeOutMs } : {}),
                ...(src.speed !== undefined ? { speed: src.speed } : {}),
              })),
              outputFile: renderOutputFile,
              ...(totalDurationMs !== undefined ? { totalDurationMs } : {}),
              signal: controller.signal,
            });
          } else if (this.executor.muxAudio) {
            // 单音频轨道：走原有逻辑
            const src = audioSources[0]!;
            await this.executor.muxAudio({
              videoFile: videoOnlyFile,
              audioFile: src.filePath,
              outputFile: renderOutputFile,
              startMs: src.startMs,
              durationMs: src.durationMs,
              volume: src.volume,
              signal: controller.signal,
            });
          }
        } finally {
          if (videoOnlyFile !== renderOutputFile) await unlink(videoOnlyFile).catch(() => undefined);
        }
      }
      job = { ...job, progress: 0.93, message: "正在验证输出" };
      await this.saveJob(job);
      const verified = await this.executor.verify(renderOutputFile, controller.signal);
      if (alphaFormat && verified.hasAlpha !== true) {
        throw new Error(`透明导出没有检测到 Alpha 像素格式（实际：${verified.pixelFormat ?? "unknown"}）。`);
      }
      if (hasAudio && verified.hasAudio !== true) {
        throw new Error("最终视频未检测到音频轨道，已停止交付以避免生成无声视频。");
      }
      let finalFilePath = verified.filePath;
      // 多格式转码：MP4 → WebM/GIF/ProRes
      if (hasTranscode && this.executor.transcode) {
        job = { ...job, progress: 0.96, message: `正在转码为 ${format.toUpperCase()}` };
        await this.saveJob(job);
        await this.executor.transcode({
          sourceFile: verified.filePath,
          outputFile: finalOutputFile,
          format,
          signal: controller.signal,
        });
        // GIF 无音频，跳过音频校验；其他格式重新验证
        if (format !== "gif") {
          const reverified = await this.executor.verify(finalOutputFile, controller.signal);
          if (format === "webm-alpha" && reverified.hasAlpha !== true) {
            throw new Error(`透明 WebM 转码后没有检测到 Alpha（实际：${reverified.pixelFormat ?? "unknown"}）。`);
          }
          finalFilePath = reverified.filePath;
        } else {
          finalFilePath = finalOutputFile;
        }
        // 删除中间 MP4 文件
        if (verified.filePath !== finalOutputFile) await unlink(verified.filePath).catch(() => undefined);
      }
      const relativeOutput = path.relative(engineProjectDir, finalFilePath).split(path.sep).join("/");
      const mimeType = EXPORT_FORMAT_MIME_TYPES[format];
      let currentRender = true;
      const updatedArtifact = await this.artifactStore.update((current) => {
        currentRender = current.editRevision === expectedEditRevision;
        if (!currentRender) return { ...current, status: "preview-ready", updatedAt: new Date().toISOString() };
        return {
          ...current,
          status: "rendered",
          outputs: [
            ...current.outputs.filter((output) => output.kind !== "video"),
            { kind: "video" as const, relativePath: relativeOutput, mimeType },
          ],
          updatedAt: new Date().toISOString(),
        };
      });
      if (updatedArtifact?.artifact) {
        try { this.onArtifactUpdated?.(updatedArtifact.artifact); } catch { /* ignore */ }
      }
      job = { ...job, status: "succeeded", progress: 1, message: currentRender
        ? `视频已导出 · ${verified.durationSeconds.toFixed(1)} 秒`
        : `视频已导出但布局已更新，输出已标记过期 · ${verified.durationSeconds.toFixed(1)} 秒`, finishedAt: new Date().toISOString() };
      await this.saveJob(job);
      return job;
    } catch (error) {
      await Promise.all([
        unlink(finalOutputFile).catch(() => undefined),
        ...(renderOutputFile === finalOutputFile ? [] : [unlink(renderOutputFile).catch(() => undefined)]),
        ...(videoOnlyFile === renderOutputFile ? [] : [unlink(videoOnlyFile).catch(() => undefined)]),
      ]);
      const canceled = controller.signal.aborted;
      const rawErrMsg = error instanceof Error ? error.message : String(error);
      const isDiskFull = /no space left on device|enospc|disk full/i.test(rawErrMsg);
      const friendlyMsg = isDiskFull
        ? `目标磁盘（${path.parse(path.resolve(finalOutputFile)).root || "当前盘"}）空间不足，视频导出中途中断。请清理空间或将工程目录迁移到其他有空间的盘符后重试。`
        : rawErrMsg;
      job = {
        ...job,
        status: canceled ? "canceled" : "failed",
        message: canceled ? "渲染已取消" : (isDiskFull ? "磁盘空间不足" : "渲染失败"),
        finishedAt: new Date().toISOString(),
        error: {
          code: canceled ? "RENDER_CANCELED" : (isDiskFull ? "EXPORT_DISK_FULL" : "RENDER_FAILED"),
          message: friendlyMsg,
          recovery: canceled ? "可以随时重新渲染。" : (isDiskFull ? "请清理目标盘空间或更换工程存储盘后重试。" : "检查项目验证结果后重新渲染。"),
        },
      };
      await this.saveJob(job);
      const failedArtifact = await this.artifactStore.update((current) => current.editRevision !== expectedEditRevision ? current : ({
        ...current,
        status: canceled ? "preview-ready" : "failed",
        ...(canceled ? {} : { error: job.error }),
        updatedAt: new Date().toISOString(),
      }));
      if (failedArtifact?.artifact) {
        try { this.onArtifactUpdated?.(failedArtifact.artifact); } catch { /* ignore */ }
      }
      return job;
    }
  }

  /**
   * 判定是否直接走内置 GPU FFmpeg 极速直出管线：
   * 凡是由工作台时间轴 editableLayers 驱动的标准视频工程（非自定义 HyperFrames JS/GSAP 动画代码），
   * 直接用内置 FFmpeg + NVENC 合成所有视频轨、圆角画中画、SVG 动效卡与 ASS 字幕，15-20 秒即可出片。
   */
  private async shouldUseFastLocalFfmpeg(sourceArtifact: VisualArtifact, engineProjectDir: string): Promise<boolean> {
    if (process.env.KANVIS_FORCE_HYPERFRAMES === "1") return false;
    const hasVisualContent = sourceArtifact.editableLayers.some(
      (l) => !l.deleted && l.visible && (
        ((l.kind === "video" || l.kind === "image") && Boolean(l.assetId))
        || l.kind === "motion-component"
      ),
    );
    if (!hasVisualContent) return false;
    const htmlPath = path.join(engineProjectDir, "index.html");
    const rawHtml = await readFile(htmlPath, "utf8").catch(() => "");
    // 若 index.html 内不包含自定义 HyperFrames/GSAP 动画脚本，说明 100% 由 editableLayers 驱动
    const hasCustomAnimCode = /hyperframes|gsap|lottie|three\.js|window\.__hf/i.test(rawHtml);
    return !hasCustomAnimCode;
  }

  /**
   * 零外部依赖 GPU 加速本地 FFmpeg 全轨合成渲染器：
   * 完整合成多段主画面 + 圆角画中画（纯 Node.js 超采样 Alpha Mask 替代极慢 geq）
   * + SVG/HTML 动效卡片 + Remotion 动效层 + 手动可改 ASS 字幕 + 3D/放大镜特效，并实时上报进度。
   */
  private async renderWithLocalFfmpeg(input: {
    sourceArtifact: VisualArtifact;
    engineProjectDir: string;
    outputFile: string;
    quality: "draft" | "standard" | "high";
    signal?: AbortSignal;
    onProgress?: (ratio: number, message: string) => void;
    onArtifactRevisionBumped?: (nextRevision: number) => void;
  }): Promise<void> {
    const project = await this.projectStore.load();
    const canvas = input.sourceArtifact.canvas ?? { width: 1920, height: 1080, fps: 30, durationFrames: 300 };
    const cw = Math.max(160, Math.round(canvas.width / 2) * 2);
    const ch = Math.max(160, Math.round(canvas.height / 2) * 2);
    const fps = Math.max(1, Math.round(canvas.fps || 30));
    const totalSec = Math.max(1, canvas.durationFrames / fps);
    const visible = input.sourceArtifact.editableLayers.filter((l) => !l.deleted && l.visible);

    const resolveAssetFile = async (assetId?: string): Promise<string | null> => {
      if (!assetId) return null;
      const asset = project.assets.find((a) => a.id === assetId);
      if (!asset) return null;
      for (const candidate of [
        path.join(this.projectStore.projectDir, asset.relativePath),
        path.join(input.engineProjectDir, asset.relativePath),
      ]) {
        const st = await stat(candidate).catch(() => null);
        if (st?.isFile()) return candidate;
      }
      return null;
    };

    const isCamLayer = (l: typeof visible[number]): boolean => (
      (l.motionProps as Record<string, unknown> | undefined)?._trackRole === "cam"
      || /^layer-cam-/i.test(l.id)
    );
    const readSlot = (l: typeof visible[number]): number => {
      if (isCamLayer(l)) return l.kind === "image" ? 101 : 100;
      const raw = Number((l.motionProps as Record<string, unknown> | undefined)?.trackSlot);
      if (Number.isFinite(raw) && raw >= 1) return Math.floor(raw);
      if (/^layer-(overlay|pip)-/i.test(l.id)) return 10;
      return 0;
    };

    const mediaLayersRaw = visible
      .filter((l) => (l.kind === "video" || l.kind === "image") && Boolean(l.assetId))
      .map((layer, index) => ({ layer, index, slot: readSlot(layer) }))
      .sort((a, b) => a.slot - b.slot || a.layer.startFrame - b.layer.startFrame || a.index - b.index);

    if (mediaLayersRaw.length === 0) {
      throw new Error("当前工程没有可导出的本地视频或图片素材，请先导入视频后再导出。");
    }

    // 合并时间轴上连续且使用同一素材与同位置的视频片段（例如 6 段连续画中画合并为 1 路解码，速度翻倍）
    type MergedClip = {
      id: string;
      kind: "video" | "image";
      assetId: string;
      filePath: string;
      slot: number;
      startFrame: number;
      durationFrames: number;
      mediaStartFrame: number;
      x: number;
      y: number;
      width: number;
      height: number;
      borderRadius: string;
      objectFit: string;
      objectPosition: string;
      fillMode?: string;
    };
    const mergedClips: MergedClip[] = [];
    for (const { layer, slot } of mediaLayersRaw) {
      const filePath = await resolveAssetFile(layer.assetId);
      if (!filePath) continue;
      const fillHint = (layer.motionProps as { fillMode?: string } | undefined)?.fillMode;
      const item: MergedClip = {
        id: layer.id,
        kind: layer.kind === "image" ? "image" : "video",
        assetId: layer.assetId!,
        filePath,
        slot,
        startFrame: Math.max(0, Math.round(layer.startFrame)),
        durationFrames: Math.max(1, Math.round(layer.durationFrames)),
        mediaStartFrame: Math.max(0, Math.round(layer.mediaStartFrame ?? 0)),
        x: Math.round(layer.x),
        y: Math.round(layer.y),
        width: Math.max(32, Math.round(layer.width / 2) * 2),
        height: Math.max(32, Math.round(layer.height / 2) * 2),
        borderRadius: String(layer.borderRadius ?? "0"),
        objectFit: String(layer.objectFit ?? "cover"),
        objectPosition: String(layer.objectPosition ?? "50% 50%"),
        ...(fillHint ? { fillMode: fillHint } : {}),
      };
      const prev = mergedClips[mergedClips.length - 1];
      const canMerge = prev
        && prev.kind === "video"
        && item.kind === "video"
        && prev.slot === item.slot
        && prev.assetId === item.assetId
        && prev.x === item.x
        && prev.y === item.y
        && prev.width === item.width
        && prev.height === item.height
        && prev.borderRadius === item.borderRadius
        && Math.abs((prev.startFrame + prev.durationFrames) - item.startFrame) <= 2
        && Math.abs((prev.mediaStartFrame + prev.durationFrames) - item.mediaStartFrame) <= 2;
      if (canMerge) {
        prev.durationFrames = (item.startFrame + item.durationFrames) - prev.startFrame;
      } else {
        mergedClips.push(item);
      }
    }

    const hasSyntheticVisuals = visible.some((l) => l.kind === "motion-component" || l.kind === "caption" || l.kind === "text");
    if (mergedClips.length === 0 && !hasSyntheticVisuals) {
      throw new Error("未能找到任何本地视频、图片或可渲染动效图层，请确认素材未被移动或删除。");
    }

    // 使用纯 ASCII 临时工作目录，彻底避免 Windows libass 中文路径与盘符冒号转义问题
    const renderTempDir = path.join(os.tmpdir(), `kanvis-ff-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
    await mkdir(renderTempDir, { recursive: true });

    try {
      input.onProgress?.(0.05, "正在准备画布、动效卡片与字幕…");

      const args: string[] = [
        "-hide_banner", "-loglevel", "info", "-stats_period", "0.4", "-y",
        "-f", "lavfi", "-i", `color=c=#090a0d:s=${cw}x${ch}:r=${fps}:d=${totalSec.toFixed(3)}`,
      ];
      const filterSteps: string[] = [];
      let curLabel = "0:v";
      let inputIdx = 1;
      let stepIdx = 0;

      // 缓存圆角 Alpha Mask PNG 输入索引，同尺寸同圆角仅生成并加载一次
      const maskInputCache = new Map<string, number>();

      const appendMediaClip = async (clip: MergedClip) => {
        const sSec = Math.max(0, clip.startFrame / fps);
        const eSec = Math.min(totalSec, Math.max(sSec + 0.05, (clip.startFrame + clip.durationFrames) / fps));
        const clipDur = Math.max(0.05, eSec - sSec);
        const isFullCanvas = clip.x === 0 && clip.y === 0 && Math.abs(clip.width - cw) <= 4 && Math.abs(clip.height - ch) <= 4;

        const vidInIdx = inputIdx;
        if (clip.kind === "image") {
          args.push("-loop", "1", "-r", String(fps), "-t", clipDur.toFixed(3), "-i", clip.filePath);
        } else {
          const mediaStartSec = clip.mediaStartFrame / fps;
          if (mediaStartSec > 0.01) {
            args.push("-ss", mediaStartSec.toFixed(3));
          }
          args.push("-t", (clipDur + 0.12).toFixed(3), "-i", clip.filePath);
        }
        inputIdx += 1;

        stepIdx += 1;
        const ovScaled = `ov_s${stepIdx}`;
        const nextLabel = `base${stepIdx}`;
        const parsedRad = parseFloat(clip.borderRadius);
        const maxCorner = Math.floor(Math.min(clip.width, clip.height) / 2);
        const rad = Number.isFinite(parsedRad) && parsedRad > 0 ? Math.min(maxCorner, Math.round(parsedRad)) : 0;

        // 关键顺序：先 fps + scale 裁剪，最后再 setpts 偏移到时间轴起点，只解码本段时长绝不空转补帧
        const ptsShift = sSec > 0.005 ? `,setpts=PTS-STARTPTS+${sSec.toFixed(3)}/TB` : ",setpts=PTS-STARTPTS";
        let fitChain: string;
        if (isFullCanvas && clip.fillMode === "blur") {
          const bgL = `bgb${stepIdx}`;
          const fgL = `fgb${stepIdx}`;
          filterSteps.push(`[${vidInIdx}:v]fps=${fps},split=2[${bgL}a][${fgL}a]`);
          filterSteps.push(`[${bgL}a]scale=${cw}:${ch}:force_original_aspect_ratio=increase,crop=${cw}:${ch},gblur=sigma=24,hue=b=-0.8:s=1.15[${bgL}]`);
          filterSteps.push(`[${fgL}a]scale=${cw}:${ch}:force_original_aspect_ratio=decrease[${fgL}]`);
          filterSteps.push(`[${bgL}][${fgL}]overlay=(W-w)/2:(H-h)/2,setsar=1${ptsShift}[${ovScaled}]`);
          fitChain = "";
        } else if (clip.objectFit === "contain") {
          fitChain = `fps=${fps},scale=${clip.width}:${clip.height}:force_original_aspect_ratio=decrease,pad=${clip.width}:${clip.height}:(ow-iw)/2:(oh-ih)/2:color=#090a0d,setsar=1${ptsShift}`;
        } else {
          // 默认居中裁切 (50% 50%)，严防截掉人脸下巴
          fitChain = `fps=${fps},scale=${clip.width}:${clip.height}:force_original_aspect_ratio=increase,crop=${clip.width}:${clip.height}:(iw-ow)/2:(ih-oh)/2,setsar=1${ptsShift}`;
        }

        if (fitChain) {
          if (rad > 0) {
            const maskKey = `${clip.width}x${clip.height}r${rad}`;
            let maskIdx = maskInputCache.get(maskKey);
            if (maskIdx === undefined) {
              const maskPath = path.join(renderTempDir, `mask_${maskKey}.png`);
              await writeFile(maskPath, buildRoundedRectMaskPng(clip.width, clip.height, rad));
              maskIdx = inputIdx;
              args.push("-loop", "1", "-r", String(fps), "-t", totalSec.toFixed(3), "-i", maskPath);
              inputIdx += 1;
              maskInputCache.set(maskKey, maskIdx);
            }
            const rgbTmp = `ovr${stepIdx}`;
            filterSteps.push(`[${vidInIdx}:v]${fitChain},format=rgba[${rgbTmp}]`);
            filterSteps.push(`[${rgbTmp}][${maskIdx}:v]alphamerge=shortest=1[${ovScaled}]`);
          } else {
            filterSteps.push(`[${vidInIdx}:v]${fitChain}[${ovScaled}]`);
          }
        }

        filterSteps.push(
          `[${curLabel}][${ovScaled}]overlay=x=${clip.x}:y=${clip.y}:enable='between(t,${sSec.toFixed(3)},${eSec.toFixed(3)})':eof_action=pass[${nextLabel}]`,
        );
        curLabel = nextLabel;
      };

      const baseClips = mergedClips.filter((c) => c.slot === 0);
      const upperClips = mergedClips.filter((c) => c.slot > 0);
      for (const clip of baseClips) {
        await appendMediaClip(clip);
      }

      // ── 拆分动效图层：原生 SVG/HTML 动效 vs BYO-Remotion TSX 动效（移除 24 张硬上限）──
      const allMotionLayers = visible.filter((l) => l.kind === "motion-component");
      const remotionMotionLayers = allMotionLayers.filter((l) => (l.motionProps as Record<string, unknown> | undefined)?._runtime === "remotion-tsx");
      const motionLayers = allMotionLayers.filter((l) => (l.motionProps as Record<string, unknown> | undefined)?._runtime !== "remotion-tsx");

      // Pre-flight 预渲染未就绪或参数已修改的 Remotion 动效（按 _propsHash 去重，并发度 2）
      if (remotionMotionLayers.length > 0) {
        const pendingByHash = new Map<string, typeof remotionMotionLayers>();
        for (const layer of remotionMotionLayers) {
          const mp = (layer.motionProps ?? {}) as Record<string, unknown>;
          const needsRender = Boolean(mp._dirty) || typeof mp._renderedAssetId !== "string" || !mp._renderedAssetId;
          if (!needsRender) continue;
          const key = typeof mp._propsHash === "string" && mp._propsHash ? mp._propsHash : layer.id;
          const bucket = pendingByHash.get(key) ?? [];
          bucket.push(layer);
          pendingByHash.set(key, bucket);
        }
        const groups = [...pendingByHash.values()];
        if (groups.length > 0) {
          let doneCount = 0;
          const totalGroups = groups.length;
          let cursor = 0;
          const worker = async () => {
            while (cursor < totalGroups) {
              const idx = cursor;
              cursor += 1;
              const bucket = groups[idx]!;
              const lead = bucket[0]!;
              const leadMp = (lead.motionProps ?? {}) as Record<string, unknown>;
              input.onProgress?.(0.06 + (doneCount / totalGroups) * 0.03, `正在渲染 Remotion 动效 ${doneCount + 1}/${totalGroups}…`);
              const rendered = await renderRemotionPreview({
                projectDir: this.projectStore.projectDir,
                projectStore: this.projectStore,
                artifactStore: this.artifactStore,
                layerId: lead.id,
                mode: "video",
                transparent: Boolean(leadMp._transparent),
                confirmedExecute: true,
                signal: input.signal,
              });
              if (rendered.artifact) {
                input.onArtifactRevisionBumped?.(rendered.artifact.artifact.editRevision);
              }
              // Write back cached assetId to any deduplicated sibling layers sharing the same propsHash
              for (const sibling of bucket) {
                if (!sibling.motionProps) sibling.motionProps = {};
                (sibling.motionProps as Record<string, unknown>)._renderedAssetId = rendered.assetId;
                (sibling.motionProps as Record<string, unknown>)._renderedPropsHash = rendered.propsHash;
                (sibling.motionProps as Record<string, unknown>)._dirty = false;
              }
              doneCount += 1;
            }
          };
          await Promise.all([worker(), ...(totalGroups > 1 ? [worker()] : [])]);
        }
      }

      // 将 Remotion 渲染产物拆为舞台底层（_trackRole="stage"，位于 B-roll/人像小窗之下）与上层叠层（如透明顶条）
      const latestProjectForRemotion = remotionMotionLayers.length > 0 ? await this.projectStore.load() : null;
      const latestAssetsForRemotion = latestProjectForRemotion
        ? new Map(latestProjectForRemotion.assets.map((a) => [a.id, a]))
        : new Map<string, VisualHyperProject["assets"][number]>();
      const appendRemotionLayer = (rl: typeof remotionMotionLayers[number]) => {
        const mp = (rl.motionProps ?? {}) as Record<string, unknown>;
        const assetId = typeof mp._renderedAssetId === "string" ? mp._renderedAssetId : "";
        const asset = assetId ? latestAssetsForRemotion.get(assetId) : undefined;
        if (!asset) return;
        const absPath = path.join(this.projectStore.projectDir, asset.relativePath);
        if (!existsSync(absPath)) return;
        const sSec = Math.max(0, rl.startFrame / fps);
        const eSec = Math.min(totalSec, Math.max(sSec + 0.05, (rl.startFrame + rl.durationFrames) / fps));
        const layerDurSec = Math.max(0.05, eSec - sSec);
        const assetDurSec = asset.durationMs ? asset.durationMs / 1000 : layerDurSec;
        const extraHoldSec = Math.max(0, layerDurSec - assetDurSec);
        const isWebmAlpha = asset.relativePath.toLowerCase().endsWith(".webm") || Boolean(mp._transparent) || Boolean(asset.hasAlpha);

        const rIdx = inputIdx;
        if (isWebmAlpha) {
          args.push("-c:v", "libvpx-vp9");
        }
        args.push("-i", absPath);
        inputIdx += 1;

        stepIdx += 1;
        const rScaled = `rem_s${stepIdx}`;
        const nextLabel = `base${stepIdx}`;
        const rw = Math.max(2, Math.round(rl.width / 2) * 2);
        const rh = Math.max(2, Math.round(rl.height / 2) * 2);
        const tpadPart = extraHoldSec > 0.04 ? `,tpad=stop_mode=clone:stop_duration=${(extraHoldSec + 0.2).toFixed(3)}` : "";
        const ptsShift = sSec > 0.005 ? `,setpts=PTS-STARTPTS+${sSec.toFixed(3)}/TB` : ",setpts=PTS-STARTPTS";
        filterSteps.push(
          `[${rIdx}:v]fps=${fps},scale=${rw}:${rh}:flags=lanczos,format=rgba${tpadPart},trim=duration=${layerDurSec.toFixed(3)}${ptsShift}[${rScaled}]`,
        );
        filterSteps.push(
          `[${curLabel}][${rScaled}]overlay=x=${Math.round(rl.x)}:y=${Math.round(rl.y)}:enable='between(t,${sSec.toFixed(3)},${eSec.toFixed(3)})':eof_action=pass[${nextLabel}]`,
        );
        curLabel = nextLabel;
      };

      const stageRemotionLayers = remotionMotionLayers.filter((l) => (l.motionProps as Record<string, unknown> | undefined)?._trackRole === "stage");
      const overlayRemotionLayers = remotionMotionLayers.filter((l) => (l.motionProps as Record<string, unknown> | undefined)?._trackRole !== "stage");

      for (const rl of stageRemotionLayers) appendRemotionLayer(rl);
      for (const clip of upperClips) await appendMediaClip(clip);
      for (const rl of overlayRemotionLayers) appendRemotionLayer(rl);

      // ── 批量渲染全部可见的原生 SVG/HTML 动效卡片（反映用户最新手动改字与样式），单次无头浏览器精灵图 < 3s ──
      if (motionLayers.length > 0) {
        const browserBin = findHeadlessBrowser();
        if (browserBin) {
          input.onProgress?.(0.09, `正在渲染 ${motionLayers.length} 张可编辑动效卡片…`);
          const cardEntries: Array<{
            layer: typeof motionLayers[number];
            w: number;
            h: number;
            offsetY: number;
            svg: string;
          }> = [];
          let curY = 0;
          let maxW = 900;
          for (const l of motionLayers) {
            const lw = Math.max(64, Math.round(l.width / 2) * 2);
            const lh = Math.max(48, Math.round(l.height / 2) * 2);
            const mp = (l.motionProps ?? {}) as Record<string, unknown>;
            const props: Record<string, unknown> = {
              ...mp,
              ...(l.text && !mp.title && !mp.headline ? { title: l.text } : {}),
              fps,
              backgroundOpacity: l.backgroundOpacity ?? 0.9,
            };
            const svg = renderMotionComponentSvg({
              componentId: l.componentId ?? "TitleReveal",
              props,
              frame: 28,
              width: lw,
              height: lh,
            });
            cardEntries.push({ layer: l, w: lw, h: lh, offsetY: curY, svg });
            maxW = Math.max(maxW, lw);
            curY += lh + 16;
          }
          const sheetW = Math.max(900, Math.round(maxW / 2) * 2);
          const sheetH = Math.max(320, Math.round(curY / 2) * 2);
          const sheetHtml = `<!doctype html><html><head><meta charset="utf-8"><style>*{box-sizing:border-box;margin:0;padding:0}html,body{width:${sheetW}px;height:${sheetH}px;overflow:hidden;background:transparent;font-family:"Noto Sans SC","PingFang SC","Hiragino Sans GB",system-ui,sans-serif}</style></head><body>${
            cardEntries.map((c) => `<div style="position:absolute;left:0;top:${c.offsetY}px;width:${c.w}px;height:${c.h}px;overflow:hidden">${c.svg}</div>`).join("")
          }</body></html>`;
          const sheetHtmlPath = path.join(renderTempDir, "motion_sheet.html");
          const sheetPngPath = path.join(renderTempDir, "motion_sheet.png");
          const browserProf = path.join(renderTempDir, "edge_prof");
          await mkdir(browserProf, { recursive: true });
          await writeFile(sheetHtmlPath, sheetHtml, "utf8");
          const shotTimeout = AbortSignal.timeout(15_000);
          const shotSignal = input.signal
            ? AbortSignal.any([input.signal, shotTimeout])
            : shotTimeout;
          const shotRes = await runCommand(
            browserBin,
            [
              "--headless=new",
              "--disable-gpu",
              "--no-sandbox",
              "--disable-extensions",
              "--disable-component-extensions-with-background-pages",
              "--disable-background-networking",
              "--disable-sync",
              "--hide-scrollbars",
              "--virtual-time-budget=2000",
              `--user-data-dir=${browserProf}`,
              "--no-first-run",
              "--no-default-browser-check",
              "--default-background-color=00000000",
              "--force-device-scale-factor=1",
              `--window-size=${sheetW},${sheetH}`,
              `--screenshot=${sheetPngPath}`,
              pathToFileURL(sheetHtmlPath).href,
            ],
            { cwd: renderTempDir, signal: shotSignal },
          ).catch(() => null);

          if (shotRes && shotRes.exitCode === 0 && existsSync(sheetPngPath)) {
            const sheetIdx = inputIdx;
            args.push("-loop", "1", "-r", String(fps), "-t", totalSec.toFixed(3), "-i", sheetPngPath);
            inputIdx += 1;

            if (cardEntries.length === 1) {
              const c = cardEntries[0]!;
              const sSec = Math.max(0, c.layer.startFrame / fps);
              const eSec = Math.min(totalSec, Math.max(sSec + 0.1, (c.layer.startFrame + c.layer.durationFrames) / fps));
              stepIdx += 1;
              const fxL = `fx${stepIdx}`;
              const nextLabel = `base${stepIdx}`;
              filterSteps.push(
                `[${sheetIdx}:v]crop=${c.w}:${c.h}:0:${c.offsetY},format=rgba,fade=t=in:st=${sSec.toFixed(3)}:d=0.20:alpha=1,fade=t=out:st=${Math.max(sSec, eSec - 0.22).toFixed(3)}:d=0.22:alpha=1[${fxL}]`,
              );
              filterSteps.push(
                `[${curLabel}][${fxL}]overlay=x=${Math.round(c.layer.x)}:y=${Math.round(c.layer.y)}:enable='between(t,${sSec.toFixed(3)},${eSec.toFixed(3)})':eof_action=pass[${nextLabel}]`,
              );
              curLabel = nextLabel;
            } else {
              const splitOuts = cardEntries.map((_, i) => `[ms_${i}]`).join("");
              filterSteps.push(`[${sheetIdx}:v]split=${cardEntries.length}${splitOuts}`);
              cardEntries.forEach((c, i) => {
                const sSec = Math.max(0, c.layer.startFrame / fps);
                const eSec = Math.min(totalSec, Math.max(sSec + 0.1, (c.layer.startFrame + c.layer.durationFrames) / fps));
                stepIdx += 1;
                const fxL = `fx${stepIdx}`;
                const nextLabel = `base${stepIdx}`;
                filterSteps.push(
                  `[ms_${i}]crop=${c.w}:${c.h}:0:${c.offsetY},format=rgba,fade=t=in:st=${sSec.toFixed(3)}:d=0.20:alpha=1,fade=t=out:st=${Math.max(sSec, eSec - 0.22).toFixed(3)}:d=0.22:alpha=1[${fxL}]`,
                );
                filterSteps.push(
                  `[${curLabel}][${fxL}]overlay=x=${Math.round(c.layer.x)}:y=${Math.round(c.layer.y)}:enable='between(t,${sSec.toFixed(3)},${eSec.toFixed(3)})':eof_action=pass[${nextLabel}]`,
                );
                curLabel = nextLabel;
              });
            }
          }
        }
      }

      // 烧录分段 3D 展示画框
      const tiltLayers = visible.filter((l) => l.kind === "motion-graphic" && (l.componentId === "kanvis-fx-tilt3d" || l.componentId === "fx-3d-tilt")).slice(0, 6);
      for (const tl of tiltLayers) {
        const mp = (tl.motionProps ?? {}) as { scale?: number; rotateY?: number };
        const sSec = Math.max(0, tl.startFrame / fps);
        const eSec = Math.max(sSec + 0.1, (tl.startFrame + tl.durationFrames) / fps);
        const sc = Math.max(0.75, Math.min(0.95, Number(mp.scale ?? 0.88)));
        const tw = Math.max(64, Math.round((cw * sc) / 2) * 2);
        const th = Math.max(64, Math.round((ch * sc) / 2) * 2);
        const shiftX = Math.round((Number(mp.rotateY ?? 0) / 24) * (cw - tw) * 0.25);
        const px = Math.max(0, Math.min(cw - tw, Math.round((cw - tw) / 2 + shiftX)));
        const py = Math.round((ch - th) / 2);
        stepIdx += 1;
        const splitA = `ta${stepIdx}`;
        const splitB = `tb${stepIdx}`;
        const framed = `tf${stepIdx}`;
        const nextLabel = `base${stepIdx}`;
        filterSteps.push(`[${curLabel}]split=2[${splitA}][${splitB}]`);
        filterSteps.push(`[${splitB}]scale=${tw}:${th},pad=${cw}:${ch}:${px}:${py}:color=#162238[${framed}]`);
        filterSteps.push(`[${splitA}][${framed}]overlay=0:0:enable='between(t,${sSec.toFixed(3)},${eSec.toFixed(3)})'[${nextLabel}]`);
        curLabel = nextLabel;
      }

      // 烧录分段局部放大镜
      const magLayers = visible.filter((l) => l.kind === "motion-graphic" && (l.componentId === "kanvis-fx-magnifier" || l.componentId === "fx-magnifier")).slice(0, 6);
      for (const mg of magLayers) {
        const mp = (mg.motionProps ?? {}) as { x?: number; y?: number; size?: number; zoom?: number; shape?: string };
        const sSec = Math.max(0, mg.startFrame / fps);
        const eSec = Math.max(sSec + 0.1, (mg.startFrame + mg.durationFrames) / fps);
        const sz = Math.max(120, Math.min(Math.min(cw, ch) - 20, Math.round(Number(mp.size ?? 280))));
        const mw = Math.min(cw - 8, Math.round((mp.shape === "rounded" ? sz * 1.38 : sz) / 2) * 2);
        const mh = Math.min(ch - 8, Math.round(sz / 2) * 2);
        const zm = Math.max(1.2, Math.min(4.0, Number(mp.zoom ?? 2.2)));
        const cropW = Math.max(32, Math.round((mw / zm) / 2) * 2);
        const cropH = Math.max(32, Math.round((mh / zm) / 2) * 2);
        const cx = Math.round(Math.max(0.05, Math.min(0.95, Number(mp.x ?? 0.5))) * cw);
        const cy = Math.round(Math.max(0.05, Math.min(0.95, Number(mp.y ?? 0.45))) * ch);
        const cropX = Math.max(0, Math.min(cw - cropW, Math.round(cx - cropW / 2)));
        const cropY = Math.max(0, Math.min(ch - cropH, Math.round(cy - cropH / 2)));
        const ovX = Math.max(0, Math.min(cw - mw, Math.round(cx - mw / 2)));
        const ovY = Math.max(0, Math.min(ch - mh, Math.round(cy - mh / 2)));
        stepIdx += 1;
        const splitA = `ma${stepIdx}`;
        const splitB = `mb${stepIdx}`;
        const lens = `ml${stepIdx}`;
        const nextLabel = `base${stepIdx}`;
        filterSteps.push(`[${curLabel}]split=2[${splitA}][${splitB}]`);
        filterSteps.push(`[${splitB}]crop=${cropW}:${cropH}:${cropX}:${cropY},scale=${mw}:${mh}:flags=lanczos,drawbox=x=0:y=0:w=iw:h=ih:color=white@0.85:t=4[${lens}]`);
        filterSteps.push(`[${splitA}][${lens}]overlay=x=${ovX}:y=${ovY}:enable='between(t,${sSec.toFixed(3)},${eSec.toFixed(3)})'[${nextLabel}]`);
        curLabel = nextLabel;
      }

      // ── 烧录可手动修改的字幕轨（优先读取时间轴 caption 图层，确保双击改字 100% 生效）──
      const captionLayers = visible
        .filter((l) => l.kind === "caption" && typeof l.text === "string" && l.text.trim().length > 0)
        .sort((a, b) => a.startFrame - b.startFrame);
      const captionDialogues: Array<{ startSec: number; endSec: number; text: string; marginL?: number; marginR?: number; marginV?: number }> = captionLayers.length > 0
        ? captionLayers.map((l) => ({
            startSec: Math.max(0, l.startFrame / fps),
            endSec: Math.min(totalSec, Math.max((l.startFrame + 2) / fps, (l.startFrame + l.durationFrames) / fps)),
            text: l.text!.trim(),
            marginL: Math.max(24, Math.min(Math.round(cw * 0.6), Math.round(l.x))),
            marginR: Math.max(24, Math.min(Math.round(cw * 0.6), Math.round(cw - (l.x + l.width)))),
            marginV: Math.max(24, Math.min(Math.round(ch * 0.65), Math.round(ch - (l.y + l.height)))),
          }))
        : project.captions
            .filter((c) => c.text.trim().length > 0)
            .map((c) => ({
              startSec: Math.max(0, c.startMs / 1000),
              endSec: Math.min(totalSec, Math.max((c.startMs + 100) / 1000, c.endMs / 1000)),
              text: c.text.trim(),
            }));

      if (captionDialogues.length > 0) {
        const isVert = ch > cw;
        const refCap = captionLayers[0];
        const marginV = refCap
          ? Math.max(24, Math.min(Math.round(ch * 0.65), Math.round(ch - (refCap.y + refCap.height))))
          : (isVert ? 310 : 48);
        const fontSize = isVert ? 50 : 42;
        const marginL = isVert ? 54 : (refCap ? Math.max(48, Math.round(refCap.x)) : 120);
        const marginR = isVert ? 54 : 60;
        const assFontName = process.platform === "darwin" ? "PingFang SC" : "Noto Sans SC";
        const assContent = [
          "[Script Info]",
          "ScriptType: v4.00+",
          `PlayResX: ${cw}`,
          `PlayResY: ${ch}`,
          "ScaledBorderAndShadow: yes",
          "",
          "[V4+ Styles]",
          "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
          `Style: Main,${assFontName},${fontSize},&H00FFFFFF,&H0000FFFF,&H00090A0D,&H80000000,-1,0,0,0,100,100,0.8,0,1,3.0,1.4,2,${marginL},${marginR},${marginV},1`,
          "",
          "[Events]",
          "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
          ...captionDialogues.map(
            (d) => `Dialogue: 0,${formatAssTime(d.startSec)},${formatAssTime(d.endSec)},Main,,${d.marginL ?? 0},${d.marginR ?? 0},${d.marginV ?? 0},,${escapeAssText(d.text)}`,
          ),
          "",
        ].join("\n");
        await writeFile(path.join(renderTempDir, "subs.ass"), `\uFEFF${assContent}`, "utf8");
        stepIdx += 1;
        const subOut = `base${stepIdx}`;
        filterSteps.push(`[${curLabel}]ass=subs.ass[${subOut}]`);
        curLabel = subOut;
      }

      const ffBin = ffmpegExecutable();
      const { codec, args: videoEncoderArgs } = await resolveH264EncoderArgs(input.quality, ffBin, input.signal);
      input.onProgress?.(0.14, `正在使用 ${codec === "h264_nvenc" ? "NVIDIA GPU 显卡" : codec} 编码合成…`);

      args.push(
        "-filter_complex", filterSteps.join(";"),
        "-map", `[${curLabel}]`,
        "-t", totalSec.toFixed(3),
        ...videoEncoderArgs,
        "-g", String(fps),
        "-an",
        "-movflags", "+faststart",
        input.outputFile,
      );

      let lastPctSent = 0.14;
      const res = await runCommand(ffBin, args, {
        cwd: renderTempDir,
        ...(input.signal ? { signal: input.signal } : {}),
        maxOutputBytes: 4 * 1024 * 1024,
        onOutput: (_stream, chunk) => {
          const matches = [...chunk.matchAll(/time=\s*(\d{2}):(\d{2}):(\d{2}(?:\.\d+)?)/g)];
          const last = matches.at(-1);
          if (!last) return;
          const sec = Number(last[1]) * 3600 + Number(last[2]) * 60 + Number(last[3]);
          if (!Number.isFinite(sec) || sec <= 0) return;
          const ratio = Math.min(0.99, sec / totalSec);
          const mapped = 0.14 + ratio * 0.86;
          if (mapped - lastPctSent < 0.03) return;
          lastPctSent = mapped;
          const pctInt = Math.min(99, Math.round(ratio * 100));
          input.onProgress?.(
            mapped,
            `正在${codec === "h264_nvenc" ? " GPU 极速" : ""}导出 · ${pctInt}%（${sec.toFixed(1)}s / ${totalSec.toFixed(1)}s）`,
          );
        },
      });
      if (res.exitCode !== 0) {
        throw new Error(`内置 FFmpeg 本地导出失败 (${res.exitCode})：${res.stderr.slice(-400)}`);
      }
    } finally {
      await rm(renderTempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  /**
   * 解析所有可听的音频源（BUG-03 修复：原版只取第一个，现在返回全部）。
   * 过滤掉 muted 轨道的音频 clip，返回所有 audible audio clips 对应的文件路径和参数。
   */
  private async resolveAudioSources(
    project: Awaited<ReturnType<ProjectStore["load"]>>,
    artifact?: VisualArtifact,
  ): Promise<ProjectAudioSource[]> {
    const fps = Math.max(1, artifact?.canvas?.fps ?? project.settings.fps ?? 30);
    const artifactAudioLayers = (artifact?.editableLayers ?? []).filter((l) => l.kind === "audio");
    const isDisabledInArtifact = (clip: Awaited<ReturnType<ProjectStore["load"]>>["audio"][number]): boolean => {
      const byId = artifactAudioLayers.find((l) => l.id === clip.id);
      if (byId) return Boolean(byId.deleted || !byId.visible || (byId.volume !== undefined && byId.volume <= 0.001));
      const byAssetStart = artifactAudioLayers.find((l) => (
        l.assetId === clip.assetId
        && Math.abs((l.startFrame / fps) * 1000 - clip.startMs) < 120
      ));
      if (byAssetStart) return Boolean(byAssetStart.deleted || !byAssetStart.visible || (byAssetStart.volume !== undefined && byAssetStart.volume <= 0.001));
      return false;
    };

    const audibleIds = new Set(project.tracks.filter((track) => track.kind === "audio" && !track.muted).flatMap((track) => track.itemIds));
    const sources: ProjectAudioSource[] = [];
    const seenKeys = new Set<string>();
    for (const clip of project.audio) {
      if (!audibleIds.has(clip.id) || !clip.assetId) continue;
      if (isDisabledInArtifact(clip)) continue;
      const asset = project.assets.find((item) => item.id === clip.assetId && item.kind === "audio");
      if (!asset) continue;
      const filePath = assertPathInside(this.projectStore.projectDir, path.join(this.projectStore.projectDir, asset.relativePath));
      const info = await stat(filePath).catch(() => null);
      if (!info?.isFile()) throw new Error(`Project audio asset is missing: ${asset.relativePath}`);
      seenKeys.add(`${clip.assetId}:${Math.round(clip.startMs / 100)}`);
      seenKeys.add(`id:${clip.id}`);
      sources.push({
        filePath,
        startMs: clip.startMs,
        durationMs: clip.durationMs,
        volume: clip.volume,
        ...(clip.fadeInMs !== undefined ? { fadeInMs: clip.fadeInMs } : {}),
        ...(clip.fadeOutMs !== undefined ? { fadeOutMs: clip.fadeOutMs } : {}),
        ...(clip.speed !== undefined ? { speed: clip.speed } : {}),
      });
    }

    // 同步纳入时间轴上新增/分离且未停用（visible=true）的音频图层
    for (const layer of artifactAudioLayers) {
      if (layer.deleted || !layer.visible || !layer.assetId) continue;
      const vol = layer.volume ?? 1;
      if (vol <= 0.001) continue;
      const startMs = Math.max(0, Math.round((layer.startFrame / fps) * 1000));
      const durationMs = Math.max(100, Math.round((layer.durationFrames / fps) * 1000));
      if (seenKeys.has(`id:${layer.id}`) || seenKeys.has(`${layer.assetId}:${Math.round(startMs / 100)}`)) continue;
      const asset = project.assets.find((item) => item.id === layer.assetId && item.kind === "audio");
      if (!asset) continue;
      const filePath = assertPathInside(this.projectStore.projectDir, path.join(this.projectStore.projectDir, asset.relativePath));
      const info = await stat(filePath).catch(() => null);
      if (!info?.isFile()) continue;
      seenKeys.add(`id:${layer.id}`);
      sources.push({
        filePath,
        startMs,
        durationMs,
        volume: vol,
        ...(layer.fadeInMs !== undefined ? { fadeInMs: layer.fadeInMs } : {}),
        ...(layer.fadeOutMs !== undefined ? { fadeOutMs: layer.fadeOutMs } : {}),
      });
    }
    return sources;
  }

  /** 向后兼容：返回第一个音频源或 null */
  private async resolveAudioSource(project: Awaited<ReturnType<ProjectStore["load"]>>): Promise<ProjectAudioSource | null> {
    const sources = await this.resolveAudioSources(project);
    return sources[0] ?? null;
  }
}
