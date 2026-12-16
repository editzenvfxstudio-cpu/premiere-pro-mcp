(function () {
  "use strict";

  var DEFAULT_PORT = 8088;
  var BASE_RETRY_MS = 1000;
  var MAX_RETRY_MS = 30000;
  var MAX_LOG_ENTRIES = 200;

  var csInterface = new window.CSInterface();

  var statusDot = document.getElementById("status-dot");
  var statusLabel = document.getElementById("status-label");
  var btnConnect = document.getElementById("btn-connect");
  var portInput = document.getElementById("port-input");
  var autoReconnectCheckbox = document.getElementById("auto-reconnect");
  var btnClear = document.getElementById("btn-clear");
  var logList = document.getElementById("log-list");
  var logCount = document.getElementById("log-count");

  var ws = null;
  var reconnectTimer = null;
  var heartbeatTimer = null;
  var retryAttempt = 0;
  var manualDisconnect = false;
  var totalEvents = 0;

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

  function runExtendScript(msg) {
    var id = msg.id;
    var actionName = msg.actionName || "Antigravity Script";
    var enableQE = Boolean(msg.enableQE);
    var encoded = encodeURIComponent(msg.code || "");
    var safeActionName = encodeURIComponent(actionName);

    var jsxCall =
      '__antigravityRunScript("' +
      encoded +
      '", "' +
      safeActionName +
      '", true, ' +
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
      var parsed;
      try {
        parsed = JSON.parse(rawResult);
      } catch (err) {
        parsed = {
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

      if (parsed && parsed.ok) {
        var ms = typeof parsed.durationMs === "number" ? parsed.durationMs + "ms" : "ok";
        appendLog("ok", actionName, ms);
      } else {
        var errMsg = parsed && parsed.error ? parsed.error : "Unknown ExtendScript error";
        appendLog("error", actionName + ": " + errMsg, "ERR");
      }

      sendJson(Object.assign({ id: id }, parsed));
    });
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
      setStatus("connected", "Connected (:" + port + ")");
      appendLog("info", "Connected to MCP Server", ":" + port);

      var hostEnv = csInterface.getHostEnvironment();
      sendJson({
        type: "hello",
        panelVersion: "1.0.0",
        hostVersion: hostEnv && hostEnv.appVersion ? hostEnv.appVersion : null
      });

      heartbeatTimer = setInterval(function () {
        sendJson({ type: "ping", ts: Date.now() });
      }, 20000);
    };

    ws.onmessage = function (event) {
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

      if (msg.type === "execute") {
        runExtendScript(msg);
      }
    };

    ws.onclose = function () {
      clearTimers();
      ws = null;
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
  appendLog("info", "CEP Bridge initialized", "v1.0.0");
  connect();
})();
