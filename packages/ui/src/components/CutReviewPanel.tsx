import { CheckSquare, LoaderCircle, Play, Scissors, Sparkles, Square, Trash2 } from "lucide-react";
import { useMemo, useState } from "react";

import type { CutSuggestion } from "@visualhyper/core";

function formatTc(frame: number, fps: number): string {
  const sec = Math.max(0, frame / Math.max(1, fps));
  const mins = Math.floor(sec / 60);
  const rem = (sec - mins * 60).toFixed(2).padStart(5, "0");
  return `${mins}:${rem}`;
}

const KIND_LABELS: Record<CutSuggestion["kind"], string> = {
  silence: "静音气口",
  filler: "口癖语气",
  repeat: "重复废话",
  manual: "手动标删",
};

export function CutReviewPanel({
  suggestions,
  fps,
  onDetect,
  onToggle,
  onSelectAll,
  onClear,
  onSeek,
  onApply,
}: {
  suggestions: CutSuggestion[];
  fps: number;
  onDetect: (opts: { noiseDb: number; minDurationSec: number; padSec: number }) => Promise<void>;
  onToggle: (id: string, selected: boolean) => Promise<void>;
  onSelectAll: (selected: boolean) => Promise<void>;
  onClear: () => Promise<void>;
  onSeek: (frame: number) => void;
  onApply: () => Promise<void>;
}) {
  const [noiseDb, setNoiseDb] = useState(-38);
  const [minDurationSec, setMinDurationSec] = useState(0.55);
  const [padSec, setPadSec] = useState(0.12);
  const [detecting, setDetecting] = useState(false);
  const [applying, setApplying] = useState(false);

  const selectedItems = useMemo(() => suggestions.filter((s) => s.selected), [suggestions]);
  const totalSavedSec = useMemo(() => {
    const frames = selectedItems.reduce((acc, s) => acc + Math.max(0, s.endFrame - s.startFrame), 0);
    return frames / Math.max(1, fps);
  }, [selectedItems, fps]);

  async function handleDetect() {
    if (detecting) return;
    setDetecting(true);
    try {
      await onDetect({ noiseDb, minDurationSec, padSec });
    } finally {
      setDetecting(false);
    }
  }

  async function handleApply() {
    if (applying || !selectedItems.length) return;
    setApplying(true);
    try {
      await onApply();
    } finally {
      setApplying(false);
    }
  }

  return (
    <div className="cut-review-panel">
      <div className="cut-review-head">
        <strong>建议删段审核</strong>
        <p>先在时间轴标红建议删除片段，人工试听勾选确认后再执行波纹删段，完整保留可编辑工程与一键撤销。</p>
      </div>

      <div className="cut-detect-controls">
        <label>
          <span>静音阈值</span>
          <select value={noiseDb} onChange={(e) => setNoiseDb(Number(e.target.value))}>
            <option value={-45}>-45 dB（宽松）</option>
            <option value={-38}>-38 dB（标准）</option>
            <option value={-32}>-32 dB（紧凑）</option>
          </select>
        </label>
        <label>
          <span>最短停顿</span>
          <select value={minDurationSec} onChange={(e) => setMinDurationSec(Number(e.target.value))}>
            <option value={0.35}>0.35 秒</option>
            <option value={0.55}>0.55 秒</option>
            <option value={0.8}>0.80 秒</option>
            <option value={1.2}>1.20 秒</option>
          </select>
        </label>
        <label>
          <span>保留气口</span>
          <select value={padSec} onChange={(e) => setPadSec(Number(e.target.value))}>
            <option value={0.08}>0.08 秒</option>
            <option value={0.12}>0.12 秒</option>
            <option value={0.18}>0.18 秒</option>
          </select>
        </label>
        <button className="cut-detect-btn" disabled={detecting} onClick={() => void handleDetect()} type="button">
          {detecting ? <LoaderCircle size={13} className="spin" /> : <Sparkles size={13} />}
          {detecting ? "扫描静音与气口中…" : "扫描建议删除片段"}
        </button>
      </div>

      {suggestions.length > 0 ? (
        <>
          <div className="cut-summary-bar">
            <span>
              已选 <b>{selectedItems.length}/{suggestions.length}</b> 段 · 预计精简 <b>{totalSavedSec.toFixed(1)}s</b>
            </span>
            <div className="cut-summary-actions">
              <button onClick={() => void onSelectAll(selectedItems.length < suggestions.length)} type="button">
                {selectedItems.length < suggestions.length ? <CheckSquare size={12} /> : <Square size={12} />}
                {selectedItems.length < suggestions.length ? "全选" : "全不选"}
              </button>
              <button onClick={() => void onClear()} title="清空建议列表" type="button">
                <Trash2 size={12} />
              </button>
            </div>
          </div>

          <div className="cut-suggestion-list">
            {suggestions.map((item) => {
              const dur = (item.endFrame - item.startFrame) / Math.max(1, fps);
              return (
                <div key={item.id} className={`cut-suggestion-item ${item.selected ? "is-selected" : "is-skipped"}`}>
                  <label className="cut-check-wrap">
                    <input
                      type="checkbox"
                      checked={item.selected}
                      onChange={(e) => void onToggle(item.id, e.target.checked)}
                    />
                  </label>
                  <div className="cut-item-main" onClick={() => onSeek(item.startFrame)}>
                    <div className="cut-item-top">
                      <span className="cut-tc">{formatTc(item.startFrame, fps)}–{formatTc(item.endFrame, fps)}</span>
                      <span className="cut-dur">-{dur.toFixed(2)}s</span>
                      <span className={`cut-kind-tag kind-${item.kind}`}>{KIND_LABELS[item.kind]}</span>
                    </div>
                    <div className="cut-reason">{item.reason}</div>
                  </div>
                  <button
                    className="cut-preview-btn"
                    onClick={() => onSeek(Math.max(0, item.startFrame - Math.round(fps * 0.4)))}
                    title="跳到片段前 0.4s 试听"
                    type="button"
                  >
                    <Play size={11} />
                  </button>
                </div>
              );
            })}
          </div>

          <button
            className="cut-apply-btn"
            disabled={applying || selectedItems.length === 0}
            onClick={() => void handleApply()}
            type="button"
          >
            {applying ? <LoaderCircle size={14} className="spin" /> : <Scissors size={14} />}
            {applying ? "正在执行波纹删段…" : `确认波纹删除 ${selectedItems.length} 处片段（可撤销）`}
          </button>
        </>
      ) : (
        <div className="review-empty">
          <strong>尚未标出建议删除片段</strong>
          <p>点击上方「扫描建议删除片段」自动标出静音/长气口，也可通过外部 AI 审片 Skill 写入 <code>.visualhyper/cut-suggestions.json</code>。</p>
        </div>
      )}
    </div>
  );
}
