/* Mirrors the prototype's own state (localStorage keys starting with "mkt.") to the app's
   state store. Served only by the Databricks App; the server is authoritative on load, and
   when the API is unreachable or slow the page keeps working on the browser's storage and
   syncs afterwards. Loaded before app.js so state is in place at render. */
(function () {
  var PREFIX = "mkt.";
  var USER_KEY = "mkt.__user";
  var API = "api/state";
  var ME_API = "api/me";
  var KEEPALIVE_LIMIT = 60 * 1024;
  var LOAD_TIMEOUT_MS = 3000;
  var LABELS = {
    lakebase: "Lakebase on this demo workspace",
    memory: "app memory (no Lakebase resource)",
    browser: "this browser only"
  };

  var storage = window.localStorage;
  var getItem = Storage.prototype.getItem;
  var setItem = Storage.prototype.setItem;
  var removeItem = Storage.prototype.removeItem;

  var store = "browser";
  var synced = false;
  var currentUser = null;
  var syncNotice = "";
  var noteEl = null;

  function utf8Bytes(text) {
    if (typeof TextEncoder !== "undefined") return new TextEncoder().encode(text).length;
    var bytes = 0;
    for (var i = 0; i < text.length; i++) {
      var code = text.charCodeAt(i);
      if (code < 0x80) bytes += 1;
      else if (code < 0x800) bytes += 2;
      else if (code >= 0xd800 && code <= 0xdbff) { bytes += 4; i += 1; }
      else bytes += 3;
    }
    return bytes;
  }

  function localMktKeys() {
    var keys = [];
    for (var i = 0; i < storage.length; i++) {
      var key = storage.key(i);
      if (key && key.indexOf(PREFIX) === 0) keys.push(key);
    }
    return keys;
  }

  function clearLocalMktKeys() {
    localMktKeys().forEach(function (key) {
      removeItem.call(storage, key);
    });
  }

  function recordUser(userId) {
    if (!userId) return;
    currentUser = String(userId);
    var previous = getItem.call(storage, USER_KEY);
    if (previous !== currentUser) {
      clearLocalMktKeys();
    }
    setItem.call(storage, USER_KEY, currentUser);
  }

  function applyServerState(remote) {
    var items = remote || {};
    localMktKeys().forEach(function (key) {
      if (key !== USER_KEY && !(key in items)) {
        removeItem.call(storage, key);
      }
    });
    Object.keys(items).forEach(function (key) {
      if (key !== USER_KEY && key.indexOf(PREFIX) === 0) {
        setItem.call(storage, key, items[key]);
      }
    });
    if (currentUser) {
      setItem.call(storage, USER_KEY, currentUser);
    }
  }

  function updateNote() {
    window.MKT_STATE_STORE = synced ? store : "browser";
    if (!noteEl) return;
    var label = LABELS[window.MKT_STATE_STORE] || window.MKT_STATE_STORE;
    noteEl.setAttribute("data-store", window.MKT_STATE_STORE);
    if (syncNotice) {
      noteEl.setAttribute("data-sync-error", "true");
      noteEl.textContent = " · Your watches, drafts and saved views: " + label + " (" + syncNotice + ").";
    } else {
      noteEl.removeAttribute("data-sync-error");
      noteEl.textContent = " · Your watches, drafts and saved views: " + label + ".";
    }
  }

  function setNotice(message) {
    syncNotice = message || "";
    updateNote();
  }

  function syncGet(url) {
    var xhr = new XMLHttpRequest();
    xhr.open("GET", url, false); // synchronous on purpose: state must exist before app.js renders
    try {
      xhr.timeout = LOAD_TIMEOUT_MS;
    } catch (error) {
      // Browsers disallow setting timeout on synchronous Window XHR; continue without throwing.
    }
    xhr.send();
    return xhr;
  }

  function loadMeSync() {
    try {
      var xhr = syncGet(ME_API);
      if (xhr.status === 200) {
        var body = JSON.parse(xhr.responseText);
        if (body && body.id) recordUser(body.id);
        return "ok";
      }
      if (xhr.status === 401) return "unauthorized";
      if (xhr.status >= 500 || xhr.status === 0) return "retry";
      return "ok";
    } catch (error) {
      return "retry";
    }
  }

  function loadStateSync() {
    try {
      var xhr = syncGet(API);
      if (xhr.status === 200) {
        var body = JSON.parse(xhr.responseText);
        store = body.store || "browser";
        synced = store !== "browser";
        if (synced) applyServerState(body.items || {});
        return "ok";
      }
      if (xhr.status === 401) return "unauthorized";
      return "retry";
    } catch (error) {
      store = "browser";
      synced = false;
      return "retry";
    }
  }

  function syncLater() {
    if (typeof fetch !== "function") return;
    var mePromise = currentUser
      ? Promise.resolve("ok")
      : fetch(ME_API).then(function (res) {
          if (res && res.status === 401) return "unauthorized";
          if (!res || !res.ok) return "ok";
          return res.json().then(function (body) {
            if (body && body.id) recordUser(body.id);
            return "ok";
          });
        }).catch(function () { return "ok"; });

    mePromise.then(function (status) {
      if (status === "unauthorized") return;
      return fetch(API).then(function (res) {
        if (!res || !res.ok) return;
        return res.json().then(function (body) {
          store = (body && body.store) || "browser";
          synced = store !== "browser";
          if (synced) {
            applyServerState(body.items || {});
            setNotice("");
          } else {
            updateNote();
          }
        });
      });
    }).catch(function () {});
  }

  function send(method, key, value) {
    if (!synced || key === USER_KEY) return;
    var body = method === "PUT" ? JSON.stringify({ value: value }) : undefined;
    var opts = {
      method: method,
      headers: { "Content-Type": "application/json" }
    };
    if (body !== undefined) opts.body = body;
    if (body === undefined || utf8Bytes(body) <= KEEPALIVE_LIMIT) {
      opts.keepalive = true;
    }
    fetch(API + "/" + encodeURIComponent(key), opts).then(function (res) {
      if (!res || !res.ok) {
        setNotice("save failed: HTTP " + (res ? res.status : "error") + "; kept in this browser");
      } else if (syncNotice) {
        setNotice("");
      }
    }).catch(function () {
      setNotice("save failed: server unreachable; kept in this browser");
    });
  }

  var meStatus = loadMeSync();
  var stateStatus = "ok";
  if (meStatus === "ok") {
    stateStatus = loadStateSync();
  } else if (meStatus === "retry") {
    stateStatus = "retry";
  }

  if (stateStatus === "retry") {
    store = "browser";
    synced = false;
    syncLater();
  }

  Storage.prototype.setItem = function (key, value) {
    setItem.call(this, key, value);
    var k = String(key);
    if (this === storage && k.indexOf(PREFIX) === 0 && k !== USER_KEY) {
      send("PUT", k, String(value));
    }
  };
  Storage.prototype.removeItem = function (key) {
    removeItem.call(this, key);
    var k = String(key);
    if (this === storage && k.indexOf(PREFIX) === 0 && k !== USER_KEY) {
      send("DELETE", k);
    }
  };

  window.MKT_STATE_STORE = synced ? store : "browser";

  function mountNote() {
    if (noteEl) return;
    noteEl = document.createElement("span");
    noteEl.className = "mkt-state-store";
    noteEl.setAttribute("role", "status");
    noteEl.setAttribute("aria-live", "polite");
    var footer = document.querySelector("footer");
    (footer || document.body).appendChild(noteEl);
    updateNote();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", mountNote);
  } else {
    mountNote();
  }
})();
