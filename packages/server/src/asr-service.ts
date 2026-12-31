import { createHash } from "node:crypto";
import { createWriteStream, existsSync, openSync, readSync, closeSync } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, stat, statfs, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { DomainError, type Caption, type VisualArtifact, type VisualHyperProject } from "@visualhyper/core";
import { ffmpegExecutable, runCommand } from "@visualhyper/hyperframes-adapter";

import { assertPathInside } from "./paths.js";

export type AsrEngineKind = "whisper-cpp" | "faster-whisper";

export type CatalogAsrModel = {
  id: string;
  name: string;
  badge: string;
  description: string;
  fileName: string;
  sizeMB: number;
  recommended?: boolean;
  urls: string[];
};

export type DiscoveredAsrModel = {
  id: string;
  name: string;
  engine: AsrEngineKind;
  format: "ggml" | "ctranslate2";
  source: "managed" | "custom" | "scanned";
  path: string;
  sizeBytes: number;
  sizeMB: number;
  ready: boolean;
  reason?: string | undefined;
  catalogId?: string | undefined;
};

export type AsrDownloadState = {
  status: "idle" | "downloading" | "extracting" | "ready" | "error" | "canceled";
  modelId: string;
  modelName: string;
  stage: string;
  progress: number;
  downloadedBytes: number;
  totalBytes: number;
  error?: string | undefined;
  targetDir?: string | undefined;
  updatedAt: string;
};

export type AsrConfigFile = {
  activeModelId: string;
  modelsDir: string;
  modelsDirCustomized?: boolean | undefined;
  customDirs: string[];
  preferredLanguage: string;
};

export type AsrTranscribeProgress = {
  status: "idle" | "extracting" | "loading" | "transcribing" | "done" | "error";
  layerId: string;
  layerName: string;
  modelName: string;
  device: string;
  processedSec: number;
  totalSec: number;
  progress: number;
  segmentCount: number;
  message: string;
  updatedAt: string;
};

export type AsrStatusPayload = {
  ready: boolean;
  activeModel: DiscoveredAsrModel | null;
  models: DiscoveredAsrModel[];
  catalog: CatalogAsrModel[];
  config: AsrConfigFile;
  runtimes: {
    whisperCliPath: string | null;
    fasterWhisperPython: string | null;
    canAutoDownloadRuntime: boolean;
  };
  download: AsrDownloadState;
};

export const OFFICIAL_ASR_CATALOG: CatalogAsrModel[] = [
  {
    id: "ggml-large-v3-turbo-q5_0",
    name: "Whisper Large-v3 Turbo（推荐旗舰）",
    badge: "推荐",
    description: "最新一代中文高精度模型，识别准确率高、标点自然，速度比标准大模型快 4 倍",
    fileName: "ggml-large-v3-turbo-q5_0.bin",
    sizeMB: 547,
    recommended: true,
    urls: [
      "https://hf-mirror.com/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo-q5_0.bin",
      "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo-q5_0.bin",
    ],
  },
  {
    id: "ggml-small-q5_1",
    name: "Whisper Small（轻量极速）",
    badge: "轻快",
    description: "体积小、下载快、低配 CPU 轻薄本也能流畅离线出字，适合日常口播",
    fileName: "ggml-small-q5_1.bin",
    sizeMB: 181,
    urls: [
      "https://hf-mirror.com/ggerganov/whisper.cpp/resolve/main/ggml-small-q5_1.bin",
      "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small-q5_1.bin",
    ],
  },
  {
    id: "ggml-medium-q5_0",
    name: "Whisper Medium（均衡标准）",
    badge: "均衡",
    description: "经典中英双语均衡档位，专业术语稳定，适合长视频与教程录屏",
    fileName: "ggml-medium-q5_0.bin",
    sizeMB: 514,
    urls: [
      "https://hf-mirror.com/ggerganov/whisper.cpp/resolve/main/ggml-medium-q5_0.bin",
      "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-medium-q5_0.bin",
    ],
  },
];

const WHISPER_CPP_WIN_X64_URLS = [
  "https://gh-proxy.com/https://github.com/ggml-org/whisper.cpp/releases/download/b5907/whisper-bin-x64.zip",
  "https://github.com/ggml-org/whisper.cpp/releases/download/b5907/whisper-bin-x64.zip",
];

type DownloadListener = (state: AsrDownloadState) => void;
const downloadListeners = new Set<DownloadListener>();

type TranscribeListener = (state: AsrTranscribeProgress) => void;
const transcribeListeners = new Set<TranscribeListener>();

let activeDownloadAbort: AbortController | null = null;
let currentDownloadState: AsrDownloadState = {
  status: "idle",
  modelId: "",
  modelName: "",
  stage: "",
  progress: 0,
  downloadedBytes: 0,
  totalBytes: 0,
  updatedAt: new Date().toISOString(),
};

let currentTranscribeState: AsrTranscribeProgress = {
  status: "idle",
  layerId: "",
  layerName: "",
  modelName: "",
  device: "",
  processedSec: 0,
  totalSec: 0,
  progress: 0,
  segmentCount: 0,
  message: "",
  updatedAt: new Date().toISOString(),
};

let cachedFasterWhisperPython: { checkedAt: number; path: string | null } | null = null;

export function onAsrDownloadEvent(listener: DownloadListener): () => void {
  downloadListeners.add(listener);
  return () => {
    downloadListeners.delete(listener);
  };
}

export function onAsrTranscribeEvent(listener: TranscribeListener): () => void {
  transcribeListeners.add(listener);
  return () => {
    transcribeListeners.delete(listener);
  };
}

function emitTranscribeState(patch: Partial<AsrTranscribeProgress>): AsrTranscribeProgress {
  currentTranscribeState = {
    ...currentTranscribeState,
    ...patch,
    updatedAt: new Date().toISOString(),
  };
  for (const listener of transcribeListeners) {
    try {
      listener(currentTranscribeState);
    } catch {
      // ignore listener failures
    }
  }
  return currentTranscribeState;
}

function emitDownloadState(patch: Partial<AsrDownloadState>): AsrDownloadState {
  currentDownloadState = {
    ...currentDownloadState,
    ...patch,
    updatedAt: new Date().toISOString(),
  };
  for (const listener of downloadListeners) {
    try {
      listener(currentDownloadState);
    } catch {
      // ignore listener failures
    }
  }
  return currentDownloadState;
}

export function resolveAsrConfigDir(): string {
  if (process.env.KANVIS_ASR_CONFIG_DIR?.trim()) {
    return path.resolve(process.env.KANVIS_ASR_CONFIG_DIR.trim());
  }
  if (process.platform === "win32") {
    const appData = process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
    return path.join(appData, "kanvis-studio-desktop");
  }
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library", "Application Support", "kanvis-studio-desktop");
  }
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "kanvis-studio-desktop");
}

function configFilePath(): string {
  return path.join(resolveAsrConfigDir(), "asr-config.json");
}

function defaultManagedModelsDir(): string {
  if (process.env.KANVIS_ASR_MODELS_DIR?.trim()) {
    return path.resolve(process.env.KANVIS_ASR_MODELS_DIR.trim());
  }
  return path.join(resolveAsrConfigDir(), "models", "asr");
}

export async function loadAsrConfig(): Promise<AsrConfigFile> {
  const defaults: AsrConfigFile = {
    activeModelId: "",
    modelsDir: defaultManagedModelsDir(),
    modelsDirCustomized: false,
    customDirs: [],
    preferredLanguage: "zh",
  };
  try {
    const raw = JSON.parse(await readFile(configFilePath(), "utf8")) as Partial<AsrConfigFile>;
    return {
      activeModelId: typeof raw.activeModelId === "string" ? raw.activeModelId.trim() : "",
      modelsDir: typeof raw.modelsDir === "string" && raw.modelsDir.trim() ? path.resolve(raw.modelsDir.trim()) : defaults.modelsDir,
      modelsDirCustomized: Boolean(raw.modelsDirCustomized),
      customDirs: Array.isArray(raw.customDirs)
        ? [...new Set(raw.customDirs.filter((d): d is string => typeof d === "string" && d.trim().length > 0).map((d) => path.resolve(d.trim())))]
        : [],
      preferredLanguage: typeof raw.preferredLanguage === "string" && raw.preferredLanguage.trim() ? raw.preferredLanguage.trim() : "zh",
    };
  } catch {
    return defaults;
  }
}

export async function saveAsrConfig(patch: {
  activeModelId?: string | undefined;
  modelsDir?: string | undefined;
  modelsDirCustomized?: boolean | undefined;
  customDirs?: string[] | undefined;
  preferredLanguage?: string | undefined;
}): Promise<AsrConfigFile> {
  const current = await loadAsrConfig();
  const hasModelsDirUpdate = patch.modelsDir !== undefined && patch.modelsDir.trim().length > 0;
  const next: AsrConfigFile = {
    activeModelId: patch.activeModelId !== undefined ? patch.activeModelId.trim() : current.activeModelId,
    modelsDir: hasModelsDirUpdate ? path.resolve(patch.modelsDir!.trim()) : current.modelsDir,
    modelsDirCustomized: patch.modelsDirCustomized !== undefined
      ? patch.modelsDirCustomized
      : (hasModelsDirUpdate ? true : Boolean(current.modelsDirCustomized)),
    customDirs: patch.customDirs !== undefined
      ? [...new Set(patch.customDirs.filter((d) => typeof d === "string" && d.trim()).map((d) => path.resolve(d.trim())))]
      : current.customDirs,
    preferredLanguage: patch.preferredLanguage !== undefined && patch.preferredLanguage.trim() ? patch.preferredLanguage.trim() : current.preferredLanguage,
  };
  await mkdir(path.dirname(configFilePath()), { recursive: true });
  await writeFile(configFilePath(), `${JSON.stringify(next, null, 2)}\n`, "utf8");
  return next;
}

function stableModelId(engine: AsrEngineKind, targetPath: string): string {
  const norm = path.resolve(targetPath).replace(/\\/g, "/").toLowerCase();
  const hash = createHash("sha1").update(`${engine}:${norm}`).digest("hex").slice(0, 10);
  const base = path.basename(targetPath).replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 32);
  return `${engine === "whisper-cpp" ? "ggml" : "fw"}-${base}-${hash}`;
}

function isValidGgmlFile(filePath: string): boolean {
  let fd: number | null = null;
  try {
    fd = openSync(filePath, "r");
    const buf = Buffer.alloc(4);
    const bytesRead = readSync(fd, buf, 0, 4, 0);
    if (bytesRead < 4) return false;
    const magic = buf.toString("ascii");
    // whisper.cpp GGML magic: "lmgg" (0x67676d6c little-endian) or "ggml"/"ggmf"/"ggjt"
    return magic === "lmgg" || magic === "ggml" || magic === "fmgg" || magic === "tjgg" || magic === "ggmf" || magic === "ggjt";
  } catch {
    return false;
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

export async function findWhisperCli(modelsDir: string): Promise<string | null> {
  const envCli = process.env.KANVIS_WHISPER_CLI?.trim();
  if (envCli && existsSync(envCli)) return path.resolve(envCli);

  const exeNames = process.platform === "win32"
    ? ["whisper-cli.exe", "main.exe", "whisper.exe"]
    : ["whisper-cli", "whisper-cpp", "main"];

  const runtimeRoot = path.join(modelsDir, "runtime", "whisper-cpp");
  const candidateDirs = [
    runtimeRoot,
    path.join(runtimeRoot, "Release"),
    path.join(runtimeRoot, "bin"),
    path.join(resolveAsrConfigDir(), "models", "asr", "runtime", "whisper-cpp"),
    path.join(resolveAsrConfigDir(), "models", "asr", "runtime", "whisper-cpp", "Release"),
    ...(process.platform === "darwin" ? ["/opt/homebrew/bin", "/usr/local/bin"] : []),
  ];
  for (const dir of candidateDirs) {
    for (const exe of exeNames) {
      const full = path.join(dir, exe);
      if (existsSync(full)) return full;
    }
  }

  // Fallback: check system PATH for whisper-cli
  const checkCmd = process.platform === "win32" ? "where" : "which";
  for (const bin of ["whisper-cli", "whisper-cpp"]) {
    const res = await runCommand(checkCmd, [bin], { cwd: os.tmpdir() }).catch(() => null);
    if (res && res.exitCode === 0) {
      const firstLine = res.stdout.split(/\r?\n/).map((s) => s.trim()).find(Boolean);
      if (firstLine && existsSync(firstLine)) return firstLine;
    }
  }
  return null;
}

export async function findFasterWhisperPython(forceRefresh = false): Promise<string | null> {
  if (!forceRefresh && cachedFasterWhisperPython && Date.now() - cachedFasterWhisperPython.checkedAt < 5 * 60 * 1000) {
    return cachedFasterWhisperPython.path;
  }

  const candidates: string[] = [];
  if (process.env.KANVIS_ASR_PYTHON?.trim()) {
    candidates.push(path.resolve(process.env.KANVIS_ASR_PYTHON.trim()));
  }

  if (process.platform === "win32") {
    candidates.push(
      "C:\\Program Files\\Python312\\python.exe",
      "C:\\Program Files\\Python311\\python.exe",
      "C:\\Program Files\\Python310\\python.exe",
      path.join(os.homedir(), "AppData", "Local", "Programs", "Python", "Python312", "python.exe"),
      path.join(os.homedir(), "AppData", "Local", "Programs", "Python", "Python311", "python.exe"),
      path.join(os.homedir(), "AppData", "Local", "Programs", "Python", "Python310", "python.exe"),
      "F:\\skills\\local-video-to-script\\.venv\\Scripts\\python.exe",
    );
    const whereRes = await runCommand("where", ["python"], { cwd: os.tmpdir() }).catch(() => null);
    if (whereRes && whereRes.exitCode === 0) {
      for (const line of whereRes.stdout.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed && !trimmed.toLowerCase().includes("windowsapps")) candidates.push(trimmed);
      }
    }
  } else {
    candidates.push("/opt/homebrew/bin/python3", "/usr/local/bin/python3", "/usr/bin/python3");
    const whichRes = await runCommand("which", ["python3"], { cwd: os.tmpdir() }).catch(() => null);
    if (whichRes && whichRes.exitCode === 0) {
      const first = whichRes.stdout.split(/\r?\n/).map((s) => s.trim()).find(Boolean);
      if (first) candidates.push(first);
    }
  }

  const unique = [...new Set(candidates.filter((p) => p && existsSync(p)))];
  let found: string | null = null;
  for (const py of unique) {
    const probe = await runCommand(
      py,
      ["-c", "import importlib.util as u, sys; sys.exit(0 if u.find_spec('faster_whisper') else 1)"],
      { cwd: os.tmpdir() },
    ).catch(() => null);
    if (probe && probe.exitCode === 0) {
      found = py;
      break;
    }
  }
  cachedFasterWhisperPython = { checkedAt: Date.now(), path: found };
  return found;
}

function getCommonScanRoots(): string[] {
  const home = os.homedir();
  const roots = [
    path.join(home, ".cache", "whisper-cpp"),
    path.join(home, ".cache", "whisper"),
    path.join(home, ".cache", "huggingface", "hub"),
    path.join(home, ".local", "share", "whisper"),
  ];
  if (process.env.KANVIS_ASR_MODEL_PATH?.trim()) {
    roots.unshift(path.resolve(process.env.KANVIS_ASR_MODEL_PATH.trim()));
  }
  if (process.platform === "win32") {
    roots.push(
      "F:\\skills\\local-video-to-script\\models\\whisper",
      path.join(process.env.LOCALAPPDATA || path.join(home, "AppData", "Local"), "whisper"),
    );
  }
  return roots;
}

function inferModelDisplayName(filePath: string, format: "ggml" | "ctranslate2", sizeBytes: number): { name: string; catalogId?: string } {
  const base = path.basename(filePath);
  const catalogHit = OFFICIAL_ASR_CATALOG.find((c) => c.fileName.toLowerCase() === base.toLowerCase());
  if (catalogHit) {
    return { name: catalogHit.name, catalogId: catalogHit.id };
  }
  if (format === "ggml") {
    return { name: `本地 GGML · ${base.replace(/\.bin$/i, "")}` };
  }
  const dirName = path.basename(filePath);
  const sizeGb = sizeBytes / (1024 ** 3);
  const tierHint = /turbo/i.test(dirName)
    ? "Large-v3 Turbo"
    : /large/i.test(dirName) || sizeGb >= 2.4
      ? "Large-v3"
      : /medium/i.test(dirName) || (sizeGb >= 1.1 && sizeGb < 2.4)
        ? "Medium"
        : /small/i.test(dirName)
          ? "Small"
          : dirName;
  return { name: `本机 faster-whisper · ${tierHint}` };
}

async function scanPathForModels(
  rootPath: string,
  source: "managed" | "custom" | "scanned",
  depth: number,
  maxDepth: number,
  found: Map<string, DiscoveredAsrModel>,
  whisperCliPath: string | null,
  fasterWhisperPython: string | null,
): Promise<void> {
  if (depth > maxDepth || !rootPath || !existsSync(rootPath)) return;
  const st = await stat(rootPath).catch(() => null);
  if (!st) return;

  if (st.isFile()) {
    const ext = path.extname(rootPath).toLowerCase();
    if ((ext === ".bin" || ext === ".ggml") && st.size >= 20 * 1024 * 1024 && isValidGgmlFile(rootPath)) {
      const abs = path.resolve(rootPath);
      const key = `ggml:${abs.toLowerCase()}`;
      if (!found.has(key)) {
        const meta = inferModelDisplayName(abs, "ggml", st.size);
        found.set(key, {
          id: stableModelId("whisper-cpp", abs),
          name: meta.name,
          engine: "whisper-cpp",
          format: "ggml",
          source,
          path: abs,
          sizeBytes: st.size,
          sizeMB: Math.round((st.size / (1024 * 1024)) * 10) / 10,
          ready: Boolean(whisperCliPath),
          ...(!whisperCliPath ? { reason: "需准备 whisper.cpp 运行时（点击下载会自动配置）" } : {}),
          ...(meta.catalogId ? { catalogId: meta.catalogId } : {}),
        });
      }
    }
    return;
  }

  if (!st.isDirectory()) return;

  // Check if this directory itself is a CTranslate2 / faster-whisper model folder (model.bin + config.json)
  const ct2Model = path.join(rootPath, "model.bin");
  const ct2Config = path.join(rootPath, "config.json");
  if (existsSync(ct2Model) && existsSync(ct2Config)) {
    const modelStat = await stat(ct2Model).catch(() => null);
    if (modelStat && modelStat.isFile() && modelStat.size >= 20 * 1024 * 1024) {
      const absDir = path.resolve(rootPath);
      const key = `ct2:${absDir.toLowerCase()}`;
      if (!found.has(key)) {
        const meta = inferModelDisplayName(absDir, "ctranslate2", modelStat.size);
        found.set(key, {
          id: stableModelId("faster-whisper", absDir),
          name: meta.name,
          engine: "faster-whisper",
          format: "ctranslate2",
          source,
          path: absDir,
          sizeBytes: modelStat.size,
          sizeMB: Math.round((modelStat.size / (1024 * 1024)) * 10) / 10,
          ready: Boolean(fasterWhisperPython),
          ...(!fasterWhisperPython ? { reason: "本机未检测到 faster-whisper Python 环境" } : {}),
        });
      }
    }
  }

  if (depth >= maxDepth) return;
  const entries = await readdir(rootPath, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (entry.name.startsWith(".") || entry.name === "node_modules" || entry.name === "runtime") continue;
    const child = path.join(rootPath, entry.name);
    if (entry.isFile()) {
      const lower = entry.name.toLowerCase();
      if ((lower.endsWith(".bin") || lower.endsWith(".ggml")) && lower !== "model.bin") {
        await scanPathForModels(child, source, depth + 1, maxDepth, found, whisperCliPath, fasterWhisperPython);
      }
    } else if (entry.isDirectory()) {
      // Inside huggingface/hub, only descend into whisper-related repos to keep scan instantaneous
      if (rootPath.toLowerCase().endsWith(path.join("huggingface", "hub").toLowerCase()) && !/whisper/i.test(entry.name)) {
        continue;
      }
      await scanPathForModels(child, source, depth + 1, maxDepth, found, whisperCliPath, fasterWhisperPython);
    }
  }
}

function scoreModelPriority(model: DiscoveredAsrModel): number {
  let score = 0;
  if (model.ready) score += 1000;
  if (model.source === "custom") score += 220;
  else if (model.source === "managed") score += 200;
  else score += 150;
  const label = `${model.name} ${path.basename(model.path)}`.toLowerCase();
  if (/turbo/.test(label)) score += 90;
  else if (/medium/.test(label)) score += 75;
  else if (/large/.test(label)) score += 65;
  else if (/small/.test(label)) score += 50;
  return score;
}

export async function getAsrStatus(options: { forceRefreshRuntime?: boolean } = {}): Promise<AsrStatusPayload> {
  const config = await loadAsrConfig();
  const [whisperCliPath, fasterWhisperPython] = await Promise.all([
    findWhisperCli(config.modelsDir),
    findFasterWhisperPython(Boolean(options.forceRefreshRuntime)),
  ]);

  const discovered = new Map<string, DiscoveredAsrModel>();
  await scanPathForModels(config.modelsDir, "managed", 0, 2, discovered, whisperCliPath, fasterWhisperPython);
  for (const dir of config.customDirs) {
    await scanPathForModels(dir, "custom", 0, 3, discovered, whisperCliPath, fasterWhisperPython);
  }
  for (const root of getCommonScanRoots()) {
    await scanPathForModels(root, "scanned", 0, 3, discovered, whisperCliPath, fasterWhisperPython);
  }

  const models = [...discovered.values()].sort((a, b) => scoreModelPriority(b) - scoreModelPriority(a));
  let activeModel: DiscoveredAsrModel | null = null;
  if (config.activeModelId) {
    activeModel = models.find((m) => m.id === config.activeModelId && m.ready) ?? null;
  }
  if (!activeModel) {
    activeModel = models.find((m) => m.ready) ?? null;
  }

  // 智能默认模型位置：如果用户从未手动指定 modelsDir，且本机已经扫描到可用模型，
  // 默认位置直接跟随当前已就绪模型的所在目录（例如 F:\skills\...\whisper），避免页面仍然误导性地显示 C 盘 AppData！
  const effectiveModelsDir = (!config.modelsDirCustomized && !process.env.KANVIS_ASR_MODELS_DIR?.trim() && activeModel)
    ? (activeModel.format === "ggml" ? path.dirname(activeModel.path) : activeModel.path)
    : config.modelsDir;

  return {
    ready: Boolean(activeModel),
    activeModel,
    models,
    catalog: OFFICIAL_ASR_CATALOG,
    config: {
      ...config,
      modelsDir: effectiveModelsDir,
    },
    runtimes: {
      whisperCliPath,
      fasterWhisperPython,
      canAutoDownloadRuntime: process.platform === "win32" && process.arch === "x64",
    },
    download: currentDownloadState,
  };
}

async function downloadFileWithFallback(
  urls: string[],
  destFile: string,
  signal: AbortSignal,
  onProgress: (downloaded: number, total: number) => void,
): Promise<void> {
  await mkdir(path.dirname(destFile), { recursive: true });
  const partFile = `${destFile}.part`;
  let lastError = "下载失败";

  for (const url of urls) {
    try {
      await unlink(partFile).catch(() => undefined);
      const res = await fetch(url, { method: "GET", redirect: "follow", signal });
      if (!res.ok || !res.body) {
        throw new Error(`HTTP ${res.status}`);
      }
      const total = Number(res.headers.get("content-length") || 0);
      const out = createWriteStream(partFile, { flags: "w", highWaterMark: 1024 * 1024 });
      let received = 0;
      let lastTick = 0;
      const reader = res.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength) {
            received += value.byteLength;
            if (!out.write(Buffer.from(value))) {
              await new Promise<void>((resolve) => out.once("drain", resolve));
            }
            const now = Date.now();
            if (now - lastTick >= 250) {
              lastTick = now;
              onProgress(received, total);
            }
          }
        }
        await new Promise<void>((resolve, reject) => {
          out.end(() => resolve());
          out.on("error", reject);
        });
      } catch (err) {
        out.destroy();
        throw err;
      }
      onProgress(received, total || received);
      await rm(destFile, { force: true }).catch(() => undefined);
      await rename(partFile, destFile);
      return;
    } catch (err) {
      await unlink(partFile).catch(() => undefined);
      if (signal.aborted) throw new Error("下载已取消");
      lastError = err instanceof Error ? err.message : String(err);
    }
  }
  throw new Error(lastError);
}

async function ensureWhisperCppRuntime(modelsDir: string, signal: AbortSignal): Promise<string> {
  const existing = await findWhisperCli(modelsDir);
  if (existing) return existing;

  if (process.platform !== "win32") {
    throw new DomainError(
      "ASR_RUNTIME_MISSING",
      "当前系统未检测到 whisper-cli，请先安装 whisper-cpp（macOS 可执行 brew install whisper-cpp）或关联本机 faster-whisper 模型。",
    );
  }

  const runtimeDir = path.join(modelsDir, "runtime", "whisper-cpp");
  const zipPath = path.join(modelsDir, "runtime", "whisper-bin-x64.zip");
  emitDownloadState({ stage: "正在准备离线推理引擎（whisper.cpp · 8.7 MB）…", progress: 2 });

  await downloadFileWithFallback(WHISPER_CPP_WIN_X64_URLS, zipPath, signal, (done, total) => {
    const pct = total > 0 ? Math.min(10, Math.max(1, Math.round((done / total) * 10))) : 5;
    emitDownloadState({ stage: "正在下载离线推理引擎（whisper.cpp）…", progress: pct, downloadedBytes: done, totalBytes: total });
  });

  emitDownloadState({ status: "extracting", stage: "正在解压离线推理引擎…", progress: 12 });
  await mkdir(runtimeDir, { recursive: true });
  const unzip = await runCommand(
    "powershell",
    ["-NoProfile", "-Command", `Expand-Archive -Path '${zipPath.replace(/'/g, "''")}' -DestinationPath '${runtimeDir.replace(/'/g, "''")}' -Force`],
    { cwd: modelsDir },
  );
  await unlink(zipPath).catch(() => undefined);
  if (unzip.exitCode !== 0) {
    throw new Error(`解压 whisper.cpp 失败：${unzip.stderr.slice(-200)}`);
  }
  const cli = await findWhisperCli(modelsDir);
  if (!cli) {
    throw new Error("离线推理引擎解压完成，但未找到 whisper-cli.exe。");
  }
  return cli;
}

export async function startAsrModelDownload(input: {
  modelId: string;
  modelsDir?: string | undefined;
}): Promise<AsrDownloadState> {
  const catalogItem = OFFICIAL_ASR_CATALOG.find((c) => c.id === input.modelId);
  if (!catalogItem) {
    throw new DomainError("ASR_MODEL_NOT_FOUND", `未知的离线模型 ID：${input.modelId}`);
  }
  if (currentDownloadState.status === "downloading" || currentDownloadState.status === "extracting") {
    return currentDownloadState;
  }

  const cfg = input.modelsDir?.trim()
    ? await saveAsrConfig({ modelsDir: input.modelsDir.trim() })
    : await loadAsrConfig();

  const controller = new AbortController();
  activeDownloadAbort = controller;
  emitDownloadState({
    status: "downloading",
    modelId: catalogItem.id,
    modelName: catalogItem.name,
    stage: "正在连接高速镜像下载离线字幕模型…",
    progress: 1,
    downloadedBytes: 0,
    totalBytes: catalogItem.sizeMB * 1024 * 1024,
    error: undefined,
    targetDir: cfg.modelsDir,
  });

  void (async () => {
    try {
      await mkdir(cfg.modelsDir, { recursive: true });
      await ensureWhisperCppRuntime(cfg.modelsDir, controller.signal);

      const destModel = path.join(cfg.modelsDir, catalogItem.fileName);
      if (!existsSync(destModel) || !isValidGgmlFile(destModel)) {
        emitDownloadState({ status: "downloading", stage: `正在后台下载 ${catalogItem.name}…`, progress: 14 });
        await downloadFileWithFallback(catalogItem.urls, destModel, controller.signal, (done, total) => {
          const pct = total > 0 ? Math.min(99, 14 + Math.round((done / total) * 85)) : 50;
          emitDownloadState({
            status: "downloading",
            stage: `正在后台下载 ${catalogItem.name}（${(done / (1024 * 1024)).toFixed(0)} / ${(Math.max(total, done) / (1024 * 1024)).toFixed(0)} MB）`,
            progress: pct,
            downloadedBytes: done,
            totalBytes: total || catalogItem.sizeMB * 1024 * 1024,
          });
        });
      }

      if (!isValidGgmlFile(destModel)) {
        await unlink(destModel).catch(() => undefined);
        throw new Error("下载的模型文件校验未通过（GGML 文件头无效），请重试。");
      }

      const newModelId = stableModelId("whisper-cpp", destModel);
      await saveAsrConfig({ activeModelId: newModelId });
      emitDownloadState({
        status: "ready",
        stage: `离线字幕模型已就绪：${catalogItem.name}`,
        progress: 100,
        error: undefined,
      });
    } catch (err) {
      const canceled = controller.signal.aborted;
      emitDownloadState({
        status: canceled ? "canceled" : "error",
        stage: canceled ? "已取消下载" : "下载失败",
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      if (activeDownloadAbort === controller) activeDownloadAbort = null;
    }
  })();

  return currentDownloadState;
}

export function cancelAsrModelDownload(): AsrDownloadState {
  if (activeDownloadAbort) {
    activeDownloadAbort.abort();
    activeDownloadAbort = null;
  }
  return emitDownloadState({ status: "canceled", stage: "已取消下载" });
}

export async function deleteManagedAsrModel(modelId: string): Promise<AsrStatusPayload> {
  const status = await getAsrStatus();
  const target = status.models.find((m) => m.id === modelId);
  if (!target) throw new DomainError("ASR_MODEL_NOT_FOUND", "未找到要删除的模型。");
  if (target.source !== "managed") {
    throw new DomainError("ASR_MODEL_EXTERNAL", "为保护你的硬盘资产，仅允许删除工作台托管下载的模型；外部扫描/关联模型请在列表中移除目录关联。");
  }
  assertPathInside(status.config.modelsDir, target.path);
  await rm(target.path, { recursive: true, force: true });
  if (status.config.activeModelId === modelId) {
    await saveAsrConfig({ activeModelId: "" });
  }
  return getAsrStatus();
}

export type RawTranscriptSegment = {
  startMs: number;
  endMs: number;
  text: string;
};

/**
 * 将 ASR 原始长句按中文口播短视频节奏智能拆分为每屏 12–16 字的短字幕，
 * 自动去掉行尾冗余逗号/句号（保留问号与感叹号），并叠加片段在时间轴上的起点偏移。
 */
export function segmentCaptionsForShortVideo(
  segments: RawTranscriptSegment[],
  timelineOffsetMs = 0,
  maxCharsPerCue = 16,
): Array<{ startMs: number; endMs: number; text: string }> {
  const results: Array<{ startMs: number; endMs: number; text: string }> = [];

  const isPunctOnly = (s: string) => /^[\s\p{P}\p{S}]+$/u.test(s);

  const cleanText = (s: string) => s
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[，,、。；;：:]+/, "")
    .replace(/[，,、。；;]+$/, "")
    .trim();

  for (const seg of segments) {
    const raw = seg.text.trim();
    if (!raw) continue;
    const segStart = Math.max(0, Math.round(seg.startMs + timelineOffsetMs));
    const segEnd = Math.max(segStart + 250, Math.round(seg.endMs + timelineOffsetMs));
    const totalDur = segEnd - segStart;

    // If Whisper emits a standalone punctuation-only segment, attach ?/! to previous cue or skip
    if (isPunctOnly(raw)) {
      const cleanedPunct = cleanText(raw);
      if (cleanedPunct && results.length > 0) {
        results[results.length - 1]!.text = `${results[results.length - 1]!.text}${cleanedPunct}`;
        results[results.length - 1]!.endMs = Math.max(results[results.length - 1]!.endMs, segEnd);
      }
      continue;
    }

    // 1. Split by natural sentence punctuation first
    const roughPieces = raw
      .split(/(?<=[。！？!?；;，,])|\n+/)
      .map((p) => cleanText(p))
      .filter(Boolean);

    // 2. Further split pieces that exceed maxCharsPerCue, and merge tiny 1-2 char / punctuation fragments
    const balanced: string[] = [];
    for (const piece of roughPieces) {
      if (isPunctOnly(piece)) {
        if (balanced.length > 0) {
          balanced[balanced.length - 1] = `${balanced[balanced.length - 1]}${piece}`;
        }
        continue;
      }
      if (piece.length <= maxCharsPerCue) {
        if (balanced.length > 0 && piece.length <= 3 && balanced[balanced.length - 1]!.length + piece.length <= maxCharsPerCue + 2) {
          balanced[balanced.length - 1] = `${balanced[balanced.length - 1]} ${piece}`;
        } else {
          balanced.push(piece);
        }
        continue;
      }
      let cursor = 0;
      while (cursor < piece.length) {
        const remaining = piece.length - cursor;
        if (remaining <= maxCharsPerCue) {
          const tail = piece.slice(cursor).trim();
          if (tail) {
            if (balanced.length > 0 && (isPunctOnly(tail) || tail.length <= 2)) {
              balanced[balanced.length - 1] = `${balanced[balanced.length - 1]}${tail}`;
            } else {
              balanced.push(tail);
            }
          }
          break;
        }
        // Avoid slicing off a lonely '?' / '!' or 1-2 char orphan tail
        const afterCut = piece.slice(cursor + maxCharsPerCue).trim();
        if (afterCut.length <= 2 || isPunctOnly(afterCut)) {
          balanced.push(piece.slice(cursor).trim());
          break;
        }
        // Prefer splitting on a space if within window (useful for English/mixed text)
        const slice = piece.slice(cursor, cursor + maxCharsPerCue);
        const spaceIdx = slice.lastIndexOf(" ");
        const cutLen = spaceIdx >= Math.floor(maxCharsPerCue * 0.55) ? spaceIdx + 1 : maxCharsPerCue;
        const head = piece.slice(cursor, cursor + cutLen).trim();
        if (head) balanced.push(head);
        cursor += cutLen;
      }
    }

    const finalPieces = balanced.filter((p) => p.length > 0 && !isPunctOnly(p));
    if (finalPieces.length === 0) continue;
    const totalChars = finalPieces.reduce((sum, p) => sum + p.length, 0) || 1;
    let cursorMs = segStart;
    for (let i = 0; i < finalPieces.length; i += 1) {
      const text = finalPieces[i]!;
      const share = i === finalPieces.length - 1
        ? segEnd - cursorMs
        : Math.max(250, Math.round((text.length / totalChars) * totalDur));
      const cueEnd = i === finalPieces.length - 1 ? segEnd : Math.min(segEnd, cursorMs + share);
      results.push({
        startMs: cursorMs,
        endMs: Math.max(cursorMs + 180, cueEnd),
        text,
      });
      cursorMs = Math.max(cursorMs + 180, cueEnd);
    }
  }
  return results;
}

function parseSrtTimeToMs(raw: string): number {
  const m = /(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})/.exec(raw.trim());
  if (!m) return 0;
  return (Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])) * 1000 + Number(m[4]!.padEnd(3, "0"));
}

function parseWhisperSrtOutput(srtText: string): RawTranscriptSegment[] {
  const blocks = srtText.replace(/\r\n/g, "\n").split(/\n\n+/);
  const out: RawTranscriptSegment[] = [];
  for (const block of blocks) {
    const lines = block.split("\n").map((l) => l.trim()).filter(Boolean);
    const timeIdx = lines.findIndex((l) => l.includes("-->"));
    if (timeIdx < 0) continue;
    const [startRaw, endRaw] = lines[timeIdx]!.split("-->");
    const text = lines.slice(timeIdx + 1).join(" ").trim();
    if (!text) continue;
    out.push({
      startMs: parseSrtTimeToMs(startRaw ?? ""),
      endMs: parseSrtTimeToMs(endRaw ?? ""),
      text,
    });
  }
  return out;
}

async function resolveWindowsShortPathIfNonAscii(filePath: string): Promise<string> {
  if (process.platform !== "win32" || !/[^\x00-\x7F]/.test(filePath)) return filePath;
  const res = await runCommand("cmd.exe", ["/d", "/c", `for %I in ("${filePath}") do @echo %~sI`], {
    cwd: path.dirname(filePath),
    maxOutputBytes: 64 * 1024,
  }).catch(() => null);
  const candidate = res?.exitCode === 0 ? res.stdout.trim().split(/\r?\n/)[0]?.trim() : "";
  return candidate && existsSync(candidate) ? candidate : filePath;
}

async function runWhisperCppEngine(input: {
  cliPath: string;
  modelPath: string;
  wavPath: string;
  language: string;
  workDir: string;
  onProgress?: (pct: number) => void;
}): Promise<RawTranscriptSegment[]> {
  const outName = `asr_${Date.now().toString(36)}`;
  const outPrefix = path.join(input.workDir, outName);
  const safeModelPath = await resolveWindowsShortPathIfNonAscii(input.modelPath);
  const wavArg = path.dirname(path.resolve(input.wavPath)).toLowerCase() === path.resolve(input.workDir).toLowerCase()
    ? path.basename(input.wavPath)
    : await resolveWindowsShortPathIfNonAscii(input.wavPath);
  const args = [
    "-m", safeModelPath,
    "-f", wavArg,
    "-l", input.language || "zh",
    "-osrt",
    "-of", outName,
    "-pp",
    "--prompt", "以下是普通话简体中文口播内容，请使用标准简体中文和自然标点。",
  ];
  const res = await runCommand(input.cliPath, args, {
    cwd: input.workDir,
    maxOutputBytes: 4 * 1024 * 1024,
    onOutput: (_stream, chunk) => {
      if (!input.onProgress) return;
      const m = /progress\s*=\s*(\d{1,3})%/i.exec(chunk);
      if (m) {
        const pct = Math.max(0, Math.min(100, Number(m[1])));
        input.onProgress(pct);
      }
    },
  });
  const srtFile = `${outPrefix}.srt`;
  try {
    if (res.exitCode !== 0 || !existsSync(srtFile)) {
      throw new DomainError("ASR_TRANSCRIBE_FAILED", `whisper.cpp 识别失败：${(res.stderr || res.stdout).trim().slice(-240)}`);
    }
    const content = await readFile(srtFile, "utf8");
    return parseWhisperSrtOutput(content);
  } finally {
    await unlink(srtFile).catch(() => undefined);
  }
}

async function findWindowsCuda12DllDirs(pythonPath: string): Promise<string[]> {
  if (process.platform !== "win32") return [];
  const pyRoot = path.dirname(pythonPath);
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  const candidates: string[] = [
    path.join(pyRoot, "Lib", "site-packages", "nvidia", "cublas", "bin"),
    path.join(pyRoot, "Lib", "site-packages", "nvidia", "cudnn", "bin"),
    path.join(pyRoot, "Lib", "site-packages", "torch", "lib"),
  ];
  if (process.env.CUDA_PATH?.trim()) {
    candidates.push(path.join(process.env.CUDA_PATH.trim(), "bin"));
  }
  const cudaRoot = "C:\\Program Files\\NVIDIA GPU Computing Toolkit\\CUDA";
  if (existsSync(cudaRoot)) {
    const vers = await readdir(cudaRoot).catch(() => []);
    for (const v of vers.filter((name) => /^v12\./i.test(name)).sort().reverse()) {
      candidates.push(path.join(cudaRoot, v, "bin"));
    }
  }
  const locModelEngines = path.join(localAppData, "LocModelData", "engines");
  if (existsSync(locModelEngines)) {
    const dirs = await readdir(locModelEngines).catch(() => []);
    for (const d of dirs.filter((name) => /cuda-12/i.test(name)).sort().reverse()) {
      candidates.push(path.join(locModelEngines, d));
    }
  }
  const found: string[] = [];
  for (const dir of candidates) {
    if (existsSync(path.join(dir, "cublas64_12.dll")) && !found.includes(dir)) {
      found.push(dir);
    }
  }
  return found;
}

async function runFasterWhisperEngine(input: {
  pythonPath: string;
  modelDir: string;
  wavPath: string;
  language: string;
  totalSec: number;
  workDir: string;
  onProgress?: (info: { device: string; processedSec: number; segmentCount: number }) => void;
}): Promise<{ segments: RawTranscriptSegment[]; device: string }> {
  const cudaDllDirs = await findWindowsCuda12DllDirs(input.pythonPath);
  const outJsonFile = path.join(input.workDir, `fw_out_${Date.now().toString(36)}.json`);
  const pyScript = [
    "import json, os, sys",
    "try:",
    "    sys.stdout.reconfigure(encoding='utf-8')",
    "    sys.stderr.reconfigure(encoding='utf-8')",
    "except Exception:",
    "    pass",
    "for d in (os.environ.get('KANVIS_CUDA_DLL_DIRS') or '').split(os.pathsep):",
    "    if d and os.path.isdir(d):",
    "        try:",
    "            if hasattr(os, 'add_dll_directory'): os.add_dll_directory(d)",
    "        except Exception:",
    "            pass",
    "        os.environ['PATH'] = d + os.pathsep + os.environ.get('PATH', '')",
    "from faster_whisper import WhisperModel",
    "model_dir, wav_path, lang, out_file = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4]",
    "prompt = '以下是普通话简体中文口播内容，请使用简体中文和自然标点。'",
    "_keep_models = []",
    "def run_once(dev, ctype):",
    "    m = WhisperModel(model_dir, device=dev, compute_type=ctype)",
    "    _keep_models.append(m)",
    "    kw = {'vad_filter': True, 'initial_prompt': prompt}",
    "    if lang and lang != 'auto': kw['language'] = lang",
    "    segs, _ = m.transcribe(wav_path, **kw)",
    "    out = []",
    "    for s in segs:",
    "        txt = (s.text or '').strip()",
    "        if not txt: continue",
    "        out.append({'startMs': int(round(s.start * 1000)), 'endMs': int(round(s.end * 1000)), 'text': txt})",
    "        print('__KANVIS_ASR_PROG__' + json.dumps({'device': dev, 'sec': round(s.end, 1), 'count': len(out)}, ensure_ascii=False), flush=True)",
    "    return out",
    "used_dev = 'cpu'",
    "attempts = [('cuda', 'float16'), ('cuda', 'int8_float16'), ('cpu', 'int8')] if os.environ.get('KANVIS_TRY_CUDA') == '1' else [('cpu', 'int8')]",
    "last_err = None",
    "result = None",
    "for dev, ctype in attempts:",
    "    try:",
    "        print('__KANVIS_ASR_PROG__' + json.dumps({'device': dev, 'sec': 0, 'count': 0}, ensure_ascii=False), flush=True)",
    "        result = run_once(dev, ctype)",
    "        used_dev = dev",
    "        break",
    "    except Exception as e:",
    "        last_err = e",
    "if result is None:",
    "    sys.stderr.write(f'All devices failed: {last_err}\\n')",
    "    sys.stderr.flush()",
    "    os._exit(1)",
    "tmp_file = out_file + '.tmp'",
    "with open(tmp_file, 'w', encoding='utf-8') as f:",
    "    json.dump({'device': used_dev, 'segments': result}, f, ensure_ascii=False)",
    "os.replace(tmp_file, out_file)",
    "sys.stdout.flush()",
    "sys.stderr.flush()",
    "# Bypass Windows CTranslate2 CUDA DLL teardown crash (0xC0000409) after output is safely flushed to disk.",
    "os._exit(0)",
  ].join("\n");

  let lineBuf = "";
  try {
    const res = await runCommand(
      input.pythonPath,
      ["-c", pyScript, input.modelDir, input.wavPath, input.language || "zh", outJsonFile],
      {
        cwd: input.workDir,
        env: {
          PYTHONUTF8: "1",
          PYTHONIOENCODING: "utf-8",
          KANVIS_TRY_CUDA: cudaDllDirs.length > 0 || process.platform !== "win32" ? "1" : "0",
          KANVIS_CUDA_DLL_DIRS: cudaDllDirs.join(path.delimiter),
        },
        maxOutputBytes: 16 * 1024 * 1024,
        onOutput: (stream, text) => {
          if (stream !== "stdout" || !input.onProgress) return;
          lineBuf += text;
          const lines = lineBuf.split(/\r?\n/);
          lineBuf = lines.pop() ?? "";
          for (const line of lines) {
            const idx = line.indexOf("__KANVIS_ASR_PROG__");
            if (idx >= 0) {
              try {
                const p = JSON.parse(line.slice(idx + "__KANVIS_ASR_PROG__".length)) as { device?: string; sec?: number; count?: number };
                input.onProgress({
                  device: p.device || "cpu",
                  processedSec: Number(p.sec) || 0,
                  segmentCount: Number(p.count) || 0,
                });
              } catch {
                // ignore partial line
              }
            }
          }
        },
      },
    );
    if (existsSync(outJsonFile)) {
      const parsed = JSON.parse(await readFile(outJsonFile, "utf8")) as { device?: string; segments?: RawTranscriptSegment[] };
      if (Array.isArray(parsed.segments)) {
        return {
          segments: parsed.segments,
          device: parsed.device || "cpu",
        };
      }
    }
    throw new DomainError(
      "ASR_TRANSCRIBE_FAILED",
      `faster-whisper 识别失败 (exit=${res.exitCode})：${(res.stderr || res.stdout).trim().slice(-260)}`,
    );
  } finally {
    await unlink(outJsonFile).catch(() => undefined);
    await unlink(`${outJsonFile}.tmp`).catch(() => undefined);
  }
}

let asrTranscribeInFlight = false;

export async function transcribeLayerWithLocalAsr(input: {
  projectDir: string;
  project: VisualHyperProject;
  artifact: VisualArtifact | null;
  layerId?: string | undefined;
  modelId?: string | undefined;
  language?: string | undefined;
}): Promise<{
  captions: Caption[];
  modelUsed: DiscoveredAsrModel;
  layerName: string;
  elapsedMs: number;
}> {
  if (asrTranscribeInFlight) {
    throw new DomainError("ASR_BUSY", "当前已有离线字幕识别任务正在运行，请等待完成后再试。", 409);
  }
  const status = await getAsrStatus();
  const chosenModel = input.modelId
    ? status.models.find((m) => m.id === input.modelId && m.ready) ?? null
    : status.activeModel;

  if (!chosenModel) {
    throw new DomainError(
      "NO_LOCAL_ASR_MODEL",
      "当前未检测到可用的本地离线字幕模型，请先后台下载模型包或扫描/关联本机已有模型。",
      400,
    );
  }

  const layers = (input.artifact?.editableLayers ?? []).filter((l) => !l.deleted);
  let targetLayer = input.layerId
    ? layers.find((l) => l.id === input.layerId && (l.kind === "video" || l.kind === "audio"))
    : layers.find((l) => l.kind === "audio" && l.visible) ?? layers.find((l) => l.kind === "video" && l.visible);

  if (!targetLayer || !targetLayer.assetId) {
    throw new DomainError("ASR_LAYER_NOT_FOUND", "请先在时间轴上选中一段视频或音频片段再识别字幕。");
  }
  let asset = input.project.assets.find((a) => a.id === targetLayer!.assetId);
  if (!asset) {
    throw new DomainError("ASR_ASSET_NOT_FOUND", "未找到该片段对应的本地媒体文件。");
  }
  let sourceFile = assertPathInside(input.projectDir, path.join(input.projectDir, asset.relativePath));
  if (!existsSync(sourceFile)) {
    throw new DomainError("ASR_ASSET_NOT_FOUND", `媒体文件不存在：${asset.relativePath}`);
  }

  const fps = Math.max(1, input.artifact?.canvas?.fps ?? input.project.settings.fps ?? 30);
  const mediaStartSec = Math.max(0, (targetLayer.mediaStartFrame ?? 0) / fps);
  const durationSec = Math.max(0.2, targetLayer.durationFrames / fps);
  const timelineOffsetMs = Math.max(0, Math.round((targetLayer.startFrame / fps) * 1000));

  const workDir = assertPathInside(input.projectDir, path.join(input.projectDir, ".visualhyper", "asr-tmp"));
  await mkdir(workDir, { recursive: true });

  // Pre-check disk space before writing 16kHz PCM WAV (~32 KB/s + 20 MB headroom)
  try {
    const fsInfo = await statfs(workDir);
    const freeBytes = Number(fsInfo.bavail) * Number(fsInfo.bsize);
    const needBytes = Math.ceil(durationSec * 36_000) + 20 * 1024 * 1024;
    if (freeBytes < needBytes) {
      const drive = path.parse(path.resolve(workDir)).root || workDir;
      throw new DomainError(
        "EXPORT_DISK_FULL",
        `工程所在磁盘（${drive}）可用空间不足（仅剩 ${Math.floor(freeBytes / (1024 * 1024))} MB，提取识别音频需约 ${Math.ceil(needBytes / (1024 * 1024))} MB）。请清理空间或将工程目录迁移到其他盘符后重试。`,
        507,
      );
    }
  } catch (err) {
    if (err instanceof DomainError) throw err;
  }

  const wavFile = path.join(workDir, `clip_${Date.now().toString(36)}.wav`);

  const started = Date.now();
  const layerName = targetLayer.name || asset.name;
  const fmtClock = (sec: number) => {
    const s = Math.max(0, Math.round(sec));
    return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
  };
  asrTranscribeInFlight = true;
  emitTranscribeState({
    status: "extracting",
    layerId: targetLayer.id,
    layerName,
    modelName: chosenModel.name,
    device: "",
    processedSec: 0,
    totalSec: durationSec,
    progress: 4,
    segmentCount: 0,
    message: `正在抽取「${layerName}」音频…`,
  });
  try {
    // 1. Extract 16kHz mono PCM WAV for exact trimmed clip range
    const extractAudioToWav = (srcPath: string) => runCommand(
      ffmpegExecutable(),
      [
        "-hide_banner", "-loglevel", "error", "-y",
        "-ss", mediaStartSec.toFixed(3),
        "-t", durationSec.toFixed(3),
        "-i", srcPath,
        "-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le",
        wavFile,
      ],
      { cwd: input.projectDir, maxOutputBytes: 2 * 1024 * 1024 },
    );
    let ff = await extractAudioToWav(sourceFile);
    // Fallback: if right-clicked video clip has no audio stream, look for its extracted audio layer
    if ((ff.exitCode !== 0 || !existsSync(wavFile)) && targetLayer.kind === "video") {
      const linkedAudio = layers.find((l) => (
        l.kind === "audio"
        && l.visible
        && l.assetId
        && (l.motionProps as Record<string, unknown> | undefined)?._extractedFromLayerId === targetLayer!.id
      ));
      const linkedAsset = linkedAudio ? input.project.assets.find((a) => a.id === linkedAudio.assetId) : null;
      if (linkedAsset) {
        const linkedFile = assertPathInside(input.projectDir, path.join(input.projectDir, linkedAsset.relativePath));
        if (existsSync(linkedFile)) {
          sourceFile = linkedFile;
          targetLayer = linkedAudio!;
          asset = linkedAsset;
          ff = await extractAudioToWav(sourceFile);
        }
      }
    }
    if (ff.exitCode !== 0 || !existsSync(wavFile)) {
      const errOut = (ff.stderr || ff.stdout).trim();
      if (/no space left on device|enospc|disk full/i.test(errOut)) {
        const drive = path.parse(path.resolve(workDir)).root || workDir;
        throw new DomainError("EXPORT_DISK_FULL", `工程所在磁盘（${drive}）空间不足，无法提取识别音频，请清理空间或迁移工程目录后重试。`, 507);
      }
      throw new DomainError("ASR_AUDIO_EXTRACT_FAILED", `无法抽取该片段音频（可能无音轨）：${errOut.slice(-200)}`);
    }

    // 2. Run local ASR engine
    const lang = input.language?.trim() || status.config.preferredLanguage || "zh";
    let rawSegments: RawTranscriptSegment[] = [];
    let usedDevice = "cpu";
    emitTranscribeState({
      status: "loading",
      progress: 10,
      message: `正在加载离线模型「${chosenModel.name}」…`,
    });
    if (chosenModel.engine === "whisper-cpp") {
      if (!status.runtimes.whisperCliPath) {
        throw new DomainError("ASR_RUNTIME_MISSING", "未找到 whisper-cli 运行时，请重新下载离线模型包。");
      }
      rawSegments = await runWhisperCppEngine({
        cliPath: status.runtimes.whisperCliPath,
        modelPath: chosenModel.path,
        wavPath: wavFile,
        language: lang,
        workDir,
        onProgress: (pct) => {
          emitTranscribeState({
            status: "transcribing",
            device: "cpu",
            progress: Math.min(98, 12 + Math.round(pct * 0.86)),
            message: `正在离线识别（whisper.cpp）· ${pct}%`,
          });
        },
      });
    } else {
      if (!status.runtimes.fasterWhisperPython) {
        throw new DomainError("ASR_RUNTIME_MISSING", "未找到 faster-whisper Python 环境。");
      }
      const fw = await runFasterWhisperEngine({
        pythonPath: status.runtimes.fasterWhisperPython,
        modelDir: chosenModel.path,
        wavPath: wavFile,
        language: lang,
        totalSec: durationSec,
        workDir,
        onProgress: ({ device, processedSec, segmentCount }) => {
          const devLabel = device === "cuda" ? "GPU 加速" : "CPU";
          const pct = durationSec > 0 ? Math.min(98, 12 + Math.round((processedSec / durationSec) * 86)) : 50;
          emitTranscribeState({
            status: "transcribing",
            device,
            processedSec,
            progress: pct,
            segmentCount,
            message: processedSec > 0
              ? `正在离线识别（${devLabel}）· ${fmtClock(processedSec)} / ${fmtClock(durationSec)} · 已出 ${segmentCount} 段`
              : `正在用 ${devLabel} 载入「${chosenModel.name}」…`,
          });
        },
      });
      rawSegments = fw.segments;
      usedDevice = fw.device;
    }

    // 3. Format into short-video Chinese captions with timeline offset
    const segmented = segmentCaptionsForShortVideo(rawSegments, timelineOffsetMs, 16);
    const defaultSceneId = input.project.scenes[0]?.id ?? "scene-01";
    const stamp = Date.now().toString(36);
    const captions: Caption[] = segmented.map((item, idx) => ({
      id: `caption-asr-${stamp}-${String(idx + 1).padStart(3, "0")}`,
      sceneId: defaultSceneId,
      text: item.text,
      startMs: item.startMs,
      endMs: item.endMs,
    }));

    emitTranscribeState({
      status: "done",
      device: usedDevice,
      processedSec: durationSec,
      progress: 100,
      segmentCount: captions.length,
      message: `识别完成：共生成 ${captions.length} 条字幕（${usedDevice === "cuda" ? "GPU" : "CPU"}）`,
    });

    return {
      captions,
      modelUsed: chosenModel,
      layerName,
      elapsedMs: Date.now() - started,
    };
  } catch (err) {
    emitTranscribeState({
      status: "error",
      message: err instanceof Error ? err.message : "离线识别字幕失败",
    });
    throw err;
  } finally {
    asrTranscribeInFlight = false;
    await unlink(wavFile).catch(() => undefined);
  }
}
