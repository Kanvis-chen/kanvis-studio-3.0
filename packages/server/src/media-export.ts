import { existsSync } from "node:fs";
import { mkdir, stat, statfs, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

import { DomainError, type VisualArtifact, type VisualHyperProject } from "@visualhyper/core";
import { ffmpegExecutable, ffprobeExecutable, runCommand } from "@visualhyper/hyperframes-adapter";

import { assertPathInside } from "./paths.js";

export type AudioExportFormat = "mp3" | "wav" | "m4a";
export type CaptionExportFormat = "srt" | "txt";

export type ExportedMediaFile = {
  kind: "audio" | "captions";
  format: AudioExportFormat | CaptionExportFormat;
  fileName: string;
  relativePath: string;
  absolutePath: string;
  sizeBytes: number;
  captionCount?: number | undefined;
  trackCount?: number | undefined;
};

type TimelineAudioInput = {
  filePath: string;
  startMs: number;
  mediaStartMs: number;
  durationMs: number;
  volume: number;
  fadeInMs: number;
  fadeOutMs: number;
  speed: number;
};

function sanitizeBaseName(raw: string): string {
  const cleaned = String(raw || "kanvis-export")
    .trim()
    .replace(/[<>:"/\\|?*\u0000-\u001f]+/g, "_")
    .replace(/\s+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 80);
  return cleaned || "kanvis-export";
}

function makeTimestampTag(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

export function formatSrtTimestamp(ms: number): string {
  const clamped = Math.max(0, Math.round(ms));
  const hours = Math.floor(clamped / 3_600_000);
  const minutes = Math.floor((clamped % 3_600_000) / 60_000);
  const seconds = Math.floor((clamped % 60_000) / 1_000);
  const millis = clamped % 1_000;
  const p2 = (n: number) => String(n).padStart(2, "0");
  const p3 = (n: number) => String(n).padStart(3, "0");
  return `${p2(hours)}:${p2(minutes)}:${p2(seconds)},${p3(millis)}`;
}

async function fileHasAudioStream(filePath: string, cwd: string): Promise<boolean> {
  const probe = await runCommand(
    ffprobeExecutable(),
    ["-v", "error", "-select_streams", "a", "-show_entries", "stream=index", "-of", "csv=p=0", filePath],
    { cwd },
  ).catch(() => null);
  return Boolean(probe && probe.exitCode === 0 && probe.stdout.trim().length > 0);
}

async function collectAudibleTimelineInputs(
  projectDir: string,
  project: VisualHyperProject,
  artifact: VisualArtifact | null,
): Promise<TimelineAudioInput[]> {
  const fps = Math.max(1, artifact?.canvas?.fps ?? project.settings.fps ?? 30);
  const layers = artifact?.editableLayers ?? [];
  const audioLayers = layers.filter((l) => l.kind === "audio");
  const videoLayers = layers.filter((l) => l.kind === "video");

  const inputs: TimelineAudioInput[] = [];
  const seenKeys = new Set<string>();

  const isDisabledInArtifact = (clip: VisualHyperProject["audio"][number]): boolean => {
    const byId = audioLayers.find((l) => l.id === clip.id);
    if (byId) return Boolean(byId.deleted || !byId.visible || (byId.volume !== undefined && byId.volume <= 0.001));
    const byAssetStart = audioLayers.find((l) => (
      l.assetId === clip.assetId
      && Math.abs((l.startFrame / fps) * 1000 - clip.startMs) < 120
    ));
    if (byAssetStart) return Boolean(byAssetStart.deleted || !byAssetStart.visible || (byAssetStart.volume !== undefined && byAssetStart.volume <= 0.001));
    return false;
  };

  // 1. project.audio (non-muted tracks)
  const audibleIds = new Set(
    project.tracks.filter((t) => t.kind === "audio" && !t.muted).flatMap((t) => t.itemIds),
  );
  for (const clip of project.audio) {
    if (!audibleIds.has(clip.id) || !clip.assetId) continue;
    if (isDisabledInArtifact(clip)) continue;
    const asset = project.assets.find((item) => item.id === clip.assetId && item.kind === "audio");
    if (!asset) continue;
    const filePath = assertPathInside(projectDir, path.join(projectDir, asset.relativePath));
    const info = await stat(filePath).catch(() => null);
    if (!info?.isFile()) continue;
    seenKeys.add(`id:${clip.id}`);
    seenKeys.add(`${clip.assetId}:${Math.round(clip.startMs / 100)}`);
    inputs.push({
      filePath,
      startMs: Math.max(0, Math.round(clip.startMs)),
      mediaStartMs: 0,
      durationMs: Math.max(100, Math.round(clip.durationMs)),
      volume: clip.volume ?? 1,
      fadeInMs: clip.fadeInMs ?? 0,
      fadeOutMs: clip.fadeOutMs ?? 0,
      speed: clip.speed ?? 1,
    });
  }

  // 2. artifact editable audio layers
  for (const layer of audioLayers) {
    if (layer.deleted || !layer.visible || !layer.assetId) continue;
    const vol = layer.volume ?? 1;
    if (vol <= 0.001) continue;
    const startMs = Math.max(0, Math.round((layer.startFrame / fps) * 1000));
    const durationMs = Math.max(100, Math.round((layer.durationFrames / fps) * 1000));
    if (seenKeys.has(`id:${layer.id}`) || seenKeys.has(`${layer.assetId}:${Math.round(startMs / 100)}`)) continue;
    const asset = project.assets.find((item) => item.id === layer.assetId && item.kind === "audio");
    if (!asset) continue;
    const filePath = assertPathInside(projectDir, path.join(projectDir, asset.relativePath));
    const info = await stat(filePath).catch(() => null);
    if (!info?.isFile()) continue;
    seenKeys.add(`id:${layer.id}`);
    seenKeys.add(`${layer.assetId}:${Math.round(startMs / 100)}`);
    inputs.push({
      filePath,
      startMs,
      mediaStartMs: Math.max(0, Math.round(((layer.mediaStartFrame ?? 0) / fps) * 1000)),
      durationMs,
      volume: vol,
      fadeInMs: layer.fadeInMs ?? 0,
      fadeOutMs: layer.fadeOutMs ?? 0,
      speed: 1,
    });
  }

  // 3. unmuted visible video layers that actually have an audio stream
  for (const layer of videoLayers) {
    if (layer.deleted || !layer.visible || !layer.assetId) continue;
    const vol = layer.volume ?? 1;
    if (vol <= 0.001) continue;
    const asset = project.assets.find((item) => item.id === layer.assetId && item.kind === "video");
    if (!asset) continue;
    const filePath = assertPathInside(projectDir, path.join(projectDir, asset.relativePath));
    const info = await stat(filePath).catch(() => null);
    if (!info?.isFile()) continue;
    if (!(await fileHasAudioStream(filePath, projectDir))) continue;
    const startMs = Math.max(0, Math.round((layer.startFrame / fps) * 1000));
    const durationMs = Math.max(100, Math.round((layer.durationFrames / fps) * 1000));
    inputs.push({
      filePath,
      startMs,
      mediaStartMs: Math.max(0, Math.round(((layer.mediaStartFrame ?? 0) / fps) * 1000)),
      durationMs,
      volume: vol,
      fadeInMs: layer.fadeInMs ?? 0,
      fadeOutMs: layer.fadeOutMs ?? 0,
      speed: 1,
    });
  }

  return inputs;
}

export type ExportDiskInfo = {
  targetDir: string;
  defaultDir: string;
  isCustom: boolean;
  driveLabel: string;
  freeBytes: number;
  totalBytes: number;
  freeMB: number;
  lowSpace: boolean;
};

function formatDriveLabel(dirPath: string): string {
  const parsed = path.parse(path.resolve(dirPath));
  return parsed.root || dirPath;
}

function findNearestExistingDir(dirPath: string): string {
  let cur = path.resolve(dirPath);
  for (let i = 0; i < 24; i += 1) {
    if (existsSync(cur)) return cur;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return path.parse(path.resolve(dirPath)).root || ".";
}

export async function getExportDiskInfo(projectDir: string, customOutputDir?: string | null): Promise<ExportDiskInfo> {
  const defaultDir = assertPathInside(projectDir, path.join(projectDir, "renders"));
  const trimmed = typeof customOutputDir === "string" ? customOutputDir.trim() : "";
  const isCustom = Boolean(trimmed);
  const targetDir = isCustom ? path.resolve(trimmed) : defaultDir;
  const probeDir = findNearestExistingDir(targetDir);
  let freeBytes = -1;
  let totalBytes = -1;
  try {
    const fsInfo = await statfs(probeDir);
    freeBytes = Number(fsInfo.bavail) * Number(fsInfo.bsize);
    totalBytes = Number(fsInfo.blocks) * Number(fsInfo.bsize);
  } catch {
    // statfs unsupported on exotic virtual FS; allow write to proceed
  }
  const freeMB = freeBytes >= 0 ? Math.floor(freeBytes / (1024 * 1024)) : -1;
  return {
    targetDir,
    defaultDir,
    isCustom,
    driveLabel: formatDriveLabel(targetDir),
    freeBytes,
    totalBytes,
    freeMB,
    lowSpace: freeMB >= 0 && freeMB < 100,
  };
}

export function buildDiskFullError(targetDir: string, freeBytes: number, requiredBytes?: number): DomainError {
  const drive = formatDriveLabel(targetDir);
  const freeStr = freeBytes >= 0 ? `仅剩 ${Math.max(0, Math.floor(freeBytes / (1024 * 1024)))} MB` : "已满";
  const needStr = requiredBytes && requiredBytes > 0
    ? `，本次导出预计至少需要约 ${Math.max(1, Math.ceil(requiredBytes / (1024 * 1024)))} MB`
    : "";
  return new DomainError(
    "EXPORT_DISK_FULL",
    `目标磁盘（${drive}）可用空间不足（${freeStr}${needStr}）。请在导出面板修改「导出位置」到其他有空间的盘符（如 D/E/F 盘），或清理 ${drive} 空间后重试。`,
    507,
  );
}

async function resolveAndPrepareExportDir(
  projectDir: string,
  customOutputDir: string | undefined,
  estimatedRequiredBytes: number,
): Promise<{ targetDir: string; isCustom: boolean; relativePrefix: string }> {
  const disk = await getExportDiskInfo(projectDir, customOutputDir);
  if (disk.freeBytes >= 0 && disk.freeBytes < estimatedRequiredBytes) {
    throw buildDiskFullError(disk.targetDir, disk.freeBytes, estimatedRequiredBytes);
  }
  try {
    await mkdir(disk.targetDir, { recursive: true });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOSPC") {
      throw buildDiskFullError(disk.targetDir, 0, estimatedRequiredBytes);
    }
    throw new DomainError(
      "INVALID_EXPORT_DIR",
      `无法创建或写入导出目录「${disk.targetDir}」：${err instanceof Error ? err.message : String(err)}`,
      400,
    );
  }
  return {
    targetDir: disk.targetDir,
    isCustom: disk.isCustom,
    relativePrefix: disk.isCustom ? "" : "renders/",
  };
}

export async function exportTimelineAudio(input: {
  projectDir: string;
  project: VisualHyperProject;
  artifact: VisualArtifact | null;
  format: AudioExportFormat;
  baseName?: string | undefined;
  outputDir?: string | undefined;
}): Promise<ExportedMediaFile> {
  const sources = await collectAudibleTimelineInputs(input.projectDir, input.project, input.artifact);
  if (sources.length === 0) {
    throw new DomainError("NO_AUDIBLE_TRACKS", "当前时间轴没有可导出的有效音频（所有音轨与视频原声均为空或已静音）。");
  }

  const maxEndSec = Math.max(
    1,
    ...sources.map((s) => (s.startMs + s.durationMs) / 1_000),
  );
  // Conservative headroom: WAV ~192 KB/s + 16 MB; MP3/M4A 192kbps ~28 KB/s + 10 MB
  const estimatedBytes = input.format === "wav"
    ? Math.ceil(maxEndSec * 200_000) + 16 * 1024 * 1024
    : Math.ceil(maxEndSec * 30_000) + 10 * 1024 * 1024;

  const { targetDir, isCustom, relativePrefix } = await resolveAndPrepareExportDir(
    input.projectDir,
    input.outputDir,
    estimatedBytes,
  );
  const stem = sanitizeBaseName(input.baseName || `${path.basename(input.projectDir) || "kanvis"}_${makeTimestampTag()}`);
  const fileName = `${stem}.${input.format}`;
  const outputFile = isCustom
    ? path.join(targetDir, fileName)
    : assertPathInside(targetDir, path.join(targetDir, fileName));

  const args: string[] = ["-hide_banner", "-loglevel", "error", "-y"];
  for (const src of sources) {
    args.push("-i", path.resolve(src.filePath));
  }

  const filterParts: string[] = [];
  const mixLabels: string[] = [];
  sources.forEach((src, idx) => {
    const parts: string[] = [];
    const mediaStartSec = src.mediaStartMs / 1_000;
    const durSec = src.durationMs / 1_000;
    parts.push(`atrim=start=${mediaStartSec.toFixed(3)}:duration=${durSec.toFixed(3)}`);
    parts.push("asetpts=PTS-STARTPTS");
    parts.push("aresample=48000");
    parts.push("aformat=channel_layouts=stereo");

    const speed = src.speed || 1;
    if (speed !== 1 && speed > 0) {
      let rem = speed;
      while (rem > 2) { parts.push("atempo=2"); rem /= 2; }
      while (rem < 0.5) { parts.push("atempo=0.5"); rem /= 0.5; }
      if (Math.abs(rem - 1) > 0.001) parts.push(`atempo=${rem.toFixed(4)}`);
    }
    if (Math.abs(src.volume - 1) > 0.001) {
      parts.push(`volume=${Math.max(0, src.volume).toFixed(3)}`);
    }
    const fadeInSec = src.fadeInMs / 1_000;
    const fadeOutSec = src.fadeOutMs / 1_000;
    if (fadeInSec > 0.001) {
      parts.push(`fade=t=in:st=0:d=${fadeInSec.toFixed(3)}`);
    }
    if (fadeOutSec > 0.001 && durSec > fadeOutSec) {
      parts.push(`fade=t=out:st=${(durSec - fadeOutSec).toFixed(3)}:d=${fadeOutSec.toFixed(3)}`);
    }
    if (src.startMs > 0) {
      parts.push(`adelay=${Math.round(src.startMs)}:all=1`);
    }
    const label = `a${idx}`;
    filterParts.push(`[${idx}:a]${parts.join(",")}[${label}]`);
    mixLabels.push(`[${label}]`);
  });

  if (sources.length === 1) {
    args.push("-filter_complex", filterParts.join(";"), "-map", "[a0]");
  } else {
    filterParts.push(`${mixLabels.join("")}amix=inputs=${sources.length}:duration=longest:normalize=0[aout]`);
    args.push("-filter_complex", filterParts.join(";"), "-map", "[aout]");
  }

  args.push("-vn");
  if (input.format === "mp3") {
    args.push("-c:a", "libmp3lame", "-b:a", "192k", "-ar", "48000");
  } else if (input.format === "wav") {
    args.push("-c:a", "pcm_s16le", "-ar", "48000", "-ac", "2");
  } else {
    args.push("-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-movflags", "+faststart");
  }
  args.push(outputFile);

  const res = await runCommand(ffmpegExecutable(), args, { cwd: input.projectDir, maxOutputBytes: 4 * 1024 * 1024 });
  if (res.exitCode !== 0) {
    await unlink(outputFile).catch(() => undefined);
    const errOut = (res.stderr || res.stdout).trim();
    if (/no space left on device|enospc|disk full/i.test(errOut)) {
      const latestDisk = await getExportDiskInfo(input.projectDir, input.outputDir).catch(() => null);
      throw buildDiskFullError(targetDir, latestDisk?.freeBytes ?? 0, estimatedBytes);
    }
    throw new DomainError("AUDIO_EXPORT_FAILED", `音频导出失败：${errOut.slice(-240)}`);
  }
  const info = await stat(outputFile);
  return {
    kind: "audio",
    format: input.format,
    fileName,
    relativePath: relativePrefix ? `${relativePrefix}${fileName}` : fileName,
    absolutePath: outputFile,
    sizeBytes: info.size,
    trackCount: sources.length,
  };
}

export function collectNormalizedCaptions(
  project: VisualHyperProject,
  artifact: VisualArtifact | null,
): Array<{ startMs: number; endMs: number; text: string }> {
  const fromProject = (project.captions ?? [])
    .filter((c) => typeof c.text === "string" && c.text.trim().length > 0)
    .map((c) => ({
      startMs: Math.max(0, Math.round(c.startMs)),
      endMs: Math.max(Math.round(c.startMs) + 100, Math.round(c.endMs)),
      text: c.text.trim(),
    }));
  if (fromProject.length > 0) {
    return fromProject.sort((a, b) => a.startMs - b.startMs);
  }
  const fps = Math.max(1, artifact?.canvas?.fps ?? project.settings.fps ?? 30);
  const fromLayers = (artifact?.editableLayers ?? [])
    .filter((l) => !l.deleted && l.visible && l.kind === "caption" && typeof l.text === "string" && l.text.trim().length > 0)
    .map((l) => {
      const startMs = Math.max(0, Math.round((l.startFrame / fps) * 1000));
      const endMs = Math.max(startMs + 100, Math.round(((l.startFrame + l.durationFrames) / fps) * 1000));
      return { startMs, endMs, text: String(l.text).trim() };
    });
  return fromLayers.sort((a, b) => a.startMs - b.startMs);
}

export function serializeCaptions(
  captions: Array<{ startMs: number; endMs: number; text: string }>,
  format: CaptionExportFormat,
): string {
  if (format === "txt") {
    return `${captions.map((c) => c.text).join("\n")}\n`;
  }
  return `${captions
    .map((c, idx) => `${idx + 1}\n${formatSrtTimestamp(c.startMs)} --> ${formatSrtTimestamp(c.endMs)}\n${c.text}`)
    .join("\n\n")}\n`;
}

export async function exportTimelineCaptions(input: {
  projectDir: string;
  project: VisualHyperProject;
  artifact: VisualArtifact | null;
  format: CaptionExportFormat;
  baseName?: string | undefined;
  outputDir?: string | undefined;
}): Promise<ExportedMediaFile> {
  const captions = collectNormalizedCaptions(input.project, input.artifact);
  if (captions.length === 0) {
    throw new DomainError("NO_CAPTIONS_TO_EXPORT", "当前时间轴暂无字幕可导出，请先右键视频/音频「识别字幕」或导入 SRT。");
  }
  const content = serializeCaptions(captions, input.format);
  const estimatedBytes = Math.max(2 * 1024 * 1024, Buffer.byteLength(content, "utf8") + 1024 * 1024);
  const { targetDir, isCustom, relativePrefix } = await resolveAndPrepareExportDir(
    input.projectDir,
    input.outputDir,
    estimatedBytes,
  );
  const stem = sanitizeBaseName(input.baseName || `${path.basename(input.projectDir) || "kanvis"}_${makeTimestampTag()}`);
  const fileName = `${stem}.${input.format}`;
  const outputFile = isCustom
    ? path.join(targetDir, fileName)
    : assertPathInside(targetDir, path.join(targetDir, fileName));
  try {
    await writeFile(outputFile, content, "utf8");
  } catch (err) {
    await unlink(outputFile).catch(() => undefined);
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOSPC") {
      throw buildDiskFullError(targetDir, 0, estimatedBytes);
    }
    throw err;
  }
  const info = await stat(outputFile);
  return {
    kind: "captions",
    format: input.format,
    fileName,
    relativePath: relativePrefix ? `${relativePrefix}${fileName}` : fileName,
    absolutePath: outputFile,
    sizeBytes: info.size,
    captionCount: captions.length,
  };
}
