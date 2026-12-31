// Kanvis Video Copyright (c) 2026 Kanvis Chen MIT License - https://opensource.org/licenses/MIT

import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { detectLocalRemotionCli, inspectRemotionProject } from "../src/remotion-intake.js";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("Remotion import intake", () => {
  it("inspects pure compositions without executing source", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "kanvis-remotion-intake-"));
    directories.push(root);
    await writeFile(path.join(root, "package.json"), JSON.stringify({ dependencies: { remotion: "4.0.540" } }));
    await writeFile(path.join(root, "Root.tsx"), '<Composition id="Intro" component={Intro} durationInFrames={90} fps={30} width={1080} height={1920} />');
    const inspection = await inspectRemotionProject(root);
    expect(inspection).toMatchObject({ level: "native", canRegister: true, packageVersion: "4.0.540", components: [{ id: "Intro", durationInFrames: 90, fps: 30, width: 1080, height: 1920 }] });
  });

  it("extracts defaultProps and Zod schema from standard Composition AST", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "kanvis-remotion-zod-"));
    directories.push(root);
    await writeFile(path.join(root, "package.json"), JSON.stringify({ dependencies: { remotion: "4.0.540" } }));
    await writeFile(path.join(root, "Root.tsx"), `
      import { Composition } from "remotion";
      import { z } from "zod";
      const mySchema = z.object({
        title: z.string().min(1).max(80).default("默认标题").describe("主标题"),
        count: z.number().min(1).max(100).default(12).describe("数量"),
        showBadge: z.boolean().default(true).describe("显示角标"),
        theme: z.enum(["warm", "dark"]).default("warm").describe("主题"),
        accentColor: z.string().default("#c2410c").describe("强调色"),
      });
      export const RemotionRoot = () => (
        <Composition
          id="PromoCard"
          component={PromoCard}
          schema={mySchema}
          durationInFrames={120}
          fps={30}
          width={1080}
          height={1920}
          defaultProps={{ title: "实测标题", count: 8, dynamicExpr: someFn() }}
        />
      );
    `);
    const inspection = await inspectRemotionProject(root);
    expect(inspection.components[0]).toMatchObject({
      id: "PromoCard",
      durationInFrames: 120,
      defaultProps: { title: "实测标题", count: 8, showBadge: true, theme: "warm", accentColor: "#c2410c" },
    });
    expect(inspection.components[0]?.propsSchema).toMatchObject({
      title: { type: "text", label: "主标题", maxLength: 80 },
      count: { type: "number", label: "数量", min: 1, max: 100 },
      showBadge: { type: "boolean", label: "显示角标" },
      theme: { type: "select", label: "主题", options: ["warm", "dark"] },
      accentColor: { type: "color", label: "强调色" },
    });
    expect(inspection.warnings.some((w) => w.includes("dynamicExpr"))).toBe(true);
  });

  it("allows hosted level for React state hooks while keeping media warning for wall-clock loops", async () => {
    const hostedRoot = await mkdtemp(path.join(tmpdir(), "kanvis-remotion-hosted-"));
    directories.push(hostedRoot);
    await writeFile(path.join(hostedRoot, "Card.tsx"), 'export const Card = () => { const [n, setN] = useState(0); useEffect(() => { setN(1); }, []); return <div>{n}</div>; };');
    const hosted = await inspectRemotionProject(hostedRoot);
    expect(hosted.level).toBe("hosted");
    expect(hosted.canRegister).toBe(true);
    expect(hosted.warnings.join(" ")).toMatch(/外部运行时渲染/);

    const mediaRoot = await mkdtemp(path.join(tmpdir(), "kanvis-remotion-media-"));
    directories.push(mediaRoot);
    await mkdir(path.join(mediaRoot, "src"));
    await writeFile(path.join(mediaRoot, "src", "Video.tsx"), 'const Demo = () => { const [value, setValue] = useState(0); setInterval(() => setValue(1), 10); return value; };');
    const media = await inspectRemotionProject(mediaRoot);
    expect(media.level).toBe("media");
    expect(media.blockers.join(" ")).toMatch(/状态钩子/);
  });

  it("detects local Remotion CLI inside project node_modules/.bin", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "kanvis-remotion-bin-"));
    directories.push(root);
    const binDir = path.join(root, "node_modules", ".bin");
    await mkdir(binDir, { recursive: true });
    const binFile = path.join(binDir, process.platform === "win32" ? "remotion.cmd" : "remotion");
    await writeFile(binFile, "echo ok", "utf8");
    const info = detectLocalRemotionCli(root);
    expect(info.hasLocalNodeModules).toBe(true);
    expect(info.localRemotionBin).toBe(binFile);
  });

  it("extracts the MCS manifest and timeline without evaluating TSX", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "kanvis-remotion-protocol-"));
    directories.push(root);
    await writeFile(path.join(root, "motion.tsx"), `
      export const MOTION_COMPONENTS=[{id:"MetricFocus",name:"核心数字",component:MetricFocus,durationInFrames:100,bounds:{x:10,y:20,width:420,height:300},defaultPosition:{x:30,y:40,scale:1},defaultProps:{title:"指标",value:"87%"},propsSchema:{title:{type:"text",label:"标题"},value:{type:"text",label:"数值"}}}];
      export const MOTION_TIMELINE=[{componentId:"MetricFocus",startFrame:12,durationInFrames:88,position:{x:5,y:6,scale:.8},props:{value:"92%"}}];
    `);
    const inspection = await inspectRemotionProject(root);
    expect(inspection.protocolComponents[0]).toMatchObject({ id: "MetricFocus", durationInFrames: 100, bounds: { x: 10, y: 20, width: 420, height: 300 }, defaultProps: { title: "指标", value: "87%" } });
    expect(inspection.protocolTimeline[0]).toMatchObject({ componentId: "MetricFocus", startFrame: 12, durationInFrames: 88, position: { x: 5, y: 6, scale: .8 }, props: { value: "92%" } });
  });
});
