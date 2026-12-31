// Kanvis Studio · 双比例封面 (3:4 / 4:3) 自动识别、生成与内容矩阵一键投递模块
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { ffmpegExecutable, ffprobeExecutable, runCommand } from "@visualhyper/hyperframes-adapter";
import { z } from "zod";

import { callRelayChatJson, getPublicAIRelayConfig } from "./ai-relay.js";
import type { OmniServices } from "./omni-director.js";
import { assertPathInside } from "./paths.js";

export type CoverRatio = "3:4" | "4:3";
export type CoverTheme = "white" | "dark" | "blue" | "gold";

export interface CoverAssetRecord {
  ratio: CoverRatio;
  relativePath: string;
  absolutePath: string;
  fileName: string;
  width: number;
  height: number;
  source: "skill" | "generated" | "uploaded";
  updatedAt: string;
  previewUrl: string;
}

export interface ProjectCoversManifest {
  schemaVersion: "1";
  title: string;
  highlight: string;
  badge?: string;
  theme?: CoverTheme;
  timeSec?: number;
  portrait3x4?: {
    relativePath: string;
    source: "skill" | "generated" | "uploaded";
    updatedAt: string;
  };
  landscape4x3?: {
    relativePath: string;
    source: "skill" | "generated" | "uploaded";
    updatedAt: string;
  };
  updatedAt: string;
}

export interface ProjectCoversState {
  portrait3x4: CoverAssetRecord | null;
  landscape4x3: CoverAssetRecord | null;
  title: string;
  highlight: string;
  matrix: {
    detected: boolean;
    running: boolean;
    inboxDir: string | null;
    exePath: string | null;
  };
  updatedAt: string;
}

const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp"]);
const RE_3X4 = /(?:3x4|3_4|3-4|竖版.*封面|封面.*竖版|portrait.*cover|cover.*portrait)/i;
const RE_4X3 = /(?:4x3|4_3|4-3|横版.*封面|封面.*横版|landscape.*cover|cover.*landscape)/i;
const MATRIX_PORT = 18200;

function manifestFileFor(projectDir: string): string {
  return assertPathInside(projectDir, path.join(projectDir, ".visualhyper", "covers.json"));
}

function escapeHtml(s: string): string {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
}

function toRelPosix(projectDir: string, absPath: string): string {
  return path.relative(projectDir, absPath).split(path.sep).join("/");
}

function findBrowserExecutable(): string | null {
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

export function resolveMatrixPaths(): { detected: boolean; inboxDir: string | null; exePath: string | null } {
  const explicitInbox = process.env.KANVIS_MATRIX_INBOX_DIR?.trim();
  if (explicitInbox) {
    const resolved = path.resolve(explicitInbox);
    return { detected: true, inboxDir: resolved, exePath: null };
  }
  const seeds = [
    process.cwd(),
    path.resolve(process.cwd(), ".."),
    path.resolve(process.cwd(), "..", ".."),
    "E:\\IP项目\\kanvis商业系统\\05_技能工具层_skills\\04_内部工具",
  ];
  for (const seed of seeds) {
    let cur = path.resolve(seed);
    for (let depth = 0; depth < 6; depth += 1) {
      const matrixRoot = path.join(cur, "内容矩阵发布系统");
      const dataDir = path.join(matrixRoot, "data");
      const exeCandidate = path.join(matrixRoot, "发布", "最新版", "win-unpacked", "Kanvis 内容矩阵.exe");
      if (existsSync(dataDir) || existsSync(exeCandidate)) {
        return {
          detected: true,
          inboxDir: path.join(dataDir, "drafts_inbox"),
          exePath: existsSync(exeCandidate) ? exeCandidate : null,
        };
      }
      const nestedMatrix = path.join(cur, "05_技能工具层_skills", "04_内部工具", "内容矩阵发布系统");
      if (existsSync(path.join(nestedMatrix, "data"))) {
        const nestedExe = path.join(nestedMatrix, "发布", "最新版", "win-unpacked", "Kanvis 内容矩阵.exe");
        return {
          detected: true,
          inboxDir: path.join(nestedMatrix, "data", "drafts_inbox"),
          exePath: existsSync(nestedExe) ? nestedExe : null,
        };
      }
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }
  return { detected: false, inboxDir: null, exePath: null };
}

export function probeMatrixRunning(): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host: "127.0.0.1", port: MATRIX_PORT });
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      try { sock.destroy(); } catch { /* ignore */ }
      resolve(ok);
    };
    sock.setTimeout(600);
    sock.once("connect", () => finish(true));
    sock.once("timeout", () => finish(false));
    sock.once("error", () => finish(false));
  });
}

async function readManifest(projectDir: string): Promise<ProjectCoversManifest | null> {
  try {
    const raw = await readFile(manifestFileFor(projectDir), "utf8");
    const parsed = JSON.parse(raw) as ProjectCoversManifest;
    if (parsed && parsed.schemaVersion === "1") return parsed;
    return null;
  } catch {
    return null;
  }
}

async function writeManifest(projectDir: string, manifest: ProjectCoversManifest): Promise<void> {
  const file = manifestFileFor(projectDir);
  await mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temp, `${JSON.stringify(manifest, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
  try {
    await rename(temp, file);
  } catch (err) {
    await unlink(temp).catch(() => undefined);
    throw err;
  }
}

async function scanDirectoryForCovers(projectDir: string): Promise<{ portrait3x4: string | null; landscape4x3: string | null }> {
  const searchDirs = [
    path.join(projectDir, "covers"),
    path.join(projectDir, "outputs"),
    projectDir,
  ];
  const deliverablesDir = path.join(projectDir, "deliverables");
  if (existsSync(deliverablesDir)) {
    const subs = await readdir(deliverablesDir, { withFileTypes: true }).catch(() => []);
    for (const sub of subs.filter((e) => e.isDirectory()).slice(-4).reverse()) {
      searchDirs.push(path.join(deliverablesDir, sub.name));
    }
  }

  let portrait3x4: string | null = null;
  let landscape4x3: string | null = null;

  for (const dir of searchDirs) {
    if (!existsSync(dir)) continue;
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const ext = path.extname(entry.name).toLowerCase();
      if (!IMAGE_EXTS.has(ext) || entry.name.startsWith("_")) continue;
      const abs = path.join(dir, entry.name);
      if (!portrait3x4 && RE_3X4.test(entry.name)) {
        portrait3x4 = abs;
      } else if (!landscape4x3 && RE_4X3.test(entry.name)) {
        landscape4x3 = abs;
      }
      if (portrait3x4 && landscape4x3) return { portrait3x4, landscape4x3 };
    }
  }
  return { portrait3x4, landscape4x3 };
}

function buildCoverRecord(
  projectDir: string,
  ratio: CoverRatio,
  absPath: string,
  source: "skill" | "generated" | "uploaded",
  mtimeMs: number,
): CoverAssetRecord {
  const rel = toRelPosix(projectDir, absPath);
  return {
    ratio,
    relativePath: rel,
    absolutePath: absPath,
    fileName: path.basename(absPath),
    width: ratio === "3:4" ? 1080 : 1440,
    height: ratio === "3:4" ? 1440 : 1080,
    source,
    updatedAt: new Date(mtimeMs).toISOString(),
    previewUrl: `/api/covers/file?ratio=${encodeURIComponent(ratio)}&v=${Math.round(mtimeMs)}`,
  };
}

export async function discoverProjectCovers(projectDir: string, fallbackTitle = ""): Promise<ProjectCoversState> {
  const manifest = await readManifest(projectDir);
  const scanned = await scanDirectoryForCovers(projectDir);

  const resolveEntry = async (
    ratio: CoverRatio,
    manifestItem: ProjectCoversManifest["portrait3x4"] | undefined,
    scannedAbs: string | null,
  ): Promise<CoverAssetRecord | null> => {
    if (manifestItem?.relativePath) {
      try {
        const abs = assertPathInside(projectDir, path.join(projectDir, manifestItem.relativePath));
        const st = await stat(abs);
        if (st.isFile()) {
          return buildCoverRecord(projectDir, ratio, abs, manifestItem.source, st.mtimeMs);
        }
      } catch {
        // fallback to scanned
      }
    }
    if (scannedAbs) {
      try {
        const abs = assertPathInside(projectDir, scannedAbs);
        const st = await stat(abs);
        if (st.isFile()) {
          return buildCoverRecord(projectDir, ratio, abs, "skill", st.mtimeMs);
        }
      } catch {
        return null;
      }
    }
    return null;
  };

  const [portrait3x4, landscape4x3, matrixRunning] = await Promise.all([
    resolveEntry("3:4", manifest?.portrait3x4, scanned.portrait3x4),
    resolveEntry("4:3", manifest?.landscape4x3, scanned.landscape4x3),
    probeMatrixRunning(),
  ]);
  const matrixPaths = resolveMatrixPaths();

  return {
    portrait3x4,
    landscape4x3,
    title: manifest?.title || fallbackTitle || path.basename(projectDir),
    highlight: manifest?.highlight || "实操全流程开源",
    matrix: {
      detected: matrixPaths.detected,
      running: matrixRunning,
      inboxDir: matrixPaths.inboxDir,
      exePath: matrixPaths.exePath,
    },
    updatedAt: manifest?.updatedAt || new Date().toISOString(),
  };
}

export async function saveManualCover(
  projectDir: string,
  ratio: CoverRatio,
  originalName: string,
  bytes: Buffer,
): Promise<ProjectCoversState> {
  const extRaw = path.extname(originalName).toLowerCase();
  const ext = IMAGE_EXTS.has(extRaw) ? extRaw : ".png";
  const coversDir = assertPathInside(projectDir, path.join(projectDir, "covers"));
  await mkdir(coversDir, { recursive: true });
  const fileName = ratio === "3:4" ? `封面_竖版_3x4${ext}` : `封面_横版_4x3${ext}`;
  const targetAbs = assertPathInside(coversDir, path.join(coversDir, fileName));
  await writeFile(targetAbs, bytes);

  const prev = await readManifest(projectDir);
  const now = new Date().toISOString();
  const entry = { relativePath: `covers/${fileName}`, source: "uploaded" as const, updatedAt: now };
  const nextManifest: ProjectCoversManifest = {
    schemaVersion: "1",
    title: prev?.title || path.basename(projectDir),
    highlight: prev?.highlight || "实操全流程开源",
    ...(prev?.portrait3x4 ? { portrait3x4: prev.portrait3x4 } : {}),
    ...(prev?.landscape4x3 ? { landscape4x3: prev.landscape4x3 } : {}),
    ...(ratio === "3:4" ? { portrait3x4: entry } : { landscape4x3: entry }),
    updatedAt: now,
  };
  await writeManifest(projectDir, nextManifest);
  return discoverProjectCovers(projectDir);
}

async function resolveBestVideoPath(services: OmniServices): Promise<string | null> {
  const resolved = await services.artifacts.load();
  if (resolved) {
    const videoOut = resolved.outputs.find((o) => o.kind === "video");
    if (videoOut && existsSync(videoOut.absolutePath)) return videoOut.absolutePath;
  }
  const project = await services.store.load().catch(() => null);
  if (project) {
    const vidAsset = project.assets.find((a) => a.kind === "video");
    if (vidAsset) {
      const abs = path.join(services.projectDir, vidAsset.relativePath);
      if (existsSync(abs)) return abs;
    }
  }
  return null;
}

async function extractPosterFrame(projectDir: string, videoPath: string | null, timeSec?: number): Promise<string | null> {
  const coversDir = assertPathInside(projectDir, path.join(projectDir, "covers"));
  await mkdir(coversDir, { recursive: true });
  const outJpg = assertPathInside(coversDir, path.join(coversDir, "_frame_src.jpg"));

  if (videoPath && existsSync(videoPath)) {
    let seekSec = timeSec;
    if (seekSec === undefined) {
      const probe = await runCommand(ffprobeExecutable(), ["-v", "error", "-show_entries", "format=duration", "-of", "json", videoPath], { cwd: projectDir }).catch(() => null);
      const dur = probe?.exitCode === 0 ? Number(JSON.parse(probe.stdout || "{}").format?.duration) : 10;
      seekSec = Number.isFinite(dur) && dur > 2 ? Math.min(4.0, Math.max(0.8, dur * 0.12)) : 1.0;
    }
    const r = await runCommand(
      ffmpegExecutable(),
      ["-y", "-ss", seekSec.toFixed(2), "-i", videoPath, "-frames:v", "1", "-q:v", "2", outJpg],
      { cwd: projectDir },
    ).catch(() => null);
    if (r && r.exitCode === 0 && existsSync(outJpg)) return outJpg;
  }

  const mediaDir = path.join(projectDir, "media");
  if (existsSync(mediaDir)) {
    const entries = await readdir(mediaDir).catch(() => []);
    const img = entries.find((f) => IMAGE_EXTS.has(path.extname(f).toLowerCase()));
    if (img) return path.join(mediaDir, img);
  }
  return null;
}

function buildCoverHtml(opts: {
  ratio: CoverRatio;
  line1: string;
  highlight: string;
  badge: string;
  theme: CoverTheme;
  imageDataUri: string | null;
}): string {
  const is3x4 = opts.ratio === "3:4";
  const W = is3x4 ? 1080 : 1440;
  const H = is3x4 ? 1440 : 1080;
  const padX = is3x4 ? 54 : 58;
  const topPad = is3x4 ? 64 : 46;
  const titleSize = is3x4 ? 92 : 84;
  const redSize = is3x4 ? 84 : 76;
  const cardTop = is3x4 ? 468 : 378;
  const cardH = H - cardTop - (is3x4 ? 52 : 46);

  const palette = opts.theme === "dark"
    ? {
        bg: "linear-gradient(155deg, #0b0d14 0%, #151926 55%, #0f172a 100%)",
        badgeBg: "rgba(250, 204, 21, 0.18)",
        badgeFg: "#fde047",
        line1: "#f8fafc",
        accent: "#facc15",
        cardShadow: "0 24px 64px rgba(0, 0, 0, 0.58)",
      }
    : opts.theme === "blue"
      ? {
          bg: "linear-gradient(145deg, #09142b 0%, #112a5c 52%, #0c1f3d 100%)",
          badgeBg: "rgba(56, 189, 248, 0.22)",
          badgeFg: "#bae6fd",
          line1: "#ffffff",
          accent: "#38bdf8",
          cardShadow: "0 24px 64px rgba(2, 6, 23, 0.55)",
        }
      : opts.theme === "gold"
        ? {
            bg: "linear-gradient(155deg, #14110b 0%, #261d10 52%, #0f0d09 100%)",
            badgeBg: "rgba(245, 158, 11, 0.24)",
            badgeFg: "#fde68a",
            line1: "#fefce8",
            accent: "#f59e0b",
            cardShadow: "0 24px 64px rgba(0, 0, 0, 0.62)",
          }
        : {
            bg: "#ffffff",
            badgeBg: "#11141b",
            badgeFg: "#f8fafc",
            line1: "#0f172a",
            accent: "#c81e1e",
            cardShadow: "0 24px 60px rgba(15, 23, 42, 0.22)",
          };

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    html, body { width: ${W}px; height: ${H}px; overflow: hidden; background: ${palette.bg}; font-family: "Microsoft YaHei UI", "PingFang SC", "Noto Sans SC", sans-serif; }
    .canvas { position: relative; width: ${W}px; height: ${H}px; background: ${palette.bg}; overflow: hidden; }
    .title-block { position: absolute; left: ${padX}px; right: ${padX}px; top: ${topPad}px; display: flex; flex-direction: column; gap: 12px; }
    .badge { align-self: flex-start; padding: 6px 16px; border-radius: 999px; background: ${palette.badgeBg}; color: ${palette.badgeFg}; font-size: 24px; font-weight: 700; letter-spacing: 0.04em; }
    .line1 { font-size: ${titleSize}px; font-weight: 900; line-height: 1.12; color: ${palette.line1}; letter-spacing: -0.02em; word-break: break-word; }
    .red-line { font-size: ${redSize}px; font-weight: 900; line-height: 1.14; color: ${palette.accent}; letter-spacing: -0.02em; word-break: break-word; }
    .photo-card {
      position: absolute; left: ${padX}px; right: ${padX}px; top: ${cardTop}px; height: ${cardH}px;
      border-radius: 36px; overflow: hidden;
      background: linear-gradient(135deg, #0f172a 0%, #1e293b 52%, #0b132b 100%);
      box-shadow: ${palette.cardShadow};
    }
    .photo-img { width: 100%; height: 100%; object-fit: cover; object-position: 50% 24%; display: block; }
    .glass-pill {
      position: absolute; right: 26px; bottom: 26px;
      padding: 14px 24px; border-radius: 999px;
      background: rgba(255, 255, 255, 0.88); backdrop-filter: blur(14px);
      color: #0f172a; font-size: 26px; font-weight: 800;
      box-shadow: 0 10px 28px rgba(0, 0, 0, 0.24);
      border: 1px solid rgba(255, 255, 255, 0.9);
    }
    .left-chip {
      position: absolute; left: 26px; bottom: 26px;
      padding: 12px 22px; border-radius: 18px;
      background: rgba(15, 23, 42, 0.82); backdrop-filter: blur(12px);
      color: #f8fafc; font-size: 24px; font-weight: 700;
      border: 1px solid rgba(255, 255, 255, 0.18);
    }
  </style>
</head>
<body>
  <div class="canvas">
    <div class="title-block">
      <div class="badge">${escapeHtml(opts.badge)}</div>
      <div class="line1">${escapeHtml(opts.line1)}</div>
      <div class="red-line">${escapeHtml(opts.highlight)}</div>
    </div>
    <div class="photo-card">
      ${opts.imageDataUri ? `<img class="photo-img" src="${opts.imageDataUri}" alt="cover" />` : ""}
      <div class="left-chip">Kanvis AI 实战</div>
      <div class="glass-pill">${is3x4 ? "3:4 竖版封面" : "4:3 横版封面"}</div>
    </div>
  </div>
</body>
</html>`;
}

async function renderCoverViaBrowser(
  browserBin: string,
  htmlDoc: string,
  width: number,
  height: number,
  outPng: string,
  cwd: string,
): Promise<boolean> {
  const tmpDir = path.join(os.tmpdir(), `kanvis-cover-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
  const profDir = path.join(tmpDir, "profile");
  const htmlFile = path.join(tmpDir, "cover.html");
  const rawShot = path.join(tmpDir, "raw.png");
  await mkdir(profDir, { recursive: true });
  try {
    await writeFile(htmlFile, htmlDoc, "utf8");
    const shotSignal = AbortSignal.timeout(12_000);
    const r = await runCommand(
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
        `--user-data-dir=${profDir}`,
        "--no-first-run",
        "--no-default-browser-check",
        "--force-device-scale-factor=1",
        `--window-size=${width},${height + 120}`,
        `--screenshot=${rawShot}`,
        pathToFileURL(htmlFile).href,
      ],
      { cwd, signal: shotSignal },
    );
    if (r.exitCode !== 0 || !existsSync(rawShot)) return false;
    const crop = await runCommand(
      ffmpegExecutable(),
      ["-y", "-i", rawShot, "-vf", `crop=${width}:${height}:0:0`, outPng],
      { cwd },
    ).catch(() => null);
    if (crop && crop.exitCode === 0 && existsSync(outPng)) return true;
    const rawBuf = await readFile(rawShot);
    await writeFile(outPng, rawBuf);
    return true;
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function renderCoverFallbackFfmpeg(
  frameJpg: string | null,
  width: number,
  height: number,
  outPng: string,
  cwd: string,
): Promise<void> {
  if (frameJpg && existsSync(frameJpg)) {
    const r = await runCommand(
      ffmpegExecutable(),
      ["-y", "-i", frameJpg, "-vf", `scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height}`, outPng],
      { cwd },
    );
    if (r.exitCode === 0 && existsSync(outPng)) return;
  }
  await runCommand(
    ffmpegExecutable(),
    ["-y", "-f", "lavfi", "-i", `color=c=#11141b:s=${width}x${height}:d=1`, "-frames:v", "1", outPng],
    { cwd },
  );
}

export async function generateDualCovers(
  services: OmniServices,
  options: {
    title?: string | undefined;
    highlight?: string | undefined;
    timeSec?: number | undefined;
    badge?: string | undefined;
    theme?: CoverTheme | undefined;
  } = {},
): Promise<ProjectCoversState> {
  const project = await services.store.load().catch(() => null);
  const prev = await readManifest(services.projectDir);
  const rawTitle = options.title?.trim()
    || prev?.title
    || project?.metadata?.title
    || path.basename(services.projectDir);
  const cleanTitle = rawTitle.replace(/^官方示例_/, "").slice(0, 18);
  const highlight = options.highlight?.trim()
    || prev?.highlight
    || (project?.captions?.[0]?.text ? project.captions[0].text.slice(0, 14) : "一条龙全自动出片");
  const badge = options.badge?.trim() || prev?.badge || "AI 实战拆解";
  const theme: CoverTheme = options.theme ?? prev?.theme ?? "white";
  const timeSec = options.timeSec !== undefined ? options.timeSec : prev?.timeSec;

  const videoPath = await resolveBestVideoPath(services);
  const framePath = await extractPosterFrame(services.projectDir, videoPath, timeSec);
  let imageDataUri: string | null = null;
  if (framePath && existsSync(framePath)) {
    const buf = await readFile(framePath);
    const mime = path.extname(framePath).toLowerCase() === ".png" ? "image/png" : "image/jpeg";
    imageDataUri = `data:${mime};base64,${buf.toString("base64")}`;
  }

  const coversDir = assertPathInside(services.projectDir, path.join(services.projectDir, "covers"));
  await mkdir(coversDir, { recursive: true });
  const out3x4 = assertPathInside(coversDir, path.join(coversDir, "封面_竖版_3x4.png"));
  const out4x3 = assertPathInside(coversDir, path.join(coversDir, "封面_横版_4x3.png"));

  const browserBin = findBrowserExecutable();
  const renderOne = async (ratio: CoverRatio, outFile: string) => {
    const w = ratio === "3:4" ? 1080 : 1440;
    const h = ratio === "3:4" ? 1440 : 1080;
    if (browserBin) {
      const htmlDoc = buildCoverHtml({ ratio, line1: cleanTitle, highlight, badge, theme, imageDataUri });
      const ok = await renderCoverViaBrowser(browserBin, htmlDoc, w, h, outFile, services.projectDir).catch(() => false);
      if (ok) return;
    }
    await renderCoverFallbackFfmpeg(framePath, w, h, outFile, services.projectDir);
  };

  await Promise.all([
    renderOne("3:4", out3x4),
    renderOne("4:3", out4x3),
  ]);

  const now = new Date().toISOString();
  await writeManifest(services.projectDir, {
    schemaVersion: "1",
    title: cleanTitle,
    highlight,
    badge,
    theme,
    ...(timeSec !== undefined ? { timeSec } : {}),
    portrait3x4: { relativePath: "covers/封面_竖版_3x4.png", source: "generated", updatedAt: now },
    landscape4x3: { relativePath: "covers/封面_横版_4x3.png", source: "generated", updatedAt: now },
    updatedAt: now,
  });

  services.notify("covers", { updatedAt: now });
  return discoverProjectCovers(services.projectDir, cleanTitle);
}

const aiCoverPlanSchema = z.object({
  title: z.string().min(1).max(24).optional(),
  highlight: z.string().min(1).max(24).optional(),
  badge: z.string().min(1).max(16).optional(),
  theme: z.enum(["white", "dark", "blue", "gold"]).optional(),
  timeSec: z.number().nonnegative().max(7200).optional(),
  reply: z.string().min(1).max(400),
});

function parseLocalCoverInstruction(
  instruction: string,
  prev: ProjectCoversManifest | null,
): {
  title?: string | undefined;
  highlight?: string | undefined;
  badge?: string | undefined;
  theme?: CoverTheme | undefined;
  timeSec?: number | undefined;
  summary: string[];
} {
  const text = instruction.trim();
  const out: {
    title?: string | undefined;
    highlight?: string | undefined;
    badge?: string | undefined;
    theme?: CoverTheme | undefined;
    timeSec?: number | undefined;
    summary: string[];
  } = { summary: [] };

  // 1) 主题配色识别
  if (/暗黑|黑金|黑底|深色|夜景/.test(text)) {
    out.theme = /金/.test(text) ? "gold" : "dark";
    out.summary.push(`切换为${out.theme === "gold" ? "黑金" : "暗黑"}配色`);
  } else if (/科技蓝|蓝底|蓝金|极光蓝/.test(text)) {
    out.theme = "blue";
    out.summary.push("切换为科技蓝配色");
  } else if (/白底|浅色|亮色|红黑/.test(text)) {
    out.theme = "white";
    out.summary.push("切换为白底红黑撞色");
  }

  // 2) 时间点 / 抽帧识别（如 "第12秒" / "12.5s" / "1:05" / "换一帧"）
  const mmss = text.match(/(\d{1,2})\s*[:：]\s*(\d{1,2})/);
  const secMatch = text.match(/(?:第\s*)?(\d+(?:\.\d+)?)\s*(?:秒|s\b)/i);
  if (mmss?.[1] && mmss?.[2]) {
    out.timeSec = Number(mmss[1]) * 60 + Number(mmss[2]);
    out.summary.push(`底图抽帧定位到 ${mmss[1]}:${mmss[2].padStart(2, "0")}`);
  } else if (secMatch?.[1]) {
    out.timeSec = Number(secMatch[1]);
    out.summary.push(`底图抽帧定位到第 ${out.timeSec}s`);
  } else if (/换一?帧|换张图|换底图|换画面|下一帧/.test(text)) {
    const baseSec = prev?.timeSec ?? 2.0;
    out.timeSec = Number((baseSec + 6.5).toFixed(1));
    out.summary.push(`自动切换至第 ${out.timeSec}s 新视频帧`);
  }

  // 3) 显式主标题 / 强调句 / 角标识别
  const cleanVal = (s: string) => s.replace(/^[「『"“'【\s]+|[」』"”'】\s。！!，,]+$/g, "").trim();
  const titleMatch = text.match(/(?:主标题|标题|大字)(?:改成|改为|换成|设为|写|是|[:：])\s*([^\n，,；;]+)/);
  if (titleMatch?.[1]) {
    out.title = cleanVal(titleMatch[1]).slice(0, 18);
    out.summary.push(`主标题 →「${out.title}」`);
  }
  const hiMatch = text.match(/(?:强调句|红字|副标题|黄字|第二行)(?:改成|改为|换成|设为|写|是|[:：])\s*([^\n，,；;]+)/);
  if (hiMatch?.[1]) {
    out.highlight = cleanVal(hiMatch[1]).slice(0, 16);
    out.summary.push(`强调句 →「${out.highlight}」`);
  }
  const badgeMatch = text.match(/(?:角标|标签|顶标)(?:改成|改为|换成|设为|写|是|[:：])\s*([^\n，,；;]+)/);
  if (badgeMatch?.[1]) {
    out.badge = cleanVal(badgeMatch[1]).slice(0, 12);
    out.summary.push(`顶标 →「${out.badge}」`);
  }

  // 4) 若用户直接用「主标题 / 强调句」或两行纯文案，直接套用
  if (!out.title && !out.highlight) {
    const lines = text.split(/\r?\n|\s*\/\s*/).map((l) => cleanVal(l)).filter(Boolean);
    if (lines.length === 2 && lines[0]!.length <= 18 && lines[1]!.length <= 18) {
      out.title = lines[0];
      out.highlight = lines[1];
      out.summary.push(`主标题 →「${out.title}」`, `强调句 →「${out.highlight}」`);
    } else if (out.summary.length === 0 && text.length >= 2 && text.length <= 18 && !/怎么|为什么|帮我|参考/.test(text)) {
      out.title = cleanVal(text);
      out.summary.push(`主标题 →「${out.title}」`);
    }
  }

  return out;
}

export async function aiEditDualCovers(
  services: OmniServices,
  options: {
    instruction: string;
    refImagePath?: string | undefined;
    title?: string | undefined;
    highlight?: string | undefined;
    badge?: string | undefined;
    timeSec?: number | undefined;
  },
): Promise<{
  ok: boolean;
  needsTopup?: boolean;
  needsConfig?: boolean;
  reply: string;
  covers?: ProjectCoversState;
  applied: string[];
}> {
  const instruction = String(options.instruction || "").trim();
  const prev = await readManifest(services.projectDir);
  const project = await services.store.load().catch(() => null);
  const local = parseLocalCoverInstruction(instruction, prev);

  let nextTitle = options.title?.trim() || local.title;
  let nextHighlight = options.highlight?.trim() || local.highlight;
  let nextBadge = options.badge?.trim() || local.badge;
  let nextTheme: CoverTheme | undefined = local.theme;
  let nextTimeSec = options.timeSec !== undefined ? options.timeSec : local.timeSec;
  let aiReply = "";

  const relayCfg = await getPublicAIRelayConfig().catch(() => ({ hasApiKey: false }));
  if (relayCfg.hasApiKey && instruction) {
    const captionSample = (project?.captions ?? []).slice(0, 16).map((c) => c.text).join(" ");
    const aiRes = await callRelayChatJson({
      systemPrompt:
        "你是爆款短视频封面主编。根据用户对 3:4 与 4:3 双比例封面的修改指令，输出精炼的封面配置 JSON：" +
        "{ title?: 4-14字主标题, highlight?: 4-12字强调句, badge?: 2-8字顶标, theme?: 'white'|'dark'|'blue'|'gold', timeSec?: 抽帧秒数, reply: 一句中文确认说明 }。" +
        "没要求改的字段可省略；白底红黑撞色用 white，暗黑风用 dark，黑金用 gold，科技蓝用 blue。只输出纯 JSON。",
      userPayload: {
        instruction,
        hasRefImage: Boolean(options.refImagePath),
        currentCover: {
          title: prev?.title || project?.metadata?.title || "",
          highlight: prev?.highlight || "",
          badge: prev?.badge || "AI 实战拆解",
          theme: prev?.theme || "white",
          timeSec: prev?.timeSec,
        },
        transcriptSnippet: captionSample.slice(0, 600),
      },
      schema: aiCoverPlanSchema,
      temperature: 0.35,
      timeoutMs: 25_000,
    }).catch(() => null);

    if (aiRes && !aiRes.ok) {
      if (aiRes.needsTopup || aiRes.needsConfig) {
        return {
          ok: false,
          ...(aiRes.needsTopup ? { needsTopup: true } : {}),
          ...(aiRes.needsConfig ? { needsConfig: true } : {}),
          reply: aiRes.message,
          applied: [],
        };
      }
    }

    if (aiRes && aiRes.ok) {
      if (aiRes.data.title) nextTitle = aiRes.data.title;
      if (aiRes.data.highlight) nextHighlight = aiRes.data.highlight;
      if (aiRes.data.badge) nextBadge = aiRes.data.badge;
      if (aiRes.data.theme) nextTheme = aiRes.data.theme;
      if (aiRes.data.timeSec !== undefined) nextTimeSec = aiRes.data.timeSec;
      aiReply = aiRes.data.reply;
    }
  } else if (!relayCfg.hasApiKey && local.summary.length === 0) {
    return {
      ok: false,
      needsConfig: true,
      reply: "尚未连接 MaxAPI 或配置 AI 模型接口，请先登录后再使用 AI 改封面。",
      applied: [],
    };
  }

  const covers = await generateDualCovers(services, {
    title: nextTitle,
    highlight: nextHighlight,
    badge: nextBadge,
    theme: nextTheme,
    timeSec: nextTimeSec,
  });

  const applied = [
    ...local.summary,
    ...(options.refImagePath ? [`已记录参考图：${path.basename(options.refImagePath)}`] : []),
    "已重新渲染 3:4 (1080×1440) 与 4:3 (1440×1080) 双封面",
  ];
  const reply = aiReply
    ? `${aiReply}\n已实时刷新左侧导出弹窗中的 3:4 与 4:3 双封面预览！`
    : `已按你的要求重渲双比例封面（主标题「${covers.title}」/ 强调句「${covers.highlight}」），左侧导出窗口已实时刷新！`;

  return { ok: true, reply, covers, applied };
}

export async function sendPackageToMatrix(
  services: OmniServices,
  options: {
    title?: string | undefined;
    body?: string | undefined;
    tags?: string[] | undefined;
    autoGenerateCovers?: boolean | undefined;
  } = {},
): Promise<{
  ok: boolean;
  draftId: string;
  inboxFile: string;
  matrixRunning: boolean;
  matrixExePath: string | null;
  videoPath: string;
  cover3x4Path: string;
  cover4x3Path: string;
  message: string;
}> {
  const matrixPaths = resolveMatrixPaths();
  if (!matrixPaths.inboxDir) {
    throw new Error("未在本机找到「内容矩阵发布系统」目录，请确认它与剪辑工作台位于同一工具目录下。");
  }

  const videoPath = await resolveBestVideoPath(services);
  if (!videoPath) {
    throw new Error("当前工程还没有可投递的成片视频，请先点击「开始导出」生成 MP4。");
  }

  let covers = await discoverProjectCovers(services.projectDir);
  if ((!covers.portrait3x4 || !covers.landscape4x3) && options.autoGenerateCovers !== false) {
    covers = await generateDualCovers(services, { title: options.title });
  }

  const resolved = await services.artifacts.load();
  const project = await services.store.load().catch(() => null);
  const canvas = resolved?.artifact.canvas;
  const width = canvas?.width ?? 1920;
  const height = canvas?.height ?? 1080;
  const duration = canvas ? Number((canvas.durationFrames / Math.max(1, canvas.fps)).toFixed(2)) : 0;

  const rawTitle = (options.title?.trim() || covers.title || project?.metadata?.title || path.basename(services.projectDir))
    .replace(/[。，、！？!?,.:：;；"""''《》【】\[\]()（）]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const safeTitle = rawTitle.slice(0, 16) || "AI 实战分享";
  const xhsTitle = rawTitle.slice(0, 20) || safeTitle;

  const captionSummary = (project?.captions ?? [])
    .slice(0, 8)
    .map((c) => c.text.trim())
    .filter(Boolean)
    .join("，");
  const bodyText = options.body?.trim()
    || (captionSummary ? `${captionSummary}。` : `${safeTitle}，由 Kanvis 剪辑工作台一键导出交付。`);
  const tags = options.tags?.length
    ? options.tags
    : ["AI工具", "效率神器", "AI剪辑", "干货分享", "一人公司"];

  const cover3x4 = covers.portrait3x4?.absolutePath || "";
  const cover4x3 = covers.landscape4x3?.absolutePath || "";
  const stamp = new Date().toISOString().replace(/[-:T.Z]/g, "").slice(0, 14);
  const draftId = `draft_studio_${stamp}`;

  const draftPayload = {
    id: draftId,
    type: "video",
    mode: "single",
    status: "draft",
    title: safeTitle,
    body: bodyText,
    content: bodyText,
    tags,
    media: [
      {
        path: videoPath,
        type: "video",
        width,
        height,
        duration,
        orientation: width >= height ? "landscape" : "portrait",
      },
    ],
    cover: {
      common: cover3x4 || cover4x3,
      landscape: cover4x3 || cover3x4,
    },
    platformOverrides: {
      xiaohongshu: { title: xhsTitle, ...(cover3x4 ? { cover: cover3x4 } : {}) },
      douyin: { title: safeTitle, ...(cover3x4 ? { cover: cover3x4 } : {}) },
      kuaishou: { title: safeTitle, ...(cover3x4 ? { cover: cover3x4 } : {}) },
      shipin: { title: safeTitle, ...(cover3x4 ? { cover: cover3x4 } : {}) },
      bilibili: { title: safeTitle, ...(cover4x3 ? { cover: cover4x3 } : {}) },
    },
    createdAt: new Date().toISOString(),
  };

  await mkdir(matrixPaths.inboxDir, { recursive: true });
  const inboxFile = path.join(matrixPaths.inboxDir, `${draftId}.json`);
  const tmpFile = `${inboxFile}.${process.pid}.tmp`;
  await writeFile(tmpFile, `${JSON.stringify(draftPayload, null, 2)}\n`, "utf8");
  await rename(tmpFile, inboxFile);

  const matrixRunning = await probeMatrixRunning();
  const coverDesc = cover3x4 && cover4x3 ? "3:4 + 4:3 双封面" : cover3x4 ? "3:4 封面" : cover4x3 ? "4:3 封面" : "无封面";
  const message = matrixRunning
    ? `已热入库「内容矩阵发布系统」草稿箱（含 MP4 成片 + ${coverDesc}），切过去即可直接排期发布！`
    : `已打包投递至内容矩阵收件箱（含 MP4 成片 + ${coverDesc}），打开「内容矩阵发布系统」后会自动出现在草稿箱！`;

  return {
    ok: true,
    draftId,
    inboxFile,
    matrixRunning,
    matrixExePath: matrixPaths.exePath,
    videoPath,
    cover3x4Path: cover3x4,
    cover4x3Path: cover4x3,
    message,
  };
}
