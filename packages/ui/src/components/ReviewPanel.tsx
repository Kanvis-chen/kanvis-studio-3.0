import { Brain, Check, CheckCircle2, Flag, LoaderCircle, MessageSquarePlus, Plus, Send, Trash2 } from "lucide-react";
import { useMemo, useState } from "react";

import type { ReviewStatus, ReviewStoreFile, ReviewThread } from "@visualhyper/core";
import type { StyleMemoryScopeClient, StyleMemorySnapshotClient } from "../api";

const STYLE_CAT_LABEL: Record<string, string> = {
  subtitle: "字幕",
  motion: "动效",
  layout: "构图",
  audio: "音频",
  cover: "封面",
  general: "通用",
};

type FilterTab = "all" | "needs_me" | "waiting_ai" | "resolved";

function formatTc(frame: number, fps: number): string {
  const sec = Math.max(0, frame / Math.max(1, fps));
  const mins = Math.floor(sec / 60);
  const rem = (sec - mins * 60).toFixed(2).padStart(5, "0");
  return `${mins}:${rem}`;
}

function statusMeta(status: ReviewStatus): { label: string; cls: string } {
  switch (status) {
    case "pending":
      return { label: "要改", cls: "is-pending" };
    case "waiting_ai":
      return { label: "等 AI", cls: "is-waiting" };
    case "needs_review":
      return { label: "已改·待看", cls: "is-needs-review" };
    case "resolved":
      return { label: "已完成", cls: "is-resolved" };
  }
}

export function ReviewPanel({
  reviewState,
  fps,
  currentFrame,
  editRevision,
  draftRange,
  composerOpen,
  onMarkCurrentFrame,
  onMarkIn,
  onMarkOut,
  onClearRange,
  onCloseComposer,
  onSeek,
  onCreateThread,
  onReplyThread,
  onSetStatus,
  onDeleteThread,
  onSubmitToAI,
  styleMemory,
  onRememberReview,
  onAddStyleRule,
  onToggleStyleRule,
  onDeleteStyleRule,
}: {
  reviewState: ReviewStoreFile;
  fps: number;
  currentFrame: number;
  editRevision: number;
  draftRange: { startFrame: number; endFrame?: number } | null;
  composerOpen: boolean;
  onMarkCurrentFrame: () => void;
  onMarkIn: () => void;
  onMarkOut: () => void;
  onClearRange: () => void;
  onCloseComposer: () => void;
  onSeek: (frame: number) => void;
  onCreateThread: (input: { startFrame: number; endFrame?: number; text: string }) => Promise<void>;
  onReplyThread: (id: string, text: string) => Promise<void>;
  onSetStatus: (id: string, status: ReviewStatus) => Promise<void>;
  onDeleteThread: (id: string) => Promise<void>;
  onChangeAssignee?: (assignee: string) => Promise<void>;
  onSubmitToAI: () => Promise<void>;
  styleMemory?: StyleMemorySnapshotClient | null;
  onRememberReview?: (thread: ReviewThread) => Promise<void>;
  onAddStyleRule?: (input: { rule: string; scope: StyleMemoryScopeClient }) => Promise<void>;
  onToggleStyleRule?: (id: string, enabled: boolean, scope: StyleMemoryScopeClient) => Promise<void>;
  onDeleteStyleRule?: (id: string, scope: StyleMemoryScopeClient) => Promise<void>;
}) {
  const [filter, setFilter] = useState<FilterTab>("all");
  const [draftText, setDraftText] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [creating, setCreating] = useState(false);
  const [replyOpenId, setReplyOpenId] = useState<string | null>(null);
  const [replyText, setReplyText] = useState("");
  const [memoryOpen, setMemoryOpen] = useState(false);
  const [newRuleText, setNewRuleText] = useState("");
  const [newRuleScope, setNewRuleScope] = useState<StyleMemoryScopeClient>("global");
  const [savingRule, setSavingRule] = useState(false);
  const [rememberingId, setRememberingId] = useState<string | null>(null);

  const styleRules = styleMemory?.effectiveRules ?? [];
  const activeStyleCount = styleRules.filter((r) => r.enabled).length;
  const rememberedReviewIds = useMemo(() => {
    const set = new Set<string>();
    for (const r of styleRules) {
      if (r.sourceReviewId) set.add(r.sourceReviewId);
    }
    return set;
  }, [styleRules]);

  const counts = useMemo(() => {
    let needsMe = 0;
    let waitingAi = 0;
    let resolved = 0;
    for (const t of reviewState.threads) {
      if (t.status === "pending" || t.status === "needs_review") needsMe += 1;
      else if (t.status === "waiting_ai") waitingAi += 1;
      else if (t.status === "resolved") resolved += 1;
    }
    return { all: reviewState.threads.length, needsMe, waitingAi, resolved };
  }, [reviewState.threads]);

  const filtered = useMemo(() => {
    return reviewState.threads.filter((t) => {
      if (filter === "all") return true;
      if (filter === "needs_me") return t.status === "pending" || t.status === "needs_review";
      if (filter === "waiting_ai") return t.status === "waiting_ai";
      return t.status === "resolved";
    });
  }, [reviewState.threads, filter]);

  const activeStart = draftRange ? draftRange.startFrame : currentFrame;
  const activeEnd = draftRange?.endFrame;

  async function handleCreate() {
    const text = draftText.trim();
    if (!text || creating) return;
    setCreating(true);
    try {
      await onCreateThread({
        startFrame: activeStart,
        ...(activeEnd !== undefined && activeEnd > activeStart ? { endFrame: activeEnd } : {}),
        text,
      });
      setDraftText("");
      onClearRange();
      onCloseComposer();
    } finally {
      setCreating(false);
    }
  }

  async function handleSubmitToAI() {
    if (submitting) return;
    setSubmitting(true);
    try {
      await onSubmitToAI();
    } finally {
      setSubmitting(false);
    }
  }

  async function handleReply(thread: ReviewThread) {
    const text = replyText.trim();
    if (!text) return;
    await onReplyThread(thread.id, text);
    setReplyText("");
    setReplyOpenId(null);
  }

  return (
    <div className="review-panel">
      <div className="review-panel-header">
        <div className="review-panel-title">
          <strong>意见</strong>
          <span className="review-stat">要我看 <b>{counts.needsMe}</b></span>
          <span className="review-stat">等 AI <b>{counts.waitingAi}</b></span>
        </div>
        <div className="review-filter-pills" role="tablist" aria-label="意见筛选">
          <button className={filter === "all" ? "active" : ""} onClick={() => setFilter("all")} type="button">全部</button>
          <button className={filter === "needs_me" ? "active" : ""} onClick={() => setFilter("needs_me")} type="button">要我看</button>
          <button className={filter === "waiting_ai" ? "active" : ""} onClick={() => setFilter("waiting_ai")} type="button">等 AI</button>
          <button className={filter === "resolved" ? "active" : ""} onClick={() => setFilter("resolved")} type="button">已完成</button>
        </div>
        <button
          className="review-submit-ai-btn"
          disabled={submitting || counts.needsMe === 0}
          onClick={() => void handleSubmitToAI()}
          type="button"
          title="将当前待处理画面批注一键交给 AI 返工修改"
        >
          {submitting ? <LoaderCircle size={14} className="spin" /> : <Send size={13} />}
          {submitting ? "正在提交给 AI…" : `审完了，交给 AI${counts.needsMe ? ` (${counts.needsMe})` : ""}`}
        </button>

        {onAddStyleRule ? (
          <div className="style-mem-box">
            <button
              type="button"
              className={`style-mem-toggle ${memoryOpen ? "is-open" : ""}`}
              onClick={() => setMemoryOpen((v) => !v)}
              title="内置 AI 与 Antigravity / Claude / Codex MCP 剪片前均会自动读取这里的审美偏好"
            >
              <span className="style-mem-toggle-left">
                <Brain size={13} />
                <span>审美记忆</span>
                <em className="style-mem-count">{activeStyleCount} 条生效</em>
              </span>
              <span>{memoryOpen ? "▴" : "▾"}</span>
            </button>
            {memoryOpen ? (
              <div className="style-mem-body">
                <div className="style-mem-add-row">
                  <input
                    className="style-mem-input"
                    type="text"
                    placeholder="写一条偏好，如：字幕字号 52px、禁止遮挡人脸…"
                    value={newRuleText}
                    onChange={(e) => setNewRuleText(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && newRuleText.trim() && !savingRule) {
                        e.preventDefault();
                        setSavingRule(true);
                        void onAddStyleRule({ rule: newRuleText.trim(), scope: newRuleScope })
                          .then(() => setNewRuleText(""))
                          .finally(() => setSavingRule(false));
                      }
                    }}
                  />
                  <select
                    className="style-mem-scope"
                    value={newRuleScope}
                    onChange={(e) => setNewRuleScope(e.target.value as StyleMemoryScopeClient)}
                    title="全局 = 所有工程自动复用；本工程 = 仅当前工程生效"
                  >
                    <option value="global">全局</option>
                    <option value="project">本工程</option>
                  </select>
                  <button
                    type="button"
                    className="style-mem-add-btn"
                    disabled={!newRuleText.trim() || savingRule}
                    onClick={() => {
                      if (!newRuleText.trim() || savingRule) return;
                      setSavingRule(true);
                      void onAddStyleRule({ rule: newRuleText.trim(), scope: newRuleScope })
                        .then(() => setNewRuleText(""))
                        .finally(() => setSavingRule(false));
                    }}
                    title="保存为审美偏好"
                  >
                    <Plus size={12} />
                  </button>
                </div>
                {styleRules.length === 0 ? (
                  <p className="style-mem-empty">暂无偏好：可在下方任意批注点「🧠 记为偏好」一键沉淀，下次 AI 自动照做。</p>
                ) : (
                  <div className="style-mem-list">
                    {styleRules.map((r) => (
                      <div key={`${r.scope}-${r.id}`} className={`style-mem-item ${r.enabled ? "" : "is-disabled"}`}>
                        <input
                          type="checkbox"
                          checked={r.enabled}
                          onChange={(e) => onToggleStyleRule && void onToggleStyleRule(r.id, e.target.checked, r.scope)}
                          title={r.enabled ? "点击暂时停用此偏好" : "点击启用此偏好"}
                        />
                        <div className="style-mem-item-text">
                          <div className="style-mem-item-meta">
                            <span className="style-mem-cat">{STYLE_CAT_LABEL[r.category] ?? "通用"}</span>
                            <span className="style-mem-scope-tag">{r.scope === "project" ? "本工程" : "全局"}</span>
                            {r.source === "review" ? <span className="style-mem-src-tag">来自批注</span> : null}
                          </div>
                          <p title={r.rule}>{r.rule}</p>
                        </div>
                        {onDeleteStyleRule ? (
                          <button
                            type="button"
                            className="review-icon-btn danger"
                            onClick={() => void onDeleteStyleRule(r.id, r.scope)}
                            title="删除此条审美偏好"
                          >
                            <Trash2 size={11} />
                          </button>
                        ) : null}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>

      <div className="review-quick-bar">
        <button className="review-mark-btn" onClick={onMarkCurrentFrame} type="button" title="标注当前帧并写修改意见（快捷键 M）">
          <Flag size={12} />标这一帧 <kbd>M</kbd>
        </button>
        <button className={`review-mark-btn ${draftRange ? "active" : ""}`} onClick={onMarkIn} type="button" title="设置批注起点（快捷键 I）">
          起点 <kbd>I</kbd>
        </button>
        <button className={`review-mark-btn ${draftRange?.endFrame !== undefined ? "active" : ""}`} onClick={onMarkOut} type="button" title="设置批注终点（快捷键 O）">
          终点 <kbd>O</kbd>
        </button>
      </div>

      {(composerOpen || draftRange) ? (
        <div className="review-composer">
          <div className="review-composer-head">
            <span className="review-tc-pill">
              {activeEnd !== undefined && activeEnd > activeStart
                ? `${formatTc(activeStart, fps)}–${formatTc(activeEnd, fps)}`
                : formatTc(activeStart, fps)}
            </span>
            <span className="review-rev-tag">v{editRevision} 时提</span>
            {draftRange ? (
              <button className="review-link-btn" onClick={onClearRange} type="button">清除区间</button>
            ) : null}
          </div>
          <textarea
            className="review-textarea"
            rows={3}
            placeholder="纯甲方大白话反馈即可，比如：这几个花字太土了，换成更高级的创意镜头，再加一个节奏音效…"
            value={draftText}
            onChange={(e) => setDraftText(e.target.value)}
            onKeyDown={(e) => {
              if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
                e.preventDefault();
                void handleCreate();
              }
            }}
          />
          <div className="review-composer-actions">
            <button className="review-ghost-btn" onClick={() => { setDraftText(""); onClearRange(); onCloseComposer(); }} type="button">取消</button>
            <button className="review-primary-btn" disabled={!draftText.trim() || creating} onClick={() => void handleCreate()} type="button">
              <MessageSquarePlus size={12} />{creating ? "保存中…" : "记下意见"}
            </button>
          </div>
        </div>
      ) : null}

      <div className="review-thread-list">
        {filtered.length === 0 ? (
          <div className="review-empty">
            <strong>暂无审片意见</strong>
            <p>播放到需要修改的画面，按 <kbd>M</kbd> 标这一帧，或用 <kbd>I</kbd>/<kbd>O</kbd> 框一段区间，直接用大白话写下修改意见，再一键「审完了，交给 AI」。</p>
          </div>
        ) : filtered.map((thread) => {
          const meta = statusMeta(thread.status);
          const tcLabel = thread.endFrame !== undefined && thread.endFrame > thread.startFrame
            ? `${formatTc(thread.startFrame, fps)}–${formatTc(thread.endFrame, fps)}`
            : formatTc(thread.startFrame, fps);
          return (
            <article key={thread.id} className={`review-thread-card ${meta.cls}`}>
              <header className="review-thread-head">
                <button className="review-tc-jump" onClick={() => onSeek(thread.startFrame)} type="button" title="点击跳转到该时间点">
                  {tcLabel}
                </button>
                <span className={`review-badge ${meta.cls}`}>{meta.label}</span>
                <span className="review-rev-tag">v{thread.createdRevision} 时提</span>
                <div className="review-thread-head-actions">
                  {thread.status !== "resolved" ? (
                    <button className="review-icon-btn" onClick={() => void onSetStatus(thread.id, "resolved")} title="标记已完成" type="button">
                      <CheckCircle2 size={13} />
                    </button>
                  ) : null}
                  <button className="review-icon-btn danger" onClick={() => void onDeleteThread(thread.id)} title="删除该条意见" type="button">
                    <Trash2 size={12} />
                  </button>
                </div>
              </header>

              <div className="review-messages">
                {thread.messages.map((msg) => (
                  <div key={msg.id} className={`review-msg ${msg.role === "ai" ? "from-ai" : "from-user"}`}>
                    <span className="review-msg-role">{msg.role === "ai" ? "AI" : "我"}</span>
                    <div className="review-msg-body">
                      <p>{msg.text}</p>
                      {msg.revision !== undefined ? <small>v{msg.revision}</small> : null}
                    </div>
                  </div>
                ))}
              </div>

              {replyOpenId === thread.id ? (
                <div className="review-reply-box">
                  <textarea
                    className="review-textarea"
                    rows={2}
                    placeholder="继续追问或补充大白话修改意见…"
                    value={replyText}
                    onChange={(e) => setReplyText(e.target.value)}
                  />
                  <div className="review-composer-actions">
                    <button className="review-ghost-btn" onClick={() => { setReplyOpenId(null); setReplyText(""); }} type="button">取消</button>
                    <button className="review-primary-btn" disabled={!replyText.trim()} onClick={() => void handleReply(thread)} type="button">追加意见</button>
                  </div>
                </div>
              ) : (
                <div className="review-thread-footer">
                  <button className="review-link-btn" onClick={() => { setReplyOpenId(thread.id); setReplyText(""); }} type="button">继续反馈</button>
                  {onRememberReview ? (
                    <button
                      className={`review-link-btn review-remember-btn ${rememberedReviewIds.has(thread.id) ? "is-saved" : ""}`}
                      disabled={rememberingId === thread.id}
                      onClick={() => {
                        setRememberingId(thread.id);
                        void onRememberReview(thread).finally(() => setRememberingId(null));
                      }}
                      type="button"
                      title="把这条画面意见一键沉淀到创作者审美记忆（后续内置 AI 与 Antigravity / Claude / Codex 自动遵守）"
                    >
                      {rememberedReviewIds.has(thread.id) ? (
                        <><Check size={11} /> 已记为偏好</>
                      ) : (
                        <><Brain size={11} /> {rememberingId === thread.id ? "沉淀中…" : "记为审美偏好"}</>
                      )}
                    </button>
                  ) : null}
                  {thread.status === "resolved" ? (
                    <button className="review-link-btn" onClick={() => void onSetStatus(thread.id, "pending")} type="button">重新打开</button>
                  ) : null}
                </div>
              )}
            </article>
          );
        })}
      </div>
    </div>
  );
}
