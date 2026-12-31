import { useEffect, useRef, useState } from "react";
import { subscribePanelEvent } from "../sse-bus";

type LiveTraceEvent = {
  id?: string;
  code?: string;
  action?: string;
  agent?: string;
  tag?: string;
  color?: string;
  layerId?: string;
  captionId?: string;
  trackId?: string;
  label?: string;
  log?: string;
  durationSec?: number;
  kind?: string;
  dualChannel?: boolean;
  opIndex?: number;
  totalOps?: number;
};

type VirtualCursorState = {
  role: string;
  color: string;
  x: number;
  y: number;
  ghost?: string;
  ghostMeta?: string;
  dragging: boolean;
  clicking: boolean;
  rippleKey: number;
  visible: boolean;
};

type DropSnapState = {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  color: string;
  label: string;
};

type CanvasHighlightState = {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  color: string;
  tag: string;
};

type BeamArc = {
  id: string;
  sx: number;
  sy: number;
  tx: number;
  ty: number;
  color: string;
  mode: "canvas" | "timeline";
};

const AI_VISUAL_MODE_KEY = "kanvis.aiVisualMode";

/**
 * AI 接管蓝框 + 多虚拟光标实时编排演出层（不阻塞真实鼠标点击）。
 * 支持内置 AI 对话框（/api/omni/execute）、HTTP MCP 与外部 stdio MCP 写入事件。
 */
export function LiveAIEditFX({
  active,
  triggerKey,
  label,
  codeReplayActive = false,
  showBeams = true,
}: {
  active: boolean;
  triggerKey: number;
  label?: string;
  codeReplayActive?: boolean;
  showBeams?: boolean;
}) {
  const [visualMode, setVisualMode] = useState<"cinematic" | "fast">(() => {
    try {
      return window.localStorage.getItem(AI_VISUAL_MODE_KEY) === "fast" ? "fast" : "cinematic";
    } catch {
      return "cinematic";
    }
  });
  const visualModeRef = useRef(visualMode);
  visualModeRef.current = visualMode;

  const [sessionAgent, setSessionAgent] = useState("");
  const sessionAgentRef = useRef("");
  sessionAgentRef.current = sessionAgent;
  const [sessionText, setSessionText] = useState("");
  const [takeoverVisible, setTakeoverVisible] = useState(false);
  const takeoverVisibleRef = useRef(false);
  takeoverVisibleRef.current = takeoverVisible;
  // 外部协作长会话锁：当外部 Agent 处于 thinking/working 期间，强制保持蓝色 AI 接管边框与悬浮状态条常亮，
  // 避免多批次流式写入间隙被单批 session.end 误隐藏；收到 done/error 或用户点「接管」后解锁退出。
  const sessionLockedRef = useRef(false);
  const codeReplayRef = useRef(codeReplayActive);
  codeReplayRef.current = codeReplayActive;
  const [arcs, setArcs] = useState<BeamArc[]>([]);
  const [cursors, setCursors] = useState<Record<string, VirtualCursorState>>({});
  const [snapZone, setSnapZone] = useState<DropSnapState | null>(null);
  const [canvasHighlight, setCanvasHighlight] = useState<CanvasHighlightState | null>(null);
  const prevKey = useRef(triggerKey);
  const dismissedRef = useRef(false);
  const timersRef = useRef<number[]>([]);
  const hideTimerRef = useRef<number | null>(null);

  const schedule = (fn: () => void, ms: number) => {
    const id = window.setTimeout(() => {
      timersRef.current = timersRef.current.filter((t) => t !== id);
      fn();
    }, ms);
    timersRef.current.push(id);
    return id;
  };

  const clearAllTimers = () => {
    timersRef.current.forEach((id) => window.clearTimeout(id));
    timersRef.current = [];
    if (hideTimerRef.current !== null) {
      window.clearTimeout(hideTimerRef.current);
      hideTimerRef.current = null;
    }
  };

  const toggleVisualMode = () => {
    setVisualMode((prev) => {
      const next = prev === "cinematic" ? "fast" : "cinematic";
      try { window.localStorage.setItem(AI_VISUAL_MODE_KEY, next); } catch { /* ignore */ }
      if (next === "fast") {
        setArcs([]);
        setCursors({});
      }
      return next;
    });
  };

  const dismissTakeover = () => {
    dismissedRef.current = true;
    sessionLockedRef.current = false;
    clearAllTimers();
    setTakeoverVisible(false);
    setArcs([]);
    setCursors({});
    setSnapZone(null);
    setCanvasHighlight(null);
  };

  const resolveOrigin = (role: string) => {
    const w = typeof window !== "undefined" ? window.innerWidth : 1440;
    const h = typeof window !== "undefined" ? window.innerHeight : 900;
    if (typeof document === "undefined") return { x: 240, y: 260 };
    const activeCodeEl = document.querySelector<HTMLElement>('[data-code-origin-active="true"]');
    const codeListEl = document.querySelector<HTMLElement>(".sc-hud-list");
    if (activeCodeEl) {
      const r = activeCodeEl.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        let cy = r.top + r.height * 0.5;
        let cx = r.right + 2;
        if (codeListEl) {
          const lr = codeListEl.getBoundingClientRect();
          if (lr.height > 20) {
            cy = Math.max(lr.top + 14, Math.min(lr.bottom - 14, cy));
            cx = Math.min(lr.right - 2, cx);
          }
        }
        return { x: cx, y: cy };
      }
    }
    const mediaPanel = document.querySelector<HTMLElement>(".sc-context-panel, .resource-panel");
    const roleOffsets: Record<string, number> = {
      "主轨剪辑": 0.28,
      "画中画": 0.44,
      "字幕师": 0.58,
      "动效师": 0.36,
      "混音师": 0.68,
    };
    const ratio = roleOffsets[role] ?? 0.42;
    if (mediaPanel && mediaPanel.getBoundingClientRect().width > 40) {
      const r = mediaPanel.getBoundingClientRect();
      return { x: r.right - 6, y: Math.min(h - 260, r.top + r.height * ratio) };
    }
    return { x: role === "字幕师" || role === "动效师" ? w - 80 : 60, y: Math.min(h - 280, 140 + ratio * 220) };
  };

  // 通道 1（激光连线目标）：精准定位中央预览画布中对应的图层 / 动效卡 / 字幕元素
  const resolveCanvasTargetRect = (
    ev: LiveTraceEvent,
    originY: number,
  ): { tx: number; ty: number; rect: { x: number; y: number; w: number; h: number } } | null => {
    if (typeof document === "undefined" || ev.kind === "audio") return null;
    const stageEl = document.querySelector<HTMLElement>(".artifact-canvas-stage, .artifact-stage");
    const stageRect = stageEl?.getBoundingClientRect();

    let boxEl: HTMLElement | null = null;
    if (ev.captionId || ev.kind === "caption") {
      boxEl = document.querySelector<HTMLElement>(".artifact-layer-box.kind-caption");
    } else if (ev.layerId) {
      boxEl = document.querySelector<HTMLElement>(`.artifact-layer-box[data-layer-id="${ev.layerId}"]`);
    }
    if (!boxEl) return null;
    const r = boxEl.getBoundingClientRect();
    if (r.width <= 8 || r.height <= 8) return null;

    const isFullFrame = Boolean(stageRect && r.width >= stageRect.width * 0.84 && r.height >= stageRect.height * 0.84);
    const tx = isFullFrame ? r.left + 14 : r.left + Math.min(18, r.width * 0.14);
    const ty = isFullFrame
      ? Math.max(r.top + 38, Math.min(r.bottom - 38, originY))
      : r.top + r.height * 0.5;
    return {
      tx,
      ty,
      rect: { x: r.left, y: r.top, w: r.width, h: r.height },
    };
  };

  // 通道 2（鼠标拖拽目标）：严格定位底部时间轴对应轨道片段或精确字幕胶囊（绝不漂移或落入画布）
  const resolveTimelineTargetRect = (
    ev: LiveTraceEvent,
  ): { el: HTMLElement | null; x: number; y: number; left: number; top: number; width: number; height: number } | null => {
    if (typeof document === "undefined") return null;
    const vw = typeof window !== "undefined" ? window.innerWidth : 1440;
    const vh = typeof window !== "undefined" ? window.innerHeight : 900;

    // 1) 优先命中精确字幕胶囊（data-caption-id）
    if (ev.captionId) {
      const capEl = document.querySelector<HTMLElement>(`.artifact-track-clip.caption-clip[data-caption-id="${ev.captionId}"]`);
      if (capEl) {
        let r = capEl.getBoundingClientRect();
        if (r.right < 90 || r.left > vw - 40) {
          capEl.scrollIntoView({ behavior: "auto", block: "nearest", inline: "center" });
          r = capEl.getBoundingClientRect();
        }
        if (r.width > 0 && r.height > 0 && r.top > vh * 0.42) {
          const clampedLeft = Math.max(88, Math.min(vw - 90, r.left));
          const clampedWidth = Math.max(46, Math.min(200, r.width, vw - clampedLeft - 24));
          return {
            el: capEl,
            x: clampedLeft + Math.min(48, clampedWidth * 0.5),
            y: r.top + r.height * 0.5,
            left: clampedLeft,
            top: r.top,
            width: clampedWidth,
            height: Math.max(24, r.height),
          };
        }
      }
    }

    // 2) 严格只命中底部时间轴轨道片段（.artifact-track-clip[data-layer-id]）
    if (ev.layerId) {
      const clipEl = document.querySelector<HTMLElement>(`.artifact-track-clip[data-layer-id="${ev.layerId}"]`);
      if (clipEl) {
        let r = clipEl.getBoundingClientRect();
        if (r.right < 90 || r.left > vw - 40) {
          clipEl.scrollIntoView({ behavior: "auto", block: "nearest", inline: "center" });
          r = clipEl.getBoundingClientRect();
        }
        if (r.width > 0 && r.height > 0 && r.top > vh * 0.42) {
          const clampedLeft = Math.max(88, Math.min(vw - 90, r.left));
          const clampedWidth = Math.max(46, Math.min(220, r.width, vw - clampedLeft - 24));
          return {
            el: clipEl,
            x: clampedLeft + Math.min(54, clampedWidth * 0.45),
            y: r.top + r.height * 0.5,
            left: clampedLeft,
            top: r.top,
            width: clampedWidth,
            height: Math.max(24, r.height),
          };
        }
      }
    }

    // 3) 兜底：取底部时间轴对应轨道行 + 当前播放头精确 X 坐标交点（彻底解决缩放聚合时的落点偏移）
    const rowEl = (ev.trackId ? document.querySelector<HTMLElement>(`[data-track-id="${ev.trackId}"]`) : null)
      ?? document.querySelector<HTMLElement>("[data-track-id]");
    if (rowEl) {
      const r = rowEl.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        const playheadEl = document.querySelector<HTMLElement>(".timeline-playhead-line, .timeline-playhead");
        const pr = playheadEl?.getBoundingClientRect();
        const anchorX = pr && pr.left > r.left + 80 && pr.left < vw - 40
          ? pr.left
          : r.left + Math.min(200, r.width * 0.24);
        const left = Math.max(118, Math.min(vw - 140, anchorX));
        const width = 96;
        return {
          el: null,
          x: left + width * 0.45,
          y: r.top + r.height * 0.5,
          left,
          top: r.top + 3,
          width,
          height: Math.max(24, r.height - 6),
        };
      }
    }
    return null;
  };

  const bumpAutoHide = (delayMs = 2_400) => {
    if (hideTimerRef.current !== null) window.clearTimeout(hideTimerRef.current);
    hideTimerRef.current = window.setTimeout(() => {
      if (codeReplayRef.current) return;
      setTakeoverVisible(false);
      setArcs([]);
      setCursors({});
      setSnapZone(null);
      setCanvasHighlight(null);
    }, delayMs);
  };

  const playCursorStep = (ev: LiveTraceEvent, attempt = 0) => {
    if (dismissedRef.current || visualModeRef.current === "fast") return;
    const role = ev.tag || "AI 导演";
    const color = ev.color || "#38BDF8";
    const timelineTarget = resolveTimelineTargetRect(ev);
    if (!timelineTarget) {
      if ((ev.layerId || ev.captionId) && attempt < 6) {
        schedule(() => playCursorStep(ev, attempt + 1), 130);
      }
      return;
    }

    const origin = resolveOrigin(role);
    const canvasTarget = resolveCanvasTargetRect(ev, origin.y);
    const ghostLabel = ev.label ? ev.label.slice(0, 22) : (ev.action === "add" ? "新片段" : undefined);
    const ghostMeta = typeof ev.durationSec === "number" && ev.durationSec > 0
      ? `${role} · ${ev.durationSec.toFixed(1)}s`
      : role;
    const stepKey = ev.id || ev.captionId || ev.layerId || `${role}-${Date.now()}`;

    // 阶段 1：鼠标停在左侧代码行发光发射点按下抓取 + 激光连线立即连向中央画布对应元素并微高亮
    setCursors((prev) => ({
      ...prev,
      [role]: {
        role,
        color,
        x: origin.x - 16,
        y: origin.y - 4,
        ...(ghostLabel && ev.action === "add" ? { ghost: ghostLabel, ghostMeta } : {}),
        dragging: false,
        clicking: true,
        rippleKey: (prev[role]?.rippleKey ?? 0) + 1,
        visible: true,
      },
    }));

    if (canvasTarget) {
      setArcs([{
        id: stepKey,
        sx: origin.x,
        sy: origin.y,
        tx: canvasTarget.tx,
        ty: canvasTarget.ty,
        color,
        mode: "canvas",
      }]);
      setCanvasHighlight({
        id: stepKey,
        x: canvasTarget.rect.x,
        y: canvasTarget.rect.y,
        w: canvasTarget.rect.w,
        h: canvasTarget.rect.h,
        color,
        tag: role,
      });
    } else if (!ev.dualChannel) {
      setArcs((prev) => [
        ...prev.filter((item) => item.id !== stepKey).slice(-1),
        { id: stepKey, sx: origin.x, sy: origin.y, tx: timelineTarget.x, ty: timelineTarget.y, color, mode: "timeline" },
      ]);
      setCanvasHighlight(null);
    } else {
      // 纯音频片段在画布无视觉框，轻连底部音轨
      setArcs([{
        id: stepKey,
        sx: origin.x,
        sy: origin.y,
        tx: timelineTarget.x,
        ty: timelineTarget.y,
        color,
        mode: "timeline",
      }]);
      setCanvasHighlight(null);
    }

    // 阶段 2：仿真鼠标抓起半透明实体素材卡从左栏拖到底部时间轴精准轨道 + 亮起磁吸落点框
    schedule(() => {
      if (dismissedRef.current) return;
      setSnapZone({
        id: stepKey,
        x: timelineTarget.left,
        y: timelineTarget.top,
        w: timelineTarget.width,
        h: timelineTarget.height,
        color,
        label: ghostLabel || role,
      });
      setCursors((prev) => {
        const cur = prev[role];
        if (!cur) return prev;
        return {
          ...prev,
          [role]: {
            ...cur,
            x: timelineTarget.x,
            y: timelineTarget.y,
            dragging: ev.action === "add",
            clicking: false,
          },
        };
      });
    }, 90);

    // 阶段 3：到达目标轨道/字幕胶囊，松手落轨 + 磁吸闪光
    schedule(() => {
      if (dismissedRef.current) return;
      setSnapZone((cur) => (cur?.id === stepKey ? null : cur));
      setCursors((prev) => {
        const cur = prev[role];
        if (!cur) return prev;
        const { ghost: _drop, ghostMeta: _dropMeta, ...rest } = cur;
        return { ...prev, [role]: { ...rest, dragging: false, clicking: true, rippleKey: cur.rippleKey + 1 } };
      });
      if (timelineTarget.el) {
        timelineTarget.el.classList.add("ks-ai-flash");
        schedule(() => timelineTarget.el?.classList.remove("ks-ai-flash"), 780);
      }
    }, 520);

    schedule(() => {
      setCanvasHighlight((cur) => (cur?.id === stepKey ? null : cur));
      setArcs((prev) => prev.filter((item) => item.id !== stepKey));
      setCursors((prev) => {
        const cur = prev[role];
        if (!cur) return prev;
        return { ...prev, [role]: { ...cur, clicking: false, visible: false } };
      });
    }, 1_450);
  };

  useEffect(() => {
    if (!active) return;
    if (triggerKey === prevKey.current) return;
    prevKey.current = triggerKey;
  }, [active, triggerKey, label]);

  useEffect(() => {
    if (!active || typeof EventSource === "undefined") return;
    const handleTrace = (data: LiveTraceEvent) => {
      if (data.code === "session.start") {
        dismissedRef.current = false;
        setSessionAgent(data.agent || "AI 剪辑助手");
        setSessionText(data.log || "正在接管并编排时间轴…");
        setTakeoverVisible(true);
        bumpAutoHide(60_000);
        return;
      }
      if (data.code === "session.end") {
        if (!dismissedRef.current && takeoverVisibleRef.current && !sessionLockedRef.current) {
          bumpAutoHide(visualModeRef.current === "fast" ? 900 : 2_400);
        }
        return;
      }
      if (dismissedRef.current) return;
      const agentName = data.agent || sessionAgentRef.current || "AI 剪辑助手";
      const total = data.totalOps ?? 1;
      const idx = data.opIndex ?? 0;
      const delay = visualModeRef.current === "cinematic" ? Math.min(idx, 12) * 240 : 0;

      setSessionAgent(agentName);
      setTakeoverVisible(true);
      if (visualModeRef.current === "fast") {
        setSessionText(total > 1 ? `已同步编排 ${total} 处变更` : (data.log || "已更新"));
        if (!sessionLockedRef.current) bumpAutoHide(1_100);
        return;
      }

      schedule(() => {
        if (dismissedRef.current) return;
        const prefix = total > 1 ? `(${idx + 1}/${total}) ` : "";
        setSessionText(`${prefix}${data.log || "正在编排片段"}`);
        playCursorStep(data);
        if (!sessionLockedRef.current) bumpAutoHide(2_400);
      }, delay);
    };

    const onTrace = (ev: MessageEvent) => {
      try {
        handleTrace(JSON.parse(String(ev.data)) as LiveTraceEvent);
      } catch {
        // ignore malformed trace
      }
    };
    const onCopilotSync = (ev: MessageEvent) => {
      try {
        const payload = JSON.parse(String(ev.data)) as {
          agent?: string;
          status?: string;
          stepLog?: string;
          progress?: number;
        };
        const status = payload.status || "working";
        const agentName = payload.agent || sessionAgentRef.current || "外部 AI 助手";
        const pct = typeof payload.progress === "number" ? ` · ${Math.round(payload.progress)}%` : "";
        if (status === "thinking" || status === "working") {
          dismissedRef.current = false;
          sessionLockedRef.current = true;
          setSessionAgent(agentName);
          setSessionText(`${payload.stepLog || "AI 正在实时自动剪辑…"}${pct}`);
          setTakeoverVisible(true);
          bumpAutoHide(120_000);
        } else if (status === "done" || status === "error") {
          sessionLockedRef.current = false;
          if (!dismissedRef.current) {
            setSessionAgent(agentName);
            setSessionText(status === "done" ? (payload.stepLog || "自动剪辑编排完成") : (payload.stepLog || "编排异常"));
            setTakeoverVisible(true);
            bumpAutoHide(2_600);
          }
        }
      } catch {
        // ignore malformed copilot-sync
      }
    };
    const onCustomTrace = (ev: Event) => {
      const detail = (ev as CustomEvent<LiveTraceEvent>).detail;
      if (detail?.layerId || detail?.captionId || detail?.trackId) {
        dismissedRef.current = false;
        // 延迟 1 帧等待左侧代码面板完成高亮行滚动，再精准测量起点坐标
        window.requestAnimationFrame(() => {
          if (!dismissedRef.current) {
            handleTrace({ ...detail, agent: "代码回放", tag: detail.tag || "AI 导演", action: "add" });
          }
        });
      }
    };
    const onCustomStop = () => {
      dismissedRef.current = false;
      sessionLockedRef.current = false;
      clearAllTimers();
      setTakeoverVisible(false);
      setArcs([]);
      setCursors({});
      setSnapZone(null);
      setCanvasHighlight(null);
    };
    const unsub = subscribePanelEvent("ai-trace", onTrace);
    const unsubCopilot = subscribePanelEvent("copilot-sync", onCopilotSync);
    window.addEventListener("kanvis:live-trace", onCustomTrace);
    window.addEventListener("kanvis:live-trace-stop", onCustomStop);
    return () => {
      unsub();
      unsubCopilot();
      window.removeEventListener("kanvis:live-trace", onCustomTrace);
      window.removeEventListener("kanvis:live-trace-stop", onCustomStop);
      clearAllTimers();
    };
  }, [active]);

  useEffect(() => {
    if (codeReplayActive) {
      dismissedRef.current = false;
      setTakeoverVisible(true);
    } else if (!sessionLockedRef.current) {
      setArcs([]);
      setCursors({});
      setSnapZone(null);
      setCanvasHighlight(null);
      setTakeoverVisible(false);
    }
  }, [codeReplayActive]);

  const cursorList = Object.values(cursors).filter((c) => c.visible);
  const showFrame = takeoverVisible || codeReplayActive;
  if (!active || (!showFrame && arcs.length === 0 && cursorList.length === 0 && !snapZone && !canvasHighlight)) return null;

  const w = typeof window !== "undefined" ? window.innerWidth : 1440;
  const h = typeof window !== "undefined" ? window.innerHeight : 900;

  return (
    <div className="ks-live-fx-overlay" aria-hidden="true">
      {showFrame ? <div className={`ks-takeover-frame ${visualMode === "fast" ? "is-fast" : ""}`} /> : null}
      {takeoverVisible && !codeReplayActive ? (
        <div className="ks-takeover-capsule" role="status" aria-hidden="false">
          <span className="ks-takeover-dot" />
          <span className="ks-takeover-agent">{sessionAgent || "AI 剪辑助手"}</span>
          <span className="ks-takeover-text">{sessionText || "正在编排时间轴…"}</span>
          <button
            type="button"
            className="ks-takeover-btn"
            onClick={toggleVisualMode}
            title="切换演示模式（蓝框 + 多光标拖拽）或极速模式（跳过动画）"
          >
            {visualMode === "cinematic" ? "演示模式" : "极速模式"}
          </button>
          <button
            type="button"
            className="ks-takeover-btn is-stop"
            onClick={dismissTakeover}
            title="隐藏 AI 接管动画，随时手动编辑"
          >
            接管
          </button>
        </div>
      ) : null}

      {visualMode === "cinematic" && showBeams && arcs.length > 0 ? (
        <svg className="ks-beam-svg" width={w} height={h} viewBox={`0 0 ${w} ${h}`}>
          <defs>
            <filter id="kanvis-code-arc-glow" x="-25%" y="-25%" width="150%" height="150%">
              <feGaussianBlur stdDeviation="3.5" result="blur" />
              <feMerge>
                <feMergeNode in="blur" />
                <feMergeNode in="SourceGraphic" />
              </feMerge>
            </filter>
          </defs>
          {arcs.map((arc, idx) => {
            const isLatest = idx === arcs.length - 1;
            let d: string;
            if (arc.mode === "canvas") {
              // 通道 1：左栏代码行 → 中央预览画布对应元素，采用丝滑水平 S 曲线节点连线
              const dx = Math.max(48, arc.tx - arc.sx);
              const c1x = arc.sx + dx * 0.48;
              const c1y = arc.sy;
              const c2x = arc.tx - dx * 0.45;
              const c2y = arc.ty;
              d = `M ${arc.sx} ${arc.sy} C ${c1x} ${c1y}, ${c2x} ${c2y}, ${arc.tx} ${arc.ty}`;
            } else {
              // 兜底音轨连线：沿左下走廊下潜
              const elbowX = Math.min(arc.sx + 26, Math.max(arc.sx - 10, arc.tx - 160));
              const corridorY = Math.max(arc.sy + 120, arc.ty - 38);
              const c1x = elbowX;
              const c1y = corridorY;
              const c2x = Math.max(elbowX + 40, arc.tx - 90);
              const c2y = corridorY;
              d = `M ${arc.sx} ${arc.sy} C ${c1x} ${c1y}, ${c2x} ${c2y}, ${arc.tx} ${arc.ty}`;
            }
            return (
              <g key={`${arc.id}-${idx}`} filter="url(#kanvis-code-arc-glow)">
                <path d={d} fill="none" stroke={arc.color} strokeOpacity={isLatest ? "0.34" : "0.14"} strokeWidth={isLatest ? "4.5" : "2.5"} />
                <path
                  d={d}
                  className="ks-beam-flow"
                  fill="none"
                  stroke={isLatest ? "#E0F2FE" : arc.color}
                  strokeWidth={isLatest ? "2.1" : "1.4"}
                  strokeOpacity={isLatest ? "0.95" : "0.45"}
                  strokeDasharray="11 6"
                />
                <circle cx={arc.sx} cy={arc.sy} r={isLatest ? "4.5" : "3"} fill={isLatest ? "#E0F2FE" : arc.color} />
                <circle cx={arc.tx} cy={arc.ty} r={isLatest ? "5" : "3.5"} fill={arc.color} />
                {isLatest ? (
                  <circle cx={arc.tx} cy={arc.ty} r="12" fill="none" stroke={arc.color} strokeWidth="1.8" className="ks-beam-impact-ring" />
                ) : null}
              </g>
            );
          })}
        </svg>
      ) : null}

      {/* 中央画布被激光连线命中的对应图层/字幕微高亮框 */}
      {visualMode === "cinematic" && showBeams && canvasHighlight ? (
        <div
          className="ks-canvas-target-ring"
          style={{
            left: `${canvasHighlight.x.toFixed(1)}px`,
            top: `${canvasHighlight.y.toFixed(1)}px`,
            width: `${canvasHighlight.w.toFixed(1)}px`,
            height: `${canvasHighlight.h.toFixed(1)}px`,
            borderColor: canvasHighlight.color,
            boxShadow: `0 0 0 1px ${canvasHighlight.color}55, inset 0 0 18px ${canvasHighlight.color}24, 0 0 24px ${canvasHighlight.color}38`,
          }}
        >
          <span className="ks-canvas-target-badge" style={{ background: canvasHighlight.color }}>
            {canvasHighlight.tag}
          </span>
        </div>
      ) : null}

      {/* 时间轴目标轨道蓝色磁吸落点预览框 + 垂直磁吸对齐线 */}
      {visualMode === "cinematic" && snapZone ? (
        <div
          className="ks-drop-snap-zone"
          style={{
            left: `${snapZone.x.toFixed(1)}px`,
            top: `${snapZone.y.toFixed(1)}px`,
            width: `${snapZone.w.toFixed(1)}px`,
            height: `${snapZone.h.toFixed(1)}px`,
            borderColor: snapZone.color,
            boxShadow: `0 0 0 1px ${snapZone.color}66, 0 0 22px ${snapZone.color}55`,
          }}
        >
          <span className="ks-drop-snap-guide" style={{ background: snapZone.color }} />
          <span className="ks-drop-snap-label">{snapZone.label}</span>
        </div>
      ) : null}

      {visualMode === "cinematic"
        ? cursorList.map((cur) => (
            <div
              key={cur.role}
              className={`ks-live-cursor ${cur.dragging ? "is-dragging" : ""} ${cur.clicking ? "is-clicking" : ""}`}
              style={{
                transform: `translate3d(${cur.x.toFixed(1)}px, ${cur.y.toFixed(1)}px, 0)`,
                color: cur.color,
              }}
            >
              {cur.clicking ? <span key={cur.rippleKey} className="ks-live-cursor-ripple" /> : null}
              <svg width="24" height="24" viewBox="0 0 24 24" fill="currentColor">
                <path d="M4.2 1.8 4.2 17.6 8.6 13.7 11.8 21.4 15 20 11.9 12.4 18.2 12.2Z" stroke="#fff" strokeWidth="1.7" strokeLinejoin="round" />
              </svg>
              <span className="ks-live-cursor-tag" style={{ background: cur.color }}>{cur.role}</span>
              {cur.ghost ? (
                <div className="ks-drag-clip-card" style={{ borderLeftColor: cur.color }}>
                  <span className="ks-drag-clip-title">{cur.ghost}</span>
                  <span className="ks-drag-clip-meta">{cur.ghostMeta || cur.role}</span>
                </div>
              ) : null}
            </div>
          ))
        : null}
    </div>
  );
}
