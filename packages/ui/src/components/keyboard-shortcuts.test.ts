// Kanvis Video Copyright (c) 2026 Kanvis Chen MIT License - https://opensource.org/licenses/MIT

/**
 * 剪映专业版对齐快捷键映射单测。
 * 固化「单一事实源：一个按键输入 → 至多一个 action」，覆盖 A/B/Q/W/V/N/M/Ctrl+B/Ctrl+Shift+B/Shift+Z。
 */
import { describe, expect, it } from "vitest";

import { editorShortcutAction, SHORTCUT_LABELS, SHORTCUT_HELP_GROUPS } from "./keyboard-shortcuts";

describe("editorShortcutAction (剪映标准对齐)", () => {
  it("Ctrl+B = 分割当前/选中片段；Ctrl+Shift+B = 分割全部轨道", () => {
    expect(editorShortcutAction({ key: "b", ctrlKey: true })).toBe("split-at-playhead");
    expect(editorShortcutAction({ key: "B", metaKey: true })).toBe("split-at-playhead");
    expect(editorShortcutAction({ key: "b", ctrlKey: true, shiftKey: true })).toBe("split-all-tracks");
    expect(editorShortcutAction({ key: "Process", code: "KeyB", ctrlKey: true, shiftKey: true })).toBe("split-all-tracks");
  });

  it("剪映核心单键：A 选择 / B 分割工具 / Q 向左删除 / W 向右删除 / V 停用 / N 磁吸 / M 标记", () => {
    expect(editorShortcutAction({ key: "a" })).toBe("tool-select");
    expect(editorShortcutAction({ key: "b" })).toBe("tool-split");
    expect(editorShortcutAction({ key: "q" })).toBe("trim-left");
    expect(editorShortcutAction({ key: "w" })).toBe("trim-right");
    expect(editorShortcutAction({ key: "v" })).toBe("toggle-disable");
    expect(editorShortcutAction({ key: "n" })).toBe("toggle-snap");
    expect(editorShortcutAction({ key: "m" })).toBe("toggle-marker");
    expect(editorShortcutAction({ key: "c" })).toBe("split-at-playhead");
    expect(editorShortcutAction({ key: "s" })).toBe("toggle-snap");
  });

  it("Delete / Backspace 删除；Shift+Delete 波纹删除", () => {
    expect(editorShortcutAction({ key: "Delete" })).toBe("delete-selected");
    expect(editorShortcutAction({ key: "Backspace" })).toBe("delete-selected");
    expect(editorShortcutAction({ key: "Delete", shiftKey: true })).toBe("ripple-delete");
  });

  it("Ctrl+A 全选 / Ctrl+Shift+A 取消全选 / Ctrl+C 复制片段 / Ctrl+V 粘贴片段", () => {
    expect(editorShortcutAction({ key: "a", ctrlKey: true })).toBe("select-all");
    expect(editorShortcutAction({ key: "A", ctrlKey: true, shiftKey: true })).toBe("deselect-all");
    expect(editorShortcutAction({ key: "c", ctrlKey: true })).toBe("copy-clip");
    expect(editorShortcutAction({ key: "v", ctrlKey: true })).toBe("paste-clip");
    expect(editorShortcutAction({ key: "C", ctrlKey: true, shiftKey: true })).toBe("copy-attributes");
    expect(editorShortcutAction({ key: "V", metaKey: true, shiftKey: true })).toBe("paste-attributes");
  });

  it("Ctrl+Z 撤销 / Ctrl+Shift+Z & Ctrl+Y 重做（含中文输入法 Process 兼容）", () => {
    expect(editorShortcutAction({ key: "z", ctrlKey: true })).toBe("undo");
    expect(editorShortcutAction({ key: "z", ctrlKey: true, shiftKey: true })).toBe("redo");
    expect(editorShortcutAction({ key: "y", ctrlKey: true })).toBe("redo");
    expect(editorShortcutAction({ key: "Process", code: "KeyZ", ctrlKey: true })).toBe("undo");
    expect(editorShortcutAction({ key: "Process", code: "KeyZ", ctrlKey: true, shiftKey: true })).toBe("redo");
  });

  it("播放与导航：空格 / J K L / 方向键逐帧与上下切点 / Shift+Z 适配全览", () => {
    expect(editorShortcutAction({ key: " ", code: "Space" })).toBe("toggle-playback");
    expect(editorShortcutAction({ key: "j" })).toBe("rewind-step");
    expect(editorShortcutAction({ key: "k" })).toBe("pause-playback");
    expect(editorShortcutAction({ key: "l" })).toBe("cycle-playback-speed");
    expect(editorShortcutAction({ key: "ArrowLeft" })).toBe("seek-prev-frame");
    expect(editorShortcutAction({ key: "ArrowRight" })).toBe("seek-next-frame");
    expect(editorShortcutAction({ key: "ArrowLeft", shiftKey: true })).toBe("seek-prev-second");
    expect(editorShortcutAction({ key: "ArrowRight", shiftKey: true })).toBe("seek-next-second");
    expect(editorShortcutAction({ key: "ArrowUp" })).toBe("jump-prev-cut");
    expect(editorShortcutAction({ key: "ArrowDown" })).toBe("jump-next-cut");
    expect(editorShortcutAction({ key: "Z", shiftKey: true })).toBe("zoom-fit");
  });

  it("缩放与辅助：Ctrl+= / Ctrl+- / Ctrl+0 / H 平移 / F 全屏 / Ctrl+\\", () => {
    expect(editorShortcutAction({ key: "=", ctrlKey: true })).toBe("zoom-in");
    expect(editorShortcutAction({ key: "+", ctrlKey: true })).toBe("zoom-in");
    expect(editorShortcutAction({ key: "-", ctrlKey: true })).toBe("zoom-out");
    expect(editorShortcutAction({ key: "0", ctrlKey: true })).toBe("zoom-fit");
    expect(editorShortcutAction({ key: "h" })).toBe("toggle-hand-tool");
    expect(editorShortcutAction({ key: "f" })).toBe("toggle-fullscreen");
    expect(editorShortcutAction({ key: "\\", ctrlKey: true })).toBe("toggle-left-panel");
  });

  it("兼容旧组合：Shift+M 标记 / Shift+E 停用 / Ctrl+D 复制", () => {
    expect(editorShortcutAction({ key: "M", shiftKey: true })).toBe("toggle-marker");
    expect(editorShortcutAction({ key: "E", shiftKey: true })).toBe("toggle-disable");
    expect(editorShortcutAction({ key: "d", ctrlKey: true })).toBe("duplicate-clip");
  });

  it("未识别的按键返回 null", () => {
    expect(editorShortcutAction({ key: "x" })).toBeNull();
    expect(editorShortcutAction({ key: "5" })).toBeNull();
    expect(editorShortcutAction({ key: "q", ctrlKey: true })).toBeNull();
  });
});

describe("SHORTCUT_LABELS / SHORTCUT_HELP_GROUPS", () => {
  it("每个帮助分组项在 SHORTCUT_LABELS 中都有清晰标签", () => {
    expect(SHORTCUT_HELP_GROUPS.length).toBeGreaterThanOrEqual(3);
    const labeled = new Set(Object.keys(SHORTCUT_LABELS));
    for (const action of ["tool-select", "tool-split", "split-all-tracks", "trim-left", "trim-right", "jump-prev-cut", "jump-next-cut"] as const) {
      expect(labeled.has(action), `${action} 缺少 label`).toBe(true);
    }
    for (const group of SHORTCUT_HELP_GROUPS) {
      for (const item of group.items) {
        expect(labeled.has(item.action), `帮助面板项 ${item.action} 未在 SHORTCUT_LABELS 中定义`).toBe(true);
      }
    }
  });
});
