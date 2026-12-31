import { describe, expect, it } from "vitest";
import { MOTION_CATALOG } from "../src/motion-protocol.js";
import { renderMotionComponentSvg } from "../src/motion-svg-renderer.js";

describe("shared motion SVG renderer", () => {
  it("renders every standard component deterministically and uniquely", () => {
    const standard = MOTION_CATALOG.filter((item) => item.source === "built-in");
    expect(standard).toHaveLength(119);
    const rendered = standard.map((item) => renderMotionComponentSvg({ componentId: item.id, frame: 18 }));
    expect(new Set(rendered).size).toBe(119);
    expect(rendered.every((svg, index) => svg.includes(`data-kanvis-motion="${standard[index]?.id}"`))).toBe(true);
  });

  it("renders all 8 Ink Press editorial HTML/CSS templates and escapes XSS payloads", () => {
    const inkIds = [
      "InkPressTitle",
      "InkPressChat",
      "InkPressSlashCost",
      "InkPressStepTrack",
      "InkPressDualCompare",
      "InkPressFourActions",
      "InkPressSuspense",
      "InkPressBigNumber",
    ];
    for (const id of inkIds) {
      const html = renderMotionComponentSvg({
        componentId: id,
        frame: 20,
        props: {
          title: '<script>alert("xss")</script>安全标题',
          subtitle: '<img src=x onerror=alert(1)>副标',
          msgA: "<b>提问</b>",
          msgB: "回应",
        },
      });
      expect(html).toContain(`data-kanvis-motion="${id}"`);
      expect(html).toContain('data-render-format="html"');
      expect(html).not.toContain("<script>");
      expect(html).not.toContain("<img ");
      expect(html).toContain("&lt;script&gt;");
      expect(html).not.toContain("Microsoft YaHei");
    }
  });

  it("renders HostOrbitCards with depth-sandwich layer modes", () => {
    const preview = renderMotionComponentSvg({ componentId: "HostOrbitCards", frame: 24, props: { layerMode: "preview", title: "Gemini 4 Neon" } });
    const back = renderMotionComponentSvg({ componentId: "HostOrbitCards", frame: 24, props: { layerMode: "back", title: "Gemini 4 Neon" } });
    const front = renderMotionComponentSvg({ componentId: "HostOrbitCards", frame: 24, props: { layerMode: "front", title: "Gemini 4 Neon" } });
    expect(preview).toContain(">Gemini 4<");
    expect(back).toContain(">Gemini 4<");
    expect(front).not.toContain(">Gemini 4<");
    expect(front).not.toContain("url(#hoBg");
    expect(preview).not.toBe(back);
    expect(back).not.toBe(front);
  });
});

