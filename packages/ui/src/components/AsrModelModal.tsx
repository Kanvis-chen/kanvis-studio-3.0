import { CheckCircle2, Cpu, Download, FolderOpen, HardDrive, LoaderCircle, RefreshCw, Search, Trash2, X } from "lucide-react";
import { useEffect, useState } from "react";

import {
  cancelAsrDownloadApi,
  deleteAsrModelApi,
  getAsrStatusApi,
  saveAsrConfigApi,
  scanAsrModelsApi,
  startAsrDownloadApi,
  type AsrDownloadStateClient,
  type AsrStatusClient,
} from "../api";
import { isDesktopHostMode } from "../store";

export function AsrModelModal({
  open,
  pendingLayerName,
  downloadState,
  onClose,
  onStatusUpdated,
  onStartTranscribeNow,
}: {
  open: boolean;
  pendingLayerName?: string | undefined;
  downloadState: AsrDownloadStateClient | null;
  onClose: () => void;
  onStatusUpdated: (status: AsrStatusClient) => void;
  onStartTranscribeNow?: (() => void) | undefined;
}) {
  const [status, setStatus] = useState<AsrStatusClient | null>(null);
  const [loading, setLoading] = useState(false);
  const [busyAction, setBusyAction] = useState("");
  const [selectedCatalogId, setSelectedCatalogId] = useState("ggml-large-v3-turbo-q5_0");
  const [modelsDirInput, setModelsDirInput] = useState("");
  const [extraDirInput, setExtraDirInput] = useState("");
  const [feedback, setFeedback] = useState<{ kind: "ok" | "err" | "info"; text: string } | null>(null);
  const desktopHost = isDesktopHostMode();

  const refreshStatus = async (forceRefresh = false) => {
    setLoading(true);
    try {
      const next = await getAsrStatusApi(forceRefresh);
      setStatus(next);
      setModelsDirInput(next.config.modelsDir);
      onStatusUpdated(next);
    } catch (err) {
      setFeedback({ kind: "err", text: err instanceof Error ? err.message : "读取离线模型状态失败" });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!open) return;
    setFeedback(null);
    void refreshStatus(false);
  }, [open]);

  // 监听桌面端原生文件夹选择回调
  useEffect(() => {
    if (!open) return;
    const onPicked = (ev: Event) => {
      const detail = (ev as CustomEvent<{ purpose?: "scan" | "storage"; path?: string }>).detail;
      if (!detail?.path) return;
      if (detail.purpose === "storage") {
        setModelsDirInput(detail.path);
        void saveAsrConfigApi({ modelsDir: detail.path }).then((next) => {
          setStatus(next);
          onStatusUpdated(next);
          setFeedback({ kind: "ok", text: `已将离线模型保存目录切换至：${detail.path}` });
        }).catch((err) => {
          setFeedback({ kind: "err", text: err instanceof Error ? err.message : "保存目录失败" });
        });
      } else {
        setExtraDirInput(detail.path);
        void handleScan(detail.path);
      }
    };
    window.addEventListener("kanvis:asr-folder-picked", onPicked);
    return () => window.removeEventListener("kanvis:asr-folder-picked", onPicked);
  }, [open]);

  // 后台下载完成时刷新列表
  useEffect(() => {
    if (open && downloadState?.status === "ready") {
      void refreshStatus(true);
    }
  }, [open, downloadState?.status]);

  if (!open) return null;

  const dl = downloadState ?? status?.download ?? null;
  const isDownloading = dl?.status === "downloading" || dl?.status === "extracting";
  const readyModels = (status?.models ?? []).filter((m) => m.ready);

  const handleScan = async (dirToAdd?: string) => {
    setBusyAction("scan");
    setFeedback(null);
    try {
      const next = await scanAsrModelsApi(dirToAdd?.trim() || undefined);
      setStatus(next);
      onStatusUpdated(next);
      const count = next.models.filter((m) => m.ready).length;
      if (dirToAdd?.trim()) setExtraDirInput("");
      setFeedback({
        kind: count > 0 ? "ok" : "info",
        text: count > 0
          ? `扫描完成：发现 ${count} 个可直接复用的本地离线模型（无需重复下载）`
          : "扫描完成：暂未发现可用模型，可在下方一键后台下载官方开源模型。",
      });
    } catch (err) {
      setFeedback({ kind: "err", text: err instanceof Error ? err.message : "扫描本地模型失败" });
    } finally {
      setBusyAction("");
    }
  };

  const handleSelectModel = async (modelId: string) => {
    setBusyAction(modelId);
    setFeedback(null);
    try {
      const next = await saveAsrConfigApi({ activeModelId: modelId });
      setStatus(next);
      onStatusUpdated(next);
      setFeedback({ kind: "ok", text: "已切换默认离线字幕模型，后续右键识别将优先复用该模型。" });
    } catch (err) {
      setFeedback({ kind: "err", text: err instanceof Error ? err.message : "切换模型失败" });
    } finally {
      setBusyAction("");
    }
  };

  const handleDeleteModel = async (modelId: string) => {
    setBusyAction(`del:${modelId}`);
    setFeedback(null);
    try {
      const next = await deleteAsrModelApi(modelId);
      setStatus(next);
      onStatusUpdated(next);
      setFeedback({ kind: "ok", text: "已删除该托管模型并释放磁盘空间。" });
    } catch (err) {
      setFeedback({ kind: "err", text: err instanceof Error ? err.message : "删除模型失败" });
    } finally {
      setBusyAction("");
    }
  };

  const handleStartDownload = async () => {
    setBusyAction("download");
    setFeedback(null);
    try {
      await startAsrDownloadApi({
        modelId: selectedCatalogId,
        ...(modelsDirInput.trim() ? { modelsDir: modelsDirInput.trim() } : {}),
      });
      setFeedback({
        kind: "ok",
        text: pendingLayerName
          ? "已开始在后台下载离线模型（可先关闭本窗口继续剪辑），下载就绪后将自动开始识别字幕。"
          : "已开始在后台下载离线模型，可关闭窗口继续剪辑，进度将显示在右下角。",
      });
      if (pendingLayerName) {
        window.setTimeout(() => onClose(), 900);
      }
    } catch (err) {
      setFeedback({ kind: "err", text: err instanceof Error ? err.message : "启动后台下载失败" });
    } finally {
      setBusyAction("");
    }
  };

  const sourceBadge = (src: "managed" | "custom" | "scanned") =>
    src === "managed" ? "工作台托管" : src === "custom" ? "已关联目录" : "自动扫描复用";

  return (
    <div className="asr-modal-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <section className="asr-modal" role="dialog" aria-modal="true" aria-label="本地离线字幕模型管理">
        <header className="asr-modal-head">
          <div>
            <strong>🎙️ 本地离线字幕识别 · 模型管理</strong>
            <span>
              {pendingLayerName && readyModels.length === 0
                ? `识别「${pendingLayerName}」前需下载一次免费离线模型，或扫描复用本机已有模型`
                : "一次下载永久离线免费 · 自动优先复用本机已有模型 · 软件升级不重下"}
            </span>
          </div>
          <button type="button" onClick={onClose} aria-label="关闭"><X size={16} /></button>
        </header>

        <div className="asr-modal-body">
          {feedback ? (
            <div className={`asr-feedback is-${feedback.kind}`}>{feedback.text}</div>
          ) : null}

          {isDownloading && dl ? (
            <div className="asr-dl-banner">
              <div className="asr-dl-row">
                <LoaderCircle size={15} className="spin" />
                <strong>{dl.stage || "正在后台下载离线模型…"}</strong>
                <span>{dl.progress}%</span>
                <button type="button" className="asr-btn-ghost" onClick={() => void cancelAsrDownloadApi()}>取消</button>
              </div>
              <div className="asr-dl-bar"><i style={{ width: `${dl.progress}%` }} /></div>
            </div>
          ) : null}

          {/* 1. 已发现 / 可复用模型 */}
          <div className="asr-section">
            <div className="asr-section-head">
              <span><Cpu size={13} /> 本机已就绪模型（优先直接复用，免重复下载）</span>
              <button type="button" className="asr-btn-ghost" disabled={busyAction === "scan" || loading} onClick={() => void handleScan()}>
                {busyAction === "scan" ? <LoaderCircle size={12} className="spin" /> : <RefreshCw size={12} />}
                重新扫描本机
              </button>
            </div>

            {status?.models.length ? (
              <div className="asr-model-list">
                {status.models.map((m) => {
                  const isActive = status.activeModel?.id === m.id;
                  return (
                    <div key={m.id} className={`asr-model-row ${isActive ? "is-active" : ""} ${!m.ready ? "is-unready" : ""}`}>
                      <div className="asr-model-info">
                        <div className="asr-model-title">
                          <strong>{m.name}</strong>
                          <em className={`asr-tag src-${m.source}`}>{sourceBadge(m.source)}</em>
                          <em className="asr-tag eng">{m.engine}</em>
                          <small>{m.sizeMB >= 1024 ? `${(m.sizeMB / 1024).toFixed(2)} GB` : `${m.sizeMB} MB`}</small>
                        </div>
                        <div className="asr-model-path" title={m.path}>{m.path}</div>
                        {m.reason ? <div className="asr-model-warn">{m.reason}</div> : null}
                      </div>
                      <div className="asr-model-ops">
                        {isActive ? (
                          <span className="asr-active-pill"><CheckCircle2 size={13} /> 当前默认</span>
                        ) : m.ready ? (
                          <button type="button" className="asr-btn-ghost" disabled={busyAction === m.id} onClick={() => void handleSelectModel(m.id)}>设为默认</button>
                        ) : null}
                        {m.source === "managed" ? (
                          <button type="button" className="asr-btn-danger-icon" title="删除该托管模型释放空间" onClick={() => void handleDeleteModel(m.id)}>
                            <Trash2 size={13} />
                          </button>
                        ) : null}
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="asr-empty-box">
                尚未检测到本机可用离线模型。你可以<strong>下方一键后台下载</strong>（一次下载永久离线可用），或关联你电脑里已有的 Whisper / faster-whisper 模型文件夹。
              </div>
            )}

            {/* 关联外部已有模型目录 */}
            <div className="asr-link-row">
              <input
                type="text"
                value={extraDirInput}
                onChange={(e) => setExtraDirInput(e.target.value)}
                placeholder="粘贴电脑已有模型目录路径（支持 GGML .bin 或 faster-whisper 目录）"
              />
              {desktopHost ? (
                <button
                  type="button"
                  className="asr-btn-ghost"
                  onClick={() => window.open("kanvis://pick-asr-folder?purpose=scan")}
                >
                  <FolderOpen size={13} /> 选文件夹
                </button>
              ) : null}
              <button
                type="button"
                className="asr-btn-ghost"
                disabled={!extraDirInput.trim() || busyAction === "scan"}
                onClick={() => void handleScan(extraDirInput)}
              >
                <Search size={13} /> 关联扫描
              </button>
            </div>
          </div>

          {/* 2. 官方 MIT 离线模型包按需后台下载 */}
          <div className="asr-section">
            <div className="asr-section-head">
              <span><Download size={13} /> 后台下载官方开源离线模型包（MIT · 免配 Python · 国内镜像加速）</span>
            </div>

            <div className="asr-catalog-grid">
              {(status?.catalog ?? []).map((item) => {
                const downloaded = status?.models.some((m) => m.catalogId === item.id && m.ready);
                return (
                  <label key={item.id} className={`asr-catalog-card ${selectedCatalogId === item.id ? "active" : ""}`}>
                    <input
                      type="radio"
                      name="asr-catalog"
                      checked={selectedCatalogId === item.id}
                      onChange={() => setSelectedCatalogId(item.id)}
                    />
                    <div className="asr-catalog-main">
                      <div className="asr-catalog-top">
                        <strong>{item.name}</strong>
                        <span className="asr-size-badge">{item.sizeMB} MB</span>
                        {downloaded ? <em className="asr-downloaded-pill">已就绪</em> : null}
                      </div>
                      <small>{item.description}</small>
                    </div>
                  </label>
                );
              })}
            </div>

            <div className="asr-storage-row">
              <HardDrive size={13} />
              <span>保存位置：</span>
              <input
                type="text"
                value={modelsDirInput}
                onChange={(e) => setModelsDirInput(e.target.value)}
                placeholder="离线模型保存目录"
              />
              {desktopHost ? (
                <button
                  type="button"
                  className="asr-btn-ghost"
                  onClick={() => window.open("kanvis://pick-asr-folder?purpose=storage")}
                >
                  <FolderOpen size={13} /> 换盘符
                </button>
              ) : null}
            </div>
          </div>
        </div>

        <footer className="asr-modal-foot">
          <span className="asr-foot-note">所有识别均在本地离线运行，音视频数据不上传云端。</span>
          <div className="asr-foot-actions">
            <button type="button" className="asr-btn-ghost" onClick={onClose}>关闭</button>
            {readyModels.length > 0 && pendingLayerName && onStartTranscribeNow ? (
              <button
                type="button"
                className="asr-btn-primary"
                onClick={() => {
                  onClose();
                  onStartTranscribeNow();
                }}
              >
                立即使用当前模型识别字幕
              </button>
            ) : (
              <button
                type="button"
                className="asr-btn-primary"
                disabled={isDownloading || busyAction === "download"}
                onClick={() => void handleStartDownload()}
              >
                {isDownloading ? <><LoaderCircle size={13} className="spin" /> 后台下载中 ({dl?.progress ?? 0}%)</> : (
                  <><Download size={13} /> {pendingLayerName ? "后台下载并自动识别" : "后台下载所选模型"}</>
                )}
              </button>
            )}
          </div>
        </footer>
      </section>
    </div>
  );
}
