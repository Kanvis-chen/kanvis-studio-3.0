// Kanvis Video Copyright (c) 2026 Kanvis Chen MIT License - https://opensource.org/licenses/MIT

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import ts from "typescript";

import { DomainError, type MotionPropSchema } from "@visualhyper/core";

export type RemotionImportLevel = "native" | "hosted" | "media";

export type RemotionCompositionInfo = {
  id: string;
  durationInFrames?: number | undefined;
  fps?: number | undefined;
  width?: number | undefined;
  height?: number | undefined;
  sourceFile?: string | undefined;
  defaultProps?: Record<string, unknown> | undefined;
  propsSchema?: Record<string, MotionPropSchema> | undefined;
};

export type RemotionInspection = {
  sourceName: string;
  sourceHash: string;
  packageVersion?: string | undefined;
  hasLocalNodeModules: boolean;
  localRemotionBin?: string | undefined;
  components: RemotionCompositionInfo[];
  entryPoints: string[];
  level: RemotionImportLevel;
  blockers: string[];
  warnings: string[];
  canRegister: boolean;
  nextStep: string;
  protocolComponents: RemotionProtocolComponent[];
  protocolTimeline: RemotionProtocolTimelineItem[];
};

export type RemotionProtocolComponent = {
  id: string;
  name: string;
  description?: string;
  category?: string;
  durationInFrames?: number;
  sourceFile?: string;
  componentName?: string;
  bounds?: { x: number; y: number; width: number; height: number };
  defaultPosition?: { x: number; y: number; scale: number };
  defaultProps: Record<string, unknown>;
  propsSchema: Record<string, Record<string, unknown>>;
};

export type RemotionProtocolTimelineItem = {
  componentId: string;
  startFrame: number;
  durationInFrames: number;
  position?: { x: number; y: number; scale: number };
  backgroundOpacity?: number;
  props?: Record<string, unknown>;
};

const MAX_FILES = 240;
const MAX_SOURCE_BYTES = 5 * 1024 * 1024;
const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx", ".css", ".json"]);

const HOSTED_PATTERNS: Array<[RegExp, string]> = [
  [/\buse(State|Reducer)\s*\(/, "检测到 React 状态钩子，需通过 Remotion 外部运行时渲染（宿主模式支持参数编辑）。"],
  [/\buseEffect\s*\(/, "检测到副作用钩子，需通过 Remotion 外部运行时渲染（宿主模式支持参数编辑）。"],
  [/\b(delayRender|continueRender)\b/, "检测到异步 Remotion 渲染门控，需通过 Remotion 外部运行时渲染。"],
  [/from\s+["'](?:@mui|@chakra-ui|antd|@radix-ui|@nextui)[^"']*["']/, "检测到通用 UI 组件库，需通过 Remotion 外部运行时渲染。"],
];

const MEDIA_ONLY: Array<[RegExp, string]> = [
  [/\b(fetch|XMLHttpRequest|WebSocket)\s*\(/, "检测到网络访问，导入后必须离线打包或渲染为媒体。"],
  [/\b(setInterval|setTimeout|requestAnimationFrame)\s*\(/, "检测到墙钟时间循环，不能保证逐帧可复现。"],
];

export function detectLocalRemotionCli(sourceDir: string): { hasLocalNodeModules: boolean; localRemotionBin?: string } {
  const resolved = path.resolve(sourceDir);
  const binName = process.platform === "win32" ? "remotion.cmd" : "remotion";
  const localNm = path.join(resolved, "node_modules");
  const hasLocalNodeModules = existsSync(localNm);

  const candidates: string[] = [
    path.join(localNm, ".bin", binName),
    ...(process.platform === "win32" ? [path.join(localNm, ".bin", "remotion")] : []),
  ];

  const envBin = process.env.KANVIS_REMOTION_BIN?.trim();
  if (envBin) candidates.push(envBin);

  // Check parent directory shared node_modules (up to 2 levels up)
  let parent = path.dirname(resolved);
  for (let i = 0; i < 2; i += 1) {
    if (!parent || parent === resolved) break;
    candidates.push(path.join(parent, "node_modules", ".bin", binName));
    if (process.platform === "win32") {
      candidates.push(path.join(parent, "node_modules", ".bin", "remotion"));
    }
    const nextParent = path.dirname(parent);
    if (nextParent === parent) break;
    parent = nextParent;
  }

  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) {
      return { hasLocalNodeModules, localRemotionBin: candidate };
    }
  }
  return { hasLocalNodeModules };
}

async function sourceFiles(root: string): Promise<string[]> {
  const result: string[] = [];
  async function visit(directory: string): Promise<void> {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === "node_modules" || entry.name === ".git" || entry.name === "dist") continue;
      const target = path.join(directory, entry.name);
      if (entry.isDirectory()) await visit(target);
      else if (entry.isFile() && SOURCE_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
        result.push(target);
        if (result.length > MAX_FILES) {
          throw new DomainError("REMOTION_SOURCE_TOO_LARGE", `Remotion source contains more than ${MAX_FILES} source files.`);
        }
      }
    }
  }
  await visit(root);
  return result;
}

function staticValue(node: ts.Expression, env?: Map<string, ts.Expression>, warnings?: string[]): unknown {
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) {
    return staticValue(node.expression, env, warnings);
  }
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isNumericLiteral(node)) return Number(node.text);
  if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
  if (node.kind === ts.SyntaxKind.NullKeyword) return null;
  if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(node.operand)) {
    return -Number(node.operand.text);
  }
  if (ts.isIdentifier(node) && env?.has(node.text)) {
    const target = env.get(node.text)!;
    if (target !== node) return staticValue(target, env, warnings);
  }
  if (ts.isArrayLiteralExpression(node)) {
    return node.elements.map((entry) => (ts.isExpression(entry) ? staticValue(entry, env, warnings) : undefined));
  }
  if (ts.isObjectLiteralExpression(node)) {
    const result: Record<string, unknown> = {};
    for (const property of node.properties) {
      if (!ts.isPropertyAssignment(property)) continue;
      const name = ts.isIdentifier(property.name) || ts.isStringLiteral(property.name) || ts.isNumericLiteral(property.name)
        ? property.name.text
        : undefined;
      if (!name) continue;
      const val = staticValue(property.initializer, env, warnings);
      if (val !== undefined) result[name] = val;
      else warnings?.push(`无法静态求值属性 ${name}，已跳过。`);
    }
    return result;
  }
  return undefined;
}

function parseZodFieldSchema(expr: ts.Expression, env: Map<string, ts.Expression>, warnings: string[], keyName: string): MotionPropSchema | null {
  // Unwrap chained calls: z.string().min(1).default("hi").describe("标题")
  let cur: ts.Expression = expr;
  const calls: Array<{ method: string; args: readonly ts.Expression[] }> = [];
  while (ts.isCallExpression(cur)) {
    if (ts.isPropertyAccessExpression(cur.expression)) {
      calls.unshift({ method: cur.expression.name.text, args: cur.arguments });
      cur = cur.expression.expression;
    } else {
      break;
    }
  }
  if (calls.length === 0) return null;

  let baseType: MotionPropSchema["type"] | null = null;
  let options: string[] | undefined;
  let defaultVal: unknown;
  let label: string | undefined;
  let min: number | undefined;
  let max: number | undefined;
  let maxLength: number | undefined;

  for (const call of calls) {
    switch (call.method) {
      case "string":
        baseType = /color|bg|accent/i.test(keyName) ? "color" : "text";
        break;
      case "number":
      case "int":
        baseType = "number";
        break;
      case "boolean":
        baseType = "boolean";
        break;
      case "enum": {
        baseType = "select";
        const firstArg = call.args[0];
        if (firstArg) {
          const evaluated = staticValue(firstArg, env);
          if (Array.isArray(evaluated)) {
            options = evaluated.filter((v): v is string => typeof v === "string");
          }
        }
        break;
      }
      case "default": {
        const firstArg = call.args[0];
        if (firstArg) {
          const val = staticValue(firstArg, env);
          if (val !== undefined) defaultVal = val;
        }
        break;
      }
      case "describe": {
        const firstArg = call.args[0];
        if (firstArg) {
          const val = staticValue(firstArg, env);
          if (typeof val === "string" && val.trim()) label = val.trim();
        }
        break;
      }
      case "min": {
        const firstArg = call.args[0];
        if (firstArg) {
          const val = staticValue(firstArg, env);
          if (typeof val === "number") min = val;
        }
        break;
      }
      case "max": {
        const firstArg = call.args[0];
        if (firstArg) {
          const val = staticValue(firstArg, env);
          if (typeof val === "number") {
            if (baseType === "text") maxLength = val;
            else max = val;
          }
        }
        break;
      }
      default:
        break;
    }
  }

  if (!baseType) {
    warnings.push(`字段 ${keyName} 的 Zod 类型暂不支持静态映射，已跳过。`);
    return null;
  }

  if (baseType === "text" && typeof defaultVal === "string" && /^#[0-9a-f]{3,8}$/i.test(defaultVal.trim())) {
    baseType = "color";
  }

  const schema: MotionPropSchema = {
    type: baseType,
    ...(label ? { label } : { label: keyName }),
    ...(defaultVal !== undefined ? { default: defaultVal } : {}),
    ...(min !== undefined && baseType === "number" ? { min } : {}),
    ...(max !== undefined && baseType === "number" ? { max } : {}),
    ...(maxLength !== undefined && baseType === "text" ? { maxLength } : {}),
    ...(options && options.length > 0 ? { options } : {}),
  };
  return schema;
}

function parseZodObjectSchema(expr: ts.Expression, env: Map<string, ts.Expression>, warnings: string[]): Record<string, MotionPropSchema> | undefined {
  let target: ts.Expression = expr;
  if (ts.isIdentifier(target) && env.has(target.text)) {
    target = env.get(target.text)!;
  }
  while (ts.isParenthesizedExpression(target) || ts.isAsExpression(target)) {
    target = target.expression;
  }
  // Unwrap z.object({...}).strict() / .passthrough()
  while (ts.isCallExpression(target) && ts.isPropertyAccessExpression(target.expression) && target.expression.name.text !== "object") {
    target = target.expression.expression;
  }
  if (!ts.isCallExpression(target) || !ts.isPropertyAccessExpression(target.expression) || target.expression.name.text !== "object") {
    return undefined;
  }
  const arg0 = target.arguments[0];
  if (!arg0 || !ts.isObjectLiteralExpression(arg0)) return undefined;

  const out: Record<string, MotionPropSchema> = {};
  for (const prop of arg0.properties) {
    if (!ts.isPropertyAssignment(prop)) continue;
    const keyName = ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name) ? prop.name.text : undefined;
    if (!keyName || keyName.startsWith("_")) continue;
    const fieldSchema = parseZodFieldSchema(prop.initializer, env, warnings, keyName);
    if (fieldSchema) out[keyName] = fieldSchema;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function inferSchemaFromDefaultProps(defaultProps: Record<string, unknown>): Record<string, MotionPropSchema> {
  const out: Record<string, MotionPropSchema> = {};
  for (const [key, value] of Object.entries(defaultProps)) {
    if (key.startsWith("_")) continue;
    if (typeof value === "boolean") {
      out[key] = { type: "boolean", label: key, default: value };
    } else if (typeof value === "number") {
      out[key] = { type: "number", label: key, default: value };
    } else if (typeof value === "string") {
      const isColor = /color|bg|accent/i.test(key) || /^#[0-9a-f]{3,8}$/i.test(value.trim());
      out[key] = {
        type: isColor ? "color" : "text",
        label: key,
        default: value,
        ...(value.length > 60 ? { maxLength: 200 } : {}),
      };
    }
  }
  return out;
}

function collectTopLevelVars(file: ts.SourceFile): Map<string, ts.Expression> {
  const env = new Map<string, ts.Expression>();
  for (const stmt of file.statements) {
    if (!ts.isVariableStatement(stmt)) continue;
    for (const decl of stmt.declarationList.declarations) {
      if (ts.isIdentifier(decl.name) && decl.initializer) {
        env.set(decl.name.text, decl.initializer);
      }
    }
  }
  return env;
}

function inspectCompositionsAst(source: string, sourceFile: string, warnings: string[]): RemotionCompositionInfo[] {
  const components: RemotionCompositionInfo[] = [];
  const sf = ts.createSourceFile(sourceFile, source, ts.ScriptTarget.Latest, false, ts.ScriptKind.TSX);
  const env = collectTopLevelVars(sf);

  const visit = (node: ts.Node) => {
    if (ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node)) {
      const tagName = node.tagName.getText(sf);
      if (tagName === "Composition") {
        let id = "";
        let durationInFrames: number | undefined;
        let fps: number | undefined;
        let width: number | undefined;
        let height: number | undefined;
        let defaultProps: Record<string, unknown> | undefined;
        let zodSchema: Record<string, MotionPropSchema> | undefined;

        for (const attr of node.attributes.properties) {
          if (!ts.isJsxAttribute(attr) || !attr.initializer) continue;
          const attrName = attr.name.getText(sf);
          if (ts.isStringLiteral(attr.initializer)) {
            if (attrName === "id") id = attr.initializer.text;
            continue;
          }
          if (!ts.isJsxExpression(attr.initializer) || !attr.initializer.expression) continue;
          const expr = attr.initializer.expression;
          if (attrName === "id") {
            const val = staticValue(expr, env);
            if (typeof val === "string") id = val;
          } else if (attrName === "durationInFrames" || attrName === "fps" || attrName === "width" || attrName === "height") {
            const val = staticValue(expr, env);
            if (typeof val === "number" && Number.isFinite(val)) {
              if (attrName === "durationInFrames") durationInFrames = val;
              else if (attrName === "fps") fps = val;
              else if (attrName === "width") width = val;
              else if (attrName === "height") height = val;
            }
          } else if (attrName === "defaultProps") {
            const val = staticValue(expr, env, warnings);
            if (val && typeof val === "object" && !Array.isArray(val)) {
              defaultProps = val as Record<string, unknown>;
            } else {
              warnings.push(`Composition(${id || "unknown"}) 的 defaultProps 包含非常量表达式，已部分跳过。`);
            }
          } else if (attrName === "schema") {
            zodSchema = parseZodObjectSchema(expr, env, warnings);
            if (!zodSchema) {
              warnings.push(`Composition(${id || "unknown"}) 的 schema 无法静态提取，已回退为 defaultProps 推断。`);
            }
          }
        }

        if (id && /^[A-Za-z][A-Za-z0-9_-]{0,79}$/.test(id)) {
          const inferred = defaultProps ? inferSchemaFromDefaultProps(defaultProps) : {};
          const mergedSchema: Record<string, MotionPropSchema> = { ...inferred, ...(zodSchema ?? {}) };
          const mergedDefaults: Record<string, unknown> = { ...(defaultProps ?? {}) };
          for (const [k, s] of Object.entries(mergedSchema)) {
            if (!(k in mergedDefaults) && s.default !== undefined) {
              mergedDefaults[k] = s.default;
            }
          }
          components.push({
            id,
            sourceFile,
            ...(durationInFrames !== undefined ? { durationInFrames } : {}),
            ...(fps !== undefined ? { fps } : {}),
            ...(width !== undefined ? { width } : {}),
            ...(height !== undefined ? { height } : {}),
            ...(Object.keys(mergedDefaults).length > 0 ? { defaultProps: mergedDefaults } : {}),
            ...(Object.keys(mergedSchema).length > 0 ? { propsSchema: mergedSchema } : {}),
          });
        }
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return components;
}

function protocolArray(source: string, variableName: string, sourceFile = "motion-package.tsx"): unknown[] {
  const file = ts.createSourceFile("motion-package.tsx", source, ts.ScriptTarget.Latest, false, ts.ScriptKind.TSX);
  const result: unknown[] = [];
  for (const statement of file.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (ts.isIdentifier(declaration.name) && declaration.name.text === variableName && declaration.initializer && ts.isArrayLiteralExpression(declaration.initializer)) {
        const value = staticValue(declaration.initializer);
        if (Array.isArray(value)) {
          for (const [index, item] of value.entries()) {
            if (variableName === "MOTION_COMPONENTS" && item && typeof item === "object" && !Array.isArray(item)) {
              const element = declaration.initializer.elements[index];
              const component = element && ts.isObjectLiteralExpression(element)
                ? element.properties.find((property) => ts.isPropertyAssignment(property) && ts.isIdentifier(property.name) && property.name.text === "component")
                : undefined;
              const componentName = component && ts.isPropertyAssignment(component) && ts.isIdentifier(component.initializer)
                ? component.initializer.text
                : undefined;
              result.push({ ...(item as Record<string, unknown>), __sourceFile: sourceFile, ...(componentName ? { __componentName: componentName } : {}) });
            } else {
              result.push(item);
            }
          }
        }
      }
    }
  }
  return result;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function inspectMotionProtocol(source: string, sourceFile = "motion-package.tsx"): { protocolComponents: RemotionProtocolComponent[]; protocolTimeline: RemotionProtocolTimelineItem[] } {
  const ids = new Set<string>();
  const protocolComponents = protocolArray(source, "MOTION_COMPONENTS", sourceFile).flatMap((raw): RemotionProtocolComponent[] => {
    const item = asRecord(raw);
    const id = typeof item.id === "string" && /^[A-Za-z][A-Za-z0-9_-]{0,79}$/.test(item.id) ? item.id : "";
    if (!id || ids.has(id)) return [];
    ids.add(id);
    const bounds = asRecord(item.bounds);
    const position = asRecord(item.defaultPosition);
    return [{
      id,
      name: typeof item.name === "string" ? item.name : id,
      ...(typeof item.description === "string" ? { description: item.description } : {}),
      ...(typeof item.category === "string" ? { category: item.category } : {}),
      ...(typeof item.durationInFrames === "number" ? { durationInFrames: Math.max(1, Math.round(item.durationInFrames)) } : {}),
      ...(typeof item.__sourceFile === "string" ? { sourceFile: item.__sourceFile } : {}),
      ...(typeof item.__componentName === "string" ? { componentName: item.__componentName } : {}),
      bounds: { x: Number(bounds.x ?? 0), y: Number(bounds.y ?? 0), width: Math.max(1, Number(bounds.width ?? 640)), height: Math.max(1, Number(bounds.height ?? 360)) },
      defaultPosition: { x: Number(position.x ?? 0), y: Number(position.y ?? 0), scale: Math.max(0.01, Number(position.scale ?? 1)) },
      defaultProps: asRecord(item.defaultProps),
      propsSchema: asRecord(item.propsSchema) as Record<string, Record<string, unknown>>,
    }];
  });
  const protocolTimeline = protocolArray(source, "MOTION_TIMELINE").flatMap((raw): RemotionProtocolTimelineItem[] => {
    const item = asRecord(raw);
    if (typeof item.componentId !== "string" || !ids.has(item.componentId)) return [];
    const position = asRecord(item.position);
    const props = asRecord(item.props);
    return [{
      componentId: item.componentId,
      startFrame: Math.max(0, Math.round(Number(item.startFrame ?? 0))),
      durationInFrames: Math.max(1, Math.round(Number(item.durationInFrames ?? protocolComponents.find((entry) => entry.id === item.componentId)?.durationInFrames ?? 90))),
      ...(Object.keys(position).length ? { position: { x: Number(position.x ?? 0), y: Number(position.y ?? 0), scale: Math.max(0.01, Number(position.scale ?? 1)) } } : {}),
      ...(typeof item.backgroundOpacity === "number" ? { backgroundOpacity: Math.max(0, Math.min(1, item.backgroundOpacity)) } : {}),
      ...(Object.keys(props).length ? { props } : {}),
    }];
  });
  return { protocolComponents, protocolTimeline };
}

/** Read-only Remotion source inspection. Never imports, executes, bundles, or evaluates user code. */
export async function inspectRemotionProject(sourceDir: string): Promise<RemotionInspection> {
  const info = await stat(sourceDir).catch(() => null);
  if (!info?.isDirectory()) {
    throw new DomainError("REMOTION_SOURCE_NOT_FOUND", "Remotion 工程目录不存在或不可访问。");
  }
  const files = await sourceFiles(sourceDir);
  const chunks: string[] = [];
  const rawContents: string[] = [];
  let bytes = 0;
  for (const file of files) {
    const data = await readFile(file, "utf8");
    bytes += Buffer.byteLength(data);
    if (bytes > MAX_SOURCE_BYTES) {
      throw new DomainError("REMOTION_SOURCE_TOO_LARGE", "Remotion 源码超过 5MB 安全检查上限。");
    }
    rawContents.push(data);
    chunks.push(`\n/* ${path.relative(sourceDir, file)} */\n${data}`);
  }
  const source = chunks.join("\n");
  const entryPoints = files
    .filter((_, index) => rawContents[index]?.includes("registerRoot("))
    .map((file) => path.relative(sourceDir, file).split(path.sep).join("/"));
  const hostedNotes = HOSTED_PATTERNS.filter(([pattern]) => pattern.test(source)).map(([, message]) => message);
  const mediaOnly = MEDIA_ONLY.filter(([pattern]) => pattern.test(source)).map(([, message]) => message);
  const packageJson: { dependencies?: Record<string, string>; devDependencies?: Record<string, string> } = await readFile(path.join(sourceDir, "package.json"), "utf8")
    .then((value) => JSON.parse(value) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> })
    .catch(() => ({}));
  const packageVersion = packageJson.dependencies?.remotion ?? packageJson.devDependencies?.remotion;

  const astWarnings: string[] = [];
  const componentsMap = new Map<string, RemotionCompositionInfo>();
  for (let i = 0; i < files.length; i += 1) {
    const rel = path.relative(sourceDir, files[i]!).split(path.sep).join("/");
    if (!/\.(tsx|jsx|ts|js)$/i.test(rel)) continue;
    const found = inspectCompositionsAst(rawContents[i]!, rel, astWarnings);
    for (const item of found) {
      if (!componentsMap.has(item.id)) componentsMap.set(item.id, item);
    }
  }
  const components = [...componentsMap.values()];

  const protocolParts = rawContents.map((content, index) => inspectMotionProtocol(content, path.relative(sourceDir, files[index]!).split(path.sep).join("/")));
  const protocolComponents = [...new Map(protocolParts.flatMap((part) => part.protocolComponents).map((item) => [item.id, item])).values()];
  const protocolTimeline = protocolParts.flatMap((part) => part.protocolTimeline).filter((item) => protocolComponents.some((component) => component.id === item.componentId));
  const protocol = { protocolComponents, protocolTimeline };

  const level: RemotionImportLevel = mediaOnly.length ? "media" : hostedNotes.length ? "hosted" : "native";
  const cliInfo = detectLocalRemotionCli(sourceDir);
  const warnings = [
    ...hostedNotes,
    ...astWarnings,
    ...(packageVersion ? [] : ["未在 package.json 中发现 remotion 依赖。"]),
    ...(components.length || protocolComponents.length ? [] : ["未发现 <Composition>；可作为单组件包进入隔离构建流程。"]),
    ...(cliInfo.localRemotionBin ? [] : ["未检测到本机 Remotion CLI，渲染前需在 Remotion 工程目录执行 npm install 或设置 KANVIS_REMOTION_BIN。"]),
  ];

  return {
    sourceName: path.basename(sourceDir),
    sourceHash: createHash("sha256").update(source).digest("hex").slice(0, 16),
    ...(packageVersion === undefined ? {} : { packageVersion }),
    hasLocalNodeModules: cliInfo.hasLocalNodeModules,
    ...(cliInfo.localRemotionBin ? { localRemotionBin: cliInfo.localRemotionBin } : {}),
    components,
    entryPoints,
    level,
    blockers: [...hostedNotes, ...mediaOnly],
    warnings,
    // hosted level is now allowed for external BYO-Remotion host import & props editing
    canRegister: protocol.protocolComponents.length > 0 || components.length > 0 || level !== "media",
    ...protocol,
    nextStep: level === "native"
      ? "可直接导入为可编辑 Remotion 图层，并通过本机 Remotion CLI 按需渲染单帧或整段。"
      : level === "hosted"
      ? "已放行宿主模式导入：Kanvis 控制时间线、位置与公开参数，渲染像素由本机 Remotion CLI 输出。"
      : "检测到墙钟/网络调用，建议离线渲染为媒体或改造为纯帧函数。",
  };
}
