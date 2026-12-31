import { stat } from "node:fs/promises";
import path from "node:path";

import { ffmpegExecutable, runCommand } from "@visualhyper/hyperframes-adapter";
import type { CutSuggestion, VisualArtifact, VisualHyperProject } from "@visualhyper/core";

import type { ResolvedArtifact } from "./artifact-store.js";

export type SilenceDetectOptions = {
  noiseDb?: number | undefined;
  minDurationSec?: number | undefined;
  padSec?: number | undefined;
};

export type SilenceDetectResult = {
  method: "ffmpeg-silencedetect" | "caption-gap-fallback";
  sourceLabel: string;
  suggestions: CutSuggestion[];
  warning?: string;
};

async function findPrimaryMediaFile(resolved: ResolvedArtifact, project: VisualHyperProject): Promise<{ filePath: string; label: string } | null> {
  // 1. Prefer rendered/source video or audio asset referenced by editable layers
  const mediaLayers = resolved.artifact.editableLayers
    .filter((l) => !l.deleted && (l.kind === "audio" || l.kind === "video") && l.assetId)
    .sort((a, b) => (a.kind === "audio" ? -1 : 1) - (b.kind === "audio" ? -1 : 1) || b.durationFrames - a.durationFrames);

  for (const layer of mediaLayers) {
    const asset = project.assets.find((a) => a.id === layer.assetId);
    if (!asset) continue;
    const candidate = path.isAbsolute(asset.relativePath)
      ? asset.relativePath
      : path.join(resolved.engineProjectDir, asset.relativePath);
    const alt = path.join(path.dirname(resolved.artifactFile), asset.relativePath);
    for (const p of [alt, candidate]) {
      const info = await stat(p).catch(() => null);
      if (info?.isFile()) return { filePath: p, label: asset.name };
    }
  }

  // 2. Fallback to project assets
  for (const asset of project.assets) {
    if (asset.kind !== "audio" && asset.kind !== "video") continue;
    const p = path.join(path.dirname(resolved.artifactFile), asset.relativePath);
    const info = await stat(p).catch(() => null);
    if (info?.isFile()) return { filePath: p, label: asset.name };
  }

  // 3. Fallback to first video output
  for (const output of resolved.outputs) {
    if (output.kind === "video") {
      const info = await stat(output.absolutePath).catch(() => null);
      if (info?.isFile()) return { filePath: output.absolutePath, label: path.basename(output.absolutePath) };
    }
  }

  return null;
}

function detectCaptionGaps(artifact: VisualArtifact, project: VisualHyperProject, minDurationSec: number, padSec: number): CutSuggestion[] {
  const fps = Math.max(1, artifact.canvas?.fps ?? project.settings.fps ?? 30);
  const now = new Date().toISOString();
  const captions = [...project.captions].sort((a, b) => a.startMs - b.startMs);
  const out: CutSuggestion[] = [];
  for (let i = 0; i < captions.length - 1; i += 1) {
    const cur = captions[i]!;
    const next = captions[i + 1]!;
    const gapSec = (next.startMs - cur.endMs) / 1000;
    if (gapSec >= minDurationSec) {
      const cutStartSec = cur.endMs / 1000 + padSec;
      const cutEndSec = next.startMs / 1000 - padSec;
      if (cutEndSec - cutStartSec < 0.15) continue;
      const startFrame = Math.max(0, Math.round(cutStartSec * fps));
      const endFrame = Math.round(cutEndSec * fps);
      if (endFrame <= startFrame) continue;
      out.push({
        id: `cut-gap-${i + 1}-${startFrame}`,
        startFrame,
        endFrame,
        kind: "silence",
        reason: `字幕间静音停顿 ${(cutEndSec - cutStartSec).toFixed(2)}s（原始空白 ${gapSec.toFixed(2)}s）`,
        confidence: 0.78,
        selected: true,
        source: "caption-gap",
        createdAt: now,
      });
    }
  }
  return out;
}

/**
 * Open-source baseline silence / breath-gap detector using local FFmpeg silencedetect,
 * with caption-gap fallback when FFmpeg or an audio track is unavailable.
 */
export async function detectCutSuggestions(input: {
  resolved: ResolvedArtifact;
  project: VisualHyperProject;
  options?: SilenceDetectOptions;
}): Promise<SilenceDetectResult> {
  const noiseDb = input.options?.noiseDb ?? -38;
  const minDurationSec = Math.max(0.25, Math.min(10, input.options?.minDurationSec ?? 0.55));
  const padSec = Math.max(0, Math.min(0.4, input.options?.padSec ?? 0.12));
  const fps = Math.max(1, input.resolved.artifact.canvas?.fps ?? input.project.settings.fps ?? 30);
  const totalFrames = input.resolved.artifact.canvas?.durationFrames ?? Math.round((input.project.settings.durationMs / 1000) * fps);

  const media = await findPrimaryMediaFile(input.resolved, input.project);
  if (!media) {
    const fallback = detectCaptionGaps(input.resolved.artifact, input.project, minDurationSec, padSec);
    return {
      method: "caption-gap-fallback",
      sourceLabel: "字幕时间轴",
      suggestions: fallback,
      warning: "未找到本地音视频素材，已切换为字幕间隔检测。",
    };
  }

  try {
    const res = await runCommand(
      ffmpegExecutable(),
      [
        "-hide_banner",
        "-nostats",
        "-i",
        media.filePath,
        "-af",
        `silencedetect=noise=${noiseDb}dB:d=${minDurationSec.toFixed(2)}`,
        "-f",
        "null",
        "-",
      ],
      { cwd: input.resolved.engineProjectDir },
    );

    const log = `${res.stderr}\n${res.stdout}`;
    const startRegex = /silence_start:\s*([0-9.]+)/g;
    const endRegex = /silence_end:\s*([0-9.]+)\s*\|\s*silence_duration:\s*([0-9.]+)/g;
    const starts: number[] = [];
    const ends: Array<{ end: number; dur: number }> = [];
    let m: RegExpExecArray | null;
    while ((m = startRegex.exec(log)) !== null) starts.push(Number(m[1]));
    while ((m = endRegex.exec(log)) !== null) ends.push({ end: Number(m[1]), dur: Number(m[2]) });

    const now = new Date().toISOString();
    const suggestions: CutSuggestion[] = [];
    const count = Math.min(starts.length, ends.length);
    for (let i = 0; i < count; i += 1) {
      const rawStart = starts[i]!;
      const rawEnd = ends[i]!.end;
      const rawDur = ends[i]!.dur;
      // Preserve natural breathing room on both sides unless silence is at very start/end
      const cutStartSec = rawStart < 0.05 ? rawStart : rawStart + padSec;
      const cutEndSec = rawEnd - padSec;
      if (cutEndSec - cutStartSec < 0.15) continue;
      const startFrame = Math.max(0, Math.round(cutStartSec * fps));
      const endFrame = Math.min(totalFrames, Math.round(cutEndSec * fps));
      if (endFrame <= startFrame) continue;
      suggestions.push({
        id: `cut-sil-${i + 1}-${startFrame}`,
        startFrame,
        endFrame,
        kind: "silence",
        reason: `静音/长气口 ${(cutEndSec - cutStartSec).toFixed(2)}s（低于 ${noiseDb}dB · 原长 ${rawDur.toFixed(2)}s）`,
        confidence: rawDur >= 1.0 ? 0.94 : 0.85,
        selected: true,
        source: "local-audio",
        createdAt: now,
      });
    }

    if (suggestions.length > 0) {
      return { method: "ffmpeg-silencedetect", sourceLabel: media.label, suggestions };
    }
    const fallback = detectCaptionGaps(input.resolved.artifact, input.project, minDurationSec, padSec);
    return {
      method: fallback.length ? "caption-gap-fallback" : "ffmpeg-silencedetect",
      sourceLabel: media.label,
      suggestions: fallback,
      ...(fallback.length ? { warning: `音频轨在 ${noiseDb}dB 阈值下未检出超长静音，已补充字幕间隔建议。` } : {}),
    };
  } catch (error) {
    const fallback = detectCaptionGaps(input.resolved.artifact, input.project, minDurationSec, padSec);
    return {
      method: "caption-gap-fallback",
      sourceLabel: media.label,
      suggestions: fallback,
      warning: `本地 FFmpeg 静音扫描不可用（${error instanceof Error ? error.message : String(error)}），已使用字幕间隔检测。`,
    };
  }
}
