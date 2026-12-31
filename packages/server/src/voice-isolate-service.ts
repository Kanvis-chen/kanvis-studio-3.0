import { existsSync, statfsSync } from "node:fs";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { DomainError } from "@visualhyper/core";
import { runCommand } from "@visualhyper/hyperframes-adapter";

export type VoiceIsolateConfig = {
  modelsDir: string;
  modelsDirCustomized?: boolean | undefined;
  pythonPath?: string | undefined;
  extraScanDirs: string[];
  cachedProbe?: {
    pythonPath: string;
    cudaAvailable: boolean;
    torchVersion: string;
    checkedAt: number;
  } | undefined;
};

export type VoiceIsolateModelInfo = {
  id: "MossFormer2_SE_48K" | "MossFormer2_SS_16K";
  name: string;
  description: string;
  sizeMB: number;
  installed: boolean;
  path?: string | undefined;
  actualSizeMB?: number | undefined;
};

export type VoiceIsolateInstallState = {
  status: "idle" | "installing" | "done" | "error" | "canceled";
  mode: "se_only" | "full" | "";
  progress: number;
  stage: string;
  error?: string | undefined;
};

export type VoiceIsolateStatus = {
  readySe48: boolean;
  readySpeakerIsolate: boolean;
  scriptAvailable: boolean;
  scriptPath: string | null;
  pythonReady: boolean;
  pythonPath: string | null;
  cudaAvailable: boolean;
  torchVersion: string;
  basePythonAvailable: boolean;
  activeModelsDir: string;
  models: VoiceIsolateModelInfo[];
  config: VoiceIsolateConfig;
  install: VoiceIsolateInstallState;
};

type InstallListener = (state: VoiceIsolateInstallState) => void;
const installListeners = new Set<InstallListener>();
let installAbort: AbortController | null = null;
let installState: VoiceIsolateInstallState = {
  status: "idle",
  mode: "",
  progress: 0,
  stage: "",
};

let cachedProbeKey = "";
let cachedProbeAt = 0;
let cachedProbeResult: {
  pythonPath: string | null;
  pythonReady: boolean;
  cudaAvailable: boolean;
  torchVersion: string;
  basePythonPath: string | null;
} | null = null;
let inflightProbeKey = "";
let inflightProbePromise: Promise<{
  pythonPath: string | null;
  pythonReady: boolean;
  cudaAvailable: boolean;
  torchVersion: string;
  basePythonPath: string | null;
}> | null = null;

export function onVoiceIsolateInstallEvent(listener: InstallListener): () => void {
  installListeners.add(listener);
  return () => { installListeners.delete(listener); };
}

function emitInstallState(patch: Partial<VoiceIsolateInstallState>) {
  installState = { ...installState, ...patch };
  for (const fn of installListeners) {
    try { fn({ ...installState }); } catch { /* ignore */ }
  }
}

export function getVoiceIsolateConfigDir(): string {
  const override = process.env.KANVIS_VOICE_ISOLATE_CONFIG_DIR?.trim()
    || process.env.KANVIS_ASR_CONFIG_DIR?.trim();
  if (override) return path.resolve(override);
  if (process.platform === "win32") {
    const appData = process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
    return path.join(appData, "kanvis-studio-desktop");
  }
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library", "Application Support", "kanvis-studio-desktop");
  }
  return path.join(os.homedir(), ".config", "kanvis-studio-desktop");
}

let cachedBestDefaultVoiceModelsDir: string | null = null;
function pickBestDefaultVoiceModelsDir(): string {
  const envDir = process.env.KANVIS_AUDIO_CACHE?.trim();
  if (envDir) return path.resolve(envDir);
  if (cachedBestDefaultVoiceModelsDir) return cachedBestDefaultVoiceModelsDir;
  if (process.platform === "win32") {
    const scan = (letters: string) => {
      let bestRoot = "";
      let bestFree = 0;
      for (const ch of letters) {
        const root = `${ch}:\\`;
        try {
          if (!existsSync(root)) continue;
          const st = statfsSync(root);
          const freeBytes = Number(st.bavail) * Number(st.bsize);
          const totalBytes = Number(st.blocks) * Number(st.bsize);
          if (totalBytes >= 32 * 1024 ** 3 && freeBytes >= 10 * 1024 ** 3 && freeBytes > bestFree) {
            bestFree = freeBytes;
            bestRoot = root;
          }
        } catch {
          /* ignore */
        }
      }
      return bestRoot;
    };
    const bestRoot = scan("DEFGHI") || scan("JKLMNOPQRSTUVWXYZ");
    if (bestRoot) {
      cachedBestDefaultVoiceModelsDir = path.join(bestRoot, "KanvisModels", "voice-isolate");
      return cachedBestDefaultVoiceModelsDir;
    }
  }
  cachedBestDefaultVoiceModelsDir = path.join(getVoiceIsolateConfigDir(), "models", "voice-isolate");
  return cachedBestDefaultVoiceModelsDir;
}

function configFilePath(): string {
  return path.join(getVoiceIsolateConfigDir(), "voice-isolate-config.json");
}

export async function loadVoiceIsolateConfig(): Promise<VoiceIsolateConfig> {
  const defaultDir = pickBestDefaultVoiceModelsDir();
  try {
    const raw = await readFile(configFilePath(), "utf8");
    const parsed = JSON.parse(raw) as Partial<VoiceIsolateConfig>;
    return {
      modelsDir: typeof parsed.modelsDir === "string" && parsed.modelsDir.trim()
        ? path.resolve(parsed.modelsDir.trim())
        : defaultDir,
      modelsDirCustomized: Boolean(parsed.modelsDirCustomized),
      pythonPath: typeof parsed.pythonPath === "string" && parsed.pythonPath.trim()
        ? path.resolve(parsed.pythonPath.trim())
        : undefined,
      extraScanDirs: Array.isArray(parsed.extraScanDirs)
        ? parsed.extraScanDirs.filter((p): p is string => typeof p === "string" && p.trim().length > 0).map((p) => path.resolve(p.trim()))
        : [],
      cachedProbe: parsed.cachedProbe && typeof parsed.cachedProbe.pythonPath === "string" && parsed.cachedProbe.pythonPath.trim()
        ? {
            pythonPath: path.resolve(parsed.cachedProbe.pythonPath.trim()),
            cudaAvailable: Boolean(parsed.cachedProbe.cudaAvailable),
            torchVersion: String(parsed.cachedProbe.torchVersion || ""),
            checkedAt: Number(parsed.cachedProbe.checkedAt || 0),
          }
        : undefined,
    };
  } catch {
    return {
      modelsDir: defaultDir,
      modelsDirCustomized: false,
      extraScanDirs: [],
    };
  }
}

export async function saveVoiceIsolateConfig(patch: {
  modelsDir?: string | undefined;
  modelsDirCustomized?: boolean | undefined;
  pythonPath?: string | undefined;
  extraScanDirs?: string[] | undefined;
}): Promise<VoiceIsolateConfig> {
  const cur = await loadVoiceIsolateConfig();
  const nextModelsDir = patch.modelsDir !== undefined && patch.modelsDir.trim()
    ? path.resolve(patch.modelsDir.trim())
    : cur.modelsDir;
  const next: VoiceIsolateConfig = {
    modelsDir: nextModelsDir,
    modelsDirCustomized: patch.modelsDir !== undefined
      ? Boolean(patch.modelsDir.trim())
      : (patch.modelsDirCustomized ?? cur.modelsDirCustomized),
    pythonPath: patch.pythonPath !== undefined
      ? (patch.pythonPath.trim() ? normalizePythonCandidate(patch.pythonPath.trim()) : undefined)
      : cur.pythonPath,
    extraScanDirs: patch.extraScanDirs !== undefined
      ? Array.from(new Set(patch.extraScanDirs.filter(Boolean).map((p) => path.resolve(p.trim()))))
      : cur.extraScanDirs,
  };
  await mkdir(getVoiceIsolateConfigDir(), { recursive: true });
  await writeFile(configFilePath(), `${JSON.stringify(next, null, 2)}\n`, "utf8");
  cachedProbeAt = 0;
  return next;
}

function normalizePythonCandidate(rawInput: string): string {
  const resolved = path.resolve(rawInput);
  if (existsSync(resolved)) {
    try {
      const candidates = process.platform === "win32"
        ? [
            path.join(resolved, "Scripts", "python.exe"),
            path.join(resolved, ".venv", "Scripts", "python.exe"),
            path.join(resolved, "venv", "Scripts", "python.exe"),
            path.join(resolved, "python.exe"),
          ]
        : [
            path.join(resolved, "bin", "python3"),
            path.join(resolved, ".venv", "bin", "python3"),
            path.join(resolved, "venv", "bin", "python3"),
            path.join(resolved, "python3"),
          ];
      for (const c of candidates) {
        if (existsSync(c)) return c;
      }
    } catch {
      /* ignore */
    }
  }
  return resolved;
}

export function resolveVoiceIsolateScriptPath(projectDir?: string): string | null {
  const envScript = process.env.KANVIS_AUDIO_SCRIPT?.trim();
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  const resPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  const candidates = [
    envScript,
    resPath ? path.join(resPath, "scripts", "ai_voice_isolate.py") : "",
    path.resolve(thisDir, "../scripts/ai_voice_isolate.py"),
    path.resolve(thisDir, "../../scripts/ai_voice_isolate.py"),
    path.resolve(thisDir, "../../../scripts/ai_voice_isolate.py"),
    path.resolve(thisDir, "../../../../scripts/ai_voice_isolate.py"),
    projectDir ? path.resolve(projectDir, "scripts/ai_voice_isolate.py") : "",
  ].filter((p): p is string => Boolean(p));

  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return null;
}

async function computeDirSizeBytes(dirPath: string): Promise<number> {
  let total = 0;
  const stack = [dirPath];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    const entries = await readdir(cur, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        const info = await stat(full).catch(() => null);
        if (info) total += info.size;
      }
    }
  }
  return total;
}

async function findCheckpointDir(
  modelName: "MossFormer2_SE_48K" | "MossFormer2_SS_16K",
  searchRoots: string[],
  minBytes: number,
): Promise<{ ckptRoot: string; modelDir: string; sizeBytes: number } | null> {
  for (const rawRoot of searchRoots) {
    if (!rawRoot || !existsSync(rawRoot)) continue;
    const root = path.resolve(rawRoot);
    const probes: Array<{ ckptRoot: string; modelDir: string }> = [
      { ckptRoot: root, modelDir: path.join(root, "checkpoints", modelName) },
      { ckptRoot: path.join(root, "clearvoice_checkpoints"), modelDir: path.join(root, "clearvoice_checkpoints", "checkpoints", modelName) },
      { ckptRoot: path.dirname(root), modelDir: path.join(root, modelName) },
      ...(path.basename(root) === modelName ? [{ ckptRoot: path.dirname(path.dirname(root)), modelDir: root }] : []),
    ];
    for (const p of probes) {
      if (!existsSync(p.modelDir)) continue;
      const sz = await computeDirSizeBytes(p.modelDir);
      if (sz >= minBytes) {
        return { ckptRoot: p.ckptRoot, modelDir: p.modelDir, sizeBytes: sz };
      }
    }
  }
  return null;
}

async function probePythonForClearVoice(pyExe: string): Promise<{ ok: boolean; cuda: boolean; torchVer: string }> {
  const res = await runCommand(
    pyExe,
    ["-c", "import clearvoice, torch, json; print(json.dumps({'ok': True, 'cuda': bool(torch.cuda.is_available()), 'torch': str(torch.__version__)}))"],
    { cwd: os.tmpdir(), maxOutputBytes: 128 * 1024 },
  ).catch(() => null);
  if (!res || res.exitCode !== 0) return { ok: false, cuda: false, torchVer: "" };
  const lines = res.stdout.trim().split(/\r?\n/).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      const parsed = JSON.parse(lines[i]!) as { ok?: boolean; cuda?: boolean; torch?: string };
      if (parsed.ok) {
        return { ok: true, cuda: Boolean(parsed.cuda), torchVer: parsed.torch || "" };
      }
    } catch {
      /* ignore */
    }
  }
  return { ok: false, cuda: false, torchVer: "" };
}

async function findBasePythonExecutable(): Promise<string | null> {
  const candidates = process.platform === "win32"
    ? [
        "C:\\Program Files\\Python311\\python.exe",
        "C:\\Program Files\\Python312\\python.exe",
        "C:\\Program Files\\Python310\\python.exe",
        path.join(os.homedir(), "AppData", "Local", "Programs", "Python", "Python311", "python.exe"),
        path.join(os.homedir(), "AppData", "Local", "Programs", "Python", "Python312", "python.exe"),
        "python",
      ]
    : ["python3", "python"];
  for (const c of candidates) {
    if (c.includes(path.sep) && !existsSync(c)) continue;
    const res = await runCommand(c, ["-c", "import sys; print(sys.executable)"], { cwd: os.tmpdir(), maxOutputBytes: 16 * 1024 }).catch(() => null);
    if (res && res.exitCode === 0 && res.stdout.trim()) {
      return res.stdout.trim().split(/\r?\n/)[0]!.trim();
    }
  }
  return null;
}

async function detectVoiceIsolatePython(cfg: VoiceIsolateConfig, forceRefresh = false) {
  const managedVenvPy = process.platform === "win32"
    ? path.join(cfg.modelsDir, "venv", "Scripts", "python.exe")
    : path.join(cfg.modelsDir, "venv", "bin", "python3");
  const extraPyCandidates = cfg.extraScanDirs.map((d) => normalizePythonCandidate(d));
  const candidates = Array.from(new Set([
    process.env.KANVIS_AUDIO_PYTHON?.trim(),
    cfg.pythonPath,
    managedVenvPy,
    ...extraPyCandidates,
    process.platform === "win32" ? "C:\\Program Files\\Python311\\python.exe" : "python3",
    "python",
  ].filter((p): p is string => Boolean(p))));

  const key = candidates.join("|");
  if (!forceRefresh && cachedProbeResult && cachedProbeKey === key && Date.now() - cachedProbeAt < 600_000) {
    return cachedProbeResult;
  }
  // 持久化冷启动加速：若上次已验证过的 Python 路径仍在磁盘且含 clearvoice 包，直接 1ms 秒返，避免每次重启加载 2GB PyTorch/CUDA DLL
  if (!forceRefresh && cfg.cachedProbe?.pythonPath && existsSync(cfg.cachedProbe.pythonPath)) {
    const pyDir = path.dirname(cfg.cachedProbe.pythonPath);
    const venvRoot = path.basename(pyDir).toLowerCase() === "scripts" || path.basename(pyDir).toLowerCase() === "bin"
      ? path.dirname(pyDir)
      : pyDir;
    const spChecks = [
      path.join(venvRoot, "Lib", "site-packages", "clearvoice"),
      path.join(pyDir, "Lib", "site-packages", "clearvoice"),
    ];
    if (spChecks.some((sp) => existsSync(sp)) || process.platform !== "win32") {
      const fastResult = {
        pythonPath: cfg.cachedProbe.pythonPath,
        pythonReady: true,
        cudaAvailable: cfg.cachedProbe.cudaAvailable,
        torchVersion: cfg.cachedProbe.torchVersion,
        basePythonPath: cfg.cachedProbe.pythonPath,
      };
      cachedProbeKey = key;
      cachedProbeAt = Date.now();
      cachedProbeResult = fastResult;
      return fastResult;
    }
  }
  if (!forceRefresh && inflightProbePromise && inflightProbeKey === key) {
    return inflightProbePromise;
  }

  const runProbe = async () => {
    for (const cand of candidates) {
      if (cand.includes(path.sep) && !existsSync(cand)) continue;
      const check = await probePythonForClearVoice(cand);
      if (check.ok) {
        const result = {
          pythonPath: cand,
          pythonReady: true,
          cudaAvailable: check.cuda,
          torchVersion: check.torchVer,
          basePythonPath: cand,
        };
        cachedProbeKey = key;
        cachedProbeAt = Date.now();
        cachedProbeResult = result;
        // 后台持久化已验证结果，下次重启秒级命中
        void (async () => {
          try {
            const latestCfg = await loadVoiceIsolateConfig();
            const nextCfg: VoiceIsolateConfig = {
              ...latestCfg,
              cachedProbe: {
                pythonPath: cand,
                cudaAvailable: check.cuda,
                torchVersion: check.torchVer,
                checkedAt: Date.now(),
              },
            };
            await mkdir(getVoiceIsolateConfigDir(), { recursive: true });
            await writeFile(configFilePath(), `${JSON.stringify(nextCfg, null, 2)}\n`, "utf8");
          } catch { /* ignore */ }
        })();
        return result;
      }
    }

    const basePy = await findBasePythonExecutable();
    const result = {
      pythonPath: null,
      pythonReady: false,
      cudaAvailable: false,
      torchVersion: "",
      basePythonPath: basePy,
    };
    cachedProbeKey = key;
    cachedProbeAt = Date.now();
    cachedProbeResult = result;
    return result;
  };

  inflightProbeKey = key;
  inflightProbePromise = runProbe().finally(() => {
    if (inflightProbeKey === key) inflightProbePromise = null;
  });
  return inflightProbePromise;
}

export async function getVoiceIsolateStatus(options: { forceRefresh?: boolean; projectDir?: string } = {}): Promise<VoiceIsolateStatus> {
  const cfg = await loadVoiceIsolateConfig();
  const scriptPath = resolveVoiceIsolateScriptPath(options.projectDir);
  const searchRoots = Array.from(new Set([
    process.env.KANVIS_AUDIO_CACHE?.trim() || "",
    cfg.modelsDir,
    ...cfg.extraScanDirs,
  ].filter(Boolean)));

  const [pyProbe, se48Hit, ss16Hit] = await Promise.all([
    detectVoiceIsolatePython(cfg, Boolean(options.forceRefresh)),
    findCheckpointDir("MossFormer2_SE_48K", searchRoots, 50 * 1024 * 1024),
    findCheckpointDir("MossFormer2_SS_16K", searchRoots, 150 * 1024 * 1024),
  ]);

  const activeModelsDir = (!cfg.modelsDirCustomized && (se48Hit?.ckptRoot || ss16Hit?.ckptRoot))
    ? (se48Hit?.ckptRoot || ss16Hit?.ckptRoot || cfg.modelsDir)
    : (se48Hit?.ckptRoot || ss16Hit?.ckptRoot || cfg.modelsDir);

  const models: VoiceIsolateModelInfo[] = [
    {
      id: "MossFormer2_SE_48K",
      name: "MossFormer2 SE 48kHz（录音棚降噪去混响）",
      description: "Apache-2.0 开源 · 原生 48kHz 去除混响、键盘敲击与环境底噪，适合日常口播",
      sizeMB: 211,
      installed: Boolean(se48Hit),
      path: se48Hit?.modelDir,
      actualSizeMB: se48Hit ? Math.round(se48Hit.sizeBytes / (1024 * 1024)) : undefined,
    },
    {
      id: "MossFormer2_SS_16K",
      name: "MossFormer2 SS 16kHz（主讲声纹分离 · 去旁人/小孩声）",
      description: "Apache-2.0 开源 · 声纹锚定分离重叠人声，强力剔除背景小孩/旁人/电视人声",
      sizeMB: 639,
      installed: Boolean(ss16Hit),
      path: ss16Hit?.modelDir,
      actualSizeMB: ss16Hit ? Math.round(ss16Hit.sizeBytes / (1024 * 1024)) : undefined,
    },
  ];

  const readySe48 = Boolean(scriptPath && pyProbe.pythonReady && se48Hit);
  const readySpeakerIsolate = Boolean(scriptPath && pyProbe.pythonReady && se48Hit && ss16Hit);

  return {
    readySe48,
    readySpeakerIsolate,
    scriptAvailable: Boolean(scriptPath),
    scriptPath,
    pythonReady: pyProbe.pythonReady,
    pythonPath: pyProbe.pythonPath,
    cudaAvailable: pyProbe.cudaAvailable,
    torchVersion: pyProbe.torchVersion,
    basePythonAvailable: Boolean(pyProbe.basePythonPath),
    activeModelsDir,
    models,
    config: {
      ...cfg,
      modelsDir: cfg.modelsDirCustomized ? cfg.modelsDir : activeModelsDir,
    },
    install: { ...installState },
  };
}

export async function scanVoiceIsolateDir(extraDir?: string, pythonHint?: string): Promise<VoiceIsolateStatus> {
  const cur = await loadVoiceIsolateConfig();
  const nextExtra = [...cur.extraScanDirs];
  let nextPython = cur.pythonPath;
  let nextModelsDir = cur.modelsDir;
  let customized = cur.modelsDirCustomized;

  if (extraDir && extraDir.trim()) {
    const resolved = path.resolve(extraDir.trim());
    if (!nextExtra.some((d) => d.toLowerCase() === resolved.toLowerCase())) {
      nextExtra.unshift(resolved);
    }
    // Check if the user selected a folder containing checkpoints directly
    const hasCkpt = await findCheckpointDir("MossFormer2_SE_48K", [resolved], 50 * 1024 * 1024);
    if (hasCkpt) {
      nextModelsDir = hasCkpt.ckptRoot;
      customized = true;
    }
    // Also check if the folder contains a Python venv with clearvoice
    const pyCand = normalizePythonCandidate(resolved);
    if (existsSync(pyCand) && pyCand !== resolved) {
      const ok = await probePythonForClearVoice(pyCand);
      if (ok.ok) nextPython = pyCand;
    }
  }
  if (pythonHint && pythonHint.trim()) {
    nextPython = normalizePythonCandidate(pythonHint.trim());
  }

  await saveVoiceIsolateConfig({
    modelsDir: nextModelsDir,
    modelsDirCustomized: customized,
    pythonPath: nextPython,
    extraScanDirs: nextExtra,
  });
  return getVoiceIsolateStatus({ forceRefresh: true });
}

export function cancelVoiceIsolateInstall(): VoiceIsolateInstallState {
  if (installAbort) {
    installAbort.abort();
    installAbort = null;
  }
  if (installState.status === "installing") {
    emitInstallState({ status: "canceled", stage: "已取消安装" });
  }
  return { ...installState };
}

export async function startVoiceIsolateInstall(input: {
  mode?: "se_only" | "full" | undefined;
  modelsDir?: string | undefined;
}): Promise<VoiceIsolateInstallState> {
  if (installState.status === "installing") {
    return { ...installState };
  }
  const mode = input.mode ?? "full";
  if (input.modelsDir?.trim()) {
    await saveVoiceIsolateConfig({ modelsDir: input.modelsDir.trim(), modelsDirCustomized: true });
  }
  const cfg = await loadVoiceIsolateConfig();
  const targetDir = cfg.modelsDir;
  await mkdir(targetDir, { recursive: true });

  // Disk space check: venv + PyTorch + ClearerVoice models need ~4.5 GB (full) or ~3.5 GB (se_only)
  try {
    const st = statfsSync(targetDir);
    const freeBytes = Number(st.bavail) * Number(st.bsize);
    const pyCheck = await detectVoiceIsolatePython(cfg, true);
    const needBytes = pyCheck.pythonReady
      ? (mode === "full" ? 1.2 * 1024 ** 3 : 0.4 * 1024 ** 3)
      : (mode === "full" ? 4.5 * 1024 ** 3 : 3.5 * 1024 ** 3);
    if (freeBytes < needBytes) {
      const drive = path.parse(path.resolve(targetDir)).root || targetDir;
      throw new DomainError(
        "EXPORT_DISK_FULL",
        `目标磁盘（${drive}）可用空间不足（仅剩 ${(freeBytes / 1024 ** 3).toFixed(1)} GB，安装 AI 人声隔离引擎需约 ${(needBytes / 1024 ** 3).toFixed(1)} GB）。请先更改模型保存位置到空间充足的盘符。`,
        507,
      );
    }
  } catch (err) {
    if (err instanceof DomainError) throw err;
  }

  const abort = new AbortController();
  installAbort = abort;
  emitInstallState({
    status: "installing",
    mode,
    progress: 5,
    stage: "正在检测 Python 运行环境…",
    error: undefined,
  });

  void (async () => {
    try {
      const pyProbe = await detectVoiceIsolatePython(cfg, true);
      let readyPython = pyProbe.pythonPath;

      if (!readyPython) {
        const basePy = pyProbe.basePythonPath;
        if (!basePy) {
          throw new Error("未检测到本机 Python 3.10–3.12。请先安装 Python 3.11（官网 python.org）或在上方直接关联已有 clearvoice 环境目录。");
        }
        const venvDir = path.join(targetDir, "venv");
        const venvPy = process.platform === "win32"
          ? path.join(venvDir, "Scripts", "python.exe")
          : path.join(venvDir, "bin", "python3");

        if (!existsSync(venvPy)) {
          emitInstallState({ progress: 12, stage: "正在创建独立隔离环境（不影响系统 Python）…" });
          const mk = await runCommand(basePy, ["-m", "venv", venvDir], { cwd: targetDir, signal: abort.signal });
          if (mk.exitCode !== 0) throw new Error(`创建 Python 虚拟环境失败：${(mk.stderr || mk.stdout).slice(-200)}`);
        }

        const pipIndex = ["-i", "https://pypi.tuna.tsinghua.edu.cn/simple", "--trusted-host", "pypi.tuna.tsinghua.edu.cn"];
        emitInstallState({ progress: 24, stage: "正在安装 ClearerVoice-Studio 与音频依赖（国内镜像加速）…" });
        const pipRes = await runCommand(
          venvPy,
          ["-m", "pip", "install", "--upgrade", "clearvoice", "librosa", "soundfile", "scipy", ...pipIndex],
          { cwd: targetDir, signal: abort.signal, maxOutputBytes: 4 * 1024 * 1024 },
        );
        if (pipRes.exitCode !== 0) {
          throw new Error(`安装 clearvoice 失败：${(pipRes.stderr || pipRes.stdout).trim().slice(-240)}`);
        }
        readyPython = venvPy;
        await saveVoiceIsolateConfig({ pythonPath: venvPy });
      }

      const ckptRoot = path.join(targetDir, "clearvoice_checkpoints");
      await mkdir(ckptRoot, { recursive: true });
      const dlEnv = {
        PYTHONUTF8: "1",
        PYTHONIOENCODING: "utf-8",
        HF_HOME: path.join(targetDir, "hf"),
        HF_ENDPOINT: "https://hf-mirror.com",
        MODELSCOPE_CACHE: path.join(targetDir, "modelscope"),
        TORCH_HOME: path.join(targetDir, "torch"),
      };

      emitInstallState({ progress: 55, stage: "正在后台下载 MossFormer2_SE_48K（约 211 MB · 录音棚降噪去混响）…" });
      const seDl = await runCommand(
        readyPython,
        ["-c", "import os; from clearvoice import ClearVoice; ClearVoice(task='speech_enhancement', model_names=['MossFormer2_SE_48K']); print('SE48_OK')"],
        { cwd: ckptRoot, env: dlEnv, signal: abort.signal, maxOutputBytes: 4 * 1024 * 1024 },
      );
      if (seDl.exitCode !== 0) {
        throw new Error(`下载 MossFormer2_SE_48K 失败：${(seDl.stderr || seDl.stdout).trim().slice(-240)}`);
      }

      if (mode === "full") {
        emitInstallState({ progress: 78, stage: "正在后台下载 MossFormer2_SS_16K（约 639 MB · 主讲声纹分离）…" });
        const ssDl = await runCommand(
          readyPython,
          ["-c", "import os; from clearvoice import ClearVoice; ClearVoice(task='speech_separation', model_names=['MossFormer2_SS_16K']); print('SS16_OK')"],
          { cwd: ckptRoot, env: dlEnv, signal: abort.signal, maxOutputBytes: 4 * 1024 * 1024 },
        );
        if (ssDl.exitCode !== 0) {
          throw new Error(`下载 MossFormer2_SS_16K 失败：${(ssDl.stderr || ssDl.stdout).trim().slice(-240)}`);
        }
      }

      cachedProbeAt = 0;
      emitInstallState({
        status: "done",
        progress: 100,
        stage: mode === "full"
          ? "✅ AI 人声降噪（SE_48K）+ 主讲声纹分离（SS_16K）已全部就绪！"
          : "✅ AI 录音棚人声降噪（SE_48K）已就绪！",
      });
    } catch (err) {
      if (abort.signal.aborted) {
        emitInstallState({ status: "canceled", stage: "已取消后台安装" });
      } else {
        emitInstallState({
          status: "error",
          error: err instanceof Error ? err.message : String(err),
          stage: "安装未完成",
        });
      }
    } finally {
      if (installAbort === abort) installAbort = null;
    }
  })();

  return { ...installState };
}
