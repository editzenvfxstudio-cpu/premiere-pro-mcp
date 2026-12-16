/**
 * Antigravity Premiere Pro ExtendScript Host (ES3 Compatible)
 * Provides a rock-solid ES3 JSON polyfill and safe script execution wrapper.
 */

if (typeof JSON !== "object") {
  JSON = {};
}

(function () {
  "use strict";

  var escapable = /[\\\"\x00-\x1f\x7f-\x9f\u00ad\u0600-\u0604\u070f\u17b4\u17b5\u200c-\u200f\u2028-\u202f\u2060-\u206f\ufeff\ufff0-\uffff]/g;
  var meta = {
    "\b": "\\b",
    "\t": "\\t",
    "\n": "\\n",
    "\f": "\\f",
    "\r": "\\r",
    '"': '\\"',
    "\\": "\\\\"
  };

  function f(n) {
    return n < 10 ? "0" + n : n;
  }

  function quote(string) {
    escapable.lastIndex = 0;
    return escapable.test(string)
      ? '"' +
          string.replace(escapable, function (a) {
            var c = meta[a];
            return typeof c === "string"
              ? c
              : "\\u" + ("0000" + a.charCodeAt(0).toString(16)).slice(-4);
          }) +
          '"'
      : '"' + string + '"';
  }

  function str(key, holder, seen) {
    var i, k, v, length, partial, value;
    try {
      value = holder[key];
    } catch (e) {
      return undefined;
    }

    if (value && typeof value === "object") {
      if (typeof value.toJSON === "function") {
        value = value.toJSON(key);
      } else if (value instanceof Date) {
        value = isFinite(value.valueOf())
          ? value.getUTCFullYear() +
            "-" +
            f(value.getUTCMonth() + 1) +
            "-" +
            f(value.getUTCDate()) +
            "T" +
            f(value.getUTCHours()) +
            ":" +
            f(value.getUTCMinutes()) +
            ":" +
            f(value.getUTCSeconds()) +
            "Z"
          : null;
      }
    }

    switch (typeof value) {
      case "string":
        return quote(value);
      case "number":
        return isFinite(value) ? String(value) : "null";
      case "boolean":
      case "null":
        return String(value);
      case "object":
        if (!value) {
          return "null";
        }

        // Prevent infinite recursion on circular references
        for (i = 0; i < seen.length; i += 1) {
          if (seen[i] === value) {
            return '"[Circular]"';
          }
        }
        seen.push(value);

        partial = [];
        if (Object.prototype.toString.apply(value) === "[object Array]") {
          length = value.length;
          for (i = 0; i < length; i += 1) {
            partial[i] = str(i, value, seen) || "null";
          }
          seen.pop();
          return partial.length === 0 ? "[]" : "[" + partial.join(",") + "]";
        }

        for (k in value) {
          if (Object.prototype.hasOwnProperty.call(value, k)) {
            v = str(k, value, seen);
            if (v) {
              partial.push(quote(k) + ":" + v);
            }
          }
        }
        seen.pop();
        return partial.length === 0 ? "{}" : "{" + partial.join(",") + "}";
      default:
        return undefined;
    }
  }

  if (typeof JSON.stringify !== "function") {
    JSON.stringify = function (value) {
      return str("", { "": value }, []);
    };
  }

  if (typeof JSON.parse !== "function") {
    JSON.parse = function (text) {
      var at = 0;
      var ch = " ";
      var escapee = {
        '"': '"',
        "\\": "\\",
        "/": "/",
        b: "\b",
        f: "\f",
        n: "\n",
        r: "\r",
        t: "\t"
      };

      function error(m) {
        throw new SyntaxError(m + " at position " + at);
      }

      function next(c) {
        if (c && c !== ch) {
          error("Expected '" + c + "' instead of '" + ch + "'");
        }
        ch = text.charAt(at);
        at += 1;
        return ch;
      }

      function white() {
        while (ch && ch <= " ") {
          next();
        }
      }

      function number() {
        var numberVal;
        var string = "";
        if (ch === "-") {
          string = "-";
          next("-");
        }
        while (ch >= "0" && ch <= "9") {
          string += ch;
          next();
        }
        if (ch === ".") {
          string += ".";
          while (next() && ch >= "0" && ch <= "9") {
            string += ch;
          }
        }
        if (ch === "e" || ch === "E") {
          string += ch;
          next();
          if (ch === "-" || ch === "+") {
            string += ch;
            next();
          }
          while (ch >= "0" && ch <= "9") {
            string += ch;
            next();
          }
        }
        numberVal = +string;
        if (!isFinite(numberVal)) {
          error("Bad number");
        }
        return numberVal;
      }

      function string() {
        var hex, i, uffff;
        var s = "";
        if (ch === '"') {
          while (next()) {
            if (ch === '"') {
              next();
              return s;
            }
            if (ch === "\\") {
              next();
              if (ch === "u") {
                uffff = 0;
                for (i = 0; i < 4; i += 1) {
                  hex = parseInt(next(), 16);
                  if (!isFinite(hex)) {
                    break;
                  }
                  uffff = uffff * 16 + hex;
                }
                s += String.fromCharCode(uffff);
              } else if (typeof escapee[ch] === "string") {
                s += escapee[ch];
              } else {
                break;
              }
            } else {
              s += ch;
            }
          }
        }
        error("Bad string");
      }

      function word() {
        switch (ch) {
          case "t":
            next("t");
            next("r");
            next("u");
            next("e");
            return true;
          case "f":
            next("f");
            next("a");
            next("l");
            next("s");
            next("e");
            return false;
          case "n":
            next("n");
            next("u");
            next("l");
            next("l");
            return null;
        }
        error("Unexpected '" + ch + "'");
      }

      var value;

      function array() {
        var arr = [];
        if (ch === "[") {
          next("[");
          white();
          if (ch === "]") {
            next("]");
            return arr;
          }
          while (ch) {
            arr.push(value());
            white();
            if (ch === "]") {
              next("]");
              return arr;
            }
            next(",");
            white();
          }
        }
        error("Bad array");
      }

      function object() {
        var key;
        var obj = {};
        if (ch === "{") {
          next("{");
          white();
          if (ch === "}") {
            next("}");
            return obj;
          }
          while (ch) {
            key = string();
            white();
            next(":");
            obj[key] = value();
            white();
            if (ch === "}") {
              next("}");
              return obj;
            }
            next(",");
            white();
          }
        }
        error("Bad object");
      }

      value = function () {
        white();
        switch (ch) {
          case "{":
            return object();
          case "[":
            return array();
          case '"':
            return string();
          case "-":
            return number();
          default:
            return ch >= "0" && ch <= "9" ? number() : word();
        }
      };

      text = String(text);
      at = 0;
      ch = " ";
      var res = value();
      white();
      if (ch) {
        error("Syntax error");
      }
      return res;
    };
  }
})();

/**
 * Safely execute a URI-encoded ExtendScript body inside an anonymous function.
 * @param {string} encodedCode - encodeURIComponent-encoded ES3 script body.
 * @param {string} actionName - encodeURIComponent-encoded action label.
 * @param {boolean} useUndoGroup - Attempt undo grouping if supported by host DOM.
 * @param {boolean} enableQE - Initialize Quality Engineering (qe) DOM via app.enableQE().
 * @returns {string} JSON-serialized execution result.
 */
function __antigravityRunScript(encodedCode, actionName, useUndoGroup, enableQE) {
  var startTime = new Date().getTime();
  var decodedAction = "Antigravity Script";
  var undoStarted = false;

  try {
    decodedAction = actionName ? decodeURIComponent(actionName) : "Antigravity Script";
  } catch (_decodeActionErr) {}

  try {
    var decodedCode = decodeURIComponent(encodedCode || "");

    if (enableQE) {
      try {
        if (
          typeof qe === "undefined" &&
          typeof app !== "undefined" &&
          typeof app.enableQE === "function"
        ) {
          app.enableQE();
        }
      } catch (_qeErr) {}
    }

    if (useUndoGroup) {
      try {
        if (
          typeof app !== "undefined" &&
          app.project &&
          typeof app.project.beginUndoGroup === "function"
        ) {
          app.project.beginUndoGroup(decodedAction);
          undoStarted = true;
        }
      } catch (_undoStartErr) {}
    }

    var runner = new Function(decodedCode);
    var result = runner();

    if (undoStarted) {
      try {
        app.project.endUndoGroup();
      } catch (_undoEndErr) {}
    }

    return JSON.stringify({
      ok: true,
      result: typeof result === "undefined" ? null : result,
      durationMs: new Date().getTime() - startTime
    });
  } catch (err) {
    if (undoStarted) {
      try {
        app.project.endUndoGroup();
      } catch (_undoCleanupErr) {}
    }

    return JSON.stringify({
      ok: false,
      error: err && err.toString ? err.toString() : String(err),
      line: err && typeof err.line !== "undefined" ? err.line : null,
      fileName: err && typeof err.fileName !== "undefined" ? err.fileName : null,
      durationMs: new Date().getTime() - startTime
    });
  }
}