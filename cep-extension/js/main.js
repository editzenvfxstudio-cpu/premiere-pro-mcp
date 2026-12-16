(function () {
  "use strict";

  var PANEL_VERSION = "1.2.1";
  var DEFAULT_PORT = 8088;
  var BASE_RETRY_MS = 1000;
  var MAX_RETRY_MS = 30000;
  var HEARTBEAT_INTERVAL_MS = 15000;
  var HEARTBEAT_TIMEOUT_MS = 35000;
  var MAX_LOG_ENTRIES = 200;

  var csInterface = new window.CSInterface();

  var statusDot = document.getElementById("status-dot");
  var statusLabel = document.getElementById("status-label");
  var btnConnect = document.getElementById("btn-connect");
  var btnReload = document.getElementById("btn-reload");
  var portInput = document.getElementById("port-input");
  var autoReconnectCheckbox = document.getElementById("auto-reconnect");
  var btnClear = document.getElementById("btn-clear");
  var logList = document.getElementById("log-list");
  var logCount = document.getElementById("log-count");
  var activityBar = document.getElementById("activity-bar");
  var activityText = document.getElementById("activity-text");
  var queueBadge = document.getElementById("queue-badge");

  var ws = null;
  var reconnectTimer = null;
  var heartbeatTimer = null;
  var activityTimer = null;
  var retryAttempt = 0;
  var manualDisconnect = false;
  var totalEvents = 0;

  var cachedHostVersion = null;
  var lastPongAt = 0;

  // Strict single-flight ExtendScript execution queue.
  // Calling window.__adobe_cep__.evalScript concurrently can wedge Premiere's ExtendScript bridge.
  var pendingQueue = [];
  var activeJob = null;
  var lastCompletedInfo = null;
  var lastErrorMsg = null;

  function formatTime(date) {
    var h = String(date.getHours()).padStart(2, "0");
    var m = String(date.getMinutes()).padStart(2, "0");
    var s = String(date.getSeconds()).padStart(2, "0");
    return h + ":" + m + ":" + s;
  }

  function appendLog(level, action, meta) {
    totalEvents += 1;
    logCount.textContent = totalEvents + (totalEvents === 1 ? " event" : " events");

    var entry = document.createElement("div");
    entry.className = "log-entry " + level;

    var timeEl = document.createElement("span");
    timeEl.className = "log-time";
    timeEl.textContent = formatTime(new Date());

    var actionEl = document.createElement("span");
    actionEl.className = "log-action";
    actionEl.textContent = action;

    var metaEl = document.createElement("span");
    metaEl.className = "log-meta";
    metaEl.textContent = meta || "";

    entry.appendChild(timeEl);
    entry.appendChild(actionEl);
    entry.appendChild(metaEl);

    logList.appendChild(entry);

    while (logList.children.length > MAX_LOG_ENTRIES) {
      logList.removeChild(logList.firstChild);
    }

    logList.scrollTop = logList.scrollHeight;
  }

  function updateActivityUI() {
    if (!activityBar || !activityText || !queueBadge) {
      return;
    }
    queueBadge.textContent = "Queue: " + pendingQueue.length;

    if (!activeJob) {
      activityBar.className = "activity-bar idle";
      activityText.textContent = "Idle";
      return;
    }

    var elapsedSec = Math.round((Date.now() - activeJob.startedAt) / 100) / 10;
    if (activeJob.cancelled) {
      activityBar.className = "activity-bar stalled";
      activityText.textContent = "Waiting on host (" + activeJob.actionName + ", " + elapsedSec + "s)";
    } else {
      activityBar.className = "activity-bar busy";
      activityText.textContent = "Running: " + activeJob.actionName + " (" + elapsedSec + "s)";
    }
  }

  function setStatus(state, text) {
    statusDot.className = "status-dot " + state;
    statusDot.title = text;
    statusLabel.textContent = text;

    if (state === "connected") {
      btnConnect.textContent = "Disconnect";
    } else if (state === "connecting") {
      btnConnect.textContent = "Cancel";
    } else {
      btnConnect.textContent = "Connect";
    }
  }

  function clearTimers() {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (activityTimer) {
      clearInterval(activityTimer);
      activityTimer = null;
    }
  }

  function getPort() {
    var parsed = parseInt(portInput.value, 10);
    if (isNaN(parsed) || parsed < 1024 || parsed > 65535) {
      portInput.value = String(DEFAULT_PORT);
      return DEFAULT_PORT;
    }
    return parsed;
  }

  function scheduleReconnect() {
    if (manualDisconnect || !autoReconnectCheckbox.checked) {
      return;
    }
    clearTimeout(reconnectTimer);
    var delay = Math.min(BASE_RETRY_MS * Math.pow(2, retryAttempt), MAX_RETRY_MS);
    retryAttempt += 1;
    setStatus("disconnected", "Retry in " + Math.round(delay / 1000) + "s");
    reconnectTimer = setTimeout(connect, delay);
  }

  function sendJson(payload) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(payload));
    }
  }

  function parseExtendScriptResult(rawResult) {
    if (rawResult === undefined || rawResult === null || rawResult === "") {
      return {
        ok: false,
        error:
          "ExtendScript returned empty result (host busy, modal dialog open, or callback dropped).",
        line: null,
        fileName: null
      };
    }

    if (rawResult === "EvalScript error.") {
      return {
        ok: false,
        error:
          "Premiere ExtendScript returned 'EvalScript error.' (ES3 syntax error, host busy, or uncaught JSX exception).",
        line: null,
        fileName: null
      };
    }

    try {
      return JSON.parse(rawResult);
    } catch (err) {
      return {
        ok: false,
        error:
          "Failed to parse ExtendScript JSON response: " +
          err.message +
          " | Raw: " +
          String(rawResult).slice(0, 300),
        line: null,
        fileName: null
      };
    }
  }

  function drainQueue() {
    updateActivityUI();

    if (activeJob || pendingQueue.length === 0) {
      return;
    }

    var job = pendingQueue.shift();
    job.startedAt = Date.now();
    activeJob = job;

    if (activityTimer) {
      clearInterval(activityTimer);
    }
    activityTimer = setInterval(updateActivityUI, 250);
    updateActivityUI();

    var actionName = job.actionName;
    var enableQE = job.enableQE;
    var useUndoGroup = job.useUndoGroup;
    var encoded = encodeURIComponent(job.code || "");
    var safeActionName = encodeURIComponent(actionName);

    var jsxCall =
      '__antigravityRunScript("' +
      encoded +
      '", "' +
      safeActionName +
      '", ' +
      useUndoGroup +
      ", " +
      enableQE +
      ")";

    var evalFn =
      window.__adobe_cep__ && typeof window.__adobe_cep__.evalScript === "function"
        ? function (script, cb) {
            window.__adobe_cep__.evalScript(script, cb);
          }
        : function (script, cb) {
            csInterface.evalScript(script, cb);
          };

    evalFn(jsxCall, function (rawResult) {
      var parsed = parseExtendScriptResult(rawResult);
      var elapsedMs = Date.now() - job.startedAt;

      if (parsed && parsed.ok) {
        var ms = typeof parsed.durationMs === "number" ? parsed.durationMs + "ms" : elapsedMs + "ms";
        lastCompletedInfo = { actionName: actionName, at: Date.now(), ok: true };
        lastErrorMsg = null;
        appendLog("ok", actionName + (job.cancelled ? " (late)" : ""), ms);
      } else {
        var errMsg = parsed && parsed.error ? parsed.error : "Unknown ExtendScript error";
        lastCompletedInfo = { actionName: actionName, at: Date.now(), ok: false };
        lastErrorMsg = errMsg;
        appendLog("error", actionName + ": " + errMsg, "ERR");
      }

      if (activeJob === job) {
        activeJob = null;
      }
      if (activityTimer) {
        clearInterval(activityTimer);
        activityTimer = null;
      }

      if (!job.cancelled) {
        sendJson(Object.assign({ id: job.id }, parsed));
      }

      drainQueue();
    });
  }

  function enqueueExtendScript(msg) {
    pendingQueue.push({
      id: msg.id,
      code: msg.code || "",
      actionName: msg.actionName || "Antigravity Script",
      enableQE: Boolean(msg.enableQE),
      useUndoGroup: msg.useUndoGroup !== undefined ? Boolean(msg.useUndoGroup) : true,
      cancelled: false,
      enqueuedAt: Date.now(),
      startedAt: null
    });
    drainQueue();
  }

  function cancelExtendScript(id) {
    if (!id) {
      return;
    }
    for (var i = 0; i < pendingQueue.length; i += 1) {
      if (pendingQueue[i].id === id) {
        var removed = pendingQueue.splice(i, 1)[0];
        appendLog("info", "Cancelled queued: " + removed.actionName, "SKIP");
        updateActivityUI();
        return;
      }
    }
    if (activeJob && activeJob.id === id) {
      activeJob.cancelled = true;
      appendLog("error", activeJob.actionName + " timed out on MCP client", "WAIT");
      updateActivityUI();
    }
  }

  function buildProbePayload(id) {
    return {
      type: "probe_result",
      id: id,
      panelVersion: PANEL_VERSION,
      hostVersion: cachedHostVersion,
      busy: Boolean(activeJob),
      currentAction: activeJob ? activeJob.actionName : null,
      currentElapsedMs: activeJob && activeJob.startedAt ? Date.now() - activeJob.startedAt : 0,
      currentCancelled: activeJob ? Boolean(activeJob.cancelled) : false,
      queueLength: pendingQueue.length,
      lastCompletedAction: lastCompletedInfo ? lastCompletedInfo.actionName : null,
      lastCompletedAt: lastCompletedInfo ? lastCompletedInfo.at : null,
      lastError: lastErrorMsg
    };
  }

  function connect() {
    clearTimers();
    manualDisconnect = false;

    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      return;
    }

    var port = getPort();
    var url = "ws://127.0.0.1:" + port;
    setStatus("connecting", "Connecting :" + port + "...");

    try {
      ws = new WebSocket(url);
    } catch (err) {
      appendLog("error", "WebSocket init failed: " + err.message, "ERR");
      scheduleReconnect();
      return;
    }

    ws.onopen = function () {
      retryAttempt = 0;
      lastPongAt = Date.now();
      setStatus("connected", "Connected (:" + port + ")");
      appendLog("info", "Connected to MCP Server", ":" + port);

      var hostEnv = csInterface.getHostEnvironment();
      cachedHostVersion = hostEnv && hostEnv.appVersion ? hostEnv.appVersion : null;
      sendJson({
        type: "hello",
        panelVersion: PANEL_VERSION,
        hostVersion: cachedHostVersion
      });

      heartbeatTimer = setInterval(function () {
        if (!ws || ws.readyState !== WebSocket.OPEN) {
          return;
        }
        // Only treat missing pong as dead when idle so legitimate long exports aren't interrupted
        if (!activeJob && Date.now() - lastPongAt > HEARTBEAT_TIMEOUT_MS) {
          appendLog("error", "MCP server heartbeat lost — reconnecting", "PING");
          try {
            ws.close(4000, "Heartbeat timeout");
          } catch (_closeErr) {}
          return;
        }
        sendJson({
          type: "ping",
          ts: Date.now(),
          busy: Boolean(activeJob),
          queueLength: pendingQueue.length
        });
      }, HEARTBEAT_INTERVAL_MS);
    };

    ws.onmessage = function (event) {
      lastPongAt = Date.now();

      var msg;
      try {
        msg = JSON.parse(event.data);
      } catch (err) {
        appendLog("error", "Invalid message from MCP server: " + err.message, "ERR");
        return;
      }

      if (msg.type === "pong") {
        return;
      }

      if (msg.type === "probe") {
        sendJson(buildProbePayload(msg.id));
        return;
      }

      if (msg.type === "cancel") {
        cancelExtendScript(msg.id);
        return;
      }

      if (msg.type === "execute") {
        enqueueExtendScript(msg);
      }
    };

    ws.onclose = function () {
      clearTimers();
      ws = null;
      // Drop unstarted queued jobs from the disconnected server session
      pendingQueue = [];
      updateActivityUI();

      if (manualDisconnect) {
        setStatus("disconnected", "Disconnected");
        appendLog("info", "Disconnected manually", "OFF");
      } else {
        setStatus("disconnected", "Disconnected");
        scheduleReconnect();
      }
    };

    ws.onerror = function () {
      // onclose handles reconnect
    };
  }

  function disconnect() {
    manualDisconnect = true;
    clearTimers();
    if (ws) {
      try {
        ws.close(1000, "User disconnected");
      } catch (_err) {
        // Ignore close error
      }
      ws = null;
    }
    setStatus("disconnected", "Disconnected");
  }

  btnConnect.addEventListener("click", function () {
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      disconnect();
    } else {
      retryAttempt = 0;
      connect();
    }
  });

  if (btnReload) {
    btnReload.addEventListener("click", function () {
      window.location.reload();
    });
  }

  btnClear.addEventListener("click", function () {
    logList.innerHTML = "";
    totalEvents = 0;
    logCount.textContent = "0 events";
  });

  portInput.addEventListener("change", function () {
    if (ws && ws.readyState === WebSocket.OPEN) {
      disconnect();
      connect();
    }
  });

  // Auto-connect on panel load
  appendLog("info", "CEP Bridge initialized", "v" + PANEL_VERSION);
  updateActivityUI();
  connect();
})();
