// Kanvis Video Copyright (c) 2026 Kanvis Chen MIT License - https://opensource.org/licenses/MIT

/**
 * 100% 对齐剪映专业版 (JianYing / CapCut) 肌肉记忆的快捷键映射表。
 * 单一事实源：一个按键输入至多返回一个 action，杜绝双监听重复触发。
 */

export type EditorShortcutAction =
  | "undo"
  | "redo"
  | "toggle-playback"
  | "seek-prev-frame"
  | "seek-next-frame"
  | "seek-prev-second"
  | "seek-next-second"
  | "jump-prev-cut"
  | "jump-next-cut"
  | "seek-to-start"
  | "seek-to-end"
  | "tool-select"
  | "tool-split"
  | "split-at-playhead"
  | "split-all-tracks"
  | "trim-left"
  | "trim-right"
  | "delete-selected"
  | "ripple-delete"
  | "copy-clip"
  | "paste-clip"
  | "duplicate-clip"
  | "select-all"
  | "deselect-all"
  | "zoom-in"
  | "zoom-out"
  | "zoom-fit"
  | "toggle-left-panel"
  | "toggle-right-panel"
  | "toggle-fullscreen"
  | "toggle-mute"
  | "rewind-step"
  | "cycle-playback-speed"
  | "pause-playback"
  | "toggle-hand-tool"
  | "toggle-snap"
  | "toggle-marker"
  | "toggle-disable"
  | "copy-attributes"
  | "paste-attributes";

export function editorShortcutAction(input: {
  key: string;
  code?: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  repeat?: boolean;
}): EditorShortcutAction | null {
  const command = Boolean(input.ctrlKey || input.metaKey);
  const shift = Boolean(input.shiftKey);
  const alt = Boolean(input.altKey);
  const key = input.key.toLowerCase();
  const code = input.code ?? "";

  const isKey = (letter: string, keyCode: string) => key === letter || code === keyCode;

  // ── Ctrl/Cmd 组合键（兼容 Windows 中文输入法 Process + event.code）──
  if (command) {
    if (isKey("z", "KeyZ")) return shift ? "redo" : "undo";
    if (isKey("y", "KeyY")) return "redo";
    // 剪映：Ctrl+Shift+B 分割全部轨道；Ctrl+B 分割当前/选中片段
    if (isKey("b", "KeyB")) return shift ? "split-all-tracks" : "split-at-playhead";
    // 剪映：Ctrl+Shift+A 取消全选；Ctrl+A 全选
    if (isKey("a", "KeyA")) return shift ? "deselect-all" : "select-all";
    // Ctrl+Shift+C/V 复制粘贴属性；Ctrl+C/V 复制粘贴片段
    if (isKey("c", "KeyC")) return shift ? "copy-attributes" : "copy-clip";
    if (isKey("v", "KeyV")) return shift ? "paste-attributes" : "paste-clip";
    if (isKey("d", "KeyD")) return "duplicate-clip";
    if (key === "=" || key === "+" || code === "Equal" || code === "NumpadAdd") return "zoom-in";
    if (key === "-" || code === "Minus" || code === "NumpadSubtract") return "zoom-out";
    if (key === "0" || code === "Digit0") return "zoom-fit";
    if (key === "\\" || code === "Backslash") return "toggle-left-panel";
    return null;
  }

  // ── Shift 组合键（剪映：Shift+Z 一键适配全览时间轴）──
  if (shift && !alt) {
    if (isKey("z", "KeyZ")) return "zoom-fit";
    if (input.key === "ArrowLeft") return "seek-prev-second";
    if (input.key === "ArrowRight") return "seek-next-second";
    if (input.key === "Delete" || input.key === "Backspace") return "ripple-delete";
    // 保留旧版 Shift+M / Shift+E 兼容
    if (isKey("m", "KeyM")) return "toggle-marker";
    if (isKey("e", "KeyE")) return "toggle-disable";
    return null;
  }

  if (alt) return null;

  // ── 剪映单键肌肉记忆（仅在未聚焦输入框时触发）──
  if (code === "Space" || input.key === " ") return "toggle-playback";
  if (input.key === "ArrowLeft") return "seek-prev-frame";
  if (input.key === "ArrowRight") return "seek-next-frame";
  // 剪映：↑ / ↓ 跳转上一个/下一个切点（Home / End 跳片头片尾）
  if (input.key === "ArrowUp") return "jump-prev-cut";
  if (input.key === "ArrowDown") return "jump-next-cut";
  if (input.key === "Home") return "seek-to-start";
  if (input.key === "End") return "seek-to-end";
  if (input.key === "Delete" || input.key === "Backspace") return "delete-selected";

  // 剪映最核心编辑单键：A 选择 / B 分割工具 / Q 向左删除 / W 向右删除 / V 停用片段 / N 磁吸 / M 标记
  if (isKey("a", "KeyA")) return "tool-select";
  if (isKey("b", "KeyB")) return "tool-split";
  if (isKey("q", "KeyQ")) return "trim-left";
  if (isKey("w", "KeyW")) return "trim-right";
  if (isKey("v", "KeyV")) return "toggle-disable";
  if (isKey("n", "KeyN")) return "toggle-snap";
  if (isKey("m", "KeyM")) return "toggle-marker";
  // 兼容：C 快速分割（PR/剪映用户顺手键），S 兼容磁吸
  if (isKey("c", "KeyC")) return "split-at-playhead";
  if (isKey("s", "KeyS")) return "toggle-snap";

  // J / K / L 专业播控
  if (isKey("j", "KeyJ")) return "rewind-step";
  if (isKey("k", "KeyK")) return "pause-playback";
  if (isKey("l", "KeyL")) return "cycle-playback-speed";
  if (isKey("h", "KeyH")) return "toggle-hand-tool";
  if (isKey("f", "KeyF")) return "toggle-fullscreen";
  if (input.key === "Tab") return "toggle-right-panel";

  return null;
}

/**
 * 剪映风格快捷键标签，用于快捷键帮助弹窗与按钮 tooltip 展示。
 */
export const SHORTCUT_LABELS: Record<string, string> = {
  "toggle-playback": "空格",
  "rewind-step": "J",
  "pause-playback": "K",
  "cycle-playback-speed": "L",
  "seek-prev-frame": "←",
  "seek-next-frame": "→",
  "seek-prev-second": "Shift+←",
  "seek-next-second": "Shift+→",
  "jump-prev-cut": "↑",
  "jump-next-cut": "↓",
  "seek-to-start": "Home",
  "seek-to-end": "End",
  "tool-select": "A",
  "tool-split": "B",
  "split-at-playhead": "Ctrl+B",
  "split-all-tracks": "Ctrl+Shift+B",
  "trim-left": "Q",
  "trim-right": "W",
  "undo": "Ctrl+Z",
  "redo": "Ctrl+Shift+Z",
  "delete-selected": "Delete / Backspace",
  "ripple-delete": "Shift+Delete",
  "copy-clip": "Ctrl+C",
  "paste-clip": "Ctrl+V",
  "duplicate-clip": "Ctrl+D",
  "select-all": "Ctrl+A",
  "deselect-all": "Ctrl+Shift+A",
  "toggle-disable": "V",
  "toggle-marker": "M",
  "toggle-snap": "N",
  "copy-attributes": "Ctrl+Shift+C",
  "paste-attributes": "Ctrl+Shift+V",
  "zoom-in": "Ctrl++",
  "zoom-out": "Ctrl+-",
  "zoom-fit": "Shift+Z",
  "toggle-hand-tool": "H",
  "toggle-left-panel": "Ctrl+\\",
  "toggle-right-panel": "Tab",
  "toggle-fullscreen": "F",
  "toggle-mute": "静音按钮",
};

export const SHORTCUT_HELP_GROUPS: Array<{ title: string; items: Array<{ action: string; label: string }> }> = [
  {
    title: "播放",
    items: [
      { action: "toggle-playback", label: "播放 / 暂停" },
      { action: "rewind-step", label: "后退 1 秒（J）" },
      { action: "pause-playback", label: "暂停并恢复 1x（K）" },
      { action: "cycle-playback-speed", label: "倍速循环（L）" },
      { action: "seek-prev-frame", label: "上一帧" },
      { action: "seek-next-frame", label: "下一帧" },
      { action: "seek-prev-second", label: "快退 1 秒" },
      { action: "seek-next-second", label: "快进 1 秒" },
      { action: "jump-prev-cut", label: "上一个切点" },
      { action: "jump-next-cut", label: "下一个切点" },
    ],
  },
  {
    title: "核心时间轴剪辑",
    items: [
      { action: "tool-select", label: "选择工具（箭头）" },
      { action: "tool-split", label: "分割工具（点哪切哪）" },
      { action: "split-at-playhead", label: "在播放头分割片段" },
      { action: "split-all-tracks", label: "分割全部轨道" },
      { action: "trim-left", label: "向左删除（裁切左侧）" },
      { action: "trim-right", label: "向右删除（裁切右侧）" },
      { action: "delete-selected", label: "删除选中片段" },
      { action: "ripple-delete", label: "波纹删除" },
      { action: "toggle-disable", label: "停用 / 启用片段" },
      { action: "copy-clip", label: "复制片段" },
      { action: "paste-clip", label: "粘贴到播放头" },
      { action: "undo", label: "撤销" },
      { action: "redo", label: "重做" },
    ],
  },
  {
    title: "视图与工具",
    items: [
      { action: "zoom-fit", label: "一键适配全览时间轴" },
      { action: "zoom-in", label: "放大时间轴" },
      { action: "zoom-out", label: "缩小时间轴" },
      { action: "toggle-snap", label: "开启 / 关闭自动磁吸" },
      { action: "toggle-marker", label: "添加 / 移除标记点" },
      { action: "toggle-hand-tool", label: "手形平移工具" },
      { action: "copy-attributes", label: "复制图层属性" },
      { action: "paste-attributes", label: "选择性粘贴属性" },
      { action: "select-all", label: "全选片段" },
      { action: "deselect-all", label: "取消全选" },
      { action: "toggle-left-panel", label: "展开 / 收起左侧栏" },
      { action: "toggle-fullscreen", label: "全屏预览" },
    ],
  },
];
