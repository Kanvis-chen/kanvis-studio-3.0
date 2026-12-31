# Third-party notices

## OpenCut Classic

Kanvis uses OpenCut Classic as an architectural and interaction reference for its timeline editor. Future source files that are copied or substantially derived from OpenCut Classic will retain file-level attribution.

- Project: https://github.com/OpenCut-app/opencut-classic
- License: MIT
- Copyright: 2025-2026 OpenCut

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

## OpenFilm Open HTML Format Interoperability

Kanvis Studio includes a clean-room timeline exporter (`exportArtifactToOpenFilmHtml` in `packages/core/src/interchange.ts`) that outputs HTML documents compatible with the public OpenFilm `film.html` open specification for external editing tool interoperability. No OpenFilm source code is copied or redistributed.

- Specification Reference: https://github.com/openfilm/openfilm (MIT License)

## HyperFrames CLI (Optional External Engine Adapter)

Kanvis Studio includes an adapter (`@visualhyper/hyperframes-adapter`) capable of invoking the open-source HyperFrames CLI out-of-process when present in the user's environment. Kanvis Studio does not include or redistribute proprietary HyperFrames Studio client code.

- Project: https://github.com/heygen-com/hyperframes
- License: Apache License 2.0 (Apache-2.0)

## BYO Remotion Host Compatibility Notice

Kanvis Studio does not bundle, ship, or depend on `remotion` or `@remotion/*` packages. Its BYO-Remotion host mode only inspects local user-owned projects statically and invokes the user's own locally installed Remotion CLI after explicit user confirmation. Users running Remotion are responsible for complying with Remotion's own license terms.

## FFmpeg / FFprobe Standalone CLI Binaries

Kanvis Studio invokes bundled unmodified `ffmpeg` and `ffprobe` executables **strictly as separate external command-line child processes** (`execFile` / `spawn`) and does not statically or dynamically link against any FFmpeg libraries.

### Windows (`win64`) — LGPLv3 (Zero GPL Components)

The Windows desktop installer bundles unmodified standalone `ffmpeg.exe` and `ffprobe.exe` binaries from BtbN FFmpeg-Builds (`win64-lgpl`, compiled with `--enable-version3` and without `--enable-gpl`, `libx264`, or `libx265`). Hardware/system H.264 encoders (`h264_nvenc`, `h264_qsv`, `h264_amf`, `h264_mf`) or BSD-licensed `libopenh264` are used for export.

- Project: https://ffmpeg.org/
- Upstream Build & Source Archive: https://github.com/BtbN/FFmpeg-Builds & https://ffmpeg.org/download.html
- License: GNU Lesser General Public License v3.0 (LGPLv3) — full text bundled at `resources/licenses/FFMPEG-LGPL-3.0.txt`

### macOS (`arm64` & `x64`) — Standalone External CLI Binaries (GPLv3 / LGPLv2.1 → LGPLv3 Roadmap)

Currently, the macOS desktop build workflow (hosted in the private repository `Kanvis-chen/kanvis-studio-mac-build`, `.github/workflows/build-mac.yml`) bundles unmodified standalone `ffmpeg` and `ffprobe` CLI binaries sourced from `ffmpeg-static@5.3.0` (`GPL-3.0-or-later`) and `@ffprobe-installer/darwin-arm64@5.0.1` (`LGPL-2.1`) / `@ffprobe-installer/darwin-x64@5.1.0` (`GPL-3.0`). Export uses Apple native `h264_videotoolbox` hardware encoding where available. Because these unmodified binaries are shipped as independent standalone executables and executed strictly out-of-process over CLI, they remain governed by their own licenses separately from Kanvis Studio.

A pure LGPLv3 macOS build roadmap (`--enable-version3 --enable-videotoolbox --enable-libvpx --enable-libopenh264`, without `--enable-gpl` / `libx264` / `libx265`) is documented at `desktop/licenses/MACOS-FFMPEG-LGPL-GUIDE.md` for CI verification in `kanvis-studio-mac-build`.

- FFmpeg Upstream Source Archive: https://ffmpeg.org/download.html
- Binary Packaging Repositories: https://github.com/eugeneware/ffmpeg-static & https://github.com/ffprobe-installer/ffprobe-installer
- Licenses: GNU General Public License v3.0 (GPLv3) and LGPLv3 — full texts bundled at `resources/licenses/FFMPEG-GPL-3.0.txt` and `resources/licenses/FFMPEG-LGPL-3.0.txt`

## Ink Press Editorial Card Templates (Typography Notice)

Built-in Ink Press editorial card templates (`InkPress*`) use controlled HTML/CSS rendering with zero external JavaScript and reference only user-installed system fonts or open-source SIL OFL font families (`Noto Serif SC`, `Noto Sans SC`, `Source Han Serif SC`, `JetBrains Mono`). No proprietary font files (such as Microsoft YaHei) are bundled or redistributed.

## Offline Speech Recognition (Optional On-Demand Local Engines & Models)

Kanvis Studio supports optional local offline subtitle transcription via permissive MIT-licensed open-source engines and model weights downloaded on demand by the user (or reused from the user's existing local installations). None of these model weights are bundled inside the Kanvis Studio installer.

- **whisper.cpp** — https://github.com/ggml-org/whisper.cpp — License: MIT (Copyright (c) 2023-2026 The ggml authors)
- **OpenAI Whisper Models (GGML / CTranslate2 weights)** — https://github.com/openai/whisper — License: MIT (Copyright (c) 2022 OpenAI)
- **faster-whisper (Optional Local User-Installed Python Runtime)** — https://github.com/SYSTRAN/faster-whisper — License: MIT (Copyright (c) 2023 SYSTRAN)

## Offline AI Speech Enhancement & Main-Speaker Isolation (Optional On-Demand Local Models)

Kanvis Studio optionally integrates ClearerVoice-Studio (`MossFormer2_SE_48K` for 48 kHz neural speech enhancement and `MossFormer2_SS_16K` for main-speaker voice separation) downloaded on demand by the user or linked from an existing local installation. Model checkpoints are not bundled inside the Kanvis Studio installer.

- **ClearerVoice-Studio (`MossFormer2_SE_48K`, `MossFormer2_SS_16K`)** — https://github.com/modelscope/ClearerVoice-Studio — License: Apache License 2.0 (Apache-2.0)

## Core Open-Source Dependencies

Kanvis Studio is built with open-source packages under permissive licenses (MIT / ISC / Apache-2.0 / BSD-3-Clause), including Electron (MIT), React & React DOM (MIT), Vite (MIT), Tailwind CSS (MIT), Zustand (MIT), Zod (MIT), Lucide React (ISC), react-rnd (MIT), TypeScript (Apache-2.0), Model Context Protocol SDK & Ext-Apps (MIT), ajv & ajv-formats (MIT), fast-deep-equal (MIT), fast-uri (BSD-3-Clause), json-schema-traverse (MIT), and zod-to-json-schema (ISC). Full dependency metadata is preserved in the repository `pnpm-lock.yaml`. Electron and Chromium notices are preserved alongside the application binary (`LICENSE.electron.txt` and `LICENSES.chromium.html`).
