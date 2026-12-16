/**
 * Minimal, self-contained Adobe CSInterface implementation for CEP panels.
 * Avoids external dependencies while providing evalScript and host environment helpers.
 */
(function (global) {
  "use strict";

  function CSInterface() {}

  CSInterface.prototype.evalScript = function (script, callback) {
    var cb = typeof callback === "function" ? callback : function () {};

    if (global.__adobe_cep__ && typeof global.__adobe_cep__.evalScript === "function") {
      global.__adobe_cep__.evalScript(script, cb);
      return;
    }

    // Fallback for standalone browser preview outside Premiere Pro
    cb(
      JSON.stringify({
        ok: false,
        error: "window.__adobe_cep__.evalScript is unavailable (not running inside Adobe CEP host).",
        line: null,
        fileName: null
      })
    );
  };

  CSInterface.prototype.getHostEnvironment = function () {
    if (global.__adobe_cep__ && typeof global.__adobe_cep__.getHostEnvironment === "function") {
      try {
        return JSON.parse(global.__adobe_cep__.getHostEnvironment());
      } catch (_err) {
        return null;
      }
    }
    return null;
  };

  global.CSInterface = CSInterface;
})(window);
