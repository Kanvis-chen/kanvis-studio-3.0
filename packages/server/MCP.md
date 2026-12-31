# Kanvis Studio External MCP

Kanvis Studio 的 panel-server 内置了一个 Streamable HTTP MCP 端点，让 Claude Code、Cursor 等外部 Agent 通过 Bearer Token 认证后直接操作当前工作台项目。它与 Codex 内嵌 MCP（`packages/mcp-server`）相互独立，不共享进程或端口。

## 端点

```
POST http://127.0.0.1:3000/api/external-mcp/mcp
```

- 协议：[MCP Streamable HTTP](https://modelcontextprotocol.io/specification/2025-06-18/basic/transports)，使用 JSON-RPC 2.0
- 默认只监听 `127.0.0.1`，与 panel-server 共享端口（默认 3000）
- 仅支持 `POST`（无 SSE 长连接，无会话状态）
- 支持 `OPTIONS` 预检，返回 `Access-Control-Allow-Origin: *` 等通用 CORS 头

## 配置 Bearer Token

外部 MCP 默认拒绝所有请求。启动 panel-server 前必须设置环境变量 `KANVIS_MCP_TOKEN`：

```bash
# Linux / macOS
export KANVIS_MCP_TOKEN=$(openssl rand -hex 32)

# Windows PowerShell
$env:KANVIS_MCP_TOKEN = -join ((48..57) + (65..90) + (97..122) | Get-Random -Count 32 | ForEach-Object { [char]$_ })
```

- 未配置 `KANVIS_MCP_TOKEN` 时，所有请求返回 `401 Unauthorized`
- 请求必须包含 `Authorization: Bearer <token>` 头
- Token 校验使用 `crypto.timingSafeEqual` 防止时序攻击

## 客户端配置

### Claude Code

```bash
claude mcp add --transport http kanvis-studio http://127.0.0.1:3000/api/external-mcp/mcp --header "Authorization: Bearer $KANVIS_MCP_TOKEN"
```

### Cursor

在 `~/.cursor/mcp.json`（或项目级 `.cursor/mcp.json`）中添加：

```json
{
  "mcpServers": {
    "kanvis-studio": {
      "url": "http://127.0.0.1:3000/api/external-mcp/mcp",
      "headers": {
        "Authorization": "Bearer <YOUR_TOKEN_HERE>"
      }
    }
  }
}
```

### 手动 curl 验证

```bash
# 1. 未配置/不带 token：应返回 401
curl -i -X POST http://127.0.0.1:3000/api/external-mcp/mcp \
  -H "content-type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}'

# 2. 带 token 的 initialize：应返回 capabilities
curl -i -X POST http://127.0.0.1:3000/api/external-mcp/mcp \
  -H "content-type: application/json" \
  -H "authorization: Bearer $KANVIS_MCP_TOKEN" \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"curl","version":"0.0.0"}}}'

# 3. 列出工具
curl -X POST http://127.0.0.1:3000/api/external-mcp/mcp \
  -H "content-type: application/json" \
  -H "authorization: Bearer $KANVIS_MCP_TOKEN" \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/list"}'

# 4. 调用 kanvis_list_projects
curl -X POST http://127.0.0.1:3000/api/external-mcp/mcp \
  -H "content-type: application/json" \
  -H "authorization: Bearer $KANVIS_MCP_TOKEN" \
  -d '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"kanvis_list_projects","arguments":{}}}'
```

## 暴露的 MCP 工具

| 工具名 | 用途 | 读写 |
|---|---|---|
| `kanvis_list_projects` | 列出 panel-server 当前绑定的项目（projectDir、projectId、revision、status、title、panelUrl） | 只读 |
| `kanvis_get_artifact` | 读取当前 Kanvis video artifact 状态（status、editRevision、sourceRevision、capabilities、outputs） | 只读 |
| `kanvis_get_capabilities` | 返回工作台版本、桌面草稿箱路径 `defaultProjectsDir`、支持引擎、本机 BYO Remotion CLI 探测状态、画幅限制与 Harness 阈值 | 只读 |
| `kanvis_list_motion_catalog` | 返回内置 `MOTION_CATALOG`（含 Ink Press 墨印编辑风）与已导入的 Remotion 图层 `propsSchema` | 只读 |
| `kanvis_list_assets` | 列出工程已登记资产（含 `assetId`、`role`、`sha256`、`width/height/fps/durationMs`、`codec`、`hasAlpha`） | 只读 |
| `kanvis_ingest_asset` | 按本地路径安全托管素材至 `assets/`（`sha256` 去重、`ffprobe` 元数据、`qtrle .mov`/超大 `.wav` 自动转代理） | 写入 |
| `kanvis_apply_operations` | 在已知 `baseRevision` 上原子应用一批 ProjectOperation；支持 `dryRun: true` 内存模拟并返回四层 `editabilityReport` | 写入 |
| `kanvis_batch_add_layers` | 一次性批量铺入多条可编辑图层（底片视频、音频、动效卡、图文），自动扩展画布时长，支持 `dryRun: true` 过四层 Harness | 写入 |
| `kanvis_batch_edit_layers` | 批量原子编辑时间轴图层；支持 `dryRun: true` 返回 `editabilityReport` | 写入 |
| `kanvis_add_layer` | 新增图层（支持 `motion-component`）；支持 `dryRun: true` 返回 `editabilityReport` | 写入 |
| `kanvis_set_captions` | 批量写入结构化字幕数组或 SRT 文本，自动同步 `project.captions` 与安全区可编辑字幕轨 | 写入 |
| `kanvis_inspect_remotion` | 静态只读扫描本机 Remotion 工程（`<Composition>`、`defaultProps`、Zod `propsSchema`、本机 CLI） | 只读 |
| `kanvis_import_remotion` | 将本机 BYO Remotion 工程导入时间轴为可编辑 `motion-component` 图层 | 写入 |
| `kanvis_render_remotion_preview` | 调用用户本机 Remotion CLI 渲染单帧 `still` 或整段 `video`（支持透明 VP9 WebM），须传 `confirmedExecute: true` | 写入 |
| `kanvis_stage_publish_bundle` | 校验平台规格（如小红书 `cover_3x4`）并落盘与 `127.0.0.1:18765` 分发桥接对齐的 `PublishBundle` JSON | 写入 |
| `kanvis_get_preview` | 获取当前预览 URL；`start=true` 时启动预览会话 | 读写 |
| `kanvis_start_render` | 启动渲染任务（quality: draft/standard/high），导出前自动运行四层可编辑性 Harness 与 Remotion 预渲 | 写入 |

## 典型调用流程（外部 Agent 从零产出标准可编辑草稿）

1. （Stdio MCP）`create_visualhyper_project`（可省略 `projectDir` 自动在桌面端 `defaultProjectsDir` 草稿箱新建，传 `blank: true`、`aspect: "9:16"`），一次性初始化 `project.json` + `artifact.json` 并自动登记进桌面端最近草稿列表
2. `kanvis_ingest_asset` 按本地路径托管底片视频、配音、封面等素材（附 `role` 语义角色）
3. `kanvis_batch_add_layers` 一次性铺入底片视频轨、音频轨与参数化动效卡（如 `InkPressTitle` / `InkPressBigNumber` / `import_kanvis_remotion`）
4. `kanvis_set_captions` 批量写入安全区可编辑字幕（支持结构化数组或 SRT）
5. 用 `dryRun: true` 或返回值里的 `editabilityReport` 确认四层可编辑性 Harness 全部通过
6. `open_visualhyper_web_panel` / `kanvis_get_preview` 唤起工作台预览，用户在画布双击改字、拖时间轴后再导出成片

## 安全约束

- panel-server 默认只监听 `127.0.0.1`，不对外网开放
- `KANVIS_MCP_TOKEN` 未设置时拒绝所有外部 MCP 请求
- 认证失败统一返回 `{"error":"Unauthorized"}`，不泄露内部错误细节
- 所有写操作仍走现有 `ProjectStore` / `ArtifactStore` / `RenderJobManager`，不创建并行数据通路
- MCP 工具不直接执行 Shell、不调用外部 LLM、不读写任意文件

## 与 Codex 内嵌 MCP 的关系

| 维度 | 外部 MCP（本端点） | Codex 内嵌 MCP（`packages/mcp-server`） |
|---|---|---|
| 协议 | Streamable HTTP（JSON-RPC 2.0） | stdio / 独立 HTTP 端口（8787） |
| 端口 | 与 panel-server 共享（默认 3000） | 独立进程 |
| 认证 | Bearer Token（`KANVIS_MCP_TOKEN`） | URL 路径 token（`VISUALHYPER_HTTP_TOKEN`） |
| 适用客户端 | Claude Code、Cursor 等外部 Agent | Codex 内嵌应用、App Bridge |
| 依赖 | 仅 Node.js 原生 + zod | `@modelcontextprotocol/sdk` |

两者互不影响：外部 MCP 端点的新增不会修改 `packages/mcp-server`，Codex 内嵌调用走的是同一台 panel-server 上的 `/api/*` REST 路由，保持不变。
