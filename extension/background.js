// Service worker: owns the native-messaging connection and all ping/scan
// state so a continuous ping keeps running even when the popup is closed.

const HOST_NAME = "com.pingtool.host";
const MAX_LOG = 500;

let port = null;
let hostError = null; // last connection/host error string

const state = {
  pinging: false,
  target: null,
  log: [],            // [{line, reply, time, ts}]
  stats: emptyStats(),
  scanning: false,
  scanProgress: { done: 0, total: 0 },
  scanResults: [],    // [{ip, up, time}]
};

// Restore the last-used ping target so it survives service-worker restarts
// (the popup itself resets on close, so this is what makes it "stick").
chrome.storage.local.get("lastTarget", (data) => {
  if (data && data.lastTarget) state.target = data.lastTarget;
});

function emptyStats() {
  return { tx: 0, rx: 0, loss: 0, min: null, avg: null, max: null, last: null };
}

function recordPing(entry) {
  const s = state.stats;
  const isReply = entry.reply;
  const isTimeout = /timeout|unreachable|host is down/i.test(entry.line);
  if (!isReply && !isTimeout) return; // header/other lines don't count as a packet
  s.tx += 1;
  if (isReply) {
    s.rx += 1;
    const t = entry.time;
    if (typeof t === "number") {
      s.last = t;
      s.min = s.min == null ? t : Math.min(s.min, t);
      s.max = s.max == null ? t : Math.max(s.max, t);
      // running average over received packets
      s.avg = s.avg == null ? t : s.avg + (t - s.avg) / s.rx;
    }
  }
  s.loss = s.tx ? Math.round(((s.tx - s.rx) / s.tx) * 1000) / 10 : 0;
}

// ---- popup messaging -------------------------------------------------------

function broadcast(extra) {
  // Fire-and-forget; ignore "no receiver" errors when popup is closed.
  chrome.runtime.sendMessage(Object.assign({ channel: "ping-tool" }, extra), () => {
    void chrome.runtime.lastError;
  });
}

function pushLog(line, opts = {}) {
  state.log.push(Object.assign({ line, reply: false, time: null, ts: Date.now() }, opts));
  if (state.log.length > MAX_LOG) state.log.splice(0, state.log.length - MAX_LOG);
  broadcast({ type: "log", entry: state.log[state.log.length - 1] });
}

// ---- native host -----------------------------------------------------------

function ensurePort() {
  if (port) return port;
  hostError = null;
  port = chrome.runtime.connectNative(HOST_NAME);
  port.onMessage.addListener(onNativeMessage);
  port.onDisconnect.addListener(() => {
    const err = chrome.runtime.lastError;
    port = null;
    hostError = err ? err.message : "Helper disconnected";
    if (state.pinging) {
      pushLog("⚠️ Helper disconnected: " + hostError);
      state.pinging = false;
    }
    if (state.scanning) {
      state.scanning = false;
    }
    broadcast({ type: "state", state: snapshot() });
  });
  return port;
}

function postToHost(msg) {
  try {
    ensurePort().postMessage(msg);
    return true;
  } catch (e) {
    hostError = String(e && e.message ? e.message : e);
    pushLog("⚠️ Could not reach helper: " + hostError + " — is the helper installed? (run install.sh)");
    return false;
  }
}

function onNativeMessage(msg) {
  switch (msg.type) {
    case "hello":
      break;
    case "ping_started":
      state.pinging = true;
      state.target = msg.ip;
      pushLog("PING " + msg.ip);
      broadcast({ type: "state", state: snapshot() });
      break;
    case "ping": {
      const entry = { line: msg.line, reply: !!msg.reply, time: msg.time, ts: Date.now() };
      recordPing(entry);
      state.log.push(entry);
      if (state.log.length > MAX_LOG) state.log.splice(0, state.log.length - MAX_LOG);
      broadcast({ type: "log", entry, stats: state.stats });
      break;
    }
    case "ping_end":
      if (state.pinging) pushLog("(ping stopped)");
      state.pinging = false;
      broadcast({ type: "state", state: snapshot() });
      break;
    case "ping_stopped":
      state.pinging = false;
      broadcast({ type: "state", state: snapshot() });
      break;
    case "scan_started":
      state.scanning = true;
      state.scanResults = [];
      state.scanProgress = { done: 0, total: msg.total };
      broadcast({ type: "scan_state", state: snapshot() });
      break;
    case "scan_progress":
      state.scanProgress = { done: msg.done, total: msg.total };
      if (msg.up) {
        state.scanResults.push({ ip: msg.ip, up: true, time: msg.time, host: msg.host || null });
        state.scanResults.sort(byIp);
      }
      broadcast({ type: "scan_progress", progress: state.scanProgress, results: state.scanResults });
      break;
    case "scan_done":
      state.scanning = false;
      broadcast({ type: "scan_done", cancelled: !!msg.cancelled, state: snapshot() });
      break;
    case "log_contents":
      broadcast({ type: "host_log", text: msg.text, path: msg.path });
      break;
    case "log_cleared":
      broadcast({ type: "host_log_cleared" });
      break;
    case "error":
      pushLog("⚠️ " + (msg.context ? msg.context + ": " : "") + msg.message);
      broadcast({ type: "state", state: snapshot() });
      break;
  }
}

function byIp(a, b) {
  const na = a.ip.split(".").map(Number);
  const nb = b.ip.split(".").map(Number);
  for (let i = 0; i < 4; i++) {
    if (na[i] !== nb[i]) return na[i] - nb[i];
  }
  return 0;
}

function snapshot() {
  return {
    pinging: state.pinging,
    target: state.target,
    log: state.log,
    stats: state.stats,
    scanning: state.scanning,
    scanProgress: state.scanProgress,
    scanResults: state.scanResults,
    hostError,
  };
}

// ---- commands from popup ---------------------------------------------------

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  switch (msg.cmd) {
    case "getState":
      sendResponse(snapshot());
      break;
    case "startPing":
      state.log = [];
      state.stats = emptyStats();
      state.target = msg.ip;
      chrome.storage.local.set({ lastTarget: msg.ip });
      postToHost({ cmd: "ping_start", ip: msg.ip });
      sendResponse({ ok: true });
      break;
    case "stopPing":
      postToHost({ cmd: "ping_stop" });
      sendResponse({ ok: true });
      break;
    case "clearLog":
      state.log = [];
      state.stats = emptyStats();
      if (!state.pinging) {
        state.target = null;
        chrome.storage.local.remove("lastTarget");
      }
      broadcast({ type: "state", state: snapshot() });
      sendResponse({ ok: true });
      break;
    case "startScan":
      postToHost({ cmd: "scan", cidr: msg.cidr, timeout: msg.timeout });
      sendResponse({ ok: true });
      break;
    case "getHostLog":
      postToHost({ cmd: "get_log" });
      sendResponse({ ok: true });
      break;
    case "clearHostLog":
      postToHost({ cmd: "clear_log" });
      sendResponse({ ok: true });
      break;
    case "stopScan":
      postToHost({ cmd: "scan_stop" });
      sendResponse({ ok: true });
      break;
    default:
      sendResponse({ ok: false, error: "unknown command" });
  }
  return true; // async-safe
});
