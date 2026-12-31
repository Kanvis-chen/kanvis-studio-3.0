// Kanvis Video Copyright (c) 2026 Kanvis Chen MIT License - https://opensource.org/licenses/MIT
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { copyFile, link, mkdir, realpath, stat, writeFile } from "node:fs/promises";
import path from "node:path";

import { DomainError, type Asset, type AssetRole } from "@visualhyper/core";
import { ffmpegExecutable, ffprobeExecutable, runCommand } from "@visualhyper/hyperframes-adapter";

import type { ArtifactStore } from "./artifact-store.js";
import { assertPathInside } from "./paths.js";
import type { ProjectStore } from "./project-store.js";

const LARGE_WAV_PROXY_BYTES = 40 * 1024 * 1024;

function computeFileSha256(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

function inferKindAndMime(filePath: string): { kind: "image" | "video" | "audio"; mimeType: string } {
  const ext = path.extname(filePath).toLowerCase();
  if ([".png", ".jpg", ".jpeg", ".webp", ".gif"].includes(ext)) {
    const mime = ext === ".png" ? "image/png" : ext === ".webp" ? "image/webp" : ext === ".gif" ? "image/gif" : "image/jpeg";
    return { kind: "image", mimeType: mime };
  }
  if ([".mp3", ".wav", ".m4a", ".aac", ".flac", ".ogg"].includes(ext)) {
    const mime = ext === ".wav" ? "audio/wav" : ext === ".mp3" ? "audio/mpeg" : ext === ".flac" ? "audio/flac" : ext === ".ogg" ? "audio/ogg" : "audio/mp4";
    return { kind: "audio", mimeType: mime };
  }
  const mime = ext === ".webm" ? "video/webm" : ext === ".mov" ? "video/quicktime" : "video/mp4";
  return { kind: "video", mimeType: mime };
}

function isSensitiveSystemPath(resolved: string): boolean {
  const norm = resolved.replace(/\\/g, "/").toLowerCase();
  return (
    norm.startsWith("c:/windows/")
    || norm.startsWith("/etc/")
    || norm.startsWith("/System/".toLowerCase())
    || norm.includes("/.ssh/")
  );
}

type ProbedMediaMeta = {
  width?: number | undefined;
  height?: number | undefined;
  fps?: number | undefined;
  durationMs?: number | undefined;
  codec?: string | undefined;
  hasAlpha?: boolean | undefined;
};

async function probeMediaMetadata(filePath: string, cwd: string): Promise<ProbedMediaMeta> {
  const res = await runCommand(
    ffprobeExecutable(),
    ["-v", "error", "-show_entries", "format=duration:stream=codec_type,codec_name,width,height,r_frame_rate,pix_fmt", "-of", "json", filePath],
    { cwd },
  ).catch(() => null);
  if (!res || res.exitCode !== 0) return {};
  try {
    const parsed = JSON.parse(res.stdout) as {
      format?: { duration?: string };
      streams?: Array<{ codec_type?: string; codec_name?: string; width?: number; height?: number; r_frame_rate?: string; pix_fmt?: string }>;
    };
    const streams = parsed.streams ?? [];
    const videoStream = streams.find((s) => s.codec_type === "video");
    const audioStream = streams.find((s) => s.codec_type === "audio");
    const durSec = Number(parsed.format?.duration);
    let fps: number | undefined;
    if (videoStream?.r_frame_rate && videoStream.r_frame_rate.includes("/")) {
      const [num, den] = videoStream.r_frame_rate.split("/").map(Number);
      if (num && den && den > 0) fps = Number((num / den).toFixed(3));
    }
    const pixFmt = String(videoStream?.pix_fmt ?? "").toLowerCase();
    const codec = videoStream?.codec_name ?? audioStream?.codec_name;
    const hasAlpha = Boolean(
      pixFmt.includes("yuva")
      || pixFmt.includes("rgba")
      || pixFmt.includes("argb")
      || pixFmt.includes("bgra")
      || codec === "qtrle",
    );
    return {
      ...(videoStream?.width ? { width: videoStream.width } : {}),
      ...(videoStream?.height ? { height: videoStream.height } : {}),
      ...(fps && fps > 0 && fps <= 240 ? { fps } : {}),
      ...(Number.isFinite(durSec) && durSec > 0 ? { durationMs: Math.round(durSec * 1_000) } : {}),
      ...(codec ? { codec } : {}),
      ...(hasAlpha ? { hasAlpha } : {}),
    };
  } catch {
    return {};
  }
}

export async function ingestLocalAsset(input: {
  projectDir: string;
  projectStore: ProjectStore;
  sourcePath: string;
  role: AssetRole;
  name?: string | undefined;
  allowBakedMedia?: boolean | undefined;
}): Promise<{ asset: Asset; deduplicated: boolean; proxyTranscoded: boolean }> {
  const resolvedSource = await realpath(path.resolve(input.sourcePath)).catch(() => "");
  if (!resolvedSource) {
    throw new DomainError("ASSET_SOURCE_NOT_FOUND", `源素材文件不存在：${input.sourcePath}`);
  }
  if (isSensitiveSystemPath(resolvedSource)) {
    throw new DomainError("ASSET_SOURCE_FORBIDDEN", "禁止导入系统敏感目录中的文件。");
  }
  const sourceStat = await stat(resolvedSource).catch(() => null);
  if (!sourceStat?.isFile()) {
    throw new DomainError("ASSET_SOURCE_INVALID", `源路径不是普通文件：${input.sourcePath}`);
  }

  const sha256 = await computeFileSha256(resolvedSource);
  const project = await input.projectStore.load();
  const existing = project.assets.find((a) => a.sha256 === sha256);
  if (existing) {
    return { asset: existing, deduplicated: true, proxyTranscoded: false };
  }

  const probed = await probeMediaMetadata(resolvedSource, input.projectDir);
  const ext = path.extname(resolvedSource).toLowerCase();
  const baseName = (input.name?.trim() || path.basename(resolvedSource)).slice(0, 140);
  const assetsDir = assertPathInside(input.projectDir, path.join(input.projectDir, "assets"));
  await mkdir(assetsDir, { recursive: true });

  const shortHash = sha256.slice(0, 12);
  const assetId = `asset-${input.role.replace(/[^a-z0-9]/g, "")}-${shortHash}`;
  let targetExt = ext || ".bin";
  let proxyTranscoded = false;
  let finalCodec = probed.codec;
  let finalHasAlpha = probed.hasAlpha;
  let targetAbs = assertPathInside(assetsDir, path.join(assetsDir, `${assetId}${targetExt}`));

  if (ext === ".mov" && probed.codec === "qtrle") {
    targetExt = ".webm";
    targetAbs = assertPathInside(assetsDir, path.join(assetsDir, `${assetId}.webm`));
    const conv = await runCommand(
      ffmpegExecutable(),
      ["-y", "-i", resolvedSource, "-c:v", "libvpx-vp9", "-pix_fmt", "yuva420p", "-b:v", "0", "-crf", "28", "-an", targetAbs],
      { cwd: input.projectDir },
    ).catch(() => null);
    if (conv && conv.exitCode === 0 && existsSync(targetAbs)) {
      proxyTranscoded = true;
      finalCodec = "vp9";
      finalHasAlpha = true;
    } else {
      targetExt = ext;
      targetAbs = assertPathInside(assetsDir, path.join(assetsDir, `${assetId}${targetExt}`));
    }
  } else if (ext === ".wav" && sourceStat.size > LARGE_WAV_PROXY_BYTES) {
    targetExt = ".m4a";
    targetAbs = assertPathInside(assetsDir, path.join(assetsDir, `${assetId}.m4a`));
    const conv = await runCommand(
      ffmpegExecutable(),
      ["-y", "-i", resolvedSource, "-vn", "-c:a", "aac", "-b:a", "192k", targetAbs],
      { cwd: input.projectDir },
    ).catch(() => null);
    if (conv && conv.exitCode === 0 && existsSync(targetAbs)) {
      proxyTranscoded = true;
      finalCodec = "aac";
    } else {
      targetExt = ext;
      targetAbs = assertPathInside(assetsDir, path.join(assetsDir, `${assetId}${targetExt}`));
    }
  }

  if (!proxyTranscoded && !existsSync(targetAbs)) {
    try {
      await link(resolvedSource, targetAbs);
    } catch {
      await copyFile(resolvedSource, targetAbs);
    }
  }

  const { kind, mimeType } = inferKindAndMime(targetAbs);
  const relativePath = `assets/${path.basename(targetAbs)}`;
  const asset: Asset = {
    id: assetId,
    kind,
    name: baseName,
    relativePath,
    mimeType,
    role: input.role,
    sha256,
    ...(probed.durationMs ? { durationMs: probed.durationMs } : {}),
    ...(probed.width ? { width: probed.width } : {}),
    ...(probed.height ? { height: probed.height } : {}),
    ...(probed.fps ? { fps: probed.fps } : {}),
    ...(finalCodec ? { codec: finalCodec } : {}),
    ...(finalHasAlpha !== undefined ? { hasAlpha: finalHasAlpha } : {}),
    ...(input.allowBakedMedia !== undefined ? { allowBakedMedia: input.allowBakedMedia } : {}),
  };

  await input.projectStore.addAsset({ asset });
  return { asset, deduplicated: false, proxyTranscoded };
}

export type PublishBundleRecord = {
  id: string;
  schemaVersion: "1.0";
  createdAt: string;
  projectDir: string;
  platforms: string[];
  title: string;
  body: string;
  tags: string;
  videoPath: string;
  portraitPath: string;
  landscapePath: string;
  checks: Array<{ platform: string; status: "ok" | "warning" | "error"; message: string }>;
};

export async function stagePublishBundle(input: {
  projectDir: string;
  projectStore: ProjectStore;
  artifactStore: ArtifactStore;
  videoPath?: string | undefined;
  outputIndex?: number | undefined;
  cover3x4AssetId?: string | undefined;
  cover4x3AssetId?: string | undefined;
  platforms: string[];
  title: string;
  body?: string | undefined;
  tags?: string[] | string | undefined;
}): Promise<{ bundleId: string; bundleFile: string; bundle: PublishBundleRecord }> {
  const project = await input.projectStore.load();
  const resolved = await input.artifactStore.load();

  let videoAbs = "";
  if (input.videoPath) {
    const candidate = path.isAbsolute(input.videoPath) ? input.videoPath : path.join(input.projectDir, input.videoPath);
    if (existsSync(candidate)) videoAbs = path.resolve(candidate);
  } else if (resolved && resolved.outputs.length > 0) {
    const idx = input.outputIndex ?? (resolved.outputs.length - 1);
    const chosen = resolved.outputs[Math.max(0, Math.min(resolved.outputs.length - 1, idx))];
    if (chosen && existsSync(chosen.absolutePath)) videoAbs = chosen.absolutePath;
  }
  if (!videoAbs) {
    throw new DomainError("PUBLISH_VIDEO_NOT_FOUND", "未找到可发布的导出视频文件，请先完成导出或指定有效的 videoPath。");
  }

  const resolveAssetAbs = (assetId: string | undefined, fallbackRole: AssetRole): string => {
    const item = assetId
      ? project.assets.find((a) => a.id === assetId)
      : project.assets.find((a) => a.role === fallbackRole);
    if (!item) return "";
    const abs = assertPathInside(input.projectDir, path.join(input.projectDir, item.relativePath));
    return existsSync(abs) ? abs : "";
  };

  const portraitPath = resolveAssetAbs(input.cover3x4AssetId, "cover_3x4");
  const landscapePath = resolveAssetAbs(input.cover4x3AssetId, "cover_4x3");

  const checks: PublishBundleRecord["checks"] = [];
  const normPlatforms = input.platforms.map((p) => p.trim().toLowerCase()).filter(Boolean);
  const canvas = resolved?.artifact.canvas;
  const isPortraitCanvas = Boolean(canvas && canvas.height > canvas.width);

  for (const plat of normPlatforms) {
    if (plat === "xiaohongshu" || plat === "xhs" || plat === "小红书") {
      if (!portraitPath) {
        throw new DomainError("PUBLISH_COVER_3X4_REQUIRED", "小红书发布包必须提供 3:4 竖版封面（cover_3x4 / cover3x4AssetId）。");
      }
      checks.push({ platform: plat, status: "ok", message: "已匹配 3:4 竖版封面。" });
    } else if (plat === "douyin" || plat === "抖音") {
      if (canvas && !isPortraitCanvas) {
        checks.push({ platform: plat, status: "warning", message: `当前画布为 ${canvas.width}x${canvas.height}（非 9:16 竖屏），抖音推荐 9:16 成片。` });
      } else {
        checks.push({ platform: plat, status: "ok", message: "画幅符合抖音推荐规范。" });
      }
    } else if (plat === "bilibili" || plat === "b站") {
      checks.push(landscapePath
        ? { platform: plat, status: "ok", message: "已匹配 4:3 横版封面。" }
        : { platform: plat, status: "warning", message: "未提供 4:3 横版封面（cover_4x3），B 站建议补充横版封面。" });
    } else {
      checks.push({ platform: plat, status: "ok", message: "已通过基础素材校验。" });
    }
  }

  const tagsStr = Array.isArray(input.tags)
    ? input.tags.map((t) => t.trim()).filter(Boolean).join(" ")
    : String(input.tags ?? "").trim();

  const bundleId = `bundle-${Date.now().toString(36)}-${randomUUID().slice(0, 6)}`;
  const bundle: PublishBundleRecord = {
    id: bundleId,
    schemaVersion: "1.0",
    createdAt: new Date().toISOString(),
    projectDir: input.projectDir,
    platforms: normPlatforms,
    title: input.title.trim(),
    body: String(input.body ?? "").trim(),
    tags: tagsStr,
    videoPath: videoAbs,
    portraitPath,
    landscapePath,
    checks,
  };

  const bundlesDir = assertPathInside(input.projectDir, path.join(input.projectDir, ".visualhyper", "publish-bundles"));
  await mkdir(bundlesDir, { recursive: true });
  const bundleFile = assertPathInside(bundlesDir, path.join(bundlesDir, `${bundleId}.json`));
  await writeFile(bundleFile, `${JSON.stringify(bundle, null, 2)}\n`, "utf8");

  return { bundleId, bundleFile, bundle };
}
