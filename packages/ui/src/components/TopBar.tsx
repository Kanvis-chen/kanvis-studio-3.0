import type { Job } from "@visualhyper/core";
import { AlertTriangle, CheckCircle2, ChevronDown, Cloud, Download, ExternalLink, FileVideo2, FolderOpen, Image as ImageIcon, KeyRound, LoaderCircle, PanelLeft, Redo2, RefreshCw, Send, Sparkles, Undo2, Upload, Workflow, X } from "lucide-react";
import { useEffect, useMemo, useState, type FormEvent } from "react";
import { createPortal } from "react-dom";

import {
  cancelRender,
  exportMediaBundleApi,
  generateDualCoversApi,
  generatePublishCopyApi,
  getAIConfig,
  getArtifact,
  getExportDiskInfoApi,
  getProjectCovers,
  openExistingProject,
  startRender,
  uploadProjectCoverApi,
  type AudioExportFormatClient,
  type CaptionExportFormatClient,
  type ExportDiskInfoClient,
  type ExportedMediaFileClient,
  type ExportFormat,
  type MultiPlatformPublishCopyClient,
  type ProjectCoversStateClient,
  type ResolvedArtifactClient,
} from "../api";
import { isDesktopHostMode, isEmbedMode, useEditorStore } from "../store";
import { KANVIS_HOMEPAGE_URL } from "../website";

export function exportUnavailableReason(artifact: ResolvedArtifactClient["artifact"] | null): string | null {
  if (!artifact) return "正在读取视频项目。";
  if (!artifact.capabilities.render) return "当前视频项目仅支持预览，不能导出。";
  if (!artifact.compositionId) return "视频项目缺少合成标识。";
  if (!["preview-ready", "rendered", "failed"].includes(artifact.status)) return `视频项目状态为 ${artifact.status}，暂时不能导出。`;
  return null;
}

export function TopBar() {
  const { project, mode, connection, connectionMessage, setMode, undo, redo, load } = useEditorStore();
  const [renderable, setRenderable] = useState(false);
  const [resolvedArtifact, setResolvedArtifact] = useState<ResolvedArtifactClient | null>(null);
  const [artifactHistory, setArtifactHistory] = useState({ undo: false, redo: false });
  const [renderError, setRenderError] = useState("");
  const [exportOpen, setExportOpen] = useState(false);
  const [exportQuality, setExportQuality] = useState<"draft" | "standard" | "high">("standard");
  const [exportFormat, setExportFormat] = useState<ExportFormat>("mp4");
  const [trackedRenderId, setTrackedRenderId] = useState("");
  const [startingRender, setStartingRender] = useState(false);
  const [projectMenuOpen, setProjectMenuOpen] = useState(false);
  const [projectPath, setProjectPath] = useState("");
  const [openingProject, setOpeningProject] = useState(false);
  const [projectOpenMessage, setProjectOpenMessage] = useState("");
  const [aiRelayReady, setAiRelayReady] = useState(false);
  const [aiRelayModel, setAiRelayModel] = useState("");
  const activeRender = useMemo(() => [...project.jobs].reverse().find((job) => job.type === "render" && ["queued", "running"].includes(job.status)), [project.jobs]);
  const trackedRender = useMemo(() => trackedRenderId ? project.jobs.find((job) => job.id === trackedRenderId) : undefined, [project.jobs, trackedRenderId]);

  useEffect(() => {
    const refreshAI = () => void getAIConfig().then((cfg) => {
      setAiRelayReady(Boolean(cfg.baseUrl && cfg.hasApiKey && cfg.model));
      setAiRelayModel(cfg.model || "");
    }).catch(() => undefined);
    refreshAI();
    window.addEventListener("kanvis:ai-config-changed", refreshAI);
    return () => window.removeEventListener("kanvis:ai-config-changed", refreshAI);
  }, []);

  useEffect(() => {
    const applyResolved = (result: ResolvedArtifactClient | null) => {
      setResolvedArtifact(result);
      setRenderable(exportUnavailableReason(result?.artifact ?? null) === null);
      setArtifactHistory({ undo: Boolean(result?.artifact.history.length), redo: Boolean(result?.artifact.redoStack.length) });
    };
    const refresh = () => void getArtifact().then(applyResolved).catch(() => { setResolvedArtifact(null); setRenderable(false); setArtifactHistory({ undo: false, redo: false }); });
    const onArtifactChanged = (event: Event) => {
      const detail = (event as CustomEvent<ResolvedArtifactClient | null | undefined>).detail;
      if (detail && typeof detail === "object" && "artifact" in detail) applyResolved(detail);
      else refresh();
    };
    refresh();
    window.addEventListener("kanvis:artifact-changed", onArtifactChanged);
    return () => { window.removeEventListener("kanvis:artifact-changed", onArtifactChanged); };
  }, [project.revision]);

  async function handleStartRender() {
    if (activeRender || startingRender) return;
    setRenderError("");
    setStartingRender(true);
    try {
      const job = await startRender(exportQuality, exportFormat);
      setTrackedRenderId(job.id);
      await load(true);
    } catch (error) {
      setRenderError(error instanceof Error ? error.message : "渲染操作失败");
    } finally {
      setStartingRender(false);
    }
  }

  async function handleCancelRender() {
    if (!activeRender) return;
    setRenderError("");
    try {
      await cancelRender(activeRender.id);
      await load(true);
    } catch (error) {
      setRenderError(error instanceof Error ? error.message : "取消导出失败");
    }
  }

  async function handleOpenProject(event: FormEvent) {
    event.preventDefault();
    if (!projectPath.trim() || openingProject) return;
    setOpeningProject(true);
    setProjectOpenMessage("");
    try {
      const result = await openExistingProject(projectPath.trim());
      if (result.url) window.location.assign(result.url);
      else setProjectOpenMessage("已交给 Codex 打开该工程；当前项目不会被覆盖。");
    } catch (error) {
      setProjectOpenMessage(error instanceof Error ? error.message : "工程打开失败。");
    } finally {
      setOpeningProject(false);
    }
  }

  useEffect(() => {
    const onOpenExport = () => {
      if (activeRender) setTrackedRenderId(activeRender.id);
      setExportOpen(true);
    };
    window.addEventListener("kanvis:open-export", onOpenExport);
    return () => window.removeEventListener("kanvis:open-export", onOpenExport);
  }, [activeRender]);

  // 渲染进行中时每秒兜底刷新一次项目与进度（空闲时 0 轮询），确保进度条丝滑更新
  useEffect(() => {
    if (!activeRender && !startingRender) return;
    const timer = window.setInterval(() => void load(true), 900);
    return () => window.clearInterval(timer);
  }, [activeRender, startingRender, load]);

  // 渲染完成瞬间立即刷新 artifact 输出路径，确保「打开成片位置」按钮秒级就绪
  useEffect(() => {
    if (trackedRender?.status === "succeeded") {
      void getArtifact().then((res) => {
        if (res) setResolvedArtifact(res);
      }).catch(() => undefined);
    }
  }, [trackedRender?.status, trackedRender?.finishedAt]);

  const embedded = isEmbedMode();
  const desktopHost = isDesktopHostMode();
  const displayedRender = activeRender ?? trackedRender;
  const closeExport = () => {
    if (activeRender) return;
    setExportOpen(false);
    if (trackedRender && !["queued", "running"].includes(trackedRender.status)) setTrackedRenderId("");
  };

  if (desktopHost) {
    return (
      <ExportDialog
        active={Boolean(activeRender)}
        artifact={resolvedArtifact}
        embedded={embedded}
        error={renderError}
        format={exportFormat}
        job={displayedRender}
        onCancel={() => void handleCancelRender()}
        onClose={closeExport}
        onStart={() => void handleStartRender()}
        open={exportOpen}
        quality={exportQuality}
        setFormat={setExportFormat}
        setQuality={setExportQuality}
        starting={startingRender}
      />
    );
  }

  return (
    <header className="topbar">
      <a className="brand-lockup" href={KANVIS_HOMEPAGE_URL} target="_blank" rel="noopener noreferrer" title="打开 Kanvis 官网"><div className="brand-mark"><FileVideo2 size={18} strokeWidth={2.4} /></div><span className="brand-name">KANVIS</span><span className="phase-chip">KANVIS STUDIO</span><ExternalLink size={12} /></a>
      {embedded ? null : <button aria-expanded={projectMenuOpen} className="project-switcher" onClick={() => setProjectMenuOpen((value) => !value)} type="button"><span>打开视频项目</span><ChevronDown size={14} /></button>}
      {embedded || !projectMenuOpen ? null : <form className="project-open-menu" onSubmit={handleOpenProject}>
        <div><FolderOpen size={16} /><span><strong>打开已有 Kanvis 工程</strong><small>完整工程目录可无损继续编辑</small></span></div>
        <label htmlFor="project-directory">工程文件夹路径</label>
        <input autoFocus id="project-directory" onChange={(event) => setProjectPath(event.target.value)} placeholder="例如 D:\\视频项目\\我的工程" value={projectPath} />
        <button disabled={!projectPath.trim() || openingProject} type="submit">{openingProject ? "正在打开…" : "打开工程"}</button>
        <p><b>完整工程目录</b>：保留字幕、特效、轨道与撤销历史。<br /><b>只有 MP4</b>：请作为视频素材导入，无法恢复原图层。</p>
        {projectOpenMessage ? <em>{projectOpenMessage}</em> : null}
      </form>}
      <div className="topbar-spacer" />
      <div className={`connection-pill ${renderError ? "error" : connection}`}><Cloud size={13} /><span>{renderError || (activeRender ? `${activeRender.message} · ${Math.round(activeRender.progress * 100)}%` : connectionMessage)}</span></div>
      {embedded ? null : <div className="segmented-control" aria-label="视图模式"><button className={mode === "editor" ? "active" : ""} onClick={() => setMode("editor")} type="button"><PanelLeft size={14} />视频工作台</button><button className={mode === "wizard" ? "active" : ""} onClick={() => setMode("wizard")} type="button"><Workflow size={14} />工作流与服务</button></div>}
      {mode === "wizard" ? <div className="history-actions"><button aria-label="撤销" disabled={!project.history.length} onClick={() => void undo()} title="撤销（Ctrl+Z）" type="button"><Undo2 size={16} /></button><button aria-label="重做" disabled={!project.redoStack.length} onClick={() => void redo()} title="重做（Ctrl+Shift+Z / Ctrl+Y）" type="button"><Redo2 size={16} /></button></div> : null}
      {mode === "editor" ? <button className={`topbar-ai-config-btn ${aiRelayReady ? "ready" : ""}`} onClick={() => window.dispatchEvent(new CustomEvent("kanvis:open-ai-config"))} title={aiRelayReady ? `已接入 AI 模型 (${aiRelayModel}) · 点击修改` : "配置 AI 模型接口"} type="button"><KeyRound size={12} /><span>{aiRelayReady ? (aiRelayModel ? aiRelayModel.slice(0, 12) : "模型已连接") : "AI 模型设置"}</span></button> : null}
      {mode === "editor" ? <button className={`export-button ${activeRender ? "rendering" : ""}`} disabled={!activeRender && !renderable} onClick={() => { if (activeRender) setTrackedRenderId(activeRender.id); setExportOpen(true); }} type="button">{activeRender ? <><LoaderCircle className="spin" size={13} /> 导出 {Math.round(activeRender.progress * 100)}%</> : <>导出视频 <span>{exportFormat.toUpperCase()}</span></>}</button> : null}
      <ExportDialog
        active={Boolean(activeRender)}
        artifact={resolvedArtifact}
        embedded={embedded}
        error={renderError}
        format={exportFormat}
        job={displayedRender}
        onCancel={() => void handleCancelRender()}
        onClose={closeExport}
        onStart={() => void handleStartRender()}
        open={exportOpen}
        quality={exportQuality}
        setFormat={setExportFormat}
        setQuality={setExportQuality}
        starting={startingRender}
      />
    </header>
  );
}

function ExportDialog({ active, artifact, embedded, error, format, job, onCancel, onClose, onStart, open, quality, setFormat, setQuality, starting }: {
  active: boolean;
  artifact: ResolvedArtifactClient | null;
  embedded: boolean;
  error: string;
  format: ExportFormat;
  job?: Job | undefined;
  onCancel: () => void;
  onClose: () => void;
  onStart: () => void;
  open: boolean;
  quality: "draft" | "standard" | "high";
  setFormat: (format: ExportFormat) => void;
  setQuality: (quality: "draft" | "standard" | "high") => void;
  starting: boolean;
}) {
  if (!open) return null;
  return (
    <ExportDialogInner
      active={active}
      artifact={artifact}
      embedded={embedded}
      error={error}
      format={format}
      job={job}
      onCancel={onCancel}
      onClose={onClose}
      onStart={onStart}
      quality={quality}
      setFormat={setFormat}
      setQuality={setQuality}
      starting={starting}
    />
  );
}

function ExportDialogInner({ active, artifact, embedded, error, format, job, onCancel, onClose, onStart, quality, setFormat, setQuality, starting }: {
  active: boolean;
  artifact: ResolvedArtifactClient | null;
  embedded: boolean;
  error: string;
  format: ExportFormat;
  job?: Job | undefined;
  onCancel: () => void;
  onClose: () => void;
  onStart: () => void;
  quality: "draft" | "standard" | "high";
  setFormat: (format: ExportFormat) => void;
  setQuality: (quality: "draft" | "standard" | "high") => void;
  starting: boolean;
}) {
  const [covers, setCovers] = useState<ProjectCoversStateClient | null>(null);
  const [coverTitle, setCoverTitle] = useState("");
  const [coverHighlight, setCoverHighlight] = useState("");
  const [includeDualCovers, setIncludeDualCovers] = useState(true);
  const [includeVideo, setIncludeVideo] = useState(true);
  const [includeAudio, setIncludeAudio] = useState(false);
  const [audioFormat, setAudioFormat] = useState<AudioExportFormatClient>("mp3");
  const [includeCaptions, setIncludeCaptions] = useState(false);
  const [captionFormat, setCaptionFormat] = useState<CaptionExportFormatClient>("srt");
  const [mediaExporting, setMediaExporting] = useState(false);
  const [mediaExportError, setMediaExportError] = useState("");
  const [exportedExtraFiles, setExportedExtraFiles] = useState<ExportedMediaFileClient[]>([]);
  const [nonVideoSucceeded, setNonVideoSucceeded] = useState(false);
  const [customExportDir, setCustomExportDir] = useState<string>(() => {
    try { return window.localStorage.getItem("kanvis_media_export_dir") || ""; } catch { return ""; }
  });
  const [exportDiskInfo, setExportDiskInfo] = useState<ExportDiskInfoClient | null>(null);
  const [coverBusy, setCoverBusy] = useState(false);
  const [coverFeedback, setCoverFeedback] = useState<{
    kind: "ok" | "guide" | "err";
    text: string;
    action?: { label: string; onClick: () => void };
  } | null>(null);
  const [publishCopy, setPublishCopy] = useState<MultiPlatformPublishCopyClient | null>(null);
  const [publishCopyBusy, setPublishCopyBusy] = useState(false);
  const [publishPlatform, setPublishPlatform] = useState<"douyin" | "xiaohongshu" | "wechatVideo" | "wechatArticle">("xiaohongshu");
  const [lightboxCover, setLightboxCover] = useState<{ url: string; label: string } | null>(null);
  const [distPluginOnline, setDistPluginOnline] = useState<boolean | null>(null);
  const desktopHost = isDesktopHostMode();
  const [proUnlocked, setProUnlocked] = useState<boolean>(() => {
    if (!isDesktopHostMode()) return true;
    const lic = (window as unknown as { __KANVIS_LICENSE__?: { canUsePro?: boolean; devBypass?: boolean } }).__KANVIS_LICENSE__;
    return Boolean(lic && (lic.canUsePro || lic.devBypass));
  });

  useEffect(() => {
    if (!desktopHost) return;
    let alive = true;
    const ctrl = new AbortController();
    const timer = window.setTimeout(() => ctrl.abort(), 1200);
    void fetch("http://127.0.0.1:18765/api/studio/ping", { signal: ctrl.signal })
      .then((r) => (r.ok ? r.json() : null))
      .then((d: { pluginOnline?: boolean } | null) => {
        if (alive) setDistPluginOnline(Boolean(d?.pluginOnline));
      })
      .catch(() => {
        if (alive) setDistPluginOnline(false);
      })
      .finally(() => window.clearTimeout(timer));
    return () => {
      alive = false;
      ctrl.abort();
      window.clearTimeout(timer);
    };
  }, [desktopHost]);

  useEffect(() => {
    if (!desktopHost) return;
    const onLicUpdated = (ev: Event) => {
      const detail = (ev as CustomEvent<{ canUsePro?: boolean; devBypass?: boolean }>).detail;
      const lic = detail ?? (window as unknown as { __KANVIS_LICENSE__?: { canUsePro?: boolean; devBypass?: boolean } }).__KANVIS_LICENSE__;
      setProUnlocked(Boolean(lic && (lic.canUsePro || lic.devBypass)));
    };
    const onExportDirPicked = (ev: Event) => {
      const picked = String((ev as CustomEvent<{ path?: string }>).detail?.path || "").trim();
      if (!picked) return;
      setCustomExportDir(picked);
      setMediaExportError("");
      try { window.localStorage.setItem("kanvis_media_export_dir", picked); } catch { /* ignore */ }
    };
    window.addEventListener("kanvis:license-updated", onLicUpdated);
    window.addEventListener("kanvis:export-dir-picked", onExportDirPicked);
    return () => {
      window.removeEventListener("kanvis:license-updated", onLicUpdated);
      window.removeEventListener("kanvis:export-dir-picked", onExportDirPicked);
    };
  }, [desktopHost]);

  useEffect(() => {
    let alive = true;
    const timer = window.setTimeout(() => {
      void getExportDiskInfoApi(customExportDir || undefined)
        .then((info) => { if (alive) setExportDiskInfo(info); })
        .catch(() => undefined);
    }, 120);
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [customExportDir, includeAudio, includeCaptions]);

  const updateCustomExportDir = (next: string) => {
    setCustomExportDir(next);
    setMediaExportError("");
    try {
      if (next.trim()) window.localStorage.setItem("kanvis_media_export_dir", next.trim());
      else window.localStorage.removeItem("kanvis_media_export_dir");
    } catch { /* ignore */ }
  };

  const requireExportPro = (featureName: string): boolean => {
    if (!desktopHost || proUnlocked) return true;
    window.open(`kanvis://require-pro?feature=${encodeURIComponent(featureName)}`);
    return false;
  };

  const revealLocalFile = (absPath?: string) => {
    if (!absPath) return;
    window.open(`kanvis://reveal-file?path=${encodeURIComponent(absPath)}`);
  };

  const revealProjectFolder = () => {
    window.open("kanvis://reveal-project");
  };

  const sendExportToDistPlugin = () => {
    const vidPath = videoOutput?.absolutePath || job?.outputFile || "";
    if (!vidPath) return;
    const params = new URLSearchParams();
    params.set("video", vidPath);
    if (covers?.portrait3x4?.absolutePath) params.set("portrait", covers.portrait3x4.absolutePath);
    if (covers?.landscape4x3?.absolutePath) params.set("landscape", covers.landscape4x3.absolutePath);
    const activePlatformCopy = publishCopy?.platforms?.[publishPlatform];
    const titleVal = (activePlatformCopy?.title || coverTitle || covers?.title || "").trim();
    if (titleVal) params.set("title", titleVal);
    const bodyVal = (activePlatformCopy?.body || coverHighlight || covers?.highlight || "").trim();
    if (bodyVal) params.set("body", bodyVal);
    if (activePlatformCopy?.tags?.length) {
      params.set("tags", activePlatformCopy.tags.join(","));
    }
    window.open(`kanvis://open-publish-center?${params.toString()}`);
  };

  const handleGeneratePublishCopy = async () => {
    if (publishCopyBusy) return;
    if (!requireExportPro("一键分发多平台 · AI 生成多平台文案")) return;
    setPublishCopyBusy(true);
    setCoverFeedback(null);
    try {
      const res = await generatePublishCopyApi(coverTitle || covers?.title || undefined);
      if (!res.ok || !res.copy) {
        const msg = res.message || "暂未获取到可用 AI 模型，请先前往「设置 → AI 模型接口」确认配置。";
        if (res.needsTopup) {
          setCoverFeedback({
            kind: "guide",
            text: msg,
            ...(desktopHost
              ? { action: { label: "⚡ 去充值 MaxAPI 算力", onClick: () => { window.open(`kanvis://open-topup?reason=${encodeURIComponent(msg)}`); } } }
              : {}),
          });
        } else if (res.needsConfig) {
          setCoverFeedback({
            kind: "guide",
            text: msg,
            ...(desktopHost
              ? { action: { label: "⚙️ 去切换 / 配置模型", onClick: () => { window.open(`kanvis://open-ai-settings?reason=${encodeURIComponent(msg)}`); } } }
              : {}),
          });
        } else {
          setCoverFeedback({ kind: "guide", text: msg });
        }
        return;
      }
      setPublishCopy(res.copy);
      if (res.copy.titles[0] && !coverTitle.trim()) setCoverTitle(res.copy.titles[0]);
      if (res.copy.coverHighlight && !coverHighlight.trim()) setCoverHighlight(res.copy.coverHighlight);
      setCoverFeedback({
        kind: "ok",
        text: videoOutput?.absolutePath
          ? "✨ 已生成多平台文案！点下方「一键带文案发布」可直接推给分发插件，也可点候选标题一键回填左侧封面。"
          : "✨ 已生成多平台文案！可点击候选标题回填封面或直接复制；点右下角「开始导出」完成后可一键带文案发送到分发插件。",
      });
    } catch (err) {
      setCoverFeedback({ kind: "guide", text: err instanceof Error ? err.message : "生成多平台文案未完成，请稍后重试" });
    } finally {
      setPublishCopyBusy(false);
    }
  };

  useEffect(() => {
    if (embedded) return;
    let alive = true;
    const loadCovers = (fromAi = false) => {
      void getProjectCovers()
        .then((st) => {
          if (!alive) return;
          setCovers(st);
          if (fromAi) {
            setCoverTitle(st.title || "");
            setCoverHighlight(st.highlight || "");
            setCoverFeedback({ kind: "ok", text: "✨ AI 已更新双比例封面预览，可继续微调或直接导出" });
          } else {
            setCoverTitle((prev) => prev || st.title || "");
            setCoverHighlight((prev) => prev || st.highlight || "");
          }
        })
        .catch(() => undefined);
    };
    loadCovers(false);
    const onCoversChanged = () => loadCovers(true);
    window.addEventListener("kanvis:covers-changed", onCoversChanged);
    return () => {
      alive = false;
      window.removeEventListener("kanvis:covers-changed", onCoversChanged);
    };
  }, [embedded, job?.status]);

  const handleGenerateCovers = async () => {
    if (coverBusy) return;
    setCoverBusy(true);
    setCoverFeedback(null);
    try {
      const next = await generateDualCoversApi({
        ...(coverTitle.trim() ? { title: coverTitle.trim() } : {}),
        ...(coverHighlight.trim() ? { highlight: coverHighlight.trim() } : {}),
      });
      setCovers(next);
      setCoverTitle(next.title);
      setCoverHighlight(next.highlight);
    } catch (err) {
      setCoverFeedback({ kind: "err", text: err instanceof Error ? err.message : "生成双比例封面失败" });
    } finally {
      setCoverBusy(false);
    }
  };

  const handleUploadCover = async (ratio: "3:4" | "4:3", file: File) => {
    setCoverBusy(true);
    setCoverFeedback(null);
    try {
      const next = await uploadProjectCoverApi(ratio, file);
      setCovers(next);
    } catch (err) {
      setCoverFeedback({ kind: "err", text: err instanceof Error ? err.message : "替换封面失败" });
    } finally {
      setCoverBusy(false);
    }
  };

  const handleStartWithCovers = async () => {
    if (!includeVideo && !includeAudio && !includeCaptions) {
      setMediaExportError("请至少勾选一项要导出的内容（视频、音频或字幕）。");
      return;
    }
    setMediaExportError("");
    setNonVideoSucceeded(false);
    setExportedExtraFiles([]);

    if (includeVideo && ["prores", "webm-alpha", "prores-alpha"].includes(format)) {
      const proFormatName = format === "prores" ? "Apple ProRes 422 专业导出" : format === "webm-alpha" ? "透明通道 WebM Alpha 导出" : "透明通道 ProRes 4444 MOV 导出";
      if (!requireExportPro(proFormatName)) return;
    }

    if (includeAudio || includeCaptions) {
      setMediaExporting(true);
      try {
        const res = await exportMediaBundleApi({
          includeAudio,
          audioFormat,
          includeCaptions,
          captionFormat,
          ...(customExportDir.trim() ? { outputDir: customExportDir.trim() } : {}),
        });
        setExportedExtraFiles(res.outputs);
        if (!includeVideo) {
          setNonVideoSucceeded(true);
          return;
        }
      } catch (err) {
        setMediaExportError(err instanceof Error ? err.message : "音频或字幕导出失败");
        return;
      } finally {
        setMediaExporting(false);
      }
    }

    if (includeVideo) {
      if (!embedded && includeDualCovers && (!covers?.portrait3x4 || !covers?.landscape4x3)) {
        await handleGenerateCovers();
      }
      onStart();
    }
  };

  const captionCount = useEditorStore((state) => state.project.captions.length);
  const canvas = artifact?.artifact.canvas;
  const videoOutputIndex = artifact?.artifact.outputs.findIndex((output) => output.kind === "video") ?? -1;
  const videoOutput = videoOutputIndex >= 0 ? artifact?.outputs[videoOutputIndex] : undefined;
  const fileName = videoOutput?.absolutePath.split(/[\\/]/).at(-1) ?? job?.outputFile?.split(/[\\/]/).at(-1) ?? `Kanvis-export.${format.includes("prores") ? "mov" : format.includes("webm") ? "webm" : format}`;
  const staleOutput = artifact?.artifact.status === "preview-ready" && videoOutputIndex >= 0;
  const running = mediaExporting || job?.status === "queued" || job?.status === "running";
  const succeeded = nonVideoSucceeded || job?.status === "succeeded";
  const failed = !nonVideoSucceeded && (job?.status === "failed" || job?.status === "canceled");
  const progress = Math.max(0, Math.min(100, Math.round((job?.progress ?? 0) * 100)));
  const duration = canvas ? `${Math.floor(canvas.durationFrames / canvas.fps / 60)}:${Math.floor(canvas.durationFrames / canvas.fps % 60).toString().padStart(2, "0")}` : "--:--";
  const coverSourceLabel = (src?: "skill" | "generated" | "uploaded") =>
    src === "skill" ? "Skill 已产出" : src === "uploaded" ? "已手动替换" : "自动生成";
  const qualityOptions = [
    { value: "draft" as const, title: "快速预览", detail: "较小文件 · 适合快速检查" },
    { value: "standard" as const, title: "标准成片", detail: "推荐 · 速度与画质平衡" },
    { value: "high" as const, title: "高质量", detail: "更高码率 · 导出时间更长" },
  ];
  const formatOptions: Array<{ value: ExportFormat; title: string; detail: string; codec: string; pro?: boolean }> = [
    { value: "mp4", title: "MP4", detail: "H.264 + AAC · 最大兼容（永久免费无水印）", codec: "MP4 · H.264 + AAC" },
    { value: "webm", title: "WebM", detail: "VP9 + Opus · 开放格式", codec: "WebM · VP9 + Opus" },
    { value: "gif", title: "GIF", detail: "动画 · 无音频 · 社交分享", codec: "GIF · 动画" },
    { value: "prores", title: "ProRes", detail: "Apple ProRes 422 · 后期剪辑（Pro）", codec: "ProRes 422 · MOV", pro: true },
    { value: "webm-alpha", title: "透明 WebM", detail: "VP9 Alpha · 网页与剪辑叠加层（Pro）", codec: "WebM · VP9 Alpha", pro: true },
    { value: "prores-alpha", title: "透明 MOV", detail: "ProRes 4444 Alpha · 专业后期（Pro）", codec: "MOV · ProRes 4444 Alpha", pro: true },
  ];
  const currentFormat = formatOptions.find((option) => option.value === format) ?? formatOptions[0]!;

  const dialogNode = <div className="export-dialog-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget && !active) onClose(); }}>
    <section aria-label="导出视频" aria-modal="true" className="export-dialog export-dialog-wide" role="dialog">
      <header><div><strong>导出成片 · 音频 · 字幕</strong><span>{running ? (mediaExporting ? "正在快速导出音频 / 字幕" : "正在生成成片") : succeeded ? "导出完成 · 所选文件已就绪" : failed ? "导出未完成" : "支持单导视频、只导音频、只导字幕，或三项全导出"}</span></div><button aria-label="关闭导出面板" disabled={active || mediaExporting} onClick={onClose} type="button"><X size={16} /></button></header>
      {running ? <div className="export-progress-state">
        <LoaderCircle className="spin" size={34} />
        <strong>{mediaExporting ? "正在导出音频与字幕文件…" : (job?.message || "正在准备导出")}</strong>
        <span>请保持工作台打开，完成前不会覆盖历史成片。</span>
        <div className="export-progress-track"><i style={{ width: `${mediaExporting ? 65 : progress}%` }} /></div>
        <output>{mediaExporting ? "处理中…" : `${progress}%`}</output>
        {!mediaExporting ? <button className="danger" onClick={onCancel} type="button">取消导出</button> : null}
      </div> : succeeded ? <div className="export-result-state success">
        <CheckCircle2 size={42} />
        <strong>{nonVideoSucceeded ? "音频 / 字幕已导出完成" : "导出内容已准备就绪"}</strong>
        {!nonVideoSucceeded ? <span>{fileName}</span> : null}
        {exportedExtraFiles.length > 0 ? (
          <div className="export-extra-results">
            {exportedExtraFiles.map((item) => (
              <div key={item.fileName} className="export-extra-row">
                <span className="export-extra-badge">{item.kind === "audio" ? `🎵 音频 ${item.format.toUpperCase()}` : `💬 字幕 ${item.format.toUpperCase()}`}</span>
                <strong title={item.absolutePath}>{item.fileName}</strong>
                <small>{item.sizeBytes >= 1024 * 1024 ? `${(item.sizeBytes / (1024 * 1024)).toFixed(1)} MB` : `${Math.max(1, Math.round(item.sizeBytes / 1024))} KB`}</small>
                {desktopHost ? (
                  <button type="button" className="export-extra-btn" onClick={() => revealLocalFile(item.absolutePath)}>
                    <FolderOpen size={12} /> 打开位置
                  </button>
                ) : (
                  <a className="export-extra-btn" download={item.fileName} href={`/api/export/render-file?name=${encodeURIComponent(item.fileName)}`}>
                    <Download size={12} /> 下载
                  </a>
                )}
              </div>
            ))}
          </div>
        ) : null}
        {covers && (covers.portrait3x4 || covers.landscape4x3) ? (
          <div className="export-result-covers">
            {covers.portrait3x4 ? (
              <div
                className="export-result-cover-chip"
                onClick={() => desktopHost ? revealLocalFile(covers.portrait3x4?.absolutePath) : undefined}
                style={desktopHost ? { cursor: "pointer" } : undefined}
                title={desktopHost ? "点击在文件夹中定位打开 3:4 封面" : undefined}
              >
                <img src={covers.portrait3x4.previewUrl} alt="3:4 竖版封面" />
                <span>3:4 竖版</span>
              </div>
            ) : null}
            {covers.landscape4x3 ? (
              <div
                className="export-result-cover-chip"
                onClick={() => desktopHost ? revealLocalFile(covers.landscape4x3?.absolutePath) : undefined}
                style={desktopHost ? { cursor: "pointer" } : undefined}
                title={desktopHost ? "点击在文件夹中定位打开 4:3 封面" : undefined}
              >
                <img src={covers.landscape4x3.previewUrl} alt="4:3 横版封面" />
                <span>4:3 横版</span>
              </div>
            ) : null}
          </div>
        ) : null}
        {coverFeedback ? (
          <div className={`export-matrix-feedback ${coverFeedback.kind}`}>
            <span>{coverFeedback.text}</span>
          </div>
        ) : null}
        <div className="export-result-actions">
          {!nonVideoSucceeded && !embedded && (videoOutput?.absolutePath || job?.outputFile) && desktopHost ? (
            <button
              className="export-dist-cta"
              onClick={sendExportToDistPlugin}
              type="button"
              title="一键带入工作台内置「一键分发中心」：自动载入成片、双封面与文案，5 平台后台填表不占鼠标"
            >
              <span className="export-dist-dot" aria-hidden="true" />
              <Send size={14} />
              一键进入分发中心
            </button>
          ) : null}
          {!nonVideoSucceeded && !embedded && (videoOutput?.absolutePath || job?.outputFile) && desktopHost ? (
            <button
              className="primary"
              onClick={() => revealLocalFile(videoOutput?.absolutePath || job?.outputFile)}
              type="button"
              title="在系统文件夹中直接高亮定位该成片"
            >
              <FolderOpen size={15} />
              打开成片位置
            </button>
          ) : !nonVideoSucceeded && !embedded && videoOutputIndex >= 0 ? (
            <a download={fileName} href={`/api/artifact-output?index=${videoOutputIndex}`}><Download size={15} />下载成片</a>
          ) : null}
          {!embedded && desktopHost && (covers?.portrait3x4?.absolutePath || covers?.landscape4x3?.absolutePath) ? (
            <button
              onClick={() => revealLocalFile(covers?.portrait3x4?.absolutePath || covers?.landscape4x3?.absolutePath)}
              type="button"
              title="在系统文件夹中定位打开双比例封面"
            >
              <FolderOpen size={15} />
              打开封面位置
            </button>
          ) : null}
          {!embedded && desktopHost ? (
            <button
              onClick={revealProjectFolder}
              type="button"
              title="打开当前工程草稿所在文件夹（查看原素材与草稿文件）"
            >
              <FolderOpen size={15} />
              打开工程目录
            </button>
          ) : null}
          {nonVideoSucceeded ? (
            <button
              onClick={() => {
                setNonVideoSucceeded(false);
                setExportedExtraFiles([]);
                setMediaExportError("");
              }}
              type="button"
            >
              继续导出其他格式
            </button>
          ) : null}
          <button onClick={onClose} type="button">继续编辑</button>
        </div>
      </div> : failed ? <div className="export-result-state failed">
        <AlertTriangle size={42} />
        <strong>{job?.status === "canceled" ? "导出已取消" : "导出失败"}</strong>
        <p>{job?.error?.message || error || "导出没有完成，请检查项目后重试。"}</p>
        <div><button onClick={onClose} type="button">返回编辑</button><button className="primary" onClick={() => void handleStartWithCovers()} type="button">重新导出</button></div>
      </div> : <>
        <div className={`export-body-split ${embedded ? "is-single" : ""}`}>
          {!embedded ? (
            <div className="export-col-covers">
              <div className="export-covers-head">
                <label className="export-covers-toggle">
                  <input
                    type="checkbox"
                    checked={includeDualCovers}
                    onChange={(e) => setIncludeDualCovers(e.target.checked)}
                  />
                  <span><strong>双比例封面</strong>（自动识别 Skill 成品）</span>
                </label>
                <div className="export-covers-head-actions">
                  <button
                    type="button"
                    className="export-cover-ai-btn"
                    onClick={() => {
                      window.open("kanvis://edit-cover-with-ai");
                    }}
                    title="唤起右侧 AI 剪辑助手直接对话或贴爆款参考图实时重渲 3:4 / 4:3 双封面，改完此处实时刷新"
                  >
                    <Sparkles size={12} />
                    <span>让 AI 改封面</span>
                  </button>
                  <button
                    type="button"
                    className="export-cover-gen-btn"
                    disabled={coverBusy}
                    onClick={() => void handleGenerateCovers()}
                    title="按当前标题与视频帧立即生成/刷新 3:4 与 4:3 双封面"
                  >
                    {coverBusy ? <LoaderCircle size={12} className="spin" /> : <RefreshCw size={12} />}
                    <span>{coverBusy ? "生成中…" : covers?.portrait3x4 || covers?.landscape4x3 ? "重渲双封面" : "生成预览"}</span>
                  </button>
                </div>
              </div>

              <div className="export-cover-pair-full">
                {([
                  { ratio: "3:4" as const, cls: "slot-3x4", label: "3:4 竖版", sub: "小红书 / 抖音", item: covers?.portrait3x4 ?? null },
                  { ratio: "4:3" as const, cls: "slot-4x3", label: "4:3 横版", sub: "B站 / 视频号", item: covers?.landscape4x3 ?? null },
                ]).map((slot) => (
                  <div key={slot.ratio} className={`export-cover-slot ${slot.cls}`}>
                    <div
                      className={`export-cover-stage ratio-${slot.ratio === "3:4" ? "3x4" : "4x3"} ${slot.item ? "is-clickable" : ""}`}
                      onClick={() => {
                        if (slot.item) setLightboxCover({ url: slot.item.previewUrl, label: `${slot.label}封面 (${slot.item.width}×${slot.item.height})` });
                      }}
                      title={slot.item ? "点击查看大图" : undefined}
                    >
                      {slot.item ? (
                        <>
                          <img src={slot.item.previewUrl} alt={slot.label} />
                          <span className={`export-cover-badge src-${slot.item.source}`}>{coverSourceLabel(slot.item.source)}</span>
                          <span className="export-cover-zoom-hint">点击看原图</span>
                        </>
                      ) : (
                        <div className="export-cover-empty">
                          <ImageIcon size={20} />
                          <span>{includeDualCovers ? "导出时自动生成" : "未挂载封面"}</span>
                        </div>
                      )}
                    </div>
                    <div className="export-cover-meta">
                      <div className="export-cover-meta-text">
                        <strong>{slot.label}</strong>
                        <small>{slot.sub}</small>
                      </div>
                      <div className="export-cover-ops">
                        <label className="export-cover-mini-btn" title={`替换为本地 ${slot.ratio} 封面图`}>
                          <Upload size={11} /> 换图
                          <input
                            type="file"
                            hidden
                            accept="image/png,image/jpeg,image/webp"
                            onChange={(e) => {
                              const f = e.target.files?.[0];
                              if (f) void handleUploadCover(slot.ratio, f);
                              e.target.value = "";
                            }}
                          />
                        </label>
                        {slot.item ? (
                          desktopHost ? (
                            <button
                              type="button"
                              className="export-cover-mini-btn"
                              onClick={() => revealLocalFile(slot.item?.absolutePath)}
                              title="在系统文件夹中定位打开该封面"
                            >
                              <FolderOpen size={11} /> 打开
                            </button>
                          ) : (
                            <a className="export-cover-mini-btn" download={slot.item.fileName} href={slot.item.previewUrl} title="下载该封面">
                              <Download size={11} />
                            </a>
                          )
                        ) : null}
                      </div>
                    </div>
                  </div>
                ))}
              </div>

              <div className="export-cover-inputs">
                <input
                  type="text"
                  value={coverTitle}
                  onChange={(e) => setCoverTitle(e.target.value)}
                  placeholder="封面主标题（重渲时生效）"
                />
                <input
                  type="text"
                  value={coverHighlight}
                  onChange={(e) => setCoverHighlight(e.target.value)}
                  placeholder="红色强调句（重渲时生效）"
                />
              </div>
            </div>
          ) : null}

          <div className="export-col-settings">
            <div className="export-spec-strip">
              <span><strong>{currentFormat.title}</strong></span>
              <i>·</i>
              <span>{canvas ? `${canvas.width}×${canvas.height}` : "自动"}</span>
              <i>·</i>
              <span>{canvas ? `${canvas.fps}fps` : "自动"}</span>
              <i>·</i>
              <span>{duration}</span>
              {staleOutput ? <em className="export-stale-pill">有修改未导出</em> : null}
            </div>

            {error || mediaExportError ? <div className="export-error-notice"><AlertTriangle size={14} />{mediaExportError || error}</div> : null}

            {/* ── 类似剪映的三项独立勾选导出：视频 / 音频 / 字幕 ── */}
            <div className="export-targets-bar" aria-label="选择导出项">
              <label className={`export-target-chip ${includeVideo ? "active" : ""}`}>
                <input type="checkbox" checked={includeVideo} onChange={(e) => setIncludeVideo(e.target.checked)} />
                <span>🎬 导出视频</span>
              </label>
              <label className={`export-target-chip ${includeAudio ? "active" : ""}`}>
                <input type="checkbox" checked={includeAudio} onChange={(e) => setIncludeAudio(e.target.checked)} />
                <span>🎵 导出音频</span>
              </label>
              <label className={`export-target-chip ${includeCaptions ? "active" : ""}`}>
                <input type="checkbox" checked={includeCaptions} onChange={(e) => setIncludeCaptions(e.target.checked)} />
                <span>💬 导出字幕{captionCount > 0 ? ` (${captionCount})` : ""}</span>
              </label>
            </div>

            {includeVideo ? (
            <>
            <fieldset className="export-format-compact">
              <legend>视频格式</legend>
              <div className="export-format-grid">
                {formatOptions.map((option) => {
                  const locked = Boolean(option.pro && desktopHost && !proUnlocked);
                  return (
                    <label
                      className={`${format === option.value ? "active" : ""}${locked ? " is-pro-locked" : ""}`}
                      key={option.value}
                      title={option.detail}
                      onClick={(e) => {
                        if (!locked) return;
                        e.preventDefault();
                        requireExportPro(`${option.title} 专业后期导出`);
                      }}
                    >
                      <input
                        checked={format === option.value}
                        name="export-format"
                        onChange={() => {
                          if (locked) return;
                          setFormat(option.value);
                        }}
                        type="radio"
                        value={option.value}
                      />
                      <span>
                        <strong>
                          {option.title}
                          {locked ? <em className="export-pro-pill">Pro</em> : null}
                        </strong>
                        <small>{option.detail.split("·")[0]?.trim()}</small>
                      </span>
                    </label>
                  );
                })}
              </div>
            </fieldset>

            <fieldset className="export-quality-compact">
              <legend>画质档位</legend>
              <div className="export-quality-row">
                {qualityOptions.map((option) => (
                  <label className={quality === option.value ? "active" : ""} key={option.value}>
                    <input checked={quality === option.value} name="export-quality" onChange={() => setQuality(option.value)} type="radio" value={option.value} />
                    <span><strong>{option.title}</strong><small>{option.value === "draft" ? "文件小" : option.value === "standard" ? "推荐" : "高码率"}</small></span>
                  </label>
                ))}
              </div>
            </fieldset>
            </>
            ) : null}

            {includeAudio ? (
              <fieldset className="export-sub-fieldset">
                <legend>音频导出格式（按时间轴精准混音）</legend>
                <div className="export-quality-row">
                  {([
                    { value: "mp3" as const, title: "MP3", sub: "192k · 通用推荐" },
                    { value: "wav" as const, title: "WAV", sub: "48kHz · 无损母带" },
                    { value: "m4a" as const, title: "M4A", sub: "AAC · 苹果兼容" },
                  ]).map((opt) => (
                    <label key={opt.value} className={audioFormat === opt.value ? "active" : ""}>
                      <input type="radio" name="export-audio-format" checked={audioFormat === opt.value} onChange={() => setAudioFormat(opt.value)} value={opt.value} />
                      <span><strong>{opt.title}</strong><small>{opt.sub}</small></span>
                    </label>
                  ))}
                </div>
              </fieldset>
            ) : null}

            {includeCaptions ? (
              <fieldset className="export-sub-fieldset">
                <legend>字幕导出格式{captionCount === 0 ? "（当前时间轴暂无字幕）" : `（共 ${captionCount} 条字幕）`}</legend>
                <div className="export-quality-row">
                  {([
                    { value: "srt" as const, title: "SRT 字幕", sub: "带时间轴 · 剪辑通用" },
                    { value: "txt" as const, title: "TXT 文稿", sub: "纯文字 · 适合发文" },
                  ]).map((opt) => (
                    <label key={opt.value} className={captionFormat === opt.value ? "active" : ""}>
                      <input type="radio" name="export-caption-format" checked={captionFormat === opt.value} onChange={() => setCaptionFormat(opt.value)} value={opt.value} />
                      <span><strong>{opt.title}</strong><small>{opt.sub}</small></span>
                    </label>
                  ))}
                </div>
              </fieldset>
            ) : null}

            {includeAudio || includeCaptions ? (
              <fieldset className={`export-sub-fieldset export-dir-box ${exportDiskInfo?.lowSpace ? "is-low-space" : ""}`}>
                <legend>
                  <span>音频 / 字幕保存位置</span>
                  {exportDiskInfo && exportDiskInfo.freeMB >= 0 ? (
                    <em className={`export-disk-badge ${exportDiskInfo.lowSpace ? "is-warn" : ""}`}>
                      {exportDiskInfo.driveLabel} 剩余 {exportDiskInfo.freeMB >= 1024 ? `${(exportDiskInfo.freeMB / 1024).toFixed(1)} GB` : `${exportDiskInfo.freeMB} MB`}
                      {exportDiskInfo.lowSpace ? "（空间不足，请更换盘符）" : ""}
                    </em>
                  ) : null}
                </legend>
                <div className="export-dir-row">
                  <input
                    type="text"
                    value={customExportDir}
                    onChange={(e) => updateCustomExportDir(e.target.value)}
                    placeholder={exportDiskInfo?.defaultDir || "默认保存在工程 renders 目录（可输入其他盘符路径，如 F:\\导出）"}
                    title={customExportDir || exportDiskInfo?.defaultDir || ""}
                  />
                  {desktopHost ? (
                    <button
                      type="button"
                      className="export-dir-btn"
                      onClick={() => window.open("kanvis://pick-export-dir")}
                      title="选择其他有空间的文件夹保存导出音频和字幕"
                    >
                      <FolderOpen size={12} /> 更改目录
                    </button>
                  ) : null}
                  {customExportDir.trim() ? (
                    <button
                      type="button"
                      className="export-dir-btn is-ghost"
                      onClick={() => updateCustomExportDir("")}
                      title="恢复默认保存到当前工程 renders 目录"
                    >
                      默认
                    </button>
                  ) : null}
                </div>
              </fieldset>
            ) : null}

            {!embedded ? (
              <div className="export-interchange-compact">
                <span>工程文件：</span>
                <a download={`${artifact?.artifact.artifactId ?? "kanvis-timeline"}.fcpxml`} href="/api/export/fcpxml?download=1" title="免费导出 FCPXML 标准工程格式（无缝导回 PR / 达芬奇 / Final Cut Pro）">FCPXML</a>
                <a download="film.html" href="/api/export/openfilm-html?download=1" title="导出 OpenFilm 开放协议文件">OpenFilm HTML</a>
              </div>
            ) : null}
          </div>

          {!embedded ? (
            <div className="export-copy-card export-full-row">
              <div className="export-copy-head">
                <div className="export-copy-title-wrap">
                  <strong>✨ 一键分发多平台</strong>
                  <small>AI 读字幕生成多平台标题、正文与话题标签，支持一键回填封面、复制或带入分发插件</small>
                </div>
                <button
                  type="button"
                  className="export-cover-ai-btn"
                  disabled={publishCopyBusy}
                  onClick={() => void handleGeneratePublishCopy()}
                  title={desktopHost && !proUnlocked
                    ? "Pro 专属能力：点击前往充值 MaxAPI 算力解锁 Pro"
                    : "消耗少量 MaxAPI 算力：基于当前字幕一次生成多平台爆款标题、正文与话题标签"}
                >
                  {publishCopyBusy ? <LoaderCircle size={11} className="spin" /> : <Sparkles size={11} />}
                  <span>{publishCopyBusy ? "生成中…" : publishCopy ? "重新生成" : "AI 生成文案"}</span>
                  {desktopHost && !proUnlocked ? <em className="export-pro-pill">Pro</em> : null}
                </button>
              </div>
              {publishCopy ? (
                <div className="export-copy-grid">
                  <div className="export-copy-left">
                    <div className="export-copy-sublabel">爆款备选标题（点击自动回填封面）</div>
                    <div className="export-copy-titles">
                      {publishCopy.titles.map((t, idx) => (
                        <button
                          key={idx}
                          type="button"
                          className={`export-copy-title-pill ${coverTitle === t ? "active" : ""}`}
                          onClick={() => {
                            setCoverTitle(t);
                            if (publishCopy.coverHighlight) setCoverHighlight(publishCopy.coverHighlight);
                          }}
                          title="点击填入上方 3:4 / 4:3 封面主标题"
                        >
                          <em className="export-copy-idx">{idx + 1}</em>
                          <span>{t}</span>
                        </button>
                      ))}
                    </div>
                  </div>
                  <div className="export-copy-right">
                    <div className="export-copy-toolbar">
                      <div className="export-copy-tabs">
                        {([
                          { id: "xiaohongshu", label: "小红书" },
                          { id: "douyin", label: "抖音" },
                          { id: "wechatVideo", label: "视频号" },
                          { id: "wechatArticle", label: "公众号" },
                        ] as const).map((tab) => (
                          <button
                            key={tab.id}
                            type="button"
                            className={publishPlatform === tab.id ? "active" : ""}
                            onClick={() => setPublishPlatform(tab.id)}
                          >
                            {tab.label}
                          </button>
                        ))}
                      </div>
                      <button
                        type="button"
                        className="export-copy-clip-btn"
                        onClick={() => {
                          const cur = publishCopy.platforms[publishPlatform];
                          const txt = `${cur.title}\n\n${cur.body}${cur.tags.length ? `\n\n${cur.tags.map((g) => `#${g.replace(/^#/, "")}`).join(" ")}` : ""}`;
                          void navigator.clipboard?.writeText(txt).then(() => {
                            setCoverFeedback({ kind: "ok", text: "已复制当前平台标题、正文与标签到剪贴板" });
                          }).catch(() => undefined);
                        }}
                      >
                        复制文案
                      </button>
                    </div>
                    <div className="export-copy-preview" key={publishPlatform}>
                      <strong>{publishCopy.platforms[publishPlatform].title}</strong>
                      <p>{publishCopy.platforms[publishPlatform].body}</p>
                      {publishCopy.platforms[publishPlatform].tags.length > 0 ? (
                        <div className="export-copy-tags">
                          {publishCopy.platforms[publishPlatform].tags.map((g, i) => <span key={i}>#{g.replace(/^#/, "")}</span>)}
                        </div>
                      ) : null}
                    </div>
                    {desktopHost ? (
                      <div className="export-copy-actions">
                        <button
                          type="button"
                          className="export-copy-pub-btn"
                          onClick={() => {
                            if (videoOutput?.absolutePath) {
                              sendExportToDistPlugin();
                            } else {
                              setCoverFeedback({
                                kind: "ok",
                                text: "成片尚未导出：请先点右下角「开始导出」，导出完成后点「一键进入分发中心」将自动带上这套文案与双封面！",
                              });
                            }
                          }}
                          title={videoOutput?.absolutePath
                            ? "将当前成片、双比例封面与这套平台文案一键带入内置「一键分发中心」"
                            : "请先导出成片视频，导出后即可连同本套文案一键进入分发中心"}
                        >
                          <Send size={11} /> {videoOutput?.absolutePath ? "一键带文案进入分发中心" : "导出后自动带入分发中心"}
                        </button>
                      </div>
                    ) : null}
                  </div>
                </div>
              ) : null}
            </div>
          ) : null}

          {coverFeedback ? (
            <div className={`export-matrix-feedback export-full-row ${coverFeedback.kind}`}>
              <span>{coverFeedback.text}</span>
              {coverFeedback.action ? (
                <button type="button" onClick={coverFeedback.action.onClick}>
                  {coverFeedback.action.label}
                </button>
              ) : null}
            </div>
          ) : null}
        </div>
        <footer>
          {!embedded && desktopHost ? (
            <div className="export-footer-left">
              <button
                className="export-footer-ghost"
                onClick={revealProjectFolder}
                title="打开当前工程草稿所在文件夹（查看原素材与草稿文件）"
                type="button"
              >
                <FolderOpen size={13} /> 打开工程目录
              </button>
              {videoOutput?.absolutePath ? (
                <button
                  className="export-footer-ghost"
                  onClick={() => revealLocalFile(videoOutput.absolutePath)}
                  title="在系统文件夹中定位上次导出的成片 MP4"
                  type="button"
                >
                  <FolderOpen size={13} /> 打开成片位置
                </button>
              ) : (
                <span className="export-footer-hint">每次导出生成独立文件，完成后可一键进入分发中心</span>
              )}
            </div>
          ) : (
            <span>每次导出生成独立文件，不覆盖历史成片。</span>
          )}
          <div className="export-footer-right">
            {!embedded && desktopHost && videoOutput?.absolutePath ? (
              <button
                className="export-dist-cta is-footer"
                onClick={sendExportToDistPlugin}
                title="一键将上次导出的成片、双比例封面与文案带入工作台内置「一键分发中心」"
                type="button"
              >
                <span className="export-dist-dot" aria-hidden="true" />
                <Send size={13} /> 一键进入分发中心
              </button>
            ) : null}
            <button onClick={onClose} type="button">取消</button>
            <button
              className="primary"
              disabled={starting || coverBusy || mediaExporting || (!includeVideo && !includeAudio && !includeCaptions)}
              onClick={() => void handleStartWithCovers()}
              type="button"
            >
              {starting || mediaExporting ? "正在导出…" : coverBusy ? "准备封面…" : (
                includeVideo && (includeAudio || includeCaptions)
                  ? `开始导出（${[includeVideo && "视频", includeAudio && "音频", includeCaptions && "字幕"].filter(Boolean).join("+")}）`
                  : !includeVideo
                    ? `立即导出（${[includeAudio && "音频", includeCaptions && "字幕"].filter(Boolean).join("+")}）`
                    : "开始导出"
              )}
            </button>
          </div>
        </footer>
      </>}
    </section>
    {lightboxCover ? (
      <div className="export-lightbox" onMouseDown={(e) => { e.stopPropagation(); setLightboxCover(null); }}>
        <div className="export-lightbox-card" onMouseDown={(e) => e.stopPropagation()}>
          <div className="export-lightbox-head">
            <strong>{lightboxCover.label}</strong>
            <button type="button" onClick={() => setLightboxCover(null)} aria-label="关闭大图"><X size={16} /></button>
          </div>
          <img src={lightboxCover.url} alt={lightboxCover.label} />
        </div>
      </div>
    ) : null}
  </div>;
  return typeof document !== "undefined" ? createPortal(dialogNode, document.body) : dialogNode;
}
