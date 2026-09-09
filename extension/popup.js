// Popup is a thin view over the service worker's state.

const $ = (id) => document.getElementById(id);
const send = (msg) => new Promise((res) => chrome.runtime.sendMessage(msg, (r) => { void chrome.runtime.lastError; res(r); }));

let subnets = [];          // [{ label, prefix, cidr, loc }]
let devices = [];          // [{ label, ip, loc }]
let locations = [];        // [{ id, name }]
let activeLoc = "__all__"; // location filter ("__all__" = show everything)
let editSubnet = null;     // index being edited, or null
let editDevice = null;
let lastScanResults = [];  // for CSV export
let reminder = { intervalDays: 0, lastBackupAt: 0 }; // 0 days = off
let bannerDismissed = false; // session-only

function newId() {
  return (self.crypto && crypto.randomUUID) ? crypto.randomUUID() : "loc_" + Date.now() + "_" + Math.floor(Math.random() * 1e9);
}

// Monochrome pencil icon (inherits button text color) — avoids emoji rendering.
const EDIT_SVG = '<svg viewBox="0 0 16 16" width="11" height="11" fill="currentColor" aria-hidden="true"><path d="M11.6 1.6a1.4 1.4 0 0 1 2 2l-.8.8-2-2 .8-.8zM10 3.2l2 2L5.2 12l-2.6.6.6-2.6L10 3.2z"/></svg>';

// ---------------------------------------------------------------------------
// Validation / parsing
// ---------------------------------------------------------------------------

function validIp(s) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec((s || "").trim());
  return !!(m && m.slice(1).every((o) => +o <= 255));
}

// Parse "a.b.c.d/n" -> { valid, hosts, prefix, network, cidr } (network-normalized).
function parseCidr(str) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec((str || "").trim());
  if (!m) return { valid: false };
  const oct = m.slice(1, 5).map(Number);
  const n = +m[5];
  if (oct.some((o) => o > 255) || n > 32) return { valid: false };
  const ipInt = ((oct[0] << 24) | (oct[1] << 16) | (oct[2] << 8) | oct[3]) >>> 0;
  const mask = n === 0 ? 0 : (0xffffffff << (32 - n)) >>> 0;
  const net = (ipInt & mask) >>> 0;
  const netOct = [(net >>> 24) & 255, (net >>> 16) & 255, (net >>> 8) & 255, net & 255];
  const hosts = n >= 31 ? (n === 32 ? 1 : 2) : Math.pow(2, 32 - n) - 2;
  return { valid: true, hosts, prefix: n, network: netOct.join("."), cidr: `${netOct.join(".")}/${n}` };
}

// Accepts a 1-3 octet prefix ("10.30") OR a full CIDR ("10.30.8.0/21").
function parsePresetNetwork(input) {
  const s = (input || "").trim();
  if (s.includes("/")) {
    const c = parseCidr(s);
    if (!c.valid) return null;
    const octs = c.network.split(".");
    const k = Math.min(3, Math.max(1, Math.floor(c.prefix / 8)));
    return { prefix: octs.slice(0, k).join("."), cidr: c.cidr };
  }
  const parts = s.split(".");
  if (parts.length < 1 || parts.length > 3) return null;
  if (!parts.every((o) => /^\d{1,3}$/.test(o) && +o <= 255)) return null;
  const padded = [...parts, "0", "0", "0"].slice(0, 4).join(".");
  return { prefix: s, cidr: `${padded}/${parts.length * 8}` };
}

function normalizeSubnet(p) {
  let prefix = p.prefix, cidr = p.cidr;
  if (!(p.prefix && p.cidr)) {
    const base = p.base || p.prefix || "";
    const parsed = parsePresetNetwork(base) || { prefix: base, cidr: `${base}.0/24` };
    prefix = parsed.prefix;
    cidr = parsed.cidr;
  }
  return { label: p.label, prefix, cidr, loc: p.loc };
}

// ---------------------------------------------------------------------------
// Storage
// ---------------------------------------------------------------------------

async function loadPresets() {
  const data = await chrome.storage.local.get(["presets", "devices", "locations", "activeLoc", "reminder"]);
  if (data.reminder && typeof data.reminder === "object") reminder = Object.assign(reminder, data.reminder);
  locations = Array.isArray(data.locations) ? data.locations.filter((l) => l && l.id) : [];
  subnets = (Array.isArray(data.presets) ? data.presets : []).map(normalizeSubnet);
  devices = (Array.isArray(data.devices) ? data.devices : [])
    .filter((d) => d && validIp(d.ip))
    .map((d) => ({ label: d.label, ip: d.ip, loc: d.loc }));
  migrateLocations();
  activeLoc = data.activeLoc || "__all__";
  if (activeLoc !== "__all__" && !locations.some((l) => l.id === activeLoc)) activeLoc = "__all__";
  renderLocations();
  syncFormLocToActive();
  renderSubnets();
  renderDevices();
  renderReminderUI();
  maybeShowBackupReminder();
}

// Ensure at least one location exists and every preset is assigned to a real one.
function migrateLocations() {
  if (!locations.length) {
    locations = [{ id: newId(), name: "General" }];
  }
  const ids = new Set(locations.map((l) => l.id));
  const first = locations[0].id;
  for (const s of subnets) if (!s.loc || !ids.has(s.loc)) s.loc = first;
  for (const d of devices) if (!d.loc || !ids.has(d.loc)) d.loc = first;
  // Persist the (possibly newly created) default location and assignments.
  saveAll();
}

async function saveAll() {
  await chrome.storage.local.set({ presets: subnets, devices, locations, activeLoc });
}

async function saveSubnets() {
  await chrome.storage.local.set({ presets: subnets });
  renderSubnets();
}

async function saveDevices() {
  await chrome.storage.local.set({ devices });
  renderDevices();
}

async function saveLocations() {
  await chrome.storage.local.set({ locations });
}

async function saveActiveLoc() {
  await chrome.storage.local.set({ activeLoc });
}

// ---------------------------------------------------------------------------
// Preset rendering
// ---------------------------------------------------------------------------

function inActiveLoc(x) {
  return activeLoc === "__all__" || x.loc === activeLoc;
}

function renderSubnets() {
  const g = $("subnetGrid");
  g.innerHTML = "";
  const shown = subnets.filter(inActiveLoc).length;
  if (!shown) {
    g.innerHTML = '<div class="empty">No subnet presets here yet.</div>';
    return;
  }
  subnets.forEach((p, i) => {
    if (!inActiveLoc(p)) return;
    const card = document.createElement("div");
    card.className = "card";
    card.title = p.cidr;
    card.innerHTML =
      `<div class="card-label"></div>` +
      `<div class="card-actions">` +
      `<button class="mini sq fill-ping" title="Fill the Ping box with ${p.prefix}.">P</button>` +
      `<button class="mini sq fill-scan" title="Fill the Scan box with ${p.cidr}">S</button>` +
      `<button class="mini sq edit" title="Edit preset">${EDIT_SVG}</button>` +
      `<button class="mini sq del" title="Delete preset">✕</button>` +
      `</div>`;
    card.querySelector(".card-label").textContent = p.label;
    card.querySelector(".fill-ping").addEventListener("click", () => fillPingPrefix(p.prefix));
    card.querySelector(".fill-scan").addEventListener("click", () => fillScanCidr(p.cidr));
    card.querySelector(".edit").addEventListener("click", () => beginEditSubnet(i));
    card.querySelector(".del").addEventListener("click", async () => {
      if (!confirm(`Delete subnet preset "${p.label}" (${p.cidr})?`)) return;
      if (editSubnet === i) cancelSubnetEdit();
      subnets.splice(i, 1);
      await saveSubnets();
    });
    g.appendChild(card);
  });
}

function renderDevices() {
  const g = $("deviceGrid");
  g.innerHTML = "";
  const shown = devices.filter(inActiveLoc).length;
  if (!shown) {
    g.innerHTML = '<div class="empty">No device presets here yet.</div>';
    return;
  }
  devices.forEach((d, i) => {
    if (!inActiveLoc(d)) return;
    const card = document.createElement("div");
    card.className = "card device";
    card.title = d.ip;
    card.innerHTML =
      `<button class="card-label devbtn" title="Ping ${d.ip}"></button>` +
      `<div class="card-actions">` +
      `<button class="mini sq edit" title="Edit device">${EDIT_SVG}</button>` +
      `<button class="mini sq del" title="Delete device">✕</button>` +
      `</div>`;
    card.querySelector(".devbtn").textContent = d.label;
    card.querySelector(".devbtn").addEventListener("click", () => pingDevice(d.ip));
    card.querySelector(".edit").addEventListener("click", () => beginEditDevice(i));
    card.querySelector(".del").addEventListener("click", async () => {
      if (!confirm(`Delete device preset "${d.label}" (${d.ip})?`)) return;
      if (editDevice === i) cancelDeviceEdit();
      devices.splice(i, 1);
      await saveDevices();
    });
    g.appendChild(card);
  });
}

// ---------------------------------------------------------------------------
// Locations
// ---------------------------------------------------------------------------

function locName(id) {
  const l = locations.find((x) => x.id === id);
  return l ? l.name : "—";
}

function defaultFormLoc() {
  if (activeLoc !== "__all__" && locations.some((l) => l.id === activeLoc)) return activeLoc;
  return locations.length ? locations[0].id : "";
}

// When a specific location is active, point both add-form selects at it.
// When "All locations" is active, leave them as the last-used value.
function syncFormLocToActive() {
  if (activeLoc === "__all__") return;
  for (const id of ["subnetLoc", "deviceLoc"]) {
    if ([...$(id).options].some((o) => o.value === activeLoc)) $(id).value = activeLoc;
  }
}

// Fill the filter dropdown and both add-form location selects.
function renderLocations() {
  const f = $("locFilter");
  f.innerHTML = "";
  const all = document.createElement("option");
  all.value = "__all__";
  all.textContent = "All locations";
  f.appendChild(all);
  locations.forEach((l) => {
    const o = document.createElement("option");
    o.value = l.id;
    o.textContent = l.name;
    f.appendChild(o);
  });
  f.value = activeLoc;

  for (const selId of ["subnetLoc", "deviceLoc"]) {
    const sel = $(selId);
    const prev = sel.value;
    sel.innerHTML = "";
    locations.forEach((l) => {
      const o = document.createElement("option");
      o.value = l.id;
      o.textContent = l.name;
      sel.appendChild(o);
    });
    sel.value = [...sel.options].some((o) => o.value === prev) ? prev : defaultFormLoc();
  }
}

// ---------------------------------------------------------------------------
// Helper log viewer
// ---------------------------------------------------------------------------

function openLogModal() {
  $("logView").textContent = "Loading…";
  $("logPath").textContent = "";
  $("logModal").style.display = "flex";
  send({ cmd: "getHostLog" });
}

function closeLogModal() {
  $("logModal").style.display = "none";
}

function openLocModal() {
  renderLocList();
  $("locModal").style.display = "flex";
  $("newLocName").focus();
}

function closeLocModal() {
  $("locModal").style.display = "none";
}

function renderLocList() {
  const ul = $("locList");
  ul.innerHTML = "";
  if (!locations.length) {
    ul.innerHTML = '<li class="empty">No locations yet.</li>';
    return;
  }
  locations.forEach((l, i) => {
    const count = subnets.filter((s) => s.loc === l.id).length + devices.filter((d) => d.loc === l.id).length;
    const li = document.createElement("li");
    li.innerHTML =
      `<input class="rename" type="text" />` +
      `<span class="count">${count} preset${count === 1 ? "" : "s"}</span>` +
      `<button class="mini icon del" title="Delete location">✕</button>`;
    const input = li.querySelector(".rename");
    input.value = l.name;
    input.addEventListener("change", async () => {
      const name = input.value.trim();
      if (!name) { input.value = l.name; return; }
      l.name = name;
      await saveLocations();
      renderLocations();
    });
    li.querySelector(".del").addEventListener("click", () => deleteLocation(i));
    ul.appendChild(li);
  });
}

async function addLocation() {
  const name = $("newLocName").value.trim();
  if (!name) return;
  locations.push({ id: newId(), name });
  $("newLocName").value = "";
  await saveLocations();
  renderLocList();
  renderLocations();
}

async function deleteLocation(i) {
  if (locations.length <= 1) {
    alert("Keep at least one location.");
    return;
  }
  const removed = locations[i];
  const fallback = locations[i === 0 ? 1 : 0].id;
  const affected = subnets.filter((s) => s.loc === removed.id).length + devices.filter((d) => d.loc === removed.id).length;
  if (affected && !confirm(`Delete "${removed.name}"? Its ${affected} preset(s) will move to "${locName(fallback)}".`)) return;
  subnets.forEach((s) => { if (s.loc === removed.id) s.loc = fallback; });
  devices.forEach((d) => { if (d.loc === removed.id) d.loc = fallback; });
  locations.splice(i, 1);
  if (activeLoc === removed.id) activeLoc = fallback;
  await saveAll();
  renderLocList();
  renderLocations();
  renderSubnets();
  renderDevices();
}

// ---------------------------------------------------------------------------
// Backup / restore (export & import all presets + locations)
// ---------------------------------------------------------------------------

// Local date-time stamp for filenames, e.g. 2026-07-07_1430 (no colons).
function fileStamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}`;
}

function exportPresets() {
  const payload = { app: "ping-tool", version: 1, exportedAt: new Date().toISOString(), locations, subnets, devices };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `ping-tool-presets-${fileStamp()}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
  // Reset the backup reminder clock.
  reminder.lastBackupAt = Date.now();
  saveReminder();
  bannerDismissed = true;
  $("backupBanner").style.display = "none";
  renderReminderUI();
}

// ---- backup reminder ----

async function saveReminder() {
  await chrome.storage.local.set({ reminder });
}

function reminderIntervalFromUI() {
  const v = $("reminderInterval").value;
  if (v === "custom") return Math.max(1, Math.min(365, +$("reminderDays").value || 1));
  return +v; // 0, 7, 14, 30
}

function renderReminderUI() {
  const sel = $("reminderInterval");
  const daysEl = $("reminderDays");
  const d = reminder.intervalDays;
  if (d === 0) { sel.value = "0"; daysEl.style.display = "none"; }
  else if (d === 7 || d === 14 || d === 30) { sel.value = String(d); daysEl.style.display = "none"; }
  else { sel.value = "custom"; daysEl.style.display = ""; daysEl.value = d; }
  $("lastBackup").textContent = reminder.lastBackupAt
    ? "Last backup: " + new Date(reminder.lastBackupAt).toLocaleString()
    : "No backup recorded yet.";
}

function maybeShowBackupReminder() {
  const banner = $("backupBanner");
  const hasPresets = subnets.length || devices.length;
  if (bannerDismissed || reminder.intervalDays <= 0 || !hasPresets) {
    banner.style.display = "none";
    return;
  }
  let text = "";
  if (!reminder.lastBackupAt) {
    text = "You haven't backed up your presets yet.";
  } else {
    const days = Math.floor((Date.now() - reminder.lastBackupAt) / 86400000);
    if (days >= reminder.intervalDays) {
      text = `It's been ${days} day${days === 1 ? "" : "s"} since your last preset backup.`;
    }
  }
  if (text) {
    $("backupBannerText").textContent = text;
    banner.style.display = "flex";
  } else {
    banner.style.display = "none";
  }
}

// Coerce an imported object into clean {locs, subs, devs} arrays.
function normalizeImported(obj) {
  const locs = Array.isArray(obj.locations)
    ? obj.locations.filter((l) => l && l.name).map((l) => ({ id: l.id || newId(), name: String(l.name) }))
    : [];
  const subs = Array.isArray(obj.subnets)
    ? obj.subnets.map(normalizeSubnet).filter((s) => s.label && s.cidr)
    : [];
  const devs = Array.isArray(obj.devices)
    ? obj.devices.filter((d) => d && d.label && validIp(d.ip)).map((d) => ({ label: d.label, ip: d.ip, loc: d.loc }))
    : [];
  return { locs, subs, devs };
}

async function applyImport(data, mode) {
  if (mode === "replace") {
    locations = data.locs.length ? data.locs : [{ id: newId(), name: "General" }];
    subnets = data.subs;
    devices = data.devs;
    activeLoc = "__all__";
  } else {
    // merge: dedupe locations by name, remap preset location refs, skip exact-dup presets
    const byName = new Map(locations.map((l) => [l.name.trim().toLowerCase(), l.id]));
    const idMap = new Map();
    for (const l of data.locs) {
      const key = l.name.trim().toLowerCase();
      if (byName.has(key)) {
        idMap.set(l.id, byName.get(key));
      } else {
        const nl = { id: newId(), name: l.name };
        locations.push(nl);
        byName.set(key, nl.id);
        idMap.set(l.id, nl.id);
      }
    }
    const fallback = locations[0].id;
    const resolveLoc = (loc) => idMap.get(loc) || (locations.some((x) => x.id === loc) ? loc : fallback);
    const subKey = (s) => `${s.loc}|${s.label}|${s.cidr}`;
    const seenSub = new Set(subnets.map(subKey));
    for (const s of data.subs) {
      const o = { label: s.label, prefix: s.prefix, cidr: s.cidr, loc: resolveLoc(s.loc) };
      if (!seenSub.has(subKey(o))) { subnets.push(o); seenSub.add(subKey(o)); }
    }
    const devKey = (d) => `${d.loc}|${d.label}|${d.ip}`;
    const seenDev = new Set(devices.map(devKey));
    for (const d of data.devs) {
      const o = { label: d.label, ip: d.ip, loc: resolveLoc(d.loc) };
      if (!seenDev.has(devKey(o))) { devices.push(o); seenDev.add(devKey(o)); }
    }
  }
  migrateLocations(); // fixes orphan loc refs, ensures ≥1 location, and saves
  renderLocations();
  syncFormLocToActive();
  renderSubnets();
  renderDevices();
  renderLocList();
}

async function handleImportFile(file) {
  let obj;
  try {
    obj = JSON.parse(await file.text());
  } catch (e) {
    alert("Could not read that file — it isn't valid JSON.");
    return;
  }
  const data = normalizeImported(obj);
  if (!data.locs.length && !data.subs.length && !data.devs.length) {
    alert("No presets found in that file.");
    return;
  }
  const pristine = locations.length <= 1 && subnets.length === 0 && devices.length === 0;
  let mode = "replace";
  if (!pristine) {
    mode = confirm(
      "Import presets from this file:\n\n" +
      "OK = Replace everything currently saved\n" +
      "Cancel = Merge (keep current, add imported)"
    ) ? "replace" : "merge";
  }
  await applyImport(data, mode);
  alert(`Imported ${data.locs.length} location(s), ${data.subs.length} subnet(s), ${data.devs.length} device(s).`);
}

// ---------------------------------------------------------------------------
// Fill / ping helpers driven by preset cards
// ---------------------------------------------------------------------------

function fillPingPrefix(prefix) {
  const el = $("pingIp");
  el.value = prefix + ".";
  el.focus();
  el.setSelectionRange(el.value.length, el.value.length);
}

function fillScanCidr(cidr) {
  $("scanCidr").value = cidr;
  updateScanHint();
}

async function pingDevice(ip) {
  $("pingIp").value = ip;
  await startPing();
}

// Add a scanned host to the device presets, pre-filling its hostname as the label.
function addScanResultAsDevice(ip, host) {
  if (!locations.length) return alert("Create a location first (gear icon, top right).");
  cancelDeviceEdit();
  switchTab("devices");
  $("deviceIp").value = ip;
  $("deviceLabel").value = host || ip;
  $("deviceLoc").value = defaultFormLoc();
  $("deviceLabel").focus();
  $("deviceLabel").select();
}

// ---------------------------------------------------------------------------
// Preset add / edit
// ---------------------------------------------------------------------------

function beginEditSubnet(i) {
  switchTab("subnets");
  editSubnet = i;
  $("subnetLabel").value = subnets[i].label;
  $("subnetNet").value = subnets[i].cidr;
  $("subnetLoc").value = subnets[i].loc;
  $("subnetAdd").textContent = "Save";
  $("subnetCancel").style.display = "inline-block";
  $("subnetLabel").focus();
}

function cancelSubnetEdit() {
  editSubnet = null;
  $("subnetLabel").value = "";
  $("subnetNet").value = "";
  syncFormLocToActive();
  $("subnetAdd").textContent = "Add";
  $("subnetCancel").style.display = "none";
}

function beginEditDevice(i) {
  switchTab("devices");
  editDevice = i;
  $("deviceLabel").value = devices[i].label;
  $("deviceIp").value = devices[i].ip;
  $("deviceLoc").value = devices[i].loc;
  $("deviceAdd").textContent = "Save";
  $("deviceCancel").style.display = "inline-block";
  $("deviceLabel").focus();
}

function cancelDeviceEdit() {
  editDevice = null;
  $("deviceLabel").value = "";
  $("deviceIp").value = "";
  syncFormLocToActive();
  $("deviceAdd").textContent = "Add";
  $("deviceCancel").style.display = "none";
}

function switchTab(which) {
  const sub = which === "subnets";
  $("tabSubnets").classList.toggle("active", sub);
  $("tabDevices").classList.toggle("active", !sub);
  $("paneSubnets").style.display = sub ? "block" : "none";
  $("paneDevices").style.display = sub ? "none" : "block";
}

// ---------------------------------------------------------------------------
// Ping log + stats rendering
// ---------------------------------------------------------------------------

function renderLog(log) {
  const el = $("log");
  el.innerHTML = "";
  for (const e of log) appendLogLine(e, false);
  el.scrollTop = el.scrollHeight;
}

function appendLogLine(entry, autoscroll = true) {
  const el = $("log");
  const span = document.createElement("span");
  let cls = "";
  if (entry.reply) cls = "reply";
  else if (/timeout|unreachable|failure|100\.0% packet loss/i.test(entry.line)) cls = "miss";
  else if (entry.line.startsWith("⚠️") || entry.line.startsWith("(")) cls = "meta";
  span.className = cls;
  span.textContent = entry.line + "\n";
  el.appendChild(span);
  if (autoscroll) el.scrollTop = el.scrollHeight;
}

function renderStats(stats) {
  const el = $("pingStats");
  if (!stats || stats.tx === 0) {
    el.className = "stats";
    el.innerHTML = "";
    return;
  }
  const fmt = (v) => (v == null ? "–" : (Math.round(v * 1000) / 1000) + "");
  const lossCls = stats.loss > 0 ? "loss-bad" : "loss-ok";
  el.className = "stats show";
  el.innerHTML =
    `<span class="stat">tx <b>${stats.tx}</b></span>` +
    `<span class="stat">rx <b>${stats.rx}</b></span>` +
    `<span class="stat ${lossCls}">loss <b>${stats.loss}%</b></span>` +
    `<span class="stat">last <b>${fmt(stats.last)}</b>ms</span>` +
    `<span class="stat">min/avg/max <b>${fmt(stats.min)}/${fmt(stats.avg)}/${fmt(stats.max)}</b></span>`;
}

let pingRunning = false;

function setPingRunning(running, target) {
  pingRunning = running;
  $("startBtn").disabled = running;
  $("stopBtn").disabled = !running;
  $("pingDot").classList.toggle("live", running);
  $("pingTarget").textContent = running && target ? `pinging ${target}…` : "";
}

// ---------------------------------------------------------------------------
// Scan rendering
// ---------------------------------------------------------------------------

function renderScan(progress, results) {
  lastScanResults = results || [];
  $("exportCsv").disabled = !lastScanResults.length;
  if (progress && progress.total) {
    $("scanProgress").textContent = `${progress.done}/${progress.total} scanned · ${lastScanResults.length} responding`;
  }
  const ul = $("scanResults");
  ul.innerHTML = "";
  if (!lastScanResults.length) {
    ul.innerHTML = '<li class="empty">No responding hosts yet.</li>';
    return;
  }
  lastScanResults.forEach((r) => {
    const li = document.createElement("li");
    li.innerHTML =
      `<span class="sip"></span>` +
      `<span class="shost muted"></span>` +
      `<span class="stime"></span>` +
      `<button class="ghost sping">ping</button>` +
      `<button class="ghost sadd" title="Save as device preset">+</button>`;
    li.querySelector(".sip").textContent = r.ip;
    li.querySelector(".shost").textContent = r.host || "";
    if (r.host) li.querySelector(".shost").title = r.host;
    li.querySelector(".stime").textContent = r.time != null ? `${r.time} ms` : "up";
    li.querySelector(".sping").addEventListener("click", () => pingDevice(r.ip));
    li.querySelector(".sadd").addEventListener("click", () => addScanResultAsDevice(r.ip, r.host));
    ul.appendChild(li);
  });
}

function setScanRunning(running) {
  $("scanBtn").disabled = running;
  $("scanStopBtn").disabled = !running;
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

function resolvePingTarget() {
  const v = $("pingIp").value.trim();
  return validIp(v) ? v : null;
}

async function startPing() {
  const target = resolvePingTarget();
  if (!target) {
    alert("Enter a full IPv4 address, or click a device / a subnet's Ping button.");
    return;
  }
  $("log").innerHTML = "";
  setPingRunning(true, target);
  await send({ cmd: "startPing", ip: target });
}

async function startScan() {
  const cidr = $("scanCidr").value.trim();
  const parsed = parseCidr(cidr);
  if (!parsed.valid) {
    alert("Enter a subnet in CIDR notation, e.g. 192.168.1.0/24 or 10.0.0.0/22");
    return;
  }
  if (parsed.hosts > 8192) {
    alert(`That subnet has ${parsed.hosts.toLocaleString()} hosts — over the 8192 limit. Use /19 or longer.`);
    return;
  }
  const timeout = +$("scanTimeout").value;
  setScanRunning(true);
  $("scanResults").innerHTML = '<li class="empty">Scanning…</li>';
  $("scanProgress").textContent = `starting… (${parsed.hosts.toLocaleString()} hosts)`;
  await send({ cmd: "startScan", cidr, timeout });
}

function updateScanHint() {
  const parsed = parseCidr($("scanCidr").value);
  const hint = $("scanHint");
  if (!$("scanCidr").value.trim()) { hint.textContent = ""; return; }
  if (!parsed.valid) { hint.textContent = "invalid CIDR"; return; }
  hint.textContent = parsed.hosts > 8192
    ? `${parsed.hosts.toLocaleString()} hosts — too large`
    : `${parsed.hosts.toLocaleString()} hosts`;
}

// Capture the current ping IP / scan CIDR into the matching add-form, ready to name & save.
function addPingAsPreset() {
  const ip = resolvePingTarget();
  if (!ip) return alert("Enter a full IPv4 address in the ping box first.");
  if (!locations.length) return alert("Create a location first (gear icon, top right).");
  cancelDeviceEdit();
  switchTab("devices");
  $("deviceIp").value = ip;
  $("deviceLabel").value = ip;
  $("deviceLoc").value = defaultFormLoc();
  $("deviceLabel").focus();
  $("deviceLabel").select();
}

function addScanAsPreset() {
  const parsed = parseCidr($("scanCidr").value.trim());
  if (!parsed.valid) return alert("Enter a subnet (CIDR) in the scan box first, e.g. 10.30.8.0/21.");
  if (!locations.length) return alert("Create a location first (gear icon, top right).");
  cancelSubnetEdit();
  switchTab("subnets");
  $("subnetNet").value = parsed.cidr;
  $("subnetLabel").value = parsed.cidr;
  $("subnetLoc").value = defaultFormLoc();
  $("subnetLabel").focus();
  $("subnetLabel").select();
}

function exportScanCsv() {
  if (!lastScanResults.length) return;
  const header = "ip,hostname,status,latency_ms";
  const csvSafe = (s) => (/[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
  const rows = lastScanResults.map((r) => `${r.ip},${csvSafe(r.host || "")},up,${r.time != null ? r.time : ""}`);
  const csv = header + "\n" + rows.join("\n") + "\n";
  const blob = new Blob([csv], { type: "text/csv" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  const stamp = ($("scanCidr").value.trim() || "scan").replace(/[^0-9a-z.]/gi, "_");
  a.href = url;
  a.download = `ping-scan-${stamp}.csv`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

function setHelperBadge(state) {
  const b = $("helperStatus");
  if (state.hostError) {
    b.textContent = "helper: error";
    b.className = "badge bad";
    b.title = state.hostError;
  } else {
    b.textContent = "helper: ready";
    b.className = "badge ok";
    b.title = "Native helper connected";
  }
}

// ---------------------------------------------------------------------------
// Live updates from the service worker
// ---------------------------------------------------------------------------

chrome.runtime.onMessage.addListener((msg) => {
  if (!msg || msg.channel !== "ping-tool") return;
  switch (msg.type) {
    case "log":
      appendLogLine(msg.entry);
      if (msg.stats) renderStats(msg.stats);
      break;
    case "state":
      applyState(msg.state);
      break;
    case "scan_state":
      setScanRunning(msg.state.scanning);
      renderScan(msg.state.scanProgress, msg.state.scanResults);
      break;
    case "scan_progress":
      renderScan(msg.progress, msg.results);
      break;
    case "scan_done":
      setScanRunning(false);
      if (msg.state) renderScan(msg.state.scanProgress, msg.state.scanResults);
      $("scanProgress").textContent += msg.cancelled ? " · cancelled" : " · done";
      break;
    case "host_log": {
      const v = $("logView");
      v.textContent = msg.text && msg.text.trim() ? msg.text : "(log is empty)";
      v.scrollTop = v.scrollHeight;
      if (msg.path) $("logPath").textContent = msg.path;
      break;
    }
    case "host_log_cleared":
      send({ cmd: "getHostLog" });
      break;
  }
});

function applyState(s) {
  setHelperBadge(s);
  setPingRunning(s.pinging, s.target);
  // Restore the last-used ping target into the box (e.g. after reopening the
  // popup) without clobbering anything the user has already typed in.
  if (s.target && !$("pingIp").value) $("pingIp").value = s.target;
  renderLog(s.log);
  renderStats(s.stats);
  setScanRunning(s.scanning);
  renderScan(s.scanProgress, s.scanResults);
}

// ---------------------------------------------------------------------------
// Wire up
// ---------------------------------------------------------------------------

function init() {
  $("startBtn").addEventListener("click", startPing);
  $("stopBtn").addEventListener("click", () => send({ cmd: "stopPing" }));
  $("clearBtn").addEventListener("click", () => {
    send({ cmd: "clearLog" });
    if (!pingRunning) $("pingIp").value = "";
  });
  $("pingIp").addEventListener("keydown", (e) => { if (e.key === "Enter") startPing(); });
  $("pingAddPreset").addEventListener("click", addPingAsPreset);
  $("scanAddPreset").addEventListener("click", addScanAsPreset);

  $("scanBtn").addEventListener("click", startScan);
  $("scanStopBtn").addEventListener("click", () => send({ cmd: "stopScan" }));
  $("scanCidr").addEventListener("input", updateScanHint);
  $("scanCidr").addEventListener("keydown", (e) => { if (e.key === "Enter") startScan(); });
  $("exportCsv").addEventListener("click", exportScanCsv);

  $("tabSubnets").addEventListener("click", () => switchTab("subnets"));
  $("tabDevices").addEventListener("click", () => switchTab("devices"));

  $("locFilter").addEventListener("change", async () => {
    activeLoc = $("locFilter").value;
    await saveActiveLoc();
    renderLocations();
    syncFormLocToActive();
    renderSubnets();
    renderDevices();
  });
  $("logBtn").addEventListener("click", openLogModal);
  $("logClose").addEventListener("click", closeLogModal);
  $("logModal").addEventListener("click", (e) => { if (e.target.id === "logModal") closeLogModal(); });
  $("logRefresh").addEventListener("click", () => { $("logView").textContent = "Loading…"; send({ cmd: "getHostLog" }); });
  $("logClear").addEventListener("click", () => { if (confirm("Clear the helper log file?")) send({ cmd: "clearHostLog" }); });

  $("gearBtn").addEventListener("click", openLocModal);
  $("locClose").addEventListener("click", closeLocModal);
  $("locModal").addEventListener("click", (e) => { if (e.target.id === "locModal") closeLocModal(); });
  $("addLoc").addEventListener("click", addLocation);
  $("newLocName").addEventListener("keydown", (e) => { if (e.key === "Enter") addLocation(); });

  $("exportPresets").addEventListener("click", exportPresets);
  $("importPresets").addEventListener("click", () => $("importFile").click());

  $("reminderInterval").addEventListener("change", async () => {
    $("reminderDays").style.display = $("reminderInterval").value === "custom" ? "" : "none";
    reminder.intervalDays = reminderIntervalFromUI();
    await saveReminder();
    renderReminderUI();
    bannerDismissed = false;
    maybeShowBackupReminder();
  });
  $("reminderDays").addEventListener("change", async () => {
    reminder.intervalDays = reminderIntervalFromUI();
    await saveReminder();
    renderReminderUI();
    maybeShowBackupReminder();
  });
  $("backupNow").addEventListener("click", exportPresets);
  $("backupDismiss").addEventListener("click", () => {
    bannerDismissed = true;
    $("backupBanner").style.display = "none";
  });
  $("importFile").addEventListener("change", async (e) => {
    const file = e.target.files[0];
    if (file) await handleImportFile(file);
    e.target.value = ""; // allow re-importing the same file
  });

  $("subnetAdd").addEventListener("click", async () => {
    const label = $("subnetLabel").value.trim();
    const net = $("subnetNet").value.trim();
    if (!label) return alert("Give the subnet preset a label.");
    const parsed = parsePresetNetwork(net);
    if (!parsed) return alert("Network must be 1–3 octets (e.g. 192.168.1 or 10.30) or a CIDR (e.g. 10.30.8.0/21).");
    const loc = $("subnetLoc").value;
    if (!loc) return alert("Create a location first (gear icon, top right).");
    const obj = { label, prefix: parsed.prefix, cidr: parsed.cidr, loc };
    if (editSubnet !== null) subnets[editSubnet] = obj; else subnets.push(obj);
    cancelSubnetEdit();
    await saveSubnets();
  });
  $("subnetCancel").addEventListener("click", cancelSubnetEdit);

  $("deviceAdd").addEventListener("click", async () => {
    const label = $("deviceLabel").value.trim();
    const ip = $("deviceIp").value.trim();
    if (!label) return alert("Give the device a label.");
    if (!validIp(ip)) return alert("Enter a full IPv4 address, e.g. 10.30.8.42");
    const loc = $("deviceLoc").value;
    if (!loc) return alert("Create a location first (gear icon, top right).");
    const obj = { label, ip, loc };
    if (editDevice !== null) devices[editDevice] = obj; else devices.push(obj);
    cancelDeviceEdit();
    await saveDevices();
  });
  $("deviceCancel").addEventListener("click", cancelDeviceEdit);

  loadPresets();
  send({ cmd: "getState" }).then((s) => s && applyState(s));
}

init();
