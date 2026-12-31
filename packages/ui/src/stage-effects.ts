// Kanvis Studio · 时间轴分段画面特效协议（3D 空间倾斜 + 局部放大镜）
// 作为真实 EditableLayer（kind: "motion-graphic"）落在时间轴独立「特效」轨道：
// 支持按片段生效、拖拽移位、拖左右边缘调时长、分割、删除、多段叠加与 Ctrl+Z 撤销。
import type { EditableLayer } from "@visualhyper/core";

export const STAGE_FX_TILT_COMPONENT_ID = "kanvis-fx-tilt3d" as const;
export const STAGE_FX_MAGNIFIER_COMPONENT_ID = "kanvis-fx-magnifier" as const;

export type StageEffectType = "tilt3d" | "magnifier";
export type Tilt3dPresetId = "left" | "right" | "float" | "card" | "custom";

export type Tilt3dProps = {
  stageEffectType: "tilt3d";
  preset: Tilt3dPresetId;
  rotateX: number;
  rotateY: number;
  perspective: number;
  scale: number;
  radius: number;
  shadow: boolean;
  glossRim: boolean;
};

export type MagnifierShape = "circle" | "rounded";
export type MagnifierBorderStyle = "apple-glass" | "accent-blue" | "gold-pro";

export type MagnifierProps = {
  stageEffectType: "magnifier";
  shape: MagnifierShape;
  x: number;
  y: number;
  size: number;
  zoom: number;
  spotlightDim: number;
  borderStyle: MagnifierBorderStyle;
};

export type StageEffectTemplate = {
  id: string;
  name: string;
  subtitle: string;
  effectType: StageEffectType;
  tier: "free" | "pro";
  componentId: typeof STAGE_FX_TILT_COMPONENT_ID | typeof STAGE_FX_MAGNIFIER_COMPONENT_ID;
  defaultDurationSec: number;
  motionProps: Tilt3dProps | MagnifierProps;
};

export const STAGE_TILT_PRESETS: Record<Exclude<Tilt3dPresetId, "custom">, Omit<Tilt3dProps, "stageEffectType" | "preset">> = {
  left: { rotateX: 4, rotateY: -14, perspective: 1350, scale: 0.9, radius: 18, shadow: true, glossRim: false },
  right: { rotateX: 4, rotateY: 14, perspective: 1350, scale: 0.9, radius: 18, shadow: true, glossRim: false },
  float: { rotateX: 11, rotateY: -5, perspective: 1200, scale: 0.88, radius: 22, shadow: true, glossRim: true },
  card: { rotateX: -7, rotateY: 11, perspective: 1250, scale: 0.89, radius: 20, shadow: true, glossRim: true },
};

export const STAGE_EFFECT_TEMPLATES: readonly StageEffectTemplate[] = [
  {
    id: "tilt-left",
    name: "苹果左倾",
    subtitle: "-14° 立体展示",
    effectType: "tilt3d",
    tier: "free",
    componentId: STAGE_FX_TILT_COMPONENT_ID,
    defaultDurationSec: 4,
    motionProps: { stageEffectType: "tilt3d", preset: "left", ...STAGE_TILT_PRESETS.left },
  },
  {
    id: "tilt-right",
    name: "苹果右倾",
    subtitle: "+14° 立体展示",
    effectType: "tilt3d",
    tier: "free",
    componentId: STAGE_FX_TILT_COMPONENT_ID,
    defaultDurationSec: 4,
    motionProps: { stageEffectType: "tilt3d", preset: "right", ...STAGE_TILT_PRESETS.right },
  },
  {
    id: "tilt-float",
    name: "仰视悬浮",
    subtitle: "发布会浮空",
    effectType: "tilt3d",
    tier: "free",
    componentId: STAGE_FX_TILT_COMPONENT_ID,
    defaultDurationSec: 4,
    motionProps: { stageEffectType: "tilt3d", preset: "float", ...STAGE_TILT_PRESETS.float },
  },
  {
    id: "tilt-card",
    name: "卡片斜切",
    subtitle: "高光立体框",
    effectType: "tilt3d",
    tier: "free",
    componentId: STAGE_FX_TILT_COMPONENT_ID,
    defaultDurationSec: 4,
    motionProps: { stageEffectType: "tilt3d", preset: "card", ...STAGE_TILT_PRESETS.card },
  },
  {
    id: "mag-circle",
    name: "圆形放大镜",
    subtitle: "2.2x 焦点放大",
    effectType: "magnifier",
    tier: "free",
    componentId: STAGE_FX_MAGNIFIER_COMPONENT_ID,
    defaultDurationSec: 4,
    motionProps: {
      stageEffectType: "magnifier",
      shape: "circle",
      x: 0.5,
      y: 0.45,
      size: 280,
      zoom: 2.2,
      spotlightDim: 0,
      borderStyle: "apple-glass",
    },
  },
  {
    id: "mag-rounded",
    name: "方框放大镜",
    subtitle: "适合文字与按钮",
    effectType: "magnifier",
    tier: "free",
    componentId: STAGE_FX_MAGNIFIER_COMPONENT_ID,
    defaultDurationSec: 4,
    motionProps: {
      stageEffectType: "magnifier",
      shape: "rounded",
      x: 0.5,
      y: 0.45,
      size: 260,
      zoom: 2.2,
      spotlightDim: 0,
      borderStyle: "apple-glass",
    },
  },
  {
    id: "mag-spotlight",
    name: "聚光灯聚焦",
    subtitle: "放大 + 背景压暗",
    effectType: "magnifier",
    tier: "free",
    componentId: STAGE_FX_MAGNIFIER_COMPONENT_ID,
    defaultDurationSec: 4,
    motionProps: {
      stageEffectType: "magnifier",
      shape: "rounded",
      x: 0.5,
      y: 0.45,
      size: 280,
      zoom: 2.5,
      spotlightDim: 0.48,
      borderStyle: "gold-pro",
    },
  },
];

export function getStageEffectType(
  layer: Pick<EditableLayer, "kind" | "componentId" | "motionProps"> | null | undefined,
): StageEffectType | null {
  if (!layer || layer.kind !== "motion-graphic") return null;
  const mp = (layer.motionProps ?? {}) as { stageEffectType?: unknown; fxType?: unknown };
  if (layer.componentId === STAGE_FX_TILT_COMPONENT_ID || layer.componentId === "fx-3d-tilt" || mp.stageEffectType === "tilt3d" || mp.fxType === "3d-tilt") {
    return "tilt3d";
  }
  if (layer.componentId === STAGE_FX_MAGNIFIER_COMPONENT_ID || layer.componentId === "fx-magnifier" || mp.stageEffectType === "magnifier" || mp.fxType === "magnifier") {
    return "magnifier";
  }
  return null;
}

export function isStageEffectLayer(
  layer: Pick<EditableLayer, "kind" | "componentId" | "motionProps"> | null | undefined,
): boolean {
  return getStageEffectType(layer) !== null;
}

export function readTilt3dProps(layer: Pick<EditableLayer, "motionProps">): Tilt3dProps {
  const mp = (layer.motionProps ?? {}) as Partial<Tilt3dProps>;
  const preset: Tilt3dPresetId =
    mp.preset === "left" || mp.preset === "right" || mp.preset === "float" || mp.preset === "card" || mp.preset === "custom"
      ? mp.preset
      : "left";
  const base = preset === "custom" ? STAGE_TILT_PRESETS.left : STAGE_TILT_PRESETS[preset];
  return {
    stageEffectType: "tilt3d",
    preset,
    rotateX: typeof mp.rotateX === "number" && Number.isFinite(mp.rotateX) ? mp.rotateX : base.rotateX,
    rotateY: typeof mp.rotateY === "number" && Number.isFinite(mp.rotateY) ? mp.rotateY : base.rotateY,
    perspective: typeof mp.perspective === "number" && Number.isFinite(mp.perspective) ? mp.perspective : base.perspective,
    scale: typeof mp.scale === "number" && Number.isFinite(mp.scale) ? mp.scale : base.scale,
    radius: typeof mp.radius === "number" && Number.isFinite(mp.radius) ? mp.radius : base.radius,
    shadow: typeof mp.shadow === "boolean" ? mp.shadow : base.shadow,
    glossRim: typeof mp.glossRim === "boolean" ? mp.glossRim : base.glossRim,
  };
}

export function readMagnifierProps(layer: Pick<EditableLayer, "motionProps">): MagnifierProps {
  const mp = (layer.motionProps ?? {}) as Partial<MagnifierProps>;
  return {
    stageEffectType: "magnifier",
    shape: mp.shape === "rounded" ? "rounded" : "circle",
    x: typeof mp.x === "number" && Number.isFinite(mp.x) ? Math.max(0.04, Math.min(0.96, mp.x)) : 0.5,
    y: typeof mp.y === "number" && Number.isFinite(mp.y) ? Math.max(0.04, Math.min(0.96, mp.y)) : 0.45,
    size: typeof mp.size === "number" && Number.isFinite(mp.size) ? Math.max(120, Math.min(540, mp.size)) : 280,
    zoom: typeof mp.zoom === "number" && Number.isFinite(mp.zoom) ? Math.max(1.2, Math.min(4.5, mp.zoom)) : 2.2,
    spotlightDim: typeof mp.spotlightDim === "number" && Number.isFinite(mp.spotlightDim) ? Math.max(0, Math.min(0.75, mp.spotlightDim)) : 0,
    borderStyle: mp.borderStyle === "accent-blue" || mp.borderStyle === "gold-pro" ? mp.borderStyle : "apple-glass",
  };
}
