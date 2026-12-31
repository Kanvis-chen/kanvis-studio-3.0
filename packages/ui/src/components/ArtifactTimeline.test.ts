// Kanvis Video Copyright (c) 2026 Kanvis Chen MIT License - https://opensource.org/licenses/MIT

/**
 * 时间线纯函数单测（spec 里程碑 4 任务 7）。
 *
 * 覆盖：parseTimecodeInput（4 种格式）/ collectSnapPoints（吸附点收集）/
 * findNearestSnap（最近邻吸附 + 阈值）/ canSplitLayerAtFrame / canSplitCaptionAtMs /
 * captionStartFrame / clipPreviewFrame / timelineSeekFrame / audioWaveformBg（确定性缓存）。
 * 这些函数无副作用、无 React 依赖，是拖拽与吸附逻辑的核心，单测可防回归。
 */
import { describe, expect, it } from "vitest";

import {
  assignOverlayTrackSlots,
  audioWaveformBg,
  buildAudioTrackGroups,
  buildOverlayTrackGroups,
  canSplitCaptionAtMs,
  canSplitLayerAtFrame,
  captionStartFrame,
  classifyVisualTrackLayer,
  clipPreviewFrame,
  collectSnapPoints,
  findFreeOverlayTrackSlot,
  findNearestSnap,
  layoutCaptionClips,
  packTimelineLanes,
  parseTimecodeInput,
  partitionVisualTrackLayers,
  reorderMainTrackClips,
  resolveCaptionTimelineLayout,
  resolveNonOverlappingMainStart,
  timelineSeekFrame,
} from "./ArtifactTimeline";

const fps = 30;

describe("packTimelineLanes", () => {
  it("将不重叠片段收进同一车道，重叠片段另开车道", () => {
    const lanes = packTimelineLanes([
      { id: "late", startFrame: 40, durationFrames: 10 },
      { id: "base", startFrame: 0, durationFrames: 30 },
      { id: "overlap", startFrame: 20, durationFrames: 30 },
      { id: "after", startFrame: 55, durationFrames: 10 },
    ]);

    expect(lanes.map((lane) => lane.map((item) => item.id))).toEqual([
      ["base", "late", "after"],
      ["overlap"],
    ]);
  });

  it("首尾相接不视为重叠", () => {
    const lanes = packTimelineLanes([
      { id: "a", startFrame: 0, durationFrames: 30 },
      { id: "b", startFrame: 30, durationFrames: 20 },
    ]);
    expect(lanes).toHaveLength(1);
  });
});

describe("parseTimecodeInput", () => {
  it("纯秒数：30 → 30s → 900 帧", () => {
    expect(parseTimecodeInput("30", fps)).toBe(900);
  });

  it("分:秒：1:30 → 90s → 2700 帧", () => {
    expect(parseTimecodeInput("1:30", fps)).toBe(2700);
  });

  it("帧后缀：120f → 120 帧（按 fps 直译，不换算秒）", () => {
    expect(parseTimecodeInput("120f", fps)).toBe(120);
    expect(parseTimecodeInput("120 frames", fps)).toBe(120);
  });

  it("分:秒:帧（与 m:ss:FF 显示对齐）：1:05:12 → 65s + 12帧", () => {
    // 1*60 + 5 = 65s → 1950 帧；+ 12 帧 = 1962
    expect(parseTimecodeInput("1:05:12", fps)).toBe(1950 + 12);
  });

  it("时:分:秒:帧：00:01:05:10 → 65s + 10帧", () => {
    expect(parseTimecodeInput("00:01:05:10", fps)).toBe(1950 + 10);
  });

  it("非法输入返回 null", () => {
    expect(parseTimecodeInput("", fps)).toBeNull();
    expect(parseTimecodeInput("abc", fps)).toBeNull();
    expect(parseTimecodeInput("1:2:3:4:5", fps)).toBeNull();
    expect(parseTimecodeInput(":30", fps)).toBeNull();
    expect(parseTimecodeInput("-5", fps)).toBeNull();
  });

  it("负数返回 null（数字正则不匹配负号，且最终 seconds<0 兜底也返回 null）", () => {
    expect(parseTimecodeInput("-1", fps)).toBeNull();
    expect(parseTimecodeInput("-5", fps)).toBeNull();
  });

  it("空白容错：前后空格被 trim", () => {
    expect(parseTimecodeInput("  30  ", fps)).toBe(900);
  });
});

describe("collectSnapPoints", () => {
  it("包含 0、当前帧、所有未删除图层的起止帧", () => {
    const layers = [
      { startFrame: 10, durationFrames: 20, deleted: false },
      { startFrame: 100, durationFrames: 50, deleted: false },
    ];
    const points = collectSnapPoints(layers, 60);
    expect(points).toContain(0);
    expect(points).toContain(60);
    expect(points).toContain(10);
    expect(points).toContain(30); // 10+20
    expect(points).toContain(100);
    expect(points).toContain(150); // 100+50
  });

  it("跳过 deleted=true 的图层", () => {
    const layers = [
      { startFrame: 10, durationFrames: 20, deleted: false },
      { startFrame: 100, durationFrames: 50, deleted: true },
    ];
    const points = collectSnapPoints(layers, 0);
    expect(points).toContain(10);
    expect(points).not.toContain(100);
    expect(points).not.toContain(150);
  });

  it("结果升序排序且去重", () => {
    const layers = [
      { startFrame: 30, durationFrames: 0, deleted: false }, // 30 出现两次（起=止）
      { startFrame: 10, durationFrames: 20, deleted: false }, // 10, 30
    ];
    const points = collectSnapPoints(layers, 10);
    // 去重：30 只出现一次
    expect(points.filter((p) => p === 30).length).toBe(1);
    // 升序
    const sorted = [...points].sort((a, b) => a - b);
    expect(points).toEqual(sorted);
  });
});

describe("findNearestSnap", () => {
  const points = [0, 30, 60, 100];

  it("阈值内返回最近点", () => {
    expect(findNearestSnap(31, points, 3)).toBe(30);
    expect(findNearestSnap(58, points, 3)).toBe(60);
  });

  it("恰好等于某点返回自身", () => {
    expect(findNearestSnap(60, points, 3)).toBe(60);
  });

  it("超出阈值返回 null", () => {
    expect(findNearestSnap(45, points, 3)).toBeNull();
    expect(findNearestSnap(200, points, 3)).toBeNull();
  });

  it("等距时取首个最小 delta", () => {
    // 30 与 60 之间 45 等距，阈值 20 内
    const r = findNearestSnap(45, points, 20);
    expect(r === 30 || r === 60).toBe(true);
  });
});

describe("canSplitLayerAtFrame", () => {
  const base = {
    allowedEdits: ["startFrame", "durationFrames"] as Array<"startFrame" | "durationFrames">,
    durationFrames: 100,
    locked: false,
    startFrame: 10,
  };

  it("帧在图层内部且未锁定且允许编辑 → true", () => {
    expect(canSplitLayerAtFrame(base, 50)).toBe(true);
  });

  it("帧等于起点/终点 → false（必须严格内部）", () => {
    expect(canSplitLayerAtFrame(base, 10)).toBe(false);
    expect(canSplitLayerAtFrame(base, 110)).toBe(false); // 10+100
  });

  it("锁定图层 → false", () => {
    expect(canSplitLayerAtFrame({ ...base, locked: true }, 50)).toBe(false);
  });

  it("allowedEdits 缺少 startFrame/durationFrames → false", () => {
    expect(canSplitLayerAtFrame({ ...base, allowedEdits: ["startFrame"] }, 50)).toBe(false);
  });
});

describe("canSplitCaptionAtMs", () => {
  const caption = { startMs: 1000, endMs: 4000 };

  it("中间点可分割", () => {
    expect(canSplitCaptionAtMs(caption, 2000)).toBe(true);
  });

  it("等于起点/终点 → false", () => {
    expect(canSplitCaptionAtMs(caption, 1000)).toBe(false);
    expect(canSplitCaptionAtMs(caption, 4000)).toBe(false);
  });

  it("非整数毫秒 → false", () => {
    expect(canSplitCaptionAtMs(caption, 2000.5)).toBe(false);
  });
});

describe("captionStartFrame", () => {
  it("startMs → 帧（按 fps 换算，下限 0）", () => {
    expect(captionStartFrame({ startMs: 1000 }, 30)).toBe(30);
    expect(captionStartFrame({ startMs: 1500 }, 30)).toBe(45);
    expect(captionStartFrame({ startMs: -100 }, 30)).toBe(0);
  });
});

describe("clipPreviewFrame", () => {
  it("返回起点 + 入场偏移（约 0.5s，不超时长）", () => {
    // durationFrames=100，fps=30 → offset=min(99, round(15))=15 → 10+15=25
    expect(clipPreviewFrame({ startFrame: 10, durationFrames: 100 }, 30)).toBe(25);
  });

  it("极短片段偏移钳到 durationFrames-1", () => {
    // durationFrames=3 → offset=min(2, 15)=2 → 10+2=12
    expect(clipPreviewFrame({ startFrame: 10, durationFrames: 3 }, 30)).toBe(12);
  });

  it("单帧片段偏移为 0", () => {
    expect(clipPreviewFrame({ startFrame: 10, durationFrames: 1 }, 30)).toBe(10);
  });
});

describe("timelineSeekFrame", () => {
  it("ratio 0 → 0 帧", () => {
    expect(timelineSeekFrame(0, 1000)).toBe(0);
  });

  it("ratio 1 → 末帧（durationFrames-1）", () => {
    expect(timelineSeekFrame(1, 1000)).toBe(999);
  });

  it("ratio 钳到 [0,1]", () => {
    expect(timelineSeekFrame(-0.5, 1000)).toBe(0);
    expect(timelineSeekFrame(1.5, 1000)).toBe(999);
  });

  it("中间 ratio 按比例取整", () => {
    expect(timelineSeekFrame(0.5, 1000)).toBe(500);
  });
});

describe("audioWaveformBg", () => {
  it("同一 seed 返回同一 data-URI（确定性 + 缓存）", () => {
    const a = audioWaveformBg("layer-1");
    const b = audioWaveformBg("layer-1");
    expect(a).toBe(b);
    expect(a.startsWith("url(\"data:image/svg+xml,")).toBe(true);
  });

  it("不同 seed 返回不同 URI", () => {
    const a = audioWaveformBg("layer-1");
    const b = audioWaveformBg("layer-2");
    expect(a).not.toBe(b);
  });
});

describe("classifyVisualTrackLayer", () => {
  const canvas = { width: 1920, height: 1080 };

  it("全屏数字人口播底片归入主画面，不误判为人像画中画", () => {
    expect(classifyVisualTrackLayer({
      id: "video-avatar-clean",
      name: "V1 · 纯净数字人口播底片（无硬字幕）",
      kind: "video",
      width: 1920,
      height: 1080,
    }, canvas)).toBe("main");
  });

  it("WorkBuddy 实测录屏与实操截图归入画中画，不误判为人像", () => {
    expect(classifyVisualTrackLayer({
      id: "broll-01-demo-video",
      name: "V2 · 实测录屏 · WorkBuddy 操控微信",
      kind: "video",
      width: 900,
      height: 506,
      borderRadius: "20px",
    }, canvas)).toBe("overlay");

    expect(classifyVisualTrackLayer({
      id: "broll-02-settings",
      name: "V2 · 实操截图 · 开启桌面操控设置",
      kind: "image",
      width: 900,
      height: 506,
      borderRadius: "20px",
    }, canvas)).toBe("overlay");
  });

  it("双轨录屏的圆形或人像摄像头小窗归入人像轨", () => {
    expect(classifyVisualTrackLayer({
      id: "layer-cam-pip",
      name: "人像流_20261218.webm",
      kind: "video",
      width: 360,
      height: 360,
      borderRadius: "999px",
    }, canvas)).toBe("cam");
  });

  it("显式人像轨（_trackRole=cam 或 layer-cam-*）切换为全屏 0px 圆角时仍稳居人像轨，不跳回主画面", () => {
    expect(classifyVisualTrackLayer({
      id: "layer-cam-1234",
      name: "🧑 真人画中画独立轨",
      kind: "video",
      width: 1920,
      height: 1080,
      borderRadius: "0px",
      motionProps: { _trackRole: "cam" },
    }, canvas)).toBe("cam");
    const res = partitionVisualTrackLayers([
      {
        id: "layer-cam-avatar",
        name: "数字人人像",
        kind: "video",
        startFrame: 0,
        durationFrames: 300,
        x: 0,
        y: 0,
        width: 1920,
        height: 1080,
        rotation: 0,
        opacity: 1,
        visible: true,
        deleted: false,
        locked: false,
        borderRadius: "0px",
        motionProps: { _trackRole: "cam" },
        allowedEdits: ["x", "y"],
      },
    ], canvas);
    expect(res.cam.map((l) => l.id)).toEqual(["layer-cam-avatar"]);
    expect(res.main).toEqual([]);
  });

  it("主轨兜底：主口播底片被临时缩成圆角小窗时仍稳居主画面，不出现空白主轨", () => {
    const res = partitionVisualTrackLayers([
      {
        id: "video-avatar-clean",
        name: "V1 · 纯净数字人口播底片（无硬字幕）",
        kind: "video",
        startFrame: 0,
        durationFrames: 6181,
        x: 1257,
        y: 686,
        width: 614,
        height: 345,
        rotation: 0,
        opacity: 1,
        visible: true,
        deleted: false,
        locked: false,
        borderRadius: "28px",
        allowedEdits: ["x", "y"],
      },
      {
        id: "broll-01-demo-video",
        name: "V2 · 实测录屏 · WorkBuddy 操控微信",
        kind: "video",
        startFrame: 15,
        durationFrames: 235,
        x: 73,
        y: 310,
        width: 582,
        height: 328,
        rotation: 0,
        opacity: 1,
        visible: true,
        deleted: false,
        locked: false,
        borderRadius: "20px",
        allowedEdits: ["x", "y"],
      },
    ], canvas);
    expect(res.main.map((l) => l.id)).toEqual(["video-avatar-clean"]);
    expect(res.overlay.map((l) => l.id)).toEqual(["broll-01-demo-video"]);
    expect(res.cam).toEqual([]);
  });
});

describe("caption timeline zero-overlap & LOD grouping", () => {
  const denseCaptions = Array.from({ length: 20 }, (_, i) => ({
    id: `cap-${i + 1}`,
    startMs: i * 1200 + (i >= 10 ? 3000 : 0),
    endMs: i * 1200 + 1100 + (i >= 10 ? 3000 : 0),
    text: `第 ${i + 1} 句测试字幕内容`,
  }));

  it("单句模式下任意缩放级别均严格零重叠（left + width <= next.left）", () => {
    for (const pxPerMs of [0.0077, 0.015, 0.022, 0.06]) {
      const laidOut = layoutCaptionClips(denseCaptions, pxPerMs);
      expect(laidOut).toHaveLength(denseCaptions.length);
      for (let i = 0; i < laidOut.length - 1; i++) {
        const cur = laidOut[i]!;
        const next = laidOut[i + 1]!;
        expect(cur.left + cur.width).toBeLessThanOrEqual(next.left + 0.001);
      }
    }
  });

  it("缩小到全览（中位宽度 < 24px）自动按停顿聚合为不重叠字幕段落条", () => {
    const res = resolveCaptionTimelineLayout(denseCaptions, 0.0077);
    expect(res.mode).toBe("grouped");
    if (res.mode === "grouped") {
      expect(res.groups).toHaveLength(2);
      expect(res.groups[0]!.captions).toHaveLength(10);
      expect(res.groups[1]!.captions).toHaveLength(10);
      expect(res.groups[0]!.left + res.groups[0]!.width).toBeLessThanOrEqual(res.groups[1]!.left);
    }
  });

  it("放大到正常编辑比例自动恢复单句独立显示，强制单句模式也不聚合", () => {
    const zoomedIn = resolveCaptionTimelineLayout(denseCaptions, 0.04);
    expect(zoomedIn.mode).toBe("individual");
    const forced = resolveCaptionTimelineLayout(denseCaptions, 0.0077, { forceIndividual: true });
    expect(forced.mode).toBe("individual");
  });
});

describe("resolveNonOverlappingMainStart & overlay track prefix", () => {
  it("空主轨从 0 开始，不重叠落点保留原位置", () => {
    expect(resolveNonOverlappingMainStart(120, 60, [])).toBe(0);
    expect(resolveNonOverlappingMainStart(10, 40, [{ id: "a", startFrame: 60, durationFrames: 90 }])).toBe(10);
    expect(resolveNonOverlappingMainStart(200, 60, [{ id: "a", startFrame: 0, durationFrames: 120 }])).toBe(200);
  });

  it("落点与主画面片段或连续片段链重叠时自动顺延接到末尾", () => {
    const existing = [
      { id: "m1", startFrame: 0, durationFrames: 100 },
      { id: "m2", startFrame: 100, durationFrames: 80 },
      { id: "m3", startFrame: 260, durationFrames: 50 },
    ];
    expect(resolveNonOverlappingMainStart(40, 60, existing)).toBe(180);
    expect(resolveNonOverlappingMainStart(180, 90, existing)).toBe(310);
    expect(resolveNonOverlappingMainStart(180, 60, existing)).toBe(180);
  });

  it("拖动主画面自身（excludeLayerId）时忽略自身碰撞", () => {
    const existing = [
      { id: "m1", startFrame: 0, durationFrames: 100 },
      { id: "m2", startFrame: 150, durationFrames: 50 },
    ];
    expect(resolveNonOverlappingMainStart(120, 50, existing, "m2")).toBe(120);
    expect(resolveNonOverlappingMainStart(80, 50, existing, "m2")).toBe(100);
  });

  it("layer-overlay- 与 layer-pip- 前缀强制归入叠加画中画轨，不挤入主画面", () => {
    const canvas = { width: 1920, height: 1080 };
    expect(
      classifyVisualTrackLayer(
        { id: "layer-overlay-abc123", name: "新导入视频", kind: "video", width: 1920, height: 1080, borderRadius: undefined },
        canvas,
      ),
    ).toBe("overlay");
    expect(
      classifyVisualTrackLayer(
        { id: "layer-pip-xyz789", name: "图片素材", kind: "image", width: 1920, height: 1080, borderRadius: undefined },
        canvas,
      ),
    ).toBe("overlay");
    expect(
      classifyVisualTrackLayer(
        { id: "custom-broll", name: "全屏叠加视频", kind: "video", width: 1920, height: 1080, borderRadius: undefined, motionProps: { trackSlot: 2 } },
        canvas,
      ),
    ).toBe("overlay");
  });

  it("多轨画中画：独立分配 画中画 1/2/3（上轨在高位），冲突自动上浮且空轨自动回收", () => {
    const layers = [
      { id: "ov-a", startFrame: 0, durationFrames: 100, motionProps: { trackSlot: 1 } },
      { id: "ov-b", startFrame: 50, durationFrames: 100, motionProps: { trackSlot: 1 } },
      { id: "ov-c", startFrame: 60, durationFrames: 80, motionProps: { trackSlot: 3 } },
    ];
    const built = buildOverlayTrackGroups(layers);
    expect(built.slotMap.get("ov-a")).toBe(1);
    expect(built.slotMap.get("ov-b")).toBe(2);
    expect(built.slotMap.get("ov-c")).toBe(3);
    // 顶部到低位顺序：画中画 3 -> 画中画 2 -> 画中画 1
    expect(built.groups.map((g) => ({ slot: g.slot, display: g.displayIndex }))).toEqual([
      { slot: 3, display: 3 },
      { slot: 2, display: 2 },
      { slot: 1, display: 1 },
    ]);

    // 删除 slot 2 后，空轨自动回收，仅剩两行且显示编号平滑为 2 -> 1
    const afterDelete = buildOverlayTrackGroups([layers[0]!, layers[2]!]);
    expect(afterDelete.groups.map((g) => ({ slot: g.slot, display: g.displayIndex }))).toEqual([
      { slot: 3, display: 2 },
      { slot: 1, display: 1 },
    ]);
  });

  it("findFreeOverlayTrackSlot：同时间段被占自动上浮到高一层画中画轨", () => {
    const layers = [
      { id: "ov-1", startFrame: 0, durationFrames: 120, motionProps: { trackSlot: 1 } },
      { id: "ov-2", startFrame: 30, durationFrames: 90, motionProps: { trackSlot: 2 } },
    ];
    const slotMap = assignOverlayTrackSlots(layers);
    expect(findFreeOverlayTrackSlot(40, 50, layers, slotMap, 1)).toBe(3);
    expect(findFreeOverlayTrackSlot(150, 50, layers, slotMap, 1)).toBe(1);
    expect(findFreeOverlayTrackSlot(10, 40, layers, slotMap, 2, "ov-2")).toBe(2);
  });

  it("reorderMainTrackClips：主画面拖过邻居自动换位重排，拖到空档保留位置", () => {
    const main = [
      { id: "m1", startFrame: 0, durationFrames: 100 },
      { id: "m2", startFrame: 100, durationFrames: 80 },
    ];
    // 把 m2 拖到 m1 前半段 -> 交换为 [m2(0..80), m1(80..180)]
    expect(reorderMainTrackClips("m2", 10, main)).toEqual([
      { id: "m2", startFrame: 0 },
      { id: "m1", startFrame: 80 },
    ]);
    // 把 m2 拖到后面空档 -> 直接保留，不误碰 m1
    expect(reorderMainTrackClips("m2", 220, main)).toEqual([
      { id: "m2", startFrame: 220 },
    ]);
  });

  it("buildAudioTrackGroups：音频多轨从上到下递增（音频 1 -> 2 -> 3），同轨冲突自动下移且空轨回收", () => {
    const audios = [
      { id: "a1", startFrame: 0, durationFrames: 120, motionProps: { trackSlot: 1 } },
      { id: "a2", startFrame: 40, durationFrames: 100, motionProps: { trackSlot: 1 } },
      { id: "a3", startFrame: 150, durationFrames: 60, motionProps: { trackSlot: 1 } },
      { id: "a4", startFrame: 50, durationFrames: 80, motionProps: { trackSlot: 3 } },
    ];
    const built = buildAudioTrackGroups(audios);
    expect(built.slotMap.get("a1")).toBe(1);
    expect(built.slotMap.get("a2")).toBe(2);
    expect(built.slotMap.get("a3")).toBe(1);
    expect(built.slotMap.get("a4")).toBe(3);
    expect(built.groups.map((g) => ({ slot: g.slot, display: g.displayIndex }))).toEqual([
      { slot: 1, display: 1 },
      { slot: 2, display: 2 },
      { slot: 3, display: 3 },
    ]);

    const afterDelete = buildAudioTrackGroups([audios[0]!, audios[3]!]);
    expect(afterDelete.groups.map((g) => ({ slot: g.slot, display: g.displayIndex }))).toEqual([
      { slot: 1, display: 1 },
      { slot: 3, display: 2 },
    ]);
  });
});
