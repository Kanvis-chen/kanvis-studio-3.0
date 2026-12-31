import { useApp, useHostStyles } from "@modelcontextprotocol/ext-apps/react";
import { useEffect, useState } from "react";

import * as api from "./api";
import { EditorShell } from "./components/EditorShell";
import { StepRail } from "./components/StepRail";
import { TopBar } from "./components/TopBar";
import { WizardView } from "./components/WizardView";
import { isSseConnected, subscribePanelEvent } from "./sse-bus";
import { useEditorStore } from "./store";

declare global {
  interface Window {
    __VISUALHYPER_MCP_WIDGET__?: boolean;
  }
}

function Workspace() {
  const mode = useEditorStore((state) => state.mode);

  return (
    <div className="app-shell">
      <TopBar />
      {mode === "wizard" ? <StepRail /> : null}
      {mode === "wizard" ? <WizardView /> : <EditorShell />}
    </div>
  );
}

function WebPanelApp() {
  const load = useEditorStore((state) => state.load);

  useEffect(() => {
    void load();
    const unsub = subscribePanelEvent("project", () => void load(true));
    // 仅在 SSE 意外断线时降级轮询，正常连接时 0 轮询请求，彻底避免抢占 HTTP/1.1 连接池
    const timer = window.setInterval(() => {
      if (!isSseConnected()) void load(true);
    }, 4_000);
    return () => {
      unsub();
      window.clearInterval(timer);
    };
  }, [load]);

  return <Workspace />;
}

function McpWidgetApp() {
  const [projectDir, setProjectDir] = useState("");
  const [preferredDisplayMode, setPreferredDisplayMode] = useState<"fullscreen" | "inline">("fullscreen");
  const { app, isConnected, error } = useApp({
    appInfo: { name: "visualhyper", version: "0.1.0" },
    capabilities: {},
    autoResize: true,
    onAppCreated: (createdApp) => {
      createdApp.ontoolresult = (result) => {
        const payload = api.payloadFromToolResult(result);
        if (!payload?.projectDir) return;
        api.configureMcpSession(createdApp, payload.projectDir);
        setProjectDir(payload.projectDir);
        if (payload.preferredDisplayMode) setPreferredDisplayMode(payload.preferredDisplayMode);
        if (payload.project) {
          useEditorStore.getState().acceptProject(
            payload.project,
            `Codex 内嵌同步 · revision ${payload.project.revision}`,
          );
        }
      };
    },
  });

  useHostStyles(app, app?.getHostContext());

  useEffect(() => {
    if (!app || !isConnected || !projectDir) return;
    api.configureMcpSession(app, projectDir);
    void app.requestDisplayMode({ mode: preferredDisplayMode }).catch(() => undefined);
    void useEditorStore.getState().load(true);
    const timer = window.setInterval(() => void useEditorStore.getState().load(true), 1500);
    return () => window.clearInterval(timer);
  }, [app, isConnected, preferredDisplayMode, projectDir]);

  if (error) {
    return <div className="widget-status widget-status--error">Kanvis Studio 无法连接 Codex 宿主：{error.message}</div>;
  }
  if (!isConnected || !projectDir) {
    return <div className="widget-status">正在把 Kanvis Studio 接入当前 Codex 任务…</div>;
  }
  return <Workspace />;
}

function initUiTheme() {
  if (typeof window === "undefined") return;
  try {
    const qs = new URLSearchParams(window.location.search);
    const fromQuery = qs.get("theme");
    const fromStorage = window.localStorage.getItem("kanvis-ui-theme");
    const picked = fromQuery === "obsidian" || fromQuery === "apple" || fromQuery === "midnight" || fromQuery === "light"
      ? fromQuery
      : fromStorage === "obsidian" || fromStorage === "apple" || fromStorage === "midnight" || fromStorage === "light"
        ? fromStorage
        : "obsidian";
    document.documentElement.dataset.theme = picked;
    window.localStorage.setItem("kanvis-ui-theme", picked);
  } catch {
    document.documentElement.dataset.theme = "obsidian";
  }
}

export function App() {
  useEffect(() => {
    initUiTheme();
  }, []);
  return window.__VISUALHYPER_MCP_WIDGET__ ? <McpWidgetApp /> : <WebPanelApp />;
}
