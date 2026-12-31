import { spawn } from "node:child_process";
import path from "node:path";

export type CommandResult = {
  exitCode: number;
  stdout: string;
  stderr: string;
};

export type CommandOptions = {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  maxOutputBytes?: number;
  onOutput?: (stream: "stdout" | "stderr", text: string) => void;
};

export async function runCommand(command: string, args: string[], options: CommandOptions): Promise<CommandResult> {
  const child = spawn(command, args, {
    cwd: options.cwd,
    env: options.env ? { ...process.env, ...options.env } : process.env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    shell: false,
  });
  const abort = () => {
    if (!child.pid || child.exitCode !== null) return;
    if (process.platform === "win32") {
      const killer = spawn("taskkill.exe", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore", shell: false });
      killer.unref();
    } else child.kill("SIGTERM");
  };
  options.signal?.addEventListener("abort", abort, { once: true });
  const maxBytes = options.maxOutputBytes ?? 2 * 1024 * 1024;
  let bytes = 0;
  let stdout = "";
  let stderr = "";
  const append = (stream: "stdout" | "stderr", chunk: Buffer | string) => {
    const text = String(chunk);
    bytes += Buffer.byteLength(text);
    if (bytes > maxBytes) {
      child.kill();
      return;
    }
    if (stream === "stdout") stdout += text;
    else stderr += text;
    options.onOutput?.(stream, text);
  };
  child.stdout.on("data", (chunk) => append("stdout", chunk));
  child.stderr.on("data", (chunk) => append("stderr", chunk));
  const exitCode = await new Promise<number>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (bytes > maxBytes) reject(new Error(`Command output exceeded ${maxBytes} bytes.`));
      else if (signal && options.signal?.aborted) reject(options.signal.reason ?? new Error("Command canceled."));
      else resolve(code ?? 1);
    });
  });
  options.signal?.removeEventListener("abort", abort);
  return { exitCode, stdout, stderr };
}

export function npxExecutable(): string {
  return process.platform === "win32" ? process.execPath : "npx";
}

export function npxArguments(args: string[]): string[] {
  if (process.platform !== "win32") return args;
  return [path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npx-cli.js"), ...args];
}

export function ffprobeExecutable(): string {
  if (process.env.KANVIS_FFPROBE_BIN) return process.env.KANVIS_FFPROBE_BIN;
  return process.platform === "win32" ? "ffprobe.exe" : "ffprobe";
}

export function ffmpegExecutable(): string {
  if (process.env.KANVIS_FFMPEG_BIN) return process.env.KANVIS_FFMPEG_BIN;
  return process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg";
}

export type H264Quality = "draft" | "standard" | "high";

export type H264EncoderCodec =
  | "h264_videotoolbox"
  | "h264_nvenc"
  | "h264_qsv"
  | "h264_amf"
  | "h264_mf"
  | "libopenh264"
  | "libx264";

const H264_PROBE_ORDER: H264EncoderCodec[] = process.platform === "darwin"
  ? [
      "h264_videotoolbox",
      "libopenh264",
      "libx264",
    ]
  : [
      "h264_nvenc",
      "h264_qsv",
      "h264_amf",
      "h264_mf",
      "libopenh264",
      "libx264",
    ];

const detectedH264Cache = new Map<string, H264EncoderCodec>();

export function buildH264EncoderArgs(codec: H264EncoderCodec, quality: H264Quality = "standard"): string[] {
  const cq = quality === "high" ? "19" : quality === "draft" ? "28" : "22";
  const bitrate = quality === "high" ? "10M" : quality === "draft" ? "3M" : "6M";
  switch (codec) {
    case "h264_videotoolbox":
      return [
        "-c:v", "h264_videotoolbox",
        "-b:v", bitrate,
        "-pix_fmt", "yuv420p",
      ];
    case "h264_nvenc":
      return [
        "-c:v", "h264_nvenc",
        "-preset", quality === "draft" ? "p1" : quality === "high" ? "p5" : "p4",
        "-rc", "vbr",
        "-cq", cq,
        "-b:v", "0",
        "-pix_fmt", "yuv420p",
      ];
    case "h264_qsv":
      return [
        "-c:v", "h264_qsv",
        "-preset", quality === "draft" ? "veryfast" : "medium",
        "-global_quality", cq,
        "-pix_fmt", "nv12",
      ];
    case "h264_amf":
      return [
        "-c:v", "h264_amf",
        "-quality", quality === "draft" ? "speed" : quality === "high" ? "quality" : "balanced",
        "-rc", "cqp",
        "-qp_i", cq,
        "-qp_p", cq,
        "-pix_fmt", "yuv420p",
      ];
    case "h264_mf":
      return [
        "-c:v", "h264_mf",
        "-b:v", bitrate,
        "-pix_fmt", "yuv420p",
      ];
    case "libopenh264":
      return [
        "-c:v", "libopenh264",
        "-b:v", bitrate,
        "-pix_fmt", "yuv420p",
      ];
    case "libx264":
      return [
        "-c:v", "libx264",
        "-preset", quality === "draft" ? "veryfast" : "medium",
        "-crf", quality === "high" ? "18" : quality === "draft" ? "26" : "21",
        "-pix_fmt", "yuv420p",
      ];
  }
}

export async function detectBestH264Encoder(
  ffmpegBin = ffmpegExecutable(),
  signal?: AbortSignal,
): Promise<H264EncoderCodec> {
  const envForced = process.env.KANVIS_H264_ENCODER?.trim() as H264EncoderCodec | undefined;
  if (envForced && H264_PROBE_ORDER.includes(envForced)) {
    return envForced;
  }
  const cached = detectedH264Cache.get(ffmpegBin);
  if (cached) return cached;

  for (const codec of H264_PROBE_ORDER) {
    try {
      const probeArgs = [
        "-hide_banner",
        "-loglevel", "error",
        "-f", "lavfi",
        "-i", "color=c=black:s=128x128:d=0.1",
        "-frames:v", "1",
        ...buildH264EncoderArgs(codec, "draft"),
        "-f", "null",
        "-",
      ];
      const res = await runCommand(ffmpegBin, probeArgs, {
        cwd: process.cwd(),
        ...(signal ? { signal } : {}),
        maxOutputBytes: 64 * 1024,
      });
      if (res.exitCode === 0) {
        detectedH264Cache.set(ffmpegBin, codec);
        return codec;
      }
    } catch {
      // try next encoder
    }
  }
  detectedH264Cache.set(ffmpegBin, "libopenh264");
  return "libopenh264";
}

export async function resolveH264EncoderArgs(
  quality: H264Quality = "standard",
  ffmpegBin = ffmpegExecutable(),
  signal?: AbortSignal,
): Promise<{ codec: H264EncoderCodec; args: string[] }> {
  const codec = await detectBestH264Encoder(ffmpegBin, signal);
  return { codec, args: buildH264EncoderArgs(codec, quality) };
}
