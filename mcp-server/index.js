import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { WebSocketServer, WebSocket } from "ws";
import { z } from "zod";
import { extractSequenceTextFromPrproj, formatTimecode } from "./lib/prproj-captions.js";
import { auditPrprojTechnical } from "./lib/prproj-audit.js";
import { analyzeWavFile } from "./lib/wav-analyzer.js";

const WS_HOST = "127.0.0.1";
const WS_PORT = Number.parseInt(process.env.PREMIERE_MCP_PORT || "8088", 10);
const WS_HEARTBEAT_INTERVAL_MS = 15000;
const PROBE_TIMEOUT_MS = 2000;
const TICKS_PER_SECOND = 254016000000;
const MAX_INLINE_AUDIO_BYTES = 10 * 1024 * 1024; // 10 MB safety cap for base64 MCP audio blocks
const MAX_INLINE_IMAGE_TOTAL_BYTES = 8 * 1024 * 1024; // 8 MB raw (~10.7 MB base64) safety cap so stdio JSON-RPC frames never overflow

/** @type {WebSocket | null} */
let activeSocket = null;
/** @type {WebSocketServer | null} */
let wssServer = null;
let wsServerError = null;
let clientInfo = {
  connectedAt: null,
  hostVersion: null,
  panelVersion: null,
};

/**
 * FIFO queue + single in-flight slot so Premiere Pro's single-threaded ExtendScript
 * engine never receives concurrent `evalScript` calls.
 */
const scriptQueue = [];
/** @type {{ id: string, payload: object, resolve: Function, reject: Function, timer: NodeJS.Timeout | null, actionName: string, timeoutMs: number, socket: WebSocket | null } | null} */
let inFlightRequest = null;

/** @type {Map<string, { resolve: Function, timer: NodeJS.Timeout }>} */
const pendingProbes = new Map();

function log(...args) {
  console.error("[premiere-mcp]", ...args);
}

function rejectQueuedAndInFlight(reason) {
  if (inFlightRequest) {
    if (inFlightRequest.timer) clearTimeout(inFlightRequest.timer);
    const req = inFlightRequest;
    inFlightRequest = null;
    req.reject(new Error(`${reason} while running "${req.actionName}".`));
  }
  while (scriptQueue.length > 0) {
    const queued = scriptQueue.shift();
    queued.reject(new Error(`${reason} while "${queued.actionName}" was queued.`));
  }
  for (const [id, probe] of pendingProbes.entries()) {
    clearTimeout(probe.timer);
    pendingProbes.delete(id);
    probe.resolve(null);
  }
}

function pumpScriptQueue() {
  if (inFlightRequest || scriptQueue.length === 0) {
    return;
  }

  if (!activeSocket || activeSocket.readyState !== WebSocket.OPEN) {
    rejectQueuedAndInFlight("Premiere Pro CEP panel is not connected");
    return;
  }

  const job = scriptQueue.shift();
  const sock = activeSocket;
  inFlightRequest = { ...job, socket: sock, timer: null };

  // Start execution timeout only once this job actually leaves the queue
  inFlightRequest.timer = setTimeout(() => {
    if (!inFlightRequest || inFlightRequest.id !== job.id) {
      return;
    }
    const timedOut = inFlightRequest;
    inFlightRequest = null;

    if (sock && sock.readyState === WebSocket.OPEN) {
      try {
        sock.send(JSON.stringify({ type: "cancel", id: job.id }));
      } catch {
        // Ignore cancel send error
      }
    }

    timedOut.reject(
      new Error(
        `ExtendScript execution timed out after ${job.timeoutMs}ms for action "${job.actionName}".`
      )
    );

    // Next item (if any) will wait safely inside CEP's single-flight queue until host is free
    pumpScriptQueue();
  }, job.timeoutMs);

  try {
    sock.send(JSON.stringify(job.payload));
  } catch (err) {
    const failed = inFlightRequest;
    inFlightRequest = null;
    if (failed?.timer) clearTimeout(failed.timer);
    failed.reject(new Error(`Failed to send script to CEP panel: ${err.message}`));
    pumpScriptQueue();
  }
}

/**
 * Start the local WebSocket server that the Premiere Pro CEP panel connects to.
 */
function startWebSocketServer() {
  const wss = new WebSocketServer({ host: WS_HOST, port: WS_PORT });
  wssServer = wss;

  wss.on("listening", () => {
    wsServerError = null;
    log(`WebSocket bridge listening on ws://${WS_HOST}:${WS_PORT}`);
  });

  wss.on("error", (err) => {
    wsServerError = err.message;
    log(`WebSocket server error:`, err.message);
  });

  const heartbeatInterval = setInterval(() => {
    for (const client of wss.clients) {
      if (client.isAlive === false) {
        log("Terminating unresponsive CEP socket after missed heartbeat");
        client.terminate();
        continue;
      }
      client.isAlive = false;
      try {
        client.ping();
      } catch {
        // Ignore ping errors on closing sockets
      }
    }
  }, WS_HEARTBEAT_INTERVAL_MS);
  heartbeatInterval.unref?.();

  wss.on("close", () => {
    clearInterval(heartbeatInterval);
  });

  wss.on("connection", (ws, req) => {
    const remote = req.socket?.remoteAddress || "unknown";
    log(`CEP panel connected from ${remote}`);

    ws.isAlive = true;
    ws.on("pong", () => {
      ws.isAlive = true;
    });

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
      ws.isAlive = true;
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
        log(`CEP hello received (PPRO: ${clientInfo.hostVersion || "unknown"}, panel: ${clientInfo.panelVersion || "unknown"})`);
        return;
      }

      if (msg.type === "ping") {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "pong", ts: Date.now() }));
        }
        return;
      }

      if (msg.type === "probe_result" && msg.id && pendingProbes.has(msg.id)) {
        const probe = pendingProbes.get(msg.id);
        pendingProbes.delete(msg.id);
        clearTimeout(probe.timer);
        probe.resolve(msg);
        return;
      }

      if (msg.id && inFlightRequest && inFlightRequest.id === msg.id) {
        const current = inFlightRequest;
        inFlightRequest = null;
        if (current.timer) clearTimeout(current.timer);
        current.resolve(msg);
        pumpScriptQueue();
      }
    });

    ws.on("close", (code, reason) => {
      log(`CEP panel disconnected (code=${code}, reason=${reason?.toString() || ""})`);
      // Guard against a superseded socket's late close event aborting the new socket's work
      if (activeSocket !== ws) {
        return;
      }
      activeSocket = null;
      rejectQueuedAndInFlight("Premiere Pro CEP panel disconnected");
    });

    ws.on("error", (err) => {
      log("CEP socket error:", err.message);
    });
  });

  return wss;
}

/**
 * Non-blocking JS-only probe to inspect CEP panel liveness & queue/busy state
 * without touching Premiere Pro's ExtendScript thread.
 */
function probePanelStatus(timeoutMs = PROBE_TIMEOUT_MS) {
  if (!activeSocket || activeSocket.readyState !== WebSocket.OPEN) {
    return Promise.resolve(null);
  }
  const id = crypto.randomUUID();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      if (pendingProbes.has(id)) {
        pendingProbes.delete(id);
        resolve(null);
      }
    }, timeoutMs);
    pendingProbes.set(id, { resolve, timer });
    try {
      activeSocket.send(JSON.stringify({ id, type: "probe" }));
    } catch {
      pendingProbes.delete(id);
      clearTimeout(timer);
      resolve(null);
    }
  });
}

/**
 * Queue and run an ExtendScript payload sequentially against Premiere Pro's CEP panel.
 */
function sendExtendScript({
  code,
  actionName = "Antigravity Script",
  enableQE = false,
  useUndoGroup = false,
  timeoutMs = 30000,
}) {
  if (!activeSocket || activeSocket.readyState !== WebSocket.OPEN) {
    const bindHint = wsServerError
      ? ` WebSocket bind error on :${WS_PORT}: ${wsServerError} (check for another running premiere-pro-mcp node process).`
      : "";
    return Promise.reject(
      new Error(
        `Premiere Pro CEP panel is not connected to ws://${WS_HOST}:${WS_PORT}.${bindHint} ` +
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
    useUndoGroup: Boolean(useUndoGroup),
    timeoutMs,
  };

  return new Promise((resolve, reject) => {
    scriptQueue.push({
      id,
      payload,
      resolve,
      reject,
      actionName,
      timeoutMs,
      enqueuedAt: Date.now(),
    });
    pumpScriptQueue();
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

/**
 * Find Premiere Pro's built-in `.epr` audio preset dynamically across Windows and macOS.
 */
function findAudioPreset(appPath, format) {
  const candidates = [
    path.join(appPath, "MediaIO", "systempresets"),
    path.join(path.dirname(appPath), "MediaIO", "systempresets"),
    path.join(appPath, "Contents", "MediaIO", "systempresets"),
    path.resolve(appPath, "..", "..", "MediaIO", "systempresets"),
  ];

  const presetsRoot = candidates.find((p) => fs.existsSync(p));
  if (!presetsRoot) return null;

  const preferred =
    format === "mp3"
      ? /^MP3 192kbps High Quality\.epr$/i
      : /^Waveform Audio 48kHz 16-bit\.epr$/i;
  const fallback = format === "mp3" ? /mp3.*\.epr$/i : /waveform.*\.epr$/i;

  let fallbackMatch = null;
  function walk(dir) {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        const hit = walk(full);
        if (hit) return hit;
      } else if (entry.isFile()) {
        if (preferred.test(entry.name)) return full;
        if (!fallbackMatch && fallback.test(entry.name)) fallbackMatch = full;
      }
    }
    return null;
  }

  return walk(presetsRoot) || fallbackMatch;
}

async function waitForFileNonEmpty(filePath, maxWaitMs = 2500) {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) {
      const stat = fs.statSync(filePath);
      if (stat.size > 0) return stat.size;
    }
    await new Promise((r) => setTimeout(r, 75));
  }
  return fs.existsSync(filePath) ? fs.statSync(filePath).size : 0;
}

function escapeExtendScriptString(str) {
  return str.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\r/g, "\\r").replace(/\n/g, "\\n");
}

function getMimeTypeFromPath(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".png") return "image/png";
  if (ext === ".webp") return "image/webp";
  return "image/jpeg";
}

function getPackagingSidecarPath(projectPath) {
  if (projectPath && fs.existsSync(path.dirname(projectPath))) {
    return path.join(path.dirname(projectPath), ".antigravity-youtube-context.json");
  }
  return path.join(os.tmpdir(), "premiere-pro-mcp-youtube-context.json");
}

const server = new McpServer({
  name: "premiere-pro-mcp",
  version: "1.2.1",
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
          wsServerError,
          message: wsServerError
            ? `WebSocket bridge failed on ws://${WS_HOST}:${WS_PORT}: ${wsServerError}. Close any stale premiere-pro-mcp process and restart.`
            : "No Premiere Pro CEP panel connected. Open Premiere Pro -> Window > Extensions > Antigravity Premiere Bridge.",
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
        useUndoGroup: false,
        timeoutMs: 25000,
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
      const probe = await probePanelStatus(PROBE_TIMEOUT_MS);
      return formatToolResult(
        {
          connected: false,
          error: err.message,
          panelDiagnostics: probe || { panelResponsive: false },
          hint: probe
            ? probe.busy
              ? `CEP panel is alive, but Premiere's ExtendScript thread is blocked by "${probe.currentAction}" (${Math.round((probe.currentElapsedMs || 0) / 1000)}s). Check Premiere Pro for an open modal dialog or click 'Reload' in the Antigravity Bridge panel.`
              : "CEP panel JS is alive, but ExtendScript did not answer in time. Check Premiere Pro for an open modal/Save/Export dialog, or click 'Reload' in the Antigravity Bridge panel."
            : "CEP panel did not answer JS probe — reload or reopen Window > Extensions > Antigravity Premiere Bridge.",
        },
        true
      );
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
        useUndoGroup: false,
        timeoutMs: 30000,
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

server.tool(
  "capture_sequence_frames",
  "Capture rendered Program Monitor frames from the active Premiere Pro sequence at specific timestamps or across a time range, returning both file paths and actual inline images so the AI can visually inspect framing, gameplay, expressions, captions, and hook quality.",
  {
    timestamps: z
      .array(z.number().min(0))
      .max(24)
      .optional()
      .describe("Explicit timestamps in seconds to capture (max 24 per call)."),
    start_seconds: z
      .number()
      .min(0)
      .optional()
      .describe("Range start in seconds when `timestamps` is omitted (default 0)."),
    end_seconds: z
      .number()
      .min(0)
      .optional()
      .describe("Range end in seconds when `timestamps` is omitted (default min(start + 30, seqEnd))."),
    count: z
      .number()
      .int()
      .min(1)
      .max(24)
      .default(6)
      .describe("Number of evenly spaced frames across [start_seconds, end_seconds] (default 6, max 24)."),
    format: z
      .enum(["jpeg", "png"])
      .default("jpeg")
      .describe("Image format (`jpeg` is fast and compact for vision; `png` is lossless)."),
    include_images: z
      .boolean()
      .default(true)
      .describe("Include base64 MCP image content blocks directly in the tool response."),
    save_dir: z
      .string()
      .optional()
      .describe("Optional directory to save captured frames (defaults to OS temp folder)."),
  },
  async ({ timestamps, start_seconds, end_seconds, count, format, include_images, save_dir }) => {
    try {
      const outDir = save_dir || path.join(os.tmpdir(), "premiere-pro-mcp", "frames");
      fs.mkdirSync(outDir, { recursive: true });

      const batchId = crypto.randomUUID().slice(0, 8);
      const ext = format === "png" ? "png" : "jpg";

      const metaResp = await sendExtendScript({
        code: [
          "var seq = app.project ? app.project.activeSequence : null;",
          "if (!seq) return { error: 'No active sequence open in Premiere Pro.' };",
          "var TICKS = 254016000000;",
          "return {",
          "  name: seq.name,",
          "  endSeconds: Number(seq.end) / TICKS,",
          "  fps: seq.timebase ? Math.round((TICKS / Number(seq.timebase)) * 1000) / 1000 : 60",
          "};",
        ].join("\n"),
        actionName: "Read Sequence Duration",
        enableQE: false,
        useUndoGroup: false,
        timeoutMs: 20000,
      });

      if (!metaResp.ok || metaResp.result?.error) {
        return formatToolResult(metaResp.result || metaResp, true);
      }

      const seqEnd = Math.max(0, metaResp.result.endSeconds || 0);
      const fps = metaResp.result.fps || 60;
      const maxValidSec = Math.max(0, seqEnd - 1 / fps);

      let targetTimes = [];
      if (timestamps && timestamps.length > 0) {
        targetTimes = timestamps.map((t) => Math.min(Math.max(0, t), maxValidSec));
      } else {
        const s = Math.min(Math.max(0, start_seconds ?? 0), maxValidSec);
        const e = Math.min(
          Math.max(s, end_seconds ?? Math.min(s + 30, maxValidSec)),
          maxValidSec
        );
        if (count === 1 || Math.abs(e - s) < 0.001) {
          targetTimes = [s];
        } else {
          for (let i = 0; i < count; i++) {
            targetTimes.push(s + ((e - s) * i) / (count - 1));
          }
        }
      }

      const jobs = targetTimes.map((sec, idx) => {
        const basePath = path.join(outDir, `frame_${batchId}_${idx}`);
        return {
          seconds: Math.round(sec * 1000) / 1000,
          ticks: String(Math.round(sec * TICKS_PER_SECOND)),
          basePath,
          expectedFile: `${basePath}.${ext}`,
        };
      });

      const captureScript = [
        "var seq = app.project.activeSequence;",
        "var qeSeq = (typeof qe !== 'undefined' && qe && qe.project) ? qe.project.getActiveSequence() : null;",
        "if (!qeSeq) return { error: 'QE active sequence unavailable. Ensure sequence is focused in Premiere Pro.' };",
        "var savedPos = seq.getPlayerPosition();",
        "var jobs = " + JSON.stringify(jobs) + ";",
        "var fmt = '" + format + "';",
        "var results = [];",
        "for (var i = 0; i < jobs.length; i++) {",
        "  var job = jobs[i];",
        "  seq.setPlayerPosition(job.ticks);",
        "  var tc = qeSeq.CTI ? qeSeq.CTI.timecode : '';",
        "  var ok = false;",
        "  try {",
        "    if (fmt === 'png') ok = qeSeq.exportFramePNG(tc, job.basePath);",
        "    else ok = qeSeq.exportFrameJPEG(tc, job.basePath);",
        "  } catch (e) {",
        "    results.push({ seconds: job.seconds, timecode: tc, ok: false, error: String(e) });",
        "    continue;",
        "  }",
        "  results.push({ seconds: job.seconds, timecode: tc, ok: Boolean(ok), expectedFile: job.expectedFile, basePath: job.basePath });",
        "}",
        "try { if (savedPos && savedPos.ticks) seq.setPlayerPosition(savedPos.ticks); } catch (_restoreErr) {}",
        "return results;",
      ].join("\n");

      const capResp = await sendExtendScript({
        code: captureScript,
        actionName: `Capture ${jobs.length} Sequence Frame(s)`,
        enableQE: true,
        useUndoGroup: false,
        timeoutMs: 90000,
      });

      if (!capResp.ok || capResp.result?.error) {
        return formatToolResult(capResp.result || capResp, true);
      }

      const captured = [];
      const contentBlocks = [];
      let inlineBytesUsed = 0;
      let inlineImagesIncluded = 0;
      let inlineImagesSkipped = 0;

      for (const item of capResp.result || []) {
        let actualFile = item.expectedFile;
        let size = await waitForFileNonEmpty(actualFile, 2500);
        if (size === 0 && fs.existsSync(item.basePath)) {
          actualFile = item.basePath;
          size = fs.statSync(actualFile).size;
        }

        const ok = Boolean(item.ok && size > 0);
        let inlineIncluded = false;
        let inlineSkippedReason = null;

        if (include_images && ok) {
          if (inlineBytesUsed + size <= MAX_INLINE_IMAGE_TOTAL_BYTES) {
            const b64 = fs.readFileSync(actualFile).toString("base64");
            contentBlocks.push({
              type: "image",
              data: b64,
              mimeType: format === "png" ? "image/png" : "image/jpeg",
            });
            inlineBytesUsed += size;
            inlineIncluded = true;
            inlineImagesIncluded++;
          } else {
            inlineImagesSkipped++;
            inlineSkippedReason = `Inline image budget (${Math.round(MAX_INLINE_IMAGE_TOTAL_BYTES / (1024 * 1024))} MB) exceeded; inspect filePath on disk or use fewer frames / jpeg format.`;
          }
        }

        const entry = {
          seconds: item.seconds,
          timecode: item.timecode || formatTimecode(item.seconds, fps),
          filePath: size > 0 ? actualFile : null,
          bytes: size,
          isLikelyBlackFrame: Boolean(ok && size < 25000),
          ok,
          inlineIncluded,
          ...(inlineSkippedReason ? { inlineSkippedReason } : {}),
          error: item.error || (size === 0 ? "Exported frame file was not created or empty." : null),
        };
        captured.push(entry);
      }

      const summary = {
        sequenceName: metaResp.result.name,
        format,
        frameCount: captured.length,
        inlineImagesIncluded,
        inlineImagesSkipped,
        inlineBytesUsed,
        inlineBudgetBytes: MAX_INLINE_IMAGE_TOTAL_BYTES,
        captured,
      };

      return {
        content: [
          { type: "text", text: JSON.stringify(summary, null, 2) },
          ...contentBlocks,
        ],
      };
    } catch (err) {
      return formatToolResult({ ok: false, error: err.message }, true);
    }
  }
);

server.tool(
  "extract_sequence_audio",
  "Export a mixed audio slice (or full mix) from the active Premiere Pro sequence using Premiere's built-in WAV/MP3 presets, compute exact loudness/clipping/dead-air silence metrics in pure Node.js, and optionally return inline MCP audio.",
  {
    start_seconds: z
      .number()
      .min(0)
      .default(0)
      .describe("Start time in seconds (default 0)."),
    end_seconds: z
      .number()
      .min(0)
      .optional()
      .describe("End time in seconds (defaults to min(start_seconds + 60, sequenceEnd))."),
    full_sequence: z
      .boolean()
      .default(false)
      .describe("Export the entire sequence from 0 to sequenceEnd (overrides start_seconds/end_seconds)."),
    format: z
      .enum(["wav", "mp3"])
      .default("wav")
      .describe("Audio format (`wav` enables full LUFS/Peak/RMS/Clipping/Dead-Air signal analysis; `mp3` is compact)."),
    include_audio: z
      .boolean()
      .default(false)
      .describe("If true and file size <= 10 MB, attach an MCP `audio` content block alongside the metrics."),
    silence_threshold_db: z
      .number()
      .max(0)
      .default(-45)
      .describe("RMS dBFS threshold below which audio counts as silence/dead air (default -45 dBFS)."),
    min_silence_seconds: z
      .number()
      .min(0.2)
      .default(1.0)
      .describe("Minimum consecutive silence duration in seconds to report as dead air (default 1.0s)."),
    save_path: z
      .string()
      .optional()
      .describe("Optional output path for the exported audio file."),
  },
  async ({
    start_seconds,
    end_seconds,
    full_sequence,
    format,
    include_audio,
    silence_threshold_db,
    min_silence_seconds,
    save_path,
  }) => {
    try {
      const infoResp = await sendExtendScript({
        code: [
          "var seq = app.project ? app.project.activeSequence : null;",
          "if (!seq) return { error: 'No active sequence open in Premiere Pro.' };",
          "var TICKS = 254016000000;",
          "var lastVideoEnd = 0;",
          "for (var v = 0; v < seq.videoTracks.numTracks; v++) {",
          "  var vt = seq.videoTracks[v];",
          "  if (vt.isMuted()) continue;",
          "  for (var c = vt.clips.numItems - 1; c >= 0; c--) {",
          "    if (!vt.clips[c].disabled) {",
          "      var en = vt.clips[c].end.seconds;",
          "      if (en > lastVideoEnd) lastVideoEnd = en;",
          "      break;",
          "    }",
          "  }",
          "}",
          "return {",
          "  appPath: app.path,",
          "  seqName: seq.name,",
          "  endSeconds: Number(seq.end) / TICKS,",
          "  lastVideoEndSeconds: Math.round(lastVideoEnd * 1000) / 1000",
          "};",
        ].join("\n"),
        actionName: "Inspect Audio Export Context",
        enableQE: false,
        useUndoGroup: false,
        timeoutMs: 25000,
      });

      if (!infoResp.ok || infoResp.result?.error) {
        return formatToolResult(infoResp.result || infoResp, true);
      }

      const { appPath, seqName, endSeconds: seqEnd, lastVideoEndSeconds } = infoResp.result;
      const presetPath = findAudioPreset(appPath, format);
      if (!presetPath) {
        return formatToolResult(
          {
            ok: false,
            error: `Could not locate a built-in Premiere ${format.toUpperCase()} preset under "${appPath}".`,
          },
          true
        );
      }

      const clampedStart = full_sequence ? 0 : Math.min(Math.max(0, start_seconds), seqEnd);
      const clampedEnd = full_sequence
        ? seqEnd
        : Math.min(
            Math.max(clampedStart + 0.1, end_seconds ?? Math.min(clampedStart + 60, seqEnd)),
            seqEnd
          );

      const outDir = path.join(os.tmpdir(), "premiere-pro-mcp", "audio");
      fs.mkdirSync(outDir, { recursive: true });
      const outPath =
        save_path || path.join(outDir, `audio_${crypto.randomUUID().slice(0, 8)}.${format}`);
      if (fs.existsSync(outPath)) fs.unlinkSync(outPath);

      const exportScript = [
        "var seq = app.project.activeSequence;",
        "var savedIn = seq.getInPoint();",
        "var savedOut = seq.getOutPoint();",
        "var res = null;",
        "try {",
        "  seq.setInPoint(" + clampedStart + ");",
        "  seq.setOutPoint(" + clampedEnd + ");",
        '  res = seq.exportAsMediaDirect("' +
          escapeExtendScriptString(outPath) +
          '", "' +
          escapeExtendScriptString(presetPath) +
          '", app.encoder.ENCODE_IN_TO_OUT);',
        "} finally {",
        "  try {",
        "    if (Number(savedIn) < 0) seq.setInPoint(-400000); else seq.setInPoint(Number(savedIn));",
        "    if (Number(savedOut) < 0) seq.setOutPoint(-400000); else seq.setOutPoint(Number(savedOut));",
        "  } catch (_restoreInOutErr) {}",
        "}",
        "return { exportResult: res };",
      ].join("\n");

      const expResp = await sendExtendScript({
        code: exportScript,
        actionName: `Export ${format.toUpperCase()} Audio Slice`,
        enableQE: false,
        useUndoGroup: false,
        timeoutMs: 300000,
      });

      if (!expResp.ok) {
        return formatToolResult(expResp, true);
      }

      const fileSize = await waitForFileNonEmpty(outPath, 3000);
      if (fileSize === 0) {
        return formatToolResult(
          {
            ok: false,
            error: "Audio export completed without creating a non-empty file.",
            exportResult: expResp.result?.exportResult,
            outPath,
          },
          true
        );
      }

      let analysis = null;
      if (format === "wav") {
        analysis = analyzeWavFile(outPath, {
          offsetSeconds: clampedStart,
          silenceThresholdDb: silence_threshold_db,
          minSilenceSeconds: min_silence_seconds,
          windowSeconds: 1.0,
        });
      }

      const trailingAudioSeconds =
        seqEnd - lastVideoEndSeconds > 0.02
          ? Math.round((seqEnd - lastVideoEndSeconds) * 1000) / 1000
          : 0;

      const payload = {
        sequenceName: seqName,
        format,
        presetUsed: path.basename(presetPath),
        rangeSeconds: { start: clampedStart, end: clampedEnd, duration: Math.round((clampedEnd - clampedStart) * 1000) / 1000 },
        lastVideoEndSeconds,
        trailingAudioSeconds,
        filePath: outPath,
        bytes: fileSize,
        exportResult: expResp.result?.exportResult,
        analysis,
      };

      const content = [{ type: "text", text: JSON.stringify(payload, null, 2) }];
      if (include_audio) {
        if (fileSize <= MAX_INLINE_AUDIO_BYTES) {
          content.push({
            type: "audio",
            data: fs.readFileSync(outPath).toString("base64"),
            mimeType: format === "wav" ? "audio/wav" : "audio/mpeg",
          });
        } else {
          payload.inlineAudioSkipped = `File size (${fileSize} bytes) exceeds 10 MB inline cap; read directly from filePath.`;
          content[0].text = JSON.stringify(payload, null, 2);
        }
      }

      return { content };
    } catch (err) {
      return formatToolResult({ ok: false, error: err.message }, true);
    }
  }
);

server.tool(
  "get_sequence_captions_and_text",
  "Decode readable Essential Graphics `Source Text` strings, fonts, timecodes, and enabled/disabled state directly from the `.prproj` file (without triggering FCP XML Translation Report dialogs), plus sequence markers.",
  {
    sequence_id: z
      .string()
      .optional()
      .describe("Target sequence GUID (defaults to the active sequence)."),
    include_disabled: z
      .boolean()
      .default(true)
      .describe("Include disabled/muted Graphic text clips (default true)."),
    start_seconds: z
      .number()
      .min(0)
      .optional()
      .describe("Optional start filter in seconds."),
    end_seconds: z
      .number()
      .min(0)
      .optional()
      .describe("Optional end filter in seconds."),
    save_first: z
      .boolean()
      .default(false)
      .describe("Set true to save the Premiere project before reading `.prproj` from disk so recent unsaved text edits are included."),
    include_items: z
      .boolean()
      .default(true)
      .describe("Include individual timed caption items (up to `limit`). Set false to return only the full minute-by-minute story transcript and disabled ranges."),
    limit: z
      .number()
      .int()
      .min(1)
      .max(3000)
      .default(500)
      .describe("Maximum number of individual decoded text items to return (default 500). Note: `transcriptByMinute` always covers 100% of the sequence."),
  },
  async ({ sequence_id, include_disabled, save_first, include_items, start_seconds, end_seconds, limit }) => {
    try {
      const ctxResp = await sendExtendScript({
        code: [
          "var proj = app.project;",
          "if (!proj) return { error: 'No project open in Premiere Pro.' };",
          "if (" + (save_first ? "true" : "false") + ") { try { proj.save(); } catch (_e) {} }",
          "var targetSeq = proj.activeSequence;",
          "var wantedId = " + (sequence_id ? JSON.stringify(sequence_id) : "null") + ";",
          "if (wantedId && proj.sequences) {",
          "  for (var s = 0; s < proj.sequences.numSequences; s++) {",
          "    if (proj.sequences[s].sequenceID === wantedId) { targetSeq = proj.sequences[s]; break; }",
          "  }",
          "}",
          "if (!targetSeq) return { error: 'Target sequence not found.' };",
          "var TICKS = 254016000000;",
          "var markers = [];",
          "try {",
          "  var m = targetSeq.markers.getFirstMarker();",
          "  while (m) {",
          "    markers.push({ name: m.name, comments: m.comments, startSeconds: m.start.seconds, endSeconds: m.end.seconds, type: m.type });",
          "    m = targetSeq.markers.getNextMarker(m);",
          "  }",
          "} catch (_mErr) {}",
          "return {",
          "  projectPath: proj.path,",
          "  sequenceName: targetSeq.name,",
          "  sequenceId: targetSeq.sequenceID,",
          "  fps: targetSeq.timebase ? Math.round((TICKS / Number(targetSeq.timebase)) * 1000) / 1000 : 60,",
          "  markers: markers",
          "};",
        ].join("\n"),
        actionName: "Read Sequence Text Metadata",
        enableQE: false,
        useUndoGroup: false,
        timeoutMs: save_first ? 45000 : 25000,
      });

      if (!ctxResp.ok || ctxResp.result?.error) {
        return formatToolResult(ctxResp.result || ctxResp, true);
      }

      const { projectPath, sequenceName, sequenceId, fps, markers } = ctxResp.result;
      if (!projectPath || !fs.existsSync(projectPath)) {
        return formatToolResult(
          {
            ok: false,
            error: `Project file "${projectPath}" could not be read from disk. Save the project first.`,
          },
          true
        );
      }

      const extracted = extractSequenceTextFromPrproj({
        prprojPath: projectPath,
        sequenceId,
        fps,
        includeDisabled: include_disabled,
        includeItems: include_items,
        limit,
        startSeconds: start_seconds ?? null,
        endSeconds: end_seconds ?? null,
      });

      const enabledItems = extracted.items.filter((i) => i.enabled);
      const disabledItems = extracted.items.filter((i) => !i.enabled);

      return formatToolResult({
        sequenceName,
        sequenceId,
        fps,
        totalGraphicTextFound: extracted.totalFound,
        enabledTotal: extracted.enabledTotal,
        disabledTotal: extracted.disabledTotal,
        returnedCount: extracted.items.length,
        enabledCountInReturned: enabledItems.length,
        disabledCountInReturned: disabledItems.length,
        tracksScanned: extracted.tracksScanned,
        markers,
        transcriptByMinute: extracted.transcriptByMinute,
        disabledRanges: extracted.disabledRanges,
        items: extracted.items,
      });
    } catch (err) {
      return formatToolResult({ ok: false, error: err.message }, true);
    }
  }
);

server.tool(
  "analyze_youtube_retention",
  "Run a YouTube Strategist pacing and retention audit on the active sequence (or target sequence_id): 0-30s hook breakdown, minute-by-minute cuts/min, dead zones, pattern-interrupt density, CTA placement, caption coverage, and BGM pacing.",
  {
    sequence_id: z
      .string()
      .optional()
      .describe("Target sequence GUID (defaults to active sequence)."),
    hook_seconds: z
      .number()
      .min(5)
      .max(120)
      .default(30)
      .describe("Hook window duration in seconds (default 30s)."),
    dead_zone_threshold_seconds: z
      .number()
      .min(3)
      .max(60)
      .default(8)
      .describe("Minimum uncut/uninterrupted duration in seconds to flag as a retention dead zone (default 8s)."),
  },
  async ({ sequence_id, hook_seconds, dead_zone_threshold_seconds }) => {
    const retentionScript = [
      "var proj = app.project;",
      "if (!proj) return { error: 'No project open in Premiere Pro.' };",
      "var seq = proj.activeSequence;",
      "var wantedId = " + (sequence_id ? JSON.stringify(sequence_id) : "null") + ";",
      "if (wantedId && proj.sequences) {",
      "  for (var s = 0; s < proj.sequences.numSequences; s++) {",
      "    if (proj.sequences[s].sequenceID === wantedId) { seq = proj.sequences[s]; break; }",
      "  }",
      "}",
      "if (!seq) return { error: 'Target sequence not found.' };",
      "var TICKS = 254016000000;",
      "var fps = seq.timebase ? Math.round((TICKS / Number(seq.timebase)) * 1000) / 1000 : 60;",
      "var hookWindow = " + hook_seconds + ";",
      "var deadThresh = " + dead_zone_threshold_seconds + ";",
      "var seqEnd = Number(seq.end) / TICKS;",
      "",
      "function fmtTC(sec) {",
      "  var m = Math.floor(sec / 60);",
      "  var s = Math.floor(sec % 60);",
      "  var f = Math.round((sec - Math.floor(sec)) * fps);",
      "  if (f >= fps) { s += 1; f -= Math.round(fps); }",
      "  if (s >= 60) { m += 1; s -= 60; }",
      "  return (m < 10 ? '0' : '') + m + ':' + (s < 10 ? '0' : '') + s + ':' + (f < 10 ? '0' : '') + f;",
      "}",
      "",
      "var totalMinutes = Math.max(1, Math.ceil(seqEnd / 60));",
      "var minuteBuckets = [];",
      "for (var m = 0; m < totalMinutes; m++) {",
      "  minuteBuckets.push({",
      "    minute: m + 1,",
      "    rangeTC: fmtTC(m * 60) + ' - ' + fmtTC(Math.min((m + 1) * 60, seqEnd)),",
      "    v1Cuts: 0,",
      "    upperVisualEvents: 0,",
      "    captionClipsEnabled: 0,",
      "    sfxEvents: 0,",
      "    bgmClipsStarted: 0",
      "  });",
      "}",
      "",
      "var hookVisualCuts = 0;",
      "var hookOverlayEvents = 0;",
      "var hookCaptionClipsEnabled = 0;",
      "var hookSfxCount = 0;",
      "var firstBgmSec = null;",
      "var ctaClips = [];",
      "var interruptTimes = [0];",
      "var bgmTrackIndices = [];",
      "var sfxTrackIndices = [];",
      "",
      "function arrayContains(arr, val) {",
      "  for (var idx = 0; idx < arr.length; idx++) { if (arr[idx] === val) return true; }",
      "  return false;",
      "}",
      "",
      "// Classify audio tracks heuristically by average clip duration and naming",
      "for (var at = 0; at < seq.audioTracks.numTracks; at++) {",
      "  var atr = seq.audioTracks[at];",
      "  if (atr.isMuted() || atr.clips.numItems === 0) continue;",
      "  var totalDur = 0;",
      "  var enabledCount = 0;",
      "  var hasMusicHint = false;",
      "  for (var ai = 0; ai < atr.clips.numItems; ai++) {",
      "    var ac = atr.clips[ai];",
      "    if (ac.disabled) continue;",
      "    enabledCount++;",
      "    totalDur += (ac.end.seconds - ac.start.seconds);",
      "    var ln = ac.name.toLowerCase();",
      "    if (ln.indexOf('bgm') >= 0 || ln.indexOf('music') >= 0 || ln.indexOf('epidemic') >= 0 || ln.indexOf('es_') === 0) {",
      "      hasMusicHint = true;",
      "    }",
      "  }",
      "  if (enabledCount > 0) {",
      "    var avgDur = totalDur / enabledCount;",
      "    if (at >= 3 && avgDur < 6) sfxTrackIndices.push(at);",
      "    else if (at >= 3 && avgDur >= 6 && (hasMusicHint || at >= 8)) bgmTrackIndices.push(at);",
      "  }",
      "}",
      "",
      "// Scan video tracks",
      "var v1LongClips = [];",
      "var totalCaptionsEnabled = 0;",
      "var totalCaptionsDisabled = 0;",
      "for (var vt = 0; vt < seq.videoTracks.numTracks; vt++) {",
      "  var vtr = seq.videoTracks[vt];",
      "  if (vtr.isMuted()) continue;",
      "  for (var vi = 0; vi < vtr.clips.numItems; vi++) {",
      "    var vc = vtr.clips[vi];",
      "    var st = vc.start.seconds;",
      "    var en = vc.end.seconds;",
      "    var dur = en - st;",
      "    var bIdx = Math.min(totalMinutes - 1, Math.max(0, Math.floor(st / 60)));",
      "    var lowerName = vc.name.toLowerCase();",
      "",
      "    if (!vc.disabled && (lowerName.indexOf('subscribe') >= 0 || lowerName.indexOf('like') >= 0 || lowerName.indexOf('follow') >= 0 || lowerName.indexOf('bell') >= 0)) {",
      "      ctaClips.push({ track: 'V' + (vt + 1), name: vc.name, startTC: fmtTC(st), endTC: fmtTC(en), startSeconds: Math.round(st * 100) / 100 });",
      "    }",
      "",
      "    var hasTextComp = false;",
      "    if (vc.components) {",
      "      for (var c = 0; c < vc.components.numItems; c++) {",
      "        if (vc.components[c].displayName === 'Text') { hasTextComp = true; break; }",
      "      }",
      "    }",
      "    if (hasTextComp) {",
      "      if (vc.disabled) totalCaptionsDisabled += 1;",
      "      else totalCaptionsEnabled += 1;",
      "    }",
      "",
      "    if (vc.disabled) continue;",
      "",
      "    if (vt === 0) {",
      "      minuteBuckets[bIdx].v1Cuts += 1;",
      "      if (st < hookWindow) hookVisualCuts += 1;",
      "      interruptTimes.push(st);",
      "      if (dur >= deadThresh) v1LongClips.push({ startTC: fmtTC(st), endTC: fmtTC(en), durationSeconds: Math.round(dur * 100) / 100 });",
      "    } else if (hasTextComp) {",
      "      minuteBuckets[bIdx].captionClipsEnabled += 1;",
      "      if (st < hookWindow) hookCaptionClipsEnabled += 1;",
      "    } else {",
      "      minuteBuckets[bIdx].upperVisualEvents += 1;",
      "      if (st < hookWindow) hookOverlayEvents += 1;",
      "      interruptTimes.push(st);",
      "    }",
      "  }",
      "}",
      "",
      "// Scan SFX and BGM audio tracks",
      "for (var si = 0; si < sfxTrackIndices.length; si++) {",
      "  var str = seq.audioTracks[sfxTrackIndices[si]];",
      "  for (var ci = 0; ci < str.clips.numItems; ci++) {",
      "    var sc = str.clips[ci];",
      "    if (sc.disabled) continue;",
      "    var sst = sc.start.seconds;",
      "    var sbIdx = Math.min(totalMinutes - 1, Math.max(0, Math.floor(sst / 60)));",
      "    minuteBuckets[sbIdx].sfxEvents += 1;",
      "    if (sst < hookWindow) hookSfxCount += 1;",
      "    interruptTimes.push(sst);",
      "    var sln = sc.name.toLowerCase();",
      "    if (sln.indexOf('subscribe') >= 0 || sln.indexOf('like') >= 0) {",
      "      ctaClips.push({ track: 'A' + (sfxTrackIndices[si] + 1), name: sc.name, startTC: fmtTC(sst), endTC: fmtTC(sc.end.seconds), startSeconds: Math.round(sst * 100) / 100 });",
      "    }",
      "  }",
      "}",
      "for (var bi = 0; bi < bgmTrackIndices.length; bi++) {",
      "  var btr = seq.audioTracks[bgmTrackIndices[bi]];",
      "  for (var ci = 0; ci < btr.clips.numItems; ci++) {",
      "    var bc = btr.clips[ci];",
      "    if (bc.disabled) continue;",
      "    var bst = bc.start.seconds;",
      "    if (firstBgmSec === null || bst < firstBgmSec) firstBgmSec = bst;",
      "    var bbIdx = Math.min(totalMinutes - 1, Math.max(0, Math.floor(bst / 60)));",
      "    minuteBuckets[bbIdx].bgmClipsStarted += 1;",
      "  }",
      "}",
      "",
      "// Compute true dead zones (gaps between ANY visual cut, overlay change, or SFX hit >= deadThresh)",
      "interruptTimes.push(seqEnd);",
      "interruptTimes.sort(function(a, b) { return a - b; });",
      "var deadZones = [];",
      "var longestStretchInHook = 0;",
      "for (var i = 1; i < interruptTimes.length; i++) {",
      "  var gap = interruptTimes[i] - interruptTimes[i - 1];",
      "  if (interruptTimes[i - 1] < hookWindow && gap > longestStretchInHook) {",
      "    longestStretchInHook = Math.round(Math.min(gap, hookWindow - interruptTimes[i - 1]) * 100) / 100;",
      "  }",
      "  if (gap >= deadThresh) {",
      "    deadZones.push({",
      "      startTC: fmtTC(interruptTimes[i - 1]),",
      "      endTC: fmtTC(interruptTimes[i]),",
      "      durationSeconds: Math.round(gap * 100) / 100",
      "    });",
      "  }",
      "}",
      "deadZones.sort(function(a, b) { return b.durationSeconds - a.durationSeconds; });",
      "",
      "v1LongClips.sort(function(a, b) { return b.durationSeconds - a.durationSeconds; });",
      "var totalV1Cuts = 0;",
      "for (var mb = 0; mb < minuteBuckets.length; mb++) totalV1Cuts += minuteBuckets[mb].v1Cuts;",
      "var avgCutsPerMin = totalV1Cuts / minuteBuckets.length;",
      "var lowestPacingMinutes = [];",
      "for (var mb = 0; mb < minuteBuckets.length; mb++) {",
      "  if (minuteBuckets[mb].v1Cuts < avgCutsPerMin * 0.65) {",
      "    lowestPacingMinutes.push({ minute: minuteBuckets[mb].minute, rangeTC: minuteBuckets[mb].rangeTC, v1Cuts: minuteBuckets[mb].v1Cuts, sfxEvents: minuteBuckets[mb].sfxEvents });",
      "  }",
      "}",
      "var totalCapClips = totalCaptionsEnabled + totalCaptionsDisabled;",
      "",
      "return {",
      "  sequenceName: seq.name,",
      "  fps: fps,",
      "  totalDurationSeconds: Math.round(seqEnd * 100) / 100,",
      "  totalDurationTC: fmtTC(seqEnd),",
      "  averageV1CutsPerMinute: Math.round(avgCutsPerMin * 10) / 10,",
      "  captionCoverage: {",
      "    enabledClips: totalCaptionsEnabled,",
      "    disabledClips: totalCaptionsDisabled,",
      "    enabledPercent: totalCapClips > 0 ? Math.round((totalCaptionsEnabled / totalCapClips) * 1000) / 10 : 0",
      "  },",
      "  hookAudit: {",
      "    windowSeconds: hookWindow,",
      "    v1Cuts: hookVisualCuts,",
      "    cutsPerMinuteInHook: Math.round((hookVisualCuts / (hookWindow / 60)) * 10) / 10,",
      "    upperOverlayEvents: hookOverlayEvents,",
      "    sfxHits: hookSfxCount,",
      "    enabledCaptionClips: hookCaptionClipsEnabled,",
      "    bgmStartsAtSeconds: firstBgmSec !== null ? Math.round(firstBgmSec * 100) / 100 : null,",
      "    bgmStartsAtTC: firstBgmSec !== null ? fmtTC(firstBgmSec) : null,",
      "    longestUninterruptedStretchSeconds: longestStretchInHook",
      "  },",
      "  deadZonesCount: deadZones.length,",
      "  topDeadZones: deadZones.slice(0, 25),",
      "  v1LongClipsCount: v1LongClips.length,",
      "  v1LongClips: v1LongClips.slice(0, 15),",
      "  lowestPacingMinutes: lowestPacingMinutes,",
      "  ctaClips: ctaClips,",
      "  minuteByMinutePacing: minuteBuckets",
      "};",
    ].join("\n");

    try {
      const response = await sendExtendScript({
        code: retentionScript,
        actionName: "Analyze YouTube Retention & Pacing",
        enableQE: false,
        useUndoGroup: false,
        timeoutMs: 45000,
      });

      if (!response.ok || response.result?.error) {
        return formatToolResult(response.result || response, true);
      }

      return formatToolResult(response.result);
    } catch (err) {
      return formatToolResult({ ok: false, error: err.message }, true);
    }
  }
);

server.tool(
  "youtube_packaging_context",
  "Get or set YouTube packaging metadata (video Title, Thumbnail image path, Target Audience, Video Goal, Strategist Notes) stored alongside the active Premiere Pro project. On `get`, automatically loads and returns the Thumbnail image as an inline MCP image for CTR-to-intro alignment review.",
  {
    action: z
      .enum(["get", "set"])
      .describe("`get` to read packaging context + thumbnail image; `set` to save/update fields."),
    title: z.string().optional().describe("Video title or candidate title options."),
    thumbnail_path: z.string().optional().describe("Absolute path to the thumbnail image (.png, .jpg, .webp)."),
    target_audience: z.string().optional().describe("Target viewer persona / niche."),
    video_goal: z.string().optional().describe("Target runtime, monetization/retention goal, or story promise."),
    notes: z.string().optional().describe("Additional creator notes (past retention curves, sponsor timing, etc.)."),
  },
  async ({ action, title, thumbnail_path, target_audience, video_goal, notes }) => {
    try {
      let projectPath = null;
      let projectName = null;
      let activeSequenceName = null;
      if (activeSocket && activeSocket.readyState === WebSocket.OPEN) {
        const resp = await sendExtendScript({
          code: [
            "var p = app.project;",
            "return {",
            "  projectName: p ? p.name : null,",
            "  projectPath: p ? p.path : null,",
            "  activeSequenceName: (p && p.activeSequence) ? p.activeSequence.name : null",
            "};",
          ].join("\n"),
          actionName: "Read Packaging Context Path",
          enableQE: false,
          useUndoGroup: false,
          timeoutMs: 20000,
        });
        if (resp.ok && resp.result) {
          projectPath = resp.result.projectPath;
          projectName = resp.result.projectName;
          activeSequenceName = resp.result.activeSequenceName;
        }
      }

      const sidecarPath = getPackagingSidecarPath(projectPath);
      let existing = {};
      if (fs.existsSync(sidecarPath)) {
        try {
          existing = JSON.parse(fs.readFileSync(sidecarPath, "utf8"));
        } catch {
          existing = {};
        }
      }

      if (action === "set") {
        const updated = {
          ...existing,
          projectName: projectName || existing.projectName || null,
          activeSequenceName: activeSequenceName || existing.activeSequenceName || null,
          title: title !== undefined ? title : existing.title ?? null,
          thumbnailPath: thumbnail_path !== undefined ? thumbnail_path : existing.thumbnailPath ?? null,
          targetAudience: target_audience !== undefined ? target_audience : existing.targetAudience ?? null,
          videoGoal: video_goal !== undefined ? video_goal : existing.videoGoal ?? null,
          notes: notes !== undefined ? notes : existing.notes ?? null,
          updatedAt: new Date().toISOString(),
        };
        fs.writeFileSync(sidecarPath, JSON.stringify(updated, null, 2), "utf8");
        return formatToolResult({ saved: true, sidecarPath, context: updated });
      }

      const content = [
        {
          type: "text",
          text: JSON.stringify(
            {
              exists: fs.existsSync(sidecarPath),
              sidecarPath,
              context: existing,
            },
            null,
            2
          ),
        },
      ];

      if (existing.thumbnailPath && fs.existsSync(existing.thumbnailPath)) {
        const stat = fs.statSync(existing.thumbnailPath);
        if (stat.size > 0 && stat.size <= MAX_INLINE_IMAGE_TOTAL_BYTES) {
          content.push({
            type: "image",
            data: fs.readFileSync(existing.thumbnailPath).toString("base64"),
            mimeType: getMimeTypeFromPath(existing.thumbnailPath),
          });
        }
      }

      return { content };
    } catch (err) {
      return formatToolResult({ ok: false, error: err.message }, true);
    }
  }
);

server.tool(
  "audit_sequence_technical",
  "Run a comprehensive Technical QC DOM + .prproj XML audit on the active sequence: sequence specs & In/Out export bounds, trailing audio past last video frame (black tails), V1 gaps, full video track coverage gaps, disabled clip dropouts, Master track limiter presence, extreme clip gain (> +6 dB), BGM cross-track overlaps, A/V sync InPoint offsets, and offline/UNC media paths.",
  {
    sequence_id: z
      .string()
      .optional()
      .describe("Target sequence GUID (defaults to active sequence)."),
    save_first: z
      .boolean()
      .default(false)
      .describe("Save the project before reading `.prproj` XML for Master limiter & A/V sync checks."),
  },
  async ({ sequence_id, save_first }) => {
    const domScript = [
      "var proj = app.project;",
      "if (!proj) return { error: 'No project open in Premiere Pro.' };",
      "if (" + (save_first ? "true" : "false") + ") { try { proj.save(); } catch (_e) {} }",
      "var seq = proj.activeSequence;",
      "var wantedId = " + (sequence_id ? JSON.stringify(sequence_id) : "null") + ";",
      "if (wantedId && proj.sequences) {",
      "  for (var s = 0; s < proj.sequences.numSequences; s++) {",
      "    if (proj.sequences[s].sequenceID === wantedId) { seq = proj.sequences[s]; break; }",
      "  }",
      "}",
      "if (!seq) return { error: 'Target sequence not found.' };",
      "var qeSeq = qe.project.getActiveSequence();",
      "var TICKS = 254016000000;",
      "var fps = seq.timebase ? Math.round((TICKS / Number(seq.timebase)) * 1000) / 1000 : 60;",
      "function fmtTC(sec) {",
      "  var m = Math.floor(sec / 60), s = Math.floor(sec % 60), f = Math.round((sec - Math.floor(sec)) * fps);",
      "  if (f >= fps) { s += 1; f -= Math.round(fps); }",
      "  if (s >= 60) { m += 1; s -= 60; }",
      "  return (m < 10 ? '0' : '') + m + ':' + (s < 10 ? '0' : '') + s + ':' + (f < 10 ? '0' : '') + f;",
      "}",
      "var settings = seq.getSettings();",
      "var seqEnd = Number(seq.end) / TICKS;",
      "var inPt = Number(seq.getInPoint());",
      "var outPt = Number(seq.getOutPoint());",
      "var lastVideoEnd = 0;",
      "var v1Gaps = [];",
      "var enabledVideoIntervals = [];",
      "var disabledVideoSummary = {};",
      "var greenScreenAndVfxClips = [];",
      "for (var v = 0; v < seq.videoTracks.numTracks; v++) {",
      "  var vt = seq.videoTracks[v];",
      "  var vMuted = vt.isMuted();",
      "  var prevEnd = 0;",
      "  for (var c = 0; c < vt.clips.numItems; c++) {",
      "    var cl = vt.clips[c];",
      "    var st = cl.start.seconds;",
      "    var en = cl.end.seconds;",
      "    if (cl.disabled) {",
      "      var dk = 'V' + (v + 1) + '::' + cl.name;",
      "      disabledVideoSummary[dk] = (disabledVideoSummary[dk] || 0) + 1;",
      "      continue;",
      "    }",
      "    if (!vMuted) {",
      "      if (en > lastVideoEnd) lastVideoEnd = en;",
      "      enabledVideoIntervals.push([st, en]);",
      "      if (v === 0) {",
      "        if (st - prevEnd > 0.02) v1Gaps.push({ fromTC: fmtTC(prevEnd), toTC: fmtTC(st), gapSeconds: Math.round((st - prevEnd) * 1000) / 1000 });",
      "        if (en > prevEnd) prevEnd = en;",
      "      }",
      "      if (cl.components && greenScreenAndVfxClips.length < 40) {",
      "        for (var k = 0; k < cl.components.numItems; k++) {",
      "          var dn = cl.components[k].displayName;",
      "          if (dn === 'Ultra Key' || dn === 'Color Key' || dn === 'Luma Key' || dn === 'Turbulent Displace') {",
      "            greenScreenAndVfxClips.push({ track: 'V' + (v + 1), name: cl.name, effect: dn, startTC: fmtTC(st), startSeconds: Math.round(st * 100) / 100 });",
      "            break;",
      "          }",
      "        }",
      "      }",
      "    }",
      "  }",
      "}",
      "enabledVideoIntervals.sort(function(a, b) { return a[0] - b[0]; });",
      "var videoCoverageGaps = [];",
      "var covEnd = 0;",
      "for (var i = 0; i < enabledVideoIntervals.length; i++) {",
      "  var iv = enabledVideoIntervals[i];",
      "  if (iv[0] > covEnd + 0.02) {",
      "    videoCoverageGaps.push({ fromTC: fmtTC(covEnd), toTC: fmtTC(iv[0]), gapSeconds: Math.round((iv[0] - covEnd) * 1000) / 1000 });",
      "  }",
      "  if (iv[1] > covEnd) covEnd = iv[1];",
      "}",
      "var audioTrackEffects = [];",
      "var highGainClips = [];",
      "var disabledAudioClips = [];",
      "var bgmTrackClips = [];",
      "for (var a = 0; a < seq.audioTracks.numTracks; a++) {",
      "  var at = seq.audioTracks[a];",
      "  var effs = [];",
      "  try {",
      "    var qt = qeSeq ? qeSeq.getAudioTrackAt(a) : null;",
      "    if (qt) {",
      "      for (var e = 0; e < qt.numComponents; e++) {",
      "        var qcomp = qt.getComponentAt(e);",
      "        if (qcomp && qcomp.name && qcomp.name !== 'Track') effs.push(qcomp.name);",
      "      }",
      "    }",
      "  } catch (_qeErr) {}",
      "  audioTrackEffects.push({ track: 'A' + (a + 1), name: at.name, muted: at.isMuted(), locked: at.isLocked(), clips: at.clips.numItems, transitions: at.transitions ? at.transitions.numItems : 0, effects: effs });",
      "  var isBgmTrack = false;",
      "  var totalDur = 0, enCnt = 0;",
      "  for (var c = 0; c < at.clips.numItems; c++) {",
      "    var ac = at.clips[c];",
      "    var ast = ac.start.seconds, aen = ac.end.seconds;",
      "    if (ac.disabled) {",
      "      if (a > 0 && disabledAudioClips.length < 40) {",
      "        disabledAudioClips.push({ track: 'A' + (a + 1), name: ac.name, startTC: fmtTC(ast), endTC: fmtTC(aen), durationSeconds: Math.round((aen - ast) * 100) / 100 });",
      "      }",
      "      continue;",
      "    }",
      "    enCnt++; totalDur += (aen - ast);",
      "    if (ac.components) {",
      "      for (var k = 0; k < ac.components.numItems; k++) {",
      "        var comp = ac.components[k];",
      "        if (comp.displayName === 'Volume') {",
      "          for (var p = 0; p < comp.properties.numItems; p++) {",
      "            var prop = comp.properties[p];",
      "            if (prop.displayName === 'Level') {",
      "              var val = prop.getValue();",
      "              if (typeof val === 'number' && val > 0.35 && highGainClips.length < 40) {",
      "                var db = Math.round((20 * Math.log(val / 0.17782794) / Math.LN10) * 10) / 10;",
      "                highGainClips.push({ track: 'A' + (a + 1), name: ac.name, startTC: fmtTC(ast), gainDbApprox: db });",
      "              }",
      "            }",
      "          }",
      "        }",
      "      }",
      "    }",
      "  }",
      "  if (!at.isMuted() && a >= 3 && enCnt > 0 && (totalDur / enCnt) >= 6) {",
      "    for (var c = 0; c < at.clips.numItems; c++) {",
      "      var ac = at.clips[c];",
      "      if (!ac.disabled) bgmTrackClips.push({ track: 'A' + (a + 1), name: ac.name, s: ac.start.seconds, e: ac.end.seconds });",
      "    }",
      "  }",
      "}",
      "var bgmCrossTrackOverlaps = [];",
      "for (var i = 0; i < bgmTrackClips.length; i++) {",
      "  for (var j = i + 1; j < bgmTrackClips.length; j++) {",
      "    if (bgmTrackClips[i].track === bgmTrackClips[j].track) continue;",
      "    var ovS = Math.max(bgmTrackClips[i].s, bgmTrackClips[j].s);",
      "    var ovE = Math.min(bgmTrackClips[i].e, bgmTrackClips[j].e);",
      "    if (ovE - ovS > 0.05) {",
      "      bgmCrossTrackOverlaps.push({ startTC: fmtTC(ovS), endTC: fmtTC(ovE), overlapSeconds: Math.round((ovE - ovS) * 100) / 100, a: bgmTrackClips[i].track + ':' + bgmTrackClips[i].name, b: bgmTrackClips[j].track + ':' + bgmTrackClips[j].name });",
      "    }",
      "  }",
      "}",
      "var offlineItems = [];",
      "var uncPaths = [];",
      "function scanBin(item) {",
      "  if (item.type === ProjectItemType.BIN) {",
      "    for (var i = 0; i < item.children.numItems; i++) scanBin(item.children[i]);",
      "  } else if (item.type === ProjectItemType.CLIP || item.type === ProjectItemType.FILE) {",
      "    var off = false; try { off = item.isOffline(); } catch (_e) {}",
      "    var mp = ''; try { mp = item.getMediaPath(); } catch (_e) {}",
      "    if (off) offlineItems.push({ name: item.name, path: mp });",
      "    if (mp && (mp.indexOf('\\\\\\\\') === 0 || mp.indexOf('//') === 0)) uncPaths.push({ name: item.name, path: mp });",
      "  }",
      "}",
      "scanBin(proj.rootItem);",
      "return {",
      "  projectPath: proj.path,",
      "  sequenceName: seq.name,",
      "  sequenceId: seq.sequenceID,",
      "  specs: {",
      "    width: seq.frameSizeHorizontal,",
      "    height: seq.frameSizeVertical,",
      "    fps: fps,",
      "    audioSampleRateHz: settings.audioSampleRate ? Math.round(1 / settings.audioSampleRate.seconds) : null,",
      "    audioChannelCount: settings.audioChannelCount,",
      "    workingColorSpace: settings.workingColorSpace ? settings.workingColorSpace.name : null,",
      "    inPointSeconds: inPt >= 0 ? inPt : null,",
      "    outPointSeconds: outPt >= 0 ? outPt : null,",
      "    sequenceEndSeconds: Math.round(seqEnd * 1000) / 1000,",
      "    sequenceEndTC: fmtTC(seqEnd)",
      "  },",
      "  lastEnabledVideoEndSeconds: Math.round(lastVideoEnd * 1000) / 1000,",
      "  lastEnabledVideoEndTC: fmtTC(lastVideoEnd),",
      "  trailingAudioPastLastVideoSeconds: seqEnd - lastVideoEnd > 0.02 ? Math.round((seqEnd - lastVideoEnd) * 1000) / 1000 : 0,",
      "  video1Gaps: v1Gaps,",
      "  videoCoverageGaps: videoCoverageGaps,",
      "  disabledVideoSummary: disabledVideoSummary,",
      "  disabledAudioClipsNonBase: disabledAudioClips,",
      "  greenScreenAndVfxClips: greenScreenAndVfxClips,",
      "  audioTrackEffects: audioTrackEffects,",
      "  highGainClipsSample: highGainClips,",
      "  bgmCrossTrackOverlaps: bgmCrossTrackOverlaps,",
      "  offlineItems: offlineItems,",
      "  uncPaths: uncPaths",
      "};",
    ].join("\n");

    try {
      const domResp = await sendExtendScript({
        code: domScript,
        actionName: "Run Technical QC Audit",
        enableQE: true,
        useUndoGroup: false,
        timeoutMs: 90000,
      });

      if (!domResp.ok || domResp.result?.error) {
        return formatToolResult(domResp.result || domResp, true);
      }

      const dom = domResp.result;
      let xmlAudit = null;
      if (dom.projectPath && fs.existsSync(dom.projectPath)) {
        try {
          xmlAudit = auditPrprojTechnical({
            prprojPath: dom.projectPath,
            sequenceId: dom.sequenceId,
            fps: dom.specs.fps,
          });
        } catch (err) {
          xmlAudit = { ok: false, error: err.message };
        }
      }

      return formatToolResult({
        ...dom,
        xmlAudit,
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
    use_undo_group: z
      .boolean()
      .default(true)
      .describe(
        "Wrap execution in `app.project.beginUndoGroup()`/`endUndoGroup()` (default true; set false for read-only inspections)."
      ),
    timeout_ms: z
      .number()
      .int()
      .min(500)
      .max(600000)
      .default(30000)
      .describe("Execution timeout in milliseconds (default 30000ms; increase for long renders/exports)."),
  },
  async ({ code, action_name, enable_qe, use_undo_group, timeout_ms }) => {
    try {
      const response = await sendExtendScript({
        code,
        actionName: action_name,
        enableQE: enable_qe,
        useUndoGroup: use_undo_group,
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

  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    rejectQueuedAndInFlight("MCP server shutting down");
    try {
      if (activeSocket && activeSocket.readyState === WebSocket.OPEN) {
        activeSocket.close(1001, "MCP server shutting down");
      }
    } catch {
      // Ignore socket close error on shutdown
    }
    try {
      wssServer?.close();
    } catch {
      // Ignore wss close error
    }
    process.exit(0);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  process.stdin.on("close", shutdown);
  process.stdin.on("end", shutdown);

  const transport = new StdioServerTransport();
  await server.connect(transport);
  log("MCP stdio transport connected and ready");
}

main().catch((err) => {
  log("Fatal startup error:", err);
  process.exit(1);
});
