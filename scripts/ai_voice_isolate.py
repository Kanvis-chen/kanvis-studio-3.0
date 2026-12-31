#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Kanvis Studio — AI Main-Speaker Voice Isolation & Studio Enhancement Engine
Powered by ClearerVoice-Studio (MossFormer2_SE_48K + MossFormer2_SS_16K, Apache-2.0).

Capabilities:
  1. Stage 1 (MossFormer2_SE_48K): 48kHz neural dereverb + clatter/knock/ambient noise removal.
  2. Stage 2 (MossFormer2_SS_16K + Speaker Anchor): Separates overlapping secondary human voices
     (e.g. children talking/shouting, background chatter, TV voices) and keeps ONLY the primary
     speaker matching the voiceprint anchor (MFCC + pitch/spectral profile).
  3. Final mastering: optional gentle highpass + -14/-16 LUFS loudnorm, muxed back with -c:v copy
     for video inputs or clean WAV/MP3 for audio inputs.
"""
import argparse
import os
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

# Resolve cache & ffmpeg dynamically via CLI flags or env (never hardcode private machine paths)
def _bootstrap_cache_root() -> Path:
    for i, a in enumerate(sys.argv):
        if a == "--cache-dir" and i + 1 < len(sys.argv):
            return Path(sys.argv[i + 1]).resolve()
        if a.startswith("--cache-dir="):
            return Path(a.split("=", 1)[1]).resolve()
    env_dir = os.environ.get("KANVIS_AUDIO_CACHE", "").strip()
    if env_dir:
        return Path(env_dir).resolve()
    return Path(tempfile.gettempdir()) / "kanvis-voice-isolate"


CACHE_ROOT = _bootstrap_cache_root()
# Support both <dir>/checkpoints/MossFormer2_* and <dir>/clearvoice_checkpoints/checkpoints/MossFormer2_*
if (CACHE_ROOT / "checkpoints").is_dir():
    CKPT_ROOT = CACHE_ROOT
else:
    CKPT_ROOT = CACHE_ROOT / "clearvoice_checkpoints"
CACHE_ROOT.mkdir(parents=True, exist_ok=True)
os.environ.setdefault("HF_HOME", str(CACHE_ROOT / "hf"))
os.environ.setdefault("HF_ENDPOINT", "https://hf-mirror.com")
os.environ.setdefault("MODELSCOPE_CACHE", str(CACHE_ROOT / "modelscope"))
os.environ.setdefault("TORCH_HOME", str(CACHE_ROOT / "torch"))

FFMPEG_BIN = os.environ.get("KANVIS_FFMPEG", "ffmpeg").strip() or "ffmpeg"

import librosa
import numpy as np
import soundfile as sf
from scipy.signal import resample_poly


def run_ffmpeg(args: list[str]) -> None:
    cmd = [FFMPEG_BIN, "-y", "-hide_banner", "-loglevel", "error"] + args
    proc = subprocess.run(cmd, capture_output=True, text=True)
    if proc.returncode != 0:
        raise RuntimeError(f"FFmpeg failed: {proc.stderr[-300:]}")


def extract_mono_wav(src: Path, dst: Path, sr: int) -> None:
    run_ffmpeg(["-i", str(src), "-vn", "-ac", "1", "-ar", str(sr), "-c:a", "pcm_s16le", str(dst)])


def compute_speaker_signature(y: np.ndarray, sr: int) -> np.ndarray:
    """Compute a robust, fast voiceprint vector (MFCC mean + low/mid spectral energy ratio)."""
    if len(y) < sr * 0.25 or float(np.sqrt(np.mean(y ** 2))) < 1e-4:
        return np.zeros(22, dtype=np.float32)
    # Trim silence to focus strictly on voiced speech frames
    intervals = librosa.effects.split(y, top_db=28)
    if len(intervals) > 0:
        voiced = np.concatenate([y[a:b] for a, b in intervals])
        if len(voiced) >= sr * 0.2:
            y = voiced
    mfcc = librosa.feature.mfcc(y=y.astype(np.float32), sr=sr, n_mfcc=20)
    mfcc_mean = np.mean(mfcc, axis=1)
    # Normalize MFCC excluding C0 energy so loudness doesn't bias speaker match
    mfcc_norm = mfcc_mean.copy()
    mfcc_norm[0] = 0.0
    nrm = np.linalg.norm(mfcc_norm) + 1e-8
    mfcc_norm = mfcc_norm / nrm
    # Spectral centroid (lower for adult male, higher for child/female) & low-band energy (80-350Hz)
    S = np.abs(librosa.stft(y.astype(np.float32), n_fft=512))
    freqs = librosa.fft_frequencies(sr=sr, n_fft=512)
    low_mask = (freqs >= 80) & (freqs <= 350)
    high_mask = (freqs >= 1200) & (freqs <= 4500)
    low_ratio = float(np.mean(S[low_mask]) / (np.mean(S[high_mask]) + 1e-6))
    cent = float(np.mean(librosa.feature.spectral_centroid(S=S, sr=sr))) / 4000.0
    return np.concatenate([mfcc_norm, np.array([low_ratio * 0.25, cent * 0.5], dtype=np.float32)])


def build_anchor_signature(y_full: np.ndarray, sr: int, ref_wav: Path | None = None) -> np.ndarray:
    if ref_wav and ref_wav.exists():
        ry, rsr = sf.read(str(ref_wav), dtype="float32")
        if ry.ndim > 1:
            ry = np.mean(ry, axis=1)
        if rsr != sr:
            ry = librosa.resample(ry, orig_sr=rsr, target_sr=sr)
        return compute_speaker_signature(ry, sr)
    # Auto-anchor from the clean, most-consistent speech segments (median of 4s windows)
    win = sr * 4
    sigs = []
    for start in range(0, max(1, len(y_full) - win + 1), win):
        seg = y_full[start : start + win]
        rms = float(np.sqrt(np.mean(seg ** 2)))
        if rms > 0.015:
            s = compute_speaker_signature(seg, sr)
            if np.linalg.norm(s) > 0.1:
                sigs.append(s)
    if not sigs:
        return compute_speaker_signature(y_full, sr)
    return np.median(np.stack(sigs, axis=0), axis=0).astype(np.float32)


def cosine_sim(a: np.ndarray, b: np.ndarray) -> float:
    na, nb = np.linalg.norm(a), np.linalg.norm(b)
    if na < 1e-8 or nb < 1e-8:
        return -1.0
    return float(np.dot(a, b) / (na * nb))


def run_mossformer_se48(in_wav_48k: Path, out_wav_48k: Path, ckpt_cwd: Path) -> None:
    from clearvoice import ClearVoice

    orig_cwd = os.getcwd()
    ckpt_cwd.mkdir(parents=True, exist_ok=True)
    os.chdir(str(ckpt_cwd))
    try:
        cv = ClearVoice(task="speech_enhancement", model_names=["MossFormer2_SE_48K"])
        out_wave = cv(input_path=str(in_wav_48k), online_write=False)
        cv.write(out_wave, output_path=str(out_wav_48k))
    finally:
        os.chdir(orig_cwd)


def run_mossformer_ss16_speaker_locked(
    in_wav_48k: Path,
    out_wav_48k: Path,
    anchor_ref_wav: Path | None,
    ckpt_cwd: Path,
    chunk_sec: float = 16.0,
    overlap_sec: float = 2.0,
) -> dict:
    """
    Separate overlapping secondary voices using MossFormer2_SS_16K in crossfaded chunks,
    auto-select the track matching the primary speaker anchor, and restore crisp 48kHz air
    from the SE_48K track strictly where secondary voice is absent.
    """
    from clearvoice import ClearVoice

    y48, sr48 = sf.read(str(in_wav_48k), dtype="float32")
    if y48.ndim > 1:
        y48 = np.mean(y48, axis=1)
    if sr48 != 48000:
        y48 = librosa.resample(y48, orig_sr=sr48, target_sr=48000)
        sr48 = 48000

    # Downsample cleanly 48k -> 16k (exact factor 3)
    y16 = resample_poly(y48, 1, 3).astype(np.float32)
    sr16 = 16000
    anchor = build_anchor_signature(y16, sr16, anchor_ref_wav)

    orig_cwd = os.getcwd()
    ckpt_cwd.mkdir(parents=True, exist_ok=True)
    os.chdir(str(ckpt_cwd))
    try:
        cv_ss = ClearVoice(task="speech_separation", model_names=["MossFormer2_SS_16K"])

        n16 = len(y16)
        chunk_len = int(chunk_sec * sr16)
        ov_len = int(overlap_sec * sr16)
        step = max(sr16, chunk_len - ov_len)

        out16 = np.zeros(n16, dtype=np.float32)
        other16 = np.zeros(n16, dtype=np.float32)
        weight = np.zeros(n16, dtype=np.float32)

        tmp_dir = Path(tempfile.mkdtemp(prefix="kv_ss_", dir=str(CACHE_ROOT)))
        try:
            chunks = list(range(0, n16, step))
            secondary_active_chunks = 0
            for ci, start in enumerate(chunks):
                end = min(n16, start + chunk_len)
                seg = y16[start:end]
                if len(seg) < sr16 * 0.5:
                    win = np.ones(len(seg), dtype=np.float32)
                    out16[start:end] += seg * win
                    weight[start:end] += win
                    continue

                seg_path = tmp_dir / f"c_{ci:04d}.wav"
                sf.write(str(seg_path), seg, sr16)
                res = cv_ss(input_path=str(seg_path), online_write=False)

                # Extract the 2 separated speakers from ClearVoice output
                if isinstance(res, dict):
                    arr = next(iter(res.values()))
                else:
                    arr = res
                if isinstance(arr, (list, tuple)) and len(arr) >= 2:
                    s0 = np.asarray(arr[0], dtype=np.float32).reshape(-1)
                    s1 = np.asarray(arr[1], dtype=np.float32).reshape(-1)
                else:
                    arr = np.asarray(arr, dtype=np.float32)
                    if arr.ndim == 3 and arr.shape[0] == 2:
                        s0, s1 = arr[0].reshape(-1), arr[1].reshape(-1)
                    elif arr.ndim == 3 and arr.shape[1] == 2:
                        s0, s1 = arr[0, 0].reshape(-1), arr[0, 1].reshape(-1)
                    elif arr.ndim == 2 and arr.shape[0] == 2:
                        s0, s1 = arr[0], arr[1]
                    elif arr.ndim == 2 and arr.shape[1] == 2:
                        s0, s1 = arr[:, 0], arr[:, 1]
                    else:
                        s0 = arr.reshape(-1)
                        s1 = np.zeros_like(s0)

                L = min(len(seg), len(s0), len(s1))
                s0, s1 = s0[:L], s1[:L]
                rms0 = float(np.sqrt(np.mean(s0 ** 2)))
                rms1 = float(np.sqrt(np.mean(s1 ** 2)))

                # Pick primary speaker using voiceprint similarity + energy fallback
                if rms0 < 1e-3 and rms1 < 1e-3:
                    main_s, oth_s = seg[:L], np.zeros(L, dtype=np.float32)
                elif rms1 < rms0 * 0.12:
                    main_s, oth_s = s0, s1
                elif rms0 < rms1 * 0.12:
                    main_s, oth_s = s1, s0
                else:
                    secondary_active_chunks += 1
                    sim0 = cosine_sim(compute_speaker_signature(s0, sr16), anchor)
                    sim1 = cosine_sim(compute_speaker_signature(s1, sr16), anchor)
                    if sim0 >= sim1:
                        main_s, oth_s = s0, s1
                    else:
                        main_s, oth_s = s1, s0

                # Smooth raised-cosine crossfade window
                w = np.ones(L, dtype=np.float32)
                if start > 0 and ov_len > 0:
                    fade = min(ov_len, L // 2)
                    w[:fade] = np.linspace(0.0, 1.0, fade, dtype=np.float32)
                if end < n16 and ov_len > 0:
                    fade = min(ov_len, L // 2)
                    w[-fade:] = np.linspace(1.0, 0.0, fade, dtype=np.float32)

                out16[start : start + L] += main_s * w
                other16[start : start + L] += oth_s * w
                weight[start : start + L] += w
        finally:
            shutil.rmtree(tmp_dir, ignore_errors=True)
    finally:
        os.chdir(orig_cwd)

    weight = np.maximum(weight, 1e-6)
    out16 /= weight
    other16 /= weight

    # Upsample clean primary speaker 16k -> 48k and selectively blend >7.2kHz air from SE_48K
    # ONLY where the secondary speaker is silent (prevents high-pitched child voice bleed!).
    out48 = resample_poly(out16, 3, 1).astype(np.float32)
    L48 = min(len(y48), len(out48))
    out48 = out48[:L48]
    y48 = y48[:L48]

    # Compute smooth envelope of secondary voice at 16k -> upsample mask to 48k
    hop = 160  # 10ms
    oth_rms = librosa.feature.rms(y=other16, frame_length=400, hop_length=hop)[0]
    main_rms = librosa.feature.rms(y=out16, frame_length=400, hop_length=hop)[0]
    # gate = 1 when secondary voice is quiet, 0 when secondary voice is active
    sec_ratio = oth_rms / (main_rms + 0.015)
    gate_frames = np.clip(1.0 - (sec_ratio - 0.12) * 3.0, 0.0, 1.0).astype(np.float32)
    gate48 = np.interp(
        np.linspace(0, len(gate_frames) - 1, L48),
        np.arange(len(gate_frames)),
        gate_frames,
    ).astype(np.float32)

    # Blend: when secondary voice is silent (gate≈1), use crystal-clear 48kHz SE_48K directly!
    # When secondary voice is present (gate≈0), switch seamlessly to speaker-locked SS_16K track!
    final48 = gate48 * y48 + (1.0 - gate48) * out48
    peak = float(np.max(np.abs(final48))) + 1e-8
    if peak > 0.98:
        final48 = final48 * (0.98 / peak)
    sf.write(str(out_wav_48k), final48, 48000, subtype="PCM_16")
    return {
        "chunks": len(chunks),
        "secondary_active_chunks": secondary_active_chunks,
        "secondary_suppressed_pct": round(float(np.mean(1.0 - gate48)) * 100.0, 1),
    }


def main():
    global FFMPEG_BIN
    ap = argparse.ArgumentParser(description="Kanvis Studio AI Main-Speaker Voice Isolation")
    ap.add_argument("--input", required=True, help="Input audio or video file")
    ap.add_argument("--output", required=True, help="Output cleaned audio or video file")
    ap.add_argument("--mode", default="speaker_isolate", choices=["se_only", "speaker_isolate"],
                    help="se_only = 48kHz dereverb/denoise; speaker_isolate = SE_48K + SS_16K main-speaker lock")
    ap.add_argument("--ref-voice", default="", help="Optional clean 5-20s WAV of the target speaker")
    ap.add_argument("--lufs", type=float, default=-16.0, help="Target integrated loudness (LUFS)")
    ap.add_argument("--cache-dir", default="", help="Model checkpoint & temp cache directory")
    ap.add_argument("--ffmpeg", default="", help="Explicit path to bundled ffmpeg executable")
    args = ap.parse_args()
    if args.ffmpeg:
        FFMPEG_BIN = args.ffmpeg

    t0 = time.time()
    src = Path(args.input).resolve()
    dst = Path(args.output).resolve()
    dst.parent.mkdir(parents=True, exist_ok=True)
    ref_p = Path(args.ref_voice).resolve() if args.ref_voice else None

    work_dir = Path(tempfile.mkdtemp(prefix="kv_isolate_", dir=str(CACHE_ROOT)))
    try:
        raw_48k = work_dir / "raw_48k.wav"
        se_48k = work_dir / "se_48k.wav"
        clean_48k = work_dir / "clean_48k.wav"
        master_48k = work_dir / "master_48k.wav"

        print(f"[1/4] Extracting 48kHz mono WAV from {src.name}...", flush=True)
        extract_mono_wav(src, raw_48k, 48000)

        print("[2/4] Running MossFormer2_SE_48K (dereverb + clatter/noise removal)...", flush=True)
        run_mossformer_se48(raw_48k, se_48k, CKPT_ROOT)

        ss_stats = {}
        if args.mode == "speaker_isolate":
            print("[3/4] Running MossFormer2_SS_16K (main-speaker lock, removing background voices)...", flush=True)
            ss_stats = run_mossformer_ss16_speaker_locked(se_48k, clean_48k, ref_p, CKPT_ROOT)
            print(f"      SS stats: {ss_stats}", flush=True)
        else:
            shutil.copy2(se_48k, clean_48k)

        print(f"[4/4] Mastering to {args.lufs} LUFS -> {dst.name}...", flush=True)
        af = f"highpass=f=75,loudnorm=I={args.lufs}:TP=-1.5:LRA=9:linear=false"
        is_audio = dst.suffix.lower() in {".wav", ".mp3", ".m4a", ".aac", ".flac", ".ogg"}
        if is_audio:
            suf = dst.suffix.lower()
            extra = ["-c:a", "libmp3lame", "-b:a", "192k"] if suf == ".mp3" else (
                ["-c:a", "pcm_s16le"] if suf == ".wav" else ["-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart"]
            )
            run_ffmpeg(["-i", str(clean_48k), "-af", af, "-ar", "48000", "-ac", "2"] + extra + [str(dst)])
        else:
            run_ffmpeg([
                "-i", str(src), "-i", str(clean_48k),
                "-map", "0:v:0", "-map", "1:a:0",
                "-c:v", "copy",
                "-af", af, "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-ac", "2",
                "-shortest", "-movflags", "+faststart", str(dst)
            ])

        elapsed = time.time() - t0
        print(f"[DONE] {dst} ({dst.stat().st_size/1024/1024:.2f} MB) in {elapsed:.1f}s", flush=True)
    finally:
        shutil.rmtree(work_dir, ignore_errors=True)


if __name__ == "__main__":
    main()
