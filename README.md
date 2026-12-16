# Premiere Pro MCP Server + CEP Bridge

Control **Adobe Premiere Pro (2020–2026+)** on macOS and Windows using an **MCP Server + CEP WebSocket Bridge**. Instead of dozens of rigid single-purpose tools, this architecture exposes a dynamic `execute_script` tool so Antigravity can write and run arbitrary **ExtendScript (ES3)** and **QE DOM (`qe.*`)** code on the fly.

---

## Architecture

```
+--------------------+     stdio (JSON-RPC)     +---------------------------+
|   Antigravity /    | <======================> |   mcp-server/index.js     |
|   MCP Client       |                          |   (Node 20+, McpServer)   |
+--------------------+                          +-------------+-------------+
                                                              |
                                                 ws://127.0.0.1:8088
                                                              |
                                                +-------------v-------------+
                                                |  cep-extension/js/main.js |
                                                |  (Premiere CEP Panel)     |
                                                +-------------+-------------+
                                                              |
                                                 evalScript (URI-encoded)
                                                              |
                                                +-------------v-------------+
                                                | cep-extension/jsx/host.jsx|
                                                | (ES3 JSON + app.* + qe.*) |
                                                +---------------------------+
```

---

## Project Structure

- `mcp-server/`
  - `package.json` — Node.js 20+ dependencies (`@modelcontextprotocol/sdk`, `ws`, `zod`)
  - `index.js` — MCP stdio server + WebSocket bridge (`ws://127.0.0.1:8088`) exposing:
    - `verify_premiere_connection` — Verify Premiere Pro CEP connection, version, active project & sequence
    - `get_project_context` — Snapshot sequences, tracks, clips, effects, and root bins
    - `audit_sequence_technical` — One-call technical QC audit (specs, trailing audio/black tails, coverage gaps, disabled dropouts, Master limiter, high gain, BGM overlaps, A/V sync offsets, and offline/UNC media)
    - `capture_sequence_frames` — Render Program Monitor frames (JPEG/PNG, up to 24 per call) at timestamps or ranges as inline MCP images with black-frame detection
    - `extract_sequence_audio` — Export WAV/MP3 audio slices via Premiere's built-in presets with pure-Node Peak/RMS/Clipping/Dead-Air analysis & optional inline MCP audio
    - `get_sequence_captions_and_text` — Decode Essential Graphics `Source Text` strings, fonts, and timecodes directly from `.prproj` XML (no FCP XML modal popups) plus sequence markers
    - `analyze_youtube_retention` — YouTube Strategist audit (0–30s hook breakdown, minute-by-minute cuts/min, dead zones, pattern-interrupt density, CTA placement, caption coverage, BGM pacing)
    - `youtube_packaging_context` — Store/read Title, Thumbnail image (returned inline), Target Audience, Video Goal, and Strategist Notes alongside the project
    - `execute_script` — Run arbitrary Premiere ES3 ExtendScript & QE DOM (`qe.*`) code
  - `lib/prproj-captions.js` — `.prproj` gzipped XML, binary `Source Text` decoder, and full-sequence transcript builder
  - `lib/prproj-audit.js` — `.prproj` XML Master track limiter and A/V sync `InPoint` auditor
  - `lib/wav-analyzer.js` — Pure Node.js PCM WAV BS.1770-4 LUFS, channel balance, ceiling breach, and dead-air analyzer
- `cep-extension/`
  - `CSXS/manifest.xml` — CEP 9–12 compatible manifest (`PPRO [13.0,99.9]`, `--enable-nodejs`, `--mixed-context`)
  - `.debug` — Chrome DevTools remote debugging on port `8089`
  - `index.html`, `style.css` — Dark-mode Premiere-native status panel
  - `js/CSInterface.js` — Self-contained minimal `CSInterface` (`evalScript`)
  - `js/main.js` — Auto-reconnecting WebSocket client with exponential backoff & live log
  - `jsx/host.jsx` — ES3 `JSON.stringify`/`JSON.parse` polyfill and `__antigravityRunScript` wrapper
- `scripts/`
  - `install-mac.sh` — macOS `PlayerDebugMode` + symlink installer
  - `install-win.ps1` — Windows Registry `PlayerDebugMode` + junction/copy installer

---

## Quickstart

### 1. Install Node.js Dependencies
Requires **Node.js 20+**:
```bash
cd mcp-server
npm install
```

### 2. Deploy the CEP Extension
- **Windows (PowerShell):**
  ```powershell
  powershell -ExecutionPolicy Bypass -File .\scripts\install-win.ps1
  ```
- **macOS (Terminal):**
  ```bash
  chmod +x ./scripts/install-mac.sh
  ./scripts/install-mac.sh
  ```

### 3. Configure Antigravity (`mcp_config.json`)
Add the following entry to `~/.gemini/config/mcp_config.json` (replace the path with your actual absolute path to `mcp-server/index.js`):

```json
{
  "mcpServers": {
    "premiere-pro": {
      "command": "node",
      "args": [
        "/ABSOLUTE/PATH/TO/mcp-server/index.js"
      ],
      "env": {
        "PREMIERE_MCP_PORT": "8088"
      }
    }
  }
}
```

### 4. Open in Premiere Pro
1. Restart **Adobe Premiere Pro**.
2. Open **Window > Extensions > Antigravity Premiere Bridge**.
3. Verify the status dot turns **green** (`Connected (:8088)`).

---

## Troubleshooting

- **Extension does not appear under `Window > Extensions`**:
  - Ensure `PlayerDebugMode` is set to `1` for your Premiere Pro CEP version (`CSXS.9` through `CSXS.16`), then fully restart Premiere Pro.
  - Verify `com.antigravity.premiere.mcp` exists in:
    - Windows: `%APPDATA%\Adobe\CEP\extensions\com.antigravity.premiere.mcp`
    - macOS: `~/Library/Application Support/Adobe/CEP/extensions/com.antigravity.premiere.mcp`
- **Status dot stays red / `Retry in Xs`**:
  - Make sure your MCP client has started `mcp-server/index.js`, or test manually with `node mcp-server/index.js`.
  - Confirm port `8088` is not blocked or in use by another process.
- **Debugging the CEP Panel UI**:
  - Open `http://localhost:8089` in Chrome/Edge while the panel is open in Premiere Pro (configured via `.debug`).
- **`ExtendScript execution timed out` / Bridge busy**:
  - All ExtendScript execution is queued strictly FIFO (single-flight) on both the MCP server and CEP panel so parallel tool calls cannot wedge `evalScript`.
  - Check Premiere Pro for any open modal dialog (Save, Export, Missing Media, Preferences) blocking the main thread, or click **Reload** in the **Antigravity Premiere Bridge** panel header to reset the panel without restarting Premiere.
- **`JSON.stringify` or ES3 syntax errors**:
  - Premiere Pro ExtendScript uses **ES3** only: always use `var`, `function() {}`, and `for (var i = 0; ...)`—never `let`, `const`, or arrow functions.