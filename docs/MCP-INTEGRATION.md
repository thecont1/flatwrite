# MCP Server Integration Guide

This document describes the Model Context Protocol (MCP) server integrations available in the FlatWrite project.

## Installed MCP Servers

### 1. FlatWrite Render MCP Server

**Purpose**: Exposes FlatWrite's markdown rendering, assist, and metered PDF-project APIs as MCP tools.

**Configuration**: See `.mcp.json`

**Environment Variables**:
- `FLATWRITE_RENDER_API_KEY` - API key for the FlatWrite render service (required) — a creds.im `creds_live_…` key from https://billing.creds.im or the operator key
- `FLATWRITE_CREDS_KEY` - caller `creds_live_…` key forwarded to the deliver service for metered PDF tools (falls back to `FLATWRITE_BILLING_API_KEY`)
- `FLATWRITE_RENDER_BASE_URL` / `FLATWRITE_ASSIST_BASE_URL` / `FLATWRITE_DELIVER_URL` / `FLATWRITE_RENDER_PDF_URL` - optional endpoint overrides

**The metered PDF tools also need a running PDF renderer.** `FLATWRITE_RENDER_PDF_URL` defaults to the loopback `http://127.0.0.1:8788` — the base URL of a service exposing `POST /layout` and `POST /render` (start one with `bun scripts/render-service.mjs` from this repo). Valid keys alone are not enough: without a renderer at that address, `open_project` and every layout check fail even though the server connects and authenticates fine. The public HTML render endpoint (`/v1/render`) is NOT a substitute — it serves a different pipeline. On a remote/hosted deployment, point `FLATWRITE_RENDER_PDF_URL` at the deployed render service.

**Available Tools**:
- `render_markdown` - Render markdown to FlatWrite-styled HTML
- `render_markdown_from_url` - Fetch markdown from a URL and render it
- `assist_document` - AI rewrite/shorten/fix/custom edit
- `open_project`, `check_pdf_layout`, `render_pdf`, `abandon_project` - metered PDF delivery on the caller's creds.im wallet

**Setup**:
```bash
cd mcp/flatwrite-render-server
bun install
bun run build
```

### 2. Chrome DevTools MCP Server

**Purpose**: Provides browser automation and debugging capabilities via Chrome DevTools.

**Configuration**: See `.mcp.json`

**Available Tools** (25+ tools across categories):
- **Navigation automation**: `navigate_page`, `new_page`, `close_page`, `select_page`, `wait_for`
- **Input automation**: `click`, `fill`, `type_text`, `press_key`, `drag`, `fill_form`
- **Performance**: `performance_start_trace`, `performance_stop_trace`, `lighthouse_audit`
- **Debugging**: `get_console_message`, `list_console_messages`, `take_screenshot`, `take_snapshot`
- **Network**: `list_network_requests`, `get_network_request`

**Setup**:
The Chrome DevTools MCP server is installed as a local dependency and can be run via:
```bash
bunx chrome-devtools-mcp@latest
```

**First Test Prompt**:
```
Check the performance of https://developers.chrome.com
```

## Configuration File

The MCP server configuration is stored in `.mcp.json` at the project root. This file is compatible with Warp, Claude Code, Cursor, and other MCP-aware clients.

### Client-Specific Configuration

#### Claude Desktop
Add to `~/Library/Application Support/Claude/claude_desktop_config.json`:
```json
{
  "mcpServers": {
    "flatwrite-render": {
      "command": "node",
      "args": ["mcp/flatwrite-render-server/dist/index.js"],
      "env": {
        "FLATWRITE_RENDER_API_KEY": "creds_live_your-key",
        "FLATWRITE_CREDS_KEY": "creds_live_your-key"
      }
    },
    "chrome-devtools": {
      "command": "bunx",
      "args": ["-y", "chrome-devtools-mcp@latest"]
    }
  }
}
```

#### Warp
Go to `Settings | AI | Manage MCP Servers` -> `+ Add` and use the configuration from `.mcp.json`.

## Verification

### Chrome DevTools MCP ✅ Verified
The server is available and functional. Test with:
```
Check the performance of https://developers.chrome.com
```

### FlatWrite Render MCP
Requires `FLATWRITE_RENDER_API_KEY` environment variable. Test with:
```
Call list_render_options to see available rendering options
```

## Troubleshooting

### Chrome DevTools MCP
- Ensure Chrome is running with remote debugging enabled (port 9222) if connecting manually
- Use `--headless=true` for automated testing environments
- Use `--isolated=true` to create a temporary Chrome profile

### FlatWrite Render
- Ensure `FLATWRITE_RENDER_API_KEY` environment variable is set to a creds.im key (`creds_live_…`) or the operator key
- Verify the render Worker at `https://flatwrite.creds.im/v1/render` is accessible
- Metred PDF tools additionally need `FLATWRITE_CREDS_KEY` on an account with wallet credit; insufficient balance returns `402 INSUFFICIENT_CREDITS`
