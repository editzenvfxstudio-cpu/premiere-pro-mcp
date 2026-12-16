import crypto from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { WebSocketServer, WebSocket } from "ws";
import { z } from "zod";

const WS_HOST = "127.0.0.1";
const WS_PORT = Number.parseInt(process.env.PREMIERE_MCP_PORT || "8088", 10);

/** @type {WebSocket | null} */
let activeSocket = null;
let clientInfo = {
  connectedAt: null,
  hostVersion: null,
  panelVersion: null,
};

/** @type {Map<string, { resolve: Function, reject: Function, timer: NodeJS.Timeout, actionName: string }>} */
const pendingRequests = new Map();

function log(...args) {
  console.error("[premiere-mcp]", ...args);
}

/**
 * Start the local WebSocket server that the Premiere Pro CEP panel connects to.
 */
function startWebSocketServer() {
  const wss = new WebSocketServer({ host: WS_HOST, port: WS_PORT });

  wss.on("listening", () => {
    log(`WebSocket bridge listening on ws://${WS_HOST}:${WS_PORT}`);
  });

  wss.on("error", (err) => {
    log(`WebSocket server error:`, err.message);
  });

  wss.on("connection", (ws, req) => {
    const remote = req.socket?.remoteAddress || "unknown";
    log(`CEP panel connected from ${remote}`);

    if (activeSocket && activeSocket !== ws && activeSocket.readyState === WebSocket.OPEN) {
      log("Replacing previous CEP panel connection");
      try {
        activeSocket.close(1000, "Replaced by newer CEP panel connection");
      } catch {
        // Ignore close errors on stale socket
      }
    }

    activeSocket = ws;
    clientInfo = {
      connectedAt: new Date().toISOString(),
      hostVersion: null,
      panelVersion: null,
    };

    ws.on("message", (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString("utf8"));
      } catch (err) {
        log("Received invalid JSON from CEP panel:", err.message);
        return;
      }

      if (msg.type === "hello") {
        clientInfo.hostVersion = msg.hostVersion || null;
        clientInfo.panelVersion = msg.panelVersion || null;
        log(`CEP hello received (PPRO: ${clientInfo.hostVersion || "unknown"})`);
        return;
      }

      if (msg.type === "ping") {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "pong", ts: Date.now() }));
        }
        return;
      }

      if (msg.id && pendingRequests.has(msg.id)) {
        const pending = pendingRequests.get(msg.id);
        pendingRequests.delete(msg.id);
        clearTimeout(pending.timer);
        pending.resolve(msg);
      }
    });

    ws.on("close", (code, reason) => {
      log(`CEP panel disconnected (code=${code}, reason=${reason?.toString() || ""})`);
      if (activeSocket === ws) {
        activeSocket = null;
      }
      for (const [id, pending] of pendingRequests.entries()) {
        clearTimeout(pending.timer);
        pending.reject(
          new Error(`Premiere Pro CEP panel disconnected while running "${pending.actionName}".`)
        );
        pendingRequests.delete(id);
      }
    });

    ws.on("error", (err) => {
      log("CEP socket error:", err.message);
    });
  });

  return wss;
}

/**
 * Send an ExtendScript payload to the connected Premiere Pro CEP panel and await JSON result.
 */
function sendExtendScript({ code, actionName = "Antigravity Script", enableQE = false, timeoutMs = 30000 }) {
  if (!activeSocket || activeSocket.readyState !== WebSocket.OPEN) {
    return Promise.reject(
      new Error(
        `Premiere Pro CEP panel is not connected to ws://${WS_HOST}:${WS_PORT}. ` +
          `Open Adobe Premiere Pro, go to Window > Extensions > Antigravity Premiere Bridge, ` +
          `and verify the status indicator is green.`
      )
    );
  }

  const id = crypto.randomUUID();
  const payload = {
    id,
    type: "execute",
    code,
    actionName,
    enableQE: Boolean(enableQE),
    timeoutMs,
  };

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (pendingRequests.has(id)) {
        pendingRequests.delete(id);
        reject(
          new Error(
            `ExtendScript execution timed out after ${timeoutMs}ms for action "${actionName}".`
          )
        );
      }
    }, timeoutMs);

    pendingRequests.set(id, { resolve, reject, timer, actionName });

    try {
      activeSocket.send(JSON.stringify(payload));
    } catch (err) {
      pendingRequests.delete(id);
      clearTimeout(timer);
      reject(new Error(`Failed to send script to CEP panel: ${err.message}`));
    }
  });
}

function formatToolResult(data, isError = false) {
  return {
    content: [
      {
        type: "text",
        text: typeof data === "string" ? data : JSON.stringify(data, null, 2),
      },
    ],
    isError,
  };
}

const server = new McpServer({
  name: "premiere-pro-mcp",
  version: "1.0.0",
});

server.tool(
  "verify_premiere_connection",
  "Verify that the Adobe Premiere Pro CEP Bridge extension is connected to the local WebSocket server and responsive, returning Premiere Pro version, active project, and active sequence info.",
  {},
  async () => {
    const connected = Boolean(activeSocket && activeSocket.readyState === WebSocket.OPEN);
    if (!connected) {
      return formatToolResult(
        {
          connected: false,
          wsEndpoint: `ws://${WS_HOST}:${WS_PORT}`,
          message:
            "No Premiere Pro CEP panel connected. Open Premiere Pro -> Window > Extensions > Antigravity Premiere Bridge.",
        },
        true
      );
    }

    const pingScript = [
      "var proj = app.project;",
      "var seq = proj ? proj.activeSequence : null;",
      "return {",
      "  appName: app.appName || 'Premiere Pro',",
      "  appVersion: app.version || null,",
      "  appBuild: app.build || null,",
      "  projectOpen: Boolean(proj),",
      "  projectName: proj ? proj.name : null,",
      "  projectPath: proj ? proj.path : null,",
      "  activeSequenceName: seq ? seq.name : null,",
      "  activeSequenceId: seq ? seq.sequenceID : null",
      "};",
    ].join("\n");

    try {
      const response = await sendExtendScript({
        code: pingScript,
        actionName: "Verify Connection",
        enableQE: false,
        timeoutMs: 10000,
      });

      if (!response.ok) {
        return formatToolResult({ connected: true, clientInfo, ...response }, true);
      }

      return formatToolResult({
        connected: true,
        wsEndpoint: `ws://${WS_HOST}:${WS_PORT}`,
        clientInfo,
        premiere: response.result,
        durationMs: response.durationMs,
      });
    } catch (err) {
      return formatToolResult({ connected: false, error: err.message }, true);
    }
  }
);

server.tool(
  "get_project_context",
  "Retrieve a structured JSON snapshot of the currently open Premiere Pro project: project path, all sequences (resolution, track counts), active sequence tracks and clip summaries, and top-level project bins/items.",
  {},
  async () => {
    const contextScript = [
      "var TICKS_PER_SECOND = 254016000000;",
      "var proj = app.project;",
      "if (!proj) {",
      "  return { projectOpen: false, message: 'No project is currently open in Premiere Pro.' };",
      "}",
      "",
      "function summarizeTracks(tracks, kind) {",
      "  var out = [];",
      "  if (!tracks) return out;",
      "  for (var t = 0; t < tracks.numTracks; t++) {",
      "    var trk = tracks[t];",
      "    var clipsArr = [];",
      "    if (trk.clips) {",
      "      for (var c = 0; c < trk.clips.numItems; c++) {",
      "        var clip = trk.clips[c];",
      "        var compNames = [];",
      "        if (clip.components) {",
      "          for (var k = 0; k < clip.components.numItems; k++) {",
      "            compNames.push(clip.components[k].displayName);",
      "          }",
      "        }",
      "        clipsArr.push({",
      "          index: c,",
      "          name: clip.name,",
      "          mediaType: clip.mediaType || kind,",
      "          startSeconds: clip.start ? clip.start.seconds : null,",
      "          endSeconds: clip.end ? clip.end.seconds : null,",
      "          durationSeconds: clip.duration ? clip.duration.seconds : null,",
      "          components: compNames",
      "        });",
      "      }",
      "    }",
      "    out.push({",
      "      index: t,",
      "      name: trk.name,",
      "      isMuted: trk.isMuted ? trk.isMuted() : false,",
      "      isLocked: trk.isLocked ? trk.isLocked() : false,",
      "      clipCount: clipsArr.length,",
      "      clips: clipsArr",
      "    });",
      "  }",
      "  return out;",
      "}",
      "",
      "var seqList = [];",
      "if (proj.sequences) {",
      "  for (var s = 0; s < proj.sequences.numSequences; s++) {",
      "    var sq = proj.sequences[s];",
      "    seqList.push({",
      "      name: sq.name,",
      "      id: sq.sequenceID,",
      "      frameSizeHorizontal: sq.frameSizeHorizontal,",
      "      frameSizeVertical: sq.frameSizeVertical,",
      "      timebaseTicks: sq.timebase,",
      "      fpsApprox: sq.timebase ? Math.round((TICKS_PER_SECOND / Number(sq.timebase)) * 1000) / 1000 : null,",
      "      videoTrackCount: sq.videoTracks ? sq.videoTracks.numTracks : 0,",
      "      audioTrackCount: sq.audioTracks ? sq.audioTracks.numTracks : 0",
      "    });",
      "  }",
      "}",
      "",
      "var activeSummary = null;",
      "var activeSeq = proj.activeSequence;",
      "if (activeSeq) {",
      "  activeSummary = {",
      "    name: activeSeq.name,",
      "    id: activeSeq.sequenceID,",
      "    frameSizeHorizontal: activeSeq.frameSizeHorizontal,",
      "    frameSizeVertical: activeSeq.frameSizeVertical,",
      "    timebaseTicks: activeSeq.timebase,",
      "    videoTracks: summarizeTracks(activeSeq.videoTracks, 'Video'),",
      "    audioTracks: summarizeTracks(activeSeq.audioTracks, 'Audio')",
      "  };",
      "}",
      "",
      "var rootItems = [];",
      "if (proj.rootItem && proj.rootItem.children) {",
      "  for (var r = 0; r < proj.rootItem.children.numItems; r++) {",
      "    var item = proj.rootItem.children[r];",
      "    rootItems.push({",
      "      name: item.name,",
      "      type: item.type,",
      "      treePath: item.treePath || null,",
      "      childrenCount: item.children ? item.children.numItems : 0",
      "    });",
      "  }",
      "}",
      "",
      "return {",
      "  projectOpen: true,",
      "  project: {",
      "    name: proj.name,",
      "    path: proj.path,",
      "    sequenceCount: seqList.length",
      "  },",
      "  sequences: seqList,",
      "  activeSequence: activeSummary,",
      "  rootBinsAndItems: rootItems",
      "};",
    ].join("\n");

    try {
      const response = await sendExtendScript({
        code: contextScript,
        actionName: "Get Project Context",
        enableQE: false,
        timeoutMs: 20000,
      });

      if (!response.ok) {
        return formatToolResult(response, true);
      }

      return formatToolResult({
        durationMs: response.durationMs,
        context: response.result,
      });
    } catch (err) {
      return formatToolResult({ ok: false, error: err.message }, true);
    }
  }
);

const EXECUTE_SCRIPT_DESCRIPTION = [
  "Execute arbitrary ExtendScript (ES3) code inside Adobe Premiere Pro with full access to `app.*` and optionally `qe.*` (Quality Engineering) DOMs.",
  "",
  "PREMIERE EXTENDSCRIPT CHEAT SHEET (CRITICAL RULES):",
  "1. ES3 SYNTAX ONLY: Premiere Pro's ExtendScript engine runs ECMAScript 3.",
  "   - Use `var` ONLY (NO `let`, `const`, arrow functions `()=>{}`, template literals ``, destructuring, spread `...`, `Array.prototype.map/forEach/filter/includes`).",
  "   - Use classic `for (var i = 0; i < arr.length; i++)` or `for (var i = 0; i < col.numItems; i++)` loops.",
  "2. RETURN PLAIN DATA ONLY: Your code runs inside `function() { ... }()`. Always `return` plain JS objects, arrays, strings, numbers, or booleans.",
  "   - NEVER return raw native Premiere COM/ExtendScript objects (like `app.project.activeSequence` or a `TrackItem`) directly—extract their properties into a plain `{ ... }` object so `JSON.stringify` succeeds.",
  "3. STANDARD `app.*` DOM PATTERNS:",
  "   - Active sequence: `var seq = app.project.activeSequence;`",
  "   - Tracks: `seq.videoTracks` / `seq.audioTracks` (iterate `0` to `tracks.numTracks - 1`).",
  "   - Clips: `track.clips` (iterate `0` to `track.clips.numItems - 1`).",
  "   - Effects & Masks: `clip.components` (iterate `0` to `clip.components.numItems - 1`), check `comp.displayName` and `comp.properties[p]`.",
  "   - Ticks conversion: `254016000000` ticks per second (`time.seconds` gives seconds; `seconds * 254016000000` gives ticks).",
  "   - Markers: `seq.markers` (`createMarker(seconds)`, `getFirstMarker()`, `getNextMarker(m)`).",
  "4. QE DOM (`enable_qe: true`):",
  "   - Set `enable_qe: true` to initialize `qe` via `app.enableQE()`.",
  "   - Access `var qeSeq = qe.project.getActiveSequence();` for undocumented QE methods (e.g., `addVideoEffect`, `razor`, `export`, track item manipulation).",
].join("\n");

server.tool(
  "execute_script",
  EXECUTE_SCRIPT_DESCRIPTION,
  {
    code: z
      .string()
      .min(1)
      .describe(
        "ExtendScript (ES3) function body to execute inside `function() { ... }()`. Must use `var`, `function(){}`, and classic `for` loops. Use `return <plainValue>;` to return results."
      ),
    action_name: z
      .string()
      .default("Antigravity Script")
      .describe("Short human-readable label logged in the Premiere Pro CEP panel."),
    enable_qe: z
      .boolean()
      .default(false)
      .describe(
        "Set true to call `app.enableQE()` before execution so the undocumented `qe` DOM is available."
      ),
    timeout_ms: z
      .number()
      .int()
      .min(500)
      .max(600000)
      .default(30000)
      .describe("Execution timeout in milliseconds (default 30000ms; increase for long renders/exports)."),
  },
  async ({ code, action_name, enable_qe, timeout_ms }) => {
    try {
      const response = await sendExtendScript({
        code,
        actionName: action_name,
        enableQE: enable_qe,
        timeoutMs: timeout_ms,
      });

      if (!response.ok) {
        return formatToolResult(response, true);
      }

      return formatToolResult(response);
    } catch (err) {
      return formatToolResult({ ok: false, error: err.message }, true);
    }
  }
);

async function main() {
  startWebSocketServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  log("MCP stdio transport connected and ready");
}

main().catch((err) => {
  log("Fatal startup error:", err);
  process.exit(1);
});
